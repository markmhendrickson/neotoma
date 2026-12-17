/**
 * Remote `neotoma upload` and remote file-only `neotoma store --file-path`
 * (in-process, fetch stubbed). Against a non-localhost base URL both send the
 * file bytes to POST /sources/upload as multipart. `upload --mime-type` must
 * put the explicit type on the file part, and `store` must print the
 * unstructured /store response shape, not the raw upload response.
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type CliModule = { runCli: (argv: string[]) => Promise<void> };

const BASE = "https://remote.neotoma.example";
// A remote API reached through a local tunnel: loopback hostname, but the
// server cannot read the caller's file paths.
const TUNNEL = "http://127.0.0.1:18443";

interface CapturedUpload {
  url: string;
  headers: Headers;
  body: Buffer;
}

async function withRemoteMock<T>(
  callback: (uploads: CapturedUpload[], storeBodies: unknown[]) => Promise<T>,
  maxUploadBytes = 1024 * 1024
): Promise<T> {
  const uploads: CapturedUpload[] = [];
  const storeBodies: unknown[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    if (url.endsWith("/server-info")) return json({ max_upload_bytes: maxUploadBytes });
    if (url.endsWith("/store")) {
      const text =
        input instanceof Request ? await input.clone().text() : String(init?.body ?? "{}");
      storeBodies.push(JSON.parse(text || "{}"));
      return json({ source_id: "src_path", entities_created: 0, observations_created: 0 });
    }
    if (url.endsWith("/sources/upload")) {
      uploads.push({
        url,
        headers: new Headers(init?.headers),
        body: Buffer.from(init?.body as Uint8Array),
      });
      return json({
        source_id: "src_remote",
        content_hash: "hash_remote",
        file_size: 11,
        mime_type: "text/csv",
        deduplicated: false,
        bytes_restored: false,
      });
    }
    return json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  try {
    return await callback(uploads, storeBodies);
  } finally {
    vi.unstubAllGlobals();
  }
}

async function withTempHome<T>(callback: (homeDir: string) => Promise<T>): Promise<T> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "neotoma-upload-"));
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  process.env.HOME = tempDir;
  process.env.USERPROFILE = tempDir;
  const configDir = path.join(tempDir, ".config", "neotoma");
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(
    path.join(configDir, "config.json"),
    JSON.stringify({
      base_url: BASE,
      access_token: "token-test",
      expires_at: "2099-01-01T00:00:00Z",
    })
  );
  try {
    return await callback(tempDir);
  } finally {
    process.env.HOME = prevHome;
    process.env.USERPROFILE = prevProfile;
  }
}

async function runAndCapture(argv: string[]): Promise<Record<string, unknown>> {
  vi.resetModules();
  const { runCli } = (await import("../../src/cli/index.ts")) as CliModule;
  const chunks: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  try {
    await runCli(["node", "cli", ...argv]);
  } finally {
    write.mockRestore();
  }
  const line = chunks
    .join("")
    .split("\n")
    .find((entry) => entry.trim().startsWith("{"));
  if (!line) throw new Error(`No JSON output in: ${chunks.join("")}`);
  return JSON.parse(line) as Record<string, unknown>;
}

describe("CLI remote source upload", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("upload --mime-type sends the explicit type on the file part with a whole-body digest", async () => {
    await withTempHome(async (home) => {
      const file = path.join(home, "rows.dat");
      await fs.writeFile(file, "a,b\n1,2\n");
      await withRemoteMock(async (uploads) => {
        const output = await runAndCapture([
          "upload",
          file,
          "--mime-type",
          "text/csv",
          "--base-url",
          BASE,
          "--json",
        ]);
        expect(uploads).toHaveLength(1);
        const [upload] = uploads;
        expect(upload.url).toBe(`${BASE}/sources/upload`);
        expect(upload.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
        expect(upload.body.toString("latin1")).toMatch(
          /filename="rows\.dat"\r\nContent-Type: text\/csv\r\n/
        );
        const digest = createHash("sha256").update(upload.body).digest("base64");
        expect(upload.headers.get("content-digest")).toBe(`sha-256=:${digest}:`);
        expect(output.source_id).toBe("src_remote");
      });
    });
  });

  it("store --file-path prints the unstructured /store response shape", async () => {
    await withTempHome(async (home) => {
      const file = path.join(home, "note.txt");
      await fs.writeFile(file, "hello world");
      await withRemoteMock(async (uploads) => {
        const output = await runAndCapture([
          "store",
          "--file-path",
          file,
          "--base-url",
          BASE,
          "--json",
        ]);
        expect(uploads).toHaveLength(1);
        const fields = Object.fromEntries(
          Object.entries(output).filter(([key]) => !key.startsWith("_"))
        );
        expect(fields).toEqual({
          source_id: "src_remote",
          content_hash: "hash_remote",
          file_size: 11,
          deduplicated: false,
          bytes_restored: false,
          entities_created: 0,
          observations_created: 0,
        });
      });
    });
  });
  async function runExpectingError(argv: string[]): Promise<string> {
    vi.resetModules();
    const { runCli } = (await import("../../src/cli/index.ts")) as CliModule;
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const writeErr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    try {
      await runCli(["node", "cli", ...argv]);
      return "";
    } catch (error) {
      return [
        error instanceof Error ? error.message : String(error),
        ...writeErr.mock.calls.map((call) => String(call[0])),
      ].join("\n");
    } finally {
      write.mockRestore();
      writeErr.mockRestore();
      exit.mockRestore();
    }
  }

  it("upload through a localhost URL sends the bytes by multipart, not a file path", async () => {
    await withTempHome(async (home) => {
      const file = path.join(home, "tunnel.txt");
      await fs.writeFile(file, "hello world");
      await withRemoteMock(async (uploads, storeBodies) => {
        const output = await runAndCapture(["upload", file, "--base-url", TUNNEL, "--json"]);
        expect(uploads).toHaveLength(1);
        expect(uploads[0].url).toBe(`${TUNNEL}/sources/upload`);
        expect(uploads[0].body.toString("latin1")).toContain("hello world");
        expect(storeBodies).toEqual([]);
        expect(output.source_id).toBe("src_remote");
      });
    });
  });

  it("store --file-path through a localhost URL sends the bytes and keeps the store shape", async () => {
    await withTempHome(async (home) => {
      const file = path.join(home, "tunnel_note.txt");
      await fs.writeFile(file, "hello world");
      await withRemoteMock(async (uploads, storeBodies) => {
        const output = await runAndCapture([
          "store",
          "--file-path",
          file,
          "--base-url",
          TUNNEL,
          "--json",
        ]);
        expect(uploads).toHaveLength(1);
        expect(uploads[0].body.toString("latin1")).toContain("hello world");
        expect(storeBodies).toEqual([]);
        const fields = Object.fromEntries(
          Object.entries(output).filter(([key]) => !key.startsWith("_"))
        );
        expect(fields).toEqual({
          source_id: "src_remote",
          content_hash: "hash_remote",
          file_size: 11,
          deduplicated: false,
          bytes_restored: false,
          entities_created: 0,
          observations_created: 0,
        });
      });
    });
  });

  it("above the limit, a loopback URL keeps the file-path route", async () => {
    await withTempHome(async (home) => {
      const file = path.join(home, "big_local.txt");
      await fs.writeFile(file, "x".repeat(64));
      await withRemoteMock(async (uploads, storeBodies) => {
        await runAndCapture(["store", "--file-path", file, "--base-url", TUNNEL, "--json"]);
        expect(uploads).toEqual([]);
        expect(storeBodies).toHaveLength(1);
        expect(JSON.stringify(storeBodies[0])).toContain(JSON.stringify(file).slice(1, -1));
      }, 16);
    });
  });

  it("above the limit, a non-loopback URL is refused naming the limit, for store and upload", async () => {
    await withTempHome(async (home) => {
      const file = path.join(home, "big_remote.txt");
      await fs.writeFile(file, "x".repeat(64));
      await withRemoteMock(async (uploads, storeBodies) => {
        const storeError = await runExpectingError([
          "store",
          "--file-path",
          file,
          "--base-url",
          BASE,
          "--json",
        ]);
        expect(storeError).toContain("File exceeds the upload limit of 16 bytes");
        const uploadError = await runExpectingError(["upload", file, "--base-url", BASE, "--json"]);
        expect(uploadError).toContain("File exceeds the upload limit of 16 bytes");
        expect(uploads).toEqual([]);
        expect(storeBodies).toEqual([]);
      }, 16);
    });
  });
});
