/**
 * Containment for the unhandled `WorkerDbAbortError` that crash-looped hosted
 * Neotoma on 2026-09-23 (#2483).
 *
 * The prior investigation on #2483 could not reproduce the leak synthetically
 * (five harness shapes, all survived) despite tracing every read path to the
 * `guardAbandonedRead` no-op catch in worker_file_database.ts. Since the
 * leaking path is unknown, `handleAbandonedAbortRejection` in actions.ts
 * contains the SYMPTOM — an unhandled `WorkerDbAbortError` reaching the
 * process-level `unhandledRejection` listener — rather than the still-unknown
 * source. This file proves that containment rather than the leak itself:
 *
 *   1. An unhandled `WorkerDbAbortError` rejection does not kill the process,
 *      produces the structured diagnostic log line with the fields the
 *      containment PR exists to capture, and leaves the process able to serve
 *      a real, successful DB-backed read afterward — HEALTHY, not merely
 *      alive.
 *   2. An unhandled rejection of a DIFFERENT error type is untouched — it
 *      still exits non-zero, proving the handler's scope is exactly one
 *      error type and not a general safety net (which would itself be a
 *      regression: a corrupt migration or an OOM must still crash, per the
 *      `guardAbandonedRead` doc comment in worker_file_database.ts).
 *
 * Both cases run in a CHILD PROCESS for the same reason
 * `db_abort_client_disconnect_survival.test.ts` does: the crash is an
 * unhandled rejection escaping Node's default `--unhandled-rejections=throw`,
 * and vitest installs its own handler that would swallow it, making an
 * in-process assertion pass regardless of whether actions.ts's handler exists
 * at all.
 *
 * REGRESSION BINDING (the point QA's mutation testing of the first version of
 * this file found missing): the child does not reimplement the `process.on`
 * wiring and does not call `installAbandonedAbortContainment()` itself. It
 * runs the real compiled `dist/actions.js` AS THE ENTRYPOINT — the exact file
 * `node dist/actions.js` runs in production — with
 * `NEOTOMA_ACTIONS_SKIP_HTTP_SERVER_FOR_TEST=1` (a test-only escape hatch,
 * inert in production, that skips only the `startHTTPServer()` call so this
 * suite doesn't pay for a full migration/schema/HTTP boot) so the module's
 * own `isMainModule` autostart block runs for real and calls
 * `installAbandonedAbortContainment()` from its actual production call site.
 * Deleting that call site — while leaving `installAbandonedAbortContainment`
 * and `handleAbandonedAbortRejection` themselves untouched — removes the only
 * thing that registers the listener a real boot performs, so this suite goes
 * red. A version of this test that imported and called the installer (or
 * reimplemented its `process.on` body) directly would keep passing after that
 * exact deletion, which is the gap QA's mutation testing found in the first
 * version of this file. Verified by mutation; see the PR comment for the
 * verbatim RED/GREEN output.
 *
 * The follow-up module (`NEOTOMA_ACTIONS_TEST_FOLLOWUP_MODULE`, a second
 * test-only-inert hook in actions.ts) then runs AFTER the real listener is
 * registered: it opens the real `getDb()` connection (same code path
 * production uses, pointed at a scratch `NEOTOMA_DATA_DIR`), performs a real
 * read to warm the reader pool, monkey-patches `logger.error` to capture the
 * exact structured event object `handleAbandonedAbortRejection` logs (rather
 * than regex-scraping `util.inspect` text, which line-wraps unpredictably for
 * long stacks), throws the unhandled rejection, and afterward performs a
 * SECOND real DB read to prove the process is HEALTHY, not merely alive
 * (Falco non-blocking finding #1).
 */

import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "..", "..");
const entryDir = mkdtempSync(path.join(repoRoot, "node_modules", ".neotoma-abort-contain-test-"));
const dataDirRoot = mkdtempSync(path.join(tmpdir(), "neotoma-abort-contain-data-"));
const entries: string[] = [];
let nextEntry = 0;

describe("persistent crash record", () => {
  async function crashRun(dataDir: string, source: string, followUp = true) {
    const followUpPath = path.join(entryDir, `followup-crash-${nextEntry++}.mjs`);
    entries.push(followUpPath);
    writeFileSync(followUpPath, source);
    const proc = spawn(process.execPath, [path.join(repoRoot, "dist/actions.js")], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        NEOTOMA_ACTIONS_SKIP_HTTP_SERVER_FOR_TEST: "1",
        ...(followUp ? { NEOTOMA_ACTIONS_TEST_FOLLOWUP_MODULE: followUpPath } : {}),
        NEOTOMA_DATA_DIR: dataDir,
        CRASH_TEST_SECRET: "PRIVATE_ENV_VALUE_MARKER",
      },
    });
    let stderr = "";
    proc.stderr?.on("data", (chunk) => (stderr += String(chunk)));
    const result = await waitForExitOrTimeout(proc, 5_000);
    expect(result.timedOut).toBe(false);
    return { exitCode: result.exitCode, stderr };
  }
  const readRecords = (dataDir: string) =>
    readFileSync(path.join(dataDir, "crash_log.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const rejectionSource =
    'void Promise.reject(new TypeError("PRIVATE_CRASH_MESSAGE_MARKER\\n    at PRIVATE_CRASH_MESSAGE_MARKER"));\n';

  it.each([false, true])(
    "keeps the exit code and excludes sensitive text (unwritable=%s)",
    async (unwritable) => {
      const dataDir = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
      const targetDir = unwritable ? path.join(dataDir, "not-a-directory") : dataDir;
      if (unwritable) writeFileSync(targetDir, "");
      const { exitCode, stderr } = await crashRun(targetDir, rejectionSource);
      expect(exitCode).toBe(1);
      expect(stderr).toContain("PRIVATE_CRASH_MESSAGE_MARKER");
      if (!unwritable) {
        const raw = readFileSync(path.join(dataDir, "crash_log.jsonl"), "utf8");
        const lines = raw
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        // The process really ended: the error record is followed by its exit record.
        expect(lines).toHaveLength(2);
        expect(lines[1]).toMatchObject({ kind: "exit", exit_code: 1, after_error: true });
        expect(lines[0]).toMatchObject({
          kind: "unhandled_rejection",
          exit_code: 1,
          error_class: "TypeError",
        });
        for (const frame of lines[0].frames) expect(frame).toMatch(/:\d+:\d+$/);
        expect(raw).not.toContain("PRIVATE_CRASH_MESSAGE_MARKER");
        expect(raw).not.toContain("PRIVATE_ENV_VALUE_MARKER");
      }
    },
    15_000
  );

  it("writes an uncaught exception, keeps only source locations, and survives a restart", async () => {
    const dataDir = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
    const inside = path.join(repoRoot, "dist", "actions.js");
    const outside = "/srv/elsewhere/b.js";
    const traversal = `${repoRoot}/dist/../dist/actions.js`;
    const invented = path.join(repoRoot, "dist", "PRIVATE_NO_SUCH_FILE.js");
    const stack = [
      "RangeError: PRIVATE_CRASH_MESSAGE_MARKER",
      `    at PRIVATE_FUNCTION_MARKER (${inside}:10:5)`,
      "    at PRIVATE_LINE_MARKER with spaces",
      `    at ${outside}:3:4`,
      `    at ${traversal}:5:5`,
      `    at ${invented}:6:6`,
      "    at node:PRIVATE_INVENTED_INTERNAL:2:2",
      `    at ${inside}:7:2`,
    ].join("\n");
    const first = await crashRun(
      dataDir,
      `setTimeout(() => { const error = new RangeError("PRIVATE_CRASH_MESSAGE_MARKER"); error.stack = ${JSON.stringify(stack)}; throw error; }, 0);\n`
    );
    expect(first.exitCode).toBe(1);
    // A second process on the same data directory appends after the first one's record.
    const second = await crashRun(dataDir, "process.exit(3);\n");
    expect(second.exitCode).toBe(3);
    const raw = readFileSync(path.join(dataDir, "crash_log.jsonl"), "utf8");
    const lines = readRecords(dataDir);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({
      kind: "uncaught_exception",
      exit_code: 1,
      error_class: "RangeError",
      frames: ["dist/actions.js:10:5", "dist/actions.js:7:2"],
    });
    expect(lines[1]).toMatchObject({ kind: "exit", exit_code: 1, after_error: true, frames: [] });
    expect(lines[2]).toMatchObject({
      kind: "exit",
      exit_code: 3,
      after_error: false,
      error_class: null,
      frames: [],
    });
    for (const line of lines) {
      expect(line.node_version).toBe(process.version);
      expect(typeof line.server_version).toBe("string");
      expect(line.uptime_seconds).toBeGreaterThan(0);
    }
    expect(statSync(path.join(dataDir, "crash_log.jsonl")).mode & 0o777).toBe(0o600);
    for (const marker of [
      "PRIVATE_CRASH_MESSAGE_MARKER",
      "PRIVATE_FUNCTION_MARKER",
      "PRIVATE_LINE_MARKER",
      "PRIVATE_ENV_VALUE_MARKER",
    ]) {
      expect(raw).not.toContain(marker);
    }
  }, 30_000);

  it("takes nothing from a rejection that is not a real Error, and reports a built-in class and a standard code only", async () => {
    const dataDir = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
    const inside = path.join(repoRoot, "dist", "a.js");
    const first = await crashRun(
      dataDir,
      `void Promise.reject({ name: "TypeError", code: "ERR_PRIVATE_FIELD_MARKER", message: "PRIVATE_OBJECT_MARKER", stack: "TypeError: PRIVATE_OBJECT_MARKER\\n    at ${inside}:1:1" });\n`
    );
    expect(first.exitCode).toBe(1);
    const dataDir2 = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
    const second = await crashRun(
      dataDir2,
      'const error = new TypeError("PRIVATE_CRASH_MESSAGE_MARKER"); error.code = "ECUSTOMER4711"; error.name = "Customer4711Failed"; void Promise.reject(error);\n'
    );
    expect(second.exitCode).toBe(1);
    const [objectRecord] = readRecords(dataDir);
    expect(objectRecord).toMatchObject({
      kind: "unhandled_rejection",
      error_class: null,
      error_code: null,
      frames: [],
    });
    const [errorRecord] = readRecords(dataDir2);
    expect(errorRecord).toMatchObject({ error_class: "TypeError", error_code: null });
    // A real system code is kept.
    const dataDir3 = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
    const third = await crashRun(
      dataDir3,
      'const error = new Error("x"); error.code = "ENOENT"; void Promise.reject(error);\n'
    );
    expect(third.exitCode).toBe(1);
    expect(readRecords(dataDir3)[0]).toMatchObject({ error_class: "Error", error_code: "ENOENT" });
    for (const raw of [
      readFileSync(path.join(dataDir, "crash_log.jsonl"), "utf8"),
      readFileSync(path.join(dataDir2, "crash_log.jsonl"), "utf8"),
    ]) {
      for (const marker of ["PRIVATE_OBJECT_MARKER", "PRIVATE_FIELD_MARKER", "4711"]) {
        expect(raw).not.toContain(marker);
      }
    }
  }, 30_000);

  it("still records a later exit code after an exception that a handler dealt with", async () => {
    const dataDir = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
    const { exitCode } = await crashRun(
      dataDir,
      'process.on("uncaughtException", () => { setTimeout(() => process.exit(3), 10); }); setTimeout(() => { throw new RangeError("handled"); }, 0);\n'
    );
    expect(exitCode).toBe(3);
    const records = readRecords(dataDir);
    expect(records.map((r) => [r.kind, r.exit_code])).toEqual([
      ["uncaught_exception", 1],
      ["exit", 3],
    ]);
  }, 30_000);

  it("keeps every record whole when several processes crash into the same file at once", async () => {
    const dataDir = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
    const runs = await Promise.all(
      Array.from({ length: 6 }, () => crashRun(dataDir, rejectionSource))
    );
    for (const run of runs) expect(run.exitCode).toBe(1);
    const raw = readFileSync(path.join(dataDir, "crash_log.jsonl"), "utf8");
    const lines = raw.split("\n").filter(Boolean);
    expect(lines).toHaveLength(12);
    const records = lines.map((line) => JSON.parse(line));
    expect(records.filter((r) => r.kind === "unhandled_rejection")).toHaveLength(6);
    expect(records.filter((r) => r.kind === "exit")).toHaveLength(6);
    // Each exit line can be matched to its own error line by run id, however the lines interleave.
    const runIds = new Set(records.map((r) => r.run_id));
    expect(runIds.size).toBe(6);
    for (const runId of runIds) {
      const own = records.filter((r) => r.run_id === runId);
      expect(own.map((r) => r.kind).sort()).toEqual(["exit", "unhandled_rejection"]);
      expect(own.find((r) => r.kind === "exit")).toMatchObject({ after_error: true });
    }
    expect(statSync(path.join(dataDir, "crash_log.jsonl")).size).toBeLessThanOrEqual(256 * 1024);
  }, 60_000);

  it("marks the exit line after_error only when the process really ends with the error's code", async () => {
    const dataDir = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
    const { exitCode } = await crashRun(
      dataDir,
      'process.on("uncaughtException", () => { setTimeout(() => process.exit(1), 10); }); setTimeout(() => { throw new RangeError("handled"); }, 0);\n'
    );
    expect(exitCode).toBe(1);
    expect(readRecords(dataDir).map((r) => [r.kind, r.exit_code, r.after_error])).toEqual([
      ["uncaught_exception", 1, null],
      ["exit", 1, true],
    ]);
  }, 30_000);

  it("follows a linked data directory as configured, but never a linked record file", async () => {
    const real = mkdtempSync(path.join(dataDirRoot, "crash-record-real-"));
    const linkedDir = path.join(dataDirRoot, `crash-record-link-${nextEntry++}`);
    symlinkSync(real, linkedDir);
    const first = await crashRun(linkedDir, rejectionSource);
    expect(first.exitCode).toBe(1);
    expect(readRecords(real)[0]).toMatchObject({ kind: "unhandled_rejection" });
    const other = mkdtempSync(path.join(dataDirRoot, "crash-record-other-"));
    const elsewhere = path.join(other, "elsewhere.txt");
    writeFileSync(elsewhere, "untouched\n");
    const dir2 = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
    symlinkSync(elsewhere, path.join(dir2, "crash_log.jsonl"));
    const second = await crashRun(dir2, rejectionSource);
    expect(second.exitCode).toBe(1);
    expect(readFileSync(elsewhere, "utf8")).toBe("untouched\n");
  }, 30_000);

  it.each([100, 1])(
    "stops growing at the size limit and leaves the file as it was (%s bytes of room: record needs more)",
    async (room) => {
      const dataDir = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
      const file = path.join(dataDir, "crash_log.jsonl");
      const size = 256 * 1024 - room;
      const content = `${"x".repeat(size - 1)}\n`;
      writeFileSync(file, content);
      expect(statSync(file).size).toBe(size);
      const { exitCode } = await crashRun(dataDir, rejectionSource);
      expect(exitCode).toBe(1);
      expect(readFileSync(file, "utf8")).toBe(content);
    },
    15_000
  );

  it("still appends when the record fits under the size limit", async () => {
    const dataDir = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
    const file = path.join(dataDir, "crash_log.jsonl");
    const content = `${"x".repeat(256 * 1024 - 20_000 - 1)}\n`;
    writeFileSync(file, content);
    const { exitCode } = await crashRun(dataDir, rejectionSource);
    expect(exitCode).toBe(1);
    const raw = readFileSync(file, "utf8");
    expect(raw.startsWith(content)).toBe(true);
    expect(raw.length).toBeGreaterThan(content.length);
    expect(statSync(file).size).toBeLessThanOrEqual(256 * 1024);
  }, 15_000);

  it("does not wait on a named pipe at the record path", async () => {
    const dataDir = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
    const file = path.join(dataDir, "crash_log.jsonl");
    execFileSync("mkfifo", [file]);
    const { exitCode } = await crashRun(dataDir, rejectionSource);
    expect(exitCode).toBe(1);
    expect(statSync(file).isFIFO()).toBe(true);
  }, 15_000);

  it("does not write through a hard link at the record path", async () => {
    const dataDir = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
    const target = path.join(dataDir, "elsewhere.txt");
    writeFileSync(target, "untouched\n", { mode: 0o644 });
    linkSync(target, path.join(dataDir, "crash_log.jsonl"));
    const { exitCode } = await crashRun(dataDir, rejectionSource);
    expect(exitCode).toBe(1);
    expect(readFileSync(target, "utf8")).toBe("untouched\n");
    expect(statSync(target).mode & 0o777).toBe(0o644);
  }, 15_000);

  it.each([false, true])(
    "does not read or write through a symbolic link at the record path (oversized=%s)",
    async (oversized) => {
      const dataDir = mkdtempSync(path.join(dataDirRoot, "crash-record-"));
      const target = path.join(dataDir, "elsewhere.txt");
      const content = oversized
        ? `${Array.from({ length: 400 }, (_, n) => `target-line-${n}-${"x".repeat(900)}`).join("\n")}\n`
        : "untouched\n";
      writeFileSync(target, content, { mode: 0o644 });
      const link = path.join(dataDir, "crash_log.jsonl");
      symlinkSync(target, link);
      const { exitCode } = await crashRun(dataDir, rejectionSource);
      expect(exitCode).toBe(1);
      expect(readFileSync(target, "utf8")).toBe(content);
      expect(statSync(target).mode & 0o777).toBe(0o644);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    },
    15_000
  );
});

afterAll(() => {
  for (const entry of entries) rmSync(entry, { force: true });
  rmSync(entryDir, { recursive: true, force: true, maxRetries: 2 });
  rmSync(dataDirRoot, { recursive: true, force: true, maxRetries: 2 });
});

/**
 * The follow-up module actions.ts imports (for side effects, once its own
 * real `isMainModule` autostart block — including the production call to
 * `installAbandonedAbortContainment()` — has already run). It is the only
 * place that knows about "faults" or "DB checks"; actions.ts itself stays
 * test-agnostic.
 *
 * Captures the EXACT object `logger.error` is called with (by monkey-patching
 * the same cached module instance actions.ts imports — Node's ESM loader
 * caches by resolved path, so this is the same `logger` object) and prints it
 * as JSON on a marker line, rather than trying to regex-parse `util.inspect`
 * output, which wraps long `stack` strings across multiple `+`-joined lines
 * and is not meant to be machine-read.
 */
function followUpSource(errorKind: "abandoned-abort" | "other"): string {
  const workerDbPath = JSON.stringify(
    path.join(repoRoot, "dist/repositories/worker/worker_file_database.js")
  );
  const loggerPath = JSON.stringify(path.join(repoRoot, "dist/utils/logger.js"));
  const connectionPath = JSON.stringify(path.join(repoRoot, "dist/repositories/db/connection.js"));
  return `
import { WorkerDbAbortError } from ${workerDbPath};
import { logger } from ${loggerPath};
import { getDb } from ${connectionPath};

const originalError = logger.error;
logger.error = (...args) => {
  const [message, fields] = args;
  if (typeof message === "string" && message.includes("unhandled WorkerDbAbortError contained")) {
    process.stdout.write("CONTAINED_EVENT " + JSON.stringify({
      hasCauseKey: fields !== null && typeof fields === "object" && "cause" in fields,
      ...fields,
      // JSON.stringify drops an explicit \`undefined\` value (e.g. cause),
      // which would silently hide a missing key rather than a present-but-
      // undefined one — hasCauseKey above is what actually proves presence.
      stackIsNonEmptyString: typeof fields?.stack === "string" && fields.stack.length > 0,
    }) + "\\n");
  }
  return originalError.apply(logger, args);
};

// Warm a REAL reader pool through the exact code path production uses
// (getDb(), pointed at a scratch NEOTOMA_DATA_DIR) so
// readerPoolSnapshotForDiagnostics() below has a non-null branch to report,
// and so the post-rejection check below is a real DB round trip rather than
// a no-op.
const db = await getDb();
const before = await db.prepare("SELECT 1 AS ok").get();
process.stdout.write("DB_CHECK_BEFORE " + (before && before.ok === 1 ? "ok" : "FAILED") + "\\n");

async function rejectUnhandled() {
  ${
    errorKind === "abandoned-abort"
      ? 'throw new WorkerDbAbortError("DB request aborted by caller");'
      : 'throw new Error("some other unrelated fault — must still crash");'
  }
}
void rejectUnhandled();

// Proves liveness rather than merely the absence of an immediate exit: still
// running and still able to do work after the rejection fired.
setInterval(() => {
  process.stdout.write("ALIVE\\n");
}, 300);

// HEALTHY, not merely alive (Falco non-blocking finding #1): a second real,
// successful DB-backed read AFTER the contained rejection, on the same
// connection the diagnostic's readerPoolStats reported on. Delayed so it
// runs strictly after the unhandled rejection has already been delivered to
// the process-level listener.
setTimeout(async () => {
  try {
    const after = await db.prepare("SELECT 1 AS ok").get();
    process.stdout.write("DB_CHECK_AFTER " + (after && after.ok === 1 ? "ok" : "FAILED") + "\\n");
  } catch (e) {
    process.stdout.write("DB_CHECK_AFTER FAILED " + String(e && e.message) + "\\n");
  }
}, 500);
`;
}

/**
 * Spawn the REAL production entrypoint (`dist/actions.js`) as the child's
 * main module, with `NEOTOMA_ACTIONS_SKIP_HTTP_SERVER_FOR_TEST=1` so it takes
 * its normal `isMainModule` autostart branch — including the production call
 * to `installAbandonedAbortContainment()` — without booting the HTTP server,
 * DB migrations/schema seeding, or listening on a port, none of which this
 * suite is about. `NEOTOMA_ACTIONS_TEST_FOLLOWUP_MODULE` points at the
 * per-case follow-up script above, which actions.ts dynamically imports right
 * after skipping `startHTTPServer()` — i.e. strictly after the real listener
 * is already registered.
 */
function spawnChild(errorKind: "abandoned-abort" | "other") {
  const followUpPath = path.join(
    entryDir,
    `followup-${errorKind}-${process.pid}-${nextEntry++}.mjs`
  );
  entries.push(followUpPath);
  writeFileSync(followUpPath, followUpSource(errorKind));

  const dataDir = mkdtempSync(path.join(dataDirRoot, `${errorKind}-`));

  // No --unhandled-rejections flag passed: this IS production's configuration.
  // Node 20's default is already `throw` (verified: neither the Dockerfile,
  // fly.toml, nor any package.json start script overrides it), so omitting
  // the flag here is not a weaker test — it is the exact flag production
  // runs under.
  const actionsEntry = path.join(repoRoot, "dist/actions.js");
  const proc = spawn(process.execPath, [actionsEntry], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      NEOTOMA_ACTIONS_SKIP_HTTP_SERVER_FOR_TEST: "1",
      NEOTOMA_ACTIONS_TEST_FOLLOWUP_MODULE: followUpPath,
      NEOTOMA_DATA_DIR: dataDir,
      // readerPoolSnapshotForDiagnostics() only has a non-null branch to
      // report on the worker-hosted (libsql) backend — sqlite's
      // AsyncSqliteDatabase implements no readerPoolStats() at all, by
      // design (see its doc comment in actions.ts). Forcing libsql here is
      // what makes the readerPoolStats assertion below exercise the real
      // branch instead of trivially passing on `null`.
      NEOTOMA_DB_BACKEND: "libsql",
    },
  });
  let stdout = "";
  let stderr = "";
  proc.stdout?.on("data", (d) => (stdout += String(d)));
  proc.stderr?.on("data", (d) => (stderr += String(d)));
  if (process.env.NEOTOMA_ABORT_TEST_DEBUG) {
    proc.stderr?.on("data", (d) => process.stderr.write("[child] " + String(d)));
    proc.stdout?.on("data", (d) => process.stderr.write("[childout] " + String(d)));
  }
  return {
    proc,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

function waitForExitOrTimeout(
  proc: ReturnType<typeof spawnChild>["proc"],
  ms: number
): Promise<{ exitCode: number | null; signalCode: string | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    const timer = setTimeout(
      () => resolve({ exitCode: null, signalCode: null, timedOut: true }),
      ms
    );
    proc.once("exit", (exitCode, signalCode) => {
      clearTimeout(timer);
      resolve({ exitCode, signalCode, timedOut: false });
    });
  });
}

/**
 * Regression coverage for the two refusal branches commit `83fbf0590` added
 * to the `NEOTOMA_ACTIONS_SKIP_HTTP_SERVER_FOR_TEST` /
 * `NEOTOMA_ACTIONS_TEST_FOLLOWUP_MODULE` handler in response to Falco's
 * PLAUSIBLE code-injection finding (#2484 review). QA verified by direct
 * mutation (reverting both branches back to the pre-fix ungated
 * `import(testModule)`) that the rest of this suite stays green with the
 * gate removed entirely — proving nothing here would catch a regression of
 * it. These three cases close that gap:
 *
 *   1. `NODE_ENV=production` refuses even when the path is otherwise
 *      allowed.
 *   2. A path outside `node_modules/.neotoma-abort-contain-test-*` refuses
 *      even when `NODE_ENV` is not production.
 *   3. Control: inside the allowed prefix, with `NODE_ENV` not production,
 *      the module IS imported — proving cases 1–2 fail because of the gate
 *      being tested, not because the follow-up module never runs at all.
 *
 * Each case spawns `dist/actions.js` directly (the real production
 * entrypoint, same as the rest of this file) rather than reimplementing the
 * gate logic, for the same regression-binding reason given above: a test
 * that doesn't run the actual branch under test would keep passing after the
 * branch is deleted.
 *
 * The observable effect asserted for a refusal is: (a) the follow-up module
 * is never imported — proven by the ABSENCE of a sentinel file only the
 * imported module would create (import failing to even parse would also
 * fail an accidental "file exists" check the same way, but writeFileSync in
 * followUpSource always writes valid syntax, so the only way the sentinel
 * can be missing is that import() was never called); (b) the exact refusal
 * line actions.ts logs to stderr; and (c) the process exits with code 1
 * rather than continuing (it does not fall through to starting the HTTP
 * server or hanging).
 */
describe("NEOTOMA_ACTIONS_TEST_FOLLOWUP_MODULE security gate (#2484 hardening)", () => {
  const gateEntries: string[] = [];
  const gateDataDirRoot = mkdtempSync(path.join(tmpdir(), "neotoma-abort-gate-data-"));

  afterAll(() => {
    for (const entry of gateEntries) rmSync(entry, { force: true, recursive: true });
    rmSync(gateDataDirRoot, { recursive: true, force: true, maxRetries: 2 });
  });

  /** A follow-up module whose only observable effect is writing a sentinel
   * file — so "sentinel absent" is unambiguous proof `import()` never ran,
   * independent of anything else the module might do. */
  function sentinelFollowUpSource(sentinelPath: string): string {
    return `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(sentinelPath)}, "imported\\n");
process.stdout.write("SENTINEL_WRITTEN\\n");
`;
  }

  function spawnGateChild(opts: { followUpPath: string; nodeEnv?: string }): {
    proc: ReturnType<typeof spawn>;
    getStdout: () => string;
    getStderr: () => string;
  } {
    const dataDir = mkdtempSync(path.join(gateDataDirRoot, "case-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NEOTOMA_ACTIONS_SKIP_HTTP_SERVER_FOR_TEST: "1",
      NEOTOMA_ACTIONS_TEST_FOLLOWUP_MODULE: opts.followUpPath,
      NEOTOMA_DATA_DIR: dataDir,
    };
    if (opts.nodeEnv === undefined) {
      delete env.NODE_ENV;
    } else {
      env.NODE_ENV = opts.nodeEnv;
    }
    const actionsEntry = path.join(repoRoot, "dist/actions.js");
    const proc = spawn(process.execPath, [actionsEntry], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (d) => (stdout += String(d)));
    proc.stderr?.on("data", (d) => (stderr += String(d)));
    if (process.env.NEOTOMA_ABORT_TEST_DEBUG) {
      proc.stderr?.on("data", (d) => process.stderr.write("[gate-child] " + String(d)));
      proc.stdout?.on("data", (d) => process.stderr.write("[gate-childout] " + String(d)));
    }
    return { proc, getStdout: () => stdout, getStderr: () => stderr };
  }

  it("refuses and does not import the follow-up module when NODE_ENV=production, even on an allowed path", async () => {
    const sentinelPath = path.join(entryDir, `sentinel-prod-${process.pid}-${nextEntry++}.marker`);
    const followUpPath = path.join(entryDir, `followup-prod-${process.pid}-${nextEntry++}.mjs`);
    gateEntries.push(followUpPath, sentinelPath);
    writeFileSync(followUpPath, sentinelFollowUpSource(sentinelPath));

    const { proc, getStdout, getStderr } = spawnGateChild({
      followUpPath,
      nodeEnv: "production",
    });
    const result = await waitForExitOrTimeout(proc, 5_000);

    expect(
      result.timedOut,
      `expected the process to exit promptly on refusal; stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
    ).toBe(false);
    expect(
      result.exitCode,
      `expected exit code 1 on NODE_ENV=production refusal; stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
    ).toBe(1);
    expect(getStderr()).toContain(
      "NEOTOMA_ACTIONS_TEST_FOLLOWUP_MODULE is set but NODE_ENV=production; refusing to import it."
    );
    expect(
      existsSync(sentinelPath),
      `sentinel file must NOT exist — the follow-up module must never have been imported; stdout:\n${getStdout()}`
    ).toBe(false);
    expect(getStdout()).not.toContain("SENTINEL_WRITTEN");
  }, 15_000);

  it("refuses and does not import the follow-up module when the path is outside the allowed node_modules/.neotoma-abort-contain-test-* prefix", async () => {
    const outsideDir = mkdtempSync(path.join(tmpdir(), "neotoma-abort-gate-outside-"));
    gateEntries.push(outsideDir);
    const sentinelPath = path.join(outsideDir, "sentinel.marker");
    const followUpPath = path.join(outsideDir, "followup.mjs");
    writeFileSync(followUpPath, sentinelFollowUpSource(sentinelPath));

    const { proc, getStdout, getStderr } = spawnGateChild({
      followUpPath,
      nodeEnv: "test",
    });
    const result = await waitForExitOrTimeout(proc, 5_000);

    expect(
      result.timedOut,
      `expected the process to exit promptly on refusal; stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
    ).toBe(false);
    expect(
      result.exitCode,
      `expected exit code 1 on outside-prefix refusal; stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
    ).toBe(1);
    // The production code now logs the REALPATH (fs.realpathSync), not the
    // merely lexically-resolved path — on macOS /tmp is itself a symlink to
    // /private/tmp, so this must match what realpathSync would report, not
    // path.resolve().
    expect(getStderr()).toContain(
      `NEOTOMA_ACTIONS_TEST_FOLLOWUP_MODULE (${realpathSync(followUpPath)}) is outside the`
    );
    expect(getStderr()).toContain("allowed test entry directory");
    expect(
      existsSync(sentinelPath),
      `sentinel file must NOT exist — the follow-up module must never have been imported; stdout:\n${getStdout()}`
    ).toBe(false);
    expect(getStdout()).not.toContain("SENTINEL_WRITTEN");
  }, 15_000);

  it("control: imports the follow-up module when the path IS under the allowed prefix and NODE_ENV is not production", async () => {
    const sentinelPath = path.join(
      entryDir,
      `sentinel-control-${process.pid}-${nextEntry++}.marker`
    );
    const followUpPath = path.join(entryDir, `followup-control-${process.pid}-${nextEntry++}.mjs`);
    gateEntries.push(followUpPath, sentinelPath);
    writeFileSync(followUpPath, sentinelFollowUpSource(sentinelPath));

    const { proc, getStdout, getStderr } = spawnGateChild({
      followUpPath,
      nodeEnv: "test",
    });
    try {
      // The follow-up module here just writes a sentinel and returns — it
      // doesn't keep the event loop alive like the fault-injection modules
      // above, so the process exits on its own once the import settles.
      const result = await waitForExitOrTimeout(proc, 5_000);
      const stdout = getStdout();

      expect(
        stdout,
        `expected the follow-up module to run and print SENTINEL_WRITTEN; stdout:\n${stdout}\nstderr:\n${getStderr()}\ntimedOut=${result.timedOut} exitCode=${result.exitCode}`
      ).toContain("SENTINEL_WRITTEN");
      expect(
        existsSync(sentinelPath),
        `sentinel file must exist — the follow-up module must have been imported; stdout:\n${stdout}`
      ).toBe(true);
      expect(getStderr()).not.toContain("refusing to import it");
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    }
  }, 15_000);

  /**
   * Builds a follow-up path string that a FILESYSTEM reading keeps inside
   * `entryDir`, but that the ESM loader's URL parser resolves to
   * `targetAbsPath`, OUTSIDE `node_modules/`: WHATWG URL parsing decodes each
   * `%2e%2e` segment as a real `..`, while `path.resolve` / `path.relative` /
   * `path.basename` treat it as an ordinary directory name. Enough `%2e%2e`
   * segments to reach `/` (URL `..` clamps at the root), then the real
   * absolute path of the target, then an optional `suffix`.
   */
  function urlEscapeCandidate(targetAbsPath: string, suffix = ""): string {
    const ups = entryDir
      .split(path.sep)
      .filter(Boolean)
      .map(() => "%2e%2e");
    return (
      path.join(
        entryDir,
        ...ups,
        realpathSync(path.dirname(targetAbsPath)),
        path.basename(targetAbsPath)
      ) + suffix
    );
  }

  /**
   * Asserts the exploit precondition against the PRE-fix gate: the candidate
   * passes both lexical checks the gate used to run on `path.resolve()`, AND
   * the URL parser resolves the same string to `escapeModule`. Without this,
   * a refusal below could come from a mis-built path rather than from the
   * protection under test.
   */
  function expectLexicallyAllowedButUrlEscapes(candidate: string, escapeModule: string): void {
    const lexical = path.resolve(candidate);
    const lexicalRelative = path.relative(path.join(repoRoot, "node_modules"), lexical);
    expect(
      !lexicalRelative.startsWith("..") && !path.isAbsolute(lexicalRelative),
      `setup invariant: candidate must pass the lexical node_modules/ check; relative=${lexicalRelative}`
    ).toBe(true);
    expect(
      path.basename(path.dirname(lexical)).startsWith(".neotoma-abort-contain-test-"),
      `setup invariant: candidate must pass the lexical prefix check; dir=${path.dirname(lexical)}`
    ).toBe(true);
    expect(
      fileURLToPath(new URL(candidate, "file:///")),
      "setup invariant: the URL parser must resolve the candidate to the outside module"
    ).toBe(realpathSync(escapeModule));
  }

  /**
   * (a) Falco security run 1, #2484 [BLOCKING] path_traversal/guard_bypass,
   * percent-encoding half. The pre-fix gate checked `path.resolve(testModule)`
   * and then ran `import()` on that same string, which the loader parses as
   * a URL, so `%2e%2e` segments passed the check and walked out of
   * `node_modules/` at load time. The escape target lives under os.tmpdir(),
   * in a directory that carries the test prefix, so both pre-fix checks pass
   * and only the new canonicalization can stop it: `fs.realpathSync` on the
   * literal string finds no such file and the gate refuses.
   */
  it("refuses a percent-encoded '..' path that escapes the allowed prefix, and never runs the outside module", async () => {
    const outsideDir = mkdtempSync(path.join(tmpdir(), ".neotoma-abort-contain-test-pct-outside-"));
    gateEntries.push(outsideDir);
    const escapeSentinel = path.join(outsideDir, "sentinel.marker");
    const escapeModule = path.join(outsideDir, "escape.mjs");
    writeFileSync(escapeModule, sentinelFollowUpSource(escapeSentinel));

    const candidate = urlEscapeCandidate(escapeModule);
    expectLexicallyAllowedButUrlEscapes(candidate, escapeModule);

    const { proc, getStdout, getStderr } = spawnGateChild({
      followUpPath: candidate,
      nodeEnv: "test",
    });
    try {
      const result = await waitForExitOrTimeout(proc, 5_000);
      expect(
        existsSync(escapeSentinel),
        `the outside module must NEVER run; stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
      ).toBe(false);
      expect(getStdout()).not.toContain("SENTINEL_WRITTEN");
      expect(
        result.exitCode,
        `expected exit code 1 on refusal; timedOut=${result.timedOut}; stderr:\n${getStderr()}`
      ).toBe(1);
      expect(getStderr()).toContain("refusing to import it");
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    }
  }, 15_000);

  /**
   * (b) Same finding, `?`/`#` half. The loader ends the URL path at the first
   * `?` or `#`, so everything after it (here, the directory carrying the test
   * prefix that the pre-fix prefix check looked at) is discarded at load
   * time. The escape target's own directory carries NO test prefix: the
   * delimiter alone is what let it past the prefix check.
   */
  it("refuses a path containing '?' or '#' that would load an outside module", async () => {
    for (const delim of ["?", "#"]) {
      const outsideDir = mkdtempSync(path.join(tmpdir(), "neotoma-abort-gate-delim-outside-"));
      gateEntries.push(outsideDir);
      const escapeSentinel = path.join(outsideDir, "sentinel.marker");
      const escapeModule = path.join(outsideDir, "escape.mjs");
      writeFileSync(escapeModule, sentinelFollowUpSource(escapeSentinel));

      const candidate = urlEscapeCandidate(
        escapeModule,
        `${delim}/.neotoma-abort-contain-test-delim/followup.mjs`
      );
      expectLexicallyAllowedButUrlEscapes(candidate, escapeModule);

      const { proc, getStdout, getStderr } = spawnGateChild({
        followUpPath: candidate,
        nodeEnv: "test",
      });
      try {
        const result = await waitForExitOrTimeout(proc, 5_000);
        expect(
          existsSync(escapeSentinel),
          `[${delim}] the outside module must NEVER run; stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
        ).toBe(false);
        expect(getStdout()).not.toContain("SENTINEL_WRITTEN");
        expect(
          result.exitCode,
          `[${delim}] expected exit code 1 on refusal; timedOut=${result.timedOut}; stderr:\n${getStderr()}`
        ).toBe(1);
        expect(getStderr()).toContain("refusing to import it");
      } finally {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      }
    }
  }, 20_000);

  /**
   * The `pathToFileURL` half of the same fix, which (a) and (b) cannot see
   * on their own: there `realpathSync` refuses first because the literal
   * path does not exist. Here the literal path DOES exist on disk, as real
   * directories named `%2e%2e`, `escape.mjs?` and `escape.mjs#` nested inside
   * `entryDir`, so `realpathSync` succeeds and both checks pass legitimately.
   * The gate must then load exactly that checked file. Handing the checked
   * string to `import()` as-is would let the loader re-parse it as a URL and
   * load the outside module instead; `pathToFileURL` escapes `%`, `?` and `#`
   * so the loader receives the path that was checked.
   */
  it("imports the exact checked file, never a URL re-interpretation of it, when the literal '%2e%2e' / '?' / '#' path exists", async () => {
    for (const [label, suffix] of [
      ["%2e%2e", ""],
      ["?", "?/.neotoma-abort-contain-test-delim/followup.mjs"],
      ["#", "#/.neotoma-abort-contain-test-delim/followup.mjs"],
    ] as const) {
      const outsideDir = mkdtempSync(
        path.join(tmpdir(), ".neotoma-abort-contain-test-literal-outside-")
      );
      gateEntries.push(outsideDir);
      const escapeSentinel = path.join(outsideDir, "sentinel.marker");
      const escapeModule = path.join(outsideDir, "escape.mjs");
      writeFileSync(escapeModule, sentinelFollowUpSource(escapeSentinel));

      const candidate = urlEscapeCandidate(escapeModule, suffix);
      expectLexicallyAllowedButUrlEscapes(candidate, escapeModule);
      mkdirSync(path.dirname(candidate), { recursive: true });
      const checkedSentinel = path.join(
        entryDir,
        `sentinel-literal-${process.pid}-${nextEntry++}.marker`
      );
      gateEntries.push(checkedSentinel);
      writeFileSync(candidate, sentinelFollowUpSource(checkedSentinel));

      const { proc, getStdout, getStderr } = spawnGateChild({
        followUpPath: candidate,
        nodeEnv: "test",
      });
      try {
        const result = await waitForExitOrTimeout(proc, 5_000);
        expect(
          existsSync(escapeSentinel),
          `[${label}] the outside module must NEVER run; stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
        ).toBe(false);
        expect(
          existsSync(checkedSentinel),
          `[${label}] the checked file must be the one imported; timedOut=${result.timedOut} exitCode=${result.exitCode}; stderr:\n${getStderr()}`
        ).toBe(true);
      } finally {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      }
    }
  }, 30_000);

  /**
   * Regression coverage for Falco security run 2's [NON-BLOCKING]
   * test_escape_hatch finding: `path.resolve` does not follow symlinks, so a
   * symlink planted INSIDE the allowed prefix, pointing OUTSIDE it, passed
   * the old lexical containment check and was then imported for real.
   * `fs.realpathSync` (added in the same fix as the URL-vs-path bypass
   * above) collapses the symlink to its real target before either
   * containment check runs, so this must now be refused.
   */
  it("refuses a symlink inside the allowed prefix that points outside it", async () => {
    const outsideDir = mkdtempSync(path.join(tmpdir(), "neotoma-abort-gate-symlink-target-"));
    gateEntries.push(outsideDir);
    const outsideSentinel = path.join(outsideDir, "sentinel.marker");
    const outsideModule = path.join(outsideDir, "real.mjs");
    writeFileSync(outsideModule, sentinelFollowUpSource(outsideSentinel));

    const symlinkPath = path.join(entryDir, `symlink-${process.pid}-${nextEntry++}.mjs`);
    gateEntries.push(symlinkPath);
    symlinkSync(outsideModule, symlinkPath);

    const { proc, getStdout, getStderr } = spawnGateChild({
      followUpPath: symlinkPath,
      nodeEnv: "test",
    });
    const result = await waitForExitOrTimeout(proc, 5_000);

    expect(
      result.timedOut,
      `expected the process to exit promptly on refusal; stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
    ).toBe(false);
    expect(
      result.exitCode,
      `expected exit code 1 refusing a symlink escaping the prefix; stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
    ).toBe(1);
    expect(getStderr()).toContain("refusing to import it");
    expect(
      existsSync(outsideSentinel),
      `sentinel outside the prefix must NOT exist — the symlink target must never have been imported; stdout:\n${getStdout()}`
    ).toBe(false);
    expect(getStdout()).not.toContain("SENTINEL_WRITTEN");
  }, 15_000);

  /**
   * Regression coverage for QA's [NON-BLOCKING] mutation-coverage finding
   * (comment 5816173356): the existing "outside the allowed prefix" case
   * uses a path under os.tmpdir(), which fails BOTH the `node_modules/`
   * containment check and the prefix check simultaneously — so deleting
   * either check alone left the suite green. This case isolates the
   * `node_modules/` requirement: a path WITH the correct
   * `.neotoma-abort-contain-test-*` prefix, but NOT under `node_modules/`.
   */
  it("refuses a path with the test prefix but outside node_modules/", async () => {
    const outsideNodeModulesDir = mkdtempSync(
      path.join(tmpdir(), ".neotoma-abort-contain-test-outside-nm-")
    );
    gateEntries.push(outsideNodeModulesDir);
    const sentinelPath = path.join(outsideNodeModulesDir, "sentinel.marker");
    const followUpPath = path.join(outsideNodeModulesDir, "followup.mjs");
    writeFileSync(followUpPath, sentinelFollowUpSource(sentinelPath));

    const { proc, getStdout, getStderr } = spawnGateChild({
      followUpPath,
      nodeEnv: "test",
    });
    const result = await waitForExitOrTimeout(proc, 5_000);

    expect(
      result.timedOut,
      `expected the process to exit promptly on refusal; stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
    ).toBe(false);
    expect(
      result.exitCode,
      `expected exit code 1 — right prefix, wrong parent dir; stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
    ).toBe(1);
    expect(getStderr()).toContain("refusing to import it");
    expect(existsSync(sentinelPath), `sentinel must NOT exist; stdout:\n${getStdout()}`).toBe(
      false
    );
    expect(getStdout()).not.toContain("SENTINEL_WRITTEN");
  }, 15_000);

  /**
   * Regression coverage for QA's other half of the same finding: a path
   * that IS under `node_modules/`, but whose directory does NOT carry the
   * `.neotoma-abort-contain-test-*` prefix.
   */
  it("refuses a path inside node_modules/ but without the test prefix", async () => {
    const wrongPrefixDir = mkdtempSync(
      path.join(repoRoot, "node_modules", ".not-the-test-prefix-")
    );
    gateEntries.push(wrongPrefixDir);
    const sentinelPath = path.join(wrongPrefixDir, "sentinel.marker");
    const followUpPath = path.join(wrongPrefixDir, "followup.mjs");
    writeFileSync(followUpPath, sentinelFollowUpSource(sentinelPath));

    const { proc, getStdout, getStderr } = spawnGateChild({
      followUpPath,
      nodeEnv: "test",
    });
    const result = await waitForExitOrTimeout(proc, 5_000);

    expect(
      result.timedOut,
      `expected the process to exit promptly on refusal; stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
    ).toBe(false);
    expect(
      result.exitCode,
      `expected exit code 1 — right parent dir, wrong prefix; stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
    ).toBe(1);
    expect(getStderr()).toContain("refusing to import it");
    expect(existsSync(sentinelPath), `sentinel must NOT exist; stdout:\n${getStdout()}`).toBe(
      false
    );
    expect(getStdout()).not.toContain("SENTINEL_WRITTEN");
  }, 15_000);
});

describe("unhandled WorkerDbAbortError containment (#2483)", () => {
  it("stays alive, logs the full structured diagnostic event, and keeps serving after an unhandled WorkerDbAbortError", async () => {
    const { proc, getStdout, getStderr } = spawnChild("abandoned-abort");
    try {
      const result = await waitForExitOrTimeout(proc, 2_000);

      expect(
        result.timedOut,
        `process should still be running 2s after the unhandled WorkerDbAbortError; ` +
          `instead it exited (code=${result.exitCode}, signal=${result.signalCode}).\n` +
          `stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
      ).toBe(true);

      const stdout = getStdout();

      expect(stdout).toContain("DB_CHECK_BEFORE ok");

      // Liveness beyond "didn't exit yet": the event loop is still turning,
      // proven by the interval continuing to fire.
      const aliveCount = (stdout.match(/ALIVE/g) ?? []).length;
      expect(
        aliveCount,
        `expected the setInterval to keep firing after the rejection; stdout:\n${stdout}`
      ).toBeGreaterThan(0);

      // HEALTHY, not merely alive (Falco non-blocking #1): a real,
      // successful DB-backed read must still complete after the contained
      // rejection, on the same connection the diagnostic reported on.
      expect(
        stdout,
        `expected a post-containment DB_CHECK_AFTER ok line; stdout:\n${stdout}\nstderr:\n${getStderr()}`
      ).toContain("DB_CHECK_AFTER ok");

      // The structured diagnostic event, captured verbatim from the exact
      // object handleAbandonedAbortRejection's logger.error call receives —
      // not a regex match against formatted text, which is what let the
      // diagnostic-contract gap through review the first time.
      const eventLine = stdout.split("\n").find((line) => line.startsWith("CONTAINED_EVENT "));
      expect(
        eventLine,
        `expected a CONTAINED_EVENT line; stdout:\n${stdout}\nstderr:\n${getStderr()}`
      ).toBeDefined();
      const payload = JSON.parse(eventLine!.slice("CONTAINED_EVENT ".length));

      expect(payload.name).toBe("WorkerDbAbortError");
      expect(payload.message).toBe("DB request aborted by caller");
      expect(payload.stackIsNonEmptyString).toBe(true);
      // `cause` is legitimately undefined for this synthetic rejection (the
      // class does not set one unless constructed with a cause) — asserting
      // the KEY is present (not its truthiness) is the diagnostic-contract
      // ask: the field must be part of the logged event, whatever its value.
      expect(payload.hasCauseKey).toBe(true);
      // The DB_CHECK_BEFORE warms a real worker DB ahead of the rejection, so
      // this branch must be a real (non-null) object, not merely present.
      expect(payload.readerPoolStats).not.toBeNull();
      expect(typeof payload.readerPoolStats).toBe("object");
      expect(typeof payload.uptimeSeconds).toBe("number");
      expect(payload.uptimeSeconds).toBeGreaterThanOrEqual(0);
    } finally {
      proc.kill("SIGKILL");
    }
  }, 30_000);

  it("still exits non-zero for an unhandled rejection of a DIFFERENT error type", async () => {
    // This is the case that proves the handler is NARROW rather than a
    // general safety net. It must pass both before and after the #2483
    // change — a handler that widened to catch every unhandled rejection
    // would keep the process alive through a genuine fault (a corrupt
    // migration, an OOM), which is its own defect per the doc comment on
    // `guardAbandonedRead` in worker_file_database.ts.
    const { proc, getStdout, getStderr } = spawnChild("other");
    try {
      const result = await waitForExitOrTimeout(proc, 5_000);

      expect(
        result.timedOut,
        `an unrelated unhandled rejection must still crash the process; it did not exit.\n` +
          `stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
      ).toBe(false);
      expect(
        result.exitCode,
        `expected a non-zero exit for the uncontained rejection.\n` +
          `stdout:\n${getStdout()}\nstderr:\n${getStderr()}`
      ).not.toBe(0);
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    }
  }, 30_000);
});
