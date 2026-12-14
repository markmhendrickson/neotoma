/**
 * A refused `/store` must leave no half-created entity row.
 *
 * The defect: the structured-store resolution pass inserted the `entities` row
 * for a NEW record before the refusal checks that follow it ran (write-time
 * constraint enforcement, sibling-payload resolution issues, the
 * conversation-message role guard). A refusal therefore answered 400 yet left
 * an entity row with no observation and no snapshot, and every later read of
 * that type reported its count as unverifiable (`count_population_unverified`).
 *
 * Red before the fix: after the refused store the type held 2 entity rows
 * (the valid seed plus the refused record's shell), and the coverage contract
 * reported `total.relation: "unknown"` with `count_population_unverified`.
 *
 * Two NEW records of one batch that resolve to the same entity are the second
 * shape: the dry run saw both as `would_create`, so it passed; the committing
 * pass inserted the first one's row and then refused the second (strict,
 * `create_new`, `name_collision_policy: reject`), stranding that row.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../../src/db.js";
import { storeStructuredForApi } from "../../src/actions.js";
import { schemaRegistry } from "../../src/services/schema_registry.js";
import { queryEntitiesWithCount } from "../../src/shared/action_handlers/entity_handlers.js";

let userId: string;
let entityType: string;

async function registerSchema(extra: Record<string, unknown> = {}): Promise<void> {
  await schemaRegistry.register({
    entity_type: entityType,
    schema_version: "1.0",
    schema_definition: {
      fields: {
        title: { type: "string", required: false },
        external_id: { type: "string", required: false },
        score: { type: "number", required: false, constraints: { min: 0, max: 10 } },
      },
      identity_opt_out: "heuristic_canonical_name",
      constraint_violation_policy: "reject",
      ...extra,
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
}

function store(entities: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  return storeStructuredForApi({
    userId,
    entities: entities.map((e) => ({ entity_type: entityType, ...e })),
    sourcePriority: 100,
    idempotencyKey: `refusal-no-row-${randomUUID()}`,
    ...extra,
  });
}

async function entityIdsOfType(type: string = entityType): Promise<string[]> {
  const { data } = await db
    .from("entities")
    .select("id")
    .eq("user_id", userId)
    .eq("entity_type", type);
  return (data ?? []).map((e: { id: string }) => e.id);
}

async function expectExactCount(expected: number): Promise<void> {
  const result = await queryEntitiesWithCount({ userId, entityType, limit: 100 });
  expect(result.read_contract.coverage.reasons).not.toContain("count_population_unverified");
  expect(result.read_contract.coverage.reasons).not.toContain("count_contradiction");
  expect(result.read_contract.coverage.total).toEqual({
    value: expected,
    relation: "exact",
    unit: "entities",
  });
}

async function cleanup(): Promise<void> {
  const { data: sources } = await db.from("sources").select("id").eq("user_id", userId);
  const sourceIds = (sources ?? []).map((s: { id: string }) => s.id);
  const { data: ents } = await db.from("entities").select("id").eq("user_id", userId);
  const entityIds = (ents ?? []).map((e: { id: string }) => e.id);
  if (entityIds.length > 0) {
    await db.from("entity_snapshots").delete().in("entity_id", entityIds);
  }
  await db.from("observations").delete().eq("user_id", userId);
  if (sourceIds.length > 0) {
    await db.from("raw_fragments").delete().in("source_id", sourceIds);
    await db.from("sources").delete().in("id", sourceIds);
  }
  if (entityIds.length > 0) {
    await db.from("entities").delete().in("id", entityIds);
  }
}

describe("store: a refused save of a new record leaves no entity row", () => {
  beforeEach(async () => {
    userId = randomUUID();
    entityType = "refusal_no_row_" + randomUUID().replace(/-/g, "").slice(0, 12);
    await registerSchema();
    await store([{ title: `seed ${randomUUID()}`, score: 5 }]);
    expect(await entityIdsOfType()).toHaveLength(1);
    await expectExactCount(1);
  });

  afterEach(cleanup);

  it("a constraint-violating new record is refused and no row is created", async () => {
    await expect(store([{ title: `refused ${randomUUID()}`, score: 99 }])).rejects.toMatchObject({
      code: "ERR_CONSTRAINT_VIOLATION",
    });

    expect(await entityIdsOfType()).toHaveLength(1);
    await expectExactCount(1);
  });

  it("a valid new record in a batch refused for a sibling's constraint violation creates no row", async () => {
    await expect(
      store([
        { title: `valid sibling ${randomUUID()}`, score: 3 },
        { title: `refused ${randomUUID()}`, score: -1 },
      ])
    ).rejects.toMatchObject({ code: "ERR_CONSTRAINT_VIOLATION" });

    expect(await entityIdsOfType()).toHaveLength(1);
    await expectExactCount(1);
  });

  it("a valid new record in a batch refused for a sibling's resolution failure creates no row", async () => {
    const existingTitle = `existing ${randomUUID()}`;
    await store([{ title: existingTitle, score: 1 }]);
    expect(await entityIdsOfType()).toHaveLength(2);

    await expect(
      store([
        { title: `valid sibling ${randomUUID()}`, score: 3 },
        // `create_new` on a record that resolves onto an existing row is refused.
        { title: existingTitle, score: 2, intent: "create_new" },
      ])
    ).rejects.toMatchObject({ code: "ERR_STORE_RESOLUTION_FAILED" });

    expect(await entityIdsOfType()).toHaveLength(2);
    await expectExactCount(2);
  });

  it('two colliding new records with intent: "create_new" are refused and no row is created', async () => {
    const title = `colliding ${randomUUID()}`;
    await expect(
      store([
        { title, score: 1 },
        { title, score: 2, intent: "create_new" },
      ])
    ).rejects.toMatchObject({ code: "ERR_STORE_RESOLUTION_FAILED" });

    expect(await entityIdsOfType()).toHaveLength(1);
    await expectExactCount(1);
  });

  it("two colliding new records with strict: true are refused and no row is created", async () => {
    const title = `colliding ${randomUUID()}`;
    await expect(
      store(
        [
          { title, score: 1 },
          { title, score: 2 },
        ],
        { strict: true }
      )
    ).rejects.toMatchObject({ code: "ERR_STORE_RESOLUTION_FAILED" });

    expect(await entityIdsOfType()).toHaveLength(1);
    await expectExactCount(1);
  });

  it("two colliding new records of a name_collision_policy: reject type are refused and no row is created", async () => {
    entityType = "refusal_no_row_reject_" + randomUUID().replace(/-/g, "").slice(0, 12);
    // A reject policy needs declared identity fields. The payloads omit the one
    // declared here, so identity falls back to the title heuristic the policy refuses.
    await registerSchema({
      name_collision_policy: "reject",
      identity_opt_out: undefined,
      canonical_name_fields: ["external_id"],
    });
    const title = `colliding ${randomUUID()}`;

    await expect(
      store([
        { title, score: 1 },
        { title, score: 2 },
      ])
    ).rejects.toMatchObject({
      code: "ERR_STORE_RESOLUTION_FAILED",
      issues: [expect.objectContaining({ code: "ERR_MERGE_REFUSED", observation_index: 1 })],
    });

    expect(await entityIdsOfType()).toHaveLength(0);
  });

  it("a replay of a refused colliding batch under the same key resumes and still creates no row", async () => {
    // The refused store leaves its keyed source marked as an unfinished write,
    // so the same-key replay takes the resume path (#2144).
    const title = `colliding ${randomUUID()}`;
    const entities = [
      { title, score: 1 },
      { title, score: 2, intent: "create_new" },
    ];
    const extra = { idempotencyKey: `refusal-no-row-resume-${randomUUID()}` };

    await expect(store(entities, extra)).rejects.toMatchObject({
      code: "ERR_STORE_RESOLUTION_FAILED",
    });
    expect(await entityIdsOfType()).toHaveLength(1);

    await expect(store(entities, extra)).rejects.toMatchObject({
      code: "ERR_STORE_RESOLUTION_FAILED",
    });
    expect(await entityIdsOfType()).toHaveLength(1);
    await expectExactCount(1);
  });

  it("a target_id record that takes the identity of a record the same batch would create is refused and no row is created", async () => {
    entityType = "refusal_no_row_target_" + randomUUID().replace(/-/g, "").slice(0, 12);
    await registerSchema({
      identity_opt_out: undefined,
      canonical_name_fields: ["external_id"],
    });
    await store([{ title: "seed", score: 5, external_id: `seed-${randomUUID()}` }]);
    const [targetId] = await entityIdsOfType();
    const externalId = `shared-${randomUUID()}`;

    await expect(
      store([
        { title: "first", score: 1, external_id: externalId },
        { title: "second", score: 2, external_id: externalId, target_id: targetId },
      ])
    ).rejects.toMatchObject({
      code: "ERR_STORE_RESOLUTION_FAILED",
      issues: [expect.objectContaining({ code: "ERR_MERGE_REFUSED", observation_index: 1 })],
    });

    expect(await entityIdsOfType()).toEqual([targetId]);
    await expectExactCount(1);
  });

  it("a user and an assistant message sharing a turn_key are refused and no message row is created", async () => {
    const turnKey = `conv-refusal-no-row-${randomUUID()}:1`;
    await expect(
      storeStructuredForApi({
        userId,
        entities: [
          {
            entity_type: "conversation_message",
            role: "user",
            sender_kind: "user",
            content: "user line",
            turn_key: turnKey,
          },
          {
            entity_type: "conversation_message",
            role: "assistant",
            sender_kind: "assistant",
            content: "assistant line",
            turn_key: turnKey,
          },
        ],
        sourcePriority: 100,
        idempotencyKey: `refusal-no-row-role-${randomUUID()}`,
      })
    ).rejects.toMatchObject({
      code: "ERR_STORE_RESOLUTION_FAILED",
      issues: [expect.objectContaining({ code: "ERR_CONVERSATION_MESSAGE_ROLE_CONFLICT" })],
    });

    expect(await entityIdsOfType("conversation_message")).toHaveLength(0);
  });
});
