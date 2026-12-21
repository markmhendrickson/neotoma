import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AsyncSqliteDatabase } from "../../src/repositories/sqlite/sqlite_driver.js";
import { ensureSchema } from "../../src/repositories/sqlite/sqlite_client.js";

const holder: { db: AsyncSqliteDatabase | null } = { db: null };
vi.mock("../../src/repositories/db/connection.js", () => ({
  getDb: async () => holder.db,
  clearDbCache: () => {},
}));

const { validateSessionToken, resolveScopedReadPrincipal } =
  await import("../../src/services/mcp_auth.js");
const { getAccessTokenForConnection, refreshAccessToken, validateTokenAndGetConnectionId } =
  await import("../../src/services/mcp_oauth.js");
const { scopedTokenDigest, ScopedConnectionInvalidError } =
  await import("../../src/services/scoped_read_connection.js");

const SCOPED_TOKEN = "synthetic-scoped-credential-0001";
const DAY_MS = 24 * 60 * 60 * 1000;
let dir: string;

function inDays(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString();
}

async function insertScoped(overrides: Record<string, unknown> = {}): Promise<void> {
  const expiresAt = inDays(5);
  const row: Record<string, unknown> = {
    id: "row_scoped",
    user_id: "owner_1",
    connection_id: "conn_scoped",
    refresh_token: "refresh_placeholder_scoped",
    access_token: null,
    access_token_expires_at: expiresAt,
    created_at: new Date().toISOString(),
    revoked_at: null,
    access_mode: "read_only_types",
    allowed_entity_types: '["issue","task"]',
    grant_expires_at: expiresAt,
    token_digest: scopedTokenDigest(SCOPED_TOKEN),
    grant_id: "grant_abc123",
    ...overrides,
  };
  const keys = Object.keys(row);
  await holder
    .db!.prepare(
      `INSERT INTO mcp_oauth_connections (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`
    )
    .run(...keys.map((k) => row[k]));
}

async function insertOrdinary(): Promise<void> {
  await holder
    .db!.prepare(
      `INSERT INTO mcp_oauth_connections
       (id, user_id, connection_id, refresh_token, access_token, access_token_expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      "row_ordinary",
      "owner_2",
      "conn_ordinary",
      "refresh_ordinary",
      "access_ordinary",
      inDays(1),
      new Date().toISOString()
    );
}

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "neotoma-scoped-auth-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  holder.db = new AsyncSqliteDatabase(path.join(dir, `${Math.random().toString(36).slice(2)}.db`));
  await ensureSchema(holder.db);
});

describe("scoped read authentication", () => {
  it("resolves the scoped principal from the one-time credential digest", async () => {
    await insertScoped();
    const validated = await validateSessionToken(SCOPED_TOKEN);
    expect(validated.userId).toBe("owner_1");
    expect(validated.scopedRead).toMatchObject({
      graphOwner: "owner_1",
      mode: "read_only_types",
      allowedEntityTypes: ["issue", "task"],
      grantId: "grant_abc123",
      revoked: false,
    });
    expect(JSON.stringify(validated)).not.toContain(SCOPED_TOKEN);
    expect(JSON.stringify(validated)).not.toContain(scopedTokenDigest(SCOPED_TOKEN));
  });

  it("keeps ordinary access-token authentication unchanged", async () => {
    await insertOrdinary();
    const validated = await validateSessionToken("access_ordinary");
    expect(validated.userId).toBe("owner_2");
    expect(validated.scopedRead).toBeUndefined();
  });

  it("keeps a scoped digest authoritative when an ordinary row has the same access token", async () => {
    await insertScoped();
    await insertOrdinary();
    await holder
      .db!.prepare("UPDATE mcp_oauth_connections SET access_token = ? WHERE id = ?")
      .run(SCOPED_TOKEN, "row_ordinary");
    const validated = await validateSessionToken(SCOPED_TOKEN);
    expect(validated.scopedRead?.grantId).toBe("grant_abc123");
    await expect(validateTokenAndGetConnectionId(SCOPED_TOKEN)).rejects.toThrow();
  });

  it.each([
    ["connection id", "conn_scoped"],
    ["grant id", "grant_abc123"],
    ["refresh placeholder", "refresh_placeholder_scoped"],
    ["digest itself", "DIGEST"],
    ["mismatched token", "synthetic-scoped-credential-0002"],
  ])("refuses the %s as a bearer", async (_label, bearer) => {
    await insertScoped();
    const token = bearer === "DIGEST" ? scopedTokenDigest(SCOPED_TOKEN) : bearer;
    await expect(validateSessionToken(token)).rejects.toThrow();
  });

  it("refuses an expired grant", async () => {
    const past = new Date(Date.now() - DAY_MS).toISOString();
    await insertScoped({ grant_expires_at: past, access_token_expires_at: past });
    await expect(validateSessionToken(SCOPED_TOKEN)).rejects.toBeInstanceOf(
      ScopedConnectionInvalidError
    );
  });

  it("refuses a revoked grant on the next request", async () => {
    await insertScoped();
    await expect(validateSessionToken(SCOPED_TOKEN)).resolves.toBeTruthy();
    await holder
      .db!.prepare("UPDATE mcp_oauth_connections SET revoked_at = ? WHERE id = ?")
      .run(new Date().toISOString(), "row_scoped");
    await expect(validateSessionToken(SCOPED_TOKEN)).rejects.toBeInstanceOf(
      ScopedConnectionInvalidError
    );
  });

  it.each([
    ["partial row", { access_mode: null }],
    ["token expiry differing from grant expiry", { access_token_expires_at: inDays(4) }],
    ["unsorted allowlist", { allowed_entity_types: '["task","issue"]' }],
  ])("refuses a %s", async (_label, overrides) => {
    await insertScoped(overrides);
    await expect(validateSessionToken(SCOPED_TOKEN)).rejects.toBeInstanceOf(
      ScopedConnectionInvalidError
    );
  });

  it("refuses a scoped row through the ordinary access-token lookup", async () => {
    await insertScoped({ access_token: "placeholder_access" });
    await expect(validateSessionToken("placeholder_access")).rejects.toBeInstanceOf(
      ScopedConnectionInvalidError
    );
    await expect(validateTokenAndGetConnectionId("placeholder_access")).rejects.toThrow();
  });

  it("rejects authentication when the scoped lookup fails", async () => {
    await holder.db!.prepare("DROP TABLE mcp_oauth_connections").run();
    await expect(resolveScopedReadPrincipal(SCOPED_TOKEN)).rejects.toThrow();
    await expect(validateSessionToken(SCOPED_TOKEN)).rejects.toThrow();
  });

  it("never authenticates a scoped row by connection id", async () => {
    await insertScoped();
    await expect(getAccessTokenForConnection("conn_scoped")).rejects.toThrow();
  });

  it("never refreshes or extends a scoped grant", async () => {
    await insertScoped();
    await expect(refreshAccessToken("refresh_placeholder_scoped")).rejects.toThrow();
    const row = (await holder
      .db!.prepare(
        "SELECT grant_expires_at, access_token_expires_at, access_token FROM mcp_oauth_connections WHERE id = ?"
      )
      .get("row_scoped")) as Record<string, unknown>;
    expect(row.access_token).toBeNull();
    expect(row.access_token_expires_at).toBe(row.grant_expires_at);
  });

  it("still resolves an ordinary row by connection id", async () => {
    await insertOrdinary();
    const resolved = await getAccessTokenForConnection("conn_ordinary");
    expect(resolved.userId).toBe("owner_2");
  });
});
