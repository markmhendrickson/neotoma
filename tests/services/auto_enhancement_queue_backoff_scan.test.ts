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

    expect(result).toEqual({ processed: 0, succeeded: 0, failed: 0, skipped: 0 });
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
