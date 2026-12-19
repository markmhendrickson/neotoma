import crypto from "crypto";
import {
  assertOrdinaryLifecyclePayload,
  assertOrdinaryLifecycleUpsert,
} from "../../services/entity_lifecycle_ingress.js";
import { mkdirSync, readFileSync } from "fs";
import fs from "fs/promises";
import path from "path";
import { clearDbCache, getDb } from "../db/connection.js";
import type { DbConnection, DbDatabase } from "../db/driver.js";
import { beginSchemaRegistryWrite } from "../db/schema_registry_cache.js";
import { config } from "../../config.js";
import { encryptColumn, decryptColumn, isEncryptedColumn } from "../../crypto/column_encryption.js";
import { deriveKeys, deriveKeysFromMnemonic, hexToKey } from "../../crypto/key_derivation.js";
import { scopedEntityIdsSubquery } from "./scoped_entity_ids.js";

type QueryResult<T> = {
  data: T | null;
  error: {
    message: string;
    code?: string;
    /** Originating SQLite error code (e.g. SQLITE_BUSY) when retries were exhausted. */
    sqlite_code?: string;
    /** Originating SQLite errno when retries were exhausted. */
    sqlite_errno?: number;
  } | null;
  count?: number;
};

/** Columns stored as 0/1 in SQLite that should be returned as boolean */
const BOOLEAN_COLUMNS: Record<string, Set<string>> = {
  schema_registry: new Set(["active", "test"]),
};

const JSON_COLUMNS: Record<string, Set<string>> = {
  sources: new Set(["provenance"]),
  interpretations: new Set(["interpretation_config", "provenance"]),
  observations: new Set(["fields", "provenance"]),
  timeline_events: new Set(["provenance"]),
  entity_snapshots: new Set(["snapshot", "provenance"]),
  entities: new Set(["aliases"]),
  relationship_observations: new Set(["metadata", "provenance"]),
  relationship_snapshots: new Set(["snapshot", "provenance"]),
  raw_fragments: new Set(["fragment_value", "fragment_envelope"]),
  schema_registry: new Set(["schema_definition", "reducer_config", "metadata"]),
  schema_recommendations: new Set([
    "fields_to_add",
    "fields_to_remove",
    "fields_to_modify",
    "converters_to_add",
  ]),
  auto_enhancement_queue: new Set(["payload"]),
};

/**
 * Columns that are encrypted at rest when NEOTOMA_ENCRYPTION_ENABLED=true.
 * Only content/payload columns; never IDs, timestamps, hashes, or signatures.
 * See plan Section 7 (blockchain compatibility).
 */
const ENCRYPTED_COLUMNS: Record<string, Set<string>> = {
  observations: new Set(["fields"]),
  entity_snapshots: new Set(["snapshot", "provenance"]),
  relationship_snapshots: new Set(["snapshot", "provenance"]),
  raw_fragments: new Set(["fragment_value", "fragment_envelope"]),
  schema_recommendations: new Set([
    "fields_to_add",
    "fields_to_remove",
    "fields_to_modify",
    "converters_to_add",
  ]),
  auto_enhancement_queue: new Set(["payload"]),
};

/** Cached data encryption key (lazy-loaded on first use) */
let cachedDataKey: Uint8Array | null = null;

/**
 * Load the data encryption key from config (key file or mnemonic).
 * Returns null if encryption is not enabled. Exported so other at-rest write
 * paths that bypass this adapter (e.g. the durable substrate-event log) can
 * reuse the same derived key rather than duplicating key-loading logic.
 */
export function getDataKey(): Uint8Array | null {
  if (!config.encryption.enabled) {
    return null;
  }
  if (cachedDataKey) {
    return cachedDataKey;
  }

  // Priority: key file > mnemonic
  if (config.encryption.keyFilePath) {
    const raw = readFileSync(config.encryption.keyFilePath, "utf8").trim();
    const keyBytes = hexToKey(raw);
    const derived = deriveKeys(keyBytes);
    cachedDataKey = derived.dataKey;
    return cachedDataKey;
  }

  if (config.encryption.mnemonic) {
    const derived = deriveKeysFromMnemonic(
      config.encryption.mnemonic,
      config.encryption.mnemonicPassphrase
    );
    cachedDataKey = derived.dataKey;
    return cachedDataKey;
  }

  throw new Error(
    "Encryption is enabled but no key source configured. " +
      "Set NEOTOMA_KEY_FILE_PATH or NEOTOMA_MNEMONIC."
  );
}

/**
 * Clear the cached data key. Call after key rotation or for testing.
 */
export function clearCachedDataKey(): void {
  cachedDataKey = null;
}

const TABLES_WITH_ID = new Set([
  "sources",
  "interpretations",
  "observations",
  "entities",
  "timeline_events",
  "relationship_observations",
  "raw_fragments",
  "entity_merges",
  "entity_splits",
  "schema_registry",
  "schema_recommendations",
  "auto_enhancement_queue",
  "field_blacklist",
  "source_entity_edges",
  "source_event_edges",
  "mcp_oauth_state",
  "mcp_oauth_connections",
  "mcp_oauth_client_state",
  "auth_users",
  "auth_sessions",
  "local_auth_users",
]);

const DETERMINISTIC_ID_TABLES = new Set([
  "sources",
  "observations",
  "entities",
  "timeline_events",
  "relationship_observations",
  "interpretations",
]);

/** SQLite3 only accepts numbers, strings, bigints, buffers, and null. Normalize for bind. */
function toBindValue(value: unknown): unknown {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  return value;
}

export function toDbValue(table: string, column: string, value: unknown): unknown {
  if (value === undefined) {
    return null;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (JSON_COLUMNS[table]?.has(column)) {
    const jsonStr = value === null ? null : JSON.stringify(value);
    // Encrypt if this column is in the encrypted set and encryption is enabled
    if (jsonStr !== null && ENCRYPTED_COLUMNS[table]?.has(column)) {
      const key = getDataKey();
      if (key) {
        return encryptColumn(jsonStr, key);
      }
    }
    return jsonStr;
  }
  return value;
}

/** Map SQLite constraint errors to PostgreSQL error codes for compatibility */
function mapSqliteErrorToPostgres(error: {
  errno?: number;
  code?: string;
  message?: string;
}): string | undefined {
  const code = error.code || "";
  const msg = (error.message || "").toLowerCase();
  const errno = error.errno;
  if (errno === 2067 || code === "SQLITE_CONSTRAINT_UNIQUE" || msg.includes("unique constraint")) {
    return "23505";
  }
  if (errno === 787 || code === "SQLITE_CONSTRAINT_FOREIGNKEY" || msg.includes("foreign key")) {
    return "23503";
  }
  if (code === "SQLITE_CONSTRAINT" && msg.includes("unique")) return "23505";
  if (code === "SQLITE_CONSTRAINT" && msg.includes("foreign key")) return "23503";
  return undefined;
}

export function isRecoverableSqliteConnectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: string; message?: string };
  const code = (e.code || "").toUpperCase();
  const message = (e.message || "").toLowerCase();
  return (
    code.startsWith("SQLITE_IOERR") ||
    code === "SQLITE_CORRUPT" ||
    message.includes("disk i/o error") ||
    message.includes("database disk image is malformed") ||
    message.includes("btreeinitpage")
  );
}

/**
 * Returns true for transient lock/busy errors that warrant a retry with backoff.
 * better-sqlite3 surfaces these as SQLITE_BUSY or SQLITE_LOCKED error codes, or
 * via error messages that include "database is locked" / "database table is locked".
 */
export function isSqliteLockError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: string; message?: string };
  const code = (e.code || "").toUpperCase();
  const message = (e.message || "").toLowerCase();
  return (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    code.startsWith("SQLITE_BUSY_") ||
    code.startsWith("SQLITE_LOCKED_") ||
    message.includes("database is locked") ||
    message.includes("database table is locked")
  );
}

/** Maximum number of lock-retry attempts before giving up. */
const SQLITE_LOCK_MAX_RETRIES = 5;

/** Base delay in ms for exponential backoff on lock errors. */
const SQLITE_LOCK_BASE_DELAY_MS = 50;

/**
 * Awaitable sleep helper. Using a promise-based sleep avoids blocking the
 * Node.js event loop while still keeping the retry logic straightforward.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function fromDbRow(table: string, row: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...row };
  // entity_snapshots.search_text is an internal search cache: keep it out of
  // every query-builder read (API responses, exports, mirrors). Lexical search
  // reads it with its own statement.
  if (table === "entity_snapshots") delete result.search_text;
  const booleanColumns = BOOLEAN_COLUMNS[table];
  if (booleanColumns) {
    for (const column of booleanColumns) {
      if (result[column] === 1 || result[column] === "1") {
        result[column] = true;
      } else if (result[column] === 0 || result[column] === "0") {
        result[column] = false;
      }
    }
  }
  const jsonColumns = JSON_COLUMNS[table];
  if (!jsonColumns) {
    return result;
  }
  for (const column of jsonColumns) {
    if (result[column] === null || result[column] === undefined) {
      continue;
    }
    if (typeof result[column] === "string") {
      let raw = result[column] as string;

      // Decrypt if this column is in the encrypted set and value looks encrypted
      if (ENCRYPTED_COLUMNS[table]?.has(column) && isEncryptedColumn(raw)) {
        const key = getDataKey();
        if (key) {
          try {
            raw = decryptColumn(raw, key);
          } catch {
            // If decryption fails, leave as-is (wrong key or plaintext data from before encryption)
          }
        }
      }

      try {
        result[column] = JSON.parse(raw);
      } catch {
        // Leave as string if parse fails
        result[column] = raw;
      }
    }
  }

  // Compatibility aliases (match Postgres naming used in tests).
  if (table === "entities") {
    if (!("merged_into" in result) && "merged_to_entity_id" in result) {
      result["merged_into"] = result["merged_to_entity_id"];
    }
  }
  return result;
}

// Exported for the security regression test that asserts the fail-closed
// behaviour of the column normaliser (advisory 2026-08-07-sort-by-order-by-sql-injection).
export function normalizeColumnName(table: string, column: string): string {
  // Compatibility aliases used by tests and older codepaths.
  if (table === "entities" && column === "merged_into") return "merged_to_entity_id";
  if (table === "observations" && column === "priority") return "source_priority";
  // `lower(col->>field)` pseudo-column: case-insensitive equality against a
  // JSONB text projection (e.g. exact-match identifier lookups that must
  // match the case-insensitive contract of other snapshot-field matching
  // paths, #1981). Recurses into the same ->> handling below, then wraps in
  // SQL LOWER() on both the comparison sides; callers must also lowercase
  // their bound value.
  const lowerJsonPathMatch = column.match(
    /^lower\(([A-Za-z_][A-Za-z0-9_]*)->>([A-Za-z_][A-Za-z0-9_]*)\)$/
  );
  if (lowerJsonPathMatch) {
    const [, jsonColumn, jsonField] = lowerJsonPathMatch;
    const inner = normalizeColumnName(table, `${jsonColumn}->>${jsonField}`);
    return `LOWER(${inner})`;
  }
  // PostgREST-style JSON path projection used in query code:
  //   snapshot->>published_date
  // Convert to SQLite-compatible json_extract(snapshot, '$.published_date').
  const jsonPathMatch = column.match(/^([A-Za-z_][A-Za-z0-9_]*)->>([A-Za-z_][A-Za-z0-9_]*)$/);
  if (jsonPathMatch) {
    const [, jsonColumn, jsonField] = jsonPathMatch;
    const jsonPath = `$.${jsonField}`;
    const extracted = `json_extract(${jsonColumn}, '${jsonPath}')`;
    // Emulate PostgREST text projection semantics for ->>:
    // booleans become "true"/"false"; scalars become text.
    return `CASE json_type(${jsonColumn}, '${jsonPath}') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE CAST(${extracted} AS TEXT) END`;
  }
  // SECURITY (advisory 2026-08-07-sort-by-order-by-sql-injection): this value is
  // interpolated verbatim into generated SQL (ORDER BY, WHERE, SELECT). The old
  // `return column` fallthrough let any non-recognised string — including a
  // `(CASE WHEN … )` expression smuggled through a `snapshot->>${field}` build —
  // reach SQLite unescaped. Fail closed instead: only a bare column identifier
  // or a `table.column` qualified identifier may pass through. Every legitimate
  // caller uses one of those shapes, the `->>` / `lower(->>)` projections, or a
  // compatibility alias handled above; anything else is a bug or an injection
  // attempt and must not be interpolated.
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(column)) {
    throw new Error(`Unsafe column reference rejected: ${JSON.stringify(column)}`);
  }
  return column;
}

/**
 * Separator characters treated as word boundaries by {@link wordBoundaryHaystackSql}.
 *
 * Deliberately a fixed allowlist of ASCII punctuation/whitespace rather than a
 * regex class: the set is baked into generated SQL, so it must never depend on
 * user input. Alphanumerics are intentionally absent — they are what a "word"
 * is made of. `%` and `_` are included so LIKE metacharacters embedded in the
 * *stored* value cannot survive into the comparison.
 */
const WORD_BOUNDARY_SEPARATORS = [
  "&",
  ",",
  ".",
  "/",
  "(",
  ")",
  "-",
  ":",
  ";",
  "|",
  "+",
  "@",
  '"',
  "'",
  "!",
  "?",
  "[",
  "]",
  "{",
  "}",
  "*",
  "#",
  "_",
  "%",
  "\\",
  "=",
  "<",
  ">",
  "~",
  "`",
  "$",
  "^",
  "\n",
  "\t",
  "\r",
];

/**
 * Build a SQL expression that rewrites `columnSql` into a space-delimited
 * haystack suitable for whole-word `LIKE '% term %'` matching.
 *
 * Every separator is replaced with a space via nested `replace()` (SQLite has
 * no `translate()`), then the result is padded so terms at the very start or
 * end of the value still sit between two spaces.
 *
 * All literals here are compile-time constants from
 * {@link WORD_BOUNDARY_SEPARATORS}; `columnSql` is adapter-generated. No user
 * input reaches this string — the search term is always a bound parameter.
 */
function wordBoundaryHaystackSql(columnSql: string): string {
  let expr = columnSql;
  for (const separator of WORD_BOUNDARY_SEPARATORS) {
    // Escape single quotes for the SQL string literal.
    const literal = separator === "'" ? "''" : separator === "\\" ? "\\" : separator;
    expr = `replace(${expr}, '${literal}', ' ')`;
  }
  return `(' ' || ${expr} || ' ')`;
}

/**
 * Rewrite every {@link WORD_BOUNDARY_SEPARATORS} character in a search TERM to a
 * space, mirroring what {@link wordBoundaryHaystackSql} does to the haystack.
 *
 * Without this, a term containing a separator could never align as a single
 * token: the haystack turns "O'Brien" into "O Brien", but an un-normalized
 * `% O'Brien %` pattern would never match it — the filter would silently return
 * zero rows (a false negative indistinguishable from "no matches"). Normalizing
 * the term the same way makes "O'Brien", "R&D", "100%" match their stored
 * values instead of failing closed. Runs on the already-LIKE-escaped term:
 * escaping only prefixes `\` before `%`/`_`/`\`, and the `\` itself is not a
 * separator, so the escape sequences are preserved (the escaped `%`/`_` ARE
 * separators and collapse to a space, which is correct — a literal `%` in the
 * term is a word boundary in the haystack too).
 */
function normalizeWordBoundaryTerm(escapedTerm: string): string {
  let out = "";
  for (let i = 0; i < escapedTerm.length; i++) {
    const ch = escapedTerm[i];
    // Preserve a backslash-escape pair (\%, \_, \\) as-is: the following char
    // is a literal to LIKE, but if it's a separator it should still collapse to
    // a space to match the haystack. Handle by letting the separator check below
    // see the escaped char — so we DON'T skip it here; we only avoid treating
    // the escaping backslash itself as content.
    if (ch === "\\" && i + 1 < escapedTerm.length) {
      const next = escapedTerm[i + 1];
      // A separator that was escaped (\% or \_) still normalizes to a space,
      // matching how the haystack collapses a literal %/_ to a space.
      out += WORD_BOUNDARY_SEPARATORS.includes(next) ? " " : "\\" + next;
      i++;
      continue;
    }
    out += WORD_BOUNDARY_SEPARATORS.includes(ch) ? " " : ch;
  }
  return out;
}

function deriveCanonicalName(value: unknown): string | null {
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  return null;
}

function deriveCanonicalNameFromObject(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  return (
    deriveCanonicalName(v["canonical_name"]) ??
    deriveCanonicalName(v["canonicalName"]) ??
    deriveCanonicalName(v["title"]) ??
    deriveCanonicalName(v["name"]) ??
    null
  );
}

async function ensureEntityRowForObservation(
  db: DbDatabase,
  obs: Record<string, unknown>
): Promise<void> {
  const entityId = typeof obs["entity_id"] === "string" ? (obs["entity_id"] as string) : null;
  const entityType = typeof obs["entity_type"] === "string" ? (obs["entity_type"] as string) : null;
  if (!entityId || !entityType) return;

  const existing = (await db.prepare("SELECT id FROM entities WHERE id = ?").get(entityId)) as
    | { id: string }
    | undefined;
  if (existing) return;

  const fields = obs["fields"];
  const canonicalName =
    deriveCanonicalNameFromObject(fields) ??
    // last resort so INSERT doesn't violate NOT NULL
    entityId;
  const now = new Date().toISOString();
  const userId =
    typeof obs["user_id"] === "string" || obs["user_id"] === null ? obs["user_id"] : null;

  await db
    .prepare(
      "INSERT INTO entities (id, entity_type, canonical_name, created_at, updated_at, user_id) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .run(entityId, entityType, canonicalName, now, now, userId);
}

async function ensureEntityRowForSnapshot(
  db: DbDatabase,
  snapshotRow: Record<string, unknown>
): Promise<void> {
  const entityId =
    typeof snapshotRow["entity_id"] === "string" ? (snapshotRow["entity_id"] as string) : null;
  const entityType =
    typeof snapshotRow["entity_type"] === "string" ? (snapshotRow["entity_type"] as string) : null;
  if (!entityId || !entityType) return;

  const existing = (await db.prepare("SELECT id FROM entities WHERE id = ?").get(entityId)) as
    | { id: string }
    | undefined;
  if (existing) return;

  const canonicalName =
    deriveCanonicalName(snapshotRow["canonical_name"]) ??
    deriveCanonicalNameFromObject(snapshotRow["snapshot"]) ??
    entityId;
  const now = new Date().toISOString();
  const userId =
    typeof snapshotRow["user_id"] === "string" || snapshotRow["user_id"] === null
      ? snapshotRow["user_id"]
      : null;

  await db
    .prepare(
      "INSERT INTO entities (id, entity_type, canonical_name, created_at, updated_at, user_id) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .run(entityId, entityType, canonicalName, now, now, userId);
}

/**
 * Order-sensitive, injective fingerprint of an entity's raw_fragments rows
 * (length-prefixed key and value, row order). Used inside the guarded UPDATE in
 * {@link refreshEntitySearchText}, so the stored text is written only when the
 * fragments it was built from are still exactly what the table holds.
 */
const RAW_FRAGMENT_FINGERPRINT_SQL =
  "SELECT coalesce(group_concat(" +
  "length(fragment_key) || ':' || fragment_key || ':' || " +
  "coalesce(length(fragment_value), -1) || ':' || coalesce(fragment_value, ''), char(30)), '') " +
  "FROM (SELECT fragment_key, fragment_value FROM raw_fragments WHERE entity_id = ? ORDER BY rowid)";

/**
 * Fill `entity_snapshots.search_text` for one entity after its snapshot row was
 * written. NULL means "search builds the text the old way", so every failure
 * here leaves the column NULL and the write itself still succeeds.
 *
 * Race-free without its own transaction (callers may already be inside one,
 * and nested transaction() is unsupported): the inputs are read, the text is
 * built, then a single UPDATE writes it only if the snapshot text, the
 * entities.canonical_name and the raw-fragment fingerprint still equal what
 * was read. A fragment or name written in between makes the UPDATE match no
 * row, leaving the NULL the triggers set. With column encryption enabled the
 * column stays NULL: plaintext search text must not sit beside ciphertext.
 */
export async function refreshEntitySearchText(db: DbConnection, entityId: string): Promise<void> {
  if (getDataKey()) return;
  try {
    const { buildEntityLexicalSearchText, joinRawFragmentPieces } =
      await import("../../shared/entity_search_text.js");
    const head = (await db
      .prepare(
        "SELECT s.snapshot AS snapshot, e.canonical_name AS canonical_name " +
          "FROM entity_snapshots s JOIN entities e ON e.id = s.entity_id WHERE s.entity_id = ?"
      )
      .get(entityId)) as { snapshot: string | null; canonical_name: string | null } | undefined;
    if (!head || head.canonical_name == null) return;
    // Rows and fingerprint come from one statement, so they describe one state.
    const fragmentRows = (await db
      .prepare(
        "SELECT fragment_key, fragment_value, (" +
          RAW_FRAGMENT_FINGERPRINT_SQL +
          ") AS fingerprint FROM raw_fragments WHERE entity_id = ? ORDER BY rowid"
      )
      .all(entityId, entityId)) as Array<{
      fragment_key: string;
      fragment_value: string | null;
      fingerprint: string;
    }>;
    const fingerprint = fragmentRows.length > 0 ? fragmentRows[0].fingerprint : "";
    const snapshot = fromDbRow("entity_snapshots", { snapshot: head.snapshot }).snapshot;
    const fragmentText = joinRawFragmentPieces(
      fragmentRows.map((row) => ({
        fragment_key: row.fragment_key,
        fragment_value: fromDbRow("raw_fragments", { fragment_value: row.fragment_value })
          .fragment_value,
      }))
    );
    const text = buildEntityLexicalSearchText(head.canonical_name, snapshot, fragmentText);
    await db
      .prepare(
        "UPDATE entity_snapshots SET search_text = ? WHERE entity_id = ? AND snapshot IS ? " +
          "AND (SELECT canonical_name FROM entities WHERE id = ?) IS ? " +
          `AND (${RAW_FRAGMENT_FINGERPRINT_SQL}) = ?`
      )
      .run(text, entityId, head.snapshot, entityId, head.canonical_name, entityId, fingerprint);
  } catch (error) {
    console.warn(
      `[search_text] left NULL for ${entityId}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Recompute an entity snapshot from inside the adapter's observation-insert
 * path (local backend parity).
 *
 * #2343: this deliberately does NOT delegate to the service-layer
 * `recomputeSnapshot`. `src/db.ts` exports this very adapter as `db`, so the
 * service function's own `db.from("observations")` fetch would re-enter the
 * adapter while it is mid-insert. What it shares with the seam instead is the
 * RULES: `attachment_resolution_sqlite.ts` expresses the same merge-alias
 * resolution, the same cycle guard, and the same depth constant against the
 * raw handle this layer has. See that module's header for why the split is
 * structural rather than duplication.
 */
export async function recomputeEntitySnapshot(db: DbDatabase, entityId: string): Promise<void> {
  const { ObservationReducer } = await import("../../reducers/observation_reducer.js");
  const reducer = new ObservationReducer();

  // Resolution and ownership are different questions. A redirected id (a merge
  // tombstone) resolves to its survivor but owns no snapshot row; writing the
  // survivor's snapshot back under it would manufacture a duplicate the flat
  // fetch never produced.
  const { resolveAttachmentTargetSqlite } =
    await import("../../services/attachment_resolution_sqlite.js");
  const target = await resolveAttachmentTargetSqlite(db, entityId);
  if (target.truncated)
    throw new Error("Entity lifecycle authority acquisition is incomplete or inconsistent");
  if (target.resolvedEntityId !== entityId) return;

  const rows = (await db
    .prepare("SELECT * FROM observations WHERE entity_id = ?")
    .all(entityId)) as Record<string, unknown>[];
  const observations = rows.map((r) => fromDbRow("observations", r)) as any[];
  if (observations.length === 0) {
    await db.prepare("DELETE FROM entity_snapshots WHERE entity_id = ?").run(entityId);
    return;
  }

  const { acquireEntityLifecycleContext } =
    await import("../../services/entity_lifecycle_storage.js");
  const context = await acquireEntityLifecycleContext(
    db,
    { id: entityId, user_id: observations[0].user_id, entity_type: observations[0].entity_type },
    observations
  );
  const snapshot = await reducer.computeSnapshot(entityId, observations, undefined, context);
  if (!snapshot) {
    await db.prepare("DELETE FROM entity_snapshots WHERE entity_id = ?").run(entityId);
    return;
  }

  const canonicalName = deriveCanonicalNameFromObject((snapshot as any).snapshot);
  const payload: Record<string, unknown> = {
    ...snapshot,
    canonical_name: canonicalName,
  };

  const columns = Object.keys(payload);
  const values = columns.map((column) => toDbValue("entity_snapshots", column, payload[column]));
  const placeholders = columns.map(() => "?").join(", ");
  await db
    .prepare(
      `INSERT OR REPLACE INTO entity_snapshots (${columns.join(", ")}) VALUES (${placeholders})`
    )
    .run(values);
  await refreshEntitySearchText(db, entityId);
}

export async function recomputeRelationshipSnapshot(
  db: DbDatabase,
  relationshipKey: string
): Promise<void> {
  const { RelationshipReducer } = await import("../../reducers/relationship_reducer.js");
  const reducer = new RelationshipReducer();

  const rows = (await db
    .prepare("SELECT * FROM relationship_observations WHERE relationship_key = ?")
    .all(relationshipKey)) as Record<string, unknown>[];
  const observations = rows.map((r) => fromDbRow("relationship_observations", r)) as any[];
  if (observations.length === 0) {
    await db
      .prepare("DELETE FROM relationship_snapshots WHERE relationship_key = ?")
      .run(relationshipKey);
    return;
  }

  const snapshot = await reducer.computeSnapshot(relationshipKey, observations);
  const payload: Record<string, unknown> = { ...snapshot };
  const columns = Object.keys(payload);
  const values = columns.map((column) =>
    toDbValue("relationship_snapshots", column, payload[column])
  );
  const placeholders = columns.map(() => "?").join(", ");
  await db
    .prepare(
      `INSERT OR REPLACE INTO relationship_snapshots (${columns.join(", ")}) VALUES (${placeholders})`
    )
    .run(values);
}

class LocalQueryBuilder {
  private table: string;
  private operation: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  private selectColumns: string | null = "*";
  private filters: string[] = [];
  private filterValues: unknown[] = [];
  private orderBy: Array<{ column: string; ascending: boolean }> = [];
  private limitValue: number | null = null;
  private offsetValue: number | null = null;
  private insertPayload: Record<string, unknown>[] | null = null;
  private updatePayload: Record<string, unknown> | null = null;
  private upsertPayload: Record<string, unknown>[] | null = null;
  private countExact = false;
  private countHead = false;
  private expectSingle = false;
  private allowNullSingle = false;
  private snapshotMaterialization = true;
  private orConditions: Array<{ clause: string; values: unknown[] }> = [];

  constructor(table: string) {
    this.table = table;
  }

  select(columns?: string, options?: { count?: "exact"; head?: boolean }): this {
    this.selectColumns = columns || "*";
    this.countExact = options?.count === "exact";
    this.countHead = options?.head === true;
    if (this.operation !== "insert" && this.operation !== "upsert") {
      this.operation = "select";
    }
    return this;
  }

  insert(payload: Record<string, unknown> | Record<string, unknown>[]): this {
    this.operation = "insert";
    this.insertPayload = Array.isArray(payload) ? payload : [payload];
    return this;
  }

  /**
   * Skip the insert-time snapshot materialization (see the `observations`
   * branch of insert). For a caller that persists the entity's snapshot itself
   * later in the same transaction: the materialized one would be overwritten,
   * and building it re-reads and re-reduces every observation of the entity
   * while the write gate is held. The entity row is still ensured.
   */
  withoutSnapshotMaterialization(): this {
    this.snapshotMaterialization = false;
    return this;
  }

  update(payload: Record<string, unknown>): this {
    this.operation = "update";
    this.updatePayload = payload;
    return this;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  upsert(
    payload: Record<string, unknown> | Record<string, unknown>[],
    _options?: { onConflict?: string }
  ): this {
    this.operation = "upsert";
    this.upsertPayload = Array.isArray(payload) ? payload : [payload];
    return this;
  }

  delete(): this {
    this.operation = "delete";
    return this;
  }

  eq(column: string, value: unknown): this {
    const col = normalizeColumnName(this.table, column);
    if (value === null) {
      this.filters.push(`${col} IS NULL`);
    } else {
      this.filters.push(`${col} = ?`);
      this.filterValues.push(value);
    }
    return this;
  }

  /** Postgrest-compatible NULL check: .is(column, null) => column IS NULL */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  is(column: string, value: null): this {
    const col = normalizeColumnName(this.table, column);
    this.filters.push(`${col} IS NULL`);
    return this;
  }

  in(column: string, values: unknown[]): this {
    const col = normalizeColumnName(this.table, column);
    if (values.length === 0) {
      this.filters.push("1 = 0");
      return this;
    }
    const placeholders = values.map(() => "?").join(", ");
    this.filters.push(`${col} IN (${placeholders})`);
    this.filterValues.push(...values);
    return this;
  }

  /**
   * Keep rows whose `column` holds the id of an entity whose type the retrieve
   * scope allows (merge chains followed, fail closed: see
   * {@link scopedEntityIdsSubquery}). A NULL column never qualifies. Evaluated in
   * the database, so counts and pages describe the narrowed set.
   */
  inScopedEntityIds(column: string, userId: string, types: string[], maxDepth: number): this {
    const col = normalizeColumnName(this.table, column);
    const { sql, values } = scopedEntityIdsSubquery(userId, types, maxDepth);
    this.filters.push(`${col} IN ${sql}`);
    this.filterValues.push(...values);
    return this;
  }

  not(column: string, operator: string, value: unknown): this {
    const col = normalizeColumnName(this.table, column);
    if (operator === "is" && value === null) {
      this.filters.push(`${col} IS NOT NULL`);
      return this;
    }
    this.filters.push(`${col} != ?`);
    this.filterValues.push(value);
    return this;
  }

  ilike(column: string, pattern: string): this {
    const col = normalizeColumnName(this.table, column);
    this.filters.push(`${col} LIKE ? COLLATE NOCASE`);
    this.filterValues.push(pattern);
    return this;
  }

  /**
   * Case-insensitive WHOLE-WORD containment (#1966).
   *
   * SQLite has no REGEXP function by default (better-sqlite3 registers none),
   * so `\b`-style boundaries are unavailable. Instead we normalize the haystack
   * in SQL — every separator character is rewritten to a space and the value is
   * padded with a leading/trailing space — then test for `% <term> %`. A term
   * therefore matches only when delimited by separators or string boundaries:
   * "CTO" hits "VP, CTO" and "Acme/CTO" but not "director" or "CTOs".
   *
   * The term is bound as a parameter (never interpolated) and its LIKE
   * metacharacters are escaped by the caller, so `%`/`_` in user input are
   * matched literally rather than acting as wildcards.
   *
   * Case folding uses SQLite's NOCASE collation, which is ASCII-only, so a
   * non-ASCII term matches only with identical casing. Callers escape the term
   * via `escapeLikeTerm` in src/services/entity_queries.ts.
   *
   * The term is separator-normalized with {@link normalizeWordBoundaryTerm}
   * (mirroring the haystack), so a term containing punctuation — "O'Brien",
   * "R&D", "100%" — matches its stored value instead of silently failing closed.
   */
  ilikeWord(column: string, term: string): this {
    const col = normalizeColumnName(this.table, column);
    this.filters.push(`${wordBoundaryHaystackSql(col)} LIKE ? ESCAPE '\\' COLLATE NOCASE`);
    this.filterValues.push(`% ${normalizeWordBoundaryTerm(term)} %`);
    return this;
  }

  gte(column: string, value: unknown): this {
    const col = normalizeColumnName(this.table, column);
    this.filters.push(`${col} >= ?`);
    this.filterValues.push(value);
    return this;
  }

  gt(column: string, value: unknown): this {
    const col = normalizeColumnName(this.table, column);
    this.filters.push(`${col} > ?`);
    this.filterValues.push(value);
    return this;
  }

  lte(column: string, value: unknown): this {
    const col = normalizeColumnName(this.table, column);
    this.filters.push(`${col} <= ?`);
    this.filterValues.push(value);
    return this;
  }

  lt(column: string, value: unknown): this {
    const col = normalizeColumnName(this.table, column);
    this.filters.push(`${col} < ?`);
    this.filterValues.push(value);
    return this;
  }

  order(column: string, options?: { ascending?: boolean }): this {
    const col = normalizeColumnName(this.table, column);
    this.orderBy.push({ column: col, ascending: options?.ascending !== false });
    return this;
  }

  range(from: number, to: number): this {
    this.offsetValue = from;
    this.limitValue = Math.max(0, to - from + 1);
    return this;
  }

  limit(limit: number): this {
    this.limitValue = limit;
    return this;
  }

  single(): this {
    this.expectSingle = true;
    this.allowNullSingle = false;
    return this;
  }

  maybeSingle(): this {
    this.expectSingle = true;
    this.allowNullSingle = true;
    return this;
  }

  or(conditions: string): this {
    const parts = conditions
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const clauses: string[] = [];
    const values: unknown[] = [];

    // SECURITY: allowlist column identifiers; values are always bound as `?`.
    // Without this check, any caller that interpolates user-controlled strings
    // into the `or(...)` clause (e.g. `mime_type.ilike.${userNeedle}`) could
    // inject arbitrary SQL into the identifier position. See docs/reports/
    // security_audit_2026_04_22.md S-3.
    const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(->>[A-Za-z_][A-Za-z0-9_]*)?$/;
    for (const part of parts) {
      const dotIdx = part.indexOf(".");
      if (dotIdx < 0) continue;
      const rawLeft = part.slice(0, dotIdx);
      const rest = part.slice(dotIdx + 1);
      const dotIdx2 = rest.indexOf(".");
      const op = dotIdx2 >= 0 ? rest.slice(0, dotIdx2) : rest;
      const value = dotIdx2 >= 0 ? rest.slice(dotIdx2 + 1) : "";

      if (!rawLeft || !op) continue;
      if (!IDENT_RE.test(rawLeft)) continue;
      const left = normalizeColumnName(this.table, rawLeft);

      if (op === "eq") {
        clauses.push(`${left} = ?`);
        values.push(value);
      } else if (op === "is" && value === "null") {
        clauses.push(`${left} IS NULL`);
      } else if (op === "ilike") {
        clauses.push(`${left} LIKE ? COLLATE NOCASE`);
        values.push(value);
      } else if (op === "like") {
        clauses.push(`${left} LIKE ?`);
        values.push(value);
      } else if (op === "neq") {
        clauses.push(`${left} != ?`);
        values.push(value);
      } else if (op === "lt") {
        const numeric = Number(value);
        clauses.push(`${left} < ?`);
        values.push(value !== "" && Number.isFinite(numeric) ? numeric : value);
      } else if (op === "cs") {
        // PostgREST cs (contains) - for JSON arrays, do a LIKE check on the TEXT column
        clauses.push(`${left} LIKE ?`);
        values.push(`%${value.replace(/^\["|"\]$/, "").replace(/^"|"$/g, "")}%`);
      }
    }

    if (clauses.length > 0) {
      this.orConditions.push({ clause: `(${clauses.join(" OR ")})`, values });
    }
    return this;
  }

  async execute(): Promise<QueryResult<any>> {
    // Every adapter write to schema_registry brackets the in-memory schema
    // lookup cache, so no lookup can serve or store a row this write changes
    // until the write has committed or rolled back (schema_registry_cache.ts).
    if (this.operation !== "select" && this.table === "schema_registry") {
      const endWrite = beginSchemaRegistryWrite();
      try {
        return await this.executeStatement();
      } finally {
        endWrite();
      }
    }
    return this.executeStatement();
  }

  private async executeStatement(): Promise<QueryResult<any>> {
    const whereClauses: string[] = [];
    const values: unknown[] = [];

    if (this.filters.length > 0) {
      whereClauses.push(...this.filters);
      values.push(...this.filterValues.map(toBindValue));
    }
    if (this.orConditions.length > 0) {
      const orClause = this.orConditions.map((o) => o.clause).join(" AND ");
      whereClauses.push(orClause);
      for (const condition of this.orConditions) {
        values.push(...condition.values.map(toBindValue));
      }
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    // Capture the last SQLite lock error so a retry-exhausted envelope can
    // preserve its `code`/`errno` instead of returning a string-only message.
    let lastLockError: { code?: string; errno?: number; message?: string } | null = null;
    for (let lockRetry = 0; lockRetry < SQLITE_LOCK_MAX_RETRIES; lockRetry += 1) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const db = await getDb();
        try {
          if (this.operation !== "select" && this.operation !== "delete") {
            const payloads =
              this.insertPayload ??
              this.upsertPayload ??
              (this.updatePayload ? [this.updatePayload] : []);
            assertOrdinaryLifecyclePayload(this.table, payloads);
            if (this.table === "observations" && this.operation === "upsert")
              await assertOrdinaryLifecycleUpsert(db, payloads);
          }
          if (this.operation === "delete" && this.table.startsWith("entity_lifecycle_"))
            assertOrdinaryLifecyclePayload(this.table, []);
          if (this.operation === "select") {
            const countRow = this.countExact
              ? ((await db
                  .prepare(`SELECT COUNT(*) as count FROM ${this.table} ${whereSql}`)
                  .get(values)) as { count: number } | undefined)
              : undefined;
            const count = countRow?.count;

            if (this.countHead) {
              return { data: null, error: null, count };
            }

            const orderSql =
              this.orderBy.length > 0
                ? `ORDER BY ${this.orderBy
                    .map((o) => `${o.column} ${o.ascending ? "ASC" : "DESC"}`)
                    .join(", ")}`
                : "";
            // SECURITY (advisory 2026-08-07-sort-by-order-by-sql-injection, Fix
            // item 3): LIMIT/OFFSET are interpolated into query text. Every
            // current caller coerces to a validated integer upstream, but coerce
            // again here so this raw sink cannot inject if a future caller passes
            // an unvalidated value — a non-integer is rejected rather than spliced.
            // Number.isSafeInteger (not isInteger): |n| >= 1e21 is still an
            // "integer" but stringifies to exponential notation ("1e+21"), which
            // is not a plain decimal token. Not injectable — the form carries no
            // SQL metacharacters — but rejecting it keeps this sink strictly
            // plain-decimal, which is what the guard claims to guarantee.
            const asSqlCount = (value: number, label: string): number => {
              if (!Number.isSafeInteger(value) || value < 0) {
                throw new Error(`Unsafe ${label} value rejected: ${JSON.stringify(value)}`);
              }
              return value;
            };
            const limitSql =
              this.limitValue !== null ? `LIMIT ${asSqlCount(this.limitValue, "LIMIT")}` : "";
            const offsetSql =
              this.offsetValue !== null ? `OFFSET ${asSqlCount(this.offsetValue, "OFFSET")}` : "";

            const sql =
              `SELECT ${this.selectColumns || "*"} FROM ${this.table} ${whereSql} ${orderSql} ${limitSql} ${offsetSql}`.trim();
            const rows = (await db.prepare(sql).all(values)).map((row: any) =>
              fromDbRow(this.table, row)
            );

            if (this.expectSingle) {
              const row = rows[0] || null;
              if (!row && !this.allowNullSingle) {
                const detail = whereSql || "no filter applied";
                return {
                  data: null,
                  error: {
                    message: `SELECT on table '${this.table}' returned no rows (expected exactly one). Query had: ${detail}.`,
                    code: "PGRST116",
                  },
                };
              }
              return { data: row, error: null, count };
            }

            return { data: rows, error: null, count };
          }

          if (this.operation === "insert" && this.insertPayload) {
            const inserted: Record<string, unknown>[] = [];
            for (const item of this.insertPayload) {
              const payload = { ...item };

              // Compatibility: observations.priority -> observations.source_priority
              if (
                this.table === "observations" &&
                "priority" in payload &&
                !("source_priority" in payload)
              ) {
                payload["source_priority"] = payload["priority"];
                delete payload["priority"];
              }

              // Parity with Postgres: supply required observation columns when omitted by tests/helpers.
              if (this.table === "observations") {
                // Compatibility: some tests use observations.id as entity identifier.
                if (
                  !("entity_id" in payload) &&
                  typeof payload["id"] === "string" &&
                  /^ent_/i.test(payload["id"] as string)
                ) {
                  payload["entity_id"] = payload["id"];
                }
                if (!("schema_version" in payload)) payload["schema_version"] = "1.0";
                if (!("observed_at" in payload)) payload["observed_at"] = new Date().toISOString();
              }

              // Parity with Postgres: derive relationship_key when omitted.
              if (this.table === "relationship_observations") {
                const hasKey =
                  typeof payload["relationship_key"] === "string" && payload["relationship_key"];
                if (!hasKey) {
                  const rt =
                    typeof payload["relationship_type"] === "string"
                      ? payload["relationship_type"]
                      : "";
                  const se =
                    typeof payload["source_entity_id"] === "string"
                      ? payload["source_entity_id"]
                      : "";
                  const te =
                    typeof payload["target_entity_id"] === "string"
                      ? payload["target_entity_id"]
                      : "";
                  if (rt && se && te) {
                    payload["relationship_key"] = `${rt}:${se}:${te}`;
                  }
                }
                if (!("observed_at" in payload)) payload["observed_at"] = new Date().toISOString();
                if (!("source_priority" in payload)) payload["source_priority"] = 0;
                if (!("metadata" in payload)) payload["metadata"] = {};
              }

              // Parity: entity_snapshots.canonical_name column for filtering.
              if (this.table === "entity_snapshots" && !("canonical_name" in payload)) {
                const derived = deriveCanonicalNameFromObject(payload["snapshot"]);
                if (derived) payload["canonical_name"] = derived;
              }

              if (TABLES_WITH_ID.has(this.table) && !payload.id) {
                if (DETERMINISTIC_ID_TABLES.has(this.table)) {
                  console.warn(
                    `[DETERMINISM] Missing ID for ${this.table} insert; falling back to randomUUID. Callers should provide deterministic IDs for domain tables.`
                  );
                }
                payload.id = crypto.randomUUID();
              }
              // Only add created_at for tables that have this column
              // entity_snapshots and relationship_snapshots don't have created_at
              const TABLES_WITHOUT_CREATED_AT = new Set([
                "entity_snapshots",
                "relationship_snapshots",
              ]);
              if ("created_at" in payload === false && !TABLES_WITHOUT_CREATED_AT.has(this.table)) {
                payload.created_at = new Date().toISOString();
              }
              const columns = Object.keys(payload);
              const values = columns.map((column) =>
                toDbValue(this.table, column, payload[column])
              );
              const placeholders = columns.map(() => "?").join(", ");
              await db
                .prepare(
                  `INSERT INTO ${this.table} (${columns.join(", ")}) VALUES (${placeholders})`
                )
                .run(values);
              inserted.push(payload);

              // Local backend parity: inserts can materialize related state (entities + snapshots).
              if (this.table === "observations") {
                await ensureEntityRowForObservation(db, payload);
                if (this.snapshotMaterialization && typeof payload["entity_id"] === "string") {
                  await recomputeEntitySnapshot(db, payload["entity_id"] as string);
                }
              }
              if (this.table === "entity_snapshots") {
                await ensureEntityRowForSnapshot(db, payload);
                if (typeof payload["entity_id"] === "string")
                  await refreshEntitySearchText(db, payload["entity_id"] as string);
              }
              if (this.table === "relationship_observations") {
                const rk = payload["relationship_key"];
                if (typeof rk === "string" && rk) {
                  await recomputeRelationshipSnapshot(db, rk);
                }
              }
            }

            if (this.selectColumns) {
              return { data: this.expectSingle ? inserted[0] : inserted, error: null };
            }
            return { data: null, error: null };
          }

          if (this.operation === "update" && this.updatePayload) {
            const payload = { ...this.updatePayload };
            const columns = Object.keys(payload);
            const updateValues = columns.map((column) =>
              toDbValue(this.table, column, payload[column])
            );
            const updateSql = columns.map((column) => `${column} = ?`).join(", ");

            // Report the affected-row count so a caller whose filter encodes an
            // expected state (a conditional update) can tell whether it applied.
            const updateResult = await db
              .prepare(`UPDATE ${this.table} SET ${updateSql} ${whereSql}`)
              .run([...updateValues, ...values]);
            const changedRows = Number(updateResult?.changes ?? 0);

            if (this.selectColumns) {
              const rows = (
                await db
                  .prepare(`SELECT ${this.selectColumns} FROM ${this.table} ${whereSql}`)
                  .all(values)
              ).map((row: any) => fromDbRow(this.table, row));
              if (this.expectSingle) {
                const row = rows[0] || null;
                if (!row && !this.allowNullSingle) {
                  const detail = whereSql || "no filter applied";
                  return {
                    data: null,
                    error: {
                      message: `UPDATE on table '${this.table}' then SELECT returned no rows (expected exactly one). Query had: ${detail}.`,
                      code: "PGRST116",
                    },
                  };
                }
                return { data: row, error: null, count: changedRows };
              }
              return { data: rows, error: null, count: changedRows };
            }
            return { data: null, error: null, count: changedRows };
          }

          if (this.operation === "upsert" && this.upsertPayload) {
            const inserted: Record<string, unknown>[] = [];
            for (const item of this.upsertPayload) {
              const payload = { ...item };

              if (this.table === "entity_snapshots" && !("canonical_name" in payload)) {
                const derived = deriveCanonicalNameFromObject(payload["snapshot"]);
                if (derived) payload["canonical_name"] = derived;
              }

              if (TABLES_WITH_ID.has(this.table) && !payload.id) {
                if (DETERMINISTIC_ID_TABLES.has(this.table)) {
                  console.warn(
                    `[DETERMINISM] Missing ID for ${this.table} upsert; falling back to randomUUID. Callers should provide deterministic IDs for domain tables.`
                  );
                }
                payload.id = crypto.randomUUID();
              }
              const columns = Object.keys(payload);
              const values = columns.map((column) =>
                toDbValue(this.table, column, payload[column])
              );
              const placeholders = columns.map(() => "?").join(", ");
              await db
                .prepare(
                  `INSERT OR REPLACE INTO ${this.table} (${columns.join(", ")}) VALUES (${placeholders})`
                )
                .run(values);
              inserted.push(payload);

              if (this.table === "entity_snapshots") {
                await ensureEntityRowForSnapshot(db, payload);
                if (typeof payload["entity_id"] === "string")
                  await refreshEntitySearchText(db, payload["entity_id"] as string);
              }
            }
            if (this.selectColumns) {
              return { data: this.expectSingle ? inserted[0] : inserted, error: null };
            }
            return { data: null, error: null };
          }

          if (this.operation === "delete") {
            await db.prepare(`DELETE FROM ${this.table} ${whereSql}`).run(values);
            return { data: null, error: null };
          }

          return { data: null, error: { message: "Unsupported operation" } };
        } catch (error: any) {
          if (attempt === 0 && isRecoverableSqliteConnectionError(error)) {
            clearDbCache();
            continue;
          }
          if (isSqliteLockError(error)) {
            // Capture for the retry-exhausted envelope, then break out of the
            // connection-retry inner loop; the outer lock-retry loop will sleep
            // and try again.
            lastLockError = {
              code: error?.code,
              errno: error?.errno,
              message: error?.message || String(error),
            };
            break;
          }
          const msg = error.message || String(error);
          const code = mapSqliteErrorToPostgres(error);
          return { data: null, error: { message: msg, ...(code ? { code } : {}) } };
        }
      }
      // If we reach here inside the lock-retry loop, a lock error occurred.
      // Sleep with exponential backoff before the next attempt.
      if (lockRetry < SQLITE_LOCK_MAX_RETRIES - 1) {
        const delay = SQLITE_LOCK_BASE_DELAY_MS * Math.pow(2, lockRetry);
        await sleep(delay);
      }
    } // end lock-retry loop

    // Retry exhausted: surface a DB_CONNECTION_FAILED envelope so callers can
    // distinguish lock-exhaustion from arbitrary adapter failures and so the
    // originating SQLite `code`/`errno` is preserved for logging. Per
    // `docs/reference/error_codes.md`, this is HTTP 503 / Retry? Yes.
    return {
      data: null,
      error: {
        message: lastLockError?.message
          ? `SQLite database is locked: maximum retries exceeded (${lastLockError.message})`
          : "SQLite database is locked: maximum retries exceeded",
        code: "DB_CONNECTION_FAILED",
        ...(lastLockError?.code ? { sqlite_code: lastLockError.code } : {}),
        ...(lastLockError?.errno !== undefined ? { sqlite_errno: lastLockError.errno } : {}),
      },
    };
  }

  then<TResult1 = QueryResult<any>, TResult2 = never>(
    onfulfilled?: ((value: QueryResult<any>) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }
}

class LocalStorageBucket {
  private bucket: string;

  constructor(bucket: string) {
    this.bucket = bucket;
  }

  private resolvePath(objectPath: string): string {
    const root =
      this.bucket === "sources"
        ? path.resolve(config.rawStorageDir)
        : path.resolve(config.dataDir, "storage", this.bucket);
    // Reject absolute paths, URL schemes, and null bytes outright so a later
    // `path.resolve` cannot escape the storage root.
    if (
      typeof objectPath !== "string" ||
      objectPath.length === 0 ||
      objectPath.includes("\0") ||
      /^[a-z][a-z0-9+.-]*:\/\//i.test(objectPath) ||
      path.isAbsolute(objectPath)
    ) {
      throw new Error(`STORAGE_PATH_REJECTED: ${objectPath}`);
    }
    const resolved = path.resolve(root, objectPath);
    const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
    if (resolved !== root && !resolved.startsWith(rootWithSep)) {
      throw new Error(`STORAGE_PATH_TRAVERSAL_BLOCKED: ${objectPath}`);
    }
    return resolved;
  }

  async upload(
    objectPath: string,
    data: Buffer,
    options?: { upsert?: boolean; contentType?: string }
  ): Promise<QueryResult<null>> {
    const targetPath = this.resolvePath(objectPath);
    const dir = path.dirname(targetPath);
    const root =
      this.bucket === "sources"
        ? path.resolve(config.rawStorageDir)
        : path.resolve(config.dataDir, "storage", this.bucket);

    const assertNoLinkedParent = async () => {
      let current = root;
      for (const component of ["", ...path.relative(root, dir).split(path.sep).filter(Boolean)]) {
        if (component) current = path.join(current, component);
        try {
          if ((await fs.lstat(current)).isSymbolicLink()) {
            throw new Error("Stored object parent is a link");
          }
        } catch (error: any) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    };

    try {
      await assertNoLinkedParent();
      mkdirSync(dir, { recursive: true });
      await assertNoLinkedParent();
      if (!options?.upsert) {
        try {
          const handle = await fs.open(targetPath, "wx");
          try {
            await handle.writeFile(data);
          } finally {
            await handle.close();
          }
        } catch (error: any) {
          if (error.code === "EEXIST") {
            return {
              data: null,
              error: { message: "File already exists", code: "STORAGE_FILE_EXISTS" },
            };
          }
          throw error;
        }
      } else {
        const temporaryPath = path.join(dir, `.stored-object-${crypto.randomUUID()}`);
        try {
          const handle = await fs.open(temporaryPath, "wx");
          try {
            await handle.writeFile(data);
          } finally {
            await handle.close();
          }
          await assertNoLinkedParent();
          await fs.rename(temporaryPath, targetPath);
        } finally {
          await fs.unlink(temporaryPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          });
        }
      }
      return { data: null, error: null };
    } catch (error: any) {
      return { data: null, error: { message: error.message || String(error) } };
    }
  }

  async download(
    objectPath: string
  ): Promise<QueryResult<{ arrayBuffer: () => Promise<ArrayBuffer> }>> {
    const targetPath = this.resolvePath(objectPath);
    try {
      const file = await fs.readFile(targetPath);
      return {
        data: {
          arrayBuffer: async () =>
            file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength),
        },
        error: null,
      };
    } catch (error: any) {
      return { data: null, error: { message: error.message || String(error) } };
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async createSignedUrl(
    objectPath: string,
    _expiresIn: number
  ): Promise<QueryResult<{ signedUrl: string }>> {
    const targetPath = this.resolvePath(objectPath);
    const signedUrl = `file://${targetPath}`;
    return { data: { signedUrl }, error: null };
  }
}

class LocalStorageClient {
  from(bucket: string): LocalStorageBucket {
    return new LocalStorageBucket(bucket);
  }
}

class LocalAuthAdmin {
  async getUserById(
    userId: string
  ): Promise<QueryResult<{ user: { id: string; email?: string | null } | null }>> {
    const db = await getDb();
    const user = (await db.prepare("SELECT id, email FROM auth_users WHERE id = ?").get(userId)) as
      | { id: string; email?: string | null }
      | undefined;
    if (!user) {
      return { data: null, error: { message: "User not found", code: "PGRST116" } };
    }
    return { data: { user }, error: null };
  }

  async createUser(payload: {
    id?: string;
    email?: string;
    email_confirm?: boolean;
  }): Promise<QueryResult<{ user: { id: string; email?: string | null } }>> {
    const db = await getDb();
    const id = payload.id || crypto.randomUUID();
    const email = payload.email || null;
    await db
      .prepare("INSERT INTO auth_users (id, email, created_at) VALUES (?, ?, ?)")
      .run(id, email, new Date().toISOString());
    return { data: { user: { id, email } }, error: null };
  }

  async listUsers(): Promise<QueryResult<{ users: Array<{ id: string; email?: string | null }> }>> {
    const db = await getDb();
    const users = await db.prepare("SELECT id, email FROM auth_users").all();
    return { data: { users: users as any }, error: null };
  }

  async generateLink(payload: {
    type: string;
    email: string;
    options?: { redirectTo?: string };
  }): Promise<QueryResult<{ properties: { action_link: string } }>> {
    const db = await getDb();
    const user = (await db
      .prepare("SELECT id, email FROM auth_users WHERE email = ?")
      .get(payload.email)) as { id: string; email?: string } | undefined;
    if (!user) {
      return { data: null, error: { message: "User not found", code: "PGRST116" } };
    }

    const accessToken = `local_${crypto.randomUUID()}`;
    const refreshToken = `local_refresh_${crypto.randomUUID()}`;
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const sessionId = crypto.randomUUID();

    await db
      .prepare(
        "INSERT INTO auth_sessions (id, user_id, access_token, refresh_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(sessionId, user.id, accessToken, refreshToken, expiresAt, new Date().toISOString());

    const redirectTo = payload.options?.redirectTo || "http://localhost:5173";
    const actionLink = `${redirectTo}#access_token=${accessToken}&refresh_token=${refreshToken}`;

    return { data: { properties: { action_link: actionLink } }, error: null };
  }
}

class LocalAuthClient {
  admin = new LocalAuthAdmin();

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async refreshSession(_opts: { refresh_token: string }): Promise<QueryResult<{ session: null }>> {
    return {
      data: { session: null },
      error: { message: "Token refresh not supported in local backend", code: "AUTH_LOCAL" },
    };
  }

  async getUser(
    token: string
  ): Promise<QueryResult<{ user: { id: string; email?: string | null } }>> {
    const db = await getDb();
    const session = (await db
      .prepare("SELECT user_id, access_token, expires_at FROM auth_sessions WHERE access_token = ?")
      .get(token)) as { user_id: string; expires_at: string | null } | undefined;
    if (!session) {
      return { data: null, error: { message: "Invalid token", code: "AUTH_INVALID" } };
    }
    if (session.expires_at && new Date(session.expires_at).getTime() < Date.now()) {
      return { data: null, error: { message: "Token expired", code: "AUTH_EXPIRED" } };
    }
    const user = (await db
      .prepare("SELECT id, email FROM auth_users WHERE id = ?")
      .get(session.user_id)) as { id: string; email?: string | null } | undefined;
    if (!user) {
      return { data: null, error: { message: "User not found", code: "PGRST116" } };
    }
    return { data: { user: user as any }, error: null };
  }
}

export class LocalDbClient {
  storage = new LocalStorageClient();
  auth = new LocalAuthClient();

  from(table: string): LocalQueryBuilder {
    return new LocalQueryBuilder(table);
  }
}

export function createLocalDbClient(): LocalDbClient {
  return new LocalDbClient();
}
