/**
 * Coverage guard for the opt-in agent-grant retrieve scope: every REST
 * operation in openapi.yaml and every MCP tool must carry a retrieve-scope
 * classification (src/shared/retrieve_scope_classification.ts), so a new
 * read cannot be added without a decision.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NEOTOMA_TOOL_NAMES } from "../../src/tool_definitions.js";
import {
  MCP_TOOL_TO_OPERATION_ID,
  OPENAPI_OPERATION_MAPPINGS,
} from "../../src/shared/contract_mappings.js";
import {
  FULL_SCOPE_REST_ROUTES,
  MCP_ONLY_TOOL_RETRIEVE_CLASS,
  MCP_RESOURCE_RETRIEVE_CLASS,
  OPERATION_RETRIEVE_CLASS,
  findUnclassified,
  fullScopeOperationForRequest,
  retrieveGateTargetForRequest,
  retrieveClassForTool,
  retrieveClassForResource,
} from "../../src/shared/retrieve_scope_classification.js";

function openApiOperationIds(): string[] {
  const text = readFileSync(path.join(process.cwd(), "openapi.yaml"), "utf8");
  const ids: string[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^ {6}operationId:\s*([A-Za-z0-9_]+)\s*$/);
    if (m) ids.push(m[1]);
  }
  return ids;
}

describe("retrieve scope coverage guard", () => {
  const operationIds = openApiOperationIds();
  const tools = [...NEOTOMA_TOOL_NAMES];

  it("reads a non-empty operation list from openapi.yaml", () => {
    expect(operationIds.length).toBeGreaterThan(50);
    expect(operationIds).toContain("queryEntities");
  });

  it("classifies every openapi.yaml operation and every MCP tool", () => {
    expect(findUnclassified(operationIds, tools)).toEqual({ operations: [], tools: [] });
  });

  it("classifies every resources/read handler kind and leaves unknown kinds for the default gate", () => {
    const server = readFileSync(path.join(process.cwd(), "src/server.ts"), "utf8");
    const handler = server
      .split("setRequestHandler(ReadResourceRequestSchema")[1]
      ?.split("private async retrieveFileUrl")[0];
    expect(handler).toBeDefined();
    const kinds = Array.from(handler!.matchAll(/case "([a-z_]+)":/g), (match) => match[1]);
    expect(kinds.length).toBeGreaterThan(10);
    expect(kinds.filter((kind) => !retrieveClassForResource(kind))).toEqual([]);
    expect(
      Object.keys(MCP_RESOURCE_RETRIEVE_CLASS).filter((kind) => !kinds.includes(kind))
    ).toEqual([]);
    expect(retrieveClassForResource("future_resource_kind")).toBeUndefined();
    expect(handler).toContain("enforceFullRetrieveScope(`resources/read ${parsed.type}`)");
  });

  it("fails on a deliberately unclassified operation and tool", () => {
    const result = findUnclassified(
      [...operationIds, "listSomethingNewWithEntityData"],
      [...tools, "list_something_new"]
    );
    expect(result.operations).toEqual(["listSomethingNewWithEntityData"]);
    expect(result.tools).toEqual(["list_something_new"]);
  });

  it("keeps no stale classification entries", () => {
    const known = new Set(operationIds);
    expect(Object.keys(OPERATION_RETRIEVE_CLASS).filter((id) => !known.has(id))).toEqual([]);
    const toolSet = new Set<string>(tools);
    expect(Object.keys(MCP_ONLY_TOOL_RETRIEVE_CLASS).filter((t) => !toolSet.has(t))).toEqual([]);
    // An MCP-only entry must not shadow an operation mapping.
    expect(
      Object.keys(MCP_ONLY_TOOL_RETRIEVE_CLASS).filter((t) => MCP_TOOL_TO_OPERATION_ID[t])
    ).toEqual([]);
  });

  it("gives every exempt entry a reason", () => {
    for (const entry of [
      ...Object.values(OPERATION_RETRIEVE_CLASS),
      ...Object.values(MCP_ONLY_TOOL_RETRIEVE_CLASS),
    ]) {
      expect(entry.reason.length).toBeGreaterThan(0);
    }
  });

  it("derives REST gate routes and MCP tool classes from the same contract mappings", () => {
    const fullOps = Object.entries(OPERATION_RETRIEVE_CLASS)
      .filter(([, e]) => e.class === "read_full_scope")
      .map(([id]) => id)
      .sort();
    const mapped = new Set(OPENAPI_OPERATION_MAPPINGS.map((m) => m.operationId));
    expect(fullOps.filter((id) => !mapped.has(id))).toEqual([]);
    expect(FULL_SCOPE_REST_ROUTES.map((r) => r.operationId).sort()).toEqual(fullOps);
    for (const [tool, operationId] of Object.entries(MCP_TOOL_TO_OPERATION_ID)) {
      expect(retrieveClassForTool(tool)).toBe(OPERATION_RETRIEVE_CLASS[operationId]);
    }
  });

  it("matches gate routes case-insensitively and with a trailing slash", () => {
    expect(fullScopeOperationForRequest("GET", "/sources")).toBe("listSources");
    expect(fullScopeOperationForRequest("GET", "/Sources/")).toBe("listSources");
    expect(fullScopeOperationForRequest("get", "/AGENTS/GRANTS")).toBe("listAgentGrants");
    expect(fullScopeOperationForRequest("GET", "/relationships/abc")).toBe("getRelationshipById");
    expect(fullScopeOperationForRequest("HEAD", "/sources")).toBe("listSources");
    expect(fullScopeOperationForRequest("GET", "/entities")).toBeNull();
    expect(fullScopeOperationForRequest("POST", "/relationships")).toBeNull();
    expect(fullScopeOperationForRequest("GET", "/relationshipsx")).toBeNull();
  });

  it("the relationship, timeline and recent-change lists narrow instead of needing a * grant", () => {
    for (const operationId of [
      "listRelationships",
      "listRelationshipsForEntity",
      "getEntityRelationships",
      "listTimeline",
      "getRecordActivity",
    ]) {
      expect(OPERATION_RETRIEVE_CLASS[operationId]?.class, operationId).toBe("read_scoped");
    }
    expect(OPERATION_RETRIEVE_CLASS.getTimelineById?.class).toBe("read_entity");
    for (const [method, path] of [
      ["GET", "/relationships"],
      ["GET", "/Relationships/"],
      ["GET", "/entities/ent_x/relationships"],
      ["POST", "/list_relationships"],
      ["GET", "/timeline"],
      ["GET", "/timeline/evt_x"],
      ["GET", "/RECORD_ACTIVITY"],
    ] as const) {
      expect(fullScopeOperationForRequest(method, path), `${method} ${path}`).toBeNull();
      expect(retrieveGateTargetForRequest(method, path), `${method} ${path}`).toBeNull();
    }
    // The reads that keep no per-type check stay refused.
    expect(retrieveGateTargetForRequest("GET", "/relationships/abc")).toBe("getRelationshipById");
    expect(retrieveGateTargetForRequest("POST", "/relationships/snapshot")).toBe(
      "getRelationshipSnapshot"
    );
    for (const tool of ["list_relationships", "list_timeline_events", "list_recent_changes"]) {
      expect(retrieveClassForTool(tool)?.class, tool).toBe("read_scoped");
    }
    for (const kind of [
      "entity_relationships",
      "timeline_year",
      "timeline_month",
      "relationship_collection",
      "relationship_collection_all",
    ]) {
      expect(retrieveClassForResource(kind)?.class, kind).toBe("read_scoped");
    }
  });
});
