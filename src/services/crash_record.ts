import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  openSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";

type CrashKind = "unhandled_rejection" | "uncaught_exception" | "exit";

/** The file stops growing here; remove it to start recording again. */
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FRAMES = 60;
/** One stack frame reduced to `<file>:<line>:<column>`; nothing else survives. */
const FRAME_LOCATION =
  /^(?:node:[A-Za-z0-9_./-]{1,120}|[A-Za-z0-9_@.+~/\\:-]{1,300}\.(?:[cm]?[jt]s|node)):\d{1,7}:\d{1,7}$/;
/** Only files under the server's own install directory, or Node's internals, count as locations. */
const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** Error codes Node and the server assign themselves: `ENOENT`, `ERR_INVALID_ARG_TYPE`. */
const ERROR_CODE = /^(?:E[A-Z0-9]{1,30}|ERR_[A-Z0-9_]{1,60})$/;
const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** Built-in error types a record may name. Anything else is reported as its nearest built-in ancestor. */
const BUILT_IN_ERRORS: ReadonlyArray<readonly [string, Function]> = [
  ["TypeError", TypeError],
  ["RangeError", RangeError],
  ["SyntaxError", SyntaxError],
  ["ReferenceError", ReferenceError],
  ["EvalError", EvalError],
  ["URIError", URIError],
  ["AggregateError", AggregateError],
  ["Error", Error],
];

/** The built-in error type this error descends from; never read from a name the code can assign. */
function builtInErrorClass(error: Error): string {
  for (const [label, ctor] of BUILT_IN_ERRORS) {
    if (error instanceof ctor) return label;
  }
  return "Error";
}

/** Split a stack into the creation-time class name and the text after the message. */
function stackParts(stack: string, message: string): { className: string; rest: string } | null {
  if (message) {
    const lead = stack.indexOf(`: ${message}`);
    if (lead < 0) return null;
    const className = stack.slice(0, lead);
    if (!ERROR_CLASS.test(className)) return null;
    return { className, rest: stack.slice(lead + 2 + message.length) };
  }
  const newline = stack.indexOf("\n");
  const className = newline < 0 ? stack : stack.slice(0, newline);
  if (!ERROR_CLASS.test(className)) return null;
  return { className, rest: newline < 0 ? "" : stack.slice(newline) };
}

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
  if (!FRAME_LOCATION.test(location)) return null;
  if (location.startsWith("node:")) return location;
  const file = location.replace(/^file:\/\//, "").replace(/:\d+:\d+$/, "");
  return file.startsWith(`${APP_ROOT}${sep}`) ? location : null;
}

/**
 * O_NOFOLLOW refuses a symbolic link at the final path component and O_NONBLOCK
 * keeps the open from waiting on a named pipe: either way the open fails or
 * returns at once instead of writing through a link or hanging. Where the
 * platform has no O_NOFOLLOW (Windows) the final path cannot be opened safely,
 * so no record is written.
 */
function openAppend(file: string, incomingBytes: number): { fd: number; size: number } {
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
    if (stat.size + incomingBytes > MAX_FILE_BYTES) throw new Error("crash record is full");
    fchmodSync(fd, 0o600);
    return { fd, size: stat.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Write every byte, continuing after a short write. */
function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error("crash record write made no progress");
    offset += written;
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
    // Only a real Error counts. A rejection reason can be any value, including
    // an object that carries request or record data under `name`, `code` or
    // `stack`, so nothing is taken from one.
    const candidate = error instanceof Error ? (error as unknown as Record<string, unknown>) : null;
    const stack = typeof candidate?.stack === "string" ? candidate.stack : "";
    const message = typeof candidate?.message === "string" ? candidate.message : "";
    // The engine writes `<class>: <message>` at the head of the stack. Everything
    // up to the end of the message is dropped, embedded newlines included; a stack
    // that does not have this shape fails closed rather than persisting unknown text.
    const parts = stackParts(stack, message);
    const frames = parts
      ? parts.rest
          .split("\n")
          .map(frameLocation)
          .filter((location): location is string => location !== null)
          .slice(0, MAX_FRAMES)
      : [];
    // The class comes from the prototype chain, not from `name`, which any code can assign.
    const name = error instanceof Error ? builtInErrorClass(error) : null;
    const code =
      typeof candidate?.code === "string" && ERROR_CODE.test(candidate.code)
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
    const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
    const { fd, size } = openAppend(join(config.dataDir, "crash_log.jsonl"), bytes.length);
    try {
      writeAll(fd, bytes);
    } catch (writeError) {
      // Never leave half a line for the next process to append after.
      try {
        ftruncateSync(fd, size);
      } catch {
        // Best effort: the diagnostic must not change exit behaviour.
      }
      throw writeError;
    } finally {
      closeSync(fd);
    }
    if (kind !== "exit") errorRecorded = true;
  } catch {
    // A diagnostic must never alter process-exit behavior.
  }
}
