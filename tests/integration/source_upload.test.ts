import { createServer } from "node:http";
import { connect } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app } from "../../src/actions.js";
import { db } from "../../src/db.js";
import { verifyUploadDigest } from "../../src/services/source_upload.js";

describe("multipart source upload", () => {
  const server = createServer(app);
  let base: string;
  const sourceIds: string[] = [];

  beforeAll(async () => {
    process.env.NEOTOMA_TEST_REAL_STORAGE = "1";
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (sourceIds.length) {
      const { data: rows } = await db.from("sources").select("storage_url").in("id", sourceIds);
      const paths = (rows ?? []).map((row) => row.storage_url as string).filter(Boolean);
      if (paths.length) await db.storage.from("sources").remove(paths);
      await db.from("sources").delete().in("id", sourceIds);
    }
    delete process.env.NEOTOMA_TEST_REAL_STORAGE;
    delete process.env.NEOTOMA_MAX_UPLOAD_BYTES;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function upload(bytes: Buffer, name: string, key = randomUUID()) {
    const form = new FormData();
    form.append("file", new Blob([bytes as BlobPart]), name);
    const response = await fetch(`${base}/sources/upload`, {
      method: "POST",
      headers: { "Idempotency-Key": key },
      body: form,
    });
    return { response, data: (await response.json()) as Record<string, unknown> };
  }

  it("round trips 12 MiB and a non-ASCII filename, with stable idempotent replay", async () => {
    const bytes = Buffer.alloc(12 * 1024 * 1024, 0xa5);
    bytes.write(randomUUID());
    const key = randomUUID();
    const first = await upload(bytes, "café.bin", key);
    expect(first.response.status).toBe(200);
    const id = first.data.source_id as string;
    sourceIds.push(id);
    const second = await upload(bytes, "café.bin", key);
    expect(second.data.source_id).toBe(id);
    const { data: row } = await db.from("sources").select("original_filename, file_size").eq("id", id).single();
    expect(row?.original_filename).toBe("café.bin");
    expect(row?.file_size).toBe(bytes.length);
    const download = await fetch(`${base}/sources/${id}/content`);
    expect(download.status).toBe(200);
    expect(Buffer.from(await download.arrayBuffer()).equals(bytes)).toBe(true);
    const otherUser = await fetch(`${base}/sources/${id}/content?user_id=${randomUUID()}`);
    expect(otherUser.status).toBe(404);
  });

  it("advertises a non-default limit and refuses an oversized file with that limit", async () => {
    process.env.NEOTOMA_MAX_UPLOAD_BYTES = "512";
    const info = (await (await fetch(`${base}/server-info`)).json()) as Record<string, unknown>;
    expect(info.max_upload_bytes).toBe(512);
    const bytes = Buffer.concat([Buffer.alloc(500), Buffer.from(randomUUID())]);
    const result = await upload(bytes, "too-large.bin");
    expect(result.response.status).toBe(413);
    expect(result.data.error_code).toBe("UPLOAD_TOO_LARGE");
    expect((result.data.details as Record<string, unknown>).max_upload_bytes).toBe(512);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const { data } = await db.from("sources").select("id").eq("content_hash", hash);
    expect(data).toEqual([]);
    delete process.env.NEOTOMA_MAX_UPLOAD_BYTES;
  });

  it("rejects an altered signed body before storage", () => {
    const body = Buffer.from("synthetic multipart bytes");
    const digest = `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;
    expect(() => verifyUploadDigest(Buffer.from("altered multipart bytes"), digest, true)).toThrow("does not match");
  });

  it("rejects a wrong whole-request digest without creating a source", async () => {
    const bytes = Buffer.from(`digest test ${randomUUID()}`);
    const form = new FormData();
    form.append("file", new Blob([bytes as BlobPart]), "digest.txt");
    const response = await fetch(`${base}/sources/upload`, {
      method: "POST",
      headers: { "Content-Digest": `sha-256=:${Buffer.alloc(32).toString("base64")}:` },
      body: form,
    });
    expect(response.status).toBe(400);
    const result = (await response.json()) as Record<string, unknown>;
    expect(result.error_code).toBe("INVALID_CONTENT_DIGEST");
    const hash = createHash("sha256").update(bytes).digest("hex");
    const { data } = await db.from("sources").select("id").eq("content_hash", hash);
    expect(data).toEqual([]);
  });

  it("refuses missing and wrong credentials from a remote caller", async () => {
    for (const authorization of [undefined, "Bearer invalid"]) {
      const form = new FormData();
      form.append("file", new Blob(["private"]), "private.txt");
      const response = await fetch(`${base}/sources/upload`, {
        method: "POST",
        headers: {
          "X-Forwarded-For": "198.51.100.5",
          ...(authorization ? { Authorization: authorization } : {}),
        },
        body: form,
      });
      expect(response.status).toBe(401);
    }
  });

  it("releases a disconnected real socket before another upload", async () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    await new Promise<void>((resolve, reject) => {
      const socket = connect(address.port, "127.0.0.1");
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.write("POST /sources/upload HTTP/1.1\r\nHost: localhost\r\nContent-Type: multipart/form-data; boundary=x\r\nContent-Length: 100000\r\n\r\n--x\r\n");
        socket.destroy();
        resolve();
      });
    });
    let result = await upload(Buffer.from("after disconnect"), "after.txt");
    for (let attempt = 0; result.response.status === 503 && attempt < 10; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      result = await upload(Buffer.from("after disconnect"), "after.txt");
    }
    expect(result.response.status).toBe(200);
    sourceIds.push(result.data.source_id as string);
  });
});
