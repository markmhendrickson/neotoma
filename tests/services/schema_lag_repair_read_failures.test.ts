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
const { auditEntityType, repairEntityType } =
  await import("../../src/services/schema_lag_repair.js");

/** Every query on raw_fragments resolves to `{ data: null, error }`. */
function failFragmentReads() {
  const realFrom = db.from.bind(db);
  vi.spyOn(db, "from").mockImplementation(((table: string) => {
    if (table !== "raw_fragments") return realFrom(table);
    const failing: any = {
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve({ data: null, error: { message: "synthetic read failure" } }).then(
          resolve,
          reject
        ),
    };
    for (const m of ["select", "eq", "in", "or", "is", "not"]) failing[m] = () => failing;
    return failing;
  }) as any);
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
});
