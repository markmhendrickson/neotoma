import path from "node:path";
import { createHash } from "node:crypto";
import { parseTranscript, type ParsedConversation } from "./transcript_parser.js";
import { discoverHarnessTranscripts } from "./discovery.js";

export interface TranscriptCandidate {
  label: "person" | "project" | "decision" | "conversation";
  value: string;
  source: string;
  entity: Record<string, unknown>;
}

export function extractTranscriptCandidates(
  conversations: ParsedConversation[],
  filePath: string
): TranscriptCandidate[] {
  const candidates: TranscriptCandidate[] = [];
  for (const conversation of conversations) {
    for (const [messageIndex, message] of conversation.messages.entries()) {
      // Only explicit user statements become records. Assistant output can be mistaken.
      if (message.role !== "user") continue;
      for (const line of message.content.split(/\r?\n/)) {
        const match = /^\s*(Person|Project|Decision):\s*(.+?)\s*$/i.exec(line);
        if (!match) continue;
        const label = match[1]!.toLowerCase() as TranscriptCandidate["label"];
        const value = match[2]!.trim();
        if (!value || value.length > 300) continue;
        const part = `conversation=${conversation.id};message=${messageIndex}`;
        const origin = { kind: "file", locator: filePath, part };
        const entity =
          label === "person"
            ? {
                entity_type: "person",
                schema_version: "1.0",
                name: value,
                import_source_file: filePath,
              }
            : label === "project"
              ? {
                  entity_type: "project",
                  schema_version: "1.0",
                  name: value,
                  status: "unspecified",
                  import_source_file: filePath,
                }
              : {
                  entity_type: "note",
                  schema_version: "1.0",
                  title: `Decision: ${conversation.id}:${messageIndex}`,
                  content: value,
                  source: conversation.source,
                  import_source_file: filePath,
                };
        candidates.push({
          label,
          value,
          source: `${path.basename(filePath)} / ${conversation.title} / message ${messageIndex + 1}`,
          entity: { ...entity, data_origin: origin },
        });
      }
    }
  }
  return candidates;
}

export function shouldOfferTranscriptPreview(options: {
  stdinTty: boolean;
  stdoutTty: boolean;
  yes?: boolean;
  dryRun?: boolean;
  json?: boolean;
  succeeded?: boolean;
}): boolean {
  return Boolean(
    options.stdinTty &&
      options.stdoutTty &&
      !options.yes &&
      !options.dryRun &&
      !options.json &&
      options.succeeded
  );
}

export interface FirstRunOfferOptions {
  ask: (question: string) => Promise<string>;
  write: (text: string) => void;
  store: (entities: Record<string, unknown>[], idempotencyKey: string) => Promise<string[]>;
  readBack: (entityId: string, record: TranscriptCandidate) => Promise<boolean>;
  homeDir: string;
}

/** An optional, bounded preview; no API call occurs before record selection. */
export async function runFirstRunTranscriptOffer(options: FirstRunOfferOptions): Promise<void> {
  const choice = (
    await options.ask("Preview a ChatGPT export or local assistant history? [c/l/Enter=skip]: ")
  )
    .trim()
    .toLowerCase();
  if (choice !== "c" && choice !== "l") return;

  let filePath: string;
  if (choice === "c") {
    filePath = (await options.ask("Path to conversations.json [Enter=skip]: ")).trim();
    if (!filePath) return;
  } else {
    const summaries = await discoverHarnessTranscripts(options.homeDir);
    const files = summaries.flatMap((summary) => summary.paths).sort();
    if (files.length === 0) {
      options.write(
        "No local assistant history found. You can later run neotoma discover --harness-transcripts.\n"
      );
      return;
    }
    options.write(`Local assistant history: ${files.length} file(s) found.\n`);
    for (const [index, file] of files.slice(0, 10).entries()) {
      options.write(`${index + 1}. ${file}\n`);
    }
    const selected = Number((await options.ask("File number to preview [Enter=skip]: ")).trim());
    if (!Number.isInteger(selected) || selected < 1 || selected > Math.min(files.length, 10)) {
      return;
    }
    filePath = files[selected - 1]!;
  }

  const preview = await parseTranscript({ filePath, limit: 3 });
  const extracted = extractTranscriptCandidates(preview.conversations, preview.filePath);
  const candidates = (
    extracted.length > 0
      ? extracted
      : preview.conversations.map((conversation) => ({
          label: "conversation" as const,
          value: conversation.title,
          source: `${path.basename(preview.filePath)} / ${conversation.title}`,
          entity: {
            entity_type: "conversation",
            conversation_id: conversation.id,
            title: conversation.title,
            source_platform: conversation.source,
            reported_message_count: conversation.messages.length,
            data_origin: {
              kind: "file",
              locator: preview.filePath,
              part: `conversation=${conversation.id}`,
            },
          },
        }))
  ).slice(0, 12);
  options.write(
    `Preview: ${preview.conversations.length} conversation(s) from ${path.basename(preview.filePath)}. Nothing stored.\n`
  );
  if (candidates.length === 0) {
    options.write("No conversation records found in this sample. Nothing stored.\n");
    return;
  }
  for (const [index, candidate] of candidates.entries()) {
    options.write(
      `${index + 1}. ${candidate.label}: ${candidate.value} (source: ${candidate.source})\n`
    );
  }
  const selection = (
    await options.ask("Store which records? [numbers separated by commas, all, Enter=skip]: ")
  ).trim();
  if (!selection) return;
  const indexes =
    selection.toLowerCase() === "all"
      ? candidates.map((_, index) => index)
      : [...new Set(selection.split(",").map((part) => Number(part.trim()) - 1))];
  if (
    indexes.length === 0 ||
    indexes.some((index) => !Number.isInteger(index) || index < 0 || index >= candidates.length)
  ) {
    options.write("Invalid selection. Nothing stored.\n");
    return;
  }
  const approved = indexes.map((index) => candidates[index]!);
  const digest = createHash("sha256")
    .update(
      JSON.stringify({ file: preview.contentHash, records: approved.map((record) => record.entity) })
    )
    .digest("hex");
  const entityIds = await options.store(
    approved.map((record) => record.entity),
    `first-run-preview-${digest}`
  );
  if (entityIds.length !== approved.length) {
    throw new Error("Store did not confirm every approved record");
  }
  for (const [index, entityId] of entityIds.entries()) {
    if (!(await options.readBack(entityId, approved[index]!))) {
      throw new Error(`Stored record ${entityId} could not be verified`);
    }
  }
  options.write(
    `Stored ${entityIds.length} record(s): ${approved.map((record) => `${record.label} ${record.value}`).join("; ")}.\n`
  );
  options.write(
    'In a new chat, ask your assistant: "What decisions and projects have I imported into Neotoma?"\n'
  );
}
