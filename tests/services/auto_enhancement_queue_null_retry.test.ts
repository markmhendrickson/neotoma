/**
 * A queue row whose retry_count is NULL must still be processed. Databases
 * that gained the column through ALTER TABLE have no default on it, and
 * `NULL < 3` is never true in SQL, so a `retry_count < 3` filter alone skips
 * such rows forever. Runs against a real SQLite table created without the
 * default, through the real query builder.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { AsyncSqliteDatabase } from "../../src/repositories/sqlite/sqlite_driver.js";
import { ensureSchema } from "../../src/repositories/sqlite/sqlite_client.js";
import type { DbDatabase } from "../../src/repositories/db/driver.js";

const state = vi.hoisted(() => ({ database: null as DbDatabase | null }));

vi.mock("../../src/repositories/db/connection.js", () => ({
  getDb: async () => state.database,
  clearDbCache: () => {},
}));

vi.mock("../../src/services/schema_recommendation.js", () => ({
  schemaRecommendationService: {
    checkAutoEnhancementEligibility: vi
      .fn()
      .mockResolvedValue({ eligible: false, reasoning: "synthetic: not eligible" }),
    autoEnhanceSchema: vi.fn(),
  },
}));

vi.mock("../../src/services/schema_registry.js", () => ({
  schemaRegistry: { updateSchemaIncremental: vi.fn() },
}));

const { processAutoEnhancementQueue } =
  await import("../../src/services/auto_enhancement_processor.js");

const QUEUE_COLUMNS = `
    id TEXT PRIMARY KEY,
    entity_type TEXT,
    fragment_key TEXT,
    frequency_count INTEGER,
    confidence_score REAL,
    priority INTEGER,
    retry_count INTEGER,
    processed_at TEXT,
    last_retry_at TEXT,
    error_message TEXT,
    status TEXT,
    job_type TEXT,
    created_at TEXT,
    updated_at TEXT,
    user_id TEXT`;

const dirs: string[] = [];
const open: DbDatabase[] = [];

function openTemp(): DbDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neotoma-aeq-null-retry-"));
  dirs.push(dir);
  const database = new AsyncSqliteDatabase(path.join(dir, "queue.db"));
  open.push(database);
  return database;
}

afterAll(async () => {
  while (open.length) await open.pop()!.close();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("auto-enhancement queue rows with NULL retry_count", () => {
  beforeAll(async () => {
    state.database = openTemp();
    await state.database.prepare(`CREATE TABLE auto_enhancement_queue (${QUEUE_COLUMNS})`).run();
  });

  it("selects and processes a pending row whose retry_count is NULL", async () => {
    const database = state.database!;
    await database
      .prepare(
        "INSERT INTO auto_enhancement_queue (id, entity_type, fragment_key, priority, status, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run("null-retry-row", "example", "synthetic_field", 100, "pending", "2026-01-01T00:00:00Z");
    const before = (await database
      .prepare("SELECT retry_count FROM auto_enhancement_queue WHERE id = ?")
      .get("null-retry-row")) as { retry_count: number | null };
    expect(before.retry_count).toBeNull();

    const result = await processAutoEnhancementQueue();

    expect(result.processed).toBe(1);
    expect(result.skipped).toBe(1);
    const after = (await database
      .prepare("SELECT status FROM auto_enhancement_queue WHERE id = ?")
      .get("null-retry-row")) as { status: string };
    expect(after.status).toBe("skipped");
  });

  it("still excludes a row that has reached the retry limit", async () => {
    const database = state.database!;
    await database
      .prepare(
        "INSERT INTO auto_enhancement_queue (id, entity_type, fragment_key, priority, retry_count, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run("exhausted-row", "example", "other_field", 100, 3, "failed", "2026-01-01T00:00:00Z");

    expect((await processAutoEnhancementQueue()).processed).toBe(0);
  });
});

describe("schema initialization backfills NULL retry_count", () => {
  it("sets retry_count to 0 on rows that predate the column", async () => {
    const database = openTemp();
    const withoutRetry = QUEUE_COLUMNS.replace("    retry_count INTEGER,\n", "");
    await database.prepare(`CREATE TABLE auto_enhancement_queue (${withoutRetry})`).run();
    await database
      .prepare("INSERT INTO auto_enhancement_queue (id, status) VALUES (?, ?)")
      .run("legacy-row", "pending");

    await ensureSchema(database);

    const row = (await database
      .prepare("SELECT retry_count FROM auto_enhancement_queue WHERE id = ?")
      .get("legacy-row")) as { retry_count: number | null };
    expect(row.retry_count).toBe(0);
  });
});
