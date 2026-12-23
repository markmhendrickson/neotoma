import { describe, expect, it } from "vitest";
import { storageDetailMessage } from "../../inspector/src/components/layout/storage_detail";

describe("storageDetailMessage", () => {
  it("names a remote database as remote, not as a hidden local file", () => {
    const message = storageDetailMessage({ storage_backend: "libsql", db_url_configured: true });
    expect(message).toContain("Remote database");
    expect(message).not.toContain("SQLite");
  });

  it("describes a withheld local path without naming SQLite, whatever the driver", () => {
    for (const storage of [
      { storage_backend: "sqlite", db_url_configured: false },
      { storage_backend: "libsql", db_url_configured: false },
      undefined,
      null,
    ]) {
      expect(storageDetailMessage(storage)).toBe(
        "The local database file path is not disclosed for this session.",
      );
    }
  });

  it("says an in-process database has no file", () => {
    const message = storageDetailMessage({
      storage_backend: "libsql",
      db_url_configured: false,
      db_in_memory: true,
    });
    expect(message).toContain("In-memory");
    expect(message).not.toContain("not disclosed");
  });

  it("never says SQLite for a libsql database", () => {
    expect(
      storageDetailMessage({ storage_backend: "libsql", db_url_configured: false }),
    ).not.toContain("SQLite");
  });
});
