import { describe, expect, it } from "vitest";
import { storageDetailMessage } from "./storage_detail";

describe("storageDetailMessage", () => {
  it("names a remote database as remote, not as a hidden local file", () => {
    const message = storageDetailMessage({ storage_backend: "libsql", db_url_configured: true });
    expect(message).toContain("Remote database");
    expect(message).not.toContain("SQLite");
  });

  it("keeps the path-withheld wording for a local database", () => {
    for (const storage of [
      { storage_backend: "sqlite", db_url_configured: false },
      { storage_backend: "libsql", db_url_configured: false },
      undefined,
      null,
    ]) {
      expect(storageDetailMessage(storage)).toBe(
        "Local SQLite path is not disclosed for this session.",
      );
    }
  });
});
