export type OperationAdapter = "mcp" | "cli" | "both" | "infra";

export interface OpenApiOperationMapping {
  operationId: string;
  method: "get" | "post" | "put" | "delete" | "patch";
  path: string;
  adapter: OperationAdapter;
  mcpTool?: string;
  cliCommand?: string;
  notes?: string;
  /**
   * True for operations that return entity records. The structured read log
   * (src/services/read_log.ts) derives both its REST routes and its MCP tool
   * names from the operations carrying this flag, so the two surfaces cannot
   * drift apart.
   */
  readLog?: true;
}

/**
 * Read-only scoped sign-in behavior shared by the entity and observation read
 * operations (docs/plans/read_only_type_scoped_sign_in_read_surfaces.md).
 */
const SCOPED_READ_NOTE =
  "Read-only scoped sign-in (when the instance opts in): the REST route answers only allowed record types, with source-free projected values; missing and out-of-scope named records answer one generic 404 (ScopedReadNotFound). The mapped MCP tool, where one exists, answers a scoped credential from the same scoped read service with the same projection.";

export const OPENAPI_OPERATION_MAPPINGS: OpenApiOperationMapping[] = [
  {
    operationId: "revokeGuestAccessToken",
    method: "post",
    path: "/guest-access-tokens/{id}/revoke",
    adapter: "cli",
    cliCommand: "request --operation revokeGuestAccessToken",
    notes:
      "Owner-only HTTP surface reached from the CLI generic `request` operation; no MCP tool. Guest principals are refused.",
  },
  {
    operationId: "correctTransaction",
    method: "post",
    path: "/corrections/transaction",
    adapter: "both",
    mcpTool: "correct_transaction",
    cliCommand: "request --operation correctTransaction",
  },
  {
    operationId: "getFileUrl",
    method: "get",
    path: "/get_file_url",
    adapter: "both",
    mcpTool: "retrieve_file_url",
    cliCommand: "request --operation getFileUrl",
  },
  {
    operationId: "healthCheck",
    method: "get",
    path: "/health",
    adapter: "infra",
    notes: "Liveness only — does not touch the database. Infrastructure only.",
  },
  {
    operationId: "readinessCheck",
    method: "get",
    path: "/ready",
    adapter: "infra",
    notes: "Readiness probe (bounded real DB read) for Fly checks. Infrastructure only.",
  },
  {
    operationId: "storageReadinessCheck",
    method: "get",
    path: "/ready/storage",
    adapter: "infra",
    notes: "Storage write check (free-space floor + synced probe file). Infrastructure only.",
  },
  {
    operationId: "getOpenApiSpec",
    method: "get",
    path: "/openapi.yaml",
    adapter: "infra",
    notes: "OpenAPI spec fetch is infrastructure only.",
  },
  {
    operationId: "getServerInfo",
    method: "get",
    path: "/server-info",
    adapter: "infra",
    notes: "Server info is infrastructure only.",
  },
  {
    operationId: "getMcpInteractionInstructions",
    method: "get",
    path: "/mcp-interaction-instructions",
    adapter: "infra",
    notes:
      "Instruction text served over HTTP; the MCP handshake and `neotoma instructions print` carry the same composition. A scoped read credential (when scoped reads are enabled) receives the fixed scoped block, as on MCP initialize and server/discover, with `X-Neotoma-Instructions-Composition: scoped`.",
  },
  {
    operationId: "oauthServerMetadata",
    method: "get",
    path: "/.well-known/oauth-authorization-server",
    adapter: "infra",
    notes: "OAuth metadata endpoint is infrastructure only.",
  },
  {
    operationId: "oauthProtectedResource",
    method: "get",
    path: "/.well-known/oauth-protected-resource",
    adapter: "infra",
    notes:
      "OAuth protected resource metadata endpoint is infrastructure only. " +
      "Public per RFC 9728 §3 — the unauthenticated bootstrap document (#2049).",
  },
  {
    operationId: "oauthProtectedResourceForMcp",
    method: "get",
    path: "/.well-known/oauth-protected-resource/mcp",
    adapter: "infra",
    notes:
      "RFC 9728 §3.1 resource-suffixed form of the above, probed by clients whose " +
      "resource is /mcp. Same handler and contract; registered separately because " +
      "Express does not match it against the bare route (#2049).",
  },
  {
    operationId: "openidConfigurationNotOffered",
    method: "get",
    path: "/.well-known/openid-configuration",
    adapter: "infra",
    notes:
      "Explicit 404: OIDC discovery is not offered. Declared so the route is not an " +
      "undeclared auth-guard fallthrough answering 401, which would send OIDC-first " +
      "clients into the #2049 dead end.",
  },
  {
    operationId: "mcpStreamableHttpPost",
    method: "post",
    path: "/mcp",
    adapter: "infra",
    notes:
      "The MCP Streamable HTTP transport itself, dual-era (#2070). Carries the " +
      "`server/discover` JSON-RPC method (2026-07-28) on the stateless path; legacy " +
      "`initialize` + `Mcp-Session-Id` clients use the session path on the same route. " +
      "HTTP-only by design: stdio never carried sessions and needs no discover probe here.",
  },
  {
    operationId: "mcpOAuthInitiate",
    method: "post",
    path: "/mcp/oauth/initiate",
    adapter: "cli",
    cliCommand: "request --operation mcpOAuthInitiate",
  },
  {
    operationId: "mcpOAuthAuthorize",
    method: "get",
    path: "/mcp/oauth/authorize",
    adapter: "cli",
    cliCommand: "auth login",
  },
  {
    operationId: "mcpOAuthToken",
    method: "post",
    path: "/mcp/oauth/token",
    adapter: "cli",
    cliCommand: "auth login",
  },
  {
    operationId: "mcpOAuthCallback",
    method: "get",
    path: "/mcp/oauth/callback",
    adapter: "cli",
    cliCommand: "auth login",
  },
  {
    operationId: "mcpOAuthKeyAuthGet",
    method: "get",
    path: "/mcp/oauth/key-auth",
    adapter: "cli",
    cliCommand: "request --operation mcpOAuthKeyAuthGet",
  },
  {
    operationId: "mcpOAuthKeyAuthPost",
    method: "post",
    path: "/mcp/oauth/key-auth",
    adapter: "cli",
    cliCommand: "request --operation mcpOAuthKeyAuthPost",
  },
  {
    operationId: "mcpOAuthSignOut",
    method: "post",
    path: "/mcp/oauth/sign-out",
    adapter: "cli",
    cliCommand: "request --operation mcpOAuthSignOut",
  },
  {
    operationId: "mcpOAuthLocalLogin",
    method: "get",
    path: "/mcp/oauth/local-login",
    adapter: "cli",
    cliCommand: "auth login --dev-stub",
  },
  {
    operationId: "mcpOAuthRegister",
    method: "post",
    path: "/mcp/oauth/register",
    adapter: "cli",
    cliCommand: "request --operation mcpOAuthRegister",
  },
  {
    operationId: "getMe",
    method: "get",
    path: "/me",
    adapter: "infra",
    notes:
      "Current user from auth; used by CLI auth status. storage block built by buildStorageDisclosure() (shared with getAuthenticatedUser); paths only for local requests.",
  },
  {
    operationId: "devSignIn",
    method: "post",
    path: "/auth/dev-signin",
    adapter: "cli",
    cliCommand: "auth login --dev-stub",
    notes: "Development-only local sign-in endpoint.",
  },
  {
    operationId: "mcpOAuthStatus",
    method: "get",
    path: "/mcp/oauth/status",
    adapter: "cli",
    cliCommand: "request --operation mcpOAuthStatus",
  },
  {
    operationId: "mcpOAuthListConnections",
    method: "get",
    path: "/mcp/oauth/connections",
    adapter: "cli",
    cliCommand: "request --operation mcpOAuthListConnections",
  },
  {
    operationId: "mcpOAuthAuthorizationDetails",
    method: "get",
    path: "/mcp/oauth/authorization-details",
    adapter: "cli",
    cliCommand: "request --operation mcpOAuthAuthorizationDetails",
  },
  {
    operationId: "mcpOAuthRevokeConnection",
    method: "delete",
    path: "/mcp/oauth/connections/{connection_id}",
    adapter: "cli",
    cliCommand: "request --operation mcpOAuthRevokeConnection",
  },
  {
    operationId: "mcpOAuthIssueScopedGrant",
    method: "post",
    path: "/mcp/oauth/scoped-grants",
    adapter: "infra",
    notes:
      "REST only: needs an owner bearer and a signature from a key the operator declares, which the " +
      "CLI request command does not send together.",
  },
  {
    operationId: "mcpOAuthRevokeScopedGrant",
    method: "delete",
    path: "/mcp/oauth/scoped-grants/{grant_id}",
    adapter: "infra",
    notes:
      "REST only: needs an owner bearer and a signature from a key the operator declares, which the " +
      "CLI request command does not send together.",
  },
  {
    operationId: "queryEntities",
    readLog: true,
    method: "post",
    path: "/entities/query",
    adapter: "both",
    mcpTool: "retrieve_entities",
    cliCommand: "entities list",
    notes: `${"For exact_identity mode use the generic request command with operation queryEntities."} ${SCOPED_READ_NOTE}`,
  },
  {
    operationId: "listEntities",
    readLog: true,
    method: "get",
    path: "/entities",
    adapter: "cli",
    cliCommand: "entities list",
    notes: `${"REST/GET alias of queryEntities (#1499); query-string params map to the POST body."} ${SCOPED_READ_NOTE}`,
  },
  {
    operationId: "bulkCloseIssues",
    method: "post",
    path: "/issues/bulk_close",
    adapter: "cli",
    cliCommand: "request --operation bulkCloseIssues",
    notes: "Inspector UI; callable via neotoma request for automation.",
  },
  {
    operationId: "bulkRemoveIssues",
    method: "post",
    path: "/issues/bulk_remove",
    adapter: "cli",
    cliCommand: "request --operation bulkRemoveIssues",
    notes: "Inspector UI; closes GitHub when linked before soft-delete.",
  },
  {
    operationId: "issuesAddMessage",
    method: "post",
    path: "/issues/add_message",
    adapter: "both",
    mcpTool: "add_issue_message",
    cliCommand: "issues message",
    notes: "Issue thread append; MCP add_issue_message + CLI issues message.",
  },
  {
    operationId: "issuesSubmit",
    method: "post",
    path: "/issues/submit",
    adapter: "both",
    mcpTool: "submit_issue",
    cliCommand: "issues create",
  },
  {
    operationId: "issuesGetStatus",
    readLog: true,
    method: "post",
    path: "/issues/status",
    adapter: "both",
    mcpTool: "get_issue_status",
    cliCommand: "issues status",
  },
  {
    operationId: "issuesSync",
    method: "post",
    path: "/issues/sync",
    adapter: "both",
    mcpTool: "sync_issues",
    cliCommand: "issues sync",
  },
  {
    operationId: "getEntityById",
    readLog: true,
    method: "get",
    path: "/entities/{id}",
    adapter: "cli",
    cliCommand: "entities get",
    notes: SCOPED_READ_NOTE,
  },
  {
    operationId: "getEntityHtml",
    method: "get",
    path: "/entities/{id}/html",
    adapter: "cli",
    cliCommand: "request --operation getEntityHtml",
    notes: SCOPED_READ_NOTE,
  },
  {
    operationId: "getEntityObservations",
    readLog: true,
    method: "get",
    path: "/entities/{id}/observations",
    adapter: "cli",
    cliCommand: "request --operation getEntityObservations",
    notes: SCOPED_READ_NOTE,
  },
  {
    operationId: "getEntityRelationships",
    notes: SCOPED_READ_NOTE,
    readLog: true,
    method: "get",
    path: "/entities/{id}/relationships",
    adapter: "cli",
    cliCommand: "request --operation getEntityRelationships",
  },
  {
    operationId: "mergeEntities",
    method: "post",
    path: "/entities/merge",
    adapter: "both",
    mcpTool: "merge_entities",
    cliCommand: "request --operation mergeEntities",
  },
  {
    operationId: "splitEntity",
    method: "post",
    path: "/entities/split",
    adapter: "both",
    mcpTool: "split_entity",
    cliCommand: "request --operation splitEntity",
  },
  {
    operationId: "listPotentialDuplicates",
    readLog: true,
    method: "get",
    path: "/entities/duplicates",
    adapter: "both",
    mcpTool: "list_potential_duplicates",
    cliCommand: "entities find-duplicates",
  },
  {
    operationId: "listSources",
    method: "get",
    path: "/sources",
    adapter: "cli",
    cliCommand: "sources list",
  },
  {
    operationId: "getSourceById",
    method: "get",
    path: "/sources/{id}",
    adapter: "cli",
    cliCommand: "request --operation getSourceById",
  },
  {
    operationId: "getSourceRelationships",
    method: "get",
    path: "/sources/{id}/relationships",
    adapter: "cli",
    cliCommand: "request --operation getSourceRelationships",
  },
  {
    operationId: "listObservations",
    readLog: true,
    method: "get",
    path: "/observations",
    adapter: "cli",
    cliCommand: "request --operation listObservations",
    notes: SCOPED_READ_NOTE,
  },
  {
    operationId: "queryObservations",
    readLog: true,
    method: "post",
    path: "/observations/query",
    adapter: "cli",
    cliCommand: "observations list",
    notes: SCOPED_READ_NOTE,
  },
  {
    operationId: "createObservation",
    method: "post",
    path: "/observations/create",
    adapter: "cli",
    cliCommand: "request --operation createObservation",
  },
  {
    operationId: "listRelationships",
    notes: SCOPED_READ_NOTE,
    readLog: true,
    method: "get",
    path: "/relationships",
    adapter: "cli",
    cliCommand: "request --operation listRelationships",
  },
  {
    operationId: "getRelationshipById",
    notes: SCOPED_READ_NOTE,
    readLog: true,
    method: "get",
    path: "/relationships/{id}",
    adapter: "cli",
    cliCommand: "request --operation getRelationshipById",
  },
  {
    operationId: "listTimeline",
    notes: SCOPED_READ_NOTE,
    readLog: true,
    method: "get",
    path: "/timeline",
    adapter: "both",
    mcpTool: "list_timeline_events",
    cliCommand: "timeline list",
  },
  {
    operationId: "getTimelineById",
    notes: SCOPED_READ_NOTE,
    readLog: true,
    method: "get",
    path: "/timeline/{id}",
    adapter: "cli",
    cliCommand: "timeline get",
  },
  {
    operationId: "listSchemas",
    method: "get",
    path: "/schemas",
    adapter: "both",
    mcpTool: "list_entity_types",
    cliCommand: "schemas list",
  },
  {
    operationId: "getSchemaByEntityType",
    method: "get",
    path: "/schemas/{entity_type}",
    adapter: "both",
    mcpTool: "describe_entity_type",
    cliCommand: "schemas get",
  },
  {
    operationId: "describeInstancePolicy",
    method: "get",
    path: "/instance-policy",
    adapter: "both",
    mcpTool: "describe_instance_policy",
    cliCommand: "instance-policy show",
    notes:
      "Reads the instance-wide data policy (#1974/#1975). Instance-scoped, not user-scoped: returns the same policy for every authenticated caller.",
  },
  {
    operationId: "listInterpretations",
    method: "get",
    path: "/interpretations",
    adapter: "both",
    mcpTool: "list_interpretations",
    cliCommand: "interpretations list",
  },
  {
    operationId: "createInterpretation",
    method: "post",
    path: "/interpretations/create",
    adapter: "both",
    mcpTool: "create_interpretation",
    cliCommand: "interpretations create",
  },
  {
    operationId: "getStats",
    method: "get",
    path: "/stats",
    adapter: "cli",
    cliCommand: "stats",
  },
  {
    operationId: "getUsage",
    method: "get",
    path: "/usage",
    adapter: "cli",
    cliCommand: "request --operation getUsage",
  },
  {
    operationId: "getAccessPolicies",
    method: "get",
    path: "/access_policies",
    adapter: "both",
    cliCommand: "access list",
  },
  {
    operationId: "getRecordActivity",
    readLog: true,
    method: "get",
    path: "/record_activity",
    adapter: "both",
    mcpTool: "list_recent_changes",
    cliCommand: "recent",
  },
  {
    operationId: "getAgentRecords",
    readLog: true,
    method: "get",
    path: "/agents/{key}/records",
    adapter: "infra",
    notes:
      "Inspector agent page: records one agent wrote, in the `/record_activity` item shape. HTTP only; no MCP tool or CLI command.",
  },
  {
    operationId: "getRecentConversations",
    method: "get",
    path: "/recent_conversations",
    adapter: "infra",
    notes: "Inspector HTTP-only; conversations with nested messages.",
  },
  {
    operationId: "getRecentConversation",
    method: "get",
    path: "/recent_conversations/{conversation_id}",
    adapter: "infra",
    notes: "Inspector HTTP-only; single conversation transcript payload.",
  },
  {
    operationId: "getComplianceScorecard",
    method: "get",
    path: "/admin/compliance/scorecard",
    adapter: "infra",
    notes: "Inspector HTTP-only; hook compliance backfill aggregates.",
  },
  {
    operationId: "store",
    method: "post",
    path: "/store",
    adapter: "both",
    mcpTool: "store",
    cliCommand: "store",
  },
  {
    operationId: "turnSummary",
    method: "post",
    path: "/turn_summary",
    adapter: "mcp",
    mcpTool: "neotoma_turn_summary",
    notes:
      "FU-2026-05-002: per-turn status line plus optional ui:// widget URI. Agents call at end of every turn after the closing assistant store.",
  },
  {
    operationId: "getConversationTurnIndex",
    method: "get",
    path: "/conversations/{conversation_id}/turn-index",
    adapter: "infra",
    notes:
      "FU-2026-05-003: per-turn index used by Inspector to render anchor sections (#msg-N, #stored-N, #retrieved-N, #issues-N) and the turn timeline sidebar. Inspector HTTP-only.",
  },
  {
    operationId: "getRecordById",
    method: "get",
    path: "/records/{id}",
    adapter: "cli",
    cliCommand: "request --operation getRecordById",
  },
  {
    operationId: "getRecordHistory",
    method: "get",
    path: "/records/{id}/history",
    adapter: "cli",
    cliCommand: "request --operation getRecordHistory",
  },
  {
    operationId: "getEntitySnapshot",
    readLog: true,
    method: "post",
    path: "/get_entity_snapshot",
    adapter: "both",
    mcpTool: "retrieve_entity_snapshot",
    cliCommand: "request --operation getEntitySnapshot",
    notes: SCOPED_READ_NOTE,
  },
  {
    operationId: "listObservationsForEntity",
    readLog: true,
    method: "post",
    path: "/list_observations",
    adapter: "both",
    mcpTool: "list_observations",
    cliCommand: "request --operation listObservationsForEntity",
    notes: SCOPED_READ_NOTE,
  },
  {
    operationId: "getFieldProvenance",
    readLog: true,
    method: "post",
    path: "/get_field_provenance",
    adapter: "both",
    mcpTool: "retrieve_field_provenance",
    cliCommand: "request --operation getFieldProvenance",
    notes: SCOPED_READ_NOTE,
  },
  {
    operationId: "createRelationship",
    method: "post",
    path: "/create_relationship",
    adapter: "both",
    mcpTool: "create_relationship",
    cliCommand: "request --operation createRelationship",
  },
  {
    operationId: "createRelationships",
    method: "post",
    path: "/create_relationships",
    adapter: "both",
    mcpTool: "create_relationships",
    cliCommand: "request --operation createRelationships",
  },
  {
    operationId: "listRelationshipsForEntity",
    notes: SCOPED_READ_NOTE,
    readLog: true,
    method: "post",
    path: "/list_relationships",
    adapter: "both",
    mcpTool: "list_relationships",
    cliCommand: "relationships list",
  },
  {
    operationId: "queryContactsAtCompany",
    readLog: true,
    method: "post",
    path: "/query_contacts_at_company",
    adapter: "mcp",
    mcpTool: "query_contacts_at_company",
    notes:
      "Read-only leads-graph lookup: resolve a company name (exact/fuzzy) and return contacts linked via works_at. Never creates a company.",
  },
  {
    operationId: "recordComparison",
    method: "post",
    path: "/record_comparison",
    adapter: "cli",
    cliCommand: "request --operation recordComparison",
  },
  {
    operationId: "generateEmbedding",
    method: "post",
    path: "/generate_embedding",
    adapter: "cli",
    cliCommand: "request --operation generateEmbedding",
  },
  {
    operationId: "retrieveEntityByIdentifier",
    readLog: true,
    method: "post",
    path: "/retrieve_entity_by_identifier",
    adapter: "both",
    mcpTool: "retrieve_entity_by_identifier",
    cliCommand: "entities search",
    notes: SCOPED_READ_NOTE,
  },
  {
    operationId: "identifyEntityBySignals",
    readLog: true,
    method: "post",
    path: "/identify_entity_by_signals",
    adapter: "mcp",
    mcpTool: "identify_entity_by_signals",
  },
  {
    operationId: "retrieveRelatedEntities",
    notes: SCOPED_READ_NOTE,
    readLog: true,
    method: "post",
    path: "/retrieve_related_entities",
    adapter: "both",
    mcpTool: "retrieve_related_entities",
    cliCommand: "entities related",
  },
  {
    operationId: "retrieveGraphNeighborhood",
    readLog: true,
    method: "post",
    path: "/retrieve_graph_neighborhood",
    adapter: "both",
    mcpTool: "retrieve_graph_neighborhood",
    cliCommand: "entities neighborhood",
  },
  {
    operationId: "deleteEntity",
    method: "post",
    path: "/delete_entity",
    adapter: "both",
    mcpTool: "delete_entity",
    cliCommand: "entities delete",
  },
  {
    operationId: "restoreEntity",
    method: "post",
    path: "/restore_entity",
    adapter: "both",
    mcpTool: "restore_entity",
    cliCommand: "entities restore",
  },
  {
    operationId: "deleteRelationship",
    method: "post",
    path: "/delete_relationship",
    adapter: "both",
    mcpTool: "delete_relationship",
    cliCommand: "relationships delete",
  },
  {
    operationId: "restoreRelationship",
    method: "post",
    path: "/restore_relationship",
    adapter: "both",
    mcpTool: "restore_relationship",
    cliCommand: "relationships restore",
  },
  {
    operationId: "getRelationshipSnapshot",
    notes: SCOPED_READ_NOTE,
    readLog: true,
    method: "post",
    path: "/relationships/snapshot",
    adapter: "both",
    mcpTool: "get_relationship_snapshot",
    cliCommand: "relationships get-snapshot <relationshipType> <sourceEntityId> <targetEntityId>",
  },
  {
    operationId: "analyzeSchemaCandidates",
    method: "post",
    path: "/analyze_schema_candidates",
    adapter: "both",
    mcpTool: "analyze_schema_candidates",
    cliCommand: "schemas analyze-candidates",
  },
  {
    operationId: "auditUndeclaredFragments",
    method: "post",
    path: "/audit_undeclared_fragments",
    adapter: "both",
    mcpTool: "audit_undeclared_fragments",
    cliCommand: "schemas audit-fragments",
  },
  {
    operationId: "getSchemaRecommendations",
    method: "post",
    path: "/get_schema_recommendations",
    adapter: "both",
    mcpTool: "get_schema_recommendations",
    cliCommand: "schemas recommendations",
  },
  {
    operationId: "updateSchemaIncremental",
    method: "post",
    path: "/update_schema_incremental",
    adapter: "both",
    mcpTool: "update_schema_incremental",
    cliCommand: "schemas update-incremental",
  },
  {
    operationId: "registerSchema",
    method: "post",
    path: "/register_schema",
    adapter: "both",
    mcpTool: "register_schema",
    cliCommand: "schemas register",
  },
  {
    operationId: "registerRelationshipType",
    method: "post",
    path: "/register_relationship_type",
    adapter: "both",
    mcpTool: "register_relationship_type",
    cliCommand: "relationship-types register",
  },
  {
    operationId: "listRelationshipTypes",
    method: "post",
    path: "/list_relationship_types",
    adapter: "both",
    mcpTool: "list_relationship_types",
    cliCommand: "relationship-types list",
  },
  {
    operationId: "correct",
    method: "post",
    path: "/correct",
    adapter: "both",
    mcpTool: "correct",
    cliCommand: "corrections create",
  },
  {
    operationId: "patchArrayItem",
    method: "post",
    path: "/patch_array_item",
    adapter: "both",
    mcpTool: "patch_array_item",
    cliCommand: "array-item patch",
  },
  {
    operationId: "batchCorrectEntity",
    method: "post",
    path: "/entities/{id}/batch_correct",
    adapter: "cli",
    cliCommand: "edit",
  },
  {
    operationId: "getAuthenticatedUser",
    method: "post",
    path: "/get_authenticated_user",
    adapter: "both",
    mcpTool: "get_authenticated_user",
    cliCommand: "auth whoami",
    notes:
      "storage block built by buildStorageDisclosure(): storage_backend (sqlite|libsql), db_url_configured, db_in_memory (true only for an in-process database), environment, data_dir, db_path.",
  },
  {
    operationId: "getSessionInfo",
    method: "get",
    path: "/session",
    adapter: "both",
    mcpTool: "get_session_identity",
    cliCommand: "auth session",
  },
  {
    operationId: "healthCheckSnapshots",
    method: "post",
    path: "/health_check_snapshots",
    adapter: "both",
    mcpTool: "health_check_snapshots",
    cliCommand: "snapshots check",
  },
  {
    operationId: "publishRenderedPage",
    method: "post",
    path: "/rendered-pages/publish",
    adapter: "mcp",
    mcpTool: "publish_rendered_page",
  },
  {
    operationId: "listAgentGrants",
    method: "get",
    path: "/agents/grants",
    adapter: "cli",
    cliCommand: "request --operation listAgentGrants",
    notes: "Inspector and CLI list agent_grant entities; no MCP tool yet.",
  },
  {
    operationId: "createAgentGrant",
    method: "post",
    path: "/agents/grants",
    adapter: "cli",
    cliCommand: "request --operation createAgentGrant",
    notes: "Inspector and CLI create agent_grant entities; no MCP tool yet.",
  },
  {
    operationId: "getAgentGrant",
    method: "get",
    path: "/agents/grants/{id}",
    adapter: "cli",
    cliCommand: "request --operation getAgentGrant",
    notes: "Inspector and CLI fetch one agent_grant entity; no MCP tool yet.",
  },
  {
    operationId: "updateAgentGrant",
    method: "patch",
    path: "/agents/grants/{id}",
    adapter: "cli",
    cliCommand: "request --operation updateAgentGrant",
    notes: "Inspector and CLI update agent_grant entities; no MCP tool yet.",
  },
  {
    operationId: "suspendAgentGrant",
    method: "post",
    path: "/agents/grants/{id}/suspend",
    adapter: "cli",
    cliCommand: "request --operation suspendAgentGrant",
    notes: "Inspector and CLI suspend agent_grant entities; no MCP tool yet.",
  },
  {
    operationId: "revokeAgentGrant",
    method: "post",
    path: "/agents/grants/{id}/revoke",
    adapter: "cli",
    cliCommand: "request --operation revokeAgentGrant",
    notes: "Inspector and CLI revoke agent_grant entities; no MCP tool yet.",
  },
  {
    operationId: "restoreAgentGrant",
    method: "post",
    path: "/agents/grants/{id}/restore",
    adapter: "cli",
    cliCommand: "request --operation restoreAgentGrant",
    notes: "Inspector and CLI restore agent_grant entities; no MCP tool yet.",
  },
  {
    operationId: "subscribe",
    method: "post",
    path: "/subscribe",
    adapter: "both",
    mcpTool: "subscribe",
    cliCommand: "request --operation subscribe",
  },
  {
    operationId: "unsubscribe",
    method: "post",
    path: "/unsubscribe",
    adapter: "both",
    mcpTool: "unsubscribe",
    cliCommand: "request --operation unsubscribe",
  },
  {
    operationId: "listSubscriptions",
    method: "post",
    path: "/list_subscriptions",
    adapter: "both",
    mcpTool: "list_subscriptions",
    cliCommand: "request --operation listSubscriptions",
  },
  {
    operationId: "getSubscriptionStatus",
    method: "post",
    path: "/get_subscription_status",
    adapter: "both",
    mcpTool: "get_subscription_status",
    cliCommand: "request --operation getSubscriptionStatus",
  },
  {
    operationId: "listPeers",
    method: "get",
    path: "/peers",
    adapter: "both",
    mcpTool: "list_peers",
    cliCommand: "request --operation listPeers",
  },
  {
    operationId: "addPeer",
    method: "post",
    path: "/peers",
    adapter: "both",
    mcpTool: "add_peer",
    cliCommand: "request --operation addPeer",
  },
  {
    operationId: "getPeerStatus",
    method: "get",
    path: "/peers/{peer_id}",
    adapter: "both",
    mcpTool: "get_peer_status",
    cliCommand: "request --operation getPeerStatus",
  },
  {
    operationId: "removePeer",
    method: "delete",
    path: "/peers/{peer_id}",
    adapter: "both",
    mcpTool: "remove_peer",
    cliCommand: "request --operation removePeer",
  },
  {
    operationId: "syncPeer",
    method: "post",
    path: "/peers/{peer_id}/sync",
    adapter: "both",
    mcpTool: "sync_peer",
    cliCommand: "request --operation syncPeer",
  },
  {
    operationId: "resolveSyncConflict",
    method: "post",
    path: "/peers/resolve_sync_conflict",
    adapter: "both",
    mcpTool: "resolve_sync_conflict",
    cliCommand: "request --operation resolveSyncConflict",
  },
  {
    operationId: "applySyncWebhook",
    method: "post",
    path: "/sync/webhook",
    adapter: "infra",
    notes: "Peer-to-peer sync webhook; signed with shared secret or AAuth.",
  },
  {
    operationId: "listSyncEntities",
    method: "post",
    path: "/sync/entities",
    adapter: "infra",
    notes: "Peer-to-peer snapshot listing for bilateral sync pulls.",
  },
  {
    operationId: "eventsStream",
    method: "get",
    path: "/events/stream",
    adapter: "cli",
    cliCommand: "request --operation eventsStream",
    notes: "Raw SSE stream for subscription_id; the CLI preserves frames until closure.",
  },
];

export const MCP_TOOL_TO_OPERATION_ID: Record<string, string> = {
  retrieve_file_url: "getFileUrl",
  retrieve_entity_snapshot: "getEntitySnapshot",
  list_observations: "listObservationsForEntity",
  retrieve_field_provenance: "getFieldProvenance",
  create_relationship: "createRelationship",
  create_relationships: "createRelationships",
  list_relationships: "listRelationshipsForEntity",
  query_contacts_at_company: "queryContactsAtCompany",
  retrieve_entities: "queryEntities",
  list_timeline_events: "listTimeline",
  list_entity_types: "listSchemas",
  describe_entity_type: "getSchemaByEntityType",
  describe_instance_policy: "describeInstancePolicy",
  merge_entities: "mergeEntities",
  split_entity: "splitEntity",
  list_potential_duplicates: "listPotentialDuplicates",
  store: "store",
  store_structured: "store",
  store_unstructured: "store",
  create_interpretation: "createInterpretation",
  list_interpretations: "listInterpretations",
  retrieve_entity_by_identifier: "retrieveEntityByIdentifier",
  identify_entity_by_signals: "identifyEntityBySignals",
  retrieve_related_entities: "retrieveRelatedEntities",
  retrieve_graph_neighborhood: "retrieveGraphNeighborhood",
  delete_entity: "deleteEntity",
  restore_entity: "restoreEntity",
  delete_relationship: "deleteRelationship",
  restore_relationship: "restoreRelationship",
  get_relationship_snapshot: "getRelationshipSnapshot",
  analyze_schema_candidates: "analyzeSchemaCandidates",
  audit_undeclared_fragments: "auditUndeclaredFragments",
  get_schema_recommendations: "getSchemaRecommendations",
  update_schema_incremental: "updateSchemaIncremental",
  register_schema: "registerSchema",
  register_relationship_type: "registerRelationshipType",
  list_relationship_types: "listRelationshipTypes",
  correct_transaction: "correctTransaction",
  correct: "correct",
  patch_array_item: "patchArrayItem",
  get_authenticated_user: "getAuthenticatedUser",
  get_session_identity: "getSessionInfo",
  health_check_snapshots: "healthCheckSnapshots",
  publish_rendered_page: "publishRenderedPage",
  list_recent_changes: "getRecordActivity",
  subscribe: "subscribe",
  unsubscribe: "unsubscribe",
  list_subscriptions: "listSubscriptions",
  get_subscription_status: "getSubscriptionStatus",
  list_peers: "listPeers",
  add_peer: "addPeer",
  remove_peer: "removePeer",
  get_peer_status: "getPeerStatus",
  sync_peer: "syncPeer",
  resolve_sync_conflict: "resolveSyncConflict",
  neotoma_turn_summary: "turnSummary",
  submit_issue: "issuesSubmit",
  add_issue_message: "issuesAddMessage",
  get_issue_status: "issuesGetStatus",
  sync_issues: "issuesSync",
};

export const MCP_ONLY_TOOLS: string[] = [];

export const MCP_TOOL_TO_CLI_COMMAND: Record<string, string> = {
  get_entity_type_counts: "stats entities",
  get_authenticated_user: "auth whoami",
  get_session_identity: "auth session",
  health_check_snapshots: "snapshots check",
  retrieve_entity_by_identifier: "entities search <identifier>",
  retrieve_related_entities: "entities related <entityId>",
  retrieve_graph_neighborhood: "entities neighborhood <nodeId>",
  get_relationship_snapshot:
    "relationships get-snapshot <relationshipType> <sourceEntityId> <targetEntityId>",
  analyze_schema_candidates: "schemas analyze",
  audit_undeclared_fragments: "schemas audit-fragments",
  get_schema_recommendations: "schemas recommend <entityType>",
  update_schema_incremental: "schemas update <entityType>",
  register_schema: "schemas register <entityType>",
  correct_transaction: "request --operation correctTransaction",
  correct: "corrections create <entityId> <entityType> <field> <value>",
  patch_array_item: "array-item patch <entityId> <entityType> <field> <keyField> <keyValue>",
  create_interpretation: "interpretations create",
  list_interpretations: "interpretations list",
};

export function getOpenApiOperationMapping(
  operationId: string
): OpenApiOperationMapping | undefined {
  return OPENAPI_OPERATION_MAPPINGS.find((mapping) => mapping.operationId === operationId);
}

const SAFE_ARG_FIELDS = new Set([
  "entity_id",
  "entity_type",
  "source_id",
  "relationship_type",
  "source_entity_id",
  "target_entity_id",
  "direction",
  "limit",
  "offset",
  "include_snapshots",
  "include_merged",
  "include_entities",
  "include_sources",
  "include_events",
  "include_observations",
  "max_hops",
  "after_date",
  "before_date",
  "event_type",
  "field",
]);

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b)
    );
    const serialized = entries.map(([key, val]) => `"${key}":${stableStringify(val)}`);
    return `{${serialized.join(",")}}`;
  }
  return JSON.stringify(value);
}

function sanitizeCliArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object") {
    return {};
  }
  const input = args as Record<string, unknown>;
  const sanitizedEntries = Object.keys(input)
    .sort()
    .map((key) => {
      const value = input[key];
      if (!SAFE_ARG_FIELDS.has(key)) {
        return [key, "<redacted>"] as const;
      }
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        return [key, value] as const;
      }
      if (Array.isArray(value)) {
        return [
          key,
          value.map((item) => (typeof item === "string" ? item : "<redacted>")),
        ] as const;
      }
      return [key, "<redacted>"] as const;
    });
  return Object.fromEntries(sanitizedEntries);
}

export function buildCliEquivalentInvocation(toolName: string, args: unknown): string {
  const operationId = MCP_TOOL_TO_OPERATION_ID[toolName];
  if (!operationId) {
    const cliCommand = MCP_TOOL_TO_CLI_COMMAND[toolName];
    if (cliCommand) {
      const sanitized = sanitizeCliArgs(args);
      const userId =
        args &&
        typeof args === "object" &&
        typeof (args as Record<string, unknown>).user_id === "string"
          ? (args as Record<string, unknown>).user_id
          : "<user_id>";
      const payload = stableStringify({ args: sanitized });
      return `neotoma ${cliCommand} --user-id ${userId} --args '${payload}' --json`;
    }
    return `neotoma mcp-only --tool ${toolName}`;
  }
  const operation = getOpenApiOperationMapping(operationId);
  const sanitized = sanitizeCliArgs(args);
  const paramKey = operation?.method === "get" ? "query" : "body";
  const payload = stableStringify({ [paramKey]: sanitized });
  return `neotoma request --operation ${operationId} --params '${payload}' --json`;
}
