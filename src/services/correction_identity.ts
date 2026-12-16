/**
 * What makes an observation a correction (issues #2033 and #2341).
 *
 * A correction is authoritative on a field projected by the current schema
 * while its observation remains stored and associated with the entity, until a
 * later correction replaces it, whatever merge rule the field declares (#2033), and
 * on a merge_array field a later correction replaces the whole array (#2341).
 * To honour that, the reducer has to tell a correction from an ordinary write,
 * and it has to do so from the stored observation alone.
 *
 * This module is the single definition. It is dependency-free so that the
 * write side (`createCorrection`, which imports the two constants below) and
 * the read side (the reducer) cannot drift apart, and so modules that mock the
 * schema registry in tests still get the real predicate.
 *
 * Why a derived predicate and not a stored flag: it needs no schema change and
 * no backfill, and it recognises every correction already in the log, because
 * `createCorrection` has always written this exact shape.
 *
 * Why a request cannot produce it. The shape requires a NULL `observation_source`,
 * and the one guard that keeps that true is the non-null `observation_source`
 * every public writer stamps (`createObservation` falls back to
 * `DEFAULT_OBSERVATION_SOURCE`; the store paths and the interpretation and
 * schema-promotion writers stamp their own). Some public routes DO write a null
 * `source_id` and a caller-chosen priority (`POST /observations/create` is the
 * closest to the correction shape), so `source_id` is not what protects this:
 * the `observation_source` is. An integration test sends `source_priority: 1000`
 * through that route and asserts the stored row is not a correction, and it goes
 * red if the fallback is removed. Deletion and restore observations are excluded
 * because they carry no `specificity_score`, and write no schema field the
 * reducer merges. A new internal writer that omits `observation_source` while
 * using priority 1000 and specificity 1.0 would look like a correction; keep
 * that combination reserved for `createCorrection`.
 */

/**
 * The rule as agents read it, in the `correct` tool description (MCP), the YAML
 * mirror and the MCP spec. One definition so the prose cannot drift from the
 * reducer: a test fails if any of those surfaces stops carrying it, including
 * the merge_array_by_key exception.
 */
export const CORRECTION_RULE_TEXT =
  "A correction stays authoritative on its field when the current schema projects that field and its observation remains stored and associated with the entity, whatever the field's merge rule and whatever the priority or source kind of any other write, until a later correction replaces it; among corrections the later one wins by deterministic recency, and on a merge_array field it replaces the whole array (merge_array_by_key fields excepted: corrections combine by key).";

/** `source_priority` of every correction. The highest tier any in-tree writer uses for field data. */
export const CORRECTION_SOURCE_PRIORITY = 1000;

/** `specificity_score` of every correction. */
export const CORRECTION_SPECIFICITY_SCORE = 1.0;

/**
 * The columns the predicate reads. Loaders differ in what they carry through
 * (some flatten a null `source_id` to an empty string, some omit
 * `interpretation_id`), so absence and emptiness both count as "none".
 */
export interface CorrectionIdentityFields {
  source_id?: string | null;
  interpretation_id?: string | null;
  observation_source?: string | null;
  source_priority?: number | null;
  specificity_score?: number | null;
}

/**
 * True when the observation has the shape `createCorrection` writes: no source
 * document, no interpretation run, no declared `observation_source`, priority
 * 1000, specificity 1.0.
 */
export function isCorrectionObservation(obs: CorrectionIdentityFields): boolean {
  return (
    obs.source_priority === CORRECTION_SOURCE_PRIORITY &&
    obs.specificity_score === CORRECTION_SPECIFICITY_SCORE &&
    !obs.source_id &&
    !obs.interpretation_id &&
    !obs.observation_source
  );
}
