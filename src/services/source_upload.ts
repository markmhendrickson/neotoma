import { createHash, timingSafeEqual } from "node:crypto";
import { basename, extname } from "node:path";
import { resolveMimeTypeFromExtension } from "./raw_storage.js";
import { sniffMimeTypeFromBuffer } from "./file_text_extraction.js";
import { runtimeEnv } from "../config_embedded.js";

export const DEFAULT_MAX_UPLOAD_BYTES = 64 * 1024 * 1024;

export function maxUploadBytes(): number {
  const value = Number(runtimeEnv().NEOTOMA_MAX_UPLOAD_BYTES);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MAX_UPLOAD_BYTES;
}

export class SourceUploadError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 400
  ) {
    super(message);
  }
}

/** Verify the digest over the exact multipart bytes, before a source write. */
export function verifyUploadDigest(
  body: Buffer,
  header: string | undefined,
  signed: boolean
): void {
  if (!header && !signed) return;
  const match = /^sha-256=:([A-Za-z0-9+/]{43}=):$/.exec(header ?? "");
  if (!match) {
    throw new SourceUploadError(
      "INVALID_CONTENT_DIGEST",
      "A signed upload requires a valid whole-request Content-Digest."
    );
  }
  const expected = Buffer.from(match[1], "base64");
  const actual = createHash("sha256").update(body).digest();
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new SourceUploadError(
      "INVALID_CONTENT_DIGEST",
      "Upload Content-Digest does not match the request bytes."
    );
  }
}

export interface UploadedFile {
  bytes: Buffer;
  filename: string;
  mimeType: string;
}

/** Parse one FormData file part without copying its payload into another buffer. */
export function parseUploadedFile(
  body: Buffer,
  contentType: string,
  limit = maxUploadBytes()
): UploadedFile {
  const boundaryMatch = /^multipart\/form-data\s*;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(
    contentType
  );
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary || boundary.length > 200) {
    throw new SourceUploadError(
      "INVALID_MULTIPART",
      "Upload requires multipart/form-data with a boundary."
    );
  }
  const opening = Buffer.from(`--${boundary}\r\n`);
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  if (!body.subarray(0, opening.length).equals(opening)) {
    throw new SourceUploadError("INVALID_MULTIPART", "Invalid multipart opening boundary.");
  }
  const headerEnd = body.indexOf("\r\n\r\n", opening.length);
  if (headerEnd < 0 || headerEnd - opening.length > 8192) {
    throw new SourceUploadError("INVALID_MULTIPART", "Invalid multipart file headers.");
  }
  const headerText = body.toString("utf8", opening.length, headerEnd);
  const disposition =
    /^content-disposition:\s*form-data;\s*name="file";\s*filename="([^"]*)"\s*$/im.exec(headerText);
  if (!disposition) {
    throw new SourceUploadError("INVALID_MULTIPART", "Upload requires one file field named file.");
  }
  const start = headerEnd + 4;
  const end = body.indexOf(delimiter, start);
  if (
    end < 0 ||
    (!body.subarray(end + delimiter.length).equals(Buffer.from("--\r\n")) &&
      !body.subarray(end + delimiter.length).equals(Buffer.from("--")))
  ) {
    throw new SourceUploadError(
      "INVALID_MULTIPART",
      "Upload requires exactly one complete file part."
    );
  }
  if (end - start > limit) {
    throw new SourceUploadError(
      "UPLOAD_TOO_LARGE",
      `File exceeds the upload limit of ${limit} bytes. Use a smaller file; resumable uploads are not available.`,
      413
    );
  }
  const filename = basename(disposition[1].replace(/\\/g, "/")) || "upload";
  const bytes = body.subarray(start, end);
  const mimeType =
    sniffMimeTypeFromBuffer(bytes) ?? resolveMimeTypeFromExtension(extname(filename));
  return { bytes, filename, mimeType };
}
