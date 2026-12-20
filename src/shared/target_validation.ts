/**
 * One classifier for every configured API target the CLI can be pointed at
 * (`--base-url`, `NEOTOMA_BASE_URL`, the stored config `base_url`) and for the
 * local-transport sink (`getLocalTransportClient`).
 *
 * The result is one of:
 * - `local`: an http(s) URL whose host is loopback (`localhost`, `127.0.0.0/8`, `::1`);
 * - `remote`: any other well-formed http(s) URL;
 * - `invalid`: empty, unparseable, or a non-http(s) scheme.
 *
 * Parsing uses the WHATWG URL parser, so the scheme is matched case-insensitively,
 * input is trimmed, and alternate slash forms (`http:/host`, `http:\\host`,
 * `http:host`) are normalized to the same host the HTTP client would reach.
 * Anything the parser does not accept is `invalid`: callers fail closed on it.
 *
 * The configured value is never echoed back. Messages name the source of the
 * value (flag, env var, config) instead, because a URL may carry credentials.
 */

export type TargetSource = "--base-url" | "NEOTOMA_BASE_URL" | "config base_url" | "baseUrl";

export type TargetClassification =
  | { kind: "local"; url: string }
  | { kind: "remote"; url: string }
  | { kind: "invalid"; reason: string };

/** Placeholder used wherever a configured target would otherwise be printed. */
export const REDACTED_TARGET = "<redacted>";

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") return true;
  // The URL parser canonicalizes IPv4 (including hex/octal/short forms) to dotted decimal.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export function classifyTarget(raw: string | undefined | null): TargetClassification {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return { kind: "invalid", reason: "empty" };
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { kind: "invalid", reason: "not a parseable URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { kind: "invalid", reason: "scheme must be http or https" };
  }
  if (!parsed.hostname) return { kind: "invalid", reason: "missing host" };
  const url = parsed.toString().replace(/\/$/, "");
  return isLoopbackHost(parsed.hostname) ? { kind: "local", url } : { kind: "remote", url };
}

export class InvalidTargetError extends Error {
  readonly code = "ERR_INVALID_TARGET";
  constructor(source: TargetSource, reason: string) {
    super(
      `${source} is not a valid API target (${reason}; value ${REDACTED_TARGET}). ` +
        `Use an http:// or https:// URL, or unset ${source} to use the local instance.`
    );
    this.name = "InvalidTargetError";
  }
}

export class RemoteTargetOnLocalTransportError extends Error {
  readonly code = "ERR_REMOTE_TARGET_ON_LOCAL_TRANSPORT";
  constructor(source: TargetSource) {
    super(
      `${source} points at a remote API (${REDACTED_TARGET}), but this command would run on the ` +
        `local transport and read or write the local database instead. Refusing. ` +
        `To reach the remote API, re-run with --api-only (or NEOTOMA_API_ONLY=1); ` +
        `to use the local database, unset ${source}.`
    );
    this.name = "RemoteTargetOnLocalTransportError";
  }
}

/**
 * Validate a configured target and return its normalized URL. Throws
 * `InvalidTargetError` for anything not `local`/`remote` (fail closed: the
 * caller must not fall back to another source).
 */
export function requireValidTarget(
  raw: string,
  source: TargetSource
): { kind: "local" | "remote"; url: string } {
  const c = classifyTarget(raw);
  if (c.kind === "invalid") throw new InvalidTargetError(source, c.reason);
  return c;
}

/**
 * Validate a target that will be served by the local transport: it must be
 * local. Remote targets throw `RemoteTargetOnLocalTransportError`; invalid
 * ones throw `InvalidTargetError`.
 */
export function requireLocalTransportTarget(raw: string, source: TargetSource): string {
  const c = requireValidTarget(raw, source);
  if (c.kind === "remote") throw new RemoteTargetOnLocalTransportError(source);
  return c.url;
}
