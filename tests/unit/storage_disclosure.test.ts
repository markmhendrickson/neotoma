import { describe, expect, it } from "vitest";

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

  it("libsql with a file: URL: db_path is that file and the URL is not remote", () => {
    const out = buildStorageDisclosure(
      { includePaths: true },
      { ...base, dbBackend: "libsql", dbUrl: "file:/tmp/neotoma-test/other.db" }
    );
    expect(out?.db_url_configured).toBe(false);
    expect(out?.db_path).toBe("/tmp/neotoma-test/other.db");
  });

  it("libsql with a file:/// URL: db_path keeps a single leading slash", () => {
    const out = buildStorageDisclosure(
      { includePaths: true },
      { ...base, dbBackend: "libsql", dbUrl: "file:///tmp/neotoma-test/other.db" }
    );
    expect(out?.db_path).toBe("/tmp/neotoma-test/other.db");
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
