import fs from "node:fs/promises";
import path from "node:path";
import yaml from "js-yaml";
import { describe, expect, it } from "vitest";
import {
  MCP_ONLY_TOOLS,
  MCP_TOOL_TO_CLI_COMMAND,
  MCP_TOOL_TO_OPERATION_ID,
  OPENAPI_OPERATION_MAPPINGS,
} from "../../src/shared/contract_mappings.js";

type OpenApiSpec = {
  paths?: Record<string, Record<string, { operationId?: string }>>;
};

function collectOperationIds(spec: OpenApiSpec): string[] {
  const ids: string[] = [];
  const paths = spec.paths || {};
  for (const methods of Object.values(paths)) {
    for (const operation of Object.values(methods)) {
      if (operation?.operationId) {
        ids.push(operation.operationId);
      }
    }
  }
  return ids.sort();
}

describe("contract mappings", () => {
  it("declares scoped authentication refusals and inventory response variants", async () => {
    const raw = await fs.readFile(path.resolve(process.cwd(), "openapi.yaml"), "utf-8");
    const spec = yaml.load(raw) as {
      paths: Record<
        string,
        Record<
          string,
          { responses: Record<string, any>; parameters: Array<{ name: string }>; requestBody: any }
        >
      >;
      components: { schemas: Record<string, any> };
    };
    const status = spec.paths["/mcp/oauth/status"].get.responses;
    const list = spec.paths["/mcp/oauth/connections"].get.responses;
    expect(status["403"].description).toContain("AUTH_SCOPED_READ_NOT_PERMITTED");
    // Server-side failures are part of the contract: a failed status read is never reported as
    // active, and an invalid stored record makes the inventory unavailable.
    expect(status["401"].description).toContain("AUTH_INVALID");
    expect(status["500"].description).toContain("DB_QUERY_FAILED");
    expect(list["500"].description).toContain("DB_QUERY_FAILED");
    expect(spec.components.schemas.OAuthStatusResponse.oneOf[0].required).toContain(
      "connection_id"
    );
    expect(spec.components.schemas.OAuthStatusResponse.oneOf[1].required).toContain("grant_id");
    expect(
      spec.components.schemas.OAuthStatusResponse.oneOf[1].properties.connection_id
    ).toBeUndefined();
    expect(spec.paths["/mcp/oauth/status"].get.parameters.map((p) => p.name)).toContain("grant_id");
    const variants =
      list["200"].content["application/json"].schema.properties.connections.items.oneOf;
    expect(variants).toHaveLength(2);
    expect(variants[0].required).toContain("connectionId");
    expect(variants[1].required).toContain("grantId");
    expect(variants[1].properties.connectionId).toBeUndefined();
    expect(variants[1].properties.token_digest).toBeUndefined();
    expect(variants[1].properties.refresh_token).toBeUndefined();
    expect(
      spec.paths["/mcp/oauth/scoped-grants"].post.requestBody.content["application/json"].schema
        .required
    ).toContain("allowed_entity_types");
    expect(
      spec.paths["/mcp/oauth/scoped-grants"].post.responses["201"].content["application/json"]
        .schema.required
    ).toContain("credential");
    expect(
      spec.paths["/mcp/oauth/scoped-grants/{grant_id}"].delete.parameters.map((p) => p.name)
    ).toContain("grant_id");
    for (const responses of [
      list,
      spec.paths["/mcp/oauth/connections/{connection_id}"].delete.responses,
      spec.paths["/mcp/oauth/authorization-details"].get.responses,
    ]) {
      expect(responses["403"].description).toContain("AUTH_SCOPED_READ_NOT_PERMITTED");
      expect(responses["403"].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/ErrorEnvelope"
      );
    }
    expect(
      spec.paths["/mcp"].post.responses["401"].content["application/json"].schema.oneOf
    ).toEqual([
      { $ref: "#/components/schemas/McpJsonRpcResponse" },
      { $ref: "#/components/schemas/OAuthInvalidTokenEnvelope" },
    ]);
  });

  it("covers all OpenAPI operationIds", async () => {
    const openApiPath = path.resolve(process.cwd(), "openapi.yaml");
    const raw = await fs.readFile(openApiPath, "utf-8");
    const spec = yaml.load(raw) as OpenApiSpec;
    const openApiOperationIds = collectOperationIds(spec);
    const mappedOperationIds = OPENAPI_OPERATION_MAPPINGS.map((mapping) => mapping.operationId)
      .slice()
      .sort();

    const openApiSet = new Set(openApiOperationIds);
    const mappedSet = new Set(mappedOperationIds);
    for (const id of openApiSet) {
      expect(mappedSet.has(id), `Missing mapping for operationId: ${id}`).toBe(true);
    }
  });

  it("declares the MCP Streamable HTTP operation and server/discover contract (#2070)", async () => {
    const openApiPath = path.resolve(process.cwd(), "openapi.yaml");
    const raw = await fs.readFile(openApiPath, "utf-8");
    const spec = yaml.load(raw) as {
      paths?: Record<
        string,
        Record<string, { operationId?: string; parameters?: Array<{ in?: string; name?: string }> }>
      >;
      components?: { schemas?: Record<string, { required?: string[]; properties?: object }> };
    };

    const operation = spec.paths?.["/mcp"]?.post;
    expect(operation?.operationId).toBe("mcpStreamableHttpPost");
    const headerNames = (operation?.parameters ?? [])
      .filter((p) => p.in === "header")
      .map((p) => p.name);
    expect(headerNames).toEqual(
      expect.arrayContaining(["MCP-Protocol-Version", "Mcp-Method", "Mcp-Name", "Mcp-Session-Id"])
    );

    const discover = spec.components?.schemas?.McpServerDiscoverResult;
    expect(discover?.required).toEqual(
      expect.arrayContaining(["resultType", "supportedVersions", "capabilities"])
    );
    expect(Object.keys(discover?.properties ?? {})).toContain("instructions");
    const meta = spec.components?.schemas?.McpRequestMeta;
    expect(Object.keys(meta?.properties ?? {})).toEqual(
      expect.arrayContaining([
        "io.modelcontextprotocol/protocolVersion",
        "io.modelcontextprotocol/clientCapabilities",
      ])
    );

    const mapping = OPENAPI_OPERATION_MAPPINGS.find(
      (m) => m.operationId === "mcpStreamableHttpPost"
    );
    expect(mapping).toMatchObject({ method: "post", path: "/mcp", adapter: "infra" });
    expect(mapping?.notes).toContain("server/discover");
  });

  it("requires adapters for all mapped operations", () => {
    for (const mapping of OPENAPI_OPERATION_MAPPINGS) {
      if (mapping.adapter === "infra") {
        continue;
      }
      expect(mapping.mcpTool || mapping.cliCommand).toBeTruthy();
    }
  });

  it("exposes the SSE subscription stream through the natural CLI request surface", () => {
    expect(
      OPENAPI_OPERATION_MAPPINGS.find((entry) => entry.operationId === "eventsStream")
    ).toMatchObject({
      method: "get",
      path: "/events/stream",
      adapter: "cli",
      cliCommand: "request --operation eventsStream",
    });
  });

  it("ensures MCP tool mappings resolve to OpenAPI operationIds", () => {
    const operationIdSet = new Set(
      OPENAPI_OPERATION_MAPPINGS.map((mapping) => mapping.operationId)
    );
    for (const operationId of Object.values(MCP_TOOL_TO_OPERATION_ID)) {
      expect(operationIdSet.has(operationId)).toBe(true);
    }
  });

  it("keeps MCP only tools explicit", () => {
    const mcpOnlySet = new Set(MCP_ONLY_TOOLS);
    for (const toolName of Object.keys(MCP_TOOL_TO_OPERATION_ID)) {
      expect(mcpOnlySet.has(toolName)).toBe(false);
    }
  });

  it("maps MCP tools to OpenAPI or CLI commands", () => {
    const mappedToolSet = new Set(Object.keys(MCP_TOOL_TO_OPERATION_ID));
    for (const toolName of MCP_ONLY_TOOLS) {
      if (mappedToolSet.has(toolName)) {
        continue;
      }
      expect(MCP_TOOL_TO_CLI_COMMAND[toolName]).toBeTruthy();
    }
  });

  it("ensures no data operations use mcp-only placeholders", () => {
    // Data operation tools that should have CLI equivalents
    const dataOperationTools = [
      "get_entity_type_counts",
      "retrieve_entity_by_identifier",
      "retrieve_related_entities",
      "retrieve_graph_neighborhood",
      "analyze_schema_candidates",
      "get_schema_recommendations",
      "update_schema_incremental",
      "register_schema",
      "correct",
      "get_authenticated_user",
      "health_check_snapshots",
    ];

    for (const toolName of dataOperationTools) {
      const cliCommand = MCP_TOOL_TO_CLI_COMMAND[toolName];
      expect(cliCommand, `${toolName} should have a CLI command`).toBeTruthy();
      expect(
        cliCommand?.startsWith("mcp-only"),
        `${toolName} should not use mcp-only placeholder, got: ${cliCommand}`
      ).toBe(false);
    }
  });

  it("ensures bidirectional mapping between MCP and CLI for data operations", () => {
    // Verify that all implemented CLI commands have corresponding MCP tools
    const cliToMcpExpectedMappings = {
      "stats entities": "get_entity_type_counts",
      "entities search": "retrieve_entity_by_identifier",
      "entities related": "retrieve_related_entities",
      "entities neighborhood": "retrieve_graph_neighborhood",
      "schemas analyze": "analyze_schema_candidates",
      "schemas recommend": "get_schema_recommendations",
      "schemas update": "update_schema_incremental",
      "schemas register": "register_schema",
      "corrections create": "correct",
      "auth whoami": "get_authenticated_user",
      "snapshots check": "health_check_snapshots",
    };

    for (const [cliPrefix, mcpTool] of Object.entries(cliToMcpExpectedMappings)) {
      const cliCommand = MCP_TOOL_TO_CLI_COMMAND[mcpTool];
      expect(
        cliCommand?.startsWith(cliPrefix),
        `${mcpTool} should map to CLI command starting with '${cliPrefix}', got: ${cliCommand}`
      ).toBe(true);
    }
  });
});
