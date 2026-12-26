/**
 * `neotoma db repair-schema-lag` must not report "nothing to repair" when the
 * audit read fails: it prints an error and exits non-zero. A clean empty
 * audit still reports nothing to repair.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";

const auditAll = vi.fn();
const repairAll = vi.fn();

vi.mock("../../src/services/schema_lag_repair.js", () => ({
  auditAll,
  repairAll,
  rollbackRun: vi.fn(),
}));

const { registerDbCommand } = await import("../../src/cli/commands/db.js");

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

async function runRepair(
  args: string[] = ["--dry-run"]
): Promise<{ stdout: string; stderr: string; exitCode?: number }> {
  let stdout = "";
  let stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as any);
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  }) as any);
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitCalled(code);
  }) as any);

  const program = new Command();
  program.exitOverride();
  registerDbCommand(program, { resolveDbPath: async () => "/unused" });
  let exitCode: number | undefined;
  try {
    await program.parseAsync(["node", "neotoma", "db", "repair-schema-lag", ...args]);
  } catch (err) {
    if (!(err instanceof ExitCalled)) throw err;
    exitCode = err.code;
  }
  vi.restoreAllMocks();
  return { stdout, stderr, exitCode };
}

afterEach(() => {
  vi.restoreAllMocks();
  auditAll.mockReset();
  repairAll.mockReset();
});

describe("db repair-schema-lag audit failure", () => {
  it("prints an error and exits non-zero when the audit read fails", async () => {
    auditAll.mockRejectedValue(new Error("raw_fragments audit read failed: synthetic"));
    const { stdout, stderr, exitCode } = await runRepair();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("audit failed");
    expect(stderr).toContain("raw_fragments audit read failed: synthetic");
    expect(stdout).not.toContain("Nothing to repair");
    expect(repairAll).not.toHaveBeenCalled();
  });

  it("still reports nothing to repair on a clean empty audit", async () => {
    auditAll.mockResolvedValue([]);
    const { stdout, stderr, exitCode } = await runRepair();
    expect(exitCode).toBeUndefined();
    expect(stdout).toContain("Nothing to repair");
    expect(stderr).toBe("");
  });

  it("reports an incomplete repair and exits non-zero when a repair step failed after a good audit", async () => {
    auditAll.mockResolvedValue([
      { entity_type: "example", misfiled_fields: ["a"], fragment_count: 1 },
    ]);
    repairAll.mockResolvedValue({
      run_id: "run-1",
      repaired_entity_types: 0,
      inserted_observations: 0,
      recomputed_snapshots: 0,
      errors: ["example: fragment read failed: synthetic"],
    });
    const { stdout, exitCode } = await runRepair([]);
    expect(exitCode).toBe(1);
    expect(stdout).toContain("Repair incomplete");
    expect(stdout).not.toContain("Repair complete");
    expect(stdout).toContain("fragment read failed: synthetic");
  });

  it("reports complete and exits zero when the repair finished without errors", async () => {
    auditAll.mockResolvedValue([
      { entity_type: "example", misfiled_fields: ["a"], fragment_count: 1 },
    ]);
    repairAll.mockResolvedValue({
      run_id: "run-2",
      repaired_entity_types: 1,
      inserted_observations: 1,
      recomputed_snapshots: 1,
      errors: [],
    });
    const { stdout, exitCode } = await runRepair([]);
    expect(exitCode).toBeUndefined();
    expect(stdout).toContain("Repair complete");
  });
});
