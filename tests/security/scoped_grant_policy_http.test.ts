/**
 * Read-only scoped sign-in, issuance against a stored instance policy row: the real policy lookup
 * and normalization run (only the stored row is faked), so an explicitly stored null or otherwise
 * invalid expiry bound refuses issuance over HTTP and stores no grant, and a valid bound above 30
 * days yields a credential that authenticates as a scoped principal. Synthetic rows only.
 */

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => ({
  snapshot: {} as Record<string, unknown>,
  count: 1,
}));

vi.mock("../../src/db.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db.js")>();
  return {
    ...actual,
    db: {
      ...actual.db,
      from: (table: string) => {
        if (table !== "entity_snapshots" && table !== "entities") return actual.db.from(table);
        const data =
          table === "entity_snapshots"
            ? Array.from({ length: stored.count }, (_, i) => ({
                entity_id: `ent_policy_${i}`,
                snapshot: stored.snapshot,
              }))
            : [];
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
            Promise.resolve({ data, error: null }).then(resolve, reject),
        };
        return chain;
      },
    },
  };
});

vi.mock("../../src/middleware/aauth_verify.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/middleware/aauth_verify.js")>();
  return {
    ...actual,
    getAttributionDecisionFromRequest: (req: { headers?: Record<string, unknown> }) =>
      req.headers?.["x-test-signer-key"]
        ? { signature_present: true, signature_verified: true, resolved_tier: "operator_attested" }
        : undefined,
    getAAuthContextFromRequest: (req: { headers?: Record<string, unknown> }) => {
      const key = req.headers?.["x-test-signer-key"];
      return key ? { verified: true, thumbprint: String(key) } : null;
    },
  };
});

import { app } from "../../src/actions.js";
import { getDb } from "../../src/repositories/db/connection.js";
import { resolveScopedReadPrincipal } from "../../src/services/mcp_auth.js";
import { schemaRegistry } from "../../src/services/schema_registry.js";

const API_PORT = 18495;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;

let httpServer: ReturnType<typeof createServer>;
let owner: string;
let ordinaryToken: string;
let suffix: string;
const savedFlag = process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED;
const savedOperators = process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS;

function issue(body: unknown): Promise<Response> {
  return fetch(`${API_BASE}/mcp/oauth/scoped-grants`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ordinaryToken}`,
      "Content-Type": "application/json",
      "x-test-signer-key": "operator-key",
    },
    body: JSON.stringify(body),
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
  suffix = randomUUID().replace(/-/g, "").slice(0, 12);
  owner = randomUUID();
  ordinaryToken = `synthetic-ordinary-${suffix}`;
  process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED = "1";
  process.env.NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS = "operator-key";
  stored.snapshot = { enforcement: "advisory" };
  stored.count = 1;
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

describe("scoped grant issuance against a stored instance policy", () => {
  it("refuses issuance over HTTP for a stored null or invalid bound and stores no grant", async () => {
    for (const value of [null, 0, 91, 1.5, "30"]) {
      stored.snapshot = { scoped_read_grant_max_duration_days: value };
      const response = await issue({ allowed_entity_types: ["issue"] });
      expect(response.status, JSON.stringify(value)).toBe(500);
      expect(await response.text()).not.toContain("credential");
    }
    expect(await grantRows()).toBe(0);
  });

  it("refuses issuance over HTTP when more than one live policy is stored", async () => {
    stored.count = 2;
    stored.snapshot = { scoped_read_grant_max_duration_days: 30 };
    const response = await issue({ allowed_entity_types: ["issue"] });
    expect(response.status).toBe(500);
    expect(await grantRows()).toBe(0);
  });

  it("issues the 30-day default when no bound is stored", async () => {
    const response = await issue({ allowed_entity_types: ["issue"] });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { expires_at: string };
    const days = (Date.parse(body.expires_at) - Date.now()) / DAY_MS;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);
  });

  it("issues a usable credential for a stored bound above 30 days", async () => {
    stored.snapshot = { scoped_read_grant_max_duration_days: 60 };
    const response = await issue({ allowed_entity_types: ["issue"], duration_days: 60 });
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      grant_id: string;
      credential: string;
      expires_at: string;
    };
    const days = (Date.parse(body.expires_at) - Date.now()) / DAY_MS;
    expect(days).toBeGreaterThan(59.9);
    expect(days).toBeLessThanOrEqual(60);

    expect(await resolveScopedReadPrincipal(body.credential)).toMatchObject({
      grantId: body.grant_id,
      graphOwner: owner,
    });
    const refused = await fetch(`${API_BASE}/entities?entity_type=secret_note`, {
      headers: { Authorization: `Bearer ${body.credential}` },
    });
    // Scoped reads are on with issuing; an excluded type filter answers the
    // generic not-found rather than naming the type as refused.
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({
      error_code: "RESOURCE_NOT_FOUND",
      message: "Not found or not available to this sign-in",
    });
  });
});
