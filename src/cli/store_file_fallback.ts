import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

/** Largest file a JSON store body can carry once base64 encoded. */
const MAX_UPLOAD_BYTES = Math.floor(10 * 1024 * 1024 * 0.72);

export type StorePostResult = { data?: unknown; error?: unknown };

function isPathRefusal(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const envelope = error as { error_code?: unknown; code?: unknown; error?: unknown };
  return (
    [envelope.error_code, envelope.code].includes("ERR_FILE_PATH_IS_SERVER_LOCAL") ||
    isPathRefusal(envelope.error)
  );
}

/** Reads a regular file of at most `limit` bytes; null for anything else. */
async function readRegularFileWithin(filePath: string, limit: number): Promise<Buffer | null> {
  // Non-blocking, so opening a pipe returns instead of waiting for a writer.
  const handle = await fs.open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) return null;
    // The file can grow after the size check, so the read is capped too.
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return length > limit ? null : buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

/**
 * POST /store, resending a local file as bytes when the server refuses its path.
 * Every command that sends `file_path` goes through here. Reference storage, paths
 * that are not regular files and files too large for the body keep the server's
 * error for the caller to report.
 */
export async function postStoreWithByteFallback(
  post: (body: Record<string, unknown>) => Promise<StorePostResult>,
  body: Record<string, unknown>,
  mimeType: string
): Promise<StorePostResult> {
  const result = await post(body);
  const filePath = body.file_path;
  if (typeof filePath !== "string" || body.source_storage === "reference") return result;
  if (!isPathRefusal(result.error)) return result;
  const bytes = await readRegularFileWithin(filePath, MAX_UPLOAD_BYTES);
  if (!bytes) return result;
  const retry: Record<string, unknown> = {
    ...body,
    file_content: bytes.toString("base64"),
    mime_type: body.mime_type ?? mimeType,
    original_filename: body.original_filename ?? path.basename(filePath),
    source_storage: "inline",
  };
  delete retry.file_path;
  return post(retry);
}
