/**
 * Parity: the Claude Code plugin hooks (`packages/claude-code-plugin/hooks/_routing.py`)
 * must choose the same Neotoma instance as the CLI's `resolveBaseUrl`
 * (`src/cli/config.ts`) for every combination of selectors. Each scenario sets
 * competing selectors, so a change in either order makes this test fail.
 *
 * Throwaway Neotoma-shaped `/health` servers on 127.0.0.1 stand in for the
 * session, port-file and config targets. No real home directory or config is
 * touched.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HOOKS_DIR = path.resolve(__dirname, "../../packages/claude-code-plugin/hooks");

const SELECTOR_ENV = [
  "NEOTOMA_BASE_URL",
  "NEOTOMA_SESSION_API_PORT",
  "NEOTOMA_SESSION_DEV_PORT",
  "NEOTOMA_SESSION_PROD_PORT",
  "NEOTOMA_SESSION_ENV",
  "NEOTOMA_MCP_USE_LOCAL_PORT_FILE",
  "NEOTOMA_MCP_LOCAL_HTTP_PORT_PROFILE",
  "NEOTOMA_PROJECT_ROOT",
  "NEOTOMA_ENV",
  "NEOTOMA_FORCE_LOCAL_TRANSPORT",
] as const;

type Scenario = {
  name: string;
  option?: string;
  env?: Record<string, string>;
  project?: Record<string, unknown>;
  user?: Record<string, unknown>;
  portFiles?: Record<string, number>;
  /** Ends in the CLI's auto-detect step, which probes 3080/3180. */
  reachesDefault?: boolean;
};

function startHealthServer(): Promise<http.Server> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      const body = JSON.stringify({ ok: true, version: "0.0.0" });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(body);
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function portOf(server: http.Server): number {
  return (server.address() as AddressInfo).port;
}

function probe(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/health`, { timeout: 500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

describe("Claude Code plugin routing matches the CLI's resolveBaseUrl", () => {
  const servers: http.Server[] = [];
  let tmp: string;
  let home: string;
  let savedEnv: NodeJS.ProcessEnv;
  let config: typeof import("../../src/cli/config.js");
  let ports: { a: number; b: number; c: number; d: number };
  let autoDetectQuiet = true;

  beforeAll(async () => {
    savedEnv = { ...process.env };
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-routing-parity-"));
    home = path.join(tmp, "home");
    fs.mkdirSync(home, { recursive: true });
    // CONFIG_PATH is fixed from the home directory at import time.
    process.env.HOME = home;
    config = await import("../../src/cli/config.js");
    for (let i = 0; i < 4; i += 1) servers.push(await startHealthServer());
    ports = {
      a: portOf(servers[0]),
      b: portOf(servers[1]),
      c: portOf(servers[2]),
      d: portOf(servers[3]),
    };
    autoDetectQuiet = !(await probe(3080)) && !(await probe(3180));
  });

  afterAll(async () => {
    for (const server of servers) await new Promise((r) => server.close(r));
    process.env = savedEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function scenarios(): Scenario[] {
    const { a, b, c, d } = ports;
    const url = (p: number) => `http://localhost:${p}`;
    return [
      {
        name: "flag-equivalent option beats environment and everything below",
        option: url(a),
        env: { NEOTOMA_BASE_URL: url(b), NEOTOMA_SESSION_API_PORT: String(c) },
        user: { base_url: url(d) },
      },
      {
        name: "environment beats session port and config",
        env: { NEOTOMA_BASE_URL: url(a), NEOTOMA_SESSION_API_PORT: String(b) },
        user: { base_url: url(c) },
      },
      {
        name: "active session port beats dev/prod ports, port file and config",
        env: {
          NEOTOMA_SESSION_API_PORT: String(a),
          NEOTOMA_SESSION_DEV_PORT: String(b),
          NEOTOMA_SESSION_PROD_PORT: String(c),
          NEOTOMA_MCP_USE_LOCAL_PORT_FILE: "1",
        },
        portFiles: { local_http_port_dev: d },
        user: { base_url: url(d) },
      },
      {
        name: "single session dev port beats port file and config",
        env: { NEOTOMA_SESSION_DEV_PORT: String(a), NEOTOMA_MCP_USE_LOCAL_PORT_FILE: "true" },
        portFiles: { local_http_port_dev: b },
        project: { base_url: url(c) },
      },
      {
        name: "both session ports with NEOTOMA_SESSION_ENV=dev pick dev",
        env: {
          NEOTOMA_SESSION_DEV_PORT: String(a),
          NEOTOMA_SESSION_PROD_PORT: String(b),
          NEOTOMA_SESSION_ENV: "dev",
        },
      },
      {
        name: "both session ports without NEOTOMA_SESSION_ENV pick prod",
        env: { NEOTOMA_SESSION_DEV_PORT: String(a), NEOTOMA_SESSION_PROD_PORT: String(b) },
        user: { base_url: url(c) },
      },
      {
        name: "port file beats project-local config",
        env: {
          NEOTOMA_MCP_USE_LOCAL_PORT_FILE: "yes",
          NEOTOMA_MCP_LOCAL_HTTP_PORT_PROFILE: "prod",
        },
        portFiles: { local_http_port_prod: a, local_http_port_dev: b },
        project: { base_url: url(c) },
      },
      {
        name: "dev port file read before the legacy port file",
        env: { NEOTOMA_MCP_USE_LOCAL_PORT_FILE: "1" },
        portFiles: { local_http_port_dev: a, local_http_port: b },
        user: { base_url: url(c) },
      },
      {
        name: "legacy port file used when the dev one is missing",
        env: { NEOTOMA_MCP_USE_LOCAL_PORT_FILE: "1", NEOTOMA_ENV: "development" },
        portFiles: { local_http_port: a },
        user: { base_url: url(c) },
      },
      {
        name: "port file switched off: config is used",
        portFiles: { local_http_port_dev: a },
        user: { base_url: url(b) },
      },
      {
        name: "port file on but absent: config is used",
        env: { NEOTOMA_MCP_USE_LOCAL_PORT_FILE: "1" },
        user: { base_url: url(a) },
      },
      {
        name: "project-local config beats user config",
        project: { base_url: url(a) },
        user: { base_url: url(b) },
      },
      { name: "user config alone", user: { base_url: url(a) } },
      {
        name: "project-local config without base_url replaces user config",
        project: { access_token: "made-up" },
        user: { base_url: url(a) },
        reachesDefault: true,
      },
      { name: "nothing selected", reachesDefault: true },
    ];
  }

  function setUp(s: Scenario): { cwd: string; root: string } {
    const dir = fs.mkdtempSync(path.join(tmp, "case-"));
    const cwd = path.join(dir, "project");
    const root = path.join(dir, "root");
    fs.mkdirSync(path.join(root, ".dev-serve"), { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.rmSync(path.join(home, ".config"), { recursive: true, force: true });
    if (s.project) {
      fs.mkdirSync(path.join(cwd, ".neotoma"));
      fs.writeFileSync(path.join(cwd, ".neotoma", "config.json"), JSON.stringify(s.project));
    }
    if (s.user) {
      fs.mkdirSync(path.join(home, ".config", "neotoma"), { recursive: true });
      fs.writeFileSync(
        path.join(home, ".config", "neotoma", "config.json"),
        JSON.stringify(s.user)
      );
    }
    for (const [name, port] of Object.entries(s.portFiles ?? {})) {
      fs.writeFileSync(path.join(root, ".dev-serve", name), `${port}\n`);
    }
    return { cwd, root };
  }

  function scenarioEnv(s: Scenario, root: string): Record<string, string> {
    const env: Record<string, string> = { ...(s.env ?? {}) };
    if (env.NEOTOMA_MCP_USE_LOCAL_PORT_FILE) env.NEOTOMA_PROJECT_ROOT = root;
    return env;
  }

  async function cliChoice(s: Scenario, cwd: string, env: Record<string, string>): Promise<string> {
    for (const name of SELECTOR_ENV) delete process.env[name];
    Object.assign(process.env, env);
    const effective = await config.readEffectiveConfig(cwd);
    return config.resolveBaseUrl(s.option, effective);
  }

  async function pluginChoice(
    s: Scenario,
    cwd: string,
    env: Record<string, string>
  ): Promise<{ source: string; base_url: string | null; error: string | null }> {
    const script = [
      "import json, sys",
      "from pathlib import Path",
      "sys.path.insert(0, sys.argv[1])",
      "import _routing",
      "r = _routing.resolve_route(cwd=Path(sys.argv[2]), home=Path(sys.argv[3]), option=sys.argv[4] or None)",
      "print(json.dumps({'source': r.source, 'base_url': r.base_url, 'error': r.error}))",
    ].join("\n");
    // Asynchronous on purpose: the health servers run on this event loop.
    const result = await new Promise<{ status: number; stdout: string; stderr: string }>(
      (resolve) => {
        execFile(
          "python3",
          ["-c", script, HOOKS_DIR, cwd, home, s.option ?? ""],
          { env: { PATH: process.env.PATH ?? "", HOME: home, ...env }, encoding: "utf-8" },
          (error, stdout, stderr) =>
            resolve({ status: error ? 1 : 0, stdout: String(stdout), stderr: String(stderr) })
        );
      }
    );
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as {
      source: string;
      base_url: string | null;
      error: string | null;
    };
  }

  it("chooses the same target for every selector combination", async () => {
    const checked: string[] = [];
    for (const s of scenarios()) {
      if (s.reachesDefault && !autoDetectQuiet) continue;
      const { cwd, root } = setUp(s);
      const env = scenarioEnv(s, root);
      const cli = await cliChoice(s, cwd, env);
      const plugin = await pluginChoice(s, cwd, env);
      expect({ scenario: s.name, target: plugin.base_url, error: plugin.error }).toEqual({
        scenario: s.name,
        target: cli,
        error: null,
      });
      checked.push(s.name);
    }
    // The instrument ran: every non-default scenario was compared.
    expect(checked.length).toBeGreaterThanOrEqual(13);
  });
});
