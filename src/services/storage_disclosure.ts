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
 * separate boolean, `db_url_configured`; the URL itself, its host and any auth
 * token are never disclosed.
 */
import { config } from "../config.js";

export type StorageDbBackend = "sqlite" | "libsql";

export interface StorageDisclosure {
  storage_backend: StorageDbBackend;
  db_url_configured: boolean;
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

function isFileUrl(url: string): boolean {
  return url.toLowerCase().startsWith("file:");
}

/**
 * Absolute path of the database file actually opened, or undefined when the
 * database is remote. Mirrors `libsqlUrl()` / the sqlite branch of `openDb()`
 * in `src/repositories/db/connection.ts`.
 */
function resolveDbPath(cfg: StorageDisclosureConfig): string | undefined {
  if (cfg.dbBackend !== "libsql" || !cfg.dbUrl) return cfg.sqlitePath;
  if (!isFileUrl(cfg.dbUrl)) return undefined;
  // `file:///abs/x.db` (authority form) and `file:/abs/x.db` both name /abs/x.db.
  const rest = cfg.dbUrl.slice("file:".length);
  return rest.startsWith("//") ? rest.slice(2) : rest;
}

export function buildStorageDisclosure(
  options: StorageDisclosureOptions,
  cfg: StorageDisclosureConfig = config
): StorageDisclosure | undefined {
  if (cfg.storageBackend !== "local") return undefined;
  const disclosure: StorageDisclosure = {
    storage_backend: cfg.dbBackend,
    db_url_configured: Boolean(cfg.dbUrl) && !isFileUrl(cfg.dbUrl),
  };
  if (options.includeEnvironment) {
    disclosure.environment = cfg.environment === "production" ? "production" : "development";
  }
  if (options.includePaths) {
    disclosure.data_dir = cfg.dataDir;
    const dbPath = resolveDbPath(cfg);
    if (dbPath !== undefined) disclosure.db_path = dbPath;
  }
  return disclosure;
}
