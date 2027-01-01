/**
 * Shared `file:` URL handling for the database opener, the libSQL driver and the
 * storage disclosure (#2071), so all three agree on which database is local and
 * which file it is. Keep this module free of heavy imports.
 */

/** True when the database URL names a local file (the opener's own test). */
export function isLocalFileDbUrl(url: string): boolean {
  return url.startsWith("file:");
}

/** Convert a file: URL (file:/path, file:///path) to a filesystem path. */
export function fileUrlToPath(url: string): string {
  return url.slice("file:".length).replace(/^\/\//, "/");
}
