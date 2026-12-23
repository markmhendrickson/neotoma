/**
 * Storage disclosure for the account-check surfaces (#2071).
 *
 * One builder feeds HTTP `GET /me`, `POST /get_authenticated_user`, the MCP
 * `get_authenticated_user` tool and (through the HTTP route) CLI
 * `auth whoami`, so the four surfaces cannot drift apart again.
 *
 * `storage_backend` reports the active database driver (`config.dbBackend`),
 * not `config.storageBackend` (which stays "local" and keeps gating the
 * filesystem / raw-storage / OAuth paths). Whether the database is remote is a
 * separate boolean, `db_url_configured` (true only when the active database is a remote
 * URL; a URL the sqlite backend ignores does not count); the URL itself, its host and any auth
 * token are never disclosed.
 */
import path from "node:path";
import { config } from "../config.js";
import { fileUrlToPath } from "../repositories/db/file_url.js";

export type StorageDbBackend = "sqlite" | "libsql";

export interface StorageDisclosure {
  storage_backend: StorageDbBackend;
  db_url_configured: boolean;
  /** True when the client opens an in-process (`:memory:`) database: no file exists. */
  db_in_memory?: boolean;
  environment?: "development" | "production";
  data_dir?: string;
  db_path?: string;
}

export interface StorageDisclosureOptions {
  /** Include absolute `data_dir` / `db_path`. Callers decide locality. */
  includePaths: boolean;
  /** Include the active NEOTOMA_ENV (#1905). */
  includeEnvironment?: boolean;
}

/** The subset of config this builder reads; injectable for tests. */
export interface StorageDisclosureConfig {
  storageBackend: string;
  dbBackend: StorageDbBackend;
  dbUrl: string;
  dataDir: string;
  sqlitePath: string;
  environment: string;
}

/**
 * Whether the ACTIVE database is a remote URL, mirroring `openDb()` in
 * `src/repositories/db/connection.ts`: the sqlite backend never reads
 * `NEOTOMA_DB_URL` (a remote URL there fails at startup, any other value is
 * ignored with a warning and the local file opens), and the libsql backend opens
 * `dbUrl || file:<sqlitePath>`, local exactly when that URL starts with `file:`.
 */
/**
 * The libSQL client reads the URL scheme case-insensitively and opens
 * `:memory:` in process, so those are local too even though the opener's own
 * `file:` test is case-sensitive.
 */
function isLocalLibsqlUrl(url: string): boolean {
  const trimmed = url.trim();
  return /^file:/i.test(trimmed) || trimmed === ":memory:";
}

/**
 * True when the database the opener builds lives in process: a `file:` URL is
 * converted exactly as the file driver converts it, any other local form is
 * read as the client reads it. Both name `:memory:` for an in-process database.
 */
function isInMemoryDatabase(cfg: StorageDisclosureConfig): boolean {
  if (cfg.dbBackend !== "libsql" || !cfg.dbUrl) return false;
  const effective = cfg.dbUrl.startsWith("file:") ? fileUrlToPath(cfg.dbUrl) : cfg.dbUrl.trim();
  return effective === ":memory:";
}

function activeDatabaseIsRemote(cfg: StorageDisclosureConfig): boolean {
  if (cfg.dbBackend !== "libsql") return false;
  return Boolean(cfg.dbUrl) && !isLocalLibsqlUrl(cfg.dbUrl);
}

/**
 * Absolute path of the database file actually opened, or undefined when the
 * database is remote. Uses the opener's own conversion (`fileUrlToPath`).
 */
function resolveDbPath(cfg: StorageDisclosureConfig): string | undefined {
  // `NEOTOMA_SQLITE_PATH` may be relative; the opener resolves it against the
  // working directory, so the disclosed path is that absolute file.
  if (cfg.dbBackend !== "libsql" || !cfg.dbUrl) return path.resolve(cfg.sqlitePath);
  // Only a lowercase `file:` prefix reaches the file driver, which opens
  // exactly this path (query text included). The client-handled local forms
  // (other scheme case, `:memory:`) open in process and name no file we can state.
  if (!cfg.dbUrl.startsWith("file:") || isInMemoryDatabase(cfg)) return undefined;
  return path.resolve(fileUrlToPath(cfg.dbUrl));
}

export function buildStorageDisclosure(
  options: StorageDisclosureOptions,
  cfg: StorageDisclosureConfig = config
): StorageDisclosure | undefined {
  if (cfg.storageBackend !== "local") return undefined;
  const disclosure: StorageDisclosure = {
    storage_backend: cfg.dbBackend,
    db_url_configured: activeDatabaseIsRemote(cfg),
  };
  if (isInMemoryDatabase(cfg)) disclosure.db_in_memory = true;
  if (options.includeEnvironment) {
    disclosure.environment = cfg.environment === "production" ? "production" : "development";
  }
  if (options.includePaths) {
    // Absolute, as the OpenAPI contract states, even for a relative setting.
    disclosure.data_dir = path.resolve(cfg.dataDir);
    const dbPath = resolveDbPath(cfg);
    if (dbPath !== undefined) disclosure.db_path = dbPath;
  }
  return disclosure;
}
