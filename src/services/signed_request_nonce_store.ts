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
 * Fail closed: when the store holds SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES live
 * nonces, a new nonce is refused (`store_full`) rather than accepted
 * unrecorded or recorded by evicting a live entry.
 */

/** Upper bound on live nonces held at once. */
export const SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES = 100_000;

/** Outcome of {@link claimSignedRequestNonce}. */
export type SignedRequestNonceClaim = "accepted" | "replayed" | "store_full";

/** key + "\u0000" + nonce -> last unix second at which the entry is live. */
const liveNonces = new Map<string, number>();

function removeExpired(nowSeconds: number): void {
  for (const [entry, expiresAt] of liveNonces) {
    if (expiresAt < nowSeconds) liveNonces.delete(entry);
  }
}

/**
 * Record `nonce` as used by `keyId` until `expiresAtSeconds` (inclusive).
 * Returns `replayed` when the same key already used the nonce and the entry
 * is still live, `store_full` when no room can be made, else `accepted`.
 */
export function claimSignedRequestNonce(
  keyId: string,
  nonce: string,
  expiresAtSeconds: number,
  nowSeconds: number
): SignedRequestNonceClaim {
  const entry = `${keyId}\u0000${nonce}`;
  const existing = liveNonces.get(entry);
  if (existing !== undefined && existing >= nowSeconds) return "replayed";

  if (existing === undefined && liveNonces.size >= SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES) {
    removeExpired(nowSeconds);
    if (liveNonces.size >= SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES) return "store_full";
  }
  liveNonces.set(entry, expiresAtSeconds);
  return "accepted";
}

/** Number of entries currently held, expired or not. For tests. */
export function signedRequestNonceStoreSize(): number {
  return liveNonces.size;
}

/** Drop expired entries now. For tests. */
export function removeExpiredSignedRequestNonces(nowSeconds: number): void {
  removeExpired(nowSeconds);
}

/** Empty the store. For tests. */
export function resetSignedRequestNonceStore(): void {
  liveNonces.clear();
}
