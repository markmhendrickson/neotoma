/**
 * Field rules shared by scoped read sign-in and schema registration, kept free
 * of service imports so both can use them without a cycle.
 */

/** Declared field types a scoped read may classify `scoped_safe: true`. */
export const SCOPED_SAFE_FIELD_TYPES: ReadonlySet<string> = new Set([
  "string",
  "number",
  "boolean",
  "date",
]);

/**
 * Field names always dropped from a scoped value projection: source, file,
 * interpretation, agent-attribution and provenance carriers, and any field
 * that holds an id (it may name a record outside the allowlist).
 */
export const SCOPED_INTERNAL_FIELD =
  /^(_|raw_fragments$|provenance$|schema_version$)|(^|_)(source|sources|file|files|interpretation|agent|idempotency|provenance)(_|$)|_ids?$/i;
