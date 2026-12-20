/**
 * The adapter's update path reports how many rows it changed, so a conditional
 * update can tell whether it applied, and its lt filter compares numerically.
 * Runs against a real SQLite table through the real query builder.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { AsyncSqliteDatabase } from "../sqlite_driver.js";
import type { DbDatabase } from "../../db/driver.js";

const state = vi.hoisted(() => ({ database: null as DbDatabase | null }));

vi.mock("../../db/connection.js", () => ({
  getDb: async () => state.database,
  clearDbCache: () => {},
}));

const { createLocalDbClient } = await import("../local_db_adapter.js");

let dir = "";

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "neotoma-adapter-count-"));
  state.database = new AsyncSqliteDatabase(path.join(dir, "adapter.db"));
  await state.database
    .prepare(
      `CREATE TABLE auto_enhancement_queue (
        id TEXT PRIMARY KEY, entity_type TEXT, fragment_key TEXT, retry_count INTEGER, status TEXT)`
    )
    .run();
});

afterAll(async () => {
  await state.database?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await state.database!.prepare("DELETE FROM auto_enhancement_queue").run();
  await state
    .database!.prepare(
      "INSERT INTO auto_enhancement_queue (id, entity_type, fragment_key, retry_count, status) VALUES (?, ?, ?, ?, ?)"
    )
    .run("row-1", "example", "synthetic_field", 9, "pending");
});

async function statusOf(id: string) {
  const row = (await state
    .database!.prepare("SELECT status FROM auto_enhancement_queue WHERE id = ?")
    .get(id)) as { status: string } | undefined;
  return row?.status;
}

describe("local db adapter update count", () => {
  it("reports count 1 when the filter matches a row", async () => {
    const result = await createLocalDbClient()
      .from("auto_enhancement_queue")
      .update({ status: "processing" })
      .eq("id", "row-1")
      .eq("status", "pending");

    expect(result.error).toBeNull();
    expect(result.count).toBe(1);
    expect(await statusOf("row-1")).toBe("processing");
  });

  it("reports count 0 when the filter matches no row", async () => {
    const result = await createLocalDbClient()
      .from("auto_enhancement_queue")
      .update({ status: "processing" })
      .eq("id", "row-1")
      .eq("status", "failed");

    expect(result.error).toBeNull();
    expect(result.count).toBe(0);
    expect(await statusOf("row-1")).toBe("pending");
  });

  it("compares lt numerically, so 9 lt 10 matches", async () => {
    const viaLt = await createLocalDbClient()
      .from("auto_enhancement_queue")
      .update({ status: "processing" })
      .eq("id", "row-1")
      .lt("retry_count", 10);
    expect(viaLt.count).toBe(1);

    const viaOr = await createLocalDbClient()
      .from("auto_enhancement_queue")
      .select("id")
      .or("retry_count.lt.10");
    expect(viaOr.error).toBeNull();
    expect(viaOr.data).toEqual([{ id: "row-1" }]);

    const notBelow = await createLocalDbClient()
      .from("auto_enhancement_queue")
      .select("id")
      .lt("retry_count", 9);
    expect(notBelow.data).toEqual([]);
  });
});
