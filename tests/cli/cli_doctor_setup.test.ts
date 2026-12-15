/**
 * Tests for `neotoma doctor`, `neotoma setup`, and permission-file writers.
 *
 * These tests exercise the pure functional surface (permission patchers,
 * setup runner with injected runners, doctor snapshot shape). They do not
 * exec the bundled CLI because these commands land before a release.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  patchClaudeCodeProject,
  patchCursorAllowlist,
  patchCodexConfig,
  writePermissionsForTool,
  toolFromString,
} from "../../src/cli/permissions.ts";
import {
  runSetup,
  buildVerifyLine,
  buildPrivacyTransportSummary,
  NO_MCP_ENTRY_WRITTEN_SUMMARY,
  describeWrittenMcpTransport,
  type SetupStepResult,
} from "../../src/cli/setup.ts";
import type { McpTransportChoice } from "../../src/cli/mcp_config_scan.ts";
import { getUserLevelConfigPaths, offerInstall } from "../../src/cli/mcp_config_scan.ts";
import { runPreflight } from "../../src/cli/preflight.ts";
import { applyCliInstructions, scanAgentInstructions } from "../../src/cli/agent_instructions_scan.ts";
import { createDefaultSetupRunners } from "../../src/cli/setup_runners.ts";
import { detectCurrentToolHint, detectDataDirRisks, runDoctor } from "../../src/cli/doctor.ts";
import { detectHooks } from "../../src/cli/hooks_detect.ts";

async function mkTmp(prefix: string): Promise<string> {
  return await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));
}

describe("permissions.patchClaudeCodeProject", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkTmp("ntm-claude");
  });
  afterEach(async () => {
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it("creates .claude/settings.local.json with neotoma wildcard allow entries", async () => {
    const patch = await patchClaudeCodeProject(cwd);
    expect(patch.changed).toBe(true);
    expect(patch.created).toBe(true);
    const parsed = JSON.parse(patch.after) as { permissions: { allow: string[] } };
    expect(parsed.permissions.allow).toContain("Bash(neotoma:*)");
    expect(parsed.permissions.allow).toContain("Bash(npm install -g neotoma:*)");
  });

  it("is idempotent — a second patch reports no change", async () => {
    await patchClaudeCodeProject(cwd);
    const second = await patchClaudeCodeProject(cwd);
    expect(second.changed).toBe(false);
  });

  it("does not rewrite a file whose content is equal but formatted differently (#1906)", async () => {
    // A settings.local.json that already contains all required entries but is
    // formatted compactly (no pretty-print / trailing newline, different key
    // order). Running setup to diagnose must NOT reformat it.
    const target = path.join(cwd, ".claude", "settings.local.json");
    await fs.mkdir(path.dirname(target), { recursive: true });
    const compact = JSON.stringify({
      permissions: { deny: [], allow: ["Bash(neotoma:*)", "Bash(npm install -g neotoma:*)"] },
    });
    await fs.writeFile(target, compact, "utf8");
    const mtimeBefore = (await fs.stat(target)).mtimeMs;

    const patch = await patchClaudeCodeProject(cwd);

    expect(patch.changed).toBe(false);
    // File bytes are untouched (no whitespace-only reformat).
    expect(await fs.readFile(target, "utf8")).toBe(compact);
    expect((await fs.stat(target)).mtimeMs).toBe(mtimeBefore);
  });

  it("merges entries without clobbering existing allow list", async () => {
    const target = path.join(cwd, ".claude", "settings.local.json");
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(
      target,
      `${JSON.stringify({ permissions: { allow: ["Bash(git:*)"] } }, null, 2)}\n`
    );
    const patch = await patchClaudeCodeProject(cwd);
    const parsed = JSON.parse(patch.after) as { permissions: { allow: string[] } };
    expect(parsed.permissions.allow).toEqual(
      expect.arrayContaining(["Bash(git:*)", "Bash(neotoma:*)", "Bash(npm install -g neotoma:*)"])
    );
  });

  it("respects --dry-run and does not touch disk", async () => {
    const patch = await patchClaudeCodeProject(cwd, { dryRun: true });
    expect(patch.changed).toBe(true);
    await expect(fs.stat(patch.path)).rejects.toThrow();
  });
});

describe("permissions.patchCursorAllowlist", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkTmp("ntm-cursor");
  });
  afterEach(async () => {
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it("writes .cursor/allowlist.json with neotoma entries", async () => {
    const patch = await patchCursorAllowlist(cwd);
    expect(patch.changed).toBe(true);
    const parsed = JSON.parse(patch.after) as { allow: string[] };
    expect(parsed.allow).toContain("neotoma *");
    expect(parsed.allow).toContain("npm install -g neotoma");
  });

  it("is idempotent on re-run", async () => {
    await patchCursorAllowlist(cwd);
    const second = await patchCursorAllowlist(cwd);
    expect(second.changed).toBe(false);
  });
});

describe("permissions.patchCodexConfig", () => {
  let home: string;
  let prevHome: string | undefined;
  beforeEach(async () => {
    home = await mkTmp("ntm-codex-home");
    prevHome = process.env.HOME;
    process.env.HOME = home;
  });
  afterEach(async () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    await fs.rm(home, { recursive: true, force: true });
  });

  it("creates ~/.codex/config.toml with [approvals] block", async () => {
    const patch = await patchCodexConfig();
    expect(patch.changed).toBe(true);
    expect(patch.after).toContain("[approvals]");
    expect(patch.after).toContain("neotoma *");
  });

  it("does not duplicate block when already present", async () => {
    await patchCodexConfig();
    const second = await patchCodexConfig();
    expect(second.changed).toBe(false);
  });
});

describe("permissions.toolFromString", () => {
  it("accepts common casings", () => {
    expect(toolFromString("claude-code")).toBe("claude-code");
    expect(toolFromString("ClaudeCode")).toBe("claude-code");
    expect(toolFromString("cursor")).toBe("cursor");
    expect(toolFromString("CODEX")).toBe("codex");
    expect(toolFromString("nope")).toBeNull();
  });
});

describe("permissions.writePermissionsForTool", () => {
  let cwd: string;
  let home: string;
  let prevHome: string | undefined;
  beforeEach(async () => {
    cwd = await mkTmp("ntm-perm-all-cwd");
    home = await mkTmp("ntm-perm-all-home");
    prevHome = process.env.HOME;
    process.env.HOME = home;
  });
  afterEach(async () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    await fs.rm(cwd, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  it("returns no patches for openclaw (native plugin path)", async () => {
    const patches = await writePermissionsForTool("openclaw", cwd);
    expect(patches).toEqual([]);
  });

  it("writes only the project-scope claude file by default", async () => {
    const patches = await writePermissionsForTool("claude-code", cwd);
    expect(patches).toHaveLength(1);
    expect(patches[0]!.path.endsWith(".claude/settings.local.json")).toBe(true);
  });

  it("writes both scopes when --scope both is requested", async () => {
    const patches = await writePermissionsForTool("claude-code", cwd, { scope: "both" });
    expect(patches).toHaveLength(2);
  });
});

describe("setup MCP target paths", () => {
  let cwd: string;
  let home: string;
  let previousHome: string | undefined;
  beforeEach(async () => {
    cwd = await mkTmp("ntm-setup-target");
    home = await mkTmp("ntm-setup-target-home");
    previousHome = process.env.HOME;
    process.env.HOME = home;
    await fs.writeFile(path.join(cwd, "package.json"), "{}");
  });
  afterEach(async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await fs.rm(cwd, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  it.each(["codex", "claude-desktop"] as const)(
    "creates a signing keypair when installing signed MCP preset for %s",
    async (harness) => {
      vi.resetModules();
      const { offerInstall: install } = await import("../../src/cli/mcp_config_scan.ts");
      const result = await install([], null, {
        cwd,
        harness,
        autoInstallScope: "project",
        autoInstallEnv: "both",
        mcpTransport: "a",
        assumeYes: true,
        silent: true,
      });
      expect(result.installed).toBe(true);
      const keyDir = path.join(home, ".neotoma", "aauth");
      const privateKey = JSON.parse(await fs.readFile(path.join(keyDir, "private.jwk"), "utf8"));
      const publicKey = JSON.parse(await fs.readFile(path.join(keyDir, "public.jwk"), "utf8"));
      expect(privateKey.kid).toBeTruthy();
      expect(publicKey.kid).toBe(privateKey.kid);
    }
  );

  it.each(["project", "user", "both"] as const)(
    "writes Codex config in %s scope without creating Cursor config",
    async (scope) => {
      const result = await offerInstall([], null, {
        cwd,
        harness: "codex",
        autoInstallScope: scope,
        autoInstallEnv: "both",
        assumeYes: true,
      });
      expect(result.installed).toBe(true);
      const paths = [
        path.join(cwd, ".codex", "config.toml"),
        path.join(home, ".codex", "config.toml"),
      ];
      for (const target of paths) {
        if (scope === "both" || target === paths[scope === "project" ? 0 : 1]) {
          const content = await fs.readFile(target, "utf8");
          expect(content).toContain("[mcp_servers.neotoma]");
          expect(content).toContain("[mcp_servers.neotoma-dev]");
        } else {
          await expect(fs.stat(target)).rejects.toThrow();
        }
      }
      await expect(fs.stat(path.join(cwd, ".cursor", "mcp.json"))).rejects.toThrow();
    }
  );

  it("creates Claude Desktop config and preserves existing servers", async () => {
    const desktop = getUserLevelConfigPaths().find((entry) => entry.env === "Claude Desktop")!.path;
    await fs.mkdir(path.dirname(desktop), { recursive: true });
    await fs.writeFile(desktop, JSON.stringify({ mcpServers: { other: { command: "other" } } }));
    const result = await offerInstall([], null, {
      cwd,
      harness: "claude-desktop",
      autoInstallScope: "project",
      autoInstallEnv: "both",
      assumeYes: true,
    });
    expect(result.updatedPaths).toEqual([desktop]);
    const config = JSON.parse(await fs.readFile(desktop, "utf8"));
    expect(config.mcpServers.other).toEqual({ command: "other" });
    expect(config.mcpServers.mcpsrv_neotoma).toBeDefined();
    expect(config.mcpServers.mcpsrv_neotoma_dev).toBeDefined();
    await expect(fs.stat(path.join(cwd, ".cursor", "mcp.json"))).rejects.toThrow();
  });

  it("keeps an existing Codex server and adds only the missing server", async () => {
    const target = path.join(cwd, ".codex", "config.toml");
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, '[mcp_servers.neotoma]\ncommand = "existing"\n');
    await offerInstall([], null, {
      cwd,
      harness: "codex",
      autoInstallScope: "project",
      assumeYes: true,
    });
    const content = await fs.readFile(target, "utf8");
    expect(content.match(/\[mcp_servers\.neotoma\]/g)).toHaveLength(1);
    expect(content).toContain('command = "existing"');
    expect(content).toContain("[mcp_servers.neotoma-dev]");
    await expect(
      offerInstall([], null, {
        cwd,
        harness: "codex",
        autoInstallScope: "project",
        rewriteExistingNeotoma: true,
        assumeYes: true,
      })
    ).rejects.toThrow("Cannot rewrite unmarked Codex MCP entries");
    expect(await fs.readFile(target, "utf8")).toBe(content);
  });

  it.each(['[mcp_servers."neotoma"]', "['mcp_servers'.'neotoma']"])(
    "preserves an existing quoted Codex server in %s",
    async (header) => {
      const target = path.join(cwd, ".codex", "config.toml");
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, `${header}\ncommand = "existing"\n`);
      await offerInstall([], null, {
        cwd,
        harness: "codex",
        autoInstallScope: "project",
        assumeYes: true,
      });
      const content = await fs.readFile(target, "utf8");
      expect(content).toContain(`${header}\ncommand = "existing"`);
      expect(content).toContain("[mcp_servers.neotoma-dev]");
      expect(content).not.toContain("[mcp_servers.neotoma]");
      await expect(
        offerInstall([], null, {
          cwd,
          harness: "codex",
          autoInstallScope: "project",
          rewriteExistingNeotoma: true,
          assumeYes: true,
        })
      ).rejects.toThrow("Cannot rewrite unmarked Codex MCP entries");
      expect(await fs.readFile(target, "utf8")).toBe(content);
    }
  );

  it("refuses malformed Claude Desktop config without replacing it", async () => {
    const target = getUserLevelConfigPaths().find((entry) => entry.env === "Claude Desktop")!.path;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, "{invalid");
    await expect(
      offerInstall([], null, {
        cwd,
        harness: "claude-desktop",
        autoInstallScope: "user",
        assumeYes: true,
      })
    ).rejects.toThrow("malformed Claude Desktop MCP config");
    expect(await fs.readFile(target, "utf8")).toBe("{invalid");
  });
});

describe("runSetup", () => {
  let cwd: string;
  let home: string;
  let prevHome: string | undefined;
  beforeEach(async () => {
    cwd = await mkTmp("ntm-setup-cwd");
    home = await mkTmp("ntm-setup-home");
    prevHome = process.env.HOME;
    process.env.HOME = home;
  });
  afterEach(async () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    await fs.rm(cwd, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  it("returns a report with all setup steps and honors --dry-run", async () => {
    const report = await runSetup({
      tool: "cursor",
      dryRun: true,
      cwd,
      runners: {
        init: async () => ({ id: "init", ok: true, changed: false, skipped: true, reason: "dry-run" }),
        mcpConfigure: async () => ({ id: "mcp-configure", ok: true, changed: true }),
        cliInstructionsConfigure: async () => ({
          id: "cli-instructions",
          ok: true,
          changed: false,
          skipped: true,
          reason: "dry-run",
        }),
      },
    });
    const stepIds = report.steps.map((s) => s.id);
    expect(stepIds).toEqual(["init", "mcp-configure", "cli-instructions", "hooks", "skills", "permissions"]);
    expect(report.dry_run).toBe(true);
    expect(report.tool).toBe("cursor");
    expect(report.overall_ok).toBe(true);
    expect(report.steps.find((s) => s.id === "hooks")?.reason).toBe("dry-run");
  });

  it("writes permission files when dryRun is false", async () => {
    const report = await runSetup({
      tool: "claude-code",
      dryRun: false,
      cwd,
      runners: {
        init: async () => ({ id: "init", ok: true, changed: false, skipped: true, reason: "stub" }),
        mcpConfigure: async () => ({ id: "mcp-configure", ok: true, changed: true }),
        cliInstructionsConfigure: async () => ({
          id: "cli-instructions",
          ok: true,
          changed: false,
          skipped: true,
          reason: "stub",
        }),
      },
    });
    expect(report.permission_patches.length).toBeGreaterThan(0);
    const claudePath = path.join(cwd, ".claude", "settings.local.json");
    const body = await fs.readFile(claudePath, "utf8");
    expect(body).toContain("Bash(neotoma:*)");
    expect(report.steps.find((s) => s.id === "hooks")?.reason).toBe("data-not-initialized");
  });

  it("uses the injected hooks installer when MCP is configured for a hook-capable tool", async () => {
    const report = await runSetup({
      tool: "cursor",
      dryRun: false,
      cwd,
      runners: {
        init: async () => ({ id: "init", ok: true, changed: false, skipped: true, reason: "stub" }),
        mcpConfigure: async () => ({ id: "mcp-configure", ok: true, changed: true }),
        cliInstructionsConfigure: async () => ({
          id: "cli-instructions",
          ok: true,
          changed: false,
          skipped: true,
          reason: "stub",
        }),
        hooksInstall: async () => ({ id: "hooks", ok: true, changed: true }),
      },
    });

    expect(report.steps.find((s) => s.id === "hooks")).toMatchObject({
      id: "hooks",
      ok: true,
      changed: true,
    });
  });

  it("default runners can skip hooks explicitly", async () => {
    const runners = createDefaultSetupRunners({ cwd, skipHooks: true, dryRun: true });
    const result = await runners.hooksInstall?.();
    expect(result).toMatchObject({
      id: "hooks",
      ok: true,
      skipped: true,
      reason: "skip-hooks",
    });
  });
});

describe("applyCliInstructions", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkTmp("ntm-cli-instructions");
    await fs.writeFile(path.join(cwd, "package.json"), "{}\n");
    await fs.mkdir(path.join(cwd, "docs", "developer"), { recursive: true });
    await fs.writeFile(
      path.join(cwd, "docs", "developer", "cli_agent_instructions.md"),
      "# Neotoma transport: MCP when available, CLI as backup\n\nUse CLI as backup.\n"
    );
  });
  afterEach(async () => {
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it("writes project applied rule files non-interactively with an explicit scope", async () => {
    const scan = await scanAgentInstructions(cwd, { includeUserLevel: false });
    const result = await applyCliInstructions(scan, { scope: "project" });
    expect(result.added.map((p) => path.relative(cwd, p)).sort()).toEqual([
      ".claude/rules/neotoma_cli.mdc",
      ".codex/neotoma_cli.md",
      ".cursor/rules/neotoma_cli.mdc",
    ]);
  });
});

describe("runDoctor", () => {
  it("detects Codex from Codex desktop environment variables", async () => {
    const cwd = await mkTmp("ntm-doctor-codex-env");
    try {
      await fs.mkdir(path.join(cwd, ".claude"), { recursive: true });
      await fs.mkdir(path.join(cwd, ".codex"), { recursive: true });

      expect(
        detectCurrentToolHint(cwd, {
          CODEX_SHELL: "1",
          CODEX_THREAD_ID: "thread-123",
          CLAUDE_CODE_ENTRYPOINT: "ambient",
        })
      ).toBe("codex");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("does not infer a current tool from ambiguous project markers", async () => {
    const cwd = await mkTmp("ntm-doctor-markers");
    try {
      await fs.mkdir(path.join(cwd, ".claude"), { recursive: true });
      await fs.mkdir(path.join(cwd, ".cursor"), { recursive: true });
      await fs.mkdir(path.join(cwd, ".codex"), { recursive: true });

      expect(detectCurrentToolHint(cwd, {})).toBeNull();
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("returns a snapshot with all top-level keys", async () => {
    const cwd = await mkTmp("ntm-doctor-cwd");
    try {
      const report = await runDoctor({ cwd });
      expect(report).toHaveProperty("neotoma");
      expect(report).toHaveProperty("data");
      expect(report).toHaveProperty("api");
      expect(report).toHaveProperty("mcp_servers_detected");
      expect(report).toHaveProperty("cli_instructions");
      expect(report).toHaveProperty("permission_files");
      expect(report).toHaveProperty("suggested_next_step");
      expect(typeof report.neotoma.installed).toBe("boolean");
      expect(typeof report.neotoma.node_on_path).toBe("boolean");
      expect(Array.isArray(report.data.risks)).toBe(true);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("flags macOS Documents data directories as SQLite risk", () => {
    const home = path.join(os.tmpdir(), "ntm-doctor-home");
    const risks = detectDataDirRisks({
      dataDir: path.join(home, "Documents", "data"),
      homeDir: home,
      platform: "darwin",
    });

    expect(risks.map((risk) => risk.code)).toContain("macos_synced_desktop_or_documents");
    expect(risks[0]?.suggested_action).toContain("storage set-data-dir");
  });

  it("flags prior SQLite repair artifacts", () => {
    const risks = detectDataDirRisks({
      dataDir: path.join(os.tmpdir(), "ntm-doctor-data"),
      platform: "linux",
      hasPriorRepairArtifacts: true,
    });

    expect(risks).toContainEqual(
      expect.objectContaining({
        code: "prior_sqlite_repair_artifacts",
      })
    );
  });

  it("includes a mirror block with inside_git_repo / gitignored shape", async () => {
    const cwd = await mkTmp("ntm-doctor-mirror-cwd");
    const repoRoot = await mkTmp("ntm-doctor-mirror-repo");
    const mirrorDir = path.join(repoRoot, "data", "mirror");
    const originalMirrorEnabled = process.env.NEOTOMA_MIRROR_ENABLED;
    const originalMirrorPath = process.env.NEOTOMA_MIRROR_PATH;
    try {
      await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
      await fs.mkdir(mirrorDir, { recursive: true });
      process.env.NEOTOMA_MIRROR_ENABLED = "false";
      process.env.NEOTOMA_MIRROR_PATH = mirrorDir;

      const report = await runDoctor({ cwd });

      expect(report).toHaveProperty("mirror");
      expect(report.mirror.enabled).toBe(false);
      expect(report.mirror.path).toBe(path.resolve(mirrorDir));
      expect(report.mirror.inside_git_repo).toBe(true);
      expect(report.mirror.git_repo_root).toBe(repoRoot);
      expect(report.mirror.gitignored).toBe(false);
      expect(report.mirror.eligible_for_offer).toBe(true);
    } finally {
      if (originalMirrorEnabled === undefined) delete process.env.NEOTOMA_MIRROR_ENABLED;
      else process.env.NEOTOMA_MIRROR_ENABLED = originalMirrorEnabled;
      if (originalMirrorPath === undefined) delete process.env.NEOTOMA_MIRROR_PATH;
      else process.env.NEOTOMA_MIRROR_PATH = originalMirrorPath;
      await fs.rm(cwd, { recursive: true, force: true });
      await fs.rm(repoRoot, { recursive: true, force: true });
    }
  });

  it("mirror.eligible_for_offer is false when mirror is enabled", async () => {
    const cwd = await mkTmp("ntm-doctor-mirror-on-cwd");
    const mirrorDir = await mkTmp("ntm-doctor-mirror-on");
    const originalMirrorEnabled = process.env.NEOTOMA_MIRROR_ENABLED;
    const originalMirrorPath = process.env.NEOTOMA_MIRROR_PATH;
    try {
      process.env.NEOTOMA_MIRROR_ENABLED = "true";
      process.env.NEOTOMA_MIRROR_PATH = mirrorDir;

      const report = await runDoctor({ cwd });

      expect(report.mirror.enabled).toBe(true);
      expect(report.mirror.eligible_for_offer).toBe(false);
    } finally {
      if (originalMirrorEnabled === undefined) delete process.env.NEOTOMA_MIRROR_ENABLED;
      else process.env.NEOTOMA_MIRROR_ENABLED = originalMirrorEnabled;
      if (originalMirrorPath === undefined) delete process.env.NEOTOMA_MIRROR_PATH;
      else process.env.NEOTOMA_MIRROR_PATH = originalMirrorPath;
      await fs.rm(cwd, { recursive: true, force: true });
      await fs.rm(mirrorDir, { recursive: true, force: true });
    }
  });
});

describe("detectHooks", () => {
  it("recognizes Cursor hooks written with command strings", async () => {
    const cwd = await mkTmp("ntm-hooks-cursor");
    try {
      await fs.mkdir(path.join(cwd, ".cursor"), { recursive: true });
      await fs.writeFile(
        path.join(cwd, ".cursor", "hooks.json"),
        JSON.stringify(
          {
            version: 1,
            hooks: {
              stop: [
                {
                  command: "node /opt/neotoma/packages/cursor-hooks/dist/stop.js",
                  loop_limit: 1,
                },
              ],
            },
          },
          null,
          2
        )
      );

      const report = await detectHooks({
        cwd,
        currentTool: "cursor",
        mcpConfigured: true,
      });

      expect(report.installed.cursor.present).toBe(true);
      expect(report.eligible_for_offer).toBe(false);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("buildVerifyLine", () => {
  function makeDoctor(overrides: {
    which_neotoma?: string | null;
    global_bin?: string | null;
    resolved_via?: string | null;
    version?: string | null;
    data_dir?: string;
    has_neotoma_mcp?: boolean;
  }): Parameters<typeof buildVerifyLine>[0] {
    // Use explicit key presence check so null values are preserved (not coalesced to defaults).
    const whichNeotoma = "which_neotoma" in overrides ? overrides.which_neotoma : "/usr/local/bin/neotoma";
    const globalBin = "global_bin" in overrides ? overrides.global_bin : "/usr/local/bin/neotoma";
    return {
      neotoma: {
        installed: true,
        which_neotoma: whichNeotoma,
        global_bin: globalBin,
        resolved_via: (overrides.resolved_via ?? "npm") as "npm" | "mise" | "nvm" | "fnm" | "path" | "unknown",
        version: overrides.version ?? "0.11.0",
        node_on_path: true,
        npm_global_root: null,
        global_package_dir: null,
        neotoma_on_path: whichNeotoma !== null && whichNeotoma !== undefined,
        path_fix_hint: null,
      },
      data: {
        config_dir: "/home/user/.config/neotoma",
        data_dir: overrides.data_dir ?? "/home/user/neotoma/data",
        db_exists: true,
        initialized: true,
        risks: [],
        suggested_safe_data_dir: null,
      },
      api: { running: false, env: null, port: null, pid: null, base_url: null },
      mcp_servers_detected: overrides.has_neotoma_mcp
        ? { cursor: { path: "/home/user/.cursor/mcp.json", has_neotoma: true, has_neotoma_dev: false } }
        : {},
      cli_instructions: {
        project: { cursor: false, claude: false, codex: false },
        user: { cursor: false, claude: false, codex: false },
      },
      permission_files: {
        claude_code_project: null,
        claude_code_user: null,
        cursor_project: null,
        codex_user: null,
      },
      current_tool_hint: null,
      hooks: {
        installed: {},
        eligible_for_offer: false,
      },
      mirror: { enabled: false, peers: [] },
      suggested_next_step: null,
    } as unknown as Parameters<typeof buildVerifyLine>[0];
  }

  it("produces the canonical single-line format agents grep for", () => {
    const line = buildVerifyLine(makeDoctor({}));
    expect(line).toMatch(/^Neotoma installed at .+ \(resolved via .+; v.+; data_dir=.+; mcp=.+\)$/);
  });

  it("includes the binary path", () => {
    const line = buildVerifyLine(makeDoctor({ which_neotoma: "/home/user/.local/bin/neotoma" }));
    expect(line).toContain("/home/user/.local/bin/neotoma");
  });

  it("includes the resolved_via manager", () => {
    const line = buildVerifyLine(makeDoctor({ resolved_via: "mise" }));
    expect(line).toContain("resolved via mise");
  });

  it("includes the version with v-prefix", () => {
    const line = buildVerifyLine(makeDoctor({ version: "0.12.3" }));
    expect(line).toContain("v0.12.3");
  });

  it("includes the data_dir", () => {
    const line = buildVerifyLine(makeDoctor({ data_dir: "/custom/data" }));
    expect(line).toContain("data_dir=/custom/data");
  });

  it("shows stdio when MCP is configured", () => {
    const line = buildVerifyLine(makeDoctor({ has_neotoma_mcp: true }));
    expect(line).toContain("mcp=stdio");
    expect(line).not.toContain("not yet configured");
  });

  it("notes mcp not configured when no MCP server detected", () => {
    const line = buildVerifyLine(makeDoctor({ has_neotoma_mcp: false }));
    expect(line).toContain("mcp=stdio (not yet configured)");
  });

  it("falls back to global_bin when binary is not on PATH", () => {
    const line = buildVerifyLine(
      makeDoctor({ which_neotoma: null, global_bin: "/home/user/.local/share/mise/bin/neotoma" })
    );
    expect(line).toContain("/home/user/.local/share/mise/bin/neotoma");
  });

  it("falls back to not-found message when neither path nor global_bin is available", () => {
    const line = buildVerifyLine(makeDoctor({ which_neotoma: null, global_bin: null }));
    expect(line).toContain("not found on PATH");
    expect(line).toContain("path_fix_hint");
  });

  it("runSetup report includes verify_line and privacy_transport_summary", async () => {
    const cwd = await mkTmp("ntm-verify-line");
    try {
      const report = await runSetup({
        tool: "cursor",
        dryRun: true,
        cwd,
        runners: {
          init: async () => ({ id: "init", ok: true, changed: false, skipped: true, reason: "dry-run" }),
          mcpConfigure: async () => ({ id: "mcp-configure", ok: true, changed: false, skipped: true, reason: "dry-run" }),
          cliInstructionsConfigure: async () => ({ id: "cli-instructions", ok: true, changed: false, skipped: true, reason: "dry-run" }),
        },
      });
      expect(report.verify_line).toMatch(/^Neotoma installed at .+ \(resolved via .+; v.+; data_dir=.+; mcp=.+\)$/);
      expect(report.privacy_transport_summary).toBe(NO_MCP_ENTRY_WRITTEN_SUMMARY);
      expect(report.privacy_transport_summary).not.toMatch(/no network|no egress/i);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  const PRESETS: McpTransportChoice[] = ["a", "b", "c", "d", "e"];
  // Values `normalizeInitMcpTransport` (src/cli/index.ts) accepts for --mcp-transport.
  const ACCEPTED_OVERRIDES = new Set([
    "1", "2", "3", "4", "5", "a", "b", "c", "d", "e",
    "signed", "signed-dev-shim", "dev-shim", "shim",
  ]);
  function suggestedOverrides(summary: string): string[] {
    return [...summary.matchAll(/--mcp-transport[= ](\S+?)[.,;)]?(\s|$)/g)].map((m) => m[1]);
  }

  // Any wording that claims the absence of network activity.
  const NO_NETWORK_CLAIM =
    /no network|no egress|offline|never contacts|makes no (network )?requests|without (any )?network/i;

  it("gives each written preset its own wording and no preset claims no network activity", () => {
    const summaries = PRESETS.map((transport) =>
      buildPrivacyTransportSummary([{ server_key: "neotoma", transport }])
    );
    expect(new Set(summaries).size).toBe(PRESETS.length);
    PRESETS.forEach((transport, i) => {
      const summary = summaries[i];
      const description = describeWrittenMcpTransport(transport);
      expect(summary).toContain("neotoma (");
      expect(summary).toContain(`preset ${transport}`);
      for (const text of [summary, description]) {
        expect(text).not.toMatch(/no network/i);
        expect(text).not.toMatch(/no egress/i);
        expect(text).not.toMatch(NO_NETWORK_CLAIM);
      }
      if (transport === "a" || transport === "d" || transport === "e") {
        expect(summary).toContain("signed HTTP MCP endpoint");
      }
    });
  });

  it("says preset c starts a server that checks the npm registry unless NO_UPDATE_NOTIFIER=1", () => {
    const description = describeWrittenMcpTransport("c");
    expect(description).toContain("local stdio command");
    expect(description).toMatch(/npm registry for updates/);
    expect(description).toContain("NO_UPDATE_NOTIFIER=1");
  });

  it("says other entries were not checked when a stdio entry is written next to an existing one", () => {
    const summary = buildPrivacyTransportSummary([{ server_key: "neotoma-dev", transport: "c" }]);
    expect(summary).toContain(
      "Any other Neotoma entries in your MCP config, including any setup repaired or re-pointed to a new port, are not described here and were not checked."
    );
    // A written preset c entry is described by its mechanism, never as making no network requests.
    expect(summary).toMatch(/neotoma-dev \(preset c: local stdio command[^)]*NO_UPDATE_NOTIFIER=1\)/);
    expect(summary).not.toMatch(NO_NETWORK_CLAIM);
    expect(summary).not.toMatch(/^Transport: local stdio/);
  });

  it("reports nothing written for an empty or absent write list", () => {
    expect(buildPrivacyTransportSummary(undefined)).toBe(NO_MCP_ENTRY_WRITTEN_SUMMARY);
    expect(buildPrivacyTransportSummary([])).toBe(NO_MCP_ENTRY_WRITTEN_SUMMARY);
    expect(NO_MCP_ENTRY_WRITTEN_SUMMARY).toContain("describes no Neotoma MCP entry");
    expect(NO_MCP_ENTRY_WRITTEN_SUMMARY).toContain("were not checked");
  });

  it("describes every preset without a no-network claim, and never throws", () => {
    for (const transport of PRESETS) {
      const description = describeWrittenMcpTransport(transport);
      expect(description).not.toMatch(NO_NETWORK_CLAIM);
    }
  });

  it("only suggests --mcp-transport values the CLI accepts", () => {
    const all = [
      buildPrivacyTransportSummary(undefined),
      ...PRESETS.map((transport) => buildPrivacyTransportSummary([{ server_key: "neotoma", transport }])),
    ];
    for (const summary of all) {
      expect(summary).not.toContain("--mcp-transport=http");
      for (const value of suggestedOverrides(summary)) {
        expect(ACCEPTED_OVERRIDES.has(value)).toBe(true);
      }
    }
  });

  describe("runSetup privacy_transport_summary", () => {
    const passthrough = {
      init: async () => ({ id: "init", ok: true, changed: false, skipped: true, reason: "x" }),
      cliInstructionsConfigure: async () => ({
        id: "cli-instructions",
        ok: true,
        changed: false,
        skipped: true,
        reason: "x",
      }),
      hooksInstall: async () => ({ id: "hooks", ok: true, changed: false, skipped: true, reason: "x" }),
    };

    async function summaryFor(mcpStep: SetupStepResult, dryRun = false): Promise<string> {
      const cwd = await mkTmp("ntm-transport-line");
      try {
        const report = await runSetup({
          tool: "cursor",
          dryRun,
          cwd,
          skipPermissions: true,
          skipSkills: true,
          runners: { ...passthrough, mcpConfigure: async () => mcpStep },
        });
        return report.privacy_transport_summary;
      } finally {
        await fs.rm(cwd, { recursive: true, force: true });
      }
    }

    it("describes the entries the MCP step wrote", async () => {
      const summary = await summaryFor({
        id: "mcp-configure",
        ok: true,
        changed: true,
        details: {
          installed: true,
          written: [
            { server_key: "neotoma-dev", transport: "c" },
            { server_key: "neotoma", transport: "c" },
          ],
        },
      });
      expect(summary).toContain("neotoma-dev (preset c:");
      expect(summary).toContain("neotoma (preset c:");
      expect(summary).toContain("were not checked");
      // A run that writes preset c entries claims no absence of network activity.
      expect(summary).not.toMatch(NO_NETWORK_CLAIM);
      expect(summary).toContain("NO_UPDATE_NOTIFIER=1");
      // Setup may have repaired or re-ported other entries, so the line must not
      // claim they were left alone.
      expect(summary).not.toMatch(/unchanged/i);
      expect(summary).not.toMatch(/\bleft\b/i);
    });

    it("on the repair path claims nothing was written or unchanged and says existing entries were not checked", async () => {
      const summary = await summaryFor({
        id: "mcp-configure",
        ok: true,
        changed: true,
        skipped: false,
        details: { installed: true, message: "Fixed 1 config file(s)" },
      });
      expect(summary).not.toMatch(/wrote no/i);
      expect(summary).not.toMatch(/unchanged/i);
      expect(summary).toContain("existing entries");
      expect(summary).toContain("were not checked");
    });

    it("gives the nothing-written line on every path that writes nothing", async () => {
      const nothingWritten = [
        { id: "mcp-configure", ok: true, changed: false, skipped: true, reason: "already-configured", details: { installed: false, message: "Dev and prod Neotoma servers are already configured." } },
        { id: "mcp-configure", ok: true, changed: false, skipped: true, reason: "already-configured", details: { installed: false, message: "MCP configuration skipped." } },
        { id: "mcp-configure", ok: true, changed: false, skipped: true, reason: "already-configured", details: { installed: false, message: "Installation cancelled." } },
        // Fix path: installed but no `written` reported.
        { id: "mcp-configure", ok: true, changed: true, skipped: false, details: { installed: true, message: "Fixed 1 config file(s)" } },
      ];
      for (const step of nothingWritten) {
        expect(await summaryFor(step)).toBe(NO_MCP_ENTRY_WRITTEN_SUMMARY);
      }
      // Dry run never writes, even if a runner claimed otherwise.
      expect(
        await summaryFor(
          { id: "mcp-configure", ok: true, changed: true, skipped: true, reason: "dry-run" },
          true
        )
      ).toBe(NO_MCP_ENTRY_WRITTEN_SUMMARY);
    });
  });
});

describe("runPreflight", () => {
  async function mkTmp(prefix: string): Promise<string> {
    return fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));
  }

  it("returns overall_ok=false and null patches when no tool is specified", async () => {
    const report = await runPreflight({});
    expect(report.overall_ok).toBe(false);
    expect(report.tool).toBeNull();
    expect(report.patches).toHaveLength(0);
  });

  it("returns overall_ok=false for unknown tool string", async () => {
    const report = await runPreflight({ tool: "not-a-tool" });
    expect(report.overall_ok).toBe(false);
    expect(report.tool).toBeNull();
  });

  it("prints copy-paste block for claude-code without --apply", async () => {
    const report = await runPreflight({ tool: "claude-code" });
    expect(report.overall_ok).toBe(true);
    expect(report.apply).toBe(false);
    expect(report.copy_paste_block).toMatch(/Bash\(neotoma:\*\)/);
    expect(report.patches).toHaveLength(0);
  });

  it("prints copy-paste block for cursor without --apply", async () => {
    const report = await runPreflight({ tool: "cursor" });
    expect(report.overall_ok).toBe(true);
    expect(report.copy_paste_block).toMatch(/neotoma \*/);
    expect(report.patches).toHaveLength(0);
  });

  it("prints copy-paste block for codex without --apply", async () => {
    const report = await runPreflight({ tool: "codex" });
    expect(report.overall_ok).toBe(true);
    expect(report.copy_paste_block).toMatch(/\[approvals\]/);
    expect(report.patches).toHaveLength(0);
  });

  it("prints informational block for tools without allowlist files", async () => {
    for (const tool of ["claude-desktop", "openclaw", "windsurf", "continue", "vscode"] as const) {
      const report = await runPreflight({ tool });
      expect(report.overall_ok).toBe(true);
      expect(report.copy_paste_block).toBeTruthy();
      expect(report.patches).toHaveLength(0);
    }
  });

  it("applies permissions for claude-code when --apply is set", async () => {
    const cwd = await mkTmp("ntm-preflight-claude");
    try {
      const report = await runPreflight({ tool: "claude-code", apply: true, scope: "project", cwd });
      expect(report.overall_ok).toBe(true);
      expect(report.apply).toBe(true);
      expect(report.copy_paste_block).toBeNull();
      expect(report.patches.length).toBeGreaterThan(0);
      expect(report.patches.some((p) => p.changed)).toBe(true);
      // Verify the file was written
      const written = await fs.readFile(path.join(cwd, ".claude", "settings.local.json"), "utf8");
      const parsed = JSON.parse(written) as { permissions?: { allow?: string[] } };
      expect(parsed.permissions?.allow).toContain("Bash(neotoma:*)");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("applies permissions for cursor when --apply is set", async () => {
    const cwd = await mkTmp("ntm-preflight-cursor");
    try {
      const report = await runPreflight({ tool: "cursor", apply: true, cwd });
      expect(report.overall_ok).toBe(true);
      expect(report.patches.length).toBeGreaterThan(0);
      const written = await fs.readFile(path.join(cwd, ".cursor", "allowlist.json"), "utf8");
      const parsed = JSON.parse(written) as { allow?: string[] };
      expect(parsed.allow).toContain("neotoma *");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("reports already_ok=true when permissions are already present", async () => {
    const cwd = await mkTmp("ntm-preflight-already");
    try {
      // Apply once
      await runPreflight({ tool: "cursor", apply: true, cwd });
      // Apply again
      const report = await runPreflight({ tool: "cursor", apply: true, cwd });
      expect(report.overall_ok).toBe(true);
      expect(report.already_ok).toBe(true);
      expect(report.patches.every((p) => !p.changed)).toBe(true);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("dry-run does not write files", async () => {
    const cwd = await mkTmp("ntm-preflight-dry");
    try {
      const report = await runPreflight({ tool: "cursor", apply: true, dryRun: true, cwd });
      expect(report.dry_run).toBe(true);
      const exists = await fs.access(path.join(cwd, ".cursor", "allowlist.json")).then(() => true).catch(() => false);
      expect(exists).toBe(false);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});
