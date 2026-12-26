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
/** Status a claimed row holds while this run works on it. */
const PROCESSING = ["processing"] as const;

/**
 * Outcome of a conditional queue status write.
 *
 * - `applied`: exactly one row was in the expected status and was changed.
 * - `not_applied`: no row matched, so another worker moved the row first.
 * - `error`: the write failed or its affected-row count is unknown.
 */
type QueueWriteOutcome = "applied" | "not_applied" | "error";

/**
 * Change one queue row, but only while it is still in one of `expectedStatuses`.
 *
 * Every status write on the queue goes through here so that no write can
 * overwrite a transition made by a concurrent worker. The adapter reports a
 * failed write as `{ error }` rather than throwing, and a thrown error is
 * folded into the same `error` outcome so every caller has one branch for it.
 * A result without a numeric affected-row count is also `error`: the write
 * cannot be shown to have landed exactly once. `expectedValues` adds further
 * columns that must still hold the values this worker read.
 */
async function writeQueueRow(
  itemId: string,
  expectedStatuses: readonly string[],
  fields: Record<string, unknown>,
  expectedValues: Record<string, unknown> = {}
): Promise<QueueWriteOutcome> {
  try {
    let query: any = db.from("auto_enhancement_queue").update(fields).eq("id", itemId);
    // Extra columns the row must still hold; NULL is matched with IS NULL.
    for (const [column, value] of Object.entries(expectedValues)) {
      query =
        value === null || value === undefined ? query.is(column, null) : query.eq(column, value);
    }
    const result = await query.in("status", [...expectedStatuses]);
    if (!result || result.error || typeof result.count !== "number") return "error";
    if (result.count === 1) return "applied";
    if (result.count === 0) return "not_applied";
    return "error";
  } catch {
    return "error";
  }
}

/** Log, once per item, that a status write did not land after work was done. */
function logUnknownOutcome(itemId: string, status: unknown): void {
  logger.error(
    `[AUTO_ENHANCE_QUEUE] Outcome unknown for item ${itemId}: could not record status ${String(status)}`
  );
}

/**
 * Whether a polled row may be claimed now.
 *
 * - `ready`: a pending row, or a failed row whose backoff has elapsed.
 * - `deferred`: a failed row still in its backoff window, or a row in any other
 *   status (including an unrecognized one), which is never run.
 * - `retry_state_unknown`: a failed row whose `last_retry_at` is missing, empty
 *   or unparseable. Its backoff cannot be computed, so it is not run; `reason`
 *   names what is wrong for the diagnostic.
 */
type Readiness =
  | { kind: "ready" }
  | { kind: "deferred" }
  | { kind: "retry_state_unknown"; reason: string };

/** The only timestamp shape this processor writes: `Date.prototype.toISOString()`. */
const CANONICAL_RETRY_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function readiness(item: QueueItem, now: number): Readiness {
  if (item.status !== "pending" && item.status !== "failed") return { kind: "deferred" };
  // A retry count that is not a whole number from 0 up to the cap would break
  // the bound on attempts (a negative count adds attempts), so such a row is
  // left unclaimed and reported. A missing count means "not tried yet".
  const count = item.retry_count;
  if (count !== null && count !== undefined) {
    if (
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 0 ||
      count >= MAX_RETRIES
    ) {
      return { kind: "retry_state_unknown", reason: "retry_count is not a valid count" };
    }
  }
  if (item.status === "pending") return { kind: "ready" };
  const raw = item.last_retry_at;
  if (raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "")) {
    return { kind: "retry_state_unknown", reason: "last_retry_at is missing" };
  }
  // The shape check alone accepts an impossible date (2026-02-30 parses as
  // March 2), so the parsed value must print back as the same text.
  let lastRetry = NaN;
  if (typeof raw === "string" && CANONICAL_RETRY_TIMESTAMP.test(raw)) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && new Date(parsed).toISOString() === raw) lastRetry = parsed;
  }
  if (!Number.isFinite(lastRetry)) {
    return { kind: "retry_state_unknown", reason: "last_retry_at is not a valid timestamp" };
  }
  const retryAt = lastRetry + RETRY_BACKOFF_MS * 2 ** Math.max(0, (item.retry_count || 0) - 1);
  return retryAt <= now ? { kind: "ready" } : { kind: "deferred" };
}

/** Longest reason text a queue diagnostic may carry. */
const MAX_REASON_LENGTH = 200;

/**
 * A short, log-safe reason for a failure: the error message (never the queue
 * payload) with control characters removed, cut to MAX_REASON_LENGTH.
 */
export function boundedReason(error: unknown): string {
  let text: string;
  if (error instanceof Error) text = error.message;
  else if (error && typeof error === "object" && typeof (error as any).message === "string")
    text = (error as any).message;
  else text = String(error);
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
  return (clean || "no reason given").slice(0, MAX_REASON_LENGTH);
}

/**
 * Result of one processor tick. `queue_read` is "unknown" when the queue could
 * not be read, so nothing was dispatched and the queue is not known to be empty.
 */
export interface QueueRunResult {
  processed: number;
  succeeded: number;
  failed: number;
  skipped: number;
  queue_read: "ok" | "unknown";
}

/**
 * Process auto-enhancement queue (runs every 30 seconds)
 */
export async function processAutoEnhancementQueue(): Promise<QueueRunResult> {
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  // Stays "unknown" until the whole scan has read cleanly, so a throw while
  // reading is reported as an unknown queue outcome rather than an empty one.
  let queueRead: QueueRunResult["queue_read"] = "unknown";

  try {
    // 1. Collect up to BATCH_SIZE items that are ready to run. Rows still in
    // backoff are skipped while scanning, so the limit counts only runnable
    // rows and deferred rows cannot hide a later pending one.
    const pendingItems: QueueItem[] = [];
    const now = Date.now();
    for (let offset = 0; pendingItems.length < BATCH_SIZE; offset += BATCH_SIZE) {
      const { data: page, error: fetchError } = await db
        .from("auto_enhancement_queue")
        .select("*")
        .in("status", ["pending", "failed"])
        // A row whose retry_count is NULL (column added without a default) has
        // not been tried yet; `NULL < n` is never true, so select it explicitly.
        .or(`retry_count.is.null,retry_count.lt.${MAX_RETRIES}`)
        .order("priority", { ascending: true })
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(offset, offset + BATCH_SIZE - 1)
        .limit(BATCH_SIZE);

      if (fetchError || !Array.isArray(page)) {
        // A failed read is not an empty queue, and rows from earlier pages may
        // be stale or incomplete once a later page fails: dispatch nothing.
        logger.error(
          `[AUTO_ENHANCE_QUEUE] Queue outcome unknown: could not read queue at offset ${offset} (${boundedReason(fetchError ?? "no data returned")}); nothing dispatched this tick`
        );
        return { processed: 0, succeeded: 0, failed: 0, skipped: 0, queue_read: "unknown" };
      }
      for (const item of page as QueueItem[]) {
        const state = readiness(item, now);
        if (state.kind === "retry_state_unknown") {
          // Not run and not counted as backoff: report the row once per poll.
          logger.error(
            `[AUTO_ENHANCE_QUEUE] Retry state unknown for item ${item.id}: ${state.reason}; left unclaimed`
          );
        } else if (state.kind === "ready" && pendingItems.length < BATCH_SIZE) {
          pendingItems.push(item);
        }
      }
      if (page.length < BATCH_SIZE) break;
    }

    queueRead = "ok";
    if (pendingItems.length === 0) {
      return { processed: 0, succeeded: 0, failed: 0, skipped: 0, queue_read: "ok" };
    }

    logger.error(`[AUTO_ENHANCE_QUEUE] Processing ${pendingItems.length} items`);

    // 2. Process each item
    for (const item of pendingItems) {
      // Claim the item before doing any work, and only while it is still in
      // the status this run read. Exactly one changed row means this run owns
      // the item; zero means another worker claimed it first, so skip it. A
      // failed claim write leaves the row selectable, so doing the work now
      // could run it twice: skip it as well.
      // The claim also requires the retry state this run read: a stale worker
      // whose read predates another worker's retry and new backoff changes
      // zero rows instead of running the item again early.
      const claim = await writeQueueRow(
        item.id,
        [item.status],
        { status: "processing" },
        { retry_count: item.retry_count ?? null, last_retry_at: item.last_retry_at ?? null }
      );
      if (claim !== "applied") {
        logger.error(
          claim === "not_applied"
            ? `[AUTO_ENHANCE_QUEUE] Item ${item.id} was claimed by another worker; skipping it`
            : `[AUTO_ENHANCE_QUEUE] Could not claim item ${item.id}; skipping it this run`
        );
        skipped++;
        continue;
      }
      processed++;

      try {
        // Schema-lag repair jobs take a separate path from auto-enhancement.
        if (item.job_type === "schema_lag_repair") {
          const { auditEntityType, repairEntityType } = await import("./schema_lag_repair.js");
          let audit: Awaited<ReturnType<typeof auditEntityType>>;
          try {
            audit = await auditEntityType(item.entity_type, item.user_id);
          } catch (auditError) {
            // An unreadable audit is not "nothing found": never record the job
            // completed. The catch below parks it for a bounded retry.
            logger.error(
              `[AUTO_ENHANCE_QUEUE] Outcome unknown for item ${item.id}: schema lag audit unreadable (${boundedReason(auditError)})`
            );
            throw auditError;
          }
          const runId = `schema_lag_bg_${new Date().toISOString()}`;

          if (!audit || audit.misfiled_fields.length === 0) {
            const recorded = await writeQueueRow(item.id, PROCESSING, {
              status: "completed",
              processed_at: new Date().toISOString(),
              error_message: "no misfiled fragments found",
            });
            if (recorded !== "applied") {
              logUnknownOutcome(item.id, "completed");
              failed++;
            } else {
              skipped++;
            }
            continue;
          }

          const { inserted, recomputed, errors } = await repairEntityType(
            item.entity_type,
            item.user_id,
            runId,
            audit.misfiled_fields
          );

          // Any error leaves work unfinished, even alongside some inserts: keep
          // the job queued for retry rather than recording it completed.
          const repairFailed = errors.length > 0;
          if (repairFailed && inserted > 0) {
            logger.error(
              `[AUTO_ENHANCE_QUEUE] Item ${item.id} repair partly applied (inserted=${inserted}, errors=${errors.length}); not completed`
            );
          }
          const retryCount = (item.retry_count || 0) + (repairFailed ? 1 : 0);

          const repairStatus = repairFailed
            ? retryCount < MAX_RETRIES
              ? "failed"
              : "dead"
            : "completed";
          const repairRecorded = await writeQueueRow(item.id, PROCESSING, {
            status: repairStatus,
            retry_count: retryCount,
            last_retry_at: repairFailed ? new Date().toISOString() : null,
            processed_at: new Date().toISOString(),
            error_message: errors.length > 0 ? errors.join("; ") : null,
          });

          logger.error(
            `[AUTO_ENHANCE_QUEUE] schema_lag_repair ${item.entity_type}: inserted=${inserted}, recomputed=${recomputed}, errors=${errors.length}`
          );
          if (repairRecorded !== "applied") {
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
          const recorded = await writeQueueRow(item.id, PROCESSING, {
            status: "skipped",
            processed_at: new Date().toISOString(),
            error_message: eligibility.reasoning,
          });
          if (recorded !== "applied") {
            // A status write that failed or changed no row is a failure of
            // this run, not a skip: the row's outcome was not recorded.
            logUnknownOutcome(item.id, "skipped");
            failed++;
          } else {
            skipped++;
          }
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
        const completedRecorded = await writeQueueRow(item.id, PROCESSING, {
          status: "completed",
          processed_at: new Date().toISOString(),
          confidence_score: eligibility.confidence,
        });
        if (completedRecorded !== "applied") {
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
        // The item id and a bounded reason only; never the queue payload.
        logger.error(
          `[AUTO_ENHANCE_QUEUE] Failed to process item ${item.id}: ${error instanceof Error ? error.name : "Error"}: ${boundedReason(error)}`
        );

        // Update retry count and mark as failed
        const retryCount = (item.retry_count || 0) + 1;
        const retryStatus = retryCount < MAX_RETRIES ? "failed" : "dead";
        const recorded = await writeQueueRow(item.id, PROCESSING, {
          status: retryStatus,
          retry_count: retryCount,
          last_retry_at: new Date().toISOString(),
          error_message: failureReason,
        });
        if (recorded !== "applied") {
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

    return { processed, succeeded, failed, skipped, queue_read: queueRead };
  } catch (error: any) {
    logger.error(`[AUTO_ENHANCE_QUEUE] Error processing queue: ${boundedReason(error)}`);
    return { processed, succeeded, failed, skipped, queue_read: queueRead };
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
