/**
 * Unit tests for the AAuth verification middleware (Phase 1.7).
 *
 * Scope:
 * - Short-circuits (no AAuth headers → `req.aauth` unset, `next()` called).
 * - Successful signature → populates `req.aauth` with thumbprint, sub, iss.
 * - Failed signature → no `req.aauth`, but middleware still calls `next()`
 *   (non-blocking contract).
 * - Expired / malformed JWT → treated the same as failure.
 *
 * We mock `@hellocoop/httpsig.expressVerify` directly so these tests stay
 * fast and don't require generating real keys. End-to-end signed flows are
 * covered in tests/integration/aauth_mcp_signed.test.ts (below).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@hellocoop/httpsig", () => ({
  expressVerify: vi.fn(),
}));

// Grant lookup stub: thumbprint -> grant pinning that key.
const pinnedGrants = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock("../../src/services/agent_grants.js", () => ({
  lookupGrantForIdentity: vi.fn(async (input: { thumbprint?: string | null }) => ({
    grant: (input.thumbprint && pinnedGrants.get(input.thumbprint)) || null,
    unbound_claim_match: false,
    inactive_grant: null,
    pin_conflict: false,
  })),
}));

import { expressVerify } from "@hellocoop/httpsig";
import { aauthVerify, getAAuthContextFromRequest } from "../../src/middleware/aauth_verify.js";

const verifyMock = vi.mocked(expressVerify);

function buildReq(overrides: Record<string, unknown> = {}): any {
  return {
    method: "GET",
    protocol: "https",
    hostname: "neotoma.io",
    originalUrl: "/mcp",
    headers: {},
    rawBody: Buffer.from(""),
    ...overrides,
  };
}

describe("aauthVerify middleware", () => {
  beforeEach(() => {
    verifyMock.mockReset();
    pinnedGrants.clear();
  });

  it("short-circuits when no AAuth headers are present", async () => {
    const middleware = aauthVerify({ authority: "neotoma.io" });
    const req = buildReq();
    const next = vi.fn();

    await middleware(req, {} as any, next);

    expect(verifyMock).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.aauth).toBeUndefined();
    expect(getAAuthContextFromRequest(req)).toBeNull();
  });

  it("populates req.aauth with thumbprint and JWT sub/iss on success", async () => {
    const headerB64 = Buffer.from(JSON.stringify({ alg: "ES256", typ: "aa-agent+jwt" })).toString(
      "base64url"
    );
    const payloadB64 = Buffer.from(
      JSON.stringify({
        sub: "agent:test",
        iss: "https://agent.example",
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    ).toString("base64url");
    const jwtRaw = `${headerB64}.${payloadB64}.sig`;

    verifyMock.mockResolvedValue({
      verified: true,
      label: "sig",
      keyType: "jwt",
      publicKey: { kty: "EC", crv: "P-256", alg: "ES256" },
      thumbprint: "tp-123",
      created: Math.floor(Date.now() / 1000),
      jwt: { header: {}, payload: {}, raw: jwtRaw },
    } as any);

    const middleware = aauthVerify({ authority: "neotoma.io" });
    const req = buildReq({
      headers: {
        signature: "sig=:abc:",
        "signature-input": 'sig=("@method");created=1',
        "signature-key": "sk",
      },
    });
    const next = vi.fn();

    await middleware(req, {} as any, next);

    expect(verifyMock).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.aauth).toBeDefined();
    expect(req.aauth.verified).toBe(true);
    expect(req.aauth.thumbprint).toBe("tp-123");
    expect(req.aauth.algorithm).toBe("ES256");
    expect(req.aauth.sub).toBe("agent:test");
    expect(req.aauth.iss).toBe("https://agent.example");
    expect(getAAuthContextFromRequest(req)).toBe(req.aauth);
  });

  it("treats failed verification as unsigned but still calls next()", async () => {
    verifyMock.mockResolvedValue({
      verified: false,
      label: "sig",
      keyType: "hwk",
      publicKey: {},
      thumbprint: "",
      created: 0,
      error: "bad signature",
    } as any);

    const middleware = aauthVerify({ authority: "neotoma.io" });
    const req = buildReq({
      headers: { signature: "sig=:abc:" },
    });
    const next = vi.fn();

    await middleware(req, {} as any, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.aauth).toBeUndefined();
  });

  it("rejects expired JWTs and does not set aauth", async () => {
    const headerB64 = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "aa-agent+jwt" })).toString(
      "base64url"
    );
    // exp far in the past
    const payloadB64 = Buffer.from(JSON.stringify({ sub: "x", iss: "y", exp: 1000 })).toString(
      "base64url"
    );
    const jwtRaw = `${headerB64}.${payloadB64}.sig`;

    verifyMock.mockResolvedValue({
      verified: true,
      label: "sig",
      keyType: "jwt",
      publicKey: { kty: "OKP", crv: "Ed25519", alg: "EdDSA" },
      thumbprint: "tp-expired",
      created: Math.floor(Date.now() / 1000),
      jwt: { header: {}, payload: {}, raw: jwtRaw },
    } as any);

    const middleware = aauthVerify({ authority: "neotoma.io" });
    const req = buildReq({
      headers: { signature: "sig=:abc:" },
    });
    const next = vi.fn();

    await middleware(req, {} as any, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.aauth).toBeUndefined();
  });

  it("throws at construction if authority is missing", () => {
    expect(() => aauthVerify({ authority: "" } as any)).toThrow();
  });

  describe("NEOTOMA_STRICT_AAUTH_SUBS (pinned identity enforcement)", () => {
    const originalStrict = process.env.NEOTOMA_STRICT_AAUTH_SUBS;

    beforeEach(() => {
      process.env.NEOTOMA_STRICT_AAUTH_SUBS = "agent-site@neotoma.io";
    });

    // Restore env after the nested describe block.
    afterEach(() => {
      if (originalStrict === undefined) {
        delete process.env.NEOTOMA_STRICT_AAUTH_SUBS;
      } else {
        process.env.NEOTOMA_STRICT_AAUTH_SUBS = originalStrict;
      }
    });

    function buildStatusJsonRes(): {
      res: any;
      status: ReturnType<typeof vi.fn>;
      json: ReturnType<typeof vi.fn>;
    } {
      const json = vi.fn();
      const status = vi.fn().mockReturnValue({ json });
      const res = { status };
      return { res, status, json };
    }

    it("rejects pinned-label requests that carry no signature", async () => {
      const middleware = aauthVerify({ authority: "neotoma.io" });
      const req = buildReq({
        headers: { "x-agent-label": "agent-site@neotoma.io" },
      });
      const next = vi.fn();
      const { res, status, json } = buildStatusJsonRes();

      await middleware(req, res as any, next);

      expect(next).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledWith(401);
      expect(json).toHaveBeenCalledWith(expect.objectContaining({ error_code: "AAUTH_REQUIRED" }));
    });

    it("rejects pinned-label requests signed by a key no grant pins", async () => {
      const headerB64 = Buffer.from(JSON.stringify({ alg: "ES256", typ: "aa-agent+jwt" })).toString(
        "base64url"
      );
      const payloadB64 = Buffer.from(
        JSON.stringify({
          sub: "someone-else@example.com",
          iss: "https://agent.neotoma.io",
          exp: Math.floor(Date.now() / 1000) + 3600,
        })
      ).toString("base64url");
      const jwtRaw = `${headerB64}.${payloadB64}.sig`;

      verifyMock.mockResolvedValue({
        verified: true,
        label: "sig",
        keyType: "jwt",
        publicKey: { kty: "EC", crv: "P-256", alg: "ES256" },
        thumbprint: "tp-other",
        created: Math.floor(Date.now() / 1000),
        jwt: { header: {}, payload: {}, raw: jwtRaw },
      } as any);

      const middleware = aauthVerify({ authority: "neotoma.io" });
      const req = buildReq({
        headers: {
          "x-agent-label": "agent-site@neotoma.io",
          signature: "sig=:abc:",
          "signature-input": 'sig=("@method");created=1',
          "signature-key": "sk",
        },
      });
      const next = vi.fn();
      const { res, status, json } = buildStatusJsonRes();

      await middleware(req, res as any, next);

      expect(next).not.toHaveBeenCalled();
      expect(req.aauth).toBeUndefined();
      expect(status).toHaveBeenCalledWith(401);
      expect(json).toHaveBeenCalledWith(expect.objectContaining({ error_code: "AAUTH_REQUIRED" }));
    });

    it("accepts pinned-label requests signed by a key whose grant records the sub", async () => {
      pinnedGrants.set("tp-match", {
        grant_id: "ent_grant_site",
        user_id: "user-owner",
        label: "site forwarder",
        capabilities: [],
        status: "active",
        match_thumbprint: "tp-match",
        match_sub: "agent-site@neotoma.io",
      });
      const headerB64 = Buffer.from(JSON.stringify({ alg: "ES256", typ: "aa-agent+jwt" })).toString(
        "base64url"
      );
      const payloadB64 = Buffer.from(
        JSON.stringify({
          sub: "agent-site@neotoma.io",
          iss: "https://agent.neotoma.io",
          exp: Math.floor(Date.now() / 1000) + 3600,
        })
      ).toString("base64url");
      const jwtRaw = `${headerB64}.${payloadB64}.sig`;

      verifyMock.mockResolvedValue({
        verified: true,
        label: "sig",
        keyType: "jwt",
        publicKey: { kty: "EC", crv: "P-256", alg: "ES256" },
        thumbprint: "tp-match",
        created: Math.floor(Date.now() / 1000),
        jwt: { header: {}, payload: {}, raw: jwtRaw },
      } as any);

      const middleware = aauthVerify({ authority: "neotoma.io" });
      const req = buildReq({
        headers: {
          "x-agent-label": "agent-site@neotoma.io",
          signature: "sig=:abc:",
          "signature-input": 'sig=("@method");created=1',
          "signature-key": "sk",
        },
      });
      const next = vi.fn();

      await middleware(req, {} as any, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(req.aauth?.sub).toBe("agent-site@neotoma.io");
    });

    it("ignores unknown x-agent-label values (non-strict)", async () => {
      const middleware = aauthVerify({ authority: "neotoma.io" });
      const req = buildReq({
        headers: { "x-agent-label": "some-other-agent@example.com" },
      });
      const next = vi.fn();

      await middleware(req, {} as any, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(req.aauth).toBeUndefined();
    });
  });
});

describe("aauthVerify middleware: signed write failures", () => {
  beforeEach(() => {
    verifyMock.mockReset();
    pinnedGrants.clear();
  });

  function writeRes() {
    const json = vi.fn();
    const res = { status: vi.fn().mockReturnValue({ json }) };
    return { res, json };
  }

  it("refuses a signed POST whose agent token is expired", async () => {
    const headerB64 = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "aa-agent+jwt" })).toString(
      "base64url"
    );
    const payloadB64 = Buffer.from(JSON.stringify({ sub: "x", iss: "y", exp: 1000 })).toString(
      "base64url"
    );
    verifyMock.mockResolvedValue({
      verified: true,
      label: "sig",
      keyType: "jwt",
      publicKey: { kty: "OKP", crv: "Ed25519", alg: "EdDSA" },
      thumbprint: "tp-expired-write",
      created: Math.floor(Date.now() / 1000),
      jwt: { header: {}, payload: {}, raw: `${headerB64}.${payloadB64}.sig` },
    } as any);
    const body = Buffer.from("{}");
    const req = buildReq({
      method: "POST",
      rawBody: body,
      headers: {
        signature: "sig=:abc:",
        "signature-input": 'sig=("@method" "@path" "signature-key" "content-digest")',
      },
    });
    const next = vi.fn();
    const { res, json } = writeRes();

    await aauthVerify({ authority: "neotoma.io" })(req, res as any, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        error_code: "AAUTH_SIGNATURE_INVALID",
        details: expect.objectContaining({ reason: expect.any(String) }),
      })
    );
    expect(req.aauth).toBeUndefined();
  });

  it("refuses a signed POST when verification throws", async () => {
    verifyMock.mockRejectedValue(new Error("verifier unavailable"));
    const req = buildReq({
      method: "POST",
      rawBody: Buffer.from("{}"),
      headers: { signature: "sig=:abc:" },
    });
    const next = vi.fn();
    const { res, json } = writeRes();

    await aauthVerify({ authority: "neotoma.io" })(req, res as any, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        error_code: "AAUTH_SIGNATURE_INVALID",
        details: expect.objectContaining({ reason: "verification_threw" }),
      })
    );
  });

  it("still lets a signed GET continue unattributed when verification throws", async () => {
    verifyMock.mockRejectedValue(new Error("verifier unavailable"));
    const req = buildReq({ headers: { signature: "sig=:abc:" } });
    const next = vi.fn();

    await aauthVerify({ authority: "neotoma.io" })(req, {} as any, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.aauth).toBeUndefined();
  });
});
