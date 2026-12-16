/** Caller-visible resolve_sync_conflict messages across HTTP, MCP, and CLI. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "../../src/db.js";
import { modernPost, toolResultJson } from "../helpers/mcp_http_modern.js";
import { execFileLocal } from "../helpers/cli_local_target.js";
import {
  callHttp,
  startOfflineServer,
  stopServer,
} from "../helpers/transport_parity_matrix.js";

let remoteBody: Record<string, unknown> = {};
vi.mock("../../src/services/net/private_host_guard.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../src/services/net/private_host_guard.js")>();
  return {
    ...original,
    isPublicFetchUrlAllowed: () => true,
    guardedFetch: async () =>
      new Response(JSON.stringify(remoteBody), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  };
});

vi.mock("../../src/embeddings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/embeddings.js")>()),
  generateEmbedding: vi.fn().mockResolvedValue(null),
}));

const TYPE = "test_sync_conflict_message_surfaces";
const expectedSourcePriority =
  "source_priority: local state is kept and replayed sync rows rank by their source priority. A correction is not displaced by priority while the current schema projects its field and the correction remains stored and associated with the entity; use prefer_remote or correct to replace it.";
const expectedPreferRemote =
  "prefer_remote: applied 1 differing field(s) from the remote snapshot as corrections: value. They hold against later writes from this peer or any importer until corrected again, while the current schema projects those fields and the corrections remain stored and associated with the entity.";

type Result = { ok: boolean; message: string; fields_applied?: string[] };

describe("resolve_sync_conflict caller messages", { timeout: 120_000 }, () => {
  let offline: Awaited<ReturnType<typeof startOfflineServer>>;
  let entityId: string;

  beforeAll(async () => {
    offline = await startOfflineServer();
    const schema = await callHttp(offline.base, "/register_schema", {
      entity_type: TYPE,
      schema_version: "1.0",
      activate: true,
      schema_definition: {
        fields: {
          label: { type: "string", required: true },
          value: { type: "string", preserveCase: true },
        },
        canonical_name_fields: ["label"],
      },
      reducer_config: {
        merge_policies: {
          label: { strategy: "last_write" },
          value: { strategy: "last_write" },
        },
      },
    });
    expect(schema.status, schema.text).toBe(200);
    const stored = await callHttp(offline.base, "/store", {
      entities: [{ entity_type: TYPE, label: randomUUID(), value: "local" }],
      idempotency_key: randomUUID(),
    });
    expect(stored.status, stored.text).toBe(200);
    entityId = (stored.json.entities as Array<{ entity_id: string }>)[0]!.entity_id;
  });

  afterAll(async () => {
    if (offline) await stopServer(offline.server);
    if (entityId) {
      const { data: observations } = await db
        .from("observations")
        .select("source_id")
        .eq("entity_id", entityId);
      const sourceIds = [
        ...new Set((observations ?? []).map((row) => row.source_id).filter(Boolean)),
      ];
      for (const table of ["timeline_events", "entity_snapshots", "raw_fragments", "observations"]) {
        await db.from(table).delete().eq("entity_id", entityId);
      }
      await db.from("entities").delete().eq("id", entityId);
      if (sourceIds.length > 0) await db.from("sources").delete().in("id", sourceIds);
    }
    await db.from("schema_registry").delete().eq("entity_type", TYPE);
  });

  async function invoke(surface: "http" | "mcp" | "cli", strategy: string): Promise<Result> {
    if (strategy === "prefer_remote") {
      remoteBody = {
        entity_type: TYPE,
        snapshot: { entity_id: entityId, value: `remote-${surface}` },
      };
    }
    const args = {
      entity_id: entityId,
      strategy,
      ...(strategy === "prefer_remote" ? { sender_peer_url: "https://remote.example" } : {}),
    };
    if (surface === "http") {
      const response = await callHttp(offline.base, "/peers/resolve_sync_conflict", args);
      expect(response.status, response.text).toBe(200);
      return response.json as unknown as Result;
    }
    if (surface === "mcp") {
      const response = await modernPost(offline.base, {
        id: 1,
        method: "tools/call",
        params: { name: "resolve_sync_conflict", arguments: args },
      });
      expect(response.status, response.text).toBe(200);
      expect(response.body?.error, response.text).toBeUndefined();
      return toolResultJson(response.body) as unknown as Result;
    }
    const result = await execFileLocal(
      process.execPath,
      [
        "./node_modules/tsx/dist/cli.mjs",
        "src/cli/bootstrap.ts",
        "--no-log-file",
        "--json",
        "--base-url",
        offline.base,
        "request",
        "--operation",
        "resolveSyncConflict",
        "--body",
        JSON.stringify(args),
      ],
      { timeout: 30_000, env: { ...process.env, NEOTOMA_FORCE_LOCAL_TRANSPORT: "false" } }
    );
    return JSON.parse(result.stdout) as Result;
  }

  for (const strategy of ["source_priority", "prefer_remote"] as const) {
    for (const surface of ["http", "mcp", "cli"] as const) {
      it(`${surface} returns the ${strategy} correction message`, async () => {
        const result = await invoke(surface, strategy);
        expect(result.ok).toBe(true);
        expect(result.message).toBe(
          strategy === "source_priority" ? expectedSourcePriority : expectedPreferRemote
        );
        expect(result.message).not.toMatch(/both sides|preserv(?:e|ed)|immutable/i);
        if (strategy === "prefer_remote") {
          expect(result.fields_applied).toEqual(["value"]);
          const snapshot = await callHttp(offline.base, "/get_entity_snapshot", {
            entity_id: entityId,
          });
          expect(snapshot.status, snapshot.text).toBe(200);
          expect((snapshot.json.snapshot as Record<string, unknown>).value).toBe(`remote-${surface}`);
        }
      });
    }
  }
});
