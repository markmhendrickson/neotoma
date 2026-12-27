/**
 * Signing secrets cannot be used to search, filter, sort or match, other
 * credential fields follow the same rule, and type definitions keep listing
 * the field names. Synthetic sentinels only.
 */

import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app } from "../../src/actions.js";
import { deleteTestPeers } from "../helpers/delete_test_peers.js";
import { NeotomaServer } from "../../src/server.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { seedSubscriptionSchema } from "../../src/services/subscriptions/seed_schema.js";
import { listPeersWithSecrets } from "../../src/services/sync/peer_ops.js";

const USER_ID = LOCAL_DEV_USER_ID;
const unique = (prefix: string) => `${prefix}${randomBytes(12).toString("hex")}`;

const SIGNING = unique("zqxsigning");
const PEER = unique("zqxpeer");
const MARKER = unique("zqxmarker");

describe("signing secrets in queries", () => {
  let api: Server;
  let apiBase: string;
  let server: NeotomaServer;
  let subscriptionEntityId: string;
  let subscriptionId: string;
  let peerEntityId: string;
  const peerId = unique("peer");
  const mcpPeerId = unique("peer");

  const peer = {
    peer_id: peerId,
    peer_name: "sample peer",
    peer_url: "http://127.0.0.1:9",
    direction: "push",
    entity_types: ["note"],
    sync_scope: "all",
    auth_method: "shared_secret",
    conflict_strategy: "last_write_wins",
    shared_secret: PEER,
  };
  let peerResponse: { entity_id: string; shared_secret: string };

  async function request(method: string, route: string, body?: unknown) {
    const res = await fetch(`${apiBase}${route}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, text: await res.text() };
  }

  async function ok(method: string, route: string, body?: unknown): Promise<string> {
    const res = await request(method, route, body);
    expect(res.status, `${method} ${route}: ${res.text.slice(0, 300)}`).toBeLessThan(300);
    return res.text;
  }

  async function tool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await server.executeToolForCli(name, args, USER_ID);
    return result.content.map((part) => part.text).join("\n");
  }

  function resultIds(text: string): string[] {
    const parsed = JSON.parse(text) as { entities: Array<{ entity_id?: string; id?: string }> };
    return parsed.entities.map((row) => row.entity_id ?? row.id ?? "");
  }

  beforeAll(async () => {
    await seedSubscriptionSchema();
    api = createServer(app);
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    apiBase = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    server = new NeotomaServer();
    (server as unknown as Record<string, unknown>).authenticatedUserId = USER_ID;

    const created = JSON.parse(
      await ok("POST", "/subscribe", {
        entity_types: [unique("watched_")],
        delivery_method: "webhook",
        webhook_url: `http://127.0.0.1:9/${MARKER}`,
        webhook_secret: SIGNING,
      })
    ) as { entity_id: string; subscription_id: string };
    subscriptionEntityId = created.entity_id;
    subscriptionId = created.subscription_id;

    peerResponse = JSON.parse(await ok("POST", "/peers", peer)) as typeof peerResponse;
    peerEntityId = peerResponse.entity_id;
  });

  afterAll(async () => {
    // Removed here so a failing assertion does not leave peers behind.
    for (const id of [peerId, mcpPeerId]) {
      await tool("remove_peer", { peer_id: id }).catch(() => undefined);
    }
    await deleteTestPeers([peerId, mcpPeerId]);
    if (subscriptionId) await ok("POST", "/unsubscribe", { subscription_id: subscriptionId });
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });

  it("returns a peer secret once on creation and omits it from reads", async () => {
    expect(peerResponse.shared_secret).toBe(PEER);

    const read = await ok("GET", `/entities/${peerEntityId}`);
    expect(read).toContain("sample peer");
    expect(read).not.toContain(PEER);
    expect(await tool("retrieve_entity_snapshot", { entity_id: peerEntityId })).not.toContain(PEER);
    const stored = await listPeersWithSecrets(USER_ID);
    expect(stored.find((peer) => peer.peer_id === peerId)?.shared_secret).toBe(PEER);

    const mcpSecret = unique("zqxmcppeer");
    const viaTool = await tool("add_peer", {
      peer_id: mcpPeerId,
      peer_name: "sample tool peer",
      peer_url: "http://127.0.0.1:9",
      direction: "push",
      entity_types: ["note"],
      sync_scope: "all",
      auth_method: "shared_secret",
      conflict_strategy: "last_write_wins",
      shared_secret: mcpSecret,
    });
    expect((JSON.parse(viaTool) as { shared_secret: string }).shared_secret).toBe(mcpSecret);
  });

  it("never matches a stored secret in free-text search", async () => {
    expect(await ok("GET", `/entities/${peerEntityId}`)).toContain("sample peer");
    // Control: the same search does find the record by its other content.
    expect(
      resultIds(await ok("POST", "/entities/query", { search: MARKER, include_snapshots: true }))
    ).toContain(subscriptionEntityId);

    const cases: Array<[string, string]> = [
      [SIGNING, subscriptionEntityId],
      [PEER, peerEntityId],
    ];
    for (const [value, id] of cases) {
      for (const search of [value, value.slice(0, 16)]) {
        const query = await request("POST", "/entities/query", { search });
        expect(query.status, query.text.slice(0, 300)).toBe(200);
        expect(resultIds(query.text)).not.toContain(id);
        expect(resultIds(await tool("retrieve_entities", { search }))).not.toContain(id);
      }
      const lookup = await request("POST", "/retrieve_entity_by_identifier", {
        identifier: value,
      });
      expect(lookup.status, lookup.text.slice(0, 300)).toBe(200);
      expect(resultIds(lookup.text)).not.toContain(id);
    }
  });

  it.each([
    ["webhook_secret", "subscription"],
    ["shared_secret", "peer_config"],
  ])("refuses to filter, sort or match on %s", async (field, entityType) => {
    const value = field === "webhook_secret" ? SIGNING : PEER;
    const bodies: Array<[string, Record<string, unknown>]> = [];
    for (const op of ["eq", "contains", "contains_word", "gt"]) {
      bodies.push([
        "/entities/query",
        { entity_type: entityType, snapshot_filters: { [field]: { op, value } } },
      ]);
    }
    bodies.push(
      ["/entities/query", { entity_type: entityType, sort_by: `snapshot.${field}` }],
      ["/entities/query", { search: "sample", snapshot_filters: { [field]: { op: "eq", value } } }],
      [
        "/entities/query",
        {
          read_mode: "exact_identity",
          entity_type: entityType,
          snapshot_filters: { [field]: { op: "eq", value } },
        },
      ],
      ["/retrieve_entity_by_identifier", { identifier: value, by: field }]
    );
    for (const [route, body] of bodies) {
      const res = await request("POST", route, body);
      expect(res.status, `${route} ${JSON.stringify(body)}: ${res.text.slice(0, 300)}`).toBe(400);
      expect(res.text).toContain(field);
      expect(res.text).toContain("not filterable");
      expect(res.text).not.toContain(value);
      expect(res.text).not.toContain("ent_");
    }

    const calls: Array<[string, Record<string, unknown>]> = [
      [
        "retrieve_entities",
        { entity_type: entityType, snapshot_filters: { [field]: { op: "contains", value } } },
      ],
      ["retrieve_entities", { entity_type: entityType, sort_by: `snapshot.${field}` }],
      [
        "retrieve_entities",
        {
          read_mode: "exact_identity",
          entity_type: entityType,
          snapshot_filters: { [field]: { op: "eq", value } },
        },
      ],
      ["retrieve_entity_by_identifier", { identifier: value, by: field }],
      ["identify_entity_by_signals", { signals: { [field]: value } }],
    ];
    for (const [name, args] of calls) {
      await expect(tool(name, args), name).rejects.toThrow(/not filterable/);
    }
  });

  it("keeps listing the field names in type definitions", async () => {
    const schema = JSON.parse(await ok("GET", "/schemas/subscription")) as {
      schema_definition: { fields: Record<string, unknown> };
    };
    expect(Object.keys(schema.schema_definition.fields)).toContain("webhook_secret");

    const described = JSON.parse(
      await tool("describe_entity_type", { entity_type: "subscription" })
    ) as {
      field_names: string[];
      field_summary: Record<string, unknown>;
      schema_definition: { fields: Record<string, unknown> };
    };
    expect(described.field_names).toContain("webhook_secret");
    expect(Object.keys(described.field_summary)).toContain("webhook_secret");
    expect(Object.keys(described.schema_definition.fields)).toContain("webhook_secret");

    const listed = await tool("list_entity_types", { keyword: "subscription", summary: false });
    expect(listed).toContain("webhook_secret");
  });
});
