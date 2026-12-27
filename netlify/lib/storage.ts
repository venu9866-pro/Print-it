import { getStore } from "@netlify/blobs";
import { deleteR2Object, headR2Object, isR2Configured, presignGetUrl, presignPutUrl } from "./r2.ts";

export const STORE_NAME = "printit-world-data";
export const FILE_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours (uploaded files ONLY)
export const BLOB_CHUNK_BYTES = 3 * 1024 * 1024; // 3 MB chunks safely under Netlify ~4.5 MB binary / 6 MB request cap
export const MAX_BLOB_CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_STREAM_DOWNLOAD_BYTES = 18 * 1024 * 1024; // Under Netlify's 20 MB streamed response cap
export const MAX_R2_SINGLE_FILE_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB single PUT limit on R2

export type StorageBackend = "r2" | "blobs";

export function getMaxStorageGb(): number {
  let raw = "";
  try {
    raw = Netlify.env.get("MAX_STORAGE_GB") || "";
  } catch {
    raw = process.env.MAX_STORAGE_GB || "";
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 && n <= 1000 ? Math.floor(n) : 20;
}

export function getMaxStorageBytes(): number {
  return getMaxStorageGb() * 1024 * 1024 * 1024;
}

export function activeStorageBackend(): StorageBackend {
  return isR2Configured() ? "r2" : "blobs";
}

export function getPrintStore() {
  return getStore({ name: STORE_NAME, consistency: "strong" });
}

export function blobChunkKey(shopId: string, jobId: string, fileIndex: number, chunkIndex: number): string {
  return `chunks/${shopId}/${jobId}/${fileIndex}/${String(chunkIndex).padStart(6, "0")}`;
}

export function r2ObjectKey(shopId: string, jobId: string, fileIndex: number, fileName: string): string {
  const safe = (fileName || "file").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "file";
  return `uploads/${shopId}/${jobId}/${fileIndex}-${safe}`;
}

export function getUploadTarget(shopId: string, jobId: string, fileIndex: number, fileName: string) {
  if (isR2Configured()) {
    const key = r2ObjectKey(shopId, jobId, fileIndex, fileName);
    return {
      backend: "r2" as StorageBackend,
      r2Key: key,
      uploadUrl: presignPutUrl(key, 3600),
    };
  }
  return {
    backend: "blobs" as StorageBackend,
    r2Key: undefined,
    uploadUrl: undefined,
  };
}

export async function verifyR2Upload(key: string): Promise<{ exists: boolean; size: number }> {
  return headR2Object(key);
}

export function getR2DownloadUrl(key: string, fileName: string, contentType: string, asDownload: boolean): string {
  return presignGetUrl(key, fileName, contentType, asDownload, 900);
}

export async function deleteR2File(key: string): Promise<boolean> {
  return deleteR2Object(key);
}
