/**
 * queueSchemaLagRepair must not re-arm a job the processor has parked. A dead
 * job has exhausted its retries; flipping it back to pending restarts the
 * poison-retry loop. A failed job keeps its retry count and backoff so the
 * processor retries it on schedule. Runs against a real SQLite database.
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

const { queueSchemaLagRepair } = await import("../../src/services/schema_lag_repair.js");

const LAST_RETRY_AT = "2026-01-01T00:00:00.000Z";
let dir = "";

async function seedJob(entityType: string, status: string | null, retryCount: number) {
  await state
    .database!.prepare(
      "INSERT INTO auto_enhancement_queue (id, entity_type, fragment_key, user_id, job_type, status, priority, retry_count, last_retry_at) VALUES (?, ?, ?, NULL, 'schema_lag_repair', ?, 50, ?, ?)"
    )
    .run(
      `job-${entityType}`,
      entityType,
      "__schema_lag_repair__",
      status,
      retryCount,
      LAST_RETRY_AT
    );
}

async function readJob(entityType: string) {
  return (await state
    .database!.prepare(
      "SELECT status, retry_count, last_retry_at FROM auto_enhancement_queue WHERE entity_type = ? AND job_type = 'schema_lag_repair'"
    )
    .get(entityType)) as { status: string; retry_count: number; last_retry_at: string | null };
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "neotoma-schema-lag-requeue-"));
  state.database = new AsyncSqliteDatabase(path.join(dir, "queue.db"));
  await ensureSchema(state.database);
});

afterAll(async () => {
  await state.database?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("queueSchemaLagRepair requeue", () => {
  it("leaves a dead job dead", async () => {
    await seedJob("dead_type", "dead", 3);

    await queueSchemaLagRepair("dead_type", null);

    expect(await readJob("dead_type")).toEqual({
      status: "dead",
      retry_count: 3,
      last_retry_at: LAST_RETRY_AT,
    });
  });

  it("keeps a failed job's retry count and backoff", async () => {
    await seedJob("failed_type", "failed", 1);

    await queueSchemaLagRepair("failed_type", null);

    expect(await readJob("failed_type")).toEqual({
      status: "failed",
      retry_count: 1,
      last_retry_at: LAST_RETRY_AT,
    });
  });

  it("re-arms a completed job as a fresh pending job", async () => {
    await seedJob("completed_type", "completed", 1);

    await queueSchemaLagRepair("completed_type", null);

    expect(await readJob("completed_type")).toEqual({
      status: "pending",
      retry_count: 0,
      last_retry_at: null,
    });
  });

  it.each([
    ["unrecognized", "archived"],
    ["empty", ""],
    ["null", null],
  ])("leaves a job with an %s status as it is and logs its id", async (label, status) => {
    const { logger } = await import("../../src/utils/logger.js");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const entityType = `unknown_status_${label}`;
    await seedJob(entityType, status, 2);

    await queueSchemaLagRepair(entityType, null);

    expect(await readJob(entityType)).toEqual({
      status,
      retry_count: 2,
      last_retry_at: LAST_RETRY_AT,
    });
    const logged = warn.mock.calls.filter((c) =>
      String(c[0]).includes(`Repair job job-${entityType} has unrecognized status`)
    );
    expect(logged).toHaveLength(1);
    warn.mockRestore();
  });

  it("inserts a new job with retry_count 0", async () => {
    await queueSchemaLagRepair("new_type", null);

    expect(await readJob("new_type")).toEqual({
      status: "pending",
      retry_count: 0,
      last_retry_at: null,
    });
  });
});

describe("queueSchemaLagRepair queue writes that return { error }", () => {
  const WRITE_ERROR = { data: null, error: { message: "synthetic write failure" } };

  async function withQueue(existing: unknown, readError: unknown, writeResult: unknown) {
    const { db } = await import("../../src/db.js");
    const { logger } = await import("../../src/utils/logger.js");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const writes: string[] = [];
    const query: any = {
      select: () => query,
      eq: () => query,
      // The update chain is awaited after its last filter, so resolve the
      // write result there rather than at a particular filter.
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(writeResult).then(resolve, reject),
      is: () => query,
      maybeSingle: async () => ({ data: existing, error: readError }),
      update: () => {
        writes.push("update");
        return query;
      },
      insert: async () => {
        writes.push("insert");
        return writeResult;
      },
    };
    const spy = vi.spyOn(db, "from").mockReturnValue(query);
    return {
      writes,
      warnings: () => warn.mock.calls.map((c) => String(c[0])),
      restore: () => {
        spy.mockRestore();
        warn.mockRestore();
      },
    };
  }

  it("writes nothing when the existing-job read fails", async () => {
    const q = await withQueue(null, { message: "synthetic read failure" }, { error: null });
    await queueSchemaLagRepair("read_fail_type", null);
    expect(q.writes).toEqual([]);
    expect(q.warnings().some((w) => w.includes("Could not read repair job"))).toBe(true);
    q.restore();
  });

  it("logs a failed requeue update instead of ignoring it", async () => {
    const q = await withQueue({ id: "job-x", status: "completed" }, null, WRITE_ERROR);
    await queueSchemaLagRepair("update_fail_type", null);
    expect(q.writes).toEqual(["update"]);
    expect(q.warnings().some((w) => w.includes("Could not requeue repair job job-x"))).toBe(true);
    q.restore();
  });

  it("logs a failed insert instead of ignoring it", async () => {
    const q = await withQueue(null, null, WRITE_ERROR);
    await queueSchemaLagRepair("insert_fail_type", null);
    expect(q.writes).toEqual(["insert"]);
    expect(q.warnings().some((w) => w.includes("Could not queue repair job"))).toBe(true);
    q.restore();
  });
});
