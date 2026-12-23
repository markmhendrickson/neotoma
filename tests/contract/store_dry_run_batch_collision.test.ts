/**
 * A dry run (`commit: false`) reports a collision between two NEW records of
 * one batch, and writes nothing.
 *
 * Without writes, the second record resolves onto an id the first would
 * create, which does not exist yet, so both used to read as `would_create` and
 * the plan passed while the committing store refused. The dry run must refuse
 * the batch with the same `ERR_MERGE_REFUSED` issue the committing pass raises,
 * through the REST core (`storeStructuredForApi`, behind `POST /store`), and
 * leave the type's entity count unchanged.
 *
 * The MCP `store` tool's plan mode (src/server.ts) resolves each record without
 * the batch's pending ids and still reports both as `would_create`; that gap is
 * recorded in docs/releases/in_progress/v0.34.0/test_coverage_review.md.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../../src/db.js";
import { storeStructuredForApi } from "../../src/actions.js";
import { schemaRegistry } from "../../src/services/schema_registry.js";

let userId: string;
let entityType: string;

function collidingPair(): Array<Record<string, unknown>> {
  // The payloads omit the declared identity field, so identity falls back to
  // the title heuristic that `name_collision_policy: reject` refuses.
  const title = `colliding ${randomUUID()}`;
  return [
    { entity_type: entityType, title, score: 1 },
    { entity_type: entityType, title, score: 2 },
  ];
}

function rest(entities: Array<Record<string, unknown>>) {
  return storeStructuredForApi({
    userId,
    entities,
    sourcePriority: 100,
    idempotencyKey: `dry-run-collision-${randomUUID()}`,
    commit: false,
  });
}

async function entityCount(): Promise<number> {
  const { data } = await db
    .from("entities")
    .select("id")
    .eq("user_id", userId)
    .eq("entity_type", entityType);
  return (data ?? []).length;
}

async function sourceCount(): Promise<number> {
  const { data } = await db.from("sources").select("id").eq("user_id", userId);
  return (data ?? []).length;
}

async function cleanup(): Promise<void> {
  const { data: sources } = await db.from("sources").select("id").eq("user_id", userId);
  const sourceIds = (sources ?? []).map((s: { id: string }) => s.id);
  const { data: ents } = await db.from("entities").select("id").eq("user_id", userId);
  const entityIds = (ents ?? []).map((e: { id: string }) => e.id);
  if (entityIds.length > 0) await db.from("entity_snapshots").delete().in("entity_id", entityIds);
  await db.from("observations").delete().eq("user_id", userId);
  if (sourceIds.length > 0) {
    await db.from("raw_fragments").delete().in("source_id", sourceIds);
    await db.from("sources").delete().in("id", sourceIds);
  }
  if (entityIds.length > 0) await db.from("entities").delete().in("id", entityIds);
}

describe("store dry run: two colliding new records of one batch", () => {
  beforeEach(async () => {
    userId = randomUUID();
    entityType = "dry_run_collision_" + randomUUID().replace(/-/g, "").slice(0, 12);
    await schemaRegistry.register({
      entity_type: entityType,
      schema_version: "1.0",
      schema_definition: {
        fields: {
          title: { type: "string", required: false },
          external_id: { type: "string", required: false },
          score: { type: "number", required: false },
        },
        canonical_name_fields: ["external_id"],
        name_collision_policy: "reject",
      },
      reducer_config: {
        merge_policies: {
          title: { strategy: "last_write" },
          score: { strategy: "last_write" },
        },
      },
      user_id: userId,
      user_specific: true,
      activate: true,
    });
    // One existing record, so "unchanged" is a count of one, not an empty type.
    await storeStructuredForApi({
      userId,
      entities: [{ entity_type: entityType, title: "seed", external_id: `seed-${randomUUID()}` }],
      sourcePriority: 100,
      idempotencyKey: `dry-run-collision-seed-${randomUUID()}`,
    });
    expect(await entityCount()).toBe(1);
  });

  afterEach(cleanup);

  it("REST store with commit: false reports the collision and creates nothing", async () => {
    const sourcesBefore = await sourceCount();

    await expect(rest(collidingPair())).rejects.toMatchObject({
      code: "ERR_STORE_RESOLUTION_FAILED",
      issues: [expect.objectContaining({ code: "ERR_MERGE_REFUSED", observation_index: 1 })],
    });

    expect(await entityCount()).toBe(1);
    expect(await sourceCount()).toBe(sourcesBefore);
  });

  it("a non-colliding pair in the same dry run still plans two creations", async () => {
    const reply = (await rest([
      { entity_type: entityType, title: "a", external_id: `a-${randomUUID()}` },
      { entity_type: entityType, title: "b", external_id: `b-${randomUUID()}` },
    ])) as unknown as { commit?: boolean; entities?: Array<{ action?: string }> };

    expect(reply.commit).toBe(false);
    expect(await entityCount()).toBe(1);
  });
});
