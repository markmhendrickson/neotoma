import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  runFirstRunTranscriptOffer,
  snapshotMatchesTranscriptCandidate,
  shouldOfferTranscriptPreview,
  terminalSafeValue,
  transcriptStoreBody,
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
        return { entityIds: [], sourceId: "" };
      },
      readBack: async () => true,
      readSource: async () => true,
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
    const sources: string[] = [];
    const readIds: string[] = [];
    const output: string[] = [];
    await runFirstRunTranscriptOffer({
      ask: async () => answers.shift() ?? "",
      write: (text) => output.push(text),
      store: async (entities, excerptText) => {
        stored.push(entities);
        sources.push(excerptText);
        return { entityIds: ["ent_project"], sourceId: "src_excerpts" };
      },
      readBack: async (id) => {
        readIds.push(id);
        return true;
      },
      readSource: async (id, excerptText) => id === "src_excerpts" && excerptText === sources[0],
      homeDir: path.dirname(file),
    });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toHaveLength(1);
    expect(stored[0]![0]).toMatchObject({
      entity_type: "project",
      name: "Atlas",
      data_origin: { kind: "file", locator: file, part: "conversation=sample;message=0;line=1" },
    });
    expect(stored[0]![0]).not.toHaveProperty("status");
    expect(stored[0]![0]).not.toHaveProperty("import_source_file");
    expect(sources).toEqual(["Project: Atlas"]);
    expect(readIds).toEqual(["ent_project"]);
    expect(output.join(" ")).toContain("Stored 1 record(s) with supporting excerpts");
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
        return { entityIds: ["ent_conversation"], sourceId: "src_excerpts" };
      },
      readBack: async () => true,
      readSource: async () => true,
      homeDir: dir,
    });
    expect(stored[0]![0]).toMatchObject({
      entity_type: "conversation",
      title: "A useful planning chat",
      data_origin: { kind: "file", locator: file, part: "conversation=ordinary" },
    });
  });

  it("keeps two decisions in one message distinct and stores only selected lines", async () => {
    const file = await syntheticExport();
    const dir = path.dirname(file);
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
                  parts: ["Decision: Use local storage\nDecision: Keep backups\nProject: Atlas"],
                },
              },
            },
          },
        },
      ])
    );
    const answers = ["c", file, "1,2"];
    let excerptText = "";
    let entities: Record<string, unknown>[] = [];
    await runFirstRunTranscriptOffer({
      ask: async () => answers.shift() ?? "",
      write: () => undefined,
      store: async (records, excerpt) => {
        entities = records;
        excerptText = excerpt;
        return { entityIds: ["ent_a", "ent_b"], sourceId: "src_excerpts" };
      },
      readBack: async () => true,
      readSource: async (_, excerpt) => excerpt === excerptText,
      homeDir: dir,
    });
    expect(entities.map((entity) => entity.title)).toEqual([
      "Decision: sample:0:0",
      "Decision: sample:0:1",
    ]);
    expect(entities.map((entity) => (entity.data_origin as { part: string }).part)).toEqual([
      "conversation=sample;message=0;line=0",
      "conversation=sample;message=0;line=1",
    ]);
    expect(excerptText).toBe("Decision: Use local storage\nDecision: Keep backups");
    const body = transcriptStoreBody(entities, excerptText, "preview-key");
    expect(Buffer.from(body.file_content as string, "base64").toString("utf8")).toBe(
      "Decision: Use local storage\nDecision: Keep backups"
    );
    expect(body.interpretation).toEqual({ source_ref: "unstructured" });
  });

  it("removes controls from preview and success values", async () => {
    const file = await syntheticExport();
    const dir = path.dirname(file);
    const taintedFile = path.join(dir, "conversations-\u001b[31m\u2028\u2029\u202e.json");
    await fs.rename(file, taintedFile);
    await fs.writeFile(
      taintedFile,
      JSON.stringify([
        {
          id: "sample",
          title: "Plan\u001b[31m\u2028\u2029\u202e",
          mapping: {
            a: {
              message: {
                create_time: 1,
                author: { role: "user" },
                content: { parts: ["Decision: Keep\u001b[2J\u2028\u2029\u202e safe"] },
              },
            },
          },
        },
      ])
    );
    const answers = ["c", taintedFile, "1"];
    const output: string[] = [];
    await runFirstRunTranscriptOffer({
      ask: async () => answers.shift() ?? "",
      write: (text) => output.push(text),
      store: async () => ({ entityIds: ["ent_safe"], sourceId: "src_safe" }),
      readBack: async () => true,
      readSource: async () => true,
      homeDir: dir,
    });
    expect(output.join("")).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g);
    expect(output.join("")).not.toMatch(/[\p{Zl}\p{Zp}\p{Cf}]/gu);
    expect(output.join("")).toContain("source: conversations-");
  });

  it("removes controls from file-derived error messages", () => {
    expect(terminalSafeValue("bad\u001b[31m\rname")).toBe("bad [31m name");
    expect(terminalSafeValue("bad\u2028middle\u2029end\u202e hidden")).toBe(
      "bad middle end  hidden"
    );
  });

  it.each(["99", "0", "abc"])("rejects invalid selection %s without storing", async (selection) => {
    const file = await syntheticExport();
    const answers = ["c", file, selection];
    const output: string[] = [];
    const stored: unknown[] = [];
    await runFirstRunTranscriptOffer({
      ask: async () => answers.shift() ?? "",
      write: (text) => output.push(text),
      store: async (entities) => {
        stored.push(...entities);
        return { entityIds: ["ent_one"], sourceId: "src_one" };
      },
      readBack: async () => true,
      readSource: async () => true,
      homeDir: path.dirname(file),
    });
    expect(stored).toEqual([]);
    expect(output.join("")).toContain("Invalid selection. Nothing stored.");
  });

  it("deduplicates repeated selections before storing", async () => {
    const file = await syntheticExport();
    const answers = ["c", file, "1,1"];
    const stored: Record<string, unknown>[][] = [];
    await runFirstRunTranscriptOffer({
      ask: async () => answers.shift() ?? "",
      write: () => undefined,
      store: async (entities) => {
        stored.push(entities);
        return { entityIds: ["ent_one"], sourceId: "src_one" };
      },
      readBack: async () => true,
      readSource: async () => true,
      homeDir: path.dirname(file),
    });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toHaveLength(1);
  });

  const failureCases: Array<[string, string[], string, boolean, boolean, string]> = [
    [
      "missing entity id",
      ["ent_one"],
      "src_one",
      true,
      true,
      "Store did not confirm every approved record",
    ],
    [
      "missing source id",
      ["ent_one", "ent_two"],
      "",
      true,
      true,
      "Store did not confirm every approved record",
    ],
    [
      "source read-back failure",
      ["ent_one", "ent_two"],
      "src_one",
      false,
      true,
      "Stored supporting excerpts could not be verified",
    ],
    [
      "record read-back failure",
      ["ent_one", "ent_two"],
      "src_one",
      true,
      false,
      "Stored record ent_one could not be verified",
    ],
  ];
  it.each(failureCases)(
    "rejects %s without claiming storage",
    async (_case, entityIds, sourceId, sourceMatches, recordMatches, message) => {
      const file = await syntheticExport();
      const answers = ["c", file, "1,2"];
      const output: string[] = [];
      await expect(
        runFirstRunTranscriptOffer({
          ask: async () => answers.shift() ?? "",
          write: (text) => output.push(text),
          store: async () => ({ entityIds, sourceId }),
          readBack: async () => recordMatches,
          readSource: async () => sourceMatches,
          homeDir: path.dirname(file),
        })
      ).rejects.toThrow(message);
      expect(output.join("")).not.toMatch(/Stored \d+ record\(s\)/);
    }
  );

  it("keeps verification error text on one display line", async () => {
    const file = await syntheticExport();
    const answers = ["c", file, "1"];
    await expect(
      runFirstRunTranscriptOffer({
        ask: async () => answers.shift() ?? "",
        write: () => undefined,
        store: async () => ({
          entityIds: ["ent\u2028line\u2029paragraph\u202edirection"],
          sourceId: "src_one",
        }),
        readBack: async () => false,
        readSource: async () => true,
        homeDir: path.dirname(file),
      })
    ).rejects.toThrow("Stored record ent line paragraph direction could not be verified");
  });

  it.each([
    ["person", "name"],
    ["project", "name"],
    ["decision", "content"],
    ["conversation", "title"],
  ] as const)("matches %s by its %s snapshot field", (label, field) => {
    const record = { label, value: "Atlas" } as Parameters<
      typeof snapshotMatchesTranscriptCandidate
    >[1];
    expect(snapshotMatchesTranscriptCandidate({ [field]: "atlas" }, record)).toBe(true);
    expect(snapshotMatchesTranscriptCandidate({ [field]: "Different" }, record)).toBe(false);
    expect(snapshotMatchesTranscriptCandidate({}, record)).toBe(false);
    expect(snapshotMatchesTranscriptCandidate({ [field]: 42 }, record)).toBe(false);
  });

  it("does not offer a prompt for --yes, non-TTY, JSON, or failed setup", () => {
    const base = { stdinTty: true, stdoutTty: true, succeeded: true };
    expect(shouldOfferTranscriptPreview(base)).toBe(true);
    expect(shouldOfferTranscriptPreview({ ...base, yes: true })).toBe(false);
    expect(shouldOfferTranscriptPreview({ ...base, dryRun: true })).toBe(false);
    expect(shouldOfferTranscriptPreview({ ...base, stdinTty: false })).toBe(false);
    expect(shouldOfferTranscriptPreview({ ...base, stdoutTty: false })).toBe(false);
    expect(shouldOfferTranscriptPreview({ ...base, json: true })).toBe(false);
    expect(shouldOfferTranscriptPreview({ ...base, succeeded: false })).toBe(false);
  });
});
