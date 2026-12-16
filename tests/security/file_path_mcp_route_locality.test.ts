/**
 * `file_path` over the real `/mcp` route follows where the request came from.
 *
 * A request that arrives over loopback with no forwarding marks is judged local;
 * one carrying a forwarding header is not. Both MCP transports (stateless and
 * session) and both `store` shapes (file only, and entities plus a file) go
 * through the same shared check. The loopback case names a missing file, so it
 * is refused for the missing file, never for where the call came from, and writes
 * nothing.
 *
 * Agent admission is injected the way agent_retrieve_audit_run_id.test.ts does it.
 */

import { createServer, type Server } from "node:http";
import type { NextFunction, Request, Response } from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { modernPost } from "../helpers/mcp_http_modern.js";

const GRANT_HEADER = "x-test-locality-grant";
const THUMBPRINT_PREFIX = "tp-locality-";
const CODE = "ERR_FILE_PATH_IS_SERVER_LOCAL";
const MISSING = "/nonexistent-neotoma-locality-check/note.txt";

vi.mock("../../src/middleware/aauth_verify.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/middleware/aauth_verify.js")>();
  return {
    ...original,
    aauthVerify: () => (req: Request, _res: Response, next: NextFunction) => {
      if (typeof req.headers[GRANT_HEADER] === "string") {
        (req as Request & { aauth?: unknown }).aauth = {
          verified: true,
          publicKey: '{"kty":"EC"}',
          thumbprint: `${THUMBPRINT_PREFIX}store`,
          algorithm: "ES256",
          sub: "runner@swarm.test",
          iss: "https://swarm.test",
        };
      }
      next();
    },
  };
});

vi.mock("../../src/services/aauth_admission.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/services/aauth_admission.js")>();
  const { LOCAL_DEV_USER_ID: owner } = await import("../../src/services/local_auth.js");
  return {
    ...original,
    admitFromAAuthContext: async (ctx: { verified?: boolean } | null) => {
      if (!ctx?.verified) return { admitted: false, reason: "not_signed" };
      return {
        admitted: true,
        reason: "admitted",
        user_id: owner,
        grant_id: "ent_test_locality_store",
        agent_label: "locality probe",
        capabilities: [{ op: "store", entity_types: ["*"] }],
      };
    },
  };
});

import { app } from "../../src/actions.js";

type Shape = "file-only" | "file+entities";

function storeArgs(shape: Shape, key: string): Record<string, unknown> {
  return {
    file_path: MISSING,
    mime_type: "text/plain",
    idempotency_key: key,
    ...(shape === "file+entities" ? { entities: [{ entity_type: "note", title: key }] } : {}),
  };
}

describe("file_path over the /mcp route", () => {
  let httpServer: Server;
  let baseUrl: string;

  beforeAll(async () => {
    delete process.env.NEOTOMA_FILESYSTEM_LOCAL;
    httpServer = createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const address = httpServer.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  async function stateless(args: Record<string, unknown>, extra: Record<string, string>) {
    const reply = await modernPost(
      baseUrl,
      { id: 1, method: "tools/call", params: { name: "store", arguments: args } },
      { headers: { [GRANT_HEADER]: "1", ...extra } }
    );
    return reply.text;
  }

  async function session(args: Record<string, unknown>, extra: Record<string, string>) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      [GRANT_HEADER]: "1",
      ...extra,
    };
    const post = async (more: Record<string, string>, payload: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { ...headers, ...more },
        body: JSON.stringify({ jsonrpc: "2.0", ...payload }),
      });
      return { res, text: await res.text() };
    };
    const init = await post(
      {},
      {
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "locality-probe", version: "0.0.0" },
        },
      }
    );
    expect(init.res.status).toBe(200);
    const sessionHeaders = { "mcp-session-id": init.res.headers.get("mcp-session-id")! };
    await post(sessionHeaders, { method: "notifications/initialized" });
    return (
      await post(sessionHeaders, {
        id: 2,
        method: "tools/call",
        params: { name: "store", arguments: args },
      })
    ).text;
  }

  const transports = [
    ["stateless", stateless],
    ["session", session],
  ] as const;

  it("follows a loopback, public, or unparseable base URL", async () => {
    const previous = process.env.NEOTOMA_BASE_URL;
    try {
      for (const [label, configuredUrl, local] of [
        ["loopback", "http://localhost:3080", true],
        ["public", "https://example.invalid", false],
        ["unparseable", "not a URL", false],
      ] as const) {
        process.env.NEOTOMA_BASE_URL = configuredUrl;
        const text = await stateless(storeArgs("file-only", `base-${label}`), {});
        expect(text.includes(CODE), configuredUrl).toBe(!local);
      }
    } finally {
      if (previous === undefined) delete process.env.NEOTOMA_BASE_URL;
      else process.env.NEOTOMA_BASE_URL = previous;
    }
  });

  it("follows each forwarding header family and accepts an ordinary header", async () => {
    for (const header of [
      "forwarded",
      "via",
      "x-forwarded-port",
      "x-envoy-external-address",
      "x-original-uri",
      "cf-ray",
      "fly-client-ip",
      "x-azure-clientip",
      "x-amzn-trace-id",
      "custom-client-ip",
      "custom-connecting-ip",
      "custom-real-ip",
    ]) {
      const text = await stateless(storeArgs("file-only", `header-${header}`), { [header]: "" });
      expect(text, header).toContain(CODE);
    }
    const text = await stateless(storeArgs("file-only", "ordinary-header"), {
      "x-request-id": "ordinary",
    });
    expect(text).not.toContain(CODE);
  });

  for (const [transport, call] of transports) {
    for (const shape of ["file-only", "file+entities"] as const) {
      it(`${transport} ${shape}: a forwarded request is refused as server-local`, async () => {
        const text = await call(storeArgs(shape, `locality-fwd-${transport}-${shape}`), {
          "x-forwarded-for": "203.0.113.9",
        });
        expect(text).toContain(CODE);
      });

      it(`${transport} ${shape}: a plain loopback request is not`, async () => {
        const text = await call(storeArgs(shape, `locality-lo-${transport}-${shape}`), {});
        expect(text).not.toContain(CODE);
      });
    }
  }
});
