/**
 * Single-use record for Ed25519 signed-request nonces (#2214).
 *
 * A signature is accepted only while its `Created` timestamp is within
 * SIGNED_REQUEST_MAX_SKEW_SECONDS of the server clock (src/crypto/auth.ts).
 * Inside that window this store refuses a second request that presents the
 * same nonce under the same key. Each nonce is kept until the last second at
 * which its timestamp could still pass the window check (`created + skew`);
 * after that the timestamp check alone refuses a replay, so the entry is
 * dropped.
 *
 * The store is in memory and per process, like the public-key registry it
 * guards (src/services/public_key_registry.ts). Two consequences, documented
 * in docs/subsystems/auth.md and docs/known_limitations.md:
 *   - a replay sent to a different server process is not detected by this
 *     store (the timestamp window still bounds it);
 *   - a restart forgets the nonces accepted in the last window.
 *
 * Fail closed: a key holding SIGNED_REQUEST_NONCE_MAX_PER_KEY live nonces has
 * its next nonce refused (`key_full`), and when all keys together hold
 * SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES live nonces every new nonce is
 * refused (`store_full`). A live entry is never evicted to make room. The
 * per-key limit keeps one key from using up the room every other key needs.
 * Expired entries are swept only when a limit is reached, and at most once per
 * second per limit, so a full store does not rescan on every request.
 */

/** Upper bound on live nonces held for one key. */
export const SIGNED_REQUEST_NONCE_MAX_PER_KEY = 10_000;

/** Upper bound on live nonces held for all keys together. */
export const SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES = 100_000;

/** Outcome of {@link claimSignedRequestNonce}. */
export type SignedRequestNonceClaim = "accepted" | "replayed" | "key_full" | "store_full";

interface KeyNonces {
  /** nonce -> last unix second at which the entry is live. */
  nonces: Map<string, number>;
  /** Second of the last sweep of this key, or -1. */
  lastSweep: number;
}

const byKey = new Map<string, KeyNonces>();
let totalEntries = 0;
let lastGlobalSweep = -1;

function sweepKey(keyId: string, entry: KeyNonces, nowSeconds: number): void {
  entry.lastSweep = nowSeconds;
  for (const [nonce, expiresAt] of entry.nonces) {
    if (expiresAt < nowSeconds) {
      entry.nonces.delete(nonce);
      totalEntries -= 1;
    }
  }
  if (entry.nonces.size === 0) byKey.delete(keyId);
}

function sweepAll(nowSeconds: number): void {
  for (const [keyId, entry] of byKey) sweepKey(keyId, entry, nowSeconds);
}

/**
 * Record `nonce` as used by `keyId` until `expiresAtSeconds` (inclusive).
 * Returns `replayed` when the same key already used the nonce and the entry
 * is still live, `key_full` / `store_full` when no room can be made, else
 * `accepted`.
 */
export function claimSignedRequestNonce(
  keyId: string,
  nonce: string,
  expiresAtSeconds: number,
  nowSeconds: number
): SignedRequestNonceClaim {
  let entry = byKey.get(keyId);
  const existing = entry?.nonces.get(nonce);
  if (existing !== undefined && existing >= nowSeconds) return "replayed";

  if (entry && existing === undefined && entry.nonces.size >= SIGNED_REQUEST_NONCE_MAX_PER_KEY) {
    if (entry.lastSweep !== nowSeconds) sweepKey(keyId, entry, nowSeconds);
    if (entry.nonces.size >= SIGNED_REQUEST_NONCE_MAX_PER_KEY) return "key_full";
    entry = byKey.get(keyId);
  }
  if (existing === undefined && totalEntries >= SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES) {
    if (lastGlobalSweep !== nowSeconds) {
      lastGlobalSweep = nowSeconds;
      sweepAll(nowSeconds);
    }
    if (totalEntries >= SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES) return "store_full";
    entry = byKey.get(keyId);
  }

  if (!entry) {
    entry = { nonces: new Map(), lastSweep: -1 };
    byKey.set(keyId, entry);
  }
  if (!entry.nonces.has(nonce)) totalEntries += 1;
  entry.nonces.set(nonce, expiresAtSeconds);
  return "accepted";
}

/** Number of entries currently held, expired or not. For tests. */
export function signedRequestNonceStoreSize(): number {
  return totalEntries;
}

/** Drop expired entries now. For tests. */
export function removeExpiredSignedRequestNonces(nowSeconds: number): void {
  sweepAll(nowSeconds);
}

/** Empty the store. For tests. */
export function resetSignedRequestNonceStore(): void {
  byKey.clear();
  totalEntries = 0;
  lastGlobalSweep = -1;
}
