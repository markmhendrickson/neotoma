import { WorkerDbTimeoutError } from "../repositories/worker/worker_file_database.js";

export const READ_UNAVAILABLE_CODE = "READ_UNAVAILABLE";
export const READ_UNAVAILABLE_MESSAGE = "The database read was not completed; retry the request.";
export const READ_UNAVAILABLE_RETRY_AFTER_SECONDS = 3;

/** Shared retry contract for MCP read failures, including authentication reads. */
export function readUnavailableRetryData(): {
  error_code: typeof READ_UNAVAILABLE_CODE;
  retryable: true;
  retry_after_seconds: typeof READ_UNAVAILABLE_RETRY_AFTER_SECONDS;
} {
  return {
    error_code: READ_UNAVAILABLE_CODE,
    retryable: true,
    retry_after_seconds: READ_UNAVAILABLE_RETRY_AFTER_SECONDS,
  };
}

/** Recognize a worker timeout even after a query adapter has converted it to an error result. */
export function isReadUnavailable(error: unknown): boolean {
  if (error instanceof WorkerDbTimeoutError) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; message?: unknown; cause?: unknown };
  if (candidate.code === READ_UNAVAILABLE_CODE) return true;
  if (
    typeof candidate.message === "string" &&
    (candidate.message.includes("DB statement exceeded ") ||
      candidate.message.includes("DB pinned read exceeded its budget") ||
      candidate.message.includes("DB pinned reader unavailable"))
  )
    return true;
  return candidate.cause !== undefined && isReadUnavailable(candidate.cause);
}
