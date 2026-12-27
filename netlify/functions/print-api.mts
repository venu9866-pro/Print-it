import type { Config, Context } from "@netlify/functions";
import crypto from "node:crypto";
import {
  activeStorageBackend,
  BLOB_CHUNK_BYTES,
  blobChunkKey,
  FILE_TTL_MS,
  getMaxStorageBytes,
  getMaxStorageGb,
  getPrintStore,
  getR2DownloadUrl,
  getUploadTarget,
  MAX_BLOB_CHUNK_BYTES,
  MAX_R2_SINGLE_FILE_BYTES,
  MAX_STREAM_DOWNLOAD_BYTES,
  verifyR2Upload,
  type StorageBackend,
} from "../lib/storage.ts";
import { deleteAllJobFiles, expireSingleJob, isJobExpired } from "../lib/cleanup.ts";

const SESSION_COOKIE = "printit_session";
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days persistent shopkeeper login
const MAX_FILES_PER_JOB = 50;
const ALLOWED_STATUSES = new Set(["new", "approved", "printed", "rejected"]);

const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  heic: "image/heic",
  heif: "image/heif",
  pdf: "application/pdf",
  txt: "text/plain",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const ALLOWED_TYPES = new Set(Object.values(MIME_BY_EXT));

interface UserRecord {
  email: string;
  name: string;
  salt: string;
  hash: string;
  shopId?: string;
  createdMs: number;
}

interface SessionRecord {
  email: string;
  expiresMs: number;
}

interface ShopRecord {
  id: string;
  shopName: string;
  ownerName: string;
  ownerEmail: string;
  createdMs: number;
}

interface JobFile {
  name: string;
  type: string;
  size: number;
  backend: StorageBackend;
  chunks: number;
  r2Key?: string;
  uploaded: boolean;
}

interface JobRecord {
  id: string;
  shopId: string;
  status: "draft" | "new" | "approved" | "printed" | "rejected";
  createdMs: number;
  customerName: string;
  phone: string;
  copies: number;
  color: "bw" | "color";
  sides: "single" | "double";
  paper: string;
  note: string;
  receiptHash: string;
  files: JobFile[];
  filesDeleted: boolean;
  autoDeleted?: boolean;
}

function store() {
  return getPrintStore();
}

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function err(status: number, message: string, extra?: Record<string, unknown>) {
  return json({ error: message, ...extra }, status);
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function hashPassword(password: string, salt?: string) {
  const s = salt || crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, s, 64).toString("hex");
  return { salt: s, hash };
}

function safeEqualHex(a: string, b: string): boolean {
  try {
    const ba = Buffer.from(a, "hex");
    const bb = Buffer.from(b, "hex");
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

function parseCookies(req: Request): Record<string, string> {
  const raw = req.headers.get("cookie") || "";
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function isHttps(req: Request): boolean {
  const proto = req.headers.get("x-forwarded-proto") || "";
  if (proto) return proto.includes("https");
  return req.url.startsWith("https://");
}

function makeSessionCookie(req: Request, token: string, maxAgeSec: number): string {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSec}`,
  ];
  if (isHttps(req)) parts.push("Secure");
  return parts.join("; ");
}

async function createSession(req: Request, email: string): Promise<string> {
  const token = crypto.randomBytes(32).toString("hex");
  const record: SessionRecord = {
    email,
    expiresMs: Date.now() + SESSION_TTL_MS,
  };
  await store().setJSON(`sessions/${sha256(token)}`, record);
  return makeSessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000));
}

async function getSessionUser(req: Request): Promise<UserRecord | null> {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const session = (await store().get(`sessions/${sha256(token)}`, { type: "json" })) as SessionRecord | null;
  if (!session || session.expiresMs < Date.now()) return null;
  const user = (await store().get(`users/${sha256(session.email)}`, { type: "json" })) as UserRecord | null;
  return user || null;
}

function getBearerReceipt(req: Request): string {
  const auth = req.headers.get("authorization") || "";
  if (!auth.toLowerCase().startsWith("bearer ")) return "";
  return auth.slice(7).trim();
}

function validReceipt(req: Request, job: JobRecord): boolean {
  const receipt = getBearerReceipt(req);
  if (!receipt) return false;
  return safeEqualHex(sha256(receipt), job.receiptHash);
}

function normalizeEmail(raw: unknown): string {
  return String(raw || "").trim().toLowerCase();
}

function sanitizeFileName(name: string): string {
  return (
    (name || "file")
      .replace(/[\r\n"]/g, "")
      .replace(/[\\/:*?<>|]+/g, "_")
      .trim()
      .slice(0, 120) || "file"
  );
}

function normalizeMime(rawType: string, fileName: string): string {
  const t = (rawType || "").toLowerCase().split(";")[0].trim();
  if (ALLOWED_TYPES.has(t)) return t;
  const m = /\.([a-z0-9]+)$/i.exec(fileName || "");
  return (m && MIME_BY_EXT[m[1].toLowerCase()]) || "";
}

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    return (await req.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function activeJobBytes(job: JobRecord): number {
  if (job.filesDeleted || isJobExpired(job)) return 0;
  return (job.files || []).reduce((sum, f) => sum + (Number.isFinite(f.size) ? f.size : 0), 0);
}

async function computeTotalActiveBytes(shopId?: string): Promise<number> {
  const s = store();
  const prefix = shopId ? `jobs/${shopId}/` : "jobs/";
  let total = 0;
  for await (const page of s.list({ prefix, paginate: true })) {
    const records = await Promise.all(
      page.blobs.map((b) => s.get(b.key, { type: "json" }) as Promise<JobRecord | null>)
    );
    for (const job of records) {
      if (!job) continue;
      total += activeJobBytes(job);
    }
  }
  return total;
}

function publicJob(job: JobRecord) {
  const expired = isJobExpired(job);
  const filesDeleted = job.filesDeleted || expired;
  return {
    id: job.id,
    shopId: job.shopId,
    status: job.status,
    createdMs: job.createdMs,
    expiresAtMs: job.createdMs + FILE_TTL_MS,
    customerName: job.customerName || "",
    phone: job.phone,
    copies: job.copies,
    color: job.color,
    sides: job.sides,
    paper: job.paper,
    note: job.note,
    filesDeleted,
    autoDeleted: Boolean(job.autoDeleted || (!job.filesDeleted && expired)),
    files: (job.files || []).map((f) => ({
      name: f.name,
      type: f.type,
      size: f.size,
      backend: f.backend || "blobs",
      chunks: f.chunks || 0,
    })),
  };
}

export default async (req: Request, context: Context) => {
  const url = new URL(req.url);
  const method = req.method.toUpperCase();
  const path = url.pathname.replace(/^\/api/, "") || "/";

  try {
    /* ---------- HEALTH / STORAGE INFO ---------- */
    if (path === "/health" && method === "GET") {
      return json({
        ok: true,
        storageBackend: activeStorageBackend(),
        maxStorageGb: getMaxStorageGb(),
        maxFileBytes: activeStorageBackend() === "r2" ? MAX_R2_SINGLE_FILE_BYTES : getMaxStorageBytes(),
        chunkBytes: BLOB_CHUNK_BYTES,
        fileTtlHours: 24,
      });
    }

    /* ---------- AUTH ---------- */
    if (path === "/auth/signup" && method === "POST") {
      const body = await readJson(req);
      if (!body) return err(400, "Invalid request.");
      const email = normalizeEmail(body.email);
      const password = String(body.password || "");
      const name = String(body.name || "").trim().slice(0, 80);
      if (!email || !email.includes("@")) return err(400, "Enter a valid email address.");
      if (password.length < 6) return err(400, "Password must be at least 6 characters.");

      const userKey = `users/${sha256(email)}`;
      const existing = await store().get(userKey, { type: "json" });
      if (existing) return err(409, "An account with this email already exists. Please log in instead.");

      const { salt, hash } = hashPassword(password);
      const user: UserRecord = { email, name, salt, hash, createdMs: Date.now() };
      await store().setJSON(userKey, user);

      // Return signedIn: false so the user follows the requested flow: Sign up -> Log in -> Name & Shop -> Generate QR
      return json({ ok: true, signedIn: false, email }, 201);
    }

    if (path === "/auth/login" && method === "POST") {
      const body = await readJson(req);
      if (!body) return err(400, "Invalid request.");
      const email = normalizeEmail(body.email);
      const password = String(body.password || "");
      if (!email || !password) return err(400, "Enter your email and password.");

      const user = (await store().get(`users/${sha256(email)}`, { type: "json" })) as UserRecord | null;
      if (!user) return err(401, "Incorrect email or password.");
      const check = hashPassword(password, user.salt);
      if (!safeEqualHex(check.hash, user.hash)) return err(401, "Incorrect email or password.");

      const cookie = await createSession(req, email);
      return json({ signedIn: true }, 200, { "Set-Cookie": cookie });
    }

    if (path === "/auth/logout" && method === "POST") {
      const token = parseCookies(req)[SESSION_COOKIE];
      if (token) await store().delete(`sessions/${sha256(token)}`).catch(() => {});
      return new Response(null, {
        status: 204,
        headers: { "Set-Cookie": makeSessionCookie(req, "", 0) },
      });
    }

    /* ---------- SHOPKEEPER SHOP ---------- */
    if (path === "/shop" && method === "GET") {
      const user = await getSessionUser(req);
      if (!user) return err(401, "Please log in.");
      const shop = user.shopId
        ? ((await store().get(`shops/${user.shopId}`, { type: "json" })) as ShopRecord | null)
        : null;
      const usedBytes = shop ? await computeTotalActiveBytes(shop.id) : 0;
      return json({
        email: user.email,
        name: user.name,
        shop: shop ? { id: shop.id, shopName: shop.shopName, ownerName: shop.ownerName } : null,
        storage: {
          backend: activeStorageBackend(),
          usedBytes,
          maxBytes: getMaxStorageBytes(),
          maxGb: getMaxStorageGb(),
        },
      });
    }

    if (path === "/shop" && method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return err(401, "Please log in.");
      const body = await readJson(req);
      const ownerName = String(body?.ownerName || user.name || "").trim().slice(0, 80);
      const shopName = String(body?.shopName || "").trim().slice(0, 80);
      if (!ownerName) return err(400, "Enter your name.");
      if (!shopName) return err(400, "Enter your shop name.");

      if (user.shopId) {
        const existingShop = (await store().get(`shops/${user.shopId}`, { type: "json" })) as ShopRecord | null;
        if (existingShop) {
          existingShop.ownerName = ownerName;
          existingShop.shopName = shopName;
          await store().setJSON(`shops/${existingShop.id}`, existingShop);
          user.name = ownerName;
          await store().setJSON(`users/${sha256(user.email)}`, user);
          return json({ id: existingShop.id, shopName: existingShop.shopName, ownerName: existingShop.ownerName }, 200);
        }
      }

      const id = crypto.randomBytes(6).toString("hex");
      const shop: ShopRecord = {
        id,
        shopName,
        ownerName,
        ownerEmail: user.email,
        createdMs: Date.now(),
      };
      await store().setJSON(`shops/${id}`, shop);
      user.name = ownerName;
      user.shopId = id;
      await store().setJSON(`users/${sha256(user.email)}`, user);
      return json({ id: shop.id, shopName: shop.shopName, ownerName: shop.ownerName }, 201);
    }

    /* ---------- PUBLIC SHOP INFO (QR LANDING) ---------- */
    let m = /^\/shops\/([a-z0-9_-]{4,40})$/i.exec(path);
    if (m && method === "GET") {
      const shop = (await store().get(`shops/${m[1]}`, { type: "json" })) as ShopRecord | null;
      if (!shop) return err(404, "This shop QR is not active.");
      const backend = activeStorageBackend();
      return json({
        id: shop.id,
        shopName: shop.shopName,
        storageBackend: backend,
        maxStorageGb: getMaxStorageGb(),
        maxFileBytes: backend === "r2" ? MAX_R2_SINGLE_FILE_BYTES : getMaxStorageBytes(),
        chunkBytes: BLOB_CHUNK_BYTES,
        fileTtlHours: 24,
      });
    }

    /* ---------- JOBS LIST / CREATE ---------- */
    m = /^\/shops\/([a-z0-9_-]{4,40})\/jobs$/i.exec(path);
    if (m && method === "GET") {
      const shopId = m[1];
      const user = await getSessionUser(req);
      if (!user || user.shopId !== shopId) return err(401, "Please log in.");

      const limit = Math.max(1, Math.min(1000, parseInt(url.searchParams.get("limit") || "200", 10) || 200));
      const s = store();
      const entries: Array<{ key: string; job: JobRecord }> = [];
      for await (const page of s.list({ prefix: `jobs/${shopId}/`, paginate: true })) {
        const fetched = await Promise.all(
          page.blobs.map(async (b) => ({
            key: b.key,
            job: (await s.get(b.key, { type: "json" })) as JobRecord | null,
          }))
        );
        for (const item of fetched) {
          if (item.job) entries.push({ key: item.key, job: item.job });
        }
      }

      // Lazy on-access 24h auto-delete for uploaded files ONLY.
      const expiredToClean = entries.filter(
        (entry) => isJobExpired(entry.job) && (entry.job.status === "draft" || !entry.job.filesDeleted)
      );
      if (expiredToClean.length) {
        context.waitUntil(
          Promise.allSettled(expiredToClean.slice(0, 10).map((entry) => expireSingleJob(entry.key, entry.job)))
        );
      }

      let usedBytes = 0;
      for (const entry of entries) usedBytes += activeJobBytes(entry.job);

      const jobs = entries
        .map((entry) => entry.job)
        .filter((j) => j.status !== "draft")
        .sort((a, b) => b.createdMs - a.createdMs)
        .slice(0, limit)
        .map(publicJob);

      return json({
        jobs,
        storage: {
          backend: activeStorageBackend(),
          usedBytes,
          maxBytes: getMaxStorageBytes(),
          maxGb: getMaxStorageGb(),
        },
      });
    }

    if (m && method === "POST") {
      const shopId = m[1];
      const shop = (await store().get(`shops/${shopId}`, { type: "json" })) as ShopRecord | null;
      if (!shop) return err(404, "This shop QR is not active.");

      const body = await readJson(req);
      if (!body || !Array.isArray(body.files) || !body.files.length) {
        return err(400, "Add at least one file to print.");
      }
      if (body.files.length > MAX_FILES_PER_JOB) {
        return err(400, `Maximum ${MAX_FILES_PER_JOB} files per request.`);
      }

      const backend = activeStorageBackend();
      const maxStorageBytes = getMaxStorageBytes();
      const maxSingleBytes = backend === "r2" ? MAX_R2_SINGLE_FILE_BYTES : maxStorageBytes;
      const files: JobFile[] = [];
      let totalNewBytes = 0;

      for (const rawFile of body.files) {
        const f = rawFile as Record<string, unknown>;
        const name = sanitizeFileName(String(f?.name || "file"));
        const type = normalizeMime(String(f?.type || ""), name);
        const size = Number(f?.size || 0);
        if (!type) return err(400, `Unsupported file type: ${name}`);
        if (!Number.isFinite(size) || size <= 0) return err(400, `Empty or invalid file: ${name}`);
        if (size > maxSingleBytes) {
          return err(413, `${name} exceeds the maximum supported file size.`);
        }
        totalNewBytes += size;
        files.push({ name, type, size, backend, chunks: 0, uploaded: false });
      }

      const currentUsed = await computeTotalActiveBytes();
      if (currentUsed + totalNewBytes > maxStorageBytes) {
        return err(
          507,
          `Storage limit (${getMaxStorageGb()} GB) is currently full. Ask the shopkeeper to wait for the 24-hour auto-cleanup or delete printed files.`
        );
      }

      const jobId = crypto.randomBytes(6).toString("hex");
      const receipt = crypto.randomBytes(24).toString("hex");
      const copies = Math.max(1, Math.min(500, parseInt(String(body.copies || "1"), 10) || 1));
      const color = body.color === "color" ? "color" : "bw";
      const sides = body.sides === "double" ? "double" : "single";
      const paper = ["A4", "A3", "Legal", "Photo 4x6"].includes(String(body.paper || "")) ? String(body.paper) : "A4";
      const customerName = String(body.customerName || "").trim().slice(0, 60);
      const phone = String(body.phone || "").trim().slice(0, 24);
      const note = String(body.note || "").trim().slice(0, 500);

      const uploads = files.map((file, index) => {
        const target = getUploadTarget(shopId, jobId, index, file.name);
        file.backend = target.backend;
        file.r2Key = target.r2Key;
        return {
          index,
          backend: target.backend,
          uploadUrl: target.uploadUrl,
          chunkBytes: BLOB_CHUNK_BYTES,
        };
      });

      const job: JobRecord = {
        id: jobId,
        shopId,
        status: "draft",
        createdMs: Date.now(),
        customerName,
        phone,
        copies,
        color,
        sides,
        paper,
        note,
        receiptHash: sha256(receipt),
        files,
        filesDeleted: false,
      };
      await store().setJSON(`jobs/${shopId}/${jobId}`, job);
      return json({ id: jobId, receipt, backend, chunkBytes: BLOB_CHUNK_BYTES, uploads }, 201);
    }

    /* ---------- UPLOAD CHUNK (BLOBS) OR CONFIRM DIRECT UPLOAD (R2) ---------- */
    m = /^\/shops\/([a-z0-9_-]{4,40})\/jobs\/([a-z0-9_-]{4,40})\/files\/(\d+)$/i.exec(path);
    if (m && method === "PUT") {
      const [, shopId, jobId, indexStr] = m;
      const fileIndex = parseInt(indexStr, 10);
      const jobKey = `jobs/${shopId}/${jobId}`;
      const job = (await store().get(jobKey, { type: "json" })) as JobRecord | null;
      if (!job) return err(404, "Upload session not found.");
      if (!validReceipt(req, job)) return err(401, "Invalid upload token.");
      if (job.status !== "draft") return err(409, "This request was already submitted.");
      const file = job.files[fileIndex];
      if (!file) return err(400, "Invalid file index.");

      // Direct Cloudflare R2 upload verification.
      if (url.searchParams.get("confirm") === "1" || file.backend === "r2") {
        if (!file.r2Key) return err(400, "Missing R2 upload target.");
        const check = await verifyR2Upload(file.r2Key);
        if (!check.exists) return err(400, "Uploaded file could not be verified in storage. Please retry.");
        if (check.size > 0) file.size = check.size;
        file.chunks = 1;
        file.uploaded = true;
        await store().setJSON(jobKey, job);
        return json({ ok: true, backend: "r2", verifiedSize: check.size });
      }

      // Netlify Blobs chunked upload (3 MB chunks bypass Netlify ~4.5 MB binary request limit).
      const chunkParam = url.searchParams.get("chunk");
      const totalParam = url.searchParams.get("total");
      const chunkIndex = chunkParam !== null ? parseInt(chunkParam, 10) : 0;
      const totalChunks = totalParam !== null ? parseInt(totalParam, 10) : 1;

      if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || !Number.isInteger(totalChunks) || totalChunks < 1 || chunkIndex >= totalChunks) {
        return err(400, "Invalid chunk parameters.");
      }

      const buf = await req.arrayBuffer();
      if (!buf.byteLength) return err(400, "Empty file chunk.");
      if (buf.byteLength > MAX_BLOB_CHUNK_BYTES) {
        return err(413, "Single upload chunk exceeded 4 MB. Please reload the page and try again.");
      }

      await store().set(blobChunkKey(shopId, jobId, fileIndex, chunkIndex), buf);

      if (chunkIndex === totalChunks - 1) {
        file.backend = "blobs";
        file.chunks = totalChunks;
        file.uploaded = true;
        await store().setJSON(jobKey, job);
      }
      return json({ ok: true, backend: "blobs", chunk: chunkIndex, total: totalChunks });
    }

    /* ---------- GET SINGLE BLOB CHUNK (FOR >18 MB DOWNLOADS & WEB SHARE) ---------- */
    const cm = /^\/shops\/([a-z0-9_-]{4,40})\/jobs\/([a-z0-9_-]{4,40})\/files\/(\d+)\/chunks\/(\d+)$/i.exec(path);
    if (cm && method === "GET") {
      const [, shopId, jobId, indexStr, chunkStr] = cm;
      const fileIndex = parseInt(indexStr, 10);
      const chunkIndex = parseInt(chunkStr, 10);
      const job = (await store().get(`jobs/${shopId}/${jobId}`, { type: "json" })) as JobRecord | null;
      if (!job) return err(404, "Request not found.");

      const user = await getSessionUser(req);
      const allowed = (user && user.shopId === shopId) || validReceipt(req, job);
      if (!allowed) return err(401, "Please log in to download this file.");

      const file = job.files[fileIndex];
      if (!file || job.filesDeleted) return err(404, "This file is no longer available.");
      if (isJobExpired(job)) {
        context.waitUntil(expireSingleJob(`jobs/${shopId}/${jobId}`, job));
        return err(410, "These files were automatically deleted after 24 hours.");
      }
      if (chunkIndex < 0 || chunkIndex >= (file.chunks || 0)) return err(404, "Chunk not found.");

      const part = await store().get(blobChunkKey(shopId, jobId, fileIndex, chunkIndex), { type: "arrayBuffer" });
      if (!part) return err(404, "Missing file chunk.");

      return new Response(part, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "private, max-age=300",
        },
      });
    }

    /* ---------- DOWNLOAD / VIEW FILE (R2 REDIRECT OR BLOBS STREAM) ---------- */
    if (m && method === "GET") {
      const [, shopId, jobId, indexStr] = m;
      const fileIndex = parseInt(indexStr, 10);
      const job = (await store().get(`jobs/${shopId}/${jobId}`, { type: "json" })) as JobRecord | null;
      if (!job) return err(404, "Request not found.");

      const user = await getSessionUser(req);
      const allowed = (user && user.shopId === shopId) || validReceipt(req, job);
      if (!allowed) return err(401, "Please log in to view this file.");

      const file = job.files[fileIndex];
      if (!file || job.filesDeleted) return err(404, "This file is no longer available.");
      if (isJobExpired(job)) {
        context.waitUntil(expireSingleJob(`jobs/${shopId}/${jobId}`, job));
        return err(410, "These files were automatically deleted after 24 hours.");
      }

      const asDownload = url.searchParams.get("download") === "1";
      const safeName = sanitizeFileName(file.name);

      if (url.searchParams.get("meta") === "1") {
        if (file.backend === "r2" && file.r2Key) {
          return json({
            backend: "r2",
            url: getR2DownloadUrl(file.r2Key, safeName, file.type, asDownload),
            name: safeName,
            type: file.type,
            size: file.size,
            chunks: 1,
          });
        }
        return json({
          backend: "blobs",
          name: safeName,
          type: file.type,
          size: file.size,
          chunks: file.chunks || 0,
        });
      }

      if (file.backend === "r2" && file.r2Key) {
        const signedUrl = getR2DownloadUrl(file.r2Key, safeName, file.type, asDownload);
        if (url.searchParams.get("json") === "1") {
          return json({ url: signedUrl, name: safeName, type: file.type, size: file.size });
        }
        return new Response(null, {
          status: 302,
          headers: {
            Location: signedUrl,
            "Cache-Control": "no-store",
          },
        });
      }

      if (!file.chunks) return err(404, "This file is no longer available.");
      if (file.size > MAX_STREAM_DOWNLOAD_BYTES) {
        return err(413, "This file is larger than 18 MB; use chunked download.", {
          useChunks: true,
          chunks: file.chunks,
          size: file.size,
          type: file.type,
          name: safeName,
        });
      }

      const disp = asDownload ? "attachment" : "inline";
      const s = store();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            for (let c = 0; c < file.chunks; c++) {
              const part = await s.get(blobChunkKey(shopId, jobId, fileIndex, c), { type: "arrayBuffer" });
              if (!part) {
                controller.error(new Error("Missing file chunk."));
                return;
              }
              controller.enqueue(new Uint8Array(part));
            }
            controller.close();
          } catch (e) {
            controller.error(e);
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": file.type || "application/octet-stream",
          "Content-Length": String(file.size),
          "Content-Disposition": `${disp}; filename="${safeName}"`,
          "Cache-Control": "private, max-age=300",
        },
      });
    }

    /* ---------- SUBMIT JOB ---------- */
    m = /^\/shops\/([a-z0-9_-]{4,40})\/jobs\/([a-z0-9_-]{4,40})\/submit$/i.exec(path);
    if (m && method === "POST") {
      const [, shopId, jobId] = m;
      const jobKey = `jobs/${shopId}/${jobId}`;
      const job = (await store().get(jobKey, { type: "json" })) as JobRecord | null;
      if (!job) return err(404, "Upload session not found.");
      if (!validReceipt(req, job)) return err(401, "Invalid upload token.");
      if (job.files.some((f) => !f.uploaded)) {
        return err(409, "Some files did not finish uploading. Please tap Send again.");
      }

      job.status = "new";
      job.createdMs = Date.now(); // Start the 24-hour auto-delete clock upon submission.
      await store().setJSON(jobKey, job);
      return json({
        ok: true,
        id: job.id,
        status: job.status,
        expiresAtMs: job.createdMs + FILE_TTL_MS,
      });
    }

    /* ---------- DELETE JOB FILES EARLY (MANUAL) ---------- */
    m = /^\/shops\/([a-z0-9_-]{4,40})\/jobs\/([a-z0-9_-]{4,40})\/files$/i.exec(path);
    if (m && method === "DELETE") {
      const [, shopId, jobId] = m;
      const user = await getSessionUser(req);
      if (!user || user.shopId !== shopId) return err(401, "Please log in.");

      const jobKey = `jobs/${shopId}/${jobId}`;
      const job = (await store().get(jobKey, { type: "json" })) as JobRecord | null;
      if (!job) return err(404, "Request not found.");

      await deleteAllJobFiles(shopId, job);
      job.filesDeleted = true;
      job.autoDeleted = false;
      job.files = job.files.map((f) => ({ ...f, chunks: 0, r2Key: undefined, uploaded: false }));
      await store().setJSON(jobKey, job);
      return json({ ok: true });
    }

    /* ---------- JOB STATUS GET / PATCH ---------- */
    m = /^\/shops\/([a-z0-9_-]{4,40})\/jobs\/([a-z0-9_-]{4,40})$/i.exec(path);
    if (m && method === "GET") {
      const [, shopId, jobId] = m;
      const job = (await store().get(`jobs/${shopId}/${jobId}`, { type: "json" })) as JobRecord | null;
      if (!job) return err(404, "Request not found.");
      const user = await getSessionUser(req);
      const allowed = (user && user.shopId === shopId) || validReceipt(req, job);
      if (!allowed) return err(401, "Unauthorized.");
      const expired = isJobExpired(job);
      return json({
        status: job.status,
        filesDeleted: job.filesDeleted || expired,
        autoDeleted: Boolean(job.autoDeleted || (!job.filesDeleted && expired)),
        expiresAtMs: job.createdMs + FILE_TTL_MS,
      });
    }

    if (m && method === "PATCH") {
      const [, shopId, jobId] = m;
      const user = await getSessionUser(req);
      if (!user || user.shopId !== shopId) return err(401, "Please log in.");

      const body = await readJson(req);
      const status = String(body?.status || "");
      if (!ALLOWED_STATUSES.has(status)) return err(400, "Invalid status.");

      const jobKey = `jobs/${shopId}/${jobId}`;
      const job = (await store().get(jobKey, { type: "json" })) as JobRecord | null;
      if (!job) return err(404, "Request not found.");
      job.status = status as JobRecord["status"];
      await store().setJSON(jobKey, job);
      return json({ ok: true, status: job.status });
    }

    return err(404, "Not found.");
  } catch (error) {
    console.error("Print-it API error:", error);
    return err(500, "Print-it ran into a temporary server issue. Please try again.");
  }
};

export const config: Config = {
  path: "/api/*",
};
