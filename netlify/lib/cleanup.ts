import { deleteR2File } from "./storage.ts";
import { FILE_TTL_MS, blobChunkKey, getPrintStore, type StorageBackend } from "./storage.ts";

export interface CleanupJobFile {
  name: string;
  type: string;
  size: number;
  backend?: StorageBackend;
  chunks: number;
  r2Key?: string;
  uploaded: boolean;
}

export interface CleanupJobRecord {
  id: string;
  shopId: string;
  status: "draft" | "new" | "approved" | "printed" | "rejected";
  createdMs: number;
  files: CleanupJobFile[];
  filesDeleted: boolean;
  autoDeleted?: boolean;
}

export function isJobExpired(job: { createdMs: number }, now = Date.now()): boolean {
  return now - job.createdMs >= FILE_TTL_MS;
}

async function deleteBlobKeysInBatches(keys: string[]) {
  const s = getPrintStore();
  const batchSize = 20;
  for (let i = 0; i < keys.length; i += batchSize) {
    await Promise.all(keys.slice(i, i + batchSize).map((k) => s.delete(k).catch(() => {})));
  }
}

/**
 * Deletes ONLY the uploaded file data (R2 objects and/or Netlify Blobs chunks) for a job.
 * Never touches user accounts (`users/`), shops (`shops/`), or login sessions (`sessions/`).
 */
export async function deleteAllJobFiles(shopId: string, job: CleanupJobRecord): Promise<number> {
  const s = getPrintStore();
  let deletedCount = 0;

  // 1. Delete any Cloudflare R2 objects attached to this job.
  const r2Keys = (job.files || [])
    .map((f) => f?.r2Key)
    .filter((k): k is string => Boolean(k));
  if (r2Keys.length) {
    await Promise.all(r2Keys.map((k) => deleteR2File(k).catch(() => false)));
    deletedCount += r2Keys.length;
  }

  // 2. Delete known Netlify Blobs chunks + list by prefix to catch interrupted/orphaned chunks.
  const keySet = new Set<string>();
  for (let i = 0; i < (job.files || []).length; i++) {
    const count = job.files[i]?.chunks || 0;
    for (let c = 0; c < count; c++) {
      keySet.add(blobChunkKey(shopId, job.id, i, c));
    }
  }
  const prefix = `chunks/${shopId}/${job.id}/`;
  for await (const page of s.list({ prefix, paginate: true })) {
    for (const blob of page.blobs) keySet.add(blob.key);
  }

  const keys = Array.from(keySet);
  if (keys.length) {
    await deleteBlobKeysInBatches(keys);
    deletedCount += keys.length;
  }
  return deletedCount;
}

export async function expireSingleJob(jobKey: string, job: CleanupJobRecord): Promise<boolean> {
  const s = getPrintStore();
  if (job.status === "draft") {
    await deleteAllJobFiles(job.shopId, job);
    await s.delete(jobKey).catch(() => {});
    return true;
  }
  if (job.filesDeleted) return false;

  await deleteAllJobFiles(job.shopId, job);
  const updated: CleanupJobRecord = {
    ...job,
    filesDeleted: true,
    autoDeleted: true,
    files: (job.files || []).map((f) => ({
      ...f,
      chunks: 0,
      r2Key: undefined,
      uploaded: false,
    })),
  };
  await s.setJSON(jobKey, updated);
  return true;
}

/**
 * Hourly scheduled cleanup for UPLOADED FILES ONLY (older than 24 hours).
 * Login storage (`users/`, `shops/`, `sessions/`) is NEVER modified or deleted here.
 */
export async function runScheduledFileCleanup(budgetMs = 24000) {
  const startedAt = Date.now();
  const now = startedAt;
  const s = getPrintStore();
  let expiredJobs = 0;
  let removedDrafts = 0;

  for await (const page of s.list({ prefix: "jobs/", paginate: true })) {
    if (Date.now() - startedAt > budgetMs) break;
    for (const blob of page.blobs) {
      if (Date.now() - startedAt > budgetMs) break;
      const job = (await s.get(blob.key, { type: "json" })) as CleanupJobRecord | null;
      if (!job || !isJobExpired(job, now)) continue;
      if (job.status === "draft") {
        await expireSingleJob(blob.key, job);
        removedDrafts++;
      } else if (!job.filesDeleted) {
        await expireSingleJob(blob.key, job);
        expiredJobs++;
      }
    }
  }

  return { expiredJobs, removedDrafts, elapsedMs: Date.now() - startedAt };
}
