/**
 * Read-only scoped sign-in, unit 11: the scoped login over POST /mcp.
 *
 * Drives the real Express app with a real MCP SDK client (Streamable HTTP)
 * and with plain HTTP, using synthetic rows only. A scoped principal may use
 * initialize, server/discover, tools/list and tools/call of the classified
 * read tools; every answer comes from the same scoped read handlers as the
 * REST routes, and the instructions are the fixed scoped block on every
 * entrance.
 */

import { createHash, randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "../../src/actions.js";
import * as instructionDoc from "../../src/mcp_instruction_doc.js";
import { getDb } from "../../src/repositories/db/connection.js";

const API_PORT = 18531;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const savedReadsFlag = process.env.NEOTOMA_SCOPED_READS_ENABLED;
const savedIssueFlag = process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED;

let httpServer: ReturnType<typeof createServer>;
let owner: string;
let token: string;
let ordinaryToken: string;
let rowId: string;
let ids: { issue: string; task: string; excluded: string };

function entId(): string {
  return `ent_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function insertGrant(overrides: Record<string, unknown> = {}): Promise<void> {
  const db = await getDb();
  const expiresAt = new Date(Date.now() + 5 * DAY_MS).toISOString();
  const row: Record<string, unknown> = {
    id: rowId,
    user_id: owner,
    connection_id: `conn-${rowId}`,
    refresh_token: `refresh_placeholder_${rowId}`,
    access_token: null,
    access_token_expires_at: expiresAt,
    created_at: new Date().toISOString(),
    revoked_at: null,
    access_mode: "read_only_types",
    allowed_entity_types: '["issue","task"]',
    grant_expires_at: expiresAt,
    token_digest: digest(token),
    grant_id: `grant_${rowId}`,
    ...overrides,
  };
  const keys = Object.keys(row);
  await db
    .prepare(
      `INSERT INTO mcp_oauth_connections (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`
    )
    .run(...keys.map((key) => row[key]));
}

async function insertOrdinary(): Promise<void> {
  const db = await getDb();
  await db
    .prepare(
      `INSERT INTO mcp_oauth_connections
       (id, user_id, connection_id, refresh_token, access_token, access_token_expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      `ord_${rowId}`,
      `ordinary-${rowId}`,
      `ord_conn_${rowId}`,
      `ord_refresh_${rowId}`,
      ordinaryToken,
      new Date(Date.now() + DAY_MS).toISOString(),
      new Date().toISOString()
    );
}

async function insertEntity(id: string, type: string, name: string): Promise<void> {
  const db = await getDb();
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO entities (id, entity_type, canonical_name, user_id, created_at, updated_at, merged_to_entity_id)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`
    )
    .run(id, type, name, owner, now, now);
  await db
    .prepare(
      `INSERT INTO entity_snapshots (entity_id, entity_type, schema_version, canonical_name, snapshot, computed_at, observation_count, user_id)
       VALUES (?, ?, '1.0', ?, ?, ?, 1, ?)`
    )
    .run(id, type, name, JSON.stringify({ title: name }), now, owner);
  await db
    .prepare(
      `INSERT INTO observations (id, entity_id, entity_type, schema_version, observed_at, fields, user_id, source_id)
       VALUES (?, ?, ?, '1.0', ?, ?, ?, ?)`
    )
    .run(
      `obs_${randomUUID()}`,
      id,
      type,
      now,
      JSON.stringify({ title: name }),
      owner,
      "src_synthetic"
    );
}

async function insertEdge(key: string, source: string, target: string): Promise<void> {
  const db = await getDb();
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO relationship_snapshots
       (relationship_key, relationship_type, source_entity_id, target_entity_id,
        schema_version, snapshot, user_id, is_live)
       VALUES (?, 'REFERS_TO', ?, ?, '1', '{}', ?, 1)`
    )
    .run(key, source, target, owner);
  await db
    .prepare(
      `INSERT INTO relationship_observations
       (id, relationship_key, relationship_type, source_entity_id, target_entity_id,
        source_id, observed_at, created_at, user_id)
       VALUES (?, ?, 'REFERS_TO', ?, ?, 'private-source', ?, ?, ?)`
    )
    .run(`robs-${key}`, key, source, target, now, now, owner);
}

async function seedGraph(): Promise<void> {
  await insertEntity(ids.issue, "issue", `alpha issue ${rowId}`);
  await insertEntity(ids.task, "task", `beta task ${rowId}`);
  await insertEntity(ids.excluded, "secret_note", `gamma note ${rowId}`);
  await insertEdge(`REFERS_TO:${ids.issue}:${ids.task}`, ids.issue, ids.task);
  await insertEdge(`${rowId}-excluded`, ids.issue, ids.excluded);
  const db = await getDb();
  const now = new Date().toISOString();
  await db
    .prepare(`INSERT INTO sources (id, user_id, created_at) VALUES (?, ?, ?)`)
    .run(`${rowId}-src`, owner, now);
  for (const [label, entity] of [
    ["allowed", ids.issue],
    ["excluded", ids.excluded],
  ] as const) {
    await db
      .prepare(
        `INSERT INTO timeline_events (id, event_type, event_timestamp, entity_id, user_id, source_id)
         VALUES (?, 'synthetic', '2031-01-01T00:00:00Z', ?, ?, ?)`
      )
      .run(`${rowId}-event-${label}`, entity, owner, `${rowId}-src`);
  }
}

async function connectClient(bearer: string = token): Promise<Client> {
  const client = new Client({ name: "scoped-mcp-test", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${API_BASE}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
  });
  await client.connect(transport);
  return client;
}

function rawMcp(
  method: string,
  params: unknown,
  headers: Record<string, string> = { Authorization: `Bearer ${token}` }
): Promise<Response> {
  return fetch(`${API_BASE}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

function rawInitialize(headers?: Record<string, string>): Promise<Response> {
  return rawMcp(
    "initialize",
    {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "scoped-raw", version: "0" },
    },
    headers
  );
}

function duplicateAuthorization(path: string, method: "GET" | "POST", scopedFirst: boolean): Promise<{
  status: number;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const body =
      method === "POST"
        ? JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "scoped-raw", version: "0" },
            },
          })
        : "";
    const headers = [
      "Host",
      `127.0.0.1:${API_PORT}`,
      "Authorization",
      `Bearer ${scopedFirst ? token : ordinaryToken}`,
      "authorization",
      `Bearer ${scopedFirst ? ordinaryToken : token}`,
      ...(method === "POST"
        ? [
            "Content-Type",
            "application/json",
            "Content-Length",
            String(Buffer.byteLength(body)),
            "Accept",
            "application/json, text/event-stream",
          ]
        : []),
    ];
    const request = httpRequest(
      { hostname: "127.0.0.1", port: API_PORT, path, method, headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") })
        );
        response.on("error", reject);
      }
    );
    request.on("error", reject);
    request.end(body);
  });
}

function rest(method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
  return fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** The JSON a scoped MCP read tool returned, parsed from its text content. */
async function toolJson(client: Client, name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as {
    content: Array<{ type: string; text: string }>;
  };
  expect(result.content[0].type).toBe("text");
  return JSON.parse(result.content[0].text);
}

beforeAll(async () => {
  process.env.NEOTOMA_SCOPED_READS_ENABLED = "1";
  httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(API_PORT, "127.0.0.1", resolve));
});

afterAll(async () => {
  if (savedReadsFlag === undefined) delete process.env.NEOTOMA_SCOPED_READS_ENABLED;
  else process.env.NEOTOMA_SCOPED_READS_ENABLED = savedReadsFlag;
  if (savedIssueFlag === undefined) delete process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED;
  else process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED = savedIssueFlag;
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(async () => {
  const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
  owner = `owner-${suffix}`;
  token = `synthetic-scoped-${suffix}-${randomUUID()}`;
  ordinaryToken = `synthetic-ordinary-${suffix}`;
  rowId = `m${suffix}`;
  ids = { issue: entId(), task: entId(), excluded: entId() };
  process.env.NEOTOMA_SCOPED_READS_ENABLED = "1";
  delete process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED;
  await insertGrant();
});

describe("scoped read sign-in over MCP", () => {
  it("serves the same scoped instructions on initialize, server/discover and the HTTP route", async () => {
    const client = await connectClient();
    try {
      const initialize = client.getInstructions();
      expect(initialize).toContain("This login is read-only");
      expect(initialize).not.toContain("[TURN LIFECYCLE]");
      expect(initialize).not.toContain("[STANDING RULES]");
      // A scoped login is offered read tools only, no resources.
      expect(client.getServerCapabilities()?.resources).toBeUndefined();
      const discover = await client.request(
        { method: "server/discover", params: {} },
        z.object({ instructions: z.string() }).passthrough()
      );
      expect(discover.instructions).toBe(initialize);

      const http = await fetch(`${API_BASE}/mcp-interaction-instructions`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(http.status).toBe(200);
      expect(http.headers.get("x-neotoma-instructions-composition")).toBe("scoped");
      expect(await http.text()).toBe(initialize);
    } finally {
      await client.close();
    }
  });

  it("fails closed when the canonical scoped instruction block cannot be read", async () => {
    const reader = vi.spyOn(instructionDoc, "readMcpInstructionsMarkdown").mockReturnValue(null);
    try {
      const http = await fetch(`${API_BASE}/mcp-interaction-instructions`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(http.status).toBe(503);
      const httpText = await http.text();
      expect(JSON.parse(httpText).error_code).toBe("INSTRUCTIONS_UNAVAILABLE");
      expect(httpText).not.toContain("[TURN LIFECYCLE]");
      expect(httpText).not.toContain("[STANDING RULES]");

      for (const response of [await rawInitialize(), await rawMcp("server/discover", {})]) {
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.error.code).toBe(-32600);
        expect(body.result).toBeUndefined();
        const text = JSON.stringify(body);
        expect(text).not.toContain("[TURN LIFECYCLE]");
        expect(text).not.toContain("[STANDING RULES]");
      }
    } finally {
      reader.mockRestore();
    }
  });

  it("lists only the classified read tools and refuses a write tool call", async () => {
    const client = await connectClient();
    try {
      const tools = (await client.listTools()).tools;
      const listed = tools.map((tool) => tool.name).sort();
      // Written out by hand, independent of the classifier and the mapping.
      const expected: Record<string, string[]> = {
        get_authenticated_user: [],
        get_relationship_snapshot: ["relationship_type", "source_entity_id", "target_entity_id"],
        get_session_identity: [],
        list_entity_types: ["entity_type", "keyword", "limit", "offset"],
        list_observations: ["entity_id", "entity_type", "entity_types", "limit", "offset"],
        list_relationships: [
          "direction",
          "entity_id",
          "limit",
          "offset",
          "relationship_type",
          "source_entity_id",
          "target_entity_id",
        ],
        list_timeline_events: [
          "end_date",
          "entity_id",
          "event_type",
          "limit",
          "offset",
          "start_date",
        ],
        retrieve_entities: ["entity_type", "entity_types", "limit", "offset", "search"],
        retrieve_entity_by_identifier: ["entity_type", "identifier", "limit"],
        retrieve_entity_snapshot: ["entity_id"],
        retrieve_related_entities: [
          "direction",
          "entity_id",
          "include_entities",
          "max_hops",
          "relationship_types",
        ],
      };
      expect(listed).toEqual(Object.keys(expected).sort());
      const descriptionClaims: Record<string, string[]> = {
        get_authenticated_user: ["access_mode", "allowed_entity_types", "grant_expires_at"],
        get_relationship_snapshot: ["live relationship", "observations is always empty"],
        get_session_identity: ["access_mode", "allowed_entity_types", "grant_expires_at"],
        list_entity_types: ["allowed registered entity types", "safe field names"],
        list_observations: ["allowed observations", "without source data"],
        list_relationships: ["live relationships", "allowed entities"],
        list_timeline_events: ["allowed entities", "without source data"],
        retrieve_entities: ["allowed entities", "safe canonical-name search"],
        retrieve_entity_by_identifier: ["exact entity_id", "exposed canonical_name"],
        retrieve_entity_snapshot: ["allowed entity snapshot", "without source data"],
        retrieve_related_entities: ["live relationships", "1 to 10 max_hops"],
      };
      for (const tool of tools) {
        const accepted = Object.keys(tool.inputSchema.properties ?? {}).sort();
        // Every listed argument is one the scoped handler accepts.
        for (const key of accepted) expect(expected[tool.name], tool.name).toContain(key);
        for (const claim of descriptionClaims[tool.name]) {
          expect(tool.description, `${tool.name}: ${claim}`).toContain(claim);
        }
        for (const forbidden of [
          "include_deleted",
          "at_ingested",
          "user_id",
          "source_id",
          "storage details",
        ]) {
          expect(tool.description, `${tool.name}: ${forbidden}`).not.toContain(forbidden);
        }
      }
      const snapshotTool = tools.find((tool) => tool.name === "get_relationship_snapshot");
      expect(snapshotTool?.description).toContain("observations is always empty");
      const relatedTool = tools.find((tool) => tool.name === "retrieve_related_entities");
      expect(Object.keys(relatedTool?.inputSchema.properties ?? {})).not.toContain("at");
      expect(listed).not.toContain("retrieve_field_provenance");
      expect(listed).not.toContain("list_potential_duplicates");
      for (const name of [
        "list_relationships",
        "get_relationship_snapshot",
        "retrieve_related_entities",
        "list_timeline_events",
        "retrieve_entity_snapshot",
      ]) {
        expect(listed).toContain(name);
      }
      for (const name of ["store", "correct", "create_relationship", "retrieve_file_url"]) {
        expect(listed).not.toContain(name);
      }
      await expect(client.callTool({ name: "store", arguments: {} })).rejects.toThrow();
    } finally {
      await client.close();
    }
    // The write, an unclassified method and a resource read keep the existing refusal.
    for (const [method, params] of [
      ["tools/call", { name: "store", arguments: { entities: [] } }],
      ["tools/call", { name: "retrieve_graph_neighborhood", arguments: {} }],
      ["tools/call", { name: "retrieve_field_provenance", arguments: { entity_id: "x" } }],
      ["resources/list", {}],
      ["resources/templates/list", {}],
      ["resources/read", { uri: "neotoma://sources" }],
      ["prompts/list", {}],
      ["no/such/method", {}],
      ["tools/call", { arguments: {} }],
    ] as const) {
      const response = await rawMcp(method, params);
      const label = `${method} ${JSON.stringify(params)}`;
      expect(response.status, label).toBe(200);
      const body = await response.json();
      expect(body.id, label).toBe(1);
      expect(body.error.code, label).toBe(-32600);
      expect(body.error.data.error_code, label).toBe("AUTH_SCOPED_READ_NOT_PERMITTED");
      expect(body.result, label).toBeUndefined();
    }
    // A batch is refused the same way, with no id to echo.
    const batch = await fetch(`${API_BASE}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      ]),
    });
    expect(batch.status).toBe(200);
    const batchBody = await batch.json();
    expect(batchBody.id).toBeNull();
    expect(batchBody.error.code).toBe(-32600);
    expect(batchBody.error.data.error_code).toBe("AUTH_SCOPED_READ_NOT_PERMITTED");
    // An allowed tool called with a refused argument.
    const refusedArg = await rawMcp("tools/call", {
      name: "retrieve_related_entities",
      arguments: { entity_id: entId(), at: "2030-01-01T00:00:00Z" },
    });
    expect(refusedArg.status).toBe(200);
    const refusedBody = await refusedArg.json();
    expect(refusedBody.id).toBe(1);
    expect(refusedBody.error.code).toBe(-32600);
    expect(refusedBody.error.data.error_code).toBe("AUTH_SCOPED_READ_NOT_PERMITTED");
  });

  it("answers relationship, timeline and entity reads identically on MCP and REST", async () => {
    await seedGraph();
    const client = await connectClient();
    try {
      const pairs: Array<[string, Record<string, unknown>, "GET" | "POST", string]> = [
        ["list_relationships", { entity_id: ids.issue }, "POST", "/list_relationships"],
        [
          "get_relationship_snapshot",
          {
            relationship_type: "REFERS_TO",
            source_entity_id: ids.issue,
            target_entity_id: ids.task,
          },
          "POST",
          "/relationships/snapshot",
        ],
        [
          "retrieve_related_entities",
          { entity_id: ids.issue },
          "POST",
          "/retrieve_related_entities",
        ],
        ["list_timeline_events", {}, "GET", "/timeline"],
        ["retrieve_entity_snapshot", { entity_id: ids.issue }, "POST", "/get_entity_snapshot"],
      ];
      for (const [tool, args, method, path] of pairs) {
        const viaRest = await rest(
          method,
          method === "POST" ? path : path,
          method === "POST" ? args : undefined
        );
        expect(viaRest.status, path).toBe(200);
        const restBody = await viaRest.json();
        const viaMcp = await toolJson(client, tool, args);
        expect(viaMcp, tool).toEqual(restBody);
        const text = JSON.stringify(viaMcp);
        expect(text, tool).not.toContain(ids.excluded);
        expect(text, tool).not.toContain("private-source");
      }
      const listed = await toolJson(client, "list_relationships", { entity_id: ids.issue });
      expect(
        listed.relationships.map((edge: { relationship_key: string }) => edge.relationship_key)
      ).toEqual([`REFERS_TO:${ids.issue}:${ids.task}`]);
      const snapshot = await toolJson(client, "get_relationship_snapshot", {
        relationship_type: "REFERS_TO",
        source_entity_id: ids.issue,
        target_entity_id: ids.task,
      });
      expect(snapshot.observations).toEqual([]);
      const timeline = await toolJson(client, "list_timeline_events", {});
      expect(timeline.events.map((event: { id: string }) => event.id)).toEqual([
        `${rowId}-event-allowed`,
      ]);

      // An excluded and a missing named record answer identically over MCP.
      const errorOf = async (args: Record<string, unknown>) => {
        const response = await rawMcp("tools/call", {
          name: "retrieve_entity_snapshot",
          arguments: args,
        });
        expect(response.status).toBe(200);
        const body = (await response.json()) as { error: { message: string; data: unknown } };
        return JSON.stringify(body.error);
      };
      const missing = await errorOf({ entity_id: entId() });
      expect(await errorOf({ entity_id: ids.excluded })).toBe(missing);
      expect(missing).toContain("error_code");
      const missingEdge = await rawMcp("tools/call", {
        name: "get_relationship_snapshot",
        arguments: {
          relationship_type: "REFERS_TO",
          source_entity_id: ids.issue,
          target_entity_id: entId(),
        },
      });
      const excludedEdge = await rawMcp("tools/call", {
        name: "get_relationship_snapshot",
        arguments: {
          relationship_type: "REFERS_TO",
          source_entity_id: ids.issue,
          target_entity_id: ids.excluded,
        },
      });
      expect(JSON.stringify((await excludedEdge.json()).error)).toBe(
        JSON.stringify((await missingEdge.json()).error)
      );
    } finally {
      await client.close();
    }
  });

  it("keeps the other six advertised tools in parity with scoped REST", async () => {
    await seedGraph();
    const client = await connectClient();
    const pairs: Array<{
      tool: string;
      args: Record<string, unknown>;
      method: "GET" | "POST";
      path: string;
      refused: Record<string, unknown>;
    }> = [
      {
        tool: "get_authenticated_user",
        args: {},
        method: "POST",
        path: "/get_authenticated_user",
        refused: { user_id: owner },
      },
      {
        tool: "get_session_identity",
        args: {},
        method: "GET",
        path: "/session",
        refused: { user_id: owner },
      },
      {
        tool: "list_entity_types",
        args: {},
        method: "GET",
        path: "/schemas",
        refused: { entity_type: "secret_note" },
      },
      {
        tool: "list_observations",
        args: { entity_id: ids.issue },
        method: "POST",
        path: "/list_observations",
        refused: { entity_id: ids.excluded },
      },
      {
        tool: "retrieve_entities",
        args: { entity_type: "issue" },
        method: "POST",
        path: "/entities/query",
        refused: { entity_type: "secret_note" },
      },
      {
        tool: "retrieve_entity_by_identifier",
        args: { identifier: ids.issue },
        method: "POST",
        path: "/retrieve_entity_by_identifier",
        refused: { identifier: ids.excluded },
      },
    ];
    const requestRest = (method: "GET" | "POST", path: string, args: Record<string, unknown>) =>
      rest(
        method,
        method === "GET" ? `${path}?${new URLSearchParams(args as Record<string, string>)}` : path,
        method === "POST" ? args : undefined
      );
    try {
      for (const { tool, args, method, path, refused } of pairs) {
        const response = await requestRest(method, path, args);
        expect(response.status, tool).toBe(200);
        const restBody = await response.json();
        const mcpBody = await toolJson(client, tool, args);
        expect(mcpBody, tool).toEqual(restBody);
        const text = JSON.stringify(mcpBody);
        expect(text, tool).not.toContain(ids.excluded);
        expect(text, tool).not.toContain(owner);

        const deniedRest = await requestRest(method, path, refused);
        expect(deniedRest.status, tool).toBeGreaterThanOrEqual(400);
        const deniedRestBody = await deniedRest.json();
        const deniedMcp = await rawMcp("tools/call", { name: tool, arguments: refused });
        expect(deniedMcp.status, tool).toBe(200);
        const deniedMcpBody = await deniedMcp.json();
        expect(deniedMcpBody.error.code, tool).toBe(-32600);
        expect(deniedMcpBody.error.data.error_code, tool).toBe(deniedRestBody.error.error_code);
        expect(deniedMcpBody.result, tool).toBeUndefined();
      }
    } finally {
      await client.close();
    }
  });

  it("refuses an expired grant, a mixed bearer and a scoped bearer with another connection", async () => {
    await insertOrdinary();
    const mixed = await rawInitialize({
      Authorization: `Bearer ${ordinaryToken}, Bearer ${token}`,
    });
    expect(mixed.status).toBe(401);
    expect(await mixed.text()).not.toContain("[TURN LIFECYCLE]");
    const withConnection = await rawInitialize({
      Authorization: `Bearer ${token}`,
      "X-Connection-Id": `ord_conn_${rowId}`,
    });
    expect(withConnection.status).toBe(401);
    const mixedInstructions = await fetch(`${API_BASE}/mcp-interaction-instructions`, {
      headers: { Authorization: `Bearer ${ordinaryToken}, Bearer ${token}` },
    });
    expect(mixedInstructions.status).toBe(401);
    expect(await mixedInstructions.text()).not.toContain("[TURN LIFECYCLE]");

    const db = await getDb();
    await db
      .prepare(
        `UPDATE mcp_oauth_connections SET grant_expires_at = ?, access_token_expires_at = ? WHERE id = ?`
      )
      .run("2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z", rowId);
    const expired = await rawInitialize();
    expect(expired.status).toBe(401);
    expect(await expired.text()).not.toContain("[TURN LIFECYCLE]");
    const expiredInstructions = await fetch(`${API_BASE}/mcp-interaction-instructions`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(expiredInstructions.status).toBe(401);
    expect(await expiredInstructions.text()).not.toContain("[TURN LIFECYCLE]");
  });

  it("refuses a scoped bearer with any other credential source on both entrances", async () => {
    await insertOrdinary();
    const forms: Array<[string, Record<string, string>, string]> = [
      [
        "second Authorization value",
        { Authorization: `Bearer ${token}, Bearer ${ordinaryToken}` },
        "",
      ],
      ["cookie", { Authorization: `Bearer ${token}`, Cookie: `session=${ordinaryToken}` }, ""],
      ["unrelated cookie", { Authorization: `Bearer ${token}`, Cookie: "theme=dark" }, ""],
      ["Mcp-Session-Id", { Authorization: `Bearer ${token}`, "Mcp-Session-Id": randomUUID() }, ""],
      ["X-Connection-Id", { Authorization: `Bearer ${token}`, "X-Connection-Id": "any-value" }, ""],
      [
        "query access_token",
        { Authorization: `Bearer ${token}` },
        `?access_token=${ordinaryToken}`,
      ],
      ["query token", { Authorization: `Bearer ${token}` }, `?token=${ordinaryToken}`],
    ];
    for (const [label, headers, query] of forms) {
      const mcp = await fetch(`${API_BASE}/mcp${query}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "scoped-raw", version: "0" },
          },
        }),
      });
      expect(mcp.status, `POST /mcp ${label}`).toBe(401);
      const mcpText = await mcp.text();
      expect(mcpText, label).not.toContain("This login is read-only");
      expect(mcpText, label).not.toContain("[TURN LIFECYCLE]");
      const http = await fetch(`${API_BASE}/mcp-interaction-instructions${query}`, { headers });
      expect(http.status, `instructions ${label}`).toBe(401);
      const httpText = await http.text();
      expect(httpText, label).not.toContain("This login is read-only");
      expect(httpText, label).not.toContain("[TURN LIFECYCLE]");
    }
    // Positive control: a lone scoped Bearer still gets the scoped instructions.
    const lone = await fetch(`${API_BASE}/mcp-interaction-instructions`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(lone.status).toBe(200);
    expect(await lone.text()).toContain("This login is read-only");
    const loneInit = await rawInitialize();
    expect(loneInit.status).toBe(200);
    expect(await loneInit.text()).toContain("This login is read-only");
  });

  it("refuses separate Authorization fields on both scoped entrances", async () => {
    await insertOrdinary();
    for (const scopedFirst of [true, false]) {
      for (const [path, method] of [
        ["/mcp", "POST"],
        ["/mcp-interaction-instructions", "GET"],
      ] as const) {
        const response = await duplicateAuthorization(path, method, scopedFirst);
        expect(response.status, path).toBe(401);
        expect(JSON.parse(response.body).error_code, path).toBe("AUTH_INVALID");
        expect(response.body, path).not.toContain("This login is read-only");
        expect(response.body, path).not.toContain("[TURN LIFECYCLE]");
      }
    }
  });

  it("answers an unreadable authentication row with 503 AUTH_UNAVAILABLE and no ordinary text", async () => {
    const db = await getDb();
    const hidden = `mcp_oauth_connections_hidden_${rowId}`;
    await db.prepare(`ALTER TABLE mcp_oauth_connections RENAME TO ${hidden}`).run();
    try {
      const initialize = await rawInitialize();
      expect(initialize.status).toBe(503);
      const initText = await initialize.text();
      expect(JSON.parse(initText).error_code).toBe("AUTH_UNAVAILABLE");
      expect(initText).not.toContain("[TURN LIFECYCLE]");
      const instructions = await fetch(`${API_BASE}/mcp-interaction-instructions`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(instructions.status).toBe(503);
      const text = await instructions.text();
      expect(text).toContain("AUTH_UNAVAILABLE");
      expect(text).not.toContain("[TURN LIFECYCLE]");
    } finally {
      await db.prepare(`ALTER TABLE ${hidden} RENAME TO mcp_oauth_connections`).run();
    }
  });

  it("keeps the scoped MCP transport closed while scoped reads are off (the default)", async () => {
    delete process.env.NEOTOMA_SCOPED_READS_ENABLED;
    const response = await rawInitialize();
    expect(response.status).toBe(403);
    expect((await response.json()).error_code).toBe("AUTH_SCOPED_READ_NOT_PERMITTED");
    const instructions = await fetch(`${API_BASE}/mcp-interaction-instructions`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(instructions.status).toBe(403);
    expect(await instructions.text()).not.toContain("[TURN LIFECYCLE]");
  });

  it("returns every allowed edge on the per-entity route past one 500-row page", async () => {
    await insertEntity(ids.issue, "issue", `alpha issue ${rowId}`);
    await insertEntity(ids.excluded, "secret_note", `gamma note ${rowId}`);
    const db = await getDb();
    const expected = { outgoing: new Set<string>(), incoming: new Set<string>() };
    await db.prepare("BEGIN").run();
    try {
      for (let i = 0; i < 501; i++) {
        const other = entId();
        await insertEntity(other, "task", `task ${i} ${rowId}`);
        const outgoing = i % 2 === 0;
        const key = outgoing
          ? `REFERS_TO:${ids.issue}:${other}`
          : `REFERS_TO:${other}:${ids.issue}`;
        await insertEdge(key, outgoing ? ids.issue : other, outgoing ? other : ids.issue);
        (outgoing ? expected.outgoing : expected.incoming).add(key);
      }
      await insertEdge(`${rowId}-excluded`, ids.issue, ids.excluded);
      await db.prepare("COMMIT").run();
    } catch (error) {
      await db.prepare("ROLLBACK").run();
      throw error;
    }
    const response = await rest("GET", `/entities/${ids.issue}/relationships`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, Array<{ relationship_key: string }>> & {
      total: number;
    };
    const keys = (list: Array<{ relationship_key: string }>) =>
      new Set(list.map((edge) => edge.relationship_key));
    const all = new Set([...expected.outgoing, ...expected.incoming]);
    expect(body.total).toBe(501);
    expect(body.relationships).toHaveLength(501);
    expect(keys(body.relationships)).toEqual(all);
    expect(keys(body.outgoing)).toEqual(expected.outgoing);
    expect(keys(body.incoming)).toEqual(expected.incoming);
    expect(new Set([...keys(body.outgoing), ...keys(body.incoming)])).toEqual(all);
    expect(JSON.stringify(body)).not.toContain(`${rowId}-excluded`);
    expect(JSON.stringify(body)).not.toContain(ids.excluded);
  }, 60_000);
});
