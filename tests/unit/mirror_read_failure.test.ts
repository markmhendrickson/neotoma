/**
 * A mirror pass that cannot read the stored records it needs fails with a typed error, so a
 * file or index written before a withholding change cannot stay in place under a normal result.
 * Synthetic values only; all output goes to temporary directories.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { db } from "../../src/db.ts";
import { MirrorReadFailedError, rebuildMirror } from "../../src/services/canonical_mirror.ts";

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

function profileEnv(outputPath: string) {
  const home = tmp("mirror-readfail-home-");
  setEnv("HOME", home);
  setEnv("USERPROFILE", home);
  setEnv("NEOTOMA_MIRROR_PATH", tmp("mirror-readfail-main-"));
  const configDir = path.join(home, ".config", "neotoma");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({
      mirror: {
        profiles: [
          {
            id: "readfail-profile",
            entity_type: "subscription",
            filter: {},
            output_path: outputPath,
            filename_template: "{title}.md",
            index_enabled: true,
          },
        ],
      },
    })
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("a mirror pass that cannot read the stored records", () => {
  it("fails when the entity snapshots cannot be read", async () => {
    setEnv("NEOTOMA_MIRROR_PATH", tmp("mirror-readfail-main-"));
    const from = db.from.bind(db);
    vi.spyOn(db, "from").mockImplementation(((table: string) => {
      if (table !== "entity_snapshots") return from(table);
      const failing: Record<string, unknown> = {};
      const chain = () => failing;
      for (const name of ["select", "eq", "in", "order", "limit", "gte", "lt"])
        failing[name] = chain;
      failing.then = (resolve: (value: unknown) => unknown) =>
        resolve({ data: null, error: { message: "read failed" } });
      return failing;
    }) as typeof db.from);
    await expect(rebuildMirror({ kind: "entities", clean: false })).rejects.toBeInstanceOf(
      MirrorReadFailedError
    );
  });

  it("fails when a profile's records cannot be fetched from the server", async () => {
    const outputPath = tmp("mirror-readfail-out-");
    profileEnv(outputPath);
    const apiClient = {
      POST: async () => ({ error: { status: 500, message: "unavailable" } }),
    } as unknown as NonNullable<Parameters<typeof rebuildMirror>[0]>["apiClient"];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(
      rebuildMirror({ profileId: "readfail-profile", apiClient, kind: "entities", clean: false })
    ).rejects.toThrow(/could not be read/);
    stderr.mockRestore();
  });

  it("names no record, path or value in the error", () => {
    const message = new MirrorReadFailedError("records").message;
    expect(message).not.toMatch(/ent_|\/|zqx/);
  });
});
