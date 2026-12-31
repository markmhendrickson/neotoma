import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { latestWriteChanges, WhatChanged } from "./what_changed";
import type { EntitySchema, Observation } from "@/types/api";

const schema: EntitySchema = {
  entity_type: "note",
  schema_definition: { fields: {
    status: { type: "string" },
    priority: { type: "string" },
    converted: { type: "string", converters: ["trim"] },
    tags: { type: "array" },
  } },
  reducer_config: { merge_policies: { priority: { strategy: "highest_priority" }, tags: { strategy: "merge_array" } } },
};

function write(id: string, value: unknown, day: number, extra: Partial<Observation> = {}): Observation {
  return {
    id, entity_id: "ent_test", entity_type: "note",
    observed_at: `2026-01-${String(day).padStart(2, "0")}T12:00:00Z`,
    fields: { status: value }, source_id: `src_${id}`,
    ...extra,
  };
}

describe("latest-write change comparison", () => {
  it("compares a new value with the preceding clear", () => {
    const changes = latestWriteChanges({ status: "B" }, schema, [
      write("first", "A", 1), write("clear", null, 2), write("last", "B", 3),
    ]);
    expect(changes).toEqual([{ field: "status", current: "B", earlier: null,
      observedAt: "2026-01-03T12:00:00Z", sourceId: "src_last" }]);
    const html = renderToStaticMarkup(createElement(MemoryRouter, null,
      createElement(WhatChanged, { changes, entityId: "ent_test" })));
    expect(html).toContain("not set");
    expect(html).not.toContain(">A<");
  });

  it("shows a latest clear instead of the stale current value", () => {
    const changes = latestWriteChanges({}, schema, [
      write("first", "A", 1), write("clear", null, 2),
    ]);
    expect(changes).toEqual([{ field: "status", current: null, earlier: "A",
      observedAt: "2026-01-02T12:00:00Z", sourceId: "src_clear" }]);
    const html = renderToStaticMarkup(createElement(MemoryRouter, null,
      createElement(WhatChanged, { changes, entityId: "ent_test" })));
    expect(html).toMatch(/Current: <\/span><div[^>]*><span[^>]*>not set<\/span>/);
  });

  it("omits a comparison when the snapshot disagrees with the latest write", () => {
    const observations = [write("first", "A", 1), write("clear", null, 2)];
    expect(latestWriteChanges({ status: "A" }, schema, observations)).toEqual([]);
    expect(latestWriteChanges({}, schema, [write("first", "A", 1), write("last", "B", 2)])).toEqual([]);
  });

  it("keeps the plain A then B comparison", () => {
    expect(latestWriteChanges({ status: "B" }, schema, [
      write("first", "A", 1), write("last", "B", 2),
    ])).toEqual([{ field: "status", current: "B", earlier: "A",
      observedAt: "2026-01-02T12:00:00Z", sourceId: "src_last" }]);
  });

  it("attributes A, B, B to the first B and renders current, earlier, time and source", () => {
    const changes = latestWriteChanges({ status: "B" }, schema, [
      write("three", "B", 3), write("one", "A", 1), write("two", "B", 2),
    ]);
    expect(changes).toEqual([{ field: "status", current: "B", earlier: "A",
      observedAt: "2026-01-02T12:00:00Z", sourceId: "src_two" }]);
    const html = renderToStaticMarkup(createElement(MemoryRouter, null,
      createElement(WhatChanged, { changes, entityId: "ent_test" })));
    expect(html).toContain("What changed");
    expect(html).toContain("Current:");
    expect(html).toContain("Earlier:");
    expect(html).toContain("/sources/src_two");
  });

  it("keeps a correction authoritative over later ordinary writes", () => {
    const correction = write("correction", "B", 2, {
      source_id: null, observation_source: null, source_priority: 1000,
      specificity_score: 1,
    });
    expect(latestWriteChanges({ status: "B" }, schema, [
      write("initial", "A", 1), correction, write("later", "C", 3),
    ])).toEqual([{ field: "status", current: "B", earlier: "A",
      observedAt: correction.observed_at, sourceId: null }]);
  });

  it("accepts an explicit last_write policy and a synthetic follow-up date", () => {
    const dateSchema: EntitySchema = {
      entity_type: "follow_up",
      schema_definition: { fields: { follow_up_date: { type: "date" } } },
      reducer_config: { merge_policies: { follow_up_date: { strategy: "last_write" } } },
    };
    const observations = [
      write("first", "unused", 1, { fields: { follow_up_date: "2026-02-12" } }),
      write("second", "unused", 2, { fields: { follow_up_date: "2026-02-19" } }),
    ];
    expect(latestWriteChanges({ follow_up_date: "2026-02-19" }, dateSchema, observations))
      .toEqual([{ field: "follow_up_date", current: "2026-02-19", earlier: "2026-02-12",
        observedAt: observations[1].observed_at, sourceId: "src_second" }]);
  });

  it("omits other policies, converters, arrays and written-once fields", () => {
    const observations = [
      write("one", "A", 1, { fields: { status: "A", priority: "A", converted: "A", tags: ["A"] } }),
      write("two", "B", 2, { fields: { status: "B", priority: "B", converted: "B", tags: ["B"] } }),
    ];
    expect(latestWriteChanges({ status: "B", priority: "B", converted: "B", tags: ["A", "B"] }, schema, observations)
      .map((change) => change.field)).toEqual(["status"]);
    expect(latestWriteChanges({ status: "A" }, schema, [write("one", "A", 1)])).toEqual([]);
  });

  it("omits unchanged fields and ambiguous or missing timestamps", () => {
    expect(latestWriteChanges({ status: "A" }, schema, [write("one", "A", 1), write("two", "A", 2)])).toEqual([]);
    expect(latestWriteChanges({ status: "B" }, schema, [write("one", "A", 1), write("two", "B", 1)])).toEqual([]);
    expect(latestWriteChanges({ status: "B" }, schema, [write("one", "A", 1), write("two", "B", 2, { observed_at: undefined })])).toEqual([]);
  });

  it("omits a card when nothing qualifies", () => {
    expect(renderToStaticMarkup(createElement(WhatChanged, { changes: [], entityId: "ent_test" }))).toBe("");
  });
});
