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
 * - A named record outside the allowlist, or tainted, is 403. A request that
 *   names any type outside the allowlist is 403, even beside allowed types.
 * - Untyped lists and search filter tainted and excluded records inside the
 *   SQL query, before count, order and pagination.
 *
 * Every unrecognized request parameter, every route not listed here, and every
 * missing or unreadable piece of scope data is refused. Enforcement does not
 * read NEOTOMA_ENFORCE_AGENT_RETRIEVE.
 */

import { getDb } from "../repositories/db/connection.js";
import type { ScopedReadPrincipal } from "./scoped_read_connection.js";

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
}

type Sql = Awaited<ReturnType<typeof getDb>>;

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

function refused(
  message = "This record type is not readable with this sign-in"
): ScopedReadResponse {
  return {
    status: 403,
    body: { error_code: SCOPED_REFUSAL_CODE, message },
  };
}

function notFound(message = "Entity not found"): ScopedReadResponse {
  return { status: 404, body: { error_code: "RESOURCE_NOT_FOUND", message } };
}

function badRequest(message: string): ScopedReadResponse {
  return { status: 400, body: { error_code: "VALIDATION_ERROR", message } };
}

/** Routes a scoped principal may reach. Anything else stays refused by the gate. */
const ENTITY_ID_ROUTE = /^\/entities\/([^/]+)(?:\/(observations|markdown|html))?$/;

export function isScopedEntityReadRoute(method: string, path: string): boolean {
  if (method === "GET" && (path === "/entities" || path === "/observations")) return true;
  if (method === "GET" && ENTITY_ID_ROUTE.test(path)) return true;
  if (
    method === "POST" &&
    [
      "/entities/query",
      "/get_entity_snapshot",
      "/retrieve_entity_by_identifier",
      "/list_observations",
      "/observations/query",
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
function allowlistOf(principal: ScopedReadPrincipal): string[] {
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

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

/**
 * CTE naming every chain root of the owner's graph that is out of scope.
 * `chain(member, root)` pairs each entity with itself and every entity it is
 * merged into, at any depth (UNION de-duplicates, so a cycle terminates).
 * A root is tainted when any member of its chain has an excluded type or any
 * observation recorded against a member has an excluded type. Observations
 * are matched on entity id regardless of owner, which can only taint more.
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
          WHERE o.entity_type IS NULL OR o.entity_type NOT IN (${inAllowed})
      )`,
    params: [userId, ...allowed, ...allowed],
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
 * response to send: 404 when the owner has no such entity, 403 when the
 * resolved chain is outside the allowlist.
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
  if (!allowed.includes(root.entity_type)) return refused();
  if (await isTainted(db, root.id, userId, allowed)) return refused();
  return root;
}

function isResponse(value: unknown): value is ScopedReadResponse {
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
  if (named.some((type) => !allowed.includes(type as string))) return refused();
  return [...new Set(named as string[])].sort();
}

function pageOf(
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
function onlyKnownKeys(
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
  const snapshot = parseJson(row?.snapshot);
  return {
    snapshot:
      snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
        ? (snapshot as Record<string, unknown>)
        : {},
    schema_version: typeof row?.schema_version === "string" ? row.schema_version : "1.0",
    computed_at: typeof row?.computed_at === "string" ? row.computed_at : null,
    observation_count: typeof row?.observation_count === "number" ? row.observation_count : 0,
    last_observation_at:
      typeof row?.last_observation_at === "string" ? row.last_observation_at : null,
  };
}

/** Source-free entity projection: no provenance, source ids or owner id. */
async function projectEntity(db: Sql, row: EntityRow, userId: string) {
  const snap = await snapshotOf(db, row.id, userId);
  return {
    entity_id: row.id,
    entity_type: row.entity_type,
    canonical_name: row.canonical_name,
    snapshot: snap.snapshot,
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

function projectObservation(row: ObservationRow) {
  return {
    id: row.id,
    entity_id: row.entity_id,
    entity_type: row.entity_type,
    observed_at: row.observed_at,
    fields: parseJson(row.fields) ?? {},
  };
}

async function listEntities(
  db: Sql,
  input: Record<string, unknown>,
  userId: string,
  allowed: string[]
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
  if (search) {
    // Matches the canonical name only; stored field text is not searchable
    // until per-field read limits ship.
    where.push("LOWER(e.canonical_name) LIKE ? ESCAPE '\\'");
    params.push(`%${search.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }
  const whereSql = where.join(" AND ");
  const countRow = (await db
    .prepare(`${cte.sql} SELECT COUNT(*) AS total FROM entities e WHERE ${whereSql}`)
    .get(...cte.params, ...params)) as { total?: number } | undefined;
  if (!countRow || typeof countRow.total !== "number") {
    throw new Error("scoped entity count unavailable");
  }
  const rows = (await db
    .prepare(
      `${cte.sql} SELECT e.id, e.entity_type, e.canonical_name, e.merged_to_entity_id
       FROM entities e WHERE ${whereSql}
       ORDER BY e.entity_type ASC, e.canonical_name ASC, e.id ASC LIMIT ? OFFSET ?`
    )
    .all(...cte.params, ...params, page.limit, page.offset)) as EntityRow[];
  const entities = [];
  for (const row of rows) entities.push(await projectEntity(db, row, userId));
  return {
    status: 200,
    body: { entities, total: countRow.total, limit: page.limit, offset: page.offset },
  };
}

async function listChainObservations(
  db: Sql,
  root: EntityRow,
  userId: string,
  page: { limit: number; offset: number }
): Promise<ScopedReadResponse> {
  const members = await chainMembers(db, root.id, userId);
  const inMembers = placeholders(members);
  const countRow = (await db
    .prepare(`SELECT COUNT(*) AS total FROM observations WHERE entity_id IN (${inMembers})`)
    .get(...members)) as { total?: number } | undefined;
  if (!countRow || typeof countRow.total !== "number") {
    throw new Error("scoped observation count unavailable");
  }
  const rows = (await db
    .prepare(
      `SELECT id, entity_id, entity_type, observed_at, fields FROM observations
       WHERE entity_id IN (${inMembers})
       ORDER BY observed_at DESC, id ASC LIMIT ? OFFSET ?`
    )
    .all(...members, page.limit, page.offset)) as ObservationRow[];
  return {
    status: 200,
    body: {
      entity_id: root.id,
      observations: rows.map(projectObservation),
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
  allowed: string[]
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
    if (types && !types.includes(root.entity_type)) return refused();
    return listChainObservations(db, root, userId, page);
  }
  const effective = types ?? allowed;
  const cte = taintedCte(userId, allowed);
  // Root of every observed entity, owner-scoped; untainted, allowed roots only.
  const scopedSql = `${cte.sql},
    observed_root(member, root) AS (
      SELECT c.member, c.root FROM chain c JOIN entities r ON r.id = c.root
        WHERE r.merged_to_entity_id IS NULL AND r.user_id = ?
          AND r.entity_type IN (${placeholders(effective)})
          AND c.root NOT IN (SELECT root FROM tainted)
    )`;
  const params = [...cte.params, userId, ...effective];
  const countRow = (await db
    .prepare(
      `${scopedSql} SELECT COUNT(*) AS total FROM observations o
       WHERE o.user_id = ? AND o.entity_id IN (SELECT member FROM observed_root)`
    )
    .get(...params, userId)) as { total?: number } | undefined;
  if (!countRow || typeof countRow.total !== "number") {
    throw new Error("scoped observation count unavailable");
  }
  const rows = (await db
    .prepare(
      `${scopedSql} SELECT o.id, o.entity_id, o.entity_type, o.observed_at, o.fields
       FROM observations o
       WHERE o.user_id = ? AND o.entity_id IN (SELECT member FROM observed_root)
       ORDER BY o.observed_at DESC, o.id ASC LIMIT ? OFFSET ?`
    )
    .all(...params, userId, page.limit, page.offset)) as ObservationRow[];
  return {
    status: 200,
    body: {
      observations: rows.map(projectObservation),
      total: countRow.total,
      limit: page.limit,
      offset: page.offset,
    },
  };
}

async function retrieveByIdentifier(
  db: Sql,
  input: Record<string, unknown>,
  userId: string,
  allowed: string[]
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
  // An exact entity id names a record: its resolved type decides (403 when out).
  const byId = await resolveRoot(db, identifier, userId);
  if (byId) {
    const authorized = await authorizeNamedEntity(db, identifier, userId, allowed);
    if (isResponse(authorized)) return authorized;
    if (types && !types.includes(authorized.entity_type)) return refused();
    return {
      status: 200,
      body: { entities: [await projectEntity(db, authorized, userId)], total: 1 },
    };
  }
  const effective = types ?? allowed;
  const cte = taintedCte(userId, allowed);
  const rows = (await db
    .prepare(
      `${cte.sql} SELECT e.id, e.entity_type, e.canonical_name, e.merged_to_entity_id
       FROM entities e
       WHERE e.user_id = ? AND e.merged_to_entity_id IS NULL
         AND e.entity_type IN (${placeholders(effective)})
         AND e.id NOT IN (SELECT root FROM tainted)
         AND LOWER(e.canonical_name) = ?
       ORDER BY e.entity_type ASC, e.id ASC LIMIT ?`
    )
    .all(...cte.params, userId, ...effective, identifier.toLowerCase(), page.limit)) as EntityRow[];
  const entities = [];
  for (const row of rows) entities.push(await projectEntity(db, row, userId));
  return { status: 200, body: { entities, total: entities.length } };
}

async function renderMarkdown(
  db: Sql,
  root: EntityRow,
  userId: string
): Promise<ScopedReadResponse> {
  const snap = await snapshotOf(db, root.id, userId);
  // Field order follows the snapshot's own keys; schema reads are a later unit.
  const { renderEntityMarkdown } = await import("./canonical_markdown.js");
  const markdown = renderEntityMarkdown(
    {
      entity_id: root.id,
      entity_type: root.entity_type,
      schema_version: snap.schema_version,
      snapshot: snap.snapshot,
      computed_at: snap.computed_at,
      observation_count: snap.observation_count,
      last_observation_at: snap.last_observation_at,
    },
    undefined
  );
  return { status: 200, body: markdown, contentType: "text/markdown; charset=utf-8" };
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
  try {
    allowed = allowlistOf(principal);
  } catch {
    return refused();
  }
  const userId = principal.graphOwner;
  const db = await getDb();
  const body =
    request.body && typeof request.body === "object" && !Array.isArray(request.body)
      ? (request.body as Record<string, unknown>)
      : {};
  const { method, path } = request;

  if (method === "GET" && path === "/entities") {
    return listEntities(db, request.query, userId, allowed);
  }
  if (method === "POST" && path === "/entities/query") {
    return listEntities(db, body, userId, allowed);
  }
  if (method === "GET" && path === "/observations") {
    return listScopedObservations(db, request.query, userId, allowed);
  }
  if (method === "POST" && (path === "/list_observations" || path === "/observations/query")) {
    return listScopedObservations(db, body, userId, allowed);
  }
  if (method === "POST" && path === "/retrieve_entity_by_identifier") {
    return retrieveByIdentifier(db, body, userId, allowed);
  }
  if (method === "POST" && path === "/get_entity_snapshot") {
    const unknown = onlyKnownKeys(body, ["entity_id"]);
    if (unknown) return unknown;
    const root = await authorizeNamedEntity(db, body.entity_id, userId, allowed);
    if (isResponse(root)) return root;
    return { status: 200, body: await projectEntity(db, root, userId) };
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
      view === "observations" ? ["limit", "offset"] : []
    );
    if (unknown) return unknown;
    const root = await authorizeNamedEntity(db, entityId, userId, allowed);
    if (isResponse(root)) return root;
    if (view === undefined) return { status: 200, body: await projectEntity(db, root, userId) };
    if (view === "observations") {
      const page = pageOf(request.query);
      if (isResponse(page)) return page;
      return listChainObservations(db, root, userId, page);
    }
    if (view === "markdown") return renderMarkdown(db, root, userId);
    // HTML renders a stored page whose embedded records cannot yet be checked
    // against the allowlist, so it is refused even for an allowed type.
    return refused("Rendered pages are not readable with this sign-in");
  }
  return refused();
}
