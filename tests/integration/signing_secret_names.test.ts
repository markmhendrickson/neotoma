/**
 * Stored names and aliases that contain a withheld value are not returned, and
 * stored sources without a recognized file upload method are checked before
 * download. Synthetic values only.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app } from "../../src/actions.js";
import { getEntityFromLocalDb } from "../../src/cli/index.js";
import { db } from "../../src/db.js";
import { getDb } from "../../src/repositories/db/connection.js";
import { NeotomaServer } from "../../src/server.js";
import {
  getMirrorConfig,
  mirrorEntity,
  removeMirrorEntity,
} from "../../src/services/canonical_mirror.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { exportMemory } from "../../src/services/memory_export.js";
import { withholdLocalRows } from "../../src/services/secret_names.js";
import { exportEntitySnapshots } from "../../src/services/snapshot_export.js";

const USER_ID = LOCAL_DEV_USER_ID;
const RUN = randomBytes(6).toString("hex");
const unique = (prefix: string) => `${prefix}${randomBytes(12).toString("hex")}`;
const TYPE = `test_named_record_${RUN}`;
/** Current value of the field, and an earlier one kept only in an observation. */
const CURRENT = unique("zqxcurrent");
const EARLIER = unique("zqxearlier");
const LABEL = unique("plainlabel");

describe("stored names that contain a withheld value", () => {
  let api: Server;
  let apiBase: string;
  let server: NeotomaServer;
  let entityId: string;
  let earlierId: string;
  const priorRealStorage = process.env.NEOTOMA_TEST_REAL_STORAGE;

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

  function expectWithheld(label: string, text: string): void {
    for (const value of [CURRENT, EARLIER]) {
      expect(text.toLowerCase().includes(value), `${label} returned a withheld value`).toBe(false);
    }
  }

  async function storeRecord(label: string, secret: string): Promise<string> {
    const stored = JSON.parse(
      await ok("POST", "/store", {
        entities: [{ entity_type: TYPE, name: label, webhook_secret: secret }],
        idempotency_key: unique("named-"),
      })
    ) as { entities: Array<{ entity_id: string }> };
    return stored.entities[0]!.entity_id;
  }

  /** Put a name and alias in place the way an earlier release could store them. */
  async function rename(id: string, secret: string): Promise<void> {
    const { error } = await db
      .from("entities")
      .update({
        canonical_name: `${LABEL} ${secret}`,
        aliases: [`former ${secret}`, `${LABEL} plain alias`],
      })
      .eq("id", id);
    expect(error).toBeNull();
  }

  beforeAll(async () => {
    process.env.NEOTOMA_TEST_REAL_STORAGE = "1";
    api = createServer(app);
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    apiBase = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    server = new NeotomaServer();
    (server as unknown as Record<string, unknown>).authenticatedUserId = USER_ID;

    entityId = await storeRecord(unique("first"), CURRENT);
    await rename(entityId, CURRENT);
    // Two stores of one record: the earlier value stays only in an observation.
    const second = unique("second");
    earlierId = await storeRecord(second, EARLIER);
    expect(await storeRecord(second, unique("zqxreplaced"))).toBe(earlierId);
    await rename(earlierId, EARLIER);
  });

  afterAll(async () => {
    if (priorRealStorage === undefined) delete process.env.NEOTOMA_TEST_REAL_STORAGE;
    else process.env.NEOTOMA_TEST_REAL_STORAGE = priorRealStorage;
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });

  it("returns a stand-in name over REST, with or without fields", async () => {
    for (const id of [entityId, earlierId]) {
      const detail = await ok("GET", `/entities/${id}`);
      expectWithheld("entity detail", detail);
      expect(detail).toContain(`${TYPE} ${id.slice(-8)}`);
    }
    for (const include_snapshots of [true, false]) {
      const listed = await ok("POST", "/entities/query", {
        entity_type: TYPE,
        include_snapshots,
      });
      expect(listed).toContain(entityId);
      expect(listed).toContain(earlierId);
      expectWithheld("entity query", listed);
    }
  });

  it("returns a stand-in name over MCP", async () => {
    for (const [name, args] of [
      ["retrieve_entity_snapshot", { entity_id: entityId }],
      ["retrieve_entities", { entity_type: TYPE, include_snapshots: false, user_id: USER_ID }],
    ] as const) {
      const text = await tool(name, args);
      expect(text).toContain(entityId);
      expectWithheld(name, text);
    }
  });

  it("does not match a record by such a name or alias", async () => {
    for (const [id, value] of [
      [entityId, CURRENT],
      [earlierId, EARLIER],
    ] as const) {
      for (const body of [
        { identifier: value },
        { identifier: value, entity_type: TYPE },
        { identifier: `former ${value}` },
      ]) {
        const found = await ok("POST", "/retrieve_entity_by_identifier", body);
        expect(found).not.toContain(id);
      }
      const searched = await ok("POST", "/entities/query", { entity_type: TYPE, search: value });
      expect(searched).not.toContain(id);
    }
  });

  it("still matches by a name or alias that does not contain it", async () => {
    const found = await ok("POST", "/retrieve_entity_by_identifier", {
      identifier: `${LABEL} plain alias`,
    });
    expect(found).toContain(entityId);
    expectWithheld("identifier read", found);
  });

  it("leaves it out of exports, the file mirror and the local database read", async () => {
    const exported = await exportEntitySnapshots({ user_id: USER_ID, entity_type: TYPE });
    const exportText = JSON.stringify(exported);
    expect(exportText).toContain(entityId);
    expectWithheld("snapshot export", exportText);

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "named-"));
    try {
      const memoryPath = path.join(root, "MEMORY.md");
      await exportMemory({ path: memoryPath, user_id: USER_ID, include_types: [TYPE] });
      expectWithheld("memory export", await fs.readFile(memoryPath, "utf-8"));

      const mirrorRoot = path.join(root, "mirror");
      await mirrorEntity(
        {
          entity_id: entityId,
          entity_type: TYPE,
          schema_version: "1.0",
          snapshot: { webhook_secret: CURRENT },
          canonical_name: `${LABEL} ${CURRENT}`,
          user_id: USER_ID,
        },
        { ...getMirrorConfig(), enabled: true, path: mirrorRoot, kinds: ["entities"] }
      );
      const written = await fs.readdir(mirrorRoot, { recursive: true });
      expect(written.length).toBeGreaterThan(0);
      expectWithheld("mirror file names", written.join("\n"));
      for (const file of written.filter((entry) => entry.endsWith(".md"))) {
        expectWithheld(file, await fs.readFile(path.join(mirrorRoot, file), "utf-8"));
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }

    for (const id of [entityId, earlierId]) {
      const local = await getEntityFromLocalDb(path.resolve("."), "dev", USER_ID, id);
      expect(local?.canonical_name).toBe(`${TYPE} ${id.slice(-8)}`);
    }
  });

  it("names a profile file without the value and removes a file an earlier version named with it", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "named-profile-"));
    try {
      const outputPath = path.join(root, "profile");
      await fs.mkdir(outputPath, { recursive: true });
      const profile = {
        id: "named-profile",
        entity_type: TYPE,
        filter: {},
        output_path: outputPath,
        filename_template: "{webhook_secret}.md",
      };
      const config = {
        ...getMirrorConfig(),
        enabled: true,
        path: path.join(root, "mirror"),
        kinds: ["entities" as const],
        profiles: [profile],
      };
      const entity = {
        entity_id: entityId,
        entity_type: TYPE,
        schema_version: "1.0",
        snapshot: { webhook_secret: CURRENT },
        canonical_name: `${LABEL} plain`,
        user_id: USER_ID,
      };
      // A file an earlier version wrote, named from the raw field value.
      const earlierFile = path.join(outputPath, `${CURRENT}.md`);
      await fs.writeFile(earlierFile, "generated earlier\n");

      await mirrorEntity(entity, config);
      const written = await fs.readdir(outputPath);
      expectWithheld("profile file names", written.join("\n"));
      expect(written.some((file) => file !== "index.md" && file.endsWith(".md"))).toBe(true);
      await expect(fs.access(earlierFile)).rejects.toThrow();

      // Removing the entity also leaves no file named with the value.
      await fs.writeFile(earlierFile, "generated earlier\n");
      await removeMirrorEntity(TYPE, entityId, entity.canonical_name, config, entity.snapshot);
      await expect(fs.access(earlierFile)).rejects.toThrow();
      expectWithheld("profile file names after removal", (await fs.readdir(outputPath)).join("\n"));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a local read when the stored values cannot be looked up", async () => {
    const rows = [{ entity_id: entityId, canonical_name: `${LABEL} ${CURRENT}` }];
    const reader = (message: string) => ({
      prepare: () => ({
        all: async () => {
          throw new Error(message);
        },
      }),
    });
    await expect(withholdLocalRows(reader("database is locked"), rows)).rejects.toThrow(
      "database is locked"
    );
    // A table this database does not have holds nothing to withhold; the stored
    // value found in the table that does exist still withholds the name.
    const partial = {
      prepare: (sql: string) => ({
        all: async () => {
          if (sql.includes("entity_snapshots")) {
            return [{ data: JSON.stringify({ webhook_secret: CURRENT }) }];
          }
          throw new Error("no such table: raw_fragments");
        },
      }),
    };
    const shown = await withholdLocalRows(partial, rows);
    expect(JSON.stringify(shown).toLowerCase().includes(CURRENT)).toBe(false);
  });

  it("leaves the stored name unchanged", async () => {
    const { data } = await db.from("entities").select("canonical_name").eq("id", entityId).single();
    expect((data as { canonical_name: string }).canonical_name).toContain(CURRENT);
  });

  describe("downloads of sources without a recognized upload method", () => {
    async function storedSource(value: string): Promise<string> {
      const stored = JSON.parse(
        await ok("POST", "/store", {
          entities: [{ entity_type: TYPE, name: unique("sourced"), shared_secret: value }],
          idempotency_key: unique("sourced-"),
        })
      ) as { source_id: string };
      return stored.source_id;
    }

    it.each([
      ["missing", null],
      ["empty", "{}"],
      ["unparseable", "{not json"],
      ["without a method", '{"client":"api"}'],
      ["of another method", '{"upload_method":"peer_sync"}'],
    ])("refuses when provenance is %s", async (_label, provenance) => {
      const value = unique("zqxsourced");
      const id = await storedSource(value);
      const connection = await getDb();
      await connection
        .prepare("UPDATE sources SET provenance = ? WHERE id = ?")
        .run(provenance, id);
      const res = await request("GET", `/sources/${id}/content`);
      expect(res.status, res.text.slice(0, 300)).toBe(403);
      expect(res.text).toContain("SOURCE_CONTENT_WITHHELD");
      expect(res.text).not.toContain(value);
    });
  });
});
