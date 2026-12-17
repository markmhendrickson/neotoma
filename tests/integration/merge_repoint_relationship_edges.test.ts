/**
 * Regression test for #1507: merge_entities leaves inbound relationship
 * edges dangling on the merged-away entity.
 *
 * Verifies that after merging entity B into entity A:
 *   (a) survivor A inherits all relationship edges from B
 *   (b) tombstone B has zero live relationship_observations rows
 *   (c) duplicate relationship_keys are collapsed (no duplicates on A)
 *   (d) self-loops produced by the repoint are dropped
 *
 * Also contains a round-trip integration suite for mergeEntities() that
 * exercises the full service (including the atomic DB transaction) against
 * a live SQLite database:
 *   (a) survivor inherits union of edges
 *   (b) tombstone has zero live edges
 *   (c) dedup collapse
 *   (d) self-loop drop
 *   (e) entity marked as merged (merged_to_entity_id set)
 *   (f) relationships_repointed returned in MergeResult
 *
 * These tests require a live SQLite database and run in CI via
 * `npm run test:integration`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { db } from "../../src/db.js";
import { repointRelationshipObservations } from "../../src/services/observation_storage.js";
import { createRelationshipObservations } from "../../src/services/interpretation.js";
import {
  mergeEntities,
  MergeNotReversibleError,
  reverseEntityMerge,
} from "../../src/services/entity_merge.js";
import { getDb } from "../../src/repositories/db/connection.js";
import type { DbConnection } from "../../src/repositories/db/driver.js";

const TEST_USER = "test-merge-repoint-1507";

async function cleanupUser() {
  await db.from("relationship_observations").delete().eq("user_id", TEST_USER);
  await db.from("relationship_snapshots").delete().eq("user_id", TEST_USER);
}

describe("merge_entities — repointRelationshipObservations (#1507)", () => {
  beforeEach(async () => {
    await cleanupUser();
  });

  afterEach(async () => {
    await cleanupUser();
  });

  it("(a) survivor inherits B's edges after repoint", async () => {
    const entityA = "ent_merge_A_1507";
    const entityB = "ent_merge_B_1507";
    const entityC = "ent_merge_C_1507";

    // B → C (outgoing from B)
    await createRelationshipObservations(
      [
        {
          relationship_type: "PART_OF",
          source_entity_id: entityB,
          target_entity_id: entityC,
          metadata: { note: "B→C" },
        },
      ],
      "src_1507_a",
      null,
      TEST_USER,
      50
    );

    // C → B (incoming to B)
    await createRelationshipObservations(
      [
        {
          relationship_type: "REFERS_TO",
          source_entity_id: entityC,
          target_entity_id: entityB,
          metadata: { note: "C→B" },
        },
      ],
      "src_1507_b",
      null,
      TEST_USER,
      50
    );

    // Simulate merging B into A
    const repointed = await repointRelationshipObservations(entityB, entityA, TEST_USER);

    // Survivor A should now own 2 edges
    const { data: survivorEdges } = await db
      .from("relationship_observations")
      .select("relationship_key, source_entity_id, target_entity_id")
      .eq("user_id", TEST_USER)
      .or(`source_entity_id.eq.${entityA},target_entity_id.eq.${entityA}`);

    const keys = (survivorEdges ?? []).map((r) => r.relationship_key);
    expect(keys).toContain(`PART_OF:${entityA}:${entityC}`);
    expect(keys).toContain(`REFERS_TO:${entityC}:${entityA}`);
    expect(repointed).toBe(2);
  });

  it("(b) tombstone B has zero live relationship_observations after repoint", async () => {
    const entityA = "ent_merge_A2_1507";
    const entityB = "ent_merge_B2_1507";
    const entityD = "ent_merge_D2_1507";

    await createRelationshipObservations(
      [
        {
          relationship_type: "DEPENDS_ON",
          source_entity_id: entityB,
          target_entity_id: entityD,
          metadata: {},
        },
      ],
      "src_1507_c",
      null,
      TEST_USER,
      50
    );

    await repointRelationshipObservations(entityB, entityA, TEST_USER);

    const { data: danglingEdges } = await db
      .from("relationship_observations")
      .select("id")
      .eq("user_id", TEST_USER)
      .or(`source_entity_id.eq.${entityB},target_entity_id.eq.${entityB}`);

    expect(danglingEdges ?? []).toHaveLength(0);
  });

  it("(c) duplicate relationship_keys are collapsed — no duplicate on survivor", async () => {
    const entityA = "ent_merge_A3_1507";
    const entityB = "ent_merge_B3_1507";
    const entityE = "ent_merge_E3_1507";

    // A already has A→E
    await createRelationshipObservations(
      [
        {
          relationship_type: "PART_OF",
          source_entity_id: entityA,
          target_entity_id: entityE,
          metadata: { note: "A→E existing" },
        },
      ],
      "src_1507_d",
      null,
      TEST_USER,
      50
    );

    // B also has B→E (same semantic edge, will collide after repoint)
    await createRelationshipObservations(
      [
        {
          relationship_type: "PART_OF",
          source_entity_id: entityB,
          target_entity_id: entityE,
          metadata: { note: "B→E duplicate" },
        },
      ],
      "src_1507_e",
      null,
      TEST_USER,
      50
    );

    await repointRelationshipObservations(entityB, entityA, TEST_USER);

    // There should be exactly one PART_OF:A:E row, not two
    const { data: edges } = await db
      .from("relationship_observations")
      .select("id, relationship_key")
      .eq("user_id", TEST_USER)
      .eq("relationship_key", `PART_OF:${entityA}:${entityE}`);

    expect((edges ?? []).length).toBe(1);
  });

  it("(d) self-loops produced by the repoint are dropped", async () => {
    const entityA = "ent_merge_A4_1507";
    const entityB = "ent_merge_B4_1507";

    // A→B exists; after merging B into A, source and target both become A → self-loop
    await createRelationshipObservations(
      [
        {
          relationship_type: "related_to",
          source_entity_id: entityA,
          target_entity_id: entityB,
          metadata: {},
        },
      ],
      "src_1507_f",
      null,
      TEST_USER,
      50
    );

    // Also B→A (the reverse); should also become a self-loop after repoint
    await createRelationshipObservations(
      [
        {
          relationship_type: "related_to",
          source_entity_id: entityB,
          target_entity_id: entityA,
          metadata: {},
        },
      ],
      "src_1507_g",
      null,
      TEST_USER,
      50
    );

    const repointed = await repointRelationshipObservations(entityB, entityA, TEST_USER);

    // Both rows produce self-loops (A→A), so repointed should be 0
    expect(repointed).toBe(0);

    // No related_to self-loop rows should exist
    const { data: selfLoops } = await db
      .from("relationship_observations")
      .select("id")
      .eq("user_id", TEST_USER)
      .eq("source_entity_id", entityA)
      .eq("target_entity_id", entityA);

    expect((selfLoops ?? []).length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Round-trip integration suite for mergeEntities() (#1507 blocker fix)
// ---------------------------------------------------------------------------

const E2E_USER = "test-merge-e2e-1507";

/** Minimal entity row required for mergeEntities() validation reads. */
async function seedEntity(id: string, entityType = "test_entity"): Promise<void> {
  await db.from("entities").insert({
    id,
    user_id: E2E_USER,
    entity_type: entityType,
    canonical_name: id,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
}

async function cleanupE2eUser(): Promise<void> {
  await db.from("relationship_observations").delete().eq("user_id", E2E_USER);
  await db.from("relationship_snapshots").delete().eq("user_id", E2E_USER);
  await db.from("entity_merges").delete().eq("user_id", E2E_USER);
  await db.from("entity_snapshots").delete().eq("user_id", E2E_USER);
  await db.from("observations").delete().eq("user_id", E2E_USER);
  await db.from("entities").delete().eq("user_id", E2E_USER);
}

describe("mergeEntities() — round-trip integration (#1507 transaction wrap)", () => {
  beforeEach(async () => {
    await cleanupE2eUser();
  });

  afterEach(async () => {
    await cleanupE2eUser();
  });

  it("reverses observation ownership and reconstructs affected snapshots", async () => {
    const [survivor, source, third] = ["ent_reverse_A", "ent_reverse_B", "ent_reverse_C"];
    for (const id of [survivor, source, third]) await seedEntity(id);
    for (const [entityId, suffix] of [[survivor, "a"], [source, "b"]] as const) {
      for (let index = 0; index < 3; index++) {
        const { error } = await db.from("observations").insert({
          id: `obs_reverse_${suffix}_${index}`,
          entity_id: entityId,
          entity_type: "test_entity",
          schema_version: "1",
          observed_at: `2026-01-0${index + 1}T00:00:00.000Z`,
          fields: { value: `${suffix}${index}` },
          user_id: E2E_USER,
        });
        expect(error).toBeNull();
      }
    }
    await createRelationshipObservations(
      [
        {
          relationship_type: "REFERS_TO",
          source_entity_id: survivor,
          target_entity_id: third,
          metadata: { side: "a" },
        },
        {
          relationship_type: "REFERS_TO",
          source_entity_id: source,
          target_entity_id: third,
          metadata: { side: "b" },
        },
        {
          relationship_type: "related_to",
          source_entity_id: survivor,
          target_entity_id: source,
          metadata: { side: "loop" },
        },
      ],
      "src_reverse",
      null,
      E2E_USER,
      50
    );

    const readState = async () => {
      const by = (key: string) => (a: Record<string, unknown>, b: Record<string, unknown>) =>
        String(a[key]).localeCompare(String(b[key]));
      return {
        entities: (
          await db.from("entities").select("id, merged_to_entity_id, merged_at").eq("user_id", E2E_USER)
        ).data?.sort(by("id")),
        observations: (await db.from("observations").select("id, entity_id").eq("user_id", E2E_USER))
          .data?.sort(by("id")),
        relationships: (await db.from("relationship_observations").select("*").eq("user_id", E2E_USER))
          .data?.sort(by("id")),
        entitySnapshots: (await db.from("entity_snapshots").select("*").eq("user_id", E2E_USER))
          .data?.sort(by("entity_id")),
        relationshipSnapshots: (
          await db.from("relationship_snapshots").select("*").eq("user_id", E2E_USER)
        ).data?.sort(by("relationship_key")),
      };
    };
    const before = await readState();
    expect(before.entitySnapshots).toHaveLength(2);
    expect(before.relationshipSnapshots?.length).toBeGreaterThan(0);
    const merged = await mergeEntities({
      fromEntityId: source,
      toEntityId: survivor,
      userId: E2E_USER,
      mergedBy: "test",
    });
    await reverseEntityMerge({ mergeId: merged.merge_id, userId: E2E_USER });
    const after = await readState();
    expect(after.entities).toEqual(before.entities);
    expect(after.observations).toEqual(before.observations);
    expect(after.relationships).toEqual(before.relationships);
    const stableSnapshot = (rows: Record<string, unknown>[] | undefined) =>
      rows?.map(({ computed_at: _computedAt, ...rest }) => rest);
    expect(stableSnapshot(after.entitySnapshots)).toEqual(stableSnapshot(before.entitySnapshots));
    expect(stableSnapshot(after.relationshipSnapshots)).toEqual(
      stableSnapshot(before.relationshipSnapshots)
    );
  });

  it("(a+b+f) survivor inherits edges, tombstone has zero edges, relationships_repointed returned", async () => {
    const entityA = "ent_e2e_A_1507";
    const entityB = "ent_e2e_B_1507";
    const entityC = "ent_e2e_C_1507";

    await seedEntity(entityA);
    await seedEntity(entityB);
    await seedEntity(entityC);

    // B → C and C → B
    await createRelationshipObservations(
      [
        {
          relationship_type: "PART_OF",
          source_entity_id: entityB,
          target_entity_id: entityC,
          metadata: { note: "e2e B→C" },
        },
        {
          relationship_type: "REFERS_TO",
          source_entity_id: entityC,
          target_entity_id: entityB,
          metadata: { note: "e2e C→B" },
        },
      ],
      "src_e2e_1507_ab",
      null,
      E2E_USER,
      50
    );

    const result = await mergeEntities({
      fromEntityId: entityB,
      toEntityId: entityA,
      userId: E2E_USER,
      mergeReason: "e2e test",
      mergedBy: "test",
    });

    // (f) relationships_repointed is a number and reflects 2 repointed edges
    expect(typeof result.relationships_repointed).toBe("number");
    expect(result.relationships_repointed).toBe(2);

    // (a) survivor A now owns those edges
    const { data: survivorEdges } = await db
      .from("relationship_observations")
      .select("relationship_key, source_entity_id, target_entity_id")
      .eq("user_id", E2E_USER)
      .or(`source_entity_id.eq.${entityA},target_entity_id.eq.${entityA}`);

    const keys = (survivorEdges ?? []).map((r: { relationship_key: string }) => r.relationship_key);
    expect(keys).toContain(`PART_OF:${entityA}:${entityC}`);
    expect(keys).toContain(`REFERS_TO:${entityC}:${entityA}`);

    // (b) tombstone B has zero live edges
    const { data: danglingEdges } = await db
      .from("relationship_observations")
      .select("id")
      .eq("user_id", E2E_USER)
      .or(`source_entity_id.eq.${entityB},target_entity_id.eq.${entityB}`);

    expect(danglingEdges ?? []).toHaveLength(0);
  });

  it("(c) duplicate edges on B that duplicate A's existing edges are collapsed", async () => {
    const entityA = "ent_e2e_A2_1507";
    const entityB = "ent_e2e_B2_1507";
    const entityE = "ent_e2e_E2_1507";

    await seedEntity(entityA);
    await seedEntity(entityB);
    await seedEntity(entityE);

    // A already has A → E
    await createRelationshipObservations(
      [
        {
          relationship_type: "PART_OF",
          source_entity_id: entityA,
          target_entity_id: entityE,
          metadata: { note: "A→E existing" },
        },
      ],
      "src_e2e_1507_c1",
      null,
      E2E_USER,
      50
    );

    // B also has B → E (will collide after merge)
    await createRelationshipObservations(
      [
        {
          relationship_type: "PART_OF",
          source_entity_id: entityB,
          target_entity_id: entityE,
          metadata: { note: "B→E dup" },
        },
      ],
      "src_e2e_1507_c2",
      null,
      E2E_USER,
      50
    );

    await mergeEntities({
      fromEntityId: entityB,
      toEntityId: entityA,
      userId: E2E_USER,
      mergeReason: "dedup test",
      mergedBy: "test",
    });

    // Exactly one PART_OF:A:E row should exist
    const { data: edges } = await db
      .from("relationship_observations")
      .select("id, relationship_key")
      .eq("user_id", E2E_USER)
      .eq("relationship_key", `PART_OF:${entityA}:${entityE}`);

    expect((edges ?? []).length).toBe(1);
  });

  it("(d) self-loops produced by the repoint are dropped", async () => {
    const entityA = "ent_e2e_A3_1507";
    const entityB = "ent_e2e_B3_1507";

    await seedEntity(entityA);
    await seedEntity(entityB);

    // A → B (becomes A → A after merge)
    await createRelationshipObservations(
      [
        {
          relationship_type: "related_to",
          source_entity_id: entityA,
          target_entity_id: entityB,
          metadata: {},
        },
        {
          relationship_type: "related_to",
          source_entity_id: entityB,
          target_entity_id: entityA,
          metadata: {},
        },
      ],
      "src_e2e_1507_d",
      null,
      E2E_USER,
      50
    );

    const result = await mergeEntities({
      fromEntityId: entityB,
      toEntityId: entityA,
      userId: E2E_USER,
      mergeReason: "self-loop test",
      mergedBy: "test",
    });

    // Both become self-loops → repointed should be 0
    expect(result.relationships_repointed).toBe(0);

    // No self-loop rows remain
    const { data: selfLoops } = await db
      .from("relationship_observations")
      .select("id")
      .eq("user_id", E2E_USER)
      .eq("source_entity_id", entityA)
      .eq("target_entity_id", entityA);

    expect((selfLoops ?? []).length).toBe(0);
  });

  it("(e) source entity is marked merged (merged_to_entity_id set)", async () => {
    const entityA = "ent_e2e_A4_1507";
    const entityB = "ent_e2e_B4_1507";

    await seedEntity(entityA);
    await seedEntity(entityB);

    const result = await mergeEntities({
      fromEntityId: entityB,
      toEntityId: entityA,
      userId: E2E_USER,
      mergeReason: "merged-mark test",
      mergedBy: "test",
    });

    // merged_at is returned in result
    expect(result.merged_at).toBeDefined();
    expect(typeof result.merged_at).toBe("string");

    // Entity B should now have merged_to_entity_id = entityA
    const { data: tombstone } = await db
      .from("entities")
      .select("id, merged_to_entity_id")
      .eq("id", entityB)
      .eq("user_id", E2E_USER)
      .single();

    expect(tombstone).toBeDefined();
    expect((tombstone as { merged_to_entity_id: string }).merged_to_entity_id).toBe(entityA);
  });

  // Async-transaction rollback (PR #1944, QA blocker). The merge sequence was
  // rewritten from a synchronous better-sqlite3 db.transaction(fn)() to an async
  // db.transaction(async (tx) => …). This asserts atomicity is preserved under
  // the async contract: a failure late in the sequence (after the observation
  // rewrite, relationship repoint, and snapshot deletes have run) rolls the
  // WHOLE thing back — the source entity stays alive and its edges intact,
  // rather than leaving a half-merged, orphaned-edge state.
  it("(rollback) a mid-transaction failure leaves the source entity and edges untouched", async () => {
    const entityA = "ent_e2e_rollback_A";
    const entityB = "ent_e2e_rollback_B";
    const entityC = "ent_e2e_rollback_C";

    await seedEntity(entityA);
    await seedEntity(entityB);
    await seedEntity(entityC);

    // B → C so the transaction does real repoint work before the injected fault.
    await createRelationshipObservations(
      [
        {
          relationship_type: "PART_OF",
          source_entity_id: entityB,
          target_entity_id: entityC,
          metadata: { note: "rollback B→C" },
        },
      ],
      "src_e2e_rollback",
      null,
      E2E_USER,
      50
    );

    // Inject a fault at the entity_merges audit INSERT — step 8 of 9, so every
    // prior mutation in the transaction has already executed when it throws.
    const conn = await getDb();
    const realPrepare = conn.prepare.bind(conn);
    const spy = vi
      .spyOn(conn, "prepare")
      .mockImplementation((sql: string): ReturnType<DbConnection["prepare"]> => {
        if (sql.includes("INSERT INTO entity_merges")) {
          throw new Error("injected mid-merge fault");
        }
        return realPrepare(sql);
      });

    try {
      await expect(
        mergeEntities({
          fromEntityId: entityB,
          toEntityId: entityA,
          userId: E2E_USER,
          mergeReason: "rollback test",
          mergedBy: "test",
        })
      ).rejects.toThrow("injected mid-merge fault");
    } finally {
      spy.mockRestore();
    }

    // Source entity B must still be ALIVE (not marked merged) — the merged-mark
    // and audit rows are in the rolled-back transaction.
    const { data: source } = await db
      .from("entities")
      .select("id, merged_to_entity_id")
      .eq("id", entityB)
      .eq("user_id", E2E_USER)
      .single();
    expect((source as { merged_to_entity_id: string | null }).merged_to_entity_id).toBeNull();

    // No audit row landed.
    const { data: audits } = await db
      .from("entity_merges")
      .select("id")
      .eq("user_id", E2E_USER)
      .eq("from_entity_id", entityB);
    expect((audits ?? []).length).toBe(0);

    // B's edge is intact and was NOT repointed onto A (observation rewrite +
    // repoint both rolled back).
    const { data: bEdges } = await db
      .from("relationship_observations")
      .select("relationship_key")
      .eq("user_id", E2E_USER)
      .or(`source_entity_id.eq.${entityB},target_entity_id.eq.${entityB}`);
    expect((bEdges ?? []).map((r: { relationship_key: string }) => r.relationship_key)).toContain(
      `PART_OF:${entityB}:${entityC}`
    );

    const { data: aEdges } = await db
      .from("relationship_observations")
      .select("id")
      .eq("user_id", E2E_USER)
      .or(`source_entity_id.eq.${entityA},target_entity_id.eq.${entityA}`);
    expect((aEdges ?? []).length).toBe(0);
  });
});

describe("reverseEntityMerge() refusal and rollback", () => {
  beforeEach(cleanupE2eUser);
  afterEach(cleanupE2eUser);

  const survivor = "ent_reverse_guard_survivor";
  const source = "ent_reverse_guard_source";
  const third = "ent_reverse_guard_third";

  async function fixture() {
    for (const id of [survivor, source, third]) await seedEntity(id);
    const { error } = await db.from("observations").insert({
      id: "obs_reverse_guard_source",
      entity_id: source,
      entity_type: "test_entity",
      schema_version: "1",
      observed_at: "2026-01-01T00:00:00.000Z",
      fields: { value: "source" },
      user_id: E2E_USER,
    });
    expect(error).toBeNull();
    const relationshipsCreated = await createRelationshipObservations(
      [
        { relationship_type: "REFERS_TO", source_entity_id: source, target_entity_id: third, metadata: { value: "source" } },
        { relationship_type: "related_to", source_entity_id: source, target_entity_id: survivor, metadata: { value: "deleted" } },
      ],
      "src_reverse_guard",
      null,
      E2E_USER,
      50
    );
    expect(relationshipsCreated).toBe(2);
    const merged = await mergeEntities({ fromEntityId: source, toEntityId: survivor, userId: E2E_USER, mergedBy: "test" });
    expect(merged.relationships_repointed).toBe(1);
    return merged;
  }

  async function state() {
    const conn = await getDb();
    const tables = ["entities", "observations", "relationship_observations", "entity_snapshots", "relationship_snapshots", "entity_merges"] as const;
    const result: Record<string, unknown[]> = {};
    for (const table of tables) {
      const rows = (await conn.prepare(`SELECT * FROM ${table} WHERE user_id = ?`).all(E2E_USER)) as Record<string, unknown>[];
      result[table] = rows.sort((a, b) => String(a.id ?? a.entity_id ?? a.relationship_key).localeCompare(String(b.id ?? b.entity_id ?? b.relationship_key)));
    }
    return result;
  }

  async function expectRefusedUnchanged(mergeId: string, userId = E2E_USER) {
    const before = await state();
    await expect(reverseEntityMerge({ mergeId, userId })).rejects.toBeInstanceOf(MergeNotReversibleError);
    expect(await state()).toEqual(before);
  }

  const malformedInverses: Array<[string, (inverse: any) => string | null]> = [
    ["NULL inverse_payload", () => null],
    ["invalid JSON", () => "{"],
    ["missing array", (inverse) => { delete inverse.observation_ids; return JSON.stringify(inverse); }],
    ["observation count mismatch", (inverse) => { inverse.observation_ids = []; return JSON.stringify(inverse); }],
    ["row with another user_id", (inverse) => { inverse.relationship_rows[0].user_id = "other-user"; return JSON.stringify(inverse); }],
    ["invalid entity_snapshots column", (inverse) => { inverse.entity_snapshots[0]["bad-column"] = "value"; return JSON.stringify(inverse); }],
  ];

  it.each(malformedInverses)("refuses %s without changing state", async (_name, corrupt) => {
    const merged = await fixture();
    const conn = await getDb();
    const row = (await conn.prepare("SELECT inverse_payload FROM entity_merges WHERE id = ?").get(merged.merge_id)) as { inverse_payload: string };
    await conn.prepare("UPDATE entity_merges SET inverse_payload = ? WHERE id = ?").run(corrupt(JSON.parse(row.inverse_payload)), merged.merge_id);
    await expectRefusedUnchanged(merged.merge_id);
  });

  it("refuses a second reversal", async () => {
    const merged = await fixture();
    await reverseEntityMerge({ mergeId: merged.merge_id, userId: E2E_USER });
    await expectRefusedUnchanged(merged.merge_id);
  });

  it("refuses an unknown merge_id", async () => {
    await fixture();
    await expectRefusedUnchanged("unknown-merge-id");
  });

  it("refuses reversal under another user_id", async () => {
    const merged = await fixture();
    await expectRefusedUnchanged(merged.merge_id, "other-user");
  });

  it("refuses a survivor merged later until the later merge is reversed", async () => {
    const first = await fixture();
    const later = await mergeEntities({ fromEntityId: survivor, toEntityId: third, userId: E2E_USER, mergedBy: "test" });
    await expectRefusedUnchanged(first.merge_id);
    await reverseEntityMerge({ mergeId: later.merge_id, userId: E2E_USER });
    await reverseEntityMerge({ mergeId: first.merge_id, userId: E2E_USER });
  });

  it("refuses an observation moved off the survivor", async () => {
    const merged = await fixture();
    const conn = await getDb();
    await conn.prepare("UPDATE observations SET entity_id = ? WHERE id = ? AND user_id = ?").run(third, "obs_reverse_guard_source", E2E_USER);
    await expectRefusedUnchanged(merged.merge_id);
  });

  it("refuses an edited repointed relationship without partial restoration", async () => {
    const merged = await fixture();
    const conn = await getDb();
    await conn.prepare("UPDATE relationship_observations SET metadata = ? WHERE source_entity_id = ? AND user_id = ?").run('{"value":"edited"}', survivor, E2E_USER);
    await expectRefusedUnchanged(merged.merge_id);
  });

  it("reports a row restore conflict as MergeNotReversibleError", async () => {
    const merged = await fixture();
    const conn = await getDb();
    const inverseRow = (await conn.prepare("SELECT inverse_payload FROM entity_merges WHERE id = ?").get(merged.merge_id)) as { inverse_payload: string };
    const inverse = JSON.parse(inverseRow.inverse_payload);
    const original = inverse.relationship_rows.find((row: Record<string, unknown>) => row.id === inverse.deleted_ids[0]) as Record<string, unknown>;
    const conflicting = { ...original, user_id: "other-user" };
    const columns = Object.keys(conflicting);
    await conn.prepare(`INSERT INTO relationship_observations (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((column) => conflicting[column]));
    try {
      await expectRefusedUnchanged(merged.merge_id);
    } finally {
      await conn.prepare("DELETE FROM relationship_observations WHERE id = ? AND user_id = ?").run(original.id, "other-user");
    }
  });

  it("rolls back a fault inside reversal, leaving the source tombstoned and reversed_at NULL", async () => {
    const merged = await fixture();
    const before = await state();
    const conn = await getDb();
    const realPrepare = conn.prepare.bind(conn);
    const spy = vi.spyOn(conn, "prepare").mockImplementation((sql: string): ReturnType<DbConnection["prepare"]> => {
      if (sql.includes("UPDATE entity_merges SET reversed_at")) throw new Error("injected reversal fault");
      return realPrepare(sql);
    });
    try {
      await expect(reverseEntityMerge({ mergeId: merged.merge_id, userId: E2E_USER })).rejects.toThrow("injected reversal fault");
    } finally {
      spy.mockRestore();
    }
    expect(await state()).toEqual(before);
    const { data: audit } = await db.from("entity_merges").select("reversed_at").eq("id", merged.merge_id).single();
    const { data: tombstone } = await db.from("entities").select("merged_to_entity_id").eq("id", source).single();
    expect(audit?.reversed_at).toBeNull();
    expect(tombstone?.merged_to_entity_id).toBe(survivor);
  });

  it("keeps later survivor observations while recomputing both entity and relationship snapshots", async () => {
    const merged = await fixture();
    const { error } = await db.from("observations").insert({
      id: "obs_reverse_guard_later",
      entity_id: survivor,
      entity_type: "test_entity",
      schema_version: "1",
      observed_at: "2026-01-02T00:00:00.000Z",
      fields: { value: "later" },
      user_id: E2E_USER,
    });
    expect(error).toBeNull();
    const relationshipsCreated = await createRelationshipObservations(
      [{ relationship_type: "REFERS_TO", source_entity_id: survivor, target_entity_id: third, metadata: { value: "later" } }],
      "src_reverse_guard_later",
      null,
      E2E_USER,
      50
    );
    expect(relationshipsCreated).toBe(1);

    await reverseEntityMerge({ mergeId: merged.merge_id, userId: E2E_USER });

    const { data: observations } = await db.from("observations").select("id, entity_id").eq("user_id", E2E_USER);
    expect(observations).toContainEqual({ id: "obs_reverse_guard_source", entity_id: source });
    expect(observations).toContainEqual({ id: "obs_reverse_guard_later", entity_id: survivor });

    for (const [entityId, expectedValue] of [[source, "source"], [survivor, "later"]] as const) {
      const { data: row } = await db.from("entity_snapshots").select("snapshot, observation_count").eq("entity_id", entityId).eq("user_id", E2E_USER).single();
      expect(row?.observation_count).toBe(1);
      expect(row?.snapshot).toMatchObject({ value: expectedValue });
    }
    for (const [entityId, expectedValue] of [[source, "source"], [survivor, "later"]] as const) {
      const key = `REFERS_TO:${entityId}:${third}`;
      const { data: row } = await db.from("relationship_snapshots").select("snapshot, observation_count").eq("relationship_key", key).eq("user_id", E2E_USER).single();
      expect(row?.observation_count).toBe(1);
      expect(row?.snapshot).toMatchObject({ value: expectedValue });
    }
  });
});
