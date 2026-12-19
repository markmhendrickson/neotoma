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

  it("ignores invalid preferred_env values in config file and falls through to port inference", async () => {
    if (!tempHome) throw new Error("tempHome not initialized");
    const configDir = join(tempHome, ".config", "neotoma");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), JSON.stringify({ preferred_env: "bogus" }));
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3180")).toBe("production");
  });

  it("ignores malformed config file and falls through to port inference", async () => {
    if (!tempHome) throw new Error("tempHome not initialized");
    const configDir = join(tempHome, ".config", "neotoma");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), "{not valid json");
    const { resolveLocalTransportEnv } = await import("../../src/shared/local_transport.ts");
    expect(resolveLocalTransportEnv("http://localhost:3180")).toBe("production");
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
});

describe("local transport target is explicit (#1905)", () => {
  const saved: Record<string, string | undefined> = {};
  const KEYS = [
    "NEOTOMA_ENV",
    "NEOTOMA_SESSION_ENV",
    "NEOTOMA_CLI_PREFERRED_ENV",
    "NEOTOMA_TEST_SIMULATE_DIST_BUILD",
    "HOME",
  ];
  let home: string;
  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    for (const k of KEYS) delete process.env[k];
    home = mkdtempSync(join(tmpdir(), "neotoma-local-transport-notice-"));
    process.env.HOME = home;
    vi.resetModules();
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("names the database and the override when the packaged-install default chose it", async () => {
    process.env.NEOTOMA_TEST_SIMULATE_DIST_BUILD = "1";
    const { resolveLocalTransportEnvWithSource, localTransportDefaultEnvNotice } =
      await import("../../src/shared/local_transport.ts");
    const resolved = resolveLocalTransportEnvWithSource("http://localhost:3080");
    expect(resolved).toEqual({ env: "production", source: "packaged_install_default" });
    const notice = localTransportDefaultEnvNotice(resolved.env, resolved.source);
    expect(notice).toContain("neotoma.prod.db (production)");
    expect(notice).toContain("--env dev");
    expect(notice).toContain("NEOTOMA_ENV=development");
  });

  it("prints no notice when an explicit signal chose the environment", async () => {
    process.env.NEOTOMA_TEST_SIMULATE_DIST_BUILD = "1";
    process.env.NEOTOMA_SESSION_ENV = "dev";
    const { resolveLocalTransportEnvWithSource, localTransportDefaultEnvNotice } =
      await import("../../src/shared/local_transport.ts");
    const resolved = resolveLocalTransportEnvWithSource(undefined);
    expect(resolved).toEqual({ env: "development", source: "NEOTOMA_SESSION_ENV" });
    expect(localTransportDefaultEnvNotice(resolved.env, resolved.source)).toBeNull();
  });
});

describe("assertLocalTransportTargetIsLocal (#2462)", () => {
  it("refuses a remote target with a message naming the target and the remedies", async () => {
    const { assertLocalTransportTargetIsLocal } =
      await import("../../src/shared/local_transport.ts");
    expect(() =>
      assertLocalTransportTargetIsLocal("https://hosted.example.com/some/path?x=1")
    ).toThrow(/https:\/\/hosted\.example\.com is a remote Neotoma instance.*--api-only/s);
  });

  it("does not leak the path or query string of the configured URL", async () => {
    const { assertLocalTransportTargetIsLocal } =
      await import("../../src/shared/local_transport.ts");
    let message = "";
    try {
      assertLocalTransportTargetIsLocal("https://hosted.example.com/mcp?token=abc");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain("token=abc");
  });

  it("redacts a configured URL that fails to parse", async () => {
    const { assertLocalTransportTargetIsLocal } =
      await import("../../src/shared/local_transport.ts");
    const raw = "https://[bad-host/private/path?token=abc";
    let message = "";
    try {
      assertLocalTransportTargetIsLocal(raw);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^Configured target \(redacted\) is not a valid http\(s\) URL/);
    expect(message).not.toContain("bad-host");
    expect(message).not.toContain("/private/path");
    expect(message).not.toContain("token=abc");
  });

  it.each([
    undefined,
    "",
    "http://localhost:3080",
    "http://127.0.0.1:3180",
    "http://[::1]:3080",
    "  HTTP://LOCALHOST:3080  ",
    "http:localhost:3080",
  ])("allows local or absent target %s", async (target) => {
    const { assertLocalTransportTargetIsLocal } =
      await import("../../src/shared/local_transport.ts");
    expect(() => assertLocalTransportTargetIsLocal(target)).not.toThrow();
  });
});

describe("assertLocalTransportTargetIsLocal alternate URL forms", () => {
  // Each form is one Node's URL parser resolves to a remote host; a scheme-slash
  // prefix check let them all through as "not a URL" and served them locally.
  it.each([
    ["no slashes", "http:example.com"],
    ["one slash", "http:/example.com"],
    ["backslashes", "http:\\\\example.com"],
    ["mixed slash and backslash", "http:/\\example.com"],
    ["three slashes", "http:///example.com"],
    ["uppercase scheme", "HTTP://example.com"],
    ["mixed-case scheme", "HtTpS://example.com"],
    ["uppercase scheme, no slashes", "HTTPS:example.com"],
    ["mixed-case host", "https://Example.COM"],
    ["leading whitespace", "   https://example.com"],
    ["trailing whitespace", "https://example.com   "],
    ["leading tab and newline", "\t\nhttps://example.com"],
    ["surrounding whitespace, no slashes", "  http:example.com  "],
    ["localhost as userinfo", "http://localhost@example.com"],
    ["localhost as subdomain", "http://localhost.example.com"],
  ])("refuses %s (%j) as a remote target", async (_label, target) => {
    const { assertLocalTransportTargetIsLocal } =
      await import("../../src/shared/local_transport.ts");
    expect(() => assertLocalTransportTargetIsLocal(target)).toThrow(
      /^Configured target https?:\/\/(localhost\.)?example\.com is a remote Neotoma instance/
    );
  });

  it.each([
    ["no scheme", "not-a-url"],
    ["bare host", "example.com"],
    ["non-http scheme", "ftp://example.com"],
    ["non-http scheme on localhost", "ftp://localhost"],
    ["file scheme", "file:///tmp/neotoma"],
    ["javascript scheme", "javascript:alert(1)"],
    ["empty host", "http://"],
    ["malformed IPv6 host", "https://[bad-host/private?token=abc"],
  ])("fails closed on %s (%j) and redacts it", async (_label, target) => {
    const { assertLocalTransportTargetIsLocal } =
      await import("../../src/shared/local_transport.ts");
    let message = "";
    try {
      assertLocalTransportTargetIsLocal(target);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^Configured target \(redacted\) is not a valid http\(s\) URL/);
    expect(message).not.toContain(target.trim());
  });
});

describe("getLocalTransportClient refuses a remote target at the sink", () => {
  it.each(["https://hosted.example.com", "http:example.com", "HTTP:\\\\example.com"])(
    "rejects a direct call with baseUrl %j before starting the local API",
    async (baseUrl) => {
      const { getLocalTransportClient, shutdownLocalTransport } =
        await import("../../src/shared/local_transport.ts");
      await expect(getLocalTransportClient({ baseUrl })).rejects.toThrow(
        /is a remote Neotoma instance, but this command would use the local transport/
      );
      // No child was started: shutdown has nothing to stop.
      await shutdownLocalTransport();
    }
  );

  it("rejects a direct call with an unparseable baseUrl", async () => {
    const { getLocalTransportClient } = await import("../../src/shared/local_transport.ts");
    await expect(getLocalTransportClient({ baseUrl: "not-a-url" })).rejects.toThrow(
      /^Configured target \(redacted\) is not a valid http\(s\) URL/
    );
  });
});
