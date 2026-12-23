/**
 * The scoped read login over POST /mcp.
 *
 * A scoped principal may use only `initialize` (and the `initialized`
 * notification a client sends after it), `server/discover`, `tools/list` and
 * `tools/call` of the classified read tools. Every other method, tool,
 * resource and subscription is refused by the caller with the existing
 * admission refusal. A tool call is answered by the same scoped read handlers
 * that serve the REST routes; the tool-to-route pairing is the contract
 * mapping table, so there is no second implementation and no second list.
 */
import { OPENAPI_OPERATION_MAPPINGS } from "../shared/contract_mappings.js";
import type { ScopedReadPrincipal } from "./scoped_read_connection.js";
import {
  handleScopedEntityRead,
  isScopedEntityReadRoute,
  SCOPED_MCP_TOOL_ARGUMENTS,
  SCOPED_MCP_TOOL_NOTES,
  type ScopedReadResponse,
} from "./scoped_entity_reads.js";
import { handleScopedMetaRead, isScopedMetaReadRoute } from "./scoped_meta_reads.js";

export interface ScopedMcpToolRoute {
  method: "GET" | "POST";
  path: string;
}

/**
 * Read tools a scoped principal may call, keyed by MCP tool name. A tool is
 * included only when it is on the explicit scoped allowlist
 * (SCOPED_MCP_TOOL_ARGUMENTS, next to the scoped handlers) and its mapped REST
 * route is a fixed path that the scoped read gate classifies as an allowed
 * read. Anything else, including a tool with no mapping, stays refused.
 */
export function scopedMcpReadTools(): ReadonlyMap<string, ScopedMcpToolRoute> {
  const tools = new Map<string, ScopedMcpToolRoute>();
  for (const row of OPENAPI_OPERATION_MAPPINGS) {
    if (!row.mcpTool || row.path.includes("{")) continue;
    if (!Object.hasOwn(SCOPED_MCP_TOOL_ARGUMENTS, row.mcpTool)) continue;
    const method = row.method.toUpperCase();
    if (method !== "GET" && method !== "POST") continue;
    if (!isScopedEntityReadRoute(method, row.path) && !isScopedMetaReadRoute(method, row.path)) {
      continue;
    }
    tools.set(row.mcpTool, { method, path: row.path });
  }
  return tools;
}

interface ToolDefinitionLike {
  name: string;
  description?: string;
  inputSchema: { properties?: Record<string, unknown>; required?: string[] } & Record<
    string,
    unknown
  >;
}

/**
 * Tool definitions for a scoped caller: only the callable tools, each with
 * its input schema narrowed to the arguments its scoped handler accepts and
 * its description noting where the scoped answer differs.
 */
export function scopedMcpToolDefinitions<T extends ToolDefinitionLike>(definitions: T[]): T[] {
  const allowed = scopedMcpReadTools();
  return definitions
    .filter((tool) => allowed.has(tool.name))
    .map((tool) => {
      const accepted = SCOPED_MCP_TOOL_ARGUMENTS[tool.name];
      const properties = Object.fromEntries(
        Object.entries(tool.inputSchema.properties ?? {}).filter(([key]) => accepted.includes(key))
      );
      const required = (tool.inputSchema.required ?? []).filter((key) => accepted.includes(key));
      const note = SCOPED_MCP_TOOL_NOTES[tool.name];
      return {
        ...tool,
        description: note ? `${tool.description ?? ""}\n\n${note}`.trim() : tool.description,
        inputSchema: {
          ...tool.inputSchema,
          properties,
          ...(required.length > 0 ? { required } : { required: undefined }),
          additionalProperties: false,
        },
      };
    });
}

/** JSON-RPC methods the scoped principal may send. */
const SCOPED_MCP_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "server/discover",
  "tools/list",
  "tools/call",
]);

/**
 * True only for a single JSON-RPC message the scoped principal may send.
 * Batches, unknown methods, malformed calls and unclassified tools are false,
 * so the caller refuses them.
 */
export function isScopedMcpRequestAllowed(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const message = body as Record<string, unknown>;
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") return false;
  if (!SCOPED_MCP_METHODS.has(message.method)) return false;
  if (message.method !== "tools/call") return true;
  const params = message.params as Record<string, unknown> | undefined;
  return (
    !!params &&
    typeof params === "object" &&
    typeof params.name === "string" &&
    scopedMcpReadTools().has(params.name) &&
    (params.arguments === undefined ||
      (typeof params.arguments === "object" &&
        params.arguments !== null &&
        !Array.isArray(params.arguments)))
  );
}

/**
 * Answer one allowed scoped read tool call through the REST read handler.
 * GET routes receive the arguments as their query, POST routes as their body.
 */
export async function callScopedMcpReadTool(
  principal: ScopedReadPrincipal,
  name: string,
  args: Record<string, unknown>
): Promise<ScopedReadResponse> {
  const route = scopedMcpReadTools().get(name);
  if (!route) throw new Error("scoped MCP tool is not classified");
  const request = {
    method: route.method,
    path: route.path,
    query: route.method === "GET" ? args : {},
    body: route.method === "POST" ? args : {},
  };
  return isScopedMetaReadRoute(route.method, route.path)
    ? handleScopedMetaRead(principal, request)
    : handleScopedEntityRead(principal, request);
}

/** JSON-RPC error code of every scoped MCP refusal (read surfaces plan, refusal contract). */
export const SCOPED_MCP_REFUSAL = -32600;

/**
 * JSON-RPC error code for a scoped read answered with an HTTP error status:
 * always the refusal code; the stable reason travels in error.data.error_code.
 */
export function scopedMcpErrorCode(_status: number): number {
  return SCOPED_MCP_REFUSAL;
}
