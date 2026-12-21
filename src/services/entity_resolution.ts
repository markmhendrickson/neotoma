/**
 * Entity Resolution Service (FU-101)
 *
 * Deterministic entity ID generation and canonical name normalization.
 */

import { createHash } from "node:crypto";
import { db } from "../db.js";
import { logger } from "../utils/logger.js";
import { isSandboxMode } from "./sandbox_mode.js";
import {
  schemaRegistry,
  type CanonicalNameRule,
  type SchemaDefinition,
} from "./schema_registry.js";
import { runtimeEnv } from "../config_embedded.js";

/**
 * Values that must not be used as an entity's canonical_name. These are
 * generic enum/status/category tokens that would silently collapse unrelated
 * entities (e.g. every receipt priced in EUR becoming the same entity).
 *
 * Keep this list small and schema-agnostic: it catches common mistakes but
 * does not encode per-type knowledge. The full fix is schema-declared
 * canonical_name_fields.
 */
const REJECTED_CANONICAL_VALUES = new Set([
  // ISO 4217 currency codes (small high-risk subset)
  "usd",
  "eur",
  "gbp",
  "jpy",
  "cny",
  "inr",
  "cad",
  "aud",
  "chf",
  "mxn",
  "brl",
  "zar",
  "nzd",
  "sek",
  "nok",
  "dkk",
  "krw",
  "sgd",
  "hkd",
  "twd",
  // Common status/category tokens
  "unknown",
  "null",
  "none",
  "n/a",
  "na",
  "tbd",
  "undefined",
  "other",
  "misc",
  "active",
  "inactive",
  "pending",
  "complete",
  "completed",
  "cancelled",
  "draft",
  "approved",
  "rejected",
  "open",
  "closed",
  "true",
  "false",
  "yes",
  "no",
]);

/**
 * Thrown when {@link deriveCanonicalNameFromFields} cannot land on a safe
 * canonical_name for the provided entity. Surfaced per-observation by the
 * structured-store pipeline so callers can fix their payload instead of
 * silently merging into another entity.
 */
export class CanonicalNameUnresolvedError extends Error {
  public readonly code = "ERR_CANONICAL_NAME_UNRESOLVED" as const;
  public readonly entityType: string;
  public readonly seenFields: string[];
  public readonly attemptedValue: string | null;
  public readonly hint?: string;

  constructor(params: {
    entityType: string;
    seenFields: string[];
    attemptedValue: string | null;
    hint?: string;
    message?: string;
  }) {
    const preview = params.attemptedValue
      ? ` (derivation landed on "${params.attemptedValue}", a rejected token)`
      : "";
    const seen = params.seenFields.length
      ? ` Seen fields: ${params.seenFields.join(", ")}.`
      : " No usable name/identifier fields were provided.";
    super(
      params.message ??
        `Cannot derive canonical_name for "${params.entityType}"${preview}. ` +
          `Declare \`canonical_name_fields\` on the ${params.entityType} schema ` +
          `to make this deterministic, or supply one of: canonical_name, name, ` +
          `full_name, title, email, url. See ` +
          `docs/foundation/schema_agnostic_design_rules.md.${seen}`
    );
    this.name = "CanonicalNameUnresolvedError";
    this.entityType = params.entityType;
    this.seenFields = params.seenFields;
    this.attemptedValue = params.attemptedValue;
    this.hint = params.hint;
  }
}

/**
 * Step in the resolver trace. Exposed per-observation in the structured-store
 * response so callers can see exactly which rule produced the canonical_name
 * and whether the entity was created or matched.
 *
 * Format: `<rule>:<detail>` — keeps the trace human-readable and stable for
 * tooling without committing us to a structured per-branch schema.
 */
export type ResolverPathStep = string;

/**
 * Structured classification of how an entity's identity was resolved. Written
 * alongside the freeform {@link ResolverPathStep}[] so dashboards can count
 * identity quality without parsing strings.
 *
 * - `schema_rule` — a schema-declared `canonical_name_fields` rule matched
 *   (legacy composite or new ordered single/composite rule).
 * - `heuristic_name` — fell back to an explicit name-like field
 *   (canonical_name, name, full_name, title, email, url) or a stable id field
 *   (message_id, turn_key, thread_id, etc.).
 * - `heuristic_fallback` — derivation picked the first non-metadata string
 *   field. This is the signal that identity quality is low and the schema
 *   needs a `canonical_name_fields` declaration.
 * - `target_id` — caller supplied an explicit target entity_id (extend mode).
 * - `schema_lookup` — reserved for the deferred R3 pre-hash identifier
 *   lookup; not emitted today.
 */
export type IdentityBasis =
  | "schema_rule"
  | "schema_lookup"
  | "heuristic_name"
  | "heuristic_fallback"
  | "target_id";

/**
 * Non-fatal resolver warning. Emitted when `name_collision_policy: "warn"`
 * lands on an existing entity via a heuristic path. Surfaced per-observation
 * via {@link ResolverTrace.warnings} and (R3) the structured-store response
 * `warnings[]` array so dashboards and agents can audit identity quality
 * without parsing freeform strings.
 *
 * Keep this shape PII-free: never embed canonical_name content,
 * message bodies, or extracted field values here.
 */
export interface ResolverWarning {
  /** Stable machine code. */
  code: "HEURISTIC_MERGE";
  /** Schema policy that produced the warning. */
  policy: "warn";
  /** entity_type the warning applies to. */
  entityType: string;
  /** IdentityBasis that produced the match (never `schema_rule`). */
  identityBasis: IdentityBasis;
  /** identity_rule label — e.g. `name_key:title`, `id_key:turn_key`. */
  identityRule: string;
}

/**
 * A pre-existing entity surfaced as a possible duplicate of the entity being
 * resolved. Emitted by the single-token prefix-match pass: when a single-token
 * input (e.g. a contact stored as just "Simon") is a strict prefix of an
 * existing same-type multi-token canonical name (e.g. "Simon Bergeron"), the
 * resolver still mints the new single-token entity (no auto-merge) but attaches
 * the existing entity here for operator/agent review.
 *
 * Keep this shape PII-free in any observable surface: it carries the entity_id
 * (a content hash, not PII) and the candidate's canonical_name. The
 * canonical_name is included because, like {@link DuplicateCandidatePair} from
 * the post-hoc detector, the surfacing is review-facing and the name is the
 * signal the reviewer needs. Callers that forward this to logs/metrics MUST
 * drop or redact `candidateCanonicalName` per docs/subsystems/privacy.md.
 */
export interface ResolverDuplicateCandidate {
  /** Stable machine code for the surfacing reason. */
  code: "PREFIX_DUPLICATE_CANDIDATE";
  /** entity_type the candidate shares with the resolving entity. */
  entityType: string;
  /** Deterministic id of the existing candidate entity. */
  candidateEntityId: string;
  /** canonical_name of the existing candidate entity (review-facing). */
  candidateCanonicalName: string;
  /**
   * True when the result set was capped at {@link MAX_PREFIX_DUPLICATE_CANDIDATES}
   * and more matches existed. Lets consumers distinguish "exactly N matches"
   * from "N+ matches". Present on all items in a truncated set; absent otherwise.
   */
  truncated?: boolean;
  /**
   * Total number of candidates found before the cap was applied. Only present
   * when {@link truncated} is true.
   */
  matched_count?: number;
}

/**
 * Full trace for a single entity resolution. Populated by
 * {@link resolveEntityWithTrace} and surfaced per-observation.
 */
export interface ResolverTrace {
  entityType: string;
  canonicalName: string;
  /** Rule path (schema / name_key / id_key / heuristic / target_id). */
  path: ResolverPathStep[];
  /**
   * Structured identity classification. See {@link IdentityBasis}.
   */
  identityBasis: IdentityBasis;
  /**
   * Human-readable label for the rule that won — e.g. `email`,
   * `composite:full_name+employer`, `message_id`, or `first_string_field`.
   * Empty when `identityBasis === "target_id"`.
   */
  identityRule: string;
  /** Whether the resolution landed on an existing row or created a new one. */
  action: "created" | "matched_existing" | "would_create" | "would_match_existing" | "extended";
  /**
   * Non-fatal warnings emitted during resolution. Populated when a schema
   * with `name_collision_policy: "warn"` lands on an existing entity via a
   * heuristic path. Empty/undefined otherwise. See {@link ResolverWarning}.
   */
  warnings?: ResolverWarning[];
  /**
   * Existing entities surfaced as possible duplicates of the entity being
   * resolved. Populated by the single-token prefix-match pass (see
   * {@link ResolverDuplicateCandidate}). Empty/undefined when no candidates
   * were found or the input was not a single token. Deterministically ordered
   * by `candidateEntityId` ascending. Never causes an auto-merge.
   */
  duplicateCandidates?: ResolverDuplicateCandidate[];
}

/**
 * Result of the internal derivation step — canonical name plus a trace of the
 * rule path that produced it. Exposed for callers that need the path
 * (structured-store response, plan mode). Callers that just want the string
 * can use {@link deriveCanonicalNameFromFields}.
 */
export interface CanonicalNameDerivation {
  canonicalName: string;
  path: ResolverPathStep[];
  identityBasis: IdentityBasis;
  identityRule: string;
}

function isRejectedCanonicalValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  if (REJECTED_CANONICAL_VALUES.has(normalized)) return true;
  return false;
}

export interface Entity {
  id: string;
  entity_type: string;
  canonical_name: string;
  created_at: string;
}

/**
 * Generate deterministic entity ID from entity type and name.
 * Validators: {@link isNeotomaEntityId} in `shared/neotoma_entity_id.ts`.
 */
export function generateEntityId(
  entityType: string,
  canonicalName: string,
  tenantSalt?: string
): string {
  const normalized = normalizeEntityValue(entityType, canonicalName);
  // Without a tenant salt the id is global (legacy single-tenant behavior —
  // preserved for prod so existing entity ids never change). With a salt the id
  // is namespaced per tenant so two tenants can hold same-named entities as
  // distinct rows. See entityIdTenantSalt for when the salt is applied.
  const basis = tenantSalt
    ? `tenant:${tenantSalt}:${entityType}:${normalized}`
    : `${entityType}:${normalized}`;
  const hash = createHash("sha256").update(basis).digest("hex");

  return `ent_${hash.substring(0, 24)}`;
}

/**
 * Resolve the tenant salt for deterministic entity ids.
 *
 * Entity ids are otherwise a global hash of (entity_type, canonical_name), and
 * `entities.id` is a global PRIMARY KEY — so two tenants writing the same-named
 * entity collide on one row. That is fine for a single-tenant install but broken
 * for a multi-tenant deployment like the public sandbox: every visitor after the
 * first `matched_existing` against the prior visitor's entity and seeds nothing.
 *
 * Returns the userId to fold into the id hash when tenant-scoped ids are enabled
 * — in sandbox mode (any `NEOTOMA_SANDBOX_MODE` truthy value, via the canonical
 * {@link isSandboxMode} helper) or via the explicit `NEOTOMA_TENANT_SCOPED_ENTITY_IDS`
 * override — otherwise `undefined`, which preserves the legacy global id (prod
 * default; no migration, no id churn).
 *
 * Both gates accept `1` / `true` / `yes` (case-insensitive). Delegating to
 * `isSandboxMode()` is deliberate: a deployment that sets `NEOTOMA_SANDBOX_MODE=true`
 * mounts the sandbox session routes, so the id fix must turn on with them — a
 * strict `=== "1"` check here would silently re-introduce cross-tenant collisions.
 */
export function entityIdTenantSalt(userId?: string | null): string | undefined {
  if (!userId) return undefined;
  const override = (runtimeEnv().NEOTOMA_TENANT_SCOPED_ENTITY_IDS ?? "")
    .toString()
    .trim()
    .toLowerCase();
  const overrideOn = override === "1" || override === "true" || override === "yes";
  const enabled = overrideOn || isSandboxMode();
  return enabled ? userId : undefined;
}

/**
 * A person or contact value that is a URL, with or without type prefixes. Its
 * path segments are locators, so ones such as `/Dr/` are not honorifics.
 */
const URL_NAME = /^(?:\s*(?:person|contact)\s*:)*\s*https?:\/\//i;

/**
 * Normalize entity value for consistent resolution (entity ID hashing).
 *
 * More aggressive normalization reduces duplicate entities caused by slight
 * name variations across sessions (e.g. "Acme Corp" vs "acme corp." vs
 * "ACME Corp, Inc.").
 */
export function normalizeEntityValue(entityType: string, raw: string): string {
  let normalized = raw.trim().toLowerCase();

  // Email addresses: keep local-part and domain intact for hashing and identifier
  // search (hyphens and dots in the local part must not become spaces).
  if (/\S+@\S+/.test(normalized)) {
    return normalized;
  }

  // ID-derived canonical names (e.g. "id:turn_key:cursor:chat:turn-7") use
  // colons and underscores structurally — skip punctuation stripping for these.
  const isIdDerived = normalized.startsWith("id:") || /^\w+:/.test(normalized);

  if (entityType === "company" || entityType === "organization") {
    normalized = normalized
      .replace(
        // `sa` / `ag` deliberately excluded: as bare (unpunctuated) 2-letter
        // tokens they collide with real company-name endings across locales
        // (Spanish "Banco SA" vs German "Banco AG" are different companies,
        // not suffix variants of one), and this exact-match path isn't gated
        // by the fuzzy-match threshold — an incorrect strip here is an
        // ungated false merge, not just a missed collapse. See
        // company_entity_resolution_leads.test.ts.
        /\s+(inc|llc|ltd|corp|corporation|co|company|limited|plc|gmbh|pty|pvt)\.?$/i,
        ""
      )
      .trim();
  }

  if ((entityType === "person" || entityType === "contact") && !URL_NAME.test(normalized)) {
    normalized = normalized.replace(/\b(mr|mrs|ms|dr|prof|sir|jr|sr|ii|iii|iv)\.?\b/gi, "").trim();
  }

  if (!isIdDerived) {
    normalized = normalized.replace(/[-.,;:!?'"()[\]{}_/\\]+/g, " ");
  }

  normalized = normalized.replace(/\s+/g, " ").trim();

  return normalized;
}

/**
 * Human-readable canonical name for persistence. Applies the same structural
 * rules as {@link normalizeEntityValue} (suffixes, honorifics, punctuation,
 * whitespace) but preserves letter casing. {@link generateEntityId} still
 * hashes {@link normalizeEntityValue} of this string, so IDs stay stable and
 * case-insensitive.
 */
export function formatCanonicalNameForStorage(entityType: string, raw: string): string {
  let s = raw.trim();
  const probe = s.toLowerCase();
  const isIdDerived = probe.startsWith("id:") || /^\w+:/.test(probe);

  if (/\S+@\S+/.test(probe)) {
    return raw.trim().toLowerCase();
  }

  if (entityType === "company" || entityType === "organization") {
    // Keep in sync with normalizeEntityValue above — see the comment there
    // for why `sa` / `ag` are deliberately excluded from this list.
    s = s
      .replace(/\s+(inc|llc|ltd|corp|corporation|co|company|limited|plc|gmbh|pty|pvt)\.?$/i, "")
      .trim();
  }

  if ((entityType === "person" || entityType === "contact") && !URL_NAME.test(s)) {
    s = s.replace(/\b(mr|mrs|ms|dr|prof|sir|jr|sr|ii|iii|iv)\.?\b/gi, "").trim();
  }

  if (!isIdDerived) {
    s = s.replace(/[-.,;:!?'"()[\]{}_/\\]+/g, " ");
  }

  s = s.replace(/\s+/g, " ").trim();

  return s;
}

/**
 * Is this a legacy single-composite `canonical_name_fields` declaration?
 *
 * An array purely of strings is treated as the original "all-or-nothing"
 * composite (every field must be present) for backward compatibility. An
 * array containing any `{ composite: [...] }` entry opts into the ordered
 * rules shape.
 */
function isLegacyCompositeDeclaration(rules: CanonicalNameRule[]): rules is string[] {
  return rules.every((r) => typeof r === "string");
}

function compositeFieldsForLabel(fields: string[]): string {
  return `composite:${fields.join("+")}`;
}

/**
 * Try to derive a canonical_name from a single composite rule. Returns null
 * when any field is missing or empty.
 */
function tryComposite(
  entityType: string,
  fields: Record<string, unknown>,
  compositeFields: string[],
  schema?: Pick<SchemaDefinition, "date_only_identity_digest"> | null
): string | null {
  const parts: string[] = [];
  for (const key of compositeFields) {
    const value = fields[key];
    if (value == null || String(value).trim() === "") return null;
    parts.push(String(value).trim());
  }
  if (parts.length === 0) return null;
  const lastField = compositeFields[compositeFields.length - 1];
  const lastValue = fields[lastField];
  // An opted-in date-only field identifies a day, not one item. The declared
  // content field supplies the missing distinction without exposing body text.
  if (
    lastField === schema?.date_only_identity_digest?.date_field &&
    typeof lastValue === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(lastValue.trim()) &&
    schema.date_only_identity_digest
  ) {
    const content = fields[schema.date_only_identity_digest.content_field];
    if (typeof content !== "string" || content.trim().length === 0) {
      throw new CanonicalNameUnresolvedError({
        entityType,
        seenFields: Object.keys(fields),
        attemptedValue: null,
        message: `Cannot derive canonical_name for "${entityType}": date-only ${schema.date_only_identity_digest.date_field} has no non-empty ${schema.date_only_identity_digest.content_field}.`,
        hint: `A date-only ${schema.date_only_identity_digest.date_field} requires a non-empty ${schema.date_only_identity_digest.content_field}. Supply that field or a full timestamp; for an update without it, use target_id.`,
      });
    }
    parts.push(createHash("sha256").update(content, "utf8").digest("hex"));
  }
  return formatCanonicalNameForStorage(entityType, `${entityType}:${parts.join("|")}`);
}

function deriveCanonicalNameFromSchemaRules(
  entityType: string,
  fields: Record<string, unknown>,
  schema?:
    | (Pick<SchemaDefinition, "canonical_name_fields"> &
        Partial<Pick<SchemaDefinition, "date_only_identity_digest">>)
    | null
): CanonicalNameDerivation | null {
  const rules = schema?.canonical_name_fields;
  if (!rules || rules.length === 0) return null;
  if (isLegacyCompositeDeclaration(rules)) {
    // Legacy single-composite semantics: all fields required.
    const canonical = tryComposite(entityType, fields, rules, schema);
    if (canonical !== null) {
      const ruleLabel = compositeFieldsForLabel(rules);
      return {
        canonicalName: canonical,
        path: [`schema:canonical_name_fields:${rules.join(",")}`],
        identityBasis: "schema_rule",
        identityRule: ruleLabel,
      };
    }
    return null;
  }
  // Ordered precedence: first rule whose fields are all present wins.
  for (const rule of rules) {
    if (typeof rule === "string") {
      const v = fields[rule];
      if (v == null || String(v).trim() === "") continue;
      const canonical = formatCanonicalNameForStorage(
        entityType,
        `${entityType}:${String(v).trim()}`
      );
      return {
        canonicalName: canonical,
        path: [`schema:canonical_name_fields:${rule}`],
        identityBasis: "schema_rule",
        identityRule: rule,
      };
    }
    const canonical = tryComposite(entityType, fields, rule.composite, schema);
    if (canonical !== null) {
      const ruleLabel = compositeFieldsForLabel(rule.composite);
      return {
        canonicalName: canonical,
        path: [`schema:canonical_name_fields:${ruleLabel}`],
        identityBasis: "schema_rule",
        identityRule: ruleLabel,
      };
    }
  }
  return null;
}

/**
 * Derive a canonical_name for an entity from its fields.
 *
 * Precedence:
 * 1. Schema-declared `canonical_name_fields` — either legacy single-composite
 *    (flat `string[]`, every field required) or ordered rules
 *    (`Array<string | { composite: string[] }>`, first rule whose fields are
 *    all present wins).
 * 2. Explicit name-like fields (canonical_name, name, full_name, title, email, url).
 * 3. Stable IDs (message_id, turn_key, thread_id, external_id, etc.).
 * 4. First non-metadata string field (warns when falling back to this, and
 *    rejects common enum/status/currency tokens that would collapse unrelated
 *    entities).
 *
 * Pass the active schema via `schema` when available to use (1). Callers that
 * don't have schema context still get safe fallbacks.
 */
export function deriveCanonicalNameFromFieldsWithTrace(
  entityType: string,
  fields: Record<string, unknown>,
  schema?:
    | (Pick<SchemaDefinition, "canonical_name_fields" | "canonical_name_strict"> &
        Partial<Pick<SchemaDefinition, "date_only_identity_digest">>)
    | null
): CanonicalNameDerivation {
  const schemaDerivation = deriveCanonicalNameFromSchemaRules(entityType, fields, schema);
  if (schemaDerivation) return schemaDerivation;

  // Schema-authoritative identity: when the schema declares canonical_name_fields
  // AND opts into strict identity, refuse the mutable heuristic fallbacks below.
  // A write that misses every declared rule fails loudly instead of minting a
  // divergent heuristic-keyed entity (e.g. a title-keyed issue that never
  // coalesces with its (github_number, repo) twin — #1761).
  if (
    schema?.canonical_name_strict &&
    Array.isArray(schema.canonical_name_fields) &&
    schema.canonical_name_fields.length > 0
  ) {
    throw new CanonicalNameUnresolvedError({
      entityType,
      seenFields: Object.keys(fields),
      attemptedValue: null,
    });
  }

  const preferredNameKeys = [
    "canonical_name",
    "name",
    "full_name",
    "title",
    "email",
    "url",
  ] as const;

  // 2) Prefer explicit name-like fields
  let nameField: unknown = null;
  let matchedPath: ResolverPathStep | null = null;
  let matchedBasis: IdentityBasis | null = null;
  let matchedRule = "";
  for (const key of preferredNameKeys) {
    const v = fields[key as string];
    if (v != null && typeof v === "string" && v.trim() !== "") {
      nameField = v;
      matchedPath = `name_key:${key}`;
      matchedBasis = "heuristic_name";
      matchedRule = `name_key:${key}`;
      break;
    }
  }

  // 3) Prefer stable IDs over arbitrary string fields
  if (nameField == null) {
    const idFields = [
      "message_id",
      "turn_key",
      "thread_id",
      "external_id",
      "source_id",
      "id",
      "uuid",
      "company_id",
      "person_id",
      "contact_id",
    ] as const;

    for (const idKey of idFields) {
      const idValue = fields[idKey as string];
      if (idValue != null && String(idValue).trim() !== "") {
        nameField = `id:${idKey}:${String(idValue)}`;
        matchedPath = `id_key:${idKey}`;
        matchedBasis = "heuristic_name";
        matchedRule = `id_key:${idKey}`;
        break;
      }
    }
  }

  // 4) Last resort: pick a deterministic "first" string field that is not clearly metadata.
  if (nameField == null) {
    const rejectPatterns = [
      /^\d{4}-\d{2}-\d{2}/, // ISO date
      /^\d+\.\d+$/, // schema_version e.g. "1.0"
      /^\d+$/, // pure numeric
    ];
    const rejectKeys = new Set([
      "contact_type",
      "entity_type",
      "type",
      "status",
      "created_at",
      "updated_at",
      "created_date",
      "updated_date",
      "schema_version",
      "import_date",
      "import_source_file",
      "source",
      // Provenance/origin labels — like `source`, these describe where the
      // entity came from rather than what it is. Accepting them as canonical
      // names causes unrelated entities to merge under a shared provenance
      // label (e.g. every auto-merged entity named after "stale cache" or
      // "gmail import"). `source` was already rejected; add siblings.
      "source_name",
      "data_source",
      "origin",
      "currency",
      "currency_code",
      "category",
    ]);

    const sortedKeys = Object.keys(fields).sort();
    for (const key of sortedKeys) {
      if (rejectKeys.has(key)) continue;
      const v = fields[key];
      if (typeof v !== "string") continue;
      const s = v.trim();
      if (s === "") continue;
      if (rejectPatterns.some((re) => re.test(s))) continue;
      // Guard: reject generic enum/currency/status tokens that would collapse
      // unrelated entities (e.g. many receipts all priced in "EUR").
      if (isRejectedCanonicalValue(s)) continue;
      nameField = s;
      matchedPath = `heuristic:${key}`;
      matchedBasis = "heuristic_fallback";
      matchedRule = `first_string_field:${key}`;
      logger.warn(
        `[ENTITY_RESOLUTION] Falling back to heuristic canonical_name for ${entityType} ` +
          `using field "${key}"; declare canonical_name_fields on the schema to make this deterministic. ` +
          `See docs/foundation/schema_agnostic_design_rules.md.`
      );
      break;
    }
  }

  // Refuse to hash when derivation failed outright, or when the matched value
  // itself is a rejected token (e.g. caller passed `name: "unknown"` or
  // `email: "none"`). A schema-matched composite (rule 1) already returned
  // above, so reaching here means no schema key was declared for this type.
  if (nameField == null || String(nameField).trim() === "") {
    throw new CanonicalNameUnresolvedError({
      entityType,
      seenFields: Object.keys(fields),
      attemptedValue: null,
    });
  }

  const resolvedRaw = String(nameField);
  if (isRejectedCanonicalValue(resolvedRaw)) {
    throw new CanonicalNameUnresolvedError({
      entityType,
      seenFields: Object.keys(fields),
      attemptedValue: resolvedRaw,
    });
  }

  // When the caller supplied an explicit `canonical_name` field, use it
  // verbatim — do not apply the heuristic normalizer that strips hyphens.
  // Any other path still goes through formatCanonicalNameForStorage.
  const canonicalName =
    matchedRule === "name_key:canonical_name"
      ? resolvedRaw.trim()
      : formatCanonicalNameForStorage(entityType, resolvedRaw);

  return {
    canonicalName,
    path: matchedPath ? [matchedPath] : ["unknown"],
    identityBasis: matchedBasis ?? "heuristic_fallback",
    identityRule: matchedRule || "unknown",
  };
}

/**
 * Backward-compatible wrapper returning just the canonical_name string.
 *
 * Throws {@link CanonicalNameUnresolvedError} when derivation fails or lands
 * on a rejected token without a schema rule-1 match.
 */
export function deriveCanonicalNameFromFields(
  entityType: string,
  fields: Record<string, unknown>,
  schema?: Pick<SchemaDefinition, "canonical_name_fields"> | null
): string {
  return deriveCanonicalNameFromFieldsWithTrace(entityType, fields, schema).canonicalName;
}

/**
 * Maximum number of same-first-token candidates the prefix-match pass will
 * surface. When more existing entities share the single-token first token than
 * this, every match is still surfaced (capped) rather than forcing a single
 * "winner" — this is the pathological-false-positive guard. Deterministic:
 * candidates are ordered by entity_id ascending before slicing.
 */
const MAX_PREFIX_DUPLICATE_CANDIDATES = 25;

/**
 * Split a normalized canonical value into its token sequence. Uses the same
 * normalization as entity-id hashing so token boundaries match how identity is
 * computed (punctuation collapsed to spaces, lowercased, trimmed).
 */
function tokenizeForPrefixMatch(entityType: string, raw: string): string[] {
  // normalizeEntityValue is idempotent on already-stored canonical_name values:
  // formatCanonicalNameForStorage (which produces what is persisted) applies the
  // same structural rules, so tokenizing a stored value yields the same tokens
  // as tokenizing the original input. See §15.1 of entity_resolution.md.
  const normalized = normalizeEntityValue(entityType, raw);
  if (normalized === "") return [];
  return normalized.split(" ").filter((t) => t !== "");
}

/**
 * Single-token prefix-match pass.
 *
 * Runs only when the resolving input is a single token (multi-token inputs are
 * unaffected). Finds existing same-`entityType` entities whose canonical_name
 * token sequence (a) has more than one token and (b) begins with the exact
 * single-token input as its first token. These existing entities are surfaced
 * as duplicate candidates so the caller can review them instead of silently
 * accumulating duplicates (e.g. "Simon" alongside "Simon Bergeron").
 *
 * Doctrine preserved (this is the State Layer):
 * - Read-only: never mutates or merges; only surfaces candidates.
 * - Deterministic: candidates ordered by entity_id ascending, no wall-clock,
 *   no randomness.
 * - False-positive guard: when many entities share the first token, all are
 *   surfaced (capped at {@link MAX_PREFIX_DUPLICATE_CANDIDATES}) rather than
 *   forcing a single match.
 *
 * @param resolvingEntityId - id of the entity currently being resolved, so it
 *   is never surfaced as its own duplicate candidate.
 */
async function findSingleTokenPrefixCandidates(params: {
  entityType: string;
  canonicalName: string;
  resolvingEntityId: string;
  userId?: string;
}): Promise<ResolverDuplicateCandidate[]> {
  const { entityType, canonicalName, resolvingEntityId, userId } = params;

  const inputTokens = tokenizeForPrefixMatch(entityType, canonicalName);
  // Gate strictly on single-token inputs. Multi-token inputs are unaffected.
  if (inputTokens.length !== 1) return [];
  const firstToken = inputTokens[0];

  // MAX_CANDIDATES_PER_TYPE mirrors the limit used by duplicate_detection.ts
  // (src/services/duplicate_detection.ts:48) so the two passes share the same
  // upper bound on the number of candidates pulled into memory.
  const MAX_CANDIDATES_PER_TYPE = 2000;

  let query = db
    .from("entities")
    .select("id, canonical_name, entity_type, user_id, merged_to_entity_id")
    .eq("entity_type", entityType)
    // Server-side prefix filter: only fetch rows whose canonical_name begins
    // with "<firstToken> " (space after ensures we match "Simon Bergeron" but
    // not "Simone Bergeron"). ilike is case-insensitive, matching how
    // normalizeEntityValue lowercases names before hashing.
    .ilike("canonical_name", `${firstToken} %`)
    // Skip merged-away rows at the DB layer (mirrors duplicate_detection.ts:99).
    .is("merged_to_entity_id", null)
    // Hard cap so a large type namespace never pulls unbounded rows into memory.
    .limit(MAX_CANDIDATES_PER_TYPE);

  // Scope to the resolving user when known so we never surface another user's
  // entities (tenant isolation). When userId is absent (legacy positional
  // callers don't reach this path), the query stays type-scoped only.
  if (userId) {
    query = query.eq("user_id", userId);
  }

  const { data, error } = await query;
  if (error) {
    logger.warn(
      `[ENTITY_RESOLUTION] prefix-match DB query failed for ${entityType}: ` +
        `${(error as { message?: string }).message ?? String(error)}`
    );
    return [];
  }
  if (!data) return [];

  const candidates: ResolverDuplicateCandidate[] = [];
  for (const row of data as Array<{
    id: string;
    canonical_name: string | null;
    merged_to_entity_id?: string | null;
  }>) {
    // Skip the entity we are resolving (defensive — it should not exist yet),
    // and skip rows already merged away.
    if (row.id === resolvingEntityId) continue;
    if (row.merged_to_entity_id) continue;
    if (!row.canonical_name) continue;

    const existingTokens = tokenizeForPrefixMatch(entityType, row.canonical_name);
    // Strict prefix: existing name must have MORE tokens and share the first
    // token. A single-token existing name with the same token would have been
    // caught by the exact-match pass and is not a "prefix" relationship.
    if (existingTokens.length < 2) continue;
    if (existingTokens[0] !== firstToken) continue;

    candidates.push({
      code: "PREFIX_DUPLICATE_CANDIDATE",
      entityType,
      candidateEntityId: row.id,
      candidateCanonicalName: row.canonical_name,
    });
  }

  // Deterministic ordering by entity_id (content hash); stable across runs.
  candidates.sort((a, b) => (a.candidateEntityId < b.candidateEntityId ? -1 : 1));

  // Truncation transparency: when the raw candidate set exceeds the cap, attach
  // metadata so callers can distinguish "exactly 25 matches" from "25+ matches".
  const matchedCount = candidates.length;
  const truncated = matchedCount > MAX_PREFIX_DUPLICATE_CANDIDATES;
  const sliced = candidates.slice(0, MAX_PREFIX_DUPLICATE_CANDIDATES);
  if (truncated) {
    for (const c of sliced) {
      c.truncated = true;
      c.matched_count = matchedCount;
    }
  }
  return sliced;
}

export interface ResolveEntityOptions {
  entityType: string;
  fields: Record<string, unknown>;
  userId?: string;
  schema?: Pick<SchemaDefinition, "canonical_name_fields"> | null;
  /**
   * When false, resolve and check existence without writing to the entities
   * table. Used by `store --plan` / `--dry-run`. Defaults to true.
   */
  commit?: boolean;
  /**
   * Explicit target entity id. When provided, derivation and existence check
   * are skipped and the trace reports `action: "extended"`. Used by
   * `store --extend`.
   */
  targetId?: string;
  /**
   * When true, resolution that lands on an existing entity without an
   * explicit `targetId` or a schema `canonical_name_fields` match is refused
   * with a {@link MergeRefusedError}. Used by `store --strict` and
   * `intent: "create_new"`.
   */
  strict?: boolean;
  /**
   * Set only when a keyed store is resuming its own unfinished write (#2144).
   * An entity row that resolution finds is then one the interrupted attempt
   * created, not a pre-existing entity this write would merge into, so the
   * strict refusal and the `reject`/`warn` collision handling are skipped for
   * it. The skip applies only while every observation on that entity belongs
   * to `resumeSourceId` (or there are none): an entity that also carries an
   * observation from another source is a real merge target and is judged as
   * usual. If that check cannot be made, the entity is judged as usual.
   *
   * The skip is a property of this one write, not of an entity row, so it also
   * requires that the row was created by this write's interrupted attempt:
   * not merged away, and created at or after the keyed source.
   */
  resumeSourceId?: string;
  /**
   * Entity ids already resolved earlier in THIS request's pass, for a resume.
   * A row claimed by an earlier payload of the same request is a collision
   * between two payloads, which the first attempt refuses, so a second payload
   * landing on it is never "this write's own entity". The caller creates one
   * fresh Set per pass and adds every successfully resolved entity id to it.
   * Internal: not part of any public schema.
   */
  resumeClaimedEntityIds?: Set<string>;
  /**
   * Entity ids an earlier payload of THIS request's dry run (`commit: false`)
   * resolved to `would_create`. The committing pass creates that row before a
   * later payload resolves, so a later payload landing on one of these ids is
   * judged exactly as if the row existed: the strict, `create_new` and
   * `name_collision_policy` reject/warn handling apply. Without this the dry
   * run passes a batch the committing pass then refuses after inserting the
   * first payload's row. Only read when `commit` is false. The caller creates
   * one fresh Set per pass and adds every `would_create` entity id to it.
   * Internal: not part of any public schema.
   */
  batchPendingEntityIds?: Set<string>;
}

export interface ResolveEntityResult {
  entityId: string;
  trace: ResolverTrace;
}

/**
 * Thrown when resolution lands on an existing entity without an explicit
 * `target_id` or a schema `canonical_name_fields` match, and the caller or
 * schema asked for that heuristic merge to be refused.
 *
 * Trigger paths, distinguished by `reason`:
 * - `"strict"` — per-call `strict: true` (used by `store --strict` and
 *   `intent: "create_new"`).
 * - `"schema_policy"` — schema-declared `name_collision_policy: "reject"`
 *   (R2). Applies to every write against that schema regardless of strict.
 * - `"identity_conflict"` — caller supplied `target_id`, but the same payload
 *   also declares schema identity fields that already belong to a different
 *   entity.
 *
 * Both paths surface through the structured-store pipeline as
 * `ERR_STORE_RESOLUTION_FAILED` / `ERR_MERGE_REFUSED` so callers get a
 * single, stable error shape.
 */
export class MergeRefusedError extends Error {
  public readonly code = "ERR_MERGE_REFUSED" as const;
  public readonly entityType: string;
  public readonly entityId: string;
  public readonly canonicalName: string;
  public readonly resolverPath: ResolverPathStep[];
  /** Discriminator describing why the merge was refused. */
  public readonly reason: "strict" | "schema_policy" | "identity_conflict";
  /** Schema policy value when `reason === "schema_policy"`. */
  public readonly policy?: "reject";
  /** Explicit extend target when `reason === "identity_conflict"`. */
  public readonly targetEntityId?: string;

  constructor(params: {
    entityType: string;
    entityId: string;
    canonicalName: string;
    resolverPath: ResolverPathStep[];
    reason?: "identity_conflict";
    targetEntityId?: string;
    /**
     * When set to `"reject"`, the refusal came from the schema's
     * `name_collision_policy` and error messaging explains that path instead
     * of the per-call `strict` path.
     */
    policy?: "reject";
  }) {
    const reason: "strict" | "schema_policy" | "identity_conflict" =
      params.reason === "identity_conflict"
        ? "identity_conflict"
        : params.policy === "reject"
          ? "schema_policy"
          : "strict";
    const message =
      reason === "identity_conflict"
        ? `Identity conflict: target_id ${params.targetEntityId ?? "(unknown)"} for ` +
          `"${params.entityType}" also declares schema identity fields that resolve ` +
          `to existing entity ${params.entityId} (canonical_name "${params.canonicalName}"). ` +
          `Write to the existing entity, merge the duplicate first, or remove the conflicting ` +
          `identity fields from the target_id update.`
        : reason === "schema_policy"
          ? `Schema policy "name_collision_policy: reject": resolution for ` +
            `"${params.entityType}" landed on existing entity ${params.entityId} ` +
            `(canonical_name "${params.canonicalName}") via a heuristic path. ` +
            `Supply a value for the schema's canonical_name_fields to match ` +
            `deterministically, or pass target_id to extend the existing entity.`
          : `Strict mode: resolution for "${params.entityType}" landed on existing ` +
            `entity ${params.entityId} (canonical_name "${params.canonicalName}") ` +
            `via a heuristic path (not a schema canonical_name_fields match or ` +
            `natural-key match via canonical_name/email/id field). ` +
            `To allow the merge, pass target_id to extend the existing entity, ` +
            `declare canonical_name_fields on the schema, supply an email or ` +
            `canonical_name field, or drop --strict / intent: "create_new".`;
    super(message);
    this.name = "MergeRefusedError";
    this.entityType = params.entityType;
    this.entityId = params.entityId;
    this.canonicalName = params.canonicalName;
    this.resolverPath = params.resolverPath;
    this.reason = reason;
    this.policy = params.policy;
    this.targetEntityId = params.targetEntityId;
  }
}

/**
 * Thrown whenever a write would land on an entity row already owned by a
 * DIFFERENT, non-null `user_id`. This is the fail-closed guard for the
 * global-entity-id collision: without a tenant salt (see
 * {@link entityIdTenantSalt}), `entity_id` is `sha256(entity_type:canonical_name)`
 * with no user component, so two users' same-canonical-name writes hash to
 * the SAME row. Before this guard, resolution silently matched the other
 * user's entity and the caller's observation landed on it — the "existing
 * entity already has user_id X, but resolution requested with user_id Y"
 * warning was logged and the write proceeded anyway.
 *
 * Deliberately conflates "row belongs to another user" with no further
 * detail in the thrown message beyond the two opaque ids — never the other
 * user's canonical_name or fields — so a refusal cannot be used to probe
 * another tenant's data.
 *
 * A row whose `user_id` is `null` or the legacy default-test UUID
 * (`00000000-0000-0000-0000-000000000000`) is treated as unowned, not as
 * owned by "no one" in a way that conflicts with everyone: the existing
 * adopt-on-first-real-write behavior in {@link resolveEntityWithTrace} is
 * preserved, and only a genuine mismatch between two real, different,
 * non-null user ids throws.
 *
 * REST maps this to `409 entity_owner_conflict`; MCP maps it to
 * `InvalidRequest` with `data.code: "entity_owner_conflict"` — see
 * `toErrorEnvelope()` and the shared `handleApiError` / MCP dispatcher wiring
 * in `src/actions.ts` / `src/server.ts`.
 */
export class EntityOwnerConflictError extends Error {
  readonly code = "entity_owner_conflict" as const;
  readonly statusCode = 409;
  readonly entityId: string;
  readonly entityType: string;

  constructor(params: { entityId: string; entityType: string }) {
    super(
      `Refusing to write entity ${params.entityId} (${params.entityType}): ` +
        `this entity is owned by a different user than the writer.`
    );
    this.name = "EntityOwnerConflictError";
    this.entityId = params.entityId;
    this.entityType = params.entityType;
  }

  toErrorEnvelope(): {
    code: string;
    message: string;
    entity_id: string;
    entity_type: string;
  } {
    return {
      code: this.code,
      message: this.message,
      entity_id: this.entityId,
      entity_type: this.entityType,
    };
  }
}

/**
 * Default test/legacy user id stamped on rows created before per-request
 * user scoping existed. Treated as "unowned" by {@link assertNoOwnerConflict}
 * and by the adopt-on-write logic in {@link resolveEntityWithTrace}, exactly
 * like `null` — a real, distinct `user_id` is required before a row counts
 * as owned for the purpose of refusing a cross-owner write.
 */
export const LEGACY_UNOWNED_USER_ID = "00000000-0000-0000-0000-000000000000";

/**
 * Fail-closed ownership guard shared by every write entrance that can land
 * an observation on an existing entity row: {@link resolveEntityWithTrace}
 * itself (the `target_id` extend path and the heuristic/schema match path),
 * and the two ultimate observation-insert choke points
 * (`createObservation` in `observation_storage.ts`, `createCorrection` in
 * `correction.ts`) so a caller that supplies an `entity_id`/`target_id`
 * directly — bypassing resolution entirely — is checked too.
 *
 * `existingOwnerUserId` is the row's current `user_id` as read from the
 * `entities` table (or `null`/undefined when the row does not exist yet, in
 * which case there is nothing to conflict with). Throws
 * {@link EntityOwnerConflictError} when it is a real user id and differs
 * from `writerUserId`. A `null` or {@link LEGACY_UNOWNED_USER_ID} existing
 * owner never conflicts — those rows are adoptable by the first real writer,
 * matching pre-existing behavior.
 */
export function assertNoOwnerConflict(params: {
  entityId: string;
  entityType: string;
  existingOwnerUserId: string | null | undefined;
  writerUserId: string | null | undefined;
}): void {
  const { entityId, entityType, existingOwnerUserId, writerUserId } = params;
  if (!existingOwnerUserId) return; // unowned row — nothing to conflict with
  if (existingOwnerUserId === LEGACY_UNOWNED_USER_ID) return; // legacy default — adoptable
  if (!writerUserId) return; // no user_id on write context — pre-auth/local caller, unchanged
  if (existingOwnerUserId === writerUserId) return; // same owner — normal merge path
  throw new EntityOwnerConflictError({ entityId, entityType });
}

/**
 * True when `entityId` has at least one observation that does not belong to
 * `sourceId`. Fails closed: a read error counts as "yes", so a resume never
 * skips the identity refusals on evidence it could not read.
 */
async function entityHasObservationFromOtherSource(
  entityId: string,
  sourceId: string
): Promise<boolean> {
  const { data, error } = await db
    .from("observations")
    .select("id")
    .eq("entity_id", entityId)
    .or(`source_id.neq.${sourceId},source_id.is.null`)
    .limit(1);
  if (error) return true;
  return Array.isArray(data) && data.length > 0;
}

/**
 * True when the entity row `existing` was created by the interrupted write that
 * keyed source `sourceId` records (#2144). Three things must hold, and every
 * one fails closed (an unreadable or unparsable value means "not its own"):
 *
 *   - the row is not merged away (a merged-away row has had its observations
 *     moved, so "no observation from another source" is vacuous for it);
 *   - the row was created at or after the keyed source, because the source row
 *     is stored before any entity row of that write; an older row is a
 *     pre-existing entity, however few observations it carries;
 *   - no observation on it comes from another source.
 */
async function resumeOwnsExistingEntity(
  existing: { id: string; created_at?: string | null; merged_to_entity_id?: string | null },
  sourceId: string
): Promise<boolean> {
  if (existing.merged_to_entity_id) return false;
  const entityCreated = Date.parse(existing.created_at ?? "");
  if (Number.isNaN(entityCreated)) return false;
  const { data: sourceRow, error: sourceError } = await db
    .from("sources")
    .select("created_at")
    .eq("id", sourceId)
    .maybeSingle();
  if (sourceError || !sourceRow) return false;
  const sourceCreated = Date.parse((sourceRow as { created_at?: string | null }).created_at ?? "");
  if (Number.isNaN(sourceCreated) || entityCreated < sourceCreated) return false;
  return !(await entityHasObservationFromOtherSource(existing.id, sourceId));
}

interface IdentityRefusalInput {
  path: ResolverPathStep[];
  strict?: boolean;
  schema?: ResolveEntityOptions["schema"];
}

function identityMatchKind(path: ResolverPathStep[]): {
  schemaDeterministic: boolean;
  naturalKeyMatch: boolean;
} {
  // Strict mode refuses to merge into an existing entity unless the
  // resolution came from a schema-declared canonical_name_fields rule OR a
  // deterministic "natural key" match:
  //   - schema:canonical_name_fields:* — explicit schema-driven identity
  //   - name_key:canonical_name — caller supplied an explicit canonical_name
  //   - name_key:email — email is globally unique per entity
  //   - id_key:* — stable internal/external IDs (message_id, turn_key, etc.)
  //
  // Heuristic fallbacks (name_key:name, name_key:title, heuristic:*) are
  // not deterministically unique and are refused in strict mode so callers
  // must either supply target_id or declare canonical_name_fields on the
  // schema to make the identity rule explicit.
  const schemaDeterministic = path.some((step) => step.startsWith("schema:canonical_name_fields"));
  const naturalKeyMatch =
    !schemaDeterministic &&
    path.some(
      (step) =>
        step === "name_key:canonical_name" ||
        step === "name_key:email" ||
        step.startsWith("id_key:")
    );
  return { schemaDeterministic, naturalKeyMatch };
}

function isIdentityRefusalPossible({ path, strict, schema }: IdentityRefusalInput): boolean {
  const { schemaDeterministic, naturalKeyMatch } = identityMatchKind(path);
  const collisionPolicy =
    (schema as SchemaDefinition | null | undefined)?.name_collision_policy ?? "merge";
  return (
    !schemaDeterministic &&
    ((strict && !naturalKeyMatch) || collisionPolicy === "reject" || collisionPolicy === "warn")
  );
}

/**
 * Identity refusals for a payload that lands on a row that exists (or, in a
 * dry run, that an earlier payload of the same request would create). Throws
 * {@link MergeRefusedError} for a strict / `create_new` heuristic merge and for
 * a schema `name_collision_policy: "reject"`; returns the `warn` policy's
 * non-fatal warnings (and records the policy step on `path`) otherwise.
 */
function applyIdentityRefusals(
  input: IdentityRefusalInput & {
    entityType: string;
    entityId: string;
    canonicalName: string;
    identityBasis: IdentityBasis;
    identityRule: string;
  }
): ResolverWarning[] {
  const { entityType, entityId, canonicalName, identityBasis, identityRule, path, strict, schema } =
    input;
  const { schemaDeterministic, naturalKeyMatch } = identityMatchKind(path);
  if (strict && !schemaDeterministic && !naturalKeyMatch) {
    throw new MergeRefusedError({
      entityType,
      entityId,
      canonicalName,
      resolverPath: path,
    });
  }

  // R2: honor the schema-declared name_collision_policy. `reject` refuses
  // heuristic merges without needing per-call `strict`. `warn` lets the
  // merge proceed but attaches a non-fatal warning to the trace. `merge`
  // (default) preserves legacy behavior.
  const warnings: ResolverWarning[] = [];
  if (!schemaDeterministic) {
    const collisionPolicy =
      (schema as SchemaDefinition | null | undefined)?.name_collision_policy ?? "merge";
    if (collisionPolicy === "reject") {
      throw new MergeRefusedError({
        entityType,
        entityId,
        canonicalName,
        resolverPath: path,
        policy: "reject",
      });
    }
    if (collisionPolicy === "warn") {
      warnings.push({
        code: "HEURISTIC_MERGE",
        policy: "warn",
        entityType,
        identityBasis,
        identityRule,
      });
      path.push(`policy:name_collision_policy:warn`);
    }
  }
  return warnings;
}

/**
 * Resolve entity (get or create) and return a rich trace describing which
 * rule produced the canonical_name and whether the entity was created or
 * matched.
 *
 * Throws {@link CanonicalNameUnresolvedError} when derivation cannot settle
 * on a safe canonical_name. Throws {@link MergeRefusedError} when
 * `strict: true` lands on an existing entity without a deterministic
 * identity rule. Throws {@link EntityOwnerConflictError} when resolution
 * (heuristic/schema match, or an explicit `target_id`) would land on an
 * entity owned by a different, non-null user — see
 * {@link assertNoOwnerConflict}.
 */
export async function resolveEntityWithTrace(
  options: ResolveEntityOptions
): Promise<ResolveEntityResult> {
  const {
    entityType,
    userId,
    fields,
    commit = true,
    targetId,
    strict,
    resumeSourceId,
    resumeClaimedEntityIds,
    batchPendingEntityIds,
  } = options;

  let schema = options.schema;
  if (schema === undefined) {
    // Load the active schema so canonical_name derivation is schema-driven.
    // Failures here are non-fatal for derivation itself — we still throw
    // CanonicalNameUnresolvedError downstream if no rule matches.
    try {
      const entry = await schemaRegistry.loadActiveSchema(entityType, userId);
      schema = entry?.schema_definition ?? null;
    } catch (err) {
      logger.warn(
        `[ENTITY_RESOLUTION] Failed to load schema for ${entityType}; ` +
          `falling back to heuristic canonical_name. Error: ${(err as Error).message}`
      );
      schema = null;
    }
    // R1/R2 safety net: when the registry has no row for this entity_type
    // (fresh DB, test fixture, or a type that was never explicitly
    // registered), fall back to the code-defined default in
    // `src/services/schema_definitions.ts#ENTITY_SCHEMAS`. Without this,
    // schema-level identity rules and `name_collision_policy` declared in
    // code are invisible at runtime — exactly the regression R1/R2 were
    // designed to prevent (see
    // `docs/foundation/entity_resolution.md`). Schema loads from DB still
    // take precedence so user-specific or DB-evolved schemas override the
    // code defaults.
    if (!schema) {
      try {
        const { ENTITY_SCHEMAS } = await import("./schema_definitions.js");
        const normalized = entityType.toLowerCase().trim().replace(/\s+/g, "_");
        const codeSchema = ENTITY_SCHEMAS[entityType] ?? ENTITY_SCHEMAS[normalized];
        if (codeSchema) {
          schema = codeSchema.schema_definition;
        }
      } catch {
        // Defensive — module load failure should not prevent resolution.
      }
    }
  }

  if (targetId) {
    // Extend path: caller asserts the target entity_id. Before bypassing normal
    // derivation, check whether the payload includes schema identity fields
    // that already resolve to a different entity. This keeps target_id useful
    // for appending observations without allowing a row to acquire an identity
    // already owned by another deterministic entity.
    if (schema?.canonical_name_fields && schema.canonical_name_fields.length > 0) {
      let derivation: CanonicalNameDerivation | null;
      try {
        derivation = deriveCanonicalNameFromSchemaRules(entityType, fields, schema);
      } catch (error) {
        if (!(error instanceof CanonicalNameUnresolvedError)) throw error;
        derivation = null;
      }
      if (derivation) {
        const canonicalEntityId = generateEntityId(
          entityType,
          derivation.canonicalName,
          entityIdTenantSalt(userId)
        );
        if (canonicalEntityId !== targetId) {
          const { data: existingBySchemaIdentity } = await db
            .from("entities")
            .select("id")
            .eq("id", canonicalEntityId)
            .maybeSingle();
          // In a dry run, an earlier payload of this request may be about to
          // create that row: the committing pass will find it, so refuse now.
          if (
            existingBySchemaIdentity ||
            (!commit && batchPendingEntityIds?.has(canonicalEntityId))
          ) {
            throw new MergeRefusedError({
              entityType,
              entityId: canonicalEntityId,
              canonicalName: derivation.canonicalName,
              resolverPath: derivation.path,
              reason: "identity_conflict",
              targetEntityId: targetId,
            });
          }
        }
      }
    }

    // Fail-closed ownership guard: target_id lets a caller name an entity_id
    // directly, bypassing derivation entirely — so it must be checked here
    // even though the heuristic-match path below also checks. Without this,
    // `target_id: <another user's entity id>` would append an observation to
    // a row this writer does not own.
    const { data: targetEntity } = await db
      .from("entities")
      .select("user_id")
      .eq("id", targetId)
      .maybeSingle();
    if (targetEntity) {
      assertNoOwnerConflict({
        entityId: targetId,
        entityType,
        existingOwnerUserId: (targetEntity as { user_id: string | null }).user_id,
        writerUserId: userId,
      });
    }

    return {
      entityId: targetId,
      trace: {
        entityType,
        canonicalName: "",
        path: [`target_id:${targetId}`],
        identityBasis: "target_id",
        identityRule: "",
        action: commit ? "extended" : "extended",
      },
    };
  }

  const derivation = deriveCanonicalNameFromFieldsWithTrace(entityType, fields, schema);
  const canonicalName = derivation.canonicalName;
  const path: ResolverPathStep[] = [...derivation.path];
  const identityBasis = derivation.identityBasis;
  const identityRule = derivation.identityRule;

  const entityId = generateEntityId(entityType, canonicalName, entityIdTenantSalt(userId));

  const { data: existing } = await db.from("entities").select("*").eq("id", entityId).maybeSingle();

  if (existing) {
    // Fail-closed ownership guard. Must run before strict/collision-policy
    // checks and before any side effect: those are about identity-rule
    // quality, this is about tenant isolation, and a caller must never
    // observe the difference between "would have been a heuristic merge"
    // and "landed on someone else's entity" by getting further than this.
    assertNoOwnerConflict({
      entityId,
      entityType,
      existingOwnerUserId: (existing as { user_id: string | null }).user_id,
      writerUserId: userId,
    });

    // Resuming this write's own interrupted attempt (#2144): the row found
    // here was created by that attempt, so it is not a merge into a
    // pre-existing entity and the identity refusals below do not apply to it.
    // Only looked up when a refusal would otherwise fire.
    const resumingOwnEntity =
      isIdentityRefusalPossible({ path, strict, schema }) &&
      resumeSourceId !== undefined &&
      !resumeClaimedEntityIds?.has(entityId) &&
      (await resumeOwnsExistingEntity(
        existing as { id: string; created_at?: string | null; merged_to_entity_id?: string | null },
        resumeSourceId
      ));
    const warnings = resumingOwnEntity
      ? []
      : applyIdentityRefusals({
          entityType,
          entityId,
          canonicalName,
          identityBasis,
          identityRule,
          path,
          strict,
          schema,
        });

    if (commit) {
      // Adopt an unowned row (null or the legacy default-test UUID) on the
      // first real writer. assertNoOwnerConflict above has already refused
      // any row owned by a DIFFERENT real user_id, so reaching here means
      // existing.user_id is either unowned or already equal to userId — there
      // is no third case left to log a warning for.
      const shouldUpdateUserId =
        userId && (existing.user_id === null || existing.user_id === LEGACY_UNOWNED_USER_ID);

      if (shouldUpdateUserId) {
        const { error: updateError } = await db
          .from("entities")
          .update({ user_id: userId, updated_at: new Date().toISOString() })
          .eq("id", entityId);

        if (updateError) {
          logger.warn(
            `Failed to update user_id for existing entity ${entityId}:`,
            updateError.message
          );
        } else {
          logger.info(
            `Updated user_id for entity ${entityId} from ${existing.user_id} to ${userId}`
          );
        }
      }
    }

    return {
      entityId,
      trace: {
        entityType,
        canonicalName,
        path: [...path, "existing_row:matched"],
        identityBasis,
        identityRule,
        action: commit ? "matched_existing" : "would_match_existing",
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    };
  }

  // Dry run only: an earlier payload of this request would create this row, so
  // the committing pass will find it existing when this payload resolves.
  // Judge this payload as that pass will, so a batch the committing pass would
  // refuse is refused here, before any row is written. The row is this
  // writer's own, so the ownership guard has nothing to check.
  if (!commit && batchPendingEntityIds?.has(entityId)) {
    const warnings = applyIdentityRefusals({
      entityType,
      entityId,
      canonicalName,
      identityBasis,
      identityRule,
      path,
      strict,
      schema,
    });
    return {
      entityId,
      trace: {
        entityType,
        canonicalName,
        path: [...path, "existing_row:pending_in_batch"],
        identityBasis,
        identityRule,
        action: "would_match_existing",
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    };
  }

  // Single-token prefix-match pass. Runs AFTER the exact-match check above
  // (which short-circuits on `existing`). Only the no-exact-match branch can
  // reach here, so this surfaces candidates precisely when the resolver would
  // otherwise silently mint a new single-token entity that prefixes an
  // existing multi-token same-type entity (e.g. "Simon" vs "Simon Bergeron").
  // Read-only and never blocks creation — surfaced as candidates, not merged.
  let duplicateCandidates: ResolverDuplicateCandidate[] = [];
  try {
    duplicateCandidates = await findSingleTokenPrefixCandidates({
      entityType,
      canonicalName,
      resolvingEntityId: entityId,
      userId,
    });
  } catch (err) {
    // Candidate surfacing is best-effort; never block resolution on it.
    logger.warn(
      `[ENTITY_RESOLUTION] prefix-match candidate scan failed for ${entityType}: ` +
        `${(err as Error).message}`
    );
  }

  if (commit) {
    // Create new entity
    const now = new Date().toISOString();
    const { error } = await db
      .from("entities")
      .insert({
        id: entityId,
        entity_type: entityType,
        canonical_name: canonicalName,
        aliases: [],
        user_id: userId || null,
        created_at: now,
        updated_at: now,
      })
      .select()
      .single();

    if (error) {
      logger.error(`Failed to insert entity ${entityId}:`, error);
    }
  }

  return {
    entityId,
    trace: {
      entityType,
      canonicalName,
      path: [...path, "existing_row:none"],
      identityBasis,
      identityRule,
      action: commit ? "created" : "would_create",
      ...(duplicateCandidates.length > 0 ? { duplicateCandidates } : {}),
    },
  };
}

/**
 * Resolve entity (get or create). Backward-compatible wrapper returning just
 * the entity_id. New callers should prefer {@link resolveEntityWithTrace}.
 *
 * @param options - Entity resolution options
 * @param options.entityType - Type of entity (e.g., "person", "company")
 * @param options.fields - Entity fields containing identifying information
 * @param options.userId - User ID for user-scoped resolution (optional for backwards compatibility)
 *
 * Tenant-scoped ids contract: the **object** form threads `userId` and applies
 * {@link entityIdTenantSalt} (see {@link resolveEntityWithTrace}). The legacy
 * **positional** form has no `userId`, so it always derives a GLOBAL id and is
 * NOT tenant-scoped. Sandbox / multi-tenant writes must use the object form;
 * the positional form is for single-tenant/no-auth callers only.
 */
export async function resolveEntity(
  options: ResolveEntityOptions | string,
  rawValue?: string
): Promise<string> {
  // Support old positional signature for backwards compatibility. This path
  // bypasses derivation (caller provides the raw canonical value directly)
  // so we cannot throw CanonicalNameUnresolvedError here.
  if (typeof options === "string") {
    const entityType = options;
    const canonicalName = formatCanonicalNameForStorage(entityType, rawValue || "");
    // No userId on the positional path → always a global id (never tenant-salted).
    // See the tenant-scoping contract in this function's JSDoc.
    const entityId = generateEntityId(entityType, canonicalName);

    const { data: existing } = await db
      .from("entities")
      .select("*")
      .eq("id", entityId)
      .maybeSingle();

    if (existing) {
      return entityId;
    }

    const now = new Date().toISOString();
    const { error } = await db
      .from("entities")
      .insert({
        id: entityId,
        entity_type: entityType,
        canonical_name: canonicalName,
        aliases: [],
        user_id: null,
        created_at: now,
        updated_at: now,
      })
      .select()
      .single();

    if (error) {
      logger.error(`Failed to insert entity ${entityId}:`, error);
    }

    return entityId;
  }

  return (await resolveEntityWithTrace(options)).entityId;
}

/**
 * Extract entities from record properties
 */
export function extractEntities(
  properties: Record<string, unknown>,
  schemaType: string
): Array<{ entity_type: string; raw_value: string }> {
  const entities: Array<{ entity_type: string; raw_value: string }> = [];

  // Extract based on schema type
  if (schemaType === "invoice" || schemaType === "receipt") {
    if (properties.vendor_name && typeof properties.vendor_name === "string") {
      entities.push({
        entity_type: "company",
        raw_value: properties.vendor_name,
      });
    }
    if (properties.customer_name && typeof properties.customer_name === "string") {
      entities.push({
        entity_type: "company",
        raw_value: properties.customer_name,
      });
    }
  }

  if (schemaType === "identity_document" || schemaType === "contact") {
    if (properties.full_name && typeof properties.full_name === "string") {
      entities.push({
        entity_type: "person",
        raw_value: properties.full_name,
      });
    }
  }

  if (schemaType === "transaction" || schemaType === "bank_statement") {
    if (properties.merchant_name && typeof properties.merchant_name === "string") {
      entities.push({
        entity_type: "company",
        raw_value: properties.merchant_name,
      });
    }
    if (properties.counterparty && typeof properties.counterparty === "string") {
      entities.push({
        entity_type: "company",
        raw_value: properties.counterparty,
      });
    }
  }

  return entities;
}

/**
 * Get entity by ID
 */
export async function getEntityById(entityId: string): Promise<Entity | null> {
  const { data, error } = await db.from("entities").select("*").eq("id", entityId).single();

  if (error || !data) {
    return null;
  }

  return data as Entity;
}

/**
 * List entities with optional filters
 */
export async function listEntities(filters?: {
  entity_type?: string;
  limit?: number;
  offset?: number;
}): Promise<Entity[]> {
  let query = db.from("entities").select("*");

  if (filters?.entity_type) {
    query = query.eq("entity_type", filters.entity_type);
  }

  if (filters?.limit) {
    query = query.limit(filters.limit);
  }

  if (filters?.offset) {
    query = query.range(filters.offset, filters.offset + (filters.limit || 10) - 1);
  }

  // Order by created_at descending
  query = query.order("created_at", { ascending: false });

  const { data, error } = await query;

  if (error || !data) {
    return [];
  }

  return data as Entity[];
}
