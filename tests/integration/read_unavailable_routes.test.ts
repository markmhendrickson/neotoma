import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { app } from "../../src/actions.js";
import { db } from "../../src/db.js";
import { createLocalDbClient } from "../../src/repositories/sqlite/local_db_adapter.js";
import * as dbConnection from "../../src/repositories/db/connection.js";
import type { DbDatabase } from "../../src/repositories/db/driver.js";
import { NeotomaServer } from "../../src/server.js";
import { WorkerDbTimeoutError } from "../../src/repositories/worker/worker_file_database.js";
import * as mcpAuth from "../../src/services/mcp_auth.js";
import * as mcpOAuth from "../../src/services/mcp_oauth.js";
import * as currentStateReads from "../../src/services/current_state_reads.js";
import { modernPost } from "../helpers/mcp_http_modern.js";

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
    ["observations", "/observations/query", { entity_id: missingId }],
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
        error: {
          data: { error_code: "READ_UNAVAILABLE", retryable: true, retry_after_seconds: 3 },
        },
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps credential storage timeouts distinct from invalid tokens on REST and MCP", async () => {
    const timeout = new WorkerDbTimeoutError("DB statement exceeded 100ms", 100);
    const fakeDb = {
      prepare: () => ({
        get: async () => {
          throw timeout;
        },
      }),
    } as unknown as DbDatabase;
    const spy = vi.spyOn(dbConnection, "getDb").mockResolvedValue(fakeDb);
    try {
      await expect(mcpAuth.validateOwnerSessionToken("synthetic")).rejects.toMatchObject({
        name: "WorkerDbTimeoutError",
      });
      await expect(mcpOAuth.validateTokenAndGetConnectionId("synthetic")).rejects.toMatchObject({
        name: "WorkerDbTimeoutError",
      });
      const rest = await request(`/entities/${missingId}`, undefined, "Bearer synthetic");
      expect(rest.status).toBe(503);
      expect(rest.headers.get("retry-after")).toBe("3");
      expect(await rest.json()).toMatchObject({ error_code: "READ_UNAVAILABLE" });

      const mcp = await modernPost(
        baseUrl,
        {
          id: 22,
          method: "tools/call",
          params: {
            name: "retrieve_entity_by_identifier",
            arguments: { identifier: missingId },
          },
        },
        { headers: { Authorization: "Bearer synthetic" } }
      );
      expect(mcp.status).toBe(503);
      expect(mcp.headers.get("retry-after")).toBe("3");
      expect(mcp.body?.error?.data).toMatchObject({
        error_code: "READ_UNAVAILABLE",
        retryable: true,
        retry_after_seconds: 3,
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
        data: { error_code: "READ_UNAVAILABLE", retryable: true, retry_after_seconds: 3 },
      });
    } finally {
      restore();
    }
  });
});

describe("read unavailable parity across REST and MCP", () => {
  const userId = "00000000-0000-0000-0000-000000000000";
  for (const [table, name, args] of [
    ["entities", "retrieve_entity_by_identifier", { identifier: missingId }],
    ["relationship_snapshots", "list_relationships", { entity_id: missingId }],
  ] as const) {
    it(`returns retry metadata from a real MCP ${name} tools/call`, async () => {
      const restore = failReadsOf(table);
      try {
        const reply = await modernPost(baseUrl, {
          id: 21,
          method: "tools/call",
          params: { name, arguments: args },
        });
        expect(reply.body?.error?.data).toMatchObject({
          error_code: "READ_UNAVAILABLE",
          retryable: true,
          retry_after_seconds: 3,
        });
      } finally {
        restore();
      }
    });
  }
  const cases: Array<{
    table: string;
    path: string;
    body: Record<string, unknown>;
    tool: string;
    args: Record<string, unknown>;
  }> = [
    {
      table: "entities",
      path: "/entities/query",
      body: { entity_type: "synthetic_probe" },
      tool: "retrieve_entities",
      args: { entity_type: "synthetic_probe" },
    },
    {
      table: "entities",
      path: "/get_entity_snapshot",
      body: { entity_id: missingId },
      tool: "retrieve_entity_snapshot",
      args: { entity_id: missingId },
    },
    {
      table: "relationship_snapshots",
      path: "/relationships/snapshot",
      body: {
        relationship_type: "PART_OF",
        source_entity_id: missingId,
        target_entity_id: missingId,
      },
      tool: "get_relationship_snapshot",
      args: {
        relationship_type: "PART_OF",
        source_entity_id: missingId,
        target_entity_id: missingId,
      },
    },
    {
      table: "relationship_snapshots",
      path: "/list_relationships",
      body: { entity_id: missingId },
      tool: "list_relationships",
      args: { entity_id: missingId },
    },
    {
      table: "observations",
      path: "/list_observations",
      body: { entity_id: missingId },
      tool: "list_observations",
      args: { entity_id: missingId },
    },
    {
      table: "entity_snapshots",
      path: "/get_field_provenance",
      body: { entity_id: missingId, field: "title" },
      tool: "retrieve_field_provenance",
      args: { entity_id: missingId, field: "title" },
    },
    {
      table: "entities",
      path: "/retrieve_related_entities",
      body: { entity_id: missingId },
      tool: "retrieve_related_entities",
      args: { entity_id: missingId },
    },
    {
      table: "entities",
      path: "/retrieve_graph_neighborhood",
      body: { node_id: missingId, node_type: "entity" },
      tool: "retrieve_graph_neighborhood",
      args: { node_id: missingId, node_type: "entity" },
    },
  ];

  for (const { table, path, body, tool, args } of cases) {
    it(`${tool} and ${path} preserve retry metadata on ${table} timeout`, async () => {
      const restore = failReadsOf(table);
      try {
        const response = await request(path, body);
        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).toBe("3");
        expect(await response.json()).toMatchObject({ error_code: "READ_UNAVAILABLE" });
        const mcp = new NeotomaServer();
        await expect(mcp.executeToolForCli(tool, args, userId)).rejects.toMatchObject({
          data: { error_code: "READ_UNAVAILABLE", retryable: true, retry_after_seconds: 3 },
        });
      } finally {
        restore();
      }
    });
  }

  it("converts a worker timeout through LocalQueryBuilder to READ_UNAVAILABLE", async () => {
    const timeout = new WorkerDbTimeoutError("DB statement exceeded 100ms", 100);
    const fakeDb = {
      prepare: () => ({
        all: async () => {
          throw timeout;
        },
      }),
    } as unknown as DbDatabase;
    const spy = vi.spyOn(dbConnection, "getDb").mockResolvedValue(fakeDb);
    try {
      const result = await createLocalDbClient().from("entities").select("id");
      expect(result.error).toMatchObject({ code: "READ_UNAVAILABLE" });
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects relationship traversal timeouts after finding the root entity", async () => {
    const id = "ent_" + "d".repeat(32);
    const inserted = await db.from("entities").insert({
      id,
      user_id: userId,
      entity_type: "synthetic_probe",
      canonical_name: "traversal probe",
    });
    expect(inserted.error).toBeNull();
    const restore = failReadsOf("relationship_snapshots");
    try {
      for (const [path, body, tool, args] of [
        [
          "/retrieve_related_entities",
          { entity_id: id },
          "retrieve_related_entities",
          { entity_id: id },
        ],
        [
          "/retrieve_graph_neighborhood",
          { node_id: id, node_type: "entity" },
          "retrieve_graph_neighborhood",
          { node_id: id, node_type: "entity" },
        ],
      ] as const) {
        const response = await request(path, body);
        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).toBe("3");
        expect(await response.json()).toMatchObject({ error_code: "READ_UNAVAILABLE" });
        await expect(
          new NeotomaServer().executeToolForCli(tool, args, userId)
        ).rejects.toMatchObject({
          data: { error_code: "READ_UNAVAILABLE", retryable: true, retry_after_seconds: 3 },
        });
      }
    } finally {
      restore();
      await db.from("entities").delete().eq("id", id);
    }
  });

  it("rejects an optional graph observations timeout instead of returning a partial graph", async () => {
    const id = "ent_" + "c".repeat(32);
    const inserted = await db.from("entities").insert({
      id,
      user_id: userId,
      entity_type: "synthetic_probe",
      canonical_name: "graph probe",
    });
    expect(inserted.error).toBeNull();
    const restore = failReadsOf("observations");
    try {
      const args = {
        node_id: id,
        node_type: "entity",
        include_relationships: false,
        include_observations: true,
      };
      const response = await request("/retrieve_graph_neighborhood", args);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("3");
      expect(await response.json()).toMatchObject({ error_code: "READ_UNAVAILABLE" });
      await expect(
        new NeotomaServer().executeToolForCli("retrieve_graph_neighborhood", args, userId)
      ).rejects.toMatchObject({
        data: { error_code: "READ_UNAVAILABLE", retryable: true, retry_after_seconds: 3 },
      });
    } finally {
      restore();
      await db.from("entities").delete().eq("id", id);
    }
  });

  it("returns 503 when name redaction cannot read withheld values", async () => {
    const id = "ent_" + "b".repeat(32);
    const inserted = await db.from("entities").insert({
      id,
      user_id: userId,
      entity_type: "synthetic_probe",
      canonical_name: "redaction probe",
    });
    expect(inserted.error).toBeNull();
    const baseline = await request(`/entities/${id}`);
    expect(baseline.status).toBe(200);

    const originalFrom = db.from.bind(db);
    let nameLookups = 0;
    const failure: Record<string | symbol, unknown> = {};
    const failedQuery = new Proxy(failure, {
      get(_target, key) {
        if (key === "then")
          return (resolve: (value: unknown) => void) =>
            Promise.resolve({
              data: null,
              error: { code: "READ_UNAVAILABLE", message: "DB statement exceeded 100ms" },
              count: null,
            }).then(resolve);
        return () => failedQuery;
      },
    });
    const spy = vi.spyOn(db, "from").mockImplementation(((table: string) => {
      const builder = originalFrom(table);
      if (table !== "entities") return builder;
      let selectedColumns = "";
      const wrapped = new Proxy(builder, {
        get(target, key) {
          const method = Reflect.get(target, key);
          if (typeof method !== "function") return method;
          return (...args: unknown[]) => {
            if (key === "select") selectedColumns = String(args[0]);
            if (key === "in" && args[0] === "id" && selectedColumns === "id, user_id") {
              nameLookups += 1;
              return failedQuery;
            }
            const result = method.apply(target, args);
            return result === target ? wrapped : result;
          };
        },
      });
      return wrapped;
    }) as typeof db.from);
    try {
      const response = await request(`/entities/${id}`);
      expect(nameLookups).toBeGreaterThan(0);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("3");
      expect(await response.json()).toMatchObject({ error_code: "READ_UNAVAILABLE" });
    } finally {
      spy.mockRestore();
      await db.from("entities").delete().eq("id", id);
    }
  });

  it("rejects an optional snapshot timeout instead of returning partial entity detail", async () => {
    const id = "ent_" + "e".repeat(32);
    const inserted = await db.from("entities").insert({
      id,
      user_id: userId,
      entity_type: "synthetic_probe",
      canonical_name: "timeout probe",
    });
    expect(inserted.error).toBeNull();
    const restore = failReadsOf("entity_snapshots");
    try {
      const { getEntityWithProvenance } = await import("../../src/services/entity_queries.js");
      await expect(getEntityWithProvenance(id, true, userId)).rejects.toMatchObject({
        code: "READ_UNAVAILABLE",
      });
    } finally {
      restore();
      await db.from("entities").delete().eq("id", id);
    }
  });

  it("rejects a legacy fragment timeout after the entity read succeeds", async () => {
    const id = "ent_" + "a".repeat(32);
    const inserted = await db.from("entities").insert({
      id,
      user_id: userId,
      entity_type: "synthetic_probe",
      canonical_name: "legacy fragment probe",
    });
    expect(inserted.error).toBeNull();
    expect((await request(`/entities/${id}`)).status).toBe(200);
    const legacy = vi.spyOn(currentStateReads, "hasLegacyFragments").mockResolvedValue(true);
    const restore = failReadsOf("observations");
    try {
      const response = await request(`/entities/${id}`);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("3");
      expect(await response.json()).toMatchObject({ error_code: "READ_UNAVAILABLE" });
    } finally {
      restore();
      legacy.mockRestore();
      await db.from("entities").delete().eq("id", id);
    }
  });

  it("rejects schema registry timeouts rather than returning an incomplete search", async () => {
    const baseline = await request("/entities/query", { search: "probe" });
    expect(baseline.status).toBe(200);
    const restore = failReadsOf("schema_registry");
    try {
      const response = await request("/entities/query", { search: "probe" });
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("3");
      expect(await response.json()).toMatchObject({ error_code: "READ_UNAVAILABLE" });
    } finally {
      restore();
    }
  });
});
