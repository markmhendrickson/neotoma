import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair } from "jose";
import { fetch as signRequest } from "@hellocoop/httpsig";
import { aauthVerify } from "../../src/middleware/aauth_verify.js";
import {
  cliSignedFetch,
  mintCliAgentTokenJwt,
  type LoadedSignerConfig,
} from "../../src/cli/aauth_signer.js";
import { signedFetch } from "../../src/proxy/aauth_client_signer.js";
import { signedFetch as agentSiteSignedFetch } from "../../services/agent-site/netlify/lib/aauth_signer.js";

vi.mock("../../src/services/agent_grants.js", () => ({
  lookupGrantForIdentity: vi.fn(async () => ({ grant: null })),
}));

const authority = "instance.example";
const url = `https://${authority}/mcp`;
let config: LoadedSignerConfig;
let jwt: string;
const fullComponents = ["@method", "@path", "signature-key", "content-digest"];

beforeAll(async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const privateJwk = { ...(await exportJWK(privateKey)), alg: "ES256" };
  config = { privateJwk, sub: "sample-agent", iss: "https://issuer.example", tokenTtlSec: 300 };
  jwt = await mintCliAgentTokenJwt(config);
});
afterEach(() => vi.unstubAllGlobals());

async function request(method: string, components: string[], body?: string) {
  const result = (await signRequest(url, {
    method,
    components,
    body,
    label: "sample",
    dryRun: true,
    signingKey: config.privateJwk as JsonWebKey,
    signatureKey: { type: "jwt", jwt },
  })) as unknown as { headers: Headers };
  return {
    method,
    protocol: "https",
    hostname: authority,
    originalUrl: "/mcp",
    headers: Object.fromEntries(result.headers),
    rawBody: body === undefined ? undefined : Buffer.from(body),
  };
}

async function verify(req: any, strict = false) {
  const next = vi.fn();
  const json = vi.fn();
  const res = { status: vi.fn().mockReturnValue({ json }) };
  await aauthVerify({ authority, strict })(req, res as any, next);
  return { next, json, res };
}

function expectRefused(result: Awaited<ReturnType<typeof verify>>) {
  expect(result.next).not.toHaveBeenCalled();
  expect(result.res.status).toHaveBeenCalledWith(401);
  expect(result.json).toHaveBeenCalledWith(
    expect.objectContaining({ error_code: "AAUTH_SIGNATURE_INVALID" })
  );
}

describe("AAuth signed write coverage", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])(
    "requires method and path coverage for %s",
    async (method) => {
      for (const component of ["@method", "@path"]) {
        const result = await verify(
          await request(
            method,
            fullComponents.filter((c) => c !== component),
            "{}"
          )
        );
        expectRefused(result);
        expect(result.json.mock.calls[0][0].message).toContain(component);
        expect(result.json.mock.calls[0][0].details.missing_components).toContain(component);
      }
    }
  );

  it.each(["POST", "PUT", "PATCH", "DELETE"])("requires body coverage for %s", async (method) => {
    const result = await verify(await request(method, ["@method", "@path", "signature-key"], "{}"));
    expectRefused(result);
    expect(result.json.mock.calls[0][0].message).toContain("content-digest");
  });

  it("checks the body digest even with non-strict attribution", async () => {
    const req = await request("POST", fullComponents, '{"value":"first"}');
    req.rawBody = Buffer.from('{"value":"second"}');
    expectRefused(await verify(req));
  });

  it("requires original body bytes when parsed content is present", async () => {
    const req: any = await request("POST", fullComponents, "{}");
    delete req.rawBody;
    req.body = {};
    const result = await verify(req);
    expectRefused(result);
    expect(result.json.mock.calls[0][0].details.reason).toBe("raw_body_unavailable");
    expect(result.json.mock.calls[0][0].message).toContain("original request body bytes");
  });

  it("checks the components belonging to the verified label", async () => {
    const req = await request("POST", ["signature-key"], "{}");
    req.headers["signature-input"] += ', other=("@method" "@path" "content-digest");created=1';
    expectRefused(await verify(req));
  });

  it("accepts a signed write with no body and method and path coverage", async () => {
    const req: any = await request("DELETE", ["@method", "@path", "signature-key"]);
    req.body = {};
    const result = await verify(req);
    expect(result.next).toHaveBeenCalledOnce();
  });

  it("compares the digest of a framed empty body", async () => {
    const req = await request("POST", fullComponents, "");
    req.rawBody = undefined;
    req.headers["content-length"] = "0";
    expect((await verify(req)).next).toHaveBeenCalledOnce();
  });

  it("preserves read verification rules", async () => {
    const result = await verify(await request("GET", ["signature-key"]));
    expect(result.next).toHaveBeenCalledOnce();
  });

  it.each(["cli", "proxy", "agent-site"])(
    "accepts %s signer output with nonempty and empty bodies",
    async (kind) => {
      for (const body of ["{}", ""]) {
        let captured: any;
        vi.stubGlobal(
          "fetch",
          vi.fn(async (_url: unknown, init: RequestInit) => {
            captured = {
              method: init.method,
              protocol: "https",
              hostname: authority,
              originalUrl: "/mcp",
              headers: Object.fromEntries(new Headers(init.headers)),
              rawBody: Buffer.from(body),
            };
            return new Response("{}", { status: 200 });
          })
        );
        if (kind === "cli") {
          await cliSignedFetch(url, { method: "POST", body, configOverride: config });
        } else if (kind === "agent-site") {
          await agentSiteSignedFetch(url, { method: "POST", body, configOverride: config });
        } else {
          await signedFetch(url, {
            method: "POST",
            body,
            headers: {},
            config: { ...config, kid: "sample-key" },
          });
        }
        expect(captured.headers["signature-input"]).toContain('"@method"');
        expect(captured.headers["signature-input"]).toContain('"@path"');
        expect(captured.headers["signature-input"]).toContain('"content-digest"');
        expect((await verify(captured, true)).next).toHaveBeenCalledOnce();
      }
    }
  );
});
