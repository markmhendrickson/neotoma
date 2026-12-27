/**
 * Contract coverage for `GET /mcp/oauth/authorize` (operationId
 * `mcpOAuthAuthorize`).
 * Checks the handler's HTTP statuses and media types against openapi.yaml,
 * including the plain-text 400 responses used during browser sign-in.
 */

import { rmSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { load } from "js-yaml";
import { readFileSync } from "node:fs";

import { resolveOpenApiPath } from "../../src/shared/openapi_file.js";

import type { Server } from "node:http";

/** A public (non-loopback) client IP, so `isLocalRequest` returns false. */
const TUNNEL_CLIENT_IP = "203.0.113.7";

const VALID_PKCE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

type DeclaredResponses = Record<string, { content?: Record<string, unknown> }>;

let declared: DeclaredResponses;
let currentTempDir: string | null = null;
let importCounter = 0;

beforeAll(() => {
  const spec = load(readFileSync(resolveOpenApiPath(), "utf8")) as {
    paths: Record<string, Record<string, { operationId?: string; responses?: DeclaredResponses }>>;
  };
  const operation = spec.paths["/mcp/oauth/authorize"]?.get;
  expect(operation?.operationId).toBe("mcpOAuthAuthorize");
  declared = operation?.responses ?? {};
});

async function loadApp(tempDir: string): Promise<{ listen: (port: number) => Server }> {
  process.env.NEOTOMA_DATA_DIR = tempDir;
  process.env.NEOTOMA_RAW_STORAGE_DIR = path.join(tempDir, "sources");
  process.env.NEOTOMA_MCP_TOKEN_ENCRYPTION_KEY =
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.MCP_TOKEN_ENCRYPTION_KEY =
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  // Authorize evaluates callbacks without a key-session cookie in this fixture.
  process.env.NEOTOMA_REQUIRE_KEY_FOR_OAUTH = "false";
  delete process.env.NEOTOMA_OAUTH_TRUSTED_CALLBACK_URLS;

  const actionsUrl = new URL("../../src/actions.js", import.meta.url).href;
  const actions = await import(`${actionsUrl}?cacheBust=${Date.now()}-${importCounter++}`);

  const { config } = await import(new URL("../../src/config.js", import.meta.url).href);
  config.oauthTrustedCallbackUrls.length = 0;

  return actions.app;
}

/** Issue an authorize request as if it arrived over a tunnel. */
async function authorize(
  app: { listen: (port: number) => Server },
  query: Record<string, string>
): Promise<{ status: number; contentType: string; body: string }> {
  const server = app.listen(0);
  try {
    const address = server.address();
    if (!address || typeof address !== "object") {
      throw new Error("Expected HTTP server to bind to an ephemeral port");
    }
    const response = await fetch(
      `http://127.0.0.1:${address.port}/mcp/oauth/authorize?${new URLSearchParams(query)}`,
      {
        redirect: "manual",
        headers: {
          "x-forwarded-for": TUNNEL_CLIENT_IP,
          "x-forwarded-host": "instance.example.com",
        },
      }
    );
    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      body: await response.text(),
    };
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err?: Error) => (err ? reject(err) : resolve()));
    });
  }
}

describe("mcpOAuthAuthorize response contract", () => {
  afterEach(() => {
    delete process.env.NEOTOMA_REQUIRE_KEY_FOR_OAUTH;
    delete process.env.NEOTOMA_OAUTH_TRUSTED_CALLBACK_URLS;
    if (currentTempDir) {
      rmSync(currentTempDir, { recursive: true, force: true });
      currentTempDir = null;
    }
  });

  it("declares every status the handler can return", () => {
    // The spec must not silently regress to the 302-only declaration that let
    // the refusal surface go undeclared in the first place.
    expect(Object.keys(declared).sort()).toEqual(["302", "400", "500"]);
  });

  it("declares the refusal as plain text, not the JSON ErrorEnvelope", () => {
    // Deliberate: a browser mid-redirect renders this body to a human. If a
    // future change moves this path onto ErrorEnvelope, this assertion should
    // fail and force that decision to be made explicitly rather than by drift.
    expect(Object.keys(declared["400"]?.content ?? {})).toEqual(["text/plain"]);
    expect(Object.keys(declared["500"]?.content ?? {})).toEqual(["text/plain"]);
  });

  // Each case below is one refusal branch in `src/actions.ts`. All of them
  // predate #2383; the tunnel case is the one whose body #2383 changed.
  const refusals: Array<{ name: string; query: Record<string, string> }> = [
    {
      name: "missing redirect_uri",
      query: { state: "s", code_challenge: VALID_PKCE, code_challenge_method: "S256" },
    },
    {
      name: "missing state",
      query: {
        redirect_uri: "http://localhost:5195/oauth",
        code_challenge: VALID_PKCE,
        code_challenge_method: "S256",
      },
    },
    {
      name: "missing PKCE on a non-OpenAI redirect",
      query: { redirect_uri: "http://localhost:5195/oauth", state: "s" },
    },
    {
      name: "dev_stub while disabled",
      query: {
        redirect_uri: "http://localhost:5195/oauth",
        state: "s",
        code_challenge: VALID_PKCE,
        code_challenge_method: "S256",
        dev_stub: "1",
      },
    },
    {
      name: "redirect_uri not on the tunnel allowlist",
      query: {
        redirect_uri: "https://not-configured.example.com/callback",
        state: "s",
        code_challenge: VALID_PKCE,
        code_challenge_method: "S256",
      },
    },
  ];

  for (const refusal of refusals) {
    it(`answers a declared 400 for: ${refusal.name}`, async () => {
      currentTempDir = path.join(process.cwd(), "tmp", `neotoma-authorize-contract-${Date.now()}`);
      const app = await loadApp(currentTempDir);

      const response = await authorize(app, refusal.query);

      expect(response.status).toBe(400);
      // The status the handler emits is one the spec declares.
      expect(declared[String(response.status)]).toBeTruthy();
      // ...and with the media type it declares for it.
      expect(response.contentType).toContain("text/plain");
      // A refusal with an empty body would satisfy the status assertions while
      // telling the human in the browser nothing.
      expect(response.body.length).toBeGreaterThan(0);
    });
  }

  it("returns callback guidance as plain text without echoing the redirect_uri", async () => {
    currentTempDir = path.join(process.cwd(), "tmp", `neotoma-authorize-contract-${Date.now()}`);
    const app = await loadApp(currentTempDir);

    const redirectUri = "https://callback.example/cb</p><script>sample()</script>";
    const response = await authorize(app, {
      redirect_uri: redirectUri,
      state: "s",
      code_challenge: VALID_PKCE,
      code_challenge_method: "S256",
    });

    expect(response.status).toBe(400);
    expect(response.contentType).toContain("text/plain");
    expect(response.contentType).not.toContain("text/html");
    expect(response.body).toContain("NEOTOMA_HOST_URL");
    expect(response.body).toContain("NEOTOMA_OAUTH_TRUSTED_CALLBACK_URLS");
    expect(response.body).not.toContain(redirectUri);
    expect(response.body).not.toContain("callback.example");
    expect(response.body).not.toContain("<script>");
  });

  it("omits callback URLs, query values and fragments from refusal text", async () => {
    currentTempDir = path.join(process.cwd(), "tmp", `neotoma-authorize-contract-${Date.now()}`);
    const app = await loadApp(currentTempDir);

    const response = await authorize(app, {
      redirect_uri:
        "https://callback.example/cb?code=SECRET_CODE&token=SECRET_TOKEN&state=SECRET_STATE#SECRET_FRAGMENT",
      state: "SECRET_CLIENT_STATE",
      code_challenge: VALID_PKCE,
      code_challenge_method: "S256",
    });

    expect(response.status).toBe(400);
    expect(response.body).not.toContain("SECRET_CODE");
    expect(response.body).not.toContain("SECRET_TOKEN");
    expect(response.body).not.toContain("SECRET_STATE");
    expect(response.body).not.toContain("SECRET_CLIENT_STATE");
    expect(response.body).not.toContain("SECRET_FRAGMENT");
    expect(response.body).not.toContain("https://callback.example/cb");
    expect(response.body).toContain("NEOTOMA_HOST_URL");
  });

  it("answers a declared 302 when the redirect_uri is allowed", async () => {
    currentTempDir = path.join(process.cwd(), "tmp", `neotoma-authorize-contract-${Date.now()}`);
    const app = await loadApp(currentTempDir);

    const response = await authorize(app, {
      redirect_uri: "http://localhost:5195/oauth",
      state: "s",
      code_challenge: VALID_PKCE,
      code_challenge_method: "S256",
    });

    expect(response.status).toBe(302);
    expect(declared["302"]).toBeTruthy();
  });
});
