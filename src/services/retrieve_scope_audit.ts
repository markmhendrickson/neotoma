/**
 * Audit log for the agent-grant retrieve scope (`NEOTOMA_ENFORCE_AGENT_RETRIEVE=audit`).
 *
 * In audit mode the retrieve decision is computed exactly as in enforce mode
 * (see `enforceAgentRetrieveScope` in agent_capabilities.ts), but nothing is
 * refused or narrowed. Each decision that enforce mode would have refused or
 * narrowed is written here as ONE structured log line.
 *
 * A line holds only: the event name, the agent label, the operation label (REST
 * operationId, where known), the MCP tool name (where known), the outcome, the
 * entity type names involved (requested, and the grant's allowed types), a
 * count and a sanitized run id (null today: see {@link sanitizeRetrieveAuditRunId}).
 * It never holds entity ids, field values, content, query text, tokens, keys or
 * headers. Type names and labels are length-capped.
 *
 * Repeats are folded so a chatty caller cannot flood the log: the first
 * occurrence of a (agent, operation, tool, outcome, type set) key logs at once
 * with `count: 1`; repeats inside the window are only counted, and the count is
 * written as one summary line (`count: N`) when the window ends (or on the next
 * occurrence after it).
 * Memory is bounded: the key map is capped and evicts oldest-first.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { logger } from "../utils/logger.js";

export const RETRIEVE_SCOPE_AUDIT_EVENT = "retrieve_scope_audit";
export const RETRIEVE_SCOPE_AUDIT_WINDOW_MS = 60_000;
export const RETRIEVE_SCOPE_AUDIT_MAX_KEYS = 1000;
const MAX_TYPE_NAMES = 50;
const MAX_NAME_LENGTH = 64;
const MAX_LABEL_LENGTH = 128;

export type RetrieveAuditOutcome = "would_refuse" | "would_narrow";

export interface RetrieveAuditEvent {
  agentLabel: string;
  /** REST operationId (or route label) when the caller knows it; else the ambient one; else null. */
  operation?: string | null;
  /** MCP tool name when known (the ambient one when absent); else null. */
  tool?: string | null;
  /** Caller-supplied run identifier; written only if it passes {@link sanitizeRetrieveAuditRunId}. */
  runId?: unknown;
  outcome: RetrieveAuditOutcome;
  /** Entity types the read asked for; empty means "any type" (rendered `*`). */
  requestedTypes: string[];
  /** The grant's `retrieve` types (sorted); ignored when `allowsAll`. */
  allowedTypes: string[];
  allowsAll: boolean;
}

export interface RetrieveAuditCounter {
  agentLabel: string;
  operation: string | null;
  tool: string | null;
  outcome: RetrieveAuditOutcome;
  requestedTypes: string[];
  /** Occurrences seen for this key since it entered the map. */
  total: number;
  /** Repeats counted but not yet written as a summary line. */
  pending: number;
}

interface AuditEntry {
  line: Record<string, unknown>;
  agentLabel: string;
  operation: string | null;
  tool: string | null;
  outcome: RetrieveAuditOutcome;
  requestedTypes: string[];
  windowStart: number;
  total: number;
  pending: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const entries = new Map<string, AuditEntry>();

interface OperationStore {
  operation: string | null;
  tool: string | null;
  seen: Set<string>;
}

/** The labels audit lines written inside a request scope carry. */
export interface RetrieveAuditLabel {
  /** REST operationId, or a fixed route/method label; never a raw path. */
  operation?: string | null;
  /** MCP tool name. */
  tool?: string | null;
}

const operationStorage = new AsyncLocalStorage<OperationStore>();

/**
 * Run `fn` with labels for audit lines written inside it. Labels must be fixed
 * names (an operation id, a tool name), never a raw path. Within one such scope
 * a given decision is written once.
 */
export function runInRetrieveAuditOperation<T>(label: RetrieveAuditLabel, fn: () => T): T {
  return operationStorage.run(
    { operation: label.operation ?? null, tool: label.tool ?? null, seen: new Set() },
    fn
  );
}

const RUN_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * A run id is written only when it is a string of letters, digits, dash,
 * underscore or dot, at most 64 characters; anything else (spaces, control
 * characters, other punctuation, too long, not a string) becomes null.
 *
 * The `x-neotoma-run-id` request header is the source
 * ({@link retrieveAuditRunIdFromHeaders}); audit lines write `null` when it is
 * absent or invalid.
 */
export function sanitizeRetrieveAuditRunId(value: unknown): string | null {
  return typeof value === "string" && RUN_ID_PATTERN.test(value) ? value : null;
}

/** Request header carrying the caller's run label (read case-insensitively). */
export const RETRIEVE_AUDIT_RUN_ID_HEADER = "x-neotoma-run-id";

/**
 * The run label a request's headers carry, after {@link sanitizeRetrieveAuditRunId}:
 * `null` when the header is absent, repeated, or not a valid label. The raw
 * value is never returned or logged when invalid.
 */
export function retrieveAuditRunIdFromHeaders(
  headers: Record<string, string | string[] | undefined> | undefined
): string | null {
  const raw = headers?.[RETRIEVE_AUDIT_RUN_ID_HEADER];
  return typeof raw === "string" ? sanitizeRetrieveAuditRunId(raw) : null;
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function nameList(names: string[]): { shown: string[]; count: number } {
  const unique = Array.from(new Set(names.map((n) => clip(n, MAX_NAME_LENGTH)))).sort();
  return { shown: unique.slice(0, MAX_TYPE_NAMES), count: unique.length };
}

/**
 * Audit is a diagnostic. Nothing in this file may fail a read or take the
 * process down, so every entry point below swallows its own errors: a line
 * that cannot be written is dropped. One best-effort fallback write is made
 * (also guarded) so a broken logger is not entirely silent.
 */
let lastFailureReportAt = 0;

/**
 * Write one neutral line saying an audit step failed (no ids, values or error
 * text), at most once per window. Never throws.
 */
export function reportRetrieveScopeAuditError(
  reason: "write_failed" | "lookup_failed" = "write_failed"
): void {
  try {
    const now = Date.now();
    if (lastFailureReportAt !== 0 && now - lastFailureReportAt < RETRIEVE_SCOPE_AUDIT_WINDOW_MS) {
      return;
    }
    lastFailureReportAt = now;
    console.error(JSON.stringify({ event: "retrieve_scope_audit_error", reason }));
  } catch {
    // Dropped: the audit path never throws.
  }
}

function reportAuditFailure(): void {
  reportRetrieveScopeAuditError("write_failed");
}

/** Write the entry's line; `count` is how many occurrences the line stands for. */
function emit(entry: AuditEntry, count: number): void {
  try {
    logger.warn(JSON.stringify({ ...entry.line, count }));
  } catch {
    reportAuditFailure();
  }
}

/** End the entry's window: write the pending repeat count, if any. */
function closeWindow(entry: AuditEntry): void {
  try {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (entry.pending > 0) {
      const pending = entry.pending;
      entry.pending = 0;
      emit(entry, pending);
    }
  } catch {
    reportAuditFailure();
  }
}

function armTimer(entry: AuditEntry): void {
  try {
    const timer = setTimeout(() => closeWindow(entry), RETRIEVE_SCOPE_AUDIT_WINDOW_MS);
    if (typeof timer === "object" && timer && "unref" in timer) timer.unref();
    entry.timer = timer;
  } catch {
    reportAuditFailure();
  }
}

/**
 * Record one would-refuse or would-narrow decision. Writes at most one line
 * now (the first in a window) and counts repeats.
 */
export function recordRetrieveScopeAudit(event: RetrieveAuditEvent): void {
  try {
    recordRetrieveScopeAuditUnguarded(event);
  } catch {
    reportAuditFailure();
  }
}

function recordRetrieveScopeAuditUnguarded(event: RetrieveAuditEvent): void {
  const store = operationStorage.getStore();
  const rawOperation = event.operation || store?.operation || null;
  const operation = rawOperation ? clip(rawOperation, MAX_LABEL_LENGTH) : null;
  const rawTool = event.tool || store?.tool || null;
  const tool = rawTool ? clip(rawTool, MAX_LABEL_LENGTH) : null;
  const runId = sanitizeRetrieveAuditRunId(event.runId);
  const agentLabel = clip(event.agentLabel || "unknown", MAX_LABEL_LENGTH);
  const requested = nameList(event.requestedTypes);
  const allowed = nameList(event.allowedTypes);
  const requestedKey = requested.count === 0 ? "*" : requested.shown.join(",");
  const key = JSON.stringify([
    agentLabel,
    operation,
    tool,
    event.outcome,
    requestedKey,
    requested.count,
    runId,
  ]);

  // One line per decision per request, however many helpers consult it.
  if (store) {
    if (store.seen.has(key)) return;
    store.seen.add(key);
  }

  const now = Date.now();
  const existing = entries.get(key);
  if (existing) {
    existing.total += 1;
    if (existing.timer && now - existing.windowStart < RETRIEVE_SCOPE_AUDIT_WINDOW_MS) {
      existing.pending += 1;
      return;
    }
    // Window over (timer not yet fired, or already fired): flush, then start a new one.
    closeWindow(existing);
    existing.windowStart = now;
    emit(existing, 1);
    armTimer(existing);
    // Refresh insertion order so eviction is oldest-first by last window start.
    entries.delete(key);
    entries.set(key, existing);
    return;
  }

  const entry: AuditEntry = {
    line: {
      event: RETRIEVE_SCOPE_AUDIT_EVENT,
      agent_label: agentLabel,
      operation,
      tool,
      outcome: event.outcome,
      entity_types: requested.count === 0 ? ["*"] : requested.shown,
      allowed_types: event.allowsAll ? ["*"] : allowed.shown,
      allowed_count: event.allowsAll ? null : allowed.count,
      run_id: runId,
    },
    agentLabel,
    operation,
    tool,
    outcome: event.outcome,
    requestedTypes: requested.shown,
    windowStart: now,
    total: 1,
    pending: 0,
    timer: null,
  };
  while (entries.size >= RETRIEVE_SCOPE_AUDIT_MAX_KEYS) {
    const oldest = entries.entries().next().value as [string, AuditEntry] | undefined;
    if (!oldest) break;
    // Delete first so a failure while flushing cannot leave the map full.
    entries.delete(oldest[0]);
    closeWindow(oldest[1]);
  }
  entries.set(key, entry);
  emit(entry, 1);
  armTimer(entry);
}

/** Snapshot of the in-memory counters (for tests and diagnostics). */
export function getRetrieveScopeAuditCounters(): RetrieveAuditCounter[] {
  return Array.from(entries.values()).map((e) => ({
    agentLabel: e.agentLabel,
    operation: e.operation,
    tool: e.tool,
    outcome: e.outcome,
    requestedTypes: [...e.requestedTypes],
    total: e.total,
    pending: e.pending,
  }));
}

/** Write every pending repeat count now and stop all window timers. */
export function flushRetrieveScopeAudit(): void {
  try {
    for (const entry of Array.from(entries.values())) closeWindow(entry);
  } catch {
    reportAuditFailure();
  }
}

/** Drop all counters and timers without writing anything (tests). */
export function resetRetrieveScopeAudit(): void {
  for (const entry of entries.values()) if (entry.timer) clearTimeout(entry.timer);
  entries.clear();
  lastFailureReportAt = 0;
}
