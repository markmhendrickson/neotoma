import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  it("makes a single append attempt: a short write leaves an incomplete record and the next one starts on its own line", async () => {
    const actual = await vi.importActual<RealFs>("node:fs");
    let calls = 0;
    const shortWrite = ((fd: number, buffer: Buffer) => {
      calls += 1;
      return actual.writeSync(fd, buffer, 0, Math.min(buffer.length, 7));
    }) as RealFs["writeSync"];
    vi.doMock("node:fs", () => ({
      ...actual,
      writeSync: shortWrite,
      default: { ...actual, writeSync: shortWrite },
    }));
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    appendCrashRecord("exit", 4, new RangeError("x"), "0.0.0");
    expect(calls).toBe(1);
    vi.doUnmock("node:fs");
    vi.resetModules();
    const { appendCrashRecord: again } = await import("../../src/services/crash_record.js");
    again("exit", 3, undefined, "0.0.0");
    const lines = readFileSync(recordPath, "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(() => JSON.parse(lines[0])).toThrow();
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

describe("crash record locations", () => {
  it("keeps a location inside an install directory whose path contains a space, relative to it", async () => {
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    const root = path.resolve(__dirname, "..", "..");
    const dir = path.join(root, ".crash record space test");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "frame file.js");
    writeFileSync(file, "");
    try {
      const error = new TypeError("PRIVATE_MESSAGE");
      error.stack = `TypeError: PRIVATE_MESSAGE\n    at fn (${file}:12:3)\n    at ${root}/no such file.js:1:1`;
      appendCrashRecord("unhandled_rejection", 1, error, "0.0.0");
      const record = JSON.parse(readFileSync(recordPath, "utf8").trim());
      expect(record.frames).toEqual([".crash record space test/frame file.js:12:3"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("crash record attribution and scope", () => {
  it("does not record a frame from a dependency, even a real file", async () => {
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    const root = path.resolve(__dirname, "..", "..");
    const dir = path.join(root, "node_modules", ".crash-record-dep-test");
    mkdirSync(dir, { recursive: true });
    const dep = path.join(dir, "dep.js");
    writeFileSync(dep, "");
    try {
      const error = new TypeError("PRIVATE_MESSAGE");
      error.stack = `TypeError: PRIVATE_MESSAGE\n    at ${dep}:1:1\n    at ${path.join(root, "package.json").replace("package.json", "dist/actions.js")}:2:2`;
      appendCrashRecord("unhandled_rejection", 1, error, "0.0.0");
      const record = JSON.parse(readFileSync(recordPath, "utf8").trim());
      expect(record.frames).toEqual(["dist/actions.js:2:2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks every record with the process id and one run id", async () => {
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    appendCrashRecord("exit", 3, undefined, "0.0.0");
    const first = JSON.parse(readFileSync(recordPath, "utf8").trim());
    expect(first).toMatchObject({ pid: process.pid });
    expect(first.run_id).toMatch(/^[0-9a-f-]{36}$/);
    appendCrashRecord("exit", 4, undefined, "0.0.0");
    const lines = readFileSync(recordPath, "utf8").split("\n").filter(Boolean);
    expect(JSON.parse(lines[1]).run_id).toBe(first.run_id);
  });

  it("does not mark the exit line after_error when the error record was only partly written", async () => {
    const actual = await vi.importActual<RealFs>("node:fs");
    let calls = 0;
    const firstShort = ((fd: number, buffer: Buffer) => {
      calls += 1;
      return calls === 1
        ? actual.writeSync(fd, buffer, 0, Math.min(buffer.length, 7))
        : actual.writeSync(fd, buffer);
    }) as RealFs["writeSync"];
    vi.doMock("node:fs", () => ({
      ...actual,
      writeSync: firstShort,
      default: { ...actual, writeSync: firstShort },
    }));
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    appendCrashRecord("unhandled_rejection", 1, new TypeError("x"), "0.0.0");
    appendCrashRecord("exit", 1, undefined, "0.0.0");
    const lines = readFileSync(recordPath, "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1])).toMatchObject({ kind: "exit", after_error: false });
  });
});

describe("crash record location links", () => {
  it("does not record a frame whose file is only a link into the install directory", async () => {
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    const root = path.resolve(__dirname, "..", "..");
    const outside = path.join(dataDir, "outside file.js");
    writeFileSync(outside, "");
    const dir = path.join(root, ".crash record link test");
    mkdirSync(dir, { recursive: true });
    const link = path.join(dir, "linked.js");
    symlinkSync(outside, link);
    const real = path.join(dir, "real.js");
    writeFileSync(real, "");
    try {
      const error = new TypeError("PRIVATE_MESSAGE");
      error.stack = `TypeError: PRIVATE_MESSAGE\n    at ${link}:1:1\n    at ${real}:2:2`;
      appendCrashRecord("unhandled_rejection", 1, error, "0.0.0");
      const record = JSON.parse(readFileSync(recordPath, "utf8").trim());
      expect(record.frames).toEqual([".crash record link test/real.js:2:2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("crash record short writes of an error record", () => {
  async function shortWriteThenExit(missingBytes: number) {
    const actual = await vi.importActual<RealFs>("node:fs");
    let calls = 0;
    const firstShort = ((fd: number, buffer: Buffer) => {
      calls += 1;
      return calls === 1
        ? actual.writeSync(fd, buffer, 0, buffer.length - missingBytes)
        : actual.writeSync(fd, buffer);
    }) as RealFs["writeSync"];
    vi.doMock("node:fs", () => ({
      ...actual,
      writeSync: firstShort,
      default: { ...actual, writeSync: firstShort },
    }));
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    appendCrashRecord("unhandled_rejection", 1, new TypeError("x"), "0.0.0");
    appendCrashRecord("exit", 1, undefined, "0.0.0");
    return readFileSync(recordPath, "utf8").split("\n").filter(Boolean);
  }

  it("treats an error record that lacks only its final newline as complete", async () => {
    const lines = await shortWriteThenExit(1);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toMatchObject({ kind: "unhandled_rejection" });
    expect(JSON.parse(lines[1])).toMatchObject({ kind: "exit", after_error: true });
  });

  it("treats an error record that lost part of its JSON as incomplete", async () => {
    const lines = await shortWriteThenExit(2);
    expect(lines).toHaveLength(2);
    expect(() => JSON.parse(lines[0])).toThrow();
    expect(JSON.parse(lines[1])).toMatchObject({ kind: "exit", after_error: false });
  });
});

describe("crash record dependency links", () => {
  it("does not record a frame spelled under node_modules even when it links to a file elsewhere in the install tree", async () => {
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    const root = path.resolve(__dirname, "..", "..");
    const target = path.join(root, ".crash record dep link target");
    mkdirSync(target, { recursive: true });
    writeFileSync(path.join(target, "inside.js"), "");
    const modules = path.join(root, "node_modules");
    mkdirSync(modules, { recursive: true });
    const link = path.join(modules, ".crash-record-dep-link");
    symlinkSync(target, link);
    try {
      const error = new TypeError("PRIVATE_MESSAGE");
      error.stack = `TypeError: PRIVATE_MESSAGE\n    at ${link}/inside.js:1:1`;
      appendCrashRecord("unhandled_rejection", 1, error, "0.0.0");
      const record = JSON.parse(readFileSync(recordPath, "utf8").trim());
      expect(record.frames).toEqual([]);
    } finally {
      rmSync(link, { force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });
});

describe("crash record install-directory aliases", () => {
  it("does not record a frame written under an alias of the install directory", async () => {
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    const root = path.resolve(__dirname, "..", "..");
    const aliasDir = mkdtempSync(path.join(tmpdir(), "neotoma-crash-alias-"));
    const alias = path.join(aliasDir, "install alias");
    symlinkSync(root, alias);
    try {
      const error = new TypeError("PRIVATE_MESSAGE");
      error.stack = `TypeError: PRIVATE_MESSAGE\n    at ${alias}/src/services/crash_record.js:1:1\n    at ${alias}/node_modules/.bin/x.js:1:1`;
      appendCrashRecord("unhandled_rejection", 1, error, "0.0.0");
      const record = JSON.parse(readFileSync(recordPath, "utf8").trim());
      expect(record.frames).toEqual([]);
    } finally {
      rmSync(aliasDir, { recursive: true, force: true });
    }
  });
});
