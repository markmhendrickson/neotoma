/**
 * After a processor run claims a row, every status write that fails or changes
 * no row counts the item as failed (never skipped) and is logged once with the
 * row id. Covers each post-claim write on both the auto-enhancement path and
 * the schema-lag repair path. Runs against a real SQLite table through the real
 * query builder; only the work itself is mocked.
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

vi.mock("../../src/services/schema_lag_repair.js", () => ({
  auditEntityType: vi.fn(),
  repairEntityType: vi.fn(),
}));

const { processAutoEnhancementQueue } =
  await import("../../src/services/auto_enhancement_processor.js");
const { schemaRecommendationService } = await import("../../src/services/schema_recommendation.js");
const { schemaRegistry } = await import("../../src/services/schema_registry.js");
const lagRepair = await import("../../src/services/schema_lag_repair.js");
const { db } = await import("../../src/db.js");
const { logger } = await import("../../src/utils/logger.js");

const eligibility = vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility);
const updateSchema = vi.mocked(schemaRegistry.updateSchemaIncremental);
const audit = vi.mocked(lagRepair.auditEntityType);
const repair = vi.mocked(lagRepair.repairEntityType);

let dir = "";
let errors: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "neotoma-aeq-outcome-"));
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
  errors = vi.spyOn(logger, "error").mockImplementation(() => {});
  for (const m of [eligibility, updateSchema, audit, repair]) m.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function seed(jobType: string | null) {
  await state
    .database!.prepare(
      "INSERT INTO auto_enhancement_queue (id, entity_type, fragment_key, priority, retry_count, status, job_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run("row-1", "example", "synthetic_field", 100, 0, "pending", jobType, "2026-01-01T00:00:00Z");
}

/** Move the claimed row elsewhere, so the next conditional write changes no row. */
async function moveRowAway() {
  await state
    .database!.prepare("UPDATE auto_enhancement_queue SET status = 'dead' WHERE id = ?")
    .run("row-1");
}

/** Make every queue update after the claim return `{ error }`. */
function failWritesAfterClaim() {
  const realFrom = db.from.bind(db);
  let updates = 0;
  vi.spyOn(db, "from").mockImplementation(((table: string) => {
    const builder: any = realFrom(table);
    const realUpdate = builder.update.bind(builder);
    builder.update = (fields: Record<string, unknown>) => {
      if (updates++ < 1) return realUpdate(fields);
      const failing: any = {
        eq: () => failing,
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

type Fault = "write_error" | "zero_rows";

/** Each post-claim write, set up so that the work before it calls `beforeWrite`. */
const paths: Record<string, (beforeWrite: () => Promise<void>) => Promise<void>> = {
  "ineligible (skipped write)": async (beforeWrite) => {
    await seed(null);
    eligibility.mockImplementation(async () => {
      await beforeWrite();
      return { eligible: false, reasoning: "synthetic" } as any;
    });
  },
  "enhanced (completed write)": async (beforeWrite) => {
    await seed(null);
    eligibility.mockResolvedValue({ eligible: true, confidence: 0.9 } as any);
    updateSchema.mockImplementation((async () => {
      await beforeWrite();
    }) as any);
  },
  "processing error (retry-state write)": async (beforeWrite) => {
    await seed(null);
    eligibility.mockImplementation(async () => {
      await beforeWrite();
      throw new Error("synthetic processing failure");
    });
  },
  "lag repair, nothing misfiled (completed write)": async (beforeWrite) => {
    await seed("schema_lag_repair");
    audit.mockImplementation((async () => {
      await beforeWrite();
      return { misfiled_fields: [] };
    }) as any);
  },
  "lag repair (result write)": async (beforeWrite) => {
    await seed("schema_lag_repair");
    audit.mockResolvedValue({ misfiled_fields: ["x"] } as any);
    repair.mockImplementation((async () => {
      await beforeWrite();
      return { inserted: 1, recomputed: 1, errors: [] };
    }) as any);
  },
};

describe.each(Object.keys(paths))("post-claim write on path: %s", (name) => {
  it.each<Fault>(["write_error", "zero_rows"])(
    "a %s counts the item as failed and logs it once",
    async (fault) => {
      if (fault === "write_error") {
        failWritesAfterClaim();
        await paths[name](async () => {});
      } else {
        await paths[name](moveRowAway);
      }

      const result = await processAutoEnhancementQueue();

      expect(result).toEqual({
        processed: 1,
        succeeded: 0,
        failed: 1,
        skipped: 0,
        queue_read: "ok",
      });
      const logged = errors.mock.calls.filter((c) =>
        String(c[0]).includes("Outcome unknown for item row-1")
      );
      expect(logged).toHaveLength(1);
    }
  );
});

async function readRow() {
  return (await state
    .database!.prepare("SELECT status, retry_count FROM auto_enhancement_queue WHERE id = ?")
    .get("row-1")) as { status: string; retry_count: number };
}

describe("schema lag repair reads fail closed", () => {
  it("an unreadable audit leaves the job not completed and reports an unknown outcome", async () => {
    await seed("schema_lag_repair");
    audit.mockRejectedValue(new Error("raw_fragments audit read failed for example: synthetic"));

    const result = await processAutoEnhancementQueue();

    expect(result).toMatchObject({ processed: 1, succeeded: 0, failed: 1 });
    expect(repair).not.toHaveBeenCalled();
    const row = await readRow();
    expect(row.status).toBe("failed");
    expect(row.retry_count).toBe(1);
    const unknown = errors.mock.calls.filter((c) =>
      String(c[0]).includes("Outcome unknown for item row-1: schema lag audit unreadable")
    );
    expect(unknown).toHaveLength(1);
  });

  it("an unreadable repair read is not recorded as completed", async () => {
    await seed("schema_lag_repair");
    audit.mockResolvedValue({ misfiled_fields: ["x"] } as any);
    repair.mockResolvedValue({
      inserted: 0,
      recomputed: 0,
      errors: ["raw_fragments repair read failed for example: synthetic"],
    });

    const result = await processAutoEnhancementQueue();

    expect(result).toMatchObject({ processed: 1, succeeded: 0, failed: 1 });
    expect((await readRow()).status).toBe("failed");
  });

  it("a repair with both inserts and errors stays queued, not completed", async () => {
    await seed("schema_lag_repair");
    audit.mockResolvedValue({ misfiled_fields: ["x"] } as any);
    repair.mockResolvedValue({
      inserted: 2,
      recomputed: 2,
      errors: ["Insert failed for e-1: synthetic"],
    });

    const result = await processAutoEnhancementQueue();

    expect(result).toMatchObject({ processed: 1, succeeded: 0, failed: 1 });
    const row = await readRow();
    expect(row.status).toBe("failed");
    expect(row.retry_count).toBe(1);
    expect(
      errors.mock.calls.some((c) => String(c[0]).includes("row-1 repair partly applied"))
    ).toBe(true);
  });
});
