/**
 * Audit mode of the agent-grant retrieve scope
 * (`NEOTOMA_ENFORCE_AGENT_RETRIEVE=audit`).
 *
 * Audit mode computes the same decisions as enforce mode (`1`) but refuses and
 * narrows nothing: the read runs as if the setting were off, and one structured
 * log line is written per decision enforce mode would have refused or narrowed.
 * Each case below runs the real middleware chain, route and service (REST) or
 * the real NeotomaServer method inside a request context (MCP), in enforce,
 * audit and off mode, so a change that makes audit mode enforce, or stay silent,
 * fails here.
 *
 * Agent admission is injected the way agent_retrieve_capability.test.ts does it:
 * the AAuth verifier and the grant lookup are mocked.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { NextFunction, Request, Response } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const GRANT_HEADER = "x-test-retrieve-audit-grant";
const THUMBPRINT_PREFIX = "tp-retrieve-audit-";
const SETTING = "NEOTOMA_ENFORCE_AGENT_RETRIEVE";
const AUDIT_EVENT = "retrieve_scope_audit";

const GRANTS = vi.hoisted(
  (): Record<string, Array<{ op: string; entity_types: string[] }>> => ({
    "retrieve-task": [
      { op: "store", entity_types: ["*"] },
      { op: "retrieve", entity_types: ["task"] },
    ],
    "no-retrieve": [{ op: "store", entity_types: ["*"] }],
    "retrieve-star": [{ op: "retrieve", entity_types: ["*"] }],
    "retrieve-empty": [
      { op: "store", entity_types: ["*"] },
      { op: "retrieve", entity_types: [] },
    ],
  })
);

vi.mock("../../src/middleware/aauth_verify.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/middleware/aauth_verify.js")>();
  return {
    ...original,
    aauthVerify: () => (req: Request, _res: Response, next: NextFunction) => {
      const grant = req.headers[GRANT_HEADER];
      if (typeof grant === "string") {
        (req as Request & { aauth?: unknown }).aauth = {
          verified: true,
          publicKey: '{"kty":"EC"}',
          thumbprint: `${THUMBPRINT_PREFIX}${grant}`,
          algorithm: "ES256",
          sub: "reader@swarm.test",
          iss: "https://swarm.test",
        };
      }
      next();
    },
  };
});

vi.mock("../../src/services/aauth_admission.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/services/aauth_admission.js")>();
  const { LOCAL_DEV_USER_ID: owner } = await import("../../src/services/local_auth.js");
  return {
    ...original,
    admitFromAAuthContext: async (ctx: { verified?: boolean; thumbprint?: string } | null) => {
      if (!ctx?.verified) return { admitted: false, reason: "not_signed" };
      const key = (ctx.thumbprint ?? "").slice(THUMBPRINT_PREFIX.length);
      const capabilities = GRANTS[key];
      if (!capabilities) return { admitted: false, reason: "no_match" };
      return {
        admitted: true,
        reason: "admitted",
        user_id: owner,
        grant_id: `ent_test_retrieve_audit_${key}`,
        agent_label: `retrieve audit ${key}`,
        capabilities,
      };
    },
  };
});

import { app } from "../../src/actions.js";
import { db } from "../../src/db.js";
import { NeotomaServer } from "../../src/server.js";
import {
  AgentCapabilityError,
  enforceAgentRetrieveScope,
  getAgentRetrieveMode,
  isAgentRetrieveEnforcementEnabled,
  type AgentCapabilityContext,
  type AgentCapabilityEntry,
} from "../../src/services/agent_capabilities.js";
import type { AgentIdentity } from "../../src/crypto/agent_identity.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { runWithRequestContext } from "../../src/services/request_context.js";
import {
  getRetrieveScopeAuditCounters,
  resetRetrieveScopeAudit,
} from "../../src/services/retrieve_scope_audit.js";
import { logger } from "../../src/utils/logger.js";

const USER_ID = LOCAL_DEV_USER_ID;
const createdEntityIds: string[] = [];

type ToolResult = { content: Array<{ text: string }> };
type AuditLine = {
  event: string;
  agent_label: string;
  operation: string | null;
  tool: string | null;
  outcome: "would_refuse" | "would_narrow";
  entity_types: string[];
  allowed_types: string[];
  allowed_count: number | null;
  count: number;
  run_id: string | null;
};

function runAsGrant<T>(grant: string, fn: () => Promise<T>): Promise<T> {
  const agentIdentity: AgentIdentity = {
    sub: "reader@swarm.test",
    iss: "https://swarm.test",
    thumbprint: `${THUMBPRINT_PREFIX}${grant}`,
    algorithm: "ES256",
    publicKey: '{"kty":"EC"}',
    tier: "software",
  };
  return runWithRequestContext(
    {
      agentIdentity,
      attributionDecision: null,
      aauthAdmission: {
        admitted: true,
        reason: "admitted",
        user_id: USER_ID,
        grant_id: `ent_test_retrieve_audit_${grant}`,
        agent_label: `retrieve audit ${grant}`,
        capabilities: GRANTS[grant] as AgentCapabilityEntry[],
      },
    },
    fn
  ) as Promise<T>;
}

describe("agent grant retrieve scope: audit mode", () => {
  let httpServer: Server;
  let baseUrl: string;
  let mcp: NeotomaServer;
  let taskId: string;
  let contactId: string;
  let hubId: string;
  let peerTaskId: string;
  let tag: string;
  let previousSetting: string | undefined;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  async function request(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
    grant?: string
  ) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body ? { "content-type": "application/json" } : {}),
        ...(grant ? { [GRANT_HEADER]: grant } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, body: json };
  }
  const get = (path: string, grant?: string) => request("GET", path, undefined, grant);
  const post = (path: string, body: Record<string, unknown>, grant?: string) =>
    request("POST", path, body, grant);

  function tool(name: string, args: Record<string, unknown>, grant?: string): Promise<ToolResult> {
    const call = () =>
      (mcp as unknown as Record<string, (a: Record<string, unknown>) => Promise<ToolResult>>)[
        name
      ].call(mcp, args);
    return grant ? runAsGrant(grant, call) : call();
  }

  /** Through `executeTool`, as the MCP transport does (adds the tool-name label). */
  function dispatched(
    name: string,
    args: Record<string, unknown>,
    grant?: string
  ): Promise<ToolResult> {
    const call = () =>
      (
        mcp as unknown as {
          executeTool: (n: string, a: unknown) => Promise<ToolResult>;
        }
      ).executeTool(name, args);
    return grant ? runAsGrant(grant, call) : call();
  }

  function resource(uri: string, grant?: string): Promise<{ contents: Array<{ text: string }> }> {
    const handlers = (
      mcp as unknown as {
        mcpServer: {
          server: {
            _requestHandlers: Map<
              string,
              (request: {
                method: string;
                params: { uri: string };
              }) => Promise<{ contents: Array<{ text: string }> }>
            >;
          };
        };
      }
    ).mcpServer.server._requestHandlers;
    const handler = handlers.get("resources/read");
    if (!handler) throw new Error("resources/read handler not registered");
    const call = () => handler({ method: "resources/read", params: { uri } });
    return grant ? runAsGrant(grant, call) : call();
  }

  async function capture(fn: () => Promise<unknown>): Promise<unknown> {
    try {
      await fn();
    } catch (error) {
      return error;
    }
    return undefined;
  }

  const parse = (result: ToolResult): Record<string, unknown> =>
    JSON.parse(result.content[0].text) as Record<string, unknown>;
  const endpoints = (rels: unknown): string[] =>
    (rels as Array<{ source_entity_id: string; target_entity_id: string }>).flatMap((r) => [
      r.source_entity_id,
      r.target_entity_id,
    ]);

  function expectRest403(res: { status: number; body: Record<string, unknown> }, type?: string) {
    expect(res.status).toBe(403);
    expect(res.body.error_code).toBe("capability_denied");
    const details = res.body.details as Record<string, unknown>;
    expect(details.op).toBe("retrieve");
    if (type) expect(details.entity_type).toBe(type);
  }

  /** Audit lines written since the last call (all other log output is ignored). */
  function auditLines(): AuditLine[] {
    const lines: AuditLine[] = [];
    for (const call of warnSpy.mock.calls) {
      for (const arg of call) {
        if (typeof arg !== "string") continue;
        const start = arg.indexOf("{");
        if (start < 0) continue;
        try {
          const parsed = JSON.parse(arg.slice(start)) as AuditLine;
          if (parsed.event === AUDIT_EVENT) lines.push(parsed);
        } catch {
          // not a JSON log line
        }
      }
    }
    return lines;
  }
  function rawAuditText(): string {
    return warnSpy.mock.calls
      .flat()
      .filter((a): a is string => typeof a === "string" && a.includes(AUDIT_EVENT))
      .join("\n");
  }
  function clearLog(): void {
    warnSpy.mockClear();
    resetRetrieveScopeAudit();
  }
  function mode(value: string | undefined): void {
    if (value === undefined) delete process.env[SETTING];
    else process.env[SETTING] = value;
    clearLog();
  }

  async function seed(entity: Record<string, unknown>): Promise<string> {
    const res = await post("/store", {
      idempotency_key: `retraudit-seed-${randomUUID()}`,
      entities: [entity],
    });
    expect(res.status).toBe(200);
    const id = (res.body.entities as Array<{ entity_id: string }>)[0].entity_id;
    createdEntityIds.push(id);
    return id;
  }

  beforeAll(async () => {
    previousSetting = process.env[SETTING];
    delete process.env[SETTING];
    httpServer = createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const address = httpServer.address();
    if (!address || typeof address === "string") throw new Error("expected TCP address");
    baseUrl = `http://127.0.0.1:${address.port}`;
    mcp = new NeotomaServer();
    (mcp as unknown as Record<string, unknown>).authenticatedUserId = USER_ID;
    tag = randomBytes(5).toString("hex");
    taskId = await seed({ entity_type: "task", title: `retraudit-task-${tag}` });
    contactId = await seed({ entity_type: "contact", name: `retraudit-contact-${tag}` });
    hubId = await seed({ entity_type: "task", title: `retraudit-hub-${tag}` });
    peerTaskId = await seed({ entity_type: "task", title: `retraudit-peer-${tag}` });
    for (const target of [peerTaskId, contactId]) {
      const res = await post("/create_relationship", {
        relationship_type: "REFERS_TO",
        source_entity_id: hubId,
        target_entity_id: target,
      });
      expect(res.status).toBe(200);
    }
  });

  afterAll(async () => {
    if (previousSetting === undefined) delete process.env[SETTING];
    else process.env[SETTING] = previousSetting;
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    for (const t of ["relationship_snapshots", "relationship_observations"]) {
      await db.from(t).delete().eq("source_entity_id", hubId);
    }
    for (const id of createdEntityIds) {
      for (const t of ["raw_fragments", "timeline_events", "entity_snapshots", "observations"]) {
        await db.from(t).delete().eq("entity_id", id);
      }
      await db.from("entities").delete().eq("id", id);
    }
  });

  beforeEach(() => {
    warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    resetRetrieveScopeAudit();
  });
  afterEach(() => {
    warnSpy.mockRestore();
    resetRetrieveScopeAudit();
    delete process.env[SETTING];
  });

  describe("a limited grant reading a forbidden type", () => {
    const G = "retrieve-task";

    it("REST by id: enforce refuses, audit allows and logs would_refuse, off allows silently", async () => {
      mode("1");
      expectRest403(await get(`/entities/${contactId}`, G), "contact");
      expect(auditLines()).toEqual([]);

      mode("audit");
      const res = await get(`/entities/${contactId}`, G);
      expect(res.status).toBe(200);
      expect(
        res.body.entity_type ?? (res.body.entity as { entity_type?: string })?.entity_type
      ).toBe("contact");
      const lines = auditLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        event: AUDIT_EVENT,
        agent_label: "retrieve audit retrieve-task",
        outcome: "would_refuse",
        entity_types: ["contact"],
        allowed_types: ["task"],
        allowed_count: 1,
      });
      expect(lines[0].operation).toEqual(expect.any(String));
      expect(lines[0].operation).not.toBe("");
      expect(lines[0].tool).toBeNull();
      expect(lines[0].count).toBe(1);
      expect(lines[0].run_id).toBeNull();

      mode(undefined);
      expect((await get(`/entities/${contactId}`, G)).status).toBe(200);
      expect(auditLines()).toEqual([]);
    });

    it("REST typed query, observations and snapshot: allowed through, one would_refuse each", async () => {
      mode("1");
      expectRest403(await post("/entities/query", { entity_type: "contact" }, G), "contact");
      expectRest403(await post("/get_entity_snapshot", { entity_id: contactId }, G), "contact");
      expectRest403(await get(`/entities/${contactId}/observations`, G), "contact");

      mode("audit");
      const typed = await post("/entities/query", { entity_type: "contact", limit: 500 }, G);
      expect(typed.status).toBe(200);
      expect(typed.body.narrowed_by_capability).toBeUndefined();
      const rows = typed.body.entities as Array<{ entity_id: string }>;
      expect(rows.some((r) => r.entity_id === contactId)).toBe(true);
      expect((await post("/get_entity_snapshot", { entity_id: contactId }, G)).status).toBe(200);
      expect((await get(`/entities/${contactId}/observations`, G)).status).toBe(200);
      const lines = auditLines();
      expect(lines.length).toBeGreaterThanOrEqual(3);
      expect(lines.every((l) => l.outcome === "would_refuse")).toBe(true);
      expect(lines.every((l) => l.entity_types.join() === "contact")).toBe(true);
    });

    it("MCP tool and resource: enforce refuses, audit allows and logs with the label", async () => {
      mode("1");
      expect(
        await capture(() => dispatched("retrieve_entity_snapshot", { entity_id: contactId }, G))
      ).toBeInstanceOf(AgentCapabilityError);
      expect(await capture(() => resource(`neotoma://entity/${contactId}`, G))).toBeInstanceOf(
        AgentCapabilityError
      );

      mode("audit");
      const snapshot = await dispatched("retrieve_entity_snapshot", { entity_id: contactId }, G);
      expect(snapshot.content[0].text).toContain(`retraudit-contact-${tag}`);
      const entity = JSON.parse(
        (await resource(`neotoma://entity/${contactId}`, G)).contents[0].text
      );
      expect(entity.entity_type).toBe("contact");
      const lines = auditLines();
      const byTool = lines.find((l) => l.tool === "retrieve_entity_snapshot");
      expect(byTool).toBeDefined();
      expect(byTool?.agent_label).toBe("retrieve audit retrieve-task");
      expect(byTool?.operation).not.toMatch(/ent_/);
      const byResource = lines.find((l) => l.operation === "resources/read");
      expect(byResource).toBeDefined();
      expect(byResource?.tool).toBeNull();
      expect(lines).toHaveLength(2);
      expect(lines.every((l) => l.outcome === "would_refuse")).toBe(true);

      mode(undefined);
      expect(
        (await dispatched("retrieve_entity_snapshot", { entity_id: contactId }, G)).content[0].text
      ).toContain(`retraudit-contact-${tag}`);
      expect(auditLines()).toEqual([]);
    });

    it("the allowed type is neither refused nor logged", async () => {
      mode("audit");
      expect((await get(`/entities/${taskId}`, G)).status).toBe(200);
      expect((await post("/entities/query", { entity_type: "task" }, G)).status).toBe(200);
      expect(auditLines()).toEqual([]);
    });
  });

  describe("an untyped read under a limited grant", () => {
    const G = "retrieve-task";
    const page = { limit: 500, include_snapshots: false };

    it("entity query: enforce narrows, audit returns the full result and logs would_narrow", async () => {
      const bearer = await post("/entities/query", page);
      expect(bearer.status).toBe(200);

      mode("1");
      const enforced = await post("/entities/query", page, G);
      expect(enforced.body.narrowed_by_capability).toBe(true);
      expect(enforced.body.total).toBeLessThan(bearer.body.total as number);
      expect(auditLines()).toEqual([]);

      mode("audit");
      const audited = await post("/entities/query", page, G);
      expect(audited.status).toBe(200);
      expect(audited.body.narrowed_by_capability).toBeUndefined();
      expect(audited.body.total).toBe(bearer.body.total);
      const rows = audited.body.entities as Array<{ entity_id: string; entity_type: string }>;
      expect(rows.some((r) => r.entity_id === contactId)).toBe(true);
      const lines = auditLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        outcome: "would_narrow",
        entity_types: ["*"],
        allowed_types: ["task"],
      });

      mode(undefined);
      const off = await post("/entities/query", page, G);
      expect(off.body.total).toBe(bearer.body.total);
      expect(auditLines()).toEqual([]);
    });

    it("observations: enforce narrows, audit does not", async () => {
      const bearer = await post("/observations/query", { limit: 500, offset: 0 });
      mode("1");
      const enforced = await post("/observations/query", { limit: 500, offset: 0 }, G);
      expect(enforced.body.narrowed_by_capability).toBe(true);
      expect(enforced.body.total).toBeLessThan(bearer.body.total as number);

      mode("audit");
      const audited = await post("/observations/query", { limit: 500, offset: 0 }, G);
      expect(audited.body.narrowed_by_capability).toBeUndefined();
      expect(audited.body.total).toBe(bearer.body.total);
      const got = await get("/observations?limit=5", G);
      expect(got.body.narrowed_by_capability).toBeUndefined();
      const lines = auditLines();
      expect(lines.length).toBeGreaterThanOrEqual(2);
      expect(lines.every((l) => l.outcome === "would_narrow")).toBe(true);
    });

    it("MCP entity type counts: enforce narrows, audit lists every type and logs", async () => {
      mode("1");
      const enforced = parse(await dispatched("get_entity_type_counts", {}, G));
      expect(enforced.narrowed_by_capability).toBe(true);
      expect(Object.keys(enforced.entities_by_type as object)).toEqual(["task"]);

      mode("audit");
      const audited = parse(await dispatched("get_entity_type_counts", {}, G));
      expect(audited.narrowed_by_capability).toBeUndefined();
      expect(Object.keys(audited.entities_by_type as object)).toContain("contact");
      const lines = auditLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ tool: "get_entity_type_counts", outcome: "would_narrow" });
    });

    it("MCP retrieve_entities and the entity collection resource do not narrow in audit", async () => {
      mode("audit");
      const listed = parse(await dispatched("retrieve_entities", { limit: 500 }, G));
      expect(listed.narrowed_by_capability).toBeUndefined();
      const collection = JSON.parse(
        (await resource("neotoma://entities?limit=500", G)).contents[0].text
      );
      expect(collection.narrowed_by_capability).toBeUndefined();
      expect(
        collection.entities.some((e: { entity_type: string }) => e.entity_type !== "task")
      ).toBe(true);
      const lines = auditLines();
      expect(lines.map((l) => l.tool ?? l.operation).sort()).toEqual([
        "resources/read",
        "retrieve_entities",
      ]);
      expect(lines.every((l) => l.outcome === "would_narrow")).toBe(true);
    });

    it("related entities and graph neighbourhood keep the other-type edges in audit", async () => {
      const relatedBody = { entity_id: hubId, max_hops: 1, include_entities: true };
      const graphBody = {
        node_id: hubId,
        node_type: "entity",
        include_relationships: true,
        include_entities: true,
        limit: 100,
      };
      mode("1");
      const enforcedRelated = await post("/retrieve_related_entities", relatedBody, G);
      expect(endpoints(enforcedRelated.body.relationships)).not.toContain(contactId);
      const enforcedGraph = await post("/retrieve_graph_neighborhood", graphBody, G);
      expect(endpoints(enforcedGraph.body.relationships)).not.toContain(contactId);

      mode("audit");
      const related = await post("/retrieve_related_entities", relatedBody, G);
      expect(related.status).toBe(200);
      expect(related.body.narrowed_by_capability).toBeUndefined();
      expect(endpoints(related.body.relationships)).toContain(contactId);
      const graph = await post("/retrieve_graph_neighborhood", graphBody, G);
      expect(graph.body.narrowed_by_capability).toBeUndefined();
      expect(endpoints(graph.body.relationships)).toContain(contactId);
      const mcpRelated = parse(await dispatched("retrieve_related_entities", relatedBody, G));
      expect(mcpRelated.narrowed_by_capability).toBeUndefined();
      expect(endpoints(mcpRelated.relationships)).toContain(contactId);
      const lines = auditLines();
      expect(lines.length).toBeGreaterThanOrEqual(3);
      expect(lines.every((l) => l.outcome === "would_narrow")).toBe(true);
    });
  });

  describe("a full-scope read under a limited grant", () => {
    const G = "retrieve-task";

    it("REST relationship list: enforce 403, audit 200 with a would_refuse line", async () => {
      mode("1");
      expectRest403(await get("/relationships", G));

      mode("audit");
      const res = await get("/relationships", G);
      expect(res.status).toBe(200);
      expect(res.body.error_code).not.toBe("capability_denied");
      const lines = auditLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        outcome: "would_refuse",
        entity_types: ["*"],
        allowed_types: ["task"],
      });
      expect(lines[0].operation).not.toMatch(/\/relationships\/|ent_/);

      mode(undefined);
      expect((await get("/relationships", G)).status).toBe(200);
      expect(auditLines()).toEqual([]);
    });

    it("an unclassified route is labelled without its raw path", async () => {
      mode("1");
      expectRest403(await get(`/no_such_read_route/${contactId}`, G));
      mode("audit");
      const res = await get(`/no_such_read_route/${contactId}`, G);
      expect(res.body.error_code).not.toBe("capability_denied");
      const lines = auditLines();
      expect(lines).toHaveLength(1);
      expect(lines[0].operation).toBe("unclassified_route");
      expect(lines[0].tool).toBeNull();
      expect(rawAuditText()).not.toContain(contactId);
    });

    it("MCP tool, resource and the as-of read: enforce refuses, audit allows and logs", async () => {
      const asOf = { entity_id: hubId, at: new Date().toISOString() };
      mode("1");
      expect(
        await capture(() => dispatched("list_relationships", { entity_id: hubId }, G))
      ).toBeInstanceOf(AgentCapabilityError);
      expect(await capture(() => resource("neotoma://sources", G))).toBeInstanceOf(
        AgentCapabilityError
      );
      expectRest403(await post("/retrieve_related_entities", asOf, G));

      mode("audit");
      await dispatched("list_relationships", { entity_id: hubId }, G);
      await resource("neotoma://sources", G);
      const related = await post("/retrieve_related_entities", asOf, G);
      expect(related.body.error_code).not.toBe("capability_denied");
      const lines = auditLines();
      expect(lines.length).toBeGreaterThanOrEqual(3);
      expect(lines.every((l) => l.outcome === "would_refuse")).toBe(true);
      expect(lines.every((l) => l.entity_types.join() === "*")).toBe(true);
    });
  });

  describe("a grant with no retrieve entry", () => {
    const G = "no-retrieve";

    it("enforce refuses every read, audit allows and logs would_refuse, off is silent", async () => {
      mode("1");
      expectRest403(await get(`/entities/${taskId}`, G));
      expectRest403(await post("/entities/query", {}, G));

      mode("audit");
      expect((await get(`/entities/${taskId}`, G)).status).toBe(200);
      const query = await post("/entities/query", { limit: 5 }, G);
      expect(query.status).toBe(200);
      expect((query.body.entities as unknown[]).length).toBeGreaterThan(0);
      const lines = auditLines();
      expect(lines.length).toBeGreaterThanOrEqual(2);
      for (const line of lines) {
        expect(line.outcome).toBe("would_refuse");
        expect(line.allowed_types).toEqual([]);
        expect(line.allowed_count).toBe(0);
      }

      mode(undefined);
      expect((await get(`/entities/${taskId}`, G)).status).toBe(200);
      expect(auditLines()).toEqual([]);
    });
  });

  describe("resources the scope classes as exempt from a per-type check", () => {
    const URIS = [
      "neotoma://entity_types",
      "ui://neotoma/timeline_widget",
      "ui://neotoma/turn-summary",
    ];

    for (const grant of ["no-retrieve", "retrieve-empty"]) {
      it(`grant "${grant}": enforce refuses, audit allows and logs one would_refuse, off is silent`, async () => {
        for (const uri of URIS) {
          mode("1");
          expect(await capture(() => resource(uri, grant)), uri).toBeInstanceOf(
            AgentCapabilityError
          );
          expect(auditLines(), uri).toEqual([]);

          mode("audit");
          const read = await resource(uri, grant);
          expect(read.contents.length, uri).toBeGreaterThan(0);
          const lines = auditLines();
          expect(lines, uri).toHaveLength(1);
          expect(lines[0]).toMatchObject({
            outcome: "would_refuse",
            operation: "resources/read",
            entity_types: ["*"],
            count: 1,
          });

          mode(undefined);
          expect((await resource(uri, grant)).contents.length, uri).toBeGreaterThan(0);
          expect(auditLines(), uri).toEqual([]);
        }
      });
    }

    it("a grant with a retrieve entry is neither refused nor logged for them", async () => {
      for (const grant of ["retrieve-task", "retrieve-star"]) {
        for (const value of ["1", "audit"]) {
          mode(value);
          for (const uri of URIS) {
            expect(
              (await resource(uri, grant)).contents.length,
              `${grant} ${value} ${uri}`
            ).toBeGreaterThan(0);
          }
          expect(auditLines(), `${grant} ${value}`).toEqual([]);
        }
      }
    });
  });

  describe("audit never fails a read", () => {
    const G = "retrieve-task";
    let consoleError: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    });
    afterEach(() => {
      consoleError.mockRestore();
    });

    it("a log sink that throws on the audit line neither throws from the decision nor fails a REST read", async () => {
      const limitedCtx: AgentCapabilityContext = {
        admitted: true,
        agentLabel: "sink-agent",
        capabilities: [{ op: "retrieve", entity_types: ["task"] }],
        tier: "software",
      };
      mode("audit");
      warnSpy.mockImplementation((...args: unknown[]) => {
        if (args.some((a) => typeof a === "string" && a.includes(AUDIT_EVENT))) {
          throw new Error("sink unavailable");
        }
      });
      expect(() => enforceAgentRetrieveScope(limitedCtx, ["contact"])).not.toThrow();
      expect(enforceAgentRetrieveScope(limitedCtx, ["contact"])).toBeNull();
      const read = await get(`/entities/${contactId}`, G);
      expect(read.status).toBe(200);
      expect(consoleError).toHaveBeenCalled();
      // The line the sink refused was attempted, so the failure path really ran.
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes(AUDIT_EVENT))).toBe(true);
    });

    it("a failed lookup in audit mode drops the line and the read proceeds; enforce still throws", async () => {
      let fromSpyArmed = true;
      const realFrom = db.from.bind(db);
      const failing = {
        select: () => ({
          in: () => ({
            eq: async () => ({ data: null, error: new Error("lookup failed") }),
          }),
        }),
      };
      const fromSpy = vi.spyOn(db, "from").mockImplementation(((table: string) =>
        table === "entities" && fromSpyArmed
          ? ({
              select: (columns: string, ...rest: unknown[]) =>
                columns === "id, entity_type, merged_to_entity_id"
                  ? failing.select()
                  : (realFrom(table) as any).select(columns, ...rest),
            } as any)
          : realFrom(table)) as typeof db.from);
      try {
        mode("1");
        const enforced = await get(`/entities/${contactId}`, G);
        expect(enforced.status).not.toBe(200);
        expect(enforced.status).not.toBe(403);

        mode("audit");
        const audited = await get(`/entities/${contactId}`, G);
        expect(audited.status).toBe(200);
        expect(auditLines()).toEqual([]);
        const mcp1 = await capture(() => resource(`neotoma://entity/${contactId}`, G));
        expect(mcp1).toBeUndefined();
        expect(auditLines()).toEqual([]);
      } finally {
        fromSpyArmed = false;
        fromSpy.mockRestore();
      }
    });

    it("a neighbourhood read that returns no edges or sources logs nothing in audit", async () => {
      mode("audit");
      const bare = await post(
        "/retrieve_graph_neighborhood",
        {
          node_id: hubId,
          node_type: "entity",
          include_relationships: false,
          include_sources: false,
          include_observations: false,
          include_entities: false,
        },
        G
      );
      expect(bare.status).toBe(200);
      expect(auditLines()).toEqual([]);

      const withEdges = await post(
        "/retrieve_graph_neighborhood",
        {
          node_id: hubId,
          node_type: "entity",
          include_relationships: true,
          include_sources: false,
        },
        G
      );
      expect(withEdges.status).toBe(200);
      expect(auditLines().map((l) => l.outcome)).toEqual(["would_narrow"]);
    });
  });

  describe("a grant that covers every type", () => {
    it("is neither refused nor logged in audit mode", async () => {
      mode("audit");
      expect((await get(`/entities/${contactId}`, "retrieve-star")).status).toBe(200);
      expect((await get("/relationships", "retrieve-star")).status).toBe(200);
      expect((await post("/entities/query", { limit: 5 }, "retrieve-star")).status).toBe(200);
      expect(auditLines()).toEqual([]);
    });
  });

  describe("what a log line holds", () => {
    it("names the role, the REST operation or the MCP tool, and a null run id", async () => {
      mode("audit");
      const G = "retrieve-task";
      await get(`/entities/${contactId}`, G);
      await dispatched("retrieve_entity_snapshot", { entity_id: contactId }, G);
      const [rest, mcpLine] = auditLines();
      expect(rest.agent_label).toBe("retrieve audit retrieve-task");
      expect(rest.operation).toEqual(expect.any(String));
      expect(rest.tool).toBeNull();
      expect(mcpLine.agent_label).toBe("retrieve audit retrieve-task");
      expect(mcpLine.tool).toBe("retrieve_entity_snapshot");
      expect(rest.run_id).toBeNull();
      expect(mcpLine.run_id).toBeNull();
      expect(rawAuditText()).not.toContain(contactId);
    });

    it("never carries entity ids, field values, query text or credentials", async () => {
      const secretQuery = `retraudit-secret-query-${tag}`;
      mode("audit");
      const G = "retrieve-task";
      await get(`/entities/${contactId}`, G);
      await get(`/entities/${contactId}/observations`, G);
      await post("/entities/query", { search: secretQuery, limit: 5 }, G);
      await post("/entities/query", { entity_type: "contact", search: secretQuery }, G);
      await post("/retrieve_related_entities", { entity_id: hubId, max_hops: 1 }, G);
      await get("/relationships", G);
      await get(`/no_such_read_route/${taskId}`, G);
      await resource(`neotoma://entity/${contactId}`, G);
      await dispatched("retrieve_entity_snapshot", { entity_id: contactId }, G);

      const lines = auditLines();
      expect(lines.length).toBeGreaterThan(5);
      const text = rawAuditText();
      for (const forbidden of [
        contactId,
        taskId,
        hubId,
        peerTaskId,
        `retraudit-contact-${tag}`,
        `retraudit-task-${tag}`,
        secretQuery,
        tag,
        "bearer",
        "authorization",
        THUMBPRINT_PREFIX,
        "x-test-retrieve",
      ]) {
        expect(text.toLowerCase()).not.toContain(forbidden.toLowerCase());
      }
      for (const line of lines) {
        expect(Object.keys(line).sort()).toEqual(
          [
            "agent_label",
            "allowed_count",
            "allowed_types",
            "count",
            "entity_types",
            "event",
            "operation",
            "outcome",
            "run_id",
            "tool",
          ].sort()
        );
      }
    });
  });

  describe("callers without an admitted grant", () => {
    it("plain (unsigned) callers produce no log line in audit mode", async () => {
      mode("audit");
      expect((await get(`/entities/${contactId}`)).status).toBe(200);
      expect((await post("/entities/query", { limit: 5 })).status).toBe(200);
      expect((await get("/relationships")).status).toBe(200);
      parse(await dispatched("get_entity_type_counts", {}));
      await dispatched("retrieve_entity_snapshot", { entity_id: contactId });
      await resource(`neotoma://entity/${contactId}`);
      expect(auditLines()).toEqual([]);
      expect(getRetrieveScopeAuditCounters()).toEqual([]);
    });

    it("a signed request that matches no grant is not audited", async () => {
      mode(undefined);
      const offStatuses = [
        (await get(`/entities/${contactId}`, "no-such-grant")).status,
        (await post("/entities/query", { limit: 5 }, "no-such-grant")).status,
      ];
      mode("audit");
      const auditStatuses = [
        (await get(`/entities/${contactId}`, "no-such-grant")).status,
        (await post("/entities/query", { limit: 5 }, "no-such-grant")).status,
      ];
      expect(auditStatuses).toEqual(offStatuses);
      expect(auditLines()).toEqual([]);
    });
  });

  describe("the setting values", () => {
    it("only the exact values 1 and audit turn anything on", () => {
      const read = (value: string | undefined) => {
        if (value === undefined) delete process.env[SETTING];
        else process.env[SETTING] = value;
        return getAgentRetrieveMode();
      };
      expect(read("1")).toBe("enforce");
      expect(read("audit")).toBe("audit");
      for (const value of [
        undefined,
        "",
        "0",
        "true",
        "yes",
        "on",
        "enforce",
        "AUDIT",
        "Audit",
        " audit",
        "audit ",
        "11",
      ]) {
        expect(read(value), String(value)).toBe("off");
      }
      process.env[SETTING] = "audit";
      expect(isAgentRetrieveEnforcementEnabled()).toBe(false);
      process.env[SETTING] = "1";
      expect(isAgentRetrieveEnforcementEnabled()).toBe(true);
    });

    it("any other value reads and logs exactly like off", async () => {
      for (const value of ["true", "yes", "0", "", "AUDIT", "enforce"]) {
        mode(value);
        const res = await get(`/entities/${contactId}`, "retrieve-task");
        expect(res.status, value).toBe(200);
        const list = await post("/entities/query", { limit: 5 }, "retrieve-task");
        expect(list.body.narrowed_by_capability, value).toBeUndefined();
        expect((await get("/relationships", "retrieve-task")).status, value).toBe(200);
        expect(auditLines(), value).toEqual([]);
        expect(getRetrieveScopeAuditCounters(), value).toEqual([]);
      }
    });
  });

  describe("enforceAgentRetrieveScope (shared helper)", () => {
    const ctx = (capabilities: AgentCapabilityEntry[]): AgentCapabilityContext => ({
      admitted: true,
      agentLabel: "helper-agent",
      capabilities,
      tier: "software",
    });
    const limited = ctx([{ op: "retrieve", entity_types: ["task"] }]);

    it("audit computes the decision, never throws and always returns null", () => {
      mode("1");
      expect(() => enforceAgentRetrieveScope(limited, ["contact"])).toThrow(AgentCapabilityError);
      expect(enforceAgentRetrieveScope(limited, [])).toEqual({ kind: "types", types: ["task"] });

      mode("audit");
      expect(enforceAgentRetrieveScope(limited, ["contact"])).toBeNull();
      expect(enforceAgentRetrieveScope(limited, [])).toBeNull();
      expect(enforceAgentRetrieveScope(limited, [], { narrows: true })).toBeNull();
      expect(
        enforceAgentRetrieveScope(limited, [], {
          requireAll: { entityType: "*", hint: () => "x" },
        })
      ).toBeNull();
      expect(enforceAgentRetrieveScope(ctx([]), ["task"])).toBeNull();
      expect(auditLines().map((l) => [l.outcome, l.entity_types.join()])).toEqual([
        ["would_refuse", "contact"],
        ["would_narrow", "*"],
        ["would_refuse", "*"],
        ["would_refuse", "task"],
      ]);
    });

    it("audit logs nothing for a request without an admitted grant", () => {
      mode("audit");
      expect(enforceAgentRetrieveScope(null, ["contact"])).toBeNull();
      expect(enforceAgentRetrieveScope({ ...limited, admitted: false }, ["contact"])).toBeNull();
      expect(auditLines()).toEqual([]);
    });
  });
});
