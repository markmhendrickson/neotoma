import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AsyncSqliteDatabase } from "../../repositories/sqlite/sqlite_driver.js";
import { ensureSchema } from "../../repositories/sqlite/sqlite_client.js";
import {
  DEFAULT_SCOPED_READ_LIFETIME_DAYS,
  MAX_SCOPED_READ_LIFETIME_DAYS,
  parseScopedColumns,
  ScopedConnectionInvalidError,
  serializeScope,
} from "../scoped_read_connection.js";

const now = new Date("2026-12-20T00:00:00.000Z");
const expiresAt = "2026-12-21T00:00:00.000Z";
const base = {
  access_mode: "read_only_types",
  allowed_entity_types: '["issue","person"]',
  grant_expires_at: expiresAt,
  access_token_expires_at: expiresAt,
  token_digest: "a".repeat(64),
  grant_id: "grant_1",
};

describe("scoped read connection columns", () => {
  it("migrates an existing ordinary connection idempotently", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "neotoma-scoped-columns-"));
    const db = new AsyncSqliteDatabase(path.join(dir, "existing.db"));
    try {
      await db
        .prepare(
          `CREATE TABLE mcp_oauth_connections (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL, connection_id TEXT NOT NULL,
          refresh_token TEXT NOT NULL, access_token TEXT, access_token_expires_at TEXT,
          client_name TEXT, last_used_at TEXT, created_at TEXT, revoked_at TEXT,
          authenticated_user_id TEXT, authenticated_email TEXT
        )`
        )
        .run();
      await db
        .prepare(
          `INSERT INTO mcp_oauth_connections
           (id, user_id, connection_id, refresh_token, access_token) VALUES (?, ?, ?, ?, ?)`
        )
        .run("row_1", "user_1", "connection_1", "refresh_1", "access_1");
      await ensureSchema(db);
      await ensureSchema(db);
      const row = (await db
        .prepare(
          `SELECT access_token, access_mode, allowed_entity_types, grant_expires_at,
           token_digest, grant_id FROM mcp_oauth_connections WHERE id = ?`
        )
        .get("row_1")) as Record<string, unknown>;
      expect(row.access_token).toBe("access_1");
      expect(row).toEqual({
        access_token: "access_1",
        access_mode: null,
        allowed_entity_types: null,
        grant_expires_at: null,
        token_digest: null,
        grant_id: null,
      });
      expect(
        parseScopedColumns(
          {
            access_mode: row.access_mode,
            allowed_entity_types: row.allowed_entity_types,
            grant_expires_at: row.grant_expires_at,
            token_digest: row.token_digest,
            grant_id: row.grant_id,
            access_token_expires_at: null,
          },
          DEFAULT_SCOPED_READ_LIFETIME_DAYS,
          now
        )
      ).toBeNull();
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("treats a fully null legacy row as ordinary", () => {
    expect(
      parseScopedColumns(
        {
          access_mode: null,
          allowed_entity_types: null,
          grant_expires_at: null,
          token_digest: null,
          grant_id: null,
          access_token_expires_at: null,
        },
        DEFAULT_SCOPED_READ_LIFETIME_DAYS,
        now
      )
    ).toBeNull();
  });

  it("round trips a sorted, deduplicated registered scope", () => {
    const columns = serializeScope(
      ["person", "issue", "person"],
      expiresAt,
      DEFAULT_SCOPED_READ_LIFETIME_DAYS,
      (type) => ["issue", "person"].includes(type),
      now
    );
    expect(columns.allowed_entity_types).toBe('["issue","person"]');
    expect(
      parseScopedColumns(
        {
          ...columns,
          access_token_expires_at: expiresAt,
          token_digest: base.token_digest,
          grant_id: base.grant_id,
        },
        DEFAULT_SCOPED_READ_LIFETIME_DAYS,
        now
      )
    ).toEqual({ mode: "read_only_types", allowedEntityTypes: ["issue", "person"], expiresAt });
  });

  it("serializes a valid alternate expiry spelling to the canonical instant", () => {
    const columns = serializeScope(
      ["issue"],
      "2026-12-21T01:00:00+01:00",
      DEFAULT_SCOPED_READ_LIFETIME_DAYS,
      (type) => type === "issue",
      now
    );
    expect(columns.grant_expires_at).toBe(expiresAt);
    expect(
      parseScopedColumns(
        {
          ...columns,
          access_token_expires_at: columns.grant_expires_at,
          token_digest: base.token_digest,
          grant_id: base.grant_id,
        },
        DEFAULT_SCOPED_READ_LIFETIME_DAYS,
        now
      )
    ).toEqual({ mode: "read_only_types", allowedEntityTypes: ["issue"], expiresAt });
  });

  it.each([
    { access_mode: "other" },
    { allowed_entity_types: "[]" },
    { allowed_entity_types: "{}" },
    { allowed_entity_types: '["person","issue"]' },
    { allowed_entity_types: '["issue","issue"]' },
    { allowed_entity_types: '["issue", "person"]' },
    { allowed_entity_types: '["\\u0069ssue","person"]' },
    { allowed_entity_types: "invalid" },
    { grant_expires_at: null },
    { grant_expires_at: "2026-12-19T00:00:00.000Z" },
    { grant_expires_at: "2026-12-21" },
    { grant_expires_at: "2026-02-30T00:00:00Z" },
    { grant_expires_at: "2027-04-01T00:00:00.000Z" },
    { grant_expires_at: "2026-12-21T00:00:00Z", access_token_expires_at: expiresAt },
    {
      grant_expires_at: "2026-12-21T01:00:00+01:00",
      access_token_expires_at: "2026-12-21T01:00:00+01:00",
    },
    { token_digest: null },
    { token_digest: "not-a-digest" },
    { token_digest: "A".repeat(64) },
    { token_digest: "a".repeat(63) },
    { grant_id: null },
    { grant_id: "" },
    { grant_id: " grant_1 " },
    { grant_id: "grant_1\n" },
    { access_token_expires_at: null },
    { access_token_expires_at: "2026-12-22T00:00:00.000Z" },
  ])("rejects malformed or partial scoped columns: %o", (change) => {
    try {
      parseScopedColumns({ ...base, ...change }, DEFAULT_SCOPED_READ_LIFETIME_DAYS, now);
      throw new Error("malformed scope was accepted");
    } catch (error) {
      expect(error).toBeInstanceOf(ScopedConnectionInvalidError);
      expect((error as ScopedConnectionInvalidError).code).toBe("scoped_connection_invalid");
    }
  });

  it("rejects invalid issuance parameters", () => {
    const registered = (type: string) => type === "issue";
    expect(() => serializeScope(["other"], expiresAt, 30, registered, now)).toThrow(
      ScopedConnectionInvalidError
    );
    expect(() => serializeScope([], expiresAt, 30, registered, now)).toThrow(
      ScopedConnectionInvalidError
    );
    expect(() =>
      serializeScope(["issue"], expiresAt, MAX_SCOPED_READ_LIFETIME_DAYS + 1, registered, now)
    ).toThrow(ScopedConnectionInvalidError);
    expect(() => parseScopedColumns(base, 30, new Date(NaN))).toThrow(ScopedConnectionInvalidError);
  });
});
