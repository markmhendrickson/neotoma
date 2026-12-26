/**
 * A re-queue writer inserts a new queue row only when its lookup returned no
 * error and no row. A lookup carrying PGRST116 together with a read error is a
 * read error, not an absent row, so nothing is inserted.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const { db } = await import("../../src/db.js");
const { schemaRecommendationService } = await import("../../src/services/schema_recommendation.js");
const { queueSchemaLagRepair } = await import("../../src/services/schema_lag_repair.js");
const { classifyQueueLookup } = await import("../../src/services/auto_enhancement_queue_status.js");
const { logger } = await import("../../src/utils/logger.js");

const READ_ERROR = {
  data: null,
  error: { code: "PGRST116", message: "synthetic: connection reset while reading" },
};

/** Queue lookups resolve to `lookup`; inserts and updates are recorded, not run. */
function stubQueue(lookup: unknown) {
  const writes: string[] = [];
  vi.spyOn(db, "from").mockImplementation(((_table: string) => {
    const chain: any = {
      maybeSingle: () => Promise.resolve(lookup),
      insert: () => {
        writes.push("insert");
        return Promise.resolve({ error: null });
      },
      update: () => {
        writes.push("update");
        return chain;
      },
    };
    for (const m of ["select", "eq", "is", "in"]) chain[m] = () => chain;
    return chain;
  }) as any);
  return writes;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("requeue lookup", () => {
  it("classifies only an error-free null row as absent", () => {
    expect(classifyQueueLookup({ data: null, error: null })).toBe("absent");
    expect(classifyQueueLookup(READ_ERROR)).toBe("read_error");
    expect(classifyQueueLookup({ data: { id: "a" }, error: null })).toBe("found");
  });

  it("auto-enhancement re-queue refuses the insert on a PGRST116 read error", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const writes = stubQueue(READ_ERROR);

    await schemaRecommendationService.queueAutoEnhancementCheck({
      entity_type: "example",
      fragment_key: "synthetic_field",
    });

    expect(writes).toEqual([]);
    expect(
      vi
        .mocked(logger.error)
        .mock.calls.some((c) => String(c[0]).includes("outcome unknown, not queued"))
    ).toBe(true);
  });

  it("auto-enhancement re-queue still inserts on a genuine no-row result", async () => {
    const writes = stubQueue({ data: null, error: null });
    await schemaRecommendationService.queueAutoEnhancementCheck({
      entity_type: "example",
      fragment_key: "synthetic_field",
    });
    expect(writes).toEqual(["insert"]);
  });

  it("schema lag re-queue refuses the insert on a PGRST116 read error", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const writes = stubQueue(READ_ERROR);
    await queueSchemaLagRepair("example", null);
    expect(writes).toEqual([]);
  });
});
