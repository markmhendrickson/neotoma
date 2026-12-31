import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  openSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { constants as osConstants } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";

type CrashKind = "unhandled_rejection" | "uncaught_exception" | "exit";

/** The file stops growing here; move it aside to start recording again. */
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FRAMES = 60;
/** A stack frame location: `<file>:<line>:<column>`, file spelled with plain path characters (spaces allowed). */
const APP_LOCATION =
  /^((?:file:\/\/)?[A-Za-z0-9_@.+~/\\: -]{1,300}\.(?:[cm]?[jt]s)):(\d{1,6}):(\d{1,6})$/;
/** Only files whose real location is inside the server's own install directory count as locations. */
const APP_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."));
/**
 * Error codes the operating system defines (`ENOENT`, `EACCES`, ...), plus two name-lookup
 * codes Node adds. Any other code, however it is spelled, is application-assigned and not kept.
 */
const SYSTEM_ERROR_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(osConstants.errno),
  "ENOTFOUND",
  "EAI_AGAIN",
]);
const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** Built-in error types a record may name. Anything else is reported as its nearest built-in ancestor. */
const BUILT_IN_ERRORS: ReadonlyArray<readonly [string, abstract new (...args: never[]) => Error]> =
  [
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

/**
 * Exit code of the last error record this process wrote. The exit record that follows with
 * the same code is marked `after_error`, so a reader can tell the process really ended
 * because of that error; an exit record without the mark has no error record behind it.
 */
let lastErrorExitCode: number | null = null;
/** Random per-process identifier: every line of one process carries it, so lines can be matched even when processes interleave or a pid is reused. */
const RUN_ID = randomUUID();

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
  const match = APP_LOCATION.exec(location);
  if (!match) return null;
  // The stack is text any code can assign, so a location counts only when it names
  // a file that really exists inside the install directory, spelled without any
  // `..` or repeated separators. Text cannot be hidden in the name of a real file.
  const file = match[1].replace(/^file:\/\//, "");
  if (resolve(file) !== file) return null;
  // Follow every link first: only the file's real location counts, so a link inside the
  // install directory cannot bring in a file from outside it (or from node_modules).
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    return null;
  }
  if (!real.startsWith(`${APP_ROOT}${sep}`)) return null;
  const relative = real.slice(APP_ROOT.length + 1);
  // The dependency exclusion looks at the path as written and at the real path: a link
  // spelled under node_modules must not bring a dependency file in, in either direction.
  const written = file.startsWith(`${APP_ROOT}${sep}`) ? file.slice(APP_ROOT.length + 1) : relative;
  if (relative.split(sep).includes("node_modules") || written.split(sep).includes("node_modules")) {
    return null;
  }
  return `${relative}:${match[2]}:${match[3]}`;
}

/**
 * O_NOFOLLOW refuses a symbolic link at the final path component and O_NONBLOCK
 * keeps the open from waiting on a named pipe: either way the open fails or
 * returns at once instead of writing through a link or hanging. Where the
 * platform has no O_NOFOLLOW (Windows) the final path cannot be opened safely,
 * so no record is written.
 */
function openAppend(file: string, incomingBytes: number): number {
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
 * (`file:line:column`, relative to the install directory) from the stack, and version and uptime numbers. It never
 * holds the error message, function names, environment values or record data.
 * An error record is followed by the process's exit record (`after_error: true`) when the
 * process really ends with the same exit code. The file is never read back and never
 * rewritten: it stops growing at about 256 KiB (processes that crash at the same moment can each add one record past it).
 */
export function appendCrashRecord(
  kind: CrashKind,
  exitCode: number,
  error?: unknown,
  serverVersion?: string
): void {
  try {
    // Only a real Error counts. A rejection reason can be any value, including
    // an object that carries request or record data under `name`, `code` or
    // `stack`, so nothing is taken from one.
    const candidate = error instanceof Error ? (error as unknown as Record<string, unknown>) : null;
    // Each field is read exactly once: a getter can answer differently the second time.
    const rawStack = candidate?.stack;
    const rawMessage = candidate?.message;
    const rawCode = candidate?.code;
    const stack = typeof rawStack === "string" ? rawStack : "";
    const message = typeof rawMessage === "string" ? rawMessage : "";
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
    const code = typeof rawCode === "string" && SYSTEM_ERROR_CODES.has(rawCode) ? rawCode : null;
    const record = {
      timestamp: new Date().toISOString(),
      kind,
      pid: process.pid,
      run_id: RUN_ID,
      exit_code: exitCode,
      after_error: kind === "exit" ? lastErrorExitCode === exitCode : null,
      error_class: name,
      error_code: code,
      frames,
      server_version: serverVersion ?? null,
      node_version: process.version,
      uptime_seconds: process.uptime(),
    };
    // One append of the whole record, led by a newline: a partial line left by an
    // interrupted process ends at that newline, so this record always starts its own
    // line. Readers skip any line that does not parse. Nothing is ever truncated, since
    // another process may have written after the size was read.
    const bytes = Buffer.from(`\n${JSON.stringify(record)}\n`);
    const fd = openAppend(join(config.dataDir, "crash_log.jsonl"), bytes.length);
    let complete = false;
    try {
      // One append attempt, never retried: a retry after a short write could land after
      // another process's record. An incomplete record is left for readers to skip.
      // Complete means the whole JSON object went out; a missing final newline is harmless,
      // since the next record starts with its own newline.
      complete = writeSync(fd, bytes) >= bytes.length - 1;
    } finally {
      closeSync(fd);
    }
    if (kind !== "exit" && complete) lastErrorExitCode = exitCode;
  } catch {
    // A diagnostic must never alter process-exit behavior.
  }
}
