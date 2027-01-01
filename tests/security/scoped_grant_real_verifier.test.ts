/**
 * Read-only scoped sign-in, issue and revoke through the real AAuth middleware: a request's signer
 * reaches the operator check only through `aauthVerify`, so a configured operator key can issue and
 * revoke, while an invalid signature, a different verified key, or an unsigned request stores no
 * grant. Only the low-level signature library is replaced, so the real middleware stamps the
 * request context and attribution decision; synthetic rows only.
 */

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@hellocoop/httpsig", () => ({
  expressVerify: vi.fn(async (request: { headers: Record<string, string | string[]> }) => {
    const outcome = String(request.headers["x-test-outcome"] ?? "");
    if (outcome === "invalid") return { verified: false, error: "bad_sig" };
    const thumbprint = outcome === "operator" ? "tp-operator-key" : "tp-other-verified-key";
    const header = Buffer.from(JSON.stringify({ alg: "ES256", typ: "aa-agent+jwt" })).toString(
      "base64url"
    );
    const payload = Buffer.from(
      JSON.stringify({
        sub: `agent:${thumbprint}`,
        iss: "https://agent.example",
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    ).toString("base64url");
    return {
      verified: true,
      label: "sig",
      keyType: "jwt",
      publicKey: { kty: "EC", crv: "P-256", alg: "ES256" },
      thumbprint,
      created: Math.floor(Date.now() / 1000),
      jwt: { header: {}, payload: {}, raw: `${header}.${payload}.sig` },
    };
  }),
}));

import { app } from "../../src/actions.js";
import { getDb } from "../../src/repositories/db/connection.js";
import { schemaRegistry } from "../../src/services/schema_registry.js";

const API_PORT = 18496;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;

let httpServer: ReturnType<typeof createServer>;
let owner: string;
let ordinaryToken: string;
const savedFlag = process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED;
const savedOperators = process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS;

function signed(outcome: string | undefined, hasBody = false): Record<string, string> {
  if (!outcome) return {};
  return {
    "x-test-outcome": outcome,
    signature: "sig=:abc:",
    "signature-input": hasBody
      ? 'sig=("@method" "@path" "content-digest" "signature-key");created=1'
      : 'sig=("@method" "@path" "signature-key");created=1',
    ...(hasBody ? { "content-digest": "sample-digest" } : {}),
    "signature-key": "sk",
  };
}

function issue(outcome: string | undefined): Promise<Response> {
  return fetch(`${API_BASE}/mcp/oauth/scoped-grants`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ordinaryToken}`,
      "Content-Type": "application/json",
      ...signed(outcome, true),
    },
    body: JSON.stringify({ allowed_entity_types: ["issue"] }),
  });
}

function revoke(outcome: string | undefined, grantId: string): Promise<Response> {
  return fetch(`${API_BASE}/mcp/oauth/scoped-grants/${grantId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${ordinaryToken}`, ...signed(outcome) },
  });
}

async function grantRows(): Promise<number> {
  const db = await getDb();
  const row = (await db
    .prepare(
      "SELECT COUNT(*) AS n FROM mcp_oauth_connections WHERE user_id = ? AND access_mode = 'read_only_types'"
    )
    .get(owner)) as { n: number };
  return Number(row.n);
}

async function activeGrantRows(): Promise<number> {
  const db = await getDb();
  const row = (await db
    .prepare(
      "SELECT COUNT(*) AS n FROM mcp_oauth_connections WHERE user_id = ? AND access_mode = 'read_only_types' AND revoked_at IS NULL"
    )
    .get(owner)) as { n: number };
  return Number(row.n);
}

beforeAll(async () => {
  httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(API_PORT, "127.0.0.1", resolve));
});

afterAll(async () => {
  if (savedFlag === undefined) delete process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED;
  else process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED = savedFlag;
  if (savedOperators === undefined) delete process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS;
  else process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS = savedOperators;
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(async () => {
  const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
  owner = randomUUID();
  ordinaryToken = `synthetic-ordinary-${suffix}`;
  process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED = "1";
  process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS = "tp-operator-key";
  vi.spyOn(schemaRegistry, "loadActiveSchema").mockResolvedValue({} as never);
  const db = await getDb();
  await db
    .prepare(
      `INSERT INTO mcp_oauth_connections
       (id, user_id, connection_id, refresh_token, access_token, access_token_expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      `ord_${suffix}`,
      owner,
      `ord_conn_${suffix}`,
      `ord_refresh_${suffix}`,
      ordinaryToken,
      new Date(Date.now() + DAY_MS).toISOString(),
      new Date().toISOString()
    );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("scoped grant issue and revoke through the real AAuth middleware", () => {
  it("lets the declared operator key issue and then revoke a grant", async () => {
    const created = await issue("operator");
    expect(created.status).toBe(201);
    const { grant_id } = (await created.json()) as { grant_id: string };
    expect(await activeGrantRows()).toBe(1);

    const revoked = await revoke("operator", grant_id);
    expect(revoked.status).toBe(200);
    expect(await activeGrantRows()).toBe(0);
  });

  it("refuses a verified key the operator did not declare, and stores no grant", async () => {
    const response = await issue("other");
    expect(response.status).toBe(403);
    expect(await grantRows()).toBe(0);
  });

  it("refuses an invalid signature and stores no grant", async () => {
    const response = await issue("invalid");
    expect([401, 403]).toContain(response.status);
    expect(await grantRows()).toBe(0);
  });

  it("refuses an unsigned request, and a different verified key cannot revoke", async () => {
    expect((await issue(undefined)).status).toBe(403);
    const created = await issue("operator");
    const { grant_id } = (await created.json()) as { grant_id: string };
    expect((await revoke("other", grant_id)).status).toBe(403);
    expect((await revoke("invalid", grant_id)).status).not.toBe(200);
    expect((await revoke(undefined, grant_id)).status).toBe(403);
    expect(await activeGrantRows()).toBe(1);
  });
});
