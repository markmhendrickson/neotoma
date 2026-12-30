import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { app } from "../../src/actions.js";
import { db } from "../../src/db.js";
import { NeotomaServer } from "../../src/server.js";
import { WorkerDbTimeoutError } from "../../src/repositories/worker/worker_file_database.js";
import * as mcpAuth from "../../src/services/mcp_auth.js";
import * as mcpOAuth from "../../src/services/mcp_oauth.js";

const missingId = "ent_" + "f".repeat(32);
let server: Server;
let baseUrl: string;

async function request(path: string, body?: unknown, authorization?: string): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(authorization ? { authorization } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function failReadsOf(tableName: string): () => void {
  const originalFrom = db.from.bind(db);
  const spy = vi.spyOn(db, "from").mockImplementation(((table: string) => {
    if (table !== tableName) return originalFrom(table);
    const query: Record<string | symbol, unknown> = {};
    const proxy = new Proxy(query, {
      get(_target, key) {
        if (key === "then") {
          return (resolve: (value: unknown) => void, reject: (reason: unknown) => void) =>
            Promise.resolve({
              data: null,
              error: { code: "READ_UNAVAILABLE", message: "DB statement exceeded 100ms" },
              count: null,
            }).then(resolve, reject);
        }
        return () => proxy;
      },
    });
    return proxy as unknown as ReturnType<typeof db.from>;
  }) as typeof db.from);
  return () => spy.mockRestore();
}

beforeAll(async () => {
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  baseUrl = `http://127.0.0.1:${address.port}`;
  // Resolve the local test principal before faults are injected.
  await request(`/entities/${missingId}`);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("reader timeouts on REST entity reads", () => {
  const cases: Array<[string, string, unknown | undefined]> = [
    ["entities", `/entities/${missingId}`, undefined],
    ["entities", "/entities/query", { entity_type: "synthetic_probe" }],
    ["entities", "/retrieve_entity_by_identifier", { identifier: missingId }],
    ["entity_snapshots", "/get_entity_snapshot", { entity_id: missingId }],
    ["relationship_snapshots", "/list_relationships", { entity_id: missingId }],
  ];

  for (const [table, path, body] of cases) {
    it(`${path} returns a retryable 503 when its ${table} read times out`, async () => {
      const restore = failReadsOf(table);
      try {
        const response = await request(path, body);
        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).toBe("3");
        expect(await response.json()).toMatchObject({ error_code: "READ_UNAVAILABLE" });
      } finally {
        restore();
      }
    });
  }

  it("keeps a confirmed missing entity at 404", async () => {
    expect((await request(`/entities/${missingId}`)).status).toBe(404);
  });

  it("keeps a bad bearer at 401", async () => {
    expect((await request(`/entities/${missingId}`, undefined, "Bearer invalid")).status).toBe(401);
  });

  it("returns 503 instead of 401 when REST bearer resolution times out", async () => {
    const spy = vi
      .spyOn(mcpAuth, "validateOwnerSessionToken")
      .mockRejectedValue(new WorkerDbTimeoutError("DB statement exceeded 100ms", 100));
    try {
      const response = await request(`/entities/${missingId}`, undefined, "Bearer synthetic");
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("3");
      expect(await response.json()).toMatchObject({ error_code: "READ_UNAVAILABLE" });
    } finally {
      spy.mockRestore();
    }
  });

  it("returns a retryable JSON-RPC error when MCP bearer resolution times out", async () => {
    const spy = vi
      .spyOn(mcpOAuth, "validateTokenAndGetConnectionId")
      .mockRejectedValue(new WorkerDbTimeoutError("DB statement exceeded 100ms", 100));
    try {
      const response = await request(
        "/mcp",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "timeout-probe", version: "0.0.0" },
          },
        },
        "Bearer synthetic"
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("3");
      expect(await response.json()).toMatchObject({
        error: { data: { error_code: "READ_UNAVAILABLE" } },
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("returns a retryable MCP tool error instead of an empty identifier result", async () => {
    const restore = failReadsOf("entities");
    try {
      const mcp = new NeotomaServer();
      await expect(
        mcp.executeToolForCli(
          "retrieve_entity_by_identifier",
          { identifier: missingId },
          "00000000-0000-0000-0000-000000000000"
        )
      ).rejects.toMatchObject({
        data: { error_code: "READ_UNAVAILABLE", retryable: true },
      });
    } finally {
      restore();
    }
  });
});
