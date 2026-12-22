/**
 * Read-only scoped sign-in, status route on the remote storage branch: GET /mcp/oauth/status for a
 * grant id answers expired for a confirmed missing or revoked row, active for a usable row, and a
 * server error (never expired) when the stored row cannot be read. The remote client is a fake; no
 * network is used.
 */

import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  error: null as unknown,
}));

vi.mock("../../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/config.js")>();
  return { ...actual, config: { ...actual.config, storageBackend: "supabase" } };
});

vi.mock("../../src/db.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db.js")>();
  return {
    ...actual,
    db: {
      ...actual.db,
      from: (table: string) => {
        if (table !== "mcp_oauth_connections") return actual.db.from(table);
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () => chain,
          single: () => chain,
          then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
            Promise.resolve({ data: fake.row, error: fake.error }).then(resolve, reject),
        };
        return chain;
      },
    },
  };
});

import { app } from "../../src/actions.js";

const API_PORT = 18497;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const GRANT = `grant_${"d".repeat(32)}`;

let httpServer: ReturnType<typeof createServer>;

function usableRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const expiresAt = new Date(Date.now() + 5 * DAY_MS).toISOString();
  return {
    user_id: randomUUID(),
    access_mode: "read_only_types",
    allowed_entity_types: '["issue"]',
    token_digest: createHash("sha256").update("synthetic-credential", "utf8").digest("hex"),
    grant_id: GRANT,
    revoked_at: null,
    grant_expires_at: expiresAt,
    access_token_expires_at: expiresAt,
    ...overrides,
  };
}

function status(): Promise<Response> {
  return fetch(`${API_BASE}/mcp/oauth/status?grant_id=${GRANT}`);
}

beforeAll(async () => {
  httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(API_PORT, "127.0.0.1", resolve));
});

afterAll(async () => {
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(() => {
  fake.row = null;
  fake.error = null;
});

describe("GET /mcp/oauth/status for a grant on the remote storage branch", () => {
  it("answers active for a usable grant", async () => {
    fake.row = usableRow();
    const response = await status();
    expect(response.status).toBe(200);
    expect((await response.json()) as { status: string }).toMatchObject({ status: "active" });
  });

  it("answers expired for a confirmed missing row and for a revoked row", async () => {
    fake.row = null;
    const missing = await status();
    expect(missing.status).toBe(200);
    expect(await missing.json()).toMatchObject({ status: "expired" });

    fake.row = usableRow({ revoked_at: new Date().toISOString() });
    const revoked = await status();
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toMatchObject({ status: "expired" });
  });

  it("answers a server error, never expired, when the stored row cannot be read", async () => {
    fake.error = new Error("status read failed");
    const response = await status();
    expect(response.status).toBe(500);
    const body = (await response.json()) as { status?: string; error_code?: string };
    expect(body.status).toBeUndefined();
    expect(body.error_code).toBe("DB_QUERY_FAILED");
  });
});

describe("GET /mcp/oauth/status by connection id on the remote storage branch", () => {
  const CONNECTION = "conn_synthetic_remote_0001";
  const byConnection = () => fetch(`${API_BASE}/mcp/oauth/status?connection_id=${CONNECTION}`);

  it("sends a scoped connection id to the grant lookup and never echoes it", async () => {
    fake.row = usableRow({ connection_id: CONNECTION });
    const response = await byConnection();
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).toContain("Use grant_id");
    expect(text).not.toContain(CONNECTION);
    expect(text).not.toContain('"status":"active"');
  });

  it("still answers an ordinary connection id with its status", async () => {
    fake.row = {
      access_mode: null,
      grant_id: null,
      allowed_entity_types: null,
      grant_expires_at: null,
      token_digest: null,
      revoked_at: null,
    };
    const response = await byConnection();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "active", connection_id: CONNECTION });
  });

  it("answers a server error when the stored row cannot be read, never an ordinary status", async () => {
    fake.error = new Error("lookup failed");
    const response = await byConnection();
    expect(response.status).toBe(500);
    const body = (await response.json()) as { status?: string; error_code?: string };
    expect(body.status).toBeUndefined();
    expect(body.error_code).toBe("DB_QUERY_FAILED");
  });
});
