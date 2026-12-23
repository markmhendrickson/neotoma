/**
 * The schema lag audit and repair treat an unreadable raw_fragments read as an
 * unknown outcome, never as "nothing found": the audit throws and the repair
 * returns an error, so the queue processor cannot record the job completed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/services/schema_registry.js", () => ({
  schemaRegistry: {
    loadActiveSchema: vi.fn(async () => ({
      schema_version: "1",
      schema_definition: { fields: { synthetic_field: { type: "string" } } },
    })),
  },
}));

const { db } = await import("../../src/db.js");
const { auditAll, auditEntityType, repairEntityType } =
  await import("../../src/services/schema_lag_repair.js");

/** Every query on raw_fragments resolves to `result`. */
function stubFragmentReads(result: { data: unknown; error: unknown }) {
  const realFrom = db.from.bind(db);
  vi.spyOn(db, "from").mockImplementation(((table: string) => {
    if (table !== "raw_fragments") return realFrom(table);
    const failing: any = {
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(result).then(resolve, reject),
    };
    for (const m of ["select", "eq", "in", "or", "is", "not"]) failing[m] = () => failing;
    return failing;
  }) as any);
}

/** Every query on raw_fragments resolves to `{ data: null, error }`. */
function failFragmentReads() {
  stubFragmentReads({ data: null, error: { message: "synthetic read failure" } });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("schema lag repair read failures", () => {
  it("auditEntityType throws on an unreadable fragment read", async () => {
    failFragmentReads();
    await expect(auditEntityType("example", null)).rejects.toThrow(
      /raw_fragments audit read failed for example: synthetic read failure/
    );
  });

  it("repairEntityType reports an error on an unreadable fragment read", async () => {
    failFragmentReads();
    const result = await repairEntityType("example", null, "run-1", ["synthetic_field"]);
    expect(result.inserted).toBe(0);
    expect(result.errors).toEqual([
      "raw_fragments repair read failed for example: synthetic read failure",
    ]);
  });

  it("auditAll throws on an unreadable fragment read instead of reporting an empty audit", async () => {
    failFragmentReads();
    await expect(auditAll()).rejects.toThrow(
      /raw_fragments audit read failed: synthetic read failure/
    );
  });

  it("auditAll returns an empty audit on a clean empty read", async () => {
    stubFragmentReads({ data: [], error: null });
    await expect(auditAll()).resolves.toEqual([]);
  });
});
