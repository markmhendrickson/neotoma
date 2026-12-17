import { createHash } from "node:crypto";
import { resolveCliRequestAuth } from "../shared/api_client.js";

/** Upload a source directly when the API cannot read the caller's file path. */
export async function uploadSourceFile(options: {
  baseUrl: string;
  token?: string;
  bytes: Buffer;
  filename: string;
  mimeType: string;
  idempotencyKey?: string;
}): Promise<Record<string, unknown>> {
  const base = options.baseUrl.replace(/\/$/, "");
  const infoResponse = await fetch(`${base}/server-info`);
  if (!infoResponse.ok) throw new Error("Could not read the server upload limit.");
  const info = (await infoResponse.json()) as { max_upload_bytes?: unknown };
  const limit = info.max_upload_bytes;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error("The server did not report a usable max_upload_bytes limit.");
  }
  if (options.bytes.length > limit) {
    throw new Error(
      `File exceeds the upload limit of ${limit} bytes. Use a smaller file; resumable uploads are not available.`
    );
  }
  const form = new FormData();
  form.append(
    "file",
    new Blob([options.bytes as BlobPart], { type: options.mimeType }),
    options.filename
  );
  const request = new Request(`${base}/sources/upload`, { method: "POST", body: form });
  const body = new Uint8Array(await request.arrayBuffer());
  const digest = createHash("sha256").update(body).digest("base64");
  const auth = await resolveCliRequestAuth({ token: options.token });
  const response = await auth.fetch(request.url, {
    method: "POST",
    headers: {
      ...auth.headers,
      "Content-Type": request.headers.get("content-type")!,
      "Content-Digest": `sha-256=:${digest}:`,
      ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}),
    },
    body: body as BodyInit,
  });
  const result = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(`Failed to upload file: ${JSON.stringify(result)}`);
  return result;
}

/**
 * Present an upload result in the unstructured `/store` response shape, so a
 * file-only `neotoma store --file-path` prints the same fields whether the
 * bytes went to a local `/store` or a remote `/sources/upload`. An upload never
 * extracts entities, as file-only `/store` does not.
 */
export function uploadResultAsStoreResult(
  upload: Record<string, unknown>
): Record<string, unknown> {
  return {
    source_id: upload.source_id,
    content_hash: upload.content_hash,
    file_size: upload.file_size,
    deduplicated: upload.deduplicated,
    bytes_restored: upload.bytes_restored ?? false,
    entities_created: 0,
    observations_created: 0,
  };
}
