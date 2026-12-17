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

interface CapturedUpload {
  url: string;
  headers: Headers;
  body: Buffer;
}

async function withRemoteMock<T>(
  callback: (uploads: CapturedUpload[]) => Promise<T>
): Promise<T> {
  const uploads: CapturedUpload[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    if (url.endsWith("/server-info")) return json({ max_upload_bytes: 1024 * 1024 });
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
    return await callback(uploads);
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
});
