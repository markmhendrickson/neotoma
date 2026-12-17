import { createHash } from "node:crypto";
import { resolveCliRequestAuth } from "../shared/api_client.js";

const SERVER_INFO_TIMEOUT_MS = 10_000;

/**
 * Read the server's advertised `max_upload_bytes`. Returns null when the
 * server does not answer or does not report a usable positive integer.
 */
export async function readServerUploadLimit(baseUrl: string): Promise<number | null> {
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/server-info`, {
      signal: AbortSignal.timeout(SERVER_INFO_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const limit = ((await response.json()) as { max_upload_bytes?: unknown }).max_upload_bytes;
    return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : null;
  } catch {
    return null;
  }
}

function uploadLimitMessage(limit: number): string {
  return `File exceeds the upload limit of ${limit} bytes. Use a smaller file; resumable uploads are not available.`;
}

/**
 * Choose how a CLI file reaches the server, independent of the URL hostname
 * (a remote API reached through a localhost tunnel cannot read local paths).
 * Bytes go by multipart whenever the file fits the advertised limit. Only a
 * loopback URL may fall back to sending the file path, for a file above the
 * limit or a server that advertises no limit; any other URL is refused.
 */
export async function chooseFileTransport(options: {
  baseUrl: string;
  fileSize: number;
  loopback: boolean;
}): Promise<{ kind: "multipart"; maxUploadBytes: number } | { kind: "path" }> {
  const limit = await readServerUploadLimit(options.baseUrl);
  if (limit !== null && options.fileSize <= limit) {
    return { kind: "multipart", maxUploadBytes: limit };
  }
  if (options.loopback) return { kind: "path" };
  if (limit === null) {
    throw new Error("The server did not report a usable max_upload_bytes limit.");
  }
  throw new Error(uploadLimitMessage(limit));
}

/** Upload a source's bytes to POST /sources/upload as multipart. */
export async function uploadSourceFile(options: {
  baseUrl: string;
  token?: string;
  bytes: Buffer;
  filename: string;
  mimeType: string;
  idempotencyKey?: string;
  /** Limit already read from /server-info; read again when omitted. */
  maxUploadBytes?: number;
}): Promise<Record<string, unknown>> {
  const base = options.baseUrl.replace(/\/$/, "");
  const limit = options.maxUploadBytes ?? (await readServerUploadLimit(base));
  if (limit === null) {
    throw new Error("The server did not report a usable max_upload_bytes limit.");
  }
  if (options.bytes.length > limit) throw new Error(uploadLimitMessage(limit));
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
