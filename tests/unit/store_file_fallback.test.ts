import fs, { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { postStoreWithByteFallback } from "../../src/cli/store_file_fallback.js";

const refusal = { error_code: "ERR_FILE_PATH_IS_SERVER_LOCAL" };

describe("postStoreWithByteFallback", () => {
  let folder = "";
  let file = "";

  beforeEach(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), "neotoma-fallback-"));
    file = path.join(folder, "session.jsonl");
    await writeFile(file, "line");
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  async function run(body: Record<string, unknown>, first: unknown) {
    const sent: Array<Record<string, unknown>> = [];
    const result = await postStoreWithByteFallback(
      async (request) => {
        sent.push(request);
        return sent.length === 1 ? { error: first } : { data: "stored" };
      },
      body,
      "application/x-ndjson"
    );
    return { sent, result };
  }

  it("resends bytes and keeps the rest of a combined body", async () => {
    const body = { file_path: file, entities: [{ entity_type: "note" }], idempotency_key: "k" };
    const { sent, result } = await run(body, { error: refusal });
    expect(result.data).toBe("stored");
    expect(sent[1]).toEqual({
      entities: body.entities,
      idempotency_key: "k",
      file_content: Buffer.from("line").toString("base64"),
      mime_type: "application/x-ndjson",
      original_filename: "session.jsonl",
      source_storage: "inline",
    });
  });

  it("does not resend for reference storage or another error", async () => {
    const reference = await run({ file_path: file, source_storage: "reference" }, refusal);
    expect(reference.sent).toHaveLength(1);
    const other = await run({ file_path: file }, { error_code: "ERR_OTHER" });
    expect(other.sent).toHaveLength(1);
  });

  it("keeps the server error for a file too large to inline", async () => {
    await writeFile(file, Buffer.alloc(8 * 1024 * 1024));
    const read = vi.spyOn(fs, "readFile");
    const { sent, result } = await run({ file_path: file }, refusal);
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    expect(sent).toHaveLength(1);
    expect(result.error).toBe(refusal);
  });
});
