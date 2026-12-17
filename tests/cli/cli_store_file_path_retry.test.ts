import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execFileLocal } from "../helpers/cli_local_target.js";

const hint =
  'Send the file as file_content (base64) with mime_type and source_storage "inline", using the MCP store tool or POST /store.';
const folders: string[] = [];

afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

describe("CLI store file_path handling", () => {
  async function run(storage?: "reference", command: "store" | "ingest" | "upload" = "store") {
    const folder = await mkdtemp(path.join(tmpdir(), "neotoma-cli-path-"));
    folders.push(folder);
    const file = path.join(folder, "input.txt");
    await writeFile(file, "file bytes to store");
    const requests: Record<string, unknown>[] = [];
    const server = createServer(async (req, res) => {
      // No advertised upload limit, so a loopback URL keeps the file_path
      // route this suite exercises.
      if (req.url === "/server-info") {
        res.statusCode = 404;
        return res.end("{}");
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(body);
      res.setHeader("Content-Type", "application/json");
      if (body.file_path) {
        res.statusCode = 400;
        res.end(
          JSON.stringify({
            error_code: "ERR_FILE_PATH_IS_SERVER_LOCAL",
            message: "file_path follows the server listener",
            details: { hint },
          })
        );
      } else {
        res.end(
          JSON.stringify({ source_id: "src_test", entities_created: 0, observations_created: 0 })
        );
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test port");
      const entities = path.join(folder, "entities.json");
      await writeFile(entities, JSON.stringify([{ entity_type: "note", title: "n" }]));
      const commandArgs = {
        store: ["store", "--file-path", file],
        ingest: ["ingest", "--entities", entities, "--source-file", file],
        upload: ["upload", file],
      }[command];
      const args = [
        "dist/cli/index.js",
        "--base-url",
        `http://127.0.0.1:${address.port}`,
        ...commandArgs,
        "--json",
      ];
      if (storage) args.push("--source-storage", storage);
      const result = await execFileLocal("node", args).then(
        ({ stdout }) => ({ stdout: String(stdout), error: "" }),
        (error) => ({ stdout: "", error: String(error.stderr ?? error.message) })
      );
      return { requests, result, file };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("resends bytes with mime_type and inline storage", async () => {
    const { requests, result, file } = await run();
    expect(result.error).toBe("");
    expect(JSON.parse(result.stdout).source_id).toBe("src_test");
    expect(requests).toHaveLength(2);
    expect(requests[0].file_path).toBe(file);
    expect(requests[1].file_path).toBeUndefined();
    expect(requests[1]).toMatchObject({
      file_content: Buffer.from("file bytes to store").toString("base64"),
      mime_type: "text/plain",
      source_storage: "inline",
    });
  });

  it("reports the server hint for reference storage", async () => {
    const { requests, result } = await run("reference");
    expect(requests).toHaveLength(1);
    expect(requests[0].source_storage).toBe("reference");
    const { error } = JSON.parse(result.error) as { error: string };
    expect(error).toContain("ERR_FILE_PATH_IS_SERVER_LOCAL");
    expect(error).toContain(hint);
  });

  it.each(["ingest", "upload"] as const)(
    "%s resends bytes when the path is refused",
    async (command) => {
      const { requests, result, file } = await run(undefined, command);
      expect(result.error).toBe("");
      expect(requests).toHaveLength(2);
      expect(requests[0].file_path).toBe(file);
      expect(requests[1].file_path).toBeUndefined();
      expect(requests[1]).toMatchObject({
        file_content: Buffer.from("file bytes to store").toString("base64"),
        mime_type: "text/plain",
        original_filename: "input.txt",
        source_storage: "inline",
      });
    }
  );
});
