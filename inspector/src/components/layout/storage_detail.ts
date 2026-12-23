/** The storage block the account check returns (`GET /me`). */
export type StorageBlock = {
  storage_backend?: string;
  db_url_configured?: boolean;
  db_path?: string;
  data_dir?: string;
} | null | undefined;

/**
 * What to show under "Storage" when there is no local database path: a remote
 * database is named as remote (its URL is never disclosed), and a local
 * database whose file path the caller may not see is described without naming
 * a driver (it can be SQLite or a libsql file).
 */
export function storageDetailMessage(storage: StorageBlock): string {
  if (storage?.db_url_configured === true) {
    return "Remote database. Its URL is not shown; confirm the target in the server configuration.";
  }
  return "The local database file path is not disclosed for this session.";
}
