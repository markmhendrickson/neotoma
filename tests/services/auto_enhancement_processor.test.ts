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
      let selectedStatuses: string[] = [];
      let retryLimit = Infinity;
      const query = {
        select: vi.fn().mockReturnThis(),
        in: vi.fn((_field: string, statuses: string[]) => {
          selectedStatuses = statuses;
          return query;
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
          Object.assign(item, fields);
          return query;
        }),
        eq: vi.fn(async () => ({ error: null })),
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
      expect(JSON.stringify(logSpy.mock.calls)).not.toContain("Synthetic failure");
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
      const query = {
        select: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({ data: [recentFailure], error: null }),
      };
      mockFrom.mockReturnValue(query);

      expect((await processAutoEnhancementQueue()).processed).toBe(0);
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
        last_retry_at: null,
      };
      const query = {
        select: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({ data: [item], error: null }),
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockResolvedValue({ error: null }),
      };
      mockFrom.mockReturnValue(query);

      expect((await processAutoEnhancementQueue()).failed).toBe(1);
      expect(query.update).toHaveBeenCalledWith(
        expect.objectContaining({ status: "dead", retry_count: 3 })
      );
    });

    it("should return zeros when no pending items", async () => {
      const mockQuery = {
        select: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({
          data: [],
          error: null,
        }),
      };
      mockFrom.mockReturnValue(mockQuery);

      const result = await processAutoEnhancementQueue();

      expect(result).toEqual({
        processed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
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
      };

      // Mock queue fetch
      const mockSelectQuery = {
        select: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({
          data: [queueItem],
          error: null,
        }),
      };

      // Mock status update to processing
      const mockUpdateProcessing = {
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockResolvedValue({ error: null }),
      };

      // Mock eligibility check
      vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility).mockResolvedValue({
        eligible: true,
        confidence: 0.9,
        inferred_type: "string",
        reasoning: "High confidence field",
      });

      // Mock auto-enhance
      vi.mocked(schemaRecommendationService.autoEnhanceSchema).mockResolvedValue(undefined);

      // Mock status update to completed
      const mockUpdateCompleted = {
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockResolvedValue({ error: null }),
      };

      mockFrom
        .mockReturnValueOnce(mockSelectQuery)
        .mockReturnValueOnce(mockUpdateProcessing)
        .mockReturnValueOnce(mockUpdateCompleted);

      const result = await processAutoEnhancementQueue();

      expect(result.processed).toBe(1);
      expect(result.succeeded).toBe(1);
      expect(result.failed).toBe(0);
      expect(result.skipped).toBe(0);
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
      };

      const mockSelectQuery = {
        select: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({
          data: [queueItem],
          error: null,
        }),
      };

      const mockUpdateProcessing = {
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockResolvedValue({ error: null }),
      };

      const mockUpdateSkipped = {
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockResolvedValue({ error: null }),
      };

      vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility).mockResolvedValue({
        eligible: false,
        confidence: 0.5,
        inferred_type: "string",
        reasoning: "Low frequency",
      });

      mockFrom
        .mockReturnValueOnce(mockSelectQuery)
        .mockReturnValueOnce(mockUpdateProcessing)
        .mockReturnValueOnce(mockUpdateSkipped);

      const result = await processAutoEnhancementQueue();

      expect(result.processed).toBe(1);
      expect(result.succeeded).toBe(0);
      expect(result.failed).toBe(0);
      expect(result.skipped).toBe(1);
      expect(schemaRecommendationService.autoEnhanceSchema).not.toHaveBeenCalled();
    });

    it("should handle processing errors and retry", async () => {
      const queueItem = {
        id: "queue-3",
        entity_type: "transaction",
        fragment_key: "error_field",
        user_id: null,
        frequency_count: 5,
        retry_count: 0,
      };

      const mockSelectQuery = {
        select: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({
          data: [queueItem],
          error: null,
        }),
      };

      const mockUpdateProcessing = {
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockResolvedValue({ error: null }),
      };

      const mockUpdateFailed = {
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockResolvedValue({ error: null }),
      };

      vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility).mockResolvedValue({
        eligible: true,
        confidence: 0.9,
        inferred_type: "string",
        reasoning: "High confidence",
      });

      vi.mocked(schemaRecommendationService.autoEnhanceSchema).mockRejectedValue(
        new Error("Enhancement failed")
      );

      mockFrom
        .mockReturnValueOnce(mockSelectQuery)
        .mockReturnValueOnce(mockUpdateProcessing)
        .mockReturnValueOnce(mockUpdateFailed);

      const result = await processAutoEnhancementQueue();

      expect(result.processed).toBe(1);
      expect(result.succeeded).toBe(0);
      expect(result.failed).toBe(1);
      expect(result.skipped).toBe(0);
      expect(mockUpdateFailed.update).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "failed",
          retry_count: 1,
          error_message: "Enhancement failed",
        })
      );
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
        },
        {
          id: "queue-2",
          entity_type: "transaction",
          fragment_key: "field2",
          user_id: null,
          frequency_count: 5,
          retry_count: 0,
        },
      ];

      const mockSelectQuery = {
        select: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({
          data: queueItems,
          error: null,
        }),
      };

      const createChainableUpdate = () => ({
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockResolvedValue({ error: null }),
      });

      vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility).mockResolvedValue({
        eligible: true,
        confidence: 0.9,
        inferred_type: "string",
        reasoning: "High confidence",
      });

      vi.mocked(schemaRecommendationService.autoEnhanceSchema).mockResolvedValue(undefined);

      // Setup mocks for 2 items × 3 calls each (select, update processing, update completed)
      mockFrom
        .mockReturnValueOnce(mockSelectQuery)
        .mockReturnValueOnce(createChainableUpdate()) // item 1: processing
        .mockReturnValueOnce(createChainableUpdate()) // item 1: completed
        .mockReturnValueOnce(createChainableUpdate()) // item 2: processing
        .mockReturnValueOnce(createChainableUpdate()); // item 2: completed

      const result = await processAutoEnhancementQueue();

      expect(result.processed).toBe(2);
      expect(result.succeeded).toBe(2);
      expect(result.failed).toBe(0);
      expect(result.skipped).toBe(0);
    });

    describe("queue status writes that return { error }", () => {
      const WRITE_ERROR = { error: { message: "synthetic write failure" } };

      /**
       * One query object for every db.from call. `writeResults` are returned
       * in order by each `.eq()` that ends an update; the fields of every
       * update are recorded so tests can see which writes were attempted.
       */
      function queueWith(item: Record<string, unknown>, writeResults: unknown[]) {
        const updates: Record<string, unknown>[] = [];
        const query: any = {
          select: vi.fn().mockReturnThis(),
          in: vi.fn().mockReturnThis(),
          or: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          range: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue({ data: [item], error: null }),
          update: vi.fn((fields: Record<string, unknown>) => {
            updates.push(fields);
            return query;
          }),
          eq: vi.fn(async () => (writeResults.length > 0 ? writeResults.shift() : { error: null })),
        };
        mockFrom.mockReturnValue(query);
        return updates;
      }

      const pendingItem = {
        id: "write-fail-item",
        entity_type: "example",
        fragment_key: "synthetic_field",
        user_id: null,
        frequency_count: 5,
        retry_count: 0,
        status: "pending",
      };

      function eligible() {
        vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility).mockResolvedValue({
          eligible: true,
          confidence: 0.9,
          inferred_type: "string",
          reasoning: "synthetic",
        });
        vi.mocked(schemaRecommendationService.autoEnhanceSchema).mockResolvedValue(undefined);
      }

      function unknownOutcomeLogs(logSpy: ReturnType<typeof vi.spyOn>) {
        return logSpy.mock.calls.filter((c: unknown[]) =>
          String(c[0]).includes("Outcome unknown for item write-fail-item")
        );
      }

      it("skips the item and does no work when the processing claim fails", async () => {
        const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        eligible();
        const updates = queueWith({ ...pendingItem }, [WRITE_ERROR]);

        const result = await processAutoEnhancementQueue();

        expect(result).toEqual({ processed: 0, succeeded: 0, failed: 0, skipped: 1 });
        expect(updates).toEqual([{ status: "processing" }]);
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
        queueWith({ ...pendingItem }, [undefined]);

        expect((await processAutoEnhancementQueue()).skipped).toBe(1);
        expect(schemaRecommendationService.checkAutoEnhancementEligibility).not.toHaveBeenCalled();
      });

      it("logs an unknown outcome once when the retry-state write fails", async () => {
        const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        vi.mocked(schemaRecommendationService.checkAutoEnhancementEligibility).mockRejectedValue(
          new Error("Synthetic failure")
        );
        const updates = queueWith({ ...pendingItem }, [{ error: null }, WRITE_ERROR]);

        const result = await processAutoEnhancementQueue();

        expect(result.failed).toBe(1);
        // The claim landed first, so the row is "processing", which the poll
        // never selects: it cannot be retried without its retry increment.
        expect(updates[0]).toEqual({ status: "processing" });
        expect(updates[1]).toEqual(expect.objectContaining({ status: "failed", retry_count: 1 }));
        expect(unknownOutcomeLogs(logSpy)).toHaveLength(1);
        expect(String(unknownOutcomeLogs(logSpy)[0][0])).toContain("status failed");
      });

      it("reports an unknown outcome, not success, when the completed write fails", async () => {
        const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        eligible();
        const updates = queueWith({ ...pendingItem }, [{ error: null }, WRITE_ERROR]);

        const result = await processAutoEnhancementQueue();

        expect(result).toEqual({ processed: 1, succeeded: 0, failed: 1, skipped: 0 });
        // No retry-state write follows: the schema change already ran.
        expect(updates).toHaveLength(2);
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
        queueWith({ ...pendingItem }, [{ error: null }, WRITE_ERROR]);

        expect(await processAutoEnhancementQueue()).toMatchObject({ failed: 1, skipped: 0 });
        expect(unknownOutcomeLogs(logSpy)).toHaveLength(1);
        expect(String(unknownOutcomeLogs(logSpy)[0][0])).toContain("status skipped");
      });

      it("logs an unknown outcome when a schema-lag repair's retry-state write fails", async () => {
        const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        const updates = queueWith(
          { ...pendingItem, job_type: "schema_lag_repair", retry_count: 1, status: "pending" },
          [{ error: null }, WRITE_ERROR]
        );

        const result = await processAutoEnhancementQueue();

        expect(result.failed).toBe(1);
        expect(updates[1]).toEqual(expect.objectContaining({ status: "failed", retry_count: 2 }));
        expect(unknownOutcomeLogs(logSpy)).toHaveLength(1);
        // Exactly one log line for the item's outcome: no "marked dead" line.
        expect(logSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes("marked dead"))).toBe(
          false
        );
      });

      it("logs an unknown outcome when a schema-lag repair's no-op completion write fails", async () => {
        const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
        const { auditEntityType } = await import("../../src/services/schema_lag_repair.js");
        vi.mocked(auditEntityType).mockResolvedValueOnce({ misfiled_fields: [] } as any);
        queueWith({ ...pendingItem, job_type: "schema_lag_repair", status: "pending" }, [
          { error: null },
          WRITE_ERROR,
        ]);

        expect((await processAutoEnhancementQueue()).skipped).toBe(1);
        expect(unknownOutcomeLogs(logSpy)).toHaveLength(1);
        expect(String(unknownOutcomeLogs(logSpy)[0][0])).toContain("status completed");
      });
    });

    it("should handle fetch errors gracefully", async () => {
      const mockSelectQuery = {
        select: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({
          data: null,
          error: { message: "Database error" },
        }),
      };

      mockFrom.mockReturnValue(mockSelectQuery);

      const result = await processAutoEnhancementQueue();

      expect(result).toEqual({
        processed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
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
