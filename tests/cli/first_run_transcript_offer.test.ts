import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  runFirstRunTranscriptOffer,
  shouldOfferTranscriptPreview,
} from "../../src/cli/first_run_transcript_offer.js";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function syntheticExport(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "neotoma-first-run-"));
  tempDirs.push(dir);
  const file = path.join(dir, "conversations.json");
  await fs.writeFile(
    file,
    JSON.stringify([
      {
        id: "sample",
        title: "Planning",
        mapping: {
          a: {
            message: {
              create_time: 1,
              author: { role: "user" },
              content: {
                parts: ["Person: Ada Example\nProject: Atlas\nDecision: Use local storage"],
              },
            },
          },
          b: {
            message: {
              create_time: 2,
              author: { role: "assistant" },
              content: { parts: ["Person: Invented Assistant Claim"] },
            },
          },
        },
      },
    ])
  );
  return file;
}

describe("first run transcript offer", () => {
  it("previews a synthetic export without storing", async () => {
    const file = await syntheticExport();
    const answers = ["c", file, ""];
    const output: string[] = [];
    const stored: unknown[] = [];
    await runFirstRunTranscriptOffer({
      ask: async () => answers.shift() ?? "",
      write: (text) => output.push(text),
      store: async (entities) => {
        stored.push(...entities);
        return [];
      },
      readBack: async () => true,
      homeDir: path.dirname(file),
    });
    expect(stored).toEqual([]);
    expect(output.join(" ")).toContain("person: Ada Example");
    expect(output.join(" ")).toContain("project: Atlas");
    expect(output.join(" ")).toContain("decision: Use local storage");
    expect(output.join(" ")).not.toContain("Invented Assistant Claim");
  });

  it("stores only chosen records with source and verifies read back", async () => {
    const file = await syntheticExport();
    const answers = ["c", file, "2"];
    const stored: Record<string, unknown>[][] = [];
    const readIds: string[] = [];
    const output: string[] = [];
    await runFirstRunTranscriptOffer({
      ask: async () => answers.shift() ?? "",
      write: (text) => output.push(text),
      store: async (entities) => {
        stored.push(entities);
        return ["ent_project"];
      },
      readBack: async (id) => {
        readIds.push(id);
        return true;
      },
      homeDir: path.dirname(file),
    });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toHaveLength(1);
    expect(stored[0]![0]).toMatchObject({
      entity_type: "project",
      name: "Atlas",
      data_origin: { kind: "file", locator: file, part: "conversation=sample;message=0" },
    });
    expect(readIds).toEqual(["ent_project"]);
    expect(output.join(" ")).toContain("Stored 1 record");
  });

  it("offers a conversation title when the sample has no explicit labels", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "neotoma-first-run-"));
    tempDirs.push(dir);
    const file = path.join(dir, "conversations.json");
    await fs.writeFile(
      file,
      JSON.stringify([
        {
          id: "ordinary",
          title: "A useful planning chat",
          mapping: {
            a: {
              message: {
                create_time: 1,
                author: { role: "user" },
                content: { parts: ["Let's plan the next release"] },
              },
            },
          },
        },
      ])
    );
    const answers = ["c", file, "1"];
    const stored: Record<string, unknown>[][] = [];
    await runFirstRunTranscriptOffer({
      ask: async () => answers.shift() ?? "",
      write: () => undefined,
      store: async (entities) => {
        stored.push(entities);
        return ["ent_conversation"];
      },
      readBack: async () => true,
      homeDir: dir,
    });
    expect(stored[0]![0]).toMatchObject({
      entity_type: "conversation",
      title: "A useful planning chat",
      data_origin: { kind: "file", locator: file, part: "conversation=ordinary" },
    });
  });

  it("does not offer a prompt for --yes, non-TTY, JSON, or failed setup", () => {
    const base = { stdinTty: true, stdoutTty: true, succeeded: true };
    expect(shouldOfferTranscriptPreview(base)).toBe(true);
    expect(shouldOfferTranscriptPreview({ ...base, yes: true })).toBe(false);
    expect(shouldOfferTranscriptPreview({ ...base, stdinTty: false })).toBe(false);
    expect(shouldOfferTranscriptPreview({ ...base, stdoutTty: false })).toBe(false);
    expect(shouldOfferTranscriptPreview({ ...base, json: true })).toBe(false);
    expect(shouldOfferTranscriptPreview({ ...base, succeeded: false })).toBe(false);
  });
});
