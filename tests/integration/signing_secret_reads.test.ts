/**
 * Signing secrets are shown once when created and are not returned by later
 * reads. Drives the real Express app and the real NeotomaServer with a
 * synthetic sentinel, and checks that internal delivery signing still works.
 */

import { createHmac } from "node:crypto";
import * as fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app } from "../../src/actions.js";
import { NeotomaServer } from "../../src/server.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { exportMemory } from "../../src/services/memory_export.js";
import { exportEntitySnapshots } from "../../src/services/snapshot_export.js";
import { installSubscriptionBridge } from "../../src/services/subscriptions/install_subscription_bridge.js";
import { seedSubscriptionSchema } from "../../src/services/subscriptions/seed_schema.js";

const USER_ID = LOCAL_DEV_USER_ID;
const RUN = `${Date.now()}`;
const SENTINEL = `sentinel-signing-value-${RUN}-aaaa`;
const CORRECTED = `sentinel-signing-value-${RUN}-bbbb`;
const MCP_SENTINEL = `sentinel-signing-value-${RUN}-cccc`;
const ESCAPED = `sentinel-signing-value-${RUN}-dddd`;
const ALL = [SENTINEL, CORRECTED, MCP_SENTINEL, ESCAPED];
const WATCHED_TYPE = `test_signing_watch_${RUN}`;

interface Delivery {
  body: string;
  signature: string;
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}

function expectNoSentinel(label: string, text: string): void {
  for (const value of ALL) {
    expect(text.includes(value), `${label} returned a signing secret`).toBe(false);
  }
}

describe("signing secrets on later reads", () => {
  let api: Server;
  let apiBase: string;
  let receiver: Server;
  let receiverBase: string;
  const deliveries: Delivery[] = [];
  let server: NeotomaServer;
  let entityId: string;
  let subscriptionId: string;
  let relatedId: string;
  let createdBody: string;

  async function http(method: string, route: string, body?: unknown): Promise<string> {
    const res = await fetch(`${apiBase}${route}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    expect(res.status, `${method} ${route}: ${text.slice(0, 300)}`).toBeLessThan(300);
    return text;
  }

  async function tool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await server.executeToolForCli(name, args, USER_ID);
    return result.content.map((part) => part.text).join("\n");
  }

  async function waitForDelivery(count: number): Promise<void> {
    for (let i = 0; i < 200 && deliveries.length < count; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(deliveries.length).toBeGreaterThanOrEqual(count);
  }

  async function storeWatched(label: string): Promise<void> {
    await http("POST", "/store", {
      entities: [{ entity_type: WATCHED_TYPE, label }],
      idempotency_key: `watched-${label}-${RUN}`,
    });
  }

  const priorRealStorage = process.env.NEOTOMA_TEST_REAL_STORAGE;

  beforeAll(async () => {
    // Stored source bytes are asserted on, so write them for real.
    process.env.NEOTOMA_TEST_REAL_STORAGE = "1";
    await seedSubscriptionSchema();
    installSubscriptionBridge();
    api = createServer(app);
    apiBase = await listen(api);
    receiver = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        deliveries.push({ body, signature: String(req.headers["x-neotoma-signature-256"]) });
        res.statusCode = 204;
        res.end();
      });
    });
    receiverBase = await listen(receiver);
    server = new NeotomaServer();
    (server as unknown as Record<string, unknown>).authenticatedUserId = USER_ID;

    createdBody = await http("POST", "/subscribe", {
      entity_types: [WATCHED_TYPE],
      delivery_method: "webhook",
      webhook_url: `${receiverBase}/hook`,
      webhook_secret: SENTINEL,
    });
    const created = JSON.parse(createdBody) as { entity_id: string; subscription_id: string };
    entityId = created.entity_id;
    subscriptionId = created.subscription_id;

    // A second record pointing at the subscription, so that reads made from
    // its side have to return the subscription.
    const related = JSON.parse(
      await http("POST", "/store", {
        entities: [{ entity_type: WATCHED_TYPE, label: "related" }],
        idempotency_key: `related-${RUN}`,
      })
    ) as { entities: Array<{ entity_id: string }> };
    relatedId = related.entities[0]!.entity_id;
    await http("POST", "/create_relationship", {
      relationship_type: "REFERS_TO",
      source_entity_id: relatedId,
      target_entity_id: entityId,
    });
  });

  afterAll(async () => {
    if (priorRealStorage === undefined) delete process.env.NEOTOMA_TEST_REAL_STORAGE;
    else process.env.NEOTOMA_TEST_REAL_STORAGE = priorRealStorage;
    if (subscriptionId) await http("POST", "/unsubscribe", { subscription_id: subscriptionId });
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  });

  it("returns the secret once, in the REST creation response", () => {
    expect((JSON.parse(createdBody) as { webhook_secret: string }).webhook_secret).toBe(SENTINEL);
  });

  it("omits it from every REST read", async () => {
    const reads: Array<[string, string, unknown?]> = [
      ["GET", `/entities/${entityId}`],
      ["GET", `/entities/${entityId}/markdown`],
      ["GET", `/entities/${entityId}/observations`],
      ["GET", `/entities/${entityId}/relationships`],
      ["GET", "/observations?limit=50"],
      ["GET", "/sources?limit=50"],
      ["GET", "/timeline?limit=50"],
      ["GET", "/record_activity?limit=50"],
      ["POST", "/entities/query", { entity_type: "subscription", include_snapshots: true }],
      ["POST", "/entities/query", { entity_ids: [entityId], include_snapshots: true }],
      ["POST", "/get_entity_snapshot", { entity_id: entityId }],
      ["POST", "/get_field_provenance", { entity_id: entityId, field: "webhook_secret" }],
      ["POST", "/observations/query", { entity_id: entityId }],
      ["POST", "/retrieve_related_entities", { entity_id: entityId }],
      ["POST", "/retrieve_graph_neighborhood", { node_id: entityId }],
      ["POST", "/retrieve_entity_by_identifier", { identifier: subscriptionId }],
    ];
    for (const [method, route, body] of reads) {
      const res = await fetch(`${apiBase}${route}`, {
        method,
        headers: { "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      // A route that does not answer 200 would make the check below vacuous.
      expect(res.status, `${method} ${route}: ${text.slice(0, 300)}`).toBe(200);
      expectNoSentinel(`${method} ${route}`, text);
    }
    const snapshot = await http("GET", `/entities/${entityId}`);
    expect(snapshot).toContain(subscriptionId);

    const fromRelated: Array<[string, string, unknown, string]> = [
      ["GET", `/entities/${relatedId}/relationships`, undefined, entityId],
      ["POST", "/retrieve_related_entities", { entity_id: relatedId }, subscriptionId],
      ["POST", "/retrieve_graph_neighborhood", { node_id: relatedId }, entityId],
    ];
    for (const [method, route, body, present] of fromRelated) {
      const text = await http(method, route, body);
      expect(text, `${method} ${route}`).toContain(present);
      expectNoSentinel(`${method} ${route}`, text);
    }
  });

  it("omits a field named with JSON escapes inside a stored JSON string", async () => {
    // The escape for "w" means the name never appears as plain text in the stored string.
    const stored = JSON.parse(
      await http("POST", "/store", {
        entities: [
          {
            entity_type: WATCHED_TYPE,
            label: "escaped",
            value: `{"\\u0077ebhook_secret":"${ESCAPED}","note":"kept"}`,
            fields: `{"\\u0077ebhook_secret":"${ESCAPED}"}`,
          },
        ],
        idempotency_key: `escaped-${RUN}`,
      })
    ) as { entities: Array<{ entity_id: string }> };
    const id = stored.entities[0]!.entity_id;
    const reads: Array<[string, string, unknown?]> = [
      ["GET", `/entities/${id}`],
      ["GET", `/entities/${id}/markdown`],
      ["GET", `/entities/${id}/observations`],
      ["POST", "/entities/query", { entity_ids: [id], include_snapshots: true }],
      ["POST", "/get_entity_snapshot", { entity_id: id }],
      ["POST", "/observations/query", { entity_id: id }],
    ];
    for (const [method, route, body] of reads) {
      expectNoSentinel(`${method} ${route}`, await http(method, route, body));
    }
    expectNoSentinel(
      "retrieve_entity_snapshot",
      await tool("retrieve_entity_snapshot", { entity_id: id })
    );
  });

  it("refuses the stored source download for the subscription", async () => {
    const observations = JSON.parse(await http("GET", `/entities/${entityId}/observations`)) as {
      observations: Array<{ source_id: string | null }>;
    };
    const sourceIds = [
      ...new Set(observations.observations.map((row) => row.source_id).filter(Boolean)),
    ];
    expect(sourceIds.length).toBeGreaterThan(0);
    let refused = 0;
    for (const id of sourceIds) {
      const res = await fetch(`${apiBase}/sources/${id}/content`);
      const text = await res.text();
      if (res.status === 403 && text.includes("SOURCE_CONTENT_WITHHELD")) refused++;
      expectNoSentinel("source content", text);
    }
    expect(refused).toBeGreaterThan(0);
  });

  it("omits it from MCP tool output and resources", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["retrieve_entity_snapshot", { entity_id: entityId }],
      ["retrieve_entity_snapshot", { entity_id: entityId, format: "json" }],
      ["retrieve_entities", { entity_type: "subscription", include_snapshots: true }],
      ["list_observations", { entity_id: entityId }],
      ["retrieve_field_provenance", { entity_id: entityId, field: "webhook_secret" }],
      ["retrieve_related_entities", { entity_id: entityId }],
      ["retrieve_graph_neighborhood", { node_id: entityId }],
      ["retrieve_entity_by_identifier", { identifier: subscriptionId }],
      ["list_timeline_events", { limit: 50 }],
      ["list_recent_changes", { limit: 50 }],
    ];
    for (const [name, args] of calls) {
      expectNoSentinel(name, await tool(name, args));
    }
    const fromRelated: Array<[string, Record<string, unknown>, string]> = [
      ["retrieve_related_entities", { entity_id: relatedId }, subscriptionId],
      ["retrieve_graph_neighborhood", { node_id: relatedId }, entityId],
    ];
    for (const [name, args, present] of fromRelated) {
      const text = await tool(name, args);
      expect(text, name).toContain(present);
      expectNoSentinel(name, text);
    }
    expect(await tool("retrieve_entity_snapshot", { entity_id: entityId })).toContain(
      "webhook_url"
    );

    const client = new Client({ name: "read-check", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const mcp = (server as unknown as { mcpServer: { connect: (t: unknown) => Promise<void> } })
      .mcpServer;
    await mcp.connect(serverSide);
    await client.connect(clientSide);
    for (const uri of [
      `neotoma://entity/${entityId}`,
      `neotoma://entity/${entityId}/observations`,
      "neotoma://entities/subscription",
    ]) {
      expectNoSentinel(uri, JSON.stringify(await client.readResource({ uri })));
    }
    await client.close();
  });

  it("omits it from file exports", async () => {
    const exported = JSON.stringify(
      await exportEntitySnapshots({ user_id: USER_ID, entity_types: ["subscription"] })
    );
    expect(exported).toContain(subscriptionId);
    expectNoSentinel("snapshot export", exported);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "signing-export-"));
    const file = path.join(dir, "MEMORY.md");
    await exportMemory({
      path: file,
      user_id: USER_ID,
      include_types: ["subscription"],
      include_bookkeeping: true,
      limit_lines: 100000,
    });
    const text = await fs.readFile(file, "utf8");
    expect(text).toContain("webhook_url");
    expectNoSentinel("memory export", text);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("still signs deliveries with the stored value", async () => {
    await storeWatched("first");
    await waitForDelivery(1);
    const delivery = deliveries[0]!;
    const expected = createHmac("sha256", SENTINEL).update(delivery.body).digest("hex");
    expect(delivery.signature).toBe(`sha256=${expected}`);
  });

  it("omits a corrected value from the response and later reads, and signs with it", async () => {
    const response = await http("POST", "/correct", {
      entity_id: entityId,
      entity_type: "subscription",
      field: "webhook_secret",
      value: CORRECTED,
      idempotency_key: `signing-correct-${RUN}`,
    });
    expectNoSentinel("correct response", response);
    expectNoSentinel("entity after correction", await http("GET", `/entities/${entityId}`));
    expectNoSentinel(
      "observations after correction",
      await http("GET", `/entities/${entityId}/observations`)
    );

    await new Promise((resolve) => setTimeout(resolve, 200));
    const before = deliveries.length;
    await storeWatched("second");
    await waitForDelivery(before + 1);
    const delivery = deliveries[deliveries.length - 1]!;
    const expected = createHmac("sha256", CORRECTED).update(delivery.body).digest("hex");
    expect(delivery.signature).toBe(`sha256=${expected}`);
  });

  it("returns it once from the MCP creation tool and omits it from the store echo", async () => {
    const created = JSON.parse(
      await tool("subscribe", {
        entity_types: [`${WATCHED_TYPE}_mcp`],
        delivery_method: "webhook",
        webhook_url: `${receiverBase}/mcp-hook`,
        webhook_secret: MCP_SENTINEL,
      })
    ) as { webhook_secret: string; entity_id: string; subscription_id: string };
    expect(created.webhook_secret).toBe(MCP_SENTINEL);
    expectNoSentinel(
      "snapshot after MCP create",
      await tool("retrieve_entity_snapshot", { entity_id: created.entity_id, format: "json" })
    );

    const echo = await tool("store", {
      user_id: USER_ID,
      idempotency_key: `signing-echo-${RUN}`,
      entities: [
        {
          entity_type: "subscription",
          subscription_id: `echo-${RUN}`,
          delivery_method: "sse",
          webhook_secret: MCP_SENTINEL,
          active: false,
          created_at: new Date().toISOString(),
        },
      ],
    });
    expectNoSentinel("MCP store echo", echo);
    await tool("unsubscribe", { subscription_id: created.subscription_id });
  });
});
