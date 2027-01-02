import express from "express";
import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import os from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app, requestArrivedOnThisMachine } from "../../src/actions.js";
import { NeotomaServer } from "../../src/server.js";
import { runWithCallerOnThisMachine } from "../../src/services/request_locality.js";
import { isFilesystemLocalToCaller } from "../../src/services/file_input_diagnostics.js";
import { computeContentHash } from "../../src/services/raw_storage.js";
import { db } from "../../src/db.js";
import { config } from "../../src/config.js";

function fakeRequest(options: {
  local?: string;
  remote?: string;
  headers?: Record<string, string>;
}) {
  return {
    socket: { localAddress: options.local, remoteAddress: options.remote },
    headers: options.headers ?? {},
  } as unknown as Parameters<typeof requestArrivedOnThisMachine>[0];
}

describe("requestArrivedOnThisMachine", () => {
  it("accepts a loopback connection with no forwarding headers", () => {
    expect(
      requestArrivedOnThisMachine(fakeRequest({ local: "127.0.0.1", remote: "127.0.0.1" }))
    ).toBe(true);
    expect(requestArrivedOnThisMachine(fakeRequest({ local: "::1", remote: "::1" }))).toBe(true);
    expect(
      requestArrivedOnThisMachine(
        fakeRequest({ local: "::ffff:127.0.0.1", remote: "::ffff:127.0.0.1" })
      )
    ).toBe(true);
  });

  it("refuses a connection that arrived on another address of this machine", () => {
    expect(
      requestArrivedOnThisMachine(fakeRequest({ local: "192.0.2.10", remote: "127.0.0.1" }))
    ).toBe(false);
    expect(
      requestArrivedOnThisMachine(fakeRequest({ local: "127.0.0.1", remote: "192.0.2.77" }))
    ).toBe(false);
  });

  it("refuses a request a proxy or tunnel marked as forwarded", () => {
    for (const header of [
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "x-real-ip",
      "forwarded",
      "via",
      "cf-connecting-ip",
      "true-client-ip",
      "x-client-ip",
      "fastly-client-ip",
      "x-cluster-client-ip",
      "x-original-forwarded-for",
      "x-envoy-external-address",
      "x-original-uri",
      "cf-ray",
      "fly-client-ip",
      "x-azure-clientip",
      "x-amzn-trace-id",
      "custom-client-ip",
      "custom-connecting-ip",
      "custom-real-ip",
      "X-Envoy-External-Address",
    ]) {
      expect(
        requestArrivedOnThisMachine(
          fakeRequest({
            local: "127.0.0.1",
            remote: "127.0.0.1",
            headers: { [header]: "" },
          })
        ),
        header
      ).toBe(false);
    }
  });

  it("accepts an ordinary header on a loopback connection", () => {
    expect(
      requestArrivedOnThisMachine(
        fakeRequest({
          local: "127.0.0.1",
          remote: "127.0.0.1",
          headers: { "content-type": "application/json" },
        })
      )
    ).toBe(true);
  });

  it("refuses when either address is missing", () => {
    expect(requestArrivedOnThisMachine(fakeRequest({ remote: "127.0.0.1" }))).toBe(false);
    expect(requestArrivedOnThisMachine(fakeRequest({ local: "127.0.0.1" }))).toBe(false);
    expect(requestArrivedOnThisMachine({ headers: {} } as never)).toBe(false);
  });
});

describe("isFilesystemLocalToCaller with a connection verdict", () => {
  it("is not local when the connection says the caller is elsewhere", () => {
    expect(isFilesystemLocalToCaller({}, false)).toBe(false);
  });

  it("keeps deciding from the environment when there is no connection", () => {
    expect(isFilesystemLocalToCaller({}, undefined)).toBe(true);
    expect(isFilesystemLocalToCaller({}, null)).toBe(true);
    expect(isFilesystemLocalToCaller({}, true)).toBe(true);
  });

  it("uses the base URL host when deciding where the caller is", () => {
    expect(isFilesystemLocalToCaller({ NEOTOMA_BASE_URL: "not a URL" }, true)).toBe(false);
    expect(isFilesystemLocalToCaller({ NEOTOMA_BASE_URL: "https://example.invalid" }, true)).toBe(
      false
    );
    expect(isFilesystemLocalToCaller({ NEOTOMA_BASE_URL: "http://localhost:3080" }, true)).toBe(
      true
    );
    for (const baseUrl of ["http://127.0.0.1:3080", "http://127.3.4.5:3080", "http://[::1]:3080"]) {
      expect(isFilesystemLocalToCaller({ NEOTOMA_BASE_URL: baseUrl }, true), baseUrl).toBe(true);
    }
    expect(
      isFilesystemLocalToCaller(
        { NEOTOMA_BASE_URL: "http://localhost:3080", NEOTOMA_ENV: "production" },
        true
      )
    ).toBe(false);
    expect(isFilesystemLocalToCaller({ NEOTOMA_BASE_URL: "https://localhost.example" }, true)).toBe(
      false
    );
  });

  it("judges bridge and proxy bind settings only when there is no connection verdict", () => {
    const wide = { NEOTOMA_WS_HOST: "0.0.0.0" };
    const proxyWide = { PROXY_HOST: "0.0.0.0" };
    expect(isFilesystemLocalToCaller(wide, true)).toBe(true);
    expect(isFilesystemLocalToCaller(proxyWide, true)).toBe(true);
    expect(isFilesystemLocalToCaller(wide, undefined)).toBe(false);
    expect(isFilesystemLocalToCaller(proxyWide, null)).toBe(false);
  });

  it("lets an explicit operator setting decide", () => {
    expect(isFilesystemLocalToCaller({ NEOTOMA_FILESYSTEM_LOCAL: "true" }, false)).toBe(true);
    expect(isFilesystemLocalToCaller({ NEOTOMA_FILESYSTEM_LOCAL: "false" }, true)).toBe(false);
  });
});

function lanAddress(): string | undefined {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return undefined;
}

function postStore(
  host: string,
  port: number,
  body: unknown,
  headers: Record<string, string> = {}
) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = httpRequest(
      {
        host,
        port,
        path: "/store",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // keep the raw text
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
}

function errorCode(body: any): string | undefined {
  return body?.error?.code ?? body?.error_code ?? body?.code;
}

/**
 * The app's real `POST /store` handler, remounted behind a shim that stamps a
 * principal the way the auth middleware does, on a listener opened with plain
 * `createServer` (no `tryListen`), so only the request itself can say where the
 * caller is.
 */
function buildStoreHarness(): express.Express {
  const stack = (app as unknown as { _router: { stack: any[] } })._router.stack;
  const storeLayer = stack.find((l: any) => l.route?.path === "/store" && l.route?.methods?.post);
  const contentLayer = stack.find(
    (l: any) => l.route?.path === "/sources/:id/content" && l.route?.methods?.get
  );
  if (!storeLayer || !contentLayer) throw new Error("could not locate the source route layers");
  const storeHandler = storeLayer.route.stack[storeLayer.route.stack.length - 1].handle;
  const contentHandler = contentLayer.route.stack[contentLayer.route.stack.length - 1].handle;
  const harness = express();
  harness.use(express.json());
  const userId = randomUUID();
  harness.post("/store", (req, res, next) => {
    (req as any).authenticatedUserId = userId;
    (req as any).principal = { kind: "user", userId };
    return storeHandler(req, res, next);
  });
  harness.get("/sources/:id/content", (req, res, next) => {
    (req as any).authenticatedUserId = userId;
    (req as any).principal = { kind: "user", userId };
    return contentHandler(req, res, next);
  });
  return harness;
}

describe("REST store with file_path on a listener set up without tryListen", () => {
  let server: Server;
  let port = 0;
  let folder = "";
  let file = "";
  let filename = "";
  let previousDataDir: string | undefined;
  let previousConfigDataDir: string;
  let previousRawStorageDir: string;
  const lan = lanAddress();

  beforeAll(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), "neotoma-locality-"));
    previousDataDir = process.env.NEOTOMA_DATA_DIR;
    previousConfigDataDir = config.dataDir;
    previousRawStorageDir = config.rawStorageDir;
    process.env.NEOTOMA_DATA_DIR = folder;
    config.dataDir = folder;
    config.rawStorageDir = path.join(folder, "sources");
    const nonce = randomUUID();
    filename = `locality-${nonce}.txt`;
    file = path.join(folder, filename);
    await writeFile(file, `synthetic locality fixture ${nonce}`);
    server = createServer(buildStoreHarness());
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    port = address.port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousDataDir === undefined) delete process.env.NEOTOMA_DATA_DIR;
    else process.env.NEOTOMA_DATA_DIR = previousDataDir;
    config.dataDir = previousConfigDataDir;
    config.rawStorageDir = previousRawStorageDir;
    await rm(folder, { recursive: true, force: true });
  });

  async function sourceCount(content: string): Promise<number> {
    const { count, error } = await db
      .from("sources")
      .select("id", { count: "exact", head: true })
      .eq("content_hash", computeContentHash(Buffer.from(content)));
    if (error) throw error;
    return count ?? 0;
  }

  it("stores a real file over loopback and refuses the same forwarded file without a source", async () => {
    const nonce = randomUUID();
    const testFilename = `rest-real-file-locality-${nonce}.txt`;
    const testFile = path.join(folder, testFilename);
    const content = `synthetic REST locality source content ${nonce}`;
    await writeFile(testFile, content);
    const before = await sourceCount(content);
    const args = {
      file_path: testFile,
      mime_type: "text/plain",
      original_filename: testFilename,
      idempotency_key: `rest-real-file-locality-${nonce}`,
      file_idempotency_key: `rest-real-file-locality-file-${nonce}`,
    };
    const stored = await postStore("127.0.0.1", port, args);
    expect(stored.status).toBe(200);
    expect(typeof stored.body.source_id).toBe("string");
    expect(await sourceCount(content)).toBe(before + 1);
    const download = await fetch(
      `http://127.0.0.1:${port}/sources/${stored.body.source_id}/content`
    );
    expect(download.status).toBe(200);
    expect(await download.text()).toBe(content);

    const refused = await postStore(
      "127.0.0.1",
      port,
      {
        ...args,
        idempotency_key: `rest-real-file-locality-forwarded-${nonce}`,
        file_idempotency_key: `rest-real-file-locality-forwarded-file-${nonce}`,
      },
      { "x-forwarded-for": "203.0.113.9" }
    );
    expect(errorCode(refused.body)).toBe("ERR_FILE_PATH_IS_SERVER_LOCAL");
    expect(await sourceCount(content)).toBe(before + 1);
  });

  it("refuses a forwarded request even though the socket is loopback", async () => {
    const { body } = await postStore(
      "127.0.0.1",
      port,
      { file_path: file },
      { "x-forwarded-for": "203.0.113.9" }
    );
    expect(errorCode(body)).toBe("ERR_FILE_PATH_IS_SERVER_LOCAL");
  });

  it("does not refuse a plain loopback request on that ground", async () => {
    const { body } = await postStore("127.0.0.1", port, { file_path: file });
    expect(errorCode(body)).not.toBe("ERR_FILE_PATH_IS_SERVER_LOCAL");
  });

  it("follows a loopback, public, or unparseable base URL", async () => {
    const previous = process.env.NEOTOMA_BASE_URL;
    try {
      for (const [baseUrl, local] of [
        ["http://localhost:3080", true],
        ["https://example.invalid", false],
        ["not a URL", false],
      ] as const) {
        process.env.NEOTOMA_BASE_URL = baseUrl;
        const { body } = await postStore("127.0.0.1", port, { file_path: file });
        expect(errorCode(body) === "ERR_FILE_PATH_IS_SERVER_LOCAL", baseUrl).toBe(!local);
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
      const { body } = await postStore("127.0.0.1", port, { file_path: file }, { [header]: "" });
      expect(errorCode(body), header).toBe("ERR_FILE_PATH_IS_SERVER_LOCAL");
    }
    const { body } = await postStore("127.0.0.1", port, { file_path: file }, {
      "x-request-id": "ordinary",
    });
    expect(errorCode(body)).not.toBe("ERR_FILE_PATH_IS_SERVER_LOCAL");
  });

  it.skipIf(!lan)(
    "refuses a request that arrives on a non-loopback address of this machine",
    async () => {
      const { body } = await postStore(lan!, port, { file_path: file });
      expect(errorCode(body)).toBe("ERR_FILE_PATH_IS_SERVER_LOCAL");
    }
  );
});

describe("MCP store with file_path", () => {
  it("is refused when the HTTP connection says the caller is elsewhere", async () => {
    const server = new NeotomaServer();
    await expect(
      runWithCallerOnThisMachine(false, () =>
        (server as any).store({
          user_id: randomUUID(),
          file_path: "/tmp/not-read.txt",
          idempotency_key: "locality-refused",
        })
      )
    ).rejects.toMatchObject({ code: "ERR_FILE_PATH_IS_SERVER_LOCAL" });
  });

  it("reaches the file read when there is no connection verdict", async () => {
    const server = new NeotomaServer();
    await expect(
      (server as any).store({
        user_id: randomUUID(),
        file_path: "/tmp/neotoma-locality-missing-file.txt",
        idempotency_key: "locality-reads",
      })
    ).rejects.not.toMatchObject({ code: "ERR_FILE_PATH_IS_SERVER_LOCAL" });
  });
});
