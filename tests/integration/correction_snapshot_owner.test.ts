import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../src/db.js";
import { observationReducer } from "../../src/reducers/observation_reducer.js";
import { createCorrection } from "../../src/services/correction.js";
import { LEGACY_UNOWNED_USER_ID } from "../../src/services/entity_resolution.js";
import { recomputeSnapshot } from "../../src/services/snapshot_computation.js";
import { forgetSnapshotCertificates } from "../../src/services/snapshot_incremental.js";

const type = "contact";
const originalOwner = "correction-snapshot-original";
const writer = "correction-snapshot-writer";
const ids = [
  "ent_correction_owner_null",
  "ent_correction_owner_legacy",
  "ent_correction_recompute_null",
  "ent_correction_owner_normal",
  "ent_correction_missing",
  "ent_correction_owner_read_error",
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
