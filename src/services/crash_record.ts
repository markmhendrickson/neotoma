import { appendFileSync, chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";

type CrashKind = "unhandled_rejection" | "uncaught_exception" | "exit";

const MAX_FILE_BYTES = 256 * 1024;
const KEEP_LINES = 100;

/** Best-effort, local-only evidence for a JavaScript process exit. Never throws. */
export function appendCrashRecord(
  kind: CrashKind,
  exitCode: number,
  error?: unknown,
  serverVersion?: string
): void {
  try {
    const candidate =
      error && typeof error === "object" ? (error as Record<string, unknown>) : null;
    const stack = typeof candidate?.stack === "string" ? candidate.stack : "";
    const message = typeof candidate?.message === "string" ? candidate.message : "";
    const rawName = typeof candidate?.name === "string" ? candidate.name : "Error";
    // Strip the entire header, including any embedded newlines in the message.
    // A changed or custom stack fails closed rather than persisting unknown text.
    const header = `${rawName}${message ? `: ${message}` : ""}`;
    const frames = stack.startsWith(header)
      ? stack
          .slice(header.length)
          .split("\n")
          .filter((line) => /^\s*at\s+/.test(line))
          .slice(0, 60)
          .map((line) => line.slice(0, 200))
      : [];
    const name =
      typeof candidate?.name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(candidate.name)
        ? candidate.name
        : null;
    const code =
      typeof candidate?.code === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(candidate.code)
        ? candidate.code
        : null;
    const file = join(config.dataDir, "crash_log.jsonl");
    const record = {
      timestamp: new Date().toISOString(),
      kind,
      exit_code: exitCode,
      error_class: name,
      error_code: code,
      frames,
      server_version: serverVersion ?? null,
      node_version: process.version,
      uptime_seconds: process.uptime(),
    };
    try {
      if (statSync(file).size > MAX_FILE_BYTES) {
        const tail = readFileSync(file, "utf8").trimEnd().split("\n").slice(-KEEP_LINES).join("\n");
        writeFileSync(file, tail ? `${tail}\n` : "", { mode: 0o600 });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    try {
      chmodSync(file, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch {
    // A diagnostic must never alter process-exit behavior.
  }
}
