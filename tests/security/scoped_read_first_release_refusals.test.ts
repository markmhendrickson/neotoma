/**
 * First-release refusals for a valid type-scoped read credential.
 *
 * Interim contract (docs/plans/read_only_type_scoped_sign_in_read_surfaces.md,
 * "Before activation"): every transport, including POST /mcp tool and resource
 * calls, is refused at admission with HTTP 403 and the unwrapped admission
 * body (top-level error_code, message, timestamp), an interim exception to the
 * wrapped body used after dispatch, until the scoped MCP transport lands.
 * GET /health stays public. The JSON-RPC mapping applies after that unit.
 */
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { app } from "../../src/actions.js";
import { getDb } from "../../src/repositories/db/connection.js";

const PORT = 18513;
const BASE = `http://127.0.0.1:${PORT}`;
const savedReads = process.env.NEOTOMA_SCOPED_READS_ENABLED;
const savedRetrieve = process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE;
const excludedId = "ent_aaaaaaaaaaaaaaaaaaaaaaaa";
const excludedType = "transaction";
const sourceId = "11111111-2222-4333-8444-555555555555";
let server: ReturnType<typeof createServer>;
let token: string;

async function request(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function assertRefused(response: Response, label: string): Promise<void> {
  // With scoped reads enabled, unit 11 answers scoped MCP refusals as a
  // JSON-RPC error with code -32600 and the stable reason in error.data.
  if (label.startsWith("MCP ") && process.env.NEOTOMA_SCOPED_READS_ENABLED === "1") {
    expect(response.status, label).toBe(200);
    const text = await response.text();
    const body = JSON.parse(text) as { error: { code: number; data: { error_code: string } } };
    expect(body.error.code, label).toBe(-32600);
    expect(body.error.data.error_code, label).toBe("AUTH_SCOPED_READ_NOT_PERMITTED");
    for (const forbidden of [excludedId, excludedType, sourceId, "source-secret-bytes"]) {
      expect(text, label).not.toContain(forbidden);
    }
    expect(text, label).not.toContain(token);
    return;
  }
  expect(response.status, label).toBe(403);
  const text = await response.text();
  const body = JSON.parse(text) as { error_code: string; message: string };
  expect(Object.keys(body).sort(), label).toEqual(["error_code", "message", "timestamp"]);
  expect(body.error_code, label).toBe("AUTH_SCOPED_READ_NOT_PERMITTED");
  expect(body.message, label).toBe("Scoped read operations are not enabled on this server yet");
  for (const forbidden of [excludedId, excludedType, sourceId, "source-secret-bytes"]) {
    expect(text, label).not.toContain(forbidden);
  }
  expect(text, label).not.toContain(token);
}

async function mcp(method: string, params: unknown): Promise<Response> {
  return request("POST", "/mcp", { jsonrpc: "2.0", id: 1, method, params });
}

beforeAll(async () => {
  process.env.NEOTOMA_SCOPED_READS_ENABLED = "1";
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(PORT, "127.0.0.1", resolve));
});

afterAll(async () => {
  if (savedReads === undefined) delete process.env.NEOTOMA_SCOPED_READS_ENABLED;
  else process.env.NEOTOMA_SCOPED_READS_ENABLED = savedReads;
  if (savedRetrieve === undefined) delete process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE;
  else process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE = savedRetrieve;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(async () => {
  process.env.NEOTOMA_SCOPED_READS_ENABLED = "1";
  const suffix = randomUUID().replace(/-/g, "");
  token = `synthetic-scoped-${suffix}`;
  const expiry = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
  const db = await getDb();
  await db
    .prepare(
      `INSERT INTO mcp_oauth_connections
       (id, user_id, connection_id, refresh_token, access_token,
        access_token_expires_at, created_at, access_mode, allowed_entity_types,
        grant_expires_at, token_digest, grant_id)
       VALUES (?, ?, ?, ?, NULL, ?, ?, 'read_only_types', ?, ?, ?, ?)`
    )
    .run(
      `row${suffix}`,
      `owner${suffix}`,
      `conn${suffix}`,
      `refresh_placeholder_${suffix}`,
      expiry,
      new Date().toISOString(),
      '["issue"]',
      expiry,
      createHash("sha256").update(token).digest("hex"),
      `grant_${suffix}`
    );
});

describe("first-release scoped refusals", () => {
  it("is the interim contract the plan document states", async () => {
    const { readFileSync } = await import("node:fs");
    const plan = readFileSync("docs/plans/read_only_type_scoped_sign_in_read_surfaces.md", "utf8");
    expect(plan).toContain("Before activation (first release, units 5 through 10)");
    expect(plan).toContain("AUTH_SCOPED_READ_NOT_PERMITTED");
  });

  it.each(["off", "audit"])(
    "allows scoped identity but refuses source, file, instance, and stream reads with retrieve flag %s",
    async (mode) => {
      process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE = mode;
      const health = await request("GET", "/health");
      expect(health.status).toBe(200);
      expect(await health.text()).toBe(await (await fetch(`${BASE}/health`)).text());
      const identity = await request("GET", "/me");
      expect(identity.status).toBe(200);
      expect(await identity.json()).toMatchObject({ access_mode: "read_only_types" });

      const refused: Array<[string, string, unknown?]> = [
        ["GET", "/sources"],
        ["GET", `/sources/${sourceId}`],
        ["GET", `/sources/${sourceId}/relationships`],
        ["GET", `/sources/${sourceId}/content`],
        ["GET", `/get_file_url?source_id=${sourceId}`],
        ["GET", "/interpretations"],
        ["GET", "/stats"],
        ["GET", "/usage"],
        ["POST", "/issues/status", { issue_number: 1 }],
        ["POST", "/api/issues/status", { issue_number: 1 }],
        ["GET", "/recent_conversations"],
        ["GET", `/recent_conversations/${excludedId}`],
        ["GET", `/conversations/${excludedId}/turn-index`],
        ["GET", "/turns"],
        ["GET", `/turns/${excludedId}`],
        ["POST", "/analyze_schema_candidates", {}],
        ["POST", "/audit_undeclared_fragments", {}],
        ["POST", "/get_schema_recommendations", {}],
        ["POST", "/health_check_snapshots", {}],
        ["POST", "/list_subscriptions", {}],
        ["POST", "/get_subscription_status", {}],
        ["POST", "/sync/entities", {}],
        ["GET", "/events/stream?subscription_id=synthetic"],
        ["POST", "/store", { entities: [{ entity_type: "issue", title: "write" }] }],
      ];
      for (const [method, path, body] of refused) {
        await assertRefused(await request(method, path, body), `${method} ${path}`);
      }
    }
  );

  it.each(["off", "audit"])(
    "refuses MCP file, interpretation, schema-analysis, subscription and source resources with retrieve flag %s",
    async (mode) => {
      process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE = mode;
      const toolNames = [
        "retrieve_file_url",
        "list_interpretations",
        "get_issue_status",
        "analyze_schema_candidates",
        "audit_undeclared_fragments",
        "get_schema_recommendations",
        "health_check_snapshots",
        "list_subscriptions",
        "get_subscription_status",
        "store",
      ];
      for (const name of toolNames) {
        await assertRefused(await mcp("tools/call", { name, arguments: {} }), `MCP ${name}`);
      }
      for (const uri of [`neotoma://source/${sourceId}`, "neotoma://sources"]) {
        await assertRefused(await mcp("resources/read", { uri }), `MCP ${uri}`);
      }
      for (const method of ["resources/list", "resources/templates/list"]) {
        await assertRefused(await mcp(method, {}), `MCP ${method}`);
      }
    }
  );

  it("refuses scoped MCP requests the same way while scoped reads are off (the default)", async () => {
    delete process.env.NEOTOMA_SCOPED_READS_ENABLED;
    await assertRefused(
      await mcp("tools/call", { name: "list_subscriptions", arguments: {} }),
      "MCP tools/call, reads off"
    );
    await assertRefused(
      await mcp("resources/read", { uri: "neotoma://sources" }),
      "MCP resources/read, reads off"
    );
    for (const method of ["resources/list", "resources/templates/list"]) {
      await assertRefused(await mcp(method, {}), `MCP ${method}, reads off`);
    }
  });
});
