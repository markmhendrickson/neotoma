/**
 * Status rules shared by every writer that re-queues an auto_enhancement_queue row.
 *
 * Only statuses listed here are understood. A status outside both lists (an
 * unrecognized value, an empty string or null) fails closed: the row is left
 * exactly as it is and never re-armed, so a value written by a newer or broken
 * writer cannot be turned back into runnable work.
 */

/** Finished statuses that may start over as a fresh pending row with retry_count 0. */
export const REARMABLE_QUEUE_STATUSES = ["completed", "skipped"] as const;

/** Known statuses a re-queue must not reset: queued, held, retrying or exhausted. */
export const KEPT_QUEUE_STATUSES = ["pending", "processing", "failed", "dead"] as const;

export type QueueRequeueAction = "rearm" | "keep" | "unknown";

/** Decide what a re-queue may do with a row in `status`. */
export function classifyQueueStatusForRequeue(status: unknown): QueueRequeueAction {
  if (typeof status !== "string") return "unknown";
  if ((REARMABLE_QUEUE_STATUSES as readonly string[]).includes(status)) return "rearm";
  if ((KEPT_QUEUE_STATUSES as readonly string[]).includes(status)) return "keep";
  return "unknown";
}
