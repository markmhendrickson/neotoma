/**
 * The text sent for an embedding leaves out an entity name that holds a value an
 * earlier version stored, even when the current snapshot no longer holds it.
 * Synthetic values only.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const EARLIER = "zqxearliervalue0a1b2c3d4";
const LABEL = "plainlabelforembedding";
const embedded: string[] = [];

vi.mock("../../src/db.js", () => ({ db: {} }));
vi.mock("../../src/repositories/db/connection.js", () => ({ getDb: () => ({}) }));
vi.mock("../../src/services/local_entity_embedding.js", () => ({
  isLocalSemanticSearchAvailable: async () => true,
  storeLocalEntityEmbedding: async () => {},
}));
vi.mock("../../src/embeddings.js", async () => {
  const actual =
    await vi.importActual<typeof import("../../src/embeddings.js")>("../../src/embeddings.js");
  return {
    ...actual,
    generateEmbedding: async (text: string) => {
      embedded.push(text);
      return null;
    },
  };
});

const stored = vi.hoisted(() => ({
  read: async (_entityId: string, _snapshot?: unknown): Promise<Set<string>> => new Set(),
}));
vi.mock("../../src/services/secret_names.js", () => ({
  storedWithheldValues: (entityId: string, snapshot?: unknown) => stored.read(entityId, snapshot),
}));

const { prepareEntitySnapshotWithEmbedding } =
  await import("../../src/services/entity_snapshot_embedding.js");

const row = (snapshot: Record<string, unknown>) => ({
  entity_id: "ent_0123456789abcdef01234567",
  entity_type: "test_record",
  schema_version: "1.0",
  snapshot,
  computed_at: new Date().toISOString(),
  observation_count: 1,
  last_observation_at: new Date().toISOString(),
  provenance: {},
  user_id: "00000000-0000-0000-0000-000000000000",
});

describe("embedding text and earlier stored values", () => {
  beforeEach(() => {
    embedded.length = 0;
    stored.read = async () => new Set();
  });

  it("keeps a plain name", async () => {
    await prepareEntitySnapshotWithEmbedding(row({ note: "plain" }), `${LABEL} name`);
    expect(embedded[0]).toContain(`${LABEL} name`);
  });

  it("leaves out a name holding a value the current snapshot no longer has", async () => {
    stored.read = async () => new Set([EARLIER]);
    await prepareEntitySnapshotWithEmbedding(row({ note: "plain" }), `${EARLIER} ${LABEL}`);
    expect(embedded).toHaveLength(1);
    expect(embedded[0]!.toLowerCase()).not.toContain(EARLIER);
    expect(embedded[0]).not.toContain(LABEL);
  });

  it("leaves the name out when the stored values cannot be read", async () => {
    stored.read = async () => {
      throw new Error("database is locked");
    };
    await prepareEntitySnapshotWithEmbedding(row({ note: "plain" }), `${LABEL} name`);
    expect(embedded).toHaveLength(1);
    expect(embedded[0]).not.toContain(LABEL);
  });
});
