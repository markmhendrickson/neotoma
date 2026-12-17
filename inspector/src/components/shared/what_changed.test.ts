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
