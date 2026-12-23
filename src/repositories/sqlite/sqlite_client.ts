import type { DbConnection, DbDatabase } from "../db/driver.js";
import { STORE_CONDITION_KEYS_SCHEMA } from "../db/store_condition_schema.js";
import { logger } from "../../utils/logger.js";
import { runtimeEnv } from "../../config_embedded.js";

/**
 * Milliseconds a SQLite connection waits for a contended lock before failing
 * with SQLITE_BUSY. better-sqlite3 defaults to 0 (fail immediately), which
 * surfaces as a hard error the moment a second process (a backup job, a
 * migration, an instance-per-tenant host running an out-of-band task) touches
 * the write lock. A non-zero busy_timeout makes that case degrade to a short
 * wait-and-retry instead. Override via NEOTOMA_SQLITE_BUSY_TIMEOUT_MS; default
 * 5000ms. See docs/infrastructure/multi_tenant_deployment_topology.md.
 */
export const SQLITE_BUSY_TIMEOUT_MS = Math.max(
  0,
  Number.parseInt(runtimeEnv().NEOTOMA_SQLITE_BUSY_TIMEOUT_MS || "", 10) || 5000
);

function isSqliteBusyError(error: unknown): boolean {
  const code = (error as { code?: string } | undefined)?.code;
  return code === "SQLITE_BUSY" || code === "SQLITE_BUSY_SNAPSHOT";
}

/**
 * Retry `fn` while it keeps throwing SQLITE_BUSY/SQLITE_BUSY_SNAPSHOT, up to
 * `SQLITE_BUSY_TIMEOUT_MS`. Any other error rethrows immediately and is never
 * retried, so a real problem (corruption, permissions) surfaces as-is instead
 * of being masked as transient lock contention.
 *
 * Needed specifically for `PRAGMA journal_mode = WAL` on a brand-new DB file:
 * switching journal mode rewrites the file header and briefly needs the
 * write lock, so two processes racing to first-touch-open the same fresh
 * file can have one throw SQLITE_BUSY on this very first statement — before
 * `busy_timeout` (set moments later on that same connection) has had any
 * chance to cover it, since the failing call happens ahead of that pragma.
 * See #1927.
 */
async function retryOnBusy<T>(fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + SQLITE_BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (!isSqliteBusyError(error) || Date.now() >= deadline) {
        throw error;
      }
    }
  }
}

/**
 * Apply the connection PRAGMAs every Neotoma SQLite handle needs: WAL for
 * concurrent readers alongside a single writer, foreign-key enforcement, and a
 * busy_timeout so lock contention waits rather than throwing immediately.
 * journal_mode is retried on SQLITE_BUSY in its own right (see retryOnBusy)
 * since on a brand-new file it can throw before busy_timeout — set after it,
 * same as before this fix — has taken effect on this connection.
 */
export async function applyConnectionPragmas(db: DbDatabase): Promise<void> {
  await retryOnBusy(() => db.pragma("journal_mode = WAL"));
  await db.pragma("foreign_keys = ON");
  await db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
}

const SCHEMA_STATEMENTS = [
  STORE_CONDITION_KEYS_SCHEMA,
  `CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    content_hash TEXT,
    mime_type TEXT,
    storage_url TEXT,
    file_size INTEGER,
    original_filename TEXT,
    source_type TEXT,
    provenance TEXT,
    created_at TEXT,
    idempotency_key TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS interpretations (
    id TEXT PRIMARY KEY,
    source_id TEXT,
    interpretation_config TEXT,
    status TEXT,
    started_at TEXT,
    completed_at TEXT,
    observations_created INTEGER,
    user_id TEXT,
    created_at TEXT,
    error_message TEXT,
    unknown_fields_count INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS observations (
    id TEXT PRIMARY KEY,
    entity_id TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    schema_version TEXT NOT NULL,
    source_id TEXT,
    interpretation_id TEXT,
    observed_at TEXT NOT NULL,
    specificity_score REAL,
    source_priority INTEGER,
    observation_source TEXT,
    fields TEXT,
    created_at TEXT,
    user_id TEXT,
    idempotency_key TEXT,
    canonical_hash TEXT,
    identity_basis TEXT,
    identity_rule TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS entity_snapshots (
    entity_id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    schema_version TEXT NOT NULL,
    canonical_name TEXT,
    snapshot TEXT,
    computed_at TEXT,
    observation_count INTEGER,
    last_observation_at TEXT,
    provenance TEXT,
    user_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS entities (
    id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    canonical_name TEXT NOT NULL,
    aliases TEXT,
    created_at TEXT,
    updated_at TEXT,
    user_id TEXT,
    first_seen_at TEXT,
    last_seen_at TEXT,
    merged_to_entity_id TEXT,
    merged_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS timeline_events (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    event_timestamp TEXT NOT NULL,
    event_date TEXT,
    source_id TEXT,
    source_field TEXT,
    entity_id TEXT,
    created_at TEXT,
    user_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS relationship_observations (
    id TEXT PRIMARY KEY,
    relationship_key TEXT NOT NULL,
    relationship_type TEXT NOT NULL,
    source_entity_id TEXT NOT NULL,
    target_entity_id TEXT NOT NULL,
    source_id TEXT,
    interpretation_id TEXT,
    observed_at TEXT,
    specificity_score REAL,
    source_priority INTEGER,
    metadata TEXT,
    canonical_hash TEXT,
    created_at TEXT,
    user_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS relationship_snapshots (
    relationship_key TEXT PRIMARY KEY,
    relationship_type TEXT NOT NULL,
    source_entity_id TEXT NOT NULL,
    target_entity_id TEXT NOT NULL,
    schema_version TEXT NOT NULL,
    snapshot TEXT,
    computed_at TEXT,
    observation_count INTEGER,
    last_observation_at TEXT,
    provenance TEXT,
    user_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS raw_fragments (
    id TEXT PRIMARY KEY,
    source_id TEXT,
    interpretation_id TEXT,
    entity_id TEXT,
    entity_type TEXT NOT NULL,
    fragment_key TEXT NOT NULL,
    fragment_value TEXT,
    fragment_envelope TEXT,
    frequency_count INTEGER,
    first_seen TEXT,
    last_seen TEXT,
    user_id TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS entity_merges (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    from_entity_id TEXT,
    to_entity_id TEXT,
    reason TEXT,
    merged_by TEXT,
    observations_rewritten INTEGER,
    created_at TEXT,
    inverse_payload TEXT,
    reversed_at TEXT
  )`,
  // R5: symmetric audit table for split_entity. Mirrors entity_merges exactly
  // (user_id + idempotency_key unique index) so over-merges can be surgically
  // reversed without any content rewrite on observations. See
  // docs/subsystems/entity_merge.md § 5 (inverse operation).
  `CREATE TABLE IF NOT EXISTS entity_splits (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    source_entity_id TEXT,
    new_entity_id TEXT,
    predicate TEXT,
    reason TEXT,
    split_by TEXT,
    observations_rewritten INTEGER,
    idempotency_key TEXT,
    created_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS entity_splits_user_idempotency_unique
    ON entity_splits(user_id, idempotency_key)`,
  `CREATE TABLE IF NOT EXISTS schema_registry (
    id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    schema_version TEXT NOT NULL,
    schema_definition TEXT NOT NULL,
    reducer_config TEXT NOT NULL,
    active INTEGER,
    created_at TEXT,
    user_id TEXT,
    scope TEXT,
    metadata TEXT
  )`,
  // Relationship-type registry (#1972 / G25). APPEND-ONLY: every registration,
  // re-registration and deregistration is an INSERT and `state` is a value on
  // the row, never a column updated in place — unlike `schema_registry` above,
  // whose `active INTEGER` is flipped by an UPDATE. Resolution reads the latest
  // row per (relationship_type, scope, user_id). See
  // src/services/relationship_types/registry.ts for the full rationale.
  //
  // `relationship_type` carries no CHECK: the naming rule lives in the service
  // where it can produce a structured error, exactly as entity-type naming does
  // in entity_type_guard.ts. `relationship_snapshots.relationship_type` is
  // likewise unconstrained TEXT, so widening the vocabulary needs no data
  // migration — existing edges are untouched.
  `CREATE TABLE IF NOT EXISTS relationship_type_registry (
    id TEXT PRIMARY KEY,
    relationship_type TEXT NOT NULL,
    registry_version TEXT NOT NULL,
    definition TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at TEXT,
    created_by TEXT,
    user_id TEXT,
    scope TEXT,
    metadata TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS mcp_oauth_state (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    code_verifier TEXT NOT NULL,
    code_challenge TEXT,
    connection_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    client_state TEXT,
    created_at TEXT,
    expires_at TEXT,
    user_id TEXT,
    scope TEXT,
    final_redirect_uri TEXT,
    authorization_code_provenance TEXT NOT NULL DEFAULT 'client_pkce'
  )`,
  // Single-use authorization code minted at authorization completion (local
  // and remote backends alike) and redeemed exactly once at /mcp/oauth/token.
  // Deliberately distinct from `connection_id`: the code is a bearer secret
  // that must not be guessable or reusable, while `connection_id` is a stable
  // handle a client may hold indefinitely and expose in logs/URLs. Redemption
  // deletes the row (single-use) and, unless the row carries the explicit
  // OpenAI Custom GPT no-PKCE provenance, checks the caller-supplied
  // code_verifier against `code_challenge` (PKCE, RFC 7636) before issuing a
  // token. The default provenance is strict PKCE so old and unknown rows fail
  // closed.
  `CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    client_id TEXT,
    created_at TEXT,
    expires_at TEXT,
    authorization_code_provenance TEXT NOT NULL DEFAULT 'client_pkce'
  )`,
  // `user_id` is the GRAPH SCOPE principal — the user_id every read and write
  // is scoped to. Under NEOTOMA_SHARED_GRAPH_USER_ID it is the shared graph
  // owner, not the person who signed in. `authenticated_user_id` /
  // `authenticated_email` carry WHO SIGNED IN alongside that scope (#2228);
  // they are NULL on non-shared-graph and pre-migration rows, where identity
  // is resolved from `user_id` exactly as before.
  `CREATE TABLE IF NOT EXISTS mcp_oauth_connections (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    access_token TEXT,
    access_token_expires_at TEXT,
    client_name TEXT,
    last_used_at TEXT,
    created_at TEXT,
    revoked_at TEXT,
    authenticated_user_id TEXT,
    authenticated_email TEXT,
    access_mode TEXT,
    allowed_entity_types TEXT,
    grant_expires_at TEXT,
    token_digest TEXT,
    grant_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS mcp_oauth_client_state (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS auth_users (
    id TEXT PRIMARY KEY,
    email TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    access_token TEXT NOT NULL,
    refresh_token TEXT,
    expires_at TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS local_auth_users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_login_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS schema_recommendations (
    id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    user_id TEXT,
    source TEXT,
    recommendation_type TEXT,
    confidence_score REAL,
    status TEXT,
    applied_at TEXT,
    idempotency_key TEXT,
    can_rollback INTEGER,
    fields_to_add TEXT,
    fields_to_remove TEXT,
    fields_to_modify TEXT,
    converters_to_add TEXT,
    created_at TEXT,
    updated_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS auto_enhancement_queue (
    id TEXT PRIMARY KEY,
    entity_type TEXT,
    fragment_key TEXT,
    frequency_count INTEGER,
    confidence_score REAL,
    priority INTEGER DEFAULT 100,
    retry_count INTEGER DEFAULT 0,
    processed_at TEXT,
    last_retry_at TEXT,
    error_message TEXT,
    field_name TEXT,
    field_type TEXT,
    payload TEXT,
    status TEXT,
    attempt_count INTEGER,
    last_attempt_at TEXT,
    error TEXT,
    created_at TEXT,
    updated_at TEXT,
    user_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS field_blacklist (
    id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    field_name TEXT NOT NULL,
    reason TEXT,
    created_at TEXT,
    user_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS source_entity_edges (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    edge_type TEXT,
    created_at TEXT,
    user_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS source_event_edges (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    edge_type TEXT,
    created_at TEXT,
    user_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS entity_embedding_rows (
    rowid INTEGER PRIMARY KEY,
    entity_id TEXT UNIQUE NOT NULL,
    user_id TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    merged INTEGER DEFAULT 0
  )`,
  // Durable substrate-event log (#1464 Tier 2): persists every emitted
  // SubstrateEvent so SSE resume survives a server restart or a gap larger than
  // the in-memory ring. `seq` is the durable monotonic cursor (distinct from
  // the in-memory ring id). Pruned to NEOTOMA_EVENT_RETENTION_DAYS (default 7).
  `CREATE TABLE IF NOT EXISTS substrate_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ring_id TEXT,
    event_type TEXT NOT NULL,
    user_id TEXT,
    entity_id TEXT,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  // Overflow sink audit log (#1604): records every payload written to the
  // NEOTOMA_OVERFLOW_SINK file so callers can retrieve receipts and replay.
  `CREATE TABLE IF NOT EXISTS overflow_events (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    sink_path TEXT NOT NULL,
    line_offset INTEGER NOT NULL,
    payload TEXT NOT NULL,
    reason TEXT,
    created_at TEXT NOT NULL
  )`,
];

/** Legacy tables that may exist in older neotoma.db files. Dropped on open so DB matches canonical schema. */
const DEPRECATED_TABLES = [
  "records",
  "record_relationships",
  "record_entity_edges",
  "record_event_edges",
  "entity_event_edges",
  "state_events",
  "relationships",
  "payload_submissions",
  "interpretation_runs",
];

/**
 * The lifecycle-authority rows attached to an entity, so a current-state read
 * can check them without walking the entity's history (#2792).
 *
 * Created at open, and only on a store that already has the lifecycle columns.
 * The lifecycle migration deliberately does not create it: the migration
 * executor refuses any schema object outside its allowlist and its recorded
 * expected inventories. Migration runs offline, so the next open of a migrated
 * store creates the index. Without it the attached-authority read is still
 * correct, only not bounded.
 */
export async function ensureLifecycleAttachedIndex(
  db: Pick<DbConnection, "prepare">
): Promise<void> {
  const columns = (await db.prepare("PRAGMA table_info(observations)").all()) as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === "entity_lifecycle_kind")) return;
  await db
    .prepare(
      "CREATE INDEX IF NOT EXISTS idx_entity_lifecycle_attached ON observations(entity_id, user_id) WHERE entity_lifecycle_kind IS NOT NULL"
    )
    .run();
}

/** Add a column to a table if it does not exist (for existing SQLite DBs). */
async function addColumnIfMissing(
  db: DbConnection,
  table: string,
  column: string,
  type: string
): Promise<void> {
  const rows = (await db.prepare(`PRAGMA table_info(${table})`).all()) as { name: string }[];
  if (rows.some((r) => r.name === column)) return;
  await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
}

/**
 * `entity_snapshots.search_text`: the entity's normalized lexical haystack
 * (canonical_name + snapshot + raw fragment text), filled at write time by
 * `refreshEntitySearchText` in local_db_adapter.ts.
 *
 * Rule: NULL means "build it the old way". Every trigger below only ever sets
 * the column back to NULL when an input of the text changes, so a write path
 * that does not refresh it makes search slower, never wrong. Each trigger body
 * is one UPDATE keyed on the primary key; it touches no row that must exist, so
 * it cannot make the triggering write fail.
 *
 * No default and no index: adding a nullable column and creating triggers are
 * metadata-only and take milliseconds on a large table (no backfill here).
 * IF NOT EXISTS never rewrites a trigger: a body change needs a new name or a
 * DROP TRIGGER IF EXISTS first.
 */
async function ensureEntitySearchTextColumn(db: DbConnection): Promise<void> {
  await addColumnIfMissing(db, "entity_snapshots", "search_text", "TEXT");
  const clear = "UPDATE entity_snapshots SET search_text = NULL";
  const triggers: Array<[string, string, string]> = [
    [
      "entity_search_text_fragment_insert",
      "AFTER INSERT ON raw_fragments",
      `${clear} WHERE entity_id = NEW.entity_id AND search_text IS NOT NULL;`,
    ],
    [
      "entity_search_text_fragment_update",
      "AFTER UPDATE ON raw_fragments",
      `${clear} WHERE entity_id IN (OLD.entity_id, NEW.entity_id) AND search_text IS NOT NULL;`,
    ],
    [
      "entity_search_text_fragment_delete",
      "AFTER DELETE ON raw_fragments",
      `${clear} WHERE entity_id = OLD.entity_id AND search_text IS NOT NULL;`,
    ],
    [
      // A direct snapshot / canonical_name write that does not also set the
      // column (INSERT OR REPLACE already leaves an omitted column NULL).
      "entity_search_text_snapshot_update",
      "AFTER UPDATE OF snapshot, canonical_name ON entity_snapshots " +
        "WHEN NEW.search_text IS OLD.search_text AND NEW.search_text IS NOT NULL",
      `${clear} WHERE entity_id = NEW.entity_id;`,
    ],
    [
      "entity_search_text_entity_rename",
      "AFTER UPDATE OF canonical_name ON entities",
      `${clear} WHERE entity_id = NEW.id AND search_text IS NOT NULL;`,
    ],
    [
      // The db adapter's entities upsert is INSERT OR REPLACE, which changes
      // canonical_name without firing an UPDATE trigger.
      "entity_search_text_entity_insert",
      "AFTER INSERT ON entities",
      `${clear} WHERE entity_id = NEW.id AND search_text IS NOT NULL;`,
    ],
  ];
  for (const [name, when, body] of triggers) {
    await db.prepare(`CREATE TRIGGER IF NOT EXISTS ${name} ${when} BEGIN ${body} END`).run();
  }
}

/**
 * Full-text triggers an old unmerged branch left on some databases. Each body
 * starts with `DELETE FROM entity_search_fts WHERE entity_id = ...`; that
 * column is UNINDEXED in the fts5 table, so every snapshot insert or update
 * reads the whole full-text store. Nothing on main creates or reads that table,
 * so removing the triggers does not change search results.
 */
export const ORPHAN_ENTITY_FTS_TRIGGERS = [
  "entity_fts_snapshot_ai",
  "entity_fts_snapshot_au",
  "entity_fts_snapshot_ad",
  "entity_fts_entities_au",
  "entity_fts_entities_ad",
] as const;

/**
 * The leftover full-text table and its helper table. The delete and update
 * triggers are the only thing that ever removed rows from them, so they are
 * dropped together with the triggers: dropping the triggers alone would leave
 * deleted or corrected text behind with nothing to remove it.
 */
export const ORPHAN_ENTITY_FTS_TABLES = ["entity_search_fts", "entity_fts_rows"] as const;

/** What the opt-in removal dropped: leftover triggers and leftover tables. */
export interface OrphanEntityFtsDropResult {
  triggers: number;
  tables: number;
}

function orphanEntityFtsTriggerDropEnabled(): boolean {
  return runtimeEnv().NEOTOMA_DROP_ORPHAN_ENTITY_FTS === "1";
}

/**
 * Drop the present ORPHAN_ENTITY_FTS_TRIGGERS and then the present
 * ORPHAN_ENTITY_FTS_TABLES on an open transaction. Any failure rolls the whole
 * transaction back, so a deletion is never left with its cleanup removed.
 */
async function dropOrphanEntityFtsTriggersIn(db: DbConnection): Promise<OrphanEntityFtsDropResult> {
  const presentTables: string[] = [];
  for (const name of ORPHAN_ENTITY_FTS_TABLES) {
    const present = await db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name);
    if (present) presentTables.push(name);
  }
  const presentTriggers: string[] = [];
  for (const name of ORPHAN_ENTITY_FTS_TRIGGERS) {
    const present = await db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'trigger' AND name = ?")
      .get(name);
    if (present) presentTriggers.push(name);
  }
  if (presentTriggers.length === 0 && presentTables.length === 0) return { triggers: 0, tables: 0 };
  // Triggers first (a trigger that names a dropped table would fail on the next
  // write), then the tables.
  for (const name of presentTriggers) {
    await db.prepare(`DROP TRIGGER IF EXISTS ${name}`).run();
  }
  for (const name of presentTables) {
    await db.prepare(`DROP TABLE IF EXISTS ${name}`).run();
  }
  logger.warn(
    `Dropped ${presentTriggers.length} leftover entity_fts_* trigger(s) and ${presentTables.length} unused ` +
      "full-text table(s) (NEOTOMA_DROP_ORPHAN_ENTITY_FTS=1)"
  );
  return { triggers: presentTriggers.length, tables: presentTables.length };
}

/**
 * Opt-in removal of ORPHAN_ENTITY_FTS_TRIGGERS and of the unused tables they
 * maintain (ORPHAN_ENTITY_FTS_TABLES), in one transaction. Returns how many of
 * each were dropped; zeros and no statement at all when not enabled. Runs at open
 * inside ensureSchema.
 */
export async function dropOrphanEntityFtsTriggers(
  db: DbDatabase,
  enabled: boolean = orphanEntityFtsTriggerDropEnabled()
): Promise<OrphanEntityFtsDropResult> {
  if (!enabled) return { triggers: 0, tables: 0 };
  return db.transaction((tx) => dropOrphanEntityFtsTriggersIn(tx));
}

/**
 * Create an index, logging only when it is actually built. On a large existing
 * table the first build blocks the single connection (and so all writes) until it
 * finishes, so the operator needs a visible start and end line. Silent when the
 * index already exists.
 */
async function createIndexLogged(
  db: DbConnection,
  name: string,
  table: string,
  ddl: string
): Promise<void> {
  const existing = await db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(name);
  if (existing) {
    await db.prepare(ddl).run();
    return;
  }
  logger.info(`Building index ${name} on ${table} (one-time, blocks writes until done)`);
  const started = Date.now();
  await db.prepare(ddl).run();
  logger.info(`Built index ${name} on ${table} in ${Date.now() - started} ms`);
}

/**
 * Runs all DDL/backfill inside one `database.transaction()`. Relies on the
 * transaction backend taking the write lock up front (`BEGIN IMMEDIATE`, or
 * the libsql driver's `"write"` mode) rather than deferring it to the first
 * write: a deferred transaction lets two processes opening a fresh DB file
 * concurrently both start as readers on the same WAL snapshot, and whichever
 * tries to upgrade to a writer second hits SQLITE_BUSY_SNAPSHOT — a snapshot
 * conflict busy_timeout cannot retry. See #1927; the write-lock-first
 * behavior itself lives in each backend's transaction() implementation
 * (sqlite_driver.ts, libsql_driver.ts).
 */
export async function ensureSchema(database: DbDatabase): Promise<void> {
  await database.transaction(async (db) => {
    await db.exec("PRAGMA foreign_keys = OFF");
    for (const table of DEPRECATED_TABLES) {
      await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
    }
    await db.exec("PRAGMA foreign_keys = ON");

    for (const statement of SCHEMA_STATEMENTS) {
      await db.prepare(statement).run();
    }

    // Add columns if missing (existing DBs created before these columns existed)
    await addColumnIfMissing(db, "entity_merges", "inverse_payload", "TEXT");
    await addColumnIfMissing(db, "entity_merges", "reversed_at", "TEXT");
    await addColumnIfMissing(db, "sources", "source_type", "TEXT");
    await addColumnIfMissing(db, "sources", "original_filename", "TEXT");
    await addColumnIfMissing(db, "sources", "mime_type", "TEXT");
    await addColumnIfMissing(db, "sources", "storage_url", "TEXT");
    await addColumnIfMissing(db, "sources", "file_size", "INTEGER");
    await addColumnIfMissing(db, "sources", "idempotency_key", "TEXT");
    await addColumnIfMissing(db, "observations", "idempotency_key", "TEXT");
    await addColumnIfMissing(db, "interpretations", "user_id", "TEXT");
    await addColumnIfMissing(db, "interpretations", "created_at", "TEXT");
    await addColumnIfMissing(db, "interpretations", "error_message", "TEXT");
    await addColumnIfMissing(db, "interpretations", "unknown_fields_count", "INTEGER");
    await addColumnIfMissing(db, "observations", "canonical_hash", "TEXT");
    await addColumnIfMissing(db, "observations", "identity_basis", "TEXT");
    await addColumnIfMissing(db, "observations", "identity_rule", "TEXT");
    // Agent attribution (Phase 1 AAuth integration). `provenance` is a JSON
    // blob containing AAuth fields, fallback clientInfo, and trust tier; see
    // src/crypto/agent_identity.ts AttributionProvenance shape. Adding via
    // the soft-migration helper keeps existing databases backward-compatible.
    await addColumnIfMissing(db, "observations", "provenance", "TEXT");
    // Write-kind classification (sensor / llm_summary / workflow_state /
    // human / import), orthogonal to numeric `source_priority` and to the
    // `provenance` attribution blob. Soft migration keeps pre-existing
    // rows at NULL so historical data round-trips intact.
    await addColumnIfMissing(db, "observations", "observation_source", "TEXT");
    // Cross-instance sync (Phase 5): originating peer id stamped on
    // observations created from peer webhook replay; drives subscription
    // loop prevention on the event bus.
    await addColumnIfMissing(db, "observations", "source_peer_id", "TEXT");
    // Sighting deduplication (#1604): canonical_key groups N reports of the
    // same event into one logical signal; sighting_source_id is the origin
    // record (e.g. a webhook event id) that produced this observation. Together
    // they form a stable compound key for upsert idempotency. Indexed to
    // support fast collapse_by grouping on retrieve_entities.
    await addColumnIfMissing(db, "observations", "canonical_key", "TEXT");
    await addColumnIfMissing(db, "observations", "sighting_source_id", "TEXT");
    // #2228: signed-in identity carried alongside the graph-scope user_id.
    // Existing rows get NULLs and keep resolving identity from user_id.
    await addColumnIfMissing(db, "mcp_oauth_connections", "authenticated_user_id", "TEXT");
    await addColumnIfMissing(db, "mcp_oauth_connections", "authenticated_email", "TEXT");
    await addColumnIfMissing(db, "mcp_oauth_connections", "access_mode", "TEXT");
    await addColumnIfMissing(db, "mcp_oauth_connections", "allowed_entity_types", "TEXT");
    await addColumnIfMissing(db, "mcp_oauth_connections", "grant_expires_at", "TEXT");
    await addColumnIfMissing(db, "mcp_oauth_connections", "token_digest", "TEXT");
    await addColumnIfMissing(db, "mcp_oauth_connections", "grant_id", "TEXT");
    await db
      .prepare(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_oauth_connections_grant_id ON mcp_oauth_connections(grant_id) WHERE grant_id IS NOT NULL"
      )
      .run();
    await db
      .prepare(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_oauth_connections_token_digest ON mcp_oauth_connections(token_digest) WHERE token_digest IS NOT NULL"
      )
      .run();
    await addColumnIfMissing(
      db,
      "mcp_oauth_state",
      "authorization_code_provenance",
      "TEXT NOT NULL DEFAULT 'client_pkce'"
    );
    await addColumnIfMissing(
      db,
      "mcp_oauth_codes",
      "authorization_code_provenance",
      "TEXT NOT NULL DEFAULT 'client_pkce'"
    );
    // Redemption lookup for the single-use authorization code (mcp_oauth_codes).
    // `code` is looked up on every /mcp/oauth/token call with grant_type=
    // authorization_code, so this index keeps redemption an indexed point
    // lookup rather than a table scan as codes accumulate pre-expiry-cleanup.
    await db
      .prepare("CREATE INDEX IF NOT EXISTS idx_mcp_oauth_codes_code ON mcp_oauth_codes(code)")
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_observations_canonical_key ON observations(canonical_key, user_id)"
      )
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_observations_sighting_key ON observations(sighting_source_id, canonical_key, user_id)"
      )
      .run();
    // Deleted-entity resolution (#1943): getDeletedEntityIds queries observations
    // by entity_id ordered by (source_priority DESC, observed_at DESC) to find the
    // highest-priority observation per entity. Without this index every call was
    // an unindexed scan of the whole observations table, and the old chunked-scan
    // pagination called it once per chunk — compounding into the reported
    // event-loop freeze at deep offsets. Matches the query's own ordering.
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_observations_entity_id ON observations(entity_id, source_priority, observed_at)"
      )
      .run();
    // Source-keyed lookups (hosted-instance list freeze). `observations` and
    // `raw_fragments` were reachable by source_id only through a full table scan,
    // and raw_fragments by entity_id the same way, so entity listing, per-fragment
    // store upserts and per-source reads each cost O(table) instead of O(rows
    // touched). All of them are plain additive CREATE INDEX IF NOT EXISTS: safe on
    // a populated database, no data rewrite, and a no-op on every open after the
    // first. On an existing database the FIRST open after upgrade builds each index
    // synchronously on the single connection (before the server accepts requests),
    // one sequential pass over its table: about 0.1-0.2 s per index at 130k rows on
    // a laptop (docs/performance/entity_list_source_lookups.md), blocking only that
    // first start.
    //  - observations(source_id, entity_type, entity_id): covers the listing
    //    link lookup (entity_type + source_id -> entity_id) without touching the
    //    row, and serves every `WHERE source_id = ?` read.
    //  - the two raw_fragments indexes follow the entity_id column add below.
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_observations_source ON observations(source_id, entity_type, entity_id)"
      )
      .run();
    // Idempotency-key replay lookups. `correct`/`store` look up
    // `WHERE user_id = ? AND idempotency_key = ?` on observations (existingCorrectionForKey,
    // correction_transaction receipts) and on sources (store/raw_storage admission), the
    // former inside a write transaction that holds the single write gate. With no index
    // each was a full table scan, so gate hold time grew with table size (14-58 s per
    // correct on hosted, 2026-11-13). Partial: every lookup compares the key with `=`,
    // which implies NOT NULL, and most rows carry no key. Placed after the
    // idempotency_key addColumnIfMissing calls above so it is safe on old databases.
    await createIndexLogged(
      db,
      "idx_observations_user_idempotency",
      "observations",
      "CREATE INDEX IF NOT EXISTS idx_observations_user_idempotency ON observations(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL"
    );
    await createIndexLogged(
      db,
      "idx_sources_user_idempotency",
      "sources",
      "CREATE INDEX IF NOT EXISTS idx_sources_user_idempotency ON sources(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL"
    );
    await addColumnIfMissing(db, "timeline_events", "provenance", "TEXT");
    await addColumnIfMissing(db, "interpretations", "provenance", "TEXT");
    await addColumnIfMissing(db, "relationship_observations", "provenance", "TEXT");
    await addColumnIfMissing(db, "timeline_events", "entity_id", "TEXT");
    await addColumnIfMissing(db, "entity_snapshots", "canonical_name", "TEXT");
    await ensureEntitySearchTextColumn(db);
    if (orphanEntityFtsTriggerDropEnabled()) await dropOrphanEntityFtsTriggersIn(db);
    await addColumnIfMissing(db, "entities", "first_seen_at", "TEXT");
    await addColumnIfMissing(db, "entities", "last_seen_at", "TEXT");
    await addColumnIfMissing(db, "timeline_events", "event_date", "TEXT");
    await addColumnIfMissing(db, "raw_fragments", "entity_id", "TEXT");
    // raw_fragments source/entity indexes (see the source-keyed lookups note
    // above). Created after the entity_id column is guaranteed to exist, so a
    // database that predates that column upgrades in one open.
    //  - (entity_id, source_id): the listing fetch bounded to the page's own ids.
    //  - (source_id, fragment_key, entity_id): the per-fragment store upsert probe
    //    (source + key [+ entity]) and the legacy NULL-entity fragment lookup.
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_raw_fragments_entity_source ON raw_fragments(entity_id, source_id)"
      )
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_raw_fragments_source_key ON raw_fragments(source_id, fragment_key, entity_id)"
      )
      .run();
    // (entity_id, fragment_key, last_seen): the current fragment per key of an
    // entity, found by stepping through its keys rather than reading every
    // fragment each re-store left behind (#2792).
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_raw_fragments_entity_key_seen ON raw_fragments(entity_id, fragment_key, last_seen)"
      )
      .run();
    await ensureLifecycleAttachedIndex(db);
    await addColumnIfMissing(db, "auto_enhancement_queue", "fragment_key", "TEXT");
    await addColumnIfMissing(db, "auto_enhancement_queue", "frequency_count", "INTEGER");
    await addColumnIfMissing(db, "auto_enhancement_queue", "confidence_score", "REAL");
    await addColumnIfMissing(db, "auto_enhancement_queue", "priority", "INTEGER");
    await addColumnIfMissing(db, "auto_enhancement_queue", "retry_count", "INTEGER");
    // A column added by ALTER has no default, so earlier rows hold NULL.
    await db
      .prepare("UPDATE auto_enhancement_queue SET retry_count = 0 WHERE retry_count IS NULL")
      .run();
    await addColumnIfMissing(db, "auto_enhancement_queue", "processed_at", "TEXT");
    await addColumnIfMissing(db, "auto_enhancement_queue", "last_retry_at", "TEXT");
    await addColumnIfMissing(db, "auto_enhancement_queue", "error_message", "TEXT");
    await addColumnIfMissing(
      db,
      "auto_enhancement_queue",
      "job_type",
      "TEXT DEFAULT 'auto_enhance'"
    );

    await addColumnIfMissing(db, "local_auth_users", "is_ephemeral", "INTEGER NOT NULL DEFAULT 0");

    // Materialized relationship liveness (#1570). Derived from the
    // highest-priority `relationship_observations` row's `metadata._deleted`
    // for each `relationship_key` — the same rule `filterDeletedRelationships`
    // applies — so the default `list_relationships` read can exclude
    // soft-deleted edges via a DB predicate instead of loading the full
    // matching set into memory and filtering in process. DEFAULT 1 (live)
    // keeps pre-existing rows behaving exactly as before until the one-time
    // backfill below recomputes them; the value is re-stamped on every
    // snapshot recompute (computeRelationshipSnapshot), so observations remain
    // the source of truth and the column self-heals.
    await addColumnIfMissing(db, "relationship_snapshots", "is_live", "INTEGER NOT NULL DEFAULT 1");

    // By-reference source storage (#1775): path-only ingestion mode where bytes
    // remain on disk. Additive columns; existing rows default storage_mode='inline'
    // so all pre-existing sources behave identically without migration work.
    await addColumnIfMissing(db, "sources", "storage_mode", "TEXT NOT NULL DEFAULT 'inline'");
    await addColumnIfMissing(db, "sources", "reference_path", "TEXT");
    await addColumnIfMissing(db, "sources", "host_id", "TEXT");
    await addColumnIfMissing(db, "sources", "size_bytes", "INTEGER");
    await addColumnIfMissing(db, "sources", "mtime", "TEXT");

    // #2240: per-member write-attribution ids. A random id minted the first
    // time a signed-in member's session is resolved, and the ONLY member
    // identifier stamped into write provenance. Random rather than derived, so
    // it cannot be recomputed from an email address and differs per instance.
    // Deleting a row severs the link between that member and every record
    // carrying the id (the records themselves are untouched).
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS member_attribution_ids (
      local_user_id TEXT PRIMARY KEY,
      attribution_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    )`
      )
      .run();

    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS sandbox_sessions (
      user_id TEXT PRIMARY KEY REFERENCES local_auth_users(id) ON DELETE CASCADE,
      bearer_token_hash TEXT NOT NULL,
      one_time_code_hash TEXT,
      pack_id TEXT NOT NULL DEFAULT 'generic',
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    )`
      )
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_sandbox_sessions_expires ON sandbox_sessions(expires_at)"
      )
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_sandbox_sessions_revoked ON sandbox_sessions(revoked_at)"
      )
      .run();

    // Graph-traversal indexes (#1467): every hop of retrieve_related_entities /
    // retrieve_graph_neighborhood filters relationship_snapshots by
    // (source_entity_id, user_id) for outbound and (target_entity_id, user_id)
    // for inbound. Without these, each hop full-scans the table, so deep
    // traversal cost grows with total table size. Composite indexes turn each
    // hop into an indexed lookup, flattening traversal latency vs graph size
    // (measured: 3-hop over 50k relationships dropped from ~777ms to ~6ms).
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_rel_snapshots_source_user ON relationship_snapshots(source_entity_id, user_id)"
      )
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_rel_snapshots_target_user ON relationship_snapshots(target_entity_id, user_id)"
      )
      .run();
    // Liveness-aware composites (#1570): the default list_relationships read
    // filters by (source|target entity, user_id, is_live) before paginating at
    // the DB. Including is_live in the index keeps that access path covered so
    // the live-edge filter never falls back to a table scan.
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_rel_snapshots_source_user_live ON relationship_snapshots(source_entity_id, user_id, is_live)"
      )
      .run();

    // `entities` had no index beyond its primary key, so every read scoped by
    // (user_id, entity_type) was a full SCAN of the table: the /entities/query
    // page (WHERE user_id AND entity_type AND merged_to_entity_id IS NULL
    // ORDER BY id), the population-certificate scans, and type-filtered lookups
    // in services/. At ~300k rows a limit-5 page for one type cost ~1.1s on the
    // hosted instance and bursts saturated the DB reader pool.
    //
    // Four indexes, each tied to a query shape the real builder emits (the
    // plan test captures that SQL from queryEntities, so it cannot drift):
    //   - (user_id, entity_type, merged_to_entity_id, id): single-type page and
    //     keyset, ordered by id with no sort; also COVERS the certificate query.
    //   - (user_id, merged_to_entity_id, id): the type-less default listing
    //     (and both keyset directions) and multi-type `IN (...)` pages, ordered
    //     by id with no sort. Without it the planner takes the type index with
    //     only user_id bound and sorts every row the user owns (measured
    //     ~0.1ms -> ~220ms at 300k).
    //   - (user_id, entity_type, merged_to_entity_id, canonical_name, id) and
    //     (user_id, merged_to_entity_id, canonical_name, id): the same two
    //     listings with sort_by=canonical_name, so they stay an ordered index
    //     walk instead of a scan plus top-N sort (the type index alone made
    //     that sort several times slower than the old scan).
    // `merged_to_entity_id` sits after the equality columns because every
    // listing filters `merged_to_entity_id IS NULL`, which SQLite treats as an
    // equality, so the following column still delivers order. Only
    // include_merged=true (opt-in, no filter) loses index order and sorts.
    // All are CREATE INDEX IF NOT EXISTS, so existing databases build them on
    // next open (one-time) and later opens are a no-op.
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_entities_user_type_live_id ON entities(user_id, entity_type, merged_to_entity_id, id)"
      )
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_entities_user_live_id ON entities(user_id, merged_to_entity_id, id)"
      )
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_entities_user_type_live_name ON entities(user_id, entity_type, merged_to_entity_id, canonical_name, id)"
      )
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_entities_user_live_name ON entities(user_id, merged_to_entity_id, canonical_name, id)"
      )
      .run();
    // Lookups that carry entity_type (and canonical_name) but no user_id: the
    // store path's canonical-name collision check and the instance-policy
    // merge filter. Every index above leads with user_id, so these scanned
    // the whole entities table.
    await createIndexLogged(
      db,
      "idx_entities_type_name",
      "entities",
      "CREATE INDEX IF NOT EXISTS idx_entities_type_name ON entities(entity_type, canonical_name)"
    );
    // relationship_observations had no index besides its primary key; every
    // create_relationship lookup by relationship_key scanned the table.
    await createIndexLogged(
      db,
      "idx_relationship_observations_key_user",
      "relationship_observations",
      "CREATE INDEX IF NOT EXISTS idx_relationship_observations_key_user ON relationship_observations(relationship_key, user_id)"
    );

    // ateles#576: the visible-entity count is a COUNT(*) over entity_snapshots
    // filtered by (user_id, entity_type). Without this index that count was a
    // full table SCAN of every snapshot row on every /entities/query request —
    // the residual per-request cost after the count stopped re-reading the
    // observation log. `entity_id` is appended so the index covers the
    // deleted-entity lookups in services/entity_queries.ts too, letting SQLite
    // answer both from the index without touching the table.
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_entity_snapshots_user_type ON entity_snapshots(user_id, entity_type, entity_id)"
      )
      .run();
    // The instance-policy lookup (services/instance_policy.ts
    // getInstancePolicyResult) reads entity_snapshots by entity_type alone:
    // the policy is instance-wide by design and takes no user id, so the
    // (user_id, entity_type) index above cannot serve it. Without this index
    // that lookup was a full SCAN of every snapshot row on every MCP
    // initialize and on every policy-enforced write.
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_entity_snapshots_type ON entity_snapshots(entity_type)"
      )
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_rel_snapshots_target_user_live ON relationship_snapshots(target_entity_id, user_id, is_live)"
      )
      .run();

    // Active-schema resolution. Every lookup filters on entity_type, scope and
    // active by equality, and the user-scoped lookup on user_id as well
    // (schema_registry.ts loadUserSpecificSchema / loadGlobalSchema /
    // loadActiveSchemaInTransaction). Without this index each lookup was a
    // full scan of the table, run four to eight times per stored entity and
    // inside correction transactions while the write gate is held.
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_schema_registry_resolve " +
          "ON schema_registry(entity_type, scope, active, user_id)"
      )
      .run();

    // Change counter for the in-memory schema lookup cache
    // (src/repositories/db/schema_registry_cache.ts). Triggers bump it on any
    // write to schema_registry, from any connection or process, so the cache
    // notices writes that bypass the query adapter (raw SQL, the CLI writing
    // the same file). One row, id = 1.
    await db
      .prepare(
        "CREATE TABLE IF NOT EXISTS schema_registry_change_counter (" +
          "id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)"
      )
      .run();
    await db
      .prepare("INSERT OR IGNORE INTO schema_registry_change_counter (id, version) VALUES (1, 0)")
      .run();
    // IF NOT EXISTS never rewrites an existing trigger. A change to the body
    // below needs a DROP TRIGGER IF EXISTS first, or a new trigger name.
    // `neotoma storage merge-db` never copies the counter table
    // (MERGE_DB_SKIPPED_INTERNAL_TABLES); these triggers keep the target's own.
    for (const [name, event] of [
      ["schema_registry_change_after_insert", "INSERT"],
      ["schema_registry_change_after_update", "UPDATE"],
      ["schema_registry_change_after_delete", "DELETE"],
    ] as const) {
      await db
        .prepare(
          `CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON schema_registry ` +
            "BEGIN UPDATE schema_registry_change_counter SET version = version + 1 WHERE id = 1; END"
        )
        .run();
    }

    // Relationship-type registry (#1972 / G25). Two indexes, and neither is
    // optional: until idx_schema_registry_resolve above, `schema_registry` had
    // no index at all, so every registry read there was a full table scan —
    // and this registry is read on the relationship WRITE path, not just at
    // boot.
    //
    // The UNIQUE index is the one `schema_registry` lacks. Without it nothing
    // prevents two rows for the same key, which is why
    // schema_registry_bootstrap.ts's `isDuplicateRegistrationError` (matching
    // "duplicate key" / "unique constraint" / "already exists") is dead code on
    // SQLite: the concurrent-boot race it claims to absorb is real and
    // unhandled there. Here a racing double-seed hits a real constraint.
    await db
      .prepare(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_rel_type_registry_unique " +
          "ON relationship_type_registry(relationship_type, scope, user_id, registry_version)"
      )
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_rel_type_registry_resolve " +
          "ON relationship_type_registry(relationship_type, scope, user_id, created_at)"
      )
      .run();

    // Durable substrate-event log (#1464 Tier 2): resume queries read by
    // (user_id, seq); pruning reads by created_at.
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_substrate_events_user_seq ON substrate_events(user_id, seq)"
      )
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_substrate_events_created ON substrate_events(created_at)"
      )
      .run();

    // Parity with Postgres: unique constraint on (content_hash, user_id) for deduplication
    await db
      .prepare(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_sources_content_hash_user ON sources(content_hash, user_id) WHERE content_hash IS NOT NULL AND user_id IS NOT NULL"
      )
      .run();

    // One-time backfill of relationship_snapshots.is_live (#1570). New rows are
    // stamped at write time by computeRelationshipSnapshot, but pre-existing
    // rows and rows written before this column existed all default to 1 (live).
    // Recompute liveness from the highest-priority deletion observation per
    // relationship_key — the same rule filterDeletedRelationships uses — and
    // flip stale rows to 0. Idempotent: re-running only updates rows whose
    // materialized is_live disagrees with the observation-derived value, so it
    // is a no-op once converged. Guarded so it only runs when there is at least
    // one deletion observation to reconcile (the common case has none).
    await backfillRelationshipLiveness(db);
  });
}

/**
 * Reconcile `relationship_snapshots.is_live` against the observation log
 * (#1570). A relationship is live unless the highest-priority (then most
 * recent) `relationship_observations` row for its `relationship_key` carries
 * `metadata._deleted === true` — mirroring `filterDeletedRelationships`. Runs
 * inside `ensureSchema`'s transaction; idempotent and cheap when no deletion
 * observations exist.
 */
async function backfillRelationshipLiveness(db: DbConnection): Promise<void> {
  // Fast exit: if no deletion observations exist, every snapshot is live and
  // the column default (1) is already correct — nothing to reconcile.
  const deletionProbe = await db
    .prepare(
      `SELECT 1 FROM relationship_observations
       WHERE json_extract(metadata, '$._deleted') = 1
          OR json_extract(metadata, '$._deleted') = 'true'
       LIMIT 1`
    )
    .get();
  if (!deletionProbe) return;

  // Derive the dead set: relationship_keys whose highest-priority (source_priority
  // DESC, then observed_at DESC) observation is a deletion. SQLite window-function
  // ranking selects one winning observation per key, matching the app-side rule.
  const deadRows = (await db
    .prepare(
      `WITH ranked AS (
         SELECT relationship_key,
                metadata,
                ROW_NUMBER() OVER (
                  PARTITION BY relationship_key
                  ORDER BY source_priority DESC, observed_at DESC
                ) AS rn
         FROM relationship_observations
       )
       SELECT relationship_key FROM ranked
       WHERE rn = 1
         AND (json_extract(metadata, '$._deleted') = 1
              OR json_extract(metadata, '$._deleted') = 'true')`
    )
    .all()) as { relationship_key: string }[];

  const deadKeys = new Set(deadRows.map((r) => r.relationship_key));

  // Flip snapshots to dead where the observation log says so; restore any that
  // were marked dead but whose winning observation is no longer a deletion
  // (e.g. a later re-assertion). Only rows that disagree are written.
  const setDead = db.prepare(
    "UPDATE relationship_snapshots SET is_live = 0 WHERE relationship_key = ? AND is_live <> 0"
  );
  const setLive = db.prepare(
    "UPDATE relationship_snapshots SET is_live = 1 WHERE relationship_key = ? AND is_live <> 1"
  );

  const allKeys = (await db
    .prepare("SELECT relationship_key FROM relationship_snapshots")
    .all()) as {
    relationship_key: string;
  }[];
  for (const { relationship_key } of allKeys) {
    if (deadKeys.has(relationship_key)) {
      await setDead.run(relationship_key);
    } else {
      await setLive.run(relationship_key);
    }
  }
}

// Connection lifecycle (open/cache/clear/init) lives in
// src/repositories/db/connection.ts, which selects the backend
// (NEOTOMA_DB_BACKEND) and runs applyConnectionPragmas + ensureSchema on open.
