import { createServer } from "node:http";
import { connect } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetch as httpsigFetch } from "@hellocoop/httpsig";
import { exportJWK, generateKeyPair } from "jose";
import { app, canonicalAauthAuthority } from "../../src/actions.js";
import { db } from "../../src/db.js";
import { verifyUploadDigest } from "../../src/services/source_upload.js";
import { uploadResultAsStoreResult } from "../../src/cli/source_upload.js";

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
    // The local storage adapter has no remove(); stored bytes live in the
    // test data directory, so only the source rows are deleted here.
    if (sourceIds.length) await db.from("sources").delete().in("id", sourceIds);
    delete process.env.NEOTOMA_TEST_REAL_STORAGE;
    delete process.env.NEOTOMA_MAX_UPLOAD_BYTES;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function upload(bytes: Buffer, name: string, key = randomUUID(), type?: string) {
    const form = new FormData();
    form.append("file", new Blob([bytes as BlobPart], type ? { type } : {}), name);
    const response = await fetch(`${base}/sources/upload`, {
      method: "POST",
      headers: { "Idempotency-Key": key },
      body: form,
    });
    return { response, data: (await response.json()) as Record<string, unknown> };
  }

  async function sourceRowsFor(bytes: Buffer) {
    const hash = createHash("sha256").update(bytes).digest("hex");
    const { data } = await db.from("sources").select("id").eq("content_hash", hash);
    return data;
  }

  /**
   * Open a raw POST /sources/upload that sends its headers and part of its
   * body, then stalls. Resolves with the socket and whatever response the
   * server has sent within 300 ms (empty when it is still waiting for the
   * body, i.e. the request holds the upload slot).
   */
  async function stalledUpload(extraHeaders = "") {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const socket = connect(address.port, "127.0.0.1");
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString("latin1");
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.write(
          "POST /sources/upload HTTP/1.1\r\nHost: localhost\r\n" +
            "Content-Type: multipart/form-data; boundary=x\r\nContent-Length: 100000\r\n" +
            extraHeaders +
            "\r\n--x\r\n"
        );
        resolve();
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { socket, response: () => received };
  }

  async function signedUpload(bytes: Buffer, headersIn: Record<string, string>) {
    const form = new FormData();
    form.append("file", new Blob([bytes as BlobPart]), "signed.txt");
    const request = new Request(`${base}/sources/upload`, { method: "POST", body: form });
    const body = Buffer.from(await request.arrayBuffer());
    const response = await fetch(`${base}/sources/upload`, {
      method: "POST",
      headers: { "Content-Type": request.headers.get("content-type")!, ...headers(body) },
      body,
    });
    return { response, data: (await response.json()) as Record<string, unknown> };

    function headers(body: Buffer): Record<string, string> {
      return Object.fromEntries(
        Object.entries(headersIn).map(([key, value]) => [
          key,
          value.replace("{digest}", createHash("sha256").update(body).digest("base64")),
        ])
      );
    }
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
    const { data: row } = await db
      .from("sources")
      .select("original_filename, file_size")
      .eq("id", id)
      .single();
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
    expect(() => verifyUploadDigest(Buffer.from("altered multipart bytes"), digest, true)).toThrow(
      "does not match"
    );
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
        socket.write(
          "POST /sources/upload HTTP/1.1\r\nHost: localhost\r\nContent-Type: multipart/form-data; boundary=x\r\nContent-Length: 100000\r\n\r\n--x\r\n"
        );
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
  it("refuses an unauthenticated remote caller without taking the upload slot or reading the body", async () => {
    const stalled = await stalledUpload("X-Forwarded-For: 198.51.100.5\r\n");
    try {
      // The server answered before the body arrived, so it never read it.
      expect(stalled.response()).toMatch(/^HTTP\/1\.1 401 /);
      const bytes = Buffer.from(`while refused caller stalls ${randomUUID()}`);
      const result = await upload(bytes, "admitted.txt");
      expect(result.response.status).toBe(200);
      sourceIds.push(result.data.source_id as string);
    } finally {
      stalled.socket.destroy();
    }
  });

  it("returns 503 UPLOAD_BUSY with Retry-After while an admitted upload is in flight", async () => {
    const stalled = await stalledUpload();
    try {
      expect(stalled.response()).toBe("");
      const bytes = Buffer.from(`busy ${randomUUID()}`);
      const result = await upload(bytes, "busy.txt");
      expect(result.response.status).toBe(503);
      expect(result.data.error_code).toBe("UPLOAD_BUSY");
      expect(result.response.headers.get("retry-after")).toBe("5");
      expect(await sourceRowsFor(bytes)).toEqual([]);
    } finally {
      stalled.socket.destroy();
    }
  });

  it("refuses uploads when NEOTOMA_MAX_UPLOAD_BYTES is set but invalid", async () => {
    try {
      for (const value of ["abc", "0", "-5", "1e3", "12.5"]) {
        process.env.NEOTOMA_MAX_UPLOAD_BYTES = value;
        const info = (await (await fetch(`${base}/server-info`)).json()) as Record<string, unknown>;
        expect(info.max_upload_bytes).toBeNull();
        const bytes = Buffer.from(`invalid limit ${value} ${randomUUID()}`);
        const result = await upload(bytes, "limit.txt");
        expect(result.response.status).toBe(503);
        expect(result.data.error_code).toBe("UPLOAD_LIMIT_INVALID");
        expect(await sourceRowsFor(bytes)).toEqual([]);
      }
    } finally {
      delete process.env.NEOTOMA_MAX_UPLOAD_BYTES;
    }
  });

  it("uses the 64 MiB default only when NEOTOMA_MAX_UPLOAD_BYTES is unset", async () => {
    delete process.env.NEOTOMA_MAX_UPLOAD_BYTES;
    const info = (await (await fetch(`${base}/server-info`)).json()) as Record<string, unknown>;
    expect(info.max_upload_bytes).toBe(64 * 1024 * 1024);
    const result = await upload(Buffer.from(`default limit ${randomUUID()}`), "default.txt");
    expect(result.response.status).toBe(200);
    sourceIds.push(result.data.source_id as string);
  });

  it("honours an explicit part Content-Type and ignores application/octet-stream", async () => {
    const csv = Buffer.from(`a,b\n1,${randomUUID()}\n`);
    const typed = await upload(csv, "rows.dat", randomUUID(), "text/csv");
    expect(typed.response.status).toBe(200);
    expect(typed.data.mime_type).toBe("text/csv");
    sourceIds.push(typed.data.source_id as string);
    const { data: row } = await db
      .from("sources")
      .select("mime_type")
      .eq("id", typed.data.source_id as string)
      .single();
    expect(row?.mime_type).toBe("text/csv");

    const untyped = await upload(
      Buffer.from(`plain ${randomUUID()}`),
      "plain.txt",
      randomUUID(),
      "application/octet-stream"
    );
    expect(untyped.response.status).toBe(200);
    expect(untyped.data.mime_type).not.toBe("application/octet-stream");
    sourceIds.push(untyped.data.source_id as string);
  });

  it("a remote file-only store prints the same fields as a local file-only /store", async () => {
    const local = await fetch(`${base}/store`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file_content: Buffer.from(`local store ${randomUUID()}`).toString("base64"),
        mime_type: "text/plain",
        original_filename: "local.txt",
        idempotency_key: randomUUID(),
      }),
    });
    expect(local.status).toBe(200);
    const localResult = (await local.json()) as Record<string, unknown>;
    sourceIds.push(localResult.source_id as string);
    const remote = await upload(Buffer.from(`remote store ${randomUUID()}`), "remote.txt");
    expect(remote.response.status).toBe(200);
    sourceIds.push(remote.data.source_id as string);
    const remoteResult = uploadResultAsStoreResult(remote.data);
    expect(Object.keys(remoteResult).sort()).toEqual(Object.keys(localResult).sort());
    expect(typeof remoteResult.bytes_restored).toBe("boolean");
  });

  it("refuses a signed upload whose Signature-Input omits content-digest, writing no source", async () => {
    const bytes = Buffer.from(`signed without digest coverage ${randomUUID()}`);
    const result = await signedUpload(bytes, {
      "Content-Digest": "sha-256=:{digest}:",
      "Signature-Input": 'sig1=("@method" "@authority" "@path" "signature-key");created=1',
      Signature: `sig1=:${Buffer.alloc(64).toString("base64")}:`,
      "Signature-Key":
        'sig1=hwk;kty="OKP";crv="Ed25519";x="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"',
    });
    expect(result.response.status).toBe(401);
    expect(result.data.error_code).toBe("INVALID_SIGNATURE");
    expect(await sourceRowsFor(bytes)).toEqual([]);
  });

  it("refuses a signed upload with no Content-Digest header", async () => {
    const bytes = Buffer.from(`signed without digest header ${randomUUID()}`);
    const result = await signedUpload(bytes, {
      "Signature-Input":
        'sig1=("@method" "@authority" "@path" "content-digest" "signature-key");created=1',
      Signature: `sig1=:${Buffer.alloc(64).toString("base64")}:`,
      "Signature-Key":
        'sig1=hwk;kty="OKP";crv="Ed25519";x="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"',
    });
    expect(result.response.status).toBe(400);
    expect(result.data.error_code).toBe("INVALID_CONTENT_DIGEST");
    expect(await sourceRowsFor(bytes)).toEqual([]);
  });
  /**
   * Sign a multipart upload with a real Ed25519 key through the same
   * `@hellocoop/httpsig` signer the CLI and proxy use. The signature's
   * @authority is the server's canonical AAuth authority; the request itself
   * goes to the test server.
   */
  async function realSignedUpload(
    bytes: Buffer,
    components: string[],
    options: { dropContentDigest?: boolean; extraSignatureInput?: string } = {}
  ) {
    const { privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
    const signingKey = (await exportJWK(privateKey)) as JsonWebKey;
    const form = new FormData();
    form.append("file", new Blob([bytes as BlobPart]), "signed.txt");
    const request = new Request(`${base}/sources/upload`, { method: "POST", body: form });
    const body = Buffer.from(await request.arrayBuffer());
    const contentType = request.headers.get("content-type")!;
    const signed = (await httpsigFetch(`http://${canonicalAauthAuthority()}/sources/upload`, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body,
      signingKey,
      signatureKey: { type: "hwk" },
      label: "aasig",
      components,
      dryRun: true,
    })) as unknown as { headers: Headers };
    const headers: Record<string, string> = {};
    signed.headers.forEach((value, key) => {
      headers[key] = value;
    });
    // The signer adds Content-Digest only when it is a covered component, so
    // send a correct one regardless; coverage is then the only difference.
    headers["content-digest"] ??= `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;
    if (options.dropContentDigest) delete headers["content-digest"];
    if (options.extraSignatureInput) {
      headers["signature-input"] = `${headers["signature-input"]}, ${options.extraSignatureInput}`;
    }
    const response = await fetch(`${base}/sources/upload`, { method: "POST", headers, body });
    const data = (await response.json()) as Record<string, unknown>;
    if (typeof data.source_id === "string") sourceIds.push(data.source_id);
    return { response, data };
  }

  it("admits a validly signed upload whose signature covers content-digest", async () => {
    const bytes = Buffer.from(`really signed with digest ${randomUUID()}`);
    const result = await realSignedUpload(bytes, [
      "@method",
      "@authority",
      "@path",
      "content-type",
      "content-digest",
      "signature-key",
    ]);
    expect(result.response.status).toBe(200);
    expect(result.data.content_hash).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(await sourceRowsFor(bytes)).toHaveLength(1);
  });

  it("refuses a validly signed upload whose signature does not cover content-digest, writing no source", async () => {
    const bytes = Buffer.from(`really signed without digest coverage ${randomUUID()}`);
    const result = await realSignedUpload(bytes, [
      "@method",
      "@authority",
      "@path",
      "content-type",
      "signature-key",
    ]);
    expect(result.response.status).toBe(401);
    expect(result.data.error_code).toBe("INVALID_SIGNATURE");
    expect(await sourceRowsFor(bytes)).toEqual([]);
  });

  it("refuses when only an unverified Signature-Input entry names content-digest", async () => {
    const bytes = Buffer.from(`digest named by another label ${randomUUID()}`);
    const result = await realSignedUpload(
      bytes,
      ["@method", "@authority", "@path", "content-type", "signature-key"],
      { extraSignatureInput: 'decoy=("content-digest");created=1' }
    );
    expect(result.response.status).toBe(401);
    expect(result.data.error_code).toBe("INVALID_SIGNATURE");
    expect(await sourceRowsFor(bytes)).toEqual([]);
  });

  it("refuses a validly signed upload sent without a Content-Digest header", async () => {
    const bytes = Buffer.from(`really signed without digest header ${randomUUID()}`);
    const result = await realSignedUpload(
      bytes,
      ["@method", "@authority", "@path", "content-type", "signature-key"],
      { dropContentDigest: true }
    );
    expect(result.response.status).toBe(400);
    expect(result.data.error_code).toBe("INVALID_CONTENT_DIGEST");
    expect(await sourceRowsFor(bytes)).toEqual([]);
  });
});
