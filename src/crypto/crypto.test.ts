/**
 * Unit tests for crypto library
 */

import { describe, it, expect } from "vitest";
import {
  generateX25519KeyPair,
  generateEd25519KeyPair,
  deriveBearerToken,
  parseBearerToken,
  encryptEnvelope,
  decryptEnvelope,
  signMessage,
  verifySignature,
  signRequest,
  verifyRequest,
  buildSignedRequestMessage,
  createAuthHeader,
  parseAuthHeader,
  SIGNED_REQUEST_MAX_SKEW_SECONDS,
  exportKeyPair,
  importKeyPair,
  maskPrivateKey,
} from "./index.js";

describe("Key Generation", () => {
  it("should generate X25519 keypair", async () => {
    const keyPair = await generateX25519KeyPair();
    expect(keyPair.type).toBe("x25519");
    expect(keyPair.privateKey).toBeInstanceOf(Uint8Array);
    expect(keyPair.publicKey).toBeInstanceOf(Uint8Array);
    expect(keyPair.privateKey.length).toBe(32);
    expect(keyPair.publicKey.length).toBe(32);
  });

  it("should generate Ed25519 keypair", async () => {
    const keyPair = await generateEd25519KeyPair();
    expect(keyPair.type).toBe("ed25519");
    expect(keyPair.privateKey).toBeInstanceOf(Uint8Array);
    expect(keyPair.publicKey).toBeInstanceOf(Uint8Array);
    expect(keyPair.privateKey.length).toBe(32);
    expect(keyPair.publicKey.length).toBe(32);
  });

  it("should generate different keypairs on each call", async () => {
    const keyPair1 = await generateX25519KeyPair();
    const keyPair2 = await generateX25519KeyPair();
    expect(keyPair1.privateKey).not.toEqual(keyPair2.privateKey);
    expect(keyPair1.publicKey).not.toEqual(keyPair2.publicKey);
  });
});

describe("Bearer Token", () => {
  it("should derive bearer token from public key", async () => {
    const keyPair = await generateEd25519KeyPair();
    const token = deriveBearerToken(keyPair.publicKey);
    expect(typeof token).toBe("string");
    expect(token.length).toBeGreaterThan(0);
    expect(token).not.toContain("+");
    expect(token).not.toContain("/");
    expect(token).not.toContain("=");
  });

  it("should parse bearer token back to public key", async () => {
    const keyPair = await generateEd25519KeyPair();
    const token = deriveBearerToken(keyPair.publicKey);
    const parsed = parseBearerToken(token);
    expect(parsed).toEqual(keyPair.publicKey);
  });

  it("should handle round-trip encoding/decoding", async () => {
    const keyPair = await generateEd25519KeyPair();
    const token = deriveBearerToken(keyPair.publicKey);
    const parsed = parseBearerToken(token);
    const token2 = deriveBearerToken(parsed);
    expect(token).toBe(token2);
  });
});

describe("Envelope Encryption", () => {
  it("should encrypt and decrypt envelope", async () => {
    const x25519KeyPair = await generateX25519KeyPair();
    const ed25519KeyPair = await generateEd25519KeyPair();
    const plaintext = new TextEncoder().encode("Hello, Neotoma!");

    const envelope = await encryptEnvelope(plaintext, x25519KeyPair.publicKey, ed25519KeyPair);

    expect(envelope.ciphertext).toBeInstanceOf(Uint8Array);
    expect(envelope.encryptedKey).toBeInstanceOf(Uint8Array);
    // SECURITY (Phase 2): no wrapped key is transmitted — both parties derive
    // the AES content key via HKDF from the shared secret. `encryptedKey` is
    // retained only for wire-shape compat and must always be empty; a
    // reintroduced wrapped-key path would fail this assertion even though it
    // would still satisfy the looser `toBeInstanceOf(Uint8Array)` check above.
    expect(envelope.encryptedKey.byteLength).toBe(0);
    expect(envelope.ephemeralPublicKey).toBeInstanceOf(Uint8Array);
    expect(envelope.nonce).toBeInstanceOf(Uint8Array);
    expect(envelope.signature).toBeInstanceOf(Uint8Array);
    expect(envelope.signerPublicKey).toBeInstanceOf(Uint8Array);

    const decrypted = await decryptEnvelope(
      envelope,
      x25519KeyPair.privateKey,
      ed25519KeyPair.publicKey
    );

    expect(decrypted).toEqual(plaintext);
    expect(new TextDecoder().decode(decrypted)).toBe("Hello, Neotoma!");
  });

  it("should fail decryption with wrong private key", async () => {
    const x25519KeyPair1 = await generateX25519KeyPair();
    const x25519KeyPair2 = await generateX25519KeyPair();
    const ed25519KeyPair = await generateEd25519KeyPair();
    const plaintext = new TextEncoder().encode("Test message");

    const envelope = await encryptEnvelope(plaintext, x25519KeyPair1.publicKey, ed25519KeyPair);

    await expect(
      decryptEnvelope(
        envelope,
        x25519KeyPair2.privateKey, // Wrong key
        ed25519KeyPair.publicKey
      )
    ).rejects.toThrow();
  });

  it("should fail decryption with tampered signature", async () => {
    const x25519KeyPair = await generateX25519KeyPair();
    const ed25519KeyPair = await generateEd25519KeyPair();
    const plaintext = new TextEncoder().encode("Test message");

    const envelope = await encryptEnvelope(plaintext, x25519KeyPair.publicKey, ed25519KeyPair);

    // Tamper with signature
    const tamperedEnvelope = {
      ...envelope,
      signature: new Uint8Array(envelope.signature.length).fill(0),
    };

    await expect(
      decryptEnvelope(tamperedEnvelope, x25519KeyPair.privateKey, ed25519KeyPair.publicKey)
    ).rejects.toThrow("Invalid envelope signature");
  });

  it("should handle large plaintext", async () => {
    const x25519KeyPair = await generateX25519KeyPair();
    const ed25519KeyPair = await generateEd25519KeyPair();
    const largePlaintext = new Uint8Array(10000).fill(42);

    const envelope = await encryptEnvelope(largePlaintext, x25519KeyPair.publicKey, ed25519KeyPair);

    const decrypted = await decryptEnvelope(
      envelope,
      x25519KeyPair.privateKey,
      ed25519KeyPair.publicKey
    );

    expect(decrypted).toEqual(largePlaintext);
  });
});

describe("Signatures", () => {
  it("should sign and verify message", async () => {
    const keyPair = await generateEd25519KeyPair();
    const message = new TextEncoder().encode("Test message");

    const signature = signMessage(message, keyPair.privateKey);
    expect(signature).toBeInstanceOf(Uint8Array);
    expect(signature.length).toBe(64); // Ed25519 signature is 64 bytes

    const isValid = verifySignature(message, signature, keyPair.publicKey);
    expect(isValid).toBe(true);
  });

  it("should reject invalid signature", async () => {
    const keyPair = await generateEd25519KeyPair();
    const message = new TextEncoder().encode("Test message");
    const wrongSignature = new Uint8Array(64).fill(0);

    const isValid = verifySignature(message, wrongSignature, keyPair.publicKey);
    expect(isValid).toBe(false);
  });

  it("should reject signature for different message", async () => {
    const keyPair = await generateEd25519KeyPair();
    const message1 = new TextEncoder().encode("Message 1");
    const message2 = new TextEncoder().encode("Message 2");

    const signature = signMessage(message1, keyPair.privateKey);
    const isValid = verifySignature(message2, signature, keyPair.publicKey);
    expect(isValid).toBe(false);
  });
});

describe("Request Authentication", () => {
  const NOW = 1_800_000_000;
  const target = { method: "POST", path: "/entities/query?limit=5", body: '{"test": "data"}' };

  it("should sign and verify request", async () => {
    const keyPair = await generateEd25519KeyPair();
    const { signature, bearerToken, created, nonce } = signRequest(target, keyPair, {
      created: NOW,
    });
    expect(typeof signature).toBe("string");
    expect(typeof bearerToken).toBe("string");
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{32}$/);

    const result = verifyRequest(
      target,
      { signature, created: String(created), nonce },
      bearerToken,
      NOW
    );
    expect(result).toEqual({ ok: true, created: NOW, nonce });
  });

  it("should generate a different nonce for each signature", async () => {
    const keyPair = await generateEd25519KeyPair();
    const first = signRequest(target, keyPair, { created: NOW });
    const second = signRequest(target, keyPair, { created: NOW });
    expect(first.nonce).not.toBe(second.nonce);
    expect(first.signature).not.toBe(second.signature);
  });

  it("should reject request with wrong signature", async () => {
    const keyPair = await generateEd25519KeyPair();
    const { bearerToken, nonce } = signRequest(target, keyPair, { created: NOW });

    const result = verifyRequest(
      target,
      { signature: "invalid_signature", created: String(NOW), nonce },
      bearerToken,
      NOW
    );
    expect(result).toEqual({ ok: false, reason: "signature_invalid" });
  });

  it("should handle Uint8Array body", async () => {
    const keyPair = await generateEd25519KeyPair();
    const binaryTarget = { method: "PUT", path: "/x", body: new Uint8Array([1, 2, 3, 4, 5]) };

    const { signature, bearerToken, nonce } = signRequest(binaryTarget, keyPair, {
      created: NOW,
    });
    const result = verifyRequest(
      binaryTarget,
      { signature, created: String(NOW), nonce },
      bearerToken,
      NOW
    );
    expect(result.ok).toBe(true);
  });

  it("binds method, path, query, body, timestamp and nonce", async () => {
    const keyPair = await generateEd25519KeyPair();
    const { signature, bearerToken, nonce } = signRequest(target, keyPair, { created: NOW });
    const presented = { signature, created: String(NOW), nonce };

    const variants = [
      { ...target, method: "GET" },
      { ...target, path: "/entities/query?limit=6" },
      { ...target, path: "/entities/query" },
      { ...target, path: "/entities/query/?limit=5" },
      { ...target, body: '{"test": "other"}' },
    ];
    for (const variant of variants) {
      expect(verifyRequest(variant, presented, bearerToken, NOW)).toEqual({
        ok: false,
        reason: "signature_invalid",
      });
    }
    expect(
      verifyRequest(target, { ...presented, created: String(NOW + 1) }, bearerToken, NOW)
    ).toEqual({ ok: false, reason: "signature_invalid" });
    expect(
      verifyRequest(target, { ...presented, nonce: `${nonce}x` }, bearerToken, NOW)
    ).toEqual({ ok: false, reason: "signature_invalid" });
    // Method comparison is case-insensitive: the server sees upper case.
    expect(verifyRequest({ ...target, method: "post" }, presented, bearerToken, NOW).ok).toBe(
      true
    );
  });

  it("accepts a timestamp exactly at the skew bound and rejects one second past it", async () => {
    const keyPair = await generateEd25519KeyPair();
    const { signature, bearerToken, nonce } = signRequest(target, keyPair, { created: NOW });
    const presented = { signature, created: String(NOW), nonce };
    const skew = SIGNED_REQUEST_MAX_SKEW_SECONDS;

    expect(verifyRequest(target, presented, bearerToken, NOW + skew).ok).toBe(true);
    expect(verifyRequest(target, presented, bearerToken, NOW - skew).ok).toBe(true);
    expect(verifyRequest(target, presented, bearerToken, NOW + skew + 1)).toEqual({
      ok: false,
      reason: "stale",
    });
    expect(verifyRequest(target, presented, bearerToken, NOW - skew - 1)).toEqual({
      ok: false,
      reason: "stale",
    });
  });

  it("rejects missing or malformed timestamp and nonce before checking the signature", async () => {
    const keyPair = await generateEd25519KeyPair();
    const { signature, bearerToken, nonce } = signRequest(target, keyPair, { created: NOW });
    const cases: Array<[{ created?: string; nonce?: string }, string]> = [
      [{ nonce }, "created_missing"],
      [{ created: "", nonce }, "created_missing"],
      [{ created: "soon", nonce }, "created_malformed"],
      [{ created: "-5", nonce }, "created_malformed"],
      [{ created: "1.5", nonce }, "created_malformed"],
      [{ created: String(NOW) }, "nonce_missing"],
      [{ created: String(NOW), nonce: "short" }, "nonce_malformed"],
      [{ created: String(NOW), nonce: "has spaces and is long enough" }, "nonce_malformed"],
    ];
    for (const [fields, reason] of cases) {
      expect(verifyRequest(target, { signature, ...fields }, bearerToken, NOW)).toEqual({
        ok: false,
        reason,
      });
    }
  });

  it("builds the documented signed message layout", () => {
    const message = buildSignedRequestMessage(
      { method: "get", path: "/me?x=1" },
      { created: 1700000000, nonce: "abcdefghijklmnop" }
    );
    expect(new TextDecoder().decode(message)).toBe(
      "neotoma-signed-request-v1\nGET\n/me?x=1\n1700000000\nabcdefghijklmnop\n"
    );
  });

  it("creates and parses the Authorization header", async () => {
    const keyPair = await generateEd25519KeyPair();
    const header = createAuthHeader(target, keyPair, { created: NOW, nonce: "n".repeat(20) });
    const parsed = parseAuthHeader(header);
    expect(parsed.created).toBe(String(NOW));
    expect(parsed.nonce).toBe("n".repeat(20));
    expect(
      verifyRequest(
        target,
        { signature: parsed.signature!, created: parsed.created, nonce: parsed.nonce },
        parsed.bearerToken,
        NOW
      ).ok
    ).toBe(true);
    expect(parseAuthHeader("Bearer abc Signature def")).toEqual({
      bearerToken: "abc",
      signature: "def",
      created: undefined,
      nonce: undefined,
    });
  });
});

describe("Key Export/Import", () => {
  it("should export and import X25519 keypair", async () => {
    const keyPair = await generateX25519KeyPair();
    const exported = exportKeyPair(keyPair);

    expect(exported.type).toBe("x25519");
    expect(typeof exported.privateKey).toBe("string");
    expect(typeof exported.publicKey).toBe("string");
    expect(typeof exported.exportedAt).toBe("string");

    const imported = importKeyPair(exported);
    expect(imported.type).toBe("x25519");
    expect(imported.privateKey).toEqual(keyPair.privateKey);
    expect(imported.publicKey).toEqual(keyPair.publicKey);
  });

  it("should export and import Ed25519 keypair", async () => {
    const keyPair = await generateEd25519KeyPair();
    const exported = exportKeyPair(keyPair);

    expect(exported.type).toBe("ed25519");
    expect(typeof exported.privateKey).toBe("string");
    expect(typeof exported.publicKey).toBe("string");

    const imported = importKeyPair(exported);
    expect(imported.type).toBe("ed25519");
    expect(imported.privateKey).toEqual(keyPair.privateKey);
    expect(imported.publicKey).toEqual(keyPair.publicKey);
  });

  it("should mask private key for display", () => {
    const privateKey = "abcdefghijklmnopqrstuvwxyz1234567890";
    const masked = maskPrivateKey(privateKey);
    expect(masked).toBe("****7890");
    expect(masked.length).toBe(8);
  });

  it("should mask short private key", () => {
    const privateKey = "abc";
    const masked = maskPrivateKey(privateKey);
    expect(masked).toBe("****");
  });

  it("should mask Uint8Array private key", async () => {
    const keyPair = await generateEd25519KeyPair();
    const exported = exportKeyPair(keyPair);
    const masked = maskPrivateKey(exported.privateKey);
    expect(masked).toMatch(/^\*\*\*\*/);
    expect(masked.length).toBeGreaterThan(4);
  });
});

describe("Integration: Full Flow", () => {
  it("should handle complete encryption/decryption flow", async () => {
    // Generate keypairs
    const x25519KeyPair = await generateX25519KeyPair();
    const ed25519KeyPair = await generateEd25519KeyPair();

    // Export keys for ChatGPT client
    const exported = exportKeyPair(ed25519KeyPair);
    expect(exported.type).toBe("ed25519");

    // Encrypt message
    const message = new TextEncoder().encode(JSON.stringify({ data: "secret" }));
    const envelope = await encryptEnvelope(message, x25519KeyPair.publicKey, ed25519KeyPair);

    // Decrypt message
    const decrypted = await decryptEnvelope(
      envelope,
      x25519KeyPair.privateKey,
      ed25519KeyPair.publicKey
    );

    const decoded = JSON.parse(new TextDecoder().decode(decrypted));
    expect(decoded.data).toBe("secret");
  });

  it("should handle bearer token authentication flow", async () => {
    const keyPair = await generateEd25519KeyPair();
    const bearerToken = deriveBearerToken(keyPair.publicKey);

    // Simulate request signing
    const request = {
      method: "POST",
      path: "/entities/query",
      body: JSON.stringify({ action: "get", id: "123" }),
    };
    const { signature, created, nonce } = signRequest(request, keyPair);

    // Simulate server verification
    const publicKey = parseBearerToken(bearerToken);
    expect(publicKey).toBeTruthy();
    const result = verifyRequest(
      request,
      { signature, created: String(created), nonce },
      bearerToken,
      Math.floor(Date.now() / 1000)
    );
    expect(result.ok).toBe(true);
  });
});
