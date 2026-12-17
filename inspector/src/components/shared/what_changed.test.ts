import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { WhatChanged } from "./what_changed";
import type { Observation } from "@/types/api";

const observations: Observation[] = [
  { id: "obs_later", entity_id: "ent_followup", entity_type: "follow_up", observed_at: "2026-06-12T10:00:00Z", source_id: "src_email", source: "Later email", fields: { follow_up_date: "2026-06-20" } },
  { id: "obs_first", entity_id: "ent_followup", entity_type: "follow_up", observed_at: "2026-06-10T10:00:00Z", source_id: "src_note", source: "Original note", fields: { follow_up_date: "2026-06-15" } },
];

describe("WhatChanged", () => {
  it("shows the previously effective priority value, not an intervening lower-priority write", () => {
    const history: Observation[] = [
      { ...observations[0], id: "obs_c", observed_at: "2026-06-12T10:00:00Z", source_priority: 10, fields: { status: "C" } },
      { ...observations[0], id: "obs_b", observed_at: "2026-06-11T10:00:00Z", source_priority: 1, fields: { status: "B" } },
      { ...observations[0], id: "obs_a", observed_at: "2026-06-10T10:00:00Z", source_priority: 10, fields: { status: "A" } },
    ];
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(WhatChanged, {
      snapshot: { status: "C" }, provenance: { status: "obs_c" }, observations: history,
      mergePolicies: { status: { strategy: "highest_priority" } },
    })));
    expect(html).toContain("Earlier");
    expect(html).toContain(">A<");
    expect(html).not.toContain(">B<");
  });

  it("shows the prior effective array for multi-contributor provenance", () => {
    const history: Observation[] = [
      { ...observations[0], id: "obs_b", observed_at: "2026-06-12T10:00:00Z", source_priority: 0, fields: { tags: ["b"] } },
      { ...observations[0], id: "obs_a", observed_at: "2026-06-10T10:00:00Z", source_priority: 0, fields: { tags: ["a"] } },
    ];
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(WhatChanged, {
      snapshot: { tags: ["b", "a"] }, provenance: { tags: "obs_b,obs_a" }, observations: history,
      mergePolicies: { tags: { strategy: "merge_array" } },
    })));
    expect(html).toContain("What changed");
    expect(html).toContain("Earlier");
    expect(html).toMatch(/Earlier<\/span>[^]*?>a<\/span>/);
    expect(html).toContain('href="/sources/src_email"');
  });

  it("does not claim an earlier value when the policy cannot be replayed safely", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(WhatChanged, {
      snapshot: { follow_up_date: "2026-06-20" }, provenance: { follow_up_date: "obs_later" }, observations,
      mergePolicies: { follow_up_date: { strategy: "merge_array_by_key", key_field: "id" } },
    })));
    expect(html).not.toContain(">Earlier</span>");
    expect(html).toContain("Earlier value cannot be verified from this record");
    expect(html).toContain("2026-06-20");
    expect(html).toContain('href="/sources/src_email"');
  });
  it("puts the current date, earlier date, and changing source together for presentation", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null,
      createElement("div", { style: { width: 1280, height: 720 } }, createElement(WhatChanged, {
        snapshot: { follow_up_date: "2026-06-20" },
        provenance: { follow_up_date: "obs_later" },
        observations,
        entityType: "follow_up",
      })),
    ));
    expect(html).toContain('style="width:1280px;height:720px"');
    expect(html).toContain("2026-06-20");
    expect(html).toContain("2026-06-15");
    expect(html).toContain('href="/sources/src_email"');
    expect(html).toContain("Later email");
    expect(html).toContain("What changed");
    expect(html).toContain("sm:grid-cols");
    expect(html).not.toContain("append-only");
  });
});
