/**
 * Replay protection for Ed25519 signed requests (#2214).
 *
 * The REST auth middleware is the only surface that accepts the
 * `Bearer <key> Signature <sig> Created <ts> Nonce <nonce>` scheme (MCP and
 * the CLI do not use it), so every case drives the real Express app over HTTP
 * with a key provisioned to a user. Each case asserts the effect a captured
 * request would have when sent again: refused, with a code that names why.
 *
 * - replay after the skew window          -> 401 AUTH_SIGNATURE_STALE
 * - replay inside the window, same nonce  -> 401 AUTH_SIGNATURE_REPLAYED
 * - signature sent to another path/method -> 403 AUTH_INVALID
 * - pre-#2214 header (no Created/Nonce)   -> 401 AUTH_SIGNATURE_MALFORMED
 */

import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "../../src/actions.js";
import {
  SIGNED_REQUEST_MAX_SKEW_SECONDS,
  createAuthHeader,
  deriveBearerToken,
  generateEd25519KeyPair,
  signMessage,
} from "../../src/crypto/index.js";
import type { Ed25519KeyPair } from "../../src/crypto/types.js";
import { registerPublicKey } from "../../src/services/public_key_registry.js";
import { resetSignedRequestNonceStore } from "../../src/services/signed_request_nonce_store.js";

let httpServer: Server;
let baseUrl: string;
let keyPair: Ed25519KeyPair;
const userId = randomUUID();

interface Sent {
  status: number;
  errorCode: string | undefined;
  body: Record<string, unknown>;
}

async function send(
  method: "GET" | "POST",
  path: string,
  authorization: string,
  body?: string
): Promise<Sent> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body,
  });
  const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return {
    status: response.status,
    errorCode: typeof parsed.error_code === "string" ? parsed.error_code : undefined,
    body: parsed,
  };
}

beforeAll(async () => {
  keyPair = await generateEd25519KeyPair();
  registerPublicKey(deriveBearerToken(keyPair.publicKey), userId);

  httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("expected TCP address");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(() => {
  resetSignedRequestNonceStore();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Ed25519 signed requests on the REST surface (#2214)", () => {
  it("keeps JSON parsing and raw-body signature verification on other routes", async () => {
    const body = JSON.stringify({ limit: 1 });
    const auth = createAuthHeader({ method: "POST", path: "/entities/query", body }, keyPair);
    const accepted = await send("POST", "/entities/query", auth, body);
    expect(accepted.status).toBe(200);
    expect(Array.isArray(accepted.body.entities)).toBe(true);

    const changed = await send("POST", "/entities/query", auth, JSON.stringify({ limit: 2 }));
    expect(changed.status).toBe(403);
    expect(changed.errorCode).toBe("AUTH_INVALID");
  });

  it("accepts a freshly signed request and resolves the provisioned user", async () => {
    const auth = createAuthHeader({ method: "GET", path: "/me" }, keyPair);
    const sent = await send("GET", "/me", auth);
    expect(sent.status).toBe(200);
    expect(sent.body.user_id).toBe(userId);
  });

  it("accepts two requests with different nonces inside one window", async () => {
    const created = Math.floor(Date.now() / 1000);
    const first = createAuthHeader({ method: "GET", path: "/me" }, keyPair, { created });
    const second = createAuthHeader({ method: "GET", path: "/me" }, keyPair, { created });
    expect((await send("GET", "/me", first)).status).toBe(200);
    expect((await send("GET", "/me", second)).status).toBe(200);
  });

  it("refuses a captured request replayed inside the window with the same nonce", async () => {
    const body = JSON.stringify({ limit: 1 });
    const auth = createAuthHeader({ method: "POST", path: "/entities/query", body }, keyPair);

    const first = await send("POST", "/entities/query", auth, body);
    expect(first.status).toBe(200);

    const replay = await send("POST", "/entities/query", auth, body);
    expect(replay.status).toBe(401);
    expect(replay.errorCode).toBe("AUTH_SIGNATURE_REPLAYED");
  });

  it("refuses a captured request replayed after the skew window", async () => {
    const auth = createAuthHeader({ method: "GET", path: "/me" }, keyPair);
    expect((await send("GET", "/me", auth)).status).toBe(200);

    // The server clock moves past the window; the nonce record has expired
    // with it, so only the timestamp check stands between the replay and
    // acceptance.
    const realNow = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(realNow + (SIGNED_REQUEST_MAX_SKEW_SECONDS + 2) * 1000);
    const replay = await send("GET", "/me", auth);
    expect(replay.status).toBe(401);
    expect(replay.errorCode).toBe("AUTH_SIGNATURE_STALE");
  });

  it("refuses a request signed outside the window even when its nonce is new", async () => {
    const created = Math.floor(Date.now() / 1000) - SIGNED_REQUEST_MAX_SKEW_SECONDS - 5;
    const auth = createAuthHeader({ method: "GET", path: "/me" }, keyPair, { created });
    const sent = await send("GET", "/me", auth);
    expect(sent.status).toBe(401);
    expect(sent.errorCode).toBe("AUTH_SIGNATURE_STALE");
  });

  it("refuses a signature minted for one path when sent to another path", async () => {
    const auth = createAuthHeader({ method: "GET", path: "/me" }, keyPair);
    const sent = await send("GET", "/entities", auth);
    expect(sent.status).toBe(403);
    expect(sent.errorCode).toBe("AUTH_INVALID");
  });

  it("refuses a signature minted for one query string when sent with another", async () => {
    const auth = createAuthHeader({ method: "GET", path: "/entities?limit=1" }, keyPair);
    const sent = await send("GET", "/entities?limit=500", auth);
    expect(sent.status).toBe(403);
    expect(sent.errorCode).toBe("AUTH_INVALID");
  });

  it("refuses a signature minted for one method when sent with another", async () => {
    const body = JSON.stringify({ limit: 1 });
    const auth = createAuthHeader({ method: "GET", path: "/entities/query", body }, keyPair);
    const sent = await send("POST", "/entities/query", auth, body);
    expect(sent.status).toBe(403);
    expect(sent.errorCode).toBe("AUTH_INVALID");
  });

  it("refuses a signed body sent with a different body", async () => {
    const auth = createAuthHeader(
      { method: "POST", path: "/entities/query", body: JSON.stringify({ limit: 1 }) },
      keyPair
    );
    const sent = await send("POST", "/entities/query", auth, JSON.stringify({ limit: 2 }));
    expect(sent.status).toBe(403);
    expect(sent.errorCode).toBe("AUTH_INVALID");
  });

  it("refuses a header whose Created or Nonce was changed after signing", async () => {
    const auth = createAuthHeader({ method: "GET", path: "/me" }, keyPair);
    const created = Number(/Created (\d+)/.exec(auth)![1]);
    const movedCreated = auth.replace(`Created ${created}`, `Created ${created + 1}`);
    const movedNonce = auth.replace(/Nonce (\S+)/, "Nonce AAAAAAAAAAAAAAAAAAAAAAAA");

    for (const tampered of [movedCreated, movedNonce]) {
      const sent = await send("GET", "/me", tampered);
      expect(sent.status).toBe(403);
      expect(sent.errorCode).toBe("AUTH_INVALID");
    }
  });

  it("refuses the pre-#2214 header that signs only the body", async () => {
    const body = JSON.stringify({ limit: 1 });
    const legacySignature = Buffer.from(
      signMessage(new TextEncoder().encode(body), keyPair.privateKey)
    ).toString("base64url");
    const bearer = deriveBearerToken(keyPair.publicKey);
    const sent = await send(
      "POST",
      "/entities/query",
      `Bearer ${bearer} Signature ${legacySignature}`,
      body
    );
    expect(sent.status).toBe(401);
    expect(sent.errorCode).toBe("AUTH_SIGNATURE_MALFORMED");
    expect((sent.body.details as Record<string, unknown>).reason).toBe("created_missing");
  });

  it("refuses a malformed nonce without accepting the request", async () => {
    const auth = createAuthHeader({ method: "GET", path: "/me" }, keyPair).replace(
      /Nonce (\S+)/,
      "Nonce short"
    );
    const sent = await send("GET", "/me", auth);
    expect(sent.status).toBe(401);
    expect(sent.errorCode).toBe("AUTH_SIGNATURE_MALFORMED");
    expect((sent.body.details as Record<string, unknown>).reason).toBe("nonce_malformed");
  });
});
