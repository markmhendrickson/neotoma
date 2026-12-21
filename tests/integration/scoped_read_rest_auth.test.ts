/**
 * Read-only scoped sign-in, authentication step: a scoped read credential is
 * resolved on every REST and MCP-over-HTTP request from its stored row, by
 * digest only, and fails closed. Until the scoped operation gate lands, a
 * resolved scoped principal is refused on every authenticated route; public
 * liveness is unaffected. Drives the real Express app over HTTP with synthetic
 * rows only.
 */

import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { app } from "../../src/actions.js";
import { getDb } from "../../src/repositories/db/connection.js";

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
      randomUUID(),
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

  it("answers public liveness as for a request with no credential", async () => {
    await insertScoped();
    const anonymous = await get("/health");
    const scoped = await get("/health", { Authorization: `Bearer ${scopedToken}` });
    expect(scoped.status).toBe(anonymous.status);
    expect(scoped.status).toBe(200);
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

  it("refuses the grant id and connection id as bearers", async () => {
    await insertScoped();
    expect((await get("/me", { Authorization: `Bearer grant_${rowId}` })).status).toBe(401);
    expect((await get("/me", { Authorization: `Bearer ${connectionId}` })).status).toBe(401);
  });

  it("keeps an ordinary session bearer working", async () => {
    await insertOrdinary();
    expect((await get("/me", { Authorization: `Bearer ${ordinaryToken}` })).status).toBe(200);
  });
});

describe("scoped read sign-in authentication (MCP over HTTP)", () => {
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
    expect(res.status).toBe(401);
  });
});
