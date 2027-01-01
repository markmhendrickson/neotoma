import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const lookup = vi.hoisted(() => ({
  error: null as { code?: string; message: string } | null,
  calls: 0,
}));

vi.mock("../../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/config.js")>();
  return { ...actual, config: { ...actual.config, storageBackend: "supabase" } };
});

vi.mock("../../src/db.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db.js")>();
  return {
    ...actual,
    db: {
      ...actual.db,
      from: (table: string) => {
        if (table !== "mcp_oauth_connections") return actual.db.from(table);
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          is: () => chain,
          single: () => chain,
          then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => {
            lookup.calls += 1;
            return Promise.resolve({ data: null, error: lookup.error }).then(resolve, reject);
          },
        };
        return chain;
      },
    },
  };
});

import { app } from "../../src/actions.js";

let server: ReturnType<typeof createServer>;
let base: string;

beforeAll(async () => {
  server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.listen(0, "127.0.0.1", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  lookup.error = null;
  lookup.calls = 0;
});

async function callWithBearer(): Promise<Response> {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer synthetic-invalid-token",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    }),
  });
}

it("returns retryable 503 when the remote OAuth access-token lookup is unavailable", async () => {
  lookup.error = { code: "READ_UNAVAILABLE", message: "unrelated read failure" };
  const response = await callWithBearer();
  expect(lookup.calls).toBeGreaterThan(0);
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("3");
  const body = await response.json();
  expect(body.jsonrpc).toBe("2.0");
  expect(body.id).toBe(1);
  expect(body.error.code).toBe(-32001);
  expect(body.error.data.error_code).toBe("READ_UNAVAILABLE");
  expect(body.error.data.retry_after_seconds).toBe(3);
  expect(body.error_code).toBeUndefined();
});

it("returns retryable 503 when the remote OAuth access-token lookup times out without a code", async () => {
  lookup.error = { message: "DB statement exceeded 100ms" };
  const response = await callWithBearer();
  expect(lookup.calls).toBeGreaterThan(0);
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("3");
  const body = await response.json();
  expect(body.jsonrpc).toBe("2.0");
  expect(body.id).toBe(1);
  expect(body.error.code).toBe(-32001);
  expect(body.error.data.error_code).toBe("READ_UNAVAILABLE");
  expect(body.error.data.retry_after_seconds).toBe(3);
  expect(body.error_code).toBeUndefined();
});

it("returns 401 when the remote OAuth access-token lookup confirms no bearer", async () => {
  const response = await callWithBearer();
  expect(lookup.calls).toBeGreaterThan(0);
  expect(response.status).toBe(401);
});
