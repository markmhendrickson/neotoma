/**
 * Relationship, timeline and recent-change lists under the agent-grant retrieve
 * scope (`NEOTOMA_ENFORCE_AGENT_RETRIEVE`). A type-limited grant used to be
 * refused on these reads; they now narrow to the grant's types inside the query,
 * so `total` and paging describe the narrowed rows:
 *
 *   - a relationship qualifies only when BOTH endpoints have an allowed type;
 *   - a timeline event only when its entity has an allowed type;
 *   - a recent-change row only when its entity (or both edge endpoints) has one.
 *
 * Anything that cannot be resolved is excluded: an endpoint whose entity row is
 * gone, an event with no entity, an id merged away into an entity of another
 * type. Each read is exercised through REST and through MCP (tools and
 * resources), in enforce, audit and off mode, for a one-type grant, a `*` grant,
 * a grant with no `retrieve` entry and an unsigned caller.
 *
 * Agent admission is injected the way agent_retrieve_capability_audit.test.ts
 * does it: the AAuth verifier and the grant lookup are mocked.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { NextFunction, Request, Response } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const GRANT_HEADER = "x-test-retrieve-lists-grant";
const THUMBPRINT_PREFIX = "tp-retrieve-lists-";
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
        grant_id: `ent_test_retrieve_lists_${key}`,
        agent_label: `retrieve lists ${key}`,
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
  type AgentCapabilityEntry,
} from "../../src/services/agent_capabilities.js";
import type { AgentIdentity } from "../../src/crypto/agent_identity.js";
import {
  MAX_ATTACHMENT_RESOLUTION_DEPTH,
  resolveAttachmentTarget,
} from "../../src/services/attachment_resolution.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { runWithRequestContext } from "../../src/services/request_context.js";
import {
  getRetrieveScopeAuditCounters,
  resetRetrieveScopeAudit,
} from "../../src/services/retrieve_scope_audit.js";
import { logger } from "../../src/utils/logger.js";

const USER_ID = LOCAL_DEV_USER_ID;
const G = "retrieve-task";

type ToolResult = { content: Array<{ text: string }> };
type Body = Record<string, unknown>;
type Row = Record<string, string>;
type AuditLine = {
  event: string;
  operation: string | null;
  tool: string | null;
  outcome: "would_refuse" | "would_narrow";
  allowed_types: string[];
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
        grant_id: `ent_test_retrieve_lists_${grant}`,
        agent_label: `retrieve lists ${grant}`,
        capabilities: GRANTS[grant] as AgentCapabilityEntry[],
      },
    },
    fn
  ) as Promise<T>;
}

describe("agent grant retrieve scope: relationship, timeline and recent-change lists", () => {
  let httpServer: Server;
  let baseUrl: string;
  let mcp: NeotomaServer;
  let previousSetting: string | undefined;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  const createdEntityIds: string[] = [];
  const eventIds: string[] = [];
  let sourceId: string;
  let tag: string;
  let eventType: string;
  // Allowed (task) entities and the ones that must never surface.
  let t1: string;
  let t2: string;
  let hub: string;
  let contact: string;
  let ghost: string; // a task whose entity row is deleted: an unresolvable endpoint
  let mergedToContact: string; // task merged into a contact: the chain has a disallowed type
  let mergedToTask: string; // task merged into a task: the chain is allowed
  const ev: Record<string, string> = {};
  const key = (source: string, target: string) => `REFERS_TO:${source}:${target}`;

  async function request(method: "GET" | "POST", path: string, body?: Body, grant?: string) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body ? { "content-type": "application/json" } : {}),
        ...(grant ? { [GRANT_HEADER]: grant } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Body = {};
    try {
      json = JSON.parse(text) as Body;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, body: json };
  }
  const get = (path: string, grant?: string) => request("GET", path, undefined, grant);
  const post = (path: string, body: Body, grant?: string) => request("POST", path, body, grant);

  /** Through `executeTool`, as the MCP transport does (adds the tool-name label). */
  function dispatched(name: string, args: Body, grant?: string): Promise<ToolResult> {
    const call = () =>
      (
        mcp as unknown as { executeTool: (n: string, a: unknown) => Promise<ToolResult> }
      ).executeTool(name, args);
    return grant ? runAsGrant(grant, call) : call();
  }
  const tool = async (name: string, args: Body, grant?: string): Promise<Body> =>
    JSON.parse((await dispatched(name, args, grant)).content[0].text) as Body;

  async function resource(uri: string, grant?: string): Promise<Body> {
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
    const result = await (grant ? runAsGrant(grant, call) : call());
    return JSON.parse(result.contents[0].text) as Body;
  }

  async function capture(fn: () => Promise<unknown>): Promise<unknown> {
    try {
      await fn();
    } catch (error) {
      return error;
    }
    return undefined;
  }

  function expectRest403(res: { status: number; body: Body }) {
    expect(res.status).toBe(403);
    expect(res.body.error_code).toBe("capability_denied");
    expect((res.body.details as Body).op).toBe("retrieve");
  }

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
  function mode(value: string | undefined): void {
    if (value === undefined) delete process.env[SETTING];
    else process.env[SETTING] = value;
    warnSpy.mockClear();
    resetRetrieveScopeAudit();
  }

  const keysOf = (rows: unknown): string[] => (rows as Row[]).map((r) => r.relationship_key).sort();
  const sorted = (values: string[]): string[] => [...values].sort();

  async function seed(entity: Body): Promise<string> {
    const res = await post("/store", {
      idempotency_key: `retrlists-seed-${randomUUID()}`,
      entities: [entity],
    });
    expect(res.status).toBe(200);
    const id = (res.body.entities as Array<{ entity_id: string }>)[0].entity_id;
    createdEntityIds.push(id);
    return id;
  }
  async function relate(source: string, target: string): Promise<void> {
    const res = await post("/create_relationship", {
      relationship_type: "REFERS_TO",
      source_entity_id: source,
      target_entity_id: target,
    });
    expect(res.status).toBe(200);
  }

  // Edges: from the hub to a task, an unresolvable task, a contact, an id merged into
  // a contact and an id merged into a task; and into the hub from a task and a contact.
  // Allowed under a task-only grant: hub>t2, hub>mergedToTask, t1>hub.
  const allowedFromHub = () => sorted([key(hub, t2), key(hub, mergedToTask)]);
  const allowedAll = () => sorted([...allowedFromHub(), key(t1, hub)]);
  const forbiddenKeys = () => [
    key(hub, contact),
    key(hub, ghost),
    key(hub, mergedToContact),
    key(contact, hub),
  ];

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
    eventType = `retrlists_${tag}`;

    t1 = await seed({ entity_type: "task", title: `retrlists-t1-${tag}` });
    t2 = await seed({ entity_type: "task", title: `retrlists-t2-${tag}` });
    hub = await seed({ entity_type: "task", title: `retrlists-hub-${tag}` });
    contact = await seed({ entity_type: "contact", name: `retrlists-contact-${tag}` });
    ghost = await seed({ entity_type: "task", title: `retrlists-ghost-${tag}` });
    mergedToContact = await seed({ entity_type: "task", title: `retrlists-mc-${tag}` });
    mergedToTask = await seed({ entity_type: "task", title: `retrlists-mt-${tag}` });

    for (const target of [t2, contact, ghost, mergedToContact, mergedToTask]) {
      await relate(hub, target);
    }
    await relate(t1, hub);
    await relate(contact, hub);

    const now = new Date().toISOString();
    sourceId = randomUUID();
    expect(
      (
        await db.from("sources").insert({
          id: sourceId,
          user_id: USER_ID,
          content_hash: `retrlists-${sourceId}`,
          mime_type: "text/plain",
          storage_url: "internal://test/lists-source",
          file_size: 0,
        })
      ).error
    ).toBeNull();
    const eventEntities: Record<string, string | null> = {
      t1,
      t2,
      contact,
      ghost,
      none: null,
      mergedToContact,
      mergedToTask,
    };
    for (const [name, entityId] of Object.entries(eventEntities)) {
      ev[name] = randomUUID();
      eventIds.push(ev[name]);
      expect(
        (
          await db.from("timeline_events").insert({
            id: ev[name],
            entity_id: entityId,
            source_id: sourceId,
            event_type: eventType,
            event_timestamp: now,
            created_at: now,
            user_id: USER_ID,
          })
        ).error
      ).toBeNull();
    }

    // An id merged away into an entity of another type, and one merged into the same type.
    expect(
      (
        await db
          .from("entities")
          .update({ merged_to_entity_id: contact })
          .eq("id", mergedToContact)
          .eq("user_id", USER_ID)
      ).error
    ).toBeNull();
    expect(
      (
        await db
          .from("entities")
          .update({ merged_to_entity_id: t2 })
          .eq("id", mergedToTask)
          .eq("user_id", USER_ID)
      ).error
    ).toBeNull();
    // An endpoint whose entity row no longer exists.
    expect((await db.from("entities").delete().eq("id", ghost)).error).toBeNull();
  });

  afterAll(async () => {
    if (previousSetting === undefined) delete process.env[SETTING];
    else process.env[SETTING] = previousSetting;
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    for (const t of ["relationship_snapshots", "relationship_observations"]) {
      await db.from(t).delete().eq("source_entity_id", hub);
      await db.from(t).delete().eq("target_entity_id", hub);
    }
    await db.from("timeline_events").delete().in("id", eventIds);
    await db.from("sources").delete().eq("id", sourceId);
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

  describe("relationship lists", () => {
    const fromHub = () => `/relationships?source_entity_id=${hub}&limit=100`;

    it("enforce: GET /relationships keeps only edges with both endpoints allowed", async () => {
      const bearer = await get(fromHub());
      expect(keysOf(bearer.body.relationships)).toEqual(
        sorted([...allowedFromHub(), key(hub, contact), key(hub, ghost), key(hub, mergedToContact)])
      );
      mode("1");
      const res = await get(fromHub(), G);
      expect(res.status).toBe(200);
      expect(keysOf(res.body.relationships)).toEqual(allowedFromHub());
      expect(res.body.total).toBe(2);
      expect(res.body.narrowed_by_capability).toBe(true);
      expect(auditLines()).toEqual([]);
    });

    it("enforce: total and paging describe the narrowed set", async () => {
      mode("1");
      const first = await get(`/relationships?source_entity_id=${hub}&limit=1&offset=0`, G);
      const second = await get(`/relationships?source_entity_id=${hub}&limit=1&offset=1`, G);
      const third = await get(`/relationships?source_entity_id=${hub}&limit=1&offset=2`, G);
      expect(first.body.total).toBe(2);
      expect(second.body.total).toBe(2);
      expect((first.body.relationships as unknown[]).length).toBe(1);
      expect((second.body.relationships as unknown[]).length).toBe(1);
      expect((third.body.relationships as unknown[]).length).toBe(0);
      expect(
        sorted([...keysOf(first.body.relationships), ...keysOf(second.body.relationships)])
      ).toEqual(allowedFromHub());
    });

    it("enforce: POST /list_relationships narrows live and as-of reads, REST and MCP agree", async () => {
      mode("1");
      const live = await post("/list_relationships", { entity_id: hub, limit: 100 }, G);
      expect(keysOf(live.body.relationships)).toEqual(allowedAll());
      expect(live.body.total_count).toBe(3);
      expect(live.body.total).toBe(3);
      expect(live.body.narrowed_by_capability).toBe(true);

      const pageOne = await post("/list_relationships", { entity_id: hub, limit: 2 }, G);
      const pageTwo = await post("/list_relationships", { entity_id: hub, limit: 2, offset: 2 }, G);
      expect(pageOne.body.total_count).toBe(3);
      expect((pageOne.body.relationships as unknown[]).length).toBe(2);
      expect((pageTwo.body.relationships as unknown[]).length).toBe(1);

      const at = new Date(Date.now() + 60_000).toISOString();
      const asOf = await post("/list_relationships", { entity_id: hub, at, limit: 100 }, G);
      expect(asOf.status).toBe(200);
      expect(keysOf(asOf.body.relationships)).toEqual(allowedAll());
      expect(asOf.body.total_count).toBe(3);
      expect(asOf.body.narrowed_by_capability).toBe(true);

      const viaMcp = await tool("list_relationships", { entity_id: hub, limit: 100 }, G);
      expect(keysOf(viaMcp.relationships)).toEqual(allowedAll());
      expect(viaMcp.total).toBe(3);
      expect(viaMcp.narrowed_by_capability).toBe(true);
      const mcpAsOf = await tool("list_relationships", { entity_id: hub, at, limit: 100 }, G);
      expect(keysOf(mcpAsOf.relationships)).toEqual(allowedAll());
      expect(mcpAsOf.narrowed_by_capability).toBe(true);
      const mcpSource = await tool("list_relationships", { source_entity_id: hub }, G);
      expect(keysOf(mcpSource.relationships)).toEqual(allowedFromHub());
      expect(mcpSource.total).toBe(2);
      const mcpPage = await tool("list_relationships", { entity_id: hub, limit: 2, offset: 2 }, G);
      expect(mcpPage.total).toBe(3);
      expect((mcpPage.relationships as unknown[]).length).toBe(1);
    });

    it("enforce: GET /entities/:id/relationships narrows both directions", async () => {
      mode("1");
      const res = await get(`/entities/${hub}/relationships`, G);
      expect(res.status).toBe(200);
      expect(keysOf(res.body.outgoing)).toEqual(allowedFromHub());
      expect(keysOf(res.body.incoming)).toEqual([key(t1, hub)]);
      expect(keysOf(res.body.relationships)).toEqual(allowedAll());
      expect(res.body.narrowed_by_capability).toBe(true);
      // The root entity is checked as a named entity is.
      const root = await get(`/entities/${contact}/relationships`, G);
      expectRest403(root);
    });

    it("enforce: relationship resources narrow, and the entity resource checks its root", async () => {
      mode("1");
      const entity = await resource(`neotoma://entity/${hub}/relationships`, G);
      expect(
        sorted((entity.outbound_relationships as Row[]).map((r) => r.relationship_key))
      ).toEqual(allowedFromHub());
      expect(entity.total_outbound).toBe(2);
      expect(entity.total_inbound).toBe(1);
      expect(entity.narrowed_by_capability).toBe(true);
      expect(
        await capture(() => resource(`neotoma://entity/${contact}/relationships`, G))
      ).toBeInstanceOf(AgentCapabilityError);

      const bearerAll = await resource("neotoma://relationships/REFERS_TO");
      const typed = await resource("neotoma://relationships/REFERS_TO", G);
      const all = await resource("neotoma://relationships", G);
      for (const result of [typed, all]) {
        expect(result.narrowed_by_capability).toBe(true);
        const rows = (result.relationships as Row[]).map((r) => r.relationship_key);
        for (const forbidden of forbiddenKeys()) expect(rows).not.toContain(forbidden);
        for (const allowed of allowedAll()) expect(rows).toContain(allowed);
      }
      expect(typed.total as number).toBeLessThan(bearerAll.total as number);
      expect(bearerAll.narrowed_by_capability).toBeUndefined();
    });

    it("a grant with no retrieve entry is refused before the entity lookup: unknown id too, in enforce and audit", async () => {
      const unknown = () => `/entities/ent_${randomUUID().replace(/-/g, "")}/relationships`;
      mode("1");
      expectRest403(await get(unknown(), "no-retrieve"));
      expectRest403(await get(`/entities/${hub}/relationships`, "no-retrieve"));
      // Other callers: an unknown id is simply not found.
      expect((await get(unknown(), G)).status).toBe(404);
      expect((await get(unknown(), "retrieve-star")).status).toBe(404);
      expect((await get(unknown())).status).toBe(404);

      mode("audit");
      expect((await get(unknown(), "no-retrieve")).status).toBe(404);
      expect(auditLines().map((l) => [l.operation, l.outcome])).toEqual([
        ["getEntityRelationships", "would_refuse"],
      ]);
      // A known entity logs exactly one line, not one for the binding and one for the entity.
      mode("audit");
      expect((await get(`/entities/${hub}/relationships`, "no-retrieve")).status).toBe(200);
      expect(auditLines().map((l) => l.outcome)).toEqual(["would_refuse"]);
      mode("audit");
      expect((await get(unknown(), G)).status).toBe(404);
      expect((await get(unknown(), "retrieve-star")).status).toBe(404);
      expect(auditLines()).toEqual([]);

      // The MCP resource agrees: refused in enforce, one would_refuse in audit.
      const unknownResource = `neotoma://entity/ent_${randomUUID().replace(/-/g, "")}/relationships`;
      mode("1");
      expect(await capture(() => resource(unknownResource, "no-retrieve"))).toBeInstanceOf(
        AgentCapabilityError
      );
      mode("audit");
      await resource(unknownResource, "no-retrieve");
      expect(auditLines().map((l) => [l.operation, l.outcome])).toEqual([
        ["resources/read", "would_refuse"],
      ]);
    });

    it("a * grant and an unsigned caller see every edge, unflagged", async () => {
      mode("1");
      for (const grant of ["retrieve-star", undefined]) {
        const res = await get(fromHub(), grant);
        expect(res.status).toBe(200);
        expect(res.body.total).toBe(5);
        expect(res.body.narrowed_by_capability).toBeUndefined();
        const list = await post("/list_relationships", { entity_id: hub, limit: 100 }, grant);
        expect(list.body.total_count).toBe(7);
        expect(list.body.narrowed_by_capability).toBeUndefined();
        const rel = await get(`/entities/${hub}/relationships`, grant);
        expect(keysOf(rel.body.relationships)).toEqual(
          sorted([...allowedAll(), ...forbiddenKeys()])
        );
        const viaMcp = await tool("list_relationships", { entity_id: hub, limit: 100 }, grant);
        expect(viaMcp.total).toBe(7);
        expect(viaMcp.narrowed_by_capability).toBeUndefined();
      }
      expect(auditLines()).toEqual([]);
    });

    it("a grant with no retrieve entry is refused on every relationship read", async () => {
      mode("1");
      const g = "no-retrieve";
      expectRest403(await get(fromHub(), g));
      expectRest403(await post("/list_relationships", { entity_id: hub }, g));
      expectRest403(await get(`/entities/${hub}/relationships`, g));
      expect(
        await capture(() => dispatched("list_relationships", { entity_id: hub }, g))
      ).toBeInstanceOf(AgentCapabilityError);
      expect(
        await capture(() => resource(`neotoma://entity/${hub}/relationships`, g))
      ).toBeInstanceOf(AgentCapabilityError);
      expect(await capture(() => resource("neotoma://relationships", g))).toBeInstanceOf(
        AgentCapabilityError
      );
    });

    it("audit: nothing is narrowed or refused, one would_narrow line per read, no ids", async () => {
      mode("audit");
      const rest = await get(fromHub(), G);
      expect(rest.body.total).toBe(5);
      expect(rest.body.narrowed_by_capability).toBeUndefined();
      const list = await post("/list_relationships", { entity_id: hub, limit: 100 }, G);
      expect(list.body.total_count).toBe(7);
      expect(list.body.narrowed_by_capability).toBeUndefined();
      const entityRels = await get(`/entities/${hub}/relationships`, G);
      expect(entityRels.body.narrowed_by_capability).toBeUndefined();
      expect(keysOf(entityRels.body.relationships)).toContain(key(hub, contact));
      const viaMcp = await tool("list_relationships", { entity_id: hub, limit: 100 }, G);
      expect(viaMcp.total).toBe(7);
      expect(viaMcp.narrowed_by_capability).toBeUndefined();
      const res = await resource(`neotoma://entity/${hub}/relationships`, G);
      expect(res.narrowed_by_capability).toBeUndefined();
      expect(res.total_outbound).toBe(5);
      const collection = await resource("neotoma://relationships/REFERS_TO", G);
      expect(collection.narrowed_by_capability).toBeUndefined();

      const lines = auditLines();
      expect(lines.every((l) => l.outcome === "would_narrow")).toBe(true);
      expect(lines.every((l) => l.allowed_types.join() === "task")).toBe(true);
      const labels = lines.map((l) => l.tool ?? l.operation).sort();
      expect(labels).toEqual(
        [
          "listRelationships",
          "listRelationshipsForEntity",
          "getEntityRelationships",
          "list_relationships",
          // Two resource reads share one line: repeats inside the window are folded.
          "resources/read",
        ].sort()
      );
      const text = rawAuditText();
      for (const id of [hub, t1, t2, contact, ghost, mergedToContact, mergedToTask, tag]) {
        expect(text).not.toContain(id);
      }
    });

    it("audit: a grant with no retrieve entry is logged as would_refuse and the read runs", async () => {
      mode("audit");
      const res = await get(fromHub(), "no-retrieve");
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(5);
      expect(auditLines().map((l) => l.outcome)).toEqual(["would_refuse"]);
    });

    it("off: nothing is narrowed, refused or logged", async () => {
      mode(undefined);
      const res = await get(fromHub(), G);
      expect(res.body.total).toBe(5);
      expect(res.body.narrowed_by_capability).toBeUndefined();
      expect((await tool("list_relationships", { entity_id: hub }, G)).total).toBe(7);
      expect(auditLines()).toEqual([]);
    });
  });

  describe("timeline", () => {
    const list = (limit = 100, offset = 0) =>
      `/timeline?event_type=${eventType}&limit=${limit}&offset=${offset}`;
    const idsOf = (events: unknown): string[] => (events as Row[]).map((e) => e.id).sort();
    const allowedEvents = () => sorted([ev.t1, ev.t2, ev.mergedToTask]);
    const everyEvent = () => sorted(Object.values(ev));

    it("enforce: GET /timeline keeps only events whose entity has an allowed type", async () => {
      expect(idsOf((await get(list())).body.events)).toEqual(everyEvent());
      mode("1");
      const res = await get(list(), G);
      expect(res.status).toBe(200);
      expect(idsOf(res.body.events)).toEqual(allowedEvents());
      expect(res.body.total).toBe(3);
      expect(res.body.narrowed_by_capability).toBe(true);
      // No event with an unresolvable entity, no entity, or a merge chain into a contact.
      for (const dropped of [ev.contact, ev.ghost, ev.none, ev.mergedToContact]) {
        expect(idsOf(res.body.events)).not.toContain(dropped);
      }
      expect(auditLines()).toEqual([]);
    });

    it("enforce: total and paging describe the narrowed set, on REST and MCP", async () => {
      mode("1");
      const one = await get(list(2, 0), G);
      const two = await get(list(2, 2), G);
      expect(one.body.total).toBe(3);
      expect(two.body.total).toBe(3);
      expect((one.body.events as unknown[]).length).toBe(2);
      expect((two.body.events as unknown[]).length).toBe(1);
      expect(sorted([...idsOf(one.body.events), ...idsOf(two.body.events)])).toEqual(
        allowedEvents()
      );

      const mcp1 = await tool("list_timeline_events", { event_type: eventType, limit: 2 }, G);
      const mcp2 = await tool(
        "list_timeline_events",
        { event_type: eventType, limit: 2, offset: 2 },
        G
      );
      expect(mcp1.total).toBe(3);
      expect(mcp1.narrowed_by_capability).toBe(true);
      expect((mcp1.events as unknown[]).length).toBe(2);
      expect((mcp2.events as unknown[]).length).toBe(1);
      expect(sorted([...idsOf(mcp1.events), ...idsOf(mcp2.events)])).toEqual(allowedEvents());
    });

    it("enforce: the timeline resources narrow", async () => {
      const year = String(new Date().getUTCFullYear());
      const bearer = await resource(`neotoma://timeline/${year}`);
      mode("1");
      for (const uri of [
        `neotoma://timeline/${year}`,
        `neotoma://timeline/${year}-${String(new Date().getUTCMonth() + 1).padStart(2, "0")}`,
      ]) {
        const res = await resource(uri, G);
        expect(res.narrowed_by_capability).toBe(true);
        const got = (res.events as Row[]).map((e) => e.id);
        for (const allowed of allowedEvents()) expect(got).toContain(allowed);
        for (const dropped of [ev.contact, ev.ghost, ev.none, ev.mergedToContact]) {
          expect(got).not.toContain(dropped);
        }
        expect(res.total as number).toBeLessThan(bearer.total as number);
      }
    });

    it("enforce: GET /timeline/:id checks the event's entity; no entity or no resolvable entity needs *", async () => {
      mode("1");
      for (const allowed of [ev.t1, ev.t2, ev.mergedToTask]) {
        expect((await get(`/timeline/${allowed}`, G)).status).toBe(200);
      }
      for (const refused of [ev.contact, ev.none, ev.ghost, ev.mergedToContact]) {
        expectRest403(await get(`/timeline/${refused}`, G));
      }
      for (const any of Object.values(ev)) {
        expect((await get(`/timeline/${any}`, "retrieve-star")).status).toBe(200);
        expect((await get(`/timeline/${any}`)).status).toBe(200);
      }
      // A grant with no retrieve entry is refused whether or not the event exists.
      expectRest403(await get(`/timeline/${ev.t1}`, "no-retrieve"));
      expectRest403(await get(`/timeline/${randomUUID()}`, "no-retrieve"));
    });

    it("audit: a grant with no retrieve entry gets one would_refuse for a known or an unknown event id; the others keep their status", async () => {
      const unknown = () => `/timeline/${randomUUID()}`;
      // Enforce, for comparison: refused before the lookup.
      mode("1");
      expectRest403(await get(unknown(), "no-retrieve"));
      expectRest403(await get(`/timeline/${ev.t1}`, "no-retrieve"));
      expect((await get(unknown(), G)).status).toBe(404);
      expect((await get(unknown(), "retrieve-star")).status).toBe(404);

      mode("audit");
      const missing = await get(unknown(), "no-retrieve");
      expect(missing.status).toBe(404);
      expect(auditLines().map((l) => [l.operation, l.outcome])).toEqual([
        ["getTimelineById", "would_refuse"],
      ]);

      mode("audit");
      for (const id of [ev.t1, ev.contact, ev.none, ev.ghost]) {
        warnSpy.mockClear();
        resetRetrieveScopeAudit();
        expect((await get(`/timeline/${id}`, "no-retrieve")).status, id).toBe(200);
        expect(
          auditLines().map((l) => l.outcome),
          id
        ).toEqual(["would_refuse"]);
      }

      // A one-type grant and a * grant with an unknown id: not found, nothing logged.
      mode("audit");
      expect((await get(unknown(), G)).status).toBe(404);
      expect((await get(unknown(), "retrieve-star")).status).toBe(404);
      expect(auditLines()).toEqual([]);

      // A one-type grant on an event enforce would refuse: still exactly one line.
      mode("audit");
      expect((await get(`/timeline/${ev.contact}`, G)).status).toBe(200);
      expect(auditLines().map((l) => l.outcome)).toEqual(["would_refuse"]);
    });

    it("a * grant and an unsigned caller see every event; no retrieve entry is refused", async () => {
      mode("1");
      for (const grant of ["retrieve-star", undefined]) {
        const res = await get(list(), grant);
        expect(res.body.total).toBe(7);
        expect(res.body.narrowed_by_capability).toBeUndefined();
        const viaMcp = await tool("list_timeline_events", { event_type: eventType }, grant);
        expect(viaMcp.total).toBe(7);
        expect(viaMcp.narrowed_by_capability).toBeUndefined();
      }
      expectRest403(await get(list(), "no-retrieve"));
      expect(
        await capture(() =>
          dispatched("list_timeline_events", { event_type: eventType }, "no-retrieve")
        )
      ).toBeInstanceOf(AgentCapabilityError);
      expect(
        await capture(() =>
          resource(`neotoma://timeline/${new Date().getUTCFullYear()}`, "no-retrieve")
        )
      ).toBeInstanceOf(AgentCapabilityError);
    });

    it("audit: events are not narrowed and would_narrow is logged once per read; off logs nothing", async () => {
      mode("audit");
      const rest = await get(list(), G);
      expect(rest.body.total).toBe(7);
      expect(rest.body.narrowed_by_capability).toBeUndefined();
      const viaMcp = await tool("list_timeline_events", { event_type: eventType }, G);
      expect(viaMcp.total).toBe(7);
      expect(viaMcp.narrowed_by_capability).toBeUndefined();
      const year = await resource(`neotoma://timeline/${new Date().getUTCFullYear()}`, G);
      expect(year.narrowed_by_capability).toBeUndefined();
      // The by-id read of an event the grant could not read in enforce mode runs and is logged.
      expect((await get(`/timeline/${ev.contact}`, G)).status).toBe(200);
      const lines = auditLines();
      expect(lines.map((l) => [l.tool ?? l.operation, l.outcome]).sort()).toEqual(
        [
          ["listTimeline", "would_narrow"],
          ["list_timeline_events", "would_narrow"],
          ["resources/read", "would_narrow"],
          ["getTimelineById", "would_refuse"],
        ].sort()
      );
      const text = rawAuditText();
      for (const id of [...Object.values(ev), contact, tag]) expect(text).not.toContain(id);

      mode(undefined);
      expect((await get(list(), G)).body.total).toBe(7);
      expect(auditLines()).toEqual([]);
    });
  });

  describe("recent changes", () => {
    const rows = (body: Body) => body.items as Array<Row>;
    const activityIds = (body: Body) => rows(body).map((r) => r.id);

    it("enforce: only rows whose entity (or both edge endpoints) has an allowed type", async () => {
      const bearer = await get("/record_activity?limit=200");
      expect(rows(bearer.body).some((r) => r.record_type === "source")).toBe(true);
      expect(activityIds(bearer.body)).toContain(key(hub, contact));

      mode("1");
      const res = await get("/record_activity?limit=200", G);
      expect(res.status).toBe(200);
      expect(res.body.narrowed_by_capability).toBe(true);
      const got = activityIds(res.body);
      // Rows that name no entity are dropped, and so is anything of another type.
      expect(rows(res.body).some((r) => ["source", "interpretation"].includes(r.record_type))).toBe(
        false
      );
      for (const dropped of [contact, ev.contact, ev.ghost, ev.none, ev.mergedToContact]) {
        expect(got).not.toContain(dropped);
      }
      for (const key_ of forbiddenKeys()) expect(got).not.toContain(key_);
      for (const allowed of [t1, t2, hub, ev.t1, ev.mergedToTask, ...allowedAll()]) {
        expect(got).toContain(allowed);
      }
      for (const row of rows(res.body)) {
        expect(["entity", "observation", "timeline_event", "relationship"]).toContain(
          row.record_type
        );
        if (row.record_type !== "relationship") expect(row.entity_type).toBe("task");
      }
    });

    it("enforce: paging is decided after narrowing, on REST and MCP", async () => {
      mode("1");
      // A page is filled from the narrowed rows: a page cut before narrowing would come
      // back short (or carry a forbidden edge). Other test files may add allowed edges, so
      // the page is checked by size and by the type of every endpoint, not by identity.
      const page = await get("/record_activity?record_types=relationship&limit=3", G);
      const edges = rows(page.body);
      expect(edges).toHaveLength(3);
      const endpointIds = edges.flatMap((r) => [r.source_entity_id, r.target_entity_id]);
      const { data: endpointRows } = await db
        .from("entities")
        .select("id, entity_type")
        .in("id", endpointIds);
      expect(new Set((endpointRows as Row[]).map((r) => r.id)).size).toBe(
        new Set(endpointIds).size
      );
      expect((endpointRows as Row[]).every((r) => r.entity_type === "task")).toBe(true);
      for (const forbidden of forbiddenKeys())
        expect(activityIds(page.body)).not.toContain(forbidden);
      const short = await get("/record_activity?record_types=relationship&limit=2", G);
      expect(rows(short.body)).toHaveLength(2);
      expect(short.body.has_more).toBe(true);
      const mcpPage = await tool("list_recent_changes", { limit: 3 }, G);
      expect(mcpPage.narrowed_by_capability).toBe(true);
      expect((mcpPage.items as Row[]).length).toBe(3);
      for (const row of mcpPage.items as Row[]) {
        expect(row.record_type).not.toBe("source");
        if (row.record_type !== "relationship") expect(row.entity_type).toBe("task");
      }
      const asEdges = await tool("list_recent_changes", { limit: 200 }, G);
      const edgeIds = (asEdges.items as Row[])
        .filter((r) => r.record_type === "relationship")
        .map((r) => r.id);
      for (const forbidden of forbiddenKeys()) expect(edgeIds).not.toContain(forbidden);
    });

    it("a * grant and an unsigned caller see every row; no retrieve entry is refused", async () => {
      mode("1");
      for (const grant of ["retrieve-star", undefined]) {
        const res = await get("/record_activity?limit=200", grant);
        expect(res.body.narrowed_by_capability).toBeUndefined();
        expect(activityIds(res.body)).toContain(key(hub, contact));
        const viaMcp = await tool("list_recent_changes", { limit: 200 }, grant);
        expect(viaMcp.narrowed_by_capability).toBeUndefined();
        expect((viaMcp.items as Row[]).map((r) => r.id)).toContain(key(hub, contact));
      }
      expectRest403(await get("/record_activity", "no-retrieve"));
      expect(
        await capture(() => dispatched("list_recent_changes", {}, "no-retrieve"))
      ).toBeInstanceOf(AgentCapabilityError);
    });

    it("audit: rows are not narrowed and one would_narrow line is logged per read; off is silent", async () => {
      mode("audit");
      const rest = await get("/record_activity?limit=200", G);
      expect(rest.body.narrowed_by_capability).toBeUndefined();
      expect(activityIds(rest.body)).toContain(key(hub, contact));
      const viaMcp = await tool("list_recent_changes", { limit: 200 }, G);
      expect(viaMcp.narrowed_by_capability).toBeUndefined();
      expect((viaMcp.items as Row[]).map((r) => r.id)).toContain(key(hub, contact));
      expect(
        auditLines()
          .map((l) => [l.tool ?? l.operation, l.outcome])
          .sort()
      ).toEqual(
        [
          ["getRecordActivity", "would_narrow"],
          ["list_recent_changes", "would_narrow"],
        ].sort()
      );
      const text = rawAuditText();
      for (const id of [hub, t1, t2, contact, tag]) expect(text).not.toContain(id);

      mode(undefined);
      expect(activityIds((await get("/record_activity?limit=200", G)).body)).toContain(
        key(hub, contact)
      );
      expect(auditLines()).toEqual([]);
    });
  });

  describe("audit never fails a read; enforce stays closed", () => {
    type Builder = {
      table: string;
      selectColumns: string | null;
      allowNullSingle: boolean;
      scoped?: boolean;
      execute: () => Promise<unknown>;
    };
    const proto = () =>
      Object.getPrototypeOf(db.from("entities")) as Builder & {
        inScopedEntityIds: (...args: unknown[]) => Builder;
      };
    const injected = { error: { message: "injected failure", code: "INJECTED" } };
    let consoleError: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    });
    afterEach(() => {
      consoleError.mockRestore();
      vi.restoreAllMocks();
    });

    /** Fail the entity lookups the checks make (type chain, event-entity existence). */
    function failEntityLookups(): { hits: () => number } {
      const original = proto().execute;
      let hits = 0;
      vi.spyOn(proto(), "execute").mockImplementation(async function (this: Builder) {
        const chain = this.selectColumns === "id, entity_type, merged_to_entity_id";
        const exists = this.selectColumns === "id" && this.allowNullSingle;
        if (this.table === "entities" && (chain || exists)) {
          hits += 1;
          return { data: null, ...injected };
        }
        return original.call(this);
      });
      return { hits: () => hits };
    }

    /** Fail any query that carries the scoped-entity filter; count how often it is added. */
    function failScopedQueries(): { added: () => number } {
      const originalExecute = proto().execute;
      const originalScoped = proto().inScopedEntityIds;
      let added = 0;
      vi.spyOn(proto(), "inScopedEntityIds").mockImplementation(function (
        this: Builder,
        ...args: unknown[]
      ) {
        added += 1;
        this.scoped = true;
        return originalScoped.apply(this, args);
      });
      vi.spyOn(proto(), "execute").mockImplementation(async function (this: Builder) {
        if (this.scoped) return { data: null, ...injected };
        return originalExecute.call(this);
      });
      return { added: () => added };
    }

    it("a failed lookup does not fail the entity-relationships, timeline-by-id or resource read in audit; enforce does not allow it", async () => {
      const lookups = failEntityLookups();
      const byId = `/timeline/${ev.t1}`;
      const entityRels = `/entities/${hub}/relationships`;
      const entityResource = `neotoma://entity/${hub}/relationships`;

      mode("1");
      for (const path of [byId, entityRels]) {
        const res = await get(path, G);
        expect(res.status, path).not.toBe(200);
        expect(res.status, path).not.toBe(403);
        expect(res.body.event, path).toBeUndefined();
        expect(res.body.relationships, path).toBeUndefined();
      }
      expect(await capture(() => resource(entityResource, G))).toBeDefined();
      expect(lookups.hits()).toBeGreaterThan(0);

      mode("audit");
      const hitsBefore = lookups.hits();
      const timeline = await get(byId, G);
      expect(timeline.status).toBe(200);
      expect((timeline.body.event as Row).id).toBe(ev.t1);
      const rels = await get(entityRels, G);
      expect(rels.status).toBe(200);
      expect(rels.body.narrowed_by_capability).toBeUndefined();
      expect(keysOf(rels.body.relationships)).toContain(key(hub, contact));
      const res = await resource(entityResource, G);
      expect(res.narrowed_by_capability).toBeUndefined();
      expect(res.total_outbound).toBe(5);
      // The lookups really ran (and failed) in audit mode, so the guard was exercised.
      expect(lookups.hits()).toBeGreaterThan(hitsBefore);
    });

    it("the event-entity existence lookup alone failing is dropped in audit and refuses in enforce", async () => {
      const original = proto().execute;
      vi.spyOn(proto(), "execute").mockImplementation(async function (this: Builder) {
        if (this.table === "entities" && this.selectColumns === "id" && this.allowNullSingle) {
          return { data: null, ...injected };
        }
        return original.call(this);
      });
      mode("1");
      const enforced = await get(`/timeline/${ev.t1}`, G);
      expect(enforced.status).not.toBe(200);
      expect(enforced.status).not.toBe(403);
      mode("audit");
      expect((await get(`/timeline/${ev.t1}`, G)).status).toBe(200);
    });

    it("audit adds no scoped query to any list read, which runs unnarrowed; enforce fails on a failed scoped query", async () => {
      const scoped = failScopedQueries();
      const reads: Array<[string, () => Promise<{ status?: number; body?: Body } | Body>]> = [
        ["GET /relationships", () => get(`/relationships?source_entity_id=${hub}&limit=100`, G)],
        ["POST /list_relationships", () => post("/list_relationships", { entity_id: hub }, G)],
        ["GET /entities/:id/relationships", () => get(`/entities/${hub}/relationships`, G)],
        ["GET /timeline", () => get(`/timeline?event_type=${eventType}`, G)],
        ["list_relationships", () => tool("list_relationships", { entity_id: hub, limit: 100 }, G)],
        ["list_timeline_events", () => tool("list_timeline_events", { event_type: eventType }, G)],
        ["relationship resource", () => resource("neotoma://relationships/REFERS_TO", G)],
        [
          "timeline resource",
          () => resource(`neotoma://timeline/${new Date().getUTCFullYear()}`, G),
        ],
      ];

      mode("audit");
      for (const [name, run] of reads) {
        const out = (await run()) as { status?: number; body?: Body } & Body;
        if (out.status !== undefined) expect(out.status, name).toBe(200);
        expect((out.body ?? out).narrowed_by_capability, name).toBeUndefined();
      }
      expect((await get("/record_activity?limit=200", G)).status).toBe(200);
      expect((await tool("list_recent_changes", { limit: 200 }, G)).narrowed_by_capability).toBe(
        undefined
      );
      expect(scoped.added()).toBe(0);

      mode("1");
      for (const [name, run] of reads) {
        if (!name.startsWith("GET") && !name.startsWith("POST")) {
          // The MCP tools and resources have always degraded a failed query to
          // no rows; the failure is never turned into the unnarrowed set.
          let result: Body | undefined;
          try {
            result = (await run()) as Body;
          } catch {
            continue; // a rejected read is closed too
          }
          expect(result.relationships ?? result.events, name).toEqual([]);
          continue;
        }
        const failure = await capture(async () => {
          const out = (await run()) as { status?: number };
          if (out.status !== undefined) {
            expect(out.status, name).toBeGreaterThanOrEqual(500);
            throw new Error("rest failure");
          }
        });
        expect(failure, name).toBeDefined();
      }
      expect(scoped.added()).toBeGreaterThan(0);
    });

    it("an audit line that cannot be written does not fail a list read", async () => {
      mode("audit");
      warnSpy.mockImplementation(() => {
        throw new Error("sink unavailable");
      });
      expect((await get(`/relationships?source_entity_id=${hub}`, G)).status).toBe(200);
      expect((await get(`/timeline?event_type=${eventType}`, G)).status).toBe(200);
      expect((await get("/record_activity?limit=5", G)).status).toBe(200);
      expect((await tool("list_timeline_events", { event_type: eventType }, G)).total).toBe(7);
    });
  });

  describe("resources/read logs one decision per read in audit", () => {
    const year = () => String(new Date().getUTCFullYear());
    const scopedUris = () => [
      "neotoma://relationships",
      "neotoma://relationships/REFERS_TO",
      `neotoma://entity/${hub}/relationships`,
      `neotoma://timeline/${year()}`,
      `neotoma://timeline/${year()}-${String(new Date().getUTCMonth() + 1).padStart(2, "0")}`,
    ];
    const totals = () => {
      const sums: Record<string, number> = { would_refuse: 0, would_narrow: 0 };
      for (const counter of getRetrieveScopeAuditCounters()) sums[counter.outcome] += counter.total;
      return sums;
    };

    it("a grant with no retrieve entry: exactly one would_refuse per read, no would_narrow, the read runs", async () => {
      for (const uri of scopedUris()) {
        mode("audit");
        const res = await resource(uri, "no-retrieve");
        expect(res.narrowed_by_capability, uri).toBeUndefined();
        expect(totals(), uri).toEqual({ would_refuse: 1, would_narrow: 0 });
        expect(
          auditLines().map((l) => l.outcome),
          uri
        ).toEqual(["would_refuse"]);
      }
      mode("1");
      for (const uri of scopedUris()) {
        expect(await capture(() => resource(uri, "no-retrieve")), uri).toBeInstanceOf(
          AgentCapabilityError
        );
      }
    });

    it("a one-type grant: exactly one would_narrow per read, no would_refuse", async () => {
      for (const uri of scopedUris()) {
        mode("audit");
        const res = await resource(uri, G);
        expect(res.narrowed_by_capability, uri).toBeUndefined();
        expect(totals(), uri).toEqual({ would_refuse: 0, would_narrow: 1 });
      }
    });

    it("a named entity the grant may not read: one would_refuse and no would_narrow", async () => {
      mode("audit");
      const res = await resource(`neotoma://entity/${contact}/relationships`, G);
      expect(res.narrowed_by_capability).toBeUndefined();
      expect(totals()).toEqual({ would_refuse: 1, would_narrow: 0 });
      mode("1");
      expect(
        await capture(() => resource(`neotoma://entity/${contact}/relationships`, G))
      ).toBeInstanceOf(AgentCapabilityError);
    });

    it("a named entity the grant may not read over REST: one would_refuse and no would_narrow", async () => {
      mode("audit");
      const res = await get(`/entities/${contact}/relationships`, G);
      expect(res.status).toBe(200);
      expect(totals()).toEqual({ would_refuse: 1, would_narrow: 0 });
    });

    it("a * grant and an unsigned caller log nothing", async () => {
      mode("audit");
      for (const uri of scopedUris()) {
        await resource(uri, "retrieve-star");
        await resource(uri);
      }
      expect(totals()).toEqual({ would_refuse: 0, would_narrow: 0 });
      expect(auditLines()).toEqual([]);
    });
  });

  describe("merge chains: the SQL subquery agrees with the resolver", () => {
    // One edge from a hub to the head of each chain. A head qualifies in a list read
    // exactly when the SQL subquery allows it, and that must equal what a reference
    // built on resolveAttachmentTarget (the resolver the entity readers use) decides:
    // resolved without truncation, every hop a live row of the caller with an allowed
    // type, and the last row not merged.
    const MAX = MAX_ATTACHMENT_RESOLUTION_DEPTH;
    const OTHER_USER = "00000000-0000-0000-0000-0000000000f1";
    const ids: string[] = [];
    const heads: Record<string, string> = {};
    const expected: Record<string, boolean> = {};
    let chainHub: string;

    const newId = (_name: string) => {
      const id = `ent_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
      ids.push(id);
      return id;
    };
    async function insert(id: string, type: string, user: string = USER_ID) {
      const now = new Date().toISOString();
      const res = await db.from("entities").insert({
        id,
        entity_type: type,
        canonical_name: `retrchain-${id}`,
        user_id: user,
        created_at: now,
        updated_at: now,
      });
      expect(res.error).toBeNull();
    }
    async function link(from: string, to: string) {
      const res = await db.from("entities").update({ merged_to_entity_id: to }).eq("id", from);
      expect(res.error).toBeNull();
    }
    /** `count` entities head -> ... -> last, `last` not merged; returns the ids. */
    async function chainOf(count: number, type = "task") {
      const out = Array.from({ length: count }, () => newId("c"));
      for (const id of out) await insert(id, type);
      return out;
    }
    async function linkAll(chain: string[]) {
      for (let i = 0; i + 1 < chain.length; i++) await link(chain[i], chain[i + 1]);
    }

    async function referenceAllows(head: string): Promise<boolean> {
      const resolved = await resolveAttachmentTarget(head, USER_ID);
      if (resolved.truncated) return false;
      const { data } = await db
        .from("entities")
        .select("id, entity_type, merged_to_entity_id")
        .in("id", resolved.path)
        .eq("user_id", USER_ID);
      const rows = (data ?? []) as Array<{
        id: string;
        entity_type: string | null;
        merged_to_entity_id: string | null;
      }>;
      if (rows.length !== resolved.path.length) return false;
      if (!rows.every((r) => r.entity_type === "task")) return false;
      const last = rows.find((r) => r.id === resolved.resolvedEntityId);
      return Boolean(last) && !last!.merged_to_entity_id;
    }

    beforeAll(async () => {
      chainHub = newId("hub");
      await insert(chainHub, "task");
      const add = (name: string, head: string, allowed: boolean) => {
        heads[name] = head;
        expected[name] = allowed;
      };

      const plain = newId("plain");
      await insert(plain, "task");
      add("an allowed type never merged", plain, true);

      const survivor = newId("survivor");
      await insert(survivor, "task");
      const alias = newId("alias");
      await insert(alias, "task");
      add("a merge into an allowed type", alias, true);
      // (alias -> survivor is linked below, after the edges exist)

      const cycle = await chainOf(2);
      add("a two-entity cycle", cycle[0], false);
      const self = await chainOf(1);
      add("an entity merged into itself", self[0], false);

      const within = await chainOf(MAX);
      add(`a chain of ${MAX} entities (${MAX - 1} links)`, within[0], true);
      const beyond = await chainOf(MAX + 1);
      add(`a chain of ${MAX + 1} entities (${MAX} links)`, beyond[0], false);

      const emptyLink = await chainOf(1);
      add("an empty-string merge link", emptyLink[0], true);

      const foreign = newId("foreign");
      await insert(foreign, "task", OTHER_USER);
      const intoForeign = await chainOf(1);
      add("a chain into another user's entity", intoForeign[0], false);

      const missing = await chainOf(1);
      add("a missing hop", missing[0], false);

      const disallowedMiddle = await chainOf(3);
      add("a disallowed intermediate entity", disallowedMiddle[0], false);

      for (const head of Object.values(heads)) await relate(chainHub, head);

      await link(alias, survivor);
      await linkAll(cycle);
      await link(cycle[1], cycle[0]);
      await link(self[0], self[0]);
      await linkAll(within);
      await linkAll(beyond);
      await link(emptyLink[0], "");
      await link(intoForeign[0], foreign);
      await link(missing[0], `ent_missing_${randomUUID().replace(/-/g, "").slice(0, 12)}`);
      await linkAll(disallowedMiddle);
      expect(
        (await db.from("entities").update({ entity_type: "contact" }).eq("id", disallowedMiddle[1]))
          .error
      ).toBeNull();
    });

    afterAll(async () => {
      for (const t of ["relationship_snapshots", "relationship_observations"]) {
        await db.from(t).delete().eq("source_entity_id", chainHub);
      }
      for (const id of ids) await db.from("entities").delete().eq("id", id);
    });

    it("every case: the list read keeps the edge exactly when the resolver-based reference allows it", async () => {
      mode("1");
      const res = await get(`/relationships?source_entity_id=${chainHub}&limit=200`, G);
      expect(res.status).toBe(200);
      const targets = new Set((res.body.relationships as Row[]).map((r) => r.target_entity_id));
      const unscoped = await get(`/relationships?source_entity_id=${chainHub}&limit=200`);
      expect(
        new Set((unscoped.body.relationships as Row[]).map((r) => r.target_entity_id)).size
      ).toBe(Object.keys(heads).length);
      for (const [name, head] of Object.entries(heads)) {
        const reference = await referenceAllows(head);
        expect(reference, `reference: ${name}`).toBe(expected[name]);
        expect(targets.has(head), `list read: ${name}`).toBe(expected[name]);
      }
    });

    it("total and the page describe the narrowed set", async () => {
      mode("1");
      const allowedCount = Object.values(expected).filter(Boolean).length;
      const all = await get(`/relationships?source_entity_id=${chainHub}&limit=200`, G);
      expect(all.body.total).toBe(allowedCount);
      expect((all.body.relationships as Row[]).length).toBe(allowedCount);
      const page = await get(`/relationships?source_entity_id=${chainHub}&limit=2&offset=1`, G);
      expect(page.body.total).toBe(allowedCount);
      expect((page.body.relationships as Row[]).length).toBe(Math.min(2, allowedCount - 1));
    });
  });

  describe("reads that stay full-scope", () => {
    it("a one-type grant is still refused on single-edge reads", async () => {
      mode("1");
      expectRest403(await get(`/relationships/${encodeURIComponent(key(hub, t2))}`, G));
      expectRest403(
        await post(
          "/relationships/snapshot",
          { relationship_type: "REFERS_TO", source_entity_id: hub, target_entity_id: t2 },
          G
        )
      );
      expectRest403(await get("/sources", G));
    });
  });
});
