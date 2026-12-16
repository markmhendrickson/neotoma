/**
 * Unit tests for the Ed25519 signed-request nonce store (#2214): a nonce is
 * single-use per key while live, entries expire with the timestamp window,
 * and a full store refuses new nonces instead of evicting live ones.
 */

import { beforeEach, describe, expect, it } from "vitest";

import {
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

  it("refuses a new nonce when full of live entries, and recovers once they expire", () => {
    for (let i = 0; i < SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES; i += 1) {
      claimSignedRequestNonce("key-a", `nonce-${i}`, NOW + 60, NOW);
    }
    expect(claimSignedRequestNonce("key-a", "one-more", NOW + 60, NOW)).toBe("store_full");
    // A replay of a live nonce is still reported as a replay when full.
    expect(claimSignedRequestNonce("key-a", "nonce-0", NOW + 60, NOW)).toBe("replayed");
    expect(signedRequestNonceStoreSize()).toBe(SIGNED_REQUEST_NONCE_STORE_MAX_ENTRIES);

    expect(claimSignedRequestNonce("key-a", "one-more", NOW + 200, NOW + 61)).toBe("accepted");
    expect(signedRequestNonceStoreSize()).toBe(1);
  });
});
