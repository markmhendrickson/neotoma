/**
 * A desktop Web connector can complete OAuth and use its bearer without a
 * terminal-provisioned connection ID. Exercise each public HTTP step and the
 * resulting MCP identity, rather than only checking that a token was issued.
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  bootMcpApp,
  modernPost,
  prepareMcpTestEnv,
  toolResultJson,
  type BootedMcpApp,
  type McpTestEnv,
} from "../helpers/mcp_http_modern.js";

const KEY_SESSION_COOKIE = "neotoma_oauth_key_session";
const TEST_BEARER = "desktop-connection-test-bearer";

describe("desktop OAuth connection without terminal setup", () => {
  let env: McpTestEnv | undefined;
  let app: BootedMcpApp | undefined;
  const originalBearer = process.env.NEOTOMA_BEARER_TOKEN;
  const originalKeyGate = process.env.NEOTOMA_REQUIRE_KEY_FOR_OAUTH;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    env?.restore();
    env = undefined;
    if (originalBearer === undefined) delete process.env.NEOTOMA_BEARER_TOKEN;
    else process.env.NEOTOMA_BEARER_TOKEN = originalBearer;
    if (originalKeyGate === undefined) delete process.env.NEOTOMA_REQUIRE_KEY_FOR_OAUTH;
    else process.env.NEOTOMA_REQUIRE_KEY_FOR_OAUTH = originalKeyGate;
  });

  it("completes desktop OAuth and calls MCP as the signed-in user", async () => {
    env = prepareMcpTestEnv("neotoma-desktop-oauth-");
    process.env.NEOTOMA_BEARER_TOKEN = TEST_BEARER;
    process.env.NEOTOMA_REQUIRE_KEY_FOR_OAUTH = "true";
    app = await bootMcpApp();
    const base = app.baseUrl;
    const { config } = await import("../../src/config.js");
    config.requireKeyForOauth = true;

    const resource = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    expect(resource.status).toBe(200);
    const resourceMetadata = (await resource.json()) as { authorization_servers: string[] };
    expect(resourceMetadata.authorization_servers).toContain(base);

    const discovery = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect(discovery.status).toBe(200);
    const endpoints = (await discovery.json()) as {
      registration_endpoint: string;
      authorization_endpoint: string;
      token_endpoint: string;
    };
    expect(endpoints.registration_endpoint).toBe(`${base}/mcp/oauth/register`);
    expect(endpoints.authorization_endpoint).toBe(`${base}/mcp/oauth/authorize`);
    expect(endpoints.token_endpoint).toBe(`${base}/mcp/oauth/token`);

    const redirectUri = "http://localhost:4321/callback";
    const registration = await fetch(endpoints.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Claude Desktop", redirect_uris: [redirectUri] }),
    });
    expect(registration.status, await registration.clone().text()).toBe(201);
    const client = (await registration.json()) as { client_id: string };
    expect(client.client_id).toBeTruthy();

    const { generatePKCE } = await import("../../src/services/mcp_oauth.js");
    const { codeVerifier, codeChallenge } = generatePKCE();
    const clientState = "desktop-connection-test-state";
    const authorizationUrl = new URL(endpoints.authorization_endpoint);
    authorizationUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      state: clientState,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    }).toString();
    const authorize = await fetch(authorizationUrl, { redirect: "manual" });
    expect(authorize.status).toBe(302);
    const keyAuthPath = authorize.headers.get("location");
    expect(keyAuthPath).toMatch(/^\/mcp\/oauth\/key-auth\?next=/);

    const keyAuth = await fetch(`${base}/mcp/oauth/key-auth`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        credential_mode: "bearer",
        bearer_token: TEST_BEARER,
        next: new URL(keyAuthPath!, base).searchParams.get("next")!,
      }),
    });
    expect(keyAuth.status, await keyAuth.clone().text()).toBe(302);
    const cookie = keyAuth.headers
      .getSetCookie()
      .find((value) => value.startsWith(`${KEY_SESSION_COOKIE}=`))
      ?.split(";", 1)[0];
    expect(cookie).toBeTruthy();

    const resumedAuthorize = await fetch(new URL(keyAuth.headers.get("location")!, base), {
      redirect: "manual",
      headers: { cookie: cookie! },
    });
    expect(resumedAuthorize.status, await resumedAuthorize.clone().text()).toBe(302);
    const localLogin = await fetch(new URL(resumedAuthorize.headers.get("location")!, base), {
      redirect: "manual",
      headers: { cookie: cookie! },
    });
    expect(localLogin.status, await localLogin.clone().text()).toBe(302);
    const callback = new URL(localLogin.headers.get("location")!);
    expect(callback.origin + callback.pathname).toBe(redirectUri);
    expect(callback.searchParams.get("state")).toBe(clientState);
    const code = callback.searchParams.get("code");
    expect(code).toBeTruthy();

    const exchange = await fetch(endpoints.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
        client_id: client.client_id,
      }),
    });
    expect(exchange.status, await exchange.clone().text()).toBe(200);
    const tokens = (await exchange.json()) as { access_token: string };
    expect(tokens.access_token).toBeTruthy();

    const mcp = await modernPost(
      base,
      { id: 1, method: "tools/call", params: { name: "get_authenticated_user", arguments: {} } },
      { headers: { Authorization: `Bearer ${tokens.access_token}` } }
    );
    expect(mcp.status, mcp.text).toBe(200);
    expect(mcp.body?.result?.isError, mcp.text).not.toBe(true);
    const identity = toolResultJson(mcp.body);
    const { ensureLocalDevUser } = await import("../../src/services/local_auth.js");
    const signedInSubject = (await ensureLocalDevUser()).id;
    expect(identity.user_id).toBe(signedInSubject);
    expect(identity.user_id).not.toBe("00000000-0000-0000-0000-000000000000");
  });
});
