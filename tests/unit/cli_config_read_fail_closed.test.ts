/**
 * readConfig / readEffectiveConfig (src/cli/config.ts) fail closed: an
 * unreadable or malformed config file that could carry a target must not
 * silently become `{}` and fall through to local storage. Only a missing file
 * is treated as "no config". Errors name the file, never its contents.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readConfig, readEffectiveConfig } from "../../src/cli/config.js";

const SECRET = "SECRET-CONTENT-https://remote.example";

describe("readConfig fails closed", () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "neotoma-config-read-"));
    configPath = path.join(dir, "config.json");
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("missing file: returns {} (allowed)", async () => {
    await expect(readConfig(configPath)).resolves.toEqual({});
  });

  it("valid file: returns the stored target", async () => {
    await fs.writeFile(configPath, JSON.stringify({ base_url: "https://remote.example" }));
    await expect(readConfig(configPath)).resolves.toEqual({ base_url: "https://remote.example" });
  });

  it("unreadable file: throws naming the file", async () => {
    // A directory at the config path cannot be read as a file (EISDIR), even as root.
    await fs.mkdir(configPath);
    await expect(readConfig(configPath)).rejects.toThrow(configPath);
    await expect(readConfig(configPath)).rejects.toThrow(/could not be read \(EISDIR\)/);
  });

  it("malformed JSON: throws naming the file, not its contents", async () => {
    await fs.writeFile(configPath, `{"base_url": "${SECRET}", `);
    await expect(readConfig(configPath)).rejects.toThrow(configPath);
    await expect(readConfig(configPath)).rejects.toThrow(/not valid JSON/);
    await expect(readConfig(configPath)).rejects.not.toThrow(/SECRET-CONTENT/);
  });

  it.each([
    ["an array", "[]"],
    ["null", "null"],
    ["a string", JSON.stringify(SECRET)],
  ])("malformed shape (%s): throws", async (_label, text) => {
    await fs.writeFile(configPath, text);
    await expect(readConfig(configPath)).rejects.toThrow(/not a JSON object/);
  });

  it("malformed base_url type: throws instead of dropping the target", async () => {
    await fs.writeFile(configPath, JSON.stringify({ base_url: 3080 }));
    await expect(readConfig(configPath)).rejects.toThrow(/base_url is not a string/);
  });
});

describe("readEffectiveConfig fails closed on the project-local file", () => {
  let cwd: string;
  let localPath: string;

  beforeEach(async () => {
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), "neotoma-config-local-"));
    localPath = path.join(cwd, ".neotoma", "config.json");
    await fs.mkdir(path.dirname(localPath), { recursive: true });
  });
  afterEach(async () => {
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it("valid project-local file wins", async () => {
    await fs.writeFile(localPath, JSON.stringify({ base_url: "https://remote.example" }));
    await expect(readEffectiveConfig(cwd)).resolves.toMatchObject({
      base_url: "https://remote.example",
      _source: "project-local",
    });
  });

  it("malformed project-local file: throws instead of falling through", async () => {
    await fs.writeFile(localPath, `{"base_url": "${SECRET}"`);
    await expect(readEffectiveConfig(cwd)).rejects.toThrow(localPath);
    await expect(readEffectiveConfig(cwd)).rejects.not.toThrow(/SECRET-CONTENT/);
  });

  it("unreadable project-local file: throws", async () => {
    await fs.mkdir(localPath);
    await expect(readEffectiveConfig(cwd)).rejects.toThrow(/could not be read/);
  });
});
