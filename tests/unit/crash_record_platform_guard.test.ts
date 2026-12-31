import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const dataDir = mkdtempSync(path.join(tmpdir(), "neotoma-crash-guard-"));

vi.mock("../../src/config.js", () => ({ config: { dataDir } }));

afterEach(() => {
  vi.doUnmock("node:fs");
  vi.resetModules();
});

describe("crash record platform guard", () => {
  it("writes nothing where the platform has no O_NOFOLLOW", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const { O_NOFOLLOW: _removed, ...withoutNoFollow } = actual.constants;
    vi.doMock("node:fs", () => ({
      ...actual,
      constants: withoutNoFollow,
      default: { ...actual, constants: withoutNoFollow },
    }));
    const target = path.join(dataDir, "elsewhere.txt");
    writeFileSync(target, "untouched\n", { mode: 0o644 });
    symlinkSync(target, path.join(dataDir, "crash_log.jsonl"));
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    appendCrashRecord("unhandled_rejection", 1, new TypeError("x"), "0.0.0");
    expect(readFileSync(target, "utf8")).toBe("untouched\n");
    rmSync(path.join(dataDir, "crash_log.jsonl"), { force: true });
    appendCrashRecord("unhandled_rejection", 1, new TypeError("x"), "0.0.0");
    expect(() => readFileSync(path.join(dataDir, "crash_log.jsonl"), "utf8")).toThrow();
  });

  it("writes a record where O_NOFOLLOW exists", async () => {
    const { appendCrashRecord } = await import("../../src/services/crash_record.js");
    appendCrashRecord("unhandled_rejection", 1, new TypeError("x"), "0.0.0");
    const line = readFileSync(path.join(dataDir, "crash_log.jsonl"), "utf8").trim();
    expect(JSON.parse(line)).toMatchObject({
      kind: "unhandled_rejection",
      error_class: "TypeError",
    });
  });
});
