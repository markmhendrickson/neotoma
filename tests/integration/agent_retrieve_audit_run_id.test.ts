/**
 * The run label on retrieve-scope audit lines. A caller may send the header
 * `x-neotoma-run-id`; a valid value becomes `run_id` on the audit line (REST and
 * MCP), anything else (too long, outside the safe character set, repeated, empty)
 * or an absent header gives `null`. The value is a log label only: it never
 * changes a refusal or narrowing decision and is never stored.
 *
 * Agent admission is injected the way agent_retrieve_capability_lists.test.ts
 * does it: the AAuth verifier and the grant lookup are mocked.
 */

import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { NextFunction, Request, Response } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { modernPost, toolResultJson } from "../helpers/mcp_http_modern.js";

const GRANT_HEADER = "x-test-run-id-grant";
const RUN_ID_HEADER = "x-neotoma-run-id";
const THUMBPRINT_PREFIX = "tp-run-id-";
const SETTING = "NEOTOMA_ENFORCE_AGENT_RETRIEVE";
const AUDIT_EVENT = "retrieve_scope_audit";

const GRANTS = vi.hoisted(
  (): Record<string, Array<{ op: string; entity_types: string[] }>> => ({
    "retrieve-task": [
      { op: "store", entity_types: ["*"] },
      { op: "retrieve", entity_types: ["task"] },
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
          sub: "runner@swarm.test",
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
        grant_id: `ent_test_run_id_${key}`,
        agent_label: `run id ${key}`,
        capabilities,
      };
    },
  };
});

import { app } from "../../src/actions.js";
import { db } from "../../src/db.js";
import { resetRetrieveScopeAudit } from "../../src/services/retrieve_scope_audit.js";
import { logger } from "../../src/utils/logger.js";

const G = "retrieve-task";
const VALID = "run-2026.12_ab-CD";

type Body = Record<string, unknown>;
type AuditLine = {
  event: string;
  operation: string | null;
  tool: string | null;
  outcome: string;
  run_id: string | null;
};

describe("retrieve-scope audit run label (x-neotoma-run-id)", () => {
  let httpServer: Server;
  let baseUrl: string;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let previousSetting: string | undefined;
  const createdEntityIds: string[] = [];

  async function rest(
    method: "GET" | "POST",
    path: string,
    options: { body?: Body; runId?: string | null; grant?: string | null } = {}
  ) {
    const headers: Record<string, string> = {};
    if (options.body) headers["content-type"] = "application/json";
    if (options.grant !== null) headers[GRANT_HEADER] = options.grant ?? G;
    if (options.runId !== undefined && options.runId !== null)
      headers[RUN_ID_HEADER] = options.runId;
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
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

  /** One stateless MCP tool call over the real /mcp route, signed in as the grant. */
  async function mcpTool(name: string, args: Body, runId?: string) {
    return modernPost(
      baseUrl,
      { id: 1, method: "tools/call", params: { name, arguments: args } },
      { headers: { [GRANT_HEADER]: G, ...(runId !== undefined ? { [RUN_ID_HEADER]: runId } : {}) } }
    );
  }

  /** A legacy (session) MCP tool call: initialize, then call, on the real /mcp route. */
  async function mcpSessionTool(name: string, args: Body, runId?: string) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      [GRANT_HEADER]: G,
      ...(runId !== undefined ? { [RUN_ID_HEADER]: runId } : {}),
    };
    const post = async (extra: Record<string, string>, payload: Body) => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { ...headers, ...extra },
        body: JSON.stringify({ jsonrpc: "2.0", ...payload }),
      });
      const text = await res.text();
      const data = text
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.startsWith("data:"));
      let parsed: any = null;
      try {
        parsed = JSON.parse(data ? data.slice(5).trim() : text);
      } catch {
        parsed = null;
      }
      return { status: res.status, sessionId: res.headers.get("mcp-session-id"), body: parsed };
    };
    const init = await post(
      {},
      {
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "run-id-probe", version: "0.0.0" },
        },
      }
    );
    expect(init.status).toBe(200);
    const session = { "mcp-session-id": init.sessionId! };
    await post(session, { method: "notifications/initialized" });
    return post(session, { id: 2, method: "tools/call", params: { name, arguments: args } });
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
  function rawLogText(): string {
    return warnSpy.mock.calls
      .flat()
      .filter((a): a is string => typeof a === "string")
      .join("\n");
  }
  function mode(value: string | undefined): void {
    if (value === undefined) delete process.env[SETTING];
    else process.env[SETTING] = value;
    warnSpy.mockClear();
    resetRetrieveScopeAudit();
  }

  beforeAll(async () => {
    previousSetting = process.env[SETTING];
    delete process.env[SETTING];
    httpServer = createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const address = httpServer.address();
    if (!address || typeof address === "string") throw new Error("expected TCP address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (previousSetting === undefined) delete process.env[SETTING];
    else process.env[SETTING] = previousSetting;
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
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

  describe("REST", () => {
    it("a valid header is the run_id of the audit line", async () => {
      mode("audit");
      const res = await rest("GET", "/timeline?limit=1", { runId: VALID });
      expect(res.status).toBe(200);
      const lines = auditLines();
      expect(lines.map((l) => [l.operation, l.outcome, l.run_id])).toEqual([
        ["listTimeline", "would_narrow", VALID],
      ]);
    });

    it("the header name is read case-insensitively", async () => {
      mode("audit");
      const res = await fetch(`${baseUrl}/timeline?limit=1`, {
        headers: { [GRANT_HEADER]: G, "X-NEOTOMA-RUN-ID": VALID },
      });
      expect(res.status).toBe(200);
      expect(auditLines().map((l) => l.run_id)).toEqual([VALID]);
    });

    it("a refusal line carries it too", async () => {
      mode("audit");
      const res = await rest("GET", "/sources", { runId: VALID });
      expect(res.status).toBe(200);
      expect(auditLines().map((l) => [l.outcome, l.run_id])).toEqual([["would_refuse", VALID]]);
    });

    it("absent, over-long, malformed or empty values give null, and an invalid value is never logged", async () => {
      const invalid = [
        "x".repeat(65),
        "has space",
        "semi;colon",
        "<script>alert(1)</script>",
        "a/b",
        "tab\there",
        "",
      ];
      for (const value of [null, ...invalid]) {
        mode("audit");
        const res = await rest("GET", "/timeline?limit=1", { runId: value });
        expect(res.status, String(value)).toBe(200);
        expect(
          auditLines().map((l) => l.run_id),
          String(value)
        ).toEqual([null]);
        if (value) expect(rawLogText(), String(value)).not.toContain(value);
      }
    });

    it("a repeated header is not a valid label", async () => {
      mode("audit");
      const res = await fetch(`${baseUrl}/timeline?limit=1`, {
        headers: new Headers([
          [GRANT_HEADER, G],
          [RUN_ID_HEADER, "first"],
          [RUN_ID_HEADER, "second"],
        ]),
      });
      expect(res.status).toBe(200);
      expect(auditLines().map((l) => l.run_id)).toEqual([null]);
    });

    it("a 64-character value is accepted", async () => {
      mode("audit");
      const longest = "a".repeat(64);
      await rest("GET", "/timeline?limit=1", { runId: longest });
      expect(auditLines().map((l) => l.run_id)).toEqual([longest]);
    });
  });

  describe("MCP", () => {
    it("a valid header is the run_id of a stateless tool call's audit line", async () => {
      mode("audit");
      const reply = await mcpTool("list_timeline_events", { limit: 1 }, VALID);
      expect(reply.status, reply.text).toBe(200);
      expect(toolResultJson(reply.body).narrowed_by_capability).toBeUndefined();
      expect(auditLines().map((l) => [l.tool, l.outcome, l.run_id])).toEqual([
        ["list_timeline_events", "would_narrow", VALID],
      ]);
    });

    it("a valid header is the run_id of a session tool call's audit line", async () => {
      mode("audit");
      const reply = await mcpSessionTool("list_timeline_events", { limit: 1 }, VALID);
      expect(reply.status).toBe(200);
      expect(reply.body?.result).toBeDefined();
      expect(auditLines().map((l) => [l.tool, l.outcome, l.run_id])).toEqual([
        ["list_timeline_events", "would_narrow", VALID],
      ]);
    });

    it("a resource read carries it", async () => {
      mode("audit");
      const reply = await modernPost(
        baseUrl,
        { id: 3, method: "resources/read", params: { uri: "neotoma://relationships/REFERS_TO" } },
        { headers: { [GRANT_HEADER]: G, [RUN_ID_HEADER]: VALID } }
      );
      expect(reply.status, reply.text).toBe(200);
      expect(auditLines().map((l) => [l.operation, l.run_id])).toEqual([["resources/read", VALID]]);
    });

    it("absent, over-long and malformed values give null, on both transports", async () => {
      for (const value of [undefined, "x".repeat(65), "has space", "semi;colon"]) {
        mode("audit");
        const stateless = await mcpTool("list_timeline_events", { limit: 1 }, value);
        expect(stateless.status, String(value)).toBe(200);
        expect(
          auditLines().map((l) => l.run_id),
          `stateless ${value}`
        ).toEqual([null]);
        if (value) expect(rawLogText()).not.toContain(value);

        mode("audit");
        const session = await mcpSessionTool("list_timeline_events", { limit: 1 }, value);
        expect(session.status, String(value)).toBe(200);
        expect(
          auditLines().map((l) => l.run_id),
          `session ${value}`
        ).toEqual([null]);
      }
    });
  });

  describe("a log label only", () => {
    it("enforce mode: refusals and narrowing are the same with a valid, a malformed or no header, and nothing is logged", async () => {
      mode("1");
      const seed = await rest("POST", "/store", {
        grant: null,
        body: {
          idempotency_key: `runid-seed-${randomUUID()}`,
          entities: [{ entity_type: "contact", name: `runid-${randomUUID()}` }],
        },
      });
      expect(seed.status).toBe(200);
      createdEntityIds.push((seed.body.entities as Array<{ entity_id: string }>)[0].entity_id);

      const outcomes: unknown[] = [];
      for (const runId of [null, VALID, "has space", "x".repeat(65)]) {
        const timeline = await rest("GET", "/timeline?limit=200", { runId });
        const sources = await rest("GET", "/sources", { runId });
        const record = await rest("GET", "/record_activity?limit=200", { runId });
        const mcp = await mcpTool("list_timeline_events", { limit: 200 }, runId ?? undefined);
        outcomes.push({
          timeline: [timeline.status, timeline.body.total, timeline.body.narrowed_by_capability],
          sources: [sources.status, (sources.body as Body).error_code],
          record: [
            record.status,
            record.body.narrowed_by_capability,
            (record.body.items as Array<{ record_type: string }>).some(
              (r) => r.record_type === "source"
            ),
          ],
          mcp: [mcp.status, toolResultJson(mcp.body).narrowed_by_capability],
        });
      }
      for (const outcome of outcomes) expect(outcome).toEqual(outcomes[0]);
      expect(outcomes[0]).toMatchObject({
        timeline: [200, expect.any(Number), true],
        sources: [403, "capability_denied"],
        record: [200, true, false],
        mcp: [200, true],
      });
      expect(auditLines()).toEqual([]);
    });

    it("audit mode: the decisions logged are the same with and without a header", async () => {
      const decisions = async (runId: string | null) => {
        mode("audit");
        await rest("GET", "/timeline?limit=1", { runId });
        await rest("GET", "/sources", { runId });
        await rest("GET", "/relationships?limit=1", { runId });
        return auditLines().map((l) => [l.operation, l.tool, l.outcome]);
      };
      const without = await decisions(null);
      const withHeader = await decisions(VALID);
      expect(without.length).toBeGreaterThan(0);
      expect(withHeader).toEqual(without);
    });

    it("the value is not stored: not in the observations or the snapshot of a write sent with it", async () => {
      mode("audit");
      const runId = `stored-check-${randomUUID().slice(0, 8)}`;
      const name = `runid-${randomUUID()}`;
      const res = await rest("POST", "/store", {
        grant: G,
        runId,
        body: {
          idempotency_key: `runid-write-${randomUUID()}`,
          entities: [{ entity_type: "task", title: name }],
        },
      });
      expect(res.status).toBe(200);
      const entityId = (res.body.entities as Array<{ entity_id: string }>)[0].entity_id;
      createdEntityIds.push(entityId);
      const observations = await db.from("observations").select("*").eq("entity_id", entityId);
      expect((observations.data ?? []).length).toBeGreaterThan(0);
      const snapshot = await db.from("entity_snapshots").select("*").eq("entity_id", entityId);
      expect(JSON.stringify(observations.data)).not.toContain(runId);
      expect(JSON.stringify(snapshot.data)).not.toContain(runId);
      expect(JSON.stringify(res.body)).not.toContain(runId);
    });
  });
});
