import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const schemaState = vi.hoisted(() => ({ failed: false }));
const observationState = vi.hoisted(() => ({ failed: false, fetching: false }));
const row = { entity_id: "ent_test", entity_type: "note", snapshot: {} as Record<string, unknown> };
row.snapshot = { status: "B" };
const history = { observations: [
  { id: "one", entity_id: "ent_test", entity_type: "note", observed_at: "2026-01-01T00:00:00Z", fields: { status: "A" as string | null }, source_id: "src_one" },
  { id: "two", entity_id: "ent_test", entity_type: "note", observed_at: "2026-01-02T00:00:00Z", fields: { status: "B" as string | null }, source_id: "src_two" },
], total: 2 };

vi.mock("@/hooks/use_entities", () => ({
  useEntityById: () => ({ data: row, isSuccess: true }),
  useEntityObservations: () => ({ data: history, isSuccess: !observationState.failed, isError: observationState.failed, isFetching: observationState.fetching }),
  useEntityRelationships: () => ({ data: { relationships: [] }, isSuccess: true }),
}));
vi.mock("@/hooks/use_schemas", () => ({
  useSchemaByType: () => schemaState.failed
    ? { isError: true, error: new Error("schema unavailable") }
    : { isSuccess: true, data: { entity_type: "note", schema_definition: { fields: { status: { type: "string" } } } } },
}));
vi.mock("@/hooks/use_agents", () => ({ useAgentGrants: () => ({ data: { grants: [] } }) }));
vi.mock("@/hooks/use_timeline", () => ({ useEntityWorldTimeEvents: () => ({ data: { events: [], total: 0 } }) }));
vi.mock("@/hooks/use_mutations", () => ({
  useDeleteEntity: () => ({}), useRestoreEntity: () => ({}), useMergeEntities: () => ({}),
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useQueries: () => [],
}));
vi.mock("@/components/layout/page_shell", () => ({
  PageShell: ({ children }: { children: ReactNode }) => createElement("main", null, children),
}));
vi.mock("@/components/shared/entity_overview_card", () => ({
  EntityOverviewCard: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  EntityOverviewStatsRow: () => null, MergedIntoPill: () => null,
}));
vi.mock("@/components/shared/snapshot_field_list", () => ({ SnapshotFieldList: () => null, RawFragmentsFieldList: () => null }));
vi.mock("@/components/shared/entity_history_sections", () => ({ ObservationHistorySection: () => null, WorldTimeEventsSection: () => null }));
vi.mock("@/components/shared/relationship_panel", () => ({ RelationshipPanel: () => null }));
vi.mock("@/components/shared/entity_detail_actions_menu", () => ({ EntityDetailActionsMenu: () => null }));
vi.mock("@/components/shared/copy_id_button", () => ({ CopyIdButton: () => null }));
vi.mock("@/components/shared/attribution_card", () => ({ AttributionCard: () => null }));

import EntityDetailPage from "./entity_detail";

function renderPage(): string {
  return renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: ["/entities/ent_test"] },
    createElement(Routes, null, createElement(Route, { path: "/entities/:segment", element: createElement(EntityDetailPage) }))));
}

describe("entity page change comparison", () => {
  it("renders after schema success and hides the comparison on schema load failure", () => {
    schemaState.failed = false;
    expect(renderPage()).toContain("What changed");
    schemaState.failed = true;
    const failed = renderPage();
    expect(failed).toContain("Could not load schema for change comparison.");
    expect(failed).not.toContain("What changed");
  });

  it("hides comparisons when the observation response is incomplete", () => {
    schemaState.failed = false;
    history.total = 3;
    expect(renderPage()).not.toContain("What changed");
    history.total = 2;
  });

  it("shows a latest clear when the entity snapshot omits the cleared field", () => {
    row.snapshot = {};
    history.observations[1].fields.status = null;
    expect(renderPage()).toMatch(/Current: <\/span><div[^>]*><span[^>]*>not set<\/span>/);
    row.snapshot = { status: "B" };
    history.observations[1].fields.status = "B";
  });

  it("hides a successful comparison after the observation refresh fails with cached data", () => {
    observationState.failed = false;
    expect(renderPage()).toContain("What changed");
    observationState.failed = true;
    expect(renderPage()).not.toContain("What changed");
    observationState.failed = false;
  });

  it("hides the cached comparison during an observation refresh", () => {
    observationState.fetching = true;
    expect(renderPage()).not.toContain("What changed");
    observationState.fetching = false;
  });
});
