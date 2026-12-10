/**
 * Per-entity reads under the opt-in agent-grant retrieve scope
 * (`NEOTOMA_ENFORCE_AGENT_RETRIEVE=1`, or `audit` to log without enforcing).
 *
 * A read of a named entity (by id, by identifier, snapshot, observations,
 * field provenance) resolves the entity's type and refuses with the shared
 * {@link AgentCapabilityError} unless the admitted grant's `retrieve` entries
 * cover it. The decision itself is {@link enforceAgentRetrieveScope}, the
 * same helper the entity query uses, so REST and MCP cannot drift.
 *
 * In audit mode every function here computes the same decision but refuses
 * and narrows nothing: a decision enforce mode would have refused or narrowed
 * is logged once (retrieve_scope_audit.ts) and the read runs unchanged.
 *
 * With the setting off, or for a request without an admitted grant, these
 * functions return before running any statement.
 */

import { db } from "../db.js";
import {
  MAX_ATTACHMENT_RESOLUTION_DEPTH,
  resolveAttachmentTarget,
} from "./attachment_resolution.js";
import {
  bindRetrieveContext,
  enforceAgentRetrieveScope,
  getAgentRetrieveMode,
  type AgentCapabilityContext,
  type AgentRetrieveScope,
  type RetrieveScopeCallOptions,
} from "./agent_capabilities.js";
import {
  reportRetrieveScopeAuditError,
  runInRetrieveAuditOperation,
  type RetrieveAuditLabel,
} from "./retrieve_scope_audit.js";

/**
 * The capability context when the retrieve scope binds this request (enforce
 * or audit mode, admitted grant), else `null`. In enforce mode throws when the
 * grant has no `retrieve` entry (fail closed); audit mode never throws here.
 */
function boundRetrieveContext(): AgentCapabilityContext | null {
  return bindRetrieveContext();
}

/**
 * Run `fn` so audit lines written inside it carry `label` (a fixed operation id
 * or tool name, never a raw path) and a given decision is written once per
 * call. A plain call to `fn` unless the mode is `audit`.
 */
export function runWithRetrieveAuditOperation<T>(label: RetrieveAuditLabel, fn: () => T): T {
  return getAgentRetrieveMode() === "audit" ? runInRetrieveAuditOperation(label, fn) : fn();
}

/** True when a grant scope binds this request (enforce or audit mode). */
export function isRetrieveScopeBound(): boolean {
  return boundRetrieveContext() !== null;
}

/**
 * Decision for a read the retrieve scope exempts from any per-type check
 * (for example a registry or widget resource). Enforce mode refuses a grant
 * with no usable `retrieve` entry when the request is bound
 * ({@link bindRetrieveContext}); this makes audit mode log that same refusal as
 * `would_refuse` (once per request), and changes nothing in enforce mode: a
 * grant with a `retrieve` entry is never refused here. Returns `true` only in
 * audit mode when that refusal was logged, so a caller that goes on to check a
 * named entity can pass it as `refusalLogged` and keep to one line.
 */
export function enforceRetrieveBinding(): boolean {
  const ctx = boundRetrieveContext();
  if (!ctx) return false;
  const outcome = { wouldRefuse: false };
  enforceAgentRetrieveScope(ctx, [], { outcome });
  return outcome.wouldRefuse;
}

/** Refuse unless the grant covers every listed entity type. */
export function enforceRetrieveForEntityTypes(entityTypes: string[]): void {
  const ctx = boundRetrieveContext();
  if (!ctx) return;
  enforceAgentRetrieveScope(ctx, entityTypes);
}

/**
 * Resolve the types of the named entities (owned by `userId`) and refuse
 * unless the grant covers each. Ids that resolve to nothing are left to the
 * caller's own not-found handling.
 *
 * A merged-away id is read through to its surviving entity (the entity
 * readers follow `merged_to_entity_id`), and a merge does not require both
 * sides to share a type. So each id is resolved through the merge chain with
 * {@link resolveAttachmentTarget}, the resolution the readers use, and the
 * grant must cover the type of the requested row AND of every entity on the
 * chain. That resolver carries the cycle guard and the depth cap; a chain it
 * could not resolve to a fixed point is refused unless the grant covers every
 * type (`*`). So is a chain whose last entity still carries a merge link: the
 * resolver stops there when a hop lookup fails, and the reader would follow
 * the link to an entity this check never saw (fail closed).
 *
 * Resolves to `true` only in audit mode, when the decision was `would_refuse`
 * (so a caller can skip a `would_narrow` that enforce mode would never reach);
 * `false` otherwise. A failed lookup in audit mode drops the line and resolves
 * to `false`; in enforce mode it rejects (fail closed).
 */
export async function enforceRetrieveForEntityIds(
  entityIds: Array<string | null | undefined>,
  userId: string,
  options?: { refusalLogged?: boolean }
): Promise<boolean> {
  const ctx = boundRetrieveContext();
  if (!ctx) return false;
  const ids = Array.from(
    new Set(entityIds.filter((id): id is string => typeof id === "string" && id.length > 0))
  );
  if (ids.length === 0) {
    // Nothing to resolve; a grant with no retrieve entry is still a refusal.
    const outcome = { wouldRefuse: false };
    enforceAgentRetrieveScope(ctx, [], { outcome, refusalLogged: options?.refusalLogged });
    return outcome.wouldRefuse;
  }
  if (getAgentRetrieveMode() === "audit") {
    // The lookups below exist only to compute what enforce mode would do. An
    // error in them must not fail a read the setting would not touch: drop the
    // line and let the read proceed as if the setting were off.
    try {
      return await checkEntityIdsAgainstScope(ctx, ids, userId, options?.refusalLogged);
    } catch {
      reportRetrieveScopeAuditError("lookup_failed");
      return false;
    }
  }
  return checkEntityIdsAgainstScope(ctx, ids, userId, options?.refusalLogged);
}

async function checkEntityIdsAgainstScope(
  ctx: AgentCapabilityContext,
  ids: string[],
  userId: string,
  refusalLogged?: boolean
): Promise<boolean> {
  const chainIds = new Set<string>(ids);
  const resolvedIds = new Map<string, string>();
  let unresolvedChainFrom: string | null = null;
  for (const id of ids) {
    const target = await resolveAttachmentTarget(id, userId);
    for (const hop of target.path) chainIds.add(hop);
    resolvedIds.set(id, target.resolvedEntityId);
    if (target.truncated && unresolvedChainFrom === null) unresolvedChainFrom = id;
  }
  const { data, error } = await db
    .from("entities")
    .select("id, entity_type, merged_to_entity_id")
    .in("id", Array.from(chainIds))
    .eq("user_id", userId);
  if (error) throw error;
  const rows = (data ?? []) as Array<{
    id: string;
    entity_type?: string | null;
    merged_to_entity_id?: string | null;
  }>;
  // The resolver reports a failed hop lookup the same way as a row with no
  // merge link (its read path degrades rather than throws). If the entity the
  // chain stopped at still carries a merge link, a hop was not followed, and
  // the reader would follow it to an entity whose type was never checked.
  const mergeLinkById = new Map(rows.map((row) => [row.id, row.merged_to_entity_id ?? null]));
  if (unresolvedChainFrom === null) {
    for (const [id, resolved] of resolvedIds) {
      if (mergeLinkById.get(resolved)) {
        unresolvedChainFrom = id;
        break;
      }
    }
  }
  const types = rows
    .map((row) => row.entity_type)
    .filter((t): t is string => typeof t === "string" && t.length > 0);
  // A chain that could not be resolved needs a grant that covers every type.
  // The entity id appears in the refusal text only; audit lines never carry it.
  const outcome = { wouldRefuse: false };
  enforceAgentRetrieveScope(ctx, types, {
    outcome,
    refusalLogged,
    requireAll:
      unresolvedChainFrom === null
        ? undefined
        : {
            entityType: types[0] ?? "*",
            hint: () =>
              `The merge chain of entity ${unresolvedChainFrom} could not be resolved to its ` +
              `surviving entity, so its type cannot be checked against the "retrieve" ` +
              `capability of agent "${ctx.agentLabel}".`,
          },
  });
  return outcome.wouldRefuse;
}

/**
 * The retrieve scope binding this request, or `null` when none applies.
 * Callers with an untyped list read inject `types` as the type filter before
 * the query runs (never filter fetched rows, which would make `total`
 * disagree with the rows).
 *
 * Always `null` in audit mode, so a caller never narrows there. A caller that
 * would narrow passes `narrows: true` (when its read is untyped), which makes
 * audit mode log `would_narrow` for a type-limited grant. `operation` labels
 * the audit line when the ambient label is not enough.
 */
export function currentRetrieveScope(
  options?: Pick<RetrieveScopeCallOptions, "narrows" | "operation" | "refusalLogged">
): AgentRetrieveScope | null {
  const ctx = boundRetrieveContext();
  if (!ctx) return null;
  return enforceAgentRetrieveScope(ctx, [], options);
}

/**
 * Gate for reads with no per-type check of their own (`read_full_scope` in
 * src/shared/retrieve_scope_classification.ts). A bound grant needs a `"*"`
 * retrieve entry; a type-limited grant is refused, and a grant with no
 * `retrieve` entry is refused by {@link bindRetrieveContext}. Runs no
 * statement. In audit mode nothing is refused: the refusal is logged as
 * `would_refuse`, labelled by the ambient audit scope.
 */
export function enforceFullRetrieveScope(operation: string): void {
  const ctx = boundRetrieveContext();
  if (!ctx) return;
  enforceAgentRetrieveScope(ctx, [], {
    requireAll: {
      entityType: "*",
      hint: (allowed) =>
        `"${operation}" returns data across entity types and has no per-type check, so it ` +
        `needs a "retrieve" capability for every type: { op: "retrieve", entity_types: ["*"] }. ` +
        `Agent "${ctx.agentLabel}" may retrieve only [${allowed.map((t) => `"${t}"`).join(", ")}].`,
    },
  });
}

/**
 * Ids of the caller's entities whose type the scope allows, for injecting
 * as an `entity_id IN (...)` filter before a list query runs.
 */
export async function allowedEntityIdsForScope(
  scope: AgentRetrieveScope & { kind: "types" },
  userId: string
): Promise<string[]> {
  const { data, error } = await db
    .from("entities")
    .select("id")
    .eq("user_id", userId)
    .in("entity_type", scope.types);
  if (error) throw error;
  return ((data ?? []) as Array<{ id: string }>).map((row) => row.id).sort();
}

/** Types of the caller's entities by id (ids not found are absent). */
export async function entityTypesById(ids: string[], userId: string): Promise<Map<string, string>> {
  const unique = Array.from(new Set(ids.filter((id) => typeof id === "string" && id.length > 0)));
  const out = new Map<string, string>();
  if (unique.length === 0) return out;
  const { data, error } = await db
    .from("entities")
    .select("id, entity_type")
    .in("id", unique)
    .eq("user_id", userId);
  if (error) throw error;
  for (const row of (data ?? []) as Array<{ id: string; entity_type?: string | null }>) {
    if (typeof row.entity_type === "string" && row.entity_type.length > 0) {
      out.set(row.id, row.entity_type);
    }
  }
  return out;
}

type TypesScope = AgentRetrieveScope & { kind: "types" };

/** A query builder that can keep rows by the type of the entity a column names. */
type ScopedEntityQuery<Q> = {
  inScopedEntityIds(column: string, userId: string, types: string[], maxDepth: number): Q;
};

/**
 * The type-limited scope a list read narrows to, or `null` when it does not
 * narrow (no bound grant, a `"*"` grant, or audit mode, which logs
 * `would_narrow` instead). Call once per read and pass the result to
 * {@link narrowQueryToScope} for each query of that read (rows and count), so
 * audit writes one line. `operation` labels the audit line where no ambient
 * label exists (MCP resource reads). `refusalLogged` says the request's refusal
 * was already checked (and logged in audit mode) by the caller, so a grant with
 * no retrieve entry is not logged twice; `skipAuditLog` skips the audit step
 * (audit mode only) for a read enforce mode would have refused.
 */
export function narrowingScopeForList(
  operation?: string,
  options?: { refusalLogged?: boolean; skipAuditLog?: boolean }
): TypesScope | null {
  // Audit mode only: enforce refuses before it narrows, so a read already found
  // refusable (`skipAuditLog`) has no `would_narrow` to log.
  if (options?.skipAuditLog && getAgentRetrieveMode() === "audit") return null;
  const scope = currentRetrieveScope({
    narrows: true,
    operation,
    refusalLogged: options?.refusalLogged,
  });
  return scope?.kind === "types" ? scope : null;
}

/**
 * Narrow a query so every listed column names an entity of an allowed type
 * (merge chains followed, an id that resolves to nothing excluded, a NULL
 * column excluded: fail closed). The filter is part of the query, so totals
 * and pages describe the narrowed rows. With `scope` null the query is returned
 * unchanged.
 */
export function narrowQueryToScope<Q extends ScopedEntityQuery<Q>>(
  query: Q,
  scope: TypesScope | null,
  columns: string[],
  userId: string
): Q {
  if (!scope) return query;
  let narrowed = query;
  for (const column of columns) {
    narrowed = narrowed.inScopedEntityIds(
      column,
      userId,
      scope.types,
      MAX_ATTACHMENT_RESOLUTION_DEPTH
    );
  }
  return narrowed;
}

/**
 * The subset of `ids` the scope allows, by the same rule as
 * {@link narrowQueryToScope}. For rows already held in memory (an as-of replay)
 * that are filtered before `total` and paging are computed.
 */
export async function entityIdsAllowedByScope(
  ids: Array<string | null | undefined>,
  scope: TypesScope,
  userId: string
): Promise<Set<string>> {
  const unique = Array.from(
    new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0))
  );
  const allowed = new Set<string>();
  for (let i = 0; i < unique.length; i += 500) {
    const query = db
      .from("entities")
      .select("id")
      .eq("user_id", userId)
      .in("id", unique.slice(i, i + 500));
    const { data, error } = await narrowQueryToScope(query, scope, ["id"], userId);
    if (error) throw error;
    for (const row of (data ?? []) as Array<{ id: string }>) allowed.add(row.id);
  }
  return allowed;
}

/** Keep the relationship rows whose two endpoints the scope allows. */
export async function filterRelationshipRowsToScope<E extends Edge>(
  rows: E[],
  scope: TypesScope | null,
  userId: string
): Promise<E[]> {
  if (!scope) return rows;
  const allowed = await entityIdsAllowedByScope(
    rows.flatMap((row) => [row.source_entity_id, row.target_entity_id]),
    scope,
    userId
  );
  return rows.filter(
    (row) => allowed.has(row.source_entity_id) && allowed.has(row.target_entity_id)
  );
}

/**
 * Read of one named event (timeline event): the event's entity is checked as
 * a named entity is, merge chain included. An event with no entity, or whose
 * entity does not resolve, has no type to check and needs a `"*"` retrieve
 * entry (fail closed). `operation` names the read in the refusal text.
 */
export async function enforceRetrieveForEventEntity(
  entityId: string | null | undefined,
  userId: string,
  operation: string,
  options?: { refusalLogged?: boolean }
): Promise<void> {
  if (!boundRetrieveContext()) return;
  if (!entityId) {
    if (!options?.refusalLogged) enforceFullRetrieveScope(operation);
    return;
  }
  const wouldRefuse =
    (await enforceRetrieveForEntityIds([entityId], userId, options)) ||
    Boolean(options?.refusalLogged);
  if (getAgentRetrieveMode() === "audit") {
    // Audit mode never fails a read: a lookup made only to decide what enforce
    // would do is skipped when the entity check already refused, and an error
    // in it drops the line (the read proceeds as if the setting were off).
    if (wouldRefuse) return;
    try {
      await refuseIfEventEntityMissing(entityId, userId, operation);
    } catch {
      reportRetrieveScopeAuditError("lookup_failed");
    }
    return;
  }
  await refuseIfEventEntityMissing(entityId, userId, operation);
}

async function refuseIfEventEntityMissing(
  entityId: string,
  userId: string,
  operation: string
): Promise<void> {
  const { data, error } = await db
    .from("entities")
    .select("id")
    .eq("id", entityId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!data) enforceFullRetrieveScope(operation);
}

/**
 * Narrow a list of source ids to the retrieve scope. Under a type-limited grant a
 * source qualifies only when every observation behind it belongs to an entity of an
 * allowed type; a source with no backing rows, an entity whose type cannot be read,
 * or a failed lookup is not allowed (fail closed). With no scope, or a full (`*`)
 * grant, the ids are returned unchanged and no statement runs.
 */
export async function filterSourceIdsToScope(
  sourceIds: string[],
  userId: string
): Promise<string[]> {
  const scope = currentRetrieveScope({ narrows: sourceIds.length > 0 });
  if (!scope || scope.kind !== "types" || sourceIds.length === 0) return sourceIds;
  const { data, error } = await db
    .from("observations")
    .select("source_id, entity_id")
    .in("source_id", sourceIds)
    .eq("user_id", userId);
  if (error) throw error;
  const backing = (data ?? []) as Array<{ source_id: string; entity_id: string | null }>;
  const types = await entityTypesById(
    backing.map((row) => row.entity_id ?? ""),
    userId
  );
  return sourceIds.filter((sourceId) => {
    const rows = backing.filter((row) => row.source_id === sourceId);
    return (
      rows.length > 0 &&
      rows.every((row) => {
        const type = types.get(row.entity_id ?? "");
        return type !== undefined && scope.types.includes(type);
      })
    );
  });
}

type Edge = { source_entity_id: string; target_entity_id: string };

/**
 * Narrow a traversal result rooted at `rootId` to the scope: keep only edges
 * whose two endpoints are of allowed types, then keep only what is still
 * reachable from the root through kept edges, so nothing is reached through
 * an entity the grant may not read. An endpoint whose type cannot be read is
 * treated as not allowed (fail closed). Returns `null` when no scope binds.
 */
export async function narrowTraversalToScope<E extends Edge>(
  rootId: string,
  edges: E[],
  userId: string
): Promise<{ edges: E[]; entityIds: Set<string> } | null> {
  const scope = currentRetrieveScope({ narrows: true });
  if (scope === null || scope.kind === "all") return null;
  const ids = edges.flatMap((e) => [e.source_entity_id, e.target_entity_id]);
  const types = await entityTypesById([rootId, ...ids], userId);
  const allowed = (id: string) => {
    const t = types.get(id);
    return t !== undefined && scope.types.includes(t);
  };
  const usable = edges.filter((e) => allowed(e.source_entity_id) && allowed(e.target_entity_id));
  const reached = new Set<string>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const e of usable) {
      const a = reached.has(e.source_entity_id);
      const b = reached.has(e.target_entity_id);
      if (a !== b) {
        reached.add(a ? e.target_entity_id : e.source_entity_id);
        grew = true;
      }
    }
  }
  const kept = usable.filter(
    (e) => reached.has(e.source_entity_id) && reached.has(e.target_entity_id)
  );
  reached.delete(rootId);
  return { edges: kept, entityIds: reached };
}

/**
 * Keep only edges whose two endpoints are of types the scope allows (an
 * endpoint whose type cannot be read is not allowed). Callers that page or
 * count edges fetch the full matching set, filter, then count and page the
 * filtered set, so `total` agrees with the rows. Returns `null` when no
 * type-limited scope binds.
 */
export async function filterEdgesToScope<E extends Edge>(
  edges: E[],
  userId: string
): Promise<E[] | null> {
  const scope = currentRetrieveScope({ narrows: true });
  if (scope === null || scope.kind === "all") return null;
  const types = await entityTypesById(
    edges.flatMap((e) => [e.source_entity_id, e.target_entity_id]),
    userId
  );
  const allowed = (id: string) => {
    const t = types.get(id);
    return t !== undefined && scope.types.includes(t);
  };
  return edges.filter((e) => allowed(e.source_entity_id) && allowed(e.target_entity_id));
}

/**
 * True when a type-limited scope binds this request (always false in audit
 * mode, which logs `would_narrow` instead). For callers that use it to decide
 * whether to narrow.
 */
export function retrieveScopeIsTypeLimited(): boolean {
  const scope = currentRetrieveScope({ narrows: true });
  return scope !== null && scope.kind === "types";
}
