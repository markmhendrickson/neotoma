import { beforeAll, afterAll, beforeEach, afterEach, it, expect, vi } from "vitest";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { mkdir, access } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { app } from "../../src/actions.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db.js";
import { getDb } from "../../src/repositories/db/connection.js";
import * as attachmentResolution from "../../src/services/attachment_resolution.js";
import * as currentStateReads from "../../src/services/current_state_reads.js";
import { certifySnapshotPopulation } from "../../src/services/entity_population_certificate.js";
import { LOCAL_DEV_USER_ID as userId } from "../../src/services/local_auth.js";
import { queryEntitiesWithCount } from "../../src/shared/action_handlers/entity_handlers.js";
import { schemaRegistry } from "../../src/services/schema_registry.js";
import { modernPost, toolResultJson } from "../helpers/mcp_http_modern.js";
import { execFileLocal } from "../helpers/cli_local_target.js";

// Only the embedding-provider boundary is synthetic; all retrieval/HTTP/MCP/DB paths are native.
vi.mock("openai", () => ({
  default: class {
    embeddings = {
      create: async () => {
        throw new Error("Synthetic unavailable embedding provider");
      },
    };
  },
}));

// The test database cannot load sqlite-vec, so semantic search would return
// before the embedding call. Report a vector backend available by default so the
// provider-failure path is exercised; the no-backend case opts back into the real check.
const vectorBackend = vi.hoisted(() => ({ reportAvailable: true }));
vi.mock("../../src/services/local_entity_embedding.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/services/local_entity_embedding.js")>();
  return {
    ...actual,
    localSemanticSearchUnavailableReason: async () =>
      vectorBackend.reportAvailable ? null : actual.localSemanticSearchUnavailableReason(),
    isLocalSemanticSearchAvailable: async () =>
      vectorBackend.reportAvailable ? true : actual.isLocalSemanticSearchAvailable(),
  };
});

const entityType = "read_contract_probe_" + randomUUID().replaceAll("-", "");
const ids = Array.from({ length: 3 }, (_, i) => "ent_" + entityType + "_" + i);
let server: ReturnType<typeof createServer>, base: string;

async function nativeCliCommand(args: string[]) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const binary = path.join(root, "dist/cli/bootstrap.js");
  await access(binary);
  const cwd = path.join(root, ".vitest", "retrieval-cli");
  await mkdir(cwd, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: "test",
    NEOTOMA_ENV: "development",
    NEOTOMA_DATA_DIR: process.env.NEOTOMA_DATA_DIR,
    NODE_OPTIONS:
      "--require " + JSON.stringify(path.join(root, "tests/helpers/owned_loopback_only.cjs")),
  };
  const { stdout } = await execFileLocal(
    process.execPath,
    [binary, "--api-only", "--base-url", base, "--json", "--no-log-file", ...args],
    { cwd, env, timeout: 15000, maxBuffer: 1024 * 1024 }
  );
  return JSON.parse(stdout) as any;
}

beforeAll(async () => {
  if (!process.env.NEOTOMA_DATA_DIR?.endsWith("/.vitest")) throw Error("Owned .vitest required");
  expect(
    (
      await db.from("entities").insert(
        ids.map((id, i) => ({
          id,
          user_id: userId,
          entity_type: entityType,
          canonical_name: "Synthetic item " + i,
        }))
      )
    ).error
  ).toBeNull();
  expect(
    (
      await db.from("entity_snapshots").insert(
        ids.map((entity_id, i) => ({
          entity_id,
          user_id: userId,
          entity_type: entityType,
          schema_version: "1.0",
          snapshot: {
            status: i < 2 ? "active" : "closed",
            canonical_key: i < 2 ? "shared" : "other",
          },
          observation_count: 0,
          last_observation_at: "2026-01-01T00:00:00Z",
          provenance: {},
        }))
      )
    ).error
  ).toBeNull();
});
beforeEach(async () => {
  // Slow synchronous SQLite fixtures can outlive earlier requests' keep-alive
  // sockets. Give each test its own origin instead of reusing an expired socket
  // from another test; every transport still exercises the native app.
  server = createServer(app);
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ok);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No owned loopback");
  base = "http://127.0.0.1:" + address.port;
});
afterEach(async () => {
  if (server) await new Promise<void>((ok) => server.close(() => ok()));
});
afterAll(async () => {
  await db.from("entity_snapshots").delete().in("entity_id", ids);
  await db.from("entities").delete().in("id", ids);
});

it("shared service certifies its actual positive structured predicate, with entities as count unit", async () => {
  const result = await queryEntitiesWithCount({ userId, entityType, limit: 100 });
  expect(result.entities).toHaveLength(3);
  expect(result).toHaveProperty("read_contract.version", "1");
  const c = (result as any).read_contract;
  expect(c.mode.actual).toBe("structured");
  expect(c.applied_scope.entity_types).toEqual([entityType]);
  expect(c.coverage.returned_count).toBe(3);
  expect(c.coverage.total).toEqual({ value: 3, relation: "exact", unit: "entities" });
  expect(c.coverage.scope_exhausted).toBe(true);
  expect(c.coverage.state).toBe("complete");
  expect(c.coherence.kind).toBe("read_interval");
});

it("currently deleted snapshotless rows preserve exact population across native transports, but restored or malformed rows do not", async () => {
  const id = "ent_contract_deleted_" + randomUUID();
  const observationId = randomUUID();
  try {
    expect(
      (
        await db.from("entities").insert({
          id,
          user_id: userId,
          entity_type: entityType,
          canonical_name: "Synthetic deleted",
        })
      ).error
    ).toBeNull();
    expect(
      (
        await db.from("observations").insert({
          id: observationId,
          entity_id: id,
          user_id: userId,
          entity_type: entityType,
          schema_version: "1.0",
          fields: { _deleted: true },
          source_priority: 1000,
          observed_at: "2026-01-01T00:00:00Z",
        })
      ).error
    ).toBeNull();
    await db.from("entity_snapshots").delete().eq("entity_id", id);
    const assertExact = (result: any) => {
      expect(result.entities.map((row: any) => row.entity_id).sort()).toEqual([...ids].sort());
      expect(result.read_contract.coverage.total).toEqual({
        value: 3,
        relation: "exact",
        unit: "entities",
      });
      expect(result.read_contract.coverage.state).toBe("complete");
    };
    assertExact(await queryEntitiesWithCount({ userId, entityType, limit: 100 }));
    assertExact(
      await queryEntitiesWithCount({
        userId,
        entityType,
        createdSince: "2000-01-01T00:00:00Z",
        limit: 100,
      })
    );
    assertExact(
      await (await fetch(base + "/entities?entity_type=" + entityType + "&limit=100")).json()
    );
    assertExact(
      await (
        await fetch(base + "/entities/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ entity_type: entityType, limit: 100 }),
        })
      ).json()
    );
    const tool = await modernPost(base, {
      id: 991,
      method: "tools/call",
      params: {
        name: "retrieve_entities",
        arguments: { entity_type: entityType, limit: 100 },
      },
    });
    assertExact(toolResultJson(tool.body));
    assertExact(await nativeCliCommand(["entities", "list", "--type", entityType]));
    // A prior deletion is insufficient when a later winning restoration exists.
    const restoreId = randomUUID();
    expect(
      (
        await db.from("observations").insert({
          id: restoreId,
          entity_id: id,
          user_id: userId,
          entity_type: entityType,
          schema_version: "1.0",
          fields: { _deleted: false },
          source_priority: 1001,
          observed_at: "2026-01-02T00:00:00Z",
        })
      ).error
    ).toBeNull();
    await db.from("entity_snapshots").delete().eq("entity_id", id);
    expect(
      (await queryEntitiesWithCount({ userId, entityType, limit: 100 })).read_contract.coverage
        .total.relation
    ).toBe("unknown");
    await db.from("observations").delete().eq("id", restoreId);
    for (const change of [
      { fields: { _deleted: false } },
      { fields: { _deleted: true }, observed_at: "malformed" },
      { observed_at: "2026-01-01T00:00:00Z", entity_type: entityType + "_foreign" },
    ]) {
      await db.from("observations").update(change).eq("id", observationId);
      await db.from("entity_snapshots").delete().eq("entity_id", id);
      const uncertain = await queryEntitiesWithCount({ userId, entityType, limit: 100 });
      expect(uncertain.read_contract.coverage.total.relation).toBe("unknown");
      expect(uncertain.read_contract.coverage.reasons).toContain("count_population_unverified");
    }
  } finally {
    await db.from("observations").delete().eq("entity_id", id);
    await db.from("entity_snapshots").delete().eq("entity_id", id);
    await db.from("entities").delete().eq("id", id);
  }
});
it("GET preserves an unknown raw option name and refuses to certify the requested scope", async () => {
  const response = await fetch(
    base + "/entities?entity_type=" + entityType + "&pretend_scope=private-canary-value"
  );
  expect(response.status).toBe(200);
  const result = (await response.json()) as any;
  expect(result.entities).toHaveLength(3);
  expect(result).toHaveProperty("read_contract.version", "1");
  expect(result.read_contract.request_options.ignored).toContainEqual({
    name: "pretend_scope",
    reason: "unknown_option",
  });
  expect(result.read_contract.coverage.state).toBe("partial");
  expect(JSON.stringify(result.read_contract)).not.toContain("private-canary-value");
});

it("native population proof reads only missing members' deciding rows, never materialized visible histories", async () => {
  const id = "ent_synthetic_missing_history_" + randomUUID();
  try {
    expect(
      (
        await db.from("entities").insert({
          id,
          user_id: userId,
          entity_type: entityType,
          canonical_name: "Synthetic deleted",
        })
      ).error
    ).toBeNull();
    expect(
      (
        await db.from("observations").insert({
          id: randomUUID(),
          entity_id: id,
          user_id: userId,
          entity_type: entityType,
          schema_version: "1.0",
          fields: { _deleted: true },
          source_priority: 1000,
          observed_at: "2026-01-01T00:00:00Z",
        })
      ).error
    ).toBeNull();
    await db.from("entity_snapshots").delete().eq("entity_id", id);
    // The hidden-entity proof reads the rows that decide visibility, bounded
    // by the top-priority run, not the whole history (#2792).
    const deciding = vi.spyOn(currentStateReads, "readDecidingObservations");
    const history = vi.spyOn(attachmentResolution, "resolveAttachedObservations");
    try {
      expect(await certifySnapshotPopulation(userId, [entityType])).toBe(true);
      expect(deciding.mock.calls.map(([entityId]) => entityId)).toEqual([id]);
      expect(history).not.toHaveBeenCalled();
    } finally {
      deciding.mockRestore();
      history.mockRestore();
    }
    const result = await queryEntitiesWithCount({ userId, entityType, limit: 100 });
    expect(result.entities.map((row) => row.entity_id).sort()).toEqual([...ids].sort());
    expect(result.read_contract.coverage.total.relation).toBe("exact");
  } finally {
    await db.from("observations").delete().eq("entity_id", id);
    await db.from("entity_snapshots").delete().eq("entity_id", id);
    await db.from("entities").delete().eq("id", id);
  }
});

it("certifies a large deleted population without reading visible entities' histories", async () => {
  const type = "synthetic_deleted_population_" + randomUUID().replaceAll("-", "");
  const connection = await getDb();
  const size = 5000;
  try {
    for (let index = 0; index < size; index++) {
      const id = "ent_" + type + "_" + index;
      await connection
        .prepare("INSERT INTO entities (id,user_id,entity_type,canonical_name) VALUES (?,?,?,?)")
        .run(id, userId, type, "Synthetic deleted");
      await connection
        .prepare(
          "INSERT INTO observations (id,entity_id,user_id,entity_type,schema_version,fields,source_priority,observed_at) VALUES (?,?,?,?,?,?,?,?)"
        )
        .run(
          "obs_" + id,
          id,
          userId,
          type,
          "1.0",
          JSON.stringify({ _deleted: true }),
          1000,
          "2026-01-01T00:00:00Z"
        );
    }
    const started = performance.now();
    const result = await queryEntitiesWithCount({ userId, entityType: type, limit: 100 });
    console.info(
      "Synthetic 5000-row deleted population certification ms:",
      Math.round(performance.now() - started)
    );
    expect(result.entities).toEqual([]);
    expect(result.read_contract.coverage.total).toEqual({
      value: 0,
      relation: "exact",
      unit: "entities",
    });
    expect(result.read_contract.coverage.state).toBe("complete");
  } finally {
    await db.from("observations").delete().eq("entity_type", type);
    await db.from("entities").delete().eq("entity_type", type);
  }
}, 30000);

it("acquires raw-fragment sources beyond a full observation batch through the terminal page", async () => {
  const prefix = "obs_contract_sources_" + randomUUID();
  const earlySource = "src_" + randomUUID(),
    lateSource = "src_" + randomUUID();
  const fragmentId = randomUUID();
  const originalSnapshot = (
    await db.from("entity_snapshots").select("*").eq("entity_id", ids[0]).single()
  ).data;
  try {
    expect(
      (
        await db
          .from("sources")
          .insert([earlySource, lateSource].map((id) => ({ id, user_id: userId })))
      ).error
    ).toBeNull();
    expect(
      (
        await db.from("observations").insert(
          Array.from({ length: 1001 }, (_, index) => ({
            id: prefix + String(index).padStart(4, "0"),
            entity_id: ids[0],
            entity_type: entityType,
            user_id: userId,
            schema_version: "1.0",
            source_id: index < 1000 ? earlySource : lateSource,
            fields: {},
            source_priority: 10,
            observed_at: "2026-01-01T00:00:00Z",
          }))
        )
      ).error
    ).toBeNull();
    expect(
      (
        await db.from("raw_fragments").insert({
          id: fragmentId,
          source_id: lateSource,
          // Legacy (no entity_id): attributed only through its source, so the
          // source walk must page past the first full observation batch.
          // Fragments that name their entity are read directly (#2792).
          entity_id: null,
          entity_type: entityType,
          user_id: userId,
          fragment_key: "beyond_first_source_page",
          fragment_value: "retained",
          fragment_envelope: { reason: "unknown_field" },
        })
      ).error
    ).toBeNull();
    const assertComplete = (result: any) => {
      expect(result.read_contract.coverage.reasons).not.toContain("raw_fragment_source_cap");
      expect(result.read_contract.coverage.state).toBe("complete");
      expect(
        result.entities.find((row: any) => row.entity_id === ids[0]).raw_fragments
      ).toMatchObject({ beyond_first_source_page: "retained" });
    };
    assertComplete(
      await queryEntitiesWithCount({ userId, entityType, limit: 100, includeSnapshots: true })
    );
    // Deterministically exercise idle expiry after the synchronous fixture.
    // A shared server reuses an earlier test's just-closed socket here and
    // fails with ECONNRESET before the GET reaches the app. No sleeps/retries.
    server.closeIdleConnections();
    const get = await fetch(
      base +
        "/entities?" +
        new URLSearchParams({
          entity_type: entityType,
          limit: "100",
          include_snapshots: "true",
        })
    );
    expect(get.status).toBe(200);
    assertComplete(await get.json());
    const post = await fetch(base + "/entities/query", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entity_type: entityType, limit: 100, include_snapshots: true }),
    });
    expect(post.status).toBe(200);
    assertComplete(await post.json());
    assertComplete(await nativeCliCommand(["entities", "list", "--type", entityType]));
    const reply = await modernPost(base, {
      id: 992,
      method: "tools/call",
      params: {
        name: "retrieve_entities",
        arguments: { entity_type: entityType, limit: 100, include_snapshots: true },
      },
    });
    assertComplete(toolResultJson(reply.body));
  } finally {
    await db.from("raw_fragments").delete().eq("id", fragmentId);
    await db.from("observations").delete().in("source_id", [earlySource, lateSource]);
    await db.from("sources").delete().in("id", [earlySource, lateSource]);
    expect((await db.from("entity_snapshots").upsert(originalSnapshot)).error).toBeNull();
  }
});
it("source-observation read errors and nonadvancing pages retain incomplete acquisition evidence", async () => {
  // The source walk runs only for a type with legacy (entity_id NULL)
  // fragments; fragments that name their entity are read directly (#2792).
  const legacySource = "src_" + randomUUID();
  const legacyFragment = randomUUID();
  expect((await db.from("sources").insert({ id: legacySource, user_id: userId })).error).toBeNull();
  expect(
    (
      await db.from("raw_fragments").insert({
        id: legacyFragment,
        source_id: legacySource,
        entity_id: null,
        entity_type: entityType,
        user_id: userId,
        fragment_key: "legacy_probe",
        fragment_value: "legacy",
        fragment_envelope: { reason: "unknown_field" },
      })
    ).error
  ).toBeNull();
  const from = db.from.bind(db);
  try {
    for (const fault of ["error", "nonadvancing"] as const) {
      let acquisitions = 0;
      const spy = vi.spyOn(db, "from").mockImplementation(((table: string) => {
        const query = from(table);
        let sourceAcquisition = false;
        const proxy: typeof query = new Proxy(query, {
          get(target, key) {
            if (key === "select") {
              return (...args: any[]) => {
                sourceAcquisition =
                  table === "observations" && args[0] === "id, entity_id, source_id, user_id";
                (target.select as any)(...args);
                return proxy;
              };
            }
            if (key === "then" && sourceAcquisition) {
              return (resolve: any, reject: any) => {
                acquisitions++;
                const data = Array.from({ length: 1000 }, (_, index) => ({
                  id: "synthetic_stalled_" + String(index).padStart(4, "0"),
                  entity_id: ids[0],
                  source_id: "synthetic_stalled_source",
                  user_id: userId,
                }));
                return Promise.resolve(
                  fault === "error"
                    ? { data: null, error: { message: "synthetic acquisition failure" } }
                    : { data, error: null }
                ).then(resolve, reject);
              };
            }
            const value = Reflect.get(target, key);
            return typeof value === "function"
              ? (...args: any[]) => {
                  const result = value.apply(target, args);
                  return result === target ? proxy : result;
                }
              : value;
          },
        });
        return proxy;
      }) as typeof db.from);
      try {
        const result = await queryEntitiesWithCount({ userId, entityType, limit: 100 });
        expect(acquisitions).toBe(fault === "error" ? 1 : 2);
        expect(result.entities.map((row) => row.entity_id).sort()).toEqual([...ids].sort());
        expect(result.read_contract.coverage.reasons).toContain(
          fault === "error" ? "raw_fragment_sources_unavailable" : "raw_fragment_source_cap"
        );
        expect(result.read_contract.coverage.state).not.toBe("complete");
        expect(result.read_contract.coverage.scope_exhausted).not.toBe(true);
      } finally {
        spy.mockRestore();
      }
    }
  } finally {
    await db.from("raw_fragments").delete().eq("id", legacyFragment);
    await db.from("sources").delete().eq("id", legacySource);
  }
});

it("HTTP accepted collapse is reported as unapplied instead of claiming synthesized results", async () => {
  const response = await fetch(base + "/entities/query", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ entity_type: entityType, collapse_by: "canonical_key" }),
  });
  expect(response.status).toBe(200);
  const result = (await response.json()) as any;
  expect(result.entities).toHaveLength(3);
  expect(result).toHaveProperty("read_contract.version", "1");
  expect(result.read_contract.request_options.ignored).toContainEqual({
    name: "collapse_by",
    reason: "unsupported_on_surface",
  });
  expect(result.read_contract.coverage.reasons).toContain("ignored_scope_option");
});
it("MCP collapse measures groups separately from its legacy underlying entity total", async () => {
  const response = await modernPost(base, {
    id: 1,
    method: "tools/call",
    params: {
      name: "retrieve_entities",
      arguments: { entity_type: entityType, collapse_by: "canonical_key" },
    },
  });
  const result = toolResultJson(response.body) as any;
  expect(result.entities).toHaveLength(2);
  expect(result.total).toBe(3);
  expect(result).toHaveProperty("read_contract.version", "1");
  expect(result.read_contract.coverage.kind).toBe("synthesized_groups");
  expect(result.read_contract.coverage.returned_count).toBe(2);
  expect(result.read_contract.coverage.total.unit).toBe("entities");
});
it("a full last keyset page still requires its terminal empty page", async () => {
  const first = await queryEntitiesWithCount({ userId, entityType, limit: 3 });
  expect(first.entities).toHaveLength(3);
  expect(first.next_cursor).toBeTruthy();
  expect(first).toHaveProperty("read_contract.coverage.scope_exhausted", false);
  const end = await queryEntitiesWithCount({
    userId,
    entityType,
    limit: 3,
    cursor: first.next_cursor,
  });
  expect(end.entities).toHaveLength(0);
  expect(end).toHaveProperty("read_contract.coverage.scope_exhausted", true);
});

it("recounts default cursor continuations and exposes count drift", async () => {
  const from = db.from.bind(db);
  let countQueries = 0;
  const spy = vi.spyOn(db, "from").mockImplementation(((table: string) => {
    const query = from(table);
    if (table !== "entity_snapshots") return query;
    return new Proxy(query, {
      get(target, key) {
        if (key !== "select") return Reflect.get(target, key);
        return (...args: any[]) => {
          if (args[0] === "entity_id" && args[1]?.count === "exact" && args[1]?.head === true) {
            countQueries++;
          }
          return (target.select as any)(...args);
        };
      },
    });
  }) as typeof db.from);
  const addedId = ids[2] + "_count_drift";
  try {
    const first = await queryEntitiesWithCount({ userId, entityType, limit: 1 });
    expect(first.total).toBe(3);
    expect(countQueries).toBeGreaterThan(0);
    const firstPageCountQueries = countQueries;
    expect(
      (
        await db.from("entities").insert({
          id: addedId,
          user_id: userId,
          entity_type: entityType,
          canonical_name: "Synthetic count drift",
        })
      ).error
    ).toBeNull();
    expect(
      (
        await db.from("entity_snapshots").insert({
          entity_id: addedId,
          user_id: userId,
          entity_type: entityType,
          schema_version: "1.0",
          snapshot: {},
          observation_count: 0,
          provenance: {},
        })
      ).error
    ).toBeNull();
    const next = await queryEntitiesWithCount({
      userId,
      entityType,
      limit: 1,
      cursor: first.next_cursor,
    });
    expect(next.total).toBe(4);
    expect(next.entities.map((row) => row.entity_id)).toEqual([ids[1]]);
    expect(countQueries).toBeGreaterThan(firstPageCountQueries);
  } finally {
    spy.mockRestore();
    await db.from("entity_snapshots").delete().eq("entity_id", addedId);
    await db.from("entities").delete().eq("id", addedId);
  }
});

it("include_total false omits the total across service, POST, GET, and MCP", async () => {
  const defaultFirst = await queryEntitiesWithCount({ userId, entityType, limit: 1 });
  const defaultNext = await queryEntitiesWithCount({
    userId,
    entityType,
    limit: 1,
    cursor: defaultFirst.next_cursor,
  });
  const defaultThird = await queryEntitiesWithCount({
    userId,
    entityType,
    limit: 1,
    cursor: defaultNext.next_cursor,
  });
  const from = db.from.bind(db);
  let countQueries = 0;
  const spy = vi.spyOn(db, "from").mockImplementation(((table: string) => {
    const query = from(table);
    if (table !== "entity_snapshots") return query;
    return new Proxy(query, {
      get(target, key) {
        if (key !== "select") return Reflect.get(target, key);
        return (...args: any[]) => {
          if (args[1]?.count === "exact" && args[1]?.head === true) countQueries++;
          return (target.select as any)(...args);
        };
      },
    });
  }) as typeof db.from);
  try {
    const service = await queryEntitiesWithCount({
      userId,
      entityType,
      limit: 1,
      includeTotal: false,
    });
    const serviceNext = await queryEntitiesWithCount({
      userId,
      entityType,
      limit: 1,
      cursor: service.next_cursor,
      includeTotal: false,
    });
    const serviceThird = await queryEntitiesWithCount({
      userId,
      entityType,
      limit: 1,
      cursor: serviceNext.next_cursor,
      includeTotal: false,
    });
    const serviceEnd = await queryEntitiesWithCount({
      userId,
      entityType,
      limit: 1,
      cursor: serviceThird.next_cursor,
      includeTotal: false,
    });
    const shortFirst = await queryEntitiesWithCount({
      userId,
      entityType,
      limit: 2,
      includeTotal: false,
    });
    const shortLast = await queryEntitiesWithCount({
      userId,
      entityType,
      limit: 2,
      cursor: shortFirst.next_cursor,
      includeTotal: false,
    });
    expect(shortFirst.read_contract.coverage.state).toBe("paginated");
    expect(shortFirst.read_contract.coverage.scope_exhausted).toBe(false);
    expect(shortFirst.read_contract.coverage.total.value).toBeNull();
    expect(shortLast.entities).toHaveLength(1);
    expect(shortLast.read_contract.coverage.state).toBe("complete");
    expect(shortLast.read_contract.coverage.scope_exhausted).toBe(true);
    expect(shortLast.read_contract.coverage.total.value).toBeNull();
    expect(serviceEnd.read_contract.coverage.state).toBe("complete");
    expect(serviceEnd.read_contract.coverage.scope_exhausted).toBe(true);
    expect(serviceEnd.read_contract.coverage.total.value).toBeNull();
    expect(countQueries).toBe(0);
    expect(service.entities.map((row) => row.entity_id)).toEqual(
      defaultFirst.entities.map((row) => row.entity_id)
    );
    expect(serviceNext.entities.map((row) => row.entity_id)).toEqual(
      defaultNext.entities.map((row) => row.entity_id)
    );
    expect(serviceThird.entities.map((row) => row.entity_id)).toEqual(
      defaultThird.entities.map((row) => row.entity_id)
    );
    expect(serviceEnd.entities).toEqual([]);
    expect(serviceNext).not.toHaveProperty("total");
    expect(serviceNext.read_contract.coverage.total.value).toBeNull();
    expect(serviceNext.read_contract.coverage.reasons).toContain("total_not_requested");
    expect(serviceNext.read_contract.coverage.reasons).not.toContain("count_contradiction");
    expect(service).not.toHaveProperty("total");
    expect(service.read_contract.coverage.total).toEqual({
      value: null,
      relation: "unknown",
      unit: "entities",
    });
    const request = { entity_type: entityType, limit: 1, include_total: false };
    const post = (await (
      await fetch(base + "/entities/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      })
    ).json()) as any;
    const get = (await (
      await fetch(base + `/entities?entity_type=${entityType}&limit=1&include_total=false`)
    ).json()) as any;
    const tool = toolResultJson(
      (
        await modernPost(base, {
          id: 993,
          method: "tools/call",
          params: { name: "retrieve_entities", arguments: request },
        })
      ).body
    ) as any;
    for (const result of [post, get, tool]) {
      expect(result.entities.map((row: any) => row.entity_id)).toEqual([ids[0]]);
      expect(result).not.toHaveProperty("total");
      expect(result.read_contract.coverage.total.value).toBeNull();
    }
    const laterRequests = [
      fetch(base + "/entities/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...request, cursor: post.next_cursor }),
      }).then((response) => response.json()),
      fetch(
        base +
          `/entities?entity_type=${entityType}&limit=1&include_total=false&cursor=${encodeURIComponent(get.next_cursor)}`
      ).then((response) => response.json()),
      modernPost(base, {
        id: 994,
        method: "tools/call",
        params: { name: "retrieve_entities", arguments: { ...request, cursor: tool.next_cursor } },
      }).then((response) => toolResultJson(response.body)),
    ];
    const laterPages = await Promise.all(laterRequests);
    for (const result of laterPages) {
      expect(result.entities.map((row: any) => row.entity_id)).toEqual([ids[1]]);
      expect(result).not.toHaveProperty("total");
      expect(result.read_contract.coverage.total.value).toBeNull();
    }
    expect(countQueries).toBe(0);
  } finally {
    spy.mockRestore();
  }
  const defaultPost = (await (
    await fetch(base + "/entities/query", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entity_type: entityType, limit: 1 }),
    })
  ).json()) as any;
  expect(defaultPost.total).toBe(3);
  expect(defaultPost.read_contract.coverage.total.value).toBe(3);
});

async function assertFilteredListingSkipsPrecount(filter: "identity_basis" | "snapshot_filters") {
  const filteredType = entityType + "_" + filter + "_" + randomUUID().replaceAll("-", "");
  const filteredIds = Array.from({ length: 4 }, (_, i) => "ent_" + filteredType + "_" + i);
  const observationIds = filteredIds.map(() => randomUUID());
  const from = db.from.bind(db);
  let preCountQueries = 0;
  const spy = vi.spyOn(db, "from").mockImplementation(((table: string) => {
    const query = from(table);
    if (table === "entities" || table === "entity_snapshots") {
      const range = query.range.bind(query);
      query.range = ((start: number, end: number) => {
        // The unpaginated count asks queryEntities for 10000 rows, which scans
        // in 1000-row chunks; a limit-1 page scans at most 200 at a time.
        if (start === 0 && end === 999) preCountQueries++;
        return range(start, end);
      }) as typeof query.range;
    }
    return query;
  }) as typeof db.from);
  try {
    expect(
      (
        await db.from("entities").insert(
          filteredIds.map((id, i) => ({
            id,
            user_id: userId,
            entity_type: filteredType,
            canonical_name: "Synthetic filtered item " + i,
          }))
        )
      ).error
    ).toBeNull();
    expect(
      (
        await db.from("entity_snapshots").insert(
          filteredIds.map((entity_id, i) => ({
            entity_id,
            user_id: userId,
            entity_type: filteredType,
            schema_version: "1.0",
            snapshot: { status: i < 3 ? "active" : "closed" },
            observation_count: 0,
            provenance: {},
          }))
        )
      ).error
    ).toBeNull();
    if (filter === "identity_basis") {
      expect(
        (
          await db.from("observations").insert(
            filteredIds.map((entity_id, i) => ({
              id: observationIds[i],
              entity_id,
              user_id: userId,
              entity_type: filteredType,
              schema_version: "1.0",
              fields: {},
              source_priority: 1000,
              observed_at: "2026-01-01T00:00:00Z",
              identity_basis: i < 3 ? "schema_rule" : "heuristic_name",
            }))
          )
        ).error
      ).toBeNull();
    }

    const serviceFilter =
      filter === "identity_basis"
        ? { identityBasis: "schema_rule" as const }
        : { snapshotFilters: { status: { op: "eq" as const, value: "active" } } };
    const requestFilter =
      filter === "identity_basis"
        ? { identity_basis: "schema_rule" }
        : { snapshot_filters: { status: { op: "eq", value: "active" } } };
    const defaultService = await queryEntitiesWithCount({
      userId,
      entityType: filteredType,
      limit: 1,
      ...serviceFilter,
    });
    expect(defaultService.total).toBe(3);
    expect(preCountQueries).toBeGreaterThan(0);
    preCountQueries = 0;

    const assertPage = (result: any, id: string) => {
      expect(result.entities.map((row: any) => row.entity_id)).toEqual([id]);
      expect(result).not.toHaveProperty("total");
      expect(result.read_contract.coverage.total.value).toBeNull();
    };
    const first = await queryEntitiesWithCount({
      userId,
      entityType: filteredType,
      limit: 1,
      includeTotal: false,
      ...serviceFilter,
    });
    const next = await queryEntitiesWithCount({
      userId,
      entityType: filteredType,
      limit: 1,
      includeTotal: false,
      ...serviceFilter,
      ...(filter === "identity_basis" ? { cursor: first.next_cursor } : { offset: 1 }),
    });
    const third = await queryEntitiesWithCount({
      userId,
      entityType: filteredType,
      limit: 1,
      includeTotal: false,
      ...serviceFilter,
      ...(filter === "identity_basis" ? { cursor: next.next_cursor } : { offset: 2 }),
    });
    const end = await queryEntitiesWithCount({
      userId,
      entityType: filteredType,
      limit: 1,
      includeTotal: false,
      ...serviceFilter,
      ...(filter === "identity_basis" ? { cursor: third.next_cursor } : { offset: 3 }),
    });
    assertPage(first, filteredIds[0]);
    assertPage(next, filteredIds[1]);
    assertPage(third, filteredIds[2]);
    expect(end.entities).toEqual([]);
    expect(end).not.toHaveProperty("total");
    expect(end.read_contract.coverage.total.value).toBeNull();
    if (filter === "identity_basis") expect(first.next_cursor).toBeTruthy();
    expect(preCountQueries).toBe(0);

    const request = { entity_type: filteredType, limit: 1, ...requestFilter };
    const post = async (body: Record<string, unknown>) => {
      const response = await fetch(base + "/entities/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as any;
    };
    const defaultPost = await post(request);
    expect(defaultPost.total).toBe(3);
    expect(preCountQueries).toBeGreaterThan(0);
    preCountQueries = 0;

    const firstPost = await post({ ...request, include_total: false });
    const nextPost = await post({
      ...request,
      include_total: false,
      ...(filter === "identity_basis" ? { cursor: firstPost.next_cursor } : { offset: 1 }),
    });
    const thirdPost = await post({
      ...request,
      include_total: false,
      ...(filter === "identity_basis" ? { cursor: nextPost.next_cursor } : { offset: 2 }),
    });
    const endPost = await post({
      ...request,
      include_total: false,
      ...(filter === "identity_basis" ? { cursor: thirdPost.next_cursor } : { offset: 3 }),
    });
    assertPage(firstPost, filteredIds[0]);
    assertPage(nextPost, filteredIds[1]);
    assertPage(thirdPost, filteredIds[2]);
    expect(endPost.entities).toEqual([]);
    expect(endPost).not.toHaveProperty("total");
    expect(endPost.read_contract.coverage.total.value).toBeNull();
    if (filter === "identity_basis") expect(firstPost.next_cursor).toBeTruthy();
    expect(preCountQueries).toBe(0);
  } finally {
    spy.mockRestore();
    await db.from("observations").delete().in("id", observationIds);
    await db.from("entity_snapshots").delete().in("entity_id", filteredIds);
    await db.from("entities").delete().in("id", filteredIds);
  }
}

it("identity_basis listing pages by cursor without acquiring a skipped total", async () => {
  await assertFilteredListingSkipsPrecount("identity_basis");
});

it("snapshot_filters listing pages by offset without acquiring a skipped total", async () => {
  await assertFilteredListingSkipsPrecount("snapshot_filters");
});

it("a later never-observed entity prevents an exact population count even on a positive short page", async () => {
  const bare = ids[2] + "_bare";
  try {
    expect(
      (
        await db.from("entities").insert({
          id: bare,
          user_id: userId,
          entity_type: entityType,
          canonical_name: "Synthetic bare entity",
        })
      ).error
    ).toBeNull();
    const first = await queryEntitiesWithCount({ userId, entityType, limit: 1 });
    expect(first.entities).toHaveLength(1);
    expect(first.total).toBe(3); // Preserve the accepted legacy snapshot-count behavior.
    expect(first.read_contract.coverage.total.relation).toBe("unknown");
    expect(first.read_contract.coverage.reasons).toContain("count_population_unverified");
    const later = await queryEntitiesWithCount({ userId, entityType, limit: 100 });
    expect(later.entities.map((e) => e.entity_id)).toContain(bare);
    expect(later.read_contract.coverage.scope_exhausted).toBeNull();
  } finally {
    await db.from("entities").delete().eq("id", bare);
  }
});

it("collection and total explicitly disclose separate acquisitions without a common view", async () => {
  const result = await queryEntitiesWithCount({ userId, entityType, limit: 1 });
  expect(result.read_contract.coherence).toHaveProperty("common_view", false);
  expect(result.read_contract.coherence).toHaveProperty(
    "collection_and_total",
    "separate_acquisitions"
  );
});

it("equal legacy counts do not certify a different snapshot and entity membership", async () => {
  const bare = ids[2] + "_balanced_bare",
    ghost = ids[2] + "_balanced_snapshot";
  try {
    expect(
      (
        await db.from("entities").insert({
          id: bare,
          user_id: userId,
          entity_type: entityType,
          canonical_name: "Synthetic never observed",
        })
      ).error
    ).toBeNull();
    // Ordinary snapshot insertion creates its missing entity. Deliberately
    // seed inconsistent native membership below that adapter for this audit.
    await (await getDb())
      .prepare(
        "INSERT INTO entity_snapshots (entity_id,user_id,entity_type,schema_version,snapshot,provenance,observation_count) VALUES (?,?,?,?,?,?,?)"
      )
      .run(ghost, userId, entityType, "1.0", "{}", "{}", 0);
    const result = await queryEntitiesWithCount({ userId, entityType, limit: 1 });
    expect(result.total).toBe(4);
    expect(
      (
        await db
          .from("entities")
          .select("id", { count: "exact", head: true })
          .eq("user_id", userId)
          .eq("entity_type", entityType)
      ).count
    ).toBe(4);
    expect(result.read_contract.coverage.total.relation).toBe("unknown");
    expect(result.read_contract.coverage.reasons).toContain("count_population_unverified");
  } finally {
    await db.from("entity_snapshots").delete().eq("entity_id", ghost);
    await db.from("entities").delete().eq("id", bare);
  }
});

it("bounded domain diagnostics use own/global catalog fields and never foreign private fields", async () => {
  const ownType = entityType + "_own_schema",
    foreignType = entityType + "_foreign_schema";
  const foreignOwner = randomUUID();
  const schema = (id: string, type: string, owner: string, fields: Record<string, unknown>) => ({
    id,
    entity_type: type,
    schema_version: "1.0",
    active: true,
    user_id: owner,
    scope: "user",
    schema_definition: { fields, identity_opt_out: "heuristic_canonical_name" },
    reducer_config: { merge_policies: {} },
  });
  const ownId = randomUUID(),
    foreignId = randomUUID();
  try {
    expect(
      (
        await db.from("schema_registry").insert([
          schema(ownId, ownType, userId, { status: { type: "string" } }),
          schema(foreignId, foreignType, foreignOwner, {
            foreign_private_canary: { type: "string" },
          }),
        ])
      ).error
    ).toBeNull();
    const catalog = await schemaRegistry.listActiveSchemas(userId);
    expect(catalog.map((row) => row.entity_type)).toContain(ownType);
    expect(catalog.map((row) => row.entity_type)).not.toContain(foreignType);
    expect((await db.from("schema_registry").select("id").eq("id", foreignId)).data).toHaveLength(
      1
    );
    const good = await queryEntitiesWithCount({
      userId,
      entityType: ownType,
      snapshotFilters: { status: { op: "eq", value: "active" } },
    });
    expect(good.read_contract.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: "missing_field", field: "status" })
    );
    const missing = await queryEntitiesWithCount({
      userId,
      entityType: ownType,
      snapshotFilters: { absent_field: { op: "eq", value: "private-value" } },
    });
    expect(missing.read_contract.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "missing_field",
        field: "absent_field",
        entity_type: ownType,
      })
    );
    const hidden = await queryEntitiesWithCount({
      userId,
      entityType: foreignType,
      snapshotFilters: { foreign_private_canary: { op: "eq", value: "private-value" } },
    });
    expect(hidden.read_contract.diagnostics).toContainEqual(
      expect.objectContaining({ code: "missing_entity_type", entity_type: foreignType })
    );
    expect(JSON.stringify(hidden.read_contract.diagnostics)).not.toContain(
      "foreign_private_canary"
    );
    expect(JSON.stringify(hidden.read_contract)).not.toContain("private-value");
  } finally {
    await db.from("schema_registry").delete().in("id", [ownId, foreignId]);
  }
});

it("an unavailable registry is diagnostic uncertainty rather than a missing type", async () => {
  const fail = vi
    .spyOn(schemaRegistry, "listActiveSchemas")
    .mockRejectedValueOnce(new Error("synthetic catalog outage"));
  try {
    const result = await queryEntitiesWithCount({
      userId,
      entityType,
      snapshotFilters: { status: { op: "eq", value: "active" } },
    });
    expect(result.entities).toHaveLength(2);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(result.read_contract.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "diagnostics_unavailable",
        reason: "schema_registry_unavailable",
      })
    );
    expect(result.read_contract.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: "missing_entity_type" })
    );
    expect(result.read_contract.coverage.reasons).toContain("schema_registry_unavailable");
    expect(result.read_contract.coverage.scope_exhausted).toBeNull();
  } finally {
    fail.mockRestore();
  }
});

it("global catalog follows resolver scope regardless owner, own overrides win, and duplicate active authority stays uncertain", async () => {
  const type = entityType + "_catalog_authority",
    hidden = entityType + "_foreign_global";
  const rowIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const definition = (field: string) => ({
    fields: { [field]: { type: "string" } },
    identity_opt_out: "heuristic_canonical_name",
  });
  const foreign = randomUUID();
  try {
    expect(
      (
        await db.from("schema_registry").insert([
          {
            id: rowIds[0],
            entity_type: type,
            schema_version: "1.0",
            active: true,
            scope: "global",
            user_id: null,
            schema_definition: definition("global_only"),
            reducer_config: { merge_policies: {} },
          },
          {
            id: rowIds[1],
            entity_type: type,
            schema_version: "2.0",
            active: true,
            scope: "user",
            user_id: userId,
            schema_definition: definition("own_only"),
            reducer_config: { merge_policies: {} },
          },
          {
            id: rowIds[2],
            entity_type: hidden,
            schema_version: "1.0",
            active: true,
            scope: "global",
            user_id: foreign,
            schema_definition: definition("hidden_global_field"),
            reducer_config: { merge_policies: {} },
          },
        ])
      ).error
    ).toBeNull();
    const unscoped = await schemaRegistry.listActiveSchemas();
    expect(unscoped.map((row) => row.entity_type)).toContain(type);
    expect(unscoped.map((row) => row.entity_type)).toContain(hidden);
    const scoped = await schemaRegistry.listActiveSchemas(userId);
    expect(scoped.filter((row) => row.entity_type === type)).toHaveLength(2);
    expect(scoped.map((row) => row.entity_type)).toContain(hidden);
    const authoritative = await schemaRegistry.loadActiveSchema(hidden, userId);
    expect(authoritative?.id).toBe(rowIds[2]);
    expect(authoritative?.schema_definition.fields).toHaveProperty("hidden_global_field");
    const existingGlobal = await queryEntitiesWithCount({
      userId,
      entityType: hidden,
      snapshotFilters: { hidden_global_field: { op: "eq", value: "synthetic" } },
    });
    expect(existingGlobal.read_contract.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: "missing_entity_type" })
    );
    expect(existingGlobal.read_contract.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: "missing_field" })
    );
    const removed = await queryEntitiesWithCount({
      userId,
      entityType: type,
      snapshotFilters: { global_only: { op: "eq", value: "synthetic" } },
    });
    expect(removed.read_contract.diagnostics).toContainEqual(
      expect.objectContaining({ code: "missing_field", field: "global_only" })
    );
    expect(
      (
        await db.from("schema_registry").insert({
          id: rowIds[3],
          entity_type: type,
          schema_version: "3.0",
          active: true,
          scope: "user",
          user_id: userId,
          schema_definition: definition("different_own"),
          reducer_config: { merge_policies: {} },
        })
      ).error
    ).toBeNull();
    const ambiguous = await queryEntitiesWithCount({
      userId,
      entityType: type,
      snapshotFilters: { own_only: { op: "eq", value: "synthetic" } },
    });
    expect(ambiguous.read_contract.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "diagnostics_unavailable",
        reason: "ambiguous_or_invalid_active_schema",
      })
    );
    expect(ambiguous.read_contract.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: "missing_field" })
    );
  } finally {
    await db.from("schema_registry").delete().in("id", rowIds);
  }
});

it("actual unavailable embedding fallback declares its reason and never certifies ranked absence", async () => {
  const result = await queryEntitiesWithCount({
    userId,
    entityType,
    search: "Synthetic item",
    limit: 100,
  });
  expect(result.entities).toHaveLength(3);
  expect(result.search_mode).toBe("lexical_fallback");
  expect(result.read_contract.mode.fallback_reason).toBe("embedding_unavailable");
  expect(result.read_contract.coverage.kind).toBe("lexical_candidates");
  expect(result.read_contract.coverage.scope_exhausted).toBeNull();
  expect(result.read_contract.applied_scope.ordering.field).toBe("search_rank");
});
it("search with include_total false omits the count while reporting an unknown total", async () => {
  const result = await queryEntitiesWithCount({
    userId,
    entityType,
    search: "Synthetic item",
    limit: 100,
    includeTotal: false,
  });
  expect(result.entities).toHaveLength(3);
  expect(result).not.toHaveProperty("total");
  expect(result.read_contract.coverage.total.value).toBeNull();
  expect(result.read_contract.coverage.total.relation).toBe("unknown");
  expect(result.read_contract.coherence.collection_and_total).toBe("not_requested");
});
it("missing vector backend skips the embedding call and declares its own fallback reason", async () => {
  vectorBackend.reportAvailable = false;
  try {
    const result = await queryEntitiesWithCount({
      userId,
      entityType,
      search: "Synthetic item",
      limit: 100,
    });
    expect(result.entities).toHaveLength(3);
    expect(result.search_mode).toBe("lexical_fallback");
    expect(result.read_contract.mode.fallback_reason).toBe(
      config.openaiApiKey ? "unknown" : "not_configured"
    );
    expect(result.read_contract.coverage.scope_exhausted).toBeNull();
  } finally {
    vectorBackend.reportAvailable = true;
  }
});
it("non-keyset ordering never turns a short page into whole-scope absence", async () => {
  const result = await queryEntitiesWithCount({
    userId,
    entityType,
    sortBy: "canonical_name",
    limit: 100,
  });
  expect(result.entities).toHaveLength(3);
  expect(result.read_contract.coverage.state).toBe("unknown");
  expect(result.read_contract.coverage.scope_exhausted).toBeNull();
  expect(result.read_contract.coverage.continuation.kind).toBe("unsupported");
});
it("collapsed page-local groups do not certify exhaustion of globally synthesized groups", async () => {
  const response = await modernPost(base, {
    id: 2,
    method: "tools/call",
    params: {
      name: "retrieve_entities",
      arguments: { entity_type: entityType, collapse_by: "canonical_key", limit: 1 },
    },
  });
  const result = toolResultJson(response.body) as any;
  expect(result.entities).toHaveLength(1);
  expect(result.read_contract.coverage.kind).toBe("synthesized_groups");
  expect(result.read_contract.coverage.state).toBe("unknown");
  expect(result.read_contract.coverage.scope_exhausted).toBeNull();
});

it("the actual 10000-row filtered count is a lower bound even when a later positive page exists", async () => {
  const capType = entityType + "_countcap";
  const capIds = Array.from(
    { length: 10001 },
    (_, i) => "ent_" + capType + "_" + String(i).padStart(5, "0")
  );
  try {
    for (let at = 0; at < capIds.length; at += 128) {
      const batch = capIds.slice(at, at + 128);
      expect(
        (
          await db.from("entities").insert(
            batch.map((id) => ({
              id,
              user_id: userId,
              entity_type: capType,
              canonical_name: "Synthetic count cap",
            }))
          )
        ).error
      ).toBeNull();
      expect(
        (
          await db.from("entity_snapshots").insert(
            batch.map((entity_id) => ({
              entity_id,
              user_id: userId,
              entity_type: capType,
              schema_version: "1.0",
              snapshot: { status: "active" },
              observation_count: 0,
              last_observation_at: "2026-01-01T00:00:00Z",
              provenance: {},
            }))
          )
        ).error
      ).toBeNull();
    }
    const result = await queryEntitiesWithCount({
      userId,
      entityType: capType,
      snapshotFilters: { status: { op: "eq", value: "active" } },
      limit: 1,
      offset: 10000,
    });
    expect(result.entities.map((e) => e.entity_id)).toEqual([capIds[10000]]);
    expect(result.total).toBe(10000);
    expect(result.read_contract.coverage.total.relation).toBe("lower_bound");
    expect(result.read_contract.coverage.state).toBe("truncated");
    expect(result.read_contract.coverage.scope_exhausted).toBeNull();
    expect(result.read_contract.coverage.reasons).toContain("count_cap");
  } finally {
    await db.from("entity_snapshots").delete().eq("entity_type", capType).eq("user_id", userId);
    await db.from("entities").delete().eq("entity_type", capType).eq("user_id", userId);
  }
}, 60000);

it("actual untyped lexical acquisition reports its 5000 ceiling instead of certifying a missed positive absent", async () => {
  const capType = entityType + "_lexcap";
  const prefix = "ent_000_" + randomUUID().replaceAll("-", "");
  const capIds = Array.from({ length: 5001 }, (_, i) => prefix + "_" + String(i).padStart(5, "0"));
  const needle = "searchneedle" + randomUUID().replaceAll("-", "");
  try {
    for (let at = 0; at < capIds.length; at += 128) {
      const batch = capIds.slice(at, at + 128);
      expect(
        (
          await db.from("entities").insert(
            batch.map((id, j) => ({
              id,
              user_id: userId,
              entity_type: capType,
              canonical_name: at + j === 5000 ? needle : "Synthetic lexical filler",
            }))
          )
        ).error
      ).toBeNull();
      expect(
        (
          await db.from("entity_snapshots").insert(
            batch.map((entity_id) => ({
              entity_id,
              user_id: userId,
              entity_type: capType,
              schema_version: "1.0",
              snapshot: {},
              observation_count: 0,
              last_observation_at: "2026-01-01T00:00:00Z",
              provenance: {},
            }))
          )
        ).error
      ).toBeNull();
    }
    const broad = await queryEntitiesWithCount({ userId, search: needle, limit: 100 });
    expect(broad.entities).toHaveLength(0);
    expect(broad.read_contract.coverage.state).toBe("truncated");
    expect(broad.read_contract.coverage.reasons).toContain("candidate_cap");
    expect(broad.read_contract.coverage.scope_exhausted).toBeNull();
    const positive = await queryEntitiesWithCount({
      userId,
      entityType: capType,
      search: needle,
      limit: 100,
    });
    expect(positive.entities.map((e) => e.entity_id)).toEqual([capIds[5000]]);
    expect(positive.read_contract.coverage.reasons).not.toContain("candidate_cap");
    expect(positive.read_contract.coverage.scope_exhausted).toBeNull();
  } finally {
    await db.from("entity_snapshots").delete().eq("entity_type", capType).eq("user_id", userId);
    await db.from("entities").delete().eq("entity_type", capType).eq("user_id", userId);
  }
}, 60000);

it("snapshot-driven acquisition reports the actual ordering rather than the accepted requested order", async () => {
  const result = await queryEntitiesWithCount({
    userId,
    entityType,
    snapshotFilters: { status: { op: "eq", value: "active" } },
    sortBy: "canonical_name",
    sortOrder: "desc",
    limit: 100,
  });
  expect(result.entities.map((e) => e.entity_id)).toEqual(ids.slice(0, 2));
  expect(result.read_contract.applied_scope.ordering).toEqual({
    field: "entity_id",
    direction: "asc",
    tie_breaker: "entity_id",
  });
  expect(result.read_contract.coverage.reasons).toContain("requested_ordering_unapplied");
  expect(result.read_contract.coverage.scope_exhausted).toBeNull();
});
it("a legacy cursor emitted from a filtered scan is not certified as a supported keyset continuation", async () => {
  const result = await queryEntitiesWithCount({
    userId,
    entityType,
    snapshotFilters: { status: { op: "eq", value: "active" } },
    limit: 1,
  });
  expect(result.entities).toHaveLength(1);
  expect(result.next_cursor).toBeTruthy();
  expect(result.read_contract.coverage.continuation.kind).toBe("unsupported");
  expect(result.read_contract.coverage.scope_exhausted).toBeNull();
});

it("built CLI list and natural operation requests retain the actual full acquisition envelope", async () => {
  const listed = await nativeCliCommand(["entities", "list", "--type", entityType]);
  expect(listed.entities.map((row: any) => row.entity_id).sort()).toEqual([...ids].sort());
  expect(listed.read_contract.version).toBe("1");
  expect(listed.read_contract.coverage.returned_count).toBe(3);
  const queried = await nativeCliCommand([
    "request",
    "--operation",
    "queryEntities",
    "--skip-auth",
    "--body",
    JSON.stringify({ entity_type: entityType, unapplied_fixture_scope: "value-must-not-echo" }),
  ]);
  expect(queried.entities).toHaveLength(3);
  expect(queried.read_contract.request_options.ignored).toContainEqual({
    name: "unapplied_fixture_scope",
    reason: "unknown_option",
  });
  expect(queried.read_contract.coverage.state).toBe("partial");
  expect(JSON.stringify(queried.read_contract)).not.toContain("value-must-not-echo");
  const get = await nativeCliCommand([
    "request",
    "--operation",
    "listEntities",
    "--skip-auth",
    "--query",
    JSON.stringify({ entity_type: entityType, limit: 3 }),
  ]);
  expect(get.read_contract.coverage.scope_exhausted).toBe(false);
  expect(get.read_contract.coverage.continuation.next_cursor).toBeTruthy();
}, 60000);

it("executed derived type restriction and explicit bookkeeping override describe the actual lexical scope", async () => {
  const suffix = randomUUID(),
    plan = "ent_contract_plan_" + suffix,
    conversation = "ent_contract_conversation_" + suffix;
  const marker = "marker" + suffix.replaceAll("-", "");
  const rows = [
    { id: plan, user_id: userId, entity_type: "plan", canonical_name: "Synthetic " + marker },
    {
      id: conversation,
      user_id: userId,
      entity_type: "conversation",
      canonical_name: "Synthetic " + marker,
    },
  ];
  try {
    expect((await db.from("entities").insert(rows)).error).toBeNull();
    expect(
      (
        await db.from("entity_snapshots").insert(
          rows.map((row) => ({
            entity_id: row.id,
            user_id: userId,
            entity_type: row.entity_type,
            schema_version: "1.0",
            snapshot: { name: row.canonical_name },
            observation_count: 0,
            provenance: {},
          }))
        )
      ).error
    ).toBeNull();
    const typed = await queryEntitiesWithCount({ userId, search: "plan " + marker, limit: 100 });
    expect(typed.entities.map((x) => x.entity_id)).toEqual([plan]);
    expect(typed.read_contract.applied_scope.entity_types).toEqual(["plan"]);
    expect(typed.read_contract.applied_scope.predicates).toContainEqual(
      expect.objectContaining({ field: "search", op: "ranked_query" })
    );
    expect(JSON.stringify(typed.read_contract)).not.toContain(marker);
    const overridden = await queryEntitiesWithCount({
      userId,
      entityType: "conversation",
      search: marker,
      excludeBookkeeping: true,
      similarityThreshold: 1.2,
      limit: 100,
      readRequest: {
        surface: "service",
        raw: {
          entity_type: "conversation",
          search: marker,
          exclude_bookkeeping: true,
          similarity_threshold: 1.2,
        },
      },
    });
    expect(overridden.entities.map((x) => x.entity_id)).toContain(conversation);
    expect(overridden.read_contract.request_options.normalized).toContainEqual({
      name: "exclude_bookkeeping",
      canonical_name: "exclude_bookkeeping",
      reason: "explicit_bookkeeping_type_override",
    });
    expect(overridden.read_contract.request_options.ignored).toContainEqual({
      name: "similarity_threshold",
      reason: "inapplicable_mode",
    });
    expect(overridden.read_contract.applied_scope.predicates).not.toContainEqual(
      expect.objectContaining({ field: "similarity_threshold" })
    );
  } finally {
    await db.from("entity_snapshots").delete().in("entity_id", [plan, conversation]);
    await db.from("entities").delete().in("id", [plan, conversation]);
  }
});

// An absence-sensitive agent uses exact acquisition evidence; it does not turn
// this read-interval envelope into a writer fence or a historical snapshot.
async function nativeToolScan(
  args: Record<string, unknown>,
  mutate?: (page: any, index: number) => Promise<any>
) {
  const observed = new Set<string>(),
    cursors = new Set<string>();
  const pages: any[] = [];
  let cursor: string | undefined, total: number | undefined, scope: string | undefined;
  for (let at = 0; at < 10; at++) {
    const reply = await modernPost(base, {
      id: 100 + at,
      method: "tools/call",
      params: { name: "retrieve_entities", arguments: { ...args, ...(cursor ? { cursor } : {}) } },
    });
    if (reply.status !== 200) throw Error("read_failed");
    let page = toolResultJson(reply.body) as any;
    if (mutate) page = await mutate(page, at);
    const c = page.read_contract;
    if (!c || c.version !== "1" || c.surface !== "entity_collection")
      throw Error("unsupported_contract");
    if (
      c.mode.actual !== "structured" ||
      c.coverage.kind !== "predicate_population" ||
      !["complete", "paginated"].includes(c.coverage.state) ||
      c.coverage.reasons.length ||
      c.coverage.total.relation !== "exact" ||
      c.coverage.total.unit !== "entities" ||
      c.request_options.ignored.length ||
      c.coverage.returned_count !== page.entities.length
    )
      throw Error("unproved_scope");
    const shape = JSON.stringify({ ...c.applied_scope, pagination: undefined });
    if (scope !== undefined && scope !== shape) throw Error("scope_drift");
    scope = shape;
    if (total !== undefined && total !== c.coverage.total.value) throw Error("count_drift");
    total = c.coverage.total.value;
    for (const row of page.entities) {
      if (observed.has(row.entity_id)) throw Error("duplicate_entity");
      observed.add(row.entity_id);
    }
    pages.push(page);
    if (c.coverage.scope_exhausted === true) {
      if (observed.size !== total) throw Error("count_contradiction");
      return { ids: [...observed].sort(), pages, writer_fence_delivered: false };
    }
    const next = c.coverage.continuation.next_cursor;
    if (c.coverage.continuation.kind !== "cursor" || !next || cursors.has(next))
      throw Error("nonadvancing_continuation");
    cursors.add(next);
    cursor = next;
  }
  throw Error("scan_limit");
}

it("exact-tool adopting agent exhausts full final page and rejects real ignored scope, count drift, duplicates and absent proof", async () => {
  const baseline = await nativeToolScan({ entity_type: entityType, limit: 1 });
  expect(baseline.ids).toEqual([...ids].sort());
  expect(baseline.pages).toHaveLength(4);
  expect(baseline.writer_fence_delivered).toBe(false);
  expect(baseline.pages.every((page) => page.read_contract.coherence.common_view === false)).toBe(
    true
  );
  const empty = await nativeToolScan({
    entity_type: entityType,
    created_since: "2999-01-01T00:00:00Z",
    limit: 1,
  });
  expect(empty.ids).toEqual([]);
  await expect(
    nativeToolScan({
      entity_type: entityType,
      created_since: "2999-01-01T00:00:00Z",
      pretend_scope: "must-not-be-applied",
    })
  ).rejects.toThrow("unproved_scope");
  await expect(
    nativeToolScan({ entity_type: entityType, limit: 1 }, async (page) => ({
      ...page,
      read_contract: undefined,
    }))
  ).rejects.toThrow("unsupported_contract");
  let first: any;
  await expect(
    nativeToolScan({ entity_type: entityType, limit: 1 }, async (page, index) => {
      if (index === 0) {
        first = page;
        return page;
      }
      return { ...page, entities: first.entities };
    })
  ).rejects.toThrow("duplicate_entity");
  const interleave = ids[2] + "_interleaved";
  try {
    await expect(
      nativeToolScan({ entity_type: entityType, limit: 1 }, async (page, index) => {
        if (index === 0) {
          expect(
            (
              await db.from("entities").insert({
                id: interleave,
                user_id: userId,
                entity_type: entityType,
                canonical_name: "Synthetic interleave",
              })
            ).error
          ).toBeNull();
          expect(
            (
              await db.from("entity_snapshots").insert({
                entity_id: interleave,
                user_id: userId,
                entity_type: entityType,
                schema_version: "1.0",
                snapshot: {},
                observation_count: 0,
                provenance: {},
              })
            ).error
          ).toBeNull();
        }
        return page;
      })
    ).rejects.toThrow("count_drift");
  } finally {
    await db.from("entity_snapshots").delete().eq("entity_id", interleave);
    await db.from("entities").delete().eq("id", interleave);
  }
});

it("legacy derived private type scope is described by digest without exposing foreign catalog names", async () => {
  const schema = randomUUID(),
    foreign = randomUUID(),
    privateType = "Foreignscope" + randomUUID().replaceAll("-", "");
  try {
    expect(
      (
        await db.from("schema_registry").insert({
          id: schema,
          entity_type: privateType,
          schema_version: "1.0",
          scope: "user",
          user_id: foreign,
          active: true,
          schema_definition: {
            fields: { private_field: { type: "string" } },
            identity_opt_out: "heuristic_canonical_name",
          },
          reducer_config: { merge_policies: {} },
        })
      ).error
    ).toBeNull();
    expect((await db.from("schema_registry").select("id").eq("id", schema)).data).toHaveLength(1);
    const result = await queryEntitiesWithCount({
      userId,
      search: privateType.toLowerCase() + " synthetic",
      limit: 10,
    });
    expect(result.search_mode).toBe("lexical_typed");
    expect(JSON.stringify(result.read_contract)).not.toContain(privateType);
    expect(JSON.stringify(result.read_contract)).not.toContain("private_field");
    expect(result.read_contract.applied_scope.entity_types).toEqual([]);
    expect(result.read_contract.applied_scope.predicates).toContainEqual(
      expect.objectContaining({ field: "entity_type", op: "in" })
    );
    expect(result.read_contract.coverage.reasons).toContain("applied_type_scope_redacted");
    expect(result.read_contract.coverage.scope_exhausted).toBeNull();
  } finally {
    await db.from("schema_registry").delete().eq("id", schema);
  }
});

it("natural service callers retain unknown option names before interface projection", async () => {
  const result = await queryEntitiesWithCount({
    userId,
    entityType,
    limit: 100,
    unexecuted_service_scope: "value-must-not-echo",
  } as Parameters<typeof queryEntitiesWithCount>[0]);
  expect(result.entities).toHaveLength(3);
  expect(result.read_contract.request_options.applied).toContain("entity_type");
  expect(result.read_contract.request_options.ignored).toContainEqual({
    name: "unexecuted_service_scope",
    reason: "unknown_option",
  });
  expect(result.read_contract.coverage.state).toBe("partial");
  expect(JSON.stringify(result.read_contract)).not.toContain("value-must-not-echo");
});

it("the owned CLI network guard permits real loopback and refuses external socket and DNS before native calls", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const child = String.raw`
    const assert = require("node:assert/strict");
    const net = require("node:net");
    const dns = require("node:dns");
    let externalNativeCalls = 0;
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function(...args) {
      let a = args; while(Array.isArray(a[0])) a = a[0];
      const h = typeof a[0] === "object" ? a[0].host : a[1];
      if (h === "example.invalid" || h === "192.0.2.1") {
        externalNativeCalls++; throw new Error("Native external socket sentinel");
      }
      return connect.apply(this,args);
    };
    const lookup = dns.lookup;
    dns.lookup = function(h,...args) {
      if(h === "example.invalid") { externalNativeCalls++; throw new Error("Native external DNS sentinel"); }
      return lookup.call(this,h,...args);
    };
    const promised = dns.promises.lookup;
    dns.promises.lookup = async function(h,...args) {
      if(h === "example.invalid") { externalNativeCalls++; throw new Error("Native external DNS sentinel"); }
      return promised.call(this,h,...args);
    };
    require(process.argv[1]);
    (async () => {
      const server = net.createServer(s => s.end("owned-loopback-positive"));
      await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
      try {
        const port = server.address().port;
        const received = await new Promise((resolve,reject) => {
          const socket = net.createConnection({port,host:"127.0.0.1"});
          let body = ""; socket.on("data",b => body += b); socket.on("end",() => resolve(body)); socket.on("error",reject);
        });
        assert.equal(received,"owned-loopback-positive");
        assert.equal((await dns.promises.lookup("localhost",{family:4})).family,4);
        assert.throws(() => new net.Socket().connect({port,host:"example.invalid"}),/Owned harness refused external socket/);
        assert.throws(() => new net.Socket().connect(port,"192.0.2.1"),/Owned harness refused external socket/);
        assert.throws(() => dns.lookup("example.invalid",() => {}),/Owned harness refused external DNS/);
        await assert.rejects(dns.promises.lookup("example.invalid"),/Owned harness refused external DNS/);
        assert.equal(externalNativeCalls,0);
        process.stdout.write(JSON.stringify({loopback:true,dns_positive:true,external_native_calls:0,refusals:4}));
      } finally { await new Promise(resolve => server.close(resolve)); }
    })().catch(() => { process.stderr.write("Owned network control failed"); process.exitCode=1; });
  `;
  const { stdout } = await execFileLocal(
    process.execPath,
    ["-e", child, path.join(root, "tests/helpers/owned_loopback_only.cjs")],
    {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      timeout: 10000,
    }
  );
  expect(JSON.parse(stdout)).toEqual({
    loopback: true,
    dns_positive: true,
    external_native_calls: 0,
    refusals: 4,
  });
});
