/**
 * Every queue status write in the auto-enhancement processor is conditional
 * on the status the processor expects, and the processor checks that exactly
 * one row changed before doing any work. Runs against a real SQLite table
 * through the real query builder; only the work itself (eligibility) is mocked
 * so the tests can count how many times an item was worked on.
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
const { db } = await import("../../src/db.js");
const { logger } = await import("../../src/utils/logger.js");

const eligibility = vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility);

let dir = "";

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "neotoma-aeq-claim-"));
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
  await state
    .database!.prepare(
      "INSERT INTO auto_enhancement_queue (id, entity_type, fragment_key, priority, retry_count, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run("row-1", "example", "synthetic_field", 100, 0, "pending", "2026-01-01T00:00:00Z");
  eligibility.mockReset();
  eligibility.mockResolvedValue({ eligible: false, reasoning: "synthetic: not eligible" } as any);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function readRow() {
  return (await state
    .database!.prepare("SELECT status, retry_count FROM auto_enhancement_queue WHERE id = ?")
    .get("row-1")) as { status: string; retry_count: number };
}

/**
 * Wrap the queue poll (the only `.limit()` call) so a hook runs after the
 * poll has read its rows and before the caller sees them.
 */
function hookPoll(afterRead: (callIndex: number) => Promise<void>) {
  const realFrom = db.from.bind(db);
  let polls = 0;
  vi.spyOn(db, "from").mockImplementation(((table: string) => {
    const builder: any = realFrom(table);
    const realLimit = builder.limit.bind(builder);
    builder.limit = (n: number) => {
      const index = polls++;
      const read = Promise.resolve(realLimit(n)).then((result) => ({ result }));
      return {
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
          read
            .then(async ({ result }) => {
              await afterRead(index);
              return result;
            })
            .then(resolve, reject),
      };
    };
    return builder;
  }) as any);
}

/** Make queue updates return `{ error }`, from the `failFrom`-th update on (0-based). */
function failUpdatesFrom(failFrom: number) {
  const realFrom = db.from.bind(db);
  let updates = 0;
  vi.spyOn(db, "from").mockImplementation(((table: string) => {
    const builder: any = realFrom(table);
    const realUpdate = builder.update.bind(builder);
    builder.update = (fields: Record<string, unknown>) => {
      if (updates++ < failFrom) return realUpdate(fields);
      const failing: any = {
        eq: () => failing,
        is: () => failing,
        in: () => failing,
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
          Promise.resolve({ data: null, error: { message: "synthetic write failure" } }).then(
            resolve,
            reject
          ),
      };
      return failing;
    };
    return builder;
  }) as any);
}

describe("conditional queue claims", () => {
  it("two concurrent processor runs on one row: only one does the work", async () => {
    // Hold both polls until each has read the row, so both runs try to claim it.
    let release: () => void = () => {};
    const bothRead = new Promise<void>((resolve) => (release = resolve));
    let arrived = 0;
    hookPoll(async () => {
      if (++arrived === 2) release();
      await bothRead;
    });

    const [a, b] = await Promise.all([
      processAutoEnhancementQueue(),
      processAutoEnhancementQueue(),
    ]);

    expect(arrived).toBe(2);
    expect(eligibility).toHaveBeenCalledTimes(1);
    expect(a.processed + b.processed).toBe(1);
    expect((await readRow()).status).toBe("skipped");
  });

  it("a claim that changes zero rows skips the item and logs it", async () => {
    const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
    // Another worker moves the row between this run's poll and its claim.
    hookPoll(async () => {
      await state
        .database!.prepare("UPDATE auto_enhancement_queue SET status = ? WHERE id = ?")
        .run("processing", "row-1");
    });

    const result = await processAutoEnhancementQueue();

    expect(eligibility).not.toHaveBeenCalled();
    expect(result).toMatchObject({ processed: 0, skipped: 1 });
    expect((await readRow()).status).toBe("processing");
    expect(
      errors.mock.calls.some((c) => String(c[0]).includes("row-1 was claimed by another worker"))
    ).toBe(true);
  });

  it("a failed claim write skips the item without doing the work", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    failUpdatesFrom(0);

    const result = await processAutoEnhancementQueue();

    expect(eligibility).not.toHaveBeenCalled();
    expect(result).toMatchObject({ processed: 0, skipped: 1 });
    expect((await readRow()).status).toBe("pending");
  });

  it("a failed retry-state write is an unknown outcome, logged once with the item id", async () => {
    const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
    eligibility.mockRejectedValue(new Error("synthetic processing failure"));
    // The claim (update 0) lands; the retry-state write (update 1) fails.
    failUpdatesFrom(1);

    const result = await processAutoEnhancementQueue();

    expect(result).toMatchObject({ processed: 1, failed: 1 });
    const unknown = errors.mock.calls.filter((c) =>
      String(c[0]).includes("Outcome unknown for item row-1")
    );
    expect(unknown).toHaveLength(1);
    // The row keeps the claim's status, which the poll never selects again.
    expect(await readRow()).toEqual({ status: "processing", retry_count: 0 });
    expect((await processAutoEnhancementQueue()).processed).toBe(0);
  });
});

describe("claims are conditional on the retry state read", () => {
  it("a stale worker cannot claim a failed row another worker has retried", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const readyAt = new Date(Date.now() - 10 * 60_000).toISOString();
    await state
      .database!.prepare(
        "UPDATE auto_enhancement_queue SET status = ?, retry_count = ?, last_retry_at = ? WHERE id = ?"
      )
      .run("failed", 1, readyAt, "row-1");
    eligibility.mockRejectedValue(new Error("synthetic processing failure"));

    const fullRow = async () =>
      state.database!.prepare("SELECT * FROM auto_enhancement_queue WHERE id = ?").get("row-1");
    let afterA: unknown;
    let resultA: Awaited<ReturnType<typeof processAutoEnhancementQueue>> | undefined;
    // Worker B reads the ready row and is held; worker A then claims it,
    // fails and writes a new backoff before B tries to claim.
    hookPoll(async (index) => {
      if (index !== 0) return;
      resultA = await processAutoEnhancementQueue();
      afterA = await fullRow();
    });

    const resultB = await processAutoEnhancementQueue();

    expect(resultA).toMatchObject({ processed: 1, failed: 1 });
    expect(afterA).toMatchObject({ status: "failed", retry_count: 2 });
    expect((afterA as { last_retry_at: string }).last_retry_at).not.toBe(readyAt);
    expect(resultB).toMatchObject({ processed: 0, skipped: 1 });
    expect(eligibility).toHaveBeenCalledTimes(1);
    expect(await fullRow()).toEqual(afterA);
  });
});

describe("failure diagnostics", () => {
  it("logs the item id and a bounded reason, never the full payload", async () => {
    const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
    const payload = "PAYLOAD-" + "x".repeat(500);
    eligibility.mockRejectedValue(new Error(`synthetic processing failure: ${payload}`));

    const result = await processAutoEnhancementQueue();

    expect(result).toMatchObject({ processed: 1, failed: 1 });
    const prefix = "[AUTO_ENHANCE_QUEUE] Failed to process item row-1: Error: ";
    const lines = errors.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith(prefix));
    expect(lines).toHaveLength(1);
    const reason = lines[0].slice(prefix.length);
    expect(reason.startsWith("synthetic processing failure: PAYLOAD-")).toBe(true);
    expect(reason).toHaveLength(200);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(payload);
  });
});

describe("terminal state", () => {
  it("three failures move the row to dead and a fourth poll does no work on it", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    eligibility.mockRejectedValue(new Error("synthetic processing failure"));
    const backdate = () =>
      state
        .database!.prepare("UPDATE auto_enhancement_queue SET last_retry_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 60 * 60_000).toISOString(), "row-1");

    const expected = [
      { status: "failed", retry_count: 1 },
      { status: "failed", retry_count: 2 },
      { status: "dead", retry_count: 3 },
    ];
    for (const row of expected) {
      const result = await processAutoEnhancementQueue();
      expect(result).toMatchObject({ processed: 1, failed: 1 });
      expect(await readRow()).toEqual(row);
      // Move the attempt out of its backoff window so the next poll may select it.
      await backdate();
    }

    const fourth = await processAutoEnhancementQueue();
    expect(fourth).toMatchObject({ processed: 0, succeeded: 0, failed: 0, skipped: 0 });
    expect(eligibility).toHaveBeenCalledTimes(3);
    expect(await readRow()).toEqual({ status: "dead", retry_count: 3 });
  });
});
