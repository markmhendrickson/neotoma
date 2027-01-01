/**
 * Effect tests for #2071: the storage line in the account check names the
 * real database driver and whether it is remote, on every surface.
 *
 * Before the fix every surface hardcoded `storage_backend: "local"` and a
 * `sqlite_db` path, so a libsql deployment (local file or remote sqld/Turso)
 * was reported as a local SQLite file. Surfaces covered here:
 *   - HTTP GET /me (local and non-local caller)
 *   - HTTP POST /get_authenticated_user (backs CLI `auth whoami`)
 *   - MCP get_authenticated_user tool
 *
 * The three backend shapes are produced by temporarily overriding the
 * driver-selection fields on the live `config` object. The DB connection is
 * already open, and none of these handlers open a new one, so the override
 * changes only what is disclosed.
 */
import type { AddressInfo } from "node:net";
import type express from "express";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { config } from "../../src/config.js";
import { NeotomaServer } from "../../src/server.js";

// Synthetic values only: never a real host or token.
const PLACEHOLDER_URL = "libsql://placeholder-db.example.invalid";
const PLACEHOLDER_HOST = "placeholder-db.example.invalid";
const TEST_BEARER = "storage-disclosure-test-bearer-2071";
const LOCAL_USER = "00000000-0000-0000-0000-000000002071";

type Shape = {
  name: string;
  dbBackend: "sqlite" | "libsql";
  dbUrl: string;
  sqlitePath?: string;
};
const SHAPES: Shape[] = [
  { name: "sqlite", dbBackend: "sqlite", dbUrl: "" },
  { name: "libsql local file", dbBackend: "libsql", dbUrl: "" },
  { name: "libsql remote URL", dbBackend: "libsql", dbUrl: PLACEHOLDER_URL },
  { name: "libsql in-memory", dbBackend: "libsql", dbUrl: ":memory:" },
  { name: "sqlite in-memory", dbBackend: "sqlite", dbUrl: "", sqlitePath: ":memory:" },
];

type Storage = {
  storage_backend?: string;
  db_url_configured?: boolean;
  db_in_memory?: boolean;
  environment?: string;
  data_dir?: string;
  db_path?: string;
  sqlite_db?: string;
};

const original = {
  dbBackend: config.dbBackend,
  dbUrl: config.dbUrl,
  sqlitePath: config.sqlitePath,
};
const originalBearer = process.env.NEOTOMA_BEARER_TOKEN;

function applyShape(shape: Shape): void {
  (config as { dbBackend: string }).dbBackend = shape.dbBackend;
  (config as { dbUrl: string }).dbUrl = shape.dbUrl;
  (config as { sqlitePath: string }).sqlitePath = shape.sqlitePath ?? original.sqlitePath;
}

function expectStorageMatchesShape(
  storage: Storage | undefined,
  shape: Shape,
  pathsExpected: boolean
): void {
  expect(storage).toBeDefined();
  expect(storage!.storage_backend).toBe(shape.dbBackend);
  const inMemory = shape.dbUrl === ":memory:" || shape.sqlitePath === ":memory:";
  const remote = shape.dbUrl !== "" && !inMemory;
  expect(storage!.db_url_configured).toBe(remote);
  if (inMemory) expect(storage!.db_in_memory).toBe(true);
  else expect(storage).not.toHaveProperty("db_in_memory");
  // The old field name is gone, with no silent alias.
  expect(storage).not.toHaveProperty("sqlite_db");
  if (pathsExpected && !remote && !inMemory) {
    expect(storage!.db_path).toBe(config.sqlitePath);
  } else {
    expect(storage).not.toHaveProperty("db_path");
  }
  // The data directory is disclosed wherever paths are, remote database or not.
  if (pathsExpected) {
    expect(storage!.data_dir).toBe(config.dataDir);
  }
}

function expectNoUrlLeak(raw: string): void {
  expect(raw).not.toContain(PLACEHOLDER_URL);
  expect(raw).not.toContain(PLACEHOLDER_HOST);
  expect(raw).not.toContain("libsql://");
}

describe("storage disclosure reports the real DB driver on every surface (#2071)", () => {
  let server: ReturnType<express.Application["listen"]>;
  let baseUrl: string;

  beforeAll(async () => {
    process.env.NEOTOMA_BEARER_TOKEN = TEST_BEARER;
    const { app } = await import("../../src/actions.js");
    server = app.listen(0);
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(() => {
    applyShape({ name: "restore", ...original });
  });

  afterAll(() => {
    server?.close();
    if (originalBearer === undefined) delete process.env.NEOTOMA_BEARER_TOKEN;
    else process.env.NEOTOMA_BEARER_TOKEN = originalBearer;
  });

  for (const shape of SHAPES) {
    describe(shape.name, () => {
      it("GET /me from a local caller reports the driver and the file path", async () => {
        applyShape(shape);
        const res = await fetch(`${baseUrl}/me`, {
          headers: { authorization: `Bearer ${TEST_BEARER}` },
        });
        const raw = await res.text();
        expect(res.status).toBe(200);
        expectNoUrlLeak(raw);
        const body = JSON.parse(raw) as { storage?: Storage };
        expectStorageMatchesShape(body.storage, shape, true);
        if (shape.dbUrl === "") expect(body.storage!.data_dir).toBe(config.dataDir);
      });

      it("GET /me from a non-local caller reports the driver but withholds paths", async () => {
        applyShape(shape);
        const res = await fetch(`${baseUrl}/me`, {
          headers: {
            authorization: `Bearer ${TEST_BEARER}`,
            "x-forwarded-for": "203.0.113.9",
          },
        });
        const raw = await res.text();
        expect(res.status).toBe(200);
        expectNoUrlLeak(raw);
        const body = JSON.parse(raw) as { storage?: Storage };
        expectStorageMatchesShape(body.storage, shape, false);
        expect(body.storage).not.toHaveProperty("data_dir");
        expect(raw).not.toContain(config.sqlitePath);
      });

      it("POST /get_authenticated_user (the HTTP call behind CLI auth whoami) reports the driver", async () => {
        applyShape(shape);
        const res = await fetch(`${baseUrl}/get_authenticated_user`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        const raw = await res.text();
        expect(res.status).toBe(200);
        expectNoUrlLeak(raw);
        const body = JSON.parse(raw) as { storage?: Storage };
        expectStorageMatchesShape(body.storage, shape, true);
        expect(["development", "production"]).toContain(body.storage!.environment);
      });

      it("POST /get_authenticated_user from a non-local caller withholds paths", async () => {
        applyShape(shape);
        const res = await fetch(`${baseUrl}/get_authenticated_user`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_BEARER}`,
            "content-type": "application/json",
            "x-forwarded-for": "203.0.113.9",
          },
          body: "{}",
        });
        const raw = await res.text();
        expect(res.status).toBe(200);
        expectNoUrlLeak(raw);
        const body = JSON.parse(raw) as { storage?: Storage };
        expectStorageMatchesShape(body.storage, shape, false);
        expect(body.storage).not.toHaveProperty("data_dir");
        expect(raw).not.toContain(config.sqlitePath);
      });

      it("MCP get_authenticated_user over an HTTP session withholds paths", async () => {
        applyShape(shape);
        const mcp = new NeotomaServer() as unknown as {
          isHTTPTransportSession: boolean;
          executeToolForCli: (
            name: string,
            args: unknown,
            userId: string
          ) => Promise<{ content: Array<{ text: string }> }>;
        };
        mcp.isHTTPTransportSession = true;
        const result = await mcp.executeToolForCli("get_authenticated_user", {}, LOCAL_USER);
        const raw = result.content[0].text;
        expectNoUrlLeak(raw);
        const body = JSON.parse(raw) as { storage?: Storage };
        expectStorageMatchesShape(body.storage, shape, false);
        expect(body.storage).not.toHaveProperty("data_dir");
        expect(raw).not.toContain(config.sqlitePath);
      });

      it("MCP get_authenticated_user reports the driver", async () => {
        applyShape(shape);
        const mcp = new NeotomaServer() as unknown as {
          executeToolForCli: (
            name: string,
            args: unknown,
            userId: string
          ) => Promise<{ content: Array<{ text: string }> }>;
        };
        const result = await mcp.executeToolForCli("get_authenticated_user", {}, LOCAL_USER);
        const raw = result.content[0].text;
        expectNoUrlLeak(raw);
        const body = JSON.parse(raw) as { storage?: Storage };
        expectStorageMatchesShape(body.storage, shape, true);
      });
    });
  }
});
