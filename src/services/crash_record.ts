import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  openSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";

type CrashKind = "unhandled_rejection" | "uncaught_exception" | "exit";

/** The file stops growing here; remove it to start recording again. */
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FRAMES = 60;
/** One stack frame reduced to `<file>:<line>:<column>`; nothing else survives. */
const FRAME_LOCATION =
  /^(?:node:[A-Za-z0-9_./-]{1,120}|[A-Za-z0-9_@.+~/\\:-]{1,300}\.(?:[cm]?[jt]s|node)):\d{1,7}:\d{1,7}$/;

/** Set once an error record was written, so the exit record that follows it is skipped. */
let errorRecorded = false;

/**
 * Reduce one `at ...` stack line to its file location. The function name part is
 * dropped on purpose: names can be built from data at run time, while a source
 * location cannot. A line that does not reduce to a plain location is dropped.
 */
function frameLocation(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("at ")) return null;
  const parenthesised = trimmed.match(/\(([^()]*)\)$/);
  const location = (parenthesised ? parenthesised[1] : trimmed.slice(3)).trim();
  return FRAME_LOCATION.test(location) ? location : null;
}

/**
 * O_NOFOLLOW refuses a symbolic link at the final path component and O_NONBLOCK
 * keeps the open from waiting on a named pipe: either way the open fails or
 * returns at once instead of writing through a link or hanging. Where the
 * platform has no O_NOFOLLOW (Windows) the final path cannot be opened safely,
 * so no record is written.
 */
function openAppend(file: string): number {
  const noFollow = fsConstants.O_NOFOLLOW;
  if (typeof noFollow !== "number" || noFollow === 0) {
    throw new Error("crash record needs O_NOFOLLOW; not written on this platform");
  }
  const fd = openSync(
    file,
    fsConstants.O_WRONLY |
      fsConstants.O_APPEND |
      fsConstants.O_CREAT |
      noFollow |
      (fsConstants.O_NONBLOCK ?? 0),
    0o600
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("crash record is not a plain file");
    if (stat.size >= MAX_FILE_BYTES) throw new Error("crash record is full");
    fchmodSync(fd, 0o600);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * Best-effort, local-only evidence for a JavaScript process exit. Never throws.
 *
 * The record holds the error class, a plain error code, source locations
 * (`file:line:column`) from the stack, and version and uptime numbers. It never
 * holds the error message, function names, environment values or record data.
 * An error record is the last line a process writes: the generic exit record
 * that would follow it is skipped. The file is never read back and never
 * rewritten: it stops growing at 256 KiB.
 */
export function appendCrashRecord(
  kind: CrashKind,
  exitCode: number,
  error?: unknown,
  serverVersion?: string
): void {
  try {
    if (kind === "exit" && errorRecorded) return;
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
          .map(frameLocation)
          .filter((location): location is string => location !== null)
          .slice(0, MAX_FRAMES)
      : [];
    const name =
      typeof candidate?.name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(candidate.name)
        ? candidate.name
        : null;
    const code =
      typeof candidate?.code === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(candidate.code)
        ? candidate.code
        : null;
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
    const fd = openAppend(join(config.dataDir, "crash_log.jsonl"));
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`);
    } finally {
      closeSync(fd);
    }
    if (kind !== "exit") errorRecorded = true;
  } catch {
    // A diagnostic must never alter process-exit behavior.
  }
}
