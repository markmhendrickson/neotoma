/**
 * Connection inventory and ordinary revocation on the remote storage branch, through the HTTP
 * routes: GET /mcp/oauth/connections lists a scoped grant longer than the 30-day default by its
 * grant id (never its connection id or digest), and DELETE /mcp/oauth/connections/:id answers one 404 for a missing or another
 * owner's ordinary connection (without writing), a server error when the row cannot be read, and
 * success only after the revocation reads back. The remote client is a fake; no network is used.
 */

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  listRows: [] as Array<Record<string, unknown>>,
  existing: null as Record<string, unknown> | null,
  existingError: null as unknown,
  updateData: [] as Array<Record<string, unknown>>,
  updateCalls: 0,
  revokedAt: null as unknown,
  readBack: "echo" as "echo" | "stale" | "error",
}));

vi.mock("../../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/config.js")>();
  return { ...actual, config: { ...actual.config, storageBackend: "supabase" } };
});

vi.mock("../../src/services/mcp_auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/mcp_auth.js")>();
  return {
    ...actual,
    validateOwnerSessionToken: async () => ({ userId: "00000000-0000-4000-8000-000000000001" }),
  };
});

vi.mock("../../src/db.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db.js")>();
  const chain = (op: "select" | "update", payload?: Record<string, unknown>) => {
    const state = { maybe: false, single: false, ordered: false };
    const result = () => {
      if (op === "update") {
        fake.updateCalls += 1;
        fake.revokedAt = payload?.revoked_at ?? null;
        return { data: fake.updateData, error: null };
      }
      if (state.maybe) return { data: fake.existing, error: fake.existingError };
      if (state.single) {
        if (fake.readBack === "error") return { data: null, error: new Error("read-back failed") };
        // "stale": the stored value is not the value that was written.
        if (fake.readBack === "stale") return { data: { revoked_at: null }, error: null };
        return { data: { revoked_at: fake.revokedAt }, error: null };
      }
      return { data: fake.listRows, error: null };
    };
    const c: Record<string, unknown> = {
      eq: () => c,
      is: () => c,
      select: () => c,
      order: () => {
        state.ordered = true;
        return c;
      },
      maybeSingle: () => {
        state.maybe = true;
        return c;
      },
      single: () => {
        state.single = true;
        return c;
      },
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(result()).then(resolve, reject),
    };
    return c;
  };
  return {
    ...actual,
    db: {
      ...actual.db,
      from: (table: string) =>
        table === "mcp_oauth_connections"
          ? {
              select: () => chain("select"),
              update: (values: Record<string, unknown>) => chain("update", values),
            }
          : actual.db.from(table),
    },
  };
});

import { app } from "../../src/actions.js";

const API_PORT = 18498;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const GRANT = `grant_${"e".repeat(32)}`;
const SCOPED_CONNECTION = `scoped_${"f".repeat(32)}`;
const ORDINARY = "ord_synthetic_remote_0001";
const AUTH = { Authorization: "Bearer synthetic-owner-session" };
const DIGEST = createHash("sha256").update("synthetic-credential", "utf8").digest("hex");

let httpServer: ReturnType<typeof createServer>;

function scopedRow(days: number): Record<string, unknown> {
  const expiresAt = new Date(Date.now() + days * DAY_MS).toISOString();
  return {
    connection_id: SCOPED_CONNECTION,
    grant_id: GRANT,
    access_mode: "read_only_types",
    allowed_entity_types: '["issue"]',
    token_digest: DIGEST,
    grant_expires_at: expiresAt,
    access_token_expires_at: expiresAt,
    client_name: "Read-only grant",
    created_at: new Date().toISOString(),
    last_used_at: null,
  };
}

function ordinaryRow(): Record<string, unknown> {
  return {
    connection_id: ORDINARY,
    grant_id: null,
    access_mode: null,
    allowed_entity_types: null,
    token_digest: null,
    grant_expires_at: null,
    access_token_expires_at: null,
    client_name: "Cursor",
    created_at: new Date().toISOString(),
    last_used_at: null,
  };
}

const list = () => fetch(`${API_BASE}/mcp/oauth/connections`, { headers: AUTH });
const revoke = (id = ORDINARY) =>
  fetch(`${API_BASE}/mcp/oauth/connections/${id}`, { method: "DELETE", headers: AUTH });

beforeAll(async () => {
  httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(API_PORT, "127.0.0.1", resolve));
});

afterAll(async () => {
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(() => {
  fake.listRows = [];
  fake.existing = null;
  fake.existingError = null;
  fake.updateData = [];
  fake.updateCalls = 0;
  fake.revokedAt = null;
  fake.readBack = "echo";
});

describe("GET /mcp/oauth/connections on the remote storage branch", () => {
  it("lists a 60-day scoped grant by its grant id, never its connection id or digest", async () => {
    fake.listRows = [scopedRow(60), ordinaryRow()];
    const response = await list();
    expect(response.status).toBe(200);
    const text = await response.text();
    const body = JSON.parse(text) as { connections: Array<Record<string, unknown>> };
    expect(body.connections).toHaveLength(2);
    const scoped = body.connections.find((c) => c.grantId === GRANT);
    expect(scoped).toBeDefined();
    expect(scoped).not.toHaveProperty("connectionId");
    expect(body.connections.find((c) => c.connectionId === ORDINARY)).toBeDefined();
    expect(text).not.toContain(SCOPED_CONNECTION);
    expect(text).not.toContain(DIGEST);
  });
});

describe("DELETE /mcp/oauth/connections/:id on the remote storage branch", () => {
  it("answers one 404 for a missing or another owner's ordinary connection, without writing", async () => {
    // The store filters by the caller's owner id, so another owner's row reads the same as no row.
    fake.existing = null;
    const first = await revoke();
    const second = await revoke("ord_synthetic_remote_0002");
    for (const response of [first, second]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        error_code: "NOT_FOUND",
        message: "Connection not found",
      });
    }
    expect(fake.updateCalls).toBe(0);
  });

  it("answers a server error, never a success or a 404, when the row cannot be read", async () => {
    fake.existingError = new Error("read failed");
    const response = await revoke();
    expect(response.status).toBe(500);
    const body = (await response.json()) as {
      success?: boolean;
      error_code?: string;
      message?: string;
    };
    // The declared 500 envelope (openapi.yaml, mcpOAuthRevokeConnection).
    expect(body.success).toBeUndefined();
    expect(body.error_code).toBe("DB_QUERY_FAILED");
    expect(typeof body.message).toBe("string");
    expect(fake.updateCalls).toBe(0);
  });

  it.each([
    ["the update changes no row", { updateData: [], readBack: "echo" as const }],
    [
      "the read-back is stale",
      { updateData: [{ connection_id: ORDINARY }], readBack: "stale" as const },
    ],
    [
      "the read-back fails",
      { updateData: [{ connection_id: ORDINARY }], readBack: "error" as const },
    ],
  ])("answers the declared 500 envelope, never success, when %s", async (_label, setup) => {
    fake.existing = ordinaryRow();
    fake.updateData = setup.updateData;
    fake.readBack = setup.readBack;
    const response = await revoke();
    expect(response.status).toBe(500);
    const body = (await response.json()) as { success?: boolean; error_code?: string };
    expect(body.success).toBeUndefined();
    expect(body.error_code).toBe("DB_QUERY_FAILED");
    expect(fake.updateCalls).toBe(1);
  });

  it("revokes an ordinary connection only after the revocation reads back", async () => {
    fake.existing = ordinaryRow();
    fake.updateData = [{ connection_id: ORDINARY }];
    const response = await revoke();
    expect(response.status).toBe(200);
    expect(fake.updateCalls).toBe(1);
    expect(fake.revokedAt).toBeTruthy();
  });
});
