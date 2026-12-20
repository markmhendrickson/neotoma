import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  offerFirstRunTranscriptPreview,
  safePreviewText,
} from "../../src/cli/first_run_transcript_offer.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function home(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "neotoma-first-run-preview-"));
  dirs.push(dir);
  return dir;
}

async function run(homeDir: string, answers: string[]): Promise<string> {
  const output: string[] = [];
  let index = 0;
  await offerFirstRunTranscriptPreview({
    homeDir,
    ask: async () => answers[index++] ?? "",
    write: (text) => output.push(text),
  });
  return output.join("");
}

describe("first-run transcript offer", () => {
  it("previews a ChatGPT export with sourced people, projects and decisions without changing it", async () => {
    const dir = await home();
    const file = path.join(dir, "conversations.json");
    const bytes = JSON.stringify([{
      id: "chat-1",
      title: "Planning",
      mapping: { node: { message: { author: { role: "user" }, content: { parts: ["Person: Ada. Project: Atlas. Decision: ship preview first."] } } } },
    }]);
    await fs.writeFile(file, bytes);
    const output = await run(dir, ["1", file]);
    expect(output).toContain("People (explicit mentions): Ada");
    expect(output).toContain("Projects (explicit mentions): Atlas");
    expect(output).toContain("Decisions (explicit mentions): ship preview first");
    expect(output).toContain(`source: ${file}`);
    expect(output).toContain("Nothing was stored yet");
    expect(await fs.readFile(file, "utf8")).toBe(bytes);
  });

  it("previews discovered local assistant history after file selection", async () => {
    const dir = await home();
    const folder = path.join(dir, ".claude", "projects", "sample");
    await fs.mkdir(folder, { recursive: true });
    const file = path.join(folder, "session.jsonl");
    await fs.writeFile(file, JSON.stringify({ type: "user", message: { role: "user", content: "Project: Atlas" } }));
    const output = await run(dir, ["2", "1"]);
    expect(output).toContain("claude-code:");
    expect(output).toContain("Projects (explicit mentions): Atlas");
    expect(output).toContain("Nothing was stored yet");
  });

  it("reports an empty source and a declined offer without storing", async () => {
    const dir = await home();
    const file = path.join(dir, "conversations.json");
    await fs.writeFile(file, "[]");
    expect(await run(dir, ["1", file])).toContain("Conversations previewed: 0");
    expect(await run(dir, [""])).toContain("Nothing was stored yet");
  });

  it("skips a huge file before parsing it", async () => {
    const dir = await home();
    const file = path.join(dir, "conversations.json");
    const handle = await fs.open(file, "w");
    await handle.truncate(8 * 1024 * 1024 + 1);
    await handle.close();
    const output = await run(dir, ["1", file]);
    expect(output).toContain("exceeds 8 MiB");
    expect(output).toContain("Nothing was stored yet");
  });

  it("strips hostile control characters and truncates long names", async () => {
    const dir = await home();
    const file = path.join(dir, "conversations.json");
    await fs.writeFile(file, JSON.stringify([{
      mapping: { node: { message: { author: { role: "user" }, content: { parts: [`Person: \u001b[31m${"A".repeat(150)}`] } } } },
    }]));
    const output = await run(dir, ["1", file]);
    expect(output).toContain("People (explicit mentions):");
    expect(output).not.toContain("\u001b");
    expect(safePreviewText("A".repeat(150)).length).toBeLessThan(150);
  });
});
