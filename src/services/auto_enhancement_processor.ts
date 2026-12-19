/**
 * Auto-Enhancement Processor
 *
 * Background processor that handles the auto_enhancement_queue table.
 * Processes queued fields for auto-enhancement in batches to avoid blocking storage operations.
 */

import { db } from "../db.js";
import { schemaRecommendationService } from "./schema_recommendation.js";
import { schemaRegistry } from "./schema_registry.js";
import { logger } from "../utils/logger.js";

export interface QueueItem {
  id: string;
  entity_type: string;
  fragment_key: string;
  user_id: string | null;
  frequency_count: number | null;
  retry_count: number;
  status: string;
  last_retry_at?: string | null;
  job_type?: string | null;
}

const MAX_RETRIES = 3;
const BATCH_SIZE = 10;
const RETRY_BACKOFF_MS = 30_000;

/**
 * Write a status change for one queue row and report whether it landed.
 *
 * The adapter reports a failed write as `{ error }` rather than throwing, so a
 * caller that ignores the result cannot tell a recorded outcome from a lost
 * one. A missing result counts as failed: the outcome is unknown either way.
 * A thrown error is folded into the same `false` so every caller has one
 * branch to handle.
 */
async function writeQueueRow(itemId: string, fields: Record<string, unknown>): Promise<boolean> {
  try {
    const result = await db.from("auto_enhancement_queue").update(fields).eq("id", itemId);
    return !!result && !result.error;
  } catch {
    return false;
  }
}

/** Log, once per item, that a status write failed after work was done. */
function logUnknownOutcome(itemId: string, status: unknown): void {
  logger.error(
    `[AUTO_ENHANCE_QUEUE] Outcome unknown for item ${itemId}: could not record status ${String(status)}`
  );
}

/**
 * Process auto-enhancement queue (runs every 30 seconds)
 */
export async function processAutoEnhancementQueue(): Promise<{
  processed: number;
  succeeded: number;
  failed: number;
  skipped: number;
}> {
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;

  try {
    // 1. Get pending items (limit 10 per run)
    const { data: pendingItems, error: fetchError } = await db
      .from("auto_enhancement_queue")
      .select("*")
      .in("status", ["pending", "failed"])
      // A row whose retry_count is NULL (column added without a default) has
      // not been tried yet; `NULL < n` is never true, so select it explicitly.
      .or(`retry_count.is.null,retry_count.lt.${MAX_RETRIES}`)
      .order("priority", { ascending: true })
      .order("created_at", { ascending: true })
      .limit(BATCH_SIZE);

    if (fetchError || !pendingItems || pendingItems.length === 0) {
      return { processed: 0, succeeded: 0, failed: 0, skipped: 0 };
    }

    logger.error(`[AUTO_ENHANCE_QUEUE] Processing ${pendingItems.length} items`);

    // 2. Process each item
    for (const item of pendingItems as QueueItem[]) {
      if (
        item.status === "failed" &&
        item.last_retry_at &&
        Date.parse(item.last_retry_at) + RETRY_BACKOFF_MS * 2 ** Math.max(0, item.retry_count - 1) >
          Date.now()
      ) {
        continue;
      }

      // Claim the item before doing any work. If the claim did not land, the
      // row is still pending or failed and the next poll would pick it up
      // again, so doing the work now could run it twice. Skip it instead.
      if (!(await writeQueueRow(item.id, { status: "processing" }))) {
        logger.error(`[AUTO_ENHANCE_QUEUE] Could not claim item ${item.id}; skipping it this run`);
        skipped++;
        continue;
      }
      processed++;

      try {
        // Schema-lag repair jobs take a separate path from auto-enhancement.
        if (item.job_type === "schema_lag_repair") {
          const { auditEntityType, repairEntityType } = await import("./schema_lag_repair.js");
          const audit = await auditEntityType(item.entity_type, item.user_id);
          const runId = `schema_lag_bg_${new Date().toISOString()}`;

          if (!audit || audit.misfiled_fields.length === 0) {
            const recorded = await writeQueueRow(item.id, {
              status: "completed",
              processed_at: new Date().toISOString(),
              error_message: "no misfiled fragments found",
            });
            if (!recorded) logUnknownOutcome(item.id, "completed");
            skipped++;
            continue;
          }

          const { inserted, recomputed, errors } = await repairEntityType(
            item.entity_type,
            item.user_id,
            runId,
            audit.misfiled_fields
          );

          const repairFailed = errors.length > 0 && inserted === 0;
          const retryCount = (item.retry_count || 0) + (repairFailed ? 1 : 0);

          const repairStatus = repairFailed
            ? retryCount < MAX_RETRIES
              ? "failed"
              : "dead"
            : "completed";
          const repairRecorded = await writeQueueRow(item.id, {
            status: repairStatus,
            retry_count: retryCount,
            last_retry_at: repairFailed ? new Date().toISOString() : null,
            processed_at: new Date().toISOString(),
            error_message: errors.length > 0 ? errors.join("; ") : null,
          });

          logger.error(
            `[AUTO_ENHANCE_QUEUE] schema_lag_repair ${item.entity_type}: inserted=${inserted}, recomputed=${recomputed}, errors=${errors.length}`
          );
          if (!repairRecorded) {
            // The row keeps the "processing" status from the claim, which the
            // poll never selects, so it cannot be retried without the increment.
            logUnknownOutcome(item.id, repairStatus);
            failed++;
          } else if (repairFailed) {
            failed++;
            if (retryCount >= MAX_RETRIES) {
              logger.error(
                `[AUTO_ENHANCE_QUEUE] Item ${item.id} marked dead after ${retryCount} attempts`
              );
            }
          } else {
            succeeded++;
          }
          continue;
        }

        // Check eligibility
        // Pass user_id as-is (could be UUID string or null)
        // The eligibility check will handle default UUID conversion
        const eligibility = await schemaRecommendationService.checkAutoEnhancementEligibility({
          entity_type: item.entity_type,
          fragment_key: item.fragment_key,
          user_id: item.user_id || undefined,
        });

        if (!eligibility.eligible) {
          // Mark as skipped
          const recorded = await writeQueueRow(item.id, {
            status: "skipped",
            processed_at: new Date().toISOString(),
            error_message: eligibility.reasoning,
          });
          if (!recorded) logUnknownOutcome(item.id, "skipped");

          skipped++;
          continue;
        }

        // Create recommendation record
        await schemaRecommendationService.autoEnhanceSchema({
          entity_type: item.entity_type,
          field_name: item.fragment_key,
          field_type: eligibility.inferred_type || "string",
          user_id: item.user_id || undefined,
          converter_suggestion: eligibility.converter_suggestion,
        });

        // Actually update the schema - handle both add_fields and add_converters
        if (eligibility.converter_suggestion) {
          // Add converter to existing field
          await schemaRegistry.updateSchemaIncremental({
            entity_type: item.entity_type,
            converters_to_add: [
              {
                field_name: item.fragment_key,
                converter: eligibility.converter_suggestion,
              },
            ],
            user_id: item.user_id || undefined,
            user_specific: !!item.user_id,
            activate: true, // Activate immediately so new data uses updated schema
            migrate_existing: true, // Migrate raw_fragments to observations for existing data
          });
        } else {
          // Add new field
          await schemaRegistry.updateSchemaIncremental({
            entity_type: item.entity_type,
            fields_to_add: [
              {
                field_name: item.fragment_key,
                field_type: eligibility.inferred_type || "string",
                required: false,
              },
            ],
            user_id: item.user_id || undefined,
            user_specific: !!item.user_id,
            activate: true, // Activate immediately so new data uses updated schema
            migrate_existing: true, // Migrate raw_fragments to observations for existing data
          });
        }

        // Mark as completed. The schema change has already been applied, so
        // a failed write here is an unknown outcome, not a retryable failure:
        // the row stays "processing" and the poll does not select it again.
        const completedRecorded = await writeQueueRow(item.id, {
          status: "completed",
          processed_at: new Date().toISOString(),
          confidence_score: eligibility.confidence,
        });
        if (!completedRecorded) {
          logUnknownOutcome(item.id, "completed");
          failed++;
          continue;
        }

        succeeded++;
        logger.error(
          `[AUTO_ENHANCE_QUEUE] Successfully enhanced ${item.entity_type}.${item.fragment_key} and updated schema`
        );
      } catch (error: any) {
        failed++;
        const failureReason = error instanceof Error ? error.message : String(error);
        logger.error(
          `[AUTO_ENHANCE_QUEUE] Failed to process item ${item.id}: ${error instanceof Error ? error.name : "Error"}`
        );

        // Update retry count and mark as failed
        const retryCount = (item.retry_count || 0) + 1;
        const retryStatus = retryCount < MAX_RETRIES ? "failed" : "dead";
        const recorded = await writeQueueRow(item.id, {
          status: retryStatus,
          retry_count: retryCount,
          last_retry_at: new Date().toISOString(),
          error_message: failureReason,
        });
        if (!recorded) {
          // The claim already moved the row to "processing", which the poll
          // never selects, so a lost retry-state write cannot make the item
          // selectable again without its retry increment.
          logUnknownOutcome(item.id, retryStatus);
        } else if (retryCount >= MAX_RETRIES) {
          logger.error(
            `[AUTO_ENHANCE_QUEUE] Item ${item.id} marked dead after ${retryCount} attempts`
          );
        }
      }
    }

    logger.error(
      `[AUTO_ENHANCE_QUEUE] Processed: ${processed}, Succeeded: ${succeeded}, Failed: ${failed}, Skipped: ${skipped}`
    );

    return { processed, succeeded, failed, skipped };
  } catch (error: any) {
    logger.error(`[AUTO_ENHANCE_QUEUE] Error processing queue:`, error.message);
    return { processed, succeeded, failed, skipped };
  }
}

/**
 * The one process-wide processor timer, or null when it is not running.
 *
 * The queue is global: `processAutoEnhancementQueue` reads every pending row
 * regardless of which user or session queued it. So one timer per process does
 * all the work there is. Starting one per MCP session (as `NeotomaServer.runHTTP`
 * used to) only multiplied identical DB polls, and since sessions never stopped
 * theirs, a long-lived HTTP server accumulated one 30 s timer per session ever
 * opened.
 */
let sharedTimer: ReturnType<typeof setInterval> | null = null;
let tickRunning = false;

/**
 * Ensure the auto-enhancement processor is running (process-wide singleton).
 *
 * The first call starts the interval; later calls are no-ops and return the
 * same stop function, so callers may invoke this once per session safely. The
 * processor deliberately outlives any single session: queue rows are also
 * written by REST stores, so it must keep running when no MCP session is open.
 *
 * Returns a function that stops the shared processor. Only process shutdown
 * and tests should call it; a session closing must not.
 */
export function startAutoEnhancementProcessor(intervalMs: number = 30000): () => void {
  if (sharedTimer) {
    return stopAutoEnhancementProcessor;
  }

  logger.info(`[AUTO_ENHANCE_QUEUE] Starting processor (interval: ${intervalMs}ms)`);

  sharedTimer = setInterval(async () => {
    if (tickRunning) return;
    tickRunning = true;
    try {
      await processAutoEnhancementQueue();
    } catch (error: any) {
      logger.error(`[AUTO_ENHANCE_QUEUE] Processor error:`, error.message);
    } finally {
      tickRunning = false;
    }
  }, intervalMs);

  return stopAutoEnhancementProcessor;
}

/**
 * Stop the process-wide auto-enhancement processor, if running. Idempotent.
 */
export function stopAutoEnhancementProcessor(): void {
  if (!sharedTimer) return;
  clearInterval(sharedTimer);
  sharedTimer = null;
  logger.error(`[AUTO_ENHANCE_QUEUE] Processor stopped`);
}

/** Whether the process-wide auto-enhancement processor is running. */
export function isAutoEnhancementProcessorRunning(): boolean {
  return sharedTimer !== null;
}

/**
 * Clean up old completed/skipped queue items (run periodically)
 */
export async function cleanupOldQueueItems(daysToKeep: number = 7): Promise<number> {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);

  const { data, error } = await db
    .from("auto_enhancement_queue")
    .delete()
    .in("status", ["completed", "skipped"])
    .lt("processed_at", cutoffDate.toISOString())
    .select("id");

  if (error) {
    logger.error(`[AUTO_ENHANCE_QUEUE] Cleanup error:`, error.message);
    return 0;
  }

  const deletedCount = data?.length || 0;
  logger.error(`[AUTO_ENHANCE_QUEUE] Cleaned up ${deletedCount} old queue items`);
  return deletedCount;
}
