/**
 * Remote-target guard (#2462): one target classifier, applied to every CLI
 * source of a configured API target (--base-url, NEOTOMA_BASE_URL, config
 * base_url) and again at the local-transport sink (getLocalTransportClient).
 *
 * All remote hosts are RFC 2606 `.invalid` names: nothing here can reach a
 * real server, and the refusals throw before any request or child process.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveBaseUrl as resolveConfigBaseUrl } from "../../src/cli/config.js";
import { resolveCliBaseUrl } from "../../src/cli/index.js";
import { getLocalTransportClient } from "../../src/shared/local_transport.js";
import {
  InvalidTargetError,
  RemoteTargetOnLocalTransportError,
  classifyTarget,
} from "../../src/shared/target_validation.js";

const REMOTE = "https://remote.invalid";
const SECRET_REMOTE = "https://user:s3cret-token@remote.invalid/path";

const ENV_KEYS = [
  "NEOTOMA_BASE_URL",
  "NEOTOMA_FORCE_LOCAL_TRANSPORT",
  "NEOTOMA_SESSION_ACTIVE_PORT",
  "NEOTOMA_SESSION_DEV_PORT",
  "NEOTOMA_SESSION_PROD_PORT",
  "NEOTOMA_MCP_USE_LOCAL_PORT_FILE",
] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("classifyTarget", () => {
  it.each([
    ["http://localhost:3080", "local"],
    ["  http://127.0.0.1:3180/  ", "local"],
    ["HTTP://LOCALHOST:3080", "local"],
    ["http://[::1]:3080", "local"],
    ["http://127.1:3080", "local"],
    [REMOTE, "remote"],
    ["HTTPS://Remote.invalid", "remote"],
    ["http:/remote.invalid", "remote"],
    ["http:\\\\remote.invalid", "remote"],
    ["http:remote.invalid", "remote"],
    ["http://localhost.remote.invalid", "remote"],
    ["http://127.0.0.1.remote.invalid", "remote"],
    ["", "invalid"],
    ["   ", "invalid"],
    ["ftp://remote.invalid", "invalid"],
    ["httpfoo", "invalid"],
    ["localhost:3080", "invalid"],
    ["not a url", "invalid"],
  ])("%j -> %s", (raw, kind) => {
    expect(classifyTarget(raw).kind).toBe(kind);
  });
});

describe("CLI boundary: local transport refuses a remote target", () => {
  beforeEach(() => {
    process.env.NEOTOMA_FORCE_LOCAL_TRANSPORT = "true";
  });

  it("--base-url remote is refused", async () => {
    await expect(resolveCliBaseUrl(REMOTE, {})).rejects.toBeInstanceOf(
      RemoteTargetOnLocalTransportError
    );
  });

  it("NEOTOMA_BASE_URL remote is refused, including an upper-case scheme", async () => {
    process.env.NEOTOMA_BASE_URL = "HTTPS://remote.invalid";
    await expect(resolveCliBaseUrl(undefined, {})).rejects.toBeInstanceOf(
      RemoteTargetOnLocalTransportError
    );
  });

  it("config base_url remote is refused", async () => {
    await expect(resolveCliBaseUrl(undefined, { base_url: REMOTE })).rejects.toBeInstanceOf(
      RemoteTargetOnLocalTransportError
    );
  });

  it("precedence: --base-url (local) wins over a remote NEOTOMA_BASE_URL and config", async () => {
    process.env.NEOTOMA_BASE_URL = REMOTE;
    await expect(resolveCliBaseUrl("http://127.0.0.1:3080", { base_url: REMOTE })).resolves.toBe(
      "http://127.0.0.1:3080"
    );
  });

  it("precedence: NEOTOMA_BASE_URL (local) wins over a remote config base_url", async () => {
    process.env.NEOTOMA_BASE_URL = "http://localhost:3080";
    await expect(resolveCliBaseUrl(undefined, { base_url: REMOTE })).resolves.toBe(
      "http://localhost:3080"
    );
  });

  it("an invalid NEOTOMA_BASE_URL fails closed instead of falling back to localhost", async () => {
    process.env.NEOTOMA_BASE_URL = "ftp://remote.invalid";
    await expect(resolveCliBaseUrl(undefined, {})).rejects.toBeInstanceOf(InvalidTargetError);
  });

  it("no configured target still uses the local fallback", async () => {
    await expect(resolveCliBaseUrl(undefined, {})).resolves.toBe("http://localhost:3080");
  });

  it("--api-only (local transport off) lets a remote target through", async () => {
    process.env.NEOTOMA_FORCE_LOCAL_TRANSPORT = "false";
    await expect(resolveCliBaseUrl(REMOTE, {})).resolves.toBe(REMOTE);
  });
});

describe("CLI config resolver validates each source before any fallback", () => {
  it("--base-url invalid is refused", async () => {
    await expect(resolveConfigBaseUrl("ftp://remote.invalid", {})).rejects.toBeInstanceOf(
      InvalidTargetError
    );
  });

  it("NEOTOMA_BASE_URL with an upper-case scheme is honoured, not skipped", async () => {
    process.env.NEOTOMA_BASE_URL = " HTTP://Remote.invalid/ ";
    await expect(resolveConfigBaseUrl(undefined, {})).resolves.toBe("http://remote.invalid");
  });

  it("NEOTOMA_BASE_URL invalid is refused rather than ignored", async () => {
    process.env.NEOTOMA_BASE_URL = "remote.invalid:3080";
    await expect(resolveConfigBaseUrl(undefined, {})).rejects.toBeInstanceOf(InvalidTargetError);
  });

  it("config base_url invalid is refused rather than ignored", async () => {
    await expect(
      resolveConfigBaseUrl(undefined, { base_url: "ftp://remote.invalid" })
    ).rejects.toBeInstanceOf(InvalidTargetError);
  });
});

describe("sink: getLocalTransportClient", () => {
  it.each([REMOTE, "HTTPS://REMOTE.invalid", "http:\\\\remote.invalid", "http:/remote.invalid"])(
    "refuses remote baseUrl %j before starting a local API",
    async (baseUrl) => {
      await expect(getLocalTransportClient({ baseUrl })).rejects.toBeInstanceOf(
        RemoteTargetOnLocalTransportError
      );
    }
  );

  it("refuses an invalid baseUrl", async () => {
    await expect(getLocalTransportClient({ baseUrl: "not a url" })).rejects.toBeInstanceOf(
      InvalidTargetError
    );
  });
});

describe("refusal messages", () => {
  it("redacts the URL, names the source, and gives the --api-only recovery hint", async () => {
    process.env.NEOTOMA_FORCE_LOCAL_TRANSPORT = "true";
    process.env.NEOTOMA_BASE_URL = SECRET_REMOTE;
    const err = await resolveCliBaseUrl(undefined, {}).catch((e: Error) => e);
    expect(err).toBeInstanceOf(RemoteTargetOnLocalTransportError);
    const message = (err as Error).message;
    expect(message).toContain("NEOTOMA_BASE_URL");
    expect(message).toContain("--api-only");
    expect(message).toContain("unset NEOTOMA_BASE_URL");
    expect(message).not.toContain("remote.invalid");
    expect(message).not.toContain("s3cret-token");
    expect((err as { code?: string }).code).toBe("ERR_REMOTE_TARGET_ON_LOCAL_TRANSPORT");
  });

  it("invalid-target message redacts the value and says what is accepted", () => {
    const err = new InvalidTargetError("config base_url", "scheme must be http or https");
    expect(err.message).toContain("config base_url");
    expect(err.message).toContain("http:// or https://");
    expect(err.message).toContain("<redacted>");
    expect(err.code).toBe("ERR_INVALID_TARGET");
  });
});
