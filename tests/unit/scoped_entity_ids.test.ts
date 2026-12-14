/**
 * `scopedEntityIdsSubquery` (src/repositories/sqlite/scoped_entity_ids.ts): the
 * SQL that decides which entity ids a type-limited retrieve grant may see in a
 * list read. These cases run the recursive merge-chain branch against a real
 * SQLite engine, covering the fail-closed rules: a cycle, a chain past the
 * depth cap, an unresolvable or foreign entity and a disallowed link all
 * exclude the id; a chain that ends within the cap with every type allowed, an
 * allowed type never merged and a merge into an allowed type include it.
 *
 * The table is a minimal copy of `entities` (id, user_id, entity_type,
 * merged_to_entity_id), without the NOT NULL on `entity_type`, so the NULL-type
 * case is exercised rather than assumed.
 */

import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { scopedEntityIdsSubquery } from "../../src/repositories/sqlite/scoped_entity_ids.js";
import { MAX_ATTACHMENT_RESOLUTION_DEPTH } from "../../src/services/attachment_resolution.js";

type Statement = { run: (...args: unknown[]) => void; all: (...args: unknown[]) => unknown[] };
type Database = {
  exec: (sql: string) => void;
  prepare: (sql: string) => Statement;
  close: () => void;
};
const BetterSqlite = createRequire(import.meta.url)("better-sqlite3") as new (
  path: string
) => Database;

const ME = "user-me";
const OTHER = "user-other";
const MAX = MAX_ATTACHMENT_RESOLUTION_DEPTH;

describe("scopedEntityIdsSubquery", () => {
  let sqlite: Database;

  beforeEach(() => {
    sqlite = new BetterSqlite(":memory:");
    sqlite.exec(
      `CREATE TABLE entities (id TEXT PRIMARY KEY, user_id TEXT, entity_type TEXT, merged_to_entity_id TEXT)`
    );
  });
  afterEach(() => sqlite.close());

  function add(
    id: string,
    type: string | null,
    mergedTo: string | null = null,
    userId: string = ME
  ): void {
    sqlite
      .prepare(
        "INSERT INTO entities (id, user_id, entity_type, merged_to_entity_id) VALUES (?, ?, ?, ?)"
      )
      .run(id, userId, type, mergedTo);
  }

  /** A chain of `count` entities `<prefix>0 -> <prefix>1 -> ...`; the last is not merged. */
  function chain(prefix: string, count: number, type = "task"): string[] {
    const ids = Array.from({ length: count }, (_, i) => `${prefix}${i}`);
    ids.forEach((id, i) => add(id, type, i + 1 < count ? ids[i + 1] : null));
    return ids;
  }

  function allowed(
    types: string[] = ["task"],
    userId: string = ME,
    maxDepth: number = MAX
  ): string[] {
    const { sql, values } = scopedEntityIdsSubquery(userId, types, maxDepth);
    const rows = sqlite
      .prepare(`SELECT id FROM entities WHERE id IN ${sql} ORDER BY id`)
      .all(...values) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  it("includes an allowed type that was never merged, and excludes a disallowed one", () => {
    add("t", "task");
    add("c", "contact");
    expect(allowed()).toEqual(["t"]);
  });

  it("includes an id merged into an allowed type, the survivor too", () => {
    add("survivor", "task");
    add("alias", "task", "survivor");
    expect(allowed()).toEqual(["alias", "survivor"]);
  });

  it("excludes an id merged into a disallowed type, and one merged through a disallowed intermediate", () => {
    add("contact", "contact");
    add("toContact", "task", "contact");
    add("end", "task");
    add("middle", "contact", "end");
    add("viaMiddle", "task", "middle");
    expect(allowed()).toEqual(["end"]);
  });

  it("excludes both entities of a two-entity merge cycle, even with every type allowed", () => {
    add("a", "task", "b");
    add("b", "task", "a");
    expect(allowed(["task"])).toEqual([]);
    expect(allowed(["task", "contact"])).toEqual([]);
  });

  it("excludes an entity merged into itself", () => {
    add("loop", "task", "loop");
    expect(allowed()).toEqual([]);
  });

  it("excludes an id that feeds into a cycle", () => {
    add("a", "task", "b");
    add("b", "task", "a");
    add("feeder", "task", "a");
    expect(allowed()).toEqual([]);
  });

  describe("the depth cap", () => {
    // The resolver reads at most MAX entities (so MAX - 1 merge links) and reports
    // anything longer as truncated; the SQL has the same boundary.
    it(`includes a chain of ${MAX} entities (${MAX - 1} links) and excludes one of ${MAX + 1}`, () => {
      const within = chain("w", MAX);
      const beyond = chain("b", MAX + 1);
      const got = allowed();
      for (const id of within) expect(got, id).toContain(id);
      // Every entity of the over-long chain still reaches the end within the cap
      // except those too far from it: the first one(s) are excluded.
      expect(got).not.toContain(beyond[0]);
      expect(got).toContain(beyond[1]);
    });

    it("excludes a chain of MAX + 1 links when every type is allowed", () => {
      const ids = chain("d", MAX + 2, "task");
      expect(allowed(["task", "contact"])).not.toContain(ids[0]);
      expect(allowed(["task", "contact"])).toContain(ids[ids.length - 1]);
    });

    it("honours the depth it is given", () => {
      chain("s", 4);
      expect(allowed(["task"], ME, 4)).toContain("s0");
      expect(allowed(["task"], ME, 3)).not.toContain("s0");
      expect(allowed(["task"], ME, 3)).toContain("s1");
    });
  });

  it("excludes an entity whose type is NULL, alone or on a chain", () => {
    add("noType", null);
    add("end", "task");
    add("blankMiddle", null, "end");
    add("viaBlank", "task", "blankMiddle");
    add("blankOrigin", null, "end");
    expect(allowed()).toEqual(["end"]);
  });

  describe("another user's entities", () => {
    it("never qualify", () => {
      add("theirs", "task", null, OTHER);
      add("mine", "task");
      expect(allowed()).toEqual(["mine"]);
      expect(allowed(["task"], OTHER)).toEqual(["theirs"]);
    });

    it("exclude a chain that crosses users, in either direction", () => {
      add("foreign", "task", null, OTHER);
      add("mineIntoTheirs", "task", "foreign");
      add("theirsStart", "task", "mineEnd", OTHER);
      add("mineEnd", "task");
      expect(allowed()).toEqual(["mineEnd"]);
    });
  });

  it("excludes an id whose merge target does not exist (a missing hop)", () => {
    add("orphan", "task", "gone");
    add("viaOrphan", "task", "orphan");
    add("fine", "task");
    expect(allowed()).toEqual(["fine"]);
  });

  it("treats an empty-string merge link as no link, as the resolver does", () => {
    add("blank", "task", "");
    add("blankContact", "contact", "");
    add("pointsAtBlank", "task", "blank");
    expect(allowed()).toEqual(["blank", "pointsAtBlank"]);
  });

  it("returns no rows for an empty types list", () => {
    add("t", "task");
    add("alias", "task", "t");
    expect(allowed([])).toEqual([]);
    expect(scopedEntityIdsSubquery(ME, [], MAX).values).toEqual([]);
  });

  it("binds every value positionally, in placeholder order", () => {
    const { sql, values } = scopedEntityIdsSubquery(ME, ["task", "note"], 5);
    expect(sql.match(/\?/g)).toHaveLength(values.length);
    expect(values).toEqual([ME, "task", "note", "task", "note", ME, "task", "note", ME, 4]);
  });
});
