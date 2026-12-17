import { createHash, timingSafeEqual } from "node:crypto";
import { basename, extname } from "node:path";
import { resolveMimeTypeFromExtension } from "./raw_storage.js";
import { sniffMimeTypeFromBuffer } from "./file_text_extraction.js";
import { runtimeEnv } from "../config_embedded.js";
import { logger } from "../utils/logger.js";

export const DEFAULT_MAX_UPLOAD_BYTES = 64 * 1024 * 1024;

let lastInvalidLimitLogged: string | undefined;

/**
 * Effective upload limit. Unset (or blank) means the 64 MiB default. A value
 * that is set but is not a positive safe integer returns null so the caller
 * refuses uploads: a malformed setting must never raise the limit.
 */
export function maxUploadBytes(): number | null {
  const raw = runtimeEnv().NEOTOMA_MAX_UPLOAD_BYTES;
  if (raw === undefined) return DEFAULT_MAX_UPLOAD_BYTES;
  const value = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (Number.isSafeInteger(value) && value > 0) return value;
  if (lastInvalidLimitLogged !== raw) {
    lastInvalidLimitLogged = raw;
    logger.warn(
      "NEOTOMA_MAX_UPLOAD_BYTES is set but is not a positive integer; uploads are refused until it is fixed or unset."
    );
  }
  return null;
}

const DEFAULT_UPLOAD_READ_TIMEOUT_MS = 120_000;

/** How long one upload body may take to arrive; an unusable value keeps the default. */
export function uploadReadTimeoutMs(): number {
  const value = Number(runtimeEnv().NEOTOMA_UPLOAD_READ_TIMEOUT_MS);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_UPLOAD_READ_TIMEOUT_MS;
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

/** The upload limit, or a 503 refusal when NEOTOMA_MAX_UPLOAD_BYTES is invalid. */
export function requireUploadLimit(): number {
  const limit = maxUploadBytes();
  if (limit === null) {
    throw new SourceUploadError(
      "UPLOAD_LIMIT_INVALID",
      "Uploads are disabled: the server's NEOTOMA_MAX_UPLOAD_BYTES setting is invalid.",
      503
    );
  }
  return limit;
}

export interface UploadedFile {
  bytes: Buffer;
  filename: string;
  mimeType: string;
}

/** Parse one FormData file part without copying its payload into another buffer. */
export function parseUploadedFile(body: Buffer, contentType: string, limit: number): UploadedFile {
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
  const disposition = /^content-disposition:\s*form-data\s*((?:;[^\r\n]*)?)$/im.exec(headerText);
  const parameters = new Map<string, string>();
  // Each value is a token or a quoted string (RFC 2183). Inside quotes only \"
  // is an escape: a backslash elsewhere is part of a Windows-style filename.
  for (const match of (disposition?.[1] ?? "").matchAll(
    /(?:^|;)\s*([^=;\s]+)\s*=\s*(?:"((?:\\"|[^"])*)"|([^;\s"]+))\s*(?=;|$)/g
  )) {
    const name = match[1].toLowerCase();
    if (parameters.has(name)) {
      throw new SourceUploadError(
        "INVALID_MULTIPART",
        "Duplicate multipart disposition parameter."
      );
    }
    parameters.set(name, match[2]?.replace(/\\"/g, '"') ?? match[3]);
  }
  if (parameters.get("name") !== "file" || !parameters.has("filename")) {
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
  const filename = basename(parameters.get("filename")!.replace(/\\/g, "/")) || "upload";
  const bytes = body.subarray(start, end);
  // An explicit part type wins, as an explicit mime_type does on /store;
  // application/octet-stream is what clients send when they do not know.
  const declared = partContentType(headerText);
  const mimeType =
    declared ?? sniffMimeTypeFromBuffer(bytes) ?? resolveMimeTypeFromExtension(extname(filename));
  return { bytes, filename, mimeType };
}

const MIME_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/** The file part's own Content-Type, unless absent, malformed or octet-stream. */
function partContentType(headerText: string): string | undefined {
  const match = /^content-type:\s*([^;\r\n]*)/im.exec(headerText);
  const value = match?.[1].trim().toLowerCase();
  if (!value || value === "application/octet-stream" || !MIME_TYPE_PATTERN.test(value)) {
    return undefined;
  }
  return value;
}
