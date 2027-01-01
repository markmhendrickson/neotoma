/**
 * #2071: the disclosed `db_path` names the file the database opener actually
 * creates, including for a `file:` URL that carries query text. Opens a real
 * database in a temporary directory; no server, no stored data.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { openLibsqlDatabase } from "../../src/repositories/libsql/libsql_driver.js";
import { buildStorageDisclosure } from "../../src/services/storage_disclosure.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neotoma-disclosure-open-"));

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("db_path names the file the opener creates (#2071)", () => {
  for (const suffix of ["", "?mode=ro", "?mode=memory"]) {
    it(`file: URL with suffix "${suffix}"`, async () => {
      const dbUrl = `file:${dir}/open${suffix.replace(/\W/g, "")}.db${suffix}`;
      const db = openLibsqlDatabase(dbUrl);
      try {
        await db.exec("CREATE TABLE IF NOT EXISTS t (id INTEGER)");
      } finally {
        await db.close?.();
      }
      const out = buildStorageDisclosure(
        { includePaths: true },
        {
          storageBackend: "local",
          dbBackend: "libsql",
          dbUrl,
          dataDir: dir,
          sqlitePath: path.join(dir, "unused.db"),
          environment: "development",
        }
      );
      expect(out?.db_url_configured).toBe(false);
      expect(typeof out?.db_path).toBe("string");
      expect(fs.existsSync(out?.db_path as string)).toBe(true);
    });
  }

  it("file::memory: opens in process, so the disclosure says so and names no file", async () => {
    const dbUrl = "file::memory:";
    const db = openLibsqlDatabase(dbUrl);
    try {
      await db.exec("CREATE TABLE IF NOT EXISTS t (id INTEGER)");
    } finally {
      await db.close?.();
    }
    const out = buildStorageDisclosure(
      { includePaths: true },
      {
        storageBackend: "local",
        dbBackend: "libsql",
        dbUrl,
        dataDir: dir,
        sqlitePath: path.join(dir, "unused.db"),
        environment: "development",
      }
    );
    expect(out?.db_url_configured).toBe(false);
    expect(out?.db_in_memory).toBe(true);
    expect(out).not.toHaveProperty("db_path");
  });

  it("an uppercase FILE: URL opens the file the client opens, and the disclosure names it", async () => {
    const dbUrl = `FILE:${dir}/upper case.db`.replace(" ", "%20");
    const db = openLibsqlDatabase(dbUrl);
    try {
      await db.exec("CREATE TABLE IF NOT EXISTS t (id INTEGER)");
    } finally {
      await db.close?.();
    }
    const out = buildStorageDisclosure(
      { includePaths: true },
      {
        storageBackend: "local",
        dbBackend: "libsql",
        dbUrl,
        dataDir: dir,
        sqlitePath: path.join(dir, "unused.db"),
        environment: "development",
      }
    );
    expect(out?.db_url_configured).toBe(false);
    expect(out?.db_path).toBe(path.join(dir, "upper case.db"));
    expect(fs.existsSync(out?.db_path as string)).toBe(true);
  });
});
