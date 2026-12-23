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
 * What the libSQL client opens for a `file:` URL whose scheme is not the
 * lowercase one the opener's own file driver recognises (`FILE:`, `File:`).
 * The client reads the scheme case-insensitively, drops the query and fragment,
 * percent-decodes the path and opens `:memory:` in process; any other path is a
 * file, resolved against the working directory. `undefined` for a form the
 * client refuses (the opener would not have started).
 */
function clientFileTarget(url: string): { inMemory: boolean; filePath?: string } | undefined {
  const match = /^file:(\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/is.exec(url.trim());
  if (!match) return undefined;
  const host = (match[2] ?? "").toLowerCase();
  if (match[1] !== undefined && host !== "" && host !== "localhost") return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(match[3]);
  } catch {
    return undefined;
  }
  if (decoded === ":memory:") return { inMemory: true };
  return { inMemory: false, filePath: path.resolve(decoded) };
}

/**
 * True when the database the opener builds lives in process: a lowercase
 * `file:` URL is converted exactly as the file driver converts it, any other
 * `file:` spelling is read as the client reads it, and a bare `:memory:` is the
 * client's in-process database.
 */
function isInMemoryDatabase(cfg: StorageDisclosureConfig): boolean {
  // sqlite, and libsql with no URL, open `NEOTOMA_SQLITE_PATH`; `:memory:` there opens no file.
  if (cfg.dbBackend !== "libsql" || !cfg.dbUrl) return cfg.sqlitePath.trim() === ":memory:";
  if (cfg.dbUrl.startsWith("file:")) return fileUrlToPath(cfg.dbUrl) === ":memory:";
  if (/^file:/i.test(cfg.dbUrl.trim())) return clientFileTarget(cfg.dbUrl)?.inMemory === true;
  return cfg.dbUrl.trim() === ":memory:";
}

function activeDatabaseIsRemote(cfg: StorageDisclosureConfig): boolean {
  if (cfg.dbBackend !== "libsql") return false;
  return Boolean(cfg.dbUrl) && !isLocalLibsqlUrl(cfg.dbUrl);
}

/**
 * Absolute path of the database file actually opened, or undefined when the
 * database is remote or lives in process.
 */
function resolveDbPath(cfg: StorageDisclosureConfig): string | undefined {
  // `NEOTOMA_SQLITE_PATH` may be relative; the opener resolves it against the
  // working directory, so the disclosed path is that absolute file.
  if (cfg.dbBackend !== "libsql" || !cfg.dbUrl)
    return isInMemoryDatabase(cfg) ? undefined : path.resolve(cfg.sqlitePath);
  if (isInMemoryDatabase(cfg)) return undefined;
  // A lowercase `file:` prefix reaches the file driver, which opens exactly
  // this path (query text included).
  if (cfg.dbUrl.startsWith("file:")) return path.resolve(fileUrlToPath(cfg.dbUrl));
  // Other spellings of `file:` go to the client, which opens its own reading.
  if (/^file:/i.test(cfg.dbUrl.trim())) return clientFileTarget(cfg.dbUrl)?.filePath;
  return undefined;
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
