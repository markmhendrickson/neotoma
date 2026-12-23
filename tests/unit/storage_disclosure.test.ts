import path from "node:path";
import { describe, expect, it } from "vitest";
import { fileUrlToPath } from "../../src/repositories/db/file_url.js";

import {
  buildStorageDisclosure,
  type StorageDisclosureConfig,
} from "../../src/services/storage_disclosure.js";

const base: StorageDisclosureConfig = {
  storageBackend: "local",
  dbBackend: "sqlite",
  dbUrl: "",
  dataDir: "/tmp/neotoma-test/data",
  sqlitePath: "/tmp/neotoma-test/data/neotoma.db",
  environment: "development",
};

describe("buildStorageDisclosure (#2071)", () => {
  it("sqlite: reports the sqlite driver and the local file", () => {
    expect(buildStorageDisclosure({ includePaths: true }, base)).toEqual({
      storage_backend: "sqlite",
      db_url_configured: false,
      data_dir: base.dataDir,
      db_path: base.sqlitePath,
    });
  });

  it("libsql without a URL: reports libsql on the derived local file", () => {
    expect(
      buildStorageDisclosure({ includePaths: true }, { ...base, dbBackend: "libsql" })
    ).toEqual({
      storage_backend: "libsql",
      db_url_configured: false,
      data_dir: base.dataDir,
      db_path: base.sqlitePath,
    });
  });

  it("a relative sqlite path is reported as the absolute file the server opens", () => {
    for (const dbBackend of ["sqlite", "libsql"] as const) {
      const out = buildStorageDisclosure(
        { includePaths: true },
        { ...base, dbBackend, dbUrl: "", sqlitePath: "data/relative.db" }
      );
      expect(out?.db_path, dbBackend).toBe(path.resolve("data/relative.db"));
      expect(path.isAbsolute(out?.db_path ?? ""), dbBackend).toBe(true);
    }
  });

  it("a relative data directory is reported as an absolute path", () => {
    const out = buildStorageDisclosure(
      { includePaths: true },
      { ...base, dataDir: "relative-data" }
    );
    expect(out?.data_dir).toBe(path.resolve("relative-data"));
    expect(path.isAbsolute(out?.data_dir ?? "")).toBe(true);
  });

  it("libsql URL forms the client treats as local are not reported remote", () => {
    for (const dbUrl of [":memory:", "file::memory:", "FILE::memory:", "File:%3Amemory%3A"]) {
      const out = buildStorageDisclosure(
        { includePaths: true },
        { ...base, dbBackend: "libsql", dbUrl }
      );
      expect(out?.db_url_configured, dbUrl).toBe(false);
      // Opened in process by the client: no file path to state.
      expect(out?.db_path, dbUrl).toBeUndefined();
      expect(out?.db_in_memory, dbUrl).toBe(true);
    }
    // Another spelling of the scheme still opens a file, which the client reads
    // as a path (query and fragment dropped, percent escapes decoded).
    for (const [dbUrl, expected] of [
      ["FILE:/tmp/neotoma-test/up.db", "/tmp/neotoma-test/up.db"],
      ["File:///tmp/neotoma-test/up%20two.db?mode=ro#x", "/tmp/neotoma-test/up two.db"],
      ["FILE://localhost/tmp/neotoma-test/up.db", "/tmp/neotoma-test/up.db"],
    ] as const) {
      const out = buildStorageDisclosure(
        { includePaths: true },
        { ...base, dbBackend: "libsql", dbUrl }
      );
      expect(out?.db_url_configured, dbUrl).toBe(false);
      expect(out?.db_path, dbUrl).toBe(expected);
      expect(out, dbUrl).not.toHaveProperty("db_in_memory");
    }
    for (const dbUrl of [
      "libsql://example.turso.io",
      "https://db.example.com",
      "wss://db.example.com",
    ]) {
      const out = buildStorageDisclosure(
        { includePaths: true },
        { ...base, dbBackend: "libsql", dbUrl }
      );
      expect(out?.db_url_configured, dbUrl).toBe(true);
      expect(out?.db_path, dbUrl).toBeUndefined();
    }
  });

  it("a :memory: SQLite path is an in-process database with no file", () => {
    for (const dbBackend of ["sqlite", "libsql"] as const) {
      const out = buildStorageDisclosure(
        { includePaths: true },
        { ...base, dbBackend, dbUrl: "", sqlitePath: ":memory:" }
      );
      expect(out?.db_url_configured, dbBackend).toBe(false);
      expect(out?.db_in_memory, dbBackend).toBe(true);
      expect(out, dbBackend).not.toHaveProperty("db_path");
    }
  });

  it("a file: URL is reported as the exact path the file driver opens, query text included", () => {
    for (const dbUrl of ["file:/tmp/x.db?mode=memory", "file:///tmp/plain.db"]) {
      const out = buildStorageDisclosure(
        { includePaths: true },
        { ...base, dbBackend: "libsql", dbUrl }
      );
      expect(out?.db_url_configured, dbUrl).toBe(false);
      expect(out?.db_path, dbUrl).toBe(path.resolve(fileUrlToPath(dbUrl)));
    }
  });

  it("libsql with a file: URL: db_path is that file and the URL is not remote", () => {
    const out = buildStorageDisclosure(
      { includePaths: true },
      { ...base, dbBackend: "libsql", dbUrl: "file:/tmp/neotoma-test/other.db" }
    );
    expect(out?.db_url_configured).toBe(false);
    expect(out?.db_path).toBe("/tmp/neotoma-test/other.db");
  });

  it("libsql with a file:/// URL: db_path is the file the opener opens", () => {
    const out = buildStorageDisclosure(
      { includePaths: true },
      { ...base, dbBackend: "libsql", dbUrl: "file:///tmp/neotoma-test/other.db" }
    );
    expect(out?.db_path).toBe("/tmp/neotoma-test/other.db");
  });

  it("libsql with a file:// authority URL: db_path matches the opener's conversion", () => {
    // The opener and the libSQL driver both strip the scheme and turn a leading
    // `//` into `/`, so `file://x/y.db` opens `/x/y.db`, not `x/y.db`.
    const out = buildStorageDisclosure(
      { includePaths: true },
      { ...base, dbBackend: "libsql", dbUrl: "file://tmp/neotoma-test/other.db" }
    );
    expect(out?.db_path).toBe("/tmp/neotoma-test/other.db");
    expect(out?.db_url_configured).toBe(false);
  });

  it("sqlite backend ignores NEOTOMA_DB_URL: never reports remote, reports the file it opens", () => {
    // The opener warns and opens sqlitePath for any non-remote URL form on the
    // sqlite backend (a remote form throws at startup). The disclosure must not
    // claim a remote database for writes that go to the local file.
    for (const dbUrl of ["/some/bare/path.db", "memory:", "custom://scheme", "FILE:/x/y.db"]) {
      const out = buildStorageDisclosure(
        { includePaths: true },
        { ...base, dbBackend: "sqlite", dbUrl }
      );
      expect(out?.storage_backend).toBe("sqlite");
      expect(out?.db_url_configured).toBe(false);
      expect(out?.db_path).toBe(base.sqlitePath);
    }
  });

  it("libsql with a remote URL: flags remote, omits db_path, never emits the URL", () => {
    const url = "libsql://placeholder-db.example.invalid";
    const out = buildStorageDisclosure(
      { includePaths: true, includeEnvironment: true },
      { ...base, dbBackend: "libsql", dbUrl: url }
    );
    expect(out).toEqual({
      storage_backend: "libsql",
      db_url_configured: true,
      environment: "development",
      data_dir: base.dataDir,
    });
    expect(JSON.stringify(out)).not.toContain("placeholder-db");
  });

  it("withholds paths when includePaths is false", () => {
    expect(buildStorageDisclosure({ includePaths: false }, base)).toEqual({
      storage_backend: "sqlite",
      db_url_configured: false,
    });
  });

  it("returns undefined when the storage backend is not local", () => {
    expect(buildStorageDisclosure({ includePaths: true }, { ...base, storageBackend: "x" })).toBe(
      undefined
    );
  });
});
