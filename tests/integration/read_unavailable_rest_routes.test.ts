import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { db } from "../../src/db.js";
import { getDb } from "../../src/repositories/db/connection.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { WorkerDbTimeoutError } from "../../src/repositories/worker/worker_file_database.js";
import { startOfflineServer, stopServer } from "../helpers/transport_parity_matrix.js";

let offline: Awaited<ReturnType<typeof startOfflineServer>>;
const entityId = "ent_111111111111111111111111";
const unavailable = { code: "READ_UNAVAILABLE", message: "DB statement exceeded 1ms" };
const codeOnly = { code: "READ_UNAVAILABLE", message: "reader unavailable" };

beforeAll(async () => {
  offline = await startOfflineServer();
  expect(
    (await db.from("entities").insert({
      id: entityId,
      user_id: LOCAL_DEV_USER_ID,
      entity_type: "note",
      canonical_name: "Synthetic read probe",
    })).error
  ).toBeNull();
  expect(
    (await db.from("entity_snapshots").insert({
      entity_id: entityId,
      user_id: LOCAL_DEV_USER_ID,
      entity_type: "note",
      schema_version: "1.0",
      snapshot: {},
      observation_count: 0,
      last_observation_at: "2026-01-01T00:00:00Z",
      provenance: {},
    })).error
  ).toBeNull();
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await db.from("entity_snapshots").delete().eq("entity_id", entityId);
  await db.from("entities").delete().eq("id", entityId);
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

function forceQueryFailure(table: string, error: { code: string; message: string }) {
  const original = db.from.bind(db);
  vi.spyOn(db, "from").mockImplementation(((name: string) => {
    if (name !== table) return original(name);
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
  }) as typeof db.from);
}

async function expectRetryable(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("3");
  const body = await response.json();
  expect(body.error_code).toBe("READ_UNAVAILABLE");
  expect(body.details?.retry_after_seconds).toBe(3);
}

it.each([
  ["GET", `/entities/${entityId}`, undefined, "entities"],
  ["GET", "/entities?entity_type=note", undefined, "entities"],
  ["POST", "/entities/query", { entity_type: "note" }, "entities"],
  ["POST", "/retrieve_entity_by_identifier", { identifier: entityId }, "entities"],
  ["POST", "/get_entity_snapshot", { entity_id: entityId }, "entity_snapshots"],
  ["GET", `/entities/${entityId}/observations`, undefined, "entities"],
  ["GET", `/entities/${entityId}/relationships`, undefined, "entities"],
  ["POST", "/list_relationships", { source_entity_id: entityId }, "relationship_snapshots"],
  ["POST", "/list_observations", { entity_id: entityId }, "observations"],
  ["POST", "/observations/query", { entity_id: entityId }, "observations"],
  ["POST", "/get_field_provenance", { entity_id: entityId, field: "name" }, "entity_snapshots"],
  ["POST", "/retrieve_related_entities", { entity_id: entityId }, "relationship_snapshots"],
] as const)("%s %s returns a retryable read failure", async (method, path, body, table) => {
  forceQueryFailure(table, unavailable);
  await expectRetryable(await request(method, path, body));
});

it("keeps the query error code after the identifier handler wraps a different message", async () => {
  forceQueryFailure("entities", codeOnly);
  await expectRetryable(
    await request("POST", "/retrieve_entity_by_identifier", { identifier: entityId })
  );
});

it("returns 503 when the pinned reader pool is unavailable", async () => {
  forceQueryFailure("entities", { code: "DB_QUERY_FAILED", message: "DB pinned reader unavailable" });
  await expectRetryable(await request("GET", `/entities/${entityId}`));
});

it("keeps confirmed absence at 404", async () => {
  const response = await request("GET", "/entities/ent_222222222222222222222222");
  expect(response.status).toBe(404);
});

it("returns 503 when the bearer lookup reader times out and 401 for a bad bearer", async () => {
  const connection = await getDb();
  const original = connection.prepare.bind(connection);
  vi.spyOn(connection, "prepare").mockImplementation(((sql: string) => {
    if (sql.includes("mcp_oauth_connections"))
      throw new WorkerDbTimeoutError("DB statement exceeded 1ms", 1);
    return original(sql);
  }) as typeof connection.prepare);
  await expectRetryable(await request("GET", "/entities", undefined, "synthetic-invalid-token"));
  vi.restoreAllMocks();
  const bad = await request("GET", "/entities", undefined, "synthetic-invalid-token");
  expect(bad.status).toBe(401);
});
