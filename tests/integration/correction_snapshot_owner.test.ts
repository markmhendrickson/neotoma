import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../../src/actions.js";
import { db } from "../../src/db.js";
import { observationReducer } from "../../src/reducers/observation_reducer.js";
import { createCorrection } from "../../src/services/correction.js";
import { LEGACY_UNOWNED_USER_ID } from "../../src/services/entity_resolution.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { schemaRegistry } from "../../src/services/schema_registry.js";
import { recomputeSnapshot } from "../../src/services/snapshot_computation.js";
import { forgetSnapshotCertificates } from "../../src/services/snapshot_incremental.js";
import { NeotomaServer } from "../../src/server.js";
import { cleanupTestSchema } from "../helpers/cleanup_helpers.js";

const type = "contact";
const originalOwner = "correction-snapshot-original";
const writer = "correction-snapshot-writer";
const transportType = "test_correction_snapshot_transport";
const transportOwner = LOCAL_DEV_USER_ID;
const apiBase = "http://127.0.0.1:18271";
const ids = [
  "ent_correction_owner_null",
  "ent_correction_owner_legacy",
  "ent_correction_recompute_null",
  "ent_correction_owner_normal",
  "ent_correction_missing",
  "ent_correction_owner_read_error",
  "ent_correction_batch_transport",
  "ent_correction_patch_http_transport",
  "ent_correction_patch_mcp_transport",
];

async function seed(id: string, owner: string | null, observationOwner = originalOwner) {
  expect(
    (await db.from("entities").insert({ id, entity_type: type, canonical_name: id, user_id: owner }))
      .error
  ).toBeNull();
  expect(
    (
      await db.from("observations").insert({
        id: `obs_${id}`,
        entity_id: id,
        entity_type: type,
        user_id: observationOwner,
        schema_version: "1.0",
        fields: { name: "Before" },
        source_priority: 10,
        observed_at: "2026-01-01T00:00:00.000Z",
      })
    ).error
  ).toBeNull();
  expect(await recomputeSnapshot(id, observationOwner)).not.toBeNull();
}

async function snapshot(id: string, owner: string) {
  const { data, error } = await db
    .from("entity_snapshots")
    .select("snapshot, user_id")
    .eq("entity_id", id)
    .eq("user_id", owner)
    .maybeSingle();
  expect(error).toBeNull();
  return data;
}

async function observationCount(id: string) {
  const { data, error } = await db.from("observations").select("id").eq("entity_id", id);
  expect(error).toBeNull();
  return data?.length ?? 0;
}

async function correct(id: string, userId: string, value: string | null) {
  return createCorrection({
    entity_id: id,
    entity_type: type,
    field: "name",
    value,
    schema_version: "1.0",
    user_id: userId,
  });
}

async function seedTransport(id: string) {
  expect(
    (
      await db
        .from("entities")
        .insert({ id, entity_type: transportType, canonical_name: id, user_id: transportOwner })
    ).error
  ).toBeNull();
  expect(
    (
      await db.from("observations").insert({
        id: `obs_${id}`,
        entity_id: id,
        entity_type: transportType,
        user_id: transportOwner,
        schema_version: "1.0",
        fields: { name: "Before", items: [{ item_id: "one", status: "before" }] },
        source_priority: 10,
        observed_at: "2026-01-01T00:00:00.000Z",
      })
    ).error
  ).toBeNull();
  expect(await recomputeSnapshot(id, transportOwner)).not.toBeNull();
}

function patchArgs(id: string) {
  return {
    entity_id: id,
    entity_type: transportType,
    field: "items",
    key_field: "item_id",
    key_value: "one",
    item: { status: "after" },
    idempotency_key: `snapshot-refusal-${id}`,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const id of ids) {
    await db.from("entity_snapshots").delete().eq("entity_id", id);
    await db.from("observations").delete().eq("entity_id", id);
    await db.from("entities").delete().eq("id", id);
  }
});

describe("correction snapshot ownership and rollback", () => {
  it("assigns the writer's ownership to successive corrections of a missing entity id", async () => {
    const id = "ent_correction_missing";
    await expect(correct(id, originalOwner, "First")).resolves.toMatchObject({
      snapshot: { name: "First" },
    });
    await expect(correct(id, originalOwner, "Second")).resolves.toMatchObject({
      snapshot: { name: "Second" },
    });
    expect(await snapshot(id, originalOwner)).toMatchObject({
      user_id: originalOwner,
      snapshot: { name: "Second" },
    });
    expect(await observationCount(id)).toBe(2);
  });

  it.each([
    ["ent_correction_owner_null", null],
    ["ent_correction_owner_legacy", LEGACY_UNOWNED_USER_ID],
  ] as const)(
    "preserves the original owner's snapshot when %s is corrected by another user",
    async (id, owner) => {
      await seed(id, owner);
      const before = await snapshot(id, originalOwner);
      expect(before).not.toBeNull();
      await expect(correct(id, writer, "After")).rejects.toMatchObject({
        code: "ERR_CORRECTION_SNAPSHOT_INCONSISTENT",
      });
      expect(await snapshot(id, originalOwner)).toEqual(before);
      expect(await observationCount(id)).toBe(1);
    }
  );

  it("rolls back a recompute that returns null, preserving the previous snapshot", async () => {
    const id = "ent_correction_recompute_null";
    await seed(id, originalOwner);
    const before = await snapshot(id, originalOwner);
    forgetSnapshotCertificates({ userId: originalOwner });
    vi.spyOn(observationReducer, "computeSnapshot").mockResolvedValue(null);
    await expect(correct(id, originalOwner, null)).rejects.toMatchObject({
      code: "ERR_CORRECTION_SNAPSHOT_INCONSISTENT",
    });
    expect(await snapshot(id, originalOwner)).toEqual(before);
    expect(await observationCount(id)).toBe(1);
  });

  it("still applies an ordinary correction by the owner", async () => {
    const id = "ent_correction_owner_normal";
    await seed(id, originalOwner);
    await expect(correct(id, originalOwner, "After")).resolves.toMatchObject({
      snapshot: { name: "After" },
    });
    expect(await snapshot(id, originalOwner)).toMatchObject({ user_id: originalOwner });
    expect(await observationCount(id)).toBe(2);
  });

  it("refuses an unreadable entity owner without writing an observation", async () => {
    const id = "ent_correction_owner_read_error";
    await seed(id, originalOwner);
    const from = db.from.bind(db);
    vi.spyOn(db, "from").mockImplementation(((table: string) => {
      if (table === "entities") {
        const query = from(table);
        return new Proxy(query, {
          get(target, key) {
            if (key === "select") {
              return (fields: string) => {
                if (fields === "user_id, entity_type")
                  return {
                    eq: () => ({ maybeSingle: async () => ({ data: null, error: new Error("owner read failed") }) }),
                  };
                return target.select(fields);
              };
            }
            return Reflect.get(target, key);
          },
        });
      }
      return from(table);
    }) as typeof db.from);
    await expect(correct(id, originalOwner, "After")).rejects.toThrow("owner read failed");
    expect(await observationCount(id)).toBe(1);
  });
});

describe("correction snapshot refusal across transport entry points", () => {
  let httpServer: ReturnType<typeof createServer>;
  let mcpServer: NeotomaServer;

  beforeAll(async () => {
    if (!(await schemaRegistry.loadActiveSchema(transportType))) {
      await schemaRegistry.register({
        entity_type: transportType,
        schema_version: "1.0",
        schema_definition: {
          fields: {
            name: { type: "string", required: false },
            items: { type: "array", required: false },
          },
          canonical_name_fields: ["name"],
        },
        reducer_config: {
          merge_policies: {
            name: { strategy: "last_write" },
            items: { strategy: "merge_array_by_key", key_field: "item_id" },
          },
        },
        activate: true,
      });
    }
    mcpServer = new NeotomaServer();
    (mcpServer as unknown as Record<string, unknown>).authenticatedUserId = transportOwner;
    httpServer = createServer(app);
    await new Promise<void>((resolve, reject) => {
      httpServer.listen(18271, "127.0.0.1", resolve);
      httpServer.once("error", reject);
    });
  });

  afterAll(async () => {
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
    await cleanupTestSchema(transportType, null);
  });

  it.each([
    ["REST batch_correct", "ent_correction_batch_transport"],
    ["REST patch_array_item", "ent_correction_patch_http_transport"],
    ["MCP patch_array_item", "ent_correction_patch_mcp_transport"],
  ] as const)("refuses a null recompute through %s without changing state", async (surface, id) => {
    await seedTransport(id);
    const before = await snapshot(id, transportOwner);
    expect(before?.snapshot).toMatchObject({
      name: "Before",
      items: [{ item_id: "one", status: "before" }],
    });
    const countBefore = await observationCount(id);
    forgetSnapshotCertificates({ userId: transportOwner });
    vi.spyOn(observationReducer, "computeSnapshot").mockResolvedValue(null);

    if (surface === "REST batch_correct") {
      const response = await fetch(`${apiBase}/entities/${id}/batch_correct`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ changes: [{ field: "name", value: "After" }] }),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error_code: "ERR_CORRECTION_SNAPSHOT_INCONSISTENT",
        details: { hint: expect.any(String) },
      });
    } else if (surface === "REST patch_array_item") {
      const response = await fetch(`${apiBase}/patch_array_item`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patchArgs(id)),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error_code: "ERR_CORRECTION_SNAPSHOT_INCONSISTENT",
        details: { hint: expect.any(String) },
      });
    } else {
      const server = mcpServer as unknown as {
        patchArrayItem: (args: Record<string, unknown>) => Promise<unknown>;
      };
      await expect(
        server.patchArrayItem({ ...patchArgs(id), user_id: transportOwner })
      ).rejects.toMatchObject({
        code: -32602,
        data: { code: "ERR_CORRECTION_SNAPSHOT_INCONSISTENT", hint: expect.any(String) },
      });
    }

    expect(await snapshot(id, transportOwner)).toEqual(before);
    expect(await observationCount(id)).toBe(countBefore);
  });
});
