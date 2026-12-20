/**
 * Re-queuing an auto-enhancement check must not re-arm an item that is mid
 * retry or held by a worker, and a new queue row must start with a retry
 * count of 0. Runs against a real SQLite table whose retry_count column has no
 * default (as on databases that gained it through ALTER TABLE), through the
 * real query builder and the real schemaRecommendationService.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { AsyncSqliteDatabase } from "../../src/repositories/sqlite/sqlite_driver.js";
import type { DbDatabase } from "../../src/repositories/db/driver.js";

const state = vi.hoisted(() => ({ database: null as DbDatabase | null }));

vi.mock("../../src/repositories/db/connection.js", () => ({
  getDb: async () => state.database,
  clearDbCache: () => {},
}));

const { schemaRecommendationService } = await import("../../src/services/schema_recommendation.js");
const { logger } = await import("../../src/utils/logger.js");

let dir = "";

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "neotoma-aeq-requeue-"));
  state.database = new AsyncSqliteDatabase(path.join(dir, "queue.db"));
  await state.database
    .prepare(
      `CREATE TABLE auto_enhancement_queue (
        id TEXT PRIMARY KEY, entity_type TEXT, fragment_key TEXT, frequency_count INTEGER,
        confidence_score REAL, priority INTEGER, retry_count INTEGER,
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
});

async function seed(status: string | null, retryCount: number) {
  await state
    .database!.prepare(
      "INSERT INTO auto_enhancement_queue (id, entity_type, fragment_key, status, retry_count, last_retry_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .run("row-1", "example", "synthetic_field", status, retryCount, "2026-01-01T00:00:00Z");
}

async function rows() {
  return (await state
    .database!.prepare(
      "SELECT status, retry_count FROM auto_enhancement_queue WHERE entity_type = ? AND fragment_key = ?"
    )
    .all("example", "synthetic_field")) as { status: string; retry_count: number | null }[];
}

const queue = () =>
  schemaRecommendationService.queueAutoEnhancementCheck({
    entity_type: "example",
    fragment_key: "synthetic_field",
    frequency_count: 5,
  });

describe("queueAutoEnhancementCheck on an existing row", () => {
  it("keeps a failed item failed with its retry count", async () => {
    await seed("failed", 2);
    await queue();
    expect(await rows()).toEqual([{ status: "failed", retry_count: 2 }]);
  });

  it("keeps an item a worker holds in processing", async () => {
    await seed("processing", 0);
    await queue();
    expect(await rows()).toEqual([{ status: "processing", retry_count: 0 }]);
  });

  it("leaves a dead item dead", async () => {
    await seed("dead", 3);
    await queue();
    expect(await rows()).toEqual([{ status: "dead", retry_count: 3 }]);
  });

  it("re-arms a skipped item as pending", async () => {
    await seed("skipped", 0);
    await queue();
    expect(await rows()).toEqual([{ status: "pending", retry_count: 0 }]);
  });

  it("re-arms a completed item as a fresh pending row with retry_count 0", async () => {
    await seed("completed", 2);
    await queue();
    expect(await rows()).toEqual([{ status: "pending", retry_count: 0 }]);
  });

  it.each([
    ["unrecognized", "archived"],
    ["empty", ""],
    ["null", null],
  ])("leaves an item with an %s status as it is and logs its id", async (_label, status) => {
    const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
    await seed(status, 2);
    await queue();
    expect(await rows()).toEqual([{ status, retry_count: 2 }]);
    const logged = errors.mock.calls.filter((c) =>
      String(c[0]).includes("Queue item row-1 has unrecognized status")
    );
    expect(logged).toHaveLength(1);
    errors.mockRestore();
  });
});

describe("queueAutoEnhancementCheck with no existing row", () => {
  it("inserts a pending row whose retry_count is 0, not NULL", async () => {
    await queue();
    expect(await rows()).toEqual([{ status: "pending", retry_count: 0 }]);
  });
});
