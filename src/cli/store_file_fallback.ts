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

/**
 * POST /store, resending a local file as bytes when the server refuses its path.
 * Every command that sends `file_path` goes through here. Reference storage and
 * files too large for the body keep the server's error for the caller to report.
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
  // Size first: reading a huge file would exhaust memory before the limit applied.
  if ((await fs.stat(filePath)).size > MAX_UPLOAD_BYTES) return result;
  const bytes = await fs.readFile(filePath);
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
