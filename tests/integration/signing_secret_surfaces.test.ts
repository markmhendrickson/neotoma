/**
 * Signing secrets on the remaining surfaces: stored source downloads, request
 * logs, transaction preconditions, stored search text, identifier matching,
 * the local database read and non-record MCP resources. Synthetic values only.
 */

import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../../src/actions.js";
import { deleteTestPeers } from "../helpers/delete_test_peers.js";
import { getEntityFromLocalDb } from "../../src/cli/index.js";
import { db } from "../../src/db.js";
import { getDb } from "../../src/repositories/db/connection.js";
import { AsyncSqliteDatabase } from "../../src/repositories/sqlite/sqlite_driver.js";
import { NeotomaServer } from "../../src/server.js";
import { queryEntities } from "../../src/services/entity_queries.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { SecretFieldQueryError } from "../../src/services/secret_fields.js";
import { seedSubscriptionSchema } from "../../src/services/subscriptions/seed_schema.js";

const USER_ID = LOCAL_DEV_USER_ID;
const RUN = randomBytes(6).toString("hex");
const unique = (prefix: string) => `${prefix}${randomBytes(12).toString("hex")}`;
const SIGNING = unique("zqxsigning");

describe("signing secrets on other surfaces", () => {
  let api: Server;
  let apiBase: string;
  let server: NeotomaServer;
  let entityId: string;
  let subscriptionId: string;
  const storedPeerIds: string[] = [];
  const priorRealStorage = process.env.NEOTOMA_TEST_REAL_STORAGE;

  async function request(method: string, route: string, body?: unknown) {
    const res = await fetch(`${apiBase}${route}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    return { status: res.status, bytes, text: bytes.toString("utf-8") };
  }

  async function ok<T = Record<string, unknown>>(
    method: string,
    route: string,
    body?: unknown
  ): Promise<T> {
    const res = await request(method, route, body);
    expect(res.status, `${method} ${route}: ${res.text.slice(0, 300)}`).toBeLessThan(300);
    return JSON.parse(res.text) as T;
  }

  async function tool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await server.executeToolForCli(name, args, USER_ID);
    return result.content.map((part) => part.text).join("\n");
  }

  const upload = (content: string, mimeType: string, name: string) =>
    ok<{ source_id: string }>("POST", "/store", {
      file_content: Buffer.from(content, "utf-8").toString("base64"),
      mime_type: mimeType,
      original_filename: name,
      idempotency_key: unique("upload-"),
    });

  const storeStructured = (entity: Record<string, unknown>) =>
    ok<{ source_id: string; entities: Array<{ entity_id: string }> }>("POST", "/store", {
      entities: [entity],
      idempotency_key: unique("structured-"),
    });

  const subscriptionRecord = (secret: string) => ({
    entity_type: "subscription",
    subscription_id: unique("stored-"),
    delivery_method: "sse",
    webhook_secret: secret,
    active: false,
    created_at: new Date().toISOString(),
  });

  beforeAll(async () => {
    process.env.NEOTOMA_TEST_REAL_STORAGE = "1";
    await seedSubscriptionSchema();
    api = createServer(app);
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    apiBase = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    server = new NeotomaServer();
    (server as unknown as Record<string, unknown>).authenticatedUserId = USER_ID;

    const created = await ok<{ entity_id: string; subscription_id: string }>("POST", "/subscribe", {
      entity_types: [unique("watched_")],
      delivery_method: "webhook",
      webhook_url: "http://127.0.0.1:9/hook",
      webhook_secret: SIGNING,
    });
    entityId = created.entity_id;
    subscriptionId = created.subscription_id;
  });

  afterAll(async () => {
    await deleteTestPeers(storedPeerIds);
    if (priorRealStorage === undefined) delete process.env.NEOTOMA_TEST_REAL_STORAGE;
    else process.env.NEOTOMA_TEST_REAL_STORAGE = priorRealStorage;
    if (subscriptionId) await ok("POST", "/unsubscribe", { subscription_id: subscriptionId });
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });

  describe("stored source downloads", () => {
    it("serves uploaded files byte for byte, whatever their key names", async () => {
      const json =
        `{"entity_type":"subscription",   "webhook_secret":"${unique("u")}",\n\n` +
        `\t"shared_secret" : "${unique("u")}", "big": 12345678901234567890123, "f": 1.50e+3,\n` +
        ` "rows":[{"key":"shared_secret","value":"${unique("u")}"}], "run":"${RUN}"}  \n`;
      const jsonl =
        `{"webhook_secret": "${unique("u")}",  "n": 9007199254740993}\n` +
        `{"field":"shared_secret","value":"${unique("u")}", "run":"${RUN}"}\n`;
      for (const [content, mime, name] of [
        [json, "application/json", `upload-${RUN}.json`],
        [jsonl, "application/x-ndjson", `upload-${RUN}.jsonl`],
      ] as const) {
        const { source_id } = await upload(content, mime, name);
        const res = await request("GET", `/sources/${source_id}/content`);
        expect(res.status, res.text.slice(0, 300)).toBe(200);
        expect(res.bytes.equals(Buffer.from(content, "utf-8"))).toBe(true);
      }
    });

    it("serves a file uploaded through the MCP store unaltered", async () => {
      const content = `[{"entity_type":"subscription",  "webhook_secret":"${unique("u")}"}]\n`;
      const stored = JSON.parse(
        await tool("store", {
          user_id: USER_ID,
          idempotency_key: unique("mcp-upload-"),
          file_content: Buffer.from(content).toString("base64"),
          mime_type: "application/json",
          original_filename: `mcp-upload-${RUN}.json`,
        })
      ) as { source_id?: string; unstructured?: { source_id: string } };
      const id = stored.source_id ?? stored.unstructured?.source_id;
      const res = await request("GET", `/sources/${id}/content`);
      expect(res.status, res.text.slice(0, 300)).toBe(200);
      expect(res.text).toBe(content);
    });

    it("refuses a structured-store source that holds one, over REST and MCP", async () => {
      const restSecret = unique("zqxrest");
      const rest = await storeStructured(subscriptionRecord(restSecret));
      const peerSecret = unique("zqxstoredpeer");
      const storedPeerId = unique("stored-peer-");
      storedPeerIds.push(storedPeerId);
      const peer = await storeStructured({
        entity_type: "peer_config",
        peer_id: storedPeerId,
        peer_name: "stored sample",
        peer_url: "http://127.0.0.1:9",
        direction: "push",
        auth_method: "shared_secret",
        shared_secret: peerSecret,
        active: false,
      });
      const mcpSecret = unique("zqxmcp");
      const mcp = JSON.parse(
        await tool("store", {
          user_id: USER_ID,
          idempotency_key: unique("mcp-structured-"),
          entities: [subscriptionRecord(mcpSecret)],
        })
      ) as { source_id: string };

      for (const [id, secret] of [
        [rest.source_id, restSecret],
        [peer.source_id, peerSecret],
        [mcp.source_id, mcpSecret],
      ] as const) {
        const res = await request("GET", `/sources/${id}/content`);
        expect(res.status, res.text.slice(0, 300)).toBe(403);
        expect(res.text).toContain("SOURCE_CONTENT_WITHHELD");
        expect(res.text).not.toContain(secret);
      }
    });

    it.each([
      ["another record type", `other_record_${RUN}`, "shared_secret"],
      ["subscriptions", "subscriptions", "webhook_secret"],
      ["Subscriptions", "Subscriptions", "webhook_secret"],
      ["peer_configs", "peer_configs", "shared_secret"],
      ["PeerConfig", "PeerConfig", "shared_secret"],
      ["peerConfig", "peerConfig", "shared_secret"],
      ["webhook_subscription", "webhook_subscription", "webhook_secret"],
      ["peer", "peer", "shared_secret"],
    ])("refuses a structured-store source declared as %s", async (_label, entityType, field) => {
      const value = unique("zqxspelled");
      const id = unique("spelled-");
      // Several spellings resolve to the peer type, so these rows are removed too.
      storedPeerIds.push(id);
      const { source_id } = await storeStructured({
        entity_type: entityType,
        title: id,
        peer_id: id,
        subscription_id: id,
        [field]: value,
      });
      const res = await request("GET", `/sources/${source_id}/content`);
      expect(res.status, res.text.slice(0, 300)).toBe(403);
      expect(res.text).toContain("SOURCE_CONTENT_WITHHELD");
      expect(res.text).not.toContain(value);
    });
  });

  describe("a record with no name but the secret", () => {
    async function withLogs<T>(run: () => Promise<T>): Promise<{ result: T; logs: string }> {
      const lines: string[] = [];
      const spies = (["debug", "log", "info", "warn", "error"] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
          lines.push(parts.map((part) => String(part)).join(" "));
        })
      );
      try {
        const result = await run();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { result, logs: lines.join("\n") };
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
    }

    it.each([
      ["subscription", "webhook_secret"],
      ["peer_config", "shared_secret"],
    ])("keeps the id as the name after correcting a missing %s", async (entityType, field) => {
      const value = unique("zqxunnamed");
      const id = `ent_${randomBytes(12).toString("hex")}`;
      try {
        const { result, logs } = await withLogs(async () => {
          const answers: string[] = [];
          // Twice, since a second correction is what would record an alias.
          for (const next of [value, unique("zqxunnamed")]) {
            const res = await request("POST", "/correct", {
              entity_id: id,
              entity_type: entityType,
              field,
              value: next,
              idempotency_key: unique("unnamed-"),
            });
            expect(res.status, res.text.slice(0, 300)).toBe(200);
            answers.push(res.text);
          }
          const read = await request("GET", `/entities/${id}`);
          expect(read.status, read.text.slice(0, 300)).toBe(200);
          answers.push(read.text);
          return answers;
        });
        const row = (await (await getDb())
          .prepare("SELECT canonical_name, aliases FROM entities WHERE id = ?")
          .get(id)) as { canonical_name: string; aliases: unknown } | undefined;

        expect((JSON.parse(result[2]!) as { canonical_name: string }).canonical_name).toBe(id);
        expect(String(row?.aliases ?? "")).not.toContain("zqxunnamed");
        expect(result.join("\n")).not.toContain("zqxunnamed");
        expect(logs).not.toContain("zqxunnamed");
      } finally {
        // A peer row counts toward the peer limit, so it is removed.
        for (const table of ["entity_snapshots", "observations"] as const) {
          await db.from(table).delete().eq("entity_id", id);
        }
        await db.from("entities").delete().eq("id", id);
      }
    });

    it.each([
      ["subscription", "webhook_secret"],
      ["peer_config", "shared_secret"],
    ])("refuses to store a %s named by nothing else", async (entityType, field) => {
      const value = unique("zqxnameless");
      const { result, logs } = await withLogs(() =>
        request("POST", "/store", {
          entities: [{ entity_type: entityType, [field]: value }],
          idempotency_key: unique("nameless-"),
        })
      );
      expect(result.status, result.text.slice(0, 300)).toBe(400);
      expect(result.text).not.toContain(value);
      expect(logs).not.toContain(value);
    });
  });

  describe("request logs", () => {
    function capture() {
      const lines: string[] = [];
      const keep = (...parts: unknown[]) => {
        lines.push(parts.map((part) => String(part)).join(" "));
      };
      const spies = (["debug", "log", "info", "warn", "error"] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation(keep)
      );
      return {
        text: () => lines.join("\n"),
        restore: () => spies.forEach((spy) => spy.mockRestore()),
      };
    }

    async function logged(run: () => Promise<unknown>): Promise<string> {
      const logs = capture();
      try {
        await run();
        // Loggers run before the response is sent; this covers trailing lines.
        await new Promise((resolve) => setTimeout(resolve, 20));
        return logs.text();
      } finally {
        logs.restore();
      }
    }

    function expectRedacted(label: string, text: string, value: string): void {
      expect(text.includes(value), `${label} logged a signing secret`).toBe(false);
      expect(text, `${label} did not log the request`).toContain("[REDACTED]");
    }

    it("redacts values named by key, field row or change list", async () => {
      const value = unique("zqxlogged");
      const change = { field: "webhook_secret", value };
      const reusedKey = unique("log-store-");
      await ok("POST", "/store", {
        entities: [subscriptionRecord(unique("zqxfirstwrite"))],
        idempotency_key: reusedKey,
      });
      const cases: Array<[string, string, unknown]> = [
        [
          "correct",
          "/correct",
          {
            entity_id: entityId,
            entity_type: "subscription",
            ...change,
            value: SIGNING,
            idempotency_key: unique("log-ok-"),
          },
        ],
        ["correct, invalid request", "/correct", { ...change, entity_id: entityId }],
        [
          "correct, stale version",
          "/correct",
          {
            entity_id: entityId,
            entity_type: "subscription",
            ...change,
            expected_version: "2000-01-01T00:00:00.000Z",
            idempotency_key: unique("log-stale-"),
          },
        ],
        ["batch correct", `/entities/${entityId}/batch_correct`, { changes: [null, change] }],
        [
          "store, key reused with other content",
          "/store",
          {
            entities: [{ entity_type: "subscription", webhook_secret: value }],
            idempotency_key: reusedKey,
          },
        ],
        ["query", "/entities/query", { snapshot_filters: { webhook_secret: { op: "eq", value } } }],
        [
          "field rows as a JSON string",
          "/correct",
          { value: JSON.stringify([change]), entity_id: entityId },
        ],
      ];
      for (const [label, route, body] of cases) {
        const sent = label === "correct" ? SIGNING : value;
        const text = await logged(() => request("POST", route, body));
        // A refused query is not echoed in any line.
        if (label === "query") {
          expect(text.includes(sent), `${label} logged a signing secret`).toBe(false);
        } else {
          expectRedacted(label, text, sent);
        }
      }
    });

    it("redacts them when a correction transaction fails", async () => {
      const value = unique("zqxtxlogged");
      const module = await import("../../src/services/correction_transaction.js");
      const spy = vi
        .spyOn(module, "applyCorrectionTransaction")
        .mockRejectedValue(new Error("write failed"));
      try {
        const text = await logged(() =>
          request("POST", "/corrections/transaction", {
            idempotency_key: unique("log-tx-"),
            entities: [
              {
                entity_id: entityId,
                entity_type: "subscription",
                expected_observation_count: 1,
                expected_snapshot: {},
                changes: [{ field: "webhook_secret", value }],
              },
            ],
          })
        );
        expectRedacted("correction transaction", text, value);
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it("does not log them from the MCP write tools", async () => {
      const value = unique("zqxmcplogged");
      const text = await logged(async () => {
        await tool("correct", {
          entity_id: entityId,
          entity_type: "subscription",
          field: "webhook_secret",
          value: SIGNING,
          idempotency_key: unique("log-mcp-"),
        });
        await tool("correct", {
          entity_id: entityId,
          entity_type: "subscription",
          field: "webhook_secret",
          value,
          expected_version: "2000-01-01T00:00:00.000Z",
          idempotency_key: unique("log-mcp-stale-"),
        }).catch(() => undefined);
      });
      expect(text).not.toContain(SIGNING);
      expect(text.split("\n").filter((line) => line.includes(value))).toEqual([]);
    });
  });

  it("refuses a transaction precondition on the field, over REST and MCP", async () => {
    const guess = unique("zqxguess");
    const body = {
      idempotency_key: unique("precondition-"),
      entities: [
        {
          entity_id: entityId,
          entity_type: "subscription",
          expected_observation_count: 1,
          expected_snapshot: { webhook_secret: guess },
          changes: [],
        },
      ],
    };
    const res = await request("POST", "/corrections/transaction", body);
    expect(res.status, res.text.slice(0, 300)).toBe(400);
    expect(res.text).toContain("INVALID_QUERY_FIELD");
    expect(res.text).toContain("subscription_id");
    expect(res.text).not.toContain(SIGNING);

    await expect(tool("correct_transaction", body)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      data: { code: "INVALID_QUERY_FIELD", field: "webhook_secret" },
    });
  });

  it("answers a refused query with an invalid-params error over MCP", async () => {
    await expect(
      tool("retrieve_entities", { sort_by: "snapshot.webhook_secret" })
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  it("refuses a supplied secret too short for name matching to protect, over REST and MCP", async () => {
    const short = "a1b2c";
    const subscribe = {
      entity_types: [unique("watched_")],
      delivery_method: "webhook",
      webhook_url: "http://127.0.0.1:9/hook",
      webhook_secret: short,
    };
    const rest = await request("POST", "/subscribe", subscribe);
    expect(rest.status).toBe(400);
    expect(rest.text).not.toContain(short);
    await expect(tool("subscribe", subscribe)).rejects.toThrow();
    const peer = await request("POST", "/peers", {
      peer_id: unique("peer_"),
      peer_name: "Short secret",
      peer_url: "http://127.0.0.1:9",
      direction: "push",
      entity_types: ["note"],
      sync_scope: "all",
      auth_method: "shared_secret",
      conflict_strategy: "last_write_wins",
      shared_secret: short,
    });
    expect(peer.status).toBe(400);
    expect(peer.text).not.toContain(short);
  });

  it("refuses the field in a direct entity query", async () => {
    await expect(
      queryEntities({
        userId: USER_ID,
        snapshotFilters: { webhook_secret: { op: "eq", value: SIGNING } },
      } as never)
    ).rejects.toBeInstanceOf(SecretFieldQueryError);
  });

  it("does not write the value into stored search text", async () => {
    const row = (await (await getDb())
      .prepare("SELECT search_text FROM entity_snapshots WHERE entity_id = ?")
      .get(entityId)) as { search_text: string | null } | undefined;
    const searchText = String(row?.search_text);
    expect(searchText).toContain("webhook url");
    expect(searchText).not.toContain(SIGNING.toLowerCase());
  });

  it("does not match it through a type's identity search fields", async () => {
    const entityType = `identified_record_${RUN}`;
    const secret = unique("zqxidentity");
    const label = unique("zqxlabel");
    await ok("POST", "/register_schema", {
      entity_type: entityType,
      schema_definition: {
        fields: {
          title: { type: "string" },
          label: { type: "string" },
          shared_secret: { type: "string" },
        },
        canonical_name_fields: ["title"],
        identity_search_fields: ["label", "shared_secret"],
      },
      reducer_config: {
        merge_policies: {
          title: { strategy: "last_write" },
          label: { strategy: "last_write" },
          shared_secret: { strategy: "last_write" },
        },
      },
      activate: true,
    });
    const stored = await storeStructured({
      entity_type: entityType,
      title: `identified ${RUN}`,
      label,
      shared_secret: secret,
    });
    const id = stored.entities[0]!.entity_id;
    const lookup = async (identifier: string) =>
      (
        await request("POST", "/retrieve_entity_by_identifier", {
          identifier,
          entity_type: entityType,
        })
      ).text;
    expect(await lookup(label)).toContain(id);
    expect(await lookup(secret)).not.toContain(id);
  });

  it("omits it from the local database read", async () => {
    // The column reads back as JSON text there; hand the reader a parsed
    // object so that the rule on that path is exercised.
    const prepare = AsyncSqliteDatabase.prototype.prepare;
    const spy = vi.spyOn(AsyncSqliteDatabase.prototype, "prepare").mockImplementation(function (
      this: AsyncSqliteDatabase,
      sql: string
    ) {
      const statement = prepare.call(this, sql);
      if (!sql.startsWith("SELECT snapshot FROM entity_snapshots")) return statement;
      return {
        get: async (...args: unknown[]) => {
          const row = (await statement.get(...args)) as { snapshot: string };
          return { snapshot: JSON.parse(row.snapshot) as unknown };
        },
      } as never;
    });
    try {
      const record = await getEntityFromLocalDb(path.resolve("."), "dev", USER_ID, entityId);
      expect(record?.snapshot).toMatchObject({ delivery_method: "webhook" });
      expect(JSON.stringify(record)).not.toContain(SIGNING);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses the local database read when the stored values cannot be looked up", async () => {
    // Make the supporting lookup itself fail, not the read of the record.
    const prepare = AsyncSqliteDatabase.prototype.prepare;
    const spy = vi.spyOn(AsyncSqliteDatabase.prototype, "prepare").mockImplementation(function (
      this: AsyncSqliteDatabase,
      sql: string
    ) {
      if (sql.startsWith("SELECT entity_id, snapshot AS data FROM entity_snapshots")) {
        return {
          all: async () => {
            throw new Error("database is locked");
          },
        } as never;
      }
      return prepare.call(this, sql);
    });
    try {
      await expect(
        getEntityFromLocalDb(path.resolve("."), "dev", USER_ID, entityId)
      ).rejects.toThrow("database is locked");
    } finally {
      spy.mockRestore();
    }
  });

  it("applies the rule to resources that are not entity records", async () => {
    const value = unique("zqxresource");
    const handlers = server as unknown as Record<string, () => Promise<unknown>>;
    const spies = ["handleSource", "handleSourceCollection", "handleEntityTypes"].map((name) =>
      vi.spyOn(handlers, name).mockResolvedValue({ marker: name, shared_secret: value })
    );
    const client = new Client({ name: "resource-check", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const mcp = (server as unknown as { mcpServer: { connect: (t: unknown) => Promise<void> } })
      .mcpServer;
    await mcp.connect(serverSide);
    await client.connect(clientSide);
    try {
      for (const [uri, marker] of [
        ["neotoma://source/any", "handleSource"],
        ["neotoma://sources", "handleSourceCollection"],
        ["neotoma://entity_types", "handleEntityTypes"],
      ] as const) {
        const text = JSON.stringify(await client.readResource({ uri }));
        expect(text, uri).toContain(marker);
        expect(text, uri).not.toContain(value);
      }
    } finally {
      await client.close();
      spies.forEach((spy) => spy.mockRestore());
    }
  });
});
