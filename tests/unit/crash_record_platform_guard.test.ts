import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const dataDir = mkdtempSync(path.join(tmpdir(), "neotoma-crash-guard-"));
const recordPath = path.join(dataDir, "crash_log.jsonl");

vi.mock("../../src/config.js", () => ({ config: { dataDir } }));

afterEach(() => {
  vi.doUnmock("node:fs");
  vi.resetModules();
  rmSync(recordPath, { force: true });
});

type RealFs = typeof import("node:fs");

describe("crash record platform guard", () => {
  it("writes nothing where the platform has no O_NOFOLLOW", async () => {
    const actual = await vi.importActual<RealFs>("node:fs");
    const { O_NOFOLLOW: _removed, ...withoutNoFollow } = actual.constants;
    vi.doMock("node:fs", () => ({
      ...actual,
      constants: withoutNoFollow,
      default: { ...actual, constants: withoutNoFollow },
    }));
    const target = path.join(dataDir, "elsewhere.txt");
    writeFileSync(target, "untouched\n", { mode: 0o644 });
    symlinkSync(target, recordPath);
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    appendCrashRecord("unhandled_rejection", 1, new TypeError("x"), "0.0.0");
    expect(readFileSync(target, "utf8")).toBe("untouched\n");
    rmSync(recordPath, { force: true });
    appendCrashRecord("unhandled_rejection", 1, new TypeError("x"), "0.0.0");
    expect(() => readFileSync(recordPath, "utf8")).toThrow();
  });

  it("writes a record where O_NOFOLLOW exists", async () => {
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    appendCrashRecord("unhandled_rejection", 1, new TypeError("x"), "0.0.0");
    const line = readFileSync(recordPath, "utf8").trim();
    expect(JSON.parse(line)).toMatchObject({
      kind: "unhandled_rejection",
      error_class: "TypeError",
    });
  });
});

describe("crash record write integrity", () => {
  it("finishes the line after a short write, and the next record starts on its own line", async () => {
    const actual = await vi.importActual<RealFs>("node:fs");
    const shortWrite = ((fd: number, buffer: Buffer, offset: number, length: number) =>
      actual.writeSync(fd, buffer, offset, Math.min(length, 7))) as RealFs["writeSync"];
    vi.doMock("node:fs", () => ({
      ...actual,
      writeSync: shortWrite,
      default: { ...actual, writeSync: shortWrite },
    }));
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    appendCrashRecord("exit", 4, new RangeError("x"), "0.0.0");
    appendCrashRecord("exit", 3, undefined, "0.0.0");
    const lines = readFileSync(recordPath, "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toMatchObject({
      kind: "exit",
      exit_code: 4,
      error_class: "RangeError",
    });
    expect(JSON.parse(lines[1])).toMatchObject({ kind: "exit", exit_code: 3 });
  });

  it("starts the next record on its own line after a partial line left by an interrupted process", async () => {
    writeFileSync(recordPath, '{"kind":"exit","exit_code', { mode: 0o600 });
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    appendCrashRecord("exit", 3, undefined, "0.0.0");
    const lines = readFileSync(recordPath, "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(() => JSON.parse(lines[0])).toThrow();
    expect(JSON.parse(lines[1])).toMatchObject({ kind: "exit", exit_code: 3 });
  });

  it("never truncates the file when a write fails, so another process's record survives", async () => {
    const actual = await vi.importActual<RealFs>("node:fs");
    writeFileSync(recordPath, '{"prior":true}\n', { mode: 0o600 });
    const failingWrite = (() => {
      throw new Error("disk full");
    }) as unknown as RealFs["writeSync"];
    vi.doMock("node:fs", () => ({
      ...actual,
      writeSync: failingWrite,
      default: { ...actual, writeSync: failingWrite },
    }));
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    appendCrashRecord("unhandled_rejection", 1, new TypeError("x"), "0.0.0");
    expect(readFileSync(recordPath, "utf8")).toBe('{"prior":true}\n');
  });
});

describe("crash record field reads", () => {
  it("reads a changing error code once, so what is stored is what was checked", async () => {
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    let reads = 0;
    const error = new Error("x");
    Object.defineProperty(error, "code", {
      get: () => (reads++ === 0 ? "ENOENT" : "PRIVATE_SECOND_READ"),
    });
    appendCrashRecord("unhandled_rejection", 1, error, "0.0.0");
    const raw = readFileSync(recordPath, "utf8");
    expect(raw).not.toContain("PRIVATE_SECOND_READ");
    expect(JSON.parse(raw.trim())).toMatchObject({ error_code: "ENOENT" });
    expect(reads).toBe(1);
  });
});
