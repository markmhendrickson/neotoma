/**
 * The processor's batch limit counts only rows that are ready to run. Failed
 * rows still in backoff are passed over while scanning, so they cannot fill
 * the batch and hide a later pending row. Rows with a status outside the
 * runnable set are never claimed. Runs against a real SQLite table through the
 * real query builder; only the work itself (eligibility) is mocked.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { AsyncSqliteDatabase } from "../../src/repositories/sqlite/sqlite_driver.js";
import type { DbDatabase } from "../../src/repositories/db/driver.js";

const state = vi.hoisted(() => ({ database: null as DbDatabase | null }));

vi.mock("../../src/repositories/db/connection.js", () => ({
  getDb: async () => state.database,
  clearDbCache: () => {},
}));

vi.mock("../../src/services/schema_recommendation.js", () => ({
  schemaRecommendationService: {
    checkAutoEnhancementEligibility: vi.fn(),
    autoEnhanceSchema: vi.fn(),
  },
}));

vi.mock("../../src/services/schema_registry.js", () => ({
  schemaRegistry: { updateSchemaIncremental: vi.fn() },
}));

const { processAutoEnhancementQueue } =
  await import("../../src/services/auto_enhancement_processor.js");
const { schemaRecommendationService } = await import("../../src/services/schema_recommendation.js");
const { logger } = await import("../../src/utils/logger.js");
const { db } = await import("../../src/db.js");

const eligibility = vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility);

let dir = "";

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "neotoma-aeq-backoff-"));
  state.database = new AsyncSqliteDatabase(path.join(dir, "queue.db"));
  await state.database
    .prepare(
      `CREATE TABLE auto_enhancement_queue (
        id TEXT PRIMARY KEY, entity_type TEXT, fragment_key TEXT, frequency_count INTEGER,
        confidence_score REAL, priority INTEGER, retry_count INTEGER DEFAULT 0,
        processed_at TEXT, last_retry_at TEXT, error_message TEXT, status TEXT,
        job_type TEXT, created_at TEXT, updated_at TEXT, user_id TEXT)`
    )
    .run();
});

afterAll(async () => {
  await state.database?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await state.database!.prepare("DELETE FROM auto_enhancement_queue").run();
  vi.spyOn(logger, "error").mockImplementation(() => {});
  eligibility.mockReset();
  eligibility.mockResolvedValue({ eligible: false, reasoning: "synthetic: not eligible" } as any);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Failed rows that sort first and whose backoff has not elapsed. */
async function seedDeferred(count: number) {
  const justNow = new Date().toISOString();
  for (let i = 0; i < count; i++) {
    await state
      .database!.prepare(
        "INSERT INTO auto_enhancement_queue (id, entity_type, fragment_key, priority, retry_count, status, last_retry_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        `deferred-${String(i).padStart(2, "0")}`,
        "example",
        `deferred_field_${i}`,
        1,
        1,
        "failed",
        justNow,
        "2026-01-01T00:00:00Z"
      );
  }
}

async function seedRow(id: string, status: string | null) {
  await state
    .database!.prepare(
      "INSERT INTO auto_enhancement_queue (id, entity_type, fragment_key, priority, retry_count, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(id, "example", `${id}_field`, 100, 0, status, "2026-01-02T00:00:00Z");
}

async function statusOf(id: string) {
  const row = (await state
    .database!.prepare("SELECT status FROM auto_enhancement_queue WHERE id = ?")
    .get(id)) as { status: string | null };
  return row.status;
}

describe("processor batch selection", () => {
  it("ten deferred rows do not hide a later pending row", async () => {
    await seedDeferred(10);
    await seedRow("pending-1", "pending");

    const result = await processAutoEnhancementQueue();

    expect(result).toMatchObject({ processed: 1, skipped: 1 });
    expect(eligibility).toHaveBeenCalledTimes(1);
    expect(eligibility.mock.calls[0][0]).toMatchObject({ fragment_key: "pending-1_field" });
    expect(await statusOf("pending-1")).toBe("skipped");
    expect(await statusOf("deferred-00")).toBe("failed");
  });

  it("finds a pending row behind more than one page of deferred rows", async () => {
    await seedDeferred(25);
    await seedRow("pending-1", "pending");

    const result = await processAutoEnhancementQueue();

    expect(result.processed).toBe(1);
    expect(await statusOf("pending-1")).toBe("skipped");
  });

  it("a batch where every row is deferred does nothing", async () => {
    await seedDeferred(10);

    const result = await processAutoEnhancementQueue();

    expect(result).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      queue_read: "ok",
    });
    expect(eligibility).not.toHaveBeenCalled();
    expect(await statusOf("deferred-09")).toBe("failed");
  });

  it.each([
    ["unrecognized", "archived"],
    ["empty", ""],
    ["null", null],
  ])("never claims a row with an %s status", async (_label, status) => {
    await seedRow("odd-1", status);

    const result = await processAutoEnhancementQueue();

    expect(result.processed).toBe(0);
    expect(eligibility).not.toHaveBeenCalled();
    expect(await statusOf("odd-1")).toBe(status);
  });
});

/**
 * Make the `failAt`-th queue poll (0-based; the poll is the only `.limit()`
 * call) resolve to `{ data: null, error }` instead of reading the table.
 */
function failPoll(failAt: number) {
  const realFrom = db.from.bind(db);
  let polls = 0;
  vi.spyOn(db, "from").mockImplementation(((table: string) => {
    const builder: any = realFrom(table);
    const realLimit = builder.limit.bind(builder);
    builder.limit = (n: number) => {
      if (polls++ !== failAt) return realLimit(n);
      return {
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
          Promise.resolve({ data: null, error: { message: "synthetic read failure" } }).then(
            resolve,
            reject
          ),
      };
    };
    return builder;
  }) as any);
}

function unknownQueueReports() {
  return vi
    .mocked(logger.error)
    .mock.calls.filter((c) => String(c[0]).includes("Queue outcome unknown"));
}

describe("processor queue reads fail closed", () => {
  it("a failed first-page read is an unknown outcome, not an empty queue", async () => {
    await seedRow("pending-1", "pending");
    failPoll(0);

    const result = await processAutoEnhancementQueue();

    expect(result).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      queue_read: "unknown",
    });
    expect(eligibility).not.toHaveBeenCalled();
    expect(await statusOf("pending-1")).toBe("pending");
    const reports = unknownQueueReports();
    expect(reports).toHaveLength(1);
    expect(String(reports[0][0])).toContain("offset 0");
    expect(String(reports[0][0])).toContain("synthetic read failure");
  });

  it("a failed later-page read dispatches none of the rows from earlier pages", async () => {
    // Page one: five deferred rows then five ready rows, so the scan collects
    // five and must read a second page, which fails.
    await seedDeferred(5);
    for (let i = 0; i < 6; i++) await seedRow(`pending-${i}`, "pending");
    failPoll(1);

    const result = await processAutoEnhancementQueue();

    expect(result.queue_read).toBe("unknown");
    expect(result.processed).toBe(0);
    expect(eligibility).not.toHaveBeenCalled();
    for (let i = 0; i < 6; i++) expect(await statusOf(`pending-${i}`)).toBe("pending");
    const reports = unknownQueueReports();
    expect(reports).toHaveLength(1);
    expect(String(reports[0][0])).toContain("offset 10");
    // No claim was attempted, so no other queue diagnostic was logged.
    expect(vi.mocked(logger.error)).toHaveBeenCalledTimes(1);
  });
});

async function seedFailed(id: string, lastRetryAt: string | null, retryCount = 1) {
  await state
    .database!.prepare(
      "INSERT INTO auto_enhancement_queue (id, entity_type, fragment_key, priority, retry_count, status, last_retry_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      id,
      "example",
      `${id}_field`,
      100,
      retryCount,
      "failed",
      lastRetryAt,
      "2026-01-02T00:00:00Z"
    );
}

function retryStateReports() {
  return vi
    .mocked(logger.error)
    .mock.calls.map((c) => String(c[0]))
    .filter((m) => m.includes("Retry state unknown"));
}

describe("processor retry timestamp handling", () => {
  it.each([
    ["missing", null],
    ["empty", ""],
  ])("a failed row with a %s last_retry_at is not run and is reported", async (_l, value) => {
    await seedFailed("failed-1", value);

    const result = await processAutoEnhancementQueue();

    expect(result).toMatchObject({ processed: 0, skipped: 0, queue_read: "ok" });
    expect(eligibility).not.toHaveBeenCalled();
    expect(await statusOf("failed-1")).toBe("failed");
    const reports = retryStateReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("item failed-1");
    expect(reports[0]).toContain("last_retry_at is missing");
  });

  it("a failed row with an invalid last_retry_at is not run and is reported once", async () => {
    await seedFailed("failed-1", "not-a-timestamp");

    const result = await processAutoEnhancementQueue();

    expect(result).toMatchObject({ processed: 0, skipped: 0, queue_read: "ok" });
    expect(eligibility).not.toHaveBeenCalled();
    expect(await statusOf("failed-1")).toBe("failed");
    const reports = retryStateReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("item failed-1");
    expect(reports[0]).toContain("not a valid timestamp");
  });

  it.each([
    ["negative", -5],
    ["fractional", 1.5],
  ])("a failed row with a %s retry_count is not run and is reported", async (_l, count) => {
    await seedFailed("failed-1", new Date(Date.now() - 10 * 60_000).toISOString(), count);

    const result = await processAutoEnhancementQueue();

    expect(result).toMatchObject({ processed: 0, skipped: 0, queue_read: "ok" });
    expect(eligibility).not.toHaveBeenCalled();
    expect(await statusOf("failed-1")).toBe("failed");
    const reports = retryStateReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("item failed-1");
    expect(reports[0]).toContain("retry_count is not a valid count");
  });

  it("a pending row with a negative retry_count is not run and is reported", async () => {
    await state
      .database!.prepare(
        "INSERT INTO auto_enhancement_queue (id, entity_type, fragment_key, priority, retry_count, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        "pending-neg",
        "example",
        "pending-neg_field",
        100,
        -2,
        "pending",
        "2026-01-02T00:00:00Z"
      );

    const result = await processAutoEnhancementQueue();

    expect(result).toMatchObject({ processed: 0, queue_read: "ok" });
    expect(eligibility).not.toHaveBeenCalled();
    expect(retryStateReports()).toHaveLength(1);
  });

  it("a failed row with non-canonical timestamp text is not run and is reported", async () => {
    await seedFailed("failed-1", "2026-01-01");

    const result = await processAutoEnhancementQueue();

    expect(result).toMatchObject({ processed: 0, skipped: 0, queue_read: "ok" });
    expect(eligibility).not.toHaveBeenCalled();
    const reports = retryStateReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("not a valid timestamp");
  });

  it("a failed row with a calendar-impossible timestamp is not run and is reported", async () => {
    await seedFailed("failed-1", "2026-02-30T00:00:00.000Z");

    const result = await processAutoEnhancementQueue();

    expect(result).toMatchObject({ processed: 0, skipped: 0, queue_read: "ok" });
    expect(eligibility).not.toHaveBeenCalled();
    expect(await statusOf("failed-1")).toBe("failed");
    const reports = retryStateReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("not a valid timestamp");
  });

  it("a failed row whose backoff has expired runs", async () => {
    await seedFailed("failed-1", new Date(Date.now() - 10 * 60_000).toISOString());

    const result = await processAutoEnhancementQueue();

    expect(result.processed).toBe(1);
    expect(eligibility).toHaveBeenCalledTimes(1);
    expect(retryStateReports()).toHaveLength(0);
  });

  it("a failed row still in backoff is deferred without an error report", async () => {
    await seedFailed("failed-1", new Date(Date.now() + 10 * 60_000).toISOString());

    const result = await processAutoEnhancementQueue();

    expect(result).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      queue_read: "ok",
    });
    expect(eligibility).not.toHaveBeenCalled();
    expect(await statusOf("failed-1")).toBe("failed");
    expect(vi.mocked(logger.error)).not.toHaveBeenCalled();
  });
});
