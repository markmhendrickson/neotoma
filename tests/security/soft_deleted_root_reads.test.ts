import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "../../src/db.js";
import { getDb } from "../../src/repositories/db/connection.js";
import { softDeleteEntity } from "../../src/services/deletion.js";
import { recomputeSnapshot } from "../../src/services/snapshot_computation.js";
import {
  makeMcpServer,
  PARITY_USER_ID,
  startOfflineServer,
  stopServer,
} from "../helpers/transport_parity_matrix.js";

vi.mock("../../src/embeddings.js", async (original) => ({
  ...(await original<typeof import("../../src/embeddings.js")>()),
  generateEmbedding: vi.fn().mockResolvedValue(null),
}));

const suffix = createHash("sha256")
  .update(import.meta.url)
  .digest("hex")
  .slice(0, 16);
const live = `ent_root_live_${suffix}`;
const hidden = `ent_root_hidden_${suffix}`;
const foreign = `ent_root_foreign_${suffix}`;
const missing = `ent_root_missing_${suffix}`;
const alias = `ent_root_alias_${suffix}`;
const cycleA = `ent_root_cycle_a_${suffix}`;
const cycleB = `ent_root_cycle_b_${suffix}`;
const deepRoot = `ent_root_deep_0_${suffix}`;
const chainLength = 36;
const deepIds = Array.from({ length: chainLength }, (_, i) => `ent_root_deep_${i}_${suffix}`);
const type = "synthetic_root_read";
const title = "synthetic live record";
const mcp = makeMcpServer() as any;
let offline: Awaited<ReturnType<typeof startOfflineServer>>;
let beforeDelete = "";

async function get(path: string) {
  const response = await fetch(offline.base + path);
  return { status: response.status, text: await response.text() };
}
async function post(path: string, body: Record<string, unknown>) {
  const response = await fetch(offline.base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}
async function tool(name: string, body: Record<string, unknown>) {
  const handler = mcp.mcpServer.server._requestHandlers.get("tools/call");
  const response = await handler({ method: "tools/call", params: { name, arguments: body } }, {});
  if (response.isError) throw new Error(response.content[0]?.text ?? "Tool failed");
  return JSON.parse(response.content[0].text);
}
async function resource(uri: string) {
  const handler = mcp.mcpServer.server._requestHandlers.get("resources/read");
  const response = await handler({ method: "resources/read", params: { uri } });
  return JSON.parse(response.contents[0].text);
}

const reads: Array<[string, (id: string) => Promise<unknown>]> = [
  ["REST entity", (id) => get(`/entities/${id}`)],
  ["REST snapshot", (id) => post("/get_entity_snapshot", { entity_id: id })],
  ["REST provenance", (id) => post("/get_field_provenance", { entity_id: id, field: "title" })],
  ["REST markdown", (id) => get(`/entities/${id}/markdown`)],
  ["REST observations", (id) => get(`/entities/${id}/observations`)],
  ["REST observations tool", (id) => post("/list_observations", { entity_id: id })],
  ["REST relationships", (id) => get(`/entities/${id}/relationships`)],
  ["REST relationships tool", (id) => post("/list_relationships", { entity_id: id })],
  [
    "REST graph",
    (id) => post("/retrieve_graph_neighborhood", { node_id: id, node_type: "entity" }),
  ],
  ["MCP snapshot", (id) => tool("retrieve_entity_snapshot", { entity_id: id, format: "json" })],
  ["MCP provenance", (id) => tool("retrieve_field_provenance", { entity_id: id, field: "title" })],
  ["MCP observations", (id) => tool("list_observations", { entity_id: id })],
  ["MCP relationships", (id) => tool("list_relationships", { entity_id: id })],
  ["MCP graph", (id) => tool("retrieve_graph_neighborhood", { node_id: id, node_type: "entity" })],
  ["MCP entity resource", (id) => resource(`neotoma://entity/${id}`)],
  ["MCP observations resource", (id) => resource(`neotoma://entity/${id}/observations`)],
  ["MCP relationships resource", (id) => resource(`neotoma://entity/${id}/relationships`)],
];

async function createEntity(id: string, userId: string) {
  expect(
    (
      await db
        .from("entities")
        .insert({ id, user_id: userId, entity_type: type, canonical_name: title })
    ).error
  ).toBeNull();
  expect(
    (
      await db.from("observations").insert({
        id: `obs_${id}`,
        entity_id: id,
        user_id: userId,
        entity_type: type,
        schema_version: "1.0",
        fields: { title },
        observed_at: "2025-01-01T00:00:00Z",
        source_priority: 10,
      })
    ).error
  ).toBeNull();
  await recomputeSnapshot(id, userId, true);
}

async function outcome(read: (id: string) => Promise<unknown>, id: string) {
  try {
    return await read(id);
  } catch (error) {
    return error;
  }
}

describe("soft-deleted direct-read roots", () => {
  beforeAll(async () => {
    offline = await startOfflineServer();
    await createEntity(live, PARITY_USER_ID);
    await createEntity(hidden, PARITY_USER_ID);
    await createEntity(alias, PARITY_USER_ID);
    await createEntity(foreign, `other_${suffix}`);
    await createEntity(cycleA, PARITY_USER_ID);
    await createEntity(cycleB, PARITY_USER_ID);
    // A merge cycle, and a chain longer than the resolver follows (the root is a full record).
    expect(
      (await db.from("entities").update({ merged_to_entity_id: cycleB }).eq("id", cycleA)).error
    ).toBeNull();
    expect(
      (await db.from("entities").update({ merged_to_entity_id: cycleA }).eq("id", cycleB)).error
    ).toBeNull();
    await createEntity(deepRoot, PARITY_USER_ID);
    for (let i = 1; i < chainLength; i++)
      expect(
        (
          await db.from("entities").insert({
            id: deepIds[i],
            user_id: PARITY_USER_ID,
            entity_type: type,
            canonical_name: title,
          })
        ).error
      ).toBeNull();
    for (let i = 0; i < chainLength - 1; i++)
      expect(
        (
          await db
            .from("entities")
            .update({ merged_to_entity_id: deepIds[i + 1] })
            .eq("id", deepIds[i])
        ).error
      ).toBeNull();
    expect(
      (await db.from("entities").update({ merged_to_entity_id: hidden }).eq("id", alias)).error
    ).toBeNull();
    // Both anomalous roots have observations before the historical cutoff. A refusal
    // therefore tests the guard, not an empty replay caused by a too-early cutoff.
    beforeDelete = new Date().toISOString();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await softDeleteEntity(hidden, type, PARITY_USER_ID)).success).toBe(true);
  });
  afterAll(async () => {
    for (const id of [live, hidden, alias, foreign, cycleA, cycleB, ...deepIds]) {
      await db.from("entity_snapshots").delete().eq("entity_id", id);
      await db.from("observations").delete().eq("entity_id", id);
      await db.from("entities").delete().eq("id", id);
    }
    await stopServer(offline.server);
  });

  it.each(reads)(
    "%s distinguishes hidden, absent, foreign and visible roots",
    async (_name, read) => {
      for (const id of [hidden, missing, foreign, alias, cycleA, cycleB, deepRoot]) {
        const answer = await outcome(read, id);
        if (answer instanceof Error) expect(answer.message).toMatch(/not found/i);
        else expect(answer).toMatchObject({ status: 404 });
        expect(JSON.stringify(answer)).not.toContain(title);
      }
      const answer = await outcome(read, live);
      expect(answer).not.toBeInstanceOf(Error);
      if (typeof answer === "object" && answer !== null && "status" in answer)
        expect(answer).toMatchObject({ status: 200 });
      if (!/related|relationships/i.test(_name)) expect(JSON.stringify(answer)).toContain(live);
      if (/entity$|snapshot|provenance|observations|markdown/i.test(_name))
        expect(JSON.stringify(answer)).toContain(title);
    }
  );

  it.each(reads)("%s avoids content queries for absent and foreign roots", async (_name, read) => {
    const originalFrom = db.from.bind(db);
    const contentTables: string[] = [];
    const from = vi.spyOn(db, "from").mockImplementation(((table: string) => {
      if (["observations", "relationship_snapshots", "entity_snapshots"].includes(table))
        contentTables.push(table);
      return originalFrom(table as any);
    }) as any);
    try {
      for (const id of [missing, foreign]) {
        await outcome(read, id);
        expect(contentTables, `${_name} queried content for ${id}`).toEqual([]);
      }
    } finally {
      from.mockRestore();
    }
  });

  it.each(reads)(
    "%s avoids content queries for hidden roots and merge aliases",
    async (_name, read) => {
      const originalFrom = db.from.bind(db);
      const contentQueries: string[] = [];
      const from = vi.spyOn(db, "from").mockImplementation(((table: string) => {
        const query = originalFrom(table as any) as any;
        if (["observations", "relationship_snapshots", "entity_snapshots"].includes(table)) {
          const select = query.select.bind(query);
          query.select = (columns: string, ...args: unknown[]) => {
            if (columns === "*") contentQueries.push(table);
            return select(columns, ...args);
          };
        }
        return query;
      }) as any);
      try {
        for (const id of [hidden, alias, cycleA, deepRoot]) {
          await outcome(read, id);
          expect(contentQueries, `${_name} queried content for ${id}`).toEqual([]);
        }
      } finally {
        from.mockRestore();
      }
    }
  );

  describe("a read as of an earlier time", () => {
    // A cutoff after the record was written and before it was deleted.
    const asOf = () => beforeDelete;
    // Historical direct-read roots with cutoff support: snapshot, relationship list and
    // related-entity traversal. Provenance, observations, graph and resources have no cutoffs.
    const historical: Array<[string, (id: string) => Promise<unknown>]> = ["at", "at_ingested"].flatMap(
      (cutoff) => [
        [
          `REST snapshot ${cutoff}`,
          (id: string) => post("/get_entity_snapshot", { entity_id: id, [cutoff]: asOf() }),
        ],
        [
          `MCP snapshot ${cutoff}`,
          (id: string) =>
            tool("retrieve_entity_snapshot", { entity_id: id, [cutoff]: asOf(), format: "json" }),
        ],
        [
          `REST relationships ${cutoff}`,
          (id: string) => post("/list_relationships", { entity_id: id, [cutoff]: asOf() }),
        ],
        [
          `MCP relationships ${cutoff}`,
          (id: string) => tool("list_relationships", { entity_id: id, [cutoff]: asOf() }),
        ],
        [
          `REST related entities ${cutoff}`,
          (id: string) => post("/retrieve_related_entities", { entity_id: id, [cutoff]: asOf() }),
        ],
        [
          `MCP related entities ${cutoff}`,
          (id: string) => tool("retrieve_related_entities", { entity_id: id, [cutoff]: asOf() }),
        ],
      ] as Array<[string, (id: string) => Promise<unknown>]>
    );

    it.each(historical)(
      "%s still shows what was visible then for an owned entity that is hidden now",
      async (_name, read) => {
        const answer = await outcome(read, hidden);
        expect(answer).not.toBeInstanceOf(Error);
        if (typeof answer === "object" && answer !== null && "status" in answer)
          expect(answer).toMatchObject({ status: 200 });
        expect(JSON.stringify(answer)).not.toMatch(/not found/i);
        // A snapshot returns the earlier state, with its own fields and the entity id.
        if (/snapshot/i.test(_name)) {
          expect(JSON.stringify(answer)).toContain(title);
          expect(JSON.stringify(answer)).toContain(hidden);
        }
      }
    );

    it.each(historical)(
      "%s answers not found for a missing or foreign entity",
      async (_name, read) => {
        for (const id of [missing, foreign]) {
          const answer = await outcome(read, id);
          if (answer instanceof Error) expect(answer.message).toMatch(/not found/i);
          else expect(answer).toMatchObject({ status: 404 });
          expect(JSON.stringify(answer)).not.toContain(title);
        }
      }
    );

    it.each(historical)(
      "%s refuses cyclic and over-deep merge chains without returning content",
      async (_name, read) => {
        // This control proves the historical branch is active for this surface;
        // a current-read guard would reject the hidden root for the wrong reason.
        const earlier = await outcome(read, hidden);
        expect(earlier).not.toBeInstanceOf(Error);
        if (typeof earlier === "object" && earlier !== null && "status" in earlier)
          expect(earlier).toMatchObject({ status: 200 });
        for (const id of [cycleA, deepRoot]) {
          const answer = await outcome(read, id);
          if (answer instanceof Error) expect(answer.message).toMatch(/not found/i);
          else expect(answer).toMatchObject({ status: 404 });
          expect(JSON.stringify(answer)).not.toContain(title);
        }
      }
    );
  });

  it("fails closed when the lifecycle lookup fails before content is read", async () => {
    const connection = await getDb();
    const original = connection.prepare.bind(connection);
    const prepare = vi.spyOn(connection, "prepare").mockImplementation(((sql: string) => {
      if (/FROM observations/i.test(sql))
        return {
          get: async () => {
            throw new Error("synthetic lifecycle lookup failure");
          },
          all: async () => {
            throw new Error("synthetic lifecycle lookup failure");
          },
        } as unknown as ReturnType<typeof connection.prepare>;
      return original(sql);
    }) as typeof connection.prepare);
    try {
      for (const [name, read] of reads) {
        const answer = await outcome(read, live);
        if (answer instanceof Error) expect(answer.message).not.toMatch(/not found/i);
        else expect((answer as { status: number }).status, name).toBeGreaterThanOrEqual(500);
        expect(JSON.stringify(answer)).not.toContain(title);
      }
    } finally {
      prepare.mockRestore();
    }
  });

  it("fails closed when the deletion lookup fails before content is read", async () => {
    const originalFrom = db.from.bind(db);
    const from = vi.spyOn(db, "from").mockImplementation(((table: string) => {
      const query = originalFrom(table as any) as any;
      if (table === "observations") {
        const select = query.select.bind(query);
        query.select = (columns: string, ...args: unknown[]) => {
          if (columns !== "fields, source_priority, observed_at") return select(columns, ...args);
          // A returned error, not a throw: the lookup answers `{ error }` once awaited.
          const failed: any = {
            eq: () => failed,
            then: (resolve: (value: unknown) => unknown) =>
              resolve({ data: null, error: new Error("synthetic deletion lookup failure") }),
          };
          return failed;
        };
      }
      return query;
    }) as any);
    // The legacy deletion comparator is the fallback when the deciding rows are not conclusive.
    const current = await import("../../src/services/current_state_reads.js");
    const hiddenNow = vi.spyOn(current, "isEntityHiddenNow").mockResolvedValue(undefined);
    try {
      for (const [name, read] of reads) {
        const answer = await outcome(read, live);
        if (answer instanceof Error) expect(answer.message, name).not.toMatch(/not found/i);
        else expect((answer as { status: number }).status, name).toBeGreaterThanOrEqual(500);
        expect(JSON.stringify(answer)).not.toContain(title);
      }
    } finally {
      hiddenNow.mockRestore();
      from.mockRestore();
    }
  });

  it.each([
    ["throws", () => Promise.reject(new Error("synthetic lookup failure"))],
    [
      "returns an error",
      () => Promise.resolve({ data: null, error: new Error("synthetic lookup failure") }),
    ],
  ])("fails closed when the owner lookup %s before content is read", async (_how, answerWith) => {
    const originalFrom = db.from.bind(db);
    const from = vi.spyOn(db, "from").mockImplementation(((table: string) => {
      const query = originalFrom(table as any) as any;
      if (table === "entities") {
        // Only the merge-hop lookup fails; other entity lookups keep working.
        const select = query.select.bind(query);
        const failing = (chain: any): any =>
          new Proxy(chain, {
            get: (target, prop) => {
              if (prop === "maybeSingle") return answerWith;
              const value = target[prop];
              if (typeof value !== "function") return value;
              return (...args: unknown[]) => {
                const next = value.apply(target, args);
                return next && typeof next === "object" ? failing(next) : next;
              };
            },
          });
        query.select = (columns: string, ...args: unknown[]) => {
          const chain = select(columns, ...args);
          return columns === "id, merged_to_entity_id" ? failing(chain) : chain;
        };
      }
      return query;
    }) as any);
    try {
      for (const [name, read] of reads) {
        const answer = await outcome(read, live);
        if (answer instanceof Error) expect(answer.message, name).not.toMatch(/not found/i);
        else expect((answer as { status: number }).status, name).toBeGreaterThanOrEqual(500);
        expect(JSON.stringify(answer)).not.toContain(title);
      }
    } finally {
      from.mockRestore();
    }
  });
});
