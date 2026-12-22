/** The storage block the account check returns (`GET /me`). */
export type StorageBlock = {
  storage_backend?: string;
  db_url_configured?: boolean;
  db_path?: string;
  data_dir?: string;
} | null | undefined;

/**
 * What to show under "Storage" when there is no local database path: a remote
 * database is named as remote (its URL is never disclosed), and the
 * path-withheld wording is kept for a local database whose path the caller may
 * not see.
 */
export function storageDetailMessage(storage: StorageBlock): string {
  if (storage?.db_url_configured === true) {
    return "Remote database. Its URL is not shown; confirm the target in the server configuration.";
  }
  return "Local SQLite path is not disclosed for this session.";
}
