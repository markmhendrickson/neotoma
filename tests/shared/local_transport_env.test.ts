import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENV_KEYS = [
  "NEOTOMA_ENV",
  "NEOTOMA_SESSION_ENV",
  "NEOTOMA_CLI_PREFERRED_ENV",
  "NEOTOMA_TEST_SIMULATE_DIST_BUILD",
  "HOME",
  "USERPROFILE",
] as const;
type EnvKey = (typeof ENV_KEYS)[number];

const savedEnv: Partial<Record<EnvKey, string | undefined>> = {};

let tempHome: string | null = null;

function clearEnvKeys(): void {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
}

/** Write ~/.config/neotoma/config.json under the temp HOME with the given preferred_env (or no file). */
function writeConfigPreferredEnv(value: "prod" | "dev" | null): string {
  if (!tempHome) throw new Error("tempHome not initialized");
  const configDir = join(tempHome, ".config", "neotoma");
  mkdirSync(configDir, { recursive: true });
  const configPath = join(configDir, "config.json");
  if (value === null) {
    writeFileSync(configPath, JSON.stringify({}));
  } else {
    writeFileSync(configPath, JSON.stringify({ preferred_env: value }));
  }
  return configPath;
}

describe("resolveLocalTransportEnv", () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    clearEnvKeys();
    tempHome = mkdtempSync(join(tmpdir(), "neotoma-local-transport-test-"));
    process.env.HOME = tempHome;
    vi.resetModules();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    if (tempHome && existsSync(tempHome)) {
      rmSync(tempHome, { recursive: true, force: true });
    }
    tempHome = null;
  });

  it("returns 'production' when NEOTOMA_ENV=production overrides port inference", async () => {
    process.env.NEOTOMA_ENV = "production";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3080")).toBe("production");
  });

  it("returns 'development' when NEOTOMA_ENV=development overrides port inference", async () => {
    process.env.NEOTOMA_ENV = "development";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3180")).toBe("development");
  });

  it("maps NEOTOMA_SESSION_ENV=prod to 'production'", async () => {
    process.env.NEOTOMA_SESSION_ENV = "prod";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3080")).toBe("production");
  });

  it("maps NEOTOMA_SESSION_ENV=dev to 'development'", async () => {
    process.env.NEOTOMA_SESSION_ENV = "dev";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3180")).toBe("development");
  });

  it("maps NEOTOMA_CLI_PREFERRED_ENV=prod to 'production'", async () => {
    process.env.NEOTOMA_CLI_PREFERRED_ENV = "prod";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3080")).toBe("production");
  });

  it("maps NEOTOMA_CLI_PREFERRED_ENV=dev to 'development'", async () => {
    process.env.NEOTOMA_CLI_PREFERRED_ENV = "dev";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3180")).toBe("development");
  });

  it("reads preferred_env=prod from CLI config file when no env vars set", async () => {
    writeConfigPreferredEnv("prod");
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3080")).toBe("production");
  });

  it("reads preferred_env=dev from CLI config file when no env vars set", async () => {
    writeConfigPreferredEnv("dev");
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3180")).toBe("development");
  });

  it("infers 'production' from port 3180 when no env signal is present", async () => {
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3180")).toBe("production");
  });

  it("defaults to 'development' for port 3080 when no env signal is present", async () => {
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3080")).toBe("development");
  });

  it("defaults to 'development' when baseUrl is undefined", async () => {
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv(undefined)).toBe("development");
  });

  it("defaults to 'development' when baseUrl is malformed", async () => {
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("not-a-url")).toBe("development");
  });

  it("prioritizes NEOTOMA_ENV over NEOTOMA_SESSION_ENV, CLI_PREFERRED_ENV, config, and port", async () => {
    process.env.NEOTOMA_ENV = "development";
    process.env.NEOTOMA_SESSION_ENV = "prod";
    process.env.NEOTOMA_CLI_PREFERRED_ENV = "prod";
    writeConfigPreferredEnv("prod");
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3180")).toBe("development");
  });

  it("prioritizes NEOTOMA_SESSION_ENV over NEOTOMA_CLI_PREFERRED_ENV, config, and port", async () => {
    process.env.NEOTOMA_SESSION_ENV = "dev";
    process.env.NEOTOMA_CLI_PREFERRED_ENV = "prod";
    writeConfigPreferredEnv("prod");
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3180")).toBe("development");
  });

  it("prioritizes NEOTOMA_CLI_PREFERRED_ENV over config file and port inference", async () => {
    process.env.NEOTOMA_CLI_PREFERRED_ENV = "dev";
    writeConfigPreferredEnv("prod");
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3180")).toBe("development");
  });

  it("prioritizes config file preferred_env over port inference", async () => {
    writeConfigPreferredEnv("prod");
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3080")).toBe("production");
  });

  it("refuses an unrecognized preferred_env in the config file instead of falling through to port inference", async () => {
    if (!tempHome) throw new Error("tempHome not initialized");
    const configDir = join(tempHome, ".config", "neotoma");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ preferred_env: "bogus" }));
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(() => resolveLocalTransportEnv("http://localhost:3180")).toThrow(configPath);
    expect(() => resolveLocalTransportEnv("http://localhost:3180")).toThrow(
      /its preferred_env is not dev or prod/
    );
    expect(() => resolveLocalTransportEnv("http://localhost:3180")).not.toThrow(/bogus/);
  });

  it("refuses an unrecognized preferred_env even on a dist build", async () => {
    if (!tempHome) throw new Error("tempHome not initialized");
    const configDir = join(tempHome, ".config", "neotoma");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), JSON.stringify({ preferred_env: "staging" }));
    process.env.NEOTOMA_TEST_SIMULATE_DIST_BUILD = "1";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(() => resolveLocalTransportEnv(undefined)).toThrow(/preferred_env is not dev or prod/);
  });

  it.each([
    ["NEOTOMA_ENV", "staging"],
    ["NEOTOMA_SESSION_ENV", "production-ish"],
    ["NEOTOMA_CLI_PREFERRED_ENV", "prdo"],
  ] as const)(
    "refuses an unrecognized %s instead of falling through to later selectors or port inference",
    async (key, value) => {
      process.env[key] = value;
      writeConfigPreferredEnv("dev");
      const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
      expect(() => resolveLocalTransportEnv("http://localhost:3180")).toThrow(
        `The environment selected via ${key} is not recognized (value redacted)`
      );
      expect(() => resolveLocalTransportEnv("http://localhost:3180")).not.toThrow(value);
    }
  );

  it("treats a blank selector as absent and uses the next one", async () => {
    process.env.NEOTOMA_ENV = "  ";
    process.env.NEOTOMA_SESSION_ENV = "";
    process.env.NEOTOMA_CLI_PREFERRED_ENV = "prod";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3080")).toBe("production");
  });

  it("maps NEOTOMA_ENV=test to 'development', matching the data directory src/config.ts uses", async () => {
    process.env.NEOTOMA_ENV = "test";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3180")).toBe("development");
  });

  it("does not accept test from NEOTOMA_SESSION_ENV", async () => {
    process.env.NEOTOMA_SESSION_ENV = "test";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(() => resolveLocalTransportEnv("http://localhost:3180")).toThrow(/NEOTOMA_SESSION_ENV/);
  });

  it("refuses a malformed config file instead of falling through to port inference", async () => {
    if (!tempHome) throw new Error("tempHome not initialized");
    const configDir = join(tempHome, ".config", "neotoma");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), "{not valid json");
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(() => resolveLocalTransportEnv("http://localhost:3180")).toThrow(/not valid JSON/);
  });

  it("an explicit NEOTOMA_ENV still wins without reading a malformed config file", async () => {
    if (!tempHome) throw new Error("tempHome not initialized");
    const configDir = join(tempHome, ".config", "neotoma");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), "{not valid json");
    process.env.NEOTOMA_ENV = "development";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3180")).toBe("development");
  });

  // NEOTOMA_TEST_SIMULATE_DIST_BUILD is an internal test hook only. It allows these
  // tests to exercise the dist-build → production branch without physically running
  // from a dist/ directory. It must never be set in production environments.
  it("returns 'production' for dist build (no env vars, no config, any port)", async () => {
    process.env.NEOTOMA_TEST_SIMULATE_DIST_BUILD = "1";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3080")).toBe("production");
  });

  it("returns 'production' for dist build when baseUrl is undefined", async () => {
    process.env.NEOTOMA_TEST_SIMULATE_DIST_BUILD = "1";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv(undefined)).toBe("production");
  });

  it("dist build heuristic is overridden by NEOTOMA_ENV=development", async () => {
    process.env.NEOTOMA_ENV = "development";
    process.env.NEOTOMA_TEST_SIMULATE_DIST_BUILD = "1";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3080")).toBe("development");
  });

  it("dist build heuristic is overridden by NEOTOMA_SESSION_ENV=dev", async () => {
    process.env.NEOTOMA_SESSION_ENV = "dev";
    process.env.NEOTOMA_TEST_SIMULATE_DIST_BUILD = "1";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3080")).toBe("development");
  });

  it("dist build heuristic is overridden by config file preferred_env=dev", async () => {
    writeConfigPreferredEnv("dev");
    process.env.NEOTOMA_TEST_SIMULATE_DIST_BUILD = "1";
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3080")).toBe("development");
  });

  it("fails closed on a malformed config file instead of choosing the default database", async () => {
    const configPath = writeConfigPreferredEnv("prod");
    writeFileSync(configPath, '{"preferred_env": "prod", SECRET-CONTENT');
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(() => resolveLocalTransportEnv("http://localhost:3080")).toThrow(configPath);
    expect(() => resolveLocalTransportEnv("http://localhost:3080")).toThrow(/not valid JSON/);
    expect(() => resolveLocalTransportEnv("http://localhost:3080")).not.toThrow(/SECRET-CONTENT/);
  });

  it("treats a missing config file as no preference", async () => {
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(() => resolveLocalTransportEnv("http://localhost:3080")).not.toThrow();
  });
});
