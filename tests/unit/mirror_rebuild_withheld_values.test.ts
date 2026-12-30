/**
 * A mirror rebuild withholds stored signing values against the complete
 * record before a profile drops fields, so a title that repeats a value stays
 * out of the generated file even when the profile excludes the field itself.
 * The store is an in-memory entity list served through the API-client path.
 * Synthetic values only; all output goes to temporary directories.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  MirrorCleanupIncompleteError,
  rebuildMirror,
} from "../../src/services/canonical_mirror.ts";
import { MirrorManifestSession } from "../../src/services/mirror_manifest.ts";

const VALUE = "zqxrebuildvalue-8f3a1c";
const dirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function tmp(prefix: string): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function setEnv(key: string, value: string) {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  process.env[key] = value;
}

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("mirror rebuild with a profile that drops a withheld field", () => {
  it("leaves the value out of the generated file and its name", async () => {
    const outputPath = tmp("mirror-withheld-out-");
    const home = tmp("mirror-withheld-home-");
    setEnv("HOME", home);
    setEnv("USERPROFILE", home);
    setEnv("NEOTOMA_MIRROR_PATH", tmp("mirror-withheld-main-"));
    const configDir = path.join(home, ".config", "neotoma");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      path.join(configDir, "config.json"),
      JSON.stringify({
        mirror: {
          profiles: [
            {
              id: "withheld-profile",
              entity_type: "subscription",
              filter: {},
              output_path: outputPath,
              filename_template: "{title}.md",
              exclude_fields: ["webhook_secret"],
              index_enabled: false,
            },
          ],
        },
      })
    );
    const store = [
      {
        entity_id: "ent_rebuildwithheld0001",
        entity_type: "subscription",
        snapshot: { title: `Hook ${VALUE}`, webhook_secret: VALUE, note: "kept" },
      },
    ];
    const apiClient = {
      POST: async () => ({ data: { entities: store, total: store.length } }),
    } as unknown as NonNullable<Parameters<typeof rebuildMirror>[0]>["apiClient"];

    await rebuildMirror({
      profileId: "withheld-profile",
      apiClient,
      kind: "entities",
      clean: false,
    });

    const files = readdirSync(outputPath).filter((file) => file.endsWith(".md"));
    expect(files.length).toBe(1);
    expect(files.join("\n")).not.toContain(VALUE);
    const body = readFileSync(path.join(outputPath, files[0]), "utf8");
    expect(body).not.toContain(VALUE);
    expect(body).toContain("kept");
  });
});

describe("mirror rebuild of a profile with an earlier file it cannot remove", () => {
  it("reports the file it left in place", async () => {
    const outputPath = tmp("mirror-left-out-");
    const home = tmp("mirror-left-home-");
    setEnv("HOME", home);
    setEnv("USERPROFILE", home);
    setEnv("NEOTOMA_MIRROR_PATH", tmp("mirror-left-main-"));
    const configDir = path.join(home, ".config", "neotoma");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      path.join(configDir, "config.json"),
      JSON.stringify({
        mirror: {
          profiles: [
            {
              id: "left-profile",
              entity_type: "subscription",
              filter: {},
              output_path: outputPath,
              filename_template: "{title}.md",
              index_enabled: false,
            },
          ],
        },
      })
    );
    const entityId = "ent_rebuildleft00000001";
    const store = [
      {
        entity_id: entityId,
        entity_type: "subscription",
        snapshot: { title: "Hook plain", webhook_secret: VALUE, note: "kept" },
      },
    ];
    const apiClient = {
      POST: async () => ({ data: { entities: store, total: store.length } }),
    } as unknown as NonNullable<Parameters<typeof rebuildMirror>[0]>["apiClient"];
    // An earlier file this profile wrote for the record, then edited by hand.
    const earlierFile = path.join(outputPath, "earlier-name.md");
    const session = new MirrorManifestSession();
    const manifest = await session.addRoot(outputPath);
    await manifest.write(earlierFile, `entity ${entityId}\n`, `${entityId}#left-profile`);
    await session.saveAll();
    writeFileSync(earlierFile, `edited by hand ${VALUE}\n`);

    const failure = await rebuildMirror({
      profileId: "left-profile",
      apiClient,
      kind: "entities",
      clean: false,
    }).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(MirrorCleanupIncompleteError);
    expect(String((failure as Error).message)).not.toContain(VALUE);
    expect(readFileSync(earlierFile, "utf8")).toContain("edited by hand");
  });
});
