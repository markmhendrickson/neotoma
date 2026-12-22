/**
 * Effect test for #1905: `get_authenticated_user` surfaces the active
 * environment so a caller can confirm which graph (dev vs prod) it is on
 * before writing.
 *
 * Background: on a fresh npm install the CLI local transport defaults to
 * production while the server/API default to development, so an unflagged CLI
 * query can silently hit an empty prod DB. Exposing `environment` in the
 * storage block lets an agent detect that split instead of discovering it via
 * silent-empty results.
 */
import type { AddressInfo } from "node:net";
import type express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { config } from "../../src/config.js";

describe("get_authenticated_user surfaces active environment (#1905)", () => {
  let server: ReturnType<express.Application["listen"]>;
  let baseUrl: string;

  beforeAll(async () => {
    const { app } = await import("../../src/actions.js");
    server = app.listen(0);
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(() => {
    server?.close();
  });

  it("includes storage.environment in the response for a local backend", async () => {
    const res = await fetch(`${baseUrl}/get_authenticated_user`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    const raw = await res.text();
    const body = JSON.parse(raw) as {
      user_id?: string;
      storage?: {
        storage_backend?: string;
        db_url_configured?: boolean;
        environment?: string;
        db_path?: string;
      };
    };
    // Default (no NEOTOMA_DB_BACKEND / NEOTOMA_DB_URL) is the sqlite driver on a
    // local file; the storage block reports exactly that (#2071) and the old
    // `sqlite_db` key is gone.
    expect(body.storage?.storage_backend).toBe("sqlite");
    expect(body.storage?.db_url_configured).toBe(false);
    expect(body.storage?.environment).toBeDefined();
    expect(["development", "production"]).toContain(body.storage?.environment);
    // The db path is the file the server opened and is consistent with the
    // reported environment (dev DB is neotoma.db; prod DB is neotoma.prod.db) —
    // this is the split a caller needs to see.
    expect(body.storage?.db_path).toBe(config.sqlitePath);
    expect(body.storage).not.toHaveProperty("sqlite_db");
    expect(raw).not.toContain('"sqlite_db"');
  });
});
