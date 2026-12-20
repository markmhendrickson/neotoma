/**
 * The canonical mirror reads and rewrites ~/.config/neotoma/config.json. An
 * unreadable or malformed file must fail closed: it must not become `{}` (which
 * moves the mirror to its default path) and a write must not overwrite the
 * user's whole config, including a stored base_url, with the mirror patch.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getMirrorConfig, setMirrorConfig } from "../../src/services/canonical_mirror.js";

describe("canonical mirror config read fails closed", () => {
  let home: string;
  let configPath: string;
  const savedHome = process.env.HOME;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "neotoma-mirror-config-"));
    configPath = path.join(home, ".config", "neotoma", "config.json");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    process.env.HOME = home;
  });
  afterEach(async () => {
    process.env.HOME = savedHome;
    await fs.rm(home, { recursive: true, force: true });
  });

  it("missing file: defaults apply", () => {
    expect(() => getMirrorConfig()).not.toThrow();
  });

  it("malformed file: getMirrorConfig throws naming the file", () => {
    const malformed = '{"base_url": "https://remote.example", "mirror": ';
    return fs.writeFile(configPath, malformed).then(() => {
      expect(() => getMirrorConfig()).toThrow(configPath);
    });
  });

  it("malformed file: setMirrorConfig leaves the file untouched", async () => {
    const malformed = '{"base_url": "https://remote.example", "mirror": ';
    await fs.writeFile(configPath, malformed);
    expect(() => setMirrorConfig({ enabled: true })).toThrow(/not valid JSON/);
    await expect(fs.readFile(configPath, "utf8")).resolves.toBe(malformed);
  });

  it("valid file: setMirrorConfig keeps the stored base_url", async () => {
    await fs.writeFile(configPath, JSON.stringify({ base_url: "https://remote.example" }));
    setMirrorConfig({ enabled: true });
    const written = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(written.base_url).toBe("https://remote.example");
    expect(written.mirror.enabled).toBe(true);
  });
});
