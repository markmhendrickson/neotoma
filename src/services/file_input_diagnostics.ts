import { runtimeEnv } from "../config_embedded.js";
import { isLoopbackHost, resolveBindHostFromEnv } from "../shared/bind_host.js";
import { isProductionEnvironment } from "../shared/environment.js";
import { getCallerOnThisMachine } from "./request_locality.js";
// File-input diagnostics for `store()` / `parse_file()` (#2325)
//
// `file_path` is resolved on the *server's* filesystem, never the caller's.
// That was tolerable while every caller was co-located with the server. Since
// the move to a hosted instance the co-located case is the exception, so the
// old failure — `File not found: <path>` — describes the wrong thing: it says
// "your file is missing" when the truth is "this parameter is server-local and
// you are not the server."
//
// This module owns the two decisions that failure needs:
//   1. Is this instance one where `file_path` can plausibly mean the caller's
//      disk? (`isFilesystemLocalToCaller`)
//   2. What should the caller be told instead? (`buildFilePathServerLocalError`)
//
// Both transports — the MCP tool in `src/server.ts` and HTTP `POST /store` in
// `src/actions.ts` — go through here so they fail identically. Divergence
// between the two is what let the HTTP path surface a bare Node `ENOENT`.
//
// Home: `docs/subsystems/errors.md` § `ERR_FILE_PATH_IS_SERVER_LOCAL`.

/**
 * Structured error codes emitted by the file-input path.
 *
 * `ERR_FILE_PATH_IS_SERVER_LOCAL` — the caller passed `file_path` to an
 * instance that cannot see the caller's filesystem.
 *
 * `ERR_FILE_CONTENT_NOT_BASE64` — the caller passed `file_content` that is not
 * valid base64. `Buffer.from(x, "base64")` never throws; it discards invalid
 * characters, so without this check a caller who forgot to encode gets silent
 * corruption and a valid-looking `content_hash`.
 */
export const ERR_FILE_PATH_IS_SERVER_LOCAL = "ERR_FILE_PATH_IS_SERVER_LOCAL";
export const ERR_FILE_CONTENT_NOT_BASE64 = "ERR_FILE_CONTENT_NOT_BASE64";

/**
 * An error carrying a stable machine-readable code alongside its message.
 *
 * Both transports need the code: MCP surfaces it in the error text (its
 * envelope has nowhere else to put it), HTTP surfaces it as the `error_code`
 * field. Callers match on the code, never on the prose.
 */
export class FileInputError extends Error {
  public readonly code: string;
  public readonly details: Record<string, unknown>;
  public readonly hint: string | undefined;

  constructor(code: string, message: string, details: Record<string, unknown> = {}, hint?: string) {
    super(message);
    this.name = "FileInputError";
    this.code = code;
    this.details = details;
    this.hint = hint;
  }
}

/**
 * Whether this instance's filesystem is the same one the caller sees.
 *
 * A call over HTTP is judged from the connection that carried it (see
 * `requestArrivedOnThisMachine`): both ends of the socket must be loopback and no
 * proxy may have marked it as forwarded. The listener's configured address is not
 * consulted, because an entry point can be bound without it.
 *
 * Resolution order:
 *   1. `NEOTOMA_FILESYSTEM_LOCAL` — explicit operator override, either
 *      direction. An operator running the server co-located with an agent on a
 *      machine we would otherwise judge remote sets `true`; an operator who
 *      wants the honest error locally sets `false`.
 *   2. An HTTP call whose connection did not arrive on this machine is remote.
 *   3. Otherwise: local unless a non-loopback `NEOTOMA_BASE_URL` is set or the
 *      production environment says callers reach this server over a network.
 *   4. A call with no connection verdict (stdio, CLI) is also judged by where the
 *      WebSocket bridge or dev proxy is bound: beyond loopback means remote. A
 *      call whose connection arrived on this machine is not judged by those
 *      settings, since they describe other listeners.
 *
 * A call with no connection (stdio, CLI) is judged by 3 and 4.
 */
export function isFilesystemLocalToCaller(
  env: NodeJS.ProcessEnv = runtimeEnv(),
  callerOnThisMachine?: boolean | null
): boolean {
  const verdict =
    callerOnThisMachine === undefined ? getCallerOnThisMachine() : callerOnThisMachine;
  const explicit = env.NEOTOMA_FILESYSTEM_LOCAL;
  if (explicit?.trim()) {
    return /^(true|1|yes|on)$/i.test(explicit.trim());
  }

  // An HTTP call carries its own evidence of where it came from; a call that
  // does not arrive on this machine cannot name a path on it.
  if (verdict === false) return false;

  // With no connection to judge, the bridge and proxy settings are the evidence.
  if (verdict === undefined || verdict === null) {
    // The WebSocket bridge passes its environment to the MCP process it starts.
    if (!isLoopbackHost(resolveBindHostFromEnv("NEOTOMA_WS_HOST", env))) return false;
    // The dev proxy forwards to the loopback listener from its own bind host.
    if (!isLoopbackHost(resolveBindHostFromEnv("PROXY_HOST", env))) return false;
  }

  const baseUrl = env.NEOTOMA_BASE_URL?.trim();
  if (baseUrl) {
    try {
      const host = new URL(baseUrl).hostname.toLowerCase();
      const isLoopback =
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "::1" ||
        host === "[::1]" ||
        host.endsWith(".localhost");
      if (!isLoopback) return false;
    } catch {
      // An unparseable base URL tells us nothing; fall through.
    }
  }

  if (isProductionEnvironment(env)) return false;

  return true;
}

/**
 * The error a remote caller gets for `file_path`.
 *
 * Names the cause (the parameter is server-local) rather than the symptom (a
 * missing file), and names the way out: inline the bytes with file_content.
 */
export function buildFilePathServerLocalError(filePath: string): FileInputError {
  return new FileInputError(
    ERR_FILE_PATH_IS_SERVER_LOCAL,
    `${ERR_FILE_PATH_IS_SERVER_LOCAL}: 'file_path' is resolved on the server's filesystem, ` +
      `not the caller's. This instance is remote, so it cannot read your local path ` +
      `(${filePath}). Send the bytes instead: inline them with file_content (base64) + mime_type.`,
    { file_path: filePath },
    'Send the file as file_content (base64) with mime_type and source_storage "inline", using the MCP store tool or POST /store.'
  );
}

/**
 * The error for a `file_path` that really is absent from a local filesystem.
 *
 * Kept distinct from the remote case so the two causes stay legible: this one
 * genuinely means "your file is missing."
 */
export function buildFileNotFoundError(filePath: string): FileInputError {
  return new FileInputError("ERR_FILE_NOT_FOUND", `File not found: ${filePath}`, {
    file_path: filePath,
  });
}

/**
 * Whether a string is valid base64.
 *
 * Node's decoder is permissive to the point of being dangerous here: it strips
 * characters outside the alphabet and decodes whatever remains, so 44
 * characters of plain UTF-8 text decode to 26 bytes of garbage with no error.
 * The result is stored, content-addressed, and hashed — a false success that
 * looks indistinguishable from a real one.
 *
 * The check is a round-trip rather than a regex: normalize the input the way
 * Node would (dropping ASCII whitespace, which base64 transports routinely
 * insert as line breaks), decode, re-encode, and require the result to match.
 * Anything Node silently discarded shows up as a mismatch. Both the standard
 * and URL-safe alphabets are accepted, and padding is tolerated either way,
 * because callers legitimately produce both.
 */
export function isValidBase64(value: string): boolean {
  const stripped = value.replace(/[\s]/g, "");
  if (stripped.length === 0) return true; // an empty file is a legitimate input

  // Reject anything outside the two alphabets before decoding, so a string of
  // pure punctuation cannot round-trip through an empty decode.
  if (!/^[A-Za-z0-9+/\-_]*={0,2}$/.test(stripped)) return false;

  // A base64 body (padding excluded) is never 1 mod 4 characters long.
  const unpadded = stripped.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) return false;

  const canonical = unpadded.replace(/-/g, "+").replace(/_/g, "/");
  const decoded = Buffer.from(canonical, "base64");
  const reencoded = decoded.toString("base64").replace(/=+$/, "");
  return reencoded === canonical;
}

/**
 * The error for `file_content` that is not base64.
 */
export function buildFileContentNotBase64Error(): FileInputError {
  return new FileInputError(
    ERR_FILE_CONTENT_NOT_BASE64,
    `${ERR_FILE_CONTENT_NOT_BASE64}: 'file_content' must be base64-encoded, and this value is ` +
      `not valid base64. Decoding it would silently discard the invalid characters and store ` +
      `corrupted bytes under a valid-looking content_hash, so it is rejected instead. ` +
      `Base64-encode the file's bytes before passing them.`
  );
}

/**
 * Decode `file_content`, rejecting rather than corrupting.
 */
export function decodeFileContent(fileContent: string): Buffer {
  if (!isValidBase64(fileContent)) {
    throw buildFileContentNotBase64Error();
  }
  const canonical = fileContent.replace(/[\s]/g, "").replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(canonical, "base64");
}
