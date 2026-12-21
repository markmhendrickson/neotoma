/** Read-only first-run transcript preview. No API client is used here. */
import { stat } from "node:fs/promises";
import path from "node:path";
import { discoverHarnessTranscripts } from "./discovery.js";
import { parseTranscript, type TranscriptParseResult } from "./transcript_parser.js";

const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;
const PREVIEW_LIMIT = 3;

export function safePreviewText(value: string, limit = 100): string {
  const clean = value
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

export function formatFirstRunPreview(result: TranscriptParseResult): string {
  const lines = [`Source: ${safePreviewText(result.filePath, 160)}`];
  const candidates: Record<"People" | "Projects" | "Decisions", Set<string>> = {
    People: new Set(),
    Projects: new Set(),
    Decisions: new Set(),
  };
  const patterns: Array<[keyof typeof candidates, RegExp]> = [
    ["People", /\b(?:Person|People):\s*([^\n.;]+)/gi],
    ["Projects", /\bProject:\s*([^\n.;]+)/gi],
    ["Decisions", /\bDecision:\s*([^\n.;]+)/gi],
  ];
  for (const conversation of result.conversations) {
    for (const message of conversation.messages) {
      for (const [kind, pattern] of patterns) {
        for (const match of message.content.matchAll(pattern)) {
          const value = safePreviewText(match[1] ?? "");
          if (value) candidates[kind].add(value);
        }
      }
    }
  }
  lines.push(`Conversations previewed: ${result.conversations.length}`);
  for (const kind of ["People", "Projects", "Decisions"] as const) {
    const values = [...candidates[kind]].slice(0, 5);
    lines.push(
      `${kind} (explicit mentions): ${values.length ? values.join("; ") : "none found"}`
    );
    for (const value of values) {
      lines.push(`  ${value} — source: ${safePreviewText(result.filePath, 160)}`);
    }
  }
  return lines.join("\n");
}

export async function offerFirstRunTranscriptPreview(options: {
  homeDir: string;
  ask: (question: string) => Promise<string>;
  write: (text: string) => void;
}): Promise<void> {
  const { ask, write, homeDir } = options;
  const finish = () =>
    write(
      "Nothing was stored yet. Run neotoma ingest-transcript <path> to inspect the full transcript and follow its store instructions.\n"
    );
  const choice = (
    await ask(
      "Preview your ChatGPT export or local assistant history? [1=ChatGPT path, 2=local history, Enter=decline]: "
    )
  ).trim();
  if (choice !== "1" && choice !== "2") {
    finish();
    return;
  }

  let selectedPath: string;
  if (choice === "1") {
    const entered = (await ask("Path to ChatGPT conversations.json (Enter=decline): ")).trim();
    if (!entered) {
      finish();
      return;
    }
    selectedPath = entered.startsWith("~/") ? path.join(homeDir, entered.slice(2)) : entered;
  } else {
    let files: Array<{ file: string; harness: string }>;
    try {
      const summaries = await discoverHarnessTranscripts(homeDir);
      files = summaries.flatMap((summary) =>
        summary.paths.map((file) => ({ file, harness: summary.harness }))
      );
    } catch {
      write("Preview unavailable: local assistant history could not be discovered.\n");
      finish();
      return;
    }
    if (files.length === 0) {
      write("No local assistant history found in the supported harness locations.\n");
      finish();
      return;
    }
    const choices = files.slice(0, 10);
    choices.forEach(({ file, harness }, index) =>
      write(`${index + 1}. ${harness}: ${safePreviewText(file, 160)}\n`)
    );
    const selected = Number((await ask("Choose a file number (Enter=decline): ")).trim());
    if (!Number.isInteger(selected) || selected < 1 || selected > choices.length) {
      finish();
      return;
    }
    selectedPath = choices[selected - 1]!.file;
  }

  try {
    const file = await stat(selectedPath);
    if (!file.isFile() || file.size > MAX_PREVIEW_BYTES) {
      write("Preview skipped: file is not a regular file or exceeds 8 MiB.\n");
      finish();
      return;
    }
    const result = await parseTranscript({ filePath: selectedPath, limit: PREVIEW_LIMIT });
    write(`${formatFirstRunPreview(result)}\n`);
  } catch {
    write("Preview unavailable: the selected transcript could not be read or parsed.\n");
  }
  finish();
}
