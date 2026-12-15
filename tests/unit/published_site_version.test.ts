import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const script = resolve(root, "scripts/check_published_site_version.mjs");
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function runCheck(registryVersion: string, registryExitCode = 0, scriptPath = script) {
  const directory = mkdtempSync(join(tmpdir(), "neotoma-published-site-version-"));
  temporaryDirectories.push(directory);
  writeFileSync(
    join(directory, "npm"),
    `#!/bin/sh\nprintf '"%s"\\n' '${registryVersion}'\nexit ${registryExitCode}\n`,
    { mode: 0o755 }
  );
  return spawnSync(process.execPath, [scriptPath], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH: `${directory}${delimiter}${process.env.PATH ?? ""}` },
  });
}

describe("published site version guard", () => {
  it("passes only when npm's latest version matches the site pin", () => {
    expect(runCheck("0.33.0").status).toBe(0);
    const mismatch = runCheck("0.33.1");
    expect(mismatch.status).not.toBe(0);
    expect(mismatch.stderr).toContain("0.33.1");
  });

  it("fails closed when npm cannot be read", () => {
    expect(runCheck("", 1).status).not.toBe(0);
    expect(runCheck("not-a-version").status).not.toBe(0);
  });

  it("rejects a mismatching Markdown install pin", () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "neotoma-install-guidance-"));
    temporaryDirectories.push(fixtureRoot);
    mkdirSync(resolve(fixtureRoot, "scripts"));
    mkdirSync(resolve(fixtureRoot, "frontend/src/site"), { recursive: true });
    mkdirSync(resolve(fixtureRoot, "docs/topics/install"), { recursive: true });
    mkdirSync(resolve(fixtureRoot, "docs/topics/es/install"), { recursive: true });
    const fixtureScript = resolve(fixtureRoot, "scripts/check_published_site_version.mjs");
    copyFileSync(script, fixtureScript);
    writeFileSync(
      resolve(fixtureRoot, "frontend/src/site/published_package_version.json"),
      '{"version":"0.33.0"}'
    );
    writeFileSync(resolve(fixtureRoot, "docs/topics/es/install/mismatch.md"), "Install with neotoma@0.32.0.\n");
    const mismatch = runCheck("0.33.0", 0, fixtureScript);
    expect(mismatch.status).not.toBe(0);
    expect(mismatch.stderr).toContain("mismatch.md");
    expect(mismatch.stderr).toContain("neotoma@0.32.0");
  });

  it("runs the guard before the Pages build command", async () => {
    const { readFileSync } = await import("node:fs");
    const scripts = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).scripts;
    expect(scripts["build:site:pages"]).toMatch(/^node scripts\/check_published_site_version\.mjs && /);
  });
});
