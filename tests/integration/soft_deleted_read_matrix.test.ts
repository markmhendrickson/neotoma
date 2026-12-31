import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { db } from "../../src/db.js";
import { softDeleteEntity } from "../../src/services/deletion.js";
import { recomputeSnapshot } from "../../src/services/snapshot_computation.js";
import { getDb } from "../../src/repositories/db/connection.js";
import { migrateEntityLifecycleAuthority } from "../../src/services/entity_lifecycle_storage.js";
import {
  makeMcpServer,
  startOfflineServer,
  stopServer,
  PARITY_USER_ID,
} from "../helpers/transport_parity_matrix.js";

vi.mock("../../src/embeddings.js", async (original) => ({
  ...(await original<typeof import("../../src/embeddings.js")>()),
  generateEmbedding: vi.fn().mockResolvedValue(null),
}));

describe("soft-deleted entity read matrix", () => {
  const suffix = createHash("sha256").update(import.meta.url).digest("hex").slice(0, 16);
  const parent = `ent_synthetic_deleted_${suffix}`;
  const child = `ent_synthetic_child_${suffix}`;
  const grandchild = `ent_synthetic_grandchild_${suffix}`;
  const historyPeer = `ent_synthetic_history_${suffix}`;
  const source = `src_synthetic_matrix_${suffix}`;
  const type = "synthetic_read_matrix";
  const relationshipType = "REFERS_TO";
  const relationshipKey = `${relationshipType}:${parent}:${child}`;
  const secondKey = `${relationshipType}:${parent}:${grandchild}`;
  const historicalKey = `${relationshipType}:${child}:${historyPeer}`;
  const privateValue = "synthetic-original-value";
  let offline: Awaited<ReturnType<typeof startOfflineServer>>;
  const mcp = makeMcpServer() as any;

  async function tool(name: string, args: Record<string, unknown>) {
    const handler = mcp.mcpServer.server._requestHandlers.get("tools/call");
    const response = await handler({ method: "tools/call", params: { name, arguments: args } }, {});
    if (response.isError) throw new Error(response.content[0]?.text ?? "Tool failed");
    return JSON.parse(response.content[0].text);
  }
  async function post(route: string, body: Record<string, unknown>) {
    const response = await fetch(offline.base + route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, text: await response.text() };
  }
  async function get(route: string) {
    const response = await fetch(offline.base + route);
    return { status: response.status, text: await response.text() };
  }
  async function resource(uri: string) {
    const handler = mcp.mcpServer.server._requestHandlers.get("resources/read");
    const result = await handler({ method: "resources/read", params: { uri } });
    return JSON.parse(result.contents[0].text);
  }
  const relationship = {
    relationship_type: relationshipType,
    source_entity_id: parent,
    target_entity_id: child,
  };

  beforeAll(async () => {
    offline = await startOfflineServer();
    await migrateEntityLifecycleAuthority(await getDb(), async (_tx, targets) => {
      for (const target of targets) await recomputeSnapshot(target.id, target.user_id, true);
    });
    for (const [id, label] of [[parent, "Synthetic parent"], [child, "Synthetic child"], [grandchild, "Synthetic grandchild"], [historyPeer, "Synthetic historical peer"]]) {
      expect((await db.from("entities").insert({ id, user_id: PARITY_USER_ID, entity_type: type, canonical_name: label })).error).toBeNull();
    }
    expect((await db.from("sources").insert({ id: source, user_id: PARITY_USER_ID })).error).toBeNull();
    for (const [index, fields] of [{ title: privateValue }, { detail: "synthetic-second-value" }].entries()) {
      expect((await db.from("observations").insert({
        id: `obs_synthetic_matrix_${suffix}_${index}`,
        entity_id: parent,
        source_id: source,
        user_id: PARITY_USER_ID,
        entity_type: type,
        schema_version: "1.0",
        fields,
        observed_at: `2025-01-0${index + 1}T00:00:00Z`,
        source_priority: 10,
      })).error).toBeNull();
    }
    await recomputeSnapshot(parent, PARITY_USER_ID, true);
    for (const id of [child, grandchild, historyPeer]) {
      expect((await db.from("observations").insert({
        id: `obs_${id}`,
        entity_id: id,
        user_id: PARITY_USER_ID,
        entity_type: type,
        schema_version: "1.0",
        fields: { title: id },
        observed_at: "2025-01-01T00:00:00Z",
        source_priority: 10,
      })).error).toBeNull();
      await recomputeSnapshot(id, PARITY_USER_ID, true);
    }
    expect((await db.from("relationship_observations").insert({
      id: `relobs_synthetic_matrix_${suffix}`,
      relationship_key: relationshipKey,
      source_id: source,
      source_entity_id: parent,
      target_entity_id: child,
      relationship_type: relationshipType,
      source_priority: 1,
      metadata: {},
      canonical_hash: createHash("sha256").update(relationshipKey).digest("hex"),
      user_id: PARITY_USER_ID,
      observed_at: "2025-01-03T00:00:00Z",
      provenance: {},
    })).error).toBeNull();
    expect((await db.from("relationship_snapshots").upsert({
      relationship_key: secondKey,
      relationship_type: relationshipType,
      source_entity_id: parent,
      target_entity_id: grandchild,
      schema_version: "1.0",
      snapshot: {},
      computed_at: "2025-01-03T00:00:00Z",
      observation_count: 1,
      last_observation_at: "2025-01-03T00:00:00Z",
      provenance: {},
      user_id: PARITY_USER_ID,
    })).error).toBeNull();
    expect((await db.from("relationship_snapshots").upsert({
      relationship_key: relationshipKey,
      relationship_type: relationshipType,
      source_entity_id: parent,
      target_entity_id: child,
      schema_version: "1.0",
      snapshot: {},
      computed_at: "2025-01-03T00:00:00Z",
      observation_count: 1,
      last_observation_at: "2025-01-03T00:00:00Z",
      provenance: {},
      user_id: PARITY_USER_ID,
    })).error).toBeNull();
    expect((await db.from("relationship_observations").insert({
      id: `relobs_synthetic_history_${suffix}`,
      relationship_key: historicalKey,
      source_entity_id: child,
      target_entity_id: historyPeer,
      relationship_type: relationshipType,
      source_priority: 1,
      metadata: {},
      canonical_hash: createHash("sha256").update(historicalKey).digest("hex"),
      user_id: PARITY_USER_ID,
      observed_at: "2025-01-03T00:00:00Z",
      provenance: {},
    })).error).toBeNull();
    expect((await db.from("relationship_snapshots").upsert({
      relationship_key: historicalKey,
      relationship_type: relationshipType,
      source_entity_id: child,
      target_entity_id: historyPeer,
      schema_version: "1.0",
      snapshot: {},
      computed_at: "2025-01-03T00:00:00Z",
      observation_count: 1,
      last_observation_at: "2025-01-03T00:00:00Z",
      provenance: {},
      user_id: PARITY_USER_ID,
    })).error).toBeNull();
    for (const [name, read] of visibilityRows) {
      const before = JSON.stringify(await read());
      expect(before, `${name} must return seeded data before deletion`).toContain(parent);
    }
    const beforeResource = await resource(`neotoma://entity/${parent}/observations`);
    expect(beforeResource.total).toBe(2);
    expect(beforeResource.observations).toHaveLength(2);
    for (const before of [
      await get(`/observations?entity_id=${parent}`),
      await post("/observations/query", { entity_id: parent }),
    ]) {
      expect(before.status).toBe(200);
      const body = JSON.parse(before.text);
      expect(body.total).toBe(2);
      expect(body.observations).toHaveLength(2);
    }
    expect((await softDeleteEntity(parent, type, PARITY_USER_ID)).success).toBe(true);
  });
  afterAll(async () => {
    await db.from("relationship_snapshots").delete().eq("relationship_key", relationshipKey);
    await db.from("relationship_snapshots").delete().eq("relationship_key", secondKey);
    await db.from("relationship_snapshots").delete().eq("relationship_key", historicalKey);
    await db.from("relationship_observations").delete().eq("relationship_key", relationshipKey);
    await db.from("relationship_observations").delete().eq("relationship_key", historicalKey);
    await db.from("entity_snapshots").delete().in("entity_id", [parent, child, grandchild, historyPeer]);
    await db.from("observations").delete().in("entity_id", [parent, child, grandchild, historyPeer]);
    await db.from("entities").delete().in("id", [parent, child, grandchild, historyPeer]);
    await db.from("sources").delete().eq("id", source);
    await stopServer(offline.server);
  });

  const visibilityRows: Array<[string, () => Promise<unknown>]> = [
    ["list observations MCP", () => tool("list_observations", { entity_id: parent })],
    ["list observations REST", () => post("/list_observations", { entity_id: parent })],
    ["related entities MCP", () => tool("retrieve_related_entities", { entity_id: child, max_hops: 2 })],
    ["related entities REST", () => post("/retrieve_related_entities", { entity_id: child, max_hops: 2 })],
    ["graph MCP", () => tool("retrieve_graph_neighborhood", { node_id: child, node_type: "entity" })],
    ["graph REST", () => post("/retrieve_graph_neighborhood", { node_id: child, node_type: "entity" })],
    ["entity relationships REST", () => get(`/entities/${child}/relationships?expand_entities=true`)],
    ["list relationships MCP", () => tool("list_relationships", { entity_id: child })],
    ["list relationships REST", () => post("/list_relationships", { entity_id: child })],
    ["relationships GET", () => get(`/relationships?source_entity_id=${parent}`)],
    ["source relationships REST", () => get(`/sources/${source}/relationships`)],
    ["entity relationships resource", () => resource(`neotoma://entity/${child}/relationships`)],
    ["all relationships resource", () => resource("neotoma://relationships")],
    ["typed relationships resource", () => resource(`neotoma://relationships/${relationshipType}`)],
    ["observations GET source", () => get(`/observations?source_id=${source}`)],
    ["observations GET owner", () => get("/observations?limit=10000")],
    ["observations query observation", () => post("/observations/query", { observation_id: `obs_synthetic_matrix_${suffix}_0` })],
    ["observations query source", () => post("/observations/query", { source_id: source })],
    ["observations query type", () => post("/observations/query", { entity_type: type })],
    ["graph source MCP", () => tool("retrieve_graph_neighborhood", { node_id: source, node_type: "source" })],
    ["graph source REST", () => post("/retrieve_graph_neighborhood", { node_id: source, node_type: "source", include_observations: true })],
  ];
  it.each(visibilityRows)("%s hides deleted entity rows after deletion", async (_name, read) => {
    let outcome: unknown;
    try { outcome = await read(); } catch (error) { outcome = error; }
    const serialized = JSON.stringify(outcome instanceof Error ? outcome.message : outcome);
    expect(serialized).not.toContain(privateValue);
    expect(serialized).not.toContain("synthetic-second-value");
    expect(serialized).not.toContain(relationshipKey);
    expect(serialized).not.toContain(secondKey);
    expect(serialized).not.toContain(`obs_synthetic_matrix_${suffix}_0`);
    expect(serialized).not.toContain(`obs_synthetic_matrix_${suffix}_1`);
  });
  it("counts and pages only visible relationship and observation rows", async () => {
    for (const result of [
      await get(`/relationships?source_entity_id=${child}&limit=1&offset=0`),
      await post("/list_relationships", { entity_id: child, limit: 1, offset: 0 }),
    ]) {
      expect(result.status).toBe(200);
      const body = JSON.parse(result.text);
      expect(body.total).toBe(1);
      expect(body.relationships).toHaveLength(1);
      expect(body.relationships[0].relationship_key).toBe(historicalKey);
    }
    const observations = await get(`/observations?entity_id=${parent}&limit=1&offset=0`);
    expect(observations.status).toBe(200);
    expect(JSON.parse(observations.text).total).toBe(1);
    expect(JSON.parse(observations.text).observations[0].entity_lifecycle_kind).toBe("delete");
  });
  it("keeps totals and offsets reachable beyond a 1000-row response cap", async () => {
    const keys = Array.from({ length: 1001 }, (_, index) => `REFERS_TO:synthetic_page_${suffix}_${index}`);
    const ids = Array.from({ length: 1001 }, (_, index) => `obs_synthetic_page_${suffix}_${index}`);
    const baselineEdges = JSON.parse((await get(`/relationships?source_entity_id=${child}`)).text).total;
    const baselineObservations = JSON.parse((await get(`/observations?entity_id=${child}`)).text).total;
    try {
      for (let start = 0; start < keys.length; start += 100) {
        const edgeRows = keys.slice(start, start + 100).map((key) => ({
          relationship_key: key,
          relationship_type: relationshipType,
          source_entity_id: child,
          target_entity_id: historyPeer,
          schema_version: "1.0",
          snapshot: {},
          computed_at: "2025-01-03T00:00:00Z",
          observation_count: 1,
          last_observation_at: "2025-01-03T00:00:00Z",
          provenance: {},
          user_id: PARITY_USER_ID,
        }));
        expect((await db.from("relationship_snapshots").insert(edgeRows)).error).toBeNull();
        const observationRows = ids.slice(start, start + 100).map((id) => ({
          id,
          entity_id: child,
          source_id: source,
          user_id: PARITY_USER_ID,
          entity_type: type,
          schema_version: "1.0",
          fields: { title: id },
          observed_at: "2025-01-03T00:00:00Z",
          source_priority: 10,
        }));
        expect((await db.from("observations").insert(observationRows)).error).toBeNull();
      }
      const expectedEdges = baselineEdges + keys.length;
      const expectedObservations = baselineObservations + ids.length;
      for (const result of [
        await get(`/relationships?source_entity_id=${child}&limit=2&offset=1000`),
        await post("/list_relationships", { entity_id: child, limit: 2, offset: 1000 }),
      ]) {
        expect(result.status).toBe(200);
        const body = JSON.parse(result.text);
        expect(body.total).toBe(expectedEdges);
        expect(body.relationships).toHaveLength(2);
      }
      const mcpEdges = await tool("list_relationships", { entity_id: child, limit: 2, offset: 1000 });
      expect(mcpEdges.total).toBe(expectedEdges);
      expect(mcpEdges.relationships).toHaveLength(2);
      const edgeResource = await resource(`neotoma://entity/${child}/relationships`);
      expect(edgeResource.total_outbound).toBe(expectedEdges);
      const sourceEdges = await get(`/sources/${source}/relationships`);
      expect(sourceEdges.status).toBe(200);
      expect(JSON.parse(sourceEdges.text).relationships).toHaveLength(expectedEdges);
      const graphRest = await post("/retrieve_graph_neighborhood", { node_id: child, node_type: "entity", limit: 2, offset: 1000 });
      expect(graphRest.status).toBe(200);
      expect(JSON.parse(graphRest.text).total_count).toBe(expectedEdges);
      expect(JSON.parse(graphRest.text).relationships).toHaveLength(2);
      const graphMcp = await tool("retrieve_graph_neighborhood", { node_id: child, node_type: "entity" });
      expect(graphMcp.relationships).toHaveLength(expectedEdges);
      for (const result of [
        await get(`/observations?entity_id=${child}&limit=2&offset=1000`),
        await post("/observations/query", { entity_id: child, limit: 2, offset: 1000 }),
      ]) {
        expect(result.status).toBe(200);
        const body = JSON.parse(result.text);
        expect(body.total).toBe(expectedObservations);
        expect(body.observations).toHaveLength(2);
      }
      const mcpObservations = await tool("list_observations", { entity_id: child, limit: 2, offset: 1000 });
      expect(mcpObservations.total).toBe(expectedObservations);
      expect(mcpObservations.observations).toHaveLength(2);
    } finally {
      for (let start = 0; start < keys.length; start += 100) {
        await db.from("relationship_snapshots").delete().in("relationship_key", keys.slice(start, start + 100));
        await db.from("observations").delete().in("id", ids.slice(start, start + 100));
      }
    }
  }, 120000);
  it("fails closed when the visibility entity lookup cannot be read", async () => {
    const originalFrom = db.from.bind(db);
    const failure = Object.assign(new Error("synthetic lifecycle read unavailable"), {
      code: "SYNTHETIC_READ_FAILURE",
    });
    const from = vi.spyOn(db, "from").mockImplementation(((table: string) => {
      const query = originalFrom(table as any) as any;
      if (table === "entities") query.maybeSingle = async () => { throw failure; };
      return query;
    }) as any);
    try {
      const relationships = await post("/list_relationships", { entity_id: child });
      expect(relationships.status).toBe(500);
      expect(relationships.text).not.toContain(historicalKey);
      const observations = await post("/list_observations", { entity_id: child });
      expect(observations.status).toBe(500);
      expect(observations.text).not.toContain(child);
    } finally {
      from.mockRestore();
    }
  });
  it("distinguishes a deleted relationships resource root from an empty live root", async () => {
    await expect(resource(`neotoma://entity/${parent}/relationships`)).rejects.toThrow(/not found/i);
    const empty = await resource(`neotoma://entity/${grandchild}/relationships`);
    expect(empty.total_outbound).toBe(0);
    expect(empty.total_inbound).toBe(0);
    expect(empty.outbound_relationships).toEqual([]);
    expect(empty.inbound_relationships).toEqual([]);
  });
  it("returns not found for list_observations on both transports", async () => {
    const rest = await post("/list_observations", { entity_id: parent });
    expect(rest.status).toBe(404);
    expect(rest.text).not.toContain(privateValue);
    expect(rest.text).not.toContain("synthetic-second-value");
    await expect(tool("list_observations", { entity_id: parent })).rejects.toThrow(/not found/i);
  });
  it.each([
    ["MCP resource", () => resource(`neotoma://entity/${parent}/observations`)],
    ["REST GET", async () => JSON.parse((await get(`/observations?entity_id=${parent}`)).text)],
    ["REST query", async () => JSON.parse((await post("/observations/query", { entity_id: parent })).text)],
  ])("%s returns only lifecycle receipts for a deleted entity", async (_surface, read) => {
    const audit = await read();
    expect(audit.total).toBe(1);
    expect(audit.observations).toHaveLength(1);
    expect(audit.observations[0]).toMatchObject({
      entity_lifecycle_kind: "delete",
      entity_lifecycle_sequence: 1,
      entity_lifecycle_target_id: parent,
      user_id: PARITY_USER_ID,
    });
    expect(JSON.stringify(audit)).not.toContain(privateValue);
    expect(JSON.stringify(audit)).not.toContain("synthetic-second-value");
  });
  it.each([
    ["MCP", () => tool("retrieve_related_entities", { entity_id: child, max_hops: 2 })],
    ["REST", () => post("/retrieve_related_entities", { entity_id: child, max_hops: 2 })],
  ])("%s does not cross a deleted intermediate node", async (_surface, read) => {
    expect(JSON.stringify(await read())).not.toContain(grandchild);
  });
  it("keeps current deletion authoritative for historical MCP traversal", async () => {
    await expect(tool("retrieve_related_entities", { entity_id: parent, at: "2025-01-04T00:00:00Z" })).rejects.toThrow(/not found/i);
    const live = await tool("retrieve_related_entities", { entity_id: child, at: "2025-01-04T00:00:00Z" });
    expect(JSON.stringify(live)).toContain(historicalKey);
    expect(JSON.stringify(live)).not.toContain(relationshipKey);
  });
  it("keeps current deletion authoritative for historical REST traversal", async () => {
    const deleted = await post("/retrieve_related_entities", { entity_id: parent, at: "2025-01-04T00:00:00Z" });
    expect(deleted.status).toBe(404);
    const live = await post("/retrieve_related_entities", { entity_id: child, at: "2025-01-04T00:00:00Z" });
    expect(live.status).toBe(200);
    expect(live.text).toContain(historicalKey);
    expect(live.text).not.toContain(relationshipKey);
  });

  const rows: Array<[string, () => Promise<unknown>]> = [
    ["snapshot baseline (MCP)", () => tool("retrieve_entity_snapshot", { entity_id: parent })],
    ["snapshot baseline (REST)", () => post("/get_entity_snapshot", { entity_id: parent })],
    ["observations (MCP)", () => tool("list_observations", { entity_id: parent })],
    ["related entities (MCP)", () => tool("retrieve_related_entities", { entity_id: parent })],
    ["field provenance (MCP)", () => tool("retrieve_field_provenance", { entity_id: parent, field: "title" })],
    ["graph neighborhood (MCP)", () => tool("retrieve_graph_neighborhood", { node_id: parent, node_type: "entity" })],
    ["relationship snapshot (MCP)", () => tool("get_relationship_snapshot", relationship)],
    ["observations (REST)", () => post("/list_observations", { entity_id: parent })],
    ["related entities (REST)", () => post("/retrieve_related_entities", { entity_id: parent })],
    ["field provenance (REST)", () => post("/get_field_provenance", { entity_id: parent, field: "title" })],
    ["graph neighborhood (REST)", () => post("/retrieve_graph_neighborhood", { node_id: parent, node_type: "entity" })],
    ["relationship snapshot (REST)", () => post("/relationships/snapshot", relationship)],
    ["relationship detail (REST)", () => get(`/relationships/${encodeURIComponent(relationshipKey)}`)],
    ["entity observations (REST)", () => get(`/entities/${parent}/observations`)],
    ["entity relationships (REST)", () => get(`/entities/${parent}/relationships`)],
  ];
  it.each(rows)("%s returns not found without content", async (name, read) => {
    let outcome: unknown;
    try { outcome = await read(); } catch (error) { outcome = error; }
    const serialized = JSON.stringify(outcome instanceof Error ? outcome.message : outcome);
    expect(serialized).not.toContain(privateValue);
    if (!name.includes("relationship snapshot") && !name.includes("relationship detail"))
      expect(serialized).not.toContain(child);
    if (outcome instanceof Error) expect(outcome.message).toMatch(/not found/i);
    else expect(outcome).toMatchObject({ status: 404 });
  });
  it("refuses a deleted row owner even when it resolves to a visible merge target", async () => {
    expect((await db.from("entities").update({ merged_to_entity_id: child }).eq("id", parent)).error).toBeNull();
    try {
      expect((await get(`/entities/${parent}/observations`)).status).toBe(404);
      expect((await get(`/entities/${parent}/relationships`)).status).toBe(404);
      await expect(tool("list_observations", { entity_id: parent })).rejects.toThrow(/not found/i);
      await expect(tool("list_relationships", { entity_id: parent })).rejects.toThrow(/not found/i);
    } finally {
      expect((await db.from("entities").update({ merged_to_entity_id: null }).eq("id", parent)).error).toBeNull();
    }
  });
});
