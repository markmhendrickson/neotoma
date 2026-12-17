/**
 * Request authentication utilities
 * Signs HTTP requests with Ed25519 (the `Bearer <key> Signature <sig>` scheme).
 *
 * A signature covers the request method, the request path (with its query
 * string), a creation timestamp, a single-use nonce and the raw body, under a
 * fixed scheme label. The server rejects a signature whose timestamp is more
 * than {@link SIGNED_REQUEST_MAX_SKEW_SECONDS} from its own clock, and a nonce
 * it has already accepted for the same key (src/services/signed_request_nonce_store.ts).
 * See docs/subsystems/auth.md § Ed25519 signed requests (#2214).
 */

import { randomBytes } from "@noble/hashes/utils.js";
import { signMessage, verifySignature } from "./signature.js";
import { deriveBearerToken, parseBearerToken } from "./keys.js";
import type { Ed25519KeyPair } from "./types.js";

/** First line of every signed message; changes if the message layout changes. */
export const SIGNED_REQUEST_SCHEME = "neotoma-signed-request-v1";

/**
 * Largest accepted distance, in seconds and in either direction, between a
 * signature's `Created` timestamp and the server clock. Inclusive: a distance
 * of exactly this many seconds is accepted, one more is rejected.
 */
export const SIGNED_REQUEST_MAX_SKEW_SECONDS = 60;

const CREATED_PATTERN = /^\d{1,12}$/;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/** What a signature is bound to: the request as the server receives it. */
export interface SignedRequestTarget {
  /** HTTP method; compared case-insensitively (upper-cased before signing). */
  method: string;
  /** Request path including any query string, exactly as sent (e.g. `/entities?limit=5`). */
  path: string;
  /** Raw request body; empty or omitted when the request has none. */
  body?: Uint8Array | string;
}

/** Freshness fields of one signature. */
export interface SignedRequestFreshness {
  /** Unix time in whole seconds at which the request was signed. */
  created: number;
  /** Single-use value: 16-128 characters of `[A-Za-z0-9_-]`. */
  nonce: string;
}

/**
 * Build the exact bytes that are signed:
 *
 * ```
 * neotoma-signed-request-v1\n<METHOD>\n<path?query>\n<created>\n<nonce>\n<body bytes>
 * ```
 */
export function buildSignedRequestMessage(
  target: SignedRequestTarget,
  freshness: SignedRequestFreshness
): Uint8Array {
  const header = new TextEncoder().encode(
    `${SIGNED_REQUEST_SCHEME}\n${target.method.toUpperCase()}\n${target.path}\n` +
      `${freshness.created}\n${freshness.nonce}\n`
  );
  const body =
    target.body === undefined
      ? new Uint8Array(0)
      : typeof target.body === "string"
        ? new TextEncoder().encode(target.body)
        : target.body;
  const message = new Uint8Array(header.length + body.length);
  message.set(header, 0);
  message.set(body, header.length);
  return message;
}

/** A fresh random nonce (24 random bytes, base64url: 32 characters). */
export function generateRequestNonce(): string {
  return base64UrlEncode(randomBytes(24));
}

/**
 * Sign an HTTP request. `created` defaults to the current time and `nonce` to
 * a fresh random value; pass them only to reproduce a known signature.
 */
export function signRequest(
  target: SignedRequestTarget,
  keyPair: Ed25519KeyPair,
  options: Partial<SignedRequestFreshness> = {}
): { signature: string; bearerToken: string; created: number; nonce: string } {
  const created = options.created ?? Math.floor(Date.now() / 1000);
  const nonce = options.nonce ?? generateRequestNonce();
  const message = buildSignedRequestMessage(target, { created, nonce });
  const signature = base64UrlEncode(signMessage(message, keyPair.privateKey));
  return { signature, bearerToken: deriveBearerToken(keyPair.publicKey), created, nonce };
}

/** Why a signed request was refused, or `ok` with its parsed freshness fields. */
export type SignedRequestVerification =
  | ({ ok: true } & SignedRequestFreshness)
  | {
      ok: false;
      /**
       * - `created_missing` / `created_malformed`, `nonce_missing` / `nonce_malformed`:
       *   the freshness fields are absent or unusable (this includes the
       *   pre-#2214 header that carried only `Signature`);
       * - `signature_invalid`: the signature does not cover this method, path,
       *   timestamp, nonce and body under this key;
       * - `stale`: the signature is valid but its timestamp is outside the window.
       */
      reason:
        | "created_missing"
        | "created_malformed"
        | "nonce_missing"
        | "nonce_malformed"
        | "signature_invalid"
        | "stale";
    };

/**
 * Verify a signed request against the server's view of it. Field formats are
 * checked first, then the signature, then the timestamp window, so `stale` is
 * only reported for a genuine signature. Nonce reuse is checked by the caller
 * (it needs state); see src/services/signed_request_nonce_store.ts.
 */
export function verifyRequest(
  target: SignedRequestTarget,
  presented: { signature: string; created?: string; nonce?: string },
  bearerToken: string,
  nowSeconds: number,
  maxSkewSeconds: number = SIGNED_REQUEST_MAX_SKEW_SECONDS
): SignedRequestVerification {
  if (presented.created === undefined || presented.created === "") {
    return { ok: false, reason: "created_missing" };
  }
  if (!CREATED_PATTERN.test(presented.created)) return { ok: false, reason: "created_malformed" };
  if (presented.nonce === undefined || presented.nonce === "") {
    return { ok: false, reason: "nonce_missing" };
  }
  if (!NONCE_PATTERN.test(presented.nonce)) return { ok: false, reason: "nonce_malformed" };
  const created = Number(presented.created);
  const nonce = presented.nonce;

  try {
    const signatureBytes = base64UrlDecode(presented.signature);
    const publicKey = parseBearerToken(bearerToken);
    if (signatureBytes.length === 0 || publicKey.length === 0) {
      return { ok: false, reason: "signature_invalid" };
    }
    const message = buildSignedRequestMessage(target, { created, nonce });
    if (!verifySignature(message, signatureBytes, publicKey)) {
      return { ok: false, reason: "signature_invalid" };
    }
  } catch {
    return { ok: false, reason: "signature_invalid" };
  }

  if (Math.abs(nowSeconds - created) > maxSkewSeconds) return { ok: false, reason: "stale" };
  return { ok: true, created, nonce };
}

/**
 * Create Authorization header value with signature.
 * Format: `Bearer <token> Signature <signature> Created <unix seconds> Nonce <nonce>`
 */
export function createAuthHeader(
  target: SignedRequestTarget,
  keyPair: Ed25519KeyPair,
  options: Partial<SignedRequestFreshness> = {}
): string {
  const { signature, bearerToken, created, nonce } = signRequest(target, keyPair, options);
  return `Bearer ${bearerToken} Signature ${signature} Created ${created} Nonce ${nonce}`;
}

/**
 * Parse Authorization header. Each field is the token following its keyword,
 * returned unparsed; absent fields are `undefined`.
 */
export function parseAuthHeader(header: string): {
  bearerToken: string;
  signature?: string;
  created?: string;
  nonce?: string;
} {
  const parts = header.split(" ");
  const valueAfter = (keyword: string): string | undefined => {
    const index = parts.indexOf(keyword);
    return index >= 0 && parts[index + 1] ? parts[index + 1] : undefined;
  };

  return {
    bearerToken: valueAfter("Bearer") ?? "",
    signature: valueAfter("Signature"),
    created: valueAfter("Created"),
    nonce: valueAfter("Nonce"),
  };
}

/**
 * Base64url encode
 */
function base64UrlEncode(data: Uint8Array): string {
  return btoa(String.fromCharCode(...data))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

/**
 * Base64url decode
 */
function base64UrlDecode(str: string): Uint8Array {
  try {
    const base64 = str.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    return new Uint8Array([...binary].map((c) => c.charCodeAt(0)));
  } catch {
    // Return empty array for invalid base64 strings
    return new Uint8Array(0);
  }
}
