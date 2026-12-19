/**
 * Classifies a configured API target (a `--base-url` flag, `NEOTOMA_BASE_URL`,
 * or a stored `base_url`) before any transport or fallback is chosen.
 *
 * The value is trimmed and parsed with Node's WHATWG URL parser, so the scheme
 * is case-insensitive and every slash form the parser accepts for a special
 * scheme (`http:example.com`, `http:/example.com`, `http:\\example.com`) is
 * classified by the host it actually resolves to. Anything that does not parse,
 * or whose scheme is not http(s), is `invalid`: callers MUST refuse it rather
 * than fall back to a default target. Error messages never echo the value.
 */

export type BaseUrlTarget =
  | { kind: "local"; url: string }
  | { kind: "remote"; url: string }
  | { kind: "invalid" };

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0.0.0.0") return true;
  return /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * Returns `null` when no target is configured (undefined or blank), otherwise
 * the classification. `url` is the parser-normalized form without a trailing
 * slash, so `HTTP:example.com/` becomes `http://example.com`.
 */
export function classifyBaseUrlTarget(value: string | null | undefined): BaseUrlTarget | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { kind: "invalid" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { kind: "invalid" };
  if (!parsed.hostname) return { kind: "invalid" };
  const url = parsed.href.replace(/\/$/, "");
  return isLoopbackHostname(parsed.hostname) ? { kind: "local", url } : { kind: "remote", url };
}

/** Error for an unusable configured target. The configured value is never included. */
export function invalidBaseUrlError(source: string): Error {
  return new Error(
    `The API base URL from ${source} is not a valid http(s) URL (value redacted). ` +
      `Fix or remove it; Neotoma does not fall back to another target.`
  );
}

/** Error for a remote target reaching the local transport. */
export function remoteTargetOnLocalTransportError(source: string): Error {
  return new Error(
    `A remote API target is configured via ${source}, but this command would use local storage. ` +
      `Pass --api-only (or set NEOTOMA_API_ONLY=1) to send it to the remote API, ` +
      `or remove the remote target to use local storage.`
  );
}

/**
 * Validates a configured value and returns its normalized URL. Throws for an
 * invalid value; returns `null` when nothing is configured.
 */
export function requireValidBaseUrl(
  value: string | null | undefined,
  source: string
): { kind: "local" | "remote"; url: string } | null {
  const target = classifyBaseUrlTarget(value);
  if (target === null) return null;
  if (target.kind === "invalid") throw invalidBaseUrlError(source);
  return target;
}

/** Where a selected target came from, in precedence order. */
export type BaseUrlTargetSource = "--base-url" | "NEOTOMA_BASE_URL" | "the stored config base_url";

export interface SelectedBaseUrlTarget {
  kind: "local" | "remote";
  url: string;
  source: BaseUrlTargetSource;
}

/**
 * The one documented target order for every CLI resolver:
 * `--base-url` flag > `NEOTOMA_BASE_URL` > stored config `base_url`
 * (> session port > local fallback, which callers apply when this returns null).
 *
 * Every configured value is validated first, so an invalid value is refused
 * even when a higher-precedence value would otherwise win (fail closed). The
 * target is then selected by precedence. Callers decide what to do with the
 * selected target, e.g. refuse a remote one under the local transport; a
 * lower-precedence remote value never refuses a higher-precedence local one.
 */
export function selectConfiguredBaseUrl(
  option: string | null | undefined,
  envValue: string | null | undefined,
  storedValue: string | null | undefined
): SelectedBaseUrlTarget | null {
  const sources: Array<[string | null | undefined, BaseUrlTargetSource]> = [
    [option, "--base-url"],
    [envValue, "NEOTOMA_BASE_URL"],
    [storedValue, "the stored config base_url"],
  ];
  const validated = sources.map(([value, source]) => {
    const target = requireValidBaseUrl(value, source);
    return target ? { ...target, source } : null;
  });
  return validated.find((t) => t !== null) ?? null;
}
