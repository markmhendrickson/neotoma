/**
 * Unit tests for AutoEnhancementProcessor
 */

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import {
  processAutoEnhancementQueue,
  startAutoEnhancementProcessor,
  cleanupOldQueueItems,
} from "../../src/services/auto_enhancement_processor.js";
import { db } from "../../src/db.js";
import { schemaRecommendationService } from "../../src/services/schema_recommendation.js";
import { logger } from "../../src/utils/logger.js";

// Mock the database module
vi.mock("../../src/db.js", () => ({
  db: {
    from: vi.fn(),
  },
}));

// Mock schema recommendation service
vi.mock("../../src/services/schema_recommendation.js", () => ({
  schemaRecommendationService: {
    checkAutoEnhancementEligibility: vi.fn(),
    autoEnhanceSchema: vi.fn(),
  },
}));

// Mock schema registry (processor now calls updateSchemaIncremental after auto-enhance)
vi.mock("../../src/services/schema_registry.js", () => ({
  schemaRegistry: {
    updateSchemaIncremental: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock("../../src/services/schema_lag_repair.js", () => ({
  auditEntityType: vi.fn().mockResolvedValue({ misfiled_fields: ["synthetic_field"] }),
  repairEntityType: vi.fn().mockResolvedValue({
    inserted: 0,
    recomputed: 0,
    errors: ["Synthetic failure"],
  }),
}));

describe("AutoEnhancementProcessor", () => {
  let mockFrom: any;

  beforeEach(() => {
    mockFrom = vi.fn();
    (db.from as any) = mockFrom;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("processAutoEnhancementQueue", () => {
    /** A status write that changed exactly one row: the adapter's success shape. */
    const APPLIED = { data: null, error: null, count: 1 };
    /** A status write whose filter matched no row: another worker moved it first. */
    const NOT_APPLIED = { data: null, error: null, count: 0 };
    const WRITE_ERROR = { error: { message: "synthetic write failure" } };

    interface RecordedWrite {
      fields: Record<string, unknown>;
      id: unknown;
      expectedStatuses: unknown;
    }

    /**
     * One query object for every db.from call, modelling the adapter's two
     * chains on the queue table:
     *
     * - poll: select → in(status) → or → order… → range → limit (awaited)
     * - status write: update → eq("id") → in("status", expected) (awaited)
     *
     * `writeResults` are returned in order by each status write; when empty,
     * every write returns APPLIED. Each write's fields, id filter and expected
     * statuses are recorded so tests can assert the conditional claim.
     */
    function queueWith(items: Record<string, unknown>[], writeResults: unknown[] = []) {
      const writes: RecordedWrite[] = [];
      let pending: Partial<RecordedWrite> | null = null;
      const query: any = {
        select: vi.fn(() => {
          pending = null;
          return query;
        }),
        in: vi.fn((field: string, values: unknown) => {
          if (!pending) return query;
          const write = { ...pending, expectedStatuses: values } as RecordedWrite;
          pending = null;
          expect(field).toBe("status");
          writes.push(write);
          return Promise.resolve(writeResults.length > 0 ? writeResults.shift() : APPLIED);
        }),
        or: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({ data: items, error: null }),
        update: vi.fn((fields: Record<string, unknown>) => {
          pending = { fields };
          return query;
        }),
        // The claim also filters on the retry state read; only the id is recorded.
        eq: vi.fn((field: string, value: unknown) => {
          if (field === "id" && pending) pending.id = value;
          return query;
        }),
        is: vi.fn().mockReturnThis(),
      };
      mockFrom.mockReturnValue(query);
      return { query, writes };
    }

    function eligible() {
      vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility).mockResolvedValue({
        eligible: true,
        confidence: 0.9,
        inferred_type: "string",
        reasoning: "synthetic",
      });
      vi.mocked(schemaRecommendationService.autoEnhanceSchema).mockResolvedValue(undefined);
    }

    it("parks an always failing item after three attempts and excludes it from later polls", async () => {
      const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
      const item = {
        id: "poison-item",
        entity_type: "example",
        fragment_key: "synthetic_field",
        user_id: null,
        frequency_count: 1,
        retry_count: 0,
        last_retry_at: null as string | null,
        status: "pending",
      };
      // A stateful row: the poll honours the status and retry filters, and a
      // status write lands only while the row is in one of the expected
      // statuses, reporting the affected-row count like the adapter does.
      let selectedStatuses: string[] = [];
      let retryLimit = Infinity;
      let pendingUpdate: { fields: Record<string, unknown>; id?: unknown } | null = null;
      const query: any = {
        select: vi.fn(() => {
          pendingUpdate = null;
          return query;
        }),
        in: vi.fn((_field: string, statuses: string[]) => {
          if (!pendingUpdate) {
            selectedStatuses = statuses;
            return query;
          }
          const { fields, id } = pendingUpdate;
          pendingUpdate = null;
          if (id !== item.id || !statuses.includes(item.status)) {
            return Promise.resolve({ data: null, error: null, count: 0 });
          }
          Object.assign(item, fields);
          return Promise.resolve({ data: null, error: null, count: 1 });
        }),
        or: vi.fn((conditions: string) => {
          retryLimit = Number(/retry_count\.lt\.(\d+)/.exec(conditions)?.[1]);
          return query;
        }),
        order: vi.fn().mockReturnThis(),
        range: vi.fn().mockReturnThis(),
        limit: vi.fn(async () => ({
          data:
            selectedStatuses.includes(item.status) && item.retry_count < retryLimit
              ? [{ ...item }]
              : [],
          error: null,
        })),
        update: vi.fn((fields: Record<string, unknown>) => {
          pendingUpdate = { fields };
          return query;
        }),
        eq: vi.fn((field: string, value: unknown) => {
          if (field === "id" && pendingUpdate) pendingUpdate.id = value;
          return query;
        }),
        is: vi.fn().mockReturnThis(),
      };
      mockFrom.mockReturnValue(query);
      vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility).mockRejectedValue(
        new Error("Synthetic failure")
      );

      for (let attempt = 1; attempt <= 3; attempt++) {
        if (attempt > 1) {
          item.last_retry_at = new Date(Date.now() - 120_000).toISOString();
        }
        const result = await processAutoEnhancementQueue();
        expect(result.failed).toBe(1);
        expect(item.retry_count).toBe(attempt);
        expect(item.status).toBe(attempt === 3 ? "dead" : "failed");
      }
      expect((await processAutoEnhancementQueue()).processed).toBe(0);
      item.status = "failed";
      expect((await processAutoEnhancementQueue()).processed).toBe(0);
      expect(query.or).toHaveBeenCalledWith("retry_count.is.null,retry_count.lt.3");
      expect(query.update).toHaveBeenCalledWith(
        expect.objectContaining({ error_message: "Synthetic failure" })
      );
      expect(
        logSpy.mock.calls.some((c) =>
          String(c[0]).includes("Failed to process item poison-item: Error: Synthetic failure")
        )
      ).toBe(true);
    });

    it("does not process a failed item again within its backoff window", async () => {
      const recentFailure = {
        id: "waiting-item",
        entity_type: "example",
        fragment_key: "synthetic_field",
        user_id: null,
        frequency_count: 1,
        retry_count: 1,
        last_retry_at: new Date().toISOString(),
        status: "failed",
      };
      const { writes } = queueWith([recentFailure]);

      expect((await processAutoEnhancementQueue()).processed).toBe(0);
      expect(writes).toEqual([]);
      expect(schemaRecommendationService.checkAutoEnhancementEligibility).not.toHaveBeenCalled();
    });

    it("parks a failed schema-lag repair job at the same retry limit", async () => {
      const item = {
        id: "repair-item",
        entity_type: "example",
        fragment_key: "__schema_lag_repair__",
        user_id: null,
        frequency_count: null,
        retry_count: 2,
        status: "failed",
        job_type: "schema_lag_repair",
        last_retry_at: new Date(Date.now() - 10 * 60_000).toISOString(),
      };
      const { writes } = queueWith([item]);

      expect((await processAutoEnhancementQueue()).failed).toBe(1);
      expect(writes[0]).toEqual({
        fields: { status: "processing" },
        id: "repair-item",
        expectedStatuses: ["failed"],
      });
      expect(writes[1].fields).toEqual(expect.objectContaining({ status: "dead", retry_count: 3 }));
      expect(writes[1].expectedStatuses).toEqual(["processing"]);
    });

    it("should return zeros when no pending items", async () => {
      queueWith([]);

      const result = await processAutoEnhancementQueue();

      expect(result).toEqual({
        processed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
        queue_read: "ok",
      });
    });

    it("should process eligible items successfully", async () => {
      const queueItem = {
        id: "queue-1",
        entity_type: "transaction",
        fragment_key: "new_field",
        user_id: "test-user",
        frequency_count: 5,
        retry_count: 0,
        status: "pending",
      };
      eligible();
      const { writes } = queueWith([queueItem]);

      const result = await processAutoEnhancementQueue();

      expect(result).toMatchObject({ processed: 1, succeeded: 1, failed: 0, skipped: 0 });
      // The claim is conditional on the id and the status this run read.
      expect(writes[0]).toEqual({
        fields: { status: "processing" },
        id: "queue-1",
        expectedStatuses: ["pending"],
      });
      // The completion is conditional on this run still holding the claim.
      expect(writes[1]).toEqual({
        fields: expect.objectContaining({ status: "completed", confidence_score: 0.9 }),
        id: "queue-1",
        expectedStatuses: ["processing"],
      });
      expect(writes).toHaveLength(2);
      expect(schemaRecommendationService.checkAutoEnhancementEligibility).toHaveBeenCalledWith({
        entity_type: "transaction",
        fragment_key: "new_field",
        user_id: "test-user",
      });
      expect(schemaRecommendationService.autoEnhanceSchema).toHaveBeenCalledWith({
        entity_type: "transaction",
        field_name: "new_field",
        field_type: "string",
        user_id: "test-user",
      });
    });

    it("should skip ineligible items", async () => {
      const queueItem = {
        id: "queue-2",
        entity_type: "transaction",
        fragment_key: "test_field",
        user_id: null,
        frequency_count: 1,
        retry_count: 0,
        status: "pending",
      };
      vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility).mockResolvedValue({
        eligible: false,
        confidence: 0.5,
        inferred_type: "string",
        reasoning: "Low frequency",
      });
      const { writes } = queueWith([queueItem]);

      const result = await processAutoEnhancementQueue();

      expect(result).toMatchObject({ processed: 1, succeeded: 0, failed: 0, skipped: 1 });
      expect(writes[1]).toEqual({
        fields: expect.objectContaining({ status: "skipped", error_message: "Low frequency" }),
        id: "queue-2",
        expectedStatuses: ["processing"],
      });
      expect(schemaRecommendationService.autoEnhanceSchema).not.toHaveBeenCalled();
    });

    it("should handle processing errors and retry", async () => {
      vi.spyOn(logger, "error").mockImplementation(() => {});
      const queueItem = {
        id: "queue-3",
        entity_type: "transaction",
        fragment_key: "error_field",
        user_id: null,
        frequency_count: 5,
        retry_count: 0,
        status: "pending",
      };
      eligible();
      vi.mocked(schemaRecommendationService.autoEnhanceSchema).mockRejectedValue(
        new Error("Enhancement failed")
      );
      const { writes } = queueWith([queueItem]);

      const result = await processAutoEnhancementQueue();

      expect(result).toMatchObject({ processed: 1, succeeded: 0, failed: 1, skipped: 0 });
      expect(writes[1]).toEqual({
        fields: expect.objectContaining({
          status: "failed",
          retry_count: 1,
          error_message: "Enhancement failed",
        }),
        id: "queue-3",
        expectedStatuses: ["processing"],
      });
    });

    it("marks an item dead on the failure that reaches the retry limit", async () => {
      vi.spyOn(logger, "error").mockImplementation(() => {});
      eligible();
      vi.mocked(schemaRecommendationService.autoEnhanceSchema).mockRejectedValue(
        new Error("Enhancement failed")
      );
      const { writes } = queueWith([
        {
          id: "last-try",
          entity_type: "transaction",
          fragment_key: "error_field",
          user_id: null,
          frequency_count: 5,
          retry_count: 2,
          last_retry_at: new Date(Date.now() - 10 * 60_000).toISOString(),
          status: "failed",
        },
      ]);

      expect((await processAutoEnhancementQueue()).failed).toBe(1);
      expect(writes[0].expectedStatuses).toEqual(["failed"]);
      expect(writes[1].fields).toEqual(expect.objectContaining({ status: "dead", retry_count: 3 }));
    });

    it("should process multiple items in batch", async () => {
      const queueItems = [
        {
          id: "queue-1",
          entity_type: "transaction",
          fragment_key: "field1",
          user_id: null,
          frequency_count: 5,
          retry_count: 0,
          status: "pending",
        },
        {
          id: "queue-2",
          entity_type: "transaction",
          fragment_key: "field2",
          user_id: null,
          frequency_count: 5,
          retry_count: 0,
          status: "pending",
        },
      ];
      eligible();
      const { writes } = queueWith(queueItems);

      const result = await processAutoEnhancementQueue();

      expect(result).toMatchObject({ processed: 2, succeeded: 2, failed: 0, skipped: 0 });
      // Each item: one claim by id, then one completion by id.
      expect(writes.map((w) => [w.id, w.fields.status])).toEqual([
        ["queue-1", "processing"],
        ["queue-1", "completed"],
        ["queue-2", "processing"],
        ["queue-2", "completed"],
      ]);
    });

    describe("conditional claim", () => {
      const pendingItem = {
        id: "contested-item",
        entity_type: "example",
        fragment_key: "synthetic_field",
        user_id: null,
        frequency_count: 5,
        retry_count: 0,
        status: "pending",
      };

      it("skips an item another worker claimed first (zero rows changed)", async () => {
        const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        eligible();
        const { writes } = queueWith([{ ...pendingItem }], [NOT_APPLIED]);

        const result = await processAutoEnhancementQueue();

        expect(result).toMatchObject({ processed: 0, succeeded: 0, failed: 0, skipped: 1 });
        expect(writes).toHaveLength(1);
        expect(schemaRecommendationService.checkAutoEnhancementEligibility).not.toHaveBeenCalled();
        expect(schemaRecommendationService.autoEnhanceSchema).not.toHaveBeenCalled();
        expect(
          logSpy.mock.calls.some((c: unknown[]) =>
            String(c[0]).includes("Item contested-item was claimed by another worker")
          )
        ).toBe(true);
      });

      it("does not claim when the write reports no affected-row count", async () => {
        vi.spyOn(logger, "error").mockImplementation(() => {});
        eligible();
        queueWith([{ ...pendingItem }], [{ data: null, error: null }]);

        expect((await processAutoEnhancementQueue()).skipped).toBe(1);
        expect(schemaRecommendationService.checkAutoEnhancementEligibility).not.toHaveBeenCalled();
      });

      it("does not claim when the write changed more than one row", async () => {
        vi.spyOn(logger, "error").mockImplementation(() => {});
        eligible();
        queueWith([{ ...pendingItem }], [{ data: null, error: null, count: 2 }]);

        expect((await processAutoEnhancementQueue()).skipped).toBe(1);
        expect(schemaRecommendationService.checkAutoEnhancementEligibility).not.toHaveBeenCalled();
      });

      it("does not claim when the write throws", async () => {
        vi.spyOn(logger, "error").mockImplementation(() => {});
        eligible();
        const { query } = queueWith([{ ...pendingItem }]);
        const select = query.in.getMockImplementation();
        let thrown = false;
        query.in.mockImplementation((field: string, values: unknown) => {
          const result = select(field, values);
          if (result !== query && !thrown) {
            thrown = true;
            return Promise.reject(new Error("synthetic adapter failure"));
          }
          return result;
        });

        expect((await processAutoEnhancementQueue()).skipped).toBe(1);
        expect(schemaRecommendationService.checkAutoEnhancementEligibility).not.toHaveBeenCalled();
      });

      it("counts a completion that no longer matches 'processing' as failed, not succeeded", async () => {
        const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        eligible();
        const { writes } = queueWith([{ ...pendingItem }], [APPLIED, NOT_APPLIED]);

        const result = await processAutoEnhancementQueue();

        expect(result).toMatchObject({ processed: 1, succeeded: 0, failed: 1, skipped: 0 });
        expect(writes).toHaveLength(2);
        expect(
          logSpy.mock.calls.some((c: unknown[]) =>
            String(c[0]).includes("Outcome unknown for item contested-item")
          )
        ).toBe(true);
      });
    });

    describe("queue status writes that return { error }", () => {
      const pendingItem = {
        id: "write-fail-item",
        entity_type: "example",
        fragment_key: "synthetic_field",
        user_id: null,
        frequency_count: 5,
        retry_count: 0,
        status: "pending",
      };

      function unknownOutcomeLogs(logSpy: ReturnType<typeof vi.spyOn>) {
        return logSpy.mock.calls.filter((c: unknown[]) =>
          String(c[0]).includes("Outcome unknown for item write-fail-item")
        );
      }

      it("skips the item and does no work when the processing claim fails", async () => {
        const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        eligible();
        const { writes } = queueWith([{ ...pendingItem }], [WRITE_ERROR]);

        const result = await processAutoEnhancementQueue();

        expect(result).toMatchObject({ processed: 0, succeeded: 0, failed: 0, skipped: 1 });
        expect(writes.map((w) => w.fields)).toEqual([{ status: "processing" }]);
        expect(schemaRecommendationService.checkAutoEnhancementEligibility).not.toHaveBeenCalled();
        expect(schemaRecommendationService.autoEnhanceSchema).not.toHaveBeenCalled();
        expect(
          logSpy.mock.calls.some((c: unknown[]) =>
            String(c[0]).includes("Could not claim item write-fail-item")
          )
        ).toBe(true);
      });

      it("treats a failed claim that returns no result as not claimed", async () => {
        vi.spyOn(logger, "error").mockImplementation(() => {});
        eligible();
        queueWith([{ ...pendingItem }], [undefined]);

        expect((await processAutoEnhancementQueue()).skipped).toBe(1);
        expect(schemaRecommendationService.checkAutoEnhancementEligibility).not.toHaveBeenCalled();
      });

      it("logs an unknown outcome once when the retry-state write fails", async () => {
        const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility).mockRejectedValue(
          new Error("Synthetic failure")
        );
        const { writes } = queueWith([{ ...pendingItem }], [APPLIED, WRITE_ERROR]);

        const result = await processAutoEnhancementQueue();

        expect(result.failed).toBe(1);
        // The claim landed first, so the row is "processing", which the poll
        // never selects: it cannot be retried without its retry increment.
        expect(writes[0].fields).toEqual({ status: "processing" });
        expect(writes[1].fields).toEqual(
          expect.objectContaining({ status: "failed", retry_count: 1 })
        );
        expect(unknownOutcomeLogs(logSpy)).toHaveLength(1);
        expect(String(unknownOutcomeLogs(logSpy)[0][0])).toContain("status failed");
      });

      it("reports an unknown outcome, not success, when the completed write fails", async () => {
        const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        eligible();
        const { writes } = queueWith([{ ...pendingItem }], [APPLIED, WRITE_ERROR]);

        const result = await processAutoEnhancementQueue();

        expect(result).toMatchObject({ processed: 1, succeeded: 0, failed: 1, skipped: 0 });
        // No retry-state write follows: the schema change already ran.
        expect(writes).toHaveLength(2);
        expect(unknownOutcomeLogs(logSpy)).toHaveLength(1);
      });

      it("logs an unknown outcome when the skipped write fails", async () => {
        const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility).mockResolvedValue({
          eligible: false,
          confidence: 0.1,
          inferred_type: "string",
          reasoning: "synthetic",
        });
        queueWith([{ ...pendingItem }], [APPLIED, WRITE_ERROR]);

        expect(await processAutoEnhancementQueue()).toMatchObject({ failed: 1, skipped: 0 });
        expect(unknownOutcomeLogs(logSpy)).toHaveLength(1);
        expect(String(unknownOutcomeLogs(logSpy)[0][0])).toContain("status skipped");
      });

      it("logs an unknown outcome when a schema-lag repair's retry-state write fails", async () => {
        const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        const { writes } = queueWith(
          [{ ...pendingItem, job_type: "schema_lag_repair", retry_count: 1, status: "pending" }],
          [APPLIED, WRITE_ERROR]
        );

        const result = await processAutoEnhancementQueue();

        expect(result.failed).toBe(1);
        expect(writes[1].fields).toEqual(
          expect.objectContaining({ status: "failed", retry_count: 2 })
        );
        expect(unknownOutcomeLogs(logSpy)).toHaveLength(1);
        // Exactly one log line for the item's outcome: no "marked dead" line.
        expect(logSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes("marked dead"))).toBe(
          false
        );
      });

      it("counts a schema-lag repair's failed no-op completion write as failed", async () => {
        const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        const { auditEntityType } = await import("../../src/services/schema_lag_repair.js");
        vi.mocked(auditEntityType).mockResolvedValueOnce({ misfiled_fields: [] } as any);
        queueWith(
          [{ ...pendingItem, job_type: "schema_lag_repair", status: "pending" }],
          [APPLIED, WRITE_ERROR]
        );

        expect(await processAutoEnhancementQueue()).toMatchObject({ failed: 1, skipped: 0 });
        expect(unknownOutcomeLogs(logSpy)).toHaveLength(1);
        expect(String(unknownOutcomeLogs(logSpy)[0][0])).toContain("status completed");
      });
    });

    it("should handle fetch errors gracefully", async () => {
      const { query } = queueWith([]);
      query.limit.mockResolvedValue({ data: null, error: { message: "Database error" } });

      const result = await processAutoEnhancementQueue();

      expect(result).toEqual({
        processed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
        queue_read: "unknown",
      });
    });
  });

  describe("startAutoEnhancementProcessor", () => {
    it("should start processor and return cleanup function", () => {
      vi.useFakeTimers();

      // Mock the processAutoEnhancementQueue function
      vi.spyOn(
        {
          processAutoEnhancementQueue,
        },
        "processAutoEnhancementQueue"
      ).mockResolvedValue({
        processed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
      });

      const cleanup = startAutoEnhancementProcessor(1000);

      expect(cleanup).toBeDefined();
      expect(typeof cleanup).toBe("function");

      // Advance timer
      vi.advanceTimersByTime(1000);

      cleanup();
      vi.useRealTimers();
    });
  });

  describe("cleanupOldQueueItems", () => {
    it("should delete old completed items", async () => {
      const mockDeleteQuery = {
        delete: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        lt: vi.fn().mockReturnThis(),
        select: vi.fn().mockResolvedValue({
          data: [{ id: "old-1" }, { id: "old-2" }],
          error: null,
        }),
      };

      mockFrom.mockReturnValue(mockDeleteQuery);

      const result = await cleanupOldQueueItems(7);

      expect(result).toBe(2);
      expect(mockDeleteQuery.in).toHaveBeenCalledWith("status", ["completed", "skipped"]);
    });

    it("should return 0 on error", async () => {
      const mockDeleteQuery = {
        delete: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        lt: vi.fn().mockReturnThis(),
        select: vi.fn().mockResolvedValue({
          data: null,
          error: { message: "Delete failed" },
        }),
      };

      mockFrom.mockReturnValue(mockDeleteQuery);

      const result = await cleanupOldQueueItems(7);

      expect(result).toBe(0);
    });

    it("should use default daysToKeep of 7", async () => {
      const mockDeleteQuery = {
        delete: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        lt: vi.fn().mockReturnThis(),
        select: vi.fn().mockResolvedValue({
          data: [],
          error: null,
        }),
      };

      mockFrom.mockReturnValue(mockDeleteQuery);

      await cleanupOldQueueItems();

      expect(mockDeleteQuery.lt).toHaveBeenCalled();
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - 7);
      // Verify the date is approximately correct (within 1 second)
      const calledDate = new Date(mockDeleteQuery.lt.mock.calls[0][1] as string);
      expect(Math.abs(calledDate.getTime() - cutoffDate.getTime())).toBeLessThan(1000);
    });
  });
});
