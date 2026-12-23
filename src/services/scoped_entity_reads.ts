/**
 * Entity, observation and search reads for a read-only, type-scoped sign-in
 * (build unit 5 of docs/plans/read_only_type_scoped_sign_in.md and its
 * read-surface note).
 *
 * A scoped principal never reaches the owner handlers. The request gate hands
 * it to {@link handleScopedEntityRead}, which answers a fixed set of read
 * routes from the graph owner's rows only, and only for records whose
 * RESOLVED type is in the grant's allowlist:
 *
 * - The type of a named record comes from the stored row, never from a
 *   caller-supplied `entity_type`. A merged id resolves to its surviving root.
 * - A record is in scope only when the root type, the type of every entity
 *   merged into it (at any depth), and the recorded type of every observation
 *   contributing to that chain are all allowed. Anything else is "tainted".
 * - A named record that is missing, outside the allowlist, or tainted answers
 *   one generic not-found ({@link GENERIC_NOT_FOUND}), identical byte for byte
 *   whichever case applies. An explicit type filter naming an unregistered or
 *   excluded type answers the same not-found, even beside allowed types.
 * - Fields default to unsafe. A response carries identity metadata (entity id,
 *   type, timestamps) plus only the scalar fields named for
 *   that type in the grant's issuance-time safe-field set
 *   (`scopedSafeFields` on the principal) that the live schema still declares
 *   as non-reference fields. A grant with no set for a type exposes no fields
 *   of that type. Identifier-shaped substrings (entity ids, UUIDs, scoped
 *   connection ids and grant ids) in kept strings are replaced with
 *   `[identifier]`. The canonical name is derived from stored fields, so it
 *   is a classified field too: it is returned, searched and matched only for
 *   a type whose grant set names `canonical_name` and whose identity rule
 *   draws only on fields the grant exposes ({@link canonicalNameExposable});
 *   otherwise it is null and a search or name lookup says it did not run.
 *   Observations are filtered by their own recorded type and owner as well
 *   as by their chain.
 * - Untyped lists and search filter tainted and excluded records inside the
 *   SQL query, before count, order and pagination.
 *
 * Every unrecognized request parameter, every route not listed here, and every
 * missing or unreadable piece of scope data is refused. Enforcement does not
 * read NEOTOMA_ENFORCE_AGENT_RETRIEVE.
 */

import { getDb } from "../repositories/db/connection.js";
import { runtimeEnv } from "../config_embedded.js";
import type { ScopedReadPrincipal } from "./scoped_read_connection.js";
import type { SchemaDefinition } from "./schema_registry.js";
import { SCOPED_INTERNAL_FIELD, SCOPED_SAFE_FIELD_TYPES } from "./scoped_field_rules.js";

export const SCOPED_REFUSAL_CODE = "AUTH_SCOPED_READ_NOT_PERMITTED";

export interface ScopedReadRequest {
  method: string;
  path: string;
  query: Record<string, unknown>;
  body: unknown;
}

export interface ScopedReadResponse {
  status: number;
  /** JSON body, or a string for text responses. */
  body: unknown;
  contentType?: string;
  /** Send `body` as-is (no envelope timestamp), so replies are byte-identical. */
  exact?: boolean;
}

type Sql = Awaited<ReturnType<typeof getDb>>;

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

/** Standard error envelope for HTTP data routes: `{ error: { error_code, message } }`. */
function errorBody(errorCode: string, message: string) {
  return { error: { error_code: errorCode, message } };
}

export function refused(
  message = "This record type is not readable with this sign-in"
): ScopedReadResponse {
  return {
    status: 403,
    body: errorBody(SCOPED_REFUSAL_CODE, message),
  };
}

/**
 * The one not-found body every scoped named lookup and explicit type filter
 * answers, whether the record is missing, excluded, mixed-chain or
 * undecidable. It carries no id, type or timestamp, so serialized replies are
 * identical across those cases.
 */
export const GENERIC_NOT_FOUND = Object.freeze({
  error: Object.freeze({
    error_code: "RESOURCE_NOT_FOUND",
    message: "Not found or not available to this sign-in",
  }),
});

export function notFound(): ScopedReadResponse {
  return { status: 404, body: { error: { ...GENERIC_NOT_FOUND.error } }, exact: true };
}

export function badRequest(message: string): ScopedReadResponse {
  return { status: 400, body: errorBody("VALIDATION_ERROR", message) };
}

/**
 * Scoped reads stay unreachable until the final enablement unit turns on
 * their own default-off setting, `NEOTOMA_SCOPED_READS_ENABLED` (on only for
 * "1"). It is independent of the grant-issuance setting. Off, the request
 * gate refuses a scoped credential exactly as before.
 */
export function scopedReadsEnabled(): boolean {
  return runtimeEnv().NEOTOMA_SCOPED_READS_ENABLED === "1";
}

/**
 * The MCP tools a scoped principal can call, with the arguments the scoped
 * handler for each tool accepts. This is the single list behind scoped
 * tools/list, tools/call admission and the scoped tool definitions; it is
 * written from what the handlers below (and in scoped_meta_reads.ts) serve.
 * A tool whose handler refuses every in-scope call (retrieve_field_provenance,
 * list_potential_duplicates) is deliberately absent. Arguments a handler
 * refuses (for example the as-of `at` and `at_ingested` cutoffs on
 * retrieve_related_entities) are absent too.
 */
export const SCOPED_MCP_TOOL_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  retrieve_entities: ["entity_type", "entity_types", "search", "limit", "offset"],
  retrieve_entity_snapshot: ["entity_id"],
  retrieve_entity_by_identifier: ["identifier", "entity_type", "limit"],
  list_observations: ["entity_id", "entity_type", "entity_types", "limit", "offset"],
  list_relationships: [
    "entity_id",
    "relationship_type",
    "source_entity_id",
    "target_entity_id",
    "direction",
    "limit",
    "offset",
  ],
  get_relationship_snapshot: ["relationship_type", "source_entity_id", "target_entity_id"],
  retrieve_related_entities: [
    "entity_id",
    "relationship_types",
    "direction",
    "max_hops",
    "include_entities",
  ],
  list_timeline_events: ["entity_id", "event_type", "start_date", "end_date", "limit", "offset"],
  list_entity_types: ["entity_type", "keyword", "limit", "offset"],
  get_authenticated_user: [],
  get_session_identity: [],
};

/** Complete descriptions of the scoped handlers, without owner-tool promises. */
export const SCOPED_MCP_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  retrieve_entities:
    "List allowed entities, optionally by type or safe canonical-name search. Returns projected entities, total, limit, offset and search coverage when searching.",
  retrieve_entity_snapshot:
    "Read one allowed entity snapshot by entity_id. Returns its scoped entity projection and safe snapshot fields, without source data.",
  retrieve_entity_by_identifier:
    "Find allowed entities by exact entity_id or exposed canonical_name, optionally by entity_type. Returns projected entities, total, match_mode and scoped match coverage.",
  list_observations:
    "List allowed observations, optionally for an entity_id or allowed type. Returns projected observation fields, total, limit and offset without source data.",
  list_relationships:
    "List live relationships between allowed entities using the supplied endpoint, type or direction filters. Returns relationship endpoints and keys with total and pagination fields.",
  get_relationship_snapshot:
    "Read one live relationship between allowed endpoints. Returns its relationship key, type and endpoints; observations is always empty and no provenance is returned.",
  retrieve_related_entities:
    "Traverse live relationships from an allowed entity_id for 1 to 10 max_hops. Returns allowed relationship edges and optionally projected related entities.",
  list_timeline_events:
    "List events linked only to allowed entities using the supplied entity or date filters. Returns projected events, total, limit and offset without source data.",
  list_entity_types:
    "List allowed registered entity types with safe field names and types, optionally filtered by entity_type or keyword. Returns schemas, total, limit and offset.",
  get_authenticated_user:
    "Return this read-only sign-in's access_mode, allowed_entity_types and grant_expires_at.",
  get_session_identity:
    "Return this read-only sign-in's access_mode, allowed_entity_types and grant_expires_at.",
};

/** Routes a scoped principal may reach. Anything else stays refused by the gate. */
const ENTITY_ID_ROUTE = /^\/entities\/([^/]+)(?:\/(observations|relationships|markdown|html))?$/;
const RELATIONSHIP_ID_ROUTE = /^\/relationships\/([^/]+)$/;
const TIMELINE_ID_ROUTE = /^\/timeline\/([^/]+)$/;

export function isScopedEntityReadRoute(method: string, path: string): boolean {
  if (method === "GET" && (path === "/entities" || path === "/observations")) return true;
  if (method === "GET" && ENTITY_ID_ROUTE.test(path)) return true;
  if (method === "GET" && (path === "/relationships" || path === "/timeline")) return true;
  if (method === "GET" && (RELATIONSHIP_ID_ROUTE.test(path) || TIMELINE_ID_ROUTE.test(path)))
    return true;
  if (
    method === "POST" &&
    [
      "/entities/query",
      "/get_entity_snapshot",
      "/retrieve_entity_by_identifier",
      "/list_observations",
      "/observations/query",
      "/get_field_provenance",
      "/list_relationships",
      "/relationships/snapshot",
      "/retrieve_related_entities",
    ].includes(path)
  ) {
    return true;
  }
  return false;
}

/**
 * The grant's allowlist, validated again here so a malformed principal can
 * never widen a query. Throws on anything unusable; callers refuse.
 */
export function allowlistOf(principal: ScopedReadPrincipal): string[] {
  const types = principal?.allowedEntityTypes;
  if (
    !Array.isArray(types) ||
    types.length === 0 ||
    !types.every((type) => typeof type === "string" && type.length > 0) ||
    typeof principal.graphOwner !== "string" ||
    principal.graphOwner.length === 0
  ) {
    throw new Error("scoped principal has no usable scope");
  }
  return types;
}

export type SafeFieldSets = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * The grant's issuance-time safe-field sets, per allowed type. Absent means no
 * type exposes fields. Anything malformed throws; callers refuse.
 */
export function safeFieldsOf(principal: ScopedReadPrincipal, allowed: string[]): SafeFieldSets {
  const raw = principal.scopedSafeFields;
  const out = new Map<string, ReadonlySet<string>>();
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("scoped safe-field set unreadable");
  }
  for (const [type, names] of Object.entries(raw)) {
    if (
      !Array.isArray(names) ||
      !names.every((name) => typeof name === "string" && name.length > 0)
    ) {
      throw new Error("scoped safe-field set unreadable");
    }
    if (allowed.includes(type)) out.set(type, new Set(names));
  }
  return out;
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

/**
 * CTE naming every chain root of the owner's graph that is out of scope.
 * `chain(member, root)` pairs each entity with itself and every entity it is
 * merged into, at any depth (UNION de-duplicates, so a cycle terminates).
 * A root is tainted when any member of its chain has an excluded type or any
 * observation recorded against a member has an excluded type. Observations
 * are matched on entity id and graph owner: another owner's observation row
 * is not part of this owner's record and neither taints nor appears.
 */
function taintedCte(userId: string, allowed: string[]): { sql: string; params: unknown[] } {
  const inAllowed = placeholders(allowed);
  return {
    sql: `WITH RECURSIVE chain(member, root) AS (
        SELECT id, id FROM entities WHERE user_id = ?
        UNION
        SELECT c.member, e.merged_to_entity_id FROM chain c
          JOIN entities e ON e.id = c.root
          WHERE e.merged_to_entity_id IS NOT NULL
      ),
      tainted(root) AS (
        SELECT c.root FROM chain c JOIN entities m ON m.id = c.member
          WHERE m.entity_type IS NULL OR m.entity_type NOT IN (${inAllowed})
        UNION
        SELECT c.root FROM chain c JOIN observations o ON o.entity_id = c.member
          WHERE o.user_id = ? AND (o.entity_type IS NULL OR o.entity_type NOT IN (${inAllowed}))
      )`,
    params: [userId, ...allowed, userId, ...allowed],
  };
}

interface EntityRow {
  id: string;
  entity_type: string;
  canonical_name: string | null;
  merged_to_entity_id: string | null;
}

/**
 * Resolve a caller-named entity id to its surviving root, owner-scoped.
 * Returns null for a missing id, another owner's id, or a broken chain.
 */
async function resolveRoot(db: Sql, entityId: string, userId: string): Promise<EntityRow | null> {
  let current = entityId;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(current)) return null;
    seen.add(current);
    const row = (await db
      .prepare(
        "SELECT id, entity_type, canonical_name, merged_to_entity_id FROM entities WHERE id = ? AND user_id = ?"
      )
      .get(current, userId)) as EntityRow | undefined;
    if (!row) return null;
    if (!row.merged_to_entity_id) return row;
    current = row.merged_to_entity_id;
  }
}

/** Every entity id in the chain that ends at `rootId` (the root included). */
async function chainMembers(db: Sql, rootId: string, userId: string): Promise<string[]> {
  const rows = (await db
    .prepare(
      `WITH RECURSIVE members(id) AS (
         SELECT ?
         UNION
         SELECT e.id FROM entities e JOIN members m ON e.merged_to_entity_id = m.id
           WHERE e.user_id = ?
       )
       SELECT id FROM members ORDER BY id ASC`
    )
    .all(rootId, userId)) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

async function isTainted(
  db: Sql,
  rootId: string,
  userId: string,
  allowed: string[]
): Promise<boolean> {
  const cte = taintedCte(userId, allowed);
  const row = await db
    .prepare(`${cte.sql} SELECT 1 AS hit FROM tainted WHERE root = ? LIMIT 1`)
    .get(...cte.params, rootId);
  return Boolean(row);
}

/**
 * Resolve and authorize a caller-named entity. Returns the root row, or the
 * generic not-found when the owner has no such entity or the resolved chain
 * is outside the allowlist; the two are indistinguishable.
 */
async function authorizeNamedEntity(
  db: Sql,
  entityId: unknown,
  userId: string,
  allowed: string[]
): Promise<EntityRow | ScopedReadResponse> {
  if (typeof entityId !== "string" || entityId.length === 0) {
    return badRequest("entity_id is required");
  }
  const root = await resolveRoot(db, entityId, userId);
  if (!root) return notFound();
  if (!allowed.includes(root.entity_type)) return notFound();
  if (await isTainted(db, root.id, userId, allowed)) return notFound();
  return root;
}

export function isResponse(value: unknown): value is ScopedReadResponse {
  return Boolean(value && typeof value === "object" && "status" in (value as object));
}

/**
 * Requested types, from `entity_type` and `entity_types`. Returns null when
 * the request names no type; throws a refusal response when it names any type
 * outside the allowlist (mixed requests included).
 */
function requestedTypes(
  input: Record<string, unknown>,
  allowed: string[]
): string[] | null | ScopedReadResponse {
  const named: unknown[] = [];
  if (input.entity_type !== undefined && input.entity_type !== null && input.entity_type !== "") {
    named.push(...(Array.isArray(input.entity_type) ? input.entity_type : [input.entity_type]));
  }
  if (input.entity_types !== undefined && input.entity_types !== null) {
    if (!Array.isArray(input.entity_types)) return badRequest("entity_types must be an array");
    named.push(...input.entity_types);
  }
  if (named.length === 0) return null;
  if (!named.every((type) => typeof type === "string" && type.length > 0)) {
    return badRequest("entity_type must be a nonempty string");
  }
  // Unregistered and excluded types answer alike: neither is distinguishable.
  if (named.some((type) => !allowed.includes(type as string))) return notFound();
  return [...new Set(named as string[])].sort();
}

export function pageOf(
  input: Record<string, unknown>
): { limit: number; offset: number } | ScopedReadResponse {
  const parse = (value: unknown, fallback: number): number | null => {
    if (value === undefined || value === null || value === "") return fallback;
    const n = typeof value === "number" ? value : Number(value);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };
  const limit = parse(input.limit, DEFAULT_LIMIT);
  const offset = parse(input.offset, 0);
  if (limit === null || offset === null) return badRequest("limit and offset must be integers");
  return { limit: Math.min(Math.max(limit, 1), MAX_LIMIT), offset };
}

/** Refuse any parameter this unit has not classified. */
export function onlyKnownKeys(
  input: Record<string, unknown>,
  known: readonly string[]
): ScopedReadResponse | null {
  const unknown = Object.keys(input).filter((key) => !known.includes(key));
  return unknown.length > 0
    ? refused(`Parameter not permitted with this sign-in: ${unknown.sort().join(", ")}`)
    : null;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

async function snapshotOf(
  db: Sql,
  entityId: string,
  userId: string
): Promise<{
  snapshot: Record<string, unknown>;
  schema_version: string;
  computed_at: string | null;
  observation_count: number;
  last_observation_at: string | null;
}> {
  const row = (await db
    .prepare(
      "SELECT snapshot, schema_version, computed_at, observation_count, last_observation_at FROM entity_snapshots WHERE entity_id = ? AND user_id = ?"
    )
    .get(entityId, userId)) as Record<string, unknown> | undefined;
  // An absent or unreadable snapshot is an error, never an empty snapshot.
  if (!row) throw new Error("scoped snapshot unavailable");
  const snapshot = parseJson(row.snapshot);
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new Error("scoped snapshot unreadable");
  }
  return {
    snapshot: snapshot as Record<string, unknown>,
    schema_version: typeof row?.schema_version === "string" ? row.schema_version : "1.0",
    computed_at: typeof row?.computed_at === "string" ? row.computed_at : null,
    observation_count: typeof row?.observation_count === "number" ? row.observation_count : 0,
    last_observation_at:
      typeof row?.last_observation_at === "string" ? row.last_observation_at : null,
  };
}

/**
 * Identifier-shaped substrings replaced inside kept strings and canonical
 * names, wherever they sit (adjoining letters or digits do not shield them):
 * entity ids (`ent_` + 24 hex), UUIDs, the contract's scoped connection ids
 * (`scn_` + 64 hex) and grant ids (`grt_` + 64 hex), and the shapes this
 * server mints today for connections and grants (`scoped_<hex>`,
 * `scoped_refresh_<hex>`, `grant_<hex>`), in any letter case.
 */
const ID_SHAPED =
  /ent_[0-9a-f]{24}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?:scn|grt)_[0-9a-f]{64}|(?:grant|scoped(?:_refresh)?)_[0-9a-z]+/gi;
const REDACTED_ID = "[identifier]";

function redactIds(value: string): string {
  return value.replace(ID_SHAPED, REDACTED_ID);
}

/**
 * Whether a stored canonical name matches `term` as the scoped response shows
 * it: identifier-shaped text is replaced first, so a match can never depend on
 * text the response hides. Case-insensitive; `exact` is whole-name equality,
 * otherwise a substring test.
 */
function nameMatches(name: string | null, term: string, exact: boolean): boolean {
  if (name === null) return false;
  const shown = redactIds(name).toLowerCase();
  const wanted = term.toLowerCase();
  return exact ? shown === wanted : shown.includes(wanted);
}

export async function liveDefinition(
  entityType: string,
  userId: string
): Promise<SchemaDefinition | undefined> {
  const { schemaRegistry } = await import("./schema_registry.js");
  const definition = (await schemaRegistry.loadActiveSchema(entityType, userId))?.schema_definition;
  if (definition) return definition;
  const { ENTITY_SCHEMAS } = await import("./schema_definitions.js");
  return ENTITY_SCHEMAS[entityType]?.schema_definition;
}

/**
 * Fields of `entityType` a scoped read may serialize: those named for the type
 * in the grant's issuance-time safe-field set that the live schema still
 * declares AND still classifies `scoped_safe: true` as a plain scalar, that are
 * not reference fields, and whose names are not internal.
 * No set for the type, or no schema, exposes no fields.
 */
export async function exposableFields(
  entityType: string,
  userId: string,
  safe: SafeFieldSets
): Promise<Set<string>> {
  const granted = safe.get(entityType);
  if (!granted || granted.size === 0) return new Set();
  const definition = await liveDefinition(entityType, userId);
  const fields = definition?.fields;
  if (!fields || typeof fields !== "object") return new Set();
  const references = new Set((definition?.reference_fields ?? []).map((ref) => ref.field));
  return new Set(
    Object.keys(fields).filter((name) => {
      if (!granted.has(name) || references.has(name) || SCOPED_INTERNAL_FIELD.test(name))
        return false;
      // The live classification must still call the field safe: explicit
      // `scoped_safe: true` on a plain scalar. Arrays, objects and anything
      // unclassified are dropped, and a field later marked unsafe disappears.
      const declared = fields[name];
      return declared?.scoped_safe === true && SCOPED_SAFE_FIELD_TYPES.has(declared.type);
    })
  );
}

/** Every field the type's identity rules can draw a canonical name from. */
function identityFieldsOf(definition: SchemaDefinition | undefined): string[] | null {
  const rules = definition?.canonical_name_fields;
  if (!Array.isArray(rules) || rules.length === 0) return null;
  const names: string[] = [];
  for (const rule of rules) {
    if (typeof rule === "string") names.push(rule);
    else if (rule && Array.isArray(rule.composite)) names.push(...rule.composite);
    else return null;
  }
  return names.length > 0 ? names : null;
}

/**
 * Whether the canonical name of `entityType` may be returned, searched and
 * matched. The name is derived from stored fields, so it is classified like a
 * field: the grant's set for the type must name `canonical_name`, the live
 * schema must declare identity rules, and every field those rules draw on must
 * itself be exposable (granted, declared, non-reference, non-internal). A type
 * without identity rules, or whose rules use a hidden field, never exposes it.
 */
async function canonicalNameExposable(
  entityType: string,
  userId: string,
  safe: SafeFieldSets
): Promise<boolean> {
  if (!safe.get(entityType)?.has("canonical_name")) return false;
  const names = identityFieldsOf(await liveDefinition(entityType, userId));
  if (!names) return false;
  const exposable = await exposableFields(entityType, userId, safe);
  return names.every((name) => exposable.has(name));
}

/** The subset of `types` whose canonical names a scoped read may search. */
async function nameSearchableTypes(
  types: string[],
  userId: string,
  safe: SafeFieldSets
): Promise<string[]> {
  const out: string[] = [];
  for (const type of types) {
    if (await canonicalNameExposable(type, userId, safe)) out.push(type);
  }
  return out;
}

/**
 * Project stored values for a scoped response: declared, non-internal scalar
 * fields only, with id-shaped substrings in strings replaced. Objects, arrays
 * and undeclared fields are dropped.
 */
export function projectValues(
  values: Record<string, unknown>,
  exposable: ReadonlySet<string>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(values).sort()) {
    if (!exposable.has(key) || SCOPED_INTERNAL_FIELD.test(key)) continue;
    const value = values[key];
    if (typeof value === "string") out[key] = redactIds(value);
    else if (value === null || typeof value === "number" || typeof value === "boolean") {
      out[key] = value;
    }
  }
  return out;
}

/** Source-free entity projection: no provenance, source ids or owner id. */
async function projectEntity(db: Sql, row: EntityRow, userId: string, safe: SafeFieldSets) {
  const snap = await snapshotOf(db, row.id, userId);
  return {
    entity_id: row.id,
    entity_type: row.entity_type,
    canonical_name:
      row.canonical_name === null || !(await canonicalNameExposable(row.entity_type, userId, safe))
        ? null
        : redactIds(row.canonical_name),
    snapshot: projectValues(snap.snapshot, await exposableFields(row.entity_type, userId, safe)),
    observation_count: snap.observation_count,
    last_observation_at: snap.last_observation_at,
  };
}

interface ObservationRow {
  id: string;
  entity_id: string;
  entity_type: string;
  observed_at: string;
  fields: unknown;
}

async function projectObservations(rows: ObservationRow[], userId: string, safe: SafeFieldSets) {
  const exposable = new Map<string, Set<string>>();
  const out = [];
  for (const row of rows) {
    if (!exposable.has(row.entity_type)) {
      exposable.set(row.entity_type, await exposableFields(row.entity_type, userId, safe));
    }
    const fields = parseJson(row.fields);
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      throw new Error("scoped observation fields unreadable");
    }
    out.push({
      id: row.id,
      entity_id: row.entity_id,
      entity_type: row.entity_type,
      observed_at: row.observed_at,
      fields: projectValues(fields as Record<string, unknown>, exposable.get(row.entity_type)!),
    });
  }
  return out;
}

async function listEntities(
  db: Sql,
  input: Record<string, unknown>,
  userId: string,
  allowed: string[],
  safe: SafeFieldSets
): Promise<ScopedReadResponse> {
  const unknown = onlyKnownKeys(input, [
    "entity_type",
    "entity_types",
    "search",
    "limit",
    "offset",
  ]);
  if (unknown) return unknown;
  const types = requestedTypes(input, allowed);
  if (isResponse(types)) return types;
  const page = pageOf(input);
  if (isResponse(page)) return page;
  if (input.search !== undefined && typeof input.search !== "string") {
    return badRequest("search must be a string");
  }
  const effective = types ?? allowed;
  const cte = taintedCte(userId, allowed);
  const where = [
    "e.user_id = ?",
    "e.merged_to_entity_id IS NULL",
    `e.entity_type IN (${placeholders(effective)})`,
    "e.id NOT IN (SELECT root FROM tainted)",
  ];
  const params: unknown[] = [userId, ...effective];
  const search = typeof input.search === "string" ? input.search.trim() : "";
  // Search matches the canonical name only, and only for types whose name is
  // classified exposable for this grant; stored field text is never searched.
  // A search on no such type evaluates nothing and says so (it is not a miss).
  // The name is matched as returned (identifier-shaped text replaced), so text
  // that the response hides cannot change which records match.
  const searched = search ? await nameSearchableTypes(effective, userId, safe) : [];
  if (search) {
    if (searched.length === 0) {
      where.push("1 = 0");
    } else {
      where.push(`e.entity_type IN (${placeholders(searched)})`);
      params.push(...searched);
    }
  }
  const whereSql = where.join(" AND ");
  let total: number;
  let rows: EntityRow[];
  if (search && searched.length > 0) {
    const candidates = (await db
      .prepare(
        `${cte.sql} SELECT e.id, e.entity_type, e.canonical_name, e.merged_to_entity_id
         FROM entities e WHERE ${whereSql}
         ORDER BY e.created_at DESC, e.id ASC`
      )
      .all(...cte.params, ...params)) as EntityRow[];
    const matched = candidates.filter((row) => nameMatches(row.canonical_name, search, false));
    total = matched.length;
    rows = matched.slice(page.offset, page.offset + page.limit);
  } else {
    const countRow = (await db
      .prepare(`${cte.sql} SELECT COUNT(*) AS total FROM entities e WHERE ${whereSql}`)
      .get(...cte.params, ...params)) as { total?: number } | undefined;
    if (!countRow || typeof countRow.total !== "number") {
      throw new Error("scoped entity count unavailable");
    }
    total = countRow.total;
    rows = (await db
      .prepare(
        `${cte.sql} SELECT e.id, e.entity_type, e.canonical_name, e.merged_to_entity_id
         FROM entities e WHERE ${whereSql}
         ORDER BY e.created_at DESC, e.id ASC LIMIT ? OFFSET ?`
      )
      .all(...cte.params, ...params, page.limit, page.offset)) as EntityRow[];
  }
  const entities = [];
  for (const row of rows) entities.push(await projectEntity(db, row, userId, safe));
  return {
    status: 200,
    body: {
      entities,
      total,
      limit: page.limit,
      offset: page.offset,
      ...(search
        ? {
            search: {
              matched_fields: searched.length > 0 ? ["canonical_name"] : [],
              searched_types: searched,
              unsearched_types: effective.filter((type) => !searched.includes(type)),
              supported: searched.length > 0,
            },
          }
        : {}),
    },
  };
}

async function listChainObservations(
  db: Sql,
  root: EntityRow,
  userId: string,
  page: { limit: number; offset: number },
  types: string[],
  safe: SafeFieldSets
): Promise<ScopedReadResponse> {
  const members = await chainMembers(db, root.id, userId);
  // Owner and each observation's own recorded type are filtered in the query,
  // before count and pagination.
  const where = `user_id = ? AND entity_id IN (${placeholders(members)})
       AND entity_type IN (${placeholders(types)})`;
  const params = [userId, ...members, ...types];
  const countRow = (await db
    .prepare(`SELECT COUNT(*) AS total FROM observations WHERE ${where}`)
    .get(...params)) as { total?: number } | undefined;
  if (!countRow || typeof countRow.total !== "number") {
    throw new Error("scoped observation count unavailable");
  }
  const rows = (await db
    .prepare(
      `SELECT id, entity_id, entity_type, observed_at, fields FROM observations
       WHERE ${where}
       ORDER BY observed_at DESC, id ASC LIMIT ? OFFSET ?`
    )
    .all(...params, page.limit, page.offset)) as ObservationRow[];
  return {
    status: 200,
    body: {
      entity_id: root.id,
      observations: await projectObservations(rows, userId, safe),
      total: countRow.total,
      limit: page.limit,
      offset: page.offset,
    },
  };
}

/** Untyped observation list: only observations whose chain root is in scope. */
async function listScopedObservations(
  db: Sql,
  input: Record<string, unknown>,
  userId: string,
  allowed: string[],
  safe: SafeFieldSets
): Promise<ScopedReadResponse> {
  const unknown = onlyKnownKeys(input, [
    "entity_id",
    "entity_type",
    "entity_types",
    "limit",
    "offset",
  ]);
  if (unknown) return unknown;
  const page = pageOf(input);
  if (isResponse(page)) return page;
  const types = requestedTypes(input, allowed);
  if (isResponse(types)) return types;
  if (input.entity_id !== undefined) {
    const root = await authorizeNamedEntity(db, input.entity_id, userId, allowed);
    if (isResponse(root)) return root;
    // A type filter selects observations by their own recorded type among the
    // allowed chain's members; it does not have to match the root's type.
    return listChainObservations(db, root, userId, page, types ?? allowed, safe);
  }
  const effective = types ?? allowed;
  const cte = taintedCte(userId, allowed);
  // Root of every observed entity, owner-scoped; untainted, allowed roots
  // only. A type filter applies to each observation's own recorded type, not
  // to its root's type.
  const scopedSql = `${cte.sql},
    observed_root(member, root) AS (
      SELECT c.member, c.root FROM chain c JOIN entities r ON r.id = c.root
        WHERE r.merged_to_entity_id IS NULL AND r.user_id = ?
          AND r.entity_type IN (${placeholders(allowed)})
          AND c.root NOT IN (SELECT root FROM tainted)
    )`;
  const params = [...cte.params, userId, ...allowed];
  const countRow = (await db
    .prepare(
      `${scopedSql} SELECT COUNT(*) AS total FROM observations o
       WHERE o.user_id = ? AND o.entity_id IN (SELECT member FROM observed_root)
         AND o.entity_type IN (${placeholders(effective)})`
    )
    .get(...params, userId, ...effective)) as { total?: number } | undefined;
  if (!countRow || typeof countRow.total !== "number") {
    throw new Error("scoped observation count unavailable");
  }
  const rows = (await db
    .prepare(
      `${scopedSql} SELECT o.id, o.entity_id, o.entity_type, o.observed_at, o.fields
       FROM observations o
       WHERE o.user_id = ? AND o.entity_id IN (SELECT member FROM observed_root)
         AND o.entity_type IN (${placeholders(effective)})
       ORDER BY o.observed_at DESC, o.id ASC LIMIT ? OFFSET ?`
    )
    .all(...params, userId, ...effective, page.limit, page.offset)) as ObservationRow[];
  return {
    status: 200,
    body: {
      observations: await projectObservations(rows, userId, safe),
      total: countRow.total,
      limit: page.limit,
      offset: page.offset,
    },
  };
}

/**
 * What a scoped identifier lookup matches on. It is narrowed to the exact
 * entity id and, for a type whose canonical name is exposable to this grant,
 * the canonical name: stored field values (an email, a domain) are never
 * searched, because matching on a field the caller cannot read would disclose
 * it. Every scoped reply lists what this call matched on and the types whose
 * names it matched, so a caller can tell an unsupported lookup from no match.
 */
const ENTITY_ID_FIELDS = Object.freeze(["entity_id"]) as readonly string[];
const ENTITY_ID_AND_NAME_FIELDS = Object.freeze([
  "entity_id",
  "canonical_name",
]) as readonly string[];

/** The shape of a stored entity id (`ent_` plus 24 hex). */
const ENTITY_ID_SHAPE = /^ent_[0-9a-f]{24}$/i;

async function retrieveByIdentifier(
  db: Sql,
  input: Record<string, unknown>,
  userId: string,
  allowed: string[],
  safe: SafeFieldSets
): Promise<ScopedReadResponse> {
  const unknown = onlyKnownKeys(input, ["identifier", "entity_type", "limit"]);
  if (unknown) return unknown;
  if (typeof input.identifier !== "string" || input.identifier.trim().length === 0) {
    return badRequest("identifier is required");
  }
  const types = requestedTypes(input, allowed);
  if (isResponse(types)) return types;
  const page = pageOf({ limit: input.limit });
  if (isResponse(page)) return page;
  const identifier = input.identifier.trim();
  const effective = types ?? allowed;
  const nameTypes = await nameSearchableTypes(effective, userId, safe);
  const matchFields = nameTypes.length > 0 ? ENTITY_ID_AND_NAME_FIELDS : ENTITY_ID_FIELDS;
  // An exact entity id names a record: its resolved type decides, and an
  // out-of-scope one answers the same not-found as a missing one.
  // An id-shaped identifier is an exact-id lookup even when nothing matches,
  // so a missing id answers exactly like an out-of-scope one.
  const byId = await resolveRoot(db, identifier, userId);
  if (byId || ENTITY_ID_SHAPE.test(identifier)) {
    const authorized = await authorizeNamedEntity(db, identifier, userId, allowed);
    if (isResponse(authorized)) return authorized;
    if (types && !types.includes(authorized.entity_type)) return notFound();
    return {
      status: 200,
      body: {
        entities: [await projectEntity(db, authorized, userId, safe)],
        total: 1,
        match_mode: "direct",
        scoped_match_fields: matchFields,
        scoped_name_match_types: nameTypes,
      },
    };
  }
  let entities: Awaited<ReturnType<typeof projectEntity>>[] = [];
  let total = 0;
  if (nameTypes.length > 0) {
    const cte = taintedCte(userId, allowed);
    const where = `e.user_id = ? AND e.merged_to_entity_id IS NULL
         AND e.entity_type IN (${placeholders(nameTypes)})
         AND e.id NOT IN (SELECT root FROM tainted)`;
    const candidates = (await db
      .prepare(
        `${cte.sql} SELECT e.id, e.entity_type, e.canonical_name, e.merged_to_entity_id
         FROM entities e
         WHERE ${where}
         ORDER BY e.entity_type ASC, e.id ASC`
      )
      .all(...cte.params, userId, ...nameTypes)) as EntityRow[];
    // Exact match on the name as returned (identifier-shaped text replaced), so
    // hidden text cannot change which records match; the total counts every
    // match before the limit.
    const matched = candidates.filter((row) => nameMatches(row.canonical_name, identifier, true));
    total = matched.length;
    entities = [];
    for (const row of matched.slice(0, page.limit)) {
      entities.push(await projectEntity(db, row, userId, safe));
    }
  }
  return {
    status: 200,
    body: {
      entities,
      total,
      match_mode: entities.length > 0 ? "direct" : "none",
      scoped_match_fields: matchFields,
      scoped_name_match_types: nameTypes,
    },
  };
}

interface RelationshipRow {
  relationship_key: string;
  relationship_type: string;
  source_entity_id: string;
  target_entity_id: string;
}

function projectRelationshipKey(row: RelationshipRow): string {
  const source = "\u0001";
  const target = "\u0002";
  const masked = row.relationship_key
    .split(row.source_entity_id)
    .join(source)
    .split(row.target_entity_id)
    .join(target);
  return redactIds(masked)
    .split(source)
    .join(row.source_entity_id)
    .split(target)
    .join(row.target_entity_id);
}

function projectRelationship(row: RelationshipRow) {
  return {
    relationship_key: projectRelationshipKey(row),
    relationship_type: redactIds(row.relationship_type),
    source_entity_id: row.source_entity_id,
    target_entity_id: row.target_entity_id,
  };
}

/** Both endpoints and every relationship observation must remain in scope. */
function scopedRelationshipWhere(allowed: string[]): string {
  const endpoint = (column: string) => `EXISTS (
      SELECT 1 FROM entities e WHERE e.id = r.${column} AND e.user_id = r.user_id
        AND e.merged_to_entity_id IS NULL AND e.entity_type IN (${placeholders(allowed)})
        AND e.id NOT IN (SELECT root FROM tainted))`;
  return `${endpoint("source_entity_id")} AND ${endpoint("target_entity_id")}
    AND EXISTS (SELECT 1 FROM relationship_observations ro
      WHERE ro.relationship_key = r.relationship_key AND ro.user_id = r.user_id)
    AND NOT EXISTS (SELECT 1 FROM relationship_observations ro
      WHERE ro.relationship_key = r.relationship_key AND ro.user_id = r.user_id
        AND (ro.source_entity_id <> r.source_entity_id
          OR ro.target_entity_id <> r.target_entity_id))`;
}

async function scopedRelationships(
  db: Sql,
  input: Record<string, unknown>,
  userId: string,
  allowed: string[],
  namedKey?: string,
  opts: { single?: boolean; requireFilter?: boolean; post?: boolean } = {}
): Promise<ScopedReadResponse> {
  const single = opts.single === true;
  const unknown = onlyKnownKeys(input, [
    "entity_id",
    "relationship_type",
    "source_entity_id",
    "target_entity_id",
    "direction",
    "limit",
    "offset",
  ]);
  if (unknown) return unknown;
  const page = pageOf(input);
  if (isResponse(page)) return page;
  for (const key of ["entity_id", "relationship_type", "source_entity_id", "target_entity_id"]) {
    if (input[key] !== undefined && (typeof input[key] !== "string" || !input[key]))
      return badRequest(`${key} must be a nonempty string`);
  }
  if (
    opts.requireFilter &&
    !["entity_id", "source_entity_id", "target_entity_id", "relationship_type"].some(
      (key) => input[key] !== undefined
    )
  )
    return badRequest(
      "At least one of entity_id, source_entity_id, target_entity_id or relationship_type is required"
    );
  const direction = input.direction ?? "both";
  if (!["inbound", "outbound", "incoming", "outgoing", "both"].includes(direction as string))
    return badRequest("direction must be inbound, outbound, incoming, outgoing or both");
  // Named roots are indistinguishable from missing roots if excluded.
  if (input.entity_id !== undefined) {
    const root = await authorizeNamedEntity(db, input.entity_id, userId, allowed);
    if (isResponse(root)) return root;
    input = { ...input, entity_id: root.id };
  }
  const cte = taintedCte(userId, allowed);
  const predicates = ["r.user_id = ?", "r.is_live = 1", scopedRelationshipWhere(allowed)];
  const params: unknown[] = [userId, ...allowed, ...allowed];
  if (namedKey !== undefined) {
    predicates.push("r.relationship_key = ?");
    params.push(namedKey);
  }
  if (input.entity_id) {
    if (direction === "incoming" || direction === "inbound") {
      predicates.push("r.target_entity_id = ?");
      params.push(input.entity_id);
    } else if (direction === "outgoing" || direction === "outbound") {
      predicates.push("r.source_entity_id = ?");
      params.push(input.entity_id);
    } else {
      predicates.push("(r.source_entity_id = ? OR r.target_entity_id = ?)");
      params.push(input.entity_id, input.entity_id);
    }
  }
  for (const key of ["relationship_type", "source_entity_id", "target_entity_id"]) {
    if (input[key]) {
      predicates.push(`r.${key} = ?`);
      params.push(input[key]);
    }
  }
  const base = `${cte.sql} SELECT`;
  const from = `FROM relationship_snapshots r WHERE ${predicates.join(" AND ")}`;
  if (namedKey !== undefined || single) {
    const row = (await db
      .prepare(
        `${base} r.relationship_key, r.relationship_type,
      r.source_entity_id, r.target_entity_id ${from} LIMIT 1`
      )
      .get(...cte.params, ...params)) as RelationshipRow | undefined;
    return row ? { status: 200, body: projectRelationship(row) } : notFound();
  }
  const count = (await db
    .prepare(`${base} COUNT(*) AS total ${from}`)
    .get(...cte.params, ...params)) as { total: number } | undefined;
  if (!count || typeof count.total !== "number")
    throw new Error("scoped relationship count unavailable");
  const rows = (await db
    .prepare(
      `${base} r.relationship_key, r.relationship_type,
    r.source_entity_id, r.target_entity_id ${from}
    ORDER BY r.last_observation_at DESC, r.relationship_key ASC LIMIT ? OFFSET ?`
    )
    .all(...cte.params, ...params, page.limit, page.offset)) as RelationshipRow[];
  return {
    status: 200,
    body: {
      relationships: rows.map(projectRelationship),
      ...(opts.post ? { total_count: count.total } : {}),
      total: count.total,
      limit: page.limit,
      offset: page.offset,
    },
  };
}

async function scopedRelatedEntities(
  db: Sql,
  input: Record<string, unknown>,
  userId: string,
  allowed: string[],
  safe: SafeFieldSets
): Promise<ScopedReadResponse> {
  const unknown = onlyKnownKeys(input, [
    "entity_id",
    "relationship_types",
    "direction",
    "max_hops",
    "include_entities",
    "at",
    "at_ingested",
  ]);
  if (unknown) return unknown;
  if (input.at !== undefined || input.at_ingested !== undefined)
    return refused("As-of relationship reads are not available with this sign-in");
  const root = await authorizeNamedEntity(db, input.entity_id, userId, allowed);
  if (isResponse(root)) return root;
  const direction = input.direction ?? "both";
  if (!["both", "outbound", "inbound"].includes(direction as string))
    return badRequest("Invalid direction");
  const hops = input.max_hops ?? 1;
  if (typeof hops !== "number" || !Number.isInteger(hops) || hops < 1 || hops > 10)
    return badRequest("max_hops must be an integer from 1 to 10");
  const includeEntities = input.include_entities ?? true;
  if (typeof includeEntities !== "boolean") return badRequest("include_entities must be boolean");
  const types = input.relationship_types;
  if (
    types !== undefined &&
    (!Array.isArray(types) || !types.every((type) => typeof type === "string" && type.length > 0))
  )
    return badRequest("relationship_types must be an array of names");
  const requested = types as string[] | undefined;
  const cte = taintedCte(userId, allowed);
  const visited = new Set([root.id]);
  const related = new Set<string>();
  const edges = new Map<string, RelationshipRow>();
  let frontier = [root.id];
  for (let hop = 0; hop < hops && frontier.length > 0; hop++) {
    const next = new Set<string>();
    for (const id of frontier) {
      const directionSql =
        direction === "outbound"
          ? "r.source_entity_id = ?"
          : direction === "inbound"
            ? "r.target_entity_id = ?"
            : "(r.source_entity_id = ? OR r.target_entity_id = ?)";
      const params: unknown[] = [
        userId,
        ...allowed,
        ...allowed,
        ...(direction === "both" ? [id, id] : [id]),
      ];
      const typeSql = requested?.length
        ? ` AND r.relationship_type IN (${placeholders(requested)})`
        : "";
      const rows = (await db
        .prepare(
          `${cte.sql} SELECT r.relationship_key, r.relationship_type,
        r.source_entity_id, r.target_entity_id FROM relationship_snapshots r
        WHERE r.user_id = ? AND r.is_live = 1 AND ${scopedRelationshipWhere(allowed)}
          AND ${directionSql}${typeSql} ORDER BY r.relationship_key ASC`
        )
        .all(
          ...cte.params,
          ...params,
          ...(requested?.length ? requested : [])
        )) as RelationshipRow[];
      for (const row of rows) {
        edges.set(row.relationship_key, row);
        const other = row.source_entity_id === id ? row.target_entity_id : row.source_entity_id;
        if (!visited.has(other)) {
          visited.add(other);
          related.add(other);
          next.add(other);
        }
      }
    }
    frontier = [...next].sort();
  }
  const entities = [];
  if (includeEntities) {
    for (const id of [...related].sort()) {
      const row = await authorizeNamedEntity(db, id, userId, allowed);
      if (isResponse(row)) throw new Error("scoped traversal changed during read");
      entities.push(await projectEntity(db, row, userId, safe));
    }
  }
  return {
    status: 200,
    body: {
      relationships: [...edges.values()]
        .sort((a, b) => a.relationship_key.localeCompare(b.relationship_key))
        .map(projectRelationship),
      entities,
    },
  };
}

interface TimelineRow {
  id: string;
  event_type: string;
  event_timestamp: string;
  entity_id: string;
}

function projectTimeline(row: TimelineRow) {
  return {
    id: row.id,
    event_type: redactIds(row.event_type),
    event_timestamp: row.event_timestamp,
    entity_id: row.entity_id,
  };
}

async function scopedTimeline(
  db: Sql,
  input: Record<string, unknown>,
  userId: string,
  allowed: string[],
  namedId?: string
): Promise<ScopedReadResponse> {
  const unknown = onlyKnownKeys(input, [
    "entity_id",
    "event_type",
    "start_date",
    "end_date",
    "limit",
    "offset",
  ]);
  if (unknown) return unknown;
  const page = pageOf(input);
  if (isResponse(page)) return page;
  for (const key of ["entity_id", "event_type", "start_date", "end_date"]) {
    if (input[key] !== undefined && (typeof input[key] !== "string" || !input[key]))
      return badRequest(`${key} must be a nonempty string`);
  }
  if (input.entity_id !== undefined) {
    const root = await authorizeNamedEntity(db, input.entity_id, userId, allowed);
    if (isResponse(root)) return root;
    input = { ...input, entity_id: root.id };
  }
  const cte = taintedCte(userId, allowed);
  const predicates = [
    "t.user_id = ?",
    `EXISTS (SELECT 1 FROM entities e WHERE e.id = t.entity_id AND e.user_id = t.user_id
      AND e.merged_to_entity_id IS NULL AND e.entity_type IN (${placeholders(allowed)})
      AND e.id NOT IN (SELECT root FROM tainted))`,
    // The graph owner must hold the source; an event with none, or someone
    // else's, cannot be decided and is omitted.
    `EXISTS (SELECT 1 FROM sources s WHERE s.id = t.source_id AND s.user_id = t.user_id)`,
  ];
  const params: unknown[] = [userId, ...allowed];
  if (namedId !== undefined) {
    predicates.push("t.id = ?");
    params.push(namedId);
  }
  for (const [field, column, op] of [
    ["entity_id", "entity_id", "="],
    ["event_type", "event_type", "="],
    ["start_date", "event_timestamp", ">="],
    ["end_date", "event_timestamp", "<="],
  ]) {
    if (input[field] !== undefined) {
      predicates.push(`t.${column} ${op} ?`);
      params.push(input[field]);
    }
  }
  const from = `FROM timeline_events t WHERE ${predicates.join(" AND ")}`;
  const select = `${cte.sql} SELECT`;
  if (namedId !== undefined) {
    const row = (await db
      .prepare(`${select} t.id, t.event_type, t.event_timestamp, t.entity_id ${from} LIMIT 1`)
      .get(...cte.params, ...params)) as TimelineRow | undefined;
    return row ? { status: 200, body: { event: projectTimeline(row) } } : notFound();
  }
  const count = (await db
    .prepare(`${select} COUNT(*) AS total ${from}`)
    .get(...cte.params, ...params)) as { total: number } | undefined;
  if (!count || typeof count.total !== "number")
    throw new Error("scoped timeline count unavailable");
  const rows = (await db
    .prepare(
      `${select} t.id, t.event_type, t.event_timestamp, t.entity_id ${from}
    ORDER BY t.event_timestamp DESC, t.id ASC LIMIT ? OFFSET ?`
    )
    .all(...cte.params, ...params, page.limit, page.offset)) as TimelineRow[];
  return {
    status: 200,
    body: {
      events: rows.map(projectTimeline),
      total: count.total,
      limit: page.limit,
      offset: page.offset,
    },
  };
}

/**
 * Answer one scoped read. The caller has already resolved `principal` from
 * the stored grant row and confirmed {@link isScopedEntityReadRoute}.
 */
export async function handleScopedEntityRead(
  principal: ScopedReadPrincipal,
  request: ScopedReadRequest
): Promise<ScopedReadResponse> {
  let allowed: string[];
  let safe: SafeFieldSets;
  try {
    allowed = allowlistOf(principal);
    safe = safeFieldsOf(principal, allowed);
  } catch {
    return refused();
  }
  const userId = principal.graphOwner;
  const db = await getDb();
  const { method, path } = request;
  let body: Record<string, unknown> = {};
  if (method === "POST") {
    // A non-object body is malformed input, never an empty request.
    if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
      return badRequest("Request body must be a JSON object");
    }
    body = request.body as Record<string, unknown>;
  }

  if (method === "GET" && path === "/entities") {
    return listEntities(db, request.query, userId, allowed, safe);
  }
  if (method === "POST" && path === "/entities/query") {
    return listEntities(db, body, userId, allowed, safe);
  }
  if (method === "GET" && path === "/observations") {
    return listScopedObservations(db, request.query, userId, allowed, safe);
  }
  if (method === "POST" && (path === "/list_observations" || path === "/observations/query")) {
    return listScopedObservations(db, body, userId, allowed, safe);
  }
  if (method === "POST" && path === "/retrieve_entity_by_identifier") {
    return retrieveByIdentifier(db, body, userId, allowed, safe);
  }
  if (method === "POST" && path === "/get_entity_snapshot") {
    const unknown = onlyKnownKeys(body, ["entity_id"]);
    if (unknown) return unknown;
    const root = await authorizeNamedEntity(db, body.entity_id, userId, allowed);
    if (isResponse(root)) return root;
    return { status: 200, body: await projectEntity(db, root, userId, safe) };
  }
  if (method === "POST" && path === "/get_field_provenance") {
    // Provenance exposes source ids, hashes, sizes and timestamps, so it is
    // refused for every in-scope record; out-of-scope and missing records
    // answer the generic not-found, as on every named lookup.
    const root = await authorizeNamedEntity(db, body.entity_id, userId, allowed);
    if (isResponse(root)) return root;
    return refused("Field provenance is not readable with this sign-in");
  }
  if (method === "GET" && path === "/relationships") {
    // The route's own filters only; `entity_id` and `direction` belong to the POST list.
    const unknown = onlyKnownKeys(request.query, [
      "relationship_type",
      "source_entity_id",
      "target_entity_id",
      "limit",
      "offset",
    ]);
    if (unknown) return unknown;
    return scopedRelationships(db, request.query, userId, allowed);
  }
  if (method === "POST" && path === "/list_relationships") {
    return scopedRelationships(db, body, userId, allowed, undefined, {
      requireFilter: true,
      post: true,
    });
  }
  if (method === "POST" && path === "/retrieve_related_entities") {
    return scopedRelatedEntities(db, body, userId, allowed, safe);
  }
  if (method === "GET" && path === "/timeline") {
    return scopedTimeline(db, request.query, userId, allowed);
  }
  const relationshipMatch = method === "GET" ? RELATIONSHIP_ID_ROUTE.exec(path) : null;
  if (relationshipMatch) {
    const unknown = onlyKnownKeys(request.query, []);
    if (unknown) return unknown;
    return scopedRelationships(db, {}, userId, allowed, decodeURIComponent(relationshipMatch[1]));
  }
  if (method === "POST" && path === "/relationships/snapshot") {
    const unknown = onlyKnownKeys(body, [
      "relationship_type",
      "source_entity_id",
      "target_entity_id",
    ]);
    if (unknown) return unknown;
    if (
      ![body.relationship_type, body.source_entity_id, body.target_entity_id].every(
        (value) => typeof value === "string" && value.length > 0
      )
    )
      return badRequest("Relationship endpoints and type are required");
    // Named by its endpoints and type, as stored; never by a rebuilt key.
    const found = await scopedRelationships(
      db,
      {
        relationship_type: body.relationship_type,
        source_entity_id: body.source_entity_id,
        target_entity_id: body.target_entity_id,
      },
      userId,
      allowed,
      undefined,
      { single: true }
    );
    // The documented wrapper; contributing observations carry source records
    // and metadata, so none is returned.
    return found.status === 200
      ? { status: 200, body: { snapshot: found.body, observations: [] } }
      : found;
  }
  const timelineMatch = method === "GET" ? TIMELINE_ID_ROUTE.exec(path) : null;
  if (timelineMatch) {
    const unknown = onlyKnownKeys(request.query, []);
    if (unknown) return unknown;
    return scopedTimeline(db, {}, userId, allowed, decodeURIComponent(timelineMatch[1]));
  }
  const match = method === "GET" ? ENTITY_ID_ROUTE.exec(path) : null;
  if (match) {
    let entityId: string;
    try {
      entityId = decodeURIComponent(match[1]);
    } catch {
      return badRequest("Malformed entity id");
    }
    const view = match[2];
    const unknown = onlyKnownKeys(
      request.query,
      view === "observations"
        ? ["limit", "offset"]
        : view === "relationships"
          ? ["expand_entities"]
          : []
    );
    if (unknown) return unknown;
    const root = await authorizeNamedEntity(db, entityId, userId, allowed);
    if (isResponse(root)) return root;
    if (view === undefined)
      return { status: 200, body: await projectEntity(db, root, userId, safe) };
    if (view === "observations") {
      const page = pageOf(request.query);
      if (isResponse(page)) return page;
      return listChainObservations(db, root, userId, page, allowed, safe);
    }
    if (view === "relationships") {
      const { expand_entities: expand, ...rest } = request.query;
      if (
        expand !== undefined &&
        expand !== "true" &&
        expand !== "false" &&
        expand !== true &&
        expand !== false
      )
        return badRequest("expand_entities must be true or false");
      // The documented route has no paging controls, so return every allowed edge.
      const rows: Array<Record<string, unknown>> = [];
      let total = 0;
      for (let offset = 0; ; offset += 500) {
        const listed = await scopedRelationships(
          db,
          { ...rest, entity_id: root.id, limit: 500, offset },
          userId,
          allowed
        );
        if (listed.status !== 200) return listed;
        const pageBody = listed.body as {
          relationships: Array<Record<string, unknown>>;
          total: number;
        };
        rows.push(...pageBody.relationships);
        total = pageBody.total;
        if (pageBody.relationships.length < 500 || rows.length >= total) break;
      }
      const related: Record<string, unknown> = {};
      let decorated = rows;
      if (expand === "true" || expand === true) {
        const brief = async (id: string) => {
          const row = await authorizeNamedEntity(db, id, userId, allowed);
          if (isResponse(row)) throw new Error("scoped relationship endpoint changed during read");
          related[id] = {
            entity_id: row.id,
            entity_type: row.entity_type,
            canonical_name:
              row.canonical_name === null ||
              !(await canonicalNameExposable(row.entity_type, userId, safe))
                ? null
                : redactIds(row.canonical_name),
          };
          return related[id] as { entity_type: string; canonical_name: string | null };
        };
        decorated = [];
        for (const edge of rows) {
          const source = await brief(edge.source_entity_id as string);
          const target = await brief(edge.target_entity_id as string);
          decorated.push({
            ...edge,
            source_entity_name: source.canonical_name,
            target_entity_name: target.canonical_name,
            source_entity_type: source.entity_type,
            target_entity_type: target.entity_type,
          });
        }
      }
      return {
        status: 200,
        body: {
          outgoing: decorated.filter((edge) => edge.source_entity_id === root.id),
          incoming: decorated.filter((edge) => edge.target_entity_id === root.id),
          relationships: decorated,
          ...(expand === "true" || expand === true ? { related_entities: related } : {}),
          total,
        },
      };
    }
    // Markdown has no scoped response contract in the OpenAPI document yet, and
    // HTML renders a stored page whose embedded records cannot yet be checked
    // against the allowlist, so both are refused even for an allowed type.
    if (view === "markdown") return refused("Markdown is not readable with this sign-in");
    return refused("Rendered pages are not readable with this sign-in");
  }
  return refused();
}
