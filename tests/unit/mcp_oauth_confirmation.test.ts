import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app, oauthKeySessions } from "../../src/actions.js";
import { config } from "../../src/config.js";
import * as oauth from "../../src/services/mcp_oauth.js";
import { getDb } from "../../src/repositories/db/connection.js";
import { ensureLocalDevUser } from "../../src/services/local_auth.js";
import { createGoogleSigninNonce } from "../../src/services/google_oidc.js";

beforeAll(() => {
  config.requireKeyForOauth = true;
  config.apiBase = "https://instance.example";
  config.encryption.enabled = false;
  process.env.NEOTOMA_MCP_TOKEN_ENCRYPTION_KEY = "01".repeat(32);
  process.env.MCP_TOKEN_ENCRYPTION_KEY = "01".repeat(32);
});
beforeEach(() => {
  config.requireKeyForOauth = true;
});
afterEach(() => vi.useRealTimers());

async function route(
  method: string,
  path: string,
  values: Record<string, string>,
  session?: string,
  headers: Record<string, string> = {}
) {
  const router = (app as any)._router ?? (app as any).router;
  const layer = router.stack.find(
    (entry: any) => entry.route?.path === path && entry.route.methods[method]
  );
  if (!layer) throw new Error("Route not found");
  const req = {
    method: method.toUpperCase(),
    path,
    originalUrl: `${path}?${new URLSearchParams(values)}`,
    query: method === "get" ? values : {},
    body: method === "post" ? values : {},
    headers: { ...headers, cookie: session ? `neotoma_oauth_key_session=${session}` : "" },
    protocol: "https",
    hostname: "instance.example",
    ip: "203.0.113.8",
    socket: { remoteAddress: "203.0.113.8" },
    get(name: string) {
      return this.headers[name.toLowerCase() as keyof typeof this.headers];
    },
    header(name: string) {
      return this.get(name);
    },
  };
  const response: any = {
    statusCode: 200,
    headers: {
      "Content-Security-Policy": "default-src 'self';form-action 'self';object-src 'none'",
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    type(value: string) {
      this.headers["content-type"] = value;
      return this;
    },
    clearCookie() {
      return this;
    },
    getHeader(key: string) {
      return this.headers[key];
    },
    setHeader(key: string, value: string) {
      this.headers[key] = value;
    },
    send(body: string) {
      this.body = body;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    redirect(location: string) {
      this.statusCode = 302;
      this.location = location;
      return this;
    },
  };
  await layer.route.stack.at(-1).handle(req, response, vi.fn());
  return response;
}

async function pending(clientId = "sample-client", redirectUri = "cursor://sample/callback") {
  const pkce = oauth.generatePKCE();
  const request = await oauth.createLocalAuthorizationRequest({
    connectionId: `sample-${randomUUID()}`,
    clientId,
    redirectUri,
    clientState: "sample-state",
    codeChallenge: pkce.codeChallenge,
  });
  return { ...request, pkce };
}

async function confirmation(request: Awaited<ReturnType<typeof pending>>, session: string) {
  const page = await route(
    "get",
    "/mcp/oauth/local-login",
    { state: request.state, approve: "1" },
    session
  );
  expect(page.statusCode).toBe(200);
  expect(page.location).toBeUndefined();
  expect(page.body).toContain('method="post"');
  expect(page.body).toContain("sample-client");
  expect(page.body).toContain("cursor://sample/callback");
  expect(page.body).toContain("read and write");
  return /name="confirmation" value="([^"]+)"/.exec(page.body)![1];
}

describe("Local sign-in confirmation", () => {
  it("assigns a new connection ID when starting sign-in", async () => {
    const values = {
      connection_id: "sample-requested",
      client_name: "sample-client",
      redirect_uri: "cursor://sample/callback",
    };
    const first = await route("post", "/mcp/oauth/initiate", values);
    const second = await route("post", "/mcp/oauth/initiate", values);
    expect(first.statusCode).toBe(200);
    expect(first.body.connectionId).toBeTruthy();
    expect(first.body.connectionId).not.toBe(values.connection_id);
    expect(first.body.connectionId).not.toBe(second.body.connectionId);
    expect(first.body.notes).toEqual([
      "connection_id was ignored; use the returned connectionId for polling and configuration.",
    ]);
  });

  it("uses the configured public origin regardless of request headers", async () => {
    const response = await route(
      "get",
      "/mcp/oauth/authorize",
      {
        redirect_uri: "https://other.example/callback",
        state: "sample-state",
        code_challenge: oauth.generatePKCE().codeChallenge,
        code_challenge_method: "S256",
      },
      undefined,
      { "x-forwarded-host": "other.example", host: "other.example" }
    );
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain("other.example");
    expect(response.body).toContain("NEOTOMA_HOST_URL");
    expect(response.headers["Content-Security-Policy"]).toContain("form-action 'self';");
  });

  it("requires an owner session for confirmation", async () => {
    const request = await pending();
    const result = await route("get", "/mcp/oauth/local-login", {
      state: request.state,
      approve: "1",
    });
    expect(result.statusCode).toBe(302);
    expect(result.location).toMatch(/^\/mcp\/oauth\/key-auth/);
    expect(await oauth.getConnectionStatus(request.connectionId)).toBe("pending");
  });

  it("renders the pending grant and requires the confirmation form", async () => {
    const request = await pending();
    const session = oauthKeySessions.create();
    const nonce = await confirmation(request, session);
    expect(await oauth.getConnectionStatus(request.connectionId)).toBe("pending");
    const result = await route(
      "post",
      "/mcp/oauth/local-login",
      { state: request.state, confirmation: nonce },
      session
    );
    expect(result.statusCode).toBe(302);
    expect(result.location).toMatch(/^cursor:\/\/sample\/callback\?/);
    expect(await oauth.getConnectionStatus(request.connectionId)).toBe("active");
    const repeated = await route(
      "post",
      "/mcp/oauth/local-login",
      { state: request.state, confirmation: nonce },
      session
    );
    expect(repeated.statusCode).toBe(400);
  });

  it.each([
    "http://127.0.0.1:4567/callback",
    "https://instance.example/callback",
    "cursor://sample/callback",
  ])("allows only the pending callback in the form policy for %s", async (redirectUri) => {
    const request = await pending("sample-client", redirectUri);
    const session = oauthKeySessions.create();
    const page = await route("get", "/mcp/oauth/local-login", { state: request.state }, session);
    const target = new URL(redirectUri);
    const formPolicy = `form-action 'self' ${target.protocol}//${target.host}${target.pathname}`;
    expect(page.headers["Content-Security-Policy"]).toBe(
      `default-src 'self';${formPolicy};object-src 'none'`
    );
    const nonce = /name="confirmation" value="([^"]+)"/.exec(page.body)![1];
    const approved = await route(
      "post",
      "/mcp/oauth/local-login",
      { state: request.state, confirmation: nonce },
      session
    );
    expect(approved.statusCode).toBe(302);
    expect(approved.headers["Content-Security-Policy"]).toBe(
      page.headers["Content-Security-Policy"]
    );
  });

  it("shows a return link for a callback without a host", async () => {
    const request = await pending("sample-client", "cursor:/callback");
    const session = oauthKeySessions.create();
    const page = await route("get", "/mcp/oauth/local-login", { state: request.state }, session);
    expect(page.headers["Content-Security-Policy"]).toContain("form-action 'self';");
    const nonce = /name="confirmation" value="([^"]+)"/.exec(page.body)![1];
    const approved = await route(
      "post",
      "/mcp/oauth/local-login",
      {
        state: request.state,
        confirmation: nonce,
      },
      session
    );
    expect(approved.statusCode).toBe(200);
    expect(approved.location).toBeUndefined();
    expect(approved.body).toContain('href="cursor:/callback?code=');
    expect(approved.body).toContain("you can close this tab");
    expect(approved.headers["Content-Security-Policy"]).toContain("form-action 'self';");
  });

  it("binds confirmation to its owner session and pending client", async () => {
    const first = await pending();
    const second = await pending("second-client", "cursor://second/callback");
    const session = oauthKeySessions.create();
    const nonce = await confirmation(first, session);
    const otherOwner = await route(
      "post",
      "/mcp/oauth/local-login",
      { state: first.state, confirmation: nonce },
      oauthKeySessions.create()
    );
    expect(otherOwner.statusCode).toBe(400);
    const otherRequest = await route(
      "post",
      "/mcp/oauth/local-login",
      { state: second.state, confirmation: nonce },
      session
    );
    expect(otherRequest.statusCode).toBe(400);
    expect(await oauth.getConnectionStatus(first.connectionId)).toBe("pending");
    expect(await oauth.getConnectionStatus(second.connectionId)).toBe("pending");
  });

  it("checks the stored redirect and connection ID during confirmation", async () => {
    for (const field of ["final_redirect_uri", "connection_id", "code_challenge"]) {
      const request = await pending();
      const session = oauthKeySessions.create();
      const nonce = await confirmation(request, session);
      const db = await getDb();
      await db
        .prepare(`UPDATE mcp_oauth_state SET ${field} = ? WHERE state = ?`)
        .run("sample-other", request.state);
      const result = await route(
        "post",
        "/mcp/oauth/local-login",
        { state: request.state, confirmation: nonce },
        session
      );
      expect(result.statusCode).toBe(400);
    }
  });

  it("expires pending requests before confirmation", async () => {
    const request = await pending();
    const session = oauthKeySessions.create();
    const nonce = await confirmation(request, session);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    const result = await route(
      "post",
      "/mcp/oauth/local-login",
      { state: request.state, confirmation: nonce },
      session
    );
    expect(result.statusCode).toBe(400);
  });

  it("keeps unknown and visited pending IDs unavailable through the routes", async () => {
    const request = await pending();
    const session = oauthKeySessions.create();
    await route("get", "/mcp/oauth/local-login", { state: request.state, approve: "1" }, session);
    for (const connectionId of ["sample-unknown", request.connectionId]) {
      const token = await route("post", "/mcp/oauth/token", {
        grant_type: "authorization_code",
        code: connectionId,
        code_verifier: request.pkce.codeVerifier,
      });
      expect(token.statusCode).toBe(400);
      expect(token.body.access_token).toBeUndefined();
      const status = await route("get", "/mcp/oauth/status", { connection_id: connectionId });
      expect(status.statusCode).toBe(200);
      expect(status.body.status).toBe(
        connectionId === request.connectionId ? "pending" : "expired"
      );
      await expect(oauth.getAccessTokenForConnection(connectionId)).rejects.toThrow();
    }
  });

  it("keeps a visited request pending until the owner confirms it", async () => {
    const request = await pending();
    const session = oauthKeySessions.create();
    await route("get", "/mcp/oauth/local-login", { state: request.state, approve: "1" }, session);
    await expect(oauth.getTokenResponseByConnectionId(request.connectionId)).rejects.toThrow();
  });

  it("refuses an initiate callback outside the configured allow-list", async () => {
    const result = await route("post", "/mcp/oauth/initiate", {
      client_name: "sample-client",
      redirect_uri: "https://other.example/callback?sample=value",
    });
    expect(result.statusCode).toBe(400);
    expect(result.body.error_code).toBe("OAUTH_REDIRECT_URI_INVALID");
    expect(result.body.message).toContain("NEOTOMA_OAUTH_TRUSTED_CALLBACK_URLS");
    expect(result.body.message).not.toContain("other.example");
    expect(result.body.message).not.toContain("sample=value");
  });

  it("uses the default loopback frontend callback when none is supplied", async () => {
    const previousFrontend = process.env.NEOTOMA_FRONTEND_URL;
    process.env.NEOTOMA_FRONTEND_URL = "http://127.0.0.1:4567";
    try {
      const result = await route("post", "/mcp/oauth/initiate", { client_name: "sample-client" });
      expect(result.statusCode).toBe(200);
      const state = new URL(result.body.authUrl).searchParams.get("state")!;
      expect((await oauth.getLocalAuthorizationDetails(state)).redirectUri).toBe(
        "http://127.0.0.1:4567/oauth"
      );
      expect(result.body.notes).toBeUndefined();
    } finally {
      if (previousFrontend === undefined) delete process.env.NEOTOMA_FRONTEND_URL;
      else process.env.NEOTOMA_FRONTEND_URL = previousFrontend;
    }
  });

  it("stops without a redirect when key authentication is disabled and no owner session exists", async () => {
    config.requireKeyForOauth = false;
    const request = await pending();
    for (const method of ["get", "post"]) {
      const result = await route(method, "/mcp/oauth/local-login", { state: request.state });
      expect(result.statusCode).toBe(400);
      expect(result.location).toBeUndefined();
      expect(result.body).toContain("NEOTOMA_REQUIRE_KEY_FOR_OAUTH=false");
      expect(result.body).toContain("start again from your client");
    }
    expect(await oauth.getConnectionStatus(request.connectionId)).toBe("pending");
  });

  it("offers a sign-in link that resumes the request when Google sign-in is configured", async () => {
    config.requireKeyForOauth = false;
    const previous = {
      id: process.env.NEOTOMA_GOOGLE_CLIENT_ID,
      emails: process.env.NEOTOMA_APPROVED_EMAILS,
    };
    process.env.NEOTOMA_GOOGLE_CLIENT_ID = "sample-client-id";
    process.env.NEOTOMA_APPROVED_EMAILS = "owner@example.com";
    try {
      const request = await pending();
      for (const method of ["get", "post"]) {
        const result = await route(method, "/mcp/oauth/local-login", { state: request.state });
        expect(result.statusCode).toBe(400);
        expect(result.location).toBeUndefined();
        expect(result.body).toContain("/mcp/oauth/google/start?next=");
        expect(result.body).toContain(encodeURIComponent("/mcp/oauth/local-login?state="));
        expect(result.body).toContain(encodeURIComponent(request.state));
      }
      expect(await oauth.getConnectionStatus(request.connectionId)).toBe("pending");
    } finally {
      if (previous.id === undefined) delete process.env.NEOTOMA_GOOGLE_CLIENT_ID;
      else process.env.NEOTOMA_GOOGLE_CLIENT_ID = previous.id;
      if (previous.emails === undefined) delete process.env.NEOTOMA_APPROVED_EMAILS;
      else process.env.NEOTOMA_APPROVED_EMAILS = previous.emails;
    }
  });

  describe("failed Google sign-in", () => {
    const previous = {
      id: process.env.NEOTOMA_GOOGLE_CLIENT_ID,
      emails: process.env.NEOTOMA_APPROVED_EMAILS,
    };
    beforeEach(() => {
      process.env.NEOTOMA_GOOGLE_CLIENT_ID = "sample-client-id";
      process.env.NEOTOMA_APPROVED_EMAILS = "owner@example.com";
    });
    afterEach(() => {
      if (previous.id === undefined) delete process.env.NEOTOMA_GOOGLE_CLIENT_ID;
      else process.env.NEOTOMA_GOOGLE_CLIENT_ID = previous.id;
      if (previous.emails === undefined) delete process.env.NEOTOMA_APPROVED_EMAILS;
      else process.env.NEOTOMA_APPROVED_EMAILS = previous.emails;
    });

    it("offers a retry that resumes the pending request when key authentication is disabled", async () => {
      config.requireKeyForOauth = false;
      const resume = "/mcp/oauth/local-login?state=sample-state";
      const nonce = createGoogleSigninNonce(resume);
      const result = await route("get", "/mcp/oauth/google/callback", {
        error: "access_denied",
        state: nonce,
      });
      expect(result.statusCode).toBe(401);
      expect(result.body).toContain(`/mcp/oauth/google/start?next=${encodeURIComponent(resume)}`);
      expect(result.body).not.toContain('href="/mcp/oauth/key-auth');
    });

    it("never links a parameterless route when the request cannot be resumed", async () => {
      config.requireKeyForOauth = false;
      const result = await route("get", "/mcp/oauth/google/callback", {
        error: "access_denied",
      });
      expect(result.statusCode).toBe(401);
      expect(result.body).toContain("Start again from your client");
      expect(result.body).not.toContain("/mcp/oauth/key-auth");
      expect(result.body).not.toContain("/mcp/oauth/authorize");
    });

    it("never links a parameterless route for a missing or reused sign-in link when key authentication is enabled", async () => {
      config.requireKeyForOauth = true;
      const reused = createGoogleSigninNonce("/mcp/oauth/local-login?state=sample-state");
      for (const query of [
        { error: "access_denied" },
        { code: "sample-code" },
        { code: "sample-code", state: "never-issued" },
        { code: "sample-code", state: reused, error: "access_denied" },
      ]) {
        const result = await route("get", "/mcp/oauth/google/callback", query);
        expect(result.statusCode).toBe(401);
        expect(result.body).not.toContain('href="/mcp/oauth/key-auth"');
        expect(result.body).not.toContain("/mcp/oauth/authorize");
      }
      const again = await route("get", "/mcp/oauth/google/callback", {
        code: "sample-code",
        state: reused,
      });
      expect(again.body).toContain("Start again from your client");
      expect(again.body).not.toContain('href="/mcp/oauth/key-auth"');
    });

    it("keeps the authentication link, carrying the request, when key authentication is enabled", async () => {
      config.requireKeyForOauth = true;
      const resume = "/mcp/oauth/local-login?state=sample-state";
      const nonce = createGoogleSigninNonce(resume);
      const result = await route("get", "/mcp/oauth/google/callback", {
        error: "access_denied",
        state: nonce,
      });
      expect(result.body).toContain(`/mcp/oauth/key-auth?next=${encodeURIComponent(resume)}`);
      expect(result.body).toContain("/mcp/oauth/google/start?next=");
    });
  });

  it("refuses_confirmation_when_state_read_fails", async () => {
    const request = await pending();
    const session = oauthKeySessions.create();
    const nonce = await confirmation(request, session);
    const db = await getDb();
    const failing = vi.spyOn(db, "prepare").mockImplementation(() => {
      throw new Error("state store unavailable");
    });
    try {
      const page = await route(
        "get",
        "/mcp/oauth/local-login",
        { state: request.state, approve: "1" },
        session
      );
      expect(page.statusCode).toBe(503);
      expect(page.location).toBeUndefined();
      expect(page.body).not.toContain('method="post"');
      expect(page.body).not.toContain("expired");
      expect(page.body).toContain("Try again");
      const posted = await route(
        "post",
        "/mcp/oauth/local-login",
        { state: request.state, confirmation: nonce, decision: "approve" },
        session
      );
      expect(posted.statusCode).toBe(503);
      expect(posted.location).toBeUndefined();
      expect(posted.body).not.toContain("expired");
      expect(posted.body).toContain("Try again");
    } finally {
      failing.mockRestore();
    }
    expect(await oauth.getConnectionStatus(request.connectionId)).toBe("pending");
  });

  it.each(["approve", "decline"] as const)(
    "refuses_%s_when_the_final_state_read_fails",
    async (decision) => {
      const request = await pending();
      const session = oauthKeySessions.create();
      const nonce = await confirmation(request, session);
      const db = await getDb();
      // Only the final read-and-consume step fails; the first read succeeds.
      const failing = vi.spyOn(db, "transaction").mockImplementation(() => {
        throw new Error("state store unavailable");
      });
      try {
        const posted = await route(
          "post",
          "/mcp/oauth/local-login",
          { state: request.state, confirmation: nonce, decision },
          session
        );
        expect(posted.statusCode).toBe(503);
        expect(posted.location).toBeUndefined();
        expect(posted.body).not.toContain("expired");
        expect(posted.body).toContain("Try again");
      } finally {
        failing.mockRestore();
      }
      expect(await oauth.getConnectionStatus(request.connectionId)).toBe("pending");
    }
  );

  it("shows recovery instructions for unavailable and reused confirmations", async () => {
    const session = oauthKeySessions.create();
    const request = await pending();
    for (const [method, values] of [
      ["get", {}],
      ["get", { state: "sample-unavailable" }],
      ["post", { state: request.state, confirmation: "sample-unavailable" }],
    ] as const) {
      const result = await route(method, "/mcp/oauth/local-login", values, session);
      expect(result.statusCode).toBe(400);
      expect(result.headers["content-type"]).toBe("html");
      expect(result.body).toContain("Start again from your client");
      // An unknown state is not an unreadable one: the two answers must stay apart.
      expect(result.body).not.toContain("Try again");
      expect(result.body).toContain("<!DOCTYPE html>");
      expect(result.body).not.toContain("Back to authentication");
    }
  });

  it("shows one client label and consumes a declined request", async () => {
    const request = await pending();
    const session = oauthKeySessions.create();
    const page = await route("get", "/mcp/oauth/local-login", { state: request.state }, session);
    expect(page.body).toContain("Client (self-reported)");
    expect(page.body).not.toContain("Client ID:");
    expect(page.body).toContain('value="decline"');
    expect(page.body).toContain("You can close this tab");
    const nonce = /name="confirmation" value="([^"]+)"/.exec(page.body)![1];
    const declined = await route(
      "post",
      "/mcp/oauth/local-login",
      {
        state: request.state,
        confirmation: nonce,
        decision: "decline",
      },
      session
    );
    expect(declined.statusCode).toBe(200);
    expect(declined.body).toContain("Connection declined");
    await expect(oauth.getAccessTokenForConnection(request.connectionId)).rejects.toThrow();
    await expect(oauth.getLocalAuthorizationDetails(request.state)).rejects.toThrow();
    const approved = await route(
      "post",
      "/mcp/oauth/local-login",
      {
        state: request.state,
        confirmation: nonce,
      },
      session
    );
    expect(approved.statusCode).toBe(400);
  });

  it("completes a pending state once under concurrent completion", async () => {
    const request = await pending();
    const user = await ensureLocalDevUser();
    const results = await Promise.allSettled([
      oauth.completeLocalAuthorization(request.state, user.id),
      oauth.completeLocalAuthorization(request.state, user.id),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
});
