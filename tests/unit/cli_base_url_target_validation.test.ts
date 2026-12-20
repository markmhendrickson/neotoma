/**
 * Issue #2462 (CLI surface): the CLI must never silently use local storage when
 * a remote target is configured, and must refuse a configured target it cannot
 * parse instead of falling back to a default.
 *
 * Covers each configured input (flag, NEOTOMA_BASE_URL, stored config base_url)
 * at both CLI resolution boundaries:
 * - `resolveBaseUrl` in src/cli/config.ts — the path used with --api-only;
 * - `resolveForcedLocalBaseUrl` in src/cli/index.ts — the path used by the
 *   default local transport (no --api-only).
 */
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { classifyBaseUrlTarget } from "../../src/shared/base_url_target.js";
import { resolveBaseUrl, type Config } from "../../src/cli/config.js";

const ENV_KEYS = [
  "NEOTOMA_BASE_URL",
  "NEOTOMA_SESSION_DEV_PORT",
  "NEOTOMA_SESSION_PROD_PORT",
  "NEOTOMA_SESSION_API_PORT",
  "NEOTOMA_SESSION_ENV",
  "NEOTOMA_MCP_USE_LOCAL_PORT_FILE",
  "NEOTOMA_MCP_LOCAL_HTTP_PORT_PROFILE",
  "NEOTOMA_PROJECT_ROOT",
];

function clearEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

const ALTERNATE_SLASH_FORMS = [
  "http:remote.example",
  "http:/remote.example",
  "http:\\\\remote.example",
];

describe("classifyBaseUrlTarget", () => {
  it("classifies remote, local, invalid and empty values", () => {
    expect(classifyBaseUrlTarget("https://remote.example/")).toEqual({
      kind: "remote",
      url: "https://remote.example",
    });
    expect(classifyBaseUrlTarget("  HTTPS://Remote.Example  ")).toEqual({
      kind: "remote",
      url: "https://remote.example",
    });
    expect(classifyBaseUrlTarget("http://127.0.0.1:3080")?.kind).toBe("local");
    expect(classifyBaseUrlTarget("http://localhost:3180/")?.kind).toBe("local");
    expect(classifyBaseUrlTarget("http://[::1]:3080")?.kind).toBe("local");
    expect(classifyBaseUrlTarget("ftp://remote.example")).toEqual({ kind: "invalid" });
    expect(classifyBaseUrlTarget("not a url")).toEqual({ kind: "invalid" });
    expect(classifyBaseUrlTarget("http://")).toEqual({ kind: "invalid" });
    expect(classifyBaseUrlTarget(undefined)).toBeNull();
    expect(classifyBaseUrlTarget("   ")).toBeNull();
  });

  it.each(ALTERNATE_SLASH_FORMS)("classifies alternate slash form %s by its parsed host", (v) => {
    expect(classifyBaseUrlTarget(v)).toEqual({ kind: "remote", url: "http://remote.example" });
  });
});

describe("resolveBaseUrl (src/cli/config.ts, --api-only path)", () => {
  beforeEach(clearEnv);
  afterEach(() => {
    clearEnv();
    vi.restoreAllMocks();
  });

  it("flag: returns a valid remote, normalized", async () => {
    await expect(resolveBaseUrl("HTTPS://Remote.Example/")).resolves.toBe("https://remote.example");
  });

  it.each(["ftp://remote.example", "not a url"])(
    "flag: refuses invalid %s, redacted",
    async (v) => {
      await expect(resolveBaseUrl(v)).rejects.toThrow(/--base-url is not a valid http\(s\) URL/);
      await expect(resolveBaseUrl(v)).rejects.not.toThrow(v);
    }
  );

  it.each(ALTERNATE_SLASH_FORMS)(
    "flag: alternate slash form %s resolves to the remote",
    async (v) => {
      await expect(resolveBaseUrl(v)).resolves.toBe("http://remote.example");
    }
  );

  it("NEOTOMA_BASE_URL: accepts uppercase HTTPS:// (was ignored by a case-sensitive check)", async () => {
    process.env.NEOTOMA_BASE_URL = "HTTPS://remote.example";
    await expect(resolveBaseUrl(undefined)).resolves.toBe("https://remote.example");
  });

  it("NEOTOMA_BASE_URL: refuses ftp:// instead of ignoring it", async () => {
    process.env.NEOTOMA_BASE_URL = "ftp://remote.example";
    await expect(resolveBaseUrl(undefined)).rejects.toThrow(
      /NEOTOMA_BASE_URL is not a valid http\(s\) URL \(value redacted\)/
    );
  });

  it("NEOTOMA_BASE_URL: alternate slash form resolves to the remote", async () => {
    process.env.NEOTOMA_BASE_URL = "http:\\\\remote.example";
    await expect(resolveBaseUrl(undefined)).resolves.toBe("http://remote.example");
  });

  it("stored config: accepts uppercase HTTPS:// base_url", async () => {
    const config: Config = { base_url: "HTTPS://remote.example/" };
    await expect(resolveBaseUrl(undefined, config)).resolves.toBe("https://remote.example");
  });

  it("stored config: refuses an invalid base_url instead of auto-detecting", async () => {
    const config: Config = { base_url: "ftp://remote.example" };
    await expect(resolveBaseUrl(undefined, config)).rejects.toThrow(
      /stored config base_url is not a valid http\(s\) URL/
    );
  });

  it("stored config: a remote base_url wins over a listening local port file", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "neotoma-base-url-"));
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      await fs.mkdir(path.join(root, ".dev-serve"), { recursive: true });
      await fs.writeFile(path.join(root, ".dev-serve", "local_http_port_dev"), `${port}\n`);
      await fs.writeFile(path.join(root, ".dev-serve", "local_http_port"), `${port}\n`);
      process.env.NEOTOMA_MCP_USE_LOCAL_PORT_FILE = "1";
      process.env.NEOTOMA_PROJECT_ROOT = root;
      // Control: without a stored base_url the listening port file is used.
      await expect(resolveBaseUrl(undefined, {})).resolves.toMatch(new RegExp(`:${port}$`));
      const config: Config = { base_url: "https://remote.example" };
      await expect(resolveBaseUrl(undefined, config)).resolves.toBe("https://remote.example");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("resolveForcedLocalBaseUrl (src/cli/index.ts, local transport without --api-only)", () => {
  let resolveForcedLocalBaseUrl: (option?: string, config?: Config) => string | null;

  beforeEach(async () => {
    clearEnv();
    ({ resolveForcedLocalBaseUrl } = await import("../../src/cli/index.ts"));
  });
  afterEach(clearEnv);

  it("no target: keeps the localhost fallback", () => {
    expect(resolveForcedLocalBaseUrl(undefined, {})).toBe("http://localhost:3080");
  });

  it("flag: refuses a remote target (requires --api-only)", () => {
    expect(() => resolveForcedLocalBaseUrl("https://remote.example")).toThrow(
      /remote API target is configured via --base-url.*--api-only/
    );
  });

  it.each(ALTERNATE_SLASH_FORMS)("flag: refuses alternate slash remote form %s", (v) => {
    expect(() => resolveForcedLocalBaseUrl(v)).toThrow(/remote API target/);
  });

  it("flag: refuses ftp:// instead of using the localhost fallback", () => {
    expect(() => resolveForcedLocalBaseUrl("ftp://remote.example")).toThrow(
      /--base-url is not a valid http\(s\) URL \(value redacted\)/
    );
  });

  it("flag: a local target goes to full resolution", () => {
    expect(resolveForcedLocalBaseUrl("http://127.0.0.1:3180")).toBeNull();
  });

  it("NEOTOMA_BASE_URL: refuses an uppercase remote HTTPS:// target", () => {
    process.env.NEOTOMA_BASE_URL = "HTTPS://remote.example";
    expect(() => resolveForcedLocalBaseUrl(undefined)).toThrow(/via NEOTOMA_BASE_URL/);
  });

  it("NEOTOMA_BASE_URL: refuses ftp:// instead of using the localhost fallback", () => {
    process.env.NEOTOMA_BASE_URL = "ftp://remote.example";
    expect(() => resolveForcedLocalBaseUrl(undefined)).toThrow(
      /NEOTOMA_BASE_URL is not a valid http\(s\) URL/
    );
  });

  it("stored config: refuses a remote base_url", () => {
    expect(() =>
      resolveForcedLocalBaseUrl(undefined, { base_url: "https://remote.example" })
    ).toThrow(/via the stored config base_url/);
  });

  it("stored config: refuses an invalid base_url", () => {
    expect(() =>
      resolveForcedLocalBaseUrl(undefined, { base_url: "ftp://remote.example" })
    ).toThrow(/stored config base_url is not a valid/);
  });

  it("stored config: a local base_url keeps the localhost fallback", () => {
    expect(resolveForcedLocalBaseUrl(undefined, { base_url: "http://localhost:3080" })).toBe(
      "http://localhost:3080"
    );
  });
});

/**
 * One documented order for every resolver: --base-url > NEOTOMA_BASE_URL >
 * stored base_url > session port > local fallback. The target is selected by
 * that order first; only then is a remote selection refused under the local
 * transport.
 */
describe("target precedence (both resolvers)", () => {
  let resolveForcedLocalBaseUrl: (option?: string, config?: Config) => string | null;

  beforeEach(async () => {
    clearEnv();
    ({ resolveForcedLocalBaseUrl } = await import("../../src/cli/index.ts"));
  });
  afterEach(clearEnv);

  it("flag local + env remote: local transport is not refused, --api-only uses the flag", async () => {
    process.env.NEOTOMA_BASE_URL = "https://remote.example";
    expect(() => resolveForcedLocalBaseUrl("http://127.0.0.1:3180")).not.toThrow();
    expect(resolveForcedLocalBaseUrl("http://127.0.0.1:3180")).toBeNull();
    await expect(resolveBaseUrl("http://127.0.0.1:3180")).resolves.toBe("http://127.0.0.1:3180");
  });

  it("flag local + stored remote: local transport is not refused", () => {
    expect(
      resolveForcedLocalBaseUrl("http://127.0.0.1:3180", { base_url: "https://remote.example" })
    ).toBeNull();
  });

  it("env local + stored remote: local transport is not refused", () => {
    process.env.NEOTOMA_BASE_URL = "http://localhost:3080";
    expect(resolveForcedLocalBaseUrl(undefined, { base_url: "https://remote.example" })).toBeNull();
  });

  it("flag remote + env local: local transport refuses via --base-url, --api-only uses the flag", async () => {
    process.env.NEOTOMA_BASE_URL = "http://localhost:3080";
    expect(() => resolveForcedLocalBaseUrl("https://remote.example")).toThrow(
      /remote API target is configured via --base-url/
    );
    await expect(resolveBaseUrl("https://remote.example")).resolves.toBe("https://remote.example");
  });

  it("an invalid lower-precedence value is still refused (fail closed)", async () => {
    process.env.NEOTOMA_BASE_URL = "ftp://remote.example";
    expect(() => resolveForcedLocalBaseUrl("http://127.0.0.1:3180")).toThrow(
      /NEOTOMA_BASE_URL is not a valid http\(s\) URL/
    );
    await expect(resolveBaseUrl("http://127.0.0.1:3180")).rejects.toThrow(
      /NEOTOMA_BASE_URL is not a valid http\(s\) URL/
    );
  });

  it("a local flag with an invalid NEOTOMA_BASE_URL: the refusal says every target is checked", async () => {
    process.env.NEOTOMA_BASE_URL = "ftp://remote.example";
    const expected =
      "The API base URL from NEOTOMA_BASE_URL is not a valid http(s) URL (value redacted). " +
      "Every configured target is checked, not only the one in use (--base-url).";
    expect(() => resolveForcedLocalBaseUrl("http://127.0.0.1:3180")).toThrow(expected);
    await expect(resolveBaseUrl("http://127.0.0.1:3180")).rejects.toThrow(expected);
    expect(() => resolveForcedLocalBaseUrl("http://127.0.0.1:3180")).not.toThrow(/ftp:/);
  });

  it("a local flag with an invalid stored base_url: the refusal names the stored source and the flag", () => {
    expect(() =>
      resolveForcedLocalBaseUrl("http://127.0.0.1:3180", { base_url: "ftp://remote.example" })
    ).toThrow(
      "The API base URL from the stored config base_url is not a valid http(s) URL (value redacted). " +
        "Every configured target is checked, not only the one in use (--base-url)."
    );
  });

  it("a local NEOTOMA_BASE_URL with an invalid stored base_url names NEOTOMA_BASE_URL as in use", () => {
    process.env.NEOTOMA_BASE_URL = "http://localhost:3080";
    expect(() =>
      resolveForcedLocalBaseUrl(undefined, { base_url: "ftp://remote.example" })
    ).toThrow(/not only the one in use \(NEOTOMA_BASE_URL\)/);
  });

  it("an invalid value with nothing else configured does not claim another target is in use", () => {
    process.env.NEOTOMA_BASE_URL = "ftp://remote.example";
    expect(() => resolveForcedLocalBaseUrl(undefined)).not.toThrow(/not only the one in use/);
  });

  it.each([
    ["NEOTOMA_SESSION_API_PORT", "4321"],
    ["NEOTOMA_SESSION_DEV_PORT", "4321"],
    ["NEOTOMA_SESSION_PROD_PORT", "4321"],
  ])(
    "stored remote + %s: --api-only targets the stored remote, not the session port",
    async (key, port) => {
      process.env[key] = port;
      // Control: with no stored target the session port is used.
      await expect(resolveBaseUrl(undefined, {})).resolves.toMatch(/:4321$/);
      await expect(resolveBaseUrl(undefined, { base_url: "https://remote.example" })).resolves.toBe(
        "https://remote.example"
      );
    }
  );

  it("stored remote + session port: local transport still refuses the stored remote", () => {
    process.env.NEOTOMA_SESSION_API_PORT = "4321";
    expect(() =>
      resolveForcedLocalBaseUrl(undefined, { base_url: "https://remote.example" })
    ).toThrow(/via the stored config base_url/);
  });

  it("stored local + session port: the stored target wins over the session port", async () => {
    process.env.NEOTOMA_SESSION_API_PORT = "4321";
    await expect(resolveBaseUrl(undefined, { base_url: "http://127.0.0.1:3180" })).resolves.toBe(
      "http://127.0.0.1:3180"
    );
  });

  it("env beats stored config and session port with --api-only", async () => {
    process.env.NEOTOMA_SESSION_API_PORT = "4321";
    process.env.NEOTOMA_BASE_URL = "https://env.example";
    await expect(resolveBaseUrl(undefined, { base_url: "https://stored.example" })).resolves.toBe(
      "https://env.example"
    );
  });
});
