import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { config } from "../config.js";

type CrashKind = "unhandled_rejection" | "uncaught_exception" | "exit";

const MAX_FILE_BYTES = 256 * 1024;
const KEEP_LINES = 100;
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
 * O_NOFOLLOW refuses a symbolic link at the final path component: the open
 * fails instead of reading or writing through it. Where the platform has no
 * O_NOFOLLOW (Windows) the final path cannot be opened safely, so the record is
 * neither read, rotated nor written.
 */
function noFollowFlag(): number {
  const noFollow = fsConstants.O_NOFOLLOW;
  if (typeof noFollow !== "number" || noFollow === 0) {
    throw new Error("crash record needs O_NOFOLLOW; not written on this platform");
  }
  return noFollow;
}

function openAppend(file: string): number {
  const noFollow = noFollowFlag();
  const fd = openSync(
    file,
    fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | noFollow,
    0o600
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("crash record is not a plain file");
    fchmodSync(fd, 0o600);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Keep the newest lines, replacing the file by renaming a fresh one over it. */
function rotate(file: string): void {
  // The tail is read through one validated descriptor, never by pathname, so a
  // path swapped after the check cannot redirect the read.
  const readFd = openSync(file, fsConstants.O_RDONLY | noFollowFlag());
  let tail: string;
  try {
    const before = fstatSync(readFd);
    if (!before.isFile() || before.nlink !== 1 || before.size <= MAX_FILE_BYTES) return;
    tail = readFileSync(readFd, "utf8").trimEnd().split("\n").slice(-KEEP_LINES).join("\n");
  } finally {
    closeSync(readFd);
  }
  const temp = join(dirname(file), `.crash_log.${process.pid}.tmp`);
  try {
    unlinkSync(temp);
  } catch {
    // No stale temporary file from an earlier process with the same id.
  }
  try {
    const fd = openSync(
      temp,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600
    );
    try {
      writeSync(fd, tail ? `${tail}\n` : "");
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Nothing to clean up.
    }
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
 * that would follow it is skipped.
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
      rotate(file);
    } catch (rotateError) {
      if ((rotateError as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    const fd = openAppend(file);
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
