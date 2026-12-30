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
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../../src/actions.js";
import { getEntityFromLocalDb } from "../../src/cli/index.js";
import { db } from "../../src/db.js";
import { getDb } from "../../src/repositories/db/connection.js";
import { AsyncSqliteDatabase } from "../../src/repositories/sqlite/sqlite_driver.js";
import { NeotomaServer } from "../../src/server.js";
import {
  getMirrorConfig,
  entitySlug,
  MirrorCleanupIncompleteError,
  mirrorEntity,
  profileEntityFilePath,
  rebuildMirror,
  removeMirrorEntity,
} from "../../src/services/canonical_mirror.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { MirrorManifestSession, type RootManifest } from "../../src/services/mirror_manifest.js";
import { exportMemory } from "../../src/services/memory_export.js";
import { resolveLocalSourceFilePath } from "../../src/services/raw_storage.js";
import { loadWithheldValues, withholdLocalRows } from "../../src/services/secret_names.js";
import { exportEntitySnapshots } from "../../src/services/snapshot_export.js";

const USER_ID = LOCAL_DEV_USER_ID;
const RUN = randomBytes(6).toString("hex");
const unique = (prefix: string) => `${prefix}${randomBytes(12).toString("hex")}`;
const TYPE = `test_named_record_${RUN}`;
/** Current value of the field, and an earlier one kept only in an observation. */
const CURRENT = unique("zqxcurrent");
const EARLIER = unique("zqxearlier");
/** A value whose field is no longer in the current snapshot at all. */
const THIRD = unique("zqxthird");
/** A value with punctuation, so a slugged file name differs from the stored text. */
const FOURTH = `Zqx_Fourth_${randomBytes(8).toString("hex")}`;
const LABEL = unique("plainlabel");

describe("stored names that contain a withheld value", () => {
  let api: Server;
  let apiBase: string;
  let server: NeotomaServer;
  let entityId: string;
  let earlierId: string;
  let thirdId: string;
  let fourthId: string;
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
    for (const value of [CURRENT, EARLIER, THIRD]) {
      expect(text.toLowerCase().includes(value), `${label} returned a withheld value`).toBe(false);
    }
  }

  /** Mirror a record where some earlier files are meant to stay; the left-in-place report is expected. */
  async function mirrorAllowingLeftovers(
    entity: Parameters<typeof mirrorEntity>[0],
    config: Parameters<typeof mirrorEntity>[1]
  ): Promise<void> {
    try {
      await mirrorEntity(entity, config);
    } catch (err) {
      if (!(err instanceof MirrorCleanupIncompleteError)) throw err;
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
    // A record whose current snapshot no longer holds the field, with its name
    // and an observation still carrying the value.
    fourthId = await storeRecord(unique("fourth"), FOURTH);
    thirdId = await storeRecord(unique("third"), THIRD);
    await rename(thirdId, THIRD);
    const { data: row } = await db
      .from("entity_snapshots")
      .select("snapshot")
      .eq("entity_id", thirdId)
      .single();
    const snapshot = (
      typeof row?.snapshot === "string" ? JSON.parse(row.snapshot) : { ...row?.snapshot }
    ) as Record<string, unknown>;
    for (const key of Object.keys(snapshot)) {
      if (key.toLowerCase().includes("secret")) delete snapshot[key];
    }
    snapshot.note = `${LABEL} unrelatednote`;
    const { error: dropError } = await db
      .from("entity_snapshots")
      .update({ snapshot })
      .eq("entity_id", thirdId);
    expect(dropError).toBeNull();
  });

  afterAll(async () => {
    if (priorRealStorage === undefined) delete process.env.NEOTOMA_TEST_REAL_STORAGE;
    else process.env.NEOTOMA_TEST_REAL_STORAGE = priorRealStorage;
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });

  it("finds a stored value whose field name is written with JSON escapes", async () => {
    // The escape for "w" means the name never appears as plain text in the stored string.
    const escaped = unique("zqxescaped");
    const stored = JSON.parse(
      await ok("POST", "/store", {
        entities: [
          {
            entity_type: TYPE,
            name: unique("escapedname"),
            fields: `{"\\u0077ebhook_secret":"${escaped}"}`,
          },
        ],
        idempotency_key: unique("escaped-"),
      })
    ) as { entities: Array<{ entity_id: string }> };
    const id = stored.entities[0]!.entity_id;
    const found = await loadWithheldValues([id]);
    expect([...(found.get(id) ?? [])].map((v) => v.toLowerCase())).toContain(escaped);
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

  it("replaces a name that contains a short stored value as a word, over REST and MCP", async () => {
    const short = `${randomBytes(2).toString("hex")}z`;
    const id = await storeRecord(unique("shortvalue"), short);
    const { error } = await db
      .from("entities")
      .update({ canonical_name: `${LABEL} ${short} account`, aliases: [`old ${short} label`] })
      .eq("id", id);
    expect(error).toBeNull();
    const shown = [
      await ok("GET", `/entities/${id}`),
      await ok("POST", "/entities/query", { entity_type: TYPE, include_snapshots: false }),
      await tool("retrieve_entity_snapshot", { entity_id: id }),
      await tool("retrieve_entities", {
        entity_type: TYPE,
        include_snapshots: false,
        user_id: USER_ID,
      }),
    ];
    for (const text of shown) {
      expect(text).toContain(id);
      expect(text.toLowerCase().includes(short), "a name returned a short withheld value").toBe(
        false
      );
    }
  });

  it.each([
    ["a value inside a longer word", (v: string) => `Team${v}north`],
    ["a one-character value", (_v: string) => "Teamqnorth"],
  ])("replaces a name that holds %s, whatever its length", async (label, makeName) => {
    const value = label.includes("one-character") ? "q" : `${randomBytes(2).toString("hex")}z`;
    const id = await storeRecord(unique("anylength"), value);
    const { error } = await db
      .from("entities")
      .update({ canonical_name: makeName(value), aliases: [makeName(value)] })
      .eq("id", id);
    expect(error).toBeNull();
    const shown = [
      await ok("GET", `/entities/${id}`),
      await tool("retrieve_entity_snapshot", { entity_id: id }),
    ];
    for (const text of shown) {
      expect(text).toContain(id);
      expect(text, `${label}: the name was not replaced`).not.toMatch(/Team\w*north/);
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
      [thirdId, THIRD],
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
    // A search that does not name the value still finds the record whose current
    // snapshot no longer holds the field.
    const unrelated = await ok("POST", "/entities/query", {
      entity_type: TYPE,
      search: `${LABEL} unrelatednote`,
    });
    expect(unrelated).toContain(thirdId);
    expectWithheld("unrelated search", unrelated);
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
      const session = new MirrorManifestSession();
      const manifest = await session.addRoot(outputPath);
      const own = `---\nentity_id: ${entityId}\n---\ngenerated earlier\n`;
      await manifest.write(earlierFile, own);
      await session.saveAll();

      await mirrorEntity(entity, config);
      const written = await fs.readdir(outputPath);
      expectWithheld("profile file names", written.join("\n"));
      expect(written.some((file) => file !== "index.md" && file.endsWith(".md"))).toBe(true);
      await expect(fs.access(earlierFile)).rejects.toThrow();

      // A file at that path that the mirror did not write, or one the user has
      // changed, is not removed with the entity.
      await fs.writeFile(earlierFile, "written by the user\n");
      await removeMirrorEntity(TYPE, entityId, entity.canonical_name, config, entity.snapshot);
      await expect(fs.access(earlierFile)).resolves.toBeUndefined();
      const again = new MirrorManifestSession();
      const rootAgain = await again.addRoot(outputPath);
      await rootAgain.write(earlierFile, own);
      await again.saveAll();
      await fs.writeFile(earlierFile, "edited by the user\n");
      await removeMirrorEntity(TYPE, entityId, entity.canonical_name, config, entity.snapshot);
      await expect(fs.access(earlierFile)).resolves.toBeUndefined();

      // One the mirror wrote and the user has not changed goes with the entity.
      const third = new MirrorManifestSession();
      const rootThird = await third.addRoot(outputPath);
      // A legacy file with no recorded owner and no header is left, and reported.
      await rootThird.write(earlierFile, "generated earlier, no header\n");
      await third.saveAll();
      await removeMirrorEntity(TYPE, entityId, entity.canonical_name, config, entity.snapshot);
      await expect(fs.access(earlierFile)).resolves.toBeUndefined();
      const fourth = new MirrorManifestSession();
      const rootFourth = await fourth.addRoot(outputPath);
      await rootFourth.write(earlierFile, own);
      await fourth.saveAll();
      await removeMirrorEntity(TYPE, entityId, entity.canonical_name, config, entity.snapshot);
      await expect(fs.access(earlierFile)).rejects.toThrow();
      expectWithheld("profile file names after removal", (await fs.readdir(outputPath)).join("\n"));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("removes a generated profile file made from an earlier name or value, found through the ownership manifest", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "owned-profile-"));
    try {
      const outputPath = path.join(root, "profile");
      await fs.mkdir(outputPath, { recursive: true });
      const profile = {
        id: "owned-profile",
        entity_type: TYPE,
        filter: {},
        output_path: outputPath,
        filename_template: "{slug}.md",
      };
      const config = {
        ...getMirrorConfig(),
        enabled: true,
        path: path.join(root, "mirror"),
        kinds: ["entities" as const],
        profiles: [profile],
      };
      // Files an earlier mirror run generated and recorded: one named from an
      // earlier value, one whose content repeats it. Neither path is one that
      // the current name or snapshot would produce.
      const byName = path.join(outputPath, `old-notes-${EARLIER}.md`);
      const byContent = path.join(outputPath, "old-notes-plain.md");
      const unrelated = path.join(outputPath, "unrelated.md");
      const edited = path.join(outputPath, `edited-${EARLIER}.md`);
      const untracked = path.join(outputPath, `untracked-${EARLIER}.md`);
      const otherRecord = path.join(outputPath, "other-record.md");
      const session = new MirrorManifestSession();
      const manifest = await session.addRoot(outputPath);
      await manifest.write(byName, `---\nentity_id: ${earlierId}\n---\ngenerated earlier\n`);
      await manifest.write(
        byContent,
        `---\nentity_id: ${earlierId}\n---\ngenerated earlier ${EARLIER}\n`
      );
      // Another record's file that mentions this record's id in its body.
      const mentionsOnly = path.join(outputPath, "mentions-this-record.md");
      // A relationship file names this record's id in its path and in its body.
      const relationshipFile = path.join(outputPath, "relationships", `rel-${earlierId}.md`);
      await manifest.write(
        relationshipFile,
        `---\nrelationship_key: REFERS_TO:${earlierId}:ent_0123456789abcdef01234567\nsource_entity_id: ${earlierId}\n---\n${EARLIER}\n`
      );
      await manifest.write(
        mentionsOnly,
        `---\nentity_id: ent_0123456789abcdef01234567\n---\nsee ${earlierId} and ${EARLIER}\n`
      );
      await manifest.write(unrelated, "keep this one\n");
      await manifest.write(edited, `---\nentity_id: ${earlierId}\n---\ngenerated earlier\n`);
      await manifest.write(
        otherRecord,
        `generated for another record ${EARLIER} ent_0123456789abcdef01234567\n`
      );
      await session.saveAll();
      // A file the user changed after the mirror wrote it, and one it never wrote.
      await fs.writeFile(edited, "edited by the user\n");
      await fs.writeFile(untracked, "not generated by the mirror\n");

      await mirrorAllowingLeftovers(
        {
          entity_id: earlierId,
          entity_type: TYPE,
          schema_version: "1.0",
          snapshot: { webhook_secret: unique("zqxreplaced") },
          canonical_name: `${LABEL} ${EARLIER}`,
          user_id: USER_ID,
        },
        config
      );
      await expect(fs.access(byName)).rejects.toThrow();
      await expect(fs.access(byContent)).rejects.toThrow();
      // Only unedited files the mirror generated for this record go.
      await expect(fs.access(edited)).resolves.toBeUndefined();
      await expect(fs.access(untracked)).resolves.toBeUndefined();
      await expect(fs.access(otherRecord)).resolves.toBeUndefined();
      await expect(fs.access(mentionsOnly)).resolves.toBeUndefined();
      await expect(fs.access(relationshipFile)).resolves.toBeUndefined();
      await expect(fs.access(unrelated)).resolves.toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("removes the file an earlier raw snapshot named only when the mirror wrote it and it is unedited", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "raw-path-"));
    try {
      const outputPath = path.join(root, "profile");
      await fs.mkdir(outputPath, { recursive: true });
      const profile = {
        id: "raw-path",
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
      const rawFor = (secret: string) => ({ webhook_secret: secret });
      const rawPath = (secret: string) =>
        profileEntityFilePath(profile, earlierId, `${LABEL} plain`, rawFor(secret));
      const run = async (secret: string) =>
        mirrorAllowingLeftovers(
          {
            entity_id: earlierId,
            entity_type: TYPE,
            schema_version: "1.0",
            snapshot: rawFor(secret),
            canonical_name: `${LABEL} plain`,
            user_id: USER_ID,
          },
          config
        );
      const session = new MirrorManifestSession();
      const manifest = await session.addRoot(outputPath);
      const generated = rawPath(`zqxrawgenerated${EARLIER}`);
      const editedPath = rawPath(`zqxrawedited${EARLIER}`);
      const untrackedPath = rawPath(`zqxrawuntracked${EARLIER}`);
      const header = `---\nentity_id: ${earlierId}\n---\ngenerated earlier\n`;
      await manifest.write(generated, header);
      await manifest.write(editedPath, header);
      await session.saveAll();
      await fs.writeFile(editedPath, "edited by the user\n");
      await fs.writeFile(untrackedPath, "written by the user\n");

      await run(`zqxrawgenerated${EARLIER}`);
      await expect(fs.access(generated)).rejects.toThrow();
      await run(`zqxrawedited${EARLIER}`);
      await expect(fs.access(editedPath)).resolves.toBeUndefined();
      await run(`zqxrawuntracked${EARLIER}`);
      await expect(fs.access(untrackedPath)).resolves.toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the file another profile wrote for the same record in a shared folder", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-folder-"));
    try {
      const outputPath = path.join(root, "profile");
      await fs.mkdir(outputPath, { recursive: true });
      const profile = {
        id: "shared-a",
        entity_type: TYPE,
        filter: {},
        output_path: outputPath,
        filename_template: "a-{slug}.md",
      };
      const config = {
        ...getMirrorConfig(),
        enabled: true,
        path: path.join(root, "mirror"),
        kinds: ["entities" as const],
        profiles: [profile],
      };
      const header = `---\nentity_id: ${earlierId}\n---\nearlier output\n`;
      const suffix = entitySlug(earlierId, null);
      const otherProfile = path.join(outputPath, `b-old-${suffix}.md`);
      const sameProfile = path.join(outputPath, `a-old-${suffix}.md`);
      const session = new MirrorManifestSession();
      const manifest = await session.addRoot(outputPath);
      await manifest.write(otherProfile, header, `${earlierId}#shared-b`);
      await manifest.write(sameProfile, header, `${earlierId}#shared-a`);
      await session.saveAll();

      await mirrorAllowingLeftovers(
        {
          entity_id: earlierId,
          entity_type: TYPE,
          schema_version: "1.0",
          snapshot: { webhook_secret: EARLIER },
          canonical_name: `${LABEL} plain`,
          user_id: USER_ID,
        },
        config
      );
      // Another profile's file for the same record stays; this profile's goes.
      await expect(fs.access(otherProfile)).resolves.toBeUndefined();
      await expect(fs.access(sameProfile)).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  /** Mirror a record under a profile whose raw-snapshot path is `{webhook_secret}.md`. */
  async function mirrorRawNamed(
    root: string,
    earlier: (rawPath: string, manifest: RootManifest) => Promise<void>,
    prepare?: (outputPath: string, rawPath: string) => Promise<void>
  ): Promise<{ rawPath: string; notices: string; outcome: unknown }> {
    const outputPath = path.join(root, "profile");
    await fs.mkdir(outputPath, { recursive: true });
    const profile = {
      id: "raw-legacy",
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
    const raw = { webhook_secret: `zqxlegacy${EARLIER}` };
    const rawPath = profileEntityFilePath(profile, earlierId, `${LABEL} plain`, raw);
    const session = new MirrorManifestSession();
    const manifest = await session.addRoot(outputPath);
    await earlier(rawPath, manifest);
    await session.saveAll();
    if (prepare) await prepare(outputPath, rawPath);
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    let outcome: unknown;
    try {
      await mirrorEntity(
        {
          entity_id: earlierId,
          entity_type: TYPE,
          schema_version: "1.0",
          snapshot: raw,
          canonical_name: `${LABEL} plain`,
          user_id: USER_ID,
        },
        config
      );
    } catch (err) {
      outcome = err;
    } finally {
      spy.mockRestore();
    }
    return { rawPath, notices: written.join(""), outcome };
  }

  it("leaves a legacy file with no recorded owner and no header, and says so", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "legacy-file-"));
    try {
      const { rawPath, notices, outcome } = await mirrorRawNamed(root, async (file, manifest) => {
        await manifest.write(file, "body written by an earlier version, no header\n");
      });
      await expect(fs.access(rawPath)).resolves.toBeUndefined();
      expect(notices).toContain("left in place");
      expect(outcome).toBeInstanceOf(MirrorCleanupIncompleteError);
      expect(notices.toLowerCase().includes("zqxlegacy")).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports an edited earlier file and keeps it", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "edited-file-"));
    try {
      const { rawPath, notices, outcome } = await mirrorRawNamed(
        root,
        async (file, manifest) => {
          await manifest.write(file, "generated\n", `${earlierId}#raw-legacy`);
        },
        async (_outputPath, file) => {
          await fs.writeFile(file, "edited by the user\n");
        }
      );
      await expect(fs.access(rawPath)).resolves.toBeUndefined();
      expect(notices).toContain("left in place");
      expect(outcome).toBeInstanceOf(MirrorCleanupIncompleteError);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports that earlier files could not be checked when the ownership record is unreadable", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "bad-manifest-"));
    try {
      const { rawPath, notices, outcome } = await mirrorRawNamed(
        root,
        async (file, manifest) => {
          await manifest.write(file, "generated\n", `${earlierId}#raw-legacy`);
        },
        async (outputPath) => {
          await fs.writeFile(path.join(outputPath, ".neotoma-mirror-manifest.json"), "{ not json");
        }
      );
      await expect(fs.access(rawPath)).resolves.toBeUndefined();
      expect(notices).toContain("could not be checked");
      expect(notices.toLowerCase().includes("zqxlegacy")).toBe(false);
      // The caller is told the cleanup did not finish, without a path or value.
      expect(outcome).toBeInstanceOf(MirrorCleanupIncompleteError);
      expect(
        String((outcome as Error).message)
          .toLowerCase()
          .includes("zqxlegacy")
      ).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports an owned earlier file with an ordinary name that was edited to hold the value", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ordinary-name-"));
    try {
      const { notices, outcome } = await mirrorRawNamed(
        root,
        async (file, manifest) => {
          // An ordinary name with a recorded owner, in the folder the write uses.
          const ordinary = path.join(path.dirname(file), "ordinary-notes.md");
          await manifest.write(ordinary, "generated\n", `${earlierId}#raw-legacy`);
        },
        async (outputPath) => {
          await fs.writeFile(
            path.join(outputPath, "ordinary-notes.md"),
            `kept zqxlegacy${EARLIER}\n`
          );
        }
      );
      expect(notices).toContain("left in place");
      expect(outcome).toBeInstanceOf(MirrorCleanupIncompleteError);
      expect(notices.toLowerCase().includes("zqxlegacy")).toBe(false);
      expect(notices.toLowerCase().includes("ordinary-notes")).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports an unreadable file kept during entity removal without naming it", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "removal-unreadable-"));
    try {
      const config = {
        ...getMirrorConfig(),
        enabled: true,
        path: path.join(root, "mirror"),
        kinds: ["entities" as const],
        profiles: [],
      };
      const entity = {
        entity_id: entityId,
        entity_type: TYPE,
        schema_version: "1.0",
        snapshot: { webhook_secret: CURRENT },
        canonical_name: `${LABEL} plain`,
        user_id: USER_ID,
      };
      await mirrorEntity(entity, config);
      const files = ((await fs.readdir(config.path, { recursive: true })) as string[]).filter(
        (file) => file.startsWith("entities") && file.endsWith(".md") && !file.endsWith("index.md")
      );
      expect(files.length).toBe(1);
      const target = path.join(config.path, files[0]!);
      const written: string[] = [];
      const quiet = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      });
      await fs.chmod(target, 0o000);
      try {
        await removeMirrorEntity(TYPE, entityId, `${LABEL} plain`, config, entity.snapshot);
      } finally {
        quiet.mockRestore();
        await fs.chmod(target, 0o644);
      }
      expect(written.join("")).toContain("could not be read");
      expect(written.join("").includes(path.basename(target))).toBe(false);
      await expect(fs.access(target)).resolves.toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("removes an earlier generated profile file by its record id suffix, and leaves one that only has a value in its name", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "slugged-profile-"));
    try {
      const outputPath = path.join(root, "profile");
      await fs.mkdir(outputPath, { recursive: true });
      const profile = {
        id: "slugged-profile",
        entity_type: TYPE,
        filter: {},
        output_path: outputPath,
        filename_template: "{slug}.md",
        render_mode: "content_only" as const,
        content_field: "notes",
      };
      const config = {
        ...getMirrorConfig(),
        enabled: true,
        path: path.join(root, "mirror"),
        kinds: ["entities" as const],
        profiles: [profile],
      };
      const slugged = FOURTH.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      const byName = path.join(outputPath, `old-${slugged}.md`);
      const sameRecord = path.join(outputPath, `renamed-before-${entitySlug(fourthId, null)}.md`);
      const otherRecord = path.join(outputPath, "another-record-00000000.md");
      const session = new MirrorManifestSession();
      const manifest = await session.addRoot(outputPath);
      await manifest.write(byName, "body with no stored text\n");
      await manifest.write(sameRecord, "body with no stored text\n");
      await manifest.write(otherRecord, "keep this one\n");
      await session.saveAll();

      await mirrorAllowingLeftovers(
        {
          entity_id: fourthId,
          entity_type: TYPE,
          schema_version: "1.0",
          snapshot: { notes: "plain body" },
          canonical_name: `${LABEL} plain fourth`,
          user_id: USER_ID,
        },
        config
      );
      // Nothing shows the mirror wrote it for this record: it stays.
      await expect(fs.access(byName)).resolves.toBeUndefined();
      await expect(fs.access(sameRecord)).rejects.toThrow();
      await expect(fs.access(otherRecord)).resolves.toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("applies each record's own stored values to that record's names, whatever else is in the response", async () => {
    // A plain record whose name merely repeats another record's value keeps it.
    const plainId = await storeRecord(unique("plainholder"), unique("zqxunrelated"));
    const { error } = await db
      .from("entities")
      .update({ canonical_name: `${LABEL} ${CURRENT} plainholder` })
      .eq("id", plainId);
    expect(error).toBeNull();
    const nameOf = (text: string, id: string): string | undefined => {
      const found = JSON.parse(text) as { entities?: Array<Record<string, unknown>> };
      const row = found.entities?.find((entity) => (entity.entity_id ?? entity.id) === id);
      return typeof row?.canonical_name === "string" ? row.canonical_name : undefined;
    };

    const together = await ok("POST", "/entities/query", { entity_type: TYPE, limit: 200 });
    const alone = await ok("POST", "/entities/query", { entity_type: TYPE, search: "plainholder" });
    expect(nameOf(together, entityId)?.toLowerCase().includes(CURRENT)).toBe(false);
    expect(nameOf(together, plainId)?.toLowerCase().includes(CURRENT)).toBe(true);
    expect(nameOf(alone, plainId)).toBe(nameOf(together, plainId));

    const viaMcp = await tool("retrieve_entities", {
      entity_type: TYPE,
      include_snapshots: false,
      limit: 200,
      user_id: USER_ID,
    });
    expect(viaMcp.toLowerCase().includes(`${LABEL} ${CURRENT} plainholder`)).toBe(true);
    expect(viaMcp.toLowerCase().includes(CURRENT) && !viaMcp.includes(plainId)).toBe(false);

    // The local database read judges each row by the values of the entities it names.
    const rows = await withholdLocalRows(
      {
        prepare: (sql: string) => ({
          all: async () =>
            sql.includes("FROM entity_snapshots")
              ? [{ entity_id: entityId, data: JSON.stringify({ webhook_secret: CURRENT }) }]
              : [],
        }),
      },
      [
        { entity_id: entityId, canonical_name: `${LABEL} ${CURRENT}` },
        { entity_id: plainId, canonical_name: `${LABEL} ${CURRENT} plainholder` },
      ]
    );
    expect(rows[0]!.canonical_name.toLowerCase().includes(CURRENT)).toBe(false);
    expect(rows[1]!.canonical_name).toBe(`${LABEL} ${CURRENT} plainholder`);
  });

  it("keeps an earlier value out of a snapshot title, in the local read and the mirror", async () => {
    // The earlier value is now only in an observation; the snapshot title repeats it.
    const { data, error } = await db
      .from("entity_snapshots")
      .select("snapshot")
      .eq("entity_id", earlierId)
      .single();
    expect(error).toBeNull();
    const original = (data as { snapshot: Record<string, unknown> }).snapshot;
    const repeated = { ...original, title: `${LABEL} ${EARLIER}` };
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "earlier-title-"));
    try {
      const update = await db
        .from("entity_snapshots")
        .update({ snapshot: repeated })
        .eq("entity_id", earlierId);
      expect(update.error).toBeNull();

      // The column reads back as JSON text from a local file; hand the reader a
      // parsed object so that the rule on that path is exercised.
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
        const local = await getEntityFromLocalDb(path.resolve("."), "dev", USER_ID, earlierId);
        expect(local?.snapshot).toBeDefined();
        expectWithheld("local read", JSON.stringify(local));
      } finally {
        spy.mockRestore();
      }

      const outputPath = path.join(root, "profile");
      await fs.mkdir(outputPath, { recursive: true });
      const config = {
        ...getMirrorConfig(),
        enabled: true,
        path: path.join(root, "mirror"),
        kinds: ["entities" as const],
        profiles: [
          {
            id: "earlier-title-profile",
            entity_type: TYPE,
            filter: {},
            output_path: outputPath,
            filename_template: "{title}.md",
          },
        ],
      };
      await mirrorEntity(
        {
          entity_id: earlierId,
          entity_type: TYPE,
          schema_version: "1.0",
          snapshot: repeated,
          canonical_name: LABEL,
          user_id: USER_ID,
        },
        config
      );
      const all = (await fs.readdir(root, { recursive: true })) as string[];
      expectWithheld("mirror file names", all.join("\n"));
      const bodies = await Promise.all(
        all
          .filter((file) => file.endsWith(".md"))
          .map((file) => fs.readFile(path.join(root, file), "utf8"))
      );
      expect(bodies.length).toBeGreaterThan(0);
      expectWithheld("mirror file contents", bodies.join("\n"));
    } finally {
      await db.from("entity_snapshots").update({ snapshot: original }).eq("entity_id", earlierId);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a title that repeats the value out of a profile file that drops the field", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dropped-field-profile-"));
    try {
      const outputPath = path.join(root, "profile");
      await fs.mkdir(outputPath, { recursive: true });
      const profile = {
        id: "dropped-field-profile",
        entity_type: TYPE,
        filter: {},
        output_path: outputPath,
        exclude_fields: ["webhook_secret"],
      };
      const config = {
        ...getMirrorConfig(),
        enabled: true,
        path: path.join(root, "mirror"),
        kinds: ["entities" as const],
        profiles: [profile],
      };
      await mirrorEntity(
        {
          entity_id: entityId,
          entity_type: TYPE,
          schema_version: "1.0",
          snapshot: { webhook_secret: CURRENT, title: `${LABEL} ${CURRENT}`, note: "kept" },
          canonical_name: LABEL,
          user_id: USER_ID,
        },
        config
      );
      const files = (await fs.readdir(outputPath)).filter((file) => file !== "index.md");
      expect(files.length).toBeGreaterThan(0);
      const bodies = await Promise.all(
        files.map((file) => fs.readFile(path.join(outputPath, file), "utf8"))
      );
      expectWithheld("profile file contents", bodies.join("\n"));
      expect(bodies.join("\n")).toContain("kept");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("removes an entity file an earlier version named with the value on the next mirror write", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "named-entity-"));
    try {
      const config = {
        ...getMirrorConfig(),
        enabled: true,
        path: path.join(root, "mirror"),
        kinds: ["entities" as const],
        profiles: [],
      };
      const entity = {
        entity_id: entityId,
        entity_type: TYPE,
        schema_version: "1.0",
        snapshot: { webhook_secret: CURRENT, title: `${LABEL} ${CURRENT}` },
        canonical_name: `${LABEL} ${CURRENT}`,
        user_id: USER_ID,
      };
      await mirrorEntity(entity, config);
      const listing = async () => (await fs.readdir(config.path, { recursive: true })) as string[];
      const written = (await listing()).filter(
        (file) => file.startsWith("entities") && file.endsWith(".md") && !file.endsWith("index.md")
      );
      expect(written.length).toBe(1);
      const dir = path.join(config.path, path.dirname(written[0]));
      // A file an earlier version wrote, named from the raw canonical name.
      const earlierFile = path.join(dir, `${entitySlug(entityId, entity.canonical_name)}.md`);
      const session = new MirrorManifestSession();
      const manifest = await session.addRoot(config.path);
      await manifest.write(earlierFile, "generated earlier\n");
      await session.saveAll();
      // A file with the same id suffix that the mirror never wrote stays.
      const untrackedFile = path.join(dir, `notes-${path.basename(earlierFile).split("-").pop()}`);
      await fs.writeFile(untrackedFile, "written by the user\n");

      await mirrorEntity(entity, config);
      await expect(fs.access(earlierFile)).rejects.toThrow();
      await expect(fs.access(untrackedFile)).resolves.toBeUndefined();
      const after = await listing();
      expectWithheld("mirror file names", after.join("\n"));
      const body = await Promise.all(
        after
          .filter((file) => file.endsWith(".md"))
          .map((file) => fs.readFile(path.join(config.path, file), "utf8"))
      );
      expectWithheld("mirror file contents", body.join("\n"));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the value out of a rebuilt entity file and removes the file an earlier name made", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "rebuild-named-"));
    const saved = {
      enabled: process.env.NEOTOMA_MIRROR_ENABLED,
      path: process.env.NEOTOMA_MIRROR_PATH,
      kinds: process.env.NEOTOMA_MIRROR_KINDS,
    };
    try {
      process.env.NEOTOMA_MIRROR_ENABLED = "true";
      process.env.NEOTOMA_MIRROR_PATH = path.join(root, "mirror");
      process.env.NEOTOMA_MIRROR_KINDS = "entities";
      const config = getMirrorConfig();
      await fs.mkdir(config.path, { recursive: true });
      const first = await mirrorEntity(
        {
          entity_id: earlierId,
          entity_type: TYPE,
          schema_version: "1.0",
          snapshot: { webhook_secret: unique("zqxreplaced"), note: "kept" },
          canonical_name: `${LABEL} plain`,
          user_id: USER_ID,
        },
        config
      ).then(
        () => true,
        () => false
      );
      expect(first).toBe(true);
      const listing = async () => (await fs.readdir(config.path, { recursive: true })) as string[];
      const written = (await listing()).filter(
        (file) => file.startsWith("entities") && file.endsWith(".md") && !file.endsWith("index.md")
      );
      expect(written.length).toBeGreaterThan(0);
      const dir = path.join(config.path, path.dirname(written[0]));
      // A file an earlier version named from a name that held the earlier value.
      const earlierFile = path.join(dir, `${entitySlug(earlierId, `${LABEL} ${EARLIER}`)}.md`);
      const session = new MirrorManifestSession();
      const manifest = await session.addRoot(config.path);
      await manifest.write(earlierFile, `---\nentity_id: ${earlierId}\n---\nearlier\n`, earlierId);
      await session.saveAll();

      await rebuildMirror({ kind: "entities", entityId: earlierId, clean: false });
      await expect(fs.access(earlierFile)).rejects.toThrow();
      const after = await listing();
      expectWithheld("rebuilt file names", after.join("\n"));
      const bodies = await Promise.all(
        after
          .filter((file) => file.endsWith(".md"))
          .map((file) => fs.readFile(path.join(config.path, file), "utf8"))
      );
      expectWithheld("rebuilt file contents", bodies.join("\n"));
    } finally {
      for (const [key, value] of Object.entries({
        NEOTOMA_MIRROR_ENABLED: saved.enabled,
        NEOTOMA_MIRROR_PATH: saved.path,
        NEOTOMA_MIRROR_KINDS: saved.kinds,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports a rebuild that leaves an earlier owned file in place", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "rebuild-left-"));
    const saved = {
      enabled: process.env.NEOTOMA_MIRROR_ENABLED,
      path: process.env.NEOTOMA_MIRROR_PATH,
      kinds: process.env.NEOTOMA_MIRROR_KINDS,
    };
    try {
      process.env.NEOTOMA_MIRROR_ENABLED = "true";
      process.env.NEOTOMA_MIRROR_PATH = path.join(root, "mirror");
      process.env.NEOTOMA_MIRROR_KINDS = "entities";
      const config = getMirrorConfig();
      await fs.mkdir(config.path, { recursive: true });
      await mirrorEntity(
        {
          entity_id: earlierId,
          entity_type: TYPE,
          schema_version: "1.0",
          snapshot: { webhook_secret: unique("zqxreplaced"), note: "kept" },
          canonical_name: `${LABEL} plain`,
          user_id: USER_ID,
        },
        config
      );
      const written = ((await fs.readdir(config.path, { recursive: true })) as string[]).filter(
        (file) => file.startsWith("entities") && file.endsWith(".md") && !file.endsWith("index.md")
      );
      const dir = path.join(config.path, path.dirname(written[0]));
      const earlierFile = path.join(dir, `${entitySlug(earlierId, `${LABEL} ${EARLIER}`)}.md`);
      const session = new MirrorManifestSession();
      const manifest = await session.addRoot(config.path);
      await manifest.write(earlierFile, `---\nentity_id: ${earlierId}\n---\nearlier\n`, earlierId);
      await session.saveAll();
      // The user edited it afterwards, and it holds the earlier value.
      await fs.writeFile(earlierFile, `edited by hand ${EARLIER}\n`);

      const failure = await rebuildMirror({
        kind: "entities",
        entityId: earlierId,
        clean: false,
      }).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(failure).toBeInstanceOf(MirrorCleanupIncompleteError);
      expect(String((failure as Error).message)).not.toContain(EARLIER);
      await expect(fs.access(earlierFile)).resolves.toBeUndefined();
    } finally {
      for (const [key, value] of Object.entries({
        NEOTOMA_MIRROR_ENABLED: saved.enabled,
        NEOTOMA_MIRROR_PATH: saved.path,
        NEOTOMA_MIRROR_KINDS: saved.kinds,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the record's own mirror file when a profile writes into the same folder", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-canonical-"));
    try {
      const mirrorPath = path.join(root, "mirror");
      const base = {
        ...getMirrorConfig(),
        enabled: true,
        path: mirrorPath,
        kinds: ["entities" as const],
      };
      const entity = {
        entity_id: entityId,
        entity_type: TYPE,
        schema_version: "1.0",
        snapshot: { webhook_secret: CURRENT, note: "kept" },
        canonical_name: `${LABEL} plain`,
        user_id: USER_ID,
      };
      await mirrorEntity(entity, { ...base, profiles: [] });
      const first = ((await fs.readdir(mirrorPath, { recursive: true })) as string[]).filter(
        (file) => file.startsWith("entities") && file.endsWith(".md") && !file.endsWith("index.md")
      );
      expect(first.length).toBe(1);
      const canonicalDir = path.join(mirrorPath, path.dirname(first[0]));
      const config = {
        ...base,
        profiles: [
          {
            id: "in-canonical",
            entity_type: TYPE,
            filter: {},
            output_path: canonicalDir,
            filename_template: "profile-{slug}.md",
            index_enabled: false,
          },
        ],
      };
      await mirrorEntity(entity, config);
      await mirrorEntity(entity, config);
      const files = (await fs.readdir(canonicalDir)).filter(
        (file) => file.endsWith(".md") && file !== "index.md"
      );
      expect(files.some((file) => file.startsWith("profile-"))).toBe(true);
      expect(files.some((file) => !file.startsWith("profile-"))).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps an earlier value out of a title in the markdown reads, over REST and MCP", async () => {
    // The earlier value is now only in an observation; the snapshot title repeats it.
    const { data, error } = await db
      .from("entity_snapshots")
      .select("snapshot")
      .eq("entity_id", earlierId)
      .single();
    expect(error).toBeNull();
    const original = (data as { snapshot: Record<string, unknown> }).snapshot;
    const repeated = { ...original, title: `${LABEL} ${EARLIER}` };
    try {
      const update = await db
        .from("entity_snapshots")
        .update({ snapshot: repeated })
        .eq("entity_id", earlierId);
      expect(update.error).toBeNull();
      expectWithheld("REST markdown", await ok("GET", `/entities/${earlierId}/markdown`));
      expectWithheld(
        "MCP markdown",
        await tool("retrieve_entity_snapshot", { entity_id: earlierId })
      );
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "named-export-"));
      try {
        const memoryPath = path.join(dir, "MEMORY.md");
        await exportMemory({ path: memoryPath, user_id: USER_ID, include_types: [TYPE] });
        expectWithheld("memory export", await fs.readFile(memoryPath, "utf-8"));
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    } finally {
      await db.from("entity_snapshots").update({ snapshot: original }).eq("entity_id", earlierId);
    }
  });

  it("replaces a name inside entity data held as JSON text, over REST and MCP", async () => {
    // The earlier value is only in an observation; the snapshot carries a JSON string with a name.
    const { data, error } = await db
      .from("entity_snapshots")
      .select("snapshot")
      .eq("entity_id", earlierId)
      .single();
    expect(error).toBeNull();
    const original = (data as { snapshot: Record<string, unknown> }).snapshot;
    const repeated = {
      ...original,
      payload: JSON.stringify({ canonical_name: `${LABEL} ${EARLIER}`, note: "kept" }),
    };
    try {
      const update = await db
        .from("entity_snapshots")
        .update({ snapshot: repeated })
        .eq("entity_id", earlierId);
      expect(update.error).toBeNull();
      expectWithheld("REST read", await ok("GET", `/entities/${earlierId}`));
      expectWithheld("REST markdown", await ok("GET", `/entities/${earlierId}/markdown`));
      expectWithheld("MCP read", await tool("retrieve_entity_snapshot", { entity_id: earlierId }));
    } finally {
      await db.from("entity_snapshots").update({ snapshot: original }).eq("entity_id", earlierId);
    }
  });

  it("leaves a signing field out of JSON text held under any key, over REST and MCP", async () => {
    const { data, error } = await db
      .from("entity_snapshots")
      .select("snapshot")
      .eq("entity_id", earlierId)
      .single();
    expect(error).toBeNull();
    const original = (data as { snapshot: Record<string, unknown> }).snapshot;
    const held = unique("zqxheld");
    const repeated = {
      ...original,
      anything_else: JSON.stringify({ webhook_secret: held, note: "kept" }),
    };
    try {
      const update = await db
        .from("entity_snapshots")
        .update({ snapshot: repeated })
        .eq("entity_id", earlierId);
      expect(update.error).toBeNull();
      for (const [label, text] of [
        ["REST read", await ok("GET", `/entities/${earlierId}`)],
        ["REST markdown", await ok("GET", `/entities/${earlierId}/markdown`)],
        ["MCP read", await tool("retrieve_entity_snapshot", { entity_id: earlierId })],
      ] as const) {
        expect(text.toLowerCase(), label).not.toContain(held);
      }
    } finally {
      await db.from("entity_snapshots").update({ snapshot: original }).eq("entity_id", earlierId);
    }
  });

  describe("stored fragments", () => {
    const fragmentIds: string[] = [];
    afterAll(async () => {
      for (const id of fragmentIds) await db.from("raw_fragments").delete().eq("id", id);
    });

    async function addFragment(entity: string, key: string, value: string, owner: string) {
      const id = `frag_${randomBytes(8).toString("hex")}`;
      fragmentIds.push(id);
      const { error } = await db.from("raw_fragments").insert({
        id,
        entity_id: entity,
        entity_type: TYPE,
        fragment_key: key,
        fragment_value: value,
        user_id: owner,
        created_at: new Date().toISOString(),
      });
      expect(error).toBeNull();
    }

    it("reads a value held as JSON text under any fragment key", async () => {
      const held = unique("zqxfragheld");
      const id = await storeRecord(unique("frag"), unique("zqxfragplain"));
      await addFragment(id, "details", JSON.stringify({ webhook_secret: held }), USER_ID);
      await addFragment(
        id,
        "wrapped",
        JSON.stringify(JSON.stringify({ webhook_secret: held + "b" })),
        USER_ID
      );
      const values = (await loadWithheldValues([id])).get(id) ?? new Set<string>();
      expect(values.has(held)).toBe(true);
      expect(values.has(held + "b")).toBe(true);
    });

    it("looks only at the authenticated user's entities when given one", async () => {
      const held = unique("zqxscoped");
      const id = await storeRecord(unique("scoped"), held);
      expect((await loadWithheldValues([id], USER_ID)).get(id)?.has(held)).toBe(true);
      expect((await loadWithheldValues([id], `other-user-${RUN}`)).get(id)).toBeUndefined();
    });

    it("reads only the owner's rows for an entity", async () => {
      const other = unique("zqxotherowner");
      const id = await storeRecord(unique("tenant"), unique("zqxtenantplain"));
      await addFragment(id, "webhook_secret", other, `other-tenant-${RUN}`);
      await addFragment(
        id,
        "details",
        JSON.stringify({ webhook_secret: other }),
        `other-tenant-${RUN}`
      );
      const values = (await loadWithheldValues([id])).get(id) ?? new Set<string>();
      expect(values.has(other)).toBe(false);
    });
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
    // Another failure that merely says something does not exist is not a missing table.
    await expect(
      withholdLocalRows(reader("column fragment_key does not exist"), rows)
    ).rejects.toThrow("does not exist");
    await expect(
      withholdLocalRows(reader("no such table: unrelated_lookup"), rows)
    ).rejects.toThrow("unrelated_lookup");
    // A table this database does not have holds nothing to withhold; the stored
    // value found in the table that does exist still withholds the name.
    const partial = {
      prepare: (sql: string) => ({
        all: async () => {
          if (sql.includes("entity_snapshots")) {
            return [{ entity_id: entityId, data: JSON.stringify({ webhook_secret: CURRENT }) }];
          }
          throw new Error(`no such table: ${/FROM (\w+)/.exec(sql)![1]}`);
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
      ["plainly", '{"shared_secret": "'],
      ["with JSON escapes", '{"shared\\u005fsecret": "'],
    ])(
      "refuses stored content that cannot be read when it names a field %s",
      async (_label, head) => {
        const id = await storedSource(unique("zqxcut"));
        const connection = await getDb();
        await connection.prepare("UPDATE sources SET provenance = ? WHERE id = ?").run(null, id);
        const row = (await connection
          .prepare("SELECT storage_url FROM sources WHERE id = ?")
          .get(id)) as { storage_url: string };
        const file = resolveLocalSourceFilePath(row.storage_url);
        expect(file).not.toBeNull();
        await fs.writeFile(file!, `${head}${unique("zqxcutvalue")}", "cut": [`);
        const res = await request("GET", `/sources/${id}/content`);
        expect(res.status, res.text.slice(0, 300)).toBe(403);
        expect(res.text).toContain("SOURCE_CONTENT_WITHHELD");
      }
    );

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
