/**
 * Read-only scoped sign-in, authentication step: a scoped read credential is
 * resolved on every REST and MCP-over-HTTP request from its stored row, by
 * digest only, and fails closed. Until the scoped operation gate lands, a
 * resolved scoped principal is refused on every authenticated route; public
 * liveness is unaffected. Drives the real Express app over HTTP with synthetic
 * rows only.
 */

import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { app, hasOperatorSigner, restAuthMiddleware } from "../../src/actions.js";
import { getDb } from "../../src/repositories/db/connection.js";
import {
  completeLocalAuthorization,
  createLocalAuthorizationRequest,
  getAccessTokenForConnection,
  ConnectionInventoryInvalidError,
  listConnections,
  issueScopedReadGrant,
  revokeScopedReadGrant,
  refreshAccessToken,
  revokeConnection,
} from "../../src/services/mcp_oauth.js";
import {
  assertNoScopedCredentialInRequest,
  resolveScopedReadPrincipal,
} from "../../src/services/mcp_auth.js";
import { schemaRegistry } from "../../src/services/schema_registry.js";

const API_PORT = 18493;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;

let httpServer: ReturnType<typeof createServer>;
let scopedToken: string;
let connectionId: string;
let rowId: string;
let ordinaryToken: string;
const savedRetrieve = process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE;

function digest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

async function insertScoped(overrides: Record<string, unknown> = {}): Promise<void> {
  const db = await getDb();
  const expiresAt = new Date(Date.now() + 5 * DAY_MS).toISOString();
  const row: Record<string, unknown> = {
    id: rowId,
    user_id: randomUUID(),
    connection_id: connectionId,
    refresh_token: `refresh_placeholder_${rowId}`,
    access_token: null,
    access_token_expires_at: expiresAt,
    created_at: new Date().toISOString(),
    revoked_at: null,
    access_mode: "read_only_types",
    allowed_entity_types: '["issue","task"]',
    grant_expires_at: expiresAt,
    token_digest: digest(scopedToken),
    grant_id: `grant_${rowId.replace(/[^a-z0-9]/g, "")}`,
    ...overrides,
  };
  const keys = Object.keys(row);
  await db
    .prepare(
      `INSERT INTO mcp_oauth_connections (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`
    )
    .run(...keys.map((key) => row[key]));
}

async function insertOrdinary(userId: string = randomUUID()): Promise<void> {
  const db = await getDb();
  await db
    .prepare(
      `INSERT INTO mcp_oauth_connections
       (id, user_id, connection_id, refresh_token, access_token, access_token_expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      `ord_${rowId}`,
      userId,
      `ord_${connectionId}`,
      `ord_refresh_${rowId}`,
      ordinaryToken,
      new Date(Date.now() + DAY_MS).toISOString(),
      new Date().toISOString()
    );
}

function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${API_BASE}${path}`, { headers });
}

function mcpInitialize(headers: Record<string, string>): Promise<Response> {
  return fetch(`${API_BASE}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "scoped-test", version: "0" },
      },
    }),
  });
}

beforeAll(async () => {
  httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(API_PORT, "127.0.0.1", resolve));
});

afterAll(async () => {
  if (savedRetrieve === undefined) delete process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE;
  else process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE = savedRetrieve;
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(() => {
  const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
  scopedToken = `synthetic-scoped-${suffix}-${randomUUID()}`;
  connectionId = `scoped-conn-${suffix}`;
  rowId = `row${suffix}`;
  ordinaryToken = `synthetic-ordinary-${suffix}`;
});

describe("scoped read sign-in authentication (REST)", () => {
  it("serves the fixed scoped instructions without the ordinary store-first block", async () => {
    await insertScoped();
    const response = await get("/mcp-interaction-instructions", {
      Authorization: `Bearer ${scopedToken}`,
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("This login is read-only");
    expect(body).toContain("Never attempt a write, store, or correct");
    expect(body).toContain("error.data.error_code");
    expect(body).toContain("GET /mcp/oauth/status using grant_id");
    expect(body).toContain("Do not retry or work around it");
    expect(body).not.toContain("[TURN LIFECYCLE]");
    expect(body).not.toContain("[STANDING RULES]");
  });

  it("keeps ordinary instructions and refuses an expired scoped principal", async () => {
    await insertOrdinary();
    const ordinary = await get("/mcp-interaction-instructions", {
      Authorization: `Bearer ${ordinaryToken}`,
    });
    expect(ordinary.status).toBe(200);
    const ordinaryText = await ordinary.text();
    expect(ordinaryText).toContain("[TURN LIFECYCLE]");

    await insertScoped({ grant_expires_at: "2000-01-01T00:00:00.000Z" });
    const expired = await get("/mcp-interaction-instructions", {
      Authorization: `Bearer ${scopedToken}`,
    });
    expect(expired.status).toBe(401);
    expect(await expired.text()).not.toContain("[TURN LIFECYCLE]");
    const ordinaryAgain = await get("/mcp-interaction-instructions", {
      Authorization: `Bearer ${ordinaryToken}`,
    });
    expect(await ordinaryAgain.text()).toBe(ordinaryText);
  });

  it("does not use ordinary instructions when scoped and ordinary bearers are mixed", async () => {
    await insertScoped();
    await insertOrdinary();
    const response = await get("/mcp-interaction-instructions", {
      Authorization: `Bearer ${ordinaryToken}, Bearer ${scopedToken}`,
    });
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("[TURN LIFECYCLE]");
  });

  it("requires a verified signer whose key the instance operator declared", () => {
    const saved = process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS;
    const req = (verified: boolean, thumbprint?: string, tier = "operator_attested") =>
      ({
        attributionDecision: {
          signature_present: true,
          signature_verified: verified,
          resolved_tier: tier,
        },
        aauth: { verified, thumbprint },
      }) as any;
    try {
      process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS = " tp-operator , tp-second ";
      expect(hasOperatorSigner(req(true, "tp-operator"))).toBe(true);
      expect(hasOperatorSigner(req(true, "tp-second", "hardware"))).toBe(true);
      expect(hasOperatorSigner(req(true, "tp-someone-else"))).toBe(false);
      expect(hasOperatorSigner(req(true, "tp-operator-extra"))).toBe(false);
      expect(hasOperatorSigner(req(true, undefined))).toBe(false);
      expect(hasOperatorSigner(req(false, "tp-operator"))).toBe(false);
      expect(hasOperatorSigner({} as any)).toBe(false);
      process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS = "";
      expect(hasOperatorSigner(req(true, "tp-operator"))).toBe(false);
      delete process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS;
      expect(hasOperatorSigner(req(true, "tp-operator"))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS;
      else process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS = saved;
    }
  });

  it("issues a one-time digest-backed grant, then revokes it by grant id", async () => {
    const owner = randomUUID();
    const lookup = vi.spyOn(schemaRegistry, "loadActiveSchema").mockResolvedValue({} as any);
    try {
      const issued = await issueScopedReadGrant(owner, ["task", "issue"]);
      expect(issued.allowed_entity_types).toEqual(["issue", "task"]);
      expect(issued.grant_id).toMatch(/^grant_[a-z0-9]+$/);
      const db = await getDb();
      const stored = (await db
        .prepare(
          "SELECT user_id, access_token, token_digest, grant_expires_at, access_token_expires_at FROM mcp_oauth_connections WHERE grant_id = ?"
        )
        .get(issued.grant_id)) as Record<string, unknown>;
      expect(stored.user_id).toBe(owner);
      expect(stored.access_token).toBeNull();
      expect(stored.token_digest).toBe(digest(issued.credential));
      expect(stored.grant_expires_at).toBe(issued.expires_at);
      expect(stored.access_token_expires_at).toBe(issued.expires_at);
      expect(await resolveScopedReadPrincipal(issued.credential)).toMatchObject({
        graphOwner: owner,
        grantId: issued.grant_id,
      });
      expect(await listConnections(owner)).toContainEqual(
        expect.objectContaining({ grantId: issued.grant_id })
      );
      expect(JSON.stringify(await listConnections(owner))).not.toContain(issued.credential);
      await expect(issueScopedReadGrant(owner, ["issue"], 91)).rejects.toThrow();
      lookup.mockResolvedValueOnce(null);
      await expect(issueScopedReadGrant(owner, ["unknown_type"])).rejects.toThrow();
      await expect(revokeScopedReadGrant(issued.grant_id, randomUUID())).rejects.toThrow();
      expect(await resolveScopedReadPrincipal(issued.credential)).not.toBeNull();
      await revokeScopedReadGrant(issued.grant_id, owner);
      await expect(resolveScopedReadPrincipal(issued.credential)).rejects.toThrow();
      await expect(revokeScopedReadGrant(issued.grant_id, owner)).rejects.toThrow();
    } finally {
      lookup.mockRestore();
    }
  });

  it("keeps issuance disabled and refuses unsigned issue, revoke and scoped writes", async () => {
    const unauthenticated = await fetch(`${API_BASE}/mcp/oauth/scoped-grants`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowed_entity_types: ["issue"] }),
    });
    expect(unauthenticated.status).toBe(401);
    await insertOrdinary();
    const issue = await fetch(`${API_BASE}/mcp/oauth/scoped-grants`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ordinaryToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ allowed_entity_types: ["issue"] }),
    });
    expect(issue.status).toBe(403);
    const invalid = await fetch(`${API_BASE}/mcp/oauth/scoped-grants`, {
      method: "POST",
      headers: { Authorization: "Bearer synthetic-invalid", "Content-Type": "application/json" },
      body: JSON.stringify({ allowed_entity_types: ["issue"] }),
    });
    expect(invalid.status).toBe(401);
    const revoke = await fetch(`${API_BASE}/mcp/oauth/scoped-grants/grant_synthetic`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ordinaryToken}` },
    });
    expect(revoke.status).toBe(403);
    await insertScoped();
    const scopedWrite = await fetch(`${API_BASE}/mcp/oauth/scoped-grants`, {
      method: "POST",
      headers: { Authorization: `Bearer ${scopedToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ allowed_entity_types: ["issue"] }),
    });
    expect(scopedWrite.status).toBe(403);
  });
  it("refuses reads inside and outside the allowlist, unknown routes, and identity", async () => {
    await insertScoped();
    const auth = { Authorization: `Bearer ${scopedToken}` };
    for (const path of [
      "/entities?entity_type=issue",
      "/entities?entity_type=secret_note",
      "/me",
      "/session",
      "/robots.txt",
      "/mcp/oauth/status?grant_id=grant_synthetic",
      "/unclassified_scoped_route",
    ]) {
      const response = await get(path, auth);
      expect(response.status, path).toBe(403);
      expect((await response.json()).error_code, path).toBe("AUTH_SCOPED_READ_NOT_PERMITTED");
    }
    const preflight = await fetch(`${API_BASE}/entities`, { method: "OPTIONS", headers: auth });
    expect(preflight.status).toBe(403);
  });

  it("projects a scoped connection by grant id on service, list route, and status route", async () => {
    await insertScoped();
    const db = await getDb();
    const row = (await db
      .prepare("SELECT user_id, grant_id FROM mcp_oauth_connections WHERE id = ?")
      .get(rowId)) as { user_id: string; grant_id: string };
    await insertOrdinary(row.user_id);
    const serviceRows = await listConnections(row.user_id);
    expect(serviceRows).toContainEqual(expect.objectContaining({ grantId: row.grant_id }));
    expect(serviceRows).toContainEqual(
      expect.objectContaining({ connectionId: `ord_${connectionId}` })
    );
    expect(JSON.stringify(serviceRows)).not.toContain(`"connectionId":"${connectionId}"`);
    expect(JSON.stringify(serviceRows)).not.toContain("token_digest");
    expect(JSON.stringify(serviceRows)).not.toContain("refresh_placeholder");

    const list = await get("/mcp/oauth/connections", { Authorization: `Bearer ${ordinaryToken}` });
    expect(list.status).toBe(200);
    const listBody = await list.json();
    expect(JSON.stringify(listBody)).toContain(row.grant_id);
    expect(JSON.stringify(listBody)).not.toContain(`"connectionId":"${connectionId}"`);
    expect(JSON.stringify(listBody)).not.toContain("refresh_placeholder");

    const status = await get(`/mcp/oauth/status?grant_id=${row.grant_id}`);
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ status: "active", grant_id: row.grant_id });
    const privateLookup = await get(`/mcp/oauth/status?connection_id=${connectionId}`);
    expect(privateLookup.status).toBe(400);
    expect(JSON.stringify(await privateLookup.json())).not.toContain(connectionId);
  });

  it("reports a grant beyond the 90-day lifetime cap as expired, as authentication refuses it", async () => {
    const far = new Date(Date.now() + 100 * DAY_MS).toISOString();
    await insertScoped({ grant_expires_at: far, access_token_expires_at: far });
    const db = await getDb();
    const row = (await db
      .prepare("SELECT grant_id FROM mcp_oauth_connections WHERE id = ?")
      .get(rowId)) as { grant_id: string };
    await expect(resolveScopedReadPrincipal(scopedToken)).rejects.toThrow();
    const status = await get(`/mcp/oauth/status?grant_id=${row.grant_id}`);
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ status: "expired", grant_id: row.grant_id });
  });

  it("reports a grant with no owner as expired, as authentication refuses it", async () => {
    await insertScoped({ user_id: "" });
    const db = await getDb();
    const row = (await db
      .prepare("SELECT grant_id FROM mcp_oauth_connections WHERE id = ?")
      .get(rowId)) as { grant_id: string };
    await expect(resolveScopedReadPrincipal(scopedToken)).rejects.toThrow();
    const status = await get(`/mcp/oauth/status?grant_id=${row.grant_id}`);
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ status: "expired", grant_id: row.grant_id });
  });

  it("counts a supplied empty status key, and rejects an empty single key by name", async () => {
    const both = await get("/mcp/oauth/status?connection_id=a&grant_id=");
    expect(both.status).toBe(400);
    expect(JSON.stringify(await both.json())).toContain("exactly one of");
    const emptyGrant = await get("/mcp/oauth/status?grant_id=");
    expect(emptyGrant.status).toBe(400);
    expect(JSON.stringify(await emptyGrant.json())).toContain("grant_id");
    const emptyConnection = await get("/mcp/oauth/status?connection_id=");
    expect(emptyConnection.status).toBe(400);
    expect(JSON.stringify(await emptyConnection.json())).toContain("connection_id");
  });

  it("rejects a repeated status key with a 400 naming that key", async () => {
    for (const [query, name] of [
      ["grant_id=grant_a&grant_id=grant_b", "grant_id"],
      ["connection_id=a&connection_id=b", "connection_id"],
    ]) {
      const response = await get(`/mcp/oauth/status?${query}`);
      expect(response.status, query).toBe(400);
      const text = JSON.stringify(await response.json());
      expect(text, query).toContain(`${name} must be a single value`);
    }
  });

  it("answers a revoked scoped credential on the status route with 401 AUTH_INVALID", async () => {
    await insertScoped({ revoked_at: "2000-01-01T00:00:00.000Z" });
    const response = await get("/mcp/oauth/status?grant_id=grant_synthetic", {
      Authorization: `Bearer ${scopedToken}`,
    });
    expect(response.status).toBe(401);
    expect((await response.json()).error_code).toBe("AUTH_INVALID");
  });

  it("answers a malformed grant_id with a 400 that names grant_id", async () => {
    for (const bad of ["bad%20id", "grant_UPPER", "not-a-grant", "x".repeat(120)]) {
      const response = await get(`/mcp/oauth/status?grant_id=${bad}`);
      expect(response.status, bad).toBe(400);
      const text = JSON.stringify(await response.json());
      expect(text, bad).toContain("VALIDATION_INVALID_FIELD");
      expect(text, bad).toContain("grant_id");
      expect(text, bad).not.toContain("connection_id");
    }
  });

  it.each([
    ["a noncanonical grant id", { grant_id: "grant_UPPER-@" }],
    ["no allowed types", { allowed_entity_types: null }],
    ["unsorted allowed types", { allowed_entity_types: '["task","issue"]' }],
    ["a malformed token digest", { token_digest: "not-a-digest-@" }],
    [
      "an access expiry that differs from the grant expiry",
      { access_token_expires_at: "2099-01-01T00:00:00.000Z" },
    ],
  ])(
    "refuses to list a scoped row with %s, on the service and the list route",
    async (_name, overrides) => {
      // "@" marks a value that must be unique per run, because the test database persists.
      await insertScoped(
        Object.fromEntries(
          Object.entries(overrides).map(([key, value]) => [
            key,
            typeof value === "string" ? value.replace("@", rowId) : value,
          ])
        )
      );
      const db = await getDb();
      const row = (await db
        .prepare("SELECT user_id FROM mcp_oauth_connections WHERE id = ?")
        .get(rowId)) as { user_id: string };
      await insertOrdinary(row.user_id);
      await expect(listConnections(row.user_id)).rejects.toBeInstanceOf(
        ConnectionInventoryInvalidError
      );
      const list = await get("/mcp/oauth/connections", {
        Authorization: `Bearer ${ordinaryToken}`,
      });
      expect(list.status).toBe(500);
      const text = JSON.stringify(await list.json());
      expect(text).toContain("DB_QUERY_FAILED");
      expect(text).not.toContain("AUTH_SCOPED_READ_NOT_PERMITTED");
      expect(text).not.toContain(connectionId);
      expect(text).not.toContain("token_digest");
      expect(text).not.toContain("refresh_placeholder");
    }
  );

  it("still lists an expired but unrevoked scoped grant so it can be revoked", async () => {
    await insertScoped({
      grant_expires_at: new Date(Date.now() - DAY_MS).toISOString(),
      access_token_expires_at: new Date(Date.now() - DAY_MS).toISOString(),
    });
    const db = await getDb();
    const row = (await db
      .prepare("SELECT user_id, grant_id FROM mcp_oauth_connections WHERE id = ?")
      .get(rowId)) as { user_id: string; grant_id: string };
    expect(await listConnections(row.user_id)).toContainEqual(
      expect.objectContaining({ grantId: row.grant_id })
    );
  });

  it("explains that exactly one status key is required when both or neither are given", async () => {
    for (const query of ["connection_id=a&grant_id=grant_a", ""]) {
      const response = await get(`/mcp/oauth/status?${query}`);
      expect(response.status, query).toBe(400);
      expect(JSON.stringify(await response.json()), query).toContain("exactly one of");
    }
  });

  it("reports an unknown or revoked grant as expired, and an error when the status read fails", async () => {
    await insertScoped();
    const db = await getDb();
    const row = (await db
      .prepare("SELECT grant_id FROM mcp_oauth_connections WHERE id = ?")
      .get(rowId)) as { grant_id: string };
    const unknown = await get(`/mcp/oauth/status?grant_id=grant_unknown${rowId}`);
    expect(unknown.status).toBe(200);
    expect((await unknown.json()).status).toBe("expired");

    const original = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (String(sql).includes("WHERE grant_id = ?")) throw new Error("synthetic read failure");
      return original(sql);
    }) as typeof db.prepare);
    try {
      const failed = await get(`/mcp/oauth/status?grant_id=${row.grant_id}`);
      expect(failed.status).toBe(500);
      const text = JSON.stringify(await failed.json());
      expect(text).toContain("DB_QUERY_FAILED");
      expect(text).not.toContain("active");
    } finally {
      spy.mockRestore();
    }

    await db
      .prepare("UPDATE mcp_oauth_connections SET revoked_at = ? WHERE id = ?")
      .run(new Date().toISOString(), rowId);
    const revoked = await get(`/mcp/oauth/status?grant_id=${row.grant_id}`);
    expect(revoked.status).toBe(200);
    expect((await revoked.json()).status).toBe("expired");
  });

  it.each(["access_token", "guest_access_token"])(
    "refuses a scoped credential in the JSON body field %s beside an ordinary bearer",
    async (field) => {
      await insertScoped();
      await insertOrdinary();
      for (const path of ["/store", "/entities/query"]) {
        const response = await fetch(`${API_BASE}${path}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${ordinaryToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ [field]: scopedToken, entities: [], entity_type: "issue" }),
        });
        expect(response.status, `${field} ${path}`).toBe(403);
        expect((await response.json()).error_code, `${field} ${path}`).toBe(
          "AUTH_SCOPED_READ_NOT_PERMITTED"
        );
      }
      const mcp = await fetch(`${API_BASE}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ordinaryToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", [field]: scopedToken }),
      });
      expect(mcp.status, `${field} /mcp`).toBe(403);
    }
  );

  it("refuses a revoked scoped credential in the JSON body as invalid, not as a permission error", async () => {
    await insertScoped({ revoked_at: "2000-01-01T00:00:00.000Z" });
    const response = await fetch(`${API_BASE}/store`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ access_token: scopedToken, entities: [] }),
    });
    expect(response.status).toBe(401);
    expect((await response.json()).error_code).toBe("AUTH_INVALID");
  });

  it.each(["off", "audit", "enforce"])(
    "resolves the scoped principal and refuses reads and writes with agent-retrieve=%s",
    async (mode) => {
      process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE = mode;
      await insertScoped();
      const auth = { Authorization: `Bearer ${scopedToken}` };
      const me = await get("/me", auth);
      expect(me.status).toBe(403);
      expect(((await me.json()) as { error_code?: string }).error_code).toBe(
        "AUTH_SCOPED_READ_NOT_PERMITTED"
      );
      const entities = await get("/entities?entity_type=issue", auth);
      expect(entities.status).toBe(403);
      const write = await fetch(`${API_BASE}/store`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ entities: [{ entity_type: "issue", title: "synthetic" }] }),
      });
      expect(write.status).toBe(403);
    }
  );

  it.each([
    ["GET", "/mcp/oauth/connections"],
    ["DELETE", "/mcp/oauth/connections/ordinary-target"],
    ["GET", "/mcp/oauth/authorization-details?authorization_id=any"],
    ["GET", "/me"],
  ])("refuses a scoped bearer at %s %s before owner access", async (method, path) => {
    await insertScoped();
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${scopedToken}` },
    });
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error_code?: string }).error_code).toBe(
      "AUTH_SCOPED_READ_NOT_PERMITTED"
    );
  });

  it("refuses connection-id revocation of a scoped row and permits an ordinary row", async () => {
    const owner = randomUUID();
    await insertScoped({ user_id: owner });
    await insertOrdinary(owner);
    await expect(revokeConnection(connectionId, owner)).rejects.toMatchObject({
      code: "AUTH_SCOPED_READ_NOT_PERMITTED",
    });

    const scopedDelete = await fetch(`${API_BASE}/mcp/oauth/connections/${connectionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ordinaryToken}` },
    });
    expect(scopedDelete.status).toBe(403);
    expect(((await scopedDelete.json()) as { error_code: string }).error_code).toBe(
      "AUTH_SCOPED_READ_NOT_PERMITTED"
    );

    const db = await getDb();
    const scoped = (await db
      .prepare("SELECT revoked_at FROM mcp_oauth_connections WHERE connection_id = ?")
      .get(connectionId)) as { revoked_at: string | null };
    expect(scoped.revoked_at).toBeNull();

    const ordinaryDelete = await fetch(`${API_BASE}/mcp/oauth/connections/ord_${connectionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ordinaryToken}` },
    });
    expect(ordinaryDelete.status).toBe(200);
    const ordinary = (await db
      .prepare("SELECT revoked_at FROM mcp_oauth_connections WHERE connection_id = ?")
      .get(`ord_${connectionId}`)) as { revoked_at: string | null };
    expect(ordinary.revoked_at).not.toBeNull();
  });

  it("answers revoking a missing or another owner's ordinary connection with one 404 and leaves the other owner's active", async () => {
    const caller = randomUUID();
    await insertOrdinary(caller);
    const db = await getDb();
    const foreignId = `foreign_${connectionId}`;
    await db
      .prepare(
        `INSERT INTO mcp_oauth_connections
         (id, user_id, connection_id, refresh_token, access_token, access_token_expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `foreign_${rowId}`,
        randomUUID(),
        foreignId,
        `foreign_refresh_${rowId}`,
        `foreign-token-${rowId}`,
        new Date(Date.now() + DAY_MS).toISOString(),
        new Date().toISOString()
      );

    const revoke = (id: string) =>
      fetch(`${API_BASE}/mcp/oauth/connections/${id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ordinaryToken}` },
      });
    const missing = await revoke(`missing_${connectionId}`);
    const foreign = await revoke(foreignId);
    expect(missing.status).toBe(404);
    expect(foreign.status).toBe(404);
    const stable = (body: Record<string, unknown>) => {
      const { timestamp: _timestamp, ...rest } = body;
      return rest;
    };
    const missingBody = (await missing.json()) as Record<string, unknown>;
    const foreignBody = (await foreign.json()) as Record<string, unknown>;
    expect(stable(foreignBody)).toEqual(stable(missingBody));
    expect(missingBody.error_code).toBe("NOT_FOUND");
    expect(JSON.stringify(foreignBody)).not.toContain(foreignId);

    const untouched = (await db
      .prepare("SELECT revoked_at FROM mcp_oauth_connections WHERE connection_id = ?")
      .get(foreignId)) as { revoked_at: string | null };
    expect(untouched.revoked_at).toBeNull();
    await expect(revokeConnection(foreignId, caller)).rejects.toMatchObject({
      name: "OrdinaryConnectionNotFoundError",
    });
  });

  it("keeps scoped rows out of connection-id updates and token rotation", async () => {
    const owner = randomUUID();
    await insertScoped({ user_id: owner });
    await insertOrdinary(owner);
    const scopedRequest = await createLocalAuthorizationRequest({
      connectionId,
      redirectUri: "cursor://oauth",
      clientState: "scoped-test",
      codeChallenge: "test-challenge",
    });
    await expect(completeLocalAuthorization(scopedRequest.state, owner)).rejects.toMatchObject({
      code: "AUTH_SCOPED_READ_NOT_PERMITTED",
    });
    const db = await getDb();
    const scoped = (await db
      .prepare(
        "SELECT refresh_token, access_token, revoked_at FROM mcp_oauth_connections WHERE connection_id = ?"
      )
      .get(connectionId)) as {
      refresh_token: string;
      access_token: string | null;
      revoked_at: string | null;
    };
    expect(scoped).toEqual({
      refresh_token: `refresh_placeholder_${rowId}`,
      access_token: null,
      revoked_at: null,
    });
    await expect(getAccessTokenForConnection(connectionId)).rejects.toMatchObject({
      code: "OAUTH_CONNECTION_NOT_FOUND",
    });
    await expect(refreshAccessToken(`refresh_placeholder_${rowId}`)).rejects.toMatchObject({
      code: "OAUTH_CONNECTION_NOT_FOUND",
    });

    const ordinaryId = `ord_${connectionId}`;
    const ordinaryRequest = await createLocalAuthorizationRequest({
      connectionId: ordinaryId,
      redirectUri: "cursor://oauth",
      clientState: "ordinary-test",
      codeChallenge: "test-challenge",
    });
    await completeLocalAuthorization(ordinaryRequest.state, owner);
    const resolved = await getAccessTokenForConnection(ordinaryId);
    expect(resolved.userId).toBe(owner);
    const ordinary = (await db
      .prepare(
        "SELECT refresh_token, last_used_at FROM mcp_oauth_connections WHERE connection_id = ?"
      )
      .get(ordinaryId)) as { refresh_token: string; last_used_at: string | null };
    expect(ordinary.last_used_at).not.toBeNull();
    expect((await refreshAccessToken(ordinary.refresh_token)).access_token).toMatch(
      /^local_access_/
    );
  });

  it("answers public liveness as for a request with no credential", async () => {
    await insertScoped();
    const anonymous = await get("/health");
    const scoped = await get("/health", { Authorization: `Bearer ${scopedToken}` });
    expect(scoped.status).toBe(anonymous.status);
    expect(scoped.status).toBe(200);
    expect(await scoped.text()).toBe(await anonymous.text());
  });

  it("refuses a revoked grant on the next request without a guest fallback", async () => {
    await insertScoped();
    const auth = { Authorization: `Bearer ${scopedToken}` };
    expect((await get("/me", auth)).status).toBe(403);
    const db = await getDb();
    await db
      .prepare("UPDATE mcp_oauth_connections SET revoked_at = ? WHERE id = ?")
      .run(new Date().toISOString(), rowId);
    expect((await get("/me", auth)).status).toBe(401);
  });

  it("refuses an expired grant", async () => {
    const past = new Date(Date.now() - DAY_MS).toISOString();
    await insertScoped({ grant_expires_at: past, access_token_expires_at: past });
    expect((await get("/me", { Authorization: `Bearer ${scopedToken}` })).status).toBe(401);
  });

  it.each([
    ["valid", {}, 403, "AUTH_SCOPED_READ_NOT_PERMITTED"],
    ["expired", { grant_expires_at: "2000-01-01T00:00:00.000Z" }, 401, "AUTH_INVALID"],
    ["revoked", { revoked_at: "2000-01-01T00:00:00.000Z" }, 401, "AUTH_INVALID"],
    ["partial", { allowed_entity_types: null }, 401, "AUTH_INVALID"],
  ])(
    "uses the correct REST refusal for a %s scoped match",
    async (_state, overrides, status, code) => {
      await insertScoped(overrides);
      const response = await get("/me", { Authorization: `Bearer ${scopedToken}` });
      expect(response.status).toBe(status);
      expect((await response.json()).error_code).toBe(code);
    }
  );

  it("refuses the grant id and connection id as bearers", async () => {
    await insertScoped();
    expect((await get("/me", { Authorization: `Bearer grant_${rowId}` })).status).toBe(401);
    expect((await get("/me", { Authorization: `Bearer ${connectionId}` })).status).toBe(401);
  });

  it("keeps an ordinary session bearer working", async () => {
    await insertOrdinary();
    expect((await get("/me", { Authorization: `Bearer ${ordinaryToken}` })).status).toBe(200);
  });

  it("keeps the replay harness's empty Bearer header on the local admission path", async () => {
    expect((await get("/me", { authorization: "Bearer " })).status).toBe(200);
    await expect(assertNoScopedCredentialInRequest({ headers: {} })).resolves.toBeUndefined();
  });

  it("lets ordinary header shapes reach their existing admission paths", async () => {
    await insertOrdinary();
    const ordinaryHeaders = [
      { authorization: `bearer ${ordinaryToken}` },
      { authorization: `Bearer  ${ordinaryToken} ` },
      { authorization: `Bearer ${ordinaryToken}`, "X-Connection-Id": `ord_${connectionId}` },
      { authorization: `Bearer ${ordinaryToken}, Signature synthetic-admission` },
    ];
    for (const headers of ordinaryHeaders) {
      await expect(assertNoScopedCredentialInRequest({ headers })).resolves.toBeUndefined();
    }
    expect((await get("/me", { authorization: `bearer ${ordinaryToken}` })).status).toBe(200);
    expect((await get("/me", { authorization: `Bearer  ${ordinaryToken} ` })).status).toBe(200);
    expect(
      (
        await get("/me", {
          Authorization: `Bearer ${ordinaryToken}`,
          "X-Connection-Id": `ord_${connectionId}`,
        })
      ).status
    ).toBe(200);
  });

  it("still catches scoped digests in case-insensitive, spaced Authorization shapes", async () => {
    await insertScoped();
    for (const authorization of [
      `bearer ${scopedToken}`,
      `Bearer  ${scopedToken} `,
      `Bearer ${scopedToken}, Signature synthetic-admission`,
    ]) {
      await expect(
        assertNoScopedCredentialInRequest({ headers: { authorization } })
      ).rejects.toMatchObject({ code: "AUTH_SCOPED_READ_NOT_PERMITTED" });
    }
  });

  it("keeps ordinary Bearer plus AAuth admission on the admitted owner path", async () => {
    const next = vi.fn();
    const request = {
      method: "GET",
      path: "/me",
      headers: { authorization: "Bearer synthetic-ordinary, Signature synthetic-admission" },
      query: {},
      body: {},
      cookies: {},
      authenticatedUserId: "admitted-owner",
      aauthAdmission: { admitted: true, user_id: "admitted-owner" },
    };
    await restAuthMiddleware(request as any, {} as any, next);
    expect(next).toHaveBeenCalledOnce();
    expect(request.authenticatedUserId).toBe("admitted-owner");
  });

  it("refuses a scoped bearer before AAuth admission can stamp a principal or call next", async () => {
    await insertScoped();
    const next = vi.fn();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));
    const request = {
      method: "GET",
      path: "/me",
      headers: { authorization: `Bearer ${scopedToken}` },
      query: {},
      body: {},
      cookies: {},
      authenticatedUserId: "admitted-owner",
      aauthAdmission: { admitted: true, user_id: "admitted-owner" },
    };
    await restAuthMiddleware(request as any, { status } as any, next);
    expect(status).toHaveBeenCalledWith(403);
    expect(json.mock.calls[0]?.[0]).toMatchObject({
      error_code: "AUTH_SCOPED_READ_NOT_PERMITTED",
    });
    expect(request).not.toHaveProperty("principal");
    expect(next).not.toHaveBeenCalled();
  });

  const restMixedCases: Array<[string, (token: string) => Record<string, string>]> = [
    [
      "AAuth-style extra fields",
      (token: string) => ({ Authorization: `Bearer ${token}, Signature value` }),
    ],
    [
      "connection id header",
      (token: string) => ({
        Authorization: `Bearer ${token}`,
        "X-Connection-Id": "other-connection",
      }),
    ],
    [
      "cookie",
      (token: string) => ({ Authorization: `Bearer ${token}`, Cookie: "session=other-session" }),
    ],
    [
      "session id",
      (token: string) => ({
        Authorization: `Bearer ${token}`,
        "Mcp-Session-Id": "other-session",
      }),
    ],
  ];

  it.each(restMixedCases)("refuses scoped bearer with %s on REST", async (_name, headers) => {
    await insertScoped();
    const response = await get("/me", headers(scopedToken));
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error_code?: string }).error_code).toBe(
      "AUTH_SCOPED_READ_NOT_PERMITTED"
    );
  });

  it("refuses a scoped token in a guest query despite an ordinary bearer", async () => {
    await insertScoped();
    await insertOrdinary();
    const response = await get(`/me?access_token=${encodeURIComponent(scopedToken)}`, {
      Authorization: `Bearer ${ordinaryToken}`,
    });
    expect(response.status).toBe(403);
  });

  it("refuses an expired scoped token in a guest query despite an ordinary bearer", async () => {
    await insertScoped({ grant_expires_at: "2000-01-01T00:00:00.000Z" });
    await insertOrdinary();
    const response = await get(`/me?access_token=${encodeURIComponent(scopedToken)}`, {
      Authorization: `Bearer ${ordinaryToken}`,
    });
    expect(response.status).toBe(401);
    expect((await response.json()).error_code).toBe("AUTH_INVALID");
  });

  it("refuses a scoped cookie despite an ordinary bearer", async () => {
    await insertScoped();
    await insertOrdinary();
    const response = await get("/me", {
      Authorization: `Bearer ${ordinaryToken}`,
      Cookie: `neotoma_session=${scopedToken}`,
    });
    expect(response.status).toBe(403);
  });

  it("checks both Authorization header variants before AAuth admission", async () => {
    await insertScoped();
    const next = vi.fn();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));
    await restAuthMiddleware(
      {
        method: "GET",
        path: "/me",
        headers: {
          authorization: `Bearer ${ordinaryToken}`,
          Authorization: `Bearer ${scopedToken}`,
        },
        query: {},
        body: {},
        cookies: {},
        authenticatedUserId: "admitted-owner",
        aauthAdmission: { admitted: true, user_id: "admitted-owner" },
      } as any,
      { status } as any,
      next
    );
    expect(status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});

describe("scoped read sign-in authentication (MCP over HTTP)", () => {
  it.each([
    ["valid", {}],
    ["expired", { grant_expires_at: "2000-01-01T00:00:00.000Z" }],
    ["revoked", { revoked_at: "2000-01-01T00:00:00.000Z" }],
    ["partial", { allowed_entity_types: null }],
  ])("refuses a %s scoped match before MCP dispatch", async (_state, overrides) => {
    await insertScoped(overrides);
    const response = await mcpInitialize({ Authorization: `Bearer ${scopedToken}` });
    expect(response.status).toBe(_state === "valid" ? 403 : 401);
    expect((await response.json()).error_code).toBe(
      _state === "valid" ? "AUTH_SCOPED_READ_NOT_PERMITTED" : "AUTH_INVALID"
    );
  });

  it("refuses the scoped row's connection id alone", async () => {
    await insertScoped();
    const res = await mcpInitialize({ "X-Connection-Id": connectionId });
    expect(res.status).toBe(401);
  });

  it("refuses the connection id paired with a mismatched token", async () => {
    await insertScoped();
    const res = await mcpInitialize({
      "X-Connection-Id": connectionId,
      Authorization: "Bearer synthetic-mismatched-token",
    });
    expect(res.status).toBe(401);
  });

  it("does not open an owner-wide MCP session with the scoped credential", async () => {
    await insertScoped();
    const res = await mcpInitialize({ Authorization: `Bearer ${scopedToken}` });
    expect(res.status).toBe(403);
  });

  const mcpMixedCases: Array<[string, (token: string) => Record<string, string>]> = [
    [
      "connection id",
      (token: string) => ({
        Authorization: `Bearer ${token}`,
        "X-Connection-Id": `ord_${connectionId}`,
      }),
    ],
    [
      "session id",
      (token: string) => ({
        Authorization: `Bearer ${token}`,
        "Mcp-Session-Id": "other-session",
      }),
    ],
    ["extra fields", (token: string) => ({ Authorization: `Bearer ${token}, Signature value` })],
    [
      "cookie",
      (token: string) => ({ Authorization: `Bearer ${token}`, Cookie: "session=other-session" }),
    ],
  ];

  it.each(mcpMixedCases)("refuses a scoped bearer paired with %s", async (_name, headers) => {
    await insertScoped();
    if (_name === "connection id") await insertOrdinary();
    const response = await mcpInitialize(headers(scopedToken));
    expect(response.status).toBe(403);
  });
});

describe("owner-session caller inventory", () => {
  it("routes every production session-token call through the owner-only helper", () => {
    const sources = readdirSync(resolve(process.cwd(), "src"), { recursive: true })
      .map((entry) => `src/${entry}`)
      .filter(
        (entry) =>
          entry.endsWith(".ts") && !entry.includes("/__tests__/") && !entry.endsWith(".test.ts")
      );
    const calls = sources.flatMap((file) => {
      const content = readFileSync(resolve(process.cwd(), file), "utf8");
      return [...content.matchAll(/\bvalidateSessionToken\s*\(/g)].map(
        (match) => `${file}:${match.index}`
      );
    });
    const service = readFileSync(resolve(process.cwd(), "src/services/mcp_auth.ts"), "utf8");
    // The definition and the two guarded entrances (owner-only and scoped-only), all in the service.
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.startsWith("src/services/mcp_auth.ts:"))).toBe(true);
    expect(service).toMatch(
      /validateOwnerSessionToken[\s\S]*?validateSessionToken\(token\)[\s\S]*?validated\.scopedRead/
    );
    expect(service).toMatch(
      /validateScopedSessionToken[\s\S]*?validateSessionToken\(token\)[\s\S]*?!validated\.scopedRead[\s\S]*?ScopedConnectionInvalidError/
    );
  });
});
