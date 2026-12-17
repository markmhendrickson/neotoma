/**
 * Observation Reducer Engine for Enhanced Reducer Engine (FU-056)
 *
 * Deterministic snapshot computation from observations with merge strategies.
 */

import {
  schemaRegistry,
  type FieldDefinition,
  type SchemaRegistryEntry,
  type ReducerConfig,
  type ObservationSourceRankValue,
  DEFAULT_OBSERVATION_SOURCE_PRIORITY,
} from "../services/schema_registry.js";
import { buildObservationSourceRankMap } from "../services/observation_source_rank.js";
import { validateFieldWithConverters } from "../services/field_validation.js";
import { getSchemaDefinition } from "../services/schema_definitions.js";
import { recoverJsonArrayString } from "../services/recover_json_array_string.js";
import { canonicalizePortableScalarKey, stableSerialize } from "../services/stable_serialize.js";
import { isCorrectionObservation } from "../services/correction_identity.js";

/** Per-observation bound that prevents one full-array write from exploding reducer work. */
export const MAX_MERGE_ARRAY_BY_KEY_ITEMS = 10_000;

export class MergeArrayByKeyLimitError extends Error {
  readonly code = "ERR_MERGE_ARRAY_BY_KEY_LIMIT";
  constructor(field: string) {
    super(
      `merge_array_by_key field "${field}" exceeds the ${MAX_MERGE_ARRAY_BY_KEY_ITEMS}-item ` +
        "per-observation limit. Use patch_array_item instead of full-array writes."
    );
    this.name = "MergeArrayByKeyLimitError";
  }
}

import {
  selectEntityLifecycleVisibility,
  type EntityLifecycleContext,
  type EntityLifecycleKind,
} from "../services/entity_lifecycle_authority.js";
import { acquireEntityLifecycleContext } from "../services/entity_lifecycle_storage.js";
import { getDb } from "../repositories/db/connection.js";

export interface Observation {
  entity_lifecycle_kind?: EntityLifecycleKind | null;
  entity_lifecycle_sequence?: number | null;
  entity_lifecycle_target_id?: string | null;
  id: string;
  entity_id: string;
  entity_type: string;
  schema_version: string;
  source_id: string;
  /**
   * Interpretation run that produced the observation. Null for structured
   * writes and corrections. Read only to recognise a correction
   * (see services/correction_identity.ts); loaders that do not carry it leave
   * it undefined, which counts as none.
   */
  interpretation_id?: string | null;
  observed_at: string;
  specificity_score: number | null;
  source_priority: number;
  /**
   * Kind of write (sensor / llm_summary / workflow_state / human /
   * import). Used as a tie-break after numeric `source_priority`.
   * Null / undefined for legacy rows written before the field existed;
   * those rank last within their `source_priority` bucket.
   */
  observation_source?: ObservationSourceRankValue | null;
  fields: Record<string, unknown>;
  created_at: string;
  user_id: string;
}

/**
 * Convert a `ReducerConfig.observation_source_priority` declaration (or
 * the shipped default) into a rank lookup where lower numbers win.
 * Unknown or missing values fall to `Number.MAX_SAFE_INTEGER` so they
 * sort last within their `source_priority` bucket without bypassing the
 * normal observed_at / id tie-break downstream. An unlisted `unspecified`
 * shares `llm_summary`'s rank (#2241, see buildObservationSourceRankMap).
 */
function buildObservationSourceRank(reducerConfig?: ReducerConfig): Map<string, number> {
  return buildObservationSourceRankMap(
    reducerConfig?.observation_source_priority ?? DEFAULT_OBSERVATION_SOURCE_PRIORITY
  );
}

function rankForObservationSource(
  obs: Pick<Observation, "observation_source">,
  rank: Map<string, number>
): number {
  const value = obs.observation_source;
  if (!value) return Number.MAX_SAFE_INTEGER;
  const r = rank.get(value);
  return r === undefined ? Number.MAX_SAFE_INTEGER : r;
}

function timestampMs(value: string | null | undefined): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function compareObservationRecencyThenId(a: Observation, b: Observation): number {
  const observedA = timestampMs(a.observed_at);
  const observedB = timestampMs(b.observed_at);
  if (observedA !== observedB) return observedB > observedA ? 1 : -1;

  const createdA = timestampMs(a.created_at);
  const createdB = timestampMs(b.created_at);
  if (createdA !== createdB) return createdB > createdA ? 1 : -1;

  return a.id.localeCompare(b.id);
}

/**
 * The reducer's own observation ordering, as a comparator.
 *
 * Observations are ordered by `observed_at` descending (most recent first),
 * then by `id` ascending as a stable tie-breaker. This is the order every
 * snapshot computation sorts into, so "the first observation" of an entity
 * means the first in THIS order. It is intentionally different from
 * `compareObservationRecencyThenId` above, which also consults `created_at`:
 * code that must agree with the reducer about which observation is current
 * (for example a conditional write comparing against the entity's current
 * winner) must use this function rather than copying the ordering or using the
 * recency comparator.
 *
 * Exported so there is one definition of the order; the reducer's own sort
 * calls it.
 *
 * Inherited behaviour, unchanged by the extraction (the body is the reducer's
 * previous private comparator verbatim): the id tie-break uses `localeCompare`,
 * which is locale-dependent rather than byte order, and an unparseable
 * `observed_at` makes the time subtraction NaN, which is not a consistent
 * comparator result. Callers that need either guarantee must validate
 * `observed_at` and choose an ordinal id comparison deliberately rather than
 * rely on this function for it.
 */
export function compareObservationsByReducerOrder(
  a: Pick<Observation, "observed_at" | "id">,
  b: Pick<Observation, "observed_at" | "id">
): number {
  // Primary: observed_at DESC (most recent first)
  const timeA = new Date(a.observed_at).getTime();
  const timeB = new Date(b.observed_at).getTime();
  if (timeB !== timeA) {
    return timeB - timeA;
  }
  // Secondary: id ASC (stable tie-breaker)
  return a.id.localeCompare(b.id);
}

/** Sort a copy of `observations` into {@link compareObservationsByReducerOrder} order. */
export function sortObservationsInReducerOrder<T extends Pick<Observation, "observed_at" | "id">>(
  observations: readonly T[]
): T[] {
  return [...observations].sort(compareObservationsByReducerOrder);
}

/**
 * The observations that may decide a field: the corrections among them when
 * there are any, otherwise all of them.
 *
 * This is the whole of the "corrections win" rule (#2033). It depends only on
 * each observation's own columns, never on position, arrival order or the
 * clock, so the same observation set narrows to the same candidates in any
 * order; the strategy that runs next then resolves them by its own total
 * order (observed_at, created_at, id), as it always has.
 */
function narrowToCorrections<T extends Parameters<typeof isCorrectionObservation>[0]>(
  observations: T[]
): T[] {
  const corrections = observations.filter(isCorrectionObservation);
  return corrections.length > 0 ? corrections : observations;
}

export interface SnapshotProjectionOptions {
  includeClearedFields?: boolean;
}

export interface EntitySnapshot {
  cleared_fields_included?: true;
  entity_id: string;
  entity_type: string;
  schema_version: string;
  snapshot: Record<string, unknown>;
  computed_at: string;
  observation_count: number;
  last_observation_at: string;
  provenance: Record<string, string>; // field → observation_id
  user_id: string;
}

type MergeStrategy =
  | "last_write"
  | "highest_priority"
  | "most_specific"
  | "merge_array"
  | "merge_array_by_key";

/**
 * The code-defined schema entry {@link ObservationReducer.computeSnapshot}
 * falls back to when the registry has no active schema for the type, or null.
 * `created_at` is left empty; the reducer never reads it.
 */
export function codeDefinedSchemaEntry(entityType: string): SchemaRegistryEntry | null {
  const codeSchema = getSchemaDefinition(entityType);
  if (!codeSchema) return null;
  return {
    id: "",
    entity_type: codeSchema.entity_type,
    schema_version: codeSchema.schema_version || "1.0",
    schema_definition: codeSchema.schema_definition,
    reducer_config: codeSchema.reducer_config,
    active: true,
    created_at: "",
  };
}

export class ObservationReducer {
  /**
   * Compute snapshot from observations
   *
   * Returns null if entity is deleted (has deletion observation with _deleted: true).
   */
  async computeSnapshot(
    entityId: string,
    observations: Observation[],
    pinnedSchema?: SchemaRegistryEntry,
    lifecycleContext?: EntityLifecycleContext,
    projection: SnapshotProjectionOptions = {}
  ): Promise<EntitySnapshot | null> {
    if (observations.length === 0) {
      throw new Error(`No observations found for entity ${entityId}`);
    }

    const auditObservations = observations;
    const context =
      lifecycleContext ??
      (await acquireEntityLifecycleContext(
        await getDb(),
        {
          id: entityId,
          user_id: observations[0].user_id,
          entity_type: observations[0].entity_type,
        },
        observations
      ));
    const visibility = selectEntityLifecycleVisibility(observations, context);
    if (visibility.hidden) return null;
    observations = visibility.factual_observations as Observation[];
    if (!observations.length) return null; // authority/baseline-only is not factual data
    const sortedObservations = this.sortObservations(observations);
    // Get entity type and user from first observation
    const entityType = observations[0].entity_type;
    const userId = observations[0].user_id;

    // Load schema and merge policies (pass userId to support user-specific schemas)
    let schemaEntry: SchemaRegistryEntry | null =
      pinnedSchema ?? (await schemaRegistry.loadActiveSchema(entityType, userId));
    if (!schemaEntry && projection.includeClearedFields) {
      throw new Error("Nullable winning projection requires an active schema");
    }
    if (!schemaEntry) {
      const codeSchema = getSchemaDefinition(entityType);
      if (codeSchema) {
        schemaEntry = {
          id: "",
          entity_type: codeSchema.entity_type,
          schema_version: codeSchema.schema_version || "1.0",
          schema_definition: codeSchema.schema_definition,
          reducer_config: codeSchema.reducer_config,
          active: true,
          created_at: sortedObservations[0].observed_at,
        };
      }
    }
    if (!schemaEntry) {
      // For v0.1.0, use default merge policies if no schema exists
      console.warn(`No active entity schema found for entity type ${entityType}, using defaults`);
      const computed = await this.computeSnapshotWithDefaults(entityId, observations);
      if (computed)
        computed.observation_count =
          context.mode === "historical"
            ? auditObservations.filter(
                (o) =>
                  (!context.at || Date.parse(o.observed_at) <= Date.parse(context.at)) &&
                  (!context.at_ingested ||
                    Date.parse(o.created_at) <= Date.parse(context.at_ingested))
              ).length
            : auditObservations.length;
      return computed;
    }

    // Use the active schema version (the one used for computation), not the observation's schema_version
    const schemaVersion = schemaEntry.schema_version;
    const schemaDef = schemaEntry.schema_definition;
    const reducerConfig = schemaEntry.reducer_config;
    const observationSourceRank = buildObservationSourceRank(reducerConfig);

    // Compute snapshot by applying merge strategies per field
    const snapshot: Record<string, unknown> = {};
    const provenance: Record<string, string> = {};

    // Get unique fields from observations, projected through the active schema.
    // Only fields defined in the schema appear in the snapshot; observation data
    // for removed fields is not deleted, but stays hidden until re-added.
    const schemaFields = new Set(Object.keys(schemaDef.fields));
    const allFields = new Set<string>();
    for (const obs of sortedObservations) {
      for (const field of Object.keys(obs.fields)) {
        if (schemaFields.has(field)) {
          allFields.add(field);
        }
      }
    }

    // Apply merge strategy for each field
    for (const field of allFields) {
      const policy = reducerConfig.merge_policies[field];
      const strategy = policy?.strategy || "last_write";
      const tieBreaker = policy?.tie_breaker || "observed_at";
      const fieldDef = schemaDef.fields[field];

      const result = this.applyMergeStrategy(
        field,
        sortedObservations,
        strategy,
        tieBreaker,
        fieldDef,
        observationSourceRank,
        policy?.key_field
      );

      const selectedClear =
        projection.includeClearedFields &&
        ["last_write", "highest_priority", "most_specific"].includes(strategy);
      if (result && result.value !== undefined && (result.value !== null || selectedClear)) {
        snapshot[field] = result.value;
        provenance[field] = result.source_observation_id;
      }
    }

    // Find most recent observation timestamp (deterministic - derived from data, not wall-clock)
    const lastObservationAt = sortedObservations[0].observed_at;

    return {
      ...(projection.includeClearedFields ? { cleared_fields_included: true as const } : {}),
      entity_id: entityId,
      entity_type: entityType,
      schema_version: schemaVersion,
      snapshot,
      computed_at: lastObservationAt,
      observation_count:
        context.mode === "historical"
          ? auditObservations.filter(
              (o) =>
                (!context.at || Date.parse(o.observed_at) <= Date.parse(context.at)) &&
                (!context.at_ingested ||
                  Date.parse(o.created_at) <= Date.parse(context.at_ingested))
            ).length
          : auditObservations.length,
      last_observation_at: lastObservationAt,
      provenance,
      user_id: userId,
    };
  }

  /**
   * Reduce one field from a single observation through exactly the strategy,
   * correction narrowing and converters {@link computeSnapshot} applies, with
   * the same rule for whether the field appears in a persisted snapshot.
   *
   * This equals the full reduction of the field only when that observation is
   * the field's winner over the whole history. The caller must establish that
   * (see snapshot_incremental.ts); this method does not.
   *
   * Returns `undefined` when the field is not declared by the schema (the
   * snapshot ignores it), `null` when the field drops out of the snapshot, and
   * the value and provenance entry otherwise.
   */
  reduceFieldFromSoleObservation(
    field: string,
    observation: Observation,
    schemaEntry: SchemaRegistryEntry
  ): { value: unknown; source_observation_id: string } | null | undefined {
    const schemaDef = schemaEntry.schema_definition;
    if (!Object.prototype.hasOwnProperty.call(schemaDef.fields, field)) return undefined;
    const reducerConfig = schemaEntry.reducer_config;
    const policy = reducerConfig.merge_policies[field];
    const result = this.applyMergeStrategy(
      field,
      [observation],
      policy?.strategy || "last_write",
      policy?.tie_breaker || "observed_at",
      schemaDef.fields[field],
      buildObservationSourceRank(reducerConfig),
      policy?.key_field
    );
    if (result && result.value !== undefined && result.value !== null) return result;
    return null;
  }

  /**
   * Sort observations deterministically, in the reducer's own order
   * (see {@link compareObservationsByReducerOrder}).
   */
  private sortObservations(observations: Observation[]): Observation[] {
    return sortObservationsInReducerOrder(observations);
  }

  /**
   * Apply merge strategy to field
   *
   * Applies converters from the active schema to ensure snapshot values
   * conform to the schema type, even if observations have old types.
   */
  private applyMergeStrategy(
    field: string,
    observations: Observation[],
    strategy: MergeStrategy,
    tieBreaker: "observed_at" | "source_priority",
    fieldDef?: FieldDefinition,
    observationSourceRank: Map<string, number> = buildObservationSourceRank(),
    keyField?: string
  ): { value: unknown; source_observation_id: string } | null {
    // Treat null as an explicit clear. Only undefined means the observation did
    // not carry this field and should be ignored by the reducer.
    const relevantObservations = observations.filter(
      (obs) =>
        Object.prototype.hasOwnProperty.call(obs.fields, field) && obs.fields[field] !== undefined
    );

    if (relevantObservations.length === 0) {
      // Field exists in schema but not in any observations - skip it
      return null;
    }

    // A correction is authoritative on a field projected by the current schema
    // while stored with the entity, until a later correction replaces it (#2033), whatever merge strategy the field declares and
    // whatever source_priority or observation_source another write carries.
    // When any observation of this field is a correction, only corrections
    // take part in the strategy below, so no ordinary write can displace one
    // and a later correction replaces an earlier one by the strategy's own
    // order. On merge_array the latest correction alone sets the array (#2341);
    // merge_array_by_key combines corrections by key.
    const candidates = narrowToCorrections(relevantObservations);

    // Get merged value using strategy
    let mergedResult: { value: unknown; source_observation_id: string };
    switch (strategy) {
      case "last_write":
        mergedResult = this.lastWriteWins(field, candidates);
        break;

      case "highest_priority":
        mergedResult = this.highestPriority(field, candidates, tieBreaker, observationSourceRank);
        break;

      case "most_specific":
        mergedResult = this.mostSpecific(field, candidates, tieBreaker, observationSourceRank);
        break;

      case "merge_array":
        mergedResult = this.mergeArray(field, candidates, fieldDef);
        break;

      case "merge_array_by_key":
        mergedResult = this.mergeArrayByKey(field, candidates, keyField);
        break;

      default:
        throw new Error(`Unknown merge strategy: ${strategy}`);
    }

    if (mergedResult.value === undefined || mergedResult.value === null) {
      return mergedResult;
    }

    // Apply converters if field definition exists and value doesn't match type
    if (fieldDef) {
      const validationResult = validateFieldWithConverters(field, mergedResult.value, fieldDef);

      // If conversion was applied, use converted value
      // If value already matches type, use as-is
      // If conversion failed and should route to raw_fragments, still use the value
      // (we're in snapshot computation, not observation creation)
      if (!validationResult.shouldRouteToRawFragments) {
        return {
          value: validationResult.value,
          source_observation_id: mergedResult.source_observation_id,
        };
      }
      // If conversion failed, still return the original value
      // (better than losing data, even if type doesn't match)
    }

    return mergedResult;
  }

  /**
   * Last Write Wins strategy
   */
  private lastWriteWins(
    field: string,
    observations: Observation[]
  ): { value: unknown; source_observation_id: string } {
    // Observations already sorted by observed_at DESC.
    // Callers (notably computeSnapshotWithDefaults) pre-filter observations
    // down to those where this field is non-null, so the input list can be
    // empty for fields whose only observation is null. Return a sentinel
    // no-value result in that case; the caller drops it from the snapshot.
    //
    // #2033: a correction beats every ordinary write however recent, and among
    // corrections the latest wins on the same recency order highest_priority
    // uses (observed_at, then created_at, then id), so two corrections stamped
    // in the same millisecond still resolve by insertion time.
    const corrections = observations.filter(isCorrectionObservation);
    const latest =
      corrections.length > 0
        ? [...corrections].sort(compareObservationRecencyThenId)[0]
        : observations[0];
    if (!latest) {
      return { value: undefined, source_observation_id: "" };
    }
    return {
      value: latest.fields[field],
      source_observation_id: latest.id,
    };
  }

  /**
   * Highest Priority strategy
   */
  private highestPriority(
    field: string,
    observations: Observation[],
    tieBreaker: "observed_at" | "source_priority",
    observationSourceRank: Map<string, number>
  ): { value: unknown; source_observation_id: string } {
    const sorted = [...observations].sort((a, b) => {
      // Primary: source_priority DESC
      if (b.source_priority !== a.source_priority) {
        return b.source_priority - a.source_priority;
      }
      // Secondary: observation_source rank ASC (lower rank wins; null last)
      const rankA = rankForObservationSource(a, observationSourceRank);
      const rankB = rankForObservationSource(b, observationSourceRank);
      if (rankA !== rankB) return rankA - rankB;
      // Same numeric priority and source-kind tier: fall through to recency.
      // `tie_breaker: "source_priority"` is retained for compatibility with
      // existing schemas where source_priority is the declared trust axis; once
      // the primary priority comparison ties, repeated ordinary corrections at
      // that same tier still express replacement intent, so the newer write
      // must win before the final stable id fallback.
      return compareObservationRecencyThenId(a, b);
    });

    return {
      value: sorted[0].fields[field],
      source_observation_id: sorted[0].id,
    };
  }

  /**
   * Most Specific strategy
   */
  private mostSpecific(
    field: string,
    observations: Observation[],
    tieBreaker: "observed_at" | "source_priority",
    observationSourceRank: Map<string, number>
  ): { value: unknown; source_observation_id: string } {
    const sorted = [...observations].sort((a, b) => {
      // Primary: specificity_score DESC
      const scoreA = a.specificity_score ?? 0;
      const scoreB = b.specificity_score ?? 0;
      if (scoreB !== scoreA) {
        return scoreB - scoreA;
      }
      // Secondary: source_priority DESC when configured, else observed_at DESC.
      if (tieBreaker === "source_priority") {
        if (b.source_priority !== a.source_priority) {
          return b.source_priority - a.source_priority;
        }
      }
      // Tertiary (or secondary for observed_at tie_breaker):
      // observation_source rank ASC — sensors / workflow beat LLM
      // summaries when specificity and numeric priority are equal.
      const rankA = rankForObservationSource(a, observationSourceRank);
      const rankB = rankForObservationSource(b, observationSourceRank);
      if (rankA !== rankB) return rankA - rankB;
      // Final: observed_at DESC
      return new Date(b.observed_at).getTime() - new Date(a.observed_at).getTime();
    });

    return {
      value: sorted[0].fields[field],
      source_observation_id: sorted[0].id,
    };
  }

  /**
   * Merge Array strategy
   *
   * Note: For merge_array strategy, converters are applied to individual
   * array elements if fieldDef is provided. However, since merge_array
   * combines values from multiple observations, we apply converters to
   * each value before adding to the set.
   */
  private mergeArray(
    field: string,
    observations: Observation[],
    fieldDef?: FieldDefinition
  ): { value: unknown; source_observation_id: string } {
    const values = new Set<unknown>();
    const observationIds: string[] = [];

    // A correction (or any higher-priority write) must fully REPLACE the
    // array, not union into it — corrections are documented as highest
    // priority and "always win" (see issue #1541). Without this, a
    // `correct()` observation's array would be merged with every lower-
    // priority observation's array, so the field could never be cleanly
    // reset (and a prior malformed correction would persist forever).
    //
    // We restrict the union to only the observations carrying this field at
    // the MAXIMUM source_priority present. When all observations share the
    // same priority (the common, non-correction case) this is identical to
    // the previous union-all behavior. When a correction (priority 1000)
    // exists, only correction-tier observations are merged, so the
    // correction replaces lower-priority arrays.
    const maxPriority = observations.reduce(
      (max, obs) => (obs.source_priority > max ? obs.source_priority : max),
      Number.NEGATIVE_INFINITY
    );
    let topPriorityObservations = observations.filter((obs) => obs.source_priority === maxPriority);

    // #2341: every correction is written at the same priority (1000), so the
    // priority gate alone cannot let a later correction supersede an earlier
    // one — corrections would union with each other and `correct()` could add
    // array members but never remove them. Within the top tier, when any
    // observation is a correction, the latest correction (observed_at, then
    // created_at, then id: the same recency order the scalar rules use) is the
    // field's only contribution, so a later correction sets the array to
    // exactly its members, including `[]` (or a null, which also yields `[]`).
    // Ordinary writes at the same priority still union with each other.
    const topCorrections = topPriorityObservations.filter(isCorrectionObservation);
    const correctionWinner =
      topCorrections.length > 0
        ? [...topCorrections].sort(compareObservationRecencyThenId)[0]
        : undefined;
    if (correctionWinner) {
      topPriorityObservations = [correctionWinner];
    }

    for (const obs of topPriorityObservations) {
      // #1595: a transport/client may deliver a JSON-array-shaped *string*
      // (e.g. `'["a","b"]'`) to a merge_array field instead of a real array.
      // Recover it deterministically so it does not get added as a single
      // literal-string element. Shared heuristic in recover_json_array_string.ts
      // so this and canonicalizeArray cannot drift. A non-JSON string (and any
      // string that does not parse to an array) is left untouched.
      const rawValue = recoverJsonArrayString(obs.fields[field]) ?? obs.fields[field];
      if (rawValue !== undefined && rawValue !== null) {
        // Handle array values
        if (Array.isArray(rawValue)) {
          for (const item of rawValue) {
            // Apply converters to each array element if fieldDef exists
            if (fieldDef && fieldDef.type === "array" && fieldDef.converters) {
              // For array types, we'd need to know the element type
              // For now, just add the value as-is
              // TODO: Support element type conversion for arrays
              values.add(item);
            } else {
              values.add(item);
            }
          }
        } else {
          // Single value - apply converters if fieldDef exists
          if (fieldDef) {
            const validationResult = validateFieldWithConverters(field, rawValue, fieldDef);
            if (!validationResult.shouldRouteToRawFragments) {
              values.add(validationResult.value);
            } else {
              values.add(rawValue);
            }
          } else {
            values.add(rawValue);
          }
        }
        observationIds.push(obs.id);
      }
    }

    // A winning correction that clears the field (null or []) contributes no
    // member, but it is still the observation that decided the value.
    if (correctionWinner && observationIds.length === 0) {
      observationIds.push(correctionWinner.id);
    }

    return {
      value: Array.from(values),
      source_observation_id: observationIds.join(","), // Multiple sources
    };
  }

  /**
   * Merge Array By Key strategy
   *
   * Sibling of `merge_array` for structured collection fields whose items
   * carry a stable identity (e.g. `session_digest.tasks_claimed` rows keyed
   * by `claim_id`). Same priority-gating as `merge_array` (a correction, or
   * any strictly higher-priority write, fully replaces the lower-priority
   * array — see reducer.md §3.4), but within the top-priority tier, items
   * reconcile by `keyField` instead of Set-union: the item with the latest
   * `observed_at` (ties broken by observation id, ASC) wins per key, and
   * every distinct key present across the top-priority observations
   * survives. This is what lets two writers patch disjoint rows of the same
   * array concurrently without one write silently discarding the other's
   * row (the `session_digest.tasks_claimed` lost-update reproduction this
   * strategy exists to fix).
   *
   * A malformed `merge_array_by_key` policy without `key_field` is rejected;
   * silently degrading to Set-union would change the configured conflict
   * semantics. Items that lack a usable declared key remain preserved as
   * unkeyed rows so malformed historical data cannot silently vanish.
   */
  private mergeArrayByKey(
    field: string,
    observations: Observation[],
    keyField: string | undefined
  ): { value: unknown; source_observation_id: string } {
    if (!keyField) {
      throw new Error(
        `merge_array_by_key policy for field "${field}" is missing required key_field`
      );
    }

    const maxPriority = observations.reduce(
      (max, obs) => (obs.source_priority > max ? obs.source_priority : max),
      Number.NEGATIVE_INFINITY
    );
    const topPriorityObservations = observations.filter(
      (obs) => obs.source_priority === maxPriority
    );

    // Per key: track the winning item plus the (observed_at, id) of the
    // observation that contributed it, so a later top-priority observation
    // with the same key can be compared and only replace the winner when it
    // is strictly newer. Items without a usable key are carried through
    // unkeyed (by array index within their observation) so malformed rows
    // are preserved rather than silently dropped.
    const byKey = new Map<string, { item: unknown; observedAt: string; observationId: string }>();
    const unkeyed = new Map<string, { item: unknown; observedAt: string; observationId: string }>();
    const contributingObservationIds = new Set<string>();
    for (const obs of topPriorityObservations) {
      const rawValue = recoverJsonArrayString(obs.fields[field]) ?? obs.fields[field];
      if (rawValue === undefined || rawValue === null) continue;
      const items = Array.isArray(rawValue) ? rawValue : [rawValue];
      if (items.length > MAX_MERGE_ARRAY_BY_KEY_ITEMS) {
        throw new MergeArrayByKeyLimitError(field);
      }
      let contributed = false;

      for (const item of items) {
        const keyValue =
          item !== null && typeof item === "object" && !Array.isArray(item)
            ? (item as Record<string, unknown>)[keyField]
            : undefined;

        const key = canonicalizePortableScalarKey(keyValue);
        if (key === null) {
          const serialized = stableSerialize(item);
          if (!unkeyed.has(serialized)) {
            unkeyed.set(serialized, {
              item,
              observedAt: obs.observed_at,
              observationId: obs.id,
            });
          }
          contributed = true;
          continue;
        }

        // The portable scalar canonicalizer is shared with patch_array_item;
        // historical object/array or unsafe-number keys stay preserved as
        // unkeyed legacy rows instead of creating a public/reducer mismatch.
        const existing = byKey.get(key);
        if (!existing) {
          byKey.set(key, { item, observedAt: obs.observed_at, observationId: obs.id });
          contributed = true;
          continue;
        }

        // Latest observed_at wins per key; ties broken by observation id
        // (ASC) for determinism, matching compareObservationRecencyThenId's
        // tie-break axis used elsewhere in this reducer.
        const existingMs = timestampMs(existing.observedAt);
        const candidateMs = timestampMs(obs.observed_at);
        const candidateWins =
          candidateMs > existingMs ||
          (candidateMs === existingMs && obs.id.localeCompare(existing.observationId) < 0);
        if (candidateWins) {
          byKey.set(key, { item, observedAt: obs.observed_at, observationId: obs.id });
        }
        contributed = true;
      }

      if (contributed) contributingObservationIds.add(obs.id);
    }

    const mergedItems = [...byKey.values(), ...unkeyed.values()]
      // Deterministic output order: by observed_at ASC then observation id,
      // so repeated computation over the same observation set is stable
      // regardless of Map/array insertion order.
      .sort((a, b) => {
        const ms = timestampMs(a.observedAt) - timestampMs(b.observedAt);
        if (ms !== 0) return ms;
        return a.observationId.localeCompare(b.observationId);
      })
      .map((entry) => entry.item);

    return {
      value: mergedItems,
      source_observation_id: Array.from(contributingObservationIds).sort().join(","),
    };
  }

  /**
   * Compute snapshot with default merge policies (when no schema exists)
   *
   * Returns null if entity is deleted.
   */
  private async computeSnapshotWithDefaults(
    entityId: string,
    observations: Observation[]
  ): Promise<EntitySnapshot | null> {
    if (observations.length === 0) {
      throw new Error(`No observations found for entity ${entityId}`);
    }

    // Sort observations deterministically
    const sortedObservations = this.sortObservations(observations);

    const entityType = observations[0].entity_type;
    const schemaVersion = observations[0].schema_version || "1.0";
    const userId = observations[0].user_id;

    // Use last-write-wins for all fields
    const snapshot: Record<string, unknown> = {};
    const provenance: Record<string, string> = {};

    const allFields = new Set<string>();
    for (const obs of sortedObservations) {
      Object.keys(obs.fields).forEach((field) => allFields.add(field));
    }

    for (const field of allFields) {
      const result = this.lastWriteWins(
        field,
        sortedObservations.filter(
          (obs) =>
            Object.prototype.hasOwnProperty.call(obs.fields, field) &&
            obs.fields[field] !== undefined
        )
      );

      if (result.value !== undefined && result.value !== null) {
        snapshot[field] = result.value;
        provenance[field] = result.source_observation_id;
      }
    }

    const lastObservationAt = sortedObservations[0].observed_at;

    return {
      entity_id: entityId,
      entity_type: entityType,
      schema_version: schemaVersion,
      snapshot,
      computed_at: lastObservationAt,
      observation_count: observations.length,
      last_observation_at: lastObservationAt,
      provenance,
      user_id: userId,
    };
  }
}

export const observationReducer = new ObservationReducer();
