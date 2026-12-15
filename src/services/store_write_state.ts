/**
 * Completion tracking for the structured store write (#2144).
 *
 * `storeStructuredForApi` persists the `sources` row that carries the
 * idempotency key BEFORE any observation exists, and the write loop that
 * follows is not one transaction (it interleaves reads, embedding work and
 * event emission, which a transaction would hold the database's global write
 * gate across). So a loop that stopped part way used to leave a key that
 * looked finished: a replay compared only `content_hash` and answered
 * `success: true, replayed: true` with whatever observations existed, and the
 * entities that never got one stayed behind as empty shells.
 *
 * The source row now records whether the write finished:
 *
 *   - `in_progress` is stamped on the row in the same insert that creates it.
 *   - `complete` replaces it only after every entity's observation (and the
 *     request's relationships) has been written.
 *
 * A replay that finds `in_progress` does not treat the key as done. Rows
 * written before this marker existed carry neither state; for those the replay
 * falls back to counting observations against the request (see
 * {@link legacyWriteLooksIncomplete}).
 *
 * The marker lives in the existing `sources.provenance` JSON column on
 * purpose: it needs no schema migration, and unlike the observations it
 * describes, the source row's provenance is bookkeeping about the ingest, not
 * a fact about the world, so marking it complete does not touch the
 * immutability of observations or of the stored bytes.
 */

import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { db } from "../db.js";
import { logger } from "../utils/logger.js";
import type { StoreRelationshipRefused, StoreRelationshipRequest } from "./store_relationships.js";
import { stableSerialize } from "./stable_serialize.js";
import {
  currentDbAbortSignal,
  detachDbAbortSignal,
} from "../repositories/worker/worker_file_database.js";

export const STORE_WRITE_PROVENANCE_KEY = "store_write";

export type StoreWriteState = "in_progress" | "complete";

/** Provenance fragment stamped on a freshly inserted source row. */
export function inProgressStoreWriteProvenance(): Record<string, unknown> {
  return { [STORE_WRITE_PROVENANCE_KEY]: { state: "in_progress" } };
}

/** The recorded state, or `undefined` for a row written before the marker existed. */
export function readStoreWriteState(provenance: unknown): StoreWriteState | undefined {
  if (!provenance || typeof provenance !== "object") return undefined;
  const marker = (provenance as Record<string, unknown>)[STORE_WRITE_PROVENANCE_KEY];
  if (!marker || typeof marker !== "object") return undefined;
  const state = (marker as { state?: unknown }).state;
  return state === "in_progress" || state === "complete" ? state : undefined;
}

/** Bind the relationship outcome to the ordered request, including an empty list. */
function relationshipRequestHash(relationships: readonly StoreRelationshipRequest[]): string {
  return createHash("sha256").update(stableSerialize(relationships)).digest("hex");
}

/** Refusals retained with the completion marker only for the same relationship request. */
export function readStoreRelationshipRefusals(
  provenance: unknown,
  relationships: readonly StoreRelationshipRequest[] | undefined
): StoreRelationshipRefused[] | undefined {
  if (relationships === undefined) return undefined;
  if (!provenance || typeof provenance !== "object") return undefined;
  const marker = (provenance as Record<string, unknown>)[STORE_WRITE_PROVENANCE_KEY];
  if (!marker || typeof marker !== "object") return undefined;
  if (
    (marker as { relationships_request_hash?: unknown }).relationships_request_hash !==
    relationshipRequestHash(relationships)
  ) {
    return undefined;
  }
  const refusals = (marker as { relationships_refused?: unknown }).relationships_refused;
  return Array.isArray(refusals) ? (refusals as StoreRelationshipRefused[]) : undefined;
}

/**
 * Fallback for a source written before the marker existed: with no recorded
 * state the only evidence is how many observations landed. The request's
 * distinct entity payloads are the expected count, because identical payloads
 * collapse to one deterministic observation id and so legitimately yield fewer
 * rows than entities.
 *
 * Only meaningful when the observations were written against the keyed source
 * itself. A write whose observations live on another (interpretation) source
 * cannot be counted from here, so it is left as it was: the caller passes
 * `observationsOnKeyedSource: false` and gets "not incomplete".
 */
export function legacyWriteLooksIncomplete(params: {
  entities: unknown[];
  observationCount: number;
  observationsOnKeyedSource: boolean;
}): boolean {
  if (!params.observationsOnKeyedSource) return false;
  const distinct = new Set(
    params.entities.map((entity) =>
      JSON.stringify(entity, (_key, value) => (typeof value === "bigint" ? Number(value) : value))
    )
  );
  return params.observationCount < distinct.size;
}

/**
 * Record that every observation for the keyed source has been written.
 * Throws if the marker cannot be persisted. Store callers do not use it
 * directly: they call {@link confirmStoreWriteComplete}, which turns that throw
 * into an `unconfirmed` outcome, because by this point the writes have already
 * committed and failing the request would tell the client to retry data that
 * is stored. A same-key replay finishes the marker idempotently (observation
 * ids are deterministic), except for a store that carries an interpretation.
 */
export async function markStoreWriteComplete(
  sourceId: string,
  userId: string,
  relationships?: readonly StoreRelationshipRequest[],
  relationshipRefusals?: readonly StoreRelationshipRefused[]
): Promise<void> {
  const { data: row, error: readError } = await db
    .from("sources")
    .select("provenance")
    .eq("id", sourceId)
    .eq("user_id", userId)
    .maybeSingle();
  if (readError) {
    throw new Error(`Failed to read source for completion marker: ${readError.message}`);
  }
  if (!row) {
    throw new Error(`Cannot mark store write complete: source ${sourceId} not found`);
  }
  if (readStoreWriteState(row.provenance) === "complete") return;

  const previous =
    row.provenance && typeof row.provenance === "object"
      ? (row.provenance as Record<string, unknown>)
      : {};
  const { error: updateError } = await db
    .from("sources")
    .update({
      provenance: {
        ...previous,
        [STORE_WRITE_PROVENANCE_KEY]: {
          state: "complete",
          completed_at: new Date().toISOString(),
          ...(relationshipRefusals !== undefined
            ? { relationships_refused: relationshipRefusals }
            : {}),
          ...(relationships !== undefined
            ? { relationships_request_hash: relationshipRequestHash(relationships) }
            : {}),
        },
      },
    })
    .eq("id", sourceId)
    .eq("user_id", userId);
  if (updateError) {
    throw new Error(`Failed to mark store write complete: ${updateError.message}`);
  }

  // Read it back: a 2xx-shaped result is not evidence the field landed.
  const { data: after } = await db
    .from("sources")
    .select("provenance")
    .eq("id", sourceId)
    .eq("user_id", userId)
    .maybeSingle();
  if (readStoreWriteState(after?.provenance) !== "complete") {
    throw new Error(`Store write completion marker did not persist for source ${sourceId}`);
  }
  if (
    relationshipRefusals !== undefined &&
    !isDeepStrictEqual(
      readStoreRelationshipRefusals(after?.provenance, relationships),
      relationshipRefusals
    )
  ) {
    throw new Error(`Store relationship outcome did not persist for source ${sourceId}`);
  }
}

/**
 * Outcome of recording completion once the write itself has committed.
 * `unconfirmed` means every observation and relationship landed but the
 * bookkeeping marker did not (or could not be shown to): the store is NOT a
 * failure. Any failure of the marker step, including an abort or a timeout,
 * maps here, which is safe because the claim rests only on the writes the
 * caller has already awaited.
 */
export type StoreWriteCompletion = { state: "complete" } | { state: "unconfirmed"; reason: string };

/**
 * Record completion for a store whose writes have all committed, without
 * turning a bookkeeping failure into a failed request. A 500 here told clients
 * to retry a write that had already landed. The caller must surface
 * `unconfirmed` in its response (see {@link storeWriteCompletionResponseFields})
 * so the committed state is distinguishable from both success-with-marker and
 * failure. The warning log carries the source id and the reason only, never the
 * idempotency key, which can hold caller identifiers.
 */
export async function confirmStoreWriteComplete(
  sourceId: string,
  userId: string,
  relationships?: readonly StoreRelationshipRequest[],
  relationshipRefusals?: readonly StoreRelationshipRefused[]
): Promise<StoreWriteCompletion> {
  try {
    await markStoreWriteComplete(sourceId, userId, relationships, relationshipRefusals);
    return { state: "complete" };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn(
      `Store writes committed but the completion marker is unconfirmed for source ${sourceId}: ${reason}`
    );
    return { state: "unconfirmed", reason };
  }
}

/** What the caller's request lets the response promise about a replay. */
export interface StoreWriteCompletionContext {
  /** The request carried an interpretation: its source stays `in_progress`, so a replay is refused. */
  hasInterpretation: boolean;
  /** The request carried an idempotency key. */
  hasIdempotencyKey: boolean;
}

/**
 * Response fragment for a store whose completion marker was not confirmed;
 * empty for a confirmed store. The note promises a same-key replay only where
 * one works: a store with an interpretation cannot be resumed (the replay is
 * refused with ERR_STORE_WRITE_INCOMPLETE), and a store without a key has
 * nothing to replay.
 */
export function storeWriteCompletionResponseFields(
  completion: StoreWriteCompletion,
  context: StoreWriteCompletionContext = { hasInterpretation: false, hasIdempotencyKey: true }
): Record<string, unknown> {
  if (completion.state === "complete") return {};
  const committed = "All observations and relationships were committed; this is not a failure. ";
  let note: string;
  if (context.hasInterpretation) {
    note =
      committed +
      "Only the idempotency completion marker could not be confirmed. No replay is needed, and " +
      "do not replay this idempotency_key: a store with an interpretation cannot be resumed and " +
      "the replay would be refused.";
  } else if (!context.hasIdempotencyKey) {
    note = committed + "The data is stored and no action is needed.";
  } else {
    note =
      committed +
      "Only the idempotency completion marker could not be confirmed. No action is needed; one " +
      "optional replay of the same idempotency_key completes the marker without duplicating " +
      "observations.";
  }
  return {
    write_committed: true,
    store_write_completion: "unconfirmed",
    store_write_completion_note: note,
  };
}

/** What an unfinished keyed store left behind, for the caller's recovery. */
export interface UnfinishedStoreSummary {
  source_id: string;
  entities_requested: number;
  entities_written: number;
  /** Zero-based positions in the request's `entities` array that have no observation yet. */
  missing_entity_indexes: number[];
}

/**
 * Work out which of a request's entities already have an observation on the
 * keyed source, so `ERR_STORE_WRITE_INCOMPLETE` can tell the caller exactly
 * what to resend. Best effort and conservative: an entity whose identity
 * cannot be resolved is reported as missing, never as written.
 */
export async function summarizeUnfinishedStore(params: {
  userId: string;
  sourceId: string;
  entities: Array<Record<string, unknown>>;
}): Promise<UnfinishedStoreSummary> {
  const { listObservationsForSource } = await import("./observation_storage.js");
  const { resolveEntityWithTrace } = await import("./entity_resolution.js");
  const observations = await listObservationsForSource(params.sourceId, params.userId);
  const written = new Set(observations.map((o: { entity_id: string }) => o.entity_id));
  const missing: number[] = [];
  for (let index = 0; index < params.entities.length; index++) {
    const raw = params.entities[index] ?? {};
    const entityType =
      (typeof raw.entity_type === "string" && raw.entity_type) ||
      (typeof raw.type === "string" && raw.type) ||
      "generic";
    const targetId = typeof raw.target_id === "string" ? raw.target_id : undefined;
    const fields: Record<string, unknown> = { ...raw };
    for (const key of ["entity_type", "type", "intent", "schema_version", "target_id"]) {
      delete fields[key];
    }
    try {
      const { entityId } = await resolveEntityWithTrace({
        entityType,
        fields,
        userId: params.userId,
        commit: false,
        targetId,
      });
      if (!written.has(entityId)) missing.push(index);
    } catch {
      missing.push(index);
    }
  }
  return {
    source_id: params.sourceId,
    entities_requested: params.entities.length,
    entities_written: params.entities.length - missing.length,
    missing_entity_indexes: missing,
  };
}

/**
 * Recovery text for `ERR_STORE_WRITE_INCOMPLETE`, shared by HTTP and MCP.
 *
 * Relationships are written only after every entity, so an interrupted request
 * never wrote any of its relationships, and they address entities by position
 * in the original request. They cannot be resent by position after a partial
 * resend, so the advice is to recreate them by entity id.
 */
export function incompleteStoreHint(summary: UnfinishedStoreSummary): string {
  const relationships =
    "The original request's relationships were not written; recreate them separately, " +
    "referencing the entities by entity id. This error does not return the ids: look each " +
    "one up by the entity's identifying fields (entity retrieval by identifier).";
  if (summary.missing_entity_indexes.length === 0) {
    return (
      "All of the request's entities are stored; only its relationships may be missing. " +
      "Do not resend the entities. " +
      relationships
    );
  }
  return (
    `Resend ONLY the entities at request positions [${summary.missing_entity_indexes.join(", ")}] ` +
    "under a new idempotency_key. Resending the full payload writes a second set of " +
    `observations to the ${summary.entities_written} entities already written. ` +
    relationships
  );
}

const inFlightWrites = new Map<string, Promise<unknown>>();

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

/** Resolve when `prior` settles; reject as soon as `signal` aborts. */
function waitForPrior(prior: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
  const settled = prior.then(
    () => undefined,
    () => undefined
  );
  if (!signal) return settled;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    void settled.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

/**
 * Run a keyed store write so that
 *   (a) the request's abort signal cannot cancel it once it starts, and
 *   (b) a second call for the same (user, idempotency key) waits for the first
 *       to settle instead of racing it.
 *
 * (b) matters because the usual reason a key is replayed is that the client's
 * first attempt timed out while the server was still writing. Without it the
 * replay sees a half-written source and either reports the half as done or
 * starts a second writer beside the first. Waiting means the replay then reads
 * the finished (or, if the first attempt failed, the still-`in_progress`) state.
 *
 * A call that has to wait still honours ITS OWN hang-up: if its request is
 * cancelled while it is queued, it stops waiting and never starts a write.
 * Only a write that has started is detached from the signal. Without this,
 * several impatient retries queued behind one failing write would each re-run
 * it for a client that is no longer there.
 *
 * In-process only. A second process writing the same database file with the
 * same key at the same moment is not coordinated here; observation ids are
 * deterministic, so the worst case there is a UNIQUE conflict surfaced as an
 * error, not a silent duplicate.
 */
export async function runKeyedStoreWrite<T>(
  userId: string,
  idempotencyKey: string,
  write: () => Promise<T>
): Promise<T> {
  // JSON-encoded pair: no (user, key) pair of strings can collide with another.
  const flightKey = JSON.stringify([userId, idempotencyKey]);
  const callerSignal = currentDbAbortSignal();
  let waited = false;
  for (;;) {
    const prior = inFlightWrites.get(flightKey);
    if (!prior) break;
    waited = true;
    // Rejects as soon as this caller's own request is cancelled, so a queued
    // call never reaches the write below for a client that has gone.
    await waitForPrior(prior, callerSignal);
  }
  // A hang-up that lands at the instant the predecessor settles resolves the
  // wait before the abort listener can reject it. Check once more, before
  // detaching, so a queued call for a client that has gone never starts a write.
  if (waited && callerSignal?.aborted) throw abortReason(callerSignal);
  const running = detachDbAbortSignal(write);
  inFlightWrites.set(flightKey, running);
  try {
    return await running;
  } finally {
    if (inFlightWrites.get(flightKey) === running) inFlightWrites.delete(flightKey);
  }
}
