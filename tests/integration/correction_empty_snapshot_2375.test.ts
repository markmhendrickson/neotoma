import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../../src/db.js";
import { NeotomaServer } from "../../src/server.js";
import { createCorrection } from "../../src/services/correction.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { schemaRegistry } from "../../src/services/schema_registry.js";
import { recomputeSnapshot } from "../../src/services/snapshot_computation.js";
import { cleanupEntityType, cleanupTestSchema } from "../helpers/cleanup_helpers.js";

const TYPE = "test_correction_empty_snapshot_2375";
const USER_ID = LOCAL_DEV_USER_ID;
const OTHER_USER_ID = "00000000-0000-0000-0000-000000002376";

type TextResult = { content: Array<{ text: string }> };
type TestServer = NeotomaServer & {
  authenticatedUserId: string;
  store: (args: Record<string, unknown>) => Promise<TextResult>;
  correct: (args: Record<string, unknown>) => Promise<TextResult>;
};

function parse(result: TextResult): Record<string, any> {
  return JSON.parse(result.content[0].text);
}

describe("correction keeps a rendered page's current view (#2375)", () => {
  let server: TestServer;
  let sequence = 0;

  async function seed(): Promise<string> {
    sequence += 1;
    const stored = parse(
      await server.store({
        user_id: USER_ID,
        idempotency_key: `page-2375-store-${process.pid}-${sequence}`,
        commit: true,
        entities: [
          {
            entity_type: TYPE,
            title: `Synthetic page ${process.pid}-${sequence}`,
            body: "Original body",
            status: "draft",
          },
        ],
      })
    );
    const id = stored.entities?.[0]?.entity_id;
    expect(typeof id).toBe("string");
    return id;
  }

  async function correct(id: string, field: string, value: string): Promise<Record<string, any>> {
    sequence += 1;
    return parse(
      await server.correct({
        user_id: USER_ID,
        entity_id: id,
        entity_type: TYPE,
        field,
        value,
        idempotency_key: `page-2375-correct-${process.pid}-${sequence}`,
      })
    );
  }

  async function current(id: string) {
    const { data, error } = await db
      .from("entity_snapshots")
      .select("snapshot, observation_count")
      .eq("entity_id", id)
      .eq("user_id", USER_ID)
      .single();
    expect(error).toBeNull();
    return data as { snapshot: Record<string, unknown>; observation_count: number };
  }

  beforeAll(async () => {
    await cleanupEntityType(TYPE, USER_ID);
    await cleanupTestSchema(TYPE, USER_ID);
    server = new NeotomaServer() as TestServer;
    server.authenticatedUserId = USER_ID;
    await schemaRegistry.register({
      entity_type: TYPE,
      schema_version: "1.0",
      schema_definition: {
        fields: {
          title: { type: "string", required: true },
          body: { type: "string", required: false },
          status: { type: "string", required: false },
        },
        canonical_name_fields: ["title"],
      },
      reducer_config: {
        merge_policies: {
          title: { strategy: "last_write" },
          body: { strategy: "last_write" },
          status: { strategy: "last_write" },
        },
      },
      user_id: USER_ID,
      user_specific: true,
      activate: true,
      force: true,
    });
  });

  afterAll(async () => {
    await cleanupEntityType(TYPE, USER_ID);
    await cleanupTestSchema(TYPE, USER_ID);
  });

  it("persists a body correction over a prior observation from another source", async () => {
    const id = await seed();
    const before = await current(id);
    expect(before.observation_count).toBeGreaterThan(0);
    const { data: original } = await db
      .from("observations")
      .select("observation_source")
      .eq("entity_id", id)
      .limit(1)
      .single();
    const result = await correct(id, "body", "Corrected body");
    expect(typeof result.observation_id).toBe("string");
    const { data: correction } = await db
      .from("observations")
      .select("observation_source")
      .eq("id", result.observation_id)
      .single();
    expect(correction?.observation_source).not.toBe(original?.observation_source);
    const after = await current(id);
    expect(after.snapshot.body).toBe("Corrected body");
    expect(after.snapshot.title).toBe(before.snapshot.title);
    expect(after.observation_count).toBe(before.observation_count + 1);
  });

  it("keeps a previously computed snapshot populated after correction", async () => {
    const id = await seed();
    await recomputeSnapshot(id, USER_ID);
    const result = await correct(id, "status", "published");
    expect(typeof result.observation_id).toBe("string");
    const after = await current(id);
    expect(after.snapshot.body).toBe("Original body");
    expect(after.snapshot.status).toBe("published");
    expect(after.observation_count).toBeGreaterThan(0);
  });

  it("refuses a correction claimed by another owner without changing observations", async () => {
    const id = await seed();
    const { data: before } = await db
      .from("observations")
      .select("id")
      .eq("entity_id", id)
      .order("id");
    await expect(
      createCorrection({
        entity_id: id,
        entity_type: TYPE,
        field: "body",
        value: "Wrong owner",
        schema_version: "1.0",
        user_id: OTHER_USER_ID,
        idempotency_key: `page-2375-wrong-owner-${process.pid}-${++sequence}`,
      })
    ).rejects.toThrow();
    const { data: after } = await db
      .from("observations")
      .select("id")
      .eq("entity_id", id)
      .order("id");
    expect(after).toEqual(before);
    expect((await current(id)).snapshot.body).toBe("Original body");
  });

  it("keeps a correction when source priority ties a prior observation", async () => {
    const id = await seed();
    const priorId = `obs_page_2375_tie_${process.pid}_${++sequence}`;
    const { error } = await db.from("observations").insert({
      id: priorId,
      entity_id: id,
      entity_type: TYPE,
      schema_version: "1.0",
      source_id: null,
      interpretation_id: null,
      observed_at: "2020-01-01T00:00:00.000Z",
      specificity_score: 1,
      source_priority: 1000,
      observation_source: "human",
      fields: { body: "Earlier body" },
      user_id: USER_ID,
    });
    expect(error).toBeNull();
    await recomputeSnapshot(id, USER_ID);
    const result = await correct(id, "body", "Tied priority correction");
    expect(typeof result.observation_id).toBe("string");
    const after = await current(id);
    expect(after.snapshot.body).toBe("Tied priority correction");
    expect(after.observation_count).toBeGreaterThan(0);
  });
});
