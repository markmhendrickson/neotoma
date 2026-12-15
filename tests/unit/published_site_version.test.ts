import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

function runCheck(registryVersion: string, registryExitCode = 0) {
  const directory = mkdtempSync(join(tmpdir(), "neotoma-published-site-version-"));
  temporaryDirectories.push(directory);
  writeFileSync(
    join(directory, "npm"),
    `#!/bin/sh\nprintf '"%s"\\n' '${registryVersion}'\nexit ${registryExitCode}\n`,
    { mode: 0o755 }
  );
  return spawnSync(process.execPath, [script], {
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
    const path = resolve(root, "docs/topics/es/install/.published-version-mismatch-test.md");
    try {
      writeFileSync(path, "Install with neotoma@0.32.0.\n");
      const mismatch = runCheck("0.33.0");
      expect(mismatch.status).not.toBe(0);
      expect(mismatch.stderr).toContain(".published-version-mismatch-test.md");
      expect(mismatch.stderr).toContain("neotoma@0.32.0");
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("runs the guard before the Pages build command", async () => {
    const { readFileSync } = await import("node:fs");
    const scripts = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).scripts;
    expect(scripts["build:site:pages"]).toMatch(/^node scripts\/check_published_site_version\.mjs && /);
  });
});
