/**
 * Unit tests for the Ed25519 signed-request nonce store (#2214): a nonce is
 * single-use per key while live, entries expire with the timestamp window,
 * and a full store refuses new nonces instead of evicting live ones.
 */

import { beforeEach, describe, expect, it } from "vitest";

import {
  SIGNED_REQUEST_NONCE_MAX_PER_KEY,
  SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES,
  claimSignedRequestNonce,
  removeExpiredSignedRequestNonces,
  resetSignedRequestNonceStore,
  signedRequestNonceStoreSize,
} from "../../src/services/signed_request_nonce_store.js";

const NOW = 1_800_000_000;

describe("signed request nonce store", () => {
  beforeEach(() => {
    resetSignedRequestNonceStore();
  });

  it("refuses a nonce reused by the same key while it is live", () => {
    expect(claimSignedRequestNonce("key-a", "nonce-1", NOW + 60, NOW)).toBe("accepted");
    expect(claimSignedRequestNonce("key-a", "nonce-1", NOW + 60, NOW + 60)).toBe("replayed");
  });

  it("keeps nonces separate per key and accepts distinct nonces", () => {
    expect(claimSignedRequestNonce("key-a", "nonce-1", NOW + 60, NOW)).toBe("accepted");
    expect(claimSignedRequestNonce("key-b", "nonce-1", NOW + 60, NOW)).toBe("accepted");
    expect(claimSignedRequestNonce("key-a", "nonce-2", NOW + 60, NOW)).toBe("accepted");
  });

  it("lets an entry lapse after its expiry second", () => {
    claimSignedRequestNonce("key-a", "nonce-1", NOW + 60, NOW);
    removeExpiredSignedRequestNonces(NOW + 60);
    expect(signedRequestNonceStoreSize()).toBe(1);
    removeExpiredSignedRequestNonces(NOW + 61);
    expect(signedRequestNonceStoreSize()).toBe(0);
  });

  it("refuses a key's new nonce at its per-key limit without affecting other keys", () => {
    for (let i = 0; i < SIGNED_REQUEST_NONCE_MAX_PER_KEY; i += 1) {
      claimSignedRequestNonce("key-a", `nonce-${i}`, NOW + 60, NOW);
    }
    expect(claimSignedRequestNonce("key-a", "one-more", NOW + 60, NOW)).toBe("key_full");
    expect(claimSignedRequestNonce("key-a", "nonce-0", NOW + 60, NOW)).toBe("replayed");
    expect(claimSignedRequestNonce("key-b", "nonce-0", NOW + 60, NOW)).toBe("accepted");

    // Once the key's entries expire it is accepted again.
    expect(claimSignedRequestNonce("key-a", "one-more", NOW + 200, NOW + 61)).toBe("accepted");
  });

  it("refuses every new nonce when the whole store is full of live entries, then recovers", () => {
    const keys = Math.ceil(
      SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES / SIGNED_REQUEST_NONCE_MAX_PER_KEY
    );
    let added = 0;
    for (let k = 0; k < keys; k += 1) {
      for (let i = 0; i < SIGNED_REQUEST_NONCE_MAX_PER_KEY; i += 1) {
        if (added >= SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES) break;
        claimSignedRequestNonce(`key-${k}`, `nonce-${i}`, NOW + 60, NOW);
        added += 1;
      }
    }
    expect(signedRequestNonceStoreSize()).toBe(SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES);
    expect(claimSignedRequestNonce("fresh-key", "nonce-x", NOW + 60, NOW)).toBe("store_full");
    // A replay of a live nonce is still reported as a replay when full.
    expect(claimSignedRequestNonce("key-0", "nonce-0", NOW + 60, NOW)).toBe("replayed");

    expect(claimSignedRequestNonce("fresh-key", "nonce-x", NOW + 200, NOW + 61)).toBe("accepted");
    expect(signedRequestNonceStoreSize()).toBe(1);
  });
});
