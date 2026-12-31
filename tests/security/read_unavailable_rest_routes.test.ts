import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { db } from "../../src/db.js";
import { getDb } from "../../src/repositories/db/connection.js";
import { createLocalDbClient } from "../../src/repositories/sqlite/local_db_adapter.js";
import { WorkerDbTimeoutError } from "../../src/repositories/worker/worker_file_database.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { startOfflineServer, stopServer } from "../helpers/transport_parity_matrix.js";
import { modernPost } from "../helpers/mcp_http_modern.js";

let offline: Awaited<ReturnType<typeof startOfflineServer>>;
const entityId = "ent_111111111111111111111111";
const relatedEntityId = "ent_333333333333333333333333";
const relationshipKey = `REFERS_TO:${entityId}:${relatedEntityId}`;
const codeOnly = { code: "READ_UNAVAILABLE", message: "reader gone" };
const messageOnly = { message: "DB statement exceeded 100ms" };
const errorVariants = [
  ["code with unrelated message", codeOnly],
  ["timeout message without code", messageOnly],
] as const;

beforeAll(async () => {
  offline = await startOfflineServer();
  expect(
    (
      await db.from("entities").insert({
        id: entityId,
        user_id: LOCAL_DEV_USER_ID,
        entity_type: "note",
        canonical_name: "Synthetic read probe",
      })
    ).error
  ).toBeNull();
  expect(
    (
      await db.from("entity_snapshots").insert({
        entity_id: entityId,
        user_id: LOCAL_DEV_USER_ID,
        entity_type: "note",
        schema_version: "1.0",
        snapshot: {},
        observation_count: 0,
        last_observation_at: "2026-01-01T00:00:00Z",
        provenance: {},
      })
    ).error
  ).toBeNull();
  expect(
    (
      await db.from("entities").insert({
        id: relatedEntityId,
        user_id: LOCAL_DEV_USER_ID,
        entity_type: "note",
        canonical_name: "Related read probe",
      })
    ).error
  ).toBeNull();
  expect(
    (
      await db.from("relationship_snapshots").insert({
        relationship_key: relationshipKey,
        relationship_type: "REFERS_TO",
        source_entity_id: entityId,
        target_entity_id: relatedEntityId,
        schema_version: "1.0",
        snapshot: {},
        computed_at: "2026-01-01T00:00:00Z",
        observation_count: 1,
        last_observation_at: "2026-01-01T00:00:00Z",
        provenance: {},
        user_id: LOCAL_DEV_USER_ID,
      })
    ).error
  ).toBeNull();
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await db.from("relationship_snapshots").delete().eq("relationship_key", relationshipKey);
  await db.from("entity_snapshots").delete().eq("entity_id", entityId);
  await db.from("entities").delete().eq("id", entityId);
  await db.from("entities").delete().eq("id", relatedEntityId);
  await stopServer(offline.server);
});

async function request(
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
  bearer?: string
) {
  return fetch(offline.base + path, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

function failedQuery(error: { code?: string; message: string }) {
  const query: any = new Proxy(
    {},
    {
      get(_target, key) {
        if (key === "then")
          return (resolve: (value: unknown) => void) => resolve({ data: null, error });
        return () => query;
      },
    }
  );
  return query;
}

function forceQueryFailure(table: string, error: { code?: string; message: string }) {
  const original = db.from.bind(db);
  vi.spyOn(db, "from").mockImplementation(((name: string) => {
    if (name !== table) return original(name);
    return failedQuery(error);
  }) as typeof db.from);
}

function forceQueryFailureOnCall(
  table: string,
  callNumber: number,
  error: { code?: string; message: string }
) {
  const original = db.from.bind(db);
  let calls = 0;
  vi.spyOn(db, "from").mockImplementation(((name: string) => {
    if (name !== table) return original(name);
    calls += 1;
    return calls === callNumber ? failedQuery(error) : original(name);
  }) as typeof db.from);
  return () => expect(calls).toBeGreaterThanOrEqual(callNumber);
}

function forceCountFailure(error: { code?: string; message: string }) {
  const original = db.from.bind(db);
  vi.spyOn(db, "from").mockImplementation(((name: string) => {
    const query = original(name);
    if (name !== "entity_snapshots") return query;
    return new Proxy(query, {
      get(target, key) {
        if (key === "select") {
          return (columns: string, options?: { count?: string; head?: boolean }) =>
            columns === "entity_id" && options?.count === "exact" && options?.head === true
              ? failedQuery(error)
              : (target as any).select(columns, options);
        }
        return Reflect.get(target, key);
      },
    });
  }) as typeof db.from);
}

async function expectRetryable(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("3");
  const body = await response.json();
  expect(body.error_code).toBe("READ_UNAVAILABLE");
  expect(body.details?.retry_after_seconds).toBe(3);
}

async function expectRetryableJsonRpc(response: Response, id: number | null) {
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("3");
  const body = await response.json();
  expect(body.jsonrpc).toBe("2.0");
  expect(body.id).toBe(id);
  expect(body.error.code).toBe(-32001);
  expect(body.error.data.error_code).toBe("READ_UNAVAILABLE");
  expect(body.error.data.retry_after_seconds).toBe(3);
  expect(body.error_code).toBeUndefined();
}

const routeCases = [
  ["entity detail lookup", "GET", `/entities/${entityId}`, undefined, "entities"],
  ["entity GET query", "GET", "/entities?entity_type=note", undefined, "entities"],
  ["entity POST query", "POST", "/entities/query", { entity_type: "note" }, "entities"],
  ["entity detail snapshot read", "GET", `/entities/${entityId}`, undefined, "entity_snapshots"],
  ["entity snapshot", "POST", "/get_entity_snapshot", { entity_id: entityId }, "entity_snapshots"],
  [
    "entity observations owner lookup",
    "GET",
    `/entities/${entityId}/observations`,
    undefined,
    "entities",
  ],
  [
    "entity relationships owner lookup",
    "GET",
    `/entities/${entityId}/relationships`,
    undefined,
    "entities",
  ],
  [
    "entity relationships expanded snapshots",
    "GET",
    `/entities/${entityId}/relationships?expand_entities=true`,
    undefined,
    "entity_snapshots",
  ],
  ["relationships list entity decoration", "GET", "/relationships", undefined, "entities"],
  [
    "relationships list attribution",
    "GET",
    "/relationships",
    undefined,
    "relationship_observations",
  ],
  [
    "relationships list rethrow",
    "POST",
    "/list_relationships",
    { source_entity_id: entityId },
    "relationship_snapshots",
  ],
  ["observations list", "POST", "/list_observations", { entity_id: entityId }, "observations"],
  [
    "observations query rethrow",
    "POST",
    "/observations/query",
    { entity_id: entityId },
    "observations",
  ],
  [
    "related entities",
    "POST",
    "/retrieve_related_entities",
    { entity_id: entityId },
    "relationship_snapshots",
  ],
  [
    "entity relationships primary read",
    "GET",
    `/entities/${entityId}/relationships`,
    undefined,
    "relationship_snapshots",
  ],
] as const;

it.each(
  routeCases.flatMap(([name, method, path, body, table]) =>
    errorVariants.map(
      ([variant, error]) => [name, method, path, variant, body, table, error] as const
    )
  )
)(
  "%s preserves read failure from %s %s with %s",
  async (_name, method, path, _variant, body, table, error) => {
    forceQueryFailure(table, error);
    await expectRetryable(await request(method, path, body));
  }
);

it.each(errorVariants)("preserves entity total count failure with %s", async (_variant, error) => {
  forceCountFailure(error);
  await expectRetryable(await request("POST", "/entities/query", { entity_type: "note" }));
});

it.each(errorVariants)(
  "expanded relationship entity lookup preserves %s",
  async (_variant, error) => {
    const reached = forceQueryFailureOnCall("entities", 2, error);
    await expectRetryable(
      await request("GET", `/entities/${entityId}/relationships?expand_entities=true`)
    );
    reached();
  }
);

it.each(errorVariants)(
  "related entity second relationship lookup preserves %s",
  async (_variant, error) => {
    const reached = forceQueryFailureOnCall("relationship_snapshots", 2, error);
    await expectRetryable(
      await request("POST", "/retrieve_related_entities", {
        entity_id: entityId,
        direction: "both",
      })
    );
    reached();
  }
);

it.each(errorVariants)(
  "related entity lookup after both relationship reads preserves %s",
  async (_variant, error) => {
    // Both relationship reads succeed; only the later entities lookup fails.
    const reached = forceQueryFailureOnCall("entities", 1, error);
    const response = await request("POST", "/retrieve_related_entities", {
      entity_id: entityId,
      direction: "both",
    });
    await expectRetryable(response.clone());
    expect(JSON.stringify(await response.json())).not.toContain("Related read probe");
    reached();
  }
);

it.each([1, 2])(
  "entity relationships preserves a failure of relationship read %i",
  async (callNumber) => {
    const reached = forceQueryFailureOnCall("relationship_snapshots", callNumber, codeOnly);
    await expectRetryable(await request("GET", `/entities/${entityId}/relationships`));
    reached();
  }
);

it.each(errorVariants)("entity fragment read preserves %s", async (_variant, error) => {
  const connection = await getDb();
  const original = connection.prepare.bind(connection);
  const fault = vi.spyOn(connection, "prepare").mockImplementation(((sql: string) => {
    if (sql.includes("WITH RECURSIVE page(entity_id)")) {
      throw Object.assign(new Error(error.message), "code" in error ? { code: error.code } : {});
    }
    return original(sql);
  }) as typeof connection.prepare);
  await expectRetryable(await request("POST", "/entities/query", { entity_type: "note" }));
  expect(fault).toHaveBeenCalledWith(expect.stringContaining("WITH RECURSIVE page(entity_id)"));
});

it.each(errorVariants)("lexical schema catalog read preserves %s", async (_variant, error) => {
  forceQueryFailure("schema_registry", error);
  await expectRetryable(await request("POST", "/entities/query", { search: "Synthetic" }));
});

it("returns 503 when the pinned reader pool is unavailable", async () => {
  forceQueryFailure("entities", {
    code: "DB_QUERY_FAILED",
    message: "DB pinned reader unavailable",
  });
  await expectRetryable(await request("GET", `/entities/${entityId}`));
});

it("keeps confirmed absence at 404", async () => {
  const response = await request("GET", "/entities/ent_222222222222222222222222");
  expect(response.status).toBe(404);
});

it.each(errorVariants)("returns 503 for bearer lookup with %s", async (_variant, error) => {
  const connection = await getDb();
  const original = connection.prepare.bind(connection);
  vi.spyOn(connection, "prepare").mockImplementation(((sql: string) => {
    if (sql.includes("mcp_oauth_connections")) {
      const code = "code" in error ? error.code : undefined;
      throw Object.assign(new Error(error.message), code ? { code } : {});
    }
    return original(sql);
  }) as typeof connection.prepare);
  await expectRetryable(await request("GET", "/entities", undefined, "synthetic-invalid-token"));
});

it("keeps a bad bearer at 401", async () => {
  vi.restoreAllMocks();
  const bad = await request("GET", "/entities", undefined, "synthetic-invalid-token");
  expect(bad.status).toBe(401);
});

const bearerLookupCases = [
  ["scoped digest existence", "SELECT 1 AS hit", false, "GET", "/entities"],
  [
    "scoped credential validation",
    "SELECT user_id, access_token_expires_at, revoked_at",
    true,
    "GET",
    "/entities",
  ],
  [
    "scoped bearer resolution",
    "SELECT user_id, access_token_expires_at, revoked_at",
    true,
    "GET",
    "/entities?entity_type=note",
  ],
  [
    "session access token",
    "SELECT user_id, access_token_expires_at, authenticated_user_id",
    false,
    "GET",
    "/entities",
  ],
  ["OAuth access token", "WHERE access_token = ? AND revoked_at IS NULL", false, "POST", "/mcp"],
  ["scoped digest existence on /mcp", "SELECT 1 AS hit", false, "POST", "/mcp"],
  [
    "session access token on a write route",
    "SELECT user_id, access_token_expires_at, authenticated_user_id",
    false,
    "POST",
    "/store",
  ],
] as const;

it.each(
  bearerLookupCases.flatMap(([name, targetSql, scopedHit, method, path]) =>
    errorVariants.map(
      ([variant, error]) => [name, variant, targetSql, scopedHit, method, path, error] as const
    )
  )
)(
  "returns 503 for %s lookup failure with %s and 401 for a missing bearer",
  async (name, _variant, targetSql, scopedHit, method, path, error) => {
    const previousScopedFlag = process.env.NEOTOMA_SCOPED_READS_ENABLED;
    process.env.NEOTOMA_SCOPED_READS_ENABLED = name === "scoped bearer resolution" ? "1" : "0";
    try {
      const connection = await getDb();
      const original = connection.prepare.bind(connection);
      let faulted = 0;
      vi.spyOn(connection, "prepare").mockImplementation(((sql: string) => {
        if (sql.includes(targetSql) && sql.includes("mcp_oauth_connections")) {
          faulted += 1;
          return {
            get: async () => {
              throw Object.assign(
                new Error(error.message),
                "code" in error ? { code: error.code } : {}
              );
            },
          } as unknown as ReturnType<typeof connection.prepare>;
        }
        if (scopedHit && sql.includes("SELECT 1 AS hit FROM mcp_oauth_connections")) {
          return { get: async () => ({ hit: 1 }) } as unknown as ReturnType<
            typeof connection.prepare
          >;
        }
        return original(sql);
      }) as typeof connection.prepare);
      const body =
        method === "POST" && path === "/store"
          ? { entities: [{ entity_type: "note", title: "never stored" }] }
          : method === "POST"
            ? {
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion: "2025-03-26",
                  capabilities: {},
                  clientInfo: { name: "test", version: "1" },
                },
              }
            : undefined;
      const refused = await request(method, path, body, "synthetic-invalid-token");
      // A gate that runs before the body is parsed cannot echo the request id.
      if (path === "/mcp")
        await expectRetryableJsonRpc(
          refused,
          name === "scoped digest existence on /mcp" ? null : 1
        );
      else await expectRetryable(refused);
      expect(faulted).toBeGreaterThan(0);
      vi.restoreAllMocks();
      const missing = await request(method, path, body, "synthetic-invalid-token");
      expect(missing.status).toBe(401);
    } finally {
      if (previousScopedFlag === undefined) delete process.env.NEOTOMA_SCOPED_READS_ENABLED;
      else process.env.NEOTOMA_SCOPED_READS_ENABLED = previousScopedFlag;
    }
  }
);

it("maps a worker read timeout, but not another worker error, to READ_UNAVAILABLE", async () => {
  const connection = await getDb();
  const original = connection.prepare.bind(connection);
  let failure: Error = new WorkerDbTimeoutError("reader exceeded its budget", 100);
  vi.spyOn(connection, "prepare").mockImplementation(((sql: string) => {
    if (sql.includes("FROM sources")) {
      return {
        all: async () => {
          throw failure;
        },
      } as unknown as ReturnType<typeof connection.prepare>;
    }
    return original(sql);
  }) as typeof connection.prepare);
  const adapter = createLocalDbClient();
  const timeout = await adapter.from("sources").select("id");
  expect(timeout.error?.code).toBe("READ_UNAVAILABLE");
  failure = new Error("unrelated worker failure");
  const other = await adapter.from("sources").select("id");
  expect(other.error?.code).not.toBe("READ_UNAVAILABLE");
});

const mcpReadCases = [
  ["retrieve_entity_snapshot", { entity_id: entityId }, "entity_snapshots"],
  ["list_observations", { entity_id: entityId }, "observations"],
  ["list_relationships", { source_entity_id: entityId }, "relationship_snapshots"],
  [
    "get_relationship_snapshot",
    {
      relationship_type: "REFERS_TO",
      source_entity_id: entityId,
      target_entity_id: relatedEntityId,
    },
    "relationship_snapshots",
  ],
  ["retrieve_entities", { entity_type: "note" }, "entities"],
  ["retrieve_related_entities", { entity_id: entityId }, "relationship_snapshots"],
  ["retrieve_graph_neighborhood", { node_id: entityId, node_type: "entity" }, "entities"],
] as const;

it.each(
  mcpReadCases.flatMap(([tool, args, table]) =>
    errorVariants.map(([variant, error]) => [tool, args, table, variant, error] as const)
  )
)("MCP %s returns a coded error for %s", async (tool, args, table, _variant, error) => {
  forceQueryFailure(table, error);
  const reply = await modernPost(offline.base, {
    id: 1,
    method: "tools/call",
    params: { name: tool, arguments: args },
  });
  expect(reply.body?.error).toBeDefined();
  expect(JSON.stringify(reply.body?.error)).toContain("READ_UNAVAILABLE");
  expect(reply.body?.result).toBeUndefined();
});

const mcpLaterReadCases = [
  [
    "get_relationship_snapshot observation lookup",
    "relationship_observations",
    1,
    "get_relationship_snapshot",
    {
      relationship_type: "REFERS_TO",
      source_entity_id: entityId,
      target_entity_id: relatedEntityId,
    },
  ],
  [
    "retrieve_related_entities second relationship lookup",
    "relationship_snapshots",
    2,
    "retrieve_related_entities",
    { entity_id: entityId, direction: "both" },
  ],
  [
    "retrieve_related_entities entity lookup",
    "entities",
    1,
    "retrieve_related_entities",
    { entity_id: entityId, include_entities: true },
  ],
  [
    "retrieve_related_entities snapshot lookup",
    "entity_snapshots",
    1,
    "retrieve_related_entities",
    { entity_id: entityId, include_entities: true },
  ],
  [
    "retrieve_graph_neighborhood relationship lookup",
    "relationship_snapshots",
    1,
    "retrieve_graph_neighborhood",
    { node_id: entityId, node_type: "entity" },
  ],
  [
    "retrieve_graph_neighborhood observation lookup",
    "observations",
    1,
    "retrieve_graph_neighborhood",
    { node_id: entityId, node_type: "entity", include_observations: true },
  ],
  [
    "retrieve_graph_neighborhood related entity lookup",
    "entities",
    2,
    "retrieve_graph_neighborhood",
    { node_id: entityId, node_type: "entity" },
  ],
] as const;

it.each(
  mcpLaterReadCases.flatMap(([name, table, callNumber, tool, args]) =>
    errorVariants.map(
      ([variant, error]) => [name, table, callNumber, tool, args, variant, error] as const
    )
  )
)(
  "MCP %s returns a coded error for %s",
  async (_name, table, callNumber, tool, args, _variant, error) => {
    const reached = forceQueryFailureOnCall(table, callNumber, error);
    const reply = await modernPost(offline.base, {
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: args },
    });
    reached();
    expect(reply.body?.error).toBeDefined();
    expect(JSON.stringify(reply.body?.error)).toContain("READ_UNAVAILABLE");
    expect(reply.body?.result).toBeUndefined();
  }
);
