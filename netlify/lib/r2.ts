import crypto from "node:crypto";

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint: string; // e.g. https://<accountId>.r2.cloudflarestorage.com
  host: string;
  region: string;
}

function getEnv(name: string): string {
  try {
    return (Netlify.env.get(name) || "").trim();
  } catch {
    return (process.env[name] || "").trim();
  }
}

export function getR2Config(): R2Config | null {
  const accountId = getEnv("R2_ACCOUNT_ID");
  const accessKeyId = getEnv("R2_ACCESS_KEY_ID");
  const secretAccessKey = getEnv("R2_SECRET_ACCESS_KEY");
  const bucket = getEnv("R2_BUCKET_NAME");
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;

  const rawEndpoint = getEnv("R2_ENDPOINT") || `https://${accountId}.r2.cloudflarestorage.com`;
  const endpoint = rawEndpoint.replace(/\/+$/, "");
  const parsed = new URL(endpoint);
  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket,
    endpoint,
    host: parsed.host,
    region: getEnv("R2_REGION") || "auto",
  };
}

export function isR2Configured(): boolean {
  return getR2Config() !== null;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    "%" + ch.charCodeAt(0).toString(16).toUpperCase()
  );
}

function encodeS3Path(bucket: string, key: string): string {
  const safeKey = key
    .split("/")
    .map((segment) => encodeRfc3986(segment))
    .join("/");
  return `/${encodeRfc3986(bucket)}/${safeKey}`;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function formatAmzDate(date = new Date()) {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso, // YYYYMMDDTHHMMSSZ
    dateStamp: iso.slice(0, 8), // YYYYMMDD
  };
}

function deriveSigningKey(secretKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmac("AWS4" + secretKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  return hmac(kService, "aws4_request");
}

function canonicalQuery(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

export function presignR2Url(
  method: "PUT" | "GET" | "HEAD",
  key: string,
  expiresSec = 900,
  extraQuery: Record<string, string> = {}
): string {
  const cfg = getR2Config();
  if (!cfg) throw new Error("Cloudflare R2 is not configured.");

  const { amzDate, dateStamp } = formatAmzDate();
  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const canonicalUri = encodeS3Path(cfg.bucket, key);

  const queryParams: Record<string, string> = {
    ...extraQuery,
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${cfg.accessKeyId}/${credentialScope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(Math.max(1, Math.min(604800, Math.floor(expiresSec)))),
    "X-Amz-SignedHeaders": "host",
  };

  const cQuery = canonicalQuery(queryParams);
  const canonicalHeaders = `host:${cfg.host}\n`;
  const canonicalRequest = [
    method,
    canonicalUri,
    cQuery,
    canonicalHeaders,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = deriveSigningKey(cfg.secretAccessKey, dateStamp, cfg.region);
  const signature = crypto.createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  return `${cfg.endpoint}${canonicalUri}?${cQuery}&X-Amz-Signature=${signature}`;
}

export function presignPutUrl(key: string, expiresSec = 3600): string {
  return presignR2Url("PUT", key, expiresSec);
}

export function presignGetUrl(
  key: string,
  fileName: string,
  contentType: string,
  asDownload: boolean,
  expiresSec = 900
): string {
  const safeName = (fileName || "file").replace(/[\r\n"]/g, "").trim() || "file";
  const disp = asDownload ? "attachment" : "inline";
  return presignR2Url("GET", key, expiresSec, {
    "response-content-type": contentType || "application/octet-stream",
    "response-content-disposition": `${disp}; filename="${safeName}"`,
  });
}

export async function deleteR2Object(key: string): Promise<boolean> {
  const cfg = getR2Config();
  if (!cfg) return false;

  const { amzDate, dateStamp } = formatAmzDate();
  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const canonicalUri = encodeS3Path(cfg.bucket, key);
  const payloadHash = sha256Hex("");

  const canonicalHeaders = `host:${cfg.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = [
    "DELETE",
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = deriveSigningKey(cfg.secretAccessKey, dateStamp, cfg.region);
  const signature = crypto.createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
  const auth = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(`${cfg.endpoint}${canonicalUri}`, {
    method: "DELETE",
    headers: {
      Host: cfg.host,
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      Authorization: auth,
    },
  });
  return res.ok || res.status === 204 || res.status === 404;
}

export async function headR2Object(key: string): Promise<{ exists: boolean; size: number }> {
  const url = presignR2Url("HEAD", key, 120);
  const res = await fetch(url, { method: "HEAD" });
  if (!res.ok) return { exists: false, size: 0 };
  const len = Number(res.headers.get("content-length") || "0");
  return { exists: true, size: Number.isFinite(len) ? len : 0 };
}
