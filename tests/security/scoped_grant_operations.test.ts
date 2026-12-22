/**
 * Read-only scoped sign-in, issue and revoke: only a verified operator signer can issue or revoke
 * a scoped grant; the credential is returned once and stored by digest; revocation by grant id
 * takes effect on the next request; refusals are distinct and declared; and a failed write or
 * read-back is reported as a failure, never as success. Drives the real Express app over HTTP with
 * synthetic rows, the signer tier supplied by a test header through a mocked attribution lookup.
 */

import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const policyState = vi.hoisted(() => ({
  result: { policy: null, lookup_failed: false, entity_id: null } as Record<string, unknown>,
  options: [] as unknown[],
}));

vi.mock("../../src/services/instance_policy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/instance_policy.js")>();
  return {
    ...actual,
    getInstancePolicyResult: async (options?: unknown) => {
      policyState.options.push(options);
      return policyState.result;
    },
  };
});

vi.mock("../../src/middleware/aauth_verify.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/middleware/aauth_verify.js")>();
  return {
    ...actual,
    getAttributionDecisionFromRequest: (req: { headers?: Record<string, unknown> }) =>
      req.headers?.["x-test-signer-key"]
        ? { signature_present: true, signature_verified: true, resolved_tier: "operator_attested" }
        : undefined,
    getAAuthContextFromRequest: (req: { headers?: Record<string, unknown> }) => {
      const key = req.headers?.["x-test-signer-key"];
      return key ? { verified: true, thumbprint: String(key) } : null;
    },
  };
});

import { app } from "../../src/actions.js";
import { getDb } from "../../src/repositories/db/connection.js";
import { resolveScopedReadPrincipal } from "../../src/services/mcp_auth.js";
import { schemaRegistry } from "../../src/services/schema_registry.js";

const API_PORT = 18494;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;

let httpServer: ReturnType<typeof createServer>;
let owner: string;
let ordinaryToken: string;
let rowId: string;
const savedFlag = process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED;
const savedOperators = process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS;

function digest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

async function insertOrdinary(): Promise<void> {
  const db = await getDb();
  await db
    .prepare(
      `INSERT INTO mcp_oauth_connections
       (id, user_id, connection_id, refresh_token, access_token, access_token_expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      `ord_${rowId}`,
      owner,
      `ord_conn_${rowId}`,
      `ord_refresh_${rowId}`,
      ordinaryToken,
      new Date(Date.now() + DAY_MS).toISOString(),
      new Date().toISOString()
    );
}

function request(
  method: "POST" | "DELETE" | "GET",
  path: string,
  options: { tier?: string; bearer?: string; body?: unknown } = {}
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.tier) headers["x-test-signer-key"] = options.tier;
  headers.Authorization = `Bearer ${options.bearer ?? ordinaryToken}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

const issue = (tier: string | undefined, body: unknown) =>
  request("POST", "/mcp/oauth/scoped-grants", { tier, body });
const revoke = (tier: string | undefined, grantId: string) =>
  request("DELETE", `/mcp/oauth/scoped-grants/${grantId}`, { tier });

async function grantRows(): Promise<number> {
  const db = await getDb();
  const row = (await db
    .prepare(
      "SELECT COUNT(*) AS n FROM mcp_oauth_connections WHERE user_id = ? AND access_mode = 'read_only_types'"
    )
    .get(owner)) as { n: number };
  return Number(row.n);
}

beforeAll(async () => {
  httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(API_PORT, "127.0.0.1", resolve));
});

afterAll(async () => {
  if (savedFlag === undefined) delete process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED;
  else process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED = savedFlag;
  if (savedOperators === undefined) delete process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS;
  else process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS = savedOperators;
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(async () => {
  const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
  owner = randomUUID();
  rowId = `row${suffix}`;
  ordinaryToken = `synthetic-ordinary-${suffix}`;
  process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED = "1";
  process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS = " operator-key , second-operator-key ";
  policyState.options = [];
  policyState.result = { policy: null, lookup_failed: false, entity_id: null };
  vi.spyOn(schemaRegistry, "loadActiveSchema").mockImplementation((async (type: string) =>
    type.startsWith("unregistered") ? null : {}) as never);
  await insertOrdinary();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("scoped grant issue and revoke over HTTP", () => {
  it("lets an operator-attested signer issue, authenticates the credential, then revokes it by grant id", async () => {
    const created = await issue("operator-key", { allowed_entity_types: ["task", "issue"] });
    expect(created.status).toBe(201);
    const body = (await created.json()) as {
      grant_id: string;
      credential: string;
      allowed_entity_types: string[];
      expires_at: string;
    };
    expect(body.grant_id).toMatch(/^grant_[a-z0-9]+$/);
    expect(body.allowed_entity_types).toEqual(["issue", "task"]);
    const days = (Date.parse(body.expires_at) - Date.now()) / DAY_MS;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);

    const db = await getDb();
    const stored = (await db
      .prepare("SELECT access_token, token_digest FROM mcp_oauth_connections WHERE grant_id = ?")
      .get(body.grant_id)) as { access_token: string | null; token_digest: string };
    expect(stored.token_digest).toBe(digest(body.credential));
    expect(stored.access_token).toBeNull();
    expect(JSON.stringify(stored)).not.toContain(body.credential);

    expect(await resolveScopedReadPrincipal(body.credential)).toMatchObject({
      grantId: body.grant_id,
      graphOwner: owner,
    });
    const refused = await request("GET", "/entities?entity_type=secret_note", {
      bearer: body.credential,
    });
    // Scoped reads are on with issuing; an excluded type filter answers the
    // generic not-found rather than naming the type as refused.
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({
      error_code: "RESOURCE_NOT_FOUND",
      message: "Not found or not available to this sign-in",
    });

    const revoked = await revoke("operator-key", body.grant_id);
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ success: true });
    const after = (await db
      .prepare("SELECT revoked_at FROM mcp_oauth_connections WHERE grant_id = ?")
      .get(body.grant_id)) as { revoked_at: string | null };
    expect(after.revoked_at).not.toBeNull();
    const next = await request("GET", "/entities?entity_type=issue", { bearer: body.credential });
    expect(next.status).toBe(401);

    // Already revoked and unknown read the same: one safe "not available" response.
    expect((await revoke("operator-key", body.grant_id)).status).toBe(404);
    expect((await revoke("operator-key", `grant_${"a".repeat(32)}`)).status).toBe(404);
    expect((await revoke("operator-key", "not-a-grant")).status).toBe(400);
  });

  it("answers a foreign owner's revoke like an unknown or already revoked grant, and leaves the grant active", async () => {
    const created = await issue("operator-key", { allowed_entity_types: ["issue"] });
    expect(created.status).toBe(201);
    const { grant_id: grantId, credential } = (await created.json()) as {
      grant_id: string;
      credential: string;
    };

    // A second owner with its own valid session, signing as the operator.
    const otherOwner = randomUUID();
    const otherToken = `synthetic-other-${rowId}`;
    const db = await getDb();
    await db
      .prepare(
        `INSERT INTO mcp_oauth_connections
         (id, user_id, connection_id, refresh_token, access_token, access_token_expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `other_${rowId}`,
        otherOwner,
        `other_conn_${rowId}`,
        `other_refresh_${rowId}`,
        otherToken,
        new Date(Date.now() + DAY_MS).toISOString(),
        new Date().toISOString()
      );

    const foreign = await request("DELETE", `/mcp/oauth/scoped-grants/${grantId}`, {
      tier: "operator-key",
      bearer: otherToken,
    });
    const unknown = await revoke("operator-key", `grant_${"c".repeat(32)}`);
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    // Same body apart from the per-response timestamp.
    const stable = async (response: Response) => {
      const { timestamp: _timestamp, ...rest } = (await response.json()) as Record<string, unknown>;
      return rest;
    };
    const foreignBody = await stable(foreign);
    expect(foreignBody).toEqual(await stable(unknown));

    // The grant is untouched: still unrevoked in storage, and its credential still resolves.
    const stored = (await db
      .prepare("SELECT revoked_at FROM mcp_oauth_connections WHERE grant_id = ?")
      .get(grantId)) as { revoked_at: string | null };
    expect(stored.revoked_at).toBeNull();
    expect(await resolveScopedReadPrincipal(credential)).toMatchObject({ grantId });

    // The owner can still revoke it, and an already revoked grant reads the same as the foreign case.
    expect((await revoke("operator-key", grantId)).status).toBe(200);
    const again = await revoke("operator-key", grantId);
    expect(again.status).toBe(404);
    expect(await stable(again)).toEqual(foreignBody);
  });

  it("refuses a verified signer that is not the instance operator, and an unsigned request", async () => {
    for (const tier of ["verified-non-operator-key", "operator-key-lookalike", undefined]) {
      const response = await issue(tier, { allowed_entity_types: ["issue"] });
      expect(response.status, String(tier)).toBe(403);
      expect((await revoke(tier, `grant_${"b".repeat(32)}`)).status, String(tier)).toBe(403);
    }
    expect(await grantRows()).toBe(0);
  });

  it("reports an invalid allowlist or duration as a 400, not a permission refusal", async () => {
    for (const body of [
      { allowed_entity_types: [] },
      { allowed_entity_types: ["unregistered_type"] },
      { allowed_entity_types: ["issue"], duration_days: 31 },
      { allowed_entity_types: ["issue"], duration_days: 0 },
      { allowed_entity_types: ["issue"], duration_days: 91 },
      { allowed_entity_types: ["issue"], duration_days: 1.5 },
    ]) {
      const response = await issue("operator-key", body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(await grantRows()).toBe(0);
  });

  it("applies the instance policy expiry bound, never above 90 days", async () => {
    policyState.result = {
      policy: { scoped_read_grant_max_duration_days: 60 },
      lookup_failed: false,
      entity_id: "ent_policy",
    };
    const ok = await issue("operator-key", {
      allowed_entity_types: ["issue"],
      duration_days: 60,
    });
    expect(ok.status).toBe(201);
    expect(
      (await issue("operator-key", { allowed_entity_types: ["issue"], duration_days: 61 })).status
    ).toBe(400);
    const omitted = await issue("operator-key", { allowed_entity_types: ["issue"] });
    expect(omitted.status).toBe(201);
    const days =
      (Date.parse(((await omitted.json()) as { expires_at: string }).expires_at) - Date.now()) /
      DAY_MS;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);

    policyState.result = {
      policy: { scoped_read_grant_max_duration_days: 7 },
      lookup_failed: false,
      entity_id: "ent_policy",
    };
    const lower = await issue("operator-key", { allowed_entity_types: ["issue"] });
    expect(lower.status).toBe(201);
    const lowerDays =
      (Date.parse(((await lower.json()) as { expires_at: string }).expires_at) - Date.now()) /
      DAY_MS;
    expect(lowerDays).toBeLessThanOrEqual(7);
    expect(lowerDays).toBeGreaterThan(6.9);

    policyState.result = {
      policy: { scoped_read_grant_max_duration_days: 365 },
      lookup_failed: false,
      entity_id: "ent_policy",
    };
    expect(
      (await issue("operator-key", { allowed_entity_types: ["issue"], duration_days: 91 })).status
    ).toBe(400);
  });

  it("refuses issuance when the instance policy cannot be read", async () => {
    policyState.result = { policy: null, lookup_failed: true, error: "down", entity_id: null };
    const response = await issue("operator-key", { allowed_entity_types: ["issue"] });
    expect(response.status).toBe(500);
    expect(await grantRows()).toBe(0);
  });

  it("refuses issuance when the stored expiry bound is invalid, and never defaults it", async () => {
    policyState.result = {
      policy: { scoped_read_grant_max_duration_days: null },
      lookup_failed: false,
      entity_id: "ent_policy",
    };
    const response = await issue("operator-key", { allowed_entity_types: ["issue"] });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("credential");
    expect(await grantRows()).toBe(0);
  });

  it("reads the instance policy strictly, so an ambiguous policy refuses issuance", async () => {
    await issue("operator-key", { allowed_entity_types: ["issue"] });
    expect(policyState.options).toEqual([{ requireUnambiguous: true }]);
    policyState.result = {
      policy: null,
      lookup_failed: true,
      error: "The authoritative instance policy is ambiguous.",
      entity_id: null,
    };
    const before = await grantRows();
    const response = await issue("operator-key", { allowed_entity_types: ["issue"] });
    expect(response.status).toBe(500);
    expect(await grantRows()).toBe(before);
  });

  it("refuses every request when no operator key is declared", async () => {
    process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS = "";
    expect((await issue("operator-key", { allowed_entity_types: ["issue"] })).status).toBe(403);
    delete process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS;
    expect((await issue("operator-key", { allowed_entity_types: ["issue"] })).status).toBe(403);
    expect(await grantRows()).toBe(0);
  });

  it("keeps issuance disabled unless the server flag is on", async () => {
    process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED = "0";
    const response = await issue("operator-key", { allowed_entity_types: ["issue"] });
    expect(response.status).toBe(403);
    expect(await grantRows()).toBe(0);
  });

  it("reports a failed issuance insert as an error, with no credential and no stored grant", async () => {
    const db = await getDb();
    vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error("insert failed"));
    const response = await issue("operator-key", { allowed_entity_types: ["issue"] });
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain("credential");
    expect(await grantRows()).toBe(0);
  });

  it("reports a failed issuance read-back as an error and leaves no stored grant", async () => {
    const db = await getDb();
    const original = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce((async (fn: (tx: any) => Promise<unknown>) =>
      original(async (tx: any) =>
        fn({
          prepare: (sql: string) =>
            sql.trim().toUpperCase().startsWith("SELECT")
              ? { get: async () => ({ token_digest: "not-the-stored-digest" }) }
              : tx.prepare(sql),
        })
      )) as never);
    const response = await issue("operator-key", { allowed_entity_types: ["issue"] });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("credential");
    expect(await grantRows()).toBe(0);
  });

  it("reports a failed revocation update as an error and leaves the grant active", async () => {
    const created = (await (
      await issue("operator-key", { allowed_entity_types: ["issue"] })
    ).json()) as { grant_id: string; credential: string };
    const db = await getDb();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) =>
      sql.startsWith("UPDATE mcp_oauth_connections SET revoked_at = ? WHERE grant_id")
        ? {
            run: async () => {
              throw new Error("update failed");
            },
          }
        : prepare(sql)) as never);
    const response = await revoke("operator-key", created.grant_id);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('"success":true');
    vi.restoreAllMocks();
    expect(await resolveScopedReadPrincipal(created.credential)).not.toBeNull();
  });

  it("reports a failed revocation read-back as an error, never as success", async () => {
    const created = (await (
      await issue("operator-key", { allowed_entity_types: ["issue"] })
    ).json()) as { grant_id: string };
    const db = await getDb();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) =>
      sql.startsWith("SELECT revoked_at FROM mcp_oauth_connections WHERE grant_id")
        ? { get: async () => ({ revoked_at: "not-the-written-value" }) }
        : prepare(sql)) as never);
    const response = await revoke("operator-key", created.grant_id);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('"success":true');
  });
});
