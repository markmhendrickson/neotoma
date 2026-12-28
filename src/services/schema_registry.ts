/**
 * Schema Registry Service for Schema Registry Service (FU-057)
 *
 * Manages config-driven entity schemas, versions, and merge policies.
 */

import { db } from "../db.js";
import {
  PlanningDeclarationSchema,
  type PlanningDeclaration,
  type SchemaRegistryCoverage,
} from "../shared/schema_planning.js";
import { getDb } from "../repositories/db/connection.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { DbConnection } from "../repositories/db/driver.js";
import { readThroughSchemaRegistryCache } from "../repositories/db/schema_registry_cache.js";
import { normalizeSearchText } from "../shared/search_normalization.js";
import {
  checkPluralEntityType,
  enforceEntityTypeGuards,
  suggestSingular,
} from "./entity_type_guard.js";
import {
  prepareEntitySnapshotWithEmbedding,
  upsertEntitySnapshotWithEmbedding,
} from "./entity_snapshot_embedding.js";
import { spawn } from "child_process";
import { WIN_SHELL } from "../shared/spawn_platform.js";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import {
  validatePattern,
  SchemaPatternRefusalError,
  MAX_PATTERNS_PER_CONDITION,
  MAX_PATTERNS_PER_SCHEMA,
} from "./safe_pattern.js";
import { isEmbeddedMode, runtimeEnv } from "../config_embedded.js";
import { SCOPED_INTERNAL_FIELD, SCOPED_SAFE_FIELD_TYPES } from "./scoped_field_rules.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function logSchemaRegistryInfo(message: string): void {
  process.stderr.write(`${message}\n`);
}

async function applyBuiltInSchemaIdentityDefaults(
  entry: SchemaRegistryEntry | null
): Promise<SchemaRegistryEntry | null> {
  if (!entry) return entry;
  const { ENTITY_SCHEMAS } = await import("./schema_definitions.js");
  const builtIn = ENTITY_SCHEMAS[entry.entity_type];
  const builtInDefinition = builtIn?.schema_definition;

  /** Code-defined default; DB row wins when it already sets guest_access_policy. */
  function mergeGuestAccessFromCode(base: SchemaRegistryEntry): SchemaRegistryEntry {
    const guestFromCode = builtIn?.metadata?.guest_access_policy;
    if (!guestFromCode || base.metadata?.guest_access_policy) {
      return base;
    }
    return {
      ...base,
      metadata: { ...(base.metadata ?? {}), guest_access_policy: guestFromCode },
    };
  }

  if (!builtInDefinition) {
    return mergeGuestAccessFromCode(entry);
  }

  const schemaDefinition = { ...entry.schema_definition };
  let changed = false;
  if (!schemaDefinition.canonical_name_fields && builtInDefinition.canonical_name_fields) {
    schemaDefinition.canonical_name_fields = builtInDefinition.canonical_name_fields;
    changed = true;
  }
  if (!schemaDefinition.name_collision_policy && builtInDefinition.name_collision_policy) {
    schemaDefinition.name_collision_policy = builtInDefinition.name_collision_policy;
    changed = true;
  }
  if (!schemaDefinition.identity_opt_out && builtInDefinition.identity_opt_out) {
    schemaDefinition.identity_opt_out = builtInDefinition.identity_opt_out;
    changed = true;
  }

  const withDef = changed ? { ...entry, schema_definition: schemaDefinition } : entry;
  return mergeGuestAccessFromCode(withDef);
}

export interface ConverterDefinition {
  from: "number" | "string" | "boolean" | "array" | "object";
  to: "string" | "number" | "date" | "boolean" | "array" | "object";
  function: string; // Converter function name
  deterministic: boolean; // Must be true for MVP
}

/**
 * Declarative value constraints for a schema field (#1756).
 *
 * All constraint properties are optional and independent. When multiple
 * properties are declared they are all evaluated; a value only passes when
 * every applicable constraint is satisfied.
 *
 * Enforcement is controlled by {@link SchemaDefinition.constraint_violation_policy}.
 */
export interface FieldConstraints {
  /**
   * Inclusive lower bound for numeric fields (`type: "number"`).
   * Values strictly less than `min` are violations.
   */
  min?: number;
  /**
   * Inclusive upper bound for numeric fields (`type: "number"`).
   * Values strictly greater than `max` are violations.
   */
  max?: number;
  /**
   * Exhaustive list of allowed values. A stored value that does not appear in
   * this list is a violation. Applies to both `string` and `number` fields;
   * comparison is strict-typed (string `"1"` ≠ number `1`).
   */
  enum?: Array<string | number>;
  /**
   * Regular-expression string that the stored value must match. Only applied
   * to `string` fields; ignored for other types. The pattern is anchored only
   * if the caller includes `^`/`$`. Registration limits it to 256 characters
   * and refuses backreferences, nested variable quantifiers and repeated
   * alternations with overlapping branches; evaluation is bounded in time and
   * subject length (see `safe_pattern.ts`).
   */
  pattern?: string;
  /**
   * Explicit set of disallowed (sentinel) values. A stored value that matches
   * any entry is a violation. Useful for banning sentinel defaults such as
   * `0`, `-1`, or `"N/A"` without specifying a full allow-list.
   * Comparison is strict-typed.
   */
  banned?: Array<string | number>;
}

export interface FieldDefinition {
  type: "string" | "number" | "date" | "boolean" | "array" | "object";
  required?: boolean;
  /**
   * Scoped read-only sign-in classification. A scoped read may serialize this
   * field's value only when it is `true` here AND the field is named in the
   * grant's issuance-time safe-field set. Absent means unsafe, so a new or
   * unclassified field is dropped until a reviewed change marks it.
   */
  scoped_safe?: boolean;
  validator?: string;
  preserveCase?: boolean; // Preserve case for this field during canonicalization
  preserveWhitespace?: boolean; // Preserve exact whitespace, including line endings
  description?: string; // Field description
  converters?: ConverterDefinition[]; // Field type converters
  /** Declarative write-time value constraints for this field. See {@link FieldConstraints}. */
  constraints?: FieldConstraints;

  /**
   * Declarative sensitivity classification for this field (#1975).
   *
   * Read by the instance store-policy evaluator: when an instance configures a
   * `max_sensitivity_class`, a write touching a field classified ABOVE that
   * threshold is denied with `field_sensitivity_exceeded`. Ordering is
   * `public < internal < sensitive < restricted`.
   *
   * This exists so sensitivity is a property of the *schema* rather than a
   * hardcoded list of "sensitive types" in the policy code
   * (`docs/foundation/schema_agnostic_design_rules.md`): a new entity type
   * becomes governable by declaring this, with no change to `src/`.
   *
   * When omitted, the field is treated as `public` — an undeclared field never
   * trips the gate, so adding the policy engine cannot retroactively reject
   * writes that schemas never classified.
   */
  sensitivity_class?: SensitivityClass;
}

/**
 * Field sensitivity levels, ordered least → most sensitive (#1975).
 *
 * Used both by `FieldDefinition.sensitivity_class` (what a field *is*) and by
 * the instance policy's `max_sensitivity_class` (what an instance will *hold*).
 */
export type SensitivityClass = "public" | "internal" | "sensitive" | "restricted";

/** Rank of each class for threshold comparison. Higher = more sensitive. */
export const SENSITIVITY_CLASS_RANK: Record<SensitivityClass, number> = {
  public: 0,
  internal: 1,
  sensitive: 2,
  restricted: 3,
};

/**
 * A single identity rule used to derive an entity's canonical_name.
 *
 * - `string` — single-field rule. Matches when that field is present and
 *   non-empty on the payload. Only valid inside an ordered rule list that
 *   includes at least one `{ composite: [...] }` entry (otherwise the whole
 *   array is treated as a legacy single-composite declaration for
 *   backward-compat; see `SchemaDefinition.canonical_name_fields`).
 * - `{ composite: string[] }` — composite rule. Matches only when every
 *   declared field is present and non-empty. Used for both legacy semantics
 *   (a flat `string[]` array) and the explicit object form in ordered lists.
 */
export type CanonicalNameRule = string | { composite: string[] };

/**
 * Declarative rules that drive per-type behavior from the schema instead of
 * hardcoded branches. See `docs/foundation/schema_agnostic_design_rules.md`.
 */
export interface SchemaTypeSummary {
  entity_type: string;
  schema_version: string;
  field_names: string[];
  field_summary: Record<string, { type: string; required: boolean }>;
  planning?: PlanningDeclaration;
  planning_error?: "invalid_declaration";
  similarity_score?: number;
  match_type?: "keyword" | "vector";
}

export interface SchemaDefinition {
  /** Instance-defined planning stratum; never an execution or edit grant. */
  planning?: PlanningDeclaration;
  fields: Record<string, FieldDefinition>;

  /**
   * Identity rules used to compose this entity's canonical_name. Two accepted
   * shapes:
   *
   * 1. Legacy single composite — `string[]`. Every field must be present and
   *    non-empty; otherwise falls through to the heuristic. Joined with "|"
   *    and prefixed by entity_type, e.g. `receipt:2025-08-06|Ecoveritas|7.45`.
   *    All existing declarations keep this meaning.
   *
   * 2. Ordered precedence rules — `Array<string | { composite: string[] }>`.
   *    An array that contains at least one `{ composite: [...] }` entry is
   *    interpreted as ordered rules: each string is a single-field rule, each
   *    `composite` is an all-required rule. The resolver walks the list and
   *    uses the first rule whose fields are all present. A schema that needs
   *    ordered single-field semantics for every rule should use the
   *    `{ composite: [...] }` form for at least one rule to opt in
   *    unambiguously (e.g. `[{composite:["tax_id"]}, "domain", "legal_name"]`).
   *
   * When omitted, canonical_name falls back to generic heuristics.
   */
  canonical_name_fields?: CanonicalNameRule[];

  /**
   * For a composite identity ending in `date_field`, append a SHA-256 digest
   * of `content_field` when the date value has no time component. This is an
   * explicit, versioned identity change; absent declarations retain their
   * original canonical names. Empty content cannot establish this identity.
   */
  date_only_identity_digest?: { date_field: string; content_field: string };

  /**
   * Fields that carry real event timestamps and should emit timeline events.
   * When present, only these fields drive timeline emission for this type
   * (plus the small global set of always-temporal fields like `start_date`,
   * `end_date`, `due_date`). When omitted, falls back to the permissive
   * heuristic detector but logs a warning for unseeded types.
   */
  temporal_fields?: Array<{
    field: string;
    event_type?: string;
  }>;

  /**
   * Fields whose string values are references to other entities. Used to
   * auto-create REFERS_TO edges at store time.
   *
   * By default a reference field only links to an EXISTING target entity —
   * "we do not invent targets" (see `schema_reference_linking.ts`). Set
   * `resolve_target: true` to opt into get-or-create-with-fuzzy-match
   * semantics instead (see `company_resolution.ts`): the field value is
   * normalized, matched against existing `target_entity_type` entities via
   * exact-normalized-name first and then a conservative Levenshtein
   * similarity pass, and a new target entity is created only when neither
   * finds a match. Currently only `target_entity_type: "company"` is wired
   * to a resolver (`resolveCompanyEntity`); other target types with
   * `resolve_target: true` fall back to the existing skip-if-missing
   * behavior with a one-time warning.
   */
  reference_fields?: Array<{
    field: string;
    target_entity_type: string;
    relationship_type?: string;
    resolve_target?: boolean;
  }>;

  /**
   * Alternate entity_type names that should resolve to this schema. Used by
   * the duplicate-type detector to bias toward the canonical singular type.
   */
  aliases?: string[];

  /**
   * Natural-language concept phrases that bridge a free-text query to this
   * entity_type during lexical search (#1496). Queries name a concept ("bank
   * account", "savings account") rather than the stored `entity_type`
   * ("financial_account"). When a normalized query token or adjacent token
   * pair matches one of these phrases, the entity_type is treated as a
   * type-match hint so its rows survive the partial-token fallback even when
   * the literal type name is absent from the query.
   *
   * Declared on the schema (not hardcoded in the search module) per
   * docs/foundation/schema_agnostic_design_rules.md: adding a new finance /
   * domain type with its own concept words requires only a registry edit, no
   * change to `src/`. Entries are normalized (lowercased, punctuation/hyphen
   * stripped) at read time; declare them in plain lowercase. Prefer compound
   * phrases over bare single tokens to keep precision high ("bank account",
   * not "account").
   *
   * This is deterministic and additive: it only widens which entity types a
   * query *can* match, never narrows results.
   */
  query_synonyms?: string[];

  /**
   * Snapshot fields that carry the identity-bearing text a caller is most
   * likely to type when resolving an entity of this type by identifier
   * (#1495). For `financial_account` the institution name ("Ibercaja") and
   * the account label live in `institution` / `account_name`, never in
   * `canonical_name` as a standalone token. Declaring these lets the
   * identifier-resolution fallback scan the right snapshot fields per type
   * instead of hardcoding finance-specific field names in a generic handler.
   *
   * Merged with the generic base set (name, full_name, title, email, domain,
   * company) at read time. When a type declares nothing, the generic base is
   * used and a structured warning is logged keyed by entity_type so drift is
   * auditable. See docs/foundation/schema_agnostic_design_rules.md.
   */
  identity_search_fields?: string[];

  /**
   * Explicit opt-out from `canonical_name_fields` (R2). When set, the schema
   * declares that it has no strong identifiers and intentionally resolves
   * via the heuristic canonical-name derivation. This is loud by design:
   * opt-outs appear in startup logs and may be counted in R4 basis stats so
   * that regressions are visible.
   *
   * Accepted value: `"heuristic_canonical_name"`. Reserved for bookkeeping
   * types (e.g. `agent_message`, `conversation`, `relationship`) and
   * schemas whose identity legitimately cannot be declared.
   *
   * At schema registration, a schema MUST declare either
   * `canonical_name_fields` or `identity_opt_out`.
   */
  identity_opt_out?: "heuristic_canonical_name";

  /**
   * Declarative policy for what the resolver should do when
   * {@link resolveEntityWithTrace} lands on an existing row via a path
   * that is NOT a schema-declared `canonical_name_fields` match (i.e.
   * `identityBasis !== "schema_rule"` and `!targetId`).
   *
   * - `"merge"` (default) — existing behavior: return the existing entity.
   *   Preserves backward compatibility for legacy bookkeeping types and any
   *   payload that intentionally wants heuristic de-duplication.
   * - `"warn"` — return the existing entity and append a non-fatal warning
   *   to the resolver trace (`heuristic_merge:*`). Intended for observability
   *   while migrating a schema toward `reject`.
   * - `"reject"` — throw {@link MergeRefusedError} so the structured-store
   *   pipeline surfaces `ERR_STORE_RESOLUTION_FAILED` per-observation. Use on
   *   schemas where heuristic title/name collisions would silently merge
   *   unrelated sessions (e.g. `conversation`, `conversation_message`).
   *
   * The policy composes with `strict: true` on the per-call options: `strict`
   * refuses ANY non-schema heuristic merge regardless of schema policy;
   * `reject` makes that refusal the default for that schema. `warn` is ignored
   * under `strict: true` (the strict refusal wins).
   *
   * When omitted, defaults to `"merge"` so every existing schema keeps its
   * current runtime behavior. Declaring this field is a conscious upgrade:
   * document the rationale in the schema snapshot README.
   */
  name_collision_policy?: "merge" | "warn" | "reject";

  /**
   * Declares that entities of this type describe identifiable natural persons
   * (#1975).
   *
   * Read by the instance store-policy evaluator to decide whether the
   * person-data gates apply: an instance configured with
   * `require_lawful_basis` or `require_provenance` enforces those gates ONLY
   * against types declaring `person_data: true`. Declaring it here rather than
   * branching on `entity_type === "contact"` in the policy code is what keeps
   * the evaluator schema-agnostic — a new person-bearing type becomes governed
   * by declaring this flag, with no change to `src/`.
   *
   * When omitted, defaults to `false`: the person-data gates never apply to a
   * type that has not classified itself, so enabling a policy cannot
   * retroactively reject writes for types that were never marked.
   */
  person_data?: boolean;

  /**
   * Names the field carrying the lawful basis / purpose tag for a
   * `person_data` type (#1975).
   *
   * When an instance sets `require_lawful_basis`, a write of this type must
   * carry a non-empty value in this field or it is denied with
   * `pii_gate_missing_basis`. The denial hint interpolates this field *name*
   * (never its value — guardrails MUST NOT 11).
   *
   * Defaults to `"lawful_basis"` when the type declares `person_data: true`
   * but omits this.
   */
  lawful_basis_field?: string;

  /**
   * Names the field carrying attribution/consent provenance for a
   * `person_data` type (#1975).
   *
   * When an instance sets `require_provenance`, a write of this type must
   * carry a non-empty value in this field or it is denied with
   * `provenance_required`.
   *
   * Defaults to `"data_source"` when the type declares `person_data: true` but
   * omits this.
   */
  provenance_field?: string;

  /**
   * Controls how the store path handles a field-level constraint violation
   * declared via {@link FieldConstraints} on one or more field definitions
   * (#1756).
   *
   * - `"reject"` (default when constraints are declared) — the store is
   *   aborted and a structured `ERR_CONSTRAINT_VIOLATION` error is returned to
   *   the caller. Declaring at least one `constraints` block on a field is
   *   itself the opt-in to enforcement; this policy makes rejection the
   *   default so schemas that care about data quality get hard guards without
   *   extra ceremony.
   * - `"warn"` — constraint violations are surfaced as non-blocking
   *   `CONSTRAINT_VIOLATION` entries in `store_warnings`. The write proceeds.
   *   Use this during rollout or for fields where bad data is preferable to a
   *   dropped write.
   *
   * Back-compat: a schema that declares NO `constraints` on any field is
   * completely unaffected by this policy regardless of its value. The
   * enforcement gate short-circuits before the constraint check when no
   * constraints are declared.
   *
   * When omitted, the effective default is `"reject"` for schemas that do
   * declare constraints, preserving the intuition that "declaring a constraint
   * means enforcing it."
   */
  constraint_violation_policy?: "reject" | "warn";

  /**
   * When `true`, the schema's `canonical_name_fields` are AUTHORITATIVE: if none
   * of the declared rules resolve for a write, derivation fails loudly
   * (`CanonicalNameUnresolvedError`) instead of falling back to the mutable
   * heuristic fields (name/title/first-string). This prevents a write that
   * misses the declared identity from silently minting a divergent entity that
   * never coalesces with its real twin once enriched — e.g. an issue stored with
   * only a `title` getting a title-keyed id that never merges with its
   * `(github_number, repo)` row (#1761).
   *
   * Only meaningful alongside a non-empty `canonical_name_fields`. Opt-in:
   * omitted/`false` preserves the legacy heuristic-fallback behavior for every
   * existing schema.
   */
  canonical_name_strict?: boolean;

  /**
   * Fields compared by the post-hoc duplicate detector (R5). When omitted,
   * the detector falls back to comparing canonical_name only, which is the
   * weakest possible signal. Declaring additional fields (e.g. ["email"],
   * ["name", "employer"]) produces richer candidate pairs without widening
   * the identity hash. The detector is read-only and never auto-merges; it
   * surfaces candidate pairs so an operator or agent can invoke
   * `merge_entities`.
   */
  duplicate_detection_fields?: string[];

  /**
   * Similarity threshold (0..1) at which the duplicate detector flags a
   * candidate pair for this schema. Defaults to 0.85 when omitted. Higher
   * values mean fewer, more conservative candidates. See R5 in
   * docs/subsystems/entity_merge.md.
   */
  duplicate_detection_threshold?: number;

  /**
   * Markdown instructions injected into agent context when entities of this
   * type are retrieved. Agents MUST treat this as behavioral context for the
   * entity type and apply it to the current turn. Individual entities may
   * store an `agent_instructions` snapshot field that extends or overrides
   * this schema-level value.
   *
   * Must be a non-empty string when present.
   */
  agent_instructions?: string;

  /**
   * Declarative store-time warnings emitted when an observation payload is
   * missing expected fields. Each entry describes one warning: if none of the
   * listed `fields` are present in the stored payload, the `message` is
   * appended to the response `warnings` array. The store operation is NOT
   * blocked — warnings are non-fatal and informational only.
   *
   * Example: require at least one identity field on `product_feedback`:
   * ```ts
   * store_warnings: [{
   *   code: "MISSING_IDENTITY_FIELDS",
   *   fields: ["feedback_source", "reporter_email", "reporter_name", "reporter_id"],
   *   message: "product_feedback stored without identity fields ...",
   * }]
   * ```
   */
  store_warnings?: Array<{
    /** Machine-readable warning code surfaced in the response. */
    code: string;
    /**
     * At least one of these fields must be present in the payload to suppress
     * the warning. If none are found the warning fires.
     *
     * Optional: a rule may instead declare `condition`. Exactly one of the two
     * spellings should be present; a rule declaring neither, or declaring a
     * condition the evaluator does not implement, emits a
     * `STORE_WARNING_RULE_NOT_EVALUATED` warning and is otherwise inert. It
     * never blocks the write — see `src/services/store_warning_rule.ts`.
     */
    fields?: string[];
    /**
     * Declarative spelling of the same idea. `missing_all_of` fires the
     * warning when every named field is absent (undefined, null, or empty
     * string) — the equivalent of `fields` with all entries missing.
     */
    condition?: {
      missing_all_of?: string[];
    };
    /** Human-readable warning message included in the response. */
    message: string;
  }>;

  /**
   * Name of the field that carries the primary long-form content for an
   * entity of this type. Declaring this marks the schema as a "document"
   * type for store-time validation:
   *
   * - The store path emits a non-blocking `MISSING_CONTENT_FIELD` warning
   *   when this field is absent or empty on a stored observation, so agents
   *   receive feedback when they save only structured facets of a document
   *   (title, summary, risk_level, …) and drop the full body.
   *
   * Future: the canonical markdown renderer (`src/services/canonical_markdown.ts`)
   * will use this declaration to identify the document body field by schema
   * rather than by per-type heuristic (tracked in issue #949).
   *
   * Convention: prefer `"body"` for new document types. Established
   * alternatives like `"content"` (used by `note`/`gist`) are also valid —
   * the declaration only requires the named field to exist on the schema.
   *
   * See docs/foundation/schema_agnostic_design_rules.md and issue #949.
   */
  content_field?: string;

  /**
   * Schema-driven rules that auto-extract derived entities when an observation
   * of this type is stored. Each rule specifies conditions on the stored
   * payload and, when all conditions match, creates a new entity of the
   * declared `derived_entity_type` and links it to the source entity via the
   * declared `relationship_type` (defaults to `REFERS_TO`).
   *
   * Rules are evaluated after the primary entity has been committed. Failures
   * are non-fatal: logged as warnings and skipped, never blocking the primary
   * store.
   *
   * Example (awaiting-reply task from outbound email):
   * ```ts
   * derived_entities: [{
   *   conditions: [
   *     { field: "direction", op: "eq", value: "outbound" },
   *     { field: "body", op: "matches_any_pattern", patterns: [
   *       "\\?",
   *       "please let me know",
   *       "looking forward to hearing",
   *       "please reply",
   *       "awaiting your response",
   *     ]},
   *   ],
   *   derived_entity_type: "task",
   *   derived_fields: {
   *     title: { template: "Awaiting reply: {{subject}}" },
   *     task_type: { value: "awaiting_reply" },
   *     status: { value: "pending" },
   *     due_context: { value: "reply expected" },
   *   },
   *   relationship_type: "REFERS_TO",
   * }]
   * ```
   */
  derived_entities?: Array<{
    /**
     * All conditions must pass for this rule to fire. An empty conditions
     * array means the rule always fires.
     */
    conditions: Array<{
      /** Field on the stored payload to evaluate. */
      field: string;
      /** Comparison operator. */
      op:
        | "eq" // strict equality (string/number/boolean)
        | "neq" // not equal
        | "present" // field is present and non-null/non-empty
        | "absent" // field is missing or null/empty
        | "matches_any_pattern"; // case-insensitive substring/regex match against any pattern
      /** Value to compare against (used by eq / neq). */
      value?: unknown;
      /**
       * Patterns for matches_any_pattern. A pattern is a case-insensitive
       * substring or JS RegExp source string. The condition passes when at
       * least one pattern matches the field's string value.
       */
      patterns?: string[];
    }>;
    /** Entity type of the entity to extract. */
    derived_entity_type: string;
    /**
     * Fields to set on the derived entity. Each entry is either a literal
     * value or a template string (using `{{field}}` placeholders resolved
     * from the source entity's stored payload).
     */
    derived_fields: Record<string, { value: unknown } | { template: string }>;
    /**
     * Relationship type to create between the source entity (as `source`)
     * and the derived entity (as `target`). Defaults to `"REFERS_TO"`.
     */
    relationship_type?: string;
  }>;
}

/** Known opt-out tokens for {@link SchemaDefinition.identity_opt_out}. */
const VALID_IDENTITY_OPT_OUT_TOKENS = new Set<string>(["heuristic_canonical_name"]);

/**
 * Valid values for the `observation_source` field on observations (kept in
 * sync with the Zod enum in `src/shared/action_schemas.ts` and the OpenAPI
 * `Observation.observation_source` enum). Declared here so the schema
 * registry can validate `observation_source_priority` without importing
 * the Zod module and creating a cycle.
 */
export const OBSERVATION_SOURCE_RANK_VALUES = [
  "sensor",
  "llm_summary",
  "workflow_state",
  "human",
  "import",
  "sync",
  // #2241: a schema MAY rank `unspecified` explicitly. When a priority list
  // does not name it, buildObservationSourceRankMap
  // (observation_source_rank.ts) ranks it level with `llm_summary`.
  "unspecified",
] as const;

export type ObservationSourceRankValue = (typeof OBSERVATION_SOURCE_RANK_VALUES)[number];

/**
 * Default ranking applied by the reducer when a `source_priority` tie
 * remains and the schema does not declare its own
 * `observation_source_priority`. Sensors (ground-truth emissions)
 * outrank deterministic workflow transitions, which outrank LLM
 * summaries, which outrank direct human writes (lower ranked because
 * humans should use {@link ../services/correction.ts} for authoritative
 * overrides), which outrank batch imports.
 */
export const DEFAULT_OBSERVATION_SOURCE_PRIORITY: readonly ObservationSourceRankValue[] = [
  "sensor",
  "workflow_state",
  "llm_summary",
  "human",
  "import",
  "sync",
] as const;

export interface ReducerConfig {
  merge_policies: Record<
    string,
    {
      strategy:
        | "last_write"
        | "highest_priority"
        | "most_specific"
        | "merge_array"
        | "merge_array_by_key";
      tie_breaker?: "observed_at" | "source_priority";
      /**
       * Required when `strategy` is `merge_array_by_key`. Name of the field
       * on each array item that identifies it across observations (e.g.
       * `claim_id`). Within the top-priority tier (same priority-gating rule
       * as `merge_array` — see reducer.md §3.4), items are reconciled by this
       * key instead of Set-union: the item with the latest `observed_at`
       * (ties broken by observation id) wins per key, and every distinct key
       * survives. Ignored for other strategies.
       */
      key_field?: string;
    }
  >;
  /**
   * Ordered ranking of `observation_source` values, highest-priority
   * first. Applied by {@link ../reducers/observation_reducer.ts} as a
   * tie-breaker *after* numeric `source_priority` (and, for the
   * `most_specific` strategy, `specificity_score`), before the final
   * `observed_at` / id tie-break. Schema-agnostic: any schema may
   * override the default order by declaring this field; unknown enum
   * values sort last. When omitted, the reducer uses
   * {@link DEFAULT_OBSERVATION_SOURCE_PRIORITY}.
   */
  observation_source_priority?: readonly ObservationSourceRankValue[];
}

export interface IconMetadata {
  icon_type: "lucide" | "svg";
  icon_name: string; // Lucide icon name or 'custom'
  icon_svg?: string; // SVG code for custom icons
  confidence?: number; // Match confidence (0-1)
  generated_at: string; // ISO timestamp
}

export type GuestAccessPolicyMode =
  | "closed"
  | "read_only"
  | "submit_only"
  | "submitter_scoped"
  | "open";

export interface SchemaMetadata {
  label?: string;
  description?: string;
  category?: "finance" | "productivity" | "knowledge" | "health" | "media" | "agent_runtime";
  icon?: IconMetadata;
  test?: boolean; // Mark schemas created for testing
  test_marked_at?: string; // ISO timestamp when test schema was marked
  guest_access_policy?: GuestAccessPolicyMode;
  /**
   * Bundle that originated this schema, e.g. `core` or `crm`. Added in Bundles m2.
   * Optional/inert until the seed-ownership migration (m3) populates it; carried
   * now so the registry interface is forward-compatible. (From PR #363, castor-agent.)
   */
  bundle?: string;
  /** Version of the originating bundle at registration time, e.g. `1.0.0`. */
  bundle_version?: string;
}

export interface SchemaRegistryEntry {
  id: string;
  entity_type: string;
  schema_version: string;
  schema_definition: SchemaDefinition;
  reducer_config: ReducerConfig;
  active: boolean;
  created_at: string;
  user_id?: string | null;
  scope?: "global" | "user";
  metadata?: SchemaMetadata;
}

/**
 * #2379: one raw_fragments group that `migrateRawFragmentsToObservations`
 * did not promote to an observation, with a machine-readable reason so a
 * caller (or `updateSchemaIncremental`'s response) can report truthfully
 * rather than inferring success from the request flag alone.
 */
export interface SkippedMigrationGroup {
  field_name: string;
  reason:
    | "no_entity_resolution"
    | "no_active_schema"
    | "observation_insert_failed"
    | "already_promoted"
    | "unexpected_error";
  count: number;
}

export async function loadCodeDefinedSchemaEntry(
  entityType: string
): Promise<SchemaRegistryEntry | null> {
  const { ENTITY_SCHEMAS } = await import("./schema_definitions.js");
  const normalized = normalizeEntityTypeForSchema(entityType);
  const schema = ENTITY_SCHEMAS[entityType] ?? ENTITY_SCHEMAS[normalized];
  if (!schema) return null;

  return {
    id: "",
    entity_type: schema.entity_type,
    schema_version: schema.schema_version,
    schema_definition: schema.schema_definition,
    reducer_config: schema.reducer_config,
    active: true,
    created_at: new Date(0).toISOString(),
    user_id: null,
    scope: "global",
    metadata: schema.metadata ?? {},
  };
}

/**
 * R4: Shape returned by {@link deriveRequiredIdentityFields}. Captures the
 * minimum payload keys a caller must supply on `store_structured` for the
 * resolver to match via `schema_rule` (identity_basis) instead of the
 * heuristic path. Derived purely from the schema registry — no per-type
 * branching anywhere in the consuming code paths.
 */
export interface RequiredIdentityFields {
  /** Schema entity_type this applies to. */
  entityType: string;
  /**
   * `true` when the schema declares `name_collision_policy: "reject"` — at
   * least one of `anyOfFields` (or every field in one `compositeFields` rule)
   * MUST be present on the payload or the write will throw
   * `ERR_STORE_RESOLUTION_FAILED` / `ERR_MERGE_REFUSED`.
   */
  required: boolean;
  /**
   * Schema-declared single-field canonical rules (e.g. `conversation_id`,
   * `turn_key`). Supplying any one of these satisfies identity on its own.
   */
  anyOfFields: string[];
  /**
   * Schema-declared composite canonical rules. Every field in one composite
   * group must be present to satisfy that rule.
   */
  compositeFields: string[][];
}

/**
 * R4: derive the minimum set of identity-bearing payload keys a caller must
 * supply for a given entity_type, straight out of the schema registry. Used
 * by `store_structured` to populate structured `issues[].hint` on
 * `ERR_STORE_RESOLUTION_FAILED` responses and by `tool_definitions.ts` to
 * surface the list in the MCP tool description. Returns null when the entity
 * type has no registered schema (unseeded — heuristic fallback applies).
 *
 * Schema-agnostic by construction: all behavior is driven by
 * `canonical_name_fields` + `name_collision_policy` on the schema. Adding a
 * new reject-policy schema automatically extends the contract.
 */
export async function deriveRequiredIdentityFields(
  entityType: string,
  userId?: string | null
): Promise<RequiredIdentityFields | null> {
  const normalized = normalizeEntityTypeForSchema(entityType);
  const entry = await schemaRegistry.loadActiveSchema(normalized, userId ?? undefined);
  // R1/R2 safety net: same reasoning as the resolver's schema-load fallback
  // in `src/services/entity_resolution.ts` — when the registry has no row for
  // this entity_type (fresh DB, test fixture, or never-registered type) the
  // code-defined default in `ENTITY_SCHEMAS` still carries the identity
  // contract, so the caller-facing hint must come from there instead of
  // silently returning null.
  let def = entry?.schema_definition;
  if (!def) {
    try {
      const { ENTITY_SCHEMAS } = await import("./schema_definitions.js");
      const codeSchema = ENTITY_SCHEMAS[normalized] ?? ENTITY_SCHEMAS[entityType];
      if (codeSchema) {
        def = codeSchema.schema_definition;
      }
    } catch {
      // defensive
    }
  }
  if (!def) return null;
  const rules = def.canonical_name_fields ?? [];
  const anyOfFields: string[] = [];
  const compositeFields: string[][] = [];
  for (const rule of rules) {
    if (typeof rule === "string") {
      anyOfFields.push(rule);
    } else if (rule && typeof rule === "object" && Array.isArray(rule.composite)) {
      compositeFields.push([...rule.composite]);
    }
  }
  return {
    entityType: normalized,
    required: def.name_collision_policy === "reject",
    anyOfFields,
    compositeFields,
  };
}

/**
 * Build the concept-phrase → entity_type map from `query_synonyms`
 * declarations across all active schemas (global + user-scoped). Replaces the
 * hardcoded CONCEPT_TYPE_SYNONYMS map per docs/foundation/
 * schema_agnostic_design_rules.md. Phrases are normalized so they compare on
 * the same footing as normalized query tokens. When two schemas declare the
 * same phrase the first-seen wins (deterministic via sorted entity_type
 * iteration) and a warning is logged.
 *
 * Returns an empty map when no schema declares synonyms — the safe generic
 * fallback (no bridge, strict matching only).
 */
export async function loadConceptTypeSynonyms(
  userId?: string | null
): Promise<Map<string, string>> {
  const synonyms = new Map<string, string>();

  // Collect (entity_type, query_synonyms) pairs from both the registry
  // (user-registered types) and the code-defined ENTITY_SCHEMAS baseline
  // (seeded built-ins like financial_account that may not yet be written to
  // the registry — e.g. fresh DB or test fixture). Registry declarations win
  // on collision since they reflect explicit user intent.
  const declarations: Array<{ entity_type: string; query_synonyms: string[] }> = [];

  try {
    const { ENTITY_SCHEMAS } = await import("./schema_definitions.js");
    for (const schema of Object.values(ENTITY_SCHEMAS)) {
      const declared = schema.schema_definition?.query_synonyms;
      if (Array.isArray(declared) && declared.length > 0) {
        declarations.push({ entity_type: schema.entity_type, query_synonyms: declared });
      }
    }
  } catch (error) {
    logSchemaRegistryInfo(
      `[SCHEMA_REGISTRY] loadConceptTypeSynonyms: failed to load code-defined schemas: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  try {
    const schemas = await schemaRegistry.listActiveSchemas(userId ?? undefined);
    for (const schema of schemas) {
      const declared = schema.schema_definition?.query_synonyms;
      if (Array.isArray(declared) && declared.length > 0) {
        declarations.push({ entity_type: schema.entity_type, query_synonyms: declared });
      }
    }
  } catch (error) {
    logSchemaRegistryInfo(
      `[SCHEMA_REGISTRY] loadConceptTypeSynonyms: failed to list active schemas: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  // Deterministic iteration so a phrase collision resolves to a stable winner.
  const sorted = declarations.sort((a, b) => a.entity_type.localeCompare(b.entity_type));
  for (const { entity_type, query_synonyms } of sorted) {
    for (const raw of query_synonyms) {
      const phrase = normalizeSearchText(raw);
      if (!phrase) continue;
      if (synonyms.has(phrase)) {
        if (synonyms.get(phrase) !== entity_type) {
          logSchemaRegistryInfo(
            `[SCHEMA_REGISTRY] query_synonyms collision: phrase "${phrase}" declared by ` +
              `${synonyms.get(phrase)} and ${entity_type}; keeping ${synonyms.get(phrase)}.`
          );
        }
        continue;
      }
      synonyms.set(phrase, entity_type);
    }
  }
  return synonyms;
}

/**
 * Resolve the snapshot fields the identifier-resolution fallback should scan
 * for a given entity_type (#1495). Merges the generic identity-bearing base
 * set with any `identity_search_fields` the schema declares. When the type has
 * no schema or declares nothing, returns the base set and reports
 * `usedFallback: true` so the caller can log a structured, entity-type-keyed
 * warning (schema_agnostic_design_rules.md: warn on heuristic fallback).
 */
export async function resolveIdentitySearchFields(
  entityType: string,
  baseFields: readonly string[],
  userId?: string | null
): Promise<{ fields: string[]; usedFallback: boolean }> {
  const normalized = normalizeEntityTypeForSchema(entityType);
  let declared: string[] | undefined;
  try {
    const entry = await schemaRegistry.loadActiveSchema(normalized, userId ?? undefined);
    declared = entry?.schema_definition?.identity_search_fields;
    if (!declared) {
      const { ENTITY_SCHEMAS } = await import("./schema_definitions.js");
      const codeSchema = ENTITY_SCHEMAS[normalized] ?? ENTITY_SCHEMAS[entityType];
      declared = codeSchema?.schema_definition?.identity_search_fields;
    }
  } catch (error) {
    logSchemaRegistryInfo(
      `[SCHEMA_REGISTRY] resolveIdentitySearchFields: failed to load schema for ` +
        `${normalized}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (declared && declared.length > 0) {
    const merged = new Set<string>(baseFields);
    for (const field of declared) merged.add(field);
    return { fields: [...merged], usedFallback: false };
  }
  return { fields: [...baseFields], usedFallback: true };
}

/** Normalize entity type for schema registry: snake_case, safe characters, max length */
export function normalizeEntityTypeForSchema(raw: string): string {
  const normalized =
    raw
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "_")
      .replace(/[^a-z0-9_]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "") || "generic";
  return normalized.slice(0, 64);
}

/** Infer schema field type from a value (for schema-from-extraction). */
function inferFieldType(
  value: unknown
): "string" | "number" | "date" | "boolean" | "array" | "object" {
  if (value === null || value === undefined) return "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  if (typeof value === "string") {
    const s = value.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s) || !Number.isNaN(Date.parse(s))) return "date";
    return "string";
  }
  return "string";
}

/**
 * Build schema definition and reducer config from extracted entity data.
 * Used when the entity type has no known schema so a user-scoped schema can be created.
 */
export function buildSchemaFromExtractedFields(entityData: Record<string, unknown>): {
  schema_definition: SchemaDefinition;
  reducer_config: ReducerConfig;
} {
  const fields: Record<string, FieldDefinition> = {
    schema_version: { type: "string", required: true },
  };
  const merge_policies: ReducerConfig["merge_policies"] = {};

  const skipKeys = new Set(["entity_type", "type", "schema_version"]);
  for (const [key, value] of Object.entries(entityData)) {
    if (skipKeys.has(key)) continue;
    const safeKey = key
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "_")
      .replace(/[^a-z0-9_]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "");
    if (!safeKey) continue;
    const fieldType = inferFieldType(value);
    fields[safeKey] = { type: fieldType, required: false };
    merge_policies[safeKey] = { strategy: "last_write" };
  }

  return {
    schema_definition: { fields },
    reducer_config: { merge_policies },
  };
}

/**
 * Scope precedence for a simultaneously-active pair of `schema_registry` rows
 * (#2356).
 *
 * Two rows CAN legitimately be active at once for one `entity_type`: a global
 * row, and a user-scoped row that overrides it for one principal. That is the
 * registry's multi-tenancy model, not corruption — `register` and `activate`
 * deliberately partition their deactivation by scope, so activating a global
 * version never touches a user's override and vice versa.
 *
 * What was NOT expressed anywhere is which of the two a reader should pick.
 * `loadActiveSchema` encodes it procedurally (try user, fall back to global),
 * while `listEntityTypes` collapsed the pair by arbitrary row order. This
 * predicate states the rule once so every resolver can share it:
 *
 *   a user-scoped row belonging to THIS principal beats the global row;
 *   anything else loses to what is already held.
 *
 * `candidate` wins over `incumbent` only when it is this principal's override.
 * A foreign user's row never wins — it should not have been fetched at all, and
 * treating it as lower precedence keeps this safe if it ever is.
 */
export function isHigherPrecedenceSchemaRow(
  candidate: Pick<SchemaRegistryEntry, "scope" | "user_id">,
  incumbent: Pick<SchemaRegistryEntry, "scope" | "user_id">,
  userId?: string
): boolean {
  const isOwnOverride = (row: Pick<SchemaRegistryEntry, "scope" | "user_id">): boolean =>
    row.scope === "user" && !!userId && row.user_id === userId;
  // Only an own-override outranks an incumbent, and only when the incumbent is
  // not itself one. Two active override rows for the same principal is a real
  // data-integrity fault, and NOTHING raises on it: this adapter's `.single()`
  // errors only on ZERO rows (`local_db_adapter.ts`, `expectSingle` returns
  // `rows[0]` otherwise) and the SELECT carries no ORDER BY, so the resolver
  // silently serves an arbitrary row. Keeping the first candidate here is at
  // least deterministic within one call.
  return isOwnOverride(candidate) && !isOwnOverride(incumbent);
}

interface SchemaMutation {
  active: boolean;
  afterCommit: Array<() => void>;
}

// Context only: the existing database transaction owns serialization/rollback.
// Shared across service instances so internal registry calls join their owner.
const schemaMutation = new AsyncLocalStorage<SchemaMutation>();

/**
 * Read committed active-schema rows through the in-memory lookup cache
 * (src/repositories/db/schema_registry_cache.ts). Inside a schema mutation the
 * read must see that mutation's own uncommitted rows, so it goes to the
 * database directly and stores nothing.
 */
function cachedRegistryRead<T>(key: string, load: () => Promise<T>): Promise<T> {
  if (schemaMutation.getStore()?.active) return load();
  return readThroughSchemaRegistryCache(key, load);
}

/** Cache keys always name the scope, and the user for a user-scoped read. */
const registryCacheKey = {
  user: (entityType: string, userId: string) => `user\u0000${entityType}\u0000${userId}`,
  global: (entityType: string) => `global\u0000${entityType}`,
  list: (userId: string | undefined) => (userId ? `list-user\u0000${userId}` : "list-global"),
};

export class SchemaRegistryService {
  private async withSchemaMutation<T>(operation: () => Promise<T>): Promise<T> {
    const current = schemaMutation.getStore();
    if (current) {
      if (!current.active) throw new Error("Schema mutation context has expired.");
      return operation();
    }
    const effects: SchemaMutation = { active: true, afterCommit: [] };
    let result: T;
    try {
      result = await (await getDb()).transaction(() => schemaMutation.run(effects, operation));
    } finally {
      effects.active = false;
    }
    // No icon/provider/export work escapes a refused or rolled-back change.
    for (const effect of effects.afterCommit) effect();
    return result;
  }

  private afterSchemaCommit(effect: () => void): void {
    const current = schemaMutation.getStore();
    if (!current?.active) throw new Error("Schema mutation transaction is required.");
    current.afterCommit.push(effect);
  }

  /**
   * Register a new schema version
   */
  async register(config: {
    entity_type: string;
    schema_version: string;
    schema_definition: SchemaDefinition;
    reducer_config: ReducerConfig;
    user_id?: string;
    user_specific?: boolean;
    activate?: boolean;
    metadata?: SchemaMetadata;
    force?: boolean;
  }): Promise<SchemaRegistryEntry> {
    return this.withSchemaMutation(() => this.registerInTransaction(config));
  }

  private async registerInTransaction(
    config: Parameters<SchemaRegistryService["register"]>[0]
  ): Promise<SchemaRegistryEntry> {
    // Entity-type naming guards (forbidden-pattern + plural). Warns in dev,
    // throws in production unless force: true.
    enforceEntityTypeGuards(config.entity_type, {
      force: config.force,
      context: "register_schema",
    });

    // Validate schema definition
    this.validateSchemaDefinition(config.schema_definition);

    // Validate reducer config
    this.validateReducerConfig(config.reducer_config, config.schema_definition);

    const scope = config.user_specific ? "user" : "global";

    const { data, error } = await db
      .from("schema_registry")
      .insert({
        entity_type: config.entity_type,
        schema_version: config.schema_version,
        schema_definition: config.schema_definition,
        reducer_config: config.reducer_config,
        active: config.activate || false, // New schemas start inactive unless specified
        user_id: config.user_specific ? config.user_id || null : null,
        scope: scope,
        metadata: config.metadata || {},
      })
      .select()
      .single();

    if (error) {
      throw new Error(`Failed to register schema: ${error.message}`);
    }

    const registeredSchema = data as SchemaRegistryEntry;

    // When activating a new schema version, deactivate all previously active
    // versions for the same entity_type and scope so only one row ever has
    // active = true. Without this, `loadGlobalSchema` / `loadUserSpecificSchema`
    // use `.single()` which errors (or non-deterministically returns the old
    // version) when multiple active rows exist, causing new fields to be routed
    // to raw_fragments instead of the top-level snapshot. (Fixes #142)
    if (config.activate) {
      let deactivateQuery = db
        .from("schema_registry")
        .update({ active: false })
        .eq("entity_type", config.entity_type)
        .eq("active", true)
        .not("id", "eq", registeredSchema.id);

      if (scope === "user" && config.user_specific && config.user_id) {
        deactivateQuery = deactivateQuery.eq("scope", "user").eq("user_id", config.user_id);
      } else {
        deactivateQuery = deactivateQuery.eq("scope", "global").is("user_id", null);
      }

      const { error: deactivateError } = await deactivateQuery;
      if (deactivateError) {
        throw new Error(
          `Failed to deactivate prior active schemas for ${config.entity_type}: ${deactivateError.message}`
        );
      }
    }

    // Auto-generate icon if not provided (non-blocking)
    this.afterSchemaCommit(() =>
      this.generateIconAsync(registeredSchema.entity_type, config.metadata)
    );

    // Automatically export schema snapshots (non-blocking)
    this.afterSchemaCommit(() => this.exportSnapshotsAsync());

    return registeredSchema;
  }

  /**
   * Load active entity schema for entity type
   * Supports user-specific schemas: tries user-specific first, then falls back to global
   */
  /**
   * Authoritative registry read for a caller that owns a native write transaction.
   * Preserve user-over-global precedence, without cache, automatic registration,
   * equivalent-type lookup or code-injected identity defaults. Ambiguity/errors
   * must throw rather than selecting a different identity under contention.
   */
  async loadActiveSchemaInTransaction(
    tx: DbConnection,
    entityType: string,
    userId: string
  ): Promise<SchemaRegistryEntry> {
    let rows = (await tx
      .prepare(
        "SELECT * FROM schema_registry WHERE entity_type = ? AND scope = 'user' AND user_id = ? AND active = 1"
      )
      .all(entityType, userId)) as Record<string, unknown>[];
    if (!rows.length)
      rows = (await tx
        .prepare(
          "SELECT * FROM schema_registry WHERE entity_type = ? AND scope = 'global' AND active = 1"
        )
        .all(entityType)) as Record<string, unknown>[];
    if (rows.length !== 1)
      throw new Error("The authoritative active schema is unavailable or ambiguous.");
    const row = rows[0];
    function object(value: unknown): Record<string, unknown> {
      const parsed = typeof value === "string" ? JSON.parse(value) : value;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("The authoritative schema representation is invalid.");
      return parsed as Record<string, unknown>;
    }
    if (
      typeof row.id !== "string" ||
      !row.id ||
      typeof row.schema_version !== "string" ||
      !row.schema_version
    )
      throw new Error("The authoritative schema identity is invalid.");
    const definition = object(row.schema_definition) as unknown as SchemaDefinition;
    const reducer = object(row.reducer_config) as unknown as ReducerConfig;
    // Load-time integrity check: pattern syntax only. The stricter shape, length
    // and count rules apply when a schema is registered; a stored schema that
    // predates them keeps loading and its patterns are bounded at evaluation.
    this.validateSchemaDefinition(definition, "load");
    this.validateReducerConfig(reducer, definition);
    return {
      ...row,
      schema_definition: definition,
      reducer_config: reducer,
      metadata: row.metadata == null ? {} : object(row.metadata),
    } as unknown as SchemaRegistryEntry;
  }

  async loadActiveSchema(entityType: string, userId?: string): Promise<SchemaRegistryEntry | null> {
    // 1. Try user-specific schema first if userId provided
    if (userId) {
      const userSchema = await this.loadUserSpecificSchema(entityType, userId);
      if (userSchema) {
        return await applyBuiltInSchemaIdentityDefaults(userSchema);
      }
    }

    // 2. Fall back to global schema
    return await applyBuiltInSchemaIdentityDefaults(await this.loadGlobalSchema(entityType));
  }

  /**
   * Report every `entity_type` that currently has BOTH an active global row and
   * one or more active user-scoped overrides (#2356).
   *
   * This is deliberately READ-ONLY and reports rather than repairs. A user-scoped
   * override shadowing a global row is a legitimate state — it is how the
   * registry expresses per-tenant schema divergence — so a blanket "deactivate
   * the user rows" sweep would destroy intentional configuration. Which
   * overrides are intended and which are debris left by an
   * `update_schema_incremental` that wrote to the other scope is a judgement only
   * the operator can make, and the two are indistinguishable from the row data.
   *
   * What the resolver fix guarantees is that these pairs are no longer
   * INCONSISTENT: every read path now applies the same precedence the write path
   * uses, so an override shadows the global row uniformly instead of by row
   * order. This audit exists so an operator can still find pairs they did not
   * intend — in particular one whose override is OLDER than the global row,
   * which is the shape that made a landed schema update look like a no-op.
   *
   * `overrides_older_than_global` flags exactly that suspicious case, comparing
   * semver-ish version strings numerically per component so "1.18.0" sorts above
   * "1.3.0" (a lexical compare gets that backwards, which is what made the
   * original report's `person` row so confusing).
   */
  async auditDualActiveSchemas(): Promise<
    Array<{
      entity_type: string;
      global_version: string;
      /**
       * Set only when this type has MORE THAN ONE active global row — a
       * corrupt state, distinct from the intentional global/user pair this
       * audit exists to report. While present, `global_version` is the highest
       * of these and not necessarily the one the resolver serves, so
       * `overrides_older_than_global` is unreliable for this type until the
       * duplication is repaired.
       */
      duplicate_global_versions?: string[];
      overrides: Array<{ user_id: string; schema_version: string; older_than_global: boolean }>;
      overrides_older_than_global: boolean;
    }>
  > {
    const { data, error } = await db
      .from("schema_registry")
      .select("entity_type, schema_version, user_id, scope")
      .eq("active", true);
    if (error) {
      throw new Error(`Failed to audit dual-active schemas: ${error.message}`);
    }

    const rows = (data ?? []) as Array<
      Pick<SchemaRegistryEntry, "entity_type" | "schema_version" | "user_id" | "scope">
    >;

    /** Compare dotted version strings component-wise; non-numeric parts fall back to string order. */
    const compareVersions = (a: string, b: string): number => {
      const pa = String(a).split(".");
      const pb = String(b).split(".");
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const na = Number(pa[i] ?? 0);
        const nb = Number(pb[i] ?? 0);
        if (Number.isNaN(na) || Number.isNaN(nb)) {
          const cmp = (pa[i] ?? "").localeCompare(pb[i] ?? "");
          if (cmp !== 0) return cmp;
          continue;
        }
        if (na !== nb) return na - nb;
      }
      return 0;
    };

    // Multiple ACTIVE global rows for one type is not a scope pair — it is
    // unambiguous corruption, and it is the one state here that is safely
    // auto-repairable (no per-tenant intent can be encoded in a duplicate
    // within a single scope). It must be surfaced separately, and it must NOT
    // be collapsed last-write-wins: the resolver serves whichever row the
    // unordered SELECT returns first, so a last-write-wins `global_version`
    // can disagree with what is actually served and mis-flag an override as
    // stale against a version no caller ever sees.
    //
    // Collapse deterministically to the highest version so the reported
    // `global_version` is stable across runs, and report the duplication.
    const globalVersions = new Map<string, string[]>();
    for (const r of rows) {
      if (r.scope === "user") continue;
      const list = globalVersions.get(r.entity_type) ?? [];
      list.push(r.schema_version);
      globalVersions.set(r.entity_type, list);
    }
    const globals = new Map<string, string>();
    const duplicateGlobals = new Map<string, string[]>();
    for (const [entityType, versions] of globalVersions) {
      const sorted = [...versions].sort(compareVersions);
      globals.set(entityType, sorted[sorted.length - 1]);
      if (versions.length > 1) duplicateGlobals.set(entityType, sorted);
    }

    const byType = new Map<
      string,
      Array<{ user_id: string; schema_version: string; older_than_global: boolean }>
    >();
    for (const r of rows) {
      if (r.scope !== "user" || !r.user_id) continue;
      const globalVersion = globals.get(r.entity_type);
      if (globalVersion === undefined) continue; // override with no global row: not a pair
      const list = byType.get(r.entity_type) ?? [];
      list.push({
        user_id: r.user_id,
        schema_version: r.schema_version,
        older_than_global: compareVersions(r.schema_version, globalVersion) < 0,
      });
      byType.set(r.entity_type, list);
    }

    return [...byType.entries()]
      .map(([entity_type, overrides]) => ({
        entity_type,
        global_version: globals.get(entity_type) as string,
        // Present ONLY when this type has more than one active global row.
        // While set, `global_version` is the highest of them, not necessarily
        // the one the resolver serves — repair the duplication before acting
        // on `overrides_older_than_global` for this type.
        ...(duplicateGlobals.has(entity_type)
          ? { duplicate_global_versions: duplicateGlobals.get(entity_type) as string[] }
          : {}),
        overrides,
        overrides_older_than_global: overrides.some((o) => o.older_than_global),
      }))
      .sort((a, b) => a.entity_type.localeCompare(b.entity_type));
  }

  /**
   * List all active schemas available for refinement/candidates: global schemas
   * plus user-scoped schemas when userId is provided. Use when scoring against
   * a dynamic set of types (e.g. field-based type refinement).
   */
  async listActiveSchemas(userId?: string): Promise<SchemaRegistryEntry[]> {
    const rows = await cachedRegistryRead(registryCacheKey.list(userId), () =>
      this.queryActiveSchemaRows(userId)
    );
    const applied = await Promise.all(rows.map((row) => applyBuiltInSchemaIdentityDefaults(row)));
    return applied.filter((e): e is SchemaRegistryEntry => e != null);
  }

  private async queryActiveSchemaRows(userId?: string): Promise<SchemaRegistryEntry[]> {
    const base = db
      .from("schema_registry")
      .select(
        "id, entity_type, schema_version, schema_definition, reducer_config, active, created_at, user_id, scope, metadata"
      )
      .eq("active", true);
    // The native adapter supports flat OR predicates, not nested PostgREST
    // and(...) groups. Global authority follows scope, as loadGlobalSchema
    // does, including legacy non-null owner metadata. Only own user-scoped
    // rows are admitted alongside those globals.
    const query = userId
      ? base.or(`scope.eq.global,user_id.eq.${userId}`)
      : base.eq("scope", "global");
    const { data, error } = await query;
    if (error) {
      throw new Error(`Failed to list active schemas: ${error.message}`);
    }
    return ((data ?? []) as SchemaRegistryEntry[]).filter(
      (row) =>
        row.scope === "global" || (row.scope === "user" && !!userId && row.user_id === userId)
    );
  }

  /**
   * Emit a one-time startup log of every active schema that has opted out
   * of strong identity via {@link SchemaDefinition.identity_opt_out} (R2).
   *
   * Opt-outs are loud by design: if a schema that should have an identifier
   * accidentally landed on the heuristic path, the regression is visible in
   * server/CLI boot logs before any writes happen.
   *
   * Returns the list of opt-out entity_types so callers (tests, CLIs) can
   * assert or display them. Set `silent: true` to compute the list without
   * writing to stderr (used by the CLI when rendering stats tables).
   */
  async logIdentityOptOutsAtStartup(options?: { userId?: string; silent?: boolean }): Promise<{
    opt_outs: Array<{ entity_type: string; reason: string }>;
  }> {
    const schemas = await this.listActiveSchemas(options?.userId);
    const optOuts: Array<{ entity_type: string; reason: string }> = [];
    for (const s of schemas) {
      const def = s.schema_definition;
      if (def?.identity_opt_out) {
        optOuts.push({
          entity_type: s.entity_type,
          reason: def.identity_opt_out,
        });
      }
    }
    optOuts.sort((a, b) => a.entity_type.localeCompare(b.entity_type));
    if (!options?.silent && optOuts.length > 0) {
      const label = optOuts.length === 1 ? "1 schema" : `${optOuts.length} schemas`;
      logSchemaRegistryInfo(
        `ℹ️  [SCHEMA_REGISTRY] R2: ${label} opted out of canonical_name_fields ` +
          `(identity_opt_out): ${optOuts.map((o) => o.entity_type).join(", ")}. ` +
          "These resolve via the heuristic canonical_name path. See " +
          "docs/foundation/schema_agnostic_design_rules.md."
      );
    }
    return { opt_outs: optOuts };
  }

  /**
   * Emit a one-time startup log of every active schema whose entity_type name
   * looks plural (per {@link checkPluralEntityType}), advising the operator to
   * run `neotoma schemas repair-plural-types` to migrate or alias them.
   *
   * Returns the list of plural entity_types. Set `silent: true` to compute the
   * list without writing to stderr (e.g. for CLI stat tables).
   */
  async logPluralTypesAtStartup(options?: {
    userId?: string;
    silent?: boolean;
  }): Promise<{ plural_types: Array<{ entity_type: string; suggested_singular: string }> }> {
    const schemas = await this.listActiveSchemas(options?.userId);
    const pluralTypes: Array<{ entity_type: string; suggested_singular: string }> = [];
    for (const s of schemas) {
      const guard = checkPluralEntityType(s.entity_type);
      if (guard.reason === "looks_plural") {
        const singular = suggestSingular(s.entity_type);
        if (singular) {
          pluralTypes.push({ entity_type: s.entity_type, suggested_singular: singular });
        }
      }
    }
    pluralTypes.sort((a, b) => a.entity_type.localeCompare(b.entity_type));
    if (!options?.silent && pluralTypes.length > 0) {
      const label =
        pluralTypes.length === 1 ? "1 entity type" : `${pluralTypes.length} entity types`;
      logSchemaRegistryInfo(
        `⚠️  [SCHEMA_REGISTRY] ${label} appear to use plural names: ` +
          `${pluralTypes.map((t) => t.entity_type).join(", ")}. ` +
          "Run `neotoma schemas repair-plural-types` to merge or alias them. " +
          "See docs/foundation/schema_agnostic_design_rules.md."
      );
    }
    return { plural_types: pluralTypes };
  }

  /**
   * Load user-specific schema for entity type
   */
  async loadUserSpecificSchema(
    entityType: string,
    userId: string
  ): Promise<SchemaRegistryEntry | null> {
    return cachedRegistryRead(registryCacheKey.user(entityType, userId), () =>
      this.queryUserSpecificSchema(entityType, userId)
    );
  }

  private async queryUserSpecificSchema(
    entityType: string,
    userId: string
  ): Promise<SchemaRegistryEntry | null> {
    const { data, error } = await db
      .from("schema_registry")
      .select("*")
      .eq("entity_type", entityType)
      .eq("user_id", userId)
      .eq("scope", "user")
      .eq("active", true)
      .single();

    if (error) {
      if (error.code === "PGRST116") {
        // Not found
        return null;
      }
      throw new Error(`Failed to load user-specific schema: ${error.message}`);
    }

    return data as SchemaRegistryEntry;
  }

  /**
   * Load global schema for entity type
   */
  async loadGlobalSchema(entityType: string): Promise<SchemaRegistryEntry | null> {
    const row = await cachedRegistryRead(registryCacheKey.global(entityType), () =>
      this.queryGlobalSchema(entityType)
    );
    return applyBuiltInSchemaIdentityDefaults(row);
  }

  private async queryGlobalSchema(entityType: string): Promise<SchemaRegistryEntry | null> {
    const { data, error } = await db
      .from("schema_registry")
      .select("*")
      .eq("entity_type", entityType)
      .eq("scope", "global")
      .eq("active", true)
      .single();

    if (error) {
      if (error.code === "PGRST116") {
        // Not found
        return null;
      }
      throw new Error(`Failed to load global schema: ${error.message}`);
    }

    return data as SchemaRegistryEntry;
  }

  /**
   * Ensure a schema exists for an extracted entity type; if not, create one from extracted fields.
   * Registers a user-scoped schema so observations can be created for unknown entity types.
   * Returns the schema to use (existing or newly created), or null if creation is disabled or fails.
   */
  async ensureSchemaForExtractedEntity(
    entityType: string,
    entityData: Record<string, unknown>,
    userId: string,
    options?: { create_if_missing?: boolean }
  ): Promise<SchemaRegistryEntry | null> {
    const createIfMissing = options?.create_if_missing !== false;
    const normalizedType = normalizeEntityTypeForSchema(entityType);
    if (!normalizedType) return null;

    const schema = await this.loadActiveSchema(normalizedType, userId);
    if (schema) return schema;

    if (!createIfMissing) return null;

    const { schema_definition, reducer_config } = buildSchemaFromExtractedFields(entityData);
    if (Object.keys(schema_definition.fields).length <= 1) {
      return null;
    }

    try {
      const registered = await this.register({
        entity_type: normalizedType,
        schema_version: "1.0",
        schema_definition,
        reducer_config,
        user_id: userId,
        user_specific: true,
        activate: true,
        metadata: {
          label: normalizedType.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
          description: `User-created schema from extraction (entity type: ${entityType})`,
        },
      });
      return registered;
    } catch {
      return null;
    }
  }

  /**
   * Incrementally update schema by adding fields
   *
   * IMPORTANT: After activation, the new schema immediately applies to all new data.
   * The interpretation process automatically uses loadActiveSchema(), so new observations
   * will use the updated schema fields immediately. migrate_existing is only for
   * backfilling historical data stored before the schema update.
   */
  async updateSchemaIncremental(options: {
    entity_type: string;
    fields_to_add?: Array<{
      field_name: string;
      field_type: "string" | "number" | "date" | "boolean" | "array" | "object";
      required?: boolean;
      reducer_strategy?:
        | "last_write"
        | "highest_priority"
        | "most_specific"
        | "merge_array"
        | "merge_array_by_key";
      reducer_key_field?: string;
    }>;
    fields_to_remove?: string[];
    /**
     * Replace the entity type's identity rule (#2018). When provided, this
     * value overwrites the preserved `canonical_name_fields` before the new
     * version is registered; when omitted, the current rule is preserved
     * verbatim (existing behavior). Accepts both accepted shapes: a legacy
     * flat `string[]` (single composite) or ordered precedence rules
     * (`Array<string | {composite: string[]}>`). This is the safe path for
     * changing an entity's identity key after data exists, because the
     * existing reducer_config is carried over automatically — callers never
     * reconstruct it.
     */
    canonical_name_fields?: CanonicalNameRule[];
    planning?: PlanningDeclaration;
    converters_to_add?: Array<{
      field_name: string;
      converter: {
        from: "number" | "string" | "boolean" | "array" | "object";
        to: "string" | "number" | "date" | "boolean" | "array" | "object";
        function: string;
        deterministic: boolean;
      };
    }>;
    schema_version?: string;
    /**
     * Row-level schema metadata (e.g. `guest_access_policy`, `icon`). Merged
     * over the current active row's metadata, which is preserved by default —
     * so callers never have to restate metadata just to add a field. Supply
     * only the keys you intend to change.
     */
    metadata?: SchemaMetadata;
    user_specific?: boolean;
    user_id?: string;
    migrate_existing?: boolean; // Only for backfilling historical data
    /**
     * When migrate_existing is true, use this user_id as the scope for the
     * raw_fragments query instead of options.user_id. Needed for global schemas
     * (user_specific: false) where options.user_id is undefined but raw_fragments
     * were stored by a specific authenticated user.
     */
    migrate_user_id?: string;
    activate?: boolean; // Default: true - activate immediately so new data uses updated schema
    force?: boolean;
  }): Promise<
    SchemaRegistryEntry & {
      /**
       * #2379: present only when `migrate_existing: true` was passed. The
       * ACTUAL promotion outcome — never assume `migrate_existing: true`
       * requested implies anything promoted. `migrated_count > 0` is the one
       * fact `migrated_existing` in the HTTP/MCP response should be derived
       * from; `skipped` names every fragment group that did not promote and
       * why, so a truthful "zero promoted" response can still say what
       * happened instead of just reporting success.
       */
      migration_result?: { migrated_count: number; skipped: SkippedMigrationGroup[] };
    }
  > {
    const newSchema = await this.withSchemaMutation(() => this.updateSchemaInTransaction(options));

    // Historical backfill retains its existing separate effect boundary; the
    // registry metadata and its post-commit hooks have already committed.
    // 7. Migrate raw_fragments if requested (historical data backfill only).
    // #2379: capture the ACTUAL result and attach it to the response instead
    // of firing the call and reporting success unconditionally. A request to
    // migrate with nothing promoted is a legitimate outcome (e.g. every
    // candidate fragment was already promoted by a prior call) — the caller
    // needs to be able to tell that apart from "the tool did nothing."
    let migrationResult: { migrated_count: number; skipped: SkippedMigrationGroup[] } | undefined;
    if (options.migrate_existing) {
      logSchemaRegistryInfo(
        `[SCHEMA_REGISTRY] Migrating existing raw_fragments for ${options.entity_type}`
      );
      const fieldNamesToMigrate = [
        ...(options.fields_to_add?.map((f) => f.field_name) || []),
        ...(options.converters_to_add?.map((c) => c.field_name) || []),
      ];

      if (fieldNamesToMigrate.length > 0) {
        migrationResult = await this.migrateRawFragmentsToObservations({
          entity_type: options.entity_type,
          field_names: fieldNamesToMigrate,
          // migrate_user_id takes precedence: for global schemas the caller passes
          // the authenticated user's id here while options.user_id is undefined.
          user_id: options.migrate_user_id ?? options.user_id,
        });
      } else {
        // migrate_existing: true with no fields named in THIS call — nothing
        // was asked to migrate, so say so rather than leaving the caller to
        // infer it from an absent field.
        migrationResult = { migrated_count: 0, skipped: [] };
      }
    }

    return { ...newSchema, migration_result: migrationResult };
  }

  private async updateSchemaInTransaction(
    options: Parameters<SchemaRegistryService["updateSchemaIncremental"]>[0]
  ): Promise<SchemaRegistryEntry> {
    // Entity-type naming guards (forbidden-pattern + plural).
    enforceEntityTypeGuards(options.entity_type, {
      force: options.force,
      context: "update_schema_incremental",
    });

    const activateSchema = options.activate !== false; // Default to true

    // 1. Load current active schema (user-specific or global), then fall back to
    // code-defined ENTITY_SCHEMAS so incremental updates can materialize the
    // first registry row for built-in types (e.g. conversation_message).
    //
    // Read scope (#2374): an EXPLICIT `user_specific: false` reads the global
    // row only — the caller has said "target global", so the new global row
    // must extend the current global row. Reading user-preferring here would
    // build the new global row from the caller's private user override,
    // replacing the global field set with the override's and dropping any
    // field only the global row carried (#2378-class loss, on the global
    // scope). Omitted or `true`: user-preferring with global fallback, so
    // the write below can defer to whichever row this resolves.
    const readUserId = options.user_specific === false ? undefined : options.user_id;
    let currentSchema = await this.loadActiveSchema(options.entity_type, readUserId);
    if (!currentSchema) {
      const normalized = normalizeEntityTypeForSchema(options.entity_type);
      const codeDefined =
        (await loadCodeDefinedSchemaEntry(options.entity_type)) ??
        (await loadCodeDefinedSchemaEntry(normalized));
      if (!codeDefined) {
        throw new Error(`No active schema found for entity type: ${options.entity_type}`);
      }
      currentSchema = codeDefined;
      logSchemaRegistryInfo(
        `[SCHEMA_REGISTRY] Incremental update: no active registry row for ${options.entity_type}; ` +
          `using code-defined baseline v${codeDefined.schema_version}`
      );
    }

    // 2. Determine change type and increment version
    const changeType = this.determineChangeType({
      fields_to_add: options.fields_to_add,
      fields_to_remove: options.fields_to_remove,
      converters_to_add: options.converters_to_add,
      identity_rule_changed: options.canonical_name_fields !== undefined,
    });
    const newVersion =
      options.schema_version || this.incrementVersion(currentSchema.schema_version, changeType);

    // 3. Merge fields (add new fields to existing schema)
    const mergedFields = {
      ...currentSchema.schema_definition.fields,
    };

    // Add new fields
    for (const field of options.fields_to_add || []) {
      // Skip if field already exists
      if (mergedFields[field.field_name]) {
        logSchemaRegistryInfo(
          `[SCHEMA_REGISTRY] Field ${field.field_name} already exists in schema, skipping`
        );
        continue;
      }

      mergedFields[field.field_name] = {
        type: field.field_type,
        required: field.required || false,
      };
    }

    // Add converters to existing fields
    for (const converterSpec of options.converters_to_add || []) {
      if (!mergedFields[converterSpec.field_name]) {
        throw new Error(
          `Field "${converterSpec.field_name}" does not exist in schema for entity type "${options.entity_type}". ` +
            `Add the field first before adding a converter to it.`
        );
      }
      const existingField = mergedFields[converterSpec.field_name];
      const existingConverters: ConverterDefinition[] = Array.isArray(existingField.converters)
        ? [...(existingField.converters as ConverterDefinition[])]
        : [];
      // Deduplicate by function name — adding the same converter twice is a no-op
      const alreadyPresent = existingConverters.some(
        (c) => c.function === converterSpec.converter.function
      );
      if (!alreadyPresent) {
        existingConverters.push(converterSpec.converter);
      }
      mergedFields[converterSpec.field_name] = {
        ...existingField,
        converters: existingConverters,
      };
    }

    // Remove fields (schema-projection: data preserved in observations, just
    // excluded from future snapshots via reducer projection filtering)
    for (const fieldName of options.fields_to_remove || []) {
      if (!mergedFields[fieldName]) {
        logSchemaRegistryInfo(
          `[SCHEMA_REGISTRY] Field ${fieldName} not found in schema, skipping removal`
        );
        continue;
      }
      delete mergedFields[fieldName];
    }

    // Validate that at least one field remains after removal — but only if
    // fields were actually removed. An empty schema that started empty is fine.
    const fieldsWereRemoved = (options.fields_to_remove || []).length > 0;
    if (fieldsWereRemoved && Object.keys(mergedFields).length === 0) {
      throw new Error(
        `Cannot remove all fields from schema for entity type: ${options.entity_type}. At least one field must remain.`
      );
    }

    // 4. Merge reducer configs
    const mergedReducerPolicies = {
      ...currentSchema.reducer_config.merge_policies,
    };

    // Add reducer policies for new fields
    for (const field of options.fields_to_add || []) {
      if (!mergedReducerPolicies[field.field_name]) {
        mergedReducerPolicies[field.field_name] = {
          strategy: field.reducer_strategy || "last_write",
          tie_breaker: "observed_at",
          ...(field.reducer_key_field ? { key_field: field.reducer_key_field } : {}),
        };
      }
    }

    // Remove reducer policies for removed fields
    for (const fieldName of options.fields_to_remove || []) {
      delete mergedReducerPolicies[fieldName];
    }

    // Handle default user ID: convert to undefined for optional parameter
    const defaultUserId = "00000000-0000-0000-0000-000000000000";
    const userId =
      options.user_id && options.user_id !== defaultUserId ? options.user_id : undefined;

    // #2374: the write scope must resolve to the SAME row `currentSchema` just
    // came from, unless the caller explicitly states an intent to override it.
    //
    // Before this fix, the read above (loadActiveSchema) preferred a
    // user-scoped row when one existed, while the write below was governed
    // purely by `options.user_specific` — which every caller that didn't pass
    // it explicitly defaults to `false` (both the REST Zod schema and the MCP
    // request schema default it). So the common case — add a field, don't
    // think about scope — read the user's v6.2.0 row and wrote a NEW v6.3.0
    // GLOBAL row, leaving both active. Every read afterwards still resolved
    // the untouched user row (loadActiveSchema prefers it again), so the
    // update looked like a no-op even though it had, in fact, run and left
    // manufactured debris. That silent split is also how #2378 happens: the
    // NEXT incremental call reads the same stale user row again (never the
    // global row this call just wrote), merges its own new field onto that
    // stale field set, and the previous call's fields vanish from the result
    // — not because the merge logic drops fields (it doesn't; see the
    // mergedFields construction above, which is carry-forward-correct given
    // whatever `currentSchema` it's handed), but because each call is fed an
    // increasingly stale `currentSchema`.
    //
    // Fix: derive the effective write scope from the row `currentSchema`
    // resolved to, not from the caller's possibly-defaulted `user_specific`.
    // `options.user_specific` remains a real override — passing it explicitly
    // still wins, so a caller that genuinely wants to create or target the
    // other scope still can.
    const explicitUserSpecific = options.user_specific;
    const resolvedScopeIsUser = currentSchema.scope === "user" && !!currentSchema.user_id;
    const effectiveUserSpecific =
      explicitUserSpecific !== undefined ? explicitUserSpecific : resolvedScopeIsUser;
    // When deferring to the resolved scope (no explicit override) and that
    // scope is "user", the row we read from is the authoritative source of
    // WHICH user's row this is — not `options.user_id`, which the HTTP/MCP
    // layers may leave undefined for a nominally-global call even though the
    // read above resolved a user row (see call sites). Only fall back to the
    // caller-supplied `userId` when there is no resolved user row to anchor
    // on (i.e. currentSchema is itself the code-defined baseline or a global
    // row) or when the caller explicitly asked for a user-specific write.
    const effectiveUserId = effectiveUserSpecific
      ? resolvedScopeIsUser && explicitUserSpecific === undefined
        ? (currentSchema.user_id as string)
        : userId
      : undefined;

    // Preserve schema-level declarations that aren't field-maps (canonical_name_fields,
    // temporal_fields, reference_fields, aliases) across incremental updates.
    // Prune any removed field names from these lists so they don't reference
    // deleted fields after a major version bump.
    const preserved = { ...currentSchema.schema_definition };
    delete (preserved as { fields?: unknown }).fields;

    const removalSet = new Set(options.fields_to_remove || []);
    if (preserved.canonical_name_fields) {
      const prunedRules = preserved.canonical_name_fields
        .map((rule) => {
          if (typeof rule === "string") {
            return removalSet.has(rule) ? null : rule;
          }
          const remaining = rule.composite.filter((f) => !removalSet.has(f));
          if (remaining.length === 0) return null;
          if (remaining.length === rule.composite.length) return rule;
          return { composite: remaining };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null);
      if (prunedRules.length === 0) {
        delete preserved.canonical_name_fields;
      } else {
        preserved.canonical_name_fields = prunedRules;
      }
    }
    if (
      preserved.date_only_identity_digest &&
      (removalSet.has(preserved.date_only_identity_digest.date_field) ||
        removalSet.has(preserved.date_only_identity_digest.content_field))
    ) {
      delete preserved.date_only_identity_digest;
    }
    // Explicit identity-rule change (#2018) takes precedence over the pruned
    // old rule: a caller asking to re-key the type means to replace it wholesale.
    // reducer_config is still carried over from currentSchema below, so this is
    // the safe way to change the identity key without reconstructing it.
    if (options.canonical_name_fields !== undefined) {
      if (options.canonical_name_fields.length === 0) {
        delete preserved.canonical_name_fields;
      } else {
        preserved.canonical_name_fields = options.canonical_name_fields;
      }
    }
    if (
      preserved.date_only_identity_digest &&
      !preserved.canonical_name_fields?.some(
        (rule) =>
          typeof rule !== "string" &&
          rule.composite.at(-1) === preserved.date_only_identity_digest?.date_field
      )
    ) {
      delete preserved.date_only_identity_digest;
    }
    if (options.planning !== undefined) {
      preserved.planning = PlanningDeclarationSchema.parse(options.planning);
    }
    if (preserved.temporal_fields) {
      preserved.temporal_fields = preserved.temporal_fields.filter((t) => !removalSet.has(t.field));
      if (preserved.temporal_fields.length === 0) {
        delete preserved.temporal_fields;
      }
    }
    if (preserved.reference_fields) {
      preserved.reference_fields = preserved.reference_fields.filter(
        (r) => !removalSet.has(r.field)
      );
      if (preserved.reference_fields.length === 0) {
        delete preserved.reference_fields;
      }
    }
    if (preserved.content_field && removalSet.has(preserved.content_field)) {
      console.warn(
        `[schema_registry] updateSchemaIncremental: content_field "${preserved.content_field}" ` +
          `removed from entity_type "${options.entity_type}" because its target field was removed. ` +
          `The MISSING_CONTENT_FIELD store warning will no longer fire for this schema.`
      );
      delete preserved.content_field;
    }

    // Preserve row-level `metadata` across incremental updates. This is NOT part
    // of schema_definition, so the `preserved` spread above does not cover it —
    // omitting it here registered the new version with metadata `{}`, and since
    // `guest_access_policy` resolves from SchemaMetadata on the ACTIVE row, every
    // incremental update silently reset the entity type to the `closed` default
    // and broke all token-gated guest reads (#1977). Same mechanism loses any
    // other metadata key (e.g. `icon`). Merge rather than replace so an explicit
    // metadata option can still override individual keys.
    const mergedMetadata: SchemaMetadata = {
      ...(currentSchema.metadata ?? {}),
      ...(options.metadata ?? {}),
    };

    // 5. Register new version (start inactive, we'll activate separately if needed)
    const newSchema = await this.register({
      entity_type: options.entity_type,
      schema_version: newVersion,
      schema_definition: { ...preserved, fields: mergedFields },
      reducer_config: { ...currentSchema.reducer_config, merge_policies: mergedReducerPolicies },
      metadata: mergedMetadata,
      user_id: effectiveUserId,
      user_specific: effectiveUserSpecific,
      activate: false, // Register as inactive first
      // #2197: without this, a caller who passed force: true to
      // updateSchemaIncremental still hit ERR_PLURAL_ENTITY_TYPE /
      // ERR_FORBIDDEN_ENTITY_TYPE here, because register() re-runs the same
      // guard independently and was never told the override applies. The
      // guard at the top of this function only protects the FIRST check;
      // every internal call that re-validates the same entity_type must
      // carry the same force through, or the override is real for one
      // check and silently absent for the next.
      force: options.force,
    });

    // #2545: activate the row just registered, in its resolved scope. A
    // version string is not unique and can select an older inactive row.
    if (activateSchema) {
      await this.activateRowInTransaction(options.entity_type, newSchema);
    }

    logSchemaRegistryInfo(
      `[SCHEMA_REGISTRY] Incrementally updated schema for ${options.entity_type} to version ${newVersion}`
    );

    return newSchema;
  }

  /**
   * Migrate raw_fragments to observations for updated schema
   * This is for backfilling historical data only - new data automatically uses the updated schema
   */
  async migrateRawFragmentsToObservations(options: {
    entity_type: string;
    field_names: string[];
    user_id?: string;
  }): Promise<{
    migrated_count: number;
    /**
     * #2379: every group of fragments that did NOT promote, with why. Every
     * `continue` in the loop below used to be silent — a console.warn/error
     * that never reached the caller — so `update_schema_incremental` reported
     * `migrated_existing: true` whether or not a single value moved. This is
     * the effect data that lets a caller (or `updateSchemaIncremental`, or a
     * test) tell the two apart.
     */
    skipped: SkippedMigrationGroup[];
  }> {
    const BATCH_SIZE = 100; // Smaller batch size for safety
    let totalMigrated = 0;
    // Keyed by a JSON-encoded [field_name, reason] pair rather than a
    // delimited string — a field name is caller-supplied and must not be
    // assumed delimiter-safe.
    const skippedByReason = new Map<
      string,
      { field_name: string; reason: SkippedMigrationGroup["reason"]; count: number }
    >();
    const recordSkip = (
      fieldName: string,
      reason: SkippedMigrationGroup["reason"],
      count = 1
    ): void => {
      const key = JSON.stringify([fieldName, reason]);
      const existing = skippedByReason.get(key);
      if (existing) {
        existing.count += count;
      } else {
        skippedByReason.set(key, { field_name: fieldName, reason, count });
      }
    };

    logSchemaRegistryInfo(
      `[SCHEMA_REGISTRY] Starting migration for fields: ${options.field_names.join(", ")}`
    );

    // For each field, get raw_fragments and create observations
    for (const fieldName of options.field_names) {
      let offset = 0;
      let hasMore = true;

      while (hasMore) {
        // Get batch of raw_fragments
        let query = db
          .from("raw_fragments")
          .select("*")
          .eq("entity_type", options.entity_type)
          .eq("fragment_key", fieldName);

        // Handle user_id properly: check both default UUID and null
        // NOTE: .or() must be called before .range()
        const defaultUserId = "00000000-0000-0000-0000-000000000000";
        if (options.user_id) {
          if (options.user_id === defaultUserId) {
            query = query.or(`user_id.eq.${defaultUserId},user_id.is.null`);
          } else {
            query = query.eq("user_id", options.user_id);
          }
        } else {
          query = query.or(`user_id.is.null,user_id.eq.${defaultUserId}`);
        }

        // Apply range after or() filter
        query = query.range(offset, offset + BATCH_SIZE - 1);

        const { data: fragments, error: fetchError } = await query;

        if (fetchError || !fragments || fragments.length === 0) {
          hasMore = false;
          continue; // No more fragments to migrate
        }

        logSchemaRegistryInfo(
          `[SCHEMA_REGISTRY] Processing batch of ${fragments.length} fragments for field ${fieldName}`
        );

        // Group fragments by (source_id, interpretation_id) to find entities
        // Fragments from the same source+interpretation belong to the same entity
        const fragmentGroups = new Map<string, typeof fragments>();
        for (const fragment of fragments) {
          const groupKey = `${fragment.source_id || "null"}:${fragment.interpretation_id || "null"}`;
          if (!fragmentGroups.has(groupKey)) {
            fragmentGroups.set(groupKey, []);
          }
          fragmentGroups.get(groupKey)!.push(fragment);
        }

        // Process each group (represents one entity)
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        for (const [_groupKey, groupFragments] of fragmentGroups.entries()) {
          if (groupFragments.length === 0) continue;

          const firstFragment = groupFragments[0];
          const sourceId = firstFragment.source_id;
          const interpretationId = firstFragment.interpretation_id;

          // Prefer explicit fragment ownership. Legacy fragments only carry
          // source_id + entity_type, which is ambiguous when one source creates
          // multiple entities of the same type.
          let entityId: string | null =
            typeof firstFragment.entity_id === "string" ? firstFragment.entity_id : null;
          if (!entityId && sourceId) {
            let obsQuery = db
              .from("observations")
              .select("entity_id")
              .eq("source_id", sourceId)
              .eq("entity_type", options.entity_type);

            // If interpretation_id exists, also match on it; otherwise match any interpretation_id
            if (interpretationId) {
              obsQuery = obsQuery.eq("interpretation_id", interpretationId);
            } else {
              // For null interpretation_id, match observations with null interpretation_id
              obsQuery = obsQuery.is("interpretation_id", null);
            }

            const { data: existingObs } = await obsQuery;
            const entityIds = new Set<string>(
              (existingObs || [])
                .map((obs: { entity_id?: unknown }) => obs.entity_id)
                .filter((id: unknown): id is string => typeof id === "string")
            );
            if (entityIds.size === 1) {
              entityId = Array.from(entityIds)[0];
            }
          }

          if (!entityId) {
            // No existing observation found - skip this group
            // This can happen if fragments were created but observations weren't,
            // or (the common case for legacy/pre-declaration imports) the
            // (source_id, interpretation_id) fallback resolved to zero or more
            // than one entity, which this function deliberately refuses to
            // guess between (#2379: an ambiguous promotion is worse than none).
            console.warn(
              `[SCHEMA_REGISTRY] No entity found for source ${sourceId}, interpretation ${interpretationId}, skipping migration`
            );
            for (const fragment of groupFragments) {
              if (options.field_names.includes(fragment.fragment_key)) {
                recordSkip(fragment.fragment_key, "no_entity_resolution");
              }
            }
            continue;
          }

          // Load current schema to get version
          const currentSchema = await this.loadActiveSchema(options.entity_type, options.user_id);
          if (!currentSchema) {
            console.error(`[SCHEMA_REGISTRY] No active schema found for ${options.entity_type}`);
            for (const fragment of groupFragments) {
              if (options.field_names.includes(fragment.fragment_key)) {
                recordSkip(fragment.fragment_key, "no_active_schema");
              }
            }
            continue;
          }

          // Collect all promoted fields for this entity from this group
          const promotedFields: Record<string, unknown> = {};
          for (const fragment of groupFragments) {
            if (options.field_names.includes(fragment.fragment_key)) {
              promotedFields[fragment.fragment_key] = fragment.fragment_value;
            }
          }

          if (Object.keys(promotedFields).length === 0) {
            continue; // No fields named in THIS call applied to this entity — not a failure to report.
          }

          try {
            // Create new observation with promoted fields
            // Use the same source_id and interpretation_id for provenance
            const observedAt = new Date().toISOString();
            const { error: obsError } = await db.from("observations").insert({
              entity_id: entityId,
              entity_type: options.entity_type,
              schema_version: currentSchema.schema_version,
              source_id: sourceId,
              interpretation_id: interpretationId,
              observed_at: observedAt,
              specificity_score: 0.8, // Medium specificity for migrated fields
              source_priority: 0, // Same priority as original interpretation
              fields: promotedFields,
              user_id: firstFragment.user_id,
            });

            if (obsError) {
              // Check if it's a duplicate (idempotence) - that's okay
              if (obsError.code !== "23505") {
                console.error(
                  `[SCHEMA_REGISTRY] Failed to create observation for entity ${entityId}:`,
                  obsError.message
                );
                for (const fieldName of Object.keys(promotedFields)) {
                  recordSkip(fieldName, "observation_insert_failed");
                }
                continue;
              }
              // 23505 = unique-violation: this exact observation was already
              // inserted by a prior run of this same migration (idempotency).
              // Not a failure and not migrated_count-worthy again, but it IS
              // "already promoted" rather than silently nothing — record it
              // distinctly so a re-run's response doesn't read as having
              // found nothing to do when in fact everything was already done.
              for (const fieldName of Object.keys(promotedFields)) {
                recordSkip(fieldName, "already_promoted");
              }
            } else {
              totalMigrated += Object.keys(promotedFields).length;
              logSchemaRegistryInfo(
                `[SCHEMA_REGISTRY] Migrated ${Object.keys(promotedFields).length} fields for entity ${entityId}`
              );

              // Recompute snapshot to include migrated fields
              try {
                const { observationReducer } = await import("../reducers/observation_reducer.js");
                const { resolveOwnedObservations } = await import("./attachment_resolution.js");
                // #2343: fetch through the declared attachment-resolution
                // layer. Scope stays `null` to match this migration path's
                // existing unscoped fetch. A `null` result means the id is
                // redirected: a merged-away entity owns no snapshot, so this
                // migration reports and skips rather than writing one under it.
                const allObservations = await resolveOwnedObservations(entityId, null);
                if (allObservations === null) {
                  console.warn(
                    `[SCHEMA_REGISTRY] Entity ${entityId} resolves elsewhere (merged away); ` +
                      `no snapshot written under it.`
                  );
                  continue;
                }

                if (allObservations && allObservations.length > 0) {
                  const snapshot = await observationReducer.computeSnapshot(
                    entityId,
                    allObservations as any
                  );

                  if (!snapshot) {
                    console.warn(
                      `[SCHEMA_REGISTRY] computeSnapshot returned null for entity ${entityId}`
                    );
                    continue;
                  }

                  const rowWithEmbedding = await prepareEntitySnapshotWithEmbedding({
                    entity_id: snapshot.entity_id,
                    entity_type: snapshot.entity_type,
                    schema_version: snapshot.schema_version,
                    snapshot: snapshot.snapshot,
                    computed_at: snapshot.computed_at,
                    observation_count: snapshot.observation_count,
                    last_observation_at: snapshot.last_observation_at,
                    provenance: snapshot.provenance,
                    user_id: snapshot.user_id,
                  });
                  await upsertEntitySnapshotWithEmbedding(rowWithEmbedding);
                }
              } catch (snapshotError: any) {
                console.warn(
                  `[SCHEMA_REGISTRY] Failed to recompute snapshot for entity ${entityId}:`,
                  snapshotError.message
                );
                // Continue - snapshot will be recomputed on next observation creation
              }
            }
          } catch (error: any) {
            console.error(
              `[SCHEMA_REGISTRY] Failed to migrate fields for entity ${entityId}:`,
              error.message
            );
            for (const fragment of groupFragments) {
              if (options.field_names.includes(fragment.fragment_key)) {
                recordSkip(fragment.fragment_key, "unexpected_error");
              }
            }
            // Continue with next group - don't fail entire migration
          }
        }

        offset += BATCH_SIZE;

        // Safety check - don't migrate more than 10,000 fragments at once
        if (totalMigrated >= 10000) {
          console.warn(`[SCHEMA_REGISTRY] Migration limit reached (10,000 fragments), stopping`);
          break;
        }
      }
    }

    logSchemaRegistryInfo(
      `[SCHEMA_REGISTRY] Migration complete. Total fragments processed: ${totalMigrated}`
    );

    const skipped: SkippedMigrationGroup[] = [...skippedByReason.values()];

    return { migrated_count: totalMigrated, skipped };
  }

  /**
   * Determine change type for schema update
   *
   * Breaking changes (major):
   * - Removing fields
   * - Changing field types (not just adding converters)
   * - Changing field from optional to required
   * - Removing converters
   *
   * Minor changes (minor):
   * - Adding new optional fields
   * - Adding converters to existing fields
   * - Changing reducer strategies
   *
   * Patch changes (patch):
   * - Documentation updates
   * - Non-functional changes
   */
  private determineChangeType(options: {
    fields_to_add?: Array<{
      field_name: string;
      field_type: string;
      required?: boolean;
    }>;
    converters_to_add?: Array<{
      field_name: string;
      converter: any;
    }>;
    fields_to_remove?: string[];
    fields_to_modify?: Array<{
      field_name: string;
      old_type?: string;
      new_type?: string;
      old_required?: boolean;
      new_required?: boolean;
    }>;
    identity_rule_changed?: boolean;
  }): "major" | "minor" | "patch" {
    // Breaking changes (major version)
    if (options.fields_to_remove && options.fields_to_remove.length > 0) {
      return "major";
    }

    // Changing the identity rule (canonical_name_fields) changes how entities
    // resolve — the same payload can key to a different entity — so it is
    // breaking. (#2018)
    if (options.identity_rule_changed) {
      return "major";
    }

    if (options.fields_to_modify && options.fields_to_modify.length > 0) {
      for (const mod of options.fields_to_modify) {
        // Changing field type is breaking
        if (mod.old_type && mod.new_type && mod.old_type !== mod.new_type) {
          return "major";
        }
        // Changing from optional to required is breaking
        if (mod.old_required === false && mod.new_required === true) {
          return "major";
        }
      }
    }

    // Minor changes (additive, backward compatible)
    if (
      (options.fields_to_add && options.fields_to_add.length > 0) ||
      (options.converters_to_add && options.converters_to_add.length > 0)
    ) {
      return "minor";
    }

    // Patch changes (no functional changes)
    return "patch";
  }

  /**
   * Increment schema version using semantic versioning (major.minor.patch)
   *
   * - Major: Breaking changes (removing fields, changing types, making fields required)
   * - Minor: Additive changes (new fields, new converters) - backward compatible
   * - Patch: Non-functional changes (documentation, formatting)
   *
   * Examples:
   * - 1.0.0 -> 1.1.0 (add new optional field)
   * - 1.1.0 -> 1.1.1 (patch change)
   * - 1.1.1 -> 2.0.0 (breaking change - remove field)
   */
  private incrementVersion(
    currentVersion: string,
    changeType: "major" | "minor" | "patch" = "minor"
  ): string {
    // Parse version (support both "1.0" and "1.0.0" formats)
    const parts = currentVersion.split(".");
    const major = parseInt(parts[0] || "1", 10);
    const minor = parseInt(parts[1] || "0", 10);
    const patch = parseInt(parts[2] || "0", 10);

    switch (changeType) {
      case "major":
        // Breaking change: increment major, reset minor and patch
        return `${major + 1}.0.0`;
      case "minor":
        // Additive change: increment minor, reset patch
        return `${major}.${minor + 1}.0`;
      case "patch":
        // Non-functional change: increment patch
        return `${major}.${minor}.${patch + 1}`;
      default:
        // Default to minor for backward compatibility
        return `${major}.${minor + 1}.0`;
    }
  }

  /**
   * Activate schema version.
   *
   * Supports user-specific schemas: deactivates other versions for the same
   * entity_type and user_id/scope, then activates the ONE targeted row.
   *
   * `userId`, when provided, disambiguates which row this call means when a
   * global row and a user-scoped row share the same `(entityType, version)`
   * pair — which happens routinely, since version strings are per-scope
   * counters, not globally unique.
   *
   * Two defects are closed here:
   *
   * - #2356 / #2389: the lookup used `.single()` with no scope predicate and
   *   the final activation UPDATE matched only `(entity_type,
   *   schema_version)`, so it reactivated EVERY row sharing that pair —
   *   undoing the scoped deactivation and leaving both scopes active.
   * - #2356 follow-up (security): a `candidates[0]` catch-all fell through to
   *   another principal's private user-scoped row on a version-string
   *   collision. Selection is fail-closed: this principal's own row, else a
   *   non-user (global) row, else nothing.
   *
   * The selected row's `id` then targets every later query (exclude self from
   * the sibling deactivation, activate self). An `id` predicate cannot
   * over-match a sibling row the way `(entity_type, schema_version)` can.
   */
  async activate(entityType: string, version: string, userId?: string): Promise<void> {
    return this.withSchemaMutation(() =>
      this.activateVersionInTransaction(entityType, version, userId)
    );
  }

  private async activateVersionInTransaction(
    entityType: string,
    version: string,
    userId?: string
  ): Promise<void> {
    const { data: rows, error: lookupError } = await db
      .from("schema_registry")
      .select("id, scope, user_id")
      .eq("entity_type", entityType)
      .eq("schema_version", version);
    if (lookupError) {
      throw new Error(`Failed to look up schema to activate: ${lookupError.message}`);
    }

    const candidates = (rows ?? []) as Array<Pick<SchemaRegistryEntry, "id" | "scope" | "user_id">>;
    // Fail closed: the caller always just registered the row it means to
    // activate — either its own user-scoped override (`userId` set) or the
    // global row. Never fall through to any other principal's row.
    const schema =
      candidates.find((r) => r.scope === "user" && !!userId && r.user_id === userId) ??
      candidates.find((r) => r.scope !== "user");

    if (!schema) {
      throw new Error(`Schema not found: ${entityType} version ${version}`);
    }

    await this.activateRowInTransaction(entityType, schema);
  }

  private async activateRowInTransaction(
    entityType: string,
    schema: Pick<SchemaRegistryEntry, "id" | "scope" | "user_id">
  ): Promise<void> {
    const scope = schema.scope || "global";
    const schemaUserId = schema.user_id;

    // Deactivate all other versions for this entity type and scope/user_id.
    let deactivateQuery = db
      .from("schema_registry")
      .update({ active: false })
      .eq("entity_type", entityType)
      .eq("active", true)
      .not("id", "eq", schema.id);

    if (scope === "user" && schemaUserId) {
      deactivateQuery = deactivateQuery.eq("user_id", schemaUserId);
    } else {
      deactivateQuery = deactivateQuery.eq("scope", "global").is("user_id", null);
    }

    const { error: deactivateError } = await deactivateQuery;
    if (deactivateError)
      throw new Error(`Failed to deactivate prior schemas: ${deactivateError.message}`);

    // Activate the ONE selected row by id. No extra scope predicate: the id is
    // already unambiguous, and a scope filter here could only turn activation
    // of a legacy row with a null `scope` into a silent no-op.
    const { error } = await db.from("schema_registry").update({ active: true }).eq("id", schema.id);

    if (error) {
      throw new Error(`Failed to activate schema: ${error.message}`);
    }

    // Automatically export schema snapshots (non-blocking)
    this.afterSchemaCommit(() => this.exportSnapshotsAsync());
  }

  /**
   * Deactivate schema version
   */
  async deactivate(entityType: string, version: string): Promise<void> {
    const { error } = await db
      .from("schema_registry")
      .update({ active: false })
      .eq("entity_type", entityType)
      .eq("schema_version", version);

    if (error) {
      throw new Error(`Failed to deactivate schema: ${error.message}`);
    }

    // Automatically export schema snapshots (non-blocking)
    this.exportSnapshotsAsync();
  }

  /**
   * Get all entity schema versions for entity type
   */
  async getSchemaVersions(entityType: string): Promise<SchemaRegistryEntry[]> {
    const { data, error } = await db
      .from("schema_registry")
      .select("*")
      .eq("entity_type", entityType)
      .order("created_at", { ascending: false });

    if (error) {
      throw new Error(`Failed to get schema versions: ${error.message}`);
    }

    return (data || []) as SchemaRegistryEntry[];
  }

  /**
   * Generate searchable text for an entity schema (for embedding generation)
   */
  private generateSearchableText(schema: SchemaRegistryEntry): string {
    const parts: string[] = [schema.entity_type];

    // Add field names
    const fieldNames = Object.keys(schema.schema_definition.fields || {});
    parts.push(...fieldNames);

    // Add field types for context (e.g., "date", "amount", "name")
    for (const [fieldName, fieldDef] of Object.entries(schema.schema_definition.fields || {})) {
      if (fieldDef.type === "date" && fieldName.includes("date")) {
        parts.push("date", "time", "timestamp");
      }
      if (
        fieldDef.type === "number" &&
        (fieldName.includes("amount") || fieldName.includes("price") || fieldName.includes("cost"))
      ) {
        parts.push("amount", "price", "cost", "money", "financial");
      }
      if (fieldName.includes("name") || fieldName.includes("title")) {
        parts.push("name", "title", "label");
      }
    }

    return parts.join(" ");
  }

  /**
   * Calculate cosine similarity between two vectors
   */
  private cosineSimilarity(a: number[], b: number[]): number {
    if (a.length !== b.length) return 0;

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }

    if (normA === 0 || normB === 0) return 0;
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  /**
   * List all active entity types, optionally filtered by keyword with vector search fallback
   */
  async listEntityTypes(keyword?: string, userId?: string): Promise<SchemaTypeSummary[]> {
    return (await this.listEntityTypesResult(keyword, userId)).entity_types;
  }

  /** A per-call census receipt; legacy array callers keep their fallback behavior. */
  async listEntityTypesResult(
    keyword?: string,
    userId?: string
  ): Promise<{
    entity_types: SchemaTypeSummary[];
    registry_coverage: SchemaRegistryCoverage;
  }> {
    // Get all active schemas from database. When a userId is supplied, return
    // only global schemas (user_id IS NULL) plus that user's own schemas, so a
    // user's private entity-type names/shapes are not disclosed cross-user.
    //
    // #2356: `scope` MUST be selected. Two rows can be simultaneously active for
    // one entity_type — a global row and a user-scoped override — and without
    // `scope` this method cannot tell them apart, so its Map dedupe collapsed
    // them by arbitrary row order. That made list reads disagree with
    // `loadActiveSchema` (and therefore with the write path, which resolves
    // through the same scoped call) in BOTH directions depending on which row
    // happened to arrive last.
    let query = db
      .from("schema_registry")
      .select("entity_type, schema_version, schema_definition, user_id, scope", { count: "exact" })
      .eq("active", true);
    if (userId) {
      query = query.or(`user_id.is.null,user_id.eq.${userId}`);
    } else {
      // #2356: with no userId there is no principal whose override could apply,
      // so only global rows are in scope. Previously this branch had NO filter,
      // so an unscoped list returned every user's rows and let a foreign
      // user-scoped row win the dedupe — both a wrong version and a cross-user
      // disclosure of private entity-type names and shapes.
      query = query.eq("scope", "global");
    }

    const { data: dbSchemas, error: dbError, count: rawCount } = await query;
    const reasons = new Set<string>();
    if (dbError) reasons.add("registry_read_failed");
    const registeredRows = !dbError && Array.isArray(dbSchemas) ? dbSchemas : [];
    if (
      !dbError &&
      (!Array.isArray(dbSchemas) ||
        !Number.isSafeInteger(rawCount) ||
        rawCount !== registeredRows.length)
    ) {
      reasons.add("registry_coverage_unqualified");
    }
    const source =
      !dbError && registeredRows.length > 0 ? ("registry" as const) : ("code_fallback" as const);
    if (source === "code_fallback") reasons.add("code_fallback");
    if (keyword) reasons.add("filtered");

    // Fallback to code-defined schemas if database is empty or error
    const { ENTITY_SCHEMAS } = await import("./schema_definitions.js");
    const allSchemas = new Map<string, SchemaRegistryEntry>();

    if (source === "registry") {
      for (const schema of registeredRows) {
        // #2356: apply the SAME precedence `loadActiveSchema` uses — a
        // user-scoped row for this principal overrides the global row for the
        // same entity_type; otherwise the global row stands. Resolving by
        // precedence rather than by arrival order is what makes list reads
        // agree with per-type reads and with the write path.
        const row = schema as SchemaRegistryEntry;
        if (
          !row ||
          typeof row.entity_type !== "string" ||
          !row.entity_type ||
          typeof row.schema_version !== "string" ||
          !row.schema_definition ||
          !row.schema_definition.fields ||
          typeof row.schema_definition.fields !== "object" ||
          Array.isArray(row.schema_definition.fields)
        ) {
          reasons.add("malformed_registry_row");
          continue;
        }
        if (row.scope !== "global" && row.scope !== "user")
          reasons.add("unqualified_registry_scope");
        if (
          (row.user_id != null && row.user_id !== userId) ||
          (row.scope === "user" && (!userId || row.user_id !== userId)) ||
          (row.scope === "global" && row.user_id != null)
        ) {
          reasons.add("unqualified_registry_scope");
          continue;
        }
        const existing = allSchemas.get(row.entity_type);
        if (existing && row.scope === existing.scope && row.user_id === existing.user_id) {
          reasons.add("duplicate_registry_row");
        }
        if (existing && !isHigherPrecedenceSchemaRow(row, existing, userId)) continue;
        allSchemas.set(row.entity_type, row);
      }
    } else {
      // Use code-defined schemas as fallback
      for (const [entityType, schema] of Object.entries(ENTITY_SCHEMAS)) {
        allSchemas.set(entityType, {
          id: "",
          entity_type: schema.entity_type,
          schema_version: schema.schema_version,
          schema_definition: schema.schema_definition,
          reducer_config: schema.reducer_config,
          active: true,
          created_at: new Date().toISOString(),
        });
      }
    }

    const allSchemasArray = Array.from(allSchemas.values());
    const planningFor = (
      schema: SchemaRegistryEntry
    ): Pick<SchemaTypeSummary, "planning" | "planning_error"> => {
      if (!Object.prototype.hasOwnProperty.call(schema.schema_definition, "planning")) return {};
      const declaration = PlanningDeclarationSchema.safeParse(schema.schema_definition.planning);
      return declaration.success
        ? { planning: declaration.data }
        : { planning_error: "invalid_declaration" };
    };
    if (allSchemasArray.some((schema) => planningFor(schema).planning_error))
      reasons.add("invalid_planning_declaration");
    const finish = (entity_types: SchemaTypeSummary[]) => {
      const complete = reasons.size === 0;
      return {
        entity_types,
        registry_coverage: {
          version: "1" as const,
          state: complete ? ("complete" as const) : ("unknown" as const),
          source,
          reasons: [...reasons].sort(),
          total: [...reasons].some((reason) =>
            [
              "registry_read_failed",
              "registry_coverage_unqualified",
              "malformed_registry_row",
              "unqualified_registry_scope",
              "duplicate_registry_row",
            ].includes(reason)
          )
            ? null
            : source === "code_fallback"
              ? 0
              : allSchemasArray.length,
          returned_count: entity_types.length,
          exhausted: complete,
          scope: {
            owner: userId ? ("authenticated" as const) : ("global" as const),
            keyword: keyword || null,
            entity_type: null,
          },
        },
      };
    };

    // If no keyword, return all
    if (!keyword) {
      return finish(
        allSchemasArray.map((schema) => {
          const fieldNames = Object.keys(schema.schema_definition.fields || {});
          const fieldSummary: Record<string, { type: string; required: boolean }> = {};
          for (const [fieldName, fieldDef] of Object.entries(
            schema.schema_definition.fields || {}
          )) {
            fieldSummary[fieldName] = {
              type: fieldDef.type,
              required: fieldDef.required || false,
            };
          }

          return {
            ...planningFor(schema),
            entity_type: schema.entity_type,
            schema_version: schema.schema_version,
            field_names: fieldNames,
            field_summary: fieldSummary,
          };
        })
      );
    }

    const keywordLower = keyword.toLowerCase();

    // Step 1: Try keyword matching first (deterministic, strong consistency)
    const keywordMatches: Array<{
      schema: SchemaRegistryEntry;
      score: number;
    }> = [];

    for (const schema of allSchemasArray) {
      let score = 0;

      // Exact entity type match (highest score)
      if (schema.entity_type.toLowerCase() === keywordLower) {
        score = 10;
      }
      // Entity type contains keyword
      else if (schema.entity_type.toLowerCase().includes(keywordLower)) {
        score = 5;
      }

      // Field name matches
      const fieldNames = Object.keys(schema.schema_definition.fields || {});
      for (const fieldName of fieldNames) {
        if (fieldName.toLowerCase() === keywordLower) {
          score += 3;
        } else if (fieldName.toLowerCase().includes(keywordLower)) {
          score += 1;
        }
      }

      if (score > 0) {
        keywordMatches.push({ schema, score });
      }
    }

    // If we have good keyword matches (score >= 3), return those
    const goodKeywordMatches = keywordMatches.filter((m) => m.score >= 3);
    if (goodKeywordMatches.length > 0) {
      return finish(
        goodKeywordMatches
          .sort((a, b) => b.score - a.score)
          .map(({ schema, score }) => {
            const fieldNames = Object.keys(schema.schema_definition.fields || {});
            const fieldSummary: Record<string, { type: string; required: boolean }> = {};
            for (const [fieldName, fieldDef] of Object.entries(
              schema.schema_definition.fields || {}
            )) {
              fieldSummary[fieldName] = {
                type: fieldDef.type,
                required: fieldDef.required || false,
              };
            }

            return {
              ...planningFor(schema),
              entity_type: schema.entity_type,
              schema_version: schema.schema_version,
              field_names: fieldNames,
              field_summary: fieldSummary,
              similarity_score: score / 10, // Normalize to 0-1 range
              match_type: "keyword" as const,
            };
          })
      );
    }

    // Step 2: Fallback to vector search (semantic matching, bounded eventual consistency)
    const { generateEmbedding } = await import("../embeddings.js");
    const queryEmbedding = await generateEmbedding(keyword);

    if (!queryEmbedding) {
      // If embeddings not available, return keyword matches even if low score
      return finish(
        keywordMatches
          .sort((a, b) => b.score - a.score)
          .map(({ schema, score }) => {
            const fieldNames = Object.keys(schema.schema_definition.fields || {});
            const fieldSummary: Record<string, { type: string; required: boolean }> = {};
            for (const [fieldName, fieldDef] of Object.entries(
              schema.schema_definition.fields || {}
            )) {
              fieldSummary[fieldName] = {
                type: fieldDef.type,
                required: fieldDef.required || false,
              };
            }

            return {
              ...planningFor(schema),
              entity_type: schema.entity_type,
              schema_version: schema.schema_version,
              field_names: fieldNames,
              field_summary: fieldSummary,
              similarity_score: score / 10,
              match_type: "keyword" as const,
            };
          })
      );
    }

    // Generate embeddings for all schemas and calculate similarity
    const schemaEmbeddings: Array<{
      schema: SchemaRegistryEntry;
      embedding: number[];
      similarity: number;
    }> = [];

    for (const schema of allSchemasArray) {
      const searchableText = this.generateSearchableText(schema);
      const schemaEmbedding = await generateEmbedding(searchableText);

      if (schemaEmbedding) {
        const similarity = this.cosineSimilarity(queryEmbedding, schemaEmbedding);
        schemaEmbeddings.push({ schema, embedding: schemaEmbedding, similarity });
      }
    }

    // Sort by similarity and return top matches
    const vectorMatches = schemaEmbeddings
      .filter((item) => item.similarity > 0.3) // Threshold for relevance
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 20) // Limit results
      .map(({ schema, similarity }) => {
        const fieldNames = Object.keys(schema.schema_definition.fields || {});
        const fieldSummary: Record<string, { type: string; required: boolean }> = {};
        for (const [fieldName, fieldDef] of Object.entries(schema.schema_definition.fields || {})) {
          fieldSummary[fieldName] = {
            type: fieldDef.type,
            required: fieldDef.required || false,
          };
        }

        return {
          ...planningFor(schema),
          entity_type: schema.entity_type,
          schema_version: schema.schema_version,
          field_names: fieldNames,
          field_summary: fieldSummary,
          similarity_score: similarity,
          match_type: "vector" as const,
        };
      });

    // If vector search found results, return them
    if (vectorMatches.length > 0) {
      return finish(vectorMatches);
    }

    // Final fallback: return keyword matches even if low score
    return finish(
      keywordMatches
        .sort((a, b) => b.score - a.score)
        .map(({ schema, score }) => {
          const fieldNames = Object.keys(schema.schema_definition.fields || {});
          const fieldSummary: Record<string, { type: string; required: boolean }> = {};
          for (const [fieldName, fieldDef] of Object.entries(
            schema.schema_definition.fields || {}
          )) {
            fieldSummary[fieldName] = {
              type: fieldDef.type,
              required: fieldDef.required || false,
            };
          }

          return {
            ...planningFor(schema),
            entity_type: schema.entity_type,
            schema_version: schema.schema_version,
            field_names: fieldNames,
            field_summary: fieldSummary,
            similarity_score: score / 10,
            match_type: "keyword" as const,
          };
        })
    );
  }

  /**
   * Validate schema definition
   */
  private validateSchemaDefinition(
    definition: SchemaDefinition,
    mode: "register" | "load" = "register"
  ): void {
    const strictPatterns = mode === "register";
    let patternCount = 0;
    if (Object.prototype.hasOwnProperty.call(definition, "planning")) {
      PlanningDeclarationSchema.parse(definition.planning);
    }
    if (!definition.fields || typeof definition.fields !== "object") {
      throw new Error("Schema definition must have fields object");
    }

    // Scoped read classification: a boolean, and `true` only on a plain,
    // non-reference, non-internal scalar. Checked at registration; a loaded
    // legacy definition is left to the read projection, which drops the field.
    if (mode === "register") {
      const referenceFields = new Set(
        (
          (definition as { reference_fields?: Array<{ field: string }> }).reference_fields ?? []
        ).map((ref) => ref.field)
      );
      for (const [name, field] of Object.entries(definition.fields)) {
        const flag = (field as { scoped_safe?: unknown }).scoped_safe;
        if (flag === undefined) continue;
        if (typeof flag !== "boolean") {
          throw new Error(`Field ${name}: scoped_safe must be a boolean`);
        }
        if (!flag) continue;
        if (!SCOPED_SAFE_FIELD_TYPES.has(field.type)) {
          throw new Error(
            `Field ${name}: scoped_safe is allowed only on string, number, boolean or date fields`
          );
        }
        if (referenceFields.has(name) || SCOPED_INTERNAL_FIELD.test(name)) {
          throw new Error(
            `Field ${name}: scoped_safe is not allowed on a reference or internal field`
          );
        }
      }
    }

    // R2: every schema must either declare `canonical_name_fields` or opt
    // out explicitly via `identity_opt_out`. This moves the failure from
    // first-write runtime ("why did this entity collapse into a
    // heuristic-named duplicate?") to schema-registration time, where it
    // is visible before any data is written.
    if (
      definition.canonical_name_fields === undefined &&
      definition.identity_opt_out === undefined
    ) {
      throw new Error(
        "Schema definition must declare `canonical_name_fields` OR " +
          '`identity_opt_out: "heuristic_canonical_name"`. See ' +
          "docs/foundation/schema_agnostic_design_rules.md (R2)."
      );
    }

    if (definition.identity_opt_out !== undefined) {
      if (typeof definition.identity_opt_out !== "string") {
        throw new Error(
          'identity_opt_out must be a string token (e.g. "heuristic_canonical_name")'
        );
      }
      if (!VALID_IDENTITY_OPT_OUT_TOKENS.has(definition.identity_opt_out)) {
        throw new Error(
          `identity_opt_out has unknown value: ${definition.identity_opt_out}. ` +
            `Allowed: ${Array.from(VALID_IDENTITY_OPT_OUT_TOKENS).join(", ")}`
        );
      }
    }

    if (definition.name_collision_policy !== undefined) {
      const policy = definition.name_collision_policy;
      if (policy !== "merge" && policy !== "warn" && policy !== "reject") {
        throw new Error(
          `name_collision_policy has unknown value: ${String(policy)}. ` +
            "Allowed: merge | warn | reject."
        );
      }
      if (policy !== "merge" && definition.identity_opt_out !== undefined) {
        throw new Error(
          'name_collision_policy cannot be set to "warn" or "reject" on a ' +
            "schema that also declares identity_opt_out. Either declare " +
            "canonical_name_fields so identity can be matched deterministically, " +
            'or keep the default policy ("merge").'
        );
      }
      if (policy === "reject" && definition.canonical_name_fields === undefined) {
        throw new Error(
          'name_collision_policy: "reject" requires a reachable ' +
            "canonical_name_fields declaration so callers have a deterministic " +
            "path to resolve identity. See docs/foundation/schema_agnostic_design_rules.md (R2)."
        );
      }
    }

    if (definition.canonical_name_fields !== undefined) {
      if (!Array.isArray(definition.canonical_name_fields)) {
        throw new Error(
          "canonical_name_fields must be an array of field names or { composite: string[] } rules"
        );
      }
      for (const entry of definition.canonical_name_fields) {
        if (typeof entry === "string") {
          if (!entry.trim()) {
            throw new Error("canonical_name_fields entries must be non-empty strings");
          }
          if (!definition.fields[entry]) {
            throw new Error(`canonical_name_fields references unknown field: ${entry}`);
          }
          continue;
        }
        if (
          !entry ||
          typeof entry !== "object" ||
          !Array.isArray((entry as { composite?: unknown }).composite)
        ) {
          throw new Error(
            "canonical_name_fields entries must be strings or { composite: string[] } objects"
          );
        }
        const compositeFields = (entry as { composite: unknown[] }).composite;
        if (compositeFields.length === 0) {
          throw new Error("canonical_name_fields composite rule must declare at least one field");
        }
        for (const name of compositeFields) {
          if (typeof name !== "string" || !name.trim()) {
            throw new Error("canonical_name_fields composite fields must be non-empty strings");
          }
          if (!definition.fields[name]) {
            throw new Error(`canonical_name_fields references unknown field: ${name}`);
          }
        }
      }
    }

    if (definition.date_only_identity_digest !== undefined) {
      const rule = definition.date_only_identity_digest;
      if (
        !rule ||
        typeof rule.date_field !== "string" ||
        definition.fields[rule.date_field]?.type !== "date" ||
        typeof rule.content_field !== "string" ||
        definition.fields[rule.content_field]?.type !== "string" ||
        !definition.canonical_name_fields?.some(
          (entry) => typeof entry !== "string" && entry.composite.at(-1) === rule.date_field
        )
      ) {
        throw new Error(
          "date_only_identity_digest requires a date field at the end of a composite identity and a string content field"
        );
      }
    }

    if (definition.temporal_fields !== undefined) {
      if (!Array.isArray(definition.temporal_fields)) {
        throw new Error("temporal_fields must be an array");
      }
      for (const entry of definition.temporal_fields) {
        if (!entry || typeof entry !== "object" || typeof entry.field !== "string") {
          throw new Error("temporal_fields entries must be { field, event_type? }");
        }
        if (!definition.fields[entry.field]) {
          throw new Error(`temporal_fields references unknown field: ${entry.field}`);
        }
      }
    }

    if (definition.reference_fields !== undefined) {
      if (!Array.isArray(definition.reference_fields)) {
        throw new Error("reference_fields must be an array");
      }
      for (const entry of definition.reference_fields) {
        if (
          !entry ||
          typeof entry !== "object" ||
          typeof entry.field !== "string" ||
          typeof entry.target_entity_type !== "string"
        ) {
          throw new Error(
            "reference_fields entries must be { field, target_entity_type, relationship_type? }"
          );
        }
        if (entry.resolve_target !== undefined && typeof entry.resolve_target !== "boolean") {
          throw new Error("reference_fields entries: resolve_target must be a boolean");
        }
        if (!definition.fields[entry.field]) {
          throw new Error(`reference_fields references unknown field: ${entry.field}`);
        }
      }
    }

    if (definition.aliases !== undefined) {
      if (!Array.isArray(definition.aliases)) {
        throw new Error("aliases must be an array of strings");
      }
      for (const alias of definition.aliases) {
        if (typeof alias !== "string" || !alias.trim()) {
          throw new Error("aliases entries must be non-empty strings");
        }
      }
    }

    if (definition.query_synonyms !== undefined) {
      if (!Array.isArray(definition.query_synonyms)) {
        throw new Error("query_synonyms must be an array of strings");
      }
      for (const synonym of definition.query_synonyms) {
        if (typeof synonym !== "string" || !synonym.trim()) {
          throw new Error("query_synonyms entries must be non-empty strings");
        }
      }
    }

    if (definition.identity_search_fields !== undefined) {
      if (!Array.isArray(definition.identity_search_fields)) {
        throw new Error("identity_search_fields must be an array of field names");
      }
      for (const field of definition.identity_search_fields) {
        if (typeof field !== "string" || !field.trim()) {
          throw new Error("identity_search_fields entries must be non-empty strings");
        }
        if (!definition.fields[field]) {
          throw new Error(`identity_search_fields references unknown field: ${field}`);
        }
      }
    }

    const validTypes = ["string", "number", "date", "boolean", "array", "object"];
    for (const [fieldName, fieldDef] of Object.entries(definition.fields)) {
      if (!validTypes.includes(fieldDef.type)) {
        throw new Error(`Invalid field type for ${fieldName}: ${fieldDef.type}`);
      }

      // Validate converters if defined
      if (fieldDef.converters) {
        if (!Array.isArray(fieldDef.converters)) {
          throw new Error(`Converters for ${fieldName} must be an array`);
        }

        for (const converter of fieldDef.converters) {
          // Validate required properties
          if (!converter.from || !converter.to || !converter.function) {
            throw new Error(
              `Converter for ${fieldName} must have from, to, and function properties`
            );
          }

          // Validate deterministic property
          if (converter.deterministic !== true) {
            throw new Error(
              `Converter for ${fieldName} must be deterministic (deterministic: true)`
            );
          }

          // Validate from/to types
          if (!validTypes.includes(converter.from)) {
            throw new Error(`Invalid converter from type for ${fieldName}: ${converter.from}`);
          }
          if (!validTypes.includes(converter.to)) {
            throw new Error(`Invalid converter to type for ${fieldName}: ${converter.to}`);
          }

          // Validate that converter 'to' type matches field type
          if (converter.to !== fieldDef.type) {
            throw new Error(
              `Converter for ${fieldName} must convert to field type ${fieldDef.type}, not ${converter.to}`
            );
          }

          // Validate converter function name format (basic check)
          if (typeof converter.function !== "string" || converter.function.length === 0) {
            throw new Error(`Converter function name for ${fieldName} must be a non-empty string`);
          }
        }
      }

      // Validate field-level constraints (#1756)
      if (fieldDef.constraints !== undefined) {
        const c = fieldDef.constraints;
        if (c === null || typeof c !== "object") {
          throw new Error(`constraints for ${fieldName} must be an object`);
        }

        // min / max — numeric; require min <= max when both declared
        if (c.min !== undefined && typeof c.min !== "number") {
          throw new Error(`constraints.min for ${fieldName} must be a number`);
        }
        if (c.max !== undefined && typeof c.max !== "number") {
          throw new Error(`constraints.max for ${fieldName} must be a number`);
        }
        if (c.min !== undefined && c.max !== undefined && c.min > c.max) {
          throw new Error(`constraints for ${fieldName}: min (${c.min}) must be <= max (${c.max})`);
        }
        // min / max are nonsensical on non-numeric types
        if ((c.min !== undefined || c.max !== undefined) && fieldDef.type !== "number") {
          throw new Error(
            `constraints.min / constraints.max on field "${fieldName}" require type "number" ` +
              `(field declares type "${fieldDef.type}")`
          );
        }

        // enum — non-empty array of string|number
        if (c.enum !== undefined) {
          if (!Array.isArray(c.enum) || c.enum.length === 0) {
            throw new Error(`constraints.enum for ${fieldName} must be a non-empty array`);
          }
          for (const v of c.enum) {
            if (typeof v !== "string" && typeof v !== "number") {
              throw new Error(
                `constraints.enum for ${fieldName} entries must be strings or numbers`
              );
            }
          }
        }

        // banned — non-empty array of string|number
        if (c.banned !== undefined) {
          if (!Array.isArray(c.banned) || c.banned.length === 0) {
            throw new Error(`constraints.banned for ${fieldName} must be a non-empty array`);
          }
          for (const v of c.banned) {
            if (typeof v !== "string" && typeof v !== "number") {
              throw new Error(
                `constraints.banned for ${fieldName} entries must be strings or numbers`
              );
            }
          }
        }

        // pattern — string; must compile; only valid on string fields
        if (c.pattern !== undefined) {
          if (typeof c.pattern !== "string") {
            throw new Error(`constraints.pattern for ${fieldName} must be a string`);
          }
          if (strictPatterns) {
            patternCount += 1;
            const patternCheck = validatePattern(c.pattern);
            if (!patternCheck.ok) {
              throw new SchemaPatternRefusalError(
                `constraints.pattern for ${fieldName} is not accepted: ${patternCheck.reason}.`,
                patternCheck.code,
                patternCheck.remedy
              );
            }
          } else {
            try {
              // eslint-disable-next-line no-new
              new RegExp(c.pattern);
            } catch {
              throw new Error(
                `constraints.pattern for ${fieldName} is not a valid regular expression`
              );
            }
          }
          if (fieldDef.type !== "string") {
            throw new Error(
              `constraints.pattern on field "${fieldName}" requires type "string" ` +
                `(field declares type "${fieldDef.type}")`
            );
          }
        }
      }
    }

    // Validate constraint_violation_policy (#1756)
    if (definition.constraint_violation_policy !== undefined) {
      const cvp = definition.constraint_violation_policy;
      if (cvp !== "reject" && cvp !== "warn") {
        throw new Error(
          `constraint_violation_policy has unknown value: ${String(cvp)}. Allowed: reject | warn.`
        );
      }
    }

    if (definition.agent_instructions !== undefined) {
      if (
        typeof definition.agent_instructions !== "string" ||
        definition.agent_instructions.trim().length === 0
      ) {
        throw new Error("agent_instructions must be a non-empty string when present");
      }
    }

    if (definition.content_field !== undefined) {
      if (typeof definition.content_field !== "string" || !definition.content_field.trim()) {
        throw new Error("content_field must be a non-empty string when present");
      }
      if (!definition.fields[definition.content_field]) {
        throw new Error(`content_field references unknown field: ${definition.content_field}`);
      }
    }

    if (definition.derived_entities !== undefined) {
      if (!Array.isArray(definition.derived_entities)) {
        throw new Error("derived_entities must be an array");
      }
      const validOps = ["eq", "neq", "present", "absent", "matches_any_pattern"];
      for (let i = 0; i < definition.derived_entities.length; i++) {
        const rule = definition.derived_entities[i];
        if (!rule || typeof rule !== "object") {
          throw new Error(`derived_entities[${i}] must be an object`);
        }
        if (!Array.isArray(rule.conditions)) {
          throw new Error(`derived_entities[${i}].conditions must be an array`);
        }
        for (let j = 0; j < rule.conditions.length; j++) {
          const cond = rule.conditions[j];
          if (typeof cond.field !== "string" || !cond.field.trim()) {
            throw new Error(
              `derived_entities[${i}].conditions[${j}].field must be a non-empty string`
            );
          }
          if (!validOps.includes(cond.op)) {
            throw new Error(
              `derived_entities[${i}].conditions[${j}].op must be one of: ${validOps.join(", ")}`
            );
          }
          if (
            cond.op === "matches_any_pattern" &&
            (!Array.isArray(cond.patterns) || cond.patterns.length === 0)
          ) {
            throw new Error(
              `derived_entities[${i}].conditions[${j}] with op "matches_any_pattern" must have a non-empty patterns array`
            );
          }
          if (strictPatterns && cond.op === "matches_any_pattern") {
            const patterns = cond.patterns as unknown[];
            if (patterns.length > MAX_PATTERNS_PER_CONDITION) {
              throw new SchemaPatternRefusalError(
                `derived_entities[${i}].conditions[${j}].patterns has ${patterns.length} entries; ` +
                  `at most ${MAX_PATTERNS_PER_CONDITION} are allowed.`,
                "count",
                "Split the condition or merge similar patterns."
              );
            }
            patternCount += patterns.length;
            for (let k = 0; k < patterns.length; k++) {
              const pc = validatePattern(patterns[k]);
              // Syntactically invalid sources keep their substring fallback.
              if (!pc.ok && pc.code !== "syntax") {
                throw new SchemaPatternRefusalError(
                  `derived_entities[${i}].conditions[${j}].patterns[${k}] is not accepted: ${pc.reason}.`,
                  pc.code,
                  pc.remedy
                );
              }
            }
          }
        }
        if (typeof rule.derived_entity_type !== "string" || !rule.derived_entity_type.trim()) {
          throw new Error(`derived_entities[${i}].derived_entity_type must be a non-empty string`);
        }
        if (!rule.derived_fields || typeof rule.derived_fields !== "object") {
          throw new Error(`derived_entities[${i}].derived_fields must be an object`);
        }
        for (const [fieldKey, fieldSpec] of Object.entries(rule.derived_fields)) {
          if (
            !fieldSpec ||
            typeof fieldSpec !== "object" ||
            (!("value" in fieldSpec) && !("template" in fieldSpec))
          ) {
            throw new Error(
              `derived_entities[${i}].derived_fields.${fieldKey} must be { value: ... } or { template: "..." }`
            );
          }
          if (
            "template" in fieldSpec &&
            (typeof fieldSpec.template !== "string" || fieldSpec.template.trim().length === 0)
          ) {
            throw new Error(
              `derived_entities[${i}].derived_fields.${fieldKey}.template must be a non-empty string`
            );
          }
        }
      }
    }

    if (strictPatterns && patternCount > MAX_PATTERNS_PER_SCHEMA) {
      throw new SchemaPatternRefusalError(
        `Schema declares ${patternCount} patterns (constraints.pattern plus matches_any_pattern entries); ` +
          `at most ${MAX_PATTERNS_PER_SCHEMA} are allowed.`,
        "count",
        "Remove or merge patterns."
      );
    }
  }

  /**
   * Validate reducer config
   */
  private validateReducerConfig(config: ReducerConfig, schemaDefinition: SchemaDefinition): void {
    if (!config.merge_policies || typeof config.merge_policies !== "object") {
      throw new Error("Reducer config must have merge_policies object");
    }

    const validStrategies = [
      "last_write",
      "highest_priority",
      "most_specific",
      "merge_array",
      "merge_array_by_key",
    ];
    const validTieBreakers = ["observed_at", "source_priority"];

    for (const [fieldName, policy] of Object.entries(config.merge_policies)) {
      if (!schemaDefinition.fields[fieldName]) {
        throw new Error(`Merge policy references unknown field: ${fieldName}`);
      }

      if (!validStrategies.includes(policy.strategy)) {
        throw new Error(`Invalid merge strategy for ${fieldName}: ${policy.strategy}`);
      }

      if (policy.tie_breaker && !validTieBreakers.includes(policy.tie_breaker)) {
        throw new Error(`Invalid tie breaker for ${fieldName}: ${policy.tie_breaker}`);
      }

      if (policy.strategy === "merge_array_by_key" && !policy.key_field) {
        throw new Error(
          `Merge policy for ${fieldName} uses merge_array_by_key but does not declare key_field`
        );
      }
    }

    if (config.observation_source_priority !== undefined) {
      if (!Array.isArray(config.observation_source_priority)) {
        throw new Error(
          "observation_source_priority must be an array of observation_source values"
        );
      }
      const seen = new Set<string>();
      for (const value of config.observation_source_priority) {
        if (!OBSERVATION_SOURCE_RANK_VALUES.includes(value)) {
          throw new Error(`Invalid observation_source in observation_source_priority: ${value}`);
        }
        if (seen.has(value)) {
          throw new Error(`Duplicate observation_source in observation_source_priority: ${value}`);
        }
        seen.add(value);
      }
    }
  }

  /**
   * Update icon metadata for a schema
   */
  async updateIconMetadata(
    entityType: string,
    iconMetadata: IconMetadata,
    userId?: string
  ): Promise<void> {
    // Find the active schema for this entity type
    const schema = await this.loadActiveSchema(entityType, userId);

    if (!schema) {
      console.warn(
        `[SCHEMA_REGISTRY] No active schema found for ${entityType}, cannot update icon`
      );
      return;
    }

    // Update metadata with icon
    const updatedMetadata = {
      ...(schema.metadata || {}),
      icon: iconMetadata,
    };

    const { error } = await db
      .from("schema_registry")
      .update({ metadata: updatedMetadata })
      .eq("id", schema.id);

    if (error) {
      console.error(`[SCHEMA_REGISTRY] Failed to update icon metadata for ${entityType}:`, error);
    }
  }

  /**
   * Merge partial metadata fields into the active schema row for an entity type.
   * Preserves existing metadata keys that are not in the patch.
   */
  async updateMetadata(
    entityType: string,
    patch: Partial<SchemaMetadata>,
    userId?: string
  ): Promise<void> {
    const schema = await this.loadActiveSchema(entityType, userId);
    if (!schema) {
      throw new Error(
        `No active schema found for entity type "${entityType}"; cannot update metadata.`
      );
    }

    const updatedMetadata: SchemaMetadata = {
      ...(schema.metadata || {}),
      ...patch,
    };

    const { error } = await db
      .from("schema_registry")
      .update({ metadata: updatedMetadata })
      .eq("id", schema.id);

    if (error) {
      throw new Error(`Failed to update metadata for ${entityType}: ${error.message}`);
    }
  }

  /**
   * Generate icon for a schema asynchronously (non-blocking)
   */
  private async generateIconAsync(entityType: string, metadata?: SchemaMetadata): Promise<void> {
    // Only generate if icon doesn't already exist
    if (metadata?.icon) {
      return;
    }

    try {
      // Import icon service dynamically to avoid circular dependencies
      const { generateIconForEntityType } = await import("./schema_icon_service.js");

      // Generate icon
      const iconMetadata = await generateIconForEntityType(entityType, metadata);

      // Update schema with icon
      await this.updateIconMetadata(entityType, iconMetadata);
    } catch (error) {
      // Don't fail schema registration if icon generation fails
      console.warn(`[SCHEMA_REGISTRY] Failed to generate icon for ${entityType}:`, error);
    }
  }

  /**
   * Export schema snapshots asynchronously (non-blocking)
   * Automatically exports snapshots after schema changes without blocking operations
   */
  private exportSnapshotsAsync(): void {
    // Only export if we're in a Node.js environment (not browser)
    if (typeof process === "undefined" || !runtimeEnv()) {
      return;
    }

    // Embedded hosts do not run the repository's snapshot export script.
    if (isEmbeddedMode()) return;

    // Skip export in test environments to avoid side effects
    if (runtimeEnv().NODE_ENV === "test" || runtimeEnv().VITEST) {
      return;
    }

    // Run export script asynchronously (fire-and-forget)
    const scriptPath = join(__dirname, "../../scripts/export_schema_snapshots.ts");
    const child = spawn("tsx", [scriptPath], {
      stdio: "ignore", // Suppress output to avoid cluttering logs
      detached: true,
      env: { ...runtimeEnv(), NODE_ENV: runtimeEnv().NODE_ENV || "development" },
      // tsx resolves to tsx.cmd on Windows; .cmd needs shell mode
      // (CVE-2024-27980) or spawn throws EINVAL.
      ...WIN_SHELL,
    });

    // Don't wait for completion - let it run in background
    child.unref();

    // Handle errors silently (don't fail schema operations if export fails)
    child.on("error", (error) => {
      // Silently ignore export errors - schema operations should not fail
      // if snapshot export fails (e.g., in CI/CD or restricted environments)
      if (runtimeEnv().NODE_ENV === "development") {
        console.warn(`[Schema Registry] Failed to export snapshots: ${error.message}`);
      }
    });
  }
}

export const schemaRegistry = new SchemaRegistryService();
