/**
 * Every value that selects the CLI environment (and so the database and API
 * port) is validated: --env, NEOTOMA_ENV, NEOTOMA_SESSION_ENV,
 * NEOTOMA_CLI_PREFERRED_ENV and the stored config preferred_env. An
 * unrecognized value stops the command with an error that names its source,
 * never its value, instead of falling back to a build or port default. An
 * absent value still uses the default. The local transport resolver is covered
 * in tests/shared/local_transport_env.test.ts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EnvSelectorError, parseEnvSelector } from "../../src/shared/env_selector.js";
import { ConfigFileError, parseConfigFileText } from "../../src/shared/config_file.js";
import { resolveBaseUrl } from "../../src/cli/config.js";

describe("parseEnvSelector", () => {
  it.each([
    ["dev", "dev"],
    ["development", "dev"],
    [" PROD ", "prod"],
    ["production", "prod"],
  ] as const)("accepts %j", (value, expected) => {
    expect(parseEnvSelector(value, "--env")).toBe(expected);
  });

  it.each([undefined, null, "", "   "])("treats %j as absent", (value) => {
    expect(parseEnvSelector(value, "--env")).toBeNull();
  });

  it.each(["staging", "prdo", "all", "constructor", "test"])(
    "refuses %j from --env, naming the source and not the value",
    (value) => {
      expect(() => parseEnvSelector(value, "--env")).toThrow(EnvSelectorError);
      expect(() => parseEnvSelector(value, "--env")).toThrow(
        "The environment selected via --env is not recognized (value redacted)"
      );
      expect(() => parseEnvSelector(value, "--env")).not.toThrow(new RegExp(`\\b${value}\\b`));
    }
  );

  it("refuses a non-string stored preferred_env", () => {
    expect(() => parseEnvSelector(42, "the stored config preferred_env")).toThrow(
      /via the stored config preferred_env/
    );
  });

  it("accepts test only from NEOTOMA_ENV", () => {
    expect(parseEnvSelector("test", "NEOTOMA_ENV")).toBe("dev");
    expect(() => parseEnvSelector("test", "NEOTOMA_SESSION_ENV")).toThrow(EnvSelectorError);
    expect(() => parseEnvSelector("test", "NEOTOMA_CLI_PREFERRED_ENV")).toThrow(EnvSelectorError);
  });
});

describe("parseConfigFileText preferred_env", () => {
  const configPath = "/tmp/neotoma-config.json";

  it("refuses an unrecognized preferred_env without quoting it", () => {
    const parse = () =>
      parseConfigFileText(JSON.stringify({ preferred_env: "SECRET-ish" }), configPath);
    expect(parse).toThrow(ConfigFileError);
    expect(parse).toThrow(`${configPath}: its preferred_env is not dev or prod`);
    expect(parse).not.toThrow(/SECRET-ish/);
  });

  it("refuses a non-string preferred_env", () => {
    expect(() => parseConfigFileText(JSON.stringify({ preferred_env: 1 }), configPath)).toThrow(
      /preferred_env is not dev or prod/
    );
  });

  it.each(["dev", "prod", "production", "development"])("accepts preferred_env %j", (value) => {
    expect(parseConfigFileText(JSON.stringify({ preferred_env: value }), configPath)).toEqual({
      preferred_env: value,
    });
  });

  it("accepts an absent preferred_env", () => {
    expect(parseConfigFileText("{}", configPath)).toEqual({});
  });
});

describe("resolveBaseUrl environment selectors (src/cli/config.ts)", () => {
  const KEYS = [
    "NEOTOMA_BASE_URL",
    "NEOTOMA_SESSION_ENV",
    "NEOTOMA_SESSION_DEV_PORT",
    "NEOTOMA_SESSION_PROD_PORT",
    "NEOTOMA_SESSION_API_PORT",
    "NEOTOMA_MCP_USE_LOCAL_PORT_FILE",
  ];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("refuses an unrecognized NEOTOMA_SESSION_ENV instead of auto-detecting", async () => {
    process.env.NEOTOMA_SESSION_ENV = "staging";
    await expect(resolveBaseUrl(undefined, {})).rejects.toThrow(
      /environment selected via NEOTOMA_SESSION_ENV is not recognized/
    );
  });

  it("refuses an unrecognized NEOTOMA_SESSION_ENV when both session ports are set", async () => {
    process.env.NEOTOMA_SESSION_DEV_PORT = "4321";
    process.env.NEOTOMA_SESSION_PROD_PORT = "4322";
    process.env.NEOTOMA_SESSION_ENV = "staging";
    await expect(resolveBaseUrl(undefined, {})).rejects.toThrow(/NEOTOMA_SESSION_ENV/);
  });

  it("an absent NEOTOMA_SESSION_ENV with both session ports keeps the prod default", async () => {
    process.env.NEOTOMA_SESSION_DEV_PORT = "4321";
    process.env.NEOTOMA_SESSION_PROD_PORT = "4322";
    await expect(resolveBaseUrl(undefined, {})).resolves.toMatch(/:4322$/);
  });

  it("refuses an unrecognized stored preferred_env instead of auto-detecting", async () => {
    await expect(
      resolveBaseUrl(undefined, { preferred_env: "staging" as unknown as "dev" })
    ).rejects.toThrow(/via the stored config preferred_env is not recognized/);
  });
});

describe("--env flag (runCli)", () => {
  let tempHome: string;
  const savedHome = process.env.HOME;
  const savedSession = process.env.NEOTOMA_SESSION_ENV;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "neotoma-env-flag-"));
    process.env.HOME = tempHome;
    delete process.env.NEOTOMA_SESSION_ENV;
  });
  afterEach(() => {
    process.env.HOME = savedHome;
    if (savedSession === undefined) delete process.env.NEOTOMA_SESSION_ENV;
    else process.env.NEOTOMA_SESSION_ENV = savedSession;
    rmSync(tempHome, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("refuses an unrecognized --env before any command runs", async () => {
    const { runCli } = await import("../../src/cli/index.ts");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const run = runCli(["node", "neotoma", "--env", "staging", "--json", "storage", "info"]);
    await expect(run).rejects.toThrow(
      "The environment selected via --env is not recognized (value redacted)"
    );
    expect(process.env.NEOTOMA_SESSION_ENV).toBeUndefined();
  });
});
