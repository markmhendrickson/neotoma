import {
  withholdSecretFields,
  SecretFieldQueryError,
  SECRET_FIELD_QUERY_HINT,
  assertFilterablePreconditions,
} from "./services/secret_fields.js";
import { withholdStoredNames, withholdStoredSnapshot } from "./services/secret_names.js";
import { getFieldProvenance, FieldProvenanceError } from "./services/field_provenance.js";
import { isVisibleEntityForRead } from "./services/visible_entity_read.js";
import {
  isReadUnavailable,
  READ_UNAVAILABLE_CODE,
  READ_UNAVAILABLE_MESSAGE,
} from "./services/read_unavailable.js";
import { buildStorageDisclosure } from "./services/storage_disclosure.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  InitializeRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { db } from "./db.js";
import { isValidSnapshotFieldName } from "./services/entity_queries.js";
import { logger } from "./utils/logger.js";
import { withPatternBudget, SchemaPatternRefusalError } from "./services/safe_pattern.js";
import { connectionIdForLog } from "./utils/connection_id_log.js";
import { z } from "zod";
import { collapsedEntityReadContract } from "./shared/entity_read_contract.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as yaml from "js-yaml";
import { config } from "./config.js";
import { queryEntitiesWithCount } from "./shared/action_handlers/entity_handlers.js";
import {
  EXACT_IDENTITY_REQUEST_MESSAGE,
  exactIdentityRequested,
  readExactIdentity,
} from "./shared/action_handlers/exact_identity_read.js";
import { buildCliEquivalentInvocation } from "./shared/contract_mappings.js";
import { NON_SCHEMA_META_KEYS } from "./shared/schema_meta_keys.js";
import { readPackageVersion } from "./shared/package_version.js";
import { filterInstallableSkillNames } from "./shared/skill_deprecation.js";
import { buildToolDefinitions } from "./tool_definitions.js";
import {
  MCP_META_SERVER_INFO,
  MCP_MODERN_SUPPORTED_VERSIONS,
  MCP_STATELESS_CACHE_HINT,
  SingleExchangeTransport,
  jsonRpcIdOf,
  shapeModernResponse,
  statelessAuthFailureJsonRpcBody,
  type McpStatelessAuthFailure,
} from "./mcp_http_stateless.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { IncomingHttpHeaders } from "node:http";
import {
  AnalyzeSchemaCandidatesRequestSchema,
  AuditUndeclaredFragmentsRequestSchema,
  CorrectEntityRequestSchema,
  PatchArrayItemRequestSchema,
  CreateInterpretationRequestSchema,
  CreateRelationshipsRequestSchema,
  CreateRelationshipRequestSchema,
  EntitySnapshotRequestSchema,
  FieldProvenanceRequestSchema,
  GetSchemaRecommendationsRequestSchema,
  ListEntityTypesRequestSchema,
  DescribeEntityTypeRequestSchema,
  ListObservationsRequestSchema,
  ListRelationshipsRequestSchema,
  QueryContactsAtCompanyRequestSchema,
  MergeEntitiesRequestSchema,
  SplitEntityRequestSchema,
  DeleteEntityRequestSchema,
  DeleteRelationshipRequestSchema,
  RestoreEntityRequestSchema,
  RestoreRelationshipRequestSchema,
  RelationshipSnapshotRequestSchema,
  RetrieveEntitiesRequestSchema,
  RetrieveEntityByIdentifierSchema,
  IdentifyEntityBySignalsSchema,
  RetrieveGraphNeighborhoodSchema,
  RetrieveRelatedEntitiesSchema,
  StoreRelationshipInputSchema,
  TimelineEventsRequestSchema,
  UpdateSchemaIncrementalRequestSchema,
  RegisterSchemaRequestSchema,
  IntakeHintSchema,
  IssuesSyncRepoSchema,
  DataOriginSchema,
  DATA_ORIGIN_WITHOUT_ENTITIES_ISSUE,
  dataOriginHasEntities,
  refineEntityDataOrigins,
  type DataOrigin,
  ObservationSourceSchema,
  type StoreInterpretationInput,
} from "./shared/action_schemas.js";
import { ensureLocalDevUser } from "./services/local_auth.js";
import {
  resolveGateAssignedConnectionUserId,
  STATIC_BEARER_SHARED_GRAPH_CONNECTION_ID,
  dropGateOnlyConnectionId,
} from "./services/static_bearer_identity.js";
import type { RelationshipType } from "./services/relationships.js";
import { UnregisteredRelationshipTypeError } from "./services/relationships.js";
import { AgentCapabilityError, getAgentRetrieveMode } from "./services/agent_capabilities.js";
import {
  currentRetrieveScope,
  entityTypesById,
  filterSourceIdsToScope,
  enforceFullRetrieveScope,
  enforceRetrieveBinding,
  enforceRetrieveForEntityIds,
  enforceRetrieveForEntityTypes,
  filterEdgesToScope,
  filterRelationshipRowsToScope,
  isRetrieveScopeBound,
  narrowQueryToScope,
  narrowTraversalToScope,
  narrowingScopeForList,
  runWithRetrieveAuditOperation,
} from "./services/retrieve_capability.js";
import {
  retrieveClassForResource,
  retrieveClassForTool,
  retrieveOperationIdForTool,
} from "./shared/retrieve_scope_classification.js";
import { InvalidEntityTypeError } from "./services/store_admission.js";
import {
  ISSUE_THREAD_ENTITY_TYPES,
  assertCurrentAgentMay,
  assertCurrentAgentMayOnEntities,
  assertCurrentAgentMayLink,
  assertCurrentAgentMayStoreEntities,
  assetEntityTypeForMimeType,
  storeEntityTypeOf,
} from "./services/mutation_capability.js";
import {
  DEFAULT_OBSERVATION_SOURCE,
  buildObservationRow,
  findExistingObservation,
  insertObservationRow,
} from "./services/observation_insert.js";
import { OwnedEntityNotFoundError, SOURCES_STORAGE_BUCKET } from "./services/scoped_reads.js";
import {
  relationshipRefusalFromError,
  storeRelationshipResponseFields,
  unattemptedStoreRelationshipResponseFields,
  unresolvedRelationshipRefusal,
  type StoreRelationshipCreated,
  type StoreRelationshipRefused,
} from "./services/store_relationships.js";
import type { SchemaDefinition } from "./services/schema_registry.js";
import {
  extractTextFromBuffer,
  getPdfFirstPageImageDataUrl,
  getMimeTypeFromExtension,
  sniffMimeTypeFromBuffer,
} from "./services/file_text_extraction.js";
import {
  softDeleteEntity as softDeleteEntityService,
  softDeleteRelationship as softDeleteRelationshipService,
  restoreEntity as restoreEntityService,
  restoreRelationship as restoreRelationshipService,
} from "./services/deletion.js";
import {
  prepareEntitySnapshotWithEmbedding,
  upsertEntitySnapshotWithEmbedding,
} from "./services/entity_snapshot_embedding.js";
import { getLatestFromRegistry, isUpdateAvailable, formatUpgradeCommand } from "./version_check.js";
import {
  buildSessionInfo,
  resolveConfiguredSessionOrigin,
  type SessionOriginInfo,
} from "./services/session_info.js";
import {
  getActiveStandingRulesResult,
  renderStandingRulesSectionForLookup,
  STANDING_RULES_AFTER_AUTHENTICATION_NOTICE,
  type StandingRule,
} from "./services/standing_rules.js";
import {
  getInstanceSkillsResult,
  renderInstanceSkillsSection,
  type InstanceSkill,
} from "./services/skills/instance_skills.js";
import { evaluateStoreWarningRule } from "./services/store_warning_rule.js";
import { AttributionPolicyError } from "./services/attribution_policy.js";
import { OverridePolicyViolationError } from "./services/override_validation.js";
import { EntityOwnerConflictError } from "./services/entity_resolution.js";
import { CursorError } from "./services/entity_cursor.js";
import { StorePolicyDeniedError, StorePolicyUnavailableError } from "./services/instance_policy.js";
import {
  getCurrentAAuthAdmission,
  getCurrentAttributionDecision,
  getCurrentMcpConnectionId,
  getRequestContext,
  runWithRequestContext,
} from "./services/request_context.js";
import { timeMcpIdentifierLookup } from "./services/mcp_lookup_timing.js";
import type { AAuthAdmissionContext } from "./services/protected_entity_types.js";
import { emitStoreWriteEvents } from "./events/substrate_store_emit.js";
import { retrieveEntityByIdentifierWithFallback } from "./shared/action_handlers/entity_identifier_handler.js";
import { identifyEntityBySignals } from "./services/entity_signal_resolver.js";
import {
  createAgentIdentity as buildAgentIdentity,
  normaliseClientName,
  type AAuthRequestContext,
  type AgentIdentity,
  type AttributionDecisionDiagnostics,
  type AuthenticatedPrincipal,
} from "./crypto/agent_identity.js";
import { getOrCreateMemberAttributionId } from "./services/member_attribution.js";
import { renderInstructionsIndex } from "./services/instructions_index.js";
import {
  composeInstructions,
  extractFirstFencedCodeBlock,
  readMcpInstructionsMarkdown,
  resolveNeotomaPackageRoot,
} from "./mcp_instruction_doc.js";
import {
  addIssueMessage,
  getIssueStatus,
  submitIssue,
} from "./services/issues/issue_operations.js";
import { syncIssuesFromGitHub } from "./services/issues/sync_issues_from_github.js";
import { computeEntitySnapshotAtTime } from "./services/entity_snapshot_at_time.js";
import {
  asOfEcho,
  hasAsOfCutoff,
  listRelationshipsAsOf,
  retrieveRelatedEntitiesAsOf,
} from "./services/record_as_of.js";
import { runtimeEnv } from "./config_embedded.js";
import {
  READ_RESOURCE_KINDS,
  READ_TOOL_NAMES,
  admittedAgentLabel,
  parseToolResultPayload,
  readLogEnabled,
  readLogWriterInstalled,
  resourceReadOperation,
  searchQueryLength,
  writeReadLog,
} from "./services/read_log.js";

type StoreRelationshipRef = {
  relationship_type: string;
  source_index?: number;
  target_index?: number;
  source_entity_id?: string;
  target_entity_id?: string;
  metadata?: Record<string, unknown>;
};

const MCP_DOCS_SUBDIR = ["docs", "developer", "mcp"] as const;
const TIMELINE_WIDGET_RESOURCE_URI = "ui://neotoma/timeline_widget";
const TURN_SUMMARY_WIDGET_RESOURCE_URI = "ui://neotoma/turn-summary";
const ADVISORY_VISIBILITY_DEPRECATION =
  "visibility 'advisory' is deprecated; use 'private' instead.";

/**
 * Compact fallback delivered when `docs/developer/mcp/instructions.md` is
 * unreadable (packaged app, broken path, empty file). Aligned with the
 * critical invariants of the canonical [TURN LIFECYCLE] / [STORE RECIPES] /
 * [COMMUNICATION & DISPLAY] / [ERRORS & RECOVERY] sections so the agent
 * can still complete a well-formed turn.
 *
 * Tested by `tests/unit/mcp_instructions_fallback_invariants.test.ts`.
 */
const MCP_INTERACTION_INSTRUCTIONS_COMPACT_BODY_LINES = [
  "Every turn, do the following in order — do not skip steps:",
  "1. Bounded retrieval: for entities implied by the user message, use retrieve_entity_by_identifier for concrete identifiers and retrieve_entities for category/list queries.",
  '2. User-phase store: store the conversation, the current user message, and any entities implied by the message in ONE **`store`** call (deprecated alias: store_structured). entities = [ { entity_type: "conversation", conversation_id, target_id? when bounded retrieval found the existing conversation, title?, thread_kind?, client_name?/harness?, repository_name?/repository_root?/repository_remote?, scope_summary? }, { entity_type: "conversation_message", role: "user", sender_kind: "user", content: "<exact message>", turn_key: "{conversation_id}:{turn_id}" }, …extracted entities… ]. Relationships: PART_OF from message to conversation; REFERS_TO from message to each extracted entity. Context fields are optional and never identity-bearing; do not store raw git status, terminal output, file contents, secrets, or large open-file lists by default. MUST NOT skip for greetings or minimal messages.',
  "3. Other actions: host IDE tools and other MCP tools may run only after steps 1 and 2.",
  "4. Compose reply: synthesize the answer using retrieval results and tool output.",
  '5a. Closing store: call **`store`** with entities = [ { entity_type: "conversation_message", role: "assistant", sender_kind: "assistant", content: "<exact reply text>", turn_key: "{conversation_id}:{turn_id}:assistant" } ] and idempotency_key "conversation-{conversation_id}-{turn_id}-assistant-{suffix}".',
  "5b. Closing relationship: create_relationship(PART_OF, source=assistant message entity_id, target=conversation entity_id). Include REFERS_TO from assistant message to every entity the reply materially cites or produces.",
  "5c. FORBIDDEN: persisting the user message without storing the assistant reply when you did reply; ending the turn without the closing assistant store when you produced a user-visible reply.",
  "",
  "Idempotency: use conversation-{conversation_id}-{turn_id}-{timestamp_ms} so each turn store creates a new observation. Include stable turn_key on every message entity.",
  'Fallback IDs: if the host provides no conversation_id/turn_id, use idempotency_key "conversation-chat-<turn>-<timestamp_ms>" and turn_key "chat:<turn>".',
  "",
  "FORBIDDEN: skipping Neotoma for an entire rapid-fire session; persisting only the user message; ending the turn without the closing assistant store.",
  "",
  "Display rule: when a turn creates, updates, or retrieves non-chat entities, render `🧠 Neotoma — [<conversation name>](<origin>/conversations/<id>)` with Created/Updated/Retrieved groups. Use `get_session_identity.origins.inspector_origin` as `<origin>` when present; if absent, do NOT guess sandbox/localhost; render labels without links. Each bullet: emoji + label + linked entity_type only when origin and entity_id are known.",
  "",
  "Schema/fidelity: for known entity_types (seen this session), check declared fields via get_schema_recommendations or an existing snapshot before storing; use declared fields, invent snake_case only for unfit data. unknown_fields_count > 0 = mandatory repair before closing store. FORBIDDEN: inventing all fields for a known type without checking; ignoring unknown_fields_count > 0.",
  "",
  "Per-turn QA: before finalizing, self-audit for missing user/assistant stores, missing PART_OF/REFERS_TO/EMBEDS relationships, orphaned entities, missing provenance, ignored ErrorEnvelope, and source extraction mistakes. Repair safe gaps in-turn; otherwise list Issues with immediate meaning, risk if unresolved, and recommended resolution.",
  "",
  "Product-bug repair escalation: when a Neotoma MCP/API/tooling call fails during compliance or QA repair, classify before stopping. Fix caller payload/procedure issues and retry. If it appears to be a deterministic Neotoma product bug and you are inside the Neotoma source checkout, proactively inspect tool docs, trace code, read canonical docs, add or find focused tests, apply the smallest safe fix, and run targeted validation. Stop and ask before schema migrations, auth/security, foundation docs, or destructive data repair. Outside the repo, submit_issue with redacted reproduction instead of editing the consumer project.",
  "",
  "Issue reporting QA: every Issues item about Neotoma product/tooling/doc behavior needs a local fix (inside the repo) or submit_issue (outside). Show skipped-filing decisions in the Issues group.",
  "",
  "Store retry policy: if **`store`** fails, (1) fix caller payload issues first (for conversation heuristic-name collision, reuse bounded-retrieval entity with target_id or stable conversation_id) and retry once; (2) if it fails again, surface the error to the user before responding; (3) do not silently skip storage.",
  "",
] as const;

export const MCP_INTERACTION_INSTRUCTIONS_FALLBACK = [
  "[COMPACT MODE — runtime fallback]",
  ...MCP_INTERACTION_INSTRUCTIONS_COMPACT_BODY_LINES,
  "(This is the runtime fallback because docs/developer/mcp/instructions.md was unreadable; reconnect after the docs are restored to receive the full instruction block.)",
].join("\n");

/**
 * Same operational contract as {@link MCP_INTERACTION_INSTRUCTIONS_FALLBACK}, without the
 * “unreadable file” framing. Returned when NEOTOMA_MCP_COMPACT_INSTRUCTIONS=1 so agents that
 * already load full Neotoma workspace rules can omit the huge fenced MCP block from context.
 */
export const MCP_INTERACTION_INSTRUCTIONS_COMPACT_DUAL_HOST = [
  "[COMPACT MODE — NEOTOMA_MCP_COMPACT_INSTRUCTIONS]",
  ...MCP_INTERACTION_INSTRUCTIONS_COMPACT_BODY_LINES,
  "(Intentional compact mode: NEOTOMA_MCP_COMPACT_INSTRUCTIONS=1. Full MCP block: docs/developer/mcp/instructions.md or `neotoma instructions print`. When the host also loads expanded Neotoma workspace rules, treat those as canonical for behavior not covered here.)",
].join("\n");

/**
 * MCP surfaces declared on {@link McpServer} construction. Custom initialize handlers
 * must echo the same object: returning bare `tools: {}` drops `listChanged`, which
 * breaks some clients' tool discovery / UI (e.g. Cursor) even when `tools/list` works.
 */
/**
 * `server/discover` request (MCP 2026-07-28, SEP-2575). The request carries no
 * parameters beyond the standard `_meta`. Not in @modelcontextprotocol/sdk 1.x,
 * so declared here (#2070).
 */
const ServerDiscoverRequestSchema = z.object({
  method: z.literal("server/discover"),
  params: z
    .object({ _meta: z.record(z.unknown()).optional() })
    .passthrough()
    .optional(),
});

const NEOTOMA_MCP_DECLARED_CAPABILITIES = {
  tools: { listChanged: true },
  resources: {},
} as const;

/** Set once the stdio entrypoint's process-level signal handlers are installed. */
let stdioSignalHandlersInstalled = false;

/**
 * Install the stdio entrypoint's process-level signal handlers, once per
 * process. Returns true when this call installed them.
 *
 * - SIGINT closes the stdio server, then exits.
 * - SIGPIPE exits cleanly when the stdio pipe breaks (e.g. machine sleep/wake,
 *   or the client closes the pipe), so the client shows a clean disconnect and
 *   restarts the server.
 *
 * Only the stdio entrypoint calls this. HTTP servers own their own signal
 * handling (see the entrypoint block at the end of actions.ts), and a
 * per-instance registration would retain every instance it closed over.
 *
 * Skipped under NODE_ENV=test: registering process.on('SIGINT') makes vitest
 * report "Worker exited unexpectedly" when it terminates workers after a run.
 */
export function installStdioSignalHandlers(close: () => Promise<void>): boolean {
  if (stdioSignalHandlersInstalled) return false;
  if (runtimeEnv().NODE_ENV === "test") return false;
  stdioSignalHandlersInstalled = true;

  process.on("SIGINT", async () => {
    await close();
    process.exit(0);
  });
  process.on("SIGPIPE", () => {
    process.exit(0);
  });
  return true;
}

type StoreStructuredInternalOptions = {
  expectedEntityAbsent?: boolean;
  commit?: boolean;
  strict?: boolean;
  observationSource?: import("./shared/action_schemas.js").ObservationSource;
  sourcePeerId?: string | null;
  interpretation?: StoreInterpretationInput;
  interpretationSourceId?: string;
  /** Effective data origin per entity index (#2242); see provenance_data_origin.ts. */
  dataOrigins?: Array<DataOrigin | undefined>;
  /**
   * When true, `related_entities` in the response carries each related
   * entity's full row and current snapshot. Default (omitted/false): compact
   * `{id, entity_type, canonical_name}` entries only.
   */
  includeRelatedSnapshots?: boolean;
};

/**
 * One entry of the store response's `related_entities` array in its compact
 * (default) form. The full entity row and snapshot are available on request
 * (`include_related_snapshots`) or by retrieving the entity by id.
 */
export interface CompactRelatedEntity {
  id: string;
  entity_type: string;
  canonical_name: string | null;
}

/** Check the entity names in a tool result against stored values. */
async function withholdStoredResultNames<T extends { content: Array<{ text: string }> }>(
  result: T
): Promise<T> {
  for (const part of result.content) {
    if (typeof part.text !== "string") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(part.text);
    } catch {
      continue;
    }
    const cleaned = await withholdStoredNames(parsed);
    if (cleaned !== parsed) part.text = JSON.stringify(cleaned);
  }
  return result;
}

export class NeotomaServer {
  private readonly mcpServer: McpServer;
  private authenticatedUserId: string | null = null;
  /**
   * #2240: the signed-in member behind this server's authenticated identity —
   * their per-instance write-attribution id — paired with the graph user_id it
   * was resolved alongside. Every change of identity goes through
   * {@link setAuthenticatedIdentity}, which sets or clears the two together,
   * so a principal cannot survive an identity change it was not resolved with.
   * Only {@link adoptConnectionIdentity} (a verified sign-in recorded on an
   * OAuth connection row) ever supplies one. {@link currentAuthenticatedPrincipal}
   * additionally refuses a principal whose graph no longer matches, as a
   * second line against a direct field write.
   */
  private authenticatedPrincipal: { graphUserId: string; actorId: string } | null = null;
  private sessionToken: string | null = null;
  private requestAuth: Map<string, { userId: string; token: string }> = new Map();
  /** Connection ID set from HTTP layer so handlers get auth even when SDK does not pass requestInfo */
  private sessionConnectionId: string | null = null;
  /** AAuth-verified agent context propagated from the HTTP middleware (Phase 1). */
  private sessionAAuth: AAuthRequestContext | null = null;
  /** Client self-report from MCP initialize `clientInfo` (fallback attribution). */
  private sessionClientInfo: { name?: string; version?: string } | null = null;
  /** Browser app origin resolved by HTTP transport or explicit public URL config. */
  private sessionAppOrigin: string | null = null;
  private sessionAppOriginSource: SessionOriginInfo["source"] | null = null;
  /** Tool descriptions loaded from docs/developer/mcp/tool_descriptions.yaml; empty Map if file missing */
  private toolDescriptions: Map<string, string> = new Map();
  /** In-memory cache for npm registry dist-tags: key = "packageName:distTag", value = { version, until } */
  private registryCache = new Map<string, { version: string; until: number }>();
  private static REGISTRY_CACHE_TTL_MS = 10 * 60 * 1000;
  private static INIT_UPDATE_NOTICE_TIMEOUT_MS = 750;
  private static RUNTIME_UPDATE_NOTICE_TIMEOUT_MS = 200;
  private static RUNTIME_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
  private isHTTPTransportSession = false;
  private nextRuntimeUpdateCheckAt = 0;
  private lastNotifiedUpdateVersion: string | null = null;

  constructor() {
    this.mcpServer = new McpServer(
      {
        name: "neotoma",
        version: readPackageVersion(config.projectRoot),
      },
      {
        capabilities: NEOTOMA_MCP_DECLARED_CAPABILITIES,
      }
    );

    this.toolDescriptions = this.loadToolDescriptionsMap();
    this.setupInitializeHandler();
    this.setupToolHandlers();
    this.setupResourceHandlers();
    this.setupErrorHandler();
  }

  private mcpDocsPath(): string {
    return join(config.projectRoot, ...MCP_DOCS_SUBDIR);
  }

  private getMcpInteractionInstructions(): string {
    if (config.mcpCompactInstructions) {
      return MCP_INTERACTION_INSTRUCTIONS_COMPACT_DUAL_HOST;
    }
    const roots = [config.projectRoot, resolveNeotomaPackageRoot()];
    const seen = new Set<string>();
    for (const root of roots) {
      const key = resolve(root);
      if (seen.has(key)) continue;
      seen.add(key);
      const raw = readMcpInstructionsMarkdown(root);
      if (!raw) continue;
      const text = extractFirstFencedCodeBlock(raw);
      if (text) return text;
    }
    return MCP_INTERACTION_INSTRUCTIONS_FALLBACK;
  }

  private getUnauthenticatedInstructions(): {
    instructions: string;
    serverInfoDescription: string;
  } {
    const fallback = {
      instructions: "Authentication needed. Use the Connect button to sign in.",
      serverInfoDescription:
        "Authentication needed. Use the Connect button to sign in and access tools.",
    };
    const path = join(this.mcpDocsPath(), "unauthenticated.md");
    try {
      const raw = readFileSync(path, "utf-8");
      const blocks = raw.match(/```\s*\n?([\s\S]*?)```/g);
      if (blocks && blocks.length >= 2) {
        const a = blocks[0].replace(/^```\s*\n?|```$/g, "").trim();
        const b = blocks[1].replace(/^```\s*\n?|```$/g, "").trim();
        if (a && b) return { instructions: a, serverInfoDescription: b };
      }
    } catch {
      // File missing or unreadable; use fallback
    }
    return fallback;
  }

  private loadToolDescriptionsMap(): Map<string, string> {
    const path = join(this.mcpDocsPath(), "tool_descriptions.yaml");
    try {
      const raw = readFileSync(path, "utf-8");
      const data = yaml.load(raw) as { tools?: Record<string, string> } | undefined;
      if (data?.tools && typeof data.tools === "object") {
        return new Map(Object.entries(data.tools));
      }
    } catch {
      // File missing or invalid; use empty Map so tools keep inline descriptions
    }
    return new Map();
  }

  /**
   * Return the list of skill names available in the installed Neotoma package.
   *
   * Skills live under `<package_root>/skills/<skill-name>/SKILL.md`. This
   * method enumerates the top-level subdirectories of `skills/` and returns
   * their names so harnesses receive the list at `initialize` time without a
   * separate discovery round-trip.
   *
   * Returns an empty array when the `skills/` directory is absent (e.g. in
   * development checkouts that have not yet staged skill assets, in test
   * environments with stripped package layouts, or on a hosted instance whose
   * skills live in the graph rather than on disk).
   *
   * This is only one of two skill sources. Graph-stored `skill` entities are
   * read separately by `getInstanceSkills()` and unioned with this list in
   * {@link buildAuthenticatedInitializeResponse} (issue #2046).
   *
   * Excludes skills whose `SKILL.md` frontmatter declares `deprecated: true`
   * (retired primitive wrappers kept on disk only for link compatibility —
   * see `src/shared/skill_deprecation.ts`) so a session is never told to
   * invoke a skill this instance no longer installs by default.
   */
  private getAvailableSkills(): string[] {
    return this.getPackageSkills().installable;
  }

  /**
   * Package skills split into the installable set (what
   * {@link getAvailableSkills} returns) and the deprecated set. The deprecated
   * set lets the `initialize` union drop a graph-stored `skill` row that reuses
   * a retired package name: package skills win on name collision
   * (`materializeInstanceSkills` never writes such a row locally), so
   * advertising it would re-offer the retired skill under the same name.
   */
  private getPackageSkills(): { installable: string[]; deprecated: string[] } {
    const roots = [config.projectRoot, resolveNeotomaPackageRoot()];
    const seen = new Set<string>();
    for (const root of roots) {
      const key = resolve(root);
      if (seen.has(key)) continue;
      seen.add(key);
      const skillsDir = join(root, "skills");
      if (!existsSync(skillsDir)) continue;
      try {
        const entries = readdirSync(skillsDir, { withFileTypes: true });
        const all = entries.filter((d) => d.isDirectory()).map((d) => d.name);
        const installable = filterInstallableSkillNames(skillsDir, all).sort();
        if (installable.length > 0) {
          const kept = new Set(installable);
          return { installable, deprecated: all.filter((n) => !kept.has(n)).sort() };
        }
      } catch {
        // Unreadable; try next root
      }
    }
    return { installable: [], deprecated: [] };
  }

  /**
   * Setup MCP initialize request handler for authentication
   * Supports both OAuth connections (recommended) and session tokens (deprecated)
   * Works with both stdio (env vars) and HTTP (request context) transports
   */
  private setupInitializeHandler(): void {
    this.mcpServer.server.setRequestHandler(InitializeRequestSchema, async (request, extra) => {
      const requestId = request.params?.clientInfo?.name || randomUUID();

      // Capture self-reported client info for fallback attribution (Phase 1.6).
      // This is NOT verified — it is whatever the MCP client put on the wire.
      const rawName = request.params?.clientInfo?.name;
      const rawVersion = request.params?.clientInfo?.version;
      this.setSessionClientInfo({
        name: typeof rawName === "string" ? rawName : undefined,
        version: typeof rawVersion === "string" ? rawVersion : undefined,
      });

      // Detect transport type: HTTP has requestInfo, stdio does not
      const isHTTPTransport = !!extra?.requestInfo;
      this.isHTTPTransportSession = isHTTPTransport;
      const updateNotice = await this.getInitializeUpdateNotice(isHTTPTransport);

      const allHeaders = (extra?.requestInfo as any)?.headers || {};
      const connectionId = await this.resolveRequestConnectionId(
        allHeaders,
        extra?.authInfo,
        isHTTPTransport
      );

      const outcome = await this.resolveAuthentication({
        connectionId,
        isHTTPTransport,
        requestId,
      });
      if (outcome === "authenticated") {
        return await this.buildAuthenticatedInitializeResponse(updateNotice);
      }
      // No authentication method provided - return with OAuth capabilities
      // This allows Cursor to show "Connect" button for OAuth
      return this.getUnauthenticatedResponse(outcome === "invalid_connection");
    });
  }

  /**
   * Resolve the connection id a request authenticates with: the HTTP-layer
   * value (set by actions.ts) first, then the SDK auth info, then (HTTP) the
   * gate-resolved value on the request context or (stdio) the environment. When none is present but the
   * request carries a Bearer token, resolve the connection from the token.
   *
   * Reads only the inputs passed in plus this instance's HTTP-layer connection
   * id, so the legacy initialize handler and the 2026-07-28 stateless path
   * (#2070) resolve identity the same way.
   */
  private async resolveRequestConnectionId(
    allHeaders: Record<string, unknown>,
    authInfo: unknown,
    isHTTPTransport: boolean,
    logLabel: "Initialize" | "Stateless request" = "Initialize"
  ): Promise<string | undefined> {
    // Extract connection_id. On HTTP it comes only from the /mcp gate's
    // resolved decision (this instance's value set by the HTTP layer, else the
    // gate-resolved value on the request context); the request's own
    // X-Connection-Id header is never read here, so the server cannot resolve
    // an identity the gate did not.
    const authHeader = allHeaders["authorization"] || allHeaders["Authorization"];
    let connectionId =
      this.sessionConnectionId ||
      (authInfo as any)?.connectionId ||
      (isHTTPTransport
        ? getCurrentMcpConnectionId()
        : dropGateOnlyConnectionId(runtimeEnv().NEOTOMA_CONNECTION_ID)) ||
      undefined;

    // If no connection ID header, try to get it from Bearer token
    if (
      !connectionId &&
      authHeader &&
      typeof authHeader === "string" &&
      authHeader.startsWith("Bearer ")
    ) {
      try {
        const token = authHeader.substring(7);
        const { validateTokenAndGetConnectionId } = await import("./services/mcp_oauth.js");
        const { connectionId: resolvedConnectionId } = await validateTokenAndGetConnectionId(token);
        connectionId = resolvedConnectionId;
        logger.info(
          `[MCP Server] Resolved connection ID from Bearer token (${connectionIdForLog(connectionId)})`
        );
      } catch (error: any) {
        logger.error(
          `[MCP Server] Failed to resolve connection ID from Bearer token: ${error.message}`
        );
      }
    }

    // Stdio + encryption off: no auth required, same as HTTP (actions.ts sets x-connection-id to dev-local)
    if (!connectionId && !isHTTPTransport && !config.encryption.enabled) {
      connectionId = "dev-local";
    }

    logger.info(
      `[MCP Server] ${logLabel}: connectionId=${connectionIdForLog(connectionId)}, authHeader=${authHeader ? "present" : "missing"}`
    );
    return typeof connectionId === "string" ? connectionId : undefined;
  }

  /**
   * Authenticate this server instance from one request's credentials: an
   * OAuth / dev-local / test connection id, else a verified AAuth admission
   * read from the request-scoped AsyncLocalStorage context. Sets
   * `authenticatedUserId` on success.
   *
   * Shared by the legacy `initialize` handler (once per session) and the
   * 2026-07-28 stateless path (once per request, on a fresh instance that is
   * discarded afterwards, #2070). Nothing here reads a previous request's
   * state: every input is the current request's.
   */
  private async resolveAuthentication(input: {
    connectionId: string | undefined;
    isHTTPTransport: boolean;
    requestId: string;
  }): Promise<"authenticated" | "unauthenticated" | "invalid_connection"> {
    const { connectionId, isHTTPTransport, requestId } = input;
    // #2240: a fresh resolution starts with no person. Only the OAuth
    // connection branch below can set one.
    this.setAuthenticatedIdentity(this.authenticatedUserId, null);

    if (connectionId) {
      // In test environment, allow test connection ID to bypass authentication
      const isTestEnv = runtimeEnv().NODE_ENV === "test" || runtimeEnv().VITEST === "true";
      if (connectionId === "test-connection-bypass" && isTestEnv) {
        this.setAuthenticatedIdentity("00000000-0000-0000-0000-000000000000", null);
        this.requestAuth.set(requestId, {
          userId: "00000000-0000-0000-0000-000000000000",
          token: "test-bypass-token",
        });
        logger.info(
          `[MCP Server] Using test authentication bypass (user: ${this.authenticatedUserId})`
        );
        return "authenticated";
      }

      // HTTP (insecure) no-auth: default to anonymous 000... user so unencrypted access is restricted.
      if (connectionId === "dev-local-http") {
        this.setAuthenticatedIdentity("00000000-0000-0000-0000-000000000000", null);
        this.requestAuth.set(requestId, {
          userId: "00000000-0000-0000-0000-000000000000",
          token: "dev-local-http",
        });
        logger.info(
          `[MCP Server] Using HTTP no-auth (anonymous user: ${this.authenticatedUserId})`
        );
        return "authenticated";
      }

      // Dev-local (HTTPS or secure): no-auth default with full dev user. Allowed when no creds over secure transport.
      if (connectionId === "dev-local") {
        const devUser = await ensureLocalDevUser();
        this.setAuthenticatedIdentity(devUser.id, null);
        this.requestAuth.set(requestId, {
          userId: devUser.id,
          token: "dev-local",
        });
        logger.info(`[MCP Server] Using dev-local auth (user: ${this.authenticatedUserId})`);
        return "authenticated";
      }

      // Static bearer under shared-graph mode: act as the shared graph owner.
      // Fails closed when shared-graph mode is no longer configured.
      if (connectionId === STATIC_BEARER_SHARED_GRAPH_CONNECTION_ID) {
        let sharedOwnerId: string | null;
        try {
          sharedOwnerId = await resolveGateAssignedConnectionUserId(connectionId);
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          logger.error(`[MCP Server] Static bearer shared-graph identity unavailable: ${msg}`);
          return "unauthenticated";
        }
        if (!sharedOwnerId) return "unauthenticated";
        this.setAuthenticatedIdentity(sharedOwnerId, null);
        this.requestAuth.set(requestId, {
          userId: sharedOwnerId,
          token: STATIC_BEARER_SHARED_GRAPH_CONNECTION_ID,
        });
        logger.info(
          `[MCP Server] Using static bearer as shared graph owner (user: ${this.authenticatedUserId})`
        );
        return "authenticated";
      }

      // OAuth flow - check if connection ID is valid
      try {
        const { getAccessTokenForConnection } = await import("./services/mcp_oauth.js");
        const { accessToken, userId, authenticatedUserId } =
          await getAccessTokenForConnection(connectionId);

        // Store auth per request (for HTTP) and at instance level (for stdio)
        this.requestAuth.set(requestId, { userId, token: accessToken });
        await this.adoptConnectionIdentity(userId, authenticatedUserId);
        this.sessionToken = accessToken;

        logger.info(
          `[MCP Server] Initialized with OAuth connection (${connectionIdForLog(connectionId)}, user: ${userId})`
        );
        return "authenticated";
      } catch (error: any) {
        const isConnectionNotFound =
          error.message?.includes("Connection not found") ||
          error.message?.includes("connection_id") ||
          error.code === "OAUTH_CONNECTION_NOT_FOUND";

        if (isConnectionNotFound) {
          logger.error(
            `[MCP Server] Invalid or expired X-Connection-Id (${connectionIdForLog(connectionId)}). Clearing connection ID.`
          );
          this.sessionConnectionId = null;
        } else {
          logger.error(`[MCP Server] OAuth initialization failed: ${error.message}`);
        }

        // Stdio + encryption off: fall back to dev-local (default user)
        if (!isHTTPTransport && !config.encryption.enabled) {
          logger.info(
            "[MCP Server] Stdio with encryption off: falling back to dev-local (no auth required)."
          );
          const devUser = await ensureLocalDevUser();
          this.setAuthenticatedIdentity(devUser.id, null);
          this.requestAuth.set(requestId, {
            userId: devUser.id,
            token: "dev-local",
          });
          return "authenticated";
        }

        return isConnectionNotFound ? "invalid_connection" : "unauthenticated";
      }
    }

    // Stronger AAuth Admission: a verified AAuth identity resolved to an
    // active `agent_grant` authenticates the MCP session as the grant
    // owner. Consulted only here — after OAuth connection-id / Bearer have
    // had their chance above — so those credentials keep precedence and
    // this is purely the no-OAuth fallback. Brings the MCP transport to
    // parity with the REST direct-write endpoints, which already honour
    // `req.aauthAdmission` (see `aauthAdmission()` middleware in actions.ts).
    //
    // Fail-safe by construction: `admitFromAAuthContext` only returns
    // `admitted: true` for a verified signature matched to an `active`
    // grant, and `user_id` is always the grant owner — never a
    // request-supplied id — so an AAuth caller cannot pivot owners.
    // Per-(op, entity_type) capability scope is enforced on each tool call,
    // identical to the REST path.
    //
    // Read from the request-scoped AsyncLocalStorage context (threaded by
    // actions.ts into the outer runWithRequestContext before transport
    // handling) rather than a shared session field. The outer context is
    // per-async-chain (per HTTP request), so concurrent admitted requests
    // from different grant owners cannot contaminate each other's admission.
    // The previous `this.sessionAdmission` single-field approach had a
    // cross-request race: request B's setSessionAdmission() could overwrite
    // the field in the window before request A read it, causing A to
    // authenticate as B's user_id (owner pivot).
    const admission = getCurrentAAuthAdmission();
    if (admission?.admitted && admission.user_id) {
      this.setAuthenticatedIdentity(admission.user_id, null);
      this.requestAuth.set(requestId, {
        userId: admission.user_id,
        token: `aauth:${admission.grant_id ?? "admitted"}`,
      });
      logger.info(
        `[MCP Server] Authenticated via AAuth admission (user: ${admission.user_id}, grant: ${admission.grant_id ?? "unknown"})`
      );
      return "authenticated";
    }

    return "unauthenticated";
  }

  // --------------------------------------------------------------------------
  // MCP 2026-07-28 stateless path (#2070)
  // --------------------------------------------------------------------------

  /**
   * `server/discover` (2026-07-28, SEP-2575). Registered only on stateless-path
   * instances (see {@link handleStatelessRequest}): stdio and legacy HTTP
   * sessions are initialize-based, and answering a dual-era client's
   * `server/discover` probe there would tell it to skip `initialize`, which is
   * where those transports authenticate. Carries protocol versions, this
   * server's declared capabilities, its identity and its instructions only:
   * no caller identity, no instance topology. The instructions are the same
   * composition `/mcp-interaction-instructions` serves publicly (the MCP
   * instruction block plus the instance data policy), led by the caller's
   * standing rules when THIS request authenticated, and by one fixed line
   * naming where rules are served when it did not. The result itself carries
   * no per-user data for an unauthenticated build: the rules come only from
   * the identity this request's own credentials resolved to.
   */
  private setupDiscoverHandler(): void {
    this.mcpServer.server.setRequestHandler(ServerDiscoverRequestSchema, async () =>
      this.buildDiscoverResult()
    );
  }

  /**
   * True once {@link handleStatelessRequest} has authenticated this request.
   * Stateless instances serve exactly one request, so this never outlives it.
   */
  private statelessRequestAuthenticated = false;

  async buildDiscoverResult(): Promise<Record<string, unknown>> {
    // Rules come only from the identity THIS request's credentials resolved
    // to (see handleStatelessRequest). An authenticated request whose user id
    // cannot be resolved reports the rules as unknown, never as none.
    // An authenticated request gets exactly the text a session `initialize`
    // would (same composition, so the two cannot drift); an unauthenticated
    // build carries no per-user rules or skills, only the fixed notice.
    let instructions: string;
    if (this.statelessRequestAuthenticated) {
      const lookupUserId = await this.resolveInstructionLookupUserId();
      instructions = (
        await this.composeSessionInstructions(this.getMcpInteractionInstructions(), lookupUserId)
      ).instructions;
    } else {
      instructions = composeInstructions({
        base: this.getMcpInteractionInstructions(),
        policySection: await this.renderPolicySectionForInstructions("discover "),
        standingRulesSection: STANDING_RULES_AFTER_AUTHENTICATION_NOTICE,
      });
    }
    return {
      resultType: "complete",
      supportedVersions: [...MCP_MODERN_SUPPORTED_VERSIONS],
      capabilities: { ...NEOTOMA_MCP_DECLARED_CAPABILITIES },
      instructions,
      ttlMs: MCP_STATELESS_CACHE_HINT.ttlMs,
      cacheScope: MCP_STATELESS_CACHE_HINT.cacheScope,
      _meta: { [MCP_META_SERVER_INFO]: this.getServerInfo() },
    };
  }

  /** Self-reported server identity (display and logging only). */
  getServerInfo(): { name: string; version: string } {
    return { name: "neotoma", version: readPackageVersion(config.projectRoot) };
  }

  /**
   * Load one stateless request's attribution inputs onto this instance. The
   * caller constructs a FRESH instance per request and discards it after
   * {@link handleStatelessRequest}, so these fields never outlive the request
   * and are never shared with a concurrent one. Synchronous, so the caller can
   * read {@link getAgentIdentity} before entering the request context.
   */
  primeStatelessRequest(input: {
    connectionId?: string | null;
    aauthContext: AAuthRequestContext | null;
    clientInfo: { name?: string; version?: string } | null;
    appOrigin?: { origin?: string; source?: SessionOriginInfo["source"] };
  }): void {
    this.isHTTPTransportSession = true;
    // Identity fields go through the same setters the legacy session path
    // uses, so a change to how a field is stored stays in one place.
    this.setSessionConnectionId(input.connectionId ?? null);
    this.setSessionAgentIdentity(input.aauthContext);
    this.setSessionClientInfo(input.clientInfo);
    this.setSessionAppOrigin(input.appOrigin?.origin ?? null, input.appOrigin?.source ?? null);
  }

  /**
   * Serve exactly one 2026-07-28 JSON-RPC request: resolve identity from this
   * request's credentials alone, dispatch through the SDK's own request
   * handling over a one-request transport, and return the shaped response
   * (null for a notification). Must run inside the request's
   * `runWithRequestContext` so an AAuth admission is visible to
   * {@link resolveAuthentication} and the per-tool capability gate.
   */
  async handleStatelessRequest(
    message: Record<string, unknown>,
    requestInfo: { headers: IncomingHttpHeaders }
  ): Promise<{
    status: number;
    body: Record<string, unknown>;
    authFailure?: McpStatelessAuthFailure;
  } | null> {
    const connectionId = await this.resolveRequestConnectionId(
      requestInfo.headers as Record<string, unknown>,
      undefined,
      true,
      "Stateless request"
    );
    const outcome = await this.resolveAuthentication({
      connectionId,
      isHTTPTransport: true,
      requestId: randomUUID(),
    });
    // A credential that passed the HTTP gate but resolved to no user is an
    // authentication failure of THIS request: answer 401 now, before any
    // method runs, instead of letting it surface later as a tool error.
    if (outcome !== "authenticated") {
      logger.info(`[MCP Server] Stateless request not authenticated (${outcome})`);
      return {
        status: 401,
        body: statelessAuthFailureJsonRpcBody(outcome, jsonRpcIdOf(message)),
        authFailure: outcome,
      };
    }

    this.statelessRequestAuthenticated = true;
    this.setupDiscoverHandler();
    const id = jsonRpcIdOf(message);
    const transport = new SingleExchangeTransport(id);
    await this.mcpServer.server.connect(transport);
    try {
      transport.deliver(message as unknown as JSONRPCMessage, { requestInfo });
      const response = await transport.response;
      if (!response) return null;
      const method = typeof message.method === "string" ? message.method : "";
      return shapeModernResponse(method, response, this.getServerInfo());
    } finally {
      await this.mcpServer.server.close();
    }
  }

  /**
   * Returns initialize response when authentication is missing
   * Declares OAuth capabilities so Cursor shows "Connect" button and "Authentication needed" message
   */
  private getUnauthenticatedResponse(invalidConnection?: boolean) {
    const authStrategy = {
      id: "oauth2-neotoma",
      type: "oauth2",
      title: "Neotoma OAuth2",
      authorizationUrl: `${config.apiBase}/mcp/oauth/authorize`,
      tokenUrl: `${config.apiBase}/mcp/oauth/token`,
      scopes: ["openid", "email"],
      pkce: true,
    };

    const instructions = invalidConnection
      ? "Invalid or expired connection. Remove X-Connection-Id from mcp.json and use Connect button."
      : this.getUnauthenticatedInstructions().instructions;

    const description = invalidConnection
      ? "Your X-Connection-Id is invalid or expired. Remove it from your .cursor/mcp.json configuration and click Connect to authenticate again."
      : this.getUnauthenticatedInstructions().serverInfoDescription;

    return {
      protocolVersion: "2025-11-25",
      capabilities: {
        ...NEOTOMA_MCP_DECLARED_CAPABILITIES,
        // Declare OAuth authentication requirement so Cursor shows Connect button
        authentication: {
          type: "oauth2",
          authorizationUrl: `${config.apiBase}/mcp/oauth/authorize`,
          tokenUrl: `${config.apiBase}/mcp/oauth/token`,
        },
      },
      serverInfo: {
        name: "neotoma",
        version: readPackageVersion(config.projectRoot),
        title: invalidConnection ? "Invalid connection" : "Authentication needed",
        description,
        // Add authenticationStrategies array (used by SDK-based servers like oauth-ping)
        // Cursor may require this in addition to capabilities.authentication
        authenticationStrategies: [authStrategy],
      },
      instructions,
    };
  }

  /**
   * The single setter for this server's identity (#2240). Sets the graph
   * user_id and the signed-in member together, so every path that changes
   * who this server acts as also decides — explicitly — whether a member
   * stands behind it. Paths with no verified sign-in pass null.
   */
  private setAuthenticatedIdentity(userId: string | null, actorId: string | null): void {
    this.authenticatedUserId = userId;
    this.authenticatedPrincipal = userId && actorId ? { graphUserId: userId, actorId } : null;
  }

  /**
   * Adopt an identity resolved from an OAuth connection row: the graph scope
   * every read and write uses, plus — when a verified sign-in recorded one on
   * the row — the member who signed in, as their per-instance attribution id
   * (#2240). A missing or unresolvable member stays missing; it is never
   * filled in from the graph user_id, which on a shared graph names the owner
   * rather than the author.
   */
  private async adoptConnectionIdentity(
    userId: string,
    signerLocalUserId: string | undefined
  ): Promise<void> {
    const actorId = signerLocalUserId
      ? await getOrCreateMemberAttributionId(signerLocalUserId)
      : null;
    this.setAuthenticatedIdentity(userId, actorId);
  }

  /**
   * The signed-in member for write attribution, or null. Fails closed: a
   * principal resolved alongside a different graph user_id than the one now
   * authenticated is discarded rather than stamped (#2240).
   */
  private currentAuthenticatedPrincipal(): AuthenticatedPrincipal | null {
    const principal = this.authenticatedPrincipal;
    if (!principal || !this.authenticatedUserId) return null;
    if (principal.graphUserId !== this.authenticatedUserId) return null;
    return { actorId: principal.actorId };
  }

  /**
   * Listing-handler fallback matching initialize's order: when no
   * connection id resolved a user, a request the /mcp gate admitted via AAuth
   * authenticates as the grant owner (never a request-supplied id).
   */
  private userIdFromCurrentAdmission(): string | null {
    const admission = getCurrentAAuthAdmission();
    if (admission?.admitted && admission.user_id) {
      this.setAuthenticatedIdentity(admission.user_id, null);
      return admission.user_id;
    }
    return null;
  }

  /**
   * Set connection ID for this session from the HTTP layer.
   * Ensures listTools/listResources get auth when the SDK does not pass requestInfo to handlers.
   */
  setSessionConnectionId(connectionId: string | null): void {
    this.sessionConnectionId = connectionId;
  }

  /**
   * Record the client's self-reported `clientInfo` (fallback attribution only;
   * unverified). Legacy sessions take it from `initialize`, 2026-07-28 requests
   * from `params._meta`.
   */
  setSessionClientInfo(clientInfo: { name?: string; version?: string } | null): void {
    this.sessionClientInfo = clientInfo;
  }

  /**
   * Set the browser app/Inspector origin for this MCP session. HTTP transport
   * supplies the actual request origin (or configured public origin). Stdio
   * sessions only report an origin when NEOTOMA_PUBLIC_BASE_URL is configured.
   */
  setSessionAppOrigin(
    origin: string | null,
    source: SessionOriginInfo["source"] | null = null
  ): void {
    this.sessionAppOrigin = origin;
    this.sessionAppOriginSource = source;
  }

  /**
   * Stash the AAuth verification result from the HTTP middleware so the
   * write-path services can attribute rows to the signing agent (Phase 1).
   * Called by actions.ts before the transport handles the MCP request. Pass
   * `null` to clear (e.g. for unsigned requests).
   */
  setSessionAgentIdentity(ctx: AAuthRequestContext | null): void {
    this.sessionAAuth = ctx;
  }

  /**
   * @deprecated No-op. Admission is now threaded via the per-request
   * AsyncLocalStorage context (see `runWithRequestContext` in actions.ts)
   * instead of a shared mutable instance field. The old single-field approach
   * had a cross-request race: concurrent requests from different grant owners
   * shared one field per NeotomaServer session instance, so request B's
   * setSessionAdmission() could overwrite the field before request A read it,
   * causing A to authenticate as B's user_id (owner pivot). Read sites in
   * initialize and callTool now call `getCurrentAAuthAdmission()` instead.
   * This method is retained only so callers that haven't been updated yet
   * do not fail to compile; it will be removed in a subsequent cleanup.
   */
  setSessionAdmission(_ctx: AAuthAdmissionContext | null): void {
    // No-op: admission is now read from the per-request AsyncLocalStorage
    // context set by actions.ts in the outer runWithRequestContext call.
  }

  /**
   * Return the current session's fully-resolved {@link AgentIdentity},
   * combining AAuth verification with clientInfo and connection id
   * fallback attribution. Returns `null` when nothing attributable is
   * available (stdio without env identity, etc.).
   */
  getAgentIdentity(): AgentIdentity | null {
    const aauth = this.sessionAAuth;
    const clientName = normaliseClientName(this.sessionClientInfo?.name);
    const clientVersion = this.sessionClientInfo?.version;
    const connectionId = this.sessionConnectionId ?? undefined;
    const hasAny = !!aauth?.verified || !!clientName || !!clientVersion || !!connectionId;
    if (!hasAny) return null;
    return buildAgentIdentity({
      publicKey: aauth?.publicKey,
      thumbprint: aauth?.thumbprint,
      algorithm: aauth?.algorithm,
      sub: aauth?.sub,
      iss: aauth?.iss,
      clientName,
      clientVersion,
      connectionId,
    });
  }

  /**
   * Synthesise an {@link AttributionDecisionDiagnostics} for the active
   * MCP session. HTTP `/mcp` requests receive a middleware-stamped
   * decision via `req.aauth`; stdio and CLI-over-MCP callers never hit
   * Express, so we derive the equivalent shape from `sessionAAuth` +
   * `sessionClientInfo`. The resulting object is safe to put on the
   * request context so `/session`-equivalent replies via stdio match the
   * HTTP response shape (see docs/subsystems/agent_attribution_integration.md).
   */
  getSessionAttributionDecision(): AttributionDecisionDiagnostics | null {
    const identity = this.getAgentIdentity();
    if (!identity) return null;
    const aauth = this.sessionAAuth;
    return {
      signature_present: !!aauth,
      signature_verified: !!aauth?.verified,
      client_info_raw_name:
        typeof this.sessionClientInfo?.name === "string" ? this.sessionClientInfo.name : undefined,
      resolved_tier: identity.tier,
    };
  }

  /**
   * Resolve the user id for initialize-time instruction lookups (standing
   * rules, instance skills, instance policy).
   *
   * `this.authenticatedUserId` is NOT reliably set by the time
   * {@link buildAuthenticatedInitializeResponse} runs. Every branch of the
   * initialize handler that assigns it is nested inside `if (connectionId)`,
   * so a session that authenticates by `Authorization` header without an
   * `x-connection-id` reaches these lookups with the field still null. That is
   * the same condition `listTools` already compensates for (see the fallback in
   * {@link setupToolHandlers}, whose comment records that "authentication
   * happens in initialize but instance state isn't preserved").
   *
   * Gating the lookups on the bare field meant they were SKIPPED rather than
   * failed for those sessions: `lookup_failed` stayed false, the
   * `standing_rules_unavailable` / `skills_unavailable` notices never fired,
   * and an agent was handed a confident empty list. That is precisely the
   * conflation #2131 introduced those notices to prevent (#2368, #2429).
   *
   * Returns the resolved id, or null when identity genuinely cannot be
   * established — callers MUST treat null as `lookup_failed`, never as "this
   * instance has none".
   */
  private async resolveInstructionLookupUserId(): Promise<string | null> {
    if (this.authenticatedUserId) return this.authenticatedUserId;

    const connectionId = this.sessionConnectionId;
    if (!connectionId) return null;

    try {
      const gateAssignedUserId = await resolveGateAssignedConnectionUserId(connectionId);
      if (gateAssignedUserId) {
        this.setAuthenticatedIdentity(gateAssignedUserId, null);
        return gateAssignedUserId;
      }
      const { getAccessTokenForConnection } = await import("./services/mcp_oauth.js");
      const { userId, authenticatedUserId } = await getAccessTokenForConnection(connectionId);
      await this.adoptConnectionIdentity(userId, authenticatedUserId);
      logger.info(`[MCP Server] initialize fallback resolved userId: ${userId}`);
      return userId;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.warn(`[MCP Server] initialize identity fallback failed: ${msg}`);
      return null;
    }
  }

  private async buildAuthenticatedInitializeResponse(updateNotice: string | null) {
    const baseInstructions = updateNotice
      ? `${updateNotice}\n\n${this.getMcpInteractionInstructions()}`
      : this.getMcpInteractionInstructions();
    // Identity may not be on the instance yet at this point; resolve it the way
    // listTools does. A null result is an UNKNOWN identity, not an absent user,
    // so it reports as a failed lookup rather than an empty rule set.
    const lookupUserId = await this.resolveInstructionLookupUserId();
    const {
      instructions,
      standingRules,
      standingRulesLookupFailed,
      standingRulesSkipped,
      availableSkills,
      instanceSkillsLookupFailed,
    } = await this.composeSessionInstructions(baseInstructions, lookupUserId);

    return {
      protocolVersion: "2025-11-25",
      capabilities: {
        ...NEOTOMA_MCP_DECLARED_CAPABILITIES,
      },
      serverInfo: {
        name: "neotoma",
        version: readPackageVersion(config.projectRoot),
        ...(updateNotice
          ? {
              title: "Update available",
              description: updateNotice,
            }
          : {}),
        _neotoma: {
          standing_rules: standingRules,
          ...(standingRulesLookupFailed
            ? {
                standing_rules_unavailable: true,
                standing_rules_note:
                  "Standing rules could not be read for this session. An empty list here does NOT mean no rules are configured — treat any instance policy as unknown rather than absent, and say so rather than proceeding as if unrestricted.",
              }
            : {}),
          // Rows dropped for lacking rule_text; present only when above zero.
          ...(standingRulesSkipped > 0 ? { standing_rules_skipped: standingRulesSkipped } : {}),
          available_skills: availableSkills,
          ...(instanceSkillsLookupFailed
            ? {
                skills_unavailable: true,
                skills_note:
                  "Instance-stored skills could not be read for this session. An empty or filesystem-only available_skills here does NOT mean this instance has no skills — treat the instance's skills as unknown rather than absent, and say so rather than telling the user none exist.",
              }
            : {}),
        },
      },
      instructions,
    };
  }

  /**
   * The instructions text a session `initialize` returns for `userId`, with no
   * update notice. GET /mcp-interaction-instructions serves this for an
   * authenticated caller, so the REST text and the handshake text come from
   * one composition and cannot drift. A null `userId` is an unknown identity
   * and yields the standing-rules-unavailable notice, never "no rules".
   */
  async buildInstructionsForUser(userId: string | null): Promise<string> {
    return (await this.composeSessionInstructions(this.getMcpInteractionInstructions(), userId))
      .instructions;
  }

  /**
   * Standing rules for an instruction-serving entrance. A null user id is an
   * UNKNOWN identity on a request meant to be authenticated, so it reports as
   * a failed lookup, never as an empty rule set.
   */
  private async lookupStandingRulesForInstructions(
    userId: string | null
  ): Promise<{ rules: StandingRule[]; lookup_failed: boolean; skipped_missing_text: number }> {
    if (!userId) return { rules: [], lookup_failed: true, skipped_missing_text: 0 };
    const result = await getActiveStandingRulesResult(userId);
    return {
      rules: result.rules,
      lookup_failed: result.lookup_failed,
      skipped_missing_text: result.skipped_missing_text ?? 0,
    };
  }

  /**
   * The instance-skills half of the session instructions: the
   * `[INSTANCE SKILLS]` section text, the merged `available_skills` list and
   * whether the graph read failed. Shared by session `initialize`
   * ({@link composeSessionInstructions}) and authenticated stateless
   * `server/discover` ({@link buildDiscoverResult}) so the two cannot drift.
   * A null `lookupUserId` is an unknown identity and reports a failed read.
   */
  private async composeInstanceSkillsForInstructions(lookupUserId: string | null): Promise<{
    skillsSection: string | null;
    instanceSkillNames: string[];
    availableSkills: string[];
    instanceSkillsLookupFailed: boolean;
  }> {
    // Skills reach agents two ways: mirrored to a local skills directory, or
    // stored in the graph as `skill` rows. A hosted instance has only the
    // latter, so the filesystem scan alone leaves MCP-only clients unable to
    // discover any skill the instance holds (issue #2046). Union both sources
    // so either deployment shape surfaces its skills.
    //
    // Gated by `config.mcpInstanceSkillHints`, which defaults ON: an operator
    // who wants the section gone sets NEOTOMA_MCP_INSTANCE_SKILL_HINTS=0, and
    // the lookup is then skipped entirely rather than performed and discarded,
    // leaving the instructions byte-identical to what they were before this
    // feature existed.
    //
    // As with standing rules, an empty list is ambiguous: it means either "no
    // skill rows" or "the read failed". Carry the distinction so a broken read
    // is never presented to an agent as a confident "this instance has none".
    let instanceSkills: InstanceSkill[] = [];
    let instanceSkillsLookupFailed = false;
    if (config.mcpInstanceSkillHints) {
      if (lookupUserId) {
        const result = await getInstanceSkillsResult(lookupUserId);
        instanceSkills = result.skills;
        instanceSkillsLookupFailed = result.lookup_failed;
      } else {
        // Unknown identity. The feature is ON, so silence here would be read as
        // "this instance stores no skills" — say unknown instead.
        instanceSkillsLookupFailed = true;
      }
    }

    // A graph-stored skill row that reuses a retired package skill's name is
    // dropped from both the instructions block and `available_skills`: package
    // skills win on name collision, so the row never materializes locally and
    // surfacing it would re-offer the retired skill under the same name.
    const packageSkills = this.getPackageSkills();
    const retiredPackageNames = new Set(packageSkills.deprecated);
    instanceSkills = instanceSkills.filter((s) => !retiredPackageNames.has(s.name));
    const availableSkills = Array.from(
      new Set([...packageSkills.installable, ...instanceSkills.map((s) => s.name)])
    ).sort();

    // An instance with no skill rows is a complete no-op: the renderer returns
    // null and the instructions block is left exactly as it was.
    //
    // A FAILED read is not a no-op, though. The agent reads prose, not
    // serverInfo, so the unavailable state is stated here too — otherwise the
    // only signal lives in a field the consumer of the instruction block never
    // looks at, and the failure stays effectively silent where it matters.
    const skillsSection = instanceSkillsLookupFailed
      ? "[INSTANCE SKILLS]\nThis instance's graph-stored skills could not be read for this session, so " +
        "the list below (if any) is incomplete. Do NOT tell the user this instance has no skills. " +
        "Treat its skills as unknown, retry on a later connection, and check the server logs for " +
        "the `[instance_skills]` warning if this persists."
      : renderInstanceSkillsSection(instanceSkills, config.mcpCompactInstructions);
    return {
      skillsSection,
      instanceSkillNames: instanceSkills.map((s) => s.name),
      availableSkills,
      instanceSkillsLookupFailed,
    };
  }

  /**
   * This instance's declared data policy section (#1974), or "" when unset or
   * unreadable: the handshake must never fail because a policy lookup did.
   */
  private async renderPolicySectionForInstructions(logContext: string): Promise<string> {
    try {
      const { getInstancePolicy, renderInstancePolicyInstructions } =
        await import("./services/instance_policy.js");
      return renderInstancePolicyInstructions(await getInstancePolicy());
    } catch (err) {
      logger.warn(
        `[instance_policy] ${logContext}instructions render skipped: ${(err as Error).message}`
      );
      return "";
    }
  }

  private async composeSessionInstructions(
    baseInstructions: string,
    lookupUserId: string | null
  ): Promise<{
    instructions: string;
    standingRules: StandingRule[];
    standingRulesLookupFailed: boolean;
    standingRulesSkipped: number;
    availableSkills: string[];
    instanceSkillsLookupFailed: boolean;
  }> {
    // Append this instance's declared data policy (#1974) so a cooperating
    // agent knows what this instance is for before its first write, rather than
    // discovering the rules by being rejected. A read failure or an unset
    // policy yields an empty section, leaving the instructions byte-identical
    // to what they were before this feature — the handshake must never fail
    // because a policy lookup did.
    const policySection = await this.renderPolicySectionForInstructions("");
    // Load standing rules for the authenticated user and inject them so agents
    // apply them from the first turn of the session (issue #184).
    // An empty rules array is ambiguous — it means either "no rules configured"
    // or "the lookup failed". Carry the distinction into the payload so an
    // agent is never handed an empty policy that is actually a broken read
    // (#2131). A null user id reports as a failed lookup.
    const standingRulesLookup = await this.lookupStandingRulesForInstructions(lookupUserId);
    const standingRules: StandingRule[] = standingRulesLookup.rules;
    const standingRulesLookupFailed = standingRulesLookup.lookup_failed;

    const { skillsSection, instanceSkillNames, availableSkills, instanceSkillsLookupFailed } =
      await this.composeInstanceSkillsForInstructions(lookupUserId);

    // Standing rules were delivered ONLY via `serverInfo._neotoma`, which
    // general MCP clients drop — they surface `instructions` to the model and
    // ignore unknown `serverInfo` keys. Rules that an operator had enabled
    // therefore reached no session, while the instance policy (which does ride
    // `instructions`) arrived fine (#2187). Render them into the prose too.
    //
    // A failed lookup is stated rather than rendered as silence, for the same
    // reason it is for skills: an agent told nothing concludes "no rules",
    // which is the one inference that must never follow from a broken read.
    const standingRulesSection = renderStandingRulesSectionForLookup(standingRulesLookup);
    // Composed by the one shared composer every entrance uses. Order, most
    // important first, because clients truncate long `instructions` from the
    // end and the base block is well over 100KB:
    //   [SESSION INDEX] (bounded, at most INSTRUCTIONS_INDEX_MAX_BYTES), then
    //   the full standing rules, then the instance skills catalog, then the
    //   base block, then the policy (appended, where it always was).
    // The index lists every rule title and skill name a tight client would
    // otherwise cut; an instance with no rules and no skills gets no index and
    // byte-identical instructions to before.
    const indexSection = renderInstructionsIndex({
      rules: standingRules,
      rulesLookupFailed: standingRulesLookupFailed,
      skillNames: instanceSkillNames,
      skillsLookupFailed: instanceSkillsLookupFailed,
    });
    const instructions = composeInstructions({
      base: baseInstructions,
      indexSection,
      standingRulesSection,
      skillsSection,
      policySection,
    });

    return {
      instructions,
      standingRules,
      standingRulesLookupFailed,
      standingRulesSkipped: standingRulesLookup.skipped_missing_text,
      availableSkills,
      instanceSkillsLookupFailed,
    };
  }

  private markUpdateNoticeDelivered(latestVersion: string | null): void {
    if (latestVersion) {
      this.lastNotifiedUpdateVersion = latestVersion;
    }
  }

  private getInstalledPackageMetadata(): { packageName: string; currentVersion: string } {
    try {
      const pkgPath = join(config.projectRoot, "package.json");
      const raw = readFileSync(pkgPath, "utf-8");
      const parsed = JSON.parse(raw) as { name?: string; version?: string };
      return {
        packageName: typeof parsed.name === "string" && parsed.name ? parsed.name : "neotoma",
        currentVersion:
          typeof parsed.version === "string" && parsed.version ? parsed.version : "1.0.0",
      };
    } catch {
      return { packageName: "neotoma", currentVersion: "1.0.0" };
    }
  }

  private async getLatestCachedPackageVersion(
    packageName: string,
    distTag: string
  ): Promise<string | null> {
    const cacheKey = `${packageName}:${distTag}`;
    const cached = this.registryCache.get(cacheKey);
    let latest: string | null = cached && cached.until > Date.now() ? cached.version : null;

    if (latest === null) {
      latest = await getLatestFromRegistry(packageName, distTag);
      if (latest) {
        this.registryCache.set(cacheKey, {
          version: latest,
          until: Date.now() + NeotomaServer.REGISTRY_CACHE_TTL_MS,
        });
      }
    }

    return latest;
  }

  private async getPackageUpdateNotice(
    isHTTPTransport: boolean,
    timeoutMs: number
  ): Promise<{ message: string; latestVersion: string } | null> {
    if (isHTTPTransport || runtimeEnv().NO_UPDATE_NOTIFIER === "1") {
      return null;
    }

    const { packageName, currentVersion } = this.getInstalledPackageMetadata();
    const latest = await Promise.race<string | null>([
      this.getLatestCachedPackageVersion(packageName, "latest"),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);

    if (
      !latest ||
      !isUpdateAvailable(currentVersion, latest) ||
      this.lastNotifiedUpdateVersion === latest
    ) {
      return null;
    }

    return {
      latestVersion: latest,
      message: `New ${packageName} version available (${currentVersion} -> ${latest}). Run ${formatUpgradeCommand(packageName, "latest", "global")} before continuing.`,
    };
  }

  private async getInitializeUpdateNotice(isHTTPTransport: boolean): Promise<string | null> {
    const notice = await this.getPackageUpdateNotice(
      isHTTPTransport,
      NeotomaServer.INIT_UPDATE_NOTICE_TIMEOUT_MS
    );
    if (!notice) return null;
    this.markUpdateNoticeDelivered(notice.latestVersion);
    return notice.message;
  }

  private async consumeRuntimeUpdateNotice(): Promise<string | null> {
    const now = Date.now();
    if (now < this.nextRuntimeUpdateCheckAt) {
      return null;
    }

    this.nextRuntimeUpdateCheckAt = now + NeotomaServer.RUNTIME_UPDATE_CHECK_INTERVAL_MS;

    const notice = await this.getPackageUpdateNotice(
      this.isHTTPTransportSession,
      NeotomaServer.RUNTIME_UPDATE_NOTICE_TIMEOUT_MS
    );
    if (!notice) return null;
    this.markUpdateNoticeDelivered(notice.latestVersion);
    return notice.message;
  }

  private withRuntimeUpdateNotice(
    result: { content: Array<{ type: string; text?: string }> },
    notice: string | null
  ): { content: Array<{ type: string; text?: string }> } {
    if (!notice) return result;
    return {
      ...result,
      content: [...result.content, { type: "text", text: notice }],
    };
  }

  /**
   * Get authenticated user ID and validate against provided user_id
   * @param providedUserId - Optional user_id parameter from action call
   * @returns Authenticated user_id
   * @throws McpError if not authenticated or user_id mismatch
   */
  private getAuthenticatedUserId(providedUserId?: string): string {
    if (!this.authenticatedUserId) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        "Authentication required. Set NEOTOMA_CONNECTION_ID in mcp.json env. Get your connection from the Neotoma web UI (MCP Setup → OAuth Connection)."
      );
    }
    if (providedUserId && providedUserId !== this.authenticatedUserId) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `user_id parameter (${providedUserId}) does not match authenticated user (${this.authenticatedUserId})`
      );
    }
    return this.authenticatedUserId;
  }

  /**
   * Get authenticated user information
   * Returns the user_id that is automatically used for all authenticated actions
   */
  private async getAuthenticatedUser(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    // No arguments needed, but validate the schema
    z.object({}).parse(args ?? {});

    // Get authenticated user_id (will throw if not authenticated)
    const userId = this.getAuthenticatedUserId();
    // SECURITY: an HTTP MCP session may be remote, so only the stdio transport
    // (the caller's own process) is shown filesystem paths.
    const storage = buildStorageDisclosure({ includePaths: !this.isHTTPTransportSession });

    return this.buildTextResponse({
      user_id: userId,
      authenticated: true,
      storage,
    });
  }

  /**
   * Resolve the current session's attribution and the active policy.
   * Mirrors the HTTP `GET /session` endpoint; see
   * `src/services/session_info.ts`. Read-only.
   */
  private async getSessionIdentity(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    z.object({}).parse(args ?? {});
    const userId = this.getAuthenticatedUserId();
    const identity = this.getAgentIdentity();
    const configuredOrigin = resolveConfiguredSessionOrigin();
    const session = buildSessionInfo({
      userId,
      identity,
      middlewareDecision: getCurrentAttributionDecision(),
      rawClientInfoName: this.sessionClientInfo?.name ?? null,
      admission: getCurrentAAuthAdmission(),
      appOrigin: this.sessionAppOrigin ?? configuredOrigin ?? null,
      originSource: this.sessionAppOriginSource ?? (configuredOrigin ? "configured" : null),
    });
    return this.buildTextResponse(session);
  }

  /**
   * Health check for entity snapshots
   * Detects stale snapshots (observation_count=0 but observations exist)
   */
  private async healthCheckSnapshots(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      auto_fix: z.boolean().default(false),
    });

    const parsed = schema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId();
    const { db } = await import("./db.js");

    // Get all entity snapshots with observation_count = 0
    const { data: potentiallyStale, error: snapshotError } = await db
      .from("entity_snapshots")
      .select("entity_id, entity_type, observation_count, computed_at")
      .eq("observation_count", 0)
      .eq("user_id", userId)
      .order("computed_at", { ascending: false });

    if (snapshotError) {
      return this.buildTextResponse({
        healthy: false,
        error: `Failed to query snapshots: ${snapshotError.message}`,
      });
    }

    if (!potentiallyStale || potentiallyStale.length === 0) {
      return this.buildTextResponse({
        healthy: true,
        message: "All snapshots healthy (no snapshots with observation_count=0)",
        checked: 0,
        stale: 0,
      });
    }

    // Check for actual observations
    const staleSnapshots: Array<{
      entity_id: string;
      entity_type: string;
      observation_count_snapshot: number;
      observation_count_actual: number;
    }> = [];

    for (const snapshot of potentiallyStale) {
      const { data: observations, error: obsError } = await db
        .from("observations")
        .select("id")
        .eq("entity_id", snapshot.entity_id)
        .eq("user_id", userId);

      if (obsError) {
        continue;
      }

      const actualObsCount = observations?.length || 0;

      if (actualObsCount > 0) {
        staleSnapshots.push({
          entity_id: snapshot.entity_id,
          entity_type: snapshot.entity_type,
          observation_count_snapshot: snapshot.observation_count,
          observation_count_actual: actualObsCount,
        });
      }
    }

    // Auto-fix if requested
    if (parsed.auto_fix && staleSnapshots.length > 0) {
      const { observationReducer } = await import("./reducers/observation_reducer.js");
      const { resolveOwnedObservations } = await import("./services/attachment_resolution.js");
      let fixedCount = 0;
      let redirectedCount = 0;

      for (const stale of staleSnapshots) {
        try {
          // #2343: the observations ATTACHED to this entity, through the
          // declared resolution layer. `null` means the id is redirected (a
          // merge tombstone): it owns no snapshot, so auto-fix skips it rather
          // than upserting the survivor's snapshot under the tombstone's id.
          const observations = await resolveOwnedObservations(stale.entity_id, userId);
          if (observations === null) {
            redirectedCount++;
            continue;
          }
          if (observations.length === 0) continue;

          // Recompute snapshot
          const newSnapshot = await observationReducer.computeSnapshot(
            stale.entity_id,
            observations as any
          );

          if (!newSnapshot) continue;

          const rowWithEmbedding = await prepareEntitySnapshotWithEmbedding({
            entity_id: newSnapshot.entity_id,
            entity_type: newSnapshot.entity_type,
            schema_version: newSnapshot.schema_version,
            snapshot: newSnapshot.snapshot,
            computed_at: newSnapshot.computed_at,
            observation_count: newSnapshot.observation_count,
            last_observation_at: newSnapshot.last_observation_at,
            provenance: newSnapshot.provenance,
            user_id: newSnapshot.user_id,
          });
          await upsertEntitySnapshotWithEmbedding(rowWithEmbedding);

          fixedCount++;
        } catch (error) {
          console.error(`Failed to fix snapshot for ${stale.entity_id}:`, error);
        }
      }

      return this.buildTextResponse({
        healthy: false,
        message:
          `Found ${staleSnapshots.length} stale snapshots, fixed ${fixedCount}` +
          (redirectedCount > 0
            ? `, skipped ${redirectedCount} redirected (merged-away) id(s)`
            : ""),
        checked: potentiallyStale.length,
        stale: staleSnapshots.length,
        fixed: fixedCount,
        skipped_redirected: redirectedCount,
        stale_snapshots: staleSnapshots,
      });
    }

    return this.buildTextResponse({
      healthy: staleSnapshots.length === 0,
      message:
        staleSnapshots.length === 0
          ? "All snapshots healthy"
          : `Found ${staleSnapshots.length} stale snapshots`,
      checked: potentiallyStale.length,
      stale: staleSnapshots.length,
      stale_snapshots: staleSnapshots,
    });
  }

  private async listRecentChanges(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      limit: z.number().int().positive().max(200).optional().default(50),
      offset: z.number().int().nonnegative().optional().default(0),
    });
    const parsed = schema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId(undefined);
    const { listRecentRecordActivity } = await import("./services/recent_record_activity.js");
    // Opt-in agent-grant retrieve scope: only rows whose entity (or, for an
    // edge, both endpoints) has an allowed type, applied before paging.
    const retrieveScope = narrowingScopeForList();
    const result = await listRecentRecordActivity(userId, {
      limit: parsed.limit,
      offset: parsed.offset,
      ...(retrieveScope ? { retrieveScopeTypes: retrieveScope.types } : {}),
    });
    return this.buildTextResponse(
      retrieveScope ? { ...result, narrowed_by_capability: true } : result
    );
  }

  private async npmCheckUpdate(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      packageName: z.string(),
      currentVersion: z.string(),
      distTag: z.string().default("latest"),
      include_release_notes: z.boolean().optional().default(false),
      include_capability_delta: z.boolean().optional().default(false),
    });
    const parsed = schema.parse(args ?? {});
    const {
      packageName,
      currentVersion,
      distTag,
      include_release_notes,
      include_capability_delta,
    } = parsed;

    const latest = await this.getLatestCachedPackageVersion(packageName, distTag);

    if (latest === null) {
      return this.buildTextResponse({
        packageName,
        currentVersion,
        distTag,
        latestVersion: null,
        updateAvailable: false,
        message: "Registry unreachable.",
        suggestedCommand: null,
        release_url: null,
        release_notes_excerpt: null,
        breaking_changes_excerpt: null,
        enrichment_error: null,
      });
    }

    const updateAvailable = isUpdateAvailable(currentVersion, latest);
    const message = updateAvailable
      ? `New version available (${latest}). Please upgrade before continuing.`
      : "No update available.";
    const suggestedCommand = updateAvailable
      ? formatUpgradeCommand(packageName, distTag, "global")
      : null;

    const { enrichNpmReleaseMetadata } = await import("./release_notes_enrichment.js");
    const enriched = await enrichNpmReleaseMetadata({
      packageName,
      latestVersion: latest,
      includeReleaseNotes: include_release_notes,
    });

    // Capability delta: machine-readable list of tools added/removed between versions.
    // Sourced from the committed capability manifest (scripts/generate-capability-manifest.ts).
    // Gracefully degrades to empty arrays if the manifest is unavailable or versions unparseable.
    let capabilityDeltaFields: {
      new_tools?: string[];
      removed_tools?: string[];
      capability_delta_recommendation?: string;
      capability_delta_note?: string;
    } = {};
    if (include_capability_delta) {
      const { loadCapabilityManifest, computeCapabilityDelta } =
        await import("./services/capability_delta.js");
      const manifest = await loadCapabilityManifest(config.projectRoot);
      if (manifest) {
        const delta = computeCapabilityDelta({ currentVersion, latestVersion: latest, manifest });
        capabilityDeltaFields = {
          new_tools: delta.new_tools,
          removed_tools: delta.removed_tools,
          capability_delta_recommendation: delta.capability_delta_recommendation,
          ...(delta.capability_delta_note
            ? { capability_delta_note: delta.capability_delta_note }
            : {}),
        };
      } else {
        capabilityDeltaFields = {
          new_tools: [],
          removed_tools: [],
          capability_delta_recommendation: `Upgrade from ${currentVersion} to ${latest}.`,
          capability_delta_note:
            "Capability manifest unavailable (expected src/shared/capability_manifest.json — likely absent in a stripped bundle); delta could not be computed. Regenerate with: npm run generate:capability-manifest",
        };
      }
    }

    return this.buildTextResponse({
      packageName,
      currentVersion,
      distTag,
      latestVersion: latest,
      updateAvailable,
      message,
      suggestedCommand,
      release_url: enriched.release_url,
      release_notes_excerpt: enriched.release_notes_excerpt,
      breaking_changes_excerpt: enriched.breaking_changes_excerpt,
      enrichment_error: enriched.enrichment_error,
      ...capabilityDeltaFields,
    });
  }

  // FU-2026-05-002: neotoma_turn_summary MCP tool.
  private async handleTurnSummary(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      conversation_id: z.string().min(1),
      turn_key: z.string().min(1),
    });
    const parsed = schema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId();
    const { computeTurnSummary, TurnSummaryError } = await import("./services/turn_summary.js");
    try {
      const result = await computeTurnSummary({
        userId,
        conversationId: parsed.conversation_id,
        turnKey: parsed.turn_key,
      });
      return this.buildTextResponse(result);
    } catch (err) {
      if (err instanceof TurnSummaryError) {
        return this.buildTextResponse({
          error: { code: err.code, message: err.message },
        });
      }
      throw err;
    }
  }

  private async handleSubmitIssue(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    // Normalize escape sequences that MCP clients sometimes send as literal
    // two-character sequences (e.g. backslash-n) instead of real control chars.
    const unescapeBody = (s: string) => s.replace(/\\n/g, "\n").replace(/\\t/g, "\t");

    const schema = z.object({
      title: z.string().min(1),
      body: z.string().min(1).transform(unescapeBody),
      labels: z.array(z.string()).optional(),
      visibility: z.enum(["public", "private", "advisory"]).optional(),
      reporter_git_sha: z.string().optional(),
      reporter_git_ref: z.string().optional(),
      reporter_channel: z.string().optional(),
      reporter_app_version: z.string().optional(),
      reporter_ci_run_id: z.string().optional(),
      reporter_patch_source_id: z.string().optional(),
      target_repo: z
        .string()
        .regex(/^[^/\s]+\/[^/\s]+$/, {
          message: "target_repo must be in owner/repo format.",
        })
        .optional(),
      entity_ids_to_link: z.array(z.string().min(1)).optional(),
      conversation_turn_id: z.string().min(1).optional(),
    });
    const parsed = schema.parse(args ?? {});

    const usedAdvisoryAlias = parsed.visibility === "advisory";
    const visibility: "public" | "private" =
      usedAdvisoryAlias || parsed.visibility === "private" ? "private" : "public";

    // Agent grants: submitting writes an issue thread (and may open a GitHub
    // issue). The in-process operations layer below does not carry the
    // caller's grant, so the check runs here, before anything is written.
    assertCurrentAgentMay("store", ISSUE_THREAD_ENTITY_TYPES, { guestCapable: true });
    // Edges from the new issue to entities the caller names.
    await assertCurrentAgentMayLink(
      userId,
      "issue",
      "REFERS_TO",
      [...(parsed.entity_ids_to_link ?? []), parsed.conversation_turn_id ?? ""],
      { guestCapable: true }
    );

    const { createOperations } = await import("./core/operations.js");
    const ops = createOperations({ server: this, userId });

    // Auto-populate reporter_app_version from the running server version when
    // the caller did not provide it (closes #182). Agents in claude.ai sessions
    // have no terminal access to run `neotoma --version`, so the server fills in
    // the version automatically so they don't need the npm_check_update workaround.
    const effectiveReporterAppVersion =
      parsed.reporter_app_version ?? this.getInstalledPackageMetadata().currentVersion;

    try {
      const result = await submitIssue(ops, {
        title: parsed.title,
        body: parsed.body,
        labels: parsed.labels,
        visibility,
        reporter_git_sha: parsed.reporter_git_sha,
        reporter_git_ref: parsed.reporter_git_ref,
        reporter_channel: parsed.reporter_channel,
        reporter_app_version: effectiveReporterAppVersion,
        reporter_ci_run_id: parsed.reporter_ci_run_id,
        reporter_patch_source_id: parsed.reporter_patch_source_id,
        ...(parsed.target_repo ? { target_repo: parsed.target_repo } : {}),
        ...(parsed.entity_ids_to_link ? { entity_ids_to_link: parsed.entity_ids_to_link } : {}),
        ...(parsed.conversation_turn_id
          ? { conversation_turn_id: parsed.conversation_turn_id }
          : {}),
      });

      return this.buildTextResponse({
        ...result,
        ...(usedAdvisoryAlias ? { _deprecation: ADVISORY_VISIBILITY_DEPRECATION } : {}),
      });
    } catch (err: any) {
      const { isIssueValidationError } = await import("./services/issues/errors.js");
      if (isIssueValidationError(err)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `submit_issue failed: ${err.message}`,
          err.toErrorEnvelopeDetails()
        );
      }
      throw new McpError(ErrorCode.InternalError, `submit_issue failed: ${err?.message ?? err}`);
    }
  }

  private async handleSubmitEntity(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      entity_type: z.string().min(1),
      fields: z.record(z.unknown()),
      initial_message: z.string().optional(),
    });
    const parsed = schema.parse(args ?? {});
    const { submitEntity } = await import("./services/entity_submission/submission_service.js");
    const { createOperations } = await import("./core/operations.js");
    const ops = createOperations({ server: this, userId });
    try {
      const result = await submitEntity(ops, {
        userId,
        entity_type: parsed.entity_type,
        fields: parsed.fields as Record<string, unknown>,
        initial_message: parsed.initial_message,
      });
      return this.buildTextResponse(result);
    } catch (err: unknown) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `submit_entity failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleAddEntityMessage(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      entity_id: z.string().min(1),
      message: z.string().min(1),
    });
    const parsed = schema.parse(args ?? {});
    const { addEntityMessage } = await import("./services/entity_submission/submission_service.js");
    const { createOperations } = await import("./core/operations.js");
    const ops = createOperations({ server: this, userId });
    try {
      const result = await addEntityMessage(ops, {
        userId,
        entity_id: parsed.entity_id,
        message: parsed.message,
      });
      return this.buildTextResponse(result);
    } catch (err: unknown) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `add_entity_message failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleGetEntitySubmissionStatus(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      entity_id: z.string().min(1),
      guest_access_token: z.string().optional(),
    });
    const parsed = schema.parse(args ?? {});
    const { getEntitySubmissionStatus } =
      await import("./services/entity_submission/submission_service.js");
    const { createOperations } = await import("./core/operations.js");
    const ops = createOperations({ server: this, userId });
    try {
      const result = await getEntitySubmissionStatus({
        ops,
        entity_id: parsed.entity_id,
        guest_access_token: parsed.guest_access_token,
      });
      return this.buildTextResponse(result as Record<string, unknown>);
    } catch (err: unknown) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `get_entity_submission_status failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleListEntitySubmissions(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      entity_type: z.string().min(1),
      limit: z.number().int().min(1).max(200).optional(),
      offset: z.number().int().min(0).optional(),
    });
    const parsed = schema.parse(args ?? {});
    const { listEntitySubmissions } =
      await import("./services/entity_submission/submission_service.js");
    const { createOperations } = await import("./core/operations.js");
    const ops = createOperations({ server: this, userId });
    try {
      const result = await listEntitySubmissions(ops, {
        entity_type: parsed.entity_type,
        limit: parsed.limit,
        offset: parsed.offset,
      });
      return this.buildTextResponse(result as Record<string, unknown>);
    } catch (err: unknown) {
      throw new McpError(
        ErrorCode.InternalError,
        `list_entity_submissions failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleSyncEntitySubmissions(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({ entity_type: z.string().optional() });
    const parsed = schema.parse(args ?? {});
    // Agent grants: the issue provider runs sync_issues (see handleSyncIssues).
    if ((parsed.entity_type ?? "issue") === "issue") {
      assertCurrentAgentMay("store", ISSUE_THREAD_ENTITY_TYPES);
      assertCurrentAgentMay("correct", ISSUE_THREAD_ENTITY_TYPES);
    }
    const { syncEntitySubmissions } =
      await import("./services/entity_submission/submission_service.js");
    const { createOperations } = await import("./core/operations.js");
    const ops = createOperations({ server: this, userId });
    try {
      const result = await syncEntitySubmissions(ops, { entity_type: parsed.entity_type });
      return this.buildTextResponse(result as Record<string, unknown>);
    } catch (err: unknown) {
      throw new McpError(
        ErrorCode.InternalError,
        `sync_entity_submissions failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleAddIssueMessage(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z
      .object({
        entity_id: z.string().min(1).optional(),
        issue_number: z.number().int().positive().optional(),
        body: z.string().min(1),
        guest_access_token: z.string().min(1).optional(),
        reporter_git_sha: z.string().optional(),
        reporter_git_ref: z.string().optional(),
        reporter_channel: z.string().optional(),
        reporter_app_version: z.string().optional(),
        entity_ids_to_link: z.array(z.string().min(1)).optional(),
      })
      .refine(
        (v) =>
          (typeof v.entity_id === "string" && v.entity_id.trim().length > 0) ||
          (typeof v.issue_number === "number" && v.issue_number > 0),
        { message: "Provide entity_id or issue_number" }
      );
    const parsed = schema.parse(args ?? {});

    // Agent grants: a thread message is an issue-thread write (and a GitHub
    // comment); checked before the operations layer, which does not carry it.
    assertCurrentAgentMay("store", ISSUE_THREAD_ENTITY_TYPES, { guestCapable: true });
    // Edges from the issue to entities the caller names.
    await assertCurrentAgentMayLink(userId, "issue", "REFERS_TO", parsed.entity_ids_to_link ?? [], {
      guestCapable: true,
    });

    const { createOperations } = await import("./core/operations.js");
    const ops = createOperations({ server: this, userId });

    // Auto-populate reporter_app_version when not provided by the caller (closes #182).
    const effectiveReporterAppVersionMsg =
      parsed.reporter_app_version ?? this.getInstalledPackageMetadata().currentVersion;

    try {
      const result = await addIssueMessage(ops, {
        entity_id: parsed.entity_id?.trim() || undefined,
        issue_number: parsed.issue_number,
        body: parsed.body,
        ...(parsed.guest_access_token
          ? { guest_access_token: parsed.guest_access_token.trim() }
          : {}),
        ...(parsed.reporter_git_sha ? { reporter_git_sha: parsed.reporter_git_sha } : {}),
        ...(parsed.reporter_git_ref ? { reporter_git_ref: parsed.reporter_git_ref } : {}),
        ...(parsed.reporter_channel ? { reporter_channel: parsed.reporter_channel } : {}),
        reporter_app_version: effectiveReporterAppVersionMsg,
        ...(parsed.entity_ids_to_link ? { entity_ids_to_link: parsed.entity_ids_to_link } : {}),
      });
      return this.buildTextResponse(result);
    } catch (err: any) {
      throw new McpError(
        ErrorCode.InternalError,
        `add_issue_message failed: ${err?.message ?? err}`
      );
    }
  }

  private async handleGetIssueStatus(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z
      .object({
        entity_id: z.string().min(1).optional(),
        issue_number: z.number().int().positive().optional(),
        skip_sync: z.boolean().optional(),
        guest_access_token: z.string().min(1).optional(),
      })
      .refine(
        (v) =>
          (typeof v.entity_id === "string" && v.entity_id.trim().length > 0) ||
          (typeof v.issue_number === "number" && v.issue_number > 0),
        { message: "Provide entity_id or issue_number" }
      );
    const parsed = schema.parse(args ?? {});

    const { createOperations } = await import("./core/operations.js");
    const ops = createOperations({ server: this, userId });

    try {
      const result = await getIssueStatus(ops, {
        entity_id: parsed.entity_id?.trim() || undefined,
        issue_number: parsed.issue_number,
        skip_sync: parsed.skip_sync,
        ...(parsed.guest_access_token
          ? { guest_access_token: parsed.guest_access_token.trim() }
          : {}),
      });
      return this.buildTextResponse(result);
    } catch (err: any) {
      throw new McpError(
        ErrorCode.InternalError,
        `get_issue_status failed: ${err?.message ?? err}`
      );
    }
  }

  private async handleSyncIssues(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      state: z.enum(["open", "closed", "all"]).optional(),
      labels: z.array(z.string()).optional(),
      since: z.string().optional(),
      repo: IssuesSyncRepoSchema.optional(),
      push: z.boolean().optional(),
      commit: z.boolean().optional(),
    });
    const parsed = schema.parse(args ?? {});

    // Agent grants: a sync stores new issue threads, corrects existing ones
    // and can push local issues to GitHub.
    assertCurrentAgentMay("store", ISSUE_THREAD_ENTITY_TYPES);
    assertCurrentAgentMay("correct", ISSUE_THREAD_ENTITY_TYPES);

    const { createOperations } = await import("./core/operations.js");
    const ops = createOperations({ server: this, userId });

    try {
      const result = await syncIssuesFromGitHub(ops, {
        state: parsed.state,
        labels: parsed.labels,
        since: parsed.since,
        repo: parsed.repo,
        push: parsed.push,
        commit: parsed.commit,
      });
      return this.buildTextResponse(result);
    } catch (err: any) {
      // Only caller errors map to InvalidParams: a malformed repo, and a repo outside the
      // configured allowlist. Upstream GitHub failures (401, 404, rate limits) and other
      // transport errors are not caller errors and fall through to InternalError. The
      // message is the service's own and does not disclose whether the repo exists.
      const { isIssueValidationError, isIssueTransportError } =
        await import("./services/issues/errors.js");
      if (
        isIssueValidationError(err) ||
        (isIssueTransportError(err) && err.code === "ERR_ISSUE_REPO_NOT_ALLOWED")
      ) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `sync_issues failed: ${err.message}`,
          err.toErrorEnvelopeDetails()
        );
      }
      throw new McpError(ErrorCode.InternalError, `sync_issues failed: ${err?.message ?? err}`);
    }
  }

  private async handleSubscribe(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      entity_types: z.array(z.string()).optional(),
      entity_ids: z.array(z.string()).optional(),
      event_types: z.array(z.string()).optional(),
      delivery_method: z.enum(["webhook", "sse"]),
      webhook_url: z.string().optional(),
      webhook_secret: z.string().optional(),
      max_failures: z.number().int().min(1).max(100).optional(),
      sync_peer_id: z.string().min(1).optional(),
    });
    const parsed = schema.parse(args ?? {});
    // Same check the store admission inside subscribeUser applies, run first so
    // a refusal keeps the capability_denied envelope instead of being wrapped.
    assertCurrentAgentMay("store", ["subscription"], { guestCapable: true });
    const { subscribeUser } = await import("./services/subscriptions/subscription_actions.js");
    try {
      const result = await subscribeUser({
        userId,
        input: {
          entity_types: parsed.entity_types,
          entity_ids: parsed.entity_ids,
          event_types: parsed.event_types,
          delivery_method: parsed.delivery_method,
          webhook_url: parsed.webhook_url,
          webhook_secret: parsed.webhook_secret,
          max_failures: parsed.max_failures,
          sync_peer_id: parsed.sync_peer_id,
        },
      });
      // The one response that carries the new signing secret.
      return this.buildTextResponse(result, { revealSecretOnce: true });
    } catch (err: unknown) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `subscribe failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleUnsubscribe(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({ subscription_id: z.string().min(1) });
    const parsed = schema.parse(args ?? {});
    // Agent grants: unsubscribing corrects the subscription (active=false).
    assertCurrentAgentMay("correct", ["subscription"], { guestCapable: true });
    const { unsubscribeUser } = await import("./services/subscriptions/subscription_actions.js");
    try {
      await unsubscribeUser({ userId, subscription_id: parsed.subscription_id });
      return this.buildTextResponse({ success: true });
    } catch (err: unknown) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `unsubscribe failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleListSubscriptions(
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const { listSubscriptionsForUser, redactSubscriptionForClient } =
      await import("./services/subscriptions/subscription_actions.js");
    const rows = await listSubscriptionsForUser(userId);
    return this.buildTextResponse({
      subscriptions: rows.map(redactSubscriptionForClient),
    });
  }

  private async handleGetSubscriptionStatus(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({ subscription_id: z.string().min(1) });
    const parsed = schema.parse(args ?? {});
    const { getSubscriptionStatus, redactSubscriptionForClient } =
      await import("./services/subscriptions/subscription_actions.js");
    const row = await getSubscriptionStatus({
      userId,
      subscription_id: parsed.subscription_id,
    });
    if (!row) {
      return this.buildTextResponse({ subscription: null });
    }
    return this.buildTextResponse({ subscription: redactSubscriptionForClient(row) });
  }

  private async handleManageBundles(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      action: z.enum(["list", "info", "install", "enable", "disable"]),
      bundle: z.string().min(1).optional(),
    });
    const parsed = schema.parse(args ?? {});
    const {
      listBundles,
      getBundleInfo,
      installBundle,
      enableBundle,
      disableBundle,
      BundleStateError,
      UnknownBundleError,
    } = await import("./services/bundles/index.js");

    // Agent callers are gated in services/bundles/activation.ts
    // (assertAdminGateHook) before any state change.

    try {
      if (parsed.action === "list") {
        return this.buildTextResponse({ ok: true, action: "list", bundles: listBundles() });
      }
      const bundle = parsed.bundle?.trim();
      if (!bundle) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `manage_bundles: action "${parsed.action}" requires a "bundle" name.`
        );
      }
      if (parsed.action === "info") {
        const info = getBundleInfo(bundle);
        if (!info) {
          return this.buildTextResponse({
            ok: false,
            action: "info",
            bundle,
            error: `Unknown bundle "${bundle}".`,
          });
        }
        return this.buildTextResponse({ ok: true, action: "info", ...info });
      }
      const result =
        parsed.action === "install"
          ? installBundle(bundle)
          : parsed.action === "enable"
            ? enableBundle(bundle)
            : disableBundle(bundle);
      return this.buildTextResponse({ ok: true, action: parsed.action, ...result });
    } catch (err) {
      if (err instanceof McpError) throw err;
      // A grant refusal keeps its capability_denied envelope (mapped centrally).
      if (err instanceof AgentCapabilityError) throw err;
      if (err instanceof BundleStateError || err instanceof UnknownBundleError) {
        return this.buildTextResponse({
          ok: false,
          action: parsed.action,
          bundle: parsed.bundle,
          error: err.message,
        });
      }
      throw new McpError(
        ErrorCode.InternalError,
        `manage_bundles failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleAddPeer(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      peer_id: z.string().min(1),
      peer_name: z.string().min(1),
      peer_url: z.string().min(1),
      direction: z.enum(["push", "pull", "bidirectional"]),
      entity_types: z.array(z.string()).min(1),
      sync_scope: z.enum(["all", "tagged"]),
      auth_method: z.enum(["aauth", "shared_secret"]),
      conflict_strategy: z.enum(["last_write_wins", "source_priority", "manual"]),
      shared_secret: z.string().optional(),
      peer_public_key_thumbprint: z.string().optional(),
      sync_target_user_id: z.string().uuid().optional(),
    });
    const parsed = schema.parse(args ?? {});
    // Same check the store admission inside addPeerForUser applies, run first
    // so a refusal keeps the capability_denied envelope.
    assertCurrentAgentMay("store", ["peer_config"]);
    const { addPeerForUser } = await import("./services/sync/peer_ops.js");
    try {
      const out = await addPeerForUser({ userId, ...parsed });
      return this.buildTextResponse(out, { revealSecretOnce: true });
    } catch (err: unknown) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `add_peer failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleRemovePeer(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({ peer_id: z.string().min(1) });
    const parsed = schema.parse(args ?? {});
    // Agent grants: removing a peer corrects its peer_config.
    assertCurrentAgentMay("correct", ["peer_config"]);
    const { removePeerForUser } = await import("./services/sync/peer_ops.js");
    try {
      await removePeerForUser({ userId, peer_id: parsed.peer_id });
      return this.buildTextResponse({ success: true });
    } catch (err: unknown) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `remove_peer failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleListPeers(
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const { listPeersForUser } = await import("./services/sync/peer_ops.js");
    const peers = await listPeersForUser(userId);
    return this.buildTextResponse({ peers });
  }

  private async handleGetPeerStatus(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({ peer_id: z.string().min(1) });
    const parsed = schema.parse(args ?? {});
    const { getPeerStatusForUser } = await import("./services/sync/peer_ops.js");
    const payload = await getPeerStatusForUser({ userId, peer_id: parsed.peer_id });
    if (!payload) {
      throw new McpError(ErrorCode.InvalidParams, "peer not found");
    }
    return this.buildTextResponse(payload);
  }

  private async handleSyncPeer(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      peer_id: z.string().min(1),
      limit: z.number().int().positive().max(500).optional(),
    });
    const parsed = schema.parse(args ?? {});
    // Agent grants: a sync run sends local data to the peer and advances the
    // peer_config watermark; pulled rows are still checked per type by store.
    assertCurrentAgentMay("correct", ["peer_config"]);
    const { syncPeerFull } = await import("./services/sync/full_sync.js");
    const result = await syncPeerFull({
      userId,
      peer_id: parsed.peer_id,
      limit: parsed.limit,
    });
    return this.buildTextResponse(result);
  }

  private async handleResolveSyncConflict(
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      entity_id: z.string().min(1),
      strategy: z.enum([
        "prefer_local",
        "prefer_remote",
        "last_write_wins",
        "source_priority",
        "manual",
      ]),
      sender_peer_url: z.string().min(1).optional(),
      guest_access_token: z.string().optional(),
    });
    const parsed = schema.parse(args ?? {});
    const { resolveSyncConflict } = await import("./services/sync/conflict_resolver.js");
    const result = await resolveSyncConflict({
      userId,
      entity_id: parsed.entity_id,
      strategy: parsed.strategy,
      sender_peer_url: parsed.sender_peer_url,
      guest_access_token: parsed.guest_access_token,
    });
    return this.buildTextResponse(result);
  }

  private setupToolHandlers(): void {
    this.mcpServer.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
      // Check authentication - try to get userId from request context if instance-level isn't set
      // This handles cases where authentication happens in initialize but instance state isn't preserved
      let userId = this.authenticatedUserId;

      // If instance-level userId isn't set, try session connection ID (set by HTTP layer) or request context
      if (!userId) {
        // Gate-resolved connection id only (see initialize); never the
        // request's own X-Connection-Id header.
        const connectionId =
          this.sessionConnectionId ||
          getCurrentMcpConnectionId() ||
          (extra?.authInfo as any)?.connectionId;

        if (connectionId) {
          try {
            let principalUserId: string | undefined;
            const gateAssignedUserId = await resolveGateAssignedConnectionUserId(connectionId);
            if (gateAssignedUserId) {
              userId = gateAssignedUserId;
            } else {
              const { getAccessTokenForConnection } = await import("./services/mcp_oauth.js");
              const { userId: resolvedUserId, authenticatedUserId } =
                await getAccessTokenForConnection(connectionId);
              userId = resolvedUserId;
              principalUserId = authenticatedUserId;
            }
            await this.adoptConnectionIdentity(userId, principalUserId);
            logger.info(`[MCP Server] listTools fallback resolved userId: ${userId}`);
          } catch (error: any) {
            // Check if error is a connection not found error (invalid/expired X-Connection-Id)
            const isInvalidConnection =
              error.message?.includes("Connection not found") ||
              error.message?.includes("connection_id") ||
              error.code === "OAUTH_CONNECTION_NOT_FOUND";

            if (isInvalidConnection) {
              logger.error(
                `[MCP Server] Invalid or expired X-Connection-Id (${connectionIdForLog(connectionId)}). User needs to remove header and reconnect.`
              );
              // Don't throw - throwing causes "Error - Show Output" instead of triggering reconnection
              // The invalid connection was already handled in initialize by throwing an error there
              // This is a fallback case if listTools is called somehow
            } else {
              logger.error(
                `[MCP Server] Failed to resolve userId from connection: ${error.message}`
              );
            }
          }
        }
      }

      if (!userId) {
        userId = this.userIdFromCurrentAdmission();
      }

      if (!userId) {
        logger.warn(
          "[MCP Server] listTools called without authentication; returning static tool definitions. Tool execution remains auth-gated."
        );
      } else {
        logger.info(`[MCP Server] listTools called for authenticated user: ${userId}`);
      }

      return {
        tools: buildToolDefinitions(
          this.toolDescriptions,
          TIMELINE_WIDGET_RESOURCE_URI,
          TURN_SUMMARY_WIDGET_RESOURCE_URI
        ).map((def) => ({
          name: def.name,
          description: def.description,
          inputSchema: def.inputSchema,
          ...(def.annotations ? { annotations: def.annotations } : {}),
          ...(def._meta ? { _meta: def._meta } : {}),
        })),
      };
    });

    const summarizeToolResultForLog = (
      toolName: string,
      result: { content: Array<{ type: string; text?: string }> }
    ): string => {
      const first = result?.content?.[0];
      if (!first || first.type !== "text" || typeof first.text !== "string") return "ok";
      const maxLen = 140;
      const text = first.text.trim();
      if (text.length === 0) return "ok";
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const id = parsed?.record_id ?? parsed?.entity_id ?? parsed?.relationship_id ?? parsed?.id;
        if (id != null) return String(id).slice(0, maxLen);
        const msg = parsed?.message ?? parsed?.summary;
        if (msg != null) return String(msg).slice(0, maxLen);
      } catch {
        // not JSON
      }
      return text.length <= maxLen ? text : text.slice(0, maxLen - 3) + "...";
    };

    this.mcpServer.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      try {
        const { name, arguments: args } = request.params;

        const exactIdentity = name === "retrieve_entities" && exactIdentityRequested(args);
        if (!exactIdentity) {
          const cliEquivalent = buildCliEquivalentInvocation(name, args);
          logger.info(`[MCP Server] CLI equivalent: ${cliEquivalent}`);
        }

        // Check if this is an encrypted request wrapper
        if (name === "encrypted_request" && (args as any)?.encryptedPayload) {
          // Blind routing - return encrypted payload as-is
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  encryptedPayload: (args as any).encryptedPayload,
                }),
              },
            ],
          };
        }

        // Phase 2 parity: wrap every tool dispatch in the request-scoped
        // AsyncLocalStorage context so write-path services read the same
        // AAuth/clientInfo identity we already capture during
        // `InitializeRequestSchema`. Without this wrap, stdio and
        // CLI-over-MCP callers landed as `anonymous` in observation
        // provenance even with valid AAuth + clientInfo (see
        // docs/subsystems/agent_attribution_integration.md). HTTP `/mcp`
        // requests still nest a richer server-resolved identity inside
        // this scope — nested AsyncLocalStorage scopes shadow outer ones.
        const identity = this.getAgentIdentity();
        const attributionDecision = this.getSessionAttributionDecision();
        // Capture the per-request admission from the outer ALS context (set by
        // actions.ts in its runWithRequestContext before transport handling)
        // before we nest a new scope. Reading from ALS here is safe because
        // each HTTP POST to /mcp runs inside its own async chain — the ALS
        // guarantees isolation between concurrent requests from different grant
        // owners. The old `this.sessionAdmission` single-field was a race:
        // concurrent request B could overwrite the field before A read it here.
        const admissionForThisRequest = getCurrentAAuthAdmission();
        // Carry the admission into the tool-dispatch ALS scope so the
        // per-tool capability gate (`enforceAgentCapability`, which reads
        // `getCurrentAAuthAdmission()`) binds for AAuth-admitted MCP sessions.
        // Without this the nested scope shadows the admission to null and the
        // gate silently no-ops.
        // #2240: carry the signed-in person, when one stands behind this
        // session, so writes record who made them alongside the graph they
        // land in. Null for every non-sign-in auth path.
        const result = await runWithRequestContext(
          {
            agentIdentity: identity,
            attributionDecision,
            aauthAdmission: admissionForThisRequest,
            authenticatedPrincipal: this.currentAuthenticatedPrincipal(),
            mcpLookupTiming: getRequestContext()?.mcpLookupTiming,
            // Carry the HTTP request's access-log id and auth label so the
            // read log line (src/services/read_log.ts) shares them.
            requestId: getRequestContext()?.requestId ?? null,
            authMethod: getRequestContext()?.authMethod ?? null,
            // Log label for the retrieve-scope audit line; nothing else reads it.
            retrieveAuditRunId: getRequestContext()?.retrieveAuditRunId ?? null,
          },
          () => this.executeToolWithReadLog(name, args)
        );
        const runtimeUpdateNotice =
          name === "npm_check_update" ? null : await this.consumeRuntimeUpdateNotice();
        const resultWithNotice = this.withRuntimeUpdateNotice(result, runtimeUpdateNotice);
        const resultSummary = exactIdentity
          ? "exact identity proof response"
          : summarizeToolResultForLog(name, resultWithNotice);
        if (resultSummary) {
          logger.info(`[MCP Server] ${name} → ${resultSummary}`);
        }
        return resultWithNotice;
      } catch (error) {
        if (error instanceof McpError) {
          throw error;
        }
        if (isReadUnavailable(error)) {
          throw new McpError(
            ErrorCode.InternalError,
            `${READ_UNAVAILABLE_CODE}: ${READ_UNAVAILABLE_MESSAGE}`
          );
        }
        const { StoreConditionError } = await import("./services/store_condition_keys.js");
        if (error instanceof StoreConditionError) {
          throw new McpError(
            error.code === "STORE_RECEIPT_UNCERTAIN" || error.code === "STORE_CONDITIONAL_FAILED"
              ? ErrorCode.InternalError
              : ErrorCode.InvalidRequest,
            error.message,
            error.toErrorEnvelope()
          );
        }
        if (error instanceof InvalidEntityTypeError) {
          // Same code and hint as the REST 400 envelope.
          throw new McpError(ErrorCode.InvalidParams, error.message, {
            code: error.code,
            message: error.message,
            hint: error.hint,
          });
        }
        if (error instanceof AttributionPolicyError) {
          // Surface policy rejections as structured MCP errors so clients can
          // branch on `ATTRIBUTION_REQUIRED` without string-matching. The
          // envelope carries `min_tier` / `current_tier` / `hint` in the MCP
          // `data` field (see src/services/attribution_policy.ts).
          throw new McpError(ErrorCode.InvalidRequest, error.message, error.toErrorEnvelope());
        }
        if (error instanceof AgentCapabilityError) {
          // Capability and protected-type denials are client policy failures,
          // with the same actionable envelope as authenticated REST writes.
          throw new McpError(ErrorCode.InvalidRequest, error.message, error.toErrorEnvelope());
        }
        if (error instanceof OverridePolicyViolationError) {
          // Same structured-envelope contract for override-policy rejections:
          // clients branch on `OVERRIDE_POLICY_VIOLATION` via the MCP `data`
          // field (see src/services/override_validation.ts).
          throw new McpError(ErrorCode.InvalidRequest, error.message, error.toErrorEnvelope());
        }
        if (error instanceof EntityOwnerConflictError) {
          // Writes resolve only to entities the writer owns (tenant
          // isolation). Same structured-envelope contract: clients branch on
          // `entity_owner_conflict` via the MCP `data` field (see
          // src/services/entity_resolution.ts).
          throw new McpError(ErrorCode.InvalidRequest, error.message, error.toErrorEnvelope());
        }
        if (
          error instanceof Error &&
          (error as { code?: unknown }).code === "agent_grant_pin_conflict"
        ) {
          // A refused agent_grant key pin: a client error, not a server
          // fault. Same `code` as the REST 409 envelope.
          throw new McpError(ErrorCode.InvalidRequest, error.message, {
            code: "agent_grant_pin_conflict",
            field: "match_thumbprint",
          });
        }
        if (error instanceof StorePolicyDeniedError) {
          // Instance store-policy denials (#1975) get the same treatment. Without
          // this branch the error falls through to the generic InternalError path
          // below, which keeps only `message` — so `code` / `denied[]` /
          // `reason_code` / `hint` would survive on REST but vanish on MCP, and a
          // policy rejection would read as a server fault. Envelope comes from the
          // error itself, so both surfaces stay identical by construction.
          throw new McpError(ErrorCode.InvalidRequest, error.message, error.toErrorEnvelope());
        }
        if (error instanceof StorePolicyUnavailableError) {
          // Distinct from the denial above, and the distinction is the point:
          // an agent must be able to tell "policy forbids this" from "policy
          // could not be read". InternalError is the honest code — the failure
          // is server-side and retryable — where a denial is InvalidRequest.
          // Envelope carries `retryable: true` so an agent retries rather than
          // narrowing what it stores in response to an outage.
          throw new McpError(ErrorCode.InternalError, error.message, error.toErrorEnvelope());
        }
        if (error instanceof CursorError) {
          // Same structured-envelope contract for cursor rejections: clients
          // branch on `INVALID_CURSOR` via the MCP `data` field (see
          // src/services/entity_cursor.ts).
          throw new McpError(ErrorCode.InvalidParams, error.message, error.toErrorEnvelope());
        }
        if (error instanceof z.ZodError) {
          // Request-schema rejections (`ctx.addIssue` in
          // validateEntityQueryCombinations) carry their machine-readable
          // `code`/`hint` under the issue's `params`. Without this branch a
          // ZodError fell through to the generic handler below and surfaced as
          // InternalError with the structured payload dropped — a validation
          // failure misreported as a server fault, and the same
          // structured-error-loss class this PR fixed for INVALID_CURSOR
          // (ux lens, #1946). Lift the first issue carrying params, mirroring
          // REST's `firstIssueHint` in actions.ts so both transports agree.
          const structured = error.issues.find(
            (issue) => (issue as { params?: { code?: unknown } }).params?.code
          ) as { params?: { code?: string; hint?: string } } | undefined;
          const first = error.issues[0];
          throw new McpError(
            ErrorCode.InvalidParams,
            first?.message ?? "Invalid request payload.",
            structured?.params
              ? {
                  code: structured.params.code,
                  message: first?.message ?? "Invalid request payload.",
                  hint: structured.params.hint,
                }
              : { code: "VALIDATION_INVALID_FORMAT", issues: error.issues }
          );
        }
        // Safely extract error message, handling BigInt values
        let errorMessage = "Unknown error";
        if (error instanceof Error) {
          errorMessage = error.message;
        } else if (typeof error === "string") {
          errorMessage = error;
        } else {
          try {
            // Try to stringify, but catch BigInt serialization errors
            errorMessage = JSON.stringify(error, (key, value) => {
              if (typeof value === "bigint") {
                return Number(value);
              }
              return value;
            });
          } catch {
            errorMessage = String(error);
          }
        }
        throw new McpError(ErrorCode.InternalError, errorMessage);
      }
    });
  }

  public async executeToolForCli(
    name: string,
    args: unknown,
    userId: string
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    // Local CLI dispatch carries no verified sign-in: no person (#2240).
    this.setAuthenticatedIdentity(userId, null);
    // Mirror the CallToolRequestSchema dispatch: wrap in the request-scoped
    // context so CLI-over-MCP callers (see src/cli/core/operations.ts and
    // openclaw_entry.ts) stamp attribution just like HTTP `/mcp`. When no
    // session identity is available this still runs the write inside an
    // "empty" context, which keeps behaviour stable for existing tests
    // that exercise local CLI writes as `anonymous`.
    const identity = this.getAgentIdentity();
    const attributionDecision = this.getSessionAttributionDecision();
    // CLI path: no AAuth admission applies (CLI-over-MCP uses local auth,
    // not grant-based AAuth). Pass null so the capability gate is a no-op
    // for CLI callers, matching prior behaviour.
    return runWithRequestContext(
      {
        agentIdentity: identity,
        attributionDecision,
        aauthAdmission: null,
        authenticatedPrincipal: null,
      },
      // No read log line: in-process callers own their standard output.
      () => this.executeTool(name, args)
    );
  }

  /**
   * Run a tool and, for read tools, write one read log line
   * (src/services/read_log.ts) per call: on success with the entities the
   * result returned, on failure with a status and no entities. Must run
   * inside the dispatch request context so the request id, auth method and
   * admitted agent are visible. Writes only when the HTTP server installed the
   * read log writer; on the stdio transport standard output is the protocol
   * channel, so nothing is written there.
   */
  private async executeToolWithReadLog(
    name: string,
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    if (!READ_TOOL_NAMES.has(name)) return this.executeTool(name, args);
    return this.runWithMcpReadLog(
      name,
      searchQueryLength(args),
      () => this.executeTool(name, args),
      parseToolResultPayload
    );
  }

  /**
   * Run one MCP read and write its read log line (src/services/read_log.ts):
   * on success with the entities `payloadOf(result)` holds, on failure with a
   * status and no entities. Shared by tool calls and `resources/read` so both
   * report the same fields. A plain call when no writer is installed (stdio
   * transport, in-process callers) or `NEOTOMA_ACCESS_LOG` is `off`.
   */
  private async runWithMcpReadLog<T>(
    operation: string,
    queryLength: number | null,
    run: () => Promise<T>,
    payloadOf: (result: T) => unknown
  ): Promise<T> {
    if (!readLogWriterInstalled() || !readLogEnabled(runtimeEnv().NEOTOMA_ACCESS_LOG)) {
      return run();
    }
    const context = getRequestContext();
    const base = {
      surface: "mcp" as const,
      operation,
      requestId: context?.requestId ?? null,
      userId: this.authenticatedUserId,
      agent: admittedAgentLabel(context?.aauthAdmission),
      authMethod: context?.authMethod ?? "none",
      queryLength,
    };
    let result: T;
    try {
      result = await run();
    } catch (error) {
      const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
      const refused =
        error instanceof AgentCapabilityError || statusCode === 401 || statusCode === 403;
      writeReadLog({ ...base, status: refused ? "refused" : "error" });
      throw error;
    }
    writeReadLog({ ...base, status: "ok", result: payloadOf(result) });
    return result;
  }

  private async executeTool(
    name: string,
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    // In audit mode (NEOTOMA_ENFORCE_AGENT_RETRIEVE=audit) the tool name (and its
    // REST operation id, where mapped) labels every retrieve-scope audit line
    // written while the tool runs; otherwise a plain call.
    return runWithRetrieveAuditOperation(
      { tool: name, operation: retrieveOperationIdForTool(name) },
      async () => {
        try {
          return await withholdStoredResultNames(await this.executeToolUnlabeled(name, args));
        } catch (error) {
          if (error instanceof SecretFieldQueryError) {
            throw new McpError(ErrorCode.InvalidParams, error.message, {
              code: "INVALID_QUERY_FIELD",
              field: error.field,
              hint: SECRET_FIELD_QUERY_HINT,
            });
          }
          throw error;
        }
      }
    );
  }

  private async executeToolUnlabeled(
    name: string,
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    // Opt-in agent-grant retrieve scope: tools with no per-type check of
    // their own need a `"*"` retrieve entry (same gate as the REST routes,
    // derived from the same classification). In audit mode the refusal is
    // logged and the tool runs. No-op with the setting off.
    if (
      getAgentRetrieveMode() !== "off" &&
      retrieveClassForTool(name)?.class === "read_full_scope"
    ) {
      enforceFullRetrieveScope(name);
    }
    switch (name) {
      case "retrieve_file_url":
        return await this.retrieveFileUrl(args);
      case "retrieve_entity_snapshot":
        return await this.retrieveEntitySnapshot(args);
      case "list_observations":
        return await this.listObservations(args);
      case "retrieve_field_provenance":
        return await this.retrieveFieldProvenance(args);
      case "create_relationship":
        return await this.createRelationship(args);
      case "create_relationships":
        return await this.createRelationships(args);
      case "list_relationships":
        return await this.listRelationships(args);
      case "query_contacts_at_company":
        return await this.queryContactsAtCompanyTool(args);
      case "get_relationship_snapshot":
        return await this.getRelationshipSnapshot(args);
      case "retrieve_entities":
        return await this.retrieveEntities(args);
      case "list_timeline_events":
        return await this.listTimelineEvents(args);
      case "retrieve_entity_by_identifier":
        return await this.retrieveEntityByIdentifier(args);
      case "identify_entity_by_signals":
        return await this.identifyEntityBySignals(args);
      case "retrieve_related_entities":
        return await this.retrieveRelatedEntities(args);
      case "retrieve_graph_neighborhood":
        return await this.retrieveGraphNeighborhood(args);
      case "get_entity_type_counts":
        return await this.getEntityTypeCounts(args);
      case "list_entity_types":
        return await this.listEntityTypes(args);
      case "list_relationship_types":
        return await this.listRelationshipTypes(args);
      case "register_relationship_type":
        return await this.registerRelationshipType(args);
      case "describe_entity_type":
        return await this.describeEntityType(args);
      case "describe_instance_policy":
        return await this.describeInstancePolicy();
      case "analyze_schema_candidates":
        return await this.analyzeSchemaCandidates(args);
      case "audit_undeclared_fragments":
        return await this.auditUndeclaredFragments(args);
      case "get_schema_recommendations":
        return await this.getSchemaRecommendations(args);
      case "update_schema_incremental":
        return await this.updateSchemaIncremental(args);
      case "register_schema":
        return await this.registerSchema(args);
      case "create_interpretation":
        return await this.createInterpretation(args);
      case "list_interpretations":
        return await this.listInterpretations(args);
      case "store":
      case "store_structured":
      case "store_unstructured":
        return await this.store(args);
      case "parse_file":
        return await this.parseFile(args);
      case "correct_transaction":
        return await this.correctTransaction(args);
      case "correct":
        return await this.correct(args);
      case "patch_array_item":
        return await this.patchArrayItem(args);
      case "merge_entities":
        return await this.mergeEntities(args);
      case "split_entity":
        return await this.splitEntity(args);
      case "list_potential_duplicates":
        return await this.listPotentialDuplicates(args);
      case "delete_entity":
        return await this.deleteEntity(args);
      case "delete_relationship":
        return await this.deleteRelationship(args);
      case "restore_entity":
        return await this.restoreEntity(args);
      case "restore_relationship":
        return await this.restoreRelationship(args);
      case "get_authenticated_user":
        return await this.getAuthenticatedUser(args);
      case "get_session_identity":
        return await this.getSessionIdentity(args);
      case "health_check_snapshots":
        return await this.healthCheckSnapshots(args);
      case "list_recent_changes":
        return await this.listRecentChanges(args);
      case "npm_check_update":
        return await this.npmCheckUpdate(args);
      case "neotoma_turn_summary":
        return await this.handleTurnSummary(args);
      case "submit_issue":
        return await this.handleSubmitIssue(args, this.getAuthenticatedUserId());
      case "add_issue_message":
        return await this.handleAddIssueMessage(args, this.getAuthenticatedUserId());
      case "get_issue_status":
        return await this.handleGetIssueStatus(args, this.getAuthenticatedUserId());
      case "sync_issues":
        return await this.handleSyncIssues(args, this.getAuthenticatedUserId());
      case "submit_entity":
        return await this.handleSubmitEntity(args, this.getAuthenticatedUserId());
      case "add_entity_message":
        return await this.handleAddEntityMessage(args, this.getAuthenticatedUserId());
      case "get_entity_submission_status":
        return await this.handleGetEntitySubmissionStatus(args, this.getAuthenticatedUserId());
      case "list_entity_submissions":
        return await this.handleListEntitySubmissions(args, this.getAuthenticatedUserId());
      case "sync_entity_submissions":
        return await this.handleSyncEntitySubmissions(args, this.getAuthenticatedUserId());
      case "subscribe":
        return await this.handleSubscribe(args, this.getAuthenticatedUserId());
      case "unsubscribe":
        return await this.handleUnsubscribe(args, this.getAuthenticatedUserId());
      case "list_subscriptions":
        return await this.handleListSubscriptions(this.getAuthenticatedUserId());
      case "get_subscription_status":
        return await this.handleGetSubscriptionStatus(args, this.getAuthenticatedUserId());
      case "add_peer":
        return await this.handleAddPeer(args, this.getAuthenticatedUserId());
      case "remove_peer":
        return await this.handleRemovePeer(args, this.getAuthenticatedUserId());
      case "list_peers":
        return await this.handleListPeers(this.getAuthenticatedUserId());
      case "get_peer_status":
        return await this.handleGetPeerStatus(args, this.getAuthenticatedUserId());
      case "sync_peer":
        return await this.handleSyncPeer(args, this.getAuthenticatedUserId());
      case "resolve_sync_conflict":
        return await this.handleResolveSyncConflict(args, this.getAuthenticatedUserId());
      case "publish_rendered_page":
        return await this.handlePublishRenderedPage(args);
      case "manage_bundles":
        return await this.handleManageBundles(args);
      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    }
  }

  /**
   * Setup resource handlers for MCP resources capability
   */
  private setupResourceHandlers(): void {
    // List all available resources
    this.mcpServer.server.setRequestHandler(ListResourcesRequestSchema, async (request, extra) => {
      // Check authentication - try to get userId from request context if instance-level isn't set
      let userId = this.authenticatedUserId;

      // If instance-level userId isn't set, try session connection ID (set by HTTP layer) or request context
      if (!userId) {
        // Gate-resolved connection id only (see initialize); never the
        // request's own X-Connection-Id header.
        const connectionId =
          this.sessionConnectionId ||
          getCurrentMcpConnectionId() ||
          (extra?.authInfo as any)?.connectionId;

        if (connectionId) {
          try {
            let principalUserId: string | undefined;
            const gateAssignedUserId = await resolveGateAssignedConnectionUserId(connectionId);
            if (gateAssignedUserId) {
              userId = gateAssignedUserId;
            } else {
              const { getAccessTokenForConnection } = await import("./services/mcp_oauth.js");
              const { userId: resolvedUserId, authenticatedUserId } =
                await getAccessTokenForConnection(connectionId);
              userId = resolvedUserId;
              principalUserId = authenticatedUserId;
            }
            await this.adoptConnectionIdentity(userId, principalUserId);
            logger.info(`[MCP Server] listResources fallback resolved userId: ${userId}`);
          } catch (error: any) {
            // Check if error is a connection not found error (invalid/expired X-Connection-Id)
            const isInvalidConnection =
              error.message?.includes("Connection not found") ||
              error.message?.includes("connection_id") ||
              error.code === "OAUTH_CONNECTION_NOT_FOUND";

            if (isInvalidConnection) {
              logger.error(
                `[MCP Server] Invalid or expired X-Connection-Id (${connectionIdForLog(connectionId)}). User needs to remove header and reconnect.`
              );
              // Don't throw - throwing causes "Error - Show Output" instead of triggering reconnection
              // The invalid connection was already handled in initialize by throwing an error there
              // This is a fallback case if listResources is called somehow
            } else {
              logger.error(
                `[MCP Server] Failed to resolve userId from connection: ${error.message}`
              );
            }
          }
        }
      }

      if (!userId) {
        userId = this.userIdFromCurrentAdmission();
      }

      if (!userId) {
        logger.error(
          `[MCP Server] listResources called without authentication (authenticatedUserId: ${this.authenticatedUserId})`
        );
        return { resources: [] };
      }

      logger.info(`[MCP Server] listResources called for authenticated user: ${userId}`);

      try {
        const resources: Array<{
          uri: string;
          name: string;
          description: string;
          mimeType: string;
        }> = [];

        // Note: Entity type collections (neotoma://entities/{entity_type}) are NOT enumerated as resources because:
        // 1. Entity types are schema-level (relatively stable), not data-level
        // 2. Discovery should use neotoma://entity_types resource (enumerated below) or list_entity_types action
        // 3. Type-specific queries should use retrieve_entities action with entity_type filter
        // However, we DO provide neotoma://entity_types as an enumerated resource for schema-level discovery

        // Timeline URIs (`neotoma://timeline/{year}`, `neotoma://timeline/{year}-{month}`) stay valid
        // for read_resource / templates; they are not enumerated in list_resources — dynamic year/month
        // chips explode in MCP clients and amplify bad event_timestamp values.

        // Add generic collection resources (data-driven, always available)
        // Get counts for better descriptions
        const { count: entityCount } = await db
          .from("entities")
          .select("*", { count: "exact", head: true })
          .eq("user_id", userId)
          .is("merged_to_entity_id", null);

        const { count: relationshipCount } = await db
          .from("relationship_snapshots")
          .select("*", { count: "exact", head: true })
          .eq("user_id", userId);

        const { count: sourceCount } = await db
          .from("sources")
          .select("*", { count: "exact", head: true })
          .eq("user_id", userId);

        resources.push({
          uri: "neotoma://entities",
          name: "All Entities",
          description: `All entities regardless of type (${entityCount || 0} total)`,
          mimeType: "application/json",
        });

        resources.push({
          uri: "neotoma://relationships",
          name: "All Relationships",
          description: `All relationships regardless of type (${relationshipCount || 0} total)`,
          mimeType: "application/json",
        });

        resources.push({
          uri: "neotoma://sources",
          name: "Sources",
          description: `All sources (${sourceCount} total)`,
          mimeType: "application/json",
        });

        resources.push({
          uri: TIMELINE_WIDGET_RESOURCE_URI,
          name: "Timeline Widget",
          description: "Embedded timeline widget for timeline event tool results.",
          mimeType: "text/html;profile=mcp-app",
        });

        resources.push({
          uri: TURN_SUMMARY_WIDGET_RESOURCE_URI,
          name: "Turn Summary Widget",
          description: "Inline per-turn status card for neotoma_turn_summary results.",
          mimeType: "text/html;profile=mcp-app",
        });

        // Get entity types count from schema registry
        try {
          const { SchemaRegistryService } = await import("./services/schema_registry.js");
          const schemaRegistry = new SchemaRegistryService();
          const entityTypes = await schemaRegistry.listEntityTypes(undefined, userId);
          resources.push({
            uri: "neotoma://entity_types",
            name: "Entity Types",
            description: `All available entity types (${entityTypes.length} types)`,
            mimeType: "application/json",
          });
        } catch (entityTypesError) {
          // Log error but don't fail resource listing
          logger.warn("Failed to enumerate entity types resource:", entityTypesError);
        }

        // Get available relationship types
        try {
          const { data: relationshipTypes, error: rtError } = await db
            .from("relationship_snapshots")
            .select("relationship_type")
            .eq("user_id", userId)
            .order("relationship_type");

          if (!rtError && relationshipTypes && relationshipTypes.length > 0) {
            // Extract unique relationship types
            const uniqueTypes = new Set<string>();
            for (const rt of relationshipTypes as Array<{ relationship_type?: string }>) {
              if (rt.relationship_type) {
                uniqueTypes.add(rt.relationship_type);
              }
            }

            // Add relationship type resources with counts
            for (const relType of Array.from(uniqueTypes).sort()) {
              const typeName = relType
                .replace(/_/g, " ")
                .toLowerCase()
                .split(" ")
                .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
                .join(" ");
              const typeCount = relationshipTypes.filter(
                (rt: { relationship_type?: string }) => rt.relationship_type === relType
              ).length;
              resources.push({
                uri: `neotoma://relationships/${relType}`,
                name: `${typeName} Relationships`,
                description: `All relationships of type ${relType} (${typeCount} relationships)`,
                mimeType: "application/json",
              });
            }
          }
        } catch (error) {
          // Log error but don't fail resource listing
          logger.warn("Failed to enumerate relationship type resources:", error);
        }

        return { resources };
      } catch (error) {
        throw new McpError(
          ErrorCode.InternalError,
          error instanceof Error ? error.message : "Failed to list resources"
        );
      }
    });

    // Read a specific resource
    this.mcpServer.server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      try {
        const { uri } = request.params;
        const parsed = this.parseResourceUri(uri);

        // Resource reads do not pass through executeTool. Unknown kinds take
        // the full-scope branch until explicitly classified.
        let auditRootWouldBeRefused = false;
        // `isRetrieveScopeBound()` is false when no grant scope binds this request
        // (setting off, or a caller without an admitted grant): nothing below runs.
        // In audit mode the checks below log what they would refuse and let the read on.
        if (isRetrieveScopeBound()) {
          const resourceClass = retrieveClassForResource(parsed.type)?.class;
          await runWithRetrieveAuditOperation({ operation: "resources/read" }, async () => {
            if (!resourceClass || resourceClass === "read_full_scope") {
              enforceFullRetrieveScope(`resources/read ${parsed.type}`);
            } else if (resourceClass === "read_scoped") {
              // The handler narrows its list to the grant's types; a named
              // entity (the relationships of one entity) is checked here. This
              // is the one place the refusal is decided (and, in audit mode,
              // logged): the handler logs only a `would_narrow`.
              if (parsed.entityId) {
                auditRootWouldBeRefused = await enforceRetrieveForEntityIds(
                  [parsed.entityId],
                  this.getAuthenticatedUserId()
                );
              } else {
                enforceRetrieveBinding();
              }
            } else if (resourceClass === "read_entity") {
              if (parsed.entityId) {
                await enforceRetrieveForEntityIds([parsed.entityId], this.getAuthenticatedUserId());
              } else if (parsed.entityType || parsed.queryParams?.entity_type) {
                enforceRetrieveForEntityTypes([
                  (parsed.entityType ?? parsed.queryParams?.entity_type)!,
                ]);
              } else {
                enforceRetrieveBinding();
              }
            } else {
              // Kinds exempt from a per-type check still need a usable grant:
              // enforce refuses one with no retrieve entry; audit logs it.
              enforceRetrieveBinding();
            }
          });
        }

        // Resource kinds that return entity records write a read log line
        // (src/services/read_log.ts), the same line a read tool writes.
        if (READ_RESOURCE_KINDS.has(parsed.type)) {
          const data = await this.runWithMcpReadLog(
            resourceReadOperation(parsed.type),
            null,
            () => this.readEntityResource(parsed, { auditRootWouldBeRefused }),
            (result) => result
          );
          return {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(withholdSecretFields(await withholdStoredNames(data))),
              },
            ],
          };
        }

        let data: any;

        switch (parsed.type) {
          case "source":
            data = await this.handleSource(parsed.sourceId!);
            break;
          case "source_collection":
            data = await this.handleSourceCollection(parsed.queryParams);
            break;
          case "entity_types":
            data = await this.handleEntityTypes();
            break;
          case "ui_timeline_widget":
            return {
              contents: [
                {
                  uri,
                  mimeType: "text/html;profile=mcp-app",
                  text: this.buildTimelineWidgetHtml(),
                },
              ],
            };
          case "ui_turn_summary_widget":
            return {
              contents: [
                {
                  uri,
                  mimeType: "text/html;profile=mcp-app",
                  text: this.buildTurnSummaryWidgetHtml(),
                },
              ],
            };
          default:
            throw new McpError(
              ErrorCode.InvalidRequest,
              `Unsupported resource type: ${parsed.type}`
            );
        }

        return {
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify(withholdSecretFields(await withholdStoredNames(data))),
            },
          ],
        };
      } catch (error) {
        if (error instanceof AgentCapabilityError) throw error;
        if (error instanceof McpError) {
          throw error;
        }
        throw new McpError(
          ErrorCode.InternalError,
          error instanceof Error ? error.message : "Failed to read resource"
        );
      }
    });
  }

  /**
   * Read a resource whose kind is in `READ_RESOURCE_KINDS` (entity records,
   * their observations and relationships, timeline events). Every kind in
   * that set must have a case here.
   */
  private async readEntityResource(
    parsed: ReturnType<NeotomaServer["parseResourceUri"]>,
    audit: { auditRootWouldBeRefused: boolean } = { auditRootWouldBeRefused: false }
  ) {
    switch (parsed.type) {
      case "entity_collection_all":
        return this.handleEntityCollectionAll(parsed.queryParams);
      case "entity_collection":
        return this.handleEntityCollection(parsed.entityType!, parsed.queryParams);
      case "entity":
        return this.handleIndividualEntity(parsed.entityId!);
      case "entity_observations":
        return this.handleEntityObservations(parsed.entityId!);
      case "entity_relationships":
        return this.handleEntityRelationships(parsed.entityId!, audit.auditRootWouldBeRefused);
      case "timeline_year":
        return this.handleTimelineYear(parsed.year!, parsed.queryParams);
      case "timeline_month":
        return this.handleTimelineMonth(parsed.year!, parsed.month!, parsed.queryParams);
      case "relationship_collection_all":
        return this.handleRelationshipCollectionAll(parsed.queryParams);
      case "relationship_collection":
        return this.handleRelationshipCollection(parsed.relationshipType!, parsed.queryParams);
      default:
        throw new McpError(ErrorCode.InvalidRequest, `Unsupported resource type: ${parsed.type}`);
    }
  }

  private async retrieveFileUrl(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      file_path: z.string().optional(),
      source_id: z.string().optional(),
      expires_in: z.number().optional(),
    });

    const parsed = schema.parse(args);
    const { expires_in } = parsed;
    const userId = this.getAuthenticatedUserId();
    const { getOwnedSource, getOwnedSourceByStoragePath } =
      await import("./services/scoped_reads.js");

    // --- Source-id lookup (#1775) ---
    // The source must belong to the authenticated user; a source owned by
    // anyone else resolves exactly like one that does not exist.
    if (parsed.source_id) {
      const sourceRow = await getOwnedSource<{
        id: string;
        storage_mode?: string | null;
        storage_url?: string | null;
        reference_path?: string | null;
        content_hash?: string | null;
        host_id?: string | null;
        mime_type?: string | null;
      }>(
        parsed.source_id,
        userId,
        "id, storage_mode, storage_url, reference_path, content_hash, host_id, mime_type"
      );

      if (sourceRow?.storage_mode === "reference") {
        const { resolveReferenceSource } = await import("./services/raw_storage.js");
        const resolution = resolveReferenceSource({
          reference_path: sourceRow.reference_path ?? null,
          content_hash: sourceRow.content_hash ?? null,
          host_id: sourceRow.host_id ?? null,
        });

        if (!resolution.found) {
          return this.buildTextResponse({
            error: resolution.error,
            ...resolution.details,
          });
        }

        // For a reference source, return the absolute path directly (it's host-local)
        return this.buildTextResponse({
          storage_mode: "reference",
          path: sourceRow.reference_path,
          host_id: sourceRow.host_id,
          content_hash: sourceRow.content_hash,
          mime_type: sourceRow.mime_type,
        });
      }

      if (!parsed.file_path) {
        // Not a reference source: sign the owned source's storage_url.
        if (!sourceRow?.storage_url) {
          throw new Error("Could not resolve storage_url for source");
        }
        return await this.signStoragePath(sourceRow.storage_url, expires_in);
      }
    }

    // --- Storage-path lookup ---
    const file_path = parsed.file_path;
    if (!file_path) {
      throw new Error("file_path or source_id is required");
    }
    // Only sign a path that belongs to one of the caller's own sources.
    const owned = await getOwnedSourceByStoragePath(file_path, userId);
    if (!owned) {
      throw new Error("Could not resolve storage_url for source");
    }
    // Sign the matched row's stored location, never the caller's string.
    return await this.signStoragePath(`${SOURCES_STORAGE_BUCKET}/${owned.storage_url}`, expires_in);
  }

  private async signStoragePath(
    file_path: string,
    expires_in?: number
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const pathParts = file_path.split("/");
    const bucket = pathParts[0];
    const path = pathParts.slice(1).join("/");

    const expiresIn = expires_in || 3600;
    const { data, error } = await db.storage.from(bucket).createSignedUrl(path, expiresIn);

    if (error || !data?.signedUrl) throw error ?? new Error("Failed to create signed URL");

    // Calculate expiration timestamp
    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            signed_url: data.signedUrl,
            expires_at: expiresAt,
          }),
        },
      ],
    };
  }

  private buildTextResponse(
    data: unknown,
    options: { revealSecretOnce?: boolean } = {}
  ): {
    content: Array<{ type: string; text: string }>;
  } {
    // Use replacer to handle BigInt values (convert to number)
    const replacer = (key: string, value: unknown) => {
      if (typeof value === "bigint") {
        return Number(value);
      }
      return value;
    };
    // Use compact JSON (no indentation) to reduce response size and avoid Cursor file-writing threshold
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            options.revealSecretOnce ? data : withholdSecretFields(data),
            replacer
          ),
        },
      ],
    };
  }

  private async readUnstructuredInput(input: {
    file_content?: string;
    file_path?: string;
    mime_type?: string;
    original_filename?: string;
  }): Promise<{ fileBuffer: Buffer; mimeType: string; filename: string }> {
    if (input.file_path) {
      const fs = await import("node:fs");
      const path = await import("node:path");
      const { isFilesystemLocalToCaller, buildFilePathServerLocalError, buildFileNotFoundError } =
        await import("./services/file_input_diagnostics.js");

      // `file_path` resolves here, on the server. On a remote instance that
      // makes it unusable, and saying "File not found" would blame the caller's
      // disk for a parameter that never referred to it (#2325).
      if (!isFilesystemLocalToCaller()) {
        throw buildFilePathServerLocalError(input.file_path);
      }

      if (!fs.existsSync(input.file_path)) {
        throw buildFileNotFoundError(input.file_path);
      }

      const fileBuffer = fs.readFileSync(input.file_path);
      const ext = path.extname(input.file_path).toLowerCase();
      return {
        fileBuffer,
        mimeType:
          input.mime_type ||
          sniffMimeTypeFromBuffer(fileBuffer) ||
          getMimeTypeFromExtension(ext) ||
          "application/octet-stream",
        filename: input.original_filename || path.basename(input.file_path),
      };
    }

    if (input.file_content && input.mime_type) {
      const { decodeFileContent } = await import("./services/file_input_diagnostics.js");
      return {
        // Rejects non-base64 rather than letting Node discard the invalid
        // characters and store corrupted bytes under a valid content_hash.
        fileBuffer: decodeFileContent(input.file_content),
        mimeType: input.mime_type,
        filename: input.original_filename || "file",
      };
    }

    throw new Error("file_content+mime_type OR file_path required");
  }

  private async parseFile(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z
      .object({
        file_content: z.string().optional(),
        file_path: z.string().optional(),
        mime_type: z.string().optional(),
        original_filename: z.string().optional(),
      })
      .refine((data) => Boolean(data.file_path || (data.file_content && data.mime_type)), {
        message: "Must provide file_path or file_content with mime_type",
      });

    const parsed = schema.parse(args ?? {});
    const { fileBuffer, mimeType, filename } = await this.readUnstructuredInput(parsed);
    const text = await extractTextFromBuffer(fileBuffer, mimeType, filename);
    const firstPageImage = await getPdfFirstPageImageDataUrl(fileBuffer, mimeType, filename);
    const pagePayload = firstPageImage ? [{ page: 1, image_data_url: firstPageImage }] : [];
    const contentForHash = text
      ? Buffer.from(text, "utf-8")
      : firstPageImage
        ? Buffer.from(firstPageImage, "utf-8")
        : Buffer.alloc(0);

    return this.buildTextResponse({
      text: text || undefined,
      pages: pagePayload.length > 0 ? pagePayload : undefined,
      content_hash: createHash("sha256").update(contentForHash).digest("hex"),
      mime_type: mimeType,
      file_size: fileBuffer.byteLength,
      original_filename: filename,
    });
  }

  private buildTimelineWidgetHtml(): string {
    return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Neotoma Timeline</title>
  <style>
    :root {
      color-scheme: light dark;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    }
    body {
      margin: 0;
      padding: 12px;
      background: transparent;
    }
    .panel {
      border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
      border-radius: 10px;
      padding: 12px;
      background: color-mix(in srgb, canvas 92%, transparent);
    }
    h2 {
      margin: 0 0 8px 0;
      font-size: 14px;
      font-weight: 600;
    }
    .meta {
      margin: 0 0 10px 0;
      font-size: 12px;
      opacity: 0.75;
    }
    pre {
      margin: 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      font-size: 12px;
      line-height: 1.45;
      padding: 10px;
      border-radius: 8px;
      background: color-mix(in srgb, currentColor 8%, transparent);
    }
  </style>
</head>
<body>
  <div class="panel">
    <h2>Neotoma Timeline</h2>
    <p class="meta" id="summary">Waiting for timeline results...</p>
    <pre id="payload">{}</pre>
  </div>
  <script>
    const summaryEl = document.getElementById("summary");
    const payloadEl = document.getElementById("payload");

    function renderPayload(payload) {
      const safePayload = payload ?? {};
      const events = Array.isArray(safePayload.events) ? safePayload.events : [];
      const total = typeof safePayload.total === "number" ? safePayload.total : events.length;
      summaryEl.textContent = total + " event" + (total === 1 ? "" : "s");
      payloadEl.textContent = JSON.stringify(safePayload, null, 2);
    }

    window.addEventListener("message", (event) => {
      const message = event.data;
      if (!message || typeof message !== "object") return;

      if (message.method === "ui/initialize") {
        const initial = message.params?.toolResult ?? message.params?.initialToolResult;
        if (initial) renderPayload(initial);
        return;
      }

      if (message.method === "ui/notifications/tool-result") {
        renderPayload(message.params?.result);
      }
    });
  </script>
</body>
</html>`;
  }

  private buildTurnSummaryWidgetHtml(): string {
    return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Neotoma Turn Summary</title>
  <style>
    :root {
      color-scheme: light dark;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    }
    body {
      margin: 0;
      padding: 10px;
      background: transparent;
    }
    .card {
      border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
      border-radius: 10px;
      padding: 10px 12px;
      background: color-mix(in srgb, canvas 92%, transparent);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .status {
      font-size: 13px;
      font-weight: 500;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .status .label {
      opacity: 0.7;
      font-weight: 400;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: color-mix(in srgb, currentColor 12%, transparent);
    }
    .badge.issues {
      background: color-mix(in srgb, #d97706 30%, transparent);
      color: color-mix(in srgb, #d97706 80%, canvastext);
    }
    .consent {
      font-size: 12px;
      padding: 8px 10px;
      border-radius: 8px;
      background: color-mix(in srgb, #d97706 14%, transparent);
      border: 1px solid color-mix(in srgb, #d97706 30%, transparent);
      line-height: 1.4;
    }
    .consent a {
      display: inline-block;
      margin-top: 4px;
      font-weight: 500;
      color: inherit;
      text-decoration: underline;
    }
    .empty {
      font-size: 12px;
      opacity: 0.65;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="status" id="status">
      <span class="empty" id="empty">Waiting for turn summary...</span>
    </div>
    <div id="consent"></div>
  </div>
  <script>
    const statusEl = document.getElementById("status");
    const consentEl = document.getElementById("consent");

    function escapeText(value) {
      return String(value ?? "").replace(/[&<>"']/g, function (ch) {
        switch (ch) {
          case "&": return "&amp;";
          case "<": return "&lt;";
          case ">": return "&gt;";
          case '"': return "&quot;";
          default: return "&#39;";
        }
      });
    }

    function renderPayload(payload) {
      const safe = payload && typeof payload === "object" ? payload : {};
      const turnNumber = typeof safe.turn_number === "number" ? safe.turn_number : null;
      const totalMessages = typeof safe.conversation_message_count === "number"
        ? safe.conversation_message_count
        : null;
      const storedCount = Array.isArray(safe.stored) ? safe.stored.length : 0;
      const retrievedCount = Array.isArray(safe.retrieved) ? safe.retrieved.length : 0;
      const issuesCount = Array.isArray(safe.issues) ? safe.issues.length : 0;
      const statusLine = typeof safe.status_line === "string" ? safe.status_line : null;

      if (turnNumber === null && !statusLine) {
        statusEl.innerHTML = '<span class="empty">Waiting for turn summary...</span>';
        consentEl.innerHTML = "";
        return;
      }

      const parts = [];
      if (turnNumber !== null && totalMessages !== null) {
        parts.push('<span><span class="label">msg</span> ' + escapeText(turnNumber) + '/' + escapeText(totalMessages) + '</span>');
      }
      parts.push('<span class="badge"><span class="label">stored</span> ' + escapeText(storedCount) + '</span>');
      parts.push('<span class="badge"><span class="label">retrieved</span> ' + escapeText(retrievedCount) + '</span>');
      if (issuesCount > 0) {
        parts.push('<span class="badge issues"><span class="label">issues</span> ' + escapeText(issuesCount) + '</span>');
      }
      statusEl.innerHTML = parts.join("");

      if (issuesCount > 0) {
        const noun = issuesCount === 1 ? "issue" : "issues";
        consentEl.innerHTML =
          '<div class="consent">' +
          escapeText(issuesCount) + ' ' + noun + ' flagged this turn. Review in Neotoma Inspector.' +
          '<br><a href="neotoma://issues" rel="noopener">View issues</a>' +
          '</div>';
      } else {
        consentEl.innerHTML = "";
      }
    }

    window.addEventListener("message", (event) => {
      const message = event.data;
      if (!message || typeof message !== "object") return;

      if (message.method === "ui/initialize") {
        const initial = message.params?.toolResult ?? message.params?.initialToolResult;
        if (initial) renderPayload(initial);
        return;
      }

      if (message.method === "ui/notifications/tool-result") {
        renderPayload(message.params?.result);
      }
    });
  </script>
</body>
</html>`;
  }

  private async retrieveEntitySnapshot(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const { getEntityWithProvenance } = await import("./services/entity_queries.js");
    const { renderEntityCompactText } = await import("./services/canonical_markdown.js");
    const { schemaRegistry } = await import("./services/schema_registry.js");

    const parsed = EntitySnapshotRequestSchema.parse(args ?? {});
    // Scope reads to the authenticated user so a cross-user entity_id cannot be
    // fetched by id alone. The HTTP callers of getEntityWithProvenance precheck
    // ownership; this MCP path historically did not.
    const userId = this.getAuthenticatedUserId();
    // Opt-in agent-grant retrieve scope (no-op when off); same helper as REST.
    await enforceRetrieveForEntityIds([parsed.entity_id], userId);
    // A read as of an earlier time shows what was visible then, so it is not refused for being
    // hidden now; the root must still exist and be owned.
    if (
      !(await isVisibleEntityForRead(parsed.entity_id, userId, {
        asOf: parsed.at !== undefined || parsed.at_ingested !== undefined,
      }))
    )
      throw new McpError(ErrorCode.InvalidParams, `Entity not found: ${parsed.entity_id}`);
    if (parsed.include_cleared_fields && parsed.format !== "json") {
      throw new McpError(
        ErrorCode.InvalidParams,
        "include_cleared_fields requires explicit format=json"
      );
    }
    const responseFormat = parsed.format ?? "markdown";

    const renderEntitySnapshotResponse = async (payload: {
      entity_id: string;
      entity_type: string;
      schema_version: string;
      snapshot: Record<string, unknown>;
      raw_fragments?: unknown;
      provenance: Record<string, string>;
      cleared_fields_included?: true;
      computed_at: string | null | undefined;
      observation_count: number;
      last_observation_at: string | null | undefined;
    }): Promise<{ content: Array<{ type: string; text: string }> }> => {
      // Resolve schema-level agent_instructions once for both formats.
      let schemaInstructions: string | null = null;
      let schemaFieldOrder: string[] | undefined;
      try {
        const schema = await schemaRegistry.loadActiveSchema(
          payload.entity_type,
          this.authenticatedUserId ?? undefined
        );
        if (schema?.schema_definition?.fields) {
          schemaFieldOrder = Object.keys(schema.schema_definition.fields);
        }
        if (typeof schema?.schema_definition?.agent_instructions === "string") {
          schemaInstructions = schema.schema_definition.agent_instructions;
        }
      } catch {
        // Fall through with no instructions and alphabetical ordering if schema load fails.
      }

      // Per-entity agent_instructions stored as a snapshot field.
      const entityInstructions =
        typeof payload.snapshot.agent_instructions === "string"
          ? payload.snapshot.agent_instructions
          : null;

      // #2242: caller-claimed data origins of the observations this snapshot's
      // field provenance cites. Omitted entirely when none carry one.
      const { collectSnapshotDataOrigins } = await import("./services/provenance_data_origin.js");
      const dataOrigins = await collectSnapshotDataOrigins(payload.provenance, userId);
      const hasDataOrigins = Object.keys(dataOrigins).length > 0;

      if (responseFormat === "json") {
        return this.buildTextResponse({
          ...payload,
          ...(hasDataOrigins ? { data_origins: dataOrigins } : {}),
          ...(schemaInstructions !== null ? { schema_instructions: schemaInstructions } : {}),
          ...(entityInstructions !== null ? { entity_instructions: entityInstructions } : {}),
        });
      }
      const text = renderEntityCompactText(
        {
          entity_id: payload.entity_id,
          entity_type: payload.entity_type,
          schema_version: payload.schema_version,
          // Names and fields are checked against every stored version, as in the JSON form.
          snapshot: await withholdStoredSnapshot(payload.entity_id, payload.snapshot),
          computed_at: payload.computed_at ?? null,
          observation_count: payload.observation_count,
          last_observation_at: payload.last_observation_at ?? null,
          provenance: payload.provenance,
          ...(hasDataOrigins ? { data_origins: dataOrigins } : {}),
        },
        schemaFieldOrder,
        { includeProvenance: true }
      );
      // Append agent instructions sections so agents see them in markdown format too.
      const instructionParts: string[] = [];
      if (schemaInstructions) {
        instructionParts.push(`## Schema Instructions\n\n${schemaInstructions}`);
      }
      if (entityInstructions) {
        instructionParts.push(`## Entity Instructions\n\n${entityInstructions}`);
      }
      const fullText =
        instructionParts.length > 0 ? `${text}\n\n${instructionParts.join("\n\n")}` : text;
      return { content: [{ type: "text", text: fullText }] };
    };

    // Get entity first to check if it exists and handle merged entity redirection
    // Historical reads resolve ownership/redirects without applying CURRENT hiding.
    // The shared temporal selector alone decides the requested past visibility.
    const entity = await getEntityWithProvenance(
      parsed.entity_id,
      Boolean(parsed.at || parsed.at_ingested),
      userId,
      { includeClearedFields: !parsed.at && !parsed.at_ingested && parsed.include_cleared_fields }
    );

    if (!entity) {
      throw new McpError(ErrorCode.InvalidParams, `Entity not found: ${parsed.entity_id}`);
    }

    // If 'at' (observation-time) or 'at_ingested' (ingestion-time) cutoff is provided,
    // compute a point-in-time snapshot via the shared helper so this path and
    // the offline/HTTP path (actions.ts) stay in sync.
    //
    // - `at`          filters on `observed_at` (assertion time, stamped by the server on
    //                 public store/correct): "what had been asserted by T"
    // - `at_ingested` filters on `created_at`  (row-insertion time)
    //
    // When both are supplied, both bounds are applied (AND): an observation must
    // satisfy observed_at ≤ at AND created_at ≤ at_ingested. This is the most
    // conservative "knowledge-as-of" view and prevents look-ahead leaks from
    // backfilled/late-arriving observations.
    if (parsed.at || parsed.at_ingested) {
      try {
        const historicalResult = await computeEntitySnapshotAtTime(
          entity.entity_id,
          userId,
          parsed.at,
          parsed.at_ingested,
          { includeClearedFields: parsed.include_cleared_fields }
        );

        if (!historicalResult) {
          // Entity disappeared between the existence check and the cutoff query —
          // treat the same as "not found" at this point in time.
          throw new McpError(ErrorCode.InvalidParams, `Entity not found: ${parsed.entity_id}`);
        }

        // Fetch current raw_fragments for the historical response; they are not
        // time-sensitive (fragment content doesn't change) so we reuse the current
        // value just as the previous inlined implementation did.
        const { getEntityWithProvenance } = await import("./services/entity_queries.js");
        const currentEntity = await getEntityWithProvenance(entity.entity_id, false, userId);

        return renderEntitySnapshotResponse({
          ...historicalResult,
          raw_fragments: currentEntity?.raw_fragments,
        });
      } catch (error) {
        if (error instanceof McpError) {
          throw error;
        }
        throw new McpError(
          ErrorCode.InternalError,
          `Failed to compute historical snapshot: ${error instanceof Error ? error.message : "Unknown error"}`
        );
      }
    }

    // Return current snapshot (from stored entity_snapshots table)
    return renderEntitySnapshotResponse({
      ...(entity.cleared_fields_included ? { cleared_fields_included: true as const } : {}),
      entity_id: entity.entity_id,
      entity_type: entity.entity_type,
      schema_version: (entity as { schema_version?: string }).schema_version ?? entity.entity_type,
      snapshot:
        ((entity as { snapshot?: Record<string, unknown> }).snapshot as
          | Record<string, unknown>
          | undefined) ?? {},
      raw_fragments: (entity as { raw_fragments?: unknown }).raw_fragments,
      provenance:
        ((entity as { provenance?: Record<string, string> }).provenance as
          | Record<string, string>
          | undefined) ?? {},
      computed_at: (entity as { computed_at?: string | null }).computed_at ?? null,
      observation_count: (entity as { observation_count?: number }).observation_count ?? 0,
      last_observation_at:
        (entity as { last_observation_at?: string | null }).last_observation_at ?? null,
    });
  }

  private async listObservations(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = ListObservationsRequestSchema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId(undefined);
    await enforceRetrieveForEntityIds([parsed.entity_id], userId);
    if (!(await isVisibleEntityForRead(parsed.entity_id, userId)))
      throw new McpError(ErrorCode.InvalidParams, `Entity not found: ${parsed.entity_id}`);

    let obsQuery = db
      .from("observations")
      .select("*", { count: "exact" })
      .eq("entity_id", parsed.entity_id)
      .eq("user_id", userId);

    if (parsed.updated_since) {
      obsQuery = obsQuery.gte("observed_at", parsed.updated_since);
    }
    if (parsed.created_since) {
      obsQuery = obsQuery.gte("observed_at", parsed.created_since);
    }

    const {
      data: observations,
      error,
      count,
    } = await obsQuery
      .order("observed_at", { ascending: false })
      .range(parsed.offset, parsed.offset + parsed.limit - 1);

    if (isReadUnavailable(error)) throw error;
    if (error) {
      throw new McpError(ErrorCode.InternalError, `Failed to list observations: ${error.message}`);
    }

    return this.buildTextResponse({
      observations: observations || [],
      total: count || 0,
      limit: parsed.limit,
      offset: parsed.offset,
    });
  }

  private async retrieveFieldProvenance(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = FieldProvenanceRequestSchema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId(undefined);
    await enforceRetrieveForEntityIds([parsed.entity_id], userId);
    try {
      return this.buildTextResponse(
        await getFieldProvenance(parsed.entity_id, parsed.field, userId)
      );
    } catch (error) {
      if (error instanceof FieldProvenanceError) {
        throw new McpError(
          error.statusCode === 404 ? ErrorCode.InvalidParams : ErrorCode.InternalError,
          error.message,
          error.toErrorEnvelope()
        );
      }
      throw error;
    }
  }

  private async createRelationship(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = CreateRelationshipRequestSchema.parse(args ?? {});

    // Use authenticated user_id
    const userId = this.getAuthenticatedUserId();

    try {
      const { relationshipsService } = await import("./services/relationships.js");
      const snapshot = await relationshipsService.createRelationship({
        relationship_type: parsed.relationship_type,
        source_entity_id: parsed.source_entity_id,
        target_entity_id: parsed.target_entity_id,
        // The service owns the canonical relationship-source lifecycle: it
        // validates the edge before any source write, derives a deterministic
        // source identity from the relationship input, and reuses it on replay.
        // An explicit caller-provided source remains authoritative.
        source_id: parsed.source_id || null,
        metadata: parsed.metadata || {},
        user_id: userId,
      });

      // Add id field for backward compatibility (using relationship_key as id)
      // Add created_at field per MCP_SPEC.md 3.15 (use last_observation_at as created_at)
      return this.buildTextResponse({
        ...snapshot,
        id: snapshot.relationship_key,
        created_at: snapshot.last_observation_at,
      });
    } catch (error) {
      if (error instanceof UnregisteredRelationshipTypeError) {
        throw new McpError(ErrorCode.InvalidParams, error.message, {
          code: error.code,
          relationship_type: error.relationshipType,
          hint: error.hint,
        });
      }
      if (error instanceof OwnedEntityNotFoundError) {
        throw new McpError(ErrorCode.InvalidParams, error.message, {
          code: error.code,
          entity_id: error.entityId,
          hint:
            "Both endpoints must be entities you own. Store the entity first, or in the " +
            "same store call referenced by index, then link it.",
        });
      }
      // Check for specific error types
      if (error instanceof McpError) {
        throw error;
      }
      // A relationship capability refusal propagates as itself, exactly as the
      // MCP `store` capability gate's does — never re-labelled a server fault.
      if (error instanceof AgentCapabilityError) {
        throw error;
      }
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to create relationship: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async createRelationships(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = CreateRelationshipsRequestSchema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId(parsed.user_id);
    const { relationshipsService } = await import("./services/relationships.js");

    const created: Array<Record<string, unknown>> = [];
    const errors: Array<Record<string, unknown>> = [];
    for (const [index, relationship] of parsed.relationships.entries()) {
      try {
        const snapshot = await relationshipsService.createRelationship({
          relationship_type: relationship.relationship_type,
          source_entity_id: relationship.source_entity_id,
          target_entity_id: relationship.target_entity_id,
          source_id: relationship.source_id || parsed.source_id || null,
          metadata: relationship.metadata || {},
          user_id: userId,
        });
        created.push({
          index,
          ...snapshot,
          id: snapshot.relationship_key,
          created_at: snapshot.last_observation_at,
        });
      } catch (error) {
        const item: Record<string, unknown> = {
          index,
          relationship,
          error: error instanceof Error ? error.message : String(error),
        };
        // Keep MCP batch behavior aligned with REST: partial success remains
        // representable, while capability refusals preserve the structured
        // grant-repair fields instead of collapsing to a message string.
        if (error instanceof AgentCapabilityError) {
          Object.assign(item, error.toErrorEnvelope());
        }
        errors.push(item);
      }
    }

    return this.buildTextResponse({
      success: errors.length === 0,
      requested: parsed.relationships.length,
      created_count: created.length,
      error_count: errors.length,
      relationships: created,
      errors,
    });
  }

  private async listRelationships(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = ListRelationshipsRequestSchema.parse(args ?? {});

    // Tenant isolation: scope all queries to the authenticated user.
    // See docs/security/advisories/2026-05-21-relationship-endpoint-
    // tenant-isolation.md for context.
    const userId = this.getAuthenticatedUserId(parsed.user_id);
    if (
      parsed.entity_id &&
      !(await isVisibleEntityForRead(parsed.entity_id, userId, {
        asOf: hasAsOfCutoff({ at: parsed.at, at_ingested: parsed.at_ingested }),
      }))
    )
      throw new McpError(ErrorCode.InvalidParams, `Entity not found: ${parsed.entity_id}`);

    const normalizedDirection =
      parsed.direction === "incoming" || parsed.direction === "inbound"
        ? "inbound"
        : parsed.direction === "outgoing" || parsed.direction === "outbound"
          ? "outbound"
          : "both";

    // Tag each row with the direction it was matched on, relative to the
    // entity the caller asked about. For the source_entity_id /
    // target_entity_id filters the anchor is that filter's entity, so an
    // edge matched by source_entity_id is "outbound" from it. When both are
    // supplied (the delete-discovery path named in the tool description) the
    // source is the anchor.
    const anchorEntityId =
      parsed.source_entity_id ?? parsed.target_entity_id ?? parsed.entity_id ?? null;
    const directionFor = (row: {
      source_entity_id?: string;
      target_entity_id?: string;
    }): string => {
      if (anchorEntityId && row.source_entity_id === anchorEntityId) return "outbound";
      if (anchorEntityId && row.target_entity_id === anchorEntityId) return "inbound";
      return "both";
    };

    const decorate = (
      row: {
        relationship_key: string;
        snapshot?: unknown;
        last_observation_at?: string;
        source_entity_id?: string;
        target_entity_id?: string;
      },
      direction?: string
    ) => ({
      ...row,
      id: row.relationship_key, // Add id field for backward compatibility
      direction: direction ?? directionFor(row),
      // Include snapshot metadata as top-level for backward compatibility
      metadata: row.snapshot,
      // Add created_at field per MCP_SPEC.md 3.16 (use last_observation_at as created_at)
      created_at: row.last_observation_at,
    });

    const relationships: any[] = [];

    // Query relationship_snapshots instead of relationships table.
    //
    // `source_entity_id` / `target_entity_id` / bare `relationship_type` are
    // declared on ListRelationshipsRequestSchema (whose .refine accepts any
    // one of them alone) and implemented by the HTTP /list_relationships
    // handler, but this MCP handler previously filtered ONLY on
    // `parsed.entity_id`. A call passing just source_entity_id therefore ran
    // `.eq("source_entity_id", undefined)` and returned a confident zero for
    // edges that demonstrably exist. Mirror the HTTP branch order here so
    // both surfaces answer the same question the same way (issue #2205).
    const useDirectionalEntityIdPath =
      !parsed.source_entity_id && !parsed.target_entity_id && Boolean(parsed.entity_id);

    // Record-wide as-of read (#2700): same `at` / `at_ingested` write-clock
    // cutoffs as retrieve_entity_snapshot. Replays relationship observations
    // instead of reading the materialized (current) snapshot rows.
    const asOf = { at: parsed.at, at_ingested: parsed.at_ingested };
    const asOfActive = hasAsOfCutoff(asOf);

    // Opt-in agent-grant retrieve scope: only edges with both endpoints of an
    // allowed type, applied before `total` and paging.
    const retrieveScope = narrowingScopeForList();
    const relationshipColumns = ["source_entity_id", "target_entity_id"];

    if (asOfActive) {
      const replayed = await listRelationshipsAsOf(
        {
          userId,
          entityId: parsed.entity_id,
          sourceEntityId: parsed.source_entity_id,
          targetEntityId: parsed.target_entity_id,
          direction: normalizedDirection,
          relationshipType: parsed.relationship_type,
          includeDeleted: parsed.include_deleted,
        },
        asOf
      );
      const rows = await filterRelationshipRowsToScope(replayed, retrieveScope, userId);
      if (useDirectionalEntityIdPath) {
        // Tag each row with the side it was matched on, as the live path does
        // (a self-edge matches both sides under direction "both").
        for (const r of rows) {
          if (
            r.source_entity_id === parsed.entity_id &&
            (normalizedDirection === "outbound" || normalizedDirection === "both")
          ) {
            relationships.push(decorate(r, "outbound"));
          }
          if (
            r.target_entity_id === parsed.entity_id &&
            (normalizedDirection === "inbound" || normalizedDirection === "both")
          ) {
            relationships.push(decorate(r, "inbound"));
          }
        }
      } else {
        relationships.push(...rows.map((r) => decorate(r)));
      }
    } else if (!useDirectionalEntityIdPath) {
      let query = db.from("relationship_snapshots").select("*").eq("user_id", userId);

      // Exclude soft-deleted edges at the DB via the materialized `is_live`
      // column (#1570). Audit reads pass include_deleted=true to skip this.
      if (!parsed.include_deleted) {
        query = query.eq("is_live", 1);
      }

      if (parsed.source_entity_id) {
        query = query.eq("source_entity_id", parsed.source_entity_id);
      }
      if (parsed.target_entity_id) {
        query = query.eq("target_entity_id", parsed.target_entity_id);
      }
      if (parsed.relationship_type) {
        query = query.eq("relationship_type", parsed.relationship_type);
      }

      const { data, error } = await narrowQueryToScope(
        query,
        retrieveScope,
        relationshipColumns,
        userId
      );
      if (isReadUnavailable(error)) throw error;
      if (!error && data) {
        relationships.push(...data.map((r: any) => decorate(r)));
      }
    } else {
      if (normalizedDirection === "outbound" || normalizedDirection === "both") {
        let outboundQuery = db
          .from("relationship_snapshots")
          .select("*")
          .eq("source_entity_id", parsed.entity_id)
          .eq("user_id", userId);

        // Exclude soft-deleted edges at the DB via the materialized `is_live`
        // column (#1570), so dead edges are never loaded into memory. Audit
        // reads pass include_deleted=true to skip this filter.
        if (!parsed.include_deleted) {
          outboundQuery = outboundQuery.eq("is_live", 1);
        }

        if (parsed.relationship_type) {
          outboundQuery = outboundQuery.eq("relationship_type", parsed.relationship_type);
        }

        const { data: outbound, error: outboundError } = await narrowQueryToScope(
          outboundQuery,
          retrieveScope,
          relationshipColumns,
          userId
        );

        if (isReadUnavailable(outboundError)) throw outboundError;

        if (!outboundError && outbound) {
          relationships.push(...outbound.map((r: any) => decorate(r, "outbound")));
        }
      }

      if (normalizedDirection === "inbound" || normalizedDirection === "both") {
        let inboundQuery = db
          .from("relationship_snapshots")
          .select("*")
          .eq("target_entity_id", parsed.entity_id)
          .eq("user_id", userId);

        // Exclude soft-deleted edges at the DB via `is_live` (#1570).
        if (!parsed.include_deleted) {
          inboundQuery = inboundQuery.eq("is_live", 1);
        }

        if (parsed.relationship_type) {
          inboundQuery = inboundQuery.eq("relationship_type", parsed.relationship_type);
        }

        const { data: inbound, error: inboundError } = await narrowQueryToScope(
          inboundQuery,
          retrieveScope,
          relationshipColumns,
          userId
        );

        if (isReadUnavailable(inboundError)) throw inboundError;

        if (!inboundError && inbound) {
          relationships.push(...inbound.map((r: any) => decorate(r, "inbound")));
        }
      }
    }

    // Sort by last_observation_at DESC, tiebroken by relationship_key ASC
    // (#1571). last_observation_at is mutable and ties for rows upserted in the
    // same millisecond (batch ingestion); without a stable tiebreaker, tied
    // rows can move between pages across successive calls, so pagination over
    // this order can drop or duplicate rows. relationship_key is the snapshot
    // primary key — a stable, unique tiebreaker that fully determines order.
    // This matches the HTTP /list_relationships ordering (actions.ts) and the
    // determinism invariant (docs/architecture/determinism.md). See issue #368.
    relationships.sort((a, b) => {
      const aTime = new Date(a.last_observation_at || a.computed_at || 0).getTime();
      const bTime = new Date(b.last_observation_at || b.computed_at || 0).getTime();
      if (bTime !== aTime) return bTime - aTime;
      const aKey = String(a.relationship_key ?? "");
      const bKey = String(b.relationship_key ?? "");
      return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
    });

    // Soft-deleted edges were already excluded at the DB via the `is_live`
    // predicate on each query (#1570), so `relationships` holds only live
    // edges on the default path (all edges when include_deleted). `total`
    // therefore reflects the correct post-filter count.
    const paginated = relationships.slice(parsed.offset, parsed.offset + parsed.limit);

    return this.buildTextResponse({
      relationships: paginated,
      total: relationships.length,
      limit: parsed.limit,
      offset: parsed.offset,
      ...(asOfActive ? { as_of: asOfEcho(asOf) } : {}),
      ...(retrieveScope ? { narrowed_by_capability: true } : {}),
    });
  }

  /**
   * "Who do we have connected at company X" — read-only leads-graph lookup.
   * Resolves `company_name` to the canonical `company` entity (exact then
   * fuzzy, via `queryContactsAtCompany` / company_resolution.ts) and returns
   * every contact linked to it via a live `works_at` edge. Never creates a
   * company entity. `owner_user_id` scopes the search to a specific
   * partner's network; defaults to the authenticated user's own graph.
   */
  private async queryContactsAtCompanyTool(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = QueryContactsAtCompanyRequestSchema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId(parsed.owner_user_id);

    try {
      const { queryContactsAtCompany } = await import("./services/company_query.js");
      const result = await queryContactsAtCompany({
        companyName: parsed.company_name,
        userId,
      });

      const totalContacts = result.contacts.length;
      const paginatedContacts = result.contacts.slice(0, parsed.limit);

      return this.buildTextResponse({
        queried_name: result.queried_name,
        company: result.company,
        contacts: paginatedContacts,
        total_contacts: totalContacts,
        limit: parsed.limit,
      });
    } catch (error: any) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to query contacts at company: ${error.message}`
      );
    }
  }

  private async getRelationshipSnapshot(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = RelationshipSnapshotRequestSchema.parse(args ?? {});

    const userId = this.getAuthenticatedUserId();

    // Get relationship snapshot
    const relationshipKey = `${parsed.relationship_type}:${parsed.source_entity_id}:${parsed.target_entity_id}`;
    const { data: snapshot, error } = await db
      .from("relationship_snapshots")
      .select("*")
      .eq("relationship_key", relationshipKey)
      .eq("user_id", userId)
      .maybeSingle();

    if (isReadUnavailable(error)) throw error;
    if (error) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to retrieve relationship snapshot: ${error.message}`
      );
    }

    if (!snapshot) {
      throw new McpError(ErrorCode.InvalidParams, `Relationship not found: ${relationshipKey}`);
    }

    // Also get the observations for this relationship to show provenance
    const { data: observations, error: observationsError } = await db
      .from("relationship_observations")
      .select("id, source_id, observed_at, specificity_score, source_priority, metadata")
      .eq("relationship_key", relationshipKey)
      .eq("user_id", userId)
      .order("observed_at", { ascending: false });
    if (isReadUnavailable(observationsError)) throw observationsError;

    return this.buildTextResponse({
      snapshot,
      observations: observations || [],
    });
  }

  private async retrieveEntities(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    if (exactIdentityRequested(args)) {
      const userId = this.getAuthenticatedUserId();
      const exact_identity = await readExactIdentity(args, userId);
      if (!exact_identity)
        throw new McpError(ErrorCode.InvalidParams, EXACT_IDENTITY_REQUEST_MESSAGE);
      return this.buildTextResponse({ exact_identity });
    }
    const parsed = RetrieveEntitiesRequestSchema.parse(args ?? {});
    const rawArgs =
      args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};
    const hasSearchIntent = "search" in rawArgs || "search_query" in rawArgs || "query" in rawArgs;
    if (hasSearchIntent && typeof parsed.search === "string" && parsed.search.trim().length === 0) {
      throw new McpError(
        ErrorCode.InvalidParams,
        "search must be a non-empty string when search parameters are provided"
      );
    }

    // Use authenticated user_id, validate if provided
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    const {
      entities,
      total,
      excluded_merged,
      applied_search_strategies,
      search_mode,
      next_cursor,
      read_contract,
      narrowed_by_capability,
    } = await queryEntitiesWithCount({
      readRequest: {
        raw: rawArgs,
        surface: "mcp",
        consumed: [...Object.keys(parsed), "query", "search_query"],
      },
      userId,
      entityType: parsed.entity_type,
      entityTypes: parsed.entity_types,
      includeMerged: parsed.include_merged,
      includeSnapshots: parsed.include_snapshots,
      includeTotal: parsed.include_total,
      sortBy: parsed.sort_by,
      sortOrder: parsed.sort_order,
      published: parsed.published,
      publishedAfter: parsed.published_after,
      publishedBefore: parsed.published_before,
      search: parsed.search,
      similarityThreshold: parsed.similarity_threshold,
      limit: parsed.limit,
      offset: parsed.offset,
      cursor: parsed.cursor,
      updatedSince: parsed.updated_since,
      createdSince: parsed.created_since,
      identityBasis: parsed.identity_basis,
      snapshotFilters: parsed.snapshot_filters,
      excludeBookkeeping: parsed.exclude_bookkeeping,
    });

    // collapse_by=canonical_key: group entities sharing a canonical_key snapshot
    // field into one synthesized result per key (#1604). Entities without a
    // canonical_key are returned as-is alongside the collapsed groups.
    if (parsed.collapse_by === "canonical_key") {
      const groups = new Map<string, typeof entities>();
      const noKey: typeof entities = [];

      for (const entity of entities) {
        const snap = entity.snapshot as Record<string, unknown> | null | undefined;
        const ck = snap && typeof snap.canonical_key === "string" ? snap.canonical_key : undefined;
        if (ck) {
          const group = groups.get(ck);
          if (group) {
            group.push(entity);
          } else {
            groups.set(ck, [entity]);
          }
        } else {
          noKey.push(entity);
        }
      }

      const collapsed = [...groups.entries()].map(([canonical_key, group]) => {
        const sightings = group.map((e) => {
          const snap = e.snapshot as Record<string, unknown> | null | undefined;
          return {
            source_id:
              snap && typeof snap.sighting_source_id === "string"
                ? snap.sighting_source_id
                : undefined,
            entity_id: e.entity_id,
            seen_at: e.last_observation_at ?? e.created_at,
          };
        });

        const significances = group.map((e) => {
          const snap = e.snapshot as Record<string, unknown> | null | undefined;
          const sig = snap && typeof snap.significance === "number" ? snap.significance : 1.0;
          return sig;
        });
        const maxSignificance = Math.max(...significances);

        // Use the first entity as the base and augment with sighting metadata
        const base = group[0];
        return {
          ...base,
          canonical_key,
          sightings,
          max_significance: maxSignificance,
          sighting_count: group.length,
        };
      });

      return this.buildTextResponse({
        entities: [...collapsed, ...noKey],
        ...(total === undefined ? {} : { total }),
        read_contract: collapsedEntityReadContract(read_contract, collapsed.length + noKey.length),
        excluded_merged,
        collapsed_by: "canonical_key",
        collapse_groups: collapsed.length,
        ...(applied_search_strategies ? { applied_search_strategies } : {}),
        search_mode,
        ...(next_cursor ? { next_cursor } : {}),
        ...(narrowed_by_capability ? { narrowed_by_capability } : {}),
      });
    }

    return this.buildTextResponse({
      entities,
      ...(total === undefined ? {} : { total }),
      excluded_merged,
      read_contract,
      ...(applied_search_strategies ? { applied_search_strategies } : {}),
      search_mode,
      ...(next_cursor ? { next_cursor } : {}),
      ...(narrowed_by_capability ? { narrowed_by_capability } : {}),
    });
  }

  private async listTimelineEvents(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = TimelineEventsRequestSchema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId();

    // Opt-in agent-grant retrieve scope: only events whose entity has an
    // allowed type, applied to the rows and the count alike.
    const retrieveScope = narrowingScopeForList();

    let query = narrowQueryToScope(
      db.from("timeline_events").select("*").eq("user_id", userId),
      retrieveScope,
      ["entity_id"],
      userId
    );

    if (parsed.event_type) {
      query = query.eq("event_type", parsed.event_type);
    }

    if (parsed.after_date) {
      query = query.gte("event_timestamp", parsed.after_date);
    }

    if (parsed.before_date) {
      query = query.lte("event_timestamp", parsed.before_date);
    }

    if (parsed.source_id) {
      query = query.eq("source_id", parsed.source_id);
    }

    // Get total count
    let countQuery = narrowQueryToScope(
      db
        .from("timeline_events")
        .select("*", {
          count: "exact",
          head: true,
        })
        .eq("user_id", userId),
      retrieveScope,
      ["entity_id"],
      userId
    );

    if (parsed.event_type) {
      countQuery = countQuery.eq("event_type", parsed.event_type);
    }

    if (parsed.after_date) {
      countQuery = countQuery.gte("event_timestamp", parsed.after_date);
    }

    if (parsed.before_date) {
      countQuery = countQuery.lte("event_timestamp", parsed.before_date);
    }

    if (parsed.source_id) {
      countQuery = countQuery.eq("source_id", parsed.source_id);
    }

    const { count, error: countError } = await countQuery;

    if (countError) {
      // When filtering by a specific event_type that yields no matching rows or
      // a query-level error (e.g. the type string is not indexed / not present),
      // return an empty result with an informational note rather than a hard error.
      if (parsed.event_type) {
        return this.buildTextResponse({
          events: [],
          total: 0,
          message: `No timeline events found for event_type: "${parsed.event_type}". The type may not exist or have no events yet.`,
        });
      }
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to count timeline events: ${countError.message}`
      );
    }

    const orderColumn = parsed.order_by === "created_at" ? "created_at" : "event_timestamp";

    // Get events with pagination
    const { data: events, error } = await query
      .order(orderColumn, { ascending: false })
      .range(parsed.offset, parsed.offset + parsed.limit - 1);

    if (error) {
      // Same graceful fallback: unknown event_type filter → empty result with hint.
      if (parsed.event_type) {
        return this.buildTextResponse({
          events: [],
          total: 0,
          message: `No timeline events found for event_type: "${parsed.event_type}". The type may not exist or have no events yet.`,
        });
      }
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to list timeline events: ${error.message}`
      );
    }

    // When the caller filtered by event_type and received zero rows, include an
    // informational message so agents know the type simply has no events yet.
    const total = count ?? 0;
    const eventList = events || [];
    const result: Record<string, unknown> = { events: eventList, total };
    if (retrieveScope) result.narrowed_by_capability = true;
    if (parsed.event_type && eventList.length === 0) {
      result.message = `No timeline events found for event_type: "${parsed.event_type}". The type may not exist or have no events yet.`;
    }

    return this.buildTextResponse(result);
  }

  private async retrieveEntityByIdentifier(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = RetrieveEntityByIdentifierSchema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId(undefined);
    const { entities, total, match_mode, hint } = await timeMcpIdentifierLookup(
      getRequestContext()?.mcpLookupTiming,
      parsed,
      () =>
        retrieveEntityByIdentifierWithFallback({
          identifier: parsed.identifier,
          entityType: parsed.entity_type,
          userId,
          limit: parsed.limit ?? 100,
          by: parsed.by,
          includeObservations: parsed.include_observations,
          observationsLimit: parsed.observations_limit,
        })
    );

    const response: Record<string, unknown> = { entities, total, match_mode };
    // Only surface `hint` when the handler populated it (id-shaped identifier
    // that resolved to nothing); omit it from every other result (#1597).
    if (hint) {
      response.hint = hint;
    }
    return this.buildTextResponse(response);
  }

  private async identifyEntityBySignals(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = IdentifyEntityBySignalsSchema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId(parsed.user_id);
    const result = await identifyEntityBySignals({
      signals: parsed.signals as Record<string, string | undefined>,
      entity_type: parsed.entity_type,
      entity_types: parsed.entity_types,
      max_candidates: parsed.max_candidates,
      include_observations: parsed.include_observations,
      userId,
    });
    return this.buildTextResponse(result);
  }

  private async retrieveRelatedEntities(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = RetrieveRelatedEntitiesSchema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId(undefined);
    await enforceRetrieveForEntityIds([parsed.entity_id], userId);

    // Record-wide as-of read (#2700): edges, endpoint existence and entity
    // snapshots are all answered as recorded by the cutoff.
    const asOf = { at: parsed.at, at_ingested: parsed.at_ingested };
    if (hasAsOfCutoff(asOf)) {
      if (!(await isVisibleEntityForRead(parsed.entity_id, userId, { asOf: true })))
        throw new McpError(ErrorCode.InvalidParams, `Entity not found: ${parsed.entity_id}`);
      enforceFullRetrieveScope("retrieve_related_entities with an as-of cutoff");
      const result = await retrieveRelatedEntitiesAsOf(
        {
          entityId: parsed.entity_id,
          userId,
          relationshipTypes: parsed.relationship_types,
          direction: parsed.direction,
          maxHops: parsed.max_hops,
          includeEntities: parsed.include_entities,
        },
        asOf
      );
      return this.buildTextResponse({
        entities: result.entities,
        relationships: result.relationships,
        total_entities: result.entities.length,
        total_relationships: result.relationships.length,
        hops_traversed: result.hops_traversed,
        as_of: asOfEcho(asOf),
      });
    }

    const visited = new Set<string>([parsed.entity_id]);
    const relatedEntityIds = new Set<string>();
    const allRelationships: any[] = [];
    let currentLevel = [parsed.entity_id];
    let hopsTraversed = 0;

    // Traverse relationships up to max_hops
    for (let hop = 0; hop < parsed.max_hops; hop++) {
      const nextLevel: string[] = [];

      for (const entityId of currentLevel) {
        // Get outbound relationships
        if (parsed.direction === "outbound" || parsed.direction === "both") {
          let outboundQuery = db
            .from("relationship_snapshots")
            .select("*")
            .eq("source_entity_id", entityId)
            .eq("user_id", userId)
            .order("relationship_key", { ascending: true });

          if (parsed.relationship_types && parsed.relationship_types.length > 0) {
            outboundQuery = outboundQuery.in("relationship_type", parsed.relationship_types);
          }

          const { data: outbound, error: outError } = await outboundQuery;

          if (isReadUnavailable(outError)) throw outError;

          if (!outError && outbound) {
            allRelationships.push(...outbound);
            for (const rel of outbound) {
              if (!visited.has(rel.target_entity_id)) {
                visited.add(rel.target_entity_id);
                relatedEntityIds.add(rel.target_entity_id);
                nextLevel.push(rel.target_entity_id);
              }
            }
          }
        }

        // Get inbound relationships
        if (parsed.direction === "inbound" || parsed.direction === "both") {
          let inboundQuery = db
            .from("relationship_snapshots")
            .select("*")
            .eq("target_entity_id", entityId)
            .eq("user_id", userId)
            .order("relationship_key", { ascending: true });

          if (parsed.relationship_types && parsed.relationship_types.length > 0) {
            inboundQuery = inboundQuery.in("relationship_type", parsed.relationship_types);
          }

          const { data: inbound, error: inError } = await inboundQuery;

          if (isReadUnavailable(inError)) throw inError;

          if (!inError && inbound) {
            allRelationships.push(...inbound);
            for (const rel of inbound) {
              if (!visited.has(rel.source_entity_id)) {
                visited.add(rel.source_entity_id);
                relatedEntityIds.add(rel.source_entity_id);
                nextLevel.push(rel.source_entity_id);
              }
            }
          }
        }
      }

      // This hop produced at least one relationship lookup over a non-empty
      // frontier, so count it as traversed.
      hopsTraversed = hop + 1;
      if (nextLevel.length === 0) break;
      currentLevel = nextLevel;
    }

    // Agent-grant retrieve scope: drop edges to types the grant may not read,
    // and anything reached only through them.
    const narrowed = await narrowTraversalToScope(parsed.entity_id, allRelationships, userId);
    if (narrowed) {
      allRelationships.splice(0, allRelationships.length, ...narrowed.edges);
      relatedEntityIds.clear();
      for (const id of narrowed.entityIds) relatedEntityIds.add(id);
    }

    // Get entity details if requested
    let entities: any[] = [];
    if (parsed.include_entities && relatedEntityIds.size > 0) {
      const { data: entityData, error: entityError } = await db
        .from("entities")
        .select("*")
        .eq("user_id", userId)
        .order("canonical_name", { ascending: true })
        .order("id", { ascending: true })
        .in("id", Array.from(relatedEntityIds));

      if (isReadUnavailable(entityError)) throw entityError;

      if (!entityError && entityData) {
        entities = entityData;

        // Include snapshots
        const { data: snapshots, error: snapError } = await db
          .from("entity_snapshots")
          .select("*")
          .eq("user_id", userId)
          .in("entity_id", Array.from(relatedEntityIds));

        if (isReadUnavailable(snapError)) throw snapError;

        if (!snapError && snapshots) {
          const snapshotMap = new Map(
            snapshots.map((s: { entity_id: string }) => [s.entity_id, s])
          );
          entities = entities.map((entity) => ({
            ...entity,
            snapshot: snapshotMap.get(entity.id) || null,
          }));
        }
      }
    }

    return this.buildTextResponse({
      entities,
      relationships: allRelationships,
      total_entities: entities.length,
      total_relationships: allRelationships.length,
      hops_traversed: hopsTraversed,
      ...(narrowed ? { narrowed_by_capability: true } : {}),
    });
  }

  private async retrieveGraphNeighborhood(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = RetrieveGraphNeighborhoodSchema.parse(args ?? {});

    // Tenant isolation: scope all queries to the authenticated user.
    // See docs/security/advisories/2026-05-21-relationship-endpoint-
    // tenant-isolation.md for context.
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    const includeSources = parsed.include_sources;

    const result: any = {
      node_id: parsed.node_id,
      node_type: parsed.node_type,
    };

    // Agent-grant retrieve scope: the root entity must be readable; a source
    // node returns observations of any type, so it needs a "*" grant.
    if (parsed.node_type === "entity") await enforceRetrieveForEntityIds([parsed.node_id], userId);
    else enforceFullRetrieveScope("retrieve_graph_neighborhood for a source node");
    if (parsed.node_type === "entity" && !(await isVisibleEntityForRead(parsed.node_id, userId)))
      throw new McpError(ErrorCode.InvalidParams, `Entity not found: ${parsed.node_id}`);

    if (parsed.node_type === "entity") {
      // Get entity
      const { data: entity, error: entityError } = await db
        .from("entities")
        .select("*")
        .eq("id", parsed.node_id)
        .eq("user_id", userId)
        .single();

      if (isReadUnavailable(entityError)) throw entityError;

      if (entityError || !entity) {
        throw new McpError(ErrorCode.InvalidParams, `Entity not found: ${parsed.node_id}`);
      }

      result.entity = entity;

      // Get entity snapshot
      const { data: snapshot, error: snapError } = await db
        .from("entity_snapshots")
        .select("*")
        .eq("entity_id", parsed.node_id)
        .eq("user_id", userId)
        .single();

      if (!snapError && snapshot) {
        result.entity_snapshot = snapshot;
      }

      // Get relationships
      if (parsed.include_relationships) {
        const { data: relationships, error: relError } = await db
          .from("relationship_snapshots")
          .select("*")
          .or(`source_entity_id.eq.${parsed.node_id},target_entity_id.eq.${parsed.node_id}`)
          .eq("user_id", userId);

        if (isReadUnavailable(relError)) throw relError;

        if (!relError && relationships) {
          const narrowedEdges = await filterEdgesToScope(relationships as any[], userId);
          if (narrowedEdges) {
            relationships.splice(0, relationships.length, ...narrowedEdges);
            result.narrowed_by_capability = true;
          }
          result.relationships = relationships;
          const relatedEntityIds = new Set<string>();
          relationships.forEach((rel: { source_entity_id: string; target_entity_id: string }) => {
            if (rel.source_entity_id !== parsed.node_id) {
              relatedEntityIds.add(rel.source_entity_id);
            }
            if (rel.target_entity_id !== parsed.node_id) {
              relatedEntityIds.add(rel.target_entity_id);
            }
          });

          // Get related entities
          if (relatedEntityIds.size > 0) {
            const { data: relatedEntities, error: relEntError } = await db
              .from("entities")
              .select("*")
              .in("id", Array.from(relatedEntityIds))
              .eq("user_id", userId);

            if (isReadUnavailable(relEntError)) throw relEntError;

            if (!relEntError && relatedEntities) {
              result.related_entities = relatedEntities;
            }
          }
        }
      }

      // Get observations
      if (parsed.include_observations) {
        const { data: observations, error: obsError } = await db
          .from("observations")
          .select("*")
          .eq("entity_id", parsed.node_id)
          .eq("user_id", userId)
          .order("observed_at", { ascending: false })
          .limit(100);

        if (isReadUnavailable(obsError)) throw obsError;

        if (!obsError && observations) {
          result.observations = observations;

          // Get sources for observations
          if (includeSources && observations.length > 0) {
            const sourceIds = observations
              .map((obs: any) => obs.source_id)
              .filter((id: string) => id);
            if (sourceIds.length > 0) {
              // Reads the scope only; `filterSourceIdsToScope` below is the call
              // that narrows (and logs `would_narrow` in audit mode).
              const scope = currentRetrieveScope();
              const allowedSourceIds = await filterSourceIdsToScope(sourceIds, userId);
              const { data: sources, error: sourceError } =
                allowedSourceIds.length > 0
                  ? await db
                      .from("sources")
                      .select("id, mime_type, file_size, original_filename, created_at")
                      .in("id", allowedSourceIds)
                      .eq("user_id", userId)
                  : { data: [], error: null };

              if (!sourceError && sources) {
                result.related_sources = sources;
                if (scope?.kind === "types") result.narrowed_by_capability = true;

                // Get events for these sources
                if (parsed.include_events) {
                  const { data: events, error: evtError } = await db
                    .from("timeline_events")
                    .select("*")
                    .in("source_id", sourceIds)
                    .eq("user_id", userId);

                  if (!evtError && events) {
                    const eventTypes =
                      scope?.kind === "types"
                        ? await entityTypesById(
                            events.map((event: { entity_id?: string }) => event.entity_id ?? ""),
                            userId
                          )
                        : null;
                    result.timeline_events =
                      scope?.kind === "types"
                        ? events.filter((event: { entity_id?: string }) => {
                            const type = eventTypes?.get(event.entity_id ?? "");
                            return type !== undefined && scope.types.includes(type);
                          })
                        : events;
                  }
                }
              }
            }
          }
        }
      }
    } else {
      // node_type === "source"
      const { data: source, error: sourceError } = await db
        .from("sources")
        .select("*")
        .eq("id", parsed.node_id)
        .eq("user_id", userId)
        .single();

      if (sourceError || !source) {
        throw new McpError(ErrorCode.InvalidParams, `Source not found: ${parsed.node_id}`);
      }

      result.source = source;

      // Get timeline events for this source
      if (parsed.include_events) {
        const { data: events, error: evtError } = await db
          .from("timeline_events")
          .select("*")
          .eq("source_id", parsed.node_id)
          .eq("user_id", userId);

        if (!evtError && events) {
          result.timeline_events = events;
        }
      }

      // Get observations from this source
      const { data: observations, error: obsError } = await db
        .from("observations")
        .select("*")
        .eq("source_id", parsed.node_id)
        .eq("user_id", userId);

      if (!obsError && observations) {
        result.observations = observations;

        // Get entities mentioned in observations
        if (observations.length > 0) {
          const entityIds = observations
            .map((obs: any) => obs.entity_id)
            .filter((id: string) => id);
          if (entityIds.length > 0) {
            const { data: entities, error: entError } = await db
              .from("entities")
              .select("*")
              .in("id", entityIds)
              .eq("user_id", userId);

            if (!entError && entities) {
              result.related_entities = entities;

              // Get relationships for these entities
              if (parsed.include_relationships && entities.length > 0) {
                const { data: relationships, error: relError } = await db
                  .from("relationship_snapshots")
                  .select("*")
                  .or(
                    `source_entity_id.in.(${entityIds.join(
                      ","
                    )}),target_entity_id.in.(${entityIds.join(",")})`
                  )
                  .eq("user_id", userId)
                  .limit(1000);

                if (!relError && relationships) {
                  result.relationships = relationships;
                }
              }
            }
          }
        }
      }
    }

    return this.buildTextResponse(result);
  }

  // List entity types with optional keyword filtering (hybrid: keyword + vector search)
  private async getEntityTypeCounts(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const schema = z.object({
      user_id: z.string().optional(),
    });

    const parsed = schema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId(parsed.user_id);
    const { getDashboardStats } = await import("./services/dashboard_stats.js");

    // Agent-grant retrieve scope: return counts only for allowed types
    // (resolved outside the try so a refusal keeps its own envelope).
    const scope = currentRetrieveScope({ narrows: true });
    try {
      const stats = await getDashboardStats(userId);
      const counted = Object.entries(stats.entities_by_type ?? {}).filter(
        ([type]) => scope === null || scope.kind === "all" || scope.types.includes(type)
      );
      const narrowed = scope !== null && scope.kind === "types";
      const sortedEntries = counted.sort((a, b) => {
        const diff = b[1] - a[1];
        return diff !== 0 ? diff : a[0].localeCompare(b[0]);
      });

      return this.buildTextResponse({
        entities_by_type: Object.fromEntries(sortedEntries),
        total_entities: narrowed
          ? sortedEntries.reduce((sum, [, n]) => sum + n, 0)
          : (stats.total_entities ?? 0),
        ...(narrowed ? { narrowed_by_capability: true } : {}),
        last_updated: stats.last_updated,
        count_source: "dashboard_stats",
        scope: "authenticated_user",
      });
    } catch (error: any) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to get entity type counts: ${error.message}`
      );
    }
  }

  // List entity types with optional keyword filtering (hybrid: keyword + vector search)
  private async listEntityTypes(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = ListEntityTypesRequestSchema.parse(args ?? {});

    const { SchemaRegistryService } = await import("./services/schema_registry.js");
    const schemaRegistry = new SchemaRegistryService();

    try {
      const catalog = await schemaRegistry.listEntityTypesResult(
        parsed.keyword,
        this.getAuthenticatedUserId()
      );

      const entityTypes = catalog.entity_types;
      // When no keyword, always return summary to avoid huge payload (all types × full schema).
      // When keyword is provided, respect summary param (default full detail for the few matches).
      const useSummary =
        parsed.keyword === undefined || parsed.keyword === "" ? true : parsed.summary;

      const responseData = useSummary
        ? {
            entity_types: entityTypes.map((et) => ({
              entity_type: et.entity_type,
              schema_version: et.schema_version,
              field_count: et.field_names?.length || 0,
              ...(et.planning ? { planning: et.planning } : {}),
              ...(et.planning_error ? { planning_error: et.planning_error } : {}),
            })),
            registry_coverage: catalog.registry_coverage,
            total: entityTypes.length,
            keyword: parsed.keyword || null,
            search_method: parsed.keyword
              ? entityTypes[0]?.match_type === "vector"
                ? "vector_semantic"
                : "keyword_exact"
              : "all",
          }
        : {
            entity_types: entityTypes,
            registry_coverage: catalog.registry_coverage,
            total: entityTypes.length,
            keyword: parsed.keyword || null,
            search_method: parsed.keyword
              ? entityTypes[0]?.match_type === "vector"
                ? "vector_semantic"
                : "keyword_exact"
              : "all",
          };

      return this.buildTextResponse(responseData);
    } catch (error: any) {
      throw new McpError(ErrorCode.InternalError, `Failed to list entity types: ${error.message}`);
    }
  }

  /**
   * Issue #247: Field-level schema introspection. Returns the full active schema
   * definition for a single entity_type (field names, types, descriptions,
   * required flags, schema version) so agents can learn the exact field shape
   * before storing — yielding zero unknown_fields / required_fields_missing on
   * the first store. Read-only; no persistence side effects.
   */
  /**
   * `describe_instance_policy` — read this instance's data policy (#1974/#1975).
   *
   * Takes no arguments by design: the policy is instance-wide, so there is no
   * scope for a caller to select and no parameter through which one caller
   * could address another's policy.
   *
   * Returns `{"policy": null, "entity_id": null}` when unset, never an error —
   * "this instance has no policy" is a normal, useful answer, and must stay
   * distinguishable from "this instance denies everything". `entity_id` matches
   * the HTTP `GET /instance-policy` / CLI `instance-policy show --json` envelope
   * so agents can pass it to `correct()` when updating the policy remotely.
   */
  private async describeInstancePolicy(): Promise<{
    content: Array<{ type: string; text: string }>;
  }> {
    // Authentication gate: instance policy is instance-wide (not user-scoped,
    // see instance_policy.ts docblock), but it must still require an
    // authenticated session, matching the REST sibling
    // (getAuthenticatedUserId(req, undefined) in actions.ts) and every other
    // MCP tool handler in this file. The return value is unused — the sole
    // purpose of this call is to throw when no session is authenticated.
    this.getAuthenticatedUserId();
    // Same lookup HTTP uses (`getInstancePolicyResult`) so entity_id
    // computation cannot drift across surfaces.
    const { getInstancePolicyResult } = await import("./services/instance_policy.js");
    const result = await getInstancePolicyResult();
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { policy: result.policy ?? null, entity_id: result.entity_id ?? null },
            null,
            2
          ),
        },
      ],
    };
  }

  private async describeEntityType(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = DescribeEntityTypeRequestSchema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    const { schemaRegistry, loadCodeDefinedSchemaEntry } =
      await import("./services/schema_registry.js");

    let schema = await schemaRegistry.loadActiveSchema(parsed.entity_type, userId);
    if (!schema) {
      const normalized = parsed.entity_type.toLowerCase().trim().replace(/\s+/g, "_");
      schema =
        (await loadCodeDefinedSchemaEntry(parsed.entity_type)) ??
        (await loadCodeDefinedSchemaEntry(normalized));
    }

    if (!schema) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `No active schema for entity type: ${parsed.entity_type}. ` +
          "Use list_entity_types to discover available types, or register_schema to create one."
      );
    }

    const fieldDefs = schema.schema_definition?.fields ?? {};
    const fieldNames = Object.keys(fieldDefs);
    // Compact, agent-friendly per-field summary mirroring the EntitySchema
    // field_summary shape used by list_entity_types detail mode.
    const fieldSummary: Record<string, { type: string; required: boolean; description?: string }> =
      {};
    for (const [name, def] of Object.entries(fieldDefs)) {
      fieldSummary[name] = {
        type: def.type,
        required: def.required === true,
        ...(def.description ? { description: def.description } : {}),
      };
    }

    return this.buildTextResponse({
      entity_type: schema.entity_type,
      schema_version: schema.schema_version,
      field_names: fieldNames,
      field_count: fieldNames.length,
      required_fields: fieldNames.filter((n) => fieldDefs[n]?.required === true),
      field_summary: fieldSummary,
      schema_definition: schema.schema_definition,
    });
  }

  /**
   * Analyze raw_fragments to identify schema candidates
   */
  private async analyzeSchemaCandidates(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = AnalyzeSchemaCandidatesRequestSchema.parse(args ?? {});

    // Use authenticated user_id, validate if provided
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    const { schemaRecommendationService } = await import("./services/schema_recommendation.js");

    try {
      const recommendations = await schemaRecommendationService.analyzeRawFragments({
        entity_type: parsed.entity_type,
        user_id: userId,
        min_frequency: parsed.min_frequency,
        min_confidence: parsed.min_confidence,
      });

      return this.buildTextResponse({
        recommendations,
        total_entity_types: recommendations.length,
        total_fields: recommendations.reduce((sum, r) => sum + r.fields.length, 0),
        min_frequency: parsed.min_frequency,
        min_confidence: parsed.min_confidence,
      });
    } catch (error: any) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to analyze schema candidates: ${error.message}`
      );
    }
  }

  /**
   * Audit accumulated undeclared raw_fragments awaiting schema declaration (#1576).
   */
  private async auditUndeclaredFragments(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = AuditUndeclaredFragmentsRequestSchema.parse(args ?? {});
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    const { schemaRecommendationService } = await import("./services/schema_recommendation.js");

    try {
      const audit = await schemaRecommendationService.auditUndeclaredFragments({
        entity_type: parsed.entity_type,
        user_id: userId,
      });

      return this.buildTextResponse({
        audit,
        total_entity_types: audit.length,
        total_undeclared_fields: audit.reduce((sum, t) => sum + t.undeclared_fields.length, 0),
      });
    } catch (error: any) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to audit undeclared fragments: ${error.message}`
      );
    }
  }

  /**
   * Get schema recommendations
   */
  private async getSchemaRecommendations(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = GetSchemaRecommendationsRequestSchema.parse(args);

    // Use authenticated user_id, validate if provided
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    const { schemaRecommendationService } = await import("./services/schema_recommendation.js");

    try {
      const recommendations = await schemaRecommendationService.getRecommendations({
        entity_type: parsed.entity_type,
        user_id: userId,
        source: parsed.source === "all" ? undefined : parsed.source,
        status: parsed.status,
      });

      return this.buildTextResponse({
        recommendations,
        total: recommendations.length,
        entity_type: parsed.entity_type,
        source: parsed.source || "all",
        status: parsed.status || "any",
      });
    } catch (error: any) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to get schema recommendations: ${error.message}`
      );
    }
  }

  /**
   * Incrementally update schema by adding or removing fields
   */
  private async updateSchemaIncremental(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = UpdateSchemaIncrementalRequestSchema.parse(args);

    // Use authenticated user_id, validate if provided
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    // Agent grants: `register_schema` on the entity type, before any write.
    assertCurrentAgentMay("register_schema", [parsed.entity_type]);

    const { SchemaRegistryService } = await import("./services/schema_registry.js");
    const schemaRegistry = new SchemaRegistryService();

    // Guard: check whether a schema exists before attempting incremental update.
    // When no registered schema and no code-defined schema exists for the entity_type,
    // updateSchemaIncremental cannot proceed (it has no baseline to extend).
    // Return a structured non-throwing response with a hint instead of propagating
    // an opaque internal error. Callers should use register_schema first.
    //
    // #2374: this existence check must resolve the SAME row
    // `updateSchemaIncremental` itself will read inside the call below:
    // user-scope-preferred (userId) when `user_specific` is omitted or true,
    // global-only when the caller explicitly passed `user_specific: false`.
    // Gating it on `user_specific` being truthy (the old rule) meant a caller
    // who left that field unset — the common case — had this guard check the
    // GLOBAL row while the update read the USER row.
    const { loadCodeDefinedSchemaEntry } = await import("./services/schema_registry.js");
    const registeredSchema = await schemaRegistry.loadActiveSchema(
      parsed.entity_type,
      parsed.user_specific === false ? undefined : userId
    );
    if (!registeredSchema) {
      const codeDefinedSchema = await loadCodeDefinedSchemaEntry(parsed.entity_type);
      if (!codeDefinedSchema) {
        // #2454: this guard's lookup is scope-limited when the caller passed
        // an explicit `user_specific: false` (see comment above), so it can
        // come up empty even when a schema for this entity_type is genuinely
        // active in the caller's USER scope — describe_entity_type resolves
        // it (unconditional userId, user-scope-preferred) but a global-only
        // lookup does not. Telling such a caller to `register_schema` is actively
        // harmful: the type already has an active schema and (per #2374/
        // #2378) live entities, so registering another schema for it is how
        // the dual-active-row condition arises — the next incremental call
        // then merges onto stale state and silently drops fields.
        //
        // Distinguish the two cases with one extra, unconditionally-scoped
        // lookup: does ANY active schema exist for this entity_type at all
        // (checked with userId passed through regardless of user_specific)?
        // If so, this is a scope mismatch, not a missing schema — say which
        // lookup failed and in which scope, and do NOT recommend
        // register_schema. If not, this is a genuine cold start and the
        // existing register_schema guidance still applies unchanged.
        const anyScopeSchema = await schemaRegistry.loadActiveSchema(parsed.entity_type, userId);
        if (anyScopeSchema) {
          // Only an explicit `user_specific: false` narrows the guard to
          // global; omitted/true resolve user-preferring, so a miss there is a
          // miss in every scope and never reaches this branch.
          const guardScope = parsed.user_specific === false ? "global" : "user";
          const foundScope = anyScopeSchema.scope ?? "global";
          return this.buildTextResponse({
            error: {
              error_code: "ERR_SCHEMA_SCOPE_MISMATCH",
              message:
                `An active schema for entity_type "${parsed.entity_type}" exists in ` +
                `"${foundScope}" scope, but this call resolved schemas in "${guardScope}" scope ` +
                "and found none there.",
              hint:
                `The existing SchemaDefinition for "${parsed.entity_type}" lives in ` +
                `"${foundScope}" scope. This call did not check that scope because ` +
                `user_specific was ${parsed.user_specific === false ? "false" : "true"}. ` +
                "This entity_type already has an active schema — creating a second one for it " +
                "risks leaving two active schema_registry rows for the same entity_type (see " +
                "#2374/#2378), after which the next incremental update can merge onto stale " +
                "state and drop fields. Instead, retry update_schema_incremental without " +
                "user_specific (the call then writes to whichever scope your schema resolves " +
                `to), or with user_specific: ${foundScope === "user"}.`,
              details: {
                entity_type: parsed.entity_type,
                guard_scope: guardScope,
                found_scope: foundScope,
              },
            },
          });
        }

        // Canonical standard error envelope (docs/subsystems/errors.md).
        // Nested under `error` so CLI/MCP error handlers can pattern-match the
        // code uniformly. `no_schema_for_entity_type` retained in details for
        // back-compat with any consumer that switched on it.
        return this.buildTextResponse({
          error: {
            error_code: "ERR_NO_SCHEMA_FOR_ENTITY_TYPE",
            message: `No schema is registered for entity_type "${parsed.entity_type}".`,
            hint:
              "No schema is registered for this entity_type. " +
              "update_schema_incremental requires an existing SchemaDefinition to extend. " +
              "Call register_schema first with a full schema_definition that includes " +
              "canonical_name_fields (or identity_opt_out), then optionally call " +
              "update_schema_incremental to add more fields. " +
              "Use analyze_schema_candidates to get field suggestions before registering.",
            details: {
              entity_type: parsed.entity_type,
              no_schema_for_entity_type: true,
            },
          },
        });
      }
    }

    try {
      // #2374: pass `user_specific` through EXACTLY as the caller sent it —
      // `undefined` when omitted, `true`/`false` when explicit. The Zod
      // schema no longer defaults this field (see action_schemas.ts), so
      // `updateSchemaIncremental` can tell "no stated intent, defer to
      // whatever scope the read resolves" apart from "explicitly global."
      // Likewise pass `userId` unconditionally: the service decides for
      // itself whether to use it, based on the resolved scope, not on
      // whether this handler pre-guessed `user_specific`.
      const updatedSchema = await schemaRegistry.updateSchemaIncremental({
        entity_type: parsed.entity_type,
        fields_to_add: parsed.fields_to_add,
        fields_to_remove: parsed.fields_to_remove,
        canonical_name_fields: parsed.canonical_name_fields,
        planning: parsed.planning,
        schema_version: parsed.schema_version,
        user_specific: parsed.user_specific,
        user_id: userId,
        activate: parsed.activate,
        migrate_existing: parsed.migrate_existing,
        // For global schemas user_id above may still be used for migration
        // scoping even when the write itself resolves global — pass the
        // resolved userId whenever a migration was requested, regardless of
        // the write scope.
        migrate_user_id: parsed.migrate_existing ? userId : undefined,
        // #2197: this was validated by UpdateSchemaIncrementalRequestSchema
        // (which already declares `force`) but never forwarded to the
        // service, so the entity-type naming guards had no reachable
        // override from MCP even before the tool's inputSchema omitted it.
        force: parsed.force,
      });

      // #2379: derive `migrated_existing` from the ACTUAL migration result,
      // never from `parsed.migrate_existing` (the request echo). A request
      // to migrate that promoted nothing is a real, reportable outcome —
      // not indistinguishable success.
      const migrationResult = updatedSchema.migration_result;
      // #2374: report the scope this call ACTUALLY wrote to — read off the
      // persisted row (`updatedSchema.scope`), never re-derived from the
      // request's `user_specific`, which may have been omitted and deferred
      // to whatever scope the read resolved.
      const scopeWritten = updatedSchema.scope === "user" ? "user" : "global";

      return this.buildTextResponse({
        success: true,
        entity_type: parsed.entity_type,
        schema_version: updatedSchema.schema_version,
        fields_added: (parsed.fields_to_add || []).map((f) => f.field_name),
        fields_removed: parsed.fields_to_remove || [],
        // Echo the resolved identity rule so a caller can confirm what was set
        // without a second describe_entity_type round trip (#2020 ux review).
        // Reflects the value actually stored — whether replaced this call or
        // preserved from the prior version.
        canonical_name_fields:
          (updatedSchema.schema_definition as { canonical_name_fields?: unknown })
            .canonical_name_fields ?? null,
        activated: parsed.activate,
        migrated_existing: (migrationResult?.migrated_count ?? 0) > 0,
        // Present only when migrate_existing was requested — a caller that
        // never asked for migration should not see fabricated zero-skip data.
        ...(migrationResult ? { migration_result: migrationResult } : {}),
        scope: scopeWritten,
        // #2374: name which user's row this was, when scoped, so a caller
        // relying on this response never has to guess or re-derive it.
        ...(scopeWritten === "user" ? { user_id: updatedSchema.user_id ?? null } : {}),
      });
    } catch (error: any) {
      if (error instanceof SchemaPatternRefusalError) {
        return this.buildTextResponse({
          error: {
            error_code: "SCHEMA_VALIDATION_FAILED",
            message: error.message,
            hint: error.remedy,
            details: { entity_type: parsed.entity_type, refusal: error.refusal },
          },
        });
      }
      // Detect R2 identity-configuration error from the base schema.
      // When the existing schema lacks canonical_name_fields and identity_opt_out,
      // the incremental update's register() call raises the R2 error. Surface a
      // structured hint directing callers to fix the base schema first.
      const isR2Error =
        typeof error?.message === "string" &&
        error.message.includes("canonical_name_fields") &&
        error.message.includes("identity_opt_out");
      if (isR2Error) {
        return this.buildTextResponse({
          error: {
            error_code: "ERR_SCHEMA_MISSING_IDENTITY_CONFIG",
            message: `The SchemaDefinition for entity_type "${parsed.entity_type}" is missing identity configuration.`,
            hint:
              "The existing SchemaDefinition for this entity_type does not declare " +
              "canonical_name_fields or identity_opt_out, which are required before fields can " +
              "be added incrementally. Call register_schema with a full schema_definition that " +
              'includes canonical_name_fields (or identity_opt_out: "heuristic_canonical_name") ' +
              "to establish a baseline, then retry update_schema_incremental.",
            details: {
              entity_type: parsed.entity_type,
            },
          },
        });
      }
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to update schema incrementally: ${error.message}`
      );
    }
  }

  /**
   * Register a new schema
   */
  /**
   * The registry census (#1972 / G25): relationship types this instance
   * PERMITS.
   *
   * Deliberately NOT the same thing as the pre-existing enumeration behind the
   * `neotoma://relationship_types`-shaped hole, which did
   * `SELECT relationship_type FROM relationship_snapshots` and deduped — that
   * reports types that HAVE edges. A registered-but-unwritten type is
   * invisible there, which is exactly backwards for a caller discovering what
   * it may write BEFORE writing it. A registered type with zero edges appears
   * here, mirroring how a registered entity type with no entities behaves.
   */
  private async listRelationshipTypes(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = z
      .object({
        keyword: z.string().optional(),
        scope: z.enum(["user", "global"]).optional(),
        include_deactivated: z.boolean().optional(),
        include_edge_counts: z.boolean().optional(),
      })
      .parse(args ?? {});

    const { relationshipTypeRegistry } = await import("./services/relationship_types/registry.js");
    const userId = this.getAuthenticatedUserId();

    const registrations = await relationshipTypeRegistry.list({
      user_id: userId,
      keyword: parsed.keyword,
      scope: parsed.scope,
      include_deactivated: parsed.include_deactivated,
    });

    // edge_count is OPTIONAL and means "rows written". It is never evidence of
    // registration — conflating the two is the confusion this tool exists to
    // end — so it is off by default and documented as such on the tool.
    const edgeCounts = new Map<string, number>();
    if (parsed.include_edge_counts) {
      const { data } = await db
        .from("relationship_snapshots")
        .select("relationship_type")
        .eq("user_id", userId);
      for (const row of (data ?? []) as Array<{ relationship_type: string }>) {
        edgeCounts.set(row.relationship_type, (edgeCounts.get(row.relationship_type) ?? 0) + 1);
      }
    }

    // #2482: a bare `{ relationship_types: [], total: 0 }` is indistinguishable
    // from "this instance genuinely has no permitted types", which is never
    // true once the built-in seed has run. Explain WHY the list is empty
    // rather than letting a caller read unknown as a conclusion.
    const emptyReason =
      registrations.length === 0
        ? await relationshipTypeRegistry.describeEmpty({
            user_id: userId,
            keyword: parsed.keyword,
            scope: parsed.scope,
            include_deactivated: parsed.include_deactivated,
          })
        : null;

    return this.buildTextResponse({
      relationship_types: registrations.map((r) => ({
        ...r,
        ...(parsed.include_edge_counts
          ? { edge_count: edgeCounts.get(r.relationship_type) ?? 0 }
          : {}),
      })),
      total: registrations.length,
      ...(emptyReason ? { empty_reason: emptyReason.empty_reason, hint: emptyReason.hint } : {}),
    });
  }

  /**
   * Register a relationship type (#1972 / G25).
   *
   * Authorization runs BEFORE any state mutation, per
   * `services/bundles/activation.ts`'s `assertAdminGateHook` note, so the MCP,
   * HTTP and CLI surfaces inherit one check rather than three.
   */
  private async registerRelationshipType(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = z
      .object({
        relationship_type: z.string(),
        description: z.string().optional(),
        // Defaults to "user" — the SAFE branch, inverting register_schema,
        // whose user_specific defaults to false and whose default branch is
        // therefore both the widest blast radius and the unattributed one.
        scope: z.enum(["user", "global"]).default("user"),
        source_entity_types: z.array(z.string()).optional(),
        target_entity_types: z.array(z.string()).optional(),
        inverse: z.string().optional(),
        symmetric: z.boolean().optional(),
        acyclic: z.boolean().optional(),
      })
      .parse(args ?? {});

    const userId = this.getAuthenticatedUserId();

    {
      const { enforceRelationshipTypeCapabilityWithHint, contextFromAgentIdentity } =
        await import("./services/agent_capabilities.js");
      const { getCurrentAgentIdentity } = await import("./services/request_context.js");
      const ctx = contextFromAgentIdentity(getCurrentAgentIdentity());
      await enforceRelationshipTypeCapabilityWithHint(parsed.relationship_type, parsed.scope, ctx);
    }

    const { relationshipTypeRegistry, RelationshipTypeRegistrationError } =
      await import("./services/relationship_types/registry.js");

    try {
      const registration = await relationshipTypeRegistry.register({
        ...parsed,
        // created_by is recorded on GLOBAL rows too. register_schema stores
        // user_id: null for global rows, so a global registration records
        // nothing about who made it. There is no reason to repeat that.
        created_by: userId,
        user_id: userId,
      });

      // A client holding cached tool definitions may still refuse a
      // newly registered type LOCALLY, before the request is sent. Registering
      // is not sufficient — the client must refresh. Tell compliant ones to.
      try {
        await this.mcpServer.server.sendToolListChanged();
      } catch {
        // Not every transport supports the notification; never fail a
        // successful registration because the courtesy ping did not land.
      }

      return this.buildTextResponse({
        success: true,
        relationship_type: registration.relationship_type,
        scope: registration.scope,
        state: registration.state,
        registry_version: registration.registry_version,
        registered_at: registration.registered_at,
      });
    } catch (error: any) {
      if (error instanceof RelationshipTypeRegistrationError) {
        throw new McpError(ErrorCode.InvalidParams, error.message, {
          code: error.code,
          hint: error.hint,
        });
      }
      throw error;
    }
  }

  private async registerSchema(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = RegisterSchemaRequestSchema.parse(args);

    // Use authenticated user_id, validate if provided
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    // Agent grants: `register_schema` on the entity type, before any write.
    assertCurrentAgentMay("register_schema", [parsed.entity_type]);

    const { SchemaRegistryService } = await import("./services/schema_registry.js");
    const { lintEntityTypeName } = await import("./services/entity_type_guard.js");
    const schemaRegistry = new SchemaRegistryService();

    // Collect naming lint warnings (non-blocking — registration proceeds regardless)
    const nameLintWarnings = lintEntityTypeName(parsed.entity_type);

    try {
      const registeredSchema = await schemaRegistry.register({
        entity_type: parsed.entity_type,
        schema_version: parsed.schema_version,
        schema_definition: parsed.schema_definition as any,
        reducer_config: parsed.reducer_config as any,
        user_id: parsed.user_specific ? userId : undefined, // Only set user_id if user_specific
        user_specific: parsed.user_specific,
        activate: parsed.activate,
        // #2197: this was validated by RegisterSchemaRequestSchema (which
        // already declares `force`) but never forwarded to the service, so
        // the entity-type naming guards had no reachable override from MCP
        // even after the tool's inputSchema is fixed to accept the param.
        force: parsed.force,
      });

      return this.buildTextResponse({
        success: true,
        entity_type: parsed.entity_type,
        schema_version: registeredSchema.schema_version,
        activated: parsed.activate,
        scope: parsed.user_specific ? "user" : "global",
        schema_id: registeredSchema.id,
        name_lint_warnings: nameLintWarnings,
      });
    } catch (error: any) {
      if (error instanceof SchemaPatternRefusalError) {
        return this.buildTextResponse({
          error: {
            error_code: "SCHEMA_VALIDATION_FAILED",
            message: error.message,
            hint: error.remedy,
            details: { entity_type: parsed.entity_type, refusal: error.refusal },
          },
        });
      }
      throw new McpError(ErrorCode.InternalError, `Failed to register schema: ${error.message}`);
    }
  }

  private async listInterpretations(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = z
      .object({
        user_id: z.string().optional(),
        source_id: z.string().optional(),
        limit: z.number().int().positive().max(500).optional().default(100),
        offset: z.number().int().nonnegative().optional().default(0),
      })
      .parse(args ?? {});
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    let query = db
      .from("interpretations")
      .select("*", { count: "exact" })
      .eq("user_id", userId)
      .order("started_at", { ascending: false })
      .range(parsed.offset, parsed.offset + parsed.limit - 1);
    if (parsed.source_id) {
      query = query.eq("source_id", parsed.source_id);
    }
    const { data, error, count } = await query;
    if (error) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to list interpretations: ${error.message}`
      );
    }
    return this.buildTextResponse({
      interpretations: data ?? [],
      total: count ?? 0,
      limit: parsed.limit,
      offset: parsed.offset,
    });
  }

  private async createInterpretation(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = CreateInterpretationRequestSchema.parse(args);
    const userId = this.getAuthenticatedUserId(parsed.user_id);
    // Same per-type `store` capability scope MCP `store` applies, before any
    // source lookup or write. No-op without an agent identity.
    const { assertInterpretationStoreCapability } = await import("./services/interpretation.js");
    await assertInterpretationStoreCapability(userId, parsed.entities as Record<string, unknown>[]);
    const { data: source, error: sourceError } = await db
      .from("sources")
      .select("id")
      .eq("id", parsed.source_id)
      .eq("user_id", userId)
      .maybeSingle();
    if (sourceError) {
      throw new McpError(ErrorCode.InternalError, `Failed to load source: ${sourceError.message}`);
    }
    if (!source) {
      throw new McpError(ErrorCode.InvalidParams, "Source not found for authenticated user");
    }

    const { runInterpretation } = await import("./services/interpretation.js");
    const result = await runInterpretation({
      userId,
      sourceId: parsed.source_id,
      extractedData: parsed.entities as Record<string, unknown>[],
      config: {
        provider: "agent",
        model_id: "unknown",
        temperature: 0,
        prompt_hash: "agent-provided",
        code_version: "unknown",
        ...(parsed.interpretation_config ?? {}),
      },
    });

    const relationshipsCreated: StoreRelationshipCreated[] = [];
    const relationshipsRefused: StoreRelationshipRefused[] = [];
    if (parsed.relationships?.length) {
      const { relationshipsService } = await import("./services/relationships.js");
      for (const [relIndex, rel] of (parsed.relationships as StoreRelationshipRef[]).entries()) {
        const sourceEntityId =
          typeof rel.source_entity_id === "string"
            ? rel.source_entity_id
            : typeof rel.source_index === "number"
              ? result.entities[rel.source_index]?.entityId
              : undefined;
        const targetEntityId =
          typeof rel.target_entity_id === "string"
            ? rel.target_entity_id
            : typeof rel.target_index === "number"
              ? result.entities[rel.target_index]?.entityId
              : undefined;
        if (!sourceEntityId || !targetEntityId) {
          relationshipsRefused.push(
            unresolvedRelationshipRefusal(relIndex, rel, sourceEntityId, targetEntityId)
          );
          continue;
        }
        try {
          await relationshipsService.createRelationship({
            relationship_type: rel.relationship_type as RelationshipType,
            source_entity_id: sourceEntityId,
            target_entity_id: targetEntityId,
            source_id: parsed.source_id,
            metadata: rel.metadata ?? {},
            user_id: userId,
          });
          relationshipsCreated.push({
            relationship_type: rel.relationship_type,
            source_entity_id: sourceEntityId,
            target_entity_id: targetEntityId,
          });
        } catch (relError) {
          relationshipsRefused.push(
            relationshipRefusalFromError(relIndex, rel, sourceEntityId, targetEntityId, relError)
          );
        }
      }
    }

    return this.buildTextResponse({
      success: true,
      interpretation_id: result.interpretationId,
      source_id: parsed.source_id,
      entities: result.entities.map((entity) => ({
        entity_id: entity.entityId,
        entity_type: entity.entityType,
        observation_id: entity.observationId,
      })),
      observations_created: result.observationsCreated,
      unknown_fields_count: result.unknownFieldsCount,
      unknown_fields: result.unknownFieldNames,
      ...(result.hint ? { hint: result.hint } : {}),
      relationships_created: relationshipsCreated,
      ...(relationshipsRefused.length > 0 ? { relationships_refused: relationshipsRefused } : {}),
      ...(result.noSchemaEntityTypes && result.noSchemaEntityTypes.length > 0
        ? { no_schema_entity_types: result.noSchemaEntityTypes }
        : {}),
    });
  }

  // FU-122: MCP store() Tool
  // Raw file storage plus structured entity storage. Server-side LLM extraction has been removed.
  private async store(args: unknown): Promise<{ content: Array<{ type: string; text: string }> }> {
    const { storeRawContent } = await import("./services/raw_storage.js");

    const schema = z
      .object({
        expected_entity_absent: z.boolean().optional(),
        include_related_snapshots: z.boolean().optional(),
        user_id: z.string().uuid().optional(),
        idempotency_key: z.string().min(1).optional(),
        file_idempotency_key: z.string().min(1).optional(),
        file_content: z.string().optional(),
        file_path: z.string().optional(),
        mime_type: z.string().optional(),
        original_filename: z.string().optional(),
        entities: z.array(z.record(z.unknown())).superRefine(refineEntityDataOrigins).optional(),
        relationships: z.array(StoreRelationshipInputSchema).optional(),
        // #2242: request-level data origin; entities[i].data_origin overrides it.
        data_origin: DataOriginSchema.optional(),
        interpretation: z
          .object({
            source_id: z.string().min(1).optional(),
            source_ref: z.enum(["structured", "unstructured"]).optional(),
            interpretation_config: z.record(z.unknown()).optional(),
          })
          .refine((value) => Boolean(value.source_id || value.source_ref), {
            message: "interpretation requires source_id or source_ref",
          })
          .optional(),
        source_priority: z.number().default(100),
        // Shared enum (#2241) so the MCP store accepts exactly what REST does.
        observation_source: ObservationSourceSchema.optional(),
        source_peer_id: z.string().min(1).optional(),
        commit: z.boolean().optional(),
        strict: z.boolean().optional(),
        intake: IntakeHintSchema.optional(),
        source_storage: z.enum(["inline", "reference"]).default("inline"),
      })
      .refine(
        (data) => {
          if (data.intake?.mode === "overflow") return true; // overflow bypasses entity requirement
          const hasFileContent = data.file_content && data.mime_type;
          const hasFilePath = data.file_path;
          const hasEntities = data.entities && data.entities.length > 0;
          return hasFileContent || hasFilePath || hasEntities;
        },
        {
          message:
            "Must provide either (file_content+mime_type) OR file_path OR entities array (or use intake.mode='overflow')",
        }
      )
      .refine((data) => data.intake?.mode === "overflow" || Boolean(data.idempotency_key), {
        message: "idempotency_key is required when intake.mode is not 'overflow'",
      })
      .refine(dataOriginHasEntities, DATA_ORIGIN_WITHOUT_ENTITIES_ISSUE)
      .refine(
        (data) => {
          // reference mode requires an absolute file_path (no base64 inline content)
          if (data.source_storage === "reference") {
            return Boolean(data.file_path);
          }
          return true;
        },
        {
          message: "source_storage='reference' requires file_path (not file_content)",
        }
      );

    const parsed = schema.parse(args);

    // Every structured entity names its type before any other step, so the
    // rule holds on every branch below (normal, overflow intake, commit:false,
    // conditional) and nothing is written for a refused request.
    if (parsed.entities?.length) {
      const { assertStoreEntityTypesNamed } = await import("./services/store_admission.js");
      assertStoreEntityTypesNamed(parsed.entities);
    }

    // #2242: peel the reserved per-entity `data_origin` key off every entity and
    // resolve each entity's effective origin (entity → request → none) before
    // anything else reads the entities. Mirrors the REST boundary in actions.ts.
    let storeDataOrigins: Array<DataOrigin | undefined> | undefined;
    if (parsed.entities?.length) {
      const { splitEntityDataOrigins } = await import("./services/provenance_data_origin.js");
      const split = splitEntityDataOrigins(parsed.entities, parsed.data_origin);
      parsed.entities = split.entities;
      storeDataOrigins = split.origins;
    }

    const { assertConditionalStoreRequest } = await import("./services/store_condition_request.js");
    assertConditionalStoreRequest(parsed);

    // Overflow intake: bypass graph insertion and write to NEOTOMA_OVERFLOW_SINK (#1604)
    if (parsed.intake?.mode === "overflow") {
      if (parsed.commit === false) {
        return this.buildTextResponse({
          commit: false,
          overflowed: false,
          ...unattemptedStoreRelationshipResponseFields(parsed.relationships),
        });
      }
      // Agent grants: overflow intake is a store into the sink, judged on the
      // entity types the request carries (a request with none needs "*").
      assertCurrentAgentMay(
        "store",
        (parsed.entities ?? []).map((entity) =>
          storeEntityTypeOf(entity as Record<string, unknown>)
        )
      );
      const { writeToOverflowSink } = await import("./services/overflow_sink.js");
      const result = writeToOverflowSink(args, parsed.intake.reason);
      return this.buildTextResponse({
        ...result,
        ...unattemptedStoreRelationshipResponseFields(parsed.relationships),
      });
    }

    const userId = this.getAuthenticatedUserId(parsed.user_id);
    // idempotency_key is guaranteed present for non-overflow calls by the second
    // refine in the local schema (the overflow branch returned above).
    const idempotencyKey = parsed.idempotency_key!;

    const hasEntities = Boolean(parsed.entities && parsed.entities.length > 0);
    const hasUnstructured = Boolean((parsed.file_content && parsed.mime_type) || parsed.file_path);

    // Agent grants on the file leg, before either leg writes, so a combined
    // entities-and-file call refused on the file writes no entities either.
    if (hasUnstructured && parsed.commit !== false) {
      const { resolveMimeTypeFromExtension } = await import("./services/raw_storage.js");
      const { extname } = await import("node:path");
      const uploadMime =
        parsed.mime_type ||
        (parsed.file_path ? resolveMimeTypeFromExtension(extname(parsed.file_path)) : undefined);
      assertCurrentAgentMay("store", [assetEntityTypeForMimeType(uploadMime)], {
        guestCapable: true,
      });
    }

    if (hasEntities && hasUnstructured && parsed.commit !== false) {
      const { claimCombinedStoreKeys } = await import("./services/store_combined_admission.js");
      await claimCombinedStoreKeys(
        {
          userId,
          entities: parsed.entities!,
          sourcePriority: parsed.source_priority,
          idempotencyKey,
          relationships: parsed.relationships,
          interpretation: parsed.interpretation,
          sourcePeerId: parsed.source_peer_id,
          strict: parsed.strict,
        },
        {
          key: parsed.file_idempotency_key ?? `${idempotencyKey}-file`,
          content: parsed.file_content,
          filePath: parsed.file_path,
        },
        "mcp"
      );
    }

    let structuredResponsePayload: Record<string, unknown> | undefined;
    let preloadedUnstructuredPayload: Record<string, unknown> | undefined;
    if (hasEntities && hasUnstructured && parsed.interpretation?.source_ref === "unstructured") {
      const fileIdempotencyKey = parsed.file_idempotency_key ?? `${idempotencyKey}-file`;
      const unstructuredResponse = await this.store({
        idempotency_key: fileIdempotencyKey,
        file_content: parsed.file_content,
        file_path: parsed.file_path,
        mime_type: parsed.mime_type,
        original_filename: parsed.original_filename,
        source_priority: parsed.source_priority,
        // Propagate by-reference storage to the file leg (#1827): without this the
        // recursive store() defaults to inline and silently copies the bytes.
        source_storage: parsed.source_storage,
        // Propagate commit so a combined entities+file call with commit:false
        // stays a true no-write dry run on the file leg too (#2493, #2471 round 2).
        commit: parsed.commit,
      });
      try {
        const text = unstructuredResponse.content[0]?.text ?? "{}";
        preloadedUnstructuredPayload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        preloadedUnstructuredPayload = {};
      }
    }
    if (hasEntities) {
      const structuredResponse = await this.storeStructuredInternal(
        userId,
        parsed.entities as Record<string, unknown>[],
        parsed.source_priority,
        idempotencyKey,
        parsed.original_filename,
        parsed.relationships,
        {
          commit: (parsed as { commit?: boolean }).commit !== false,
          strict: (parsed as { strict?: boolean }).strict === true,
          expectedEntityAbsent: parsed.expected_entity_absent,
          includeRelatedSnapshots: parsed.include_related_snapshots === true,
          observationSource: parsed.observation_source,
          sourcePeerId: parsed.source_peer_id,
          interpretation: parsed.interpretation,
          interpretationSourceId:
            parsed.interpretation?.source_ref === "unstructured" &&
            typeof preloadedUnstructuredPayload?.source_id === "string"
              ? preloadedUnstructuredPayload.source_id
              : undefined,
          dataOrigins: storeDataOrigins,
        }
      );
      try {
        const text = structuredResponse.content[0]?.text ?? "{}";
        structuredResponsePayload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        structuredResponsePayload = { success: true };
      }
      if (!hasUnstructured) {
        return structuredResponse;
      }
    }

    if (hasEntities && hasUnstructured) {
      let unstructuredPayload = preloadedUnstructuredPayload;
      if (!unstructuredPayload) {
        const fileIdempotencyKey = parsed.file_idempotency_key ?? `${idempotencyKey}-file`;
        const unstructuredResponse = await this.store({
          idempotency_key: fileIdempotencyKey,
          file_content: parsed.file_content,
          file_path: parsed.file_path,
          mime_type: parsed.mime_type,
          original_filename: parsed.original_filename,
          source_priority: parsed.source_priority,
          // Propagate by-reference storage to the file leg (#1827): without this the
          // recursive store() defaults to inline and silently copies the bytes.
          source_storage: parsed.source_storage,
          // Propagate commit so a combined entities+file call with commit:false
          // stays a true no-write dry run on the file leg too (#2493, #2471 round 2).
          commit: parsed.commit,
        });
        try {
          const text = unstructuredResponse.content[0]?.text ?? "{}";
          unstructuredPayload = JSON.parse(text) as Record<string, unknown>;
        } catch {
          unstructuredPayload = {};
        }
      }
      return this.buildTextResponse({
        structured: structuredResponsePayload,
        unstructured: unstructuredPayload,
        ...(parsed.relationships !== undefined
          ? {
              relationships_refused: structuredResponsePayload?.relationships_refused,
              complete: structuredResponsePayload?.complete,
            }
          : {}),
      });
    }

    if (parsed.file_path) {
      const { isParquetFile, readParquetFile } = await import("./services/parquet_reader.js");
      if (isParquetFile(parsed.file_path)) {
        const parquetResult = await readParquetFile(parsed.file_path);
        return await this.storeStructuredInternal(
          userId,
          parquetResult.entities,
          parsed.source_priority,
          idempotencyKey,
          parsed.original_filename,
          parsed.relationships,
          {
            commit: parsed.commit !== false,
            observationSource: parsed.observation_source,
            includeRelatedSnapshots: parsed.include_related_snapshots === true,
          }
        );
      }
    }

    // --- By-reference storage path (#1775) ---
    if (parsed.source_storage === "reference" && parsed.file_path) {
      // Plan mode (`commit: false`): no storeRawReference call, no `sources`
      // row, no reference row. content_hash is not computed here (unlike the
      // REST leg) because that would require reading the file; source_id:
      // null is sufficient to signal "nothing was persisted" for this leg
      // (#2493, #2471 round 2). Field name is `path`, matching the committed
      // response below (this MCP leg's own established key), NOT
      // `reference_path` (the REST/actions.ts convention) — a client toggling
      // `commit` on the same MCP call must see the same key either way.
      if (parsed.commit === false) {
        // Resolve mime_type from the extension the same way storeRawReference
        // does (raw_storage.ts) when the caller omitted it, so the preview
        // matches what a commit:true call on the same input would report.
        const { resolveMimeTypeFromExtension } = await import("./services/raw_storage.js");
        const { extname } = await import("node:path");
        const resolvedMimeType =
          parsed.mime_type || resolveMimeTypeFromExtension(extname(parsed.file_path));
        return this.buildTextResponse({
          commit: false,
          source_id: null,
          storage_mode: "reference",
          path: parsed.file_path,
          mime_type: resolvedMimeType,
          ...unattemptedStoreRelationshipResponseFields(parsed.relationships),
        });
      }
      {
        // Agent grants: the reference is recorded under its asset type.
        const { resolveMimeTypeFromExtension } = await import("./services/raw_storage.js");
        const { extname } = await import("node:path");
        assertCurrentAgentMay(
          "store",
          [
            assetEntityTypeForMimeType(
              parsed.mime_type || resolveMimeTypeFromExtension(extname(parsed.file_path))
            ),
          ],
          { guestCapable: true }
        );
      }
      const { storeRawReference } = await import("./services/raw_storage.js");
      const refResult = await storeRawReference({
        userId,
        absolutePath: parsed.file_path,
        mimeType: parsed.mime_type,
        originalFilename: parsed.original_filename,
        idempotencyKey,
        provenance: {
          upload_method: "mcp_store_reference",
          client: "mcp",
        },
      });

      const refResponse: Record<string, unknown> = {
        source_id: refResult.sourceId,
        content_hash: refResult.contentHash,
        size_bytes: refResult.sizeBytes,
        mime_type: refResult.mimeType,
        path: refResult.path,
        host_id: refResult.hostId,
        mtime: refResult.mtime,
        storage_mode: "reference",
        deduplicated: refResult.deduplicated,
      };

      // Ensure asset entity (same as inline path — provenance chain is preserved)
      const refAssetInfo = await this.ensureUnstructuredAssetEntity({
        userId,
        sourceId: refResult.sourceId,
        contentHash: refResult.contentHash,
        fileSize: refResult.sizeBytes,
        mimeType: refResult.mimeType,
        originalFilename: parsed.original_filename ?? refResult.path.split("/").pop(),
        storageUrl: `reference://${refResult.hostId}${refResult.path}`,
        sourcePriority: parsed.source_priority,
        idempotencyKey,
      });
      refResponse.asset_entity_id = refAssetInfo.entityId;
      refResponse.asset_entity_type = refAssetInfo.entityType;

      const refEntityIds = await this.getEntityIdsFromSource(refResult.sourceId, userId);
      // Dangling-reference invariant: warn if no observations were materialized
      if (refEntityIds.length === 0 && !refResult.deduplicated) {
        refResponse.store_warnings = [
          {
            code: "DANGLING_REFERENCE",
            message:
              "Reference source stored but produced zero observations. " +
              "Eager derivation is required for reference sources — re-ingest with entities if needed.",
            path: refResult.path,
            source_id: refResult.sourceId,
          },
        ];
      }

      return this.buildTextResponse({
        ...refResponse,
        ...unattemptedStoreRelationshipResponseFields(parsed.relationships),
      });
    }
    // --- End by-reference storage path ---

    const { fileBuffer, mimeType, filename } = await this.readUnstructuredInput(parsed);

    // Plan mode (`commit: false`): mirror storeUnstructuredForApi's plan-mode
    // response — no storeRawContent call, no `sources` row, no raw-storage
    // upload. content_hash is still safe to report: readUnstructuredInput
    // above only reads (from disk or the caller's own base64 bytes), it never
    // writes, so computing the hash here does not violate the no-write
    // guarantee (#2493, #2471 round 2).
    if (parsed.commit === false) {
      const { computeContentHash } = await import("./services/raw_storage.js");
      return this.buildTextResponse({
        commit: false,
        source_id: null,
        content_hash: computeContentHash(fileBuffer),
        file_size: fileBuffer.length,
        deduplicated: false,
        bytes_restored: false,
        entities_created: 0,
        observations_created: 0,
        ...unattemptedStoreRelationshipResponseFields(parsed.relationships),
      });
    }

    // Agent grants: the upload is recorded under its asset type; checked before
    // the source is stored.
    assertCurrentAgentMay("store", [assetEntityTypeForMimeType(mimeType)], { guestCapable: true });

    const storageResult = await storeRawContent({
      userId,
      fileBuffer,
      mimeType,
      originalFilename: filename,
      idempotencyKey,
      provenance: {
        upload_method: "mcp_store",
        client: "mcp",
      },
    });

    const result: Record<string, unknown> = {
      source_id: storageResult.sourceId,
      content_hash: storageResult.contentHash,
      file_size: storageResult.fileSize,
      deduplicated: storageResult.deduplicated,
      bytes_restored: storageResult.bytesRestored,
    };

    const assetInfo = await this.ensureUnstructuredAssetEntity({
      userId,
      sourceId: storageResult.sourceId,
      contentHash: storageResult.contentHash,
      fileSize: storageResult.fileSize,
      mimeType,
      originalFilename: filename,
      storageUrl: storageResult.storageUrl,
      sourcePriority: parsed.source_priority,
      idempotencyKey,
    });
    result.asset_entity_id = assetInfo.entityId;
    result.asset_entity_type = assetInfo.entityType;

    const entityIds = await this.getEntityIdsFromSource(storageResult.sourceId, userId);
    let entities: Array<Record<string, unknown>> = [];
    if (entityIds.length > 0) {
      const validEntityIds = entityIds.filter(Boolean);
      if (validEntityIds.length > 0) {
        const { data: entityData, error: entityError } = await db
          .from("entities")
          .select("*")
          .in("id", validEntityIds)
          .eq("user_id", userId);

        if (!entityError && entityData) {
          entities = entityData as Array<Record<string, unknown>>;
          const { data: snapshots, error: snapError } = await db
            .from("entity_snapshots")
            .select("*")
            .in("entity_id", validEntityIds)
            .eq("user_id", userId);

          if (!snapError && snapshots) {
            const snapshotMap = new Map(
              snapshots.map((s: { entity_id: string }) => [s.entity_id, s])
            );
            entities = entities.map((entity) => ({
              ...entity,
              snapshot: snapshotMap.get(entity.id as string) || null,
            }));
          }
        }
      }
    }

    const relatedData = await this.getRelatedEntitiesAndRelationships(entityIds, userId);
    result.related_entities = entities;
    result.related_relationships = relatedData.relationships;

    return this.buildTextResponse({
      ...result,
      ...unattemptedStoreRelationshipResponseFields(parsed.relationships),
    });
  }

  // Helper method to get entity IDs from a source_id
  private getAssetEntityType(mimeType: string): string {
    return assetEntityTypeForMimeType(mimeType);
  }

  private async ensureUnstructuredAssetEntity(params: {
    userId: string;
    sourceId: string;
    contentHash: string;
    fileSize: number;
    mimeType: string;
    originalFilename?: string;
    storageUrl: string;
    sourcePriority: number;
    idempotencyKey?: string;
  }): Promise<{ entityId: string; entityType: string }> {
    const { resolveEntity } = await import("./services/entity_resolution.js");
    const { createObservation } = await import("./services/observation_storage.js");
    const {
      userId,
      sourceId,
      contentHash,
      fileSize,
      mimeType,
      originalFilename,
      storageUrl,
      sourcePriority,
      idempotencyKey,
    } = params;
    const entityType = this.getAssetEntityType(mimeType);
    const fields: Record<string, unknown> = {
      source_id: sourceId,
      content_hash: contentHash,
      mime_type: mimeType,
      file_size: fileSize,
      storage_url: storageUrl,
      original_filename: originalFilename,
      title: originalFilename || sourceId,
    };

    const entityId = await resolveEntity({
      entityType,
      fields,
      userId,
    });

    const { data: existingObservation, error: existingObservationError } = await db
      .from("observations")
      .select("id")
      .eq("user_id", userId)
      .eq("source_id", sourceId)
      .eq("entity_id", entityId)
      .limit(1)
      .maybeSingle();

    if (existingObservationError) {
      throw new Error(
        `Failed to check existing asset observation: ${existingObservationError.message}`
      );
    }

    if (!existingObservation) {
      await createObservation({
        entity_id: entityId,
        entity_type: entityType,
        schema_version: "1.0",
        source_id: sourceId,
        interpretation_id: null,
        observed_at: new Date().toISOString(),
        specificity_score: 1.0,
        source_priority: sourcePriority,
        fields,
        user_id: userId,
        idempotency_key: idempotencyKey ? `${idempotencyKey}:asset` : null,
      });
    }

    return { entityId, entityType };
  }

  // Helper method to get entity IDs from a source_id
  private async getEntityIdsFromSource(sourceId: string, userId: string): Promise<string[]> {
    const { data: observations, error } = await db
      .from("observations")
      .select("id, entity_id")
      .eq("source_id", sourceId)
      .eq("user_id", userId);

    if (error) {
      console.error("Error fetching observations:", error);
      return [];
    }

    if (!observations || observations.length === 0) {
      return [];
    }

    if (runtimeEnv().NEOTOMA_DEBUG_ENTITY_IDS_FROM_SOURCE === "1") {
      logger.debug(
        `Found ${observations.length} observation(s) for source ${sourceId}:`,
        observations.map((obs: { id: string; entity_id: string | null }) => ({
          obs_id: obs.id,
          entity_id: obs.entity_id,
        }))
      );
    }

    // Get unique entity IDs, filtering out null/undefined
    const entityIds: string[] = Array.from(
      new Set(
        observations
          .map((obs: { entity_id?: string | null }) => obs.entity_id)
          .filter((id: string | null | undefined): id is string => id != null)
      )
    );

    if (runtimeEnv().NEOTOMA_DEBUG_ENTITY_IDS_FROM_SOURCE === "1") {
      logger.debug(`Extracted ${entityIds.length} entity ID(s):`, entityIds);
    }
    return entityIds;
  }

  // Helper method to retrieve related entities and relationships for entity IDs
  private async getRelatedEntitiesAndRelationships(
    entityIds: string[],
    userId: string,
    options: { includeSnapshots?: boolean } = {}
  ): Promise<{ entities: any[]; relationships: any[] }> {
    const includeSnapshots = options.includeSnapshots === true;
    if (entityIds.length === 0) {
      return { entities: [], relationships: [] };
    }

    const allRelationships: any[] = [];
    const relatedEntityIds = new Set<string>();

    // Get all relationships for the stored entities
    const { data: outboundRels, error: outError } = await db
      .from("relationship_snapshots")
      .select("*")
      .in("source_entity_id", entityIds)
      .eq("user_id", userId);

    if (!outError && outboundRels) {
      allRelationships.push(...outboundRels);
      for (const rel of outboundRels) {
        relatedEntityIds.add(rel.target_entity_id);
      }
    }

    const { data: inboundRels, error: inError } = await db
      .from("relationship_snapshots")
      .select("*")
      .in("target_entity_id", entityIds)
      .eq("user_id", userId);

    if (!inError && inboundRels) {
      allRelationships.push(...inboundRels);
      for (const rel of inboundRels) {
        relatedEntityIds.add(rel.source_entity_id);
      }
    }

    // Get related entity details. By default these are compact
    // ({id, entity_type, canonical_name}): a related entity can carry a very
    // large snapshot (a plan or a long-running record), and echoing it back on
    // every store made a one-entity write return hundreds of kilobytes. Full
    // rows plus snapshots are opt-in via `include_related_snapshots`.
    let entities: any[] = [];
    if (relatedEntityIds.size > 0) {
      const { data: entityData, error: entityError } = await db
        .from("entities")
        .select(includeSnapshots ? "*" : "id, entity_type, canonical_name")
        .in("id", Array.from(relatedEntityIds))
        .eq("user_id", userId);

      if (!entityError && entityData && !includeSnapshots) {
        entities = entityData.map(
          (entity: { id: string; entity_type: string; canonical_name?: string | null }) => ({
            id: entity.id,
            entity_type: entity.entity_type,
            canonical_name: entity.canonical_name ?? null,
          })
        ) satisfies CompactRelatedEntity[];
      } else if (!entityError && entityData) {
        entities = entityData;

        // Include snapshots
        const { data: snapshots, error: snapError } = await db
          .from("entity_snapshots")
          .select("*")
          .in("entity_id", Array.from(relatedEntityIds))
          .eq("user_id", userId);

        if (!snapError && snapshots) {
          const snapshotMap = new Map(
            snapshots.map((s: { entity_id: string }) => [s.entity_id, s])
          );
          entities = entities.map((entity) => ({
            ...entity,
            snapshot: snapshotMap.get(entity.id) || null,
          }));
        }
      }
    }

    return { entities, relationships: allRelationships };
  }

  // Internal helper for structured source storing
  /**
   * MCP structured store entry point. A committing, keyed store is a write:
   * once it starts it is not cancelled by the caller's abort signal, and a
   * second call for the same idempotency key waits for the first (#2144). See
   * `runKeyedStoreWrite`.
   */
  private async storeStructuredInternal(
    userId: string,
    entities: Record<string, unknown>[],
    sourcePriority: number = 100,
    idempotencyKey?: string,
    originalFilename?: string,
    relationships?: StoreRelationshipRef[],
    options: StoreStructuredInternalOptions = {}
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    // Same rule for every internal caller, before any write or key claim.
    const { assertStoreEntityTypesNamed } = await import("./services/store_admission.js");
    assertStoreEntityTypesNamed(entities);
    // One pattern-evaluation budget per store request.
    const run = () =>
      withPatternBudget(() =>
        this.storeStructuredInternalUnguarded(
          userId,
          entities,
          sourcePriority,
          idempotencyKey,
          originalFilename,
          relationships,
          options
        )
      );
    if (!idempotencyKey || options.commit === false || options.expectedEntityAbsent === true) {
      return run();
    }
    const { runKeyedStoreWrite } = await import("./services/store_write_state.js");
    return runKeyedStoreWrite(userId, idempotencyKey, run);
  }

  private async storeStructuredInternalUnguarded(
    userId: string,
    entities: Record<string, unknown>[],
    sourcePriority: number = 100,
    idempotencyKey?: string,
    originalFilename?: string,
    relationships?: StoreRelationshipRef[],
    options: StoreStructuredInternalOptions = {}
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    if (options.expectedEntityAbsent === true) {
      const { preflightStructuredStoreAdmission } = await import("./services/store_admission.js");
      const { storeConditionalStructured } = await import("./services/store_conditional.js");
      await preflightStructuredStoreAdmission({
        userId,
        entities,
        sourcePriority,
        idempotencyKey: idempotencyKey!,
        originalFilename,
        relationships,
        ...options,
      });
      const result = await storeConditionalStructured({
        userId,
        entities,
        sourcePriority,
        idempotencyKey: idempotencyKey!,
        originalFilename,
        strict: options.strict,
        observationSource: options.observationSource,
        dataOrigin: options.dataOrigins?.[0],
      });
      return this.buildTextResponse(result);
    }

    // Before the first write (no `sources` row, no schema auto-create, no
    // entity of the batch), as the REST preflight does: `store` on every
    // named type, the protected-type guard, `store` on the stored type of an
    // entity being extended, and the reserved lifecycle marker as a delete or
    // restore. The per-entity gate inside the write loop runs again on the
    // alias- or equivalence-resolved type.
    assertCurrentAgentMay("store", entities.map(storeEntityTypeOf));
    await assertCurrentAgentMayStoreEntities(userId, entities);
    const commit = options.commit !== false;
    const strict = options.strict === true;
    const observationSource = options.observationSource;
    const sourcePeerId = options.sourcePeerId;
    const interpretation = options.interpretation;
    const { storeRawContent } = await import("./services/raw_storage.js");
    const { resolveEntityWithTrace, CanonicalNameUnresolvedError, MergeRefusedError } =
      await import("./services/entity_resolution.js");
    const { schemaRegistry } = await import("./services/schema_registry.js");
    const { validateFieldsWithConverters } = await import("./services/field_validation.js");
    const { collectConstraintViolations, ConstraintViolationError } =
      await import("./services/field_constraints.js");
    const { generateObservationId } = await import("./services/observation_identity.js");
    const { db } = await import("./db.js");
    const { detectFlatPackedRows, FlatPackedRowsError } =
      await import("./services/flat_packed_detection.js");

    // Refuse unknown edge types before any entity/source mutation, matching REST.
    if (commit && relationships?.length) {
      const { relationshipsService } = await import("./services/relationships.js");
      for (const type of new Set(relationships.map((rel) => rel.relationship_type))) {
        await relationshipsService.assertRegisteredType(type, userId);
      }
    }

    // Relationship capability (neotoma#2524), before any entity/source
    // mutation. This MCP store core is an implementation independent of
    // `storeStructuredForApi`, so the REST gate never reached it: an agent
    // scoped to `REFERS_TO` could call MCP `store` with any other edge type and
    // get the edge. Same shared check REST `/store` runs, batch-authorized up
    // front so a denied edge refuses the whole call before the first write
    // rather than leaving the entities written and the edge reported refused.
    // The per-edge gate inside `relationshipsService.createRelationship`
    // still applies in the relationship loops below.
    if (relationships?.length) {
      const { enforceCurrentAgentRelationshipWrites } =
        await import("./services/relationship_write_capability.js");
      await enforceCurrentAgentRelationshipWrites({ userId, entities, relationships });
    }

    // Reject flat-packed rows early so MCP clients get a clear error instead
    // of a single corrupted entity snapshot.
    for (const entityData of entities) {
      const detection = detectFlatPackedRows(entityData);
      if (detection.detected) {
        throw new FlatPackedRowsError(detection);
      }
    }

    // Instance store-policy enforcement (#1975).
    //
    // This MCP store core does NOT route through `createObservation` — it
    // inserts observation rows directly further down — so it also bypasses the
    // guards that live inside that shared service. A policy check placed only
    // in the shared write helper would therefore be enforced on REST, CLI, and
    // sync while silently doing nothing on MCP, which is precisely the
    // "misconfigured or non-cooperating client" case this feature exists to
    // close. Hence the explicit call here, mirroring the one in
    // `storeStructuredForApi`.
    //
    // Placed before plan mode and before the source row is written: a store
    // call is not transactional, so denial must happen before anything is
    // persisted rather than mid-batch.
    {
      const { assertStorePolicyAllows } = await import("./services/instance_policy.js");
      const candidates = entities.map((entityData) => {
        const raw = (entityData ?? {}) as Record<string, unknown>;
        const candidateFields = { ...raw };
        delete candidateFields.entity_type;
        delete candidateFields.type;
        return {
          entity_type: (raw.entity_type as string) || (raw.type as string) || "generic",
          fields: candidateFields,
        };
      });
      await assertStorePolicyAllows(candidates, async (entityType) => {
        const entry = await schemaRegistry.loadActiveSchema(entityType, userId);
        return entry?.schema_definition ?? null;
      });
    }

    // Attribution policy, "observations" write path (#2327).
    //
    // This MCP store core does not route through `createObservation`, so the
    // "observations" gate that lives at observation_storage.ts:85 is never
    // reached from here. It pre-computes the observation id for its dedup
    // probe and inserts into `observations` directly, which is deliberate —
    // but it means a seam placed only in the shared write helper is enforced
    // on REST and silently inert on MCP. Called explicitly, mirroring the
    // `assertCanWriteProtected` call below and the reasoning recorded for
    // `assertStorePolicyAllows` above.
    //
    // Placement, for the same reason given above: a store call is not
    // transactional, so denial must happen before anything is persisted.
    // Gating next to the insert would reject only after `storeRawContent`
    // had already written a source row. Once per call, not per entity —
    // `enforceAttributionPolicy` does not read entity type, so the answer is
    // identical for every row in the batch.
    //
    // Ordering: after `assertStorePolicyAllows`, not before. Instance store
    // policy governs *what* may be stored; attribution governs *who* may
    // store it. Keeping this order means an entity type the instance refuses
    // is refused identically regardless of attribution.
    {
      const { enforceAttributionPolicy } = await import("./services/attribution_policy.js");
      const { getCurrentAgentIdentity } = await import("./services/request_context.js");
      enforceAttributionPolicy("observations", getCurrentAgentIdentity());
    }

    // A key thumbprint may be pinned by agent_grants under one owner only.
    // This core inserts observations directly (not via `createObservation`),
    // so the check is explicit here, before anything is persisted.
    {
      const grantEntities = entities.filter((entityData) => {
        const raw = (entityData ?? {}) as Record<string, unknown>;
        return (raw.entity_type ?? raw.type) === "agent_grant";
      });
      if (grantEntities.length > 0) {
        const { assertGrantWriteKeepsPinUnique } = await import("./services/agent_grants.js");
        for (const entityData of grantEntities) {
          await assertGrantWriteKeepsPinUnique({
            userId,
            entityType: "agent_grant",
            fields: entityData as Record<string, unknown>,
          });
        }
      }
    }

    // Plan mode: resolve deterministically, report planned actions per entity,
    // and skip every write (source row, observations, snapshots, relationships).
    if (!commit) {
      const planEntities: Array<{
        observation_index: number;
        entity_type: string;
        canonical_name: string;
        resolver_path: string[];
        identity_basis: string;
        identity_rule: string;
        action: string;
      }> = [];
      const issues: Array<{ observation_index: number; entity_type: string; message: string }> = [];
      for (let i = 0; i < entities.length; i++) {
        const entityData = entities[i] ?? {};
        const entityType = storeEntityTypeOf(entityData);
        const fieldsForPlan = { ...entityData };
        delete fieldsForPlan.entity_type;
        delete fieldsForPlan.type;
        const planTargetId =
          typeof (entityData as Record<string, unknown>).target_id === "string"
            ? ((entityData as Record<string, unknown>).target_id as string)
            : undefined;
        delete fieldsForPlan.target_id;
        try {
          const result = await resolveEntityWithTrace({
            entityType,
            fields: fieldsForPlan,
            userId,
            commit: false,
            strict,
            targetId: planTargetId,
          });
          planEntities.push({
            observation_index: i,
            entity_type: entityType,
            canonical_name: result.trace.canonicalName,
            resolver_path: result.trace.path,
            identity_basis: result.trace.identityBasis,
            identity_rule: result.trace.identityRule,
            action: result.trace.action,
          });
        } catch (err) {
          if (
            err instanceof CanonicalNameUnresolvedError ||
            err instanceof MergeRefusedError ||
            err instanceof EntityOwnerConflictError
          ) {
            issues.push({
              observation_index: i,
              entity_type: entityType,
              message: (err as Error).message,
            });
          } else {
            throw err;
          }
        }
      }
      if (issues.length > 0) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `store_structured plan: ${issues.length} entity issue(s). ` +
            issues.map((iss) => `[${iss.observation_index}] ${iss.message}`).join(" | ")
        );
      }
      return this.buildTextResponse({
        plan: true,
        commit: false,
        strict,
        source_id: null,
        entities: planEntities,
        entity_snapshots_after: planEntities.map(() => null),
        unknown_fields_count: 0,
        unknown_fields: [],
        related_entities: [],
        related_relationships: [],
        ...storeRelationshipResponseFields(relationships, [], false),
      });
    }

    // Set when a keyed store is resuming its own unfinished write (#2144):
    // entity rows that write already created are not merge targets, so the
    // resolver skips its strict / collision refusals for them.
    let resumeSourceId: string | undefined;
    if (idempotencyKey) {
      const incomingContentHash = createHash("sha256")
        .update(JSON.stringify(entities, null, 2))
        .digest("hex");
      const { assertLegacyStoreKeyMode } = await import("./services/store_condition_keys.js");
      const { getDb } = await import("./repositories/db/connection.js");
      await assertLegacyStoreKeyMode(await getDb(), userId, idempotencyKey);

      const { data: existingSource, error: existingSourceError } = await db
        .from("sources")
        .select("id, content_hash, provenance")
        .eq("user_id", userId)
        .eq("idempotency_key", idempotencyKey)
        .maybeSingle();

      if (existingSourceError) {
        throw new Error(`Failed to check idempotency key: ${existingSourceError.message}`);
      }

      if (
        existingSource &&
        existingSource.content_hash &&
        existingSource.content_hash !== incomingContentHash
      ) {
        const mismatchErr = new McpError(
          ErrorCode.InvalidParams,
          `ERR_IDEMPOTENCY_MISMATCH: idempotency_key "${idempotencyKey}" was already used with different content. ` +
            `Use a unique idempotency_key for each distinct write.`
        );
        throw mismatchErr;
      }

      // A recorded key is not a finished write (#2144). When the earlier
      // attempt never recorded completion, skip the replay branch and run the
      // ordinary write again over the same source: observation ids are
      // deterministic, so entities already written resolve to their existing
      // observation and only the missing ones are added. Sources written
      // before the marker existed have no recorded state and replay as before.
      let resumeIncompleteWrite = false;
      if (existingSource) {
        const { readStoreWriteState } = await import("./services/store_write_state.js");
        if (readStoreWriteState(existingSource.provenance) === "in_progress") {
          if (interpretation) {
            const storeWriteState = await import("./services/store_write_state.js");
            const summary = await storeWriteState.summarizeUnfinishedStore({
              userId,
              sourceId:
                options.interpretationSourceId ??
                (typeof interpretation.source_id === "string"
                  ? interpretation.source_id
                  : undefined) ??
                existingSource.id,
              entities,
            });
            throw new McpError(
              ErrorCode.InvalidParams,
              `ERR_STORE_WRITE_INCOMPLETE: idempotency_key "${idempotencyKey}" belongs to a store ` +
                `that did not finish writing (${summary.entities_written} of ` +
                `${summary.entities_requested} entities have an observation), and it cannot be ` +
                "resumed under the same key because the request carries an interpretation. " +
                storeWriteState.incompleteStoreHint(summary),
              { code: "ERR_STORE_WRITE_INCOMPLETE", ...summary }
            );
          }
          resumeIncompleteWrite = true;
          resumeSourceId = existingSource.id;
        }
      }

      if (existingSource && !resumeIncompleteWrite) {
        // Combined stores with interpretation.source_ref=unstructured write
        // observations against the unstructured source, while the structured
        // JSON source still owns the idempotency key. Exact replay must look
        // up observations on the interpretation source when one was selected,
        // then resolve the entities this request stored — sibling provenance
        // rows (e.g. audio_asset) and other interpretations of the same bytes
        // must not displace them.
        const observationSourceId =
          options.interpretationSourceId ??
          (typeof interpretation?.source_id === "string" ? interpretation.source_id : undefined) ??
          existingSource.id;
        const requestedEntities = entities.map((entity) => {
          const raw = { ...(entity as Record<string, unknown>) };
          const entityType =
            (typeof raw.entity_type === "string" && raw.entity_type) ||
            (typeof raw.type === "string" && raw.type) ||
            "";
          delete raw.entity_type;
          delete raw.type;
          return { entityType, fields: raw };
        });
        const requestedEntityTypes = new Set(
          requestedEntities.map((entity) => entity.entityType).filter(Boolean)
        );

        const { data: existingObservationRows, error: obsError } = await db
          .from("observations")
          .select("id, entity_id, entity_type, fields, idempotency_key")
          .eq("source_id", observationSourceId)
          .eq("user_id", userId);

        if (obsError) {
          throw new Error(`Failed to fetch existing observations: ${obsError.message}`);
        }

        const { getSnapshot: getSnapshotForReplay } =
          await import("./services/snapshot_computation.js");

        type ReplayObservation = {
          id: string;
          entity_id: string;
          entity_type: string;
          fields?: Record<string, unknown> | null;
          idempotency_key?: string | null;
        };

        let existingObservations: ReplayObservation[] = existingObservationRows ?? [];
        if (observationSourceId !== existingSource.id && requestedEntityTypes.size > 0) {
          // Shared unstructured sources can host multiple same-typed
          // interpretations (plus siblings like audio_asset). Match against the
          // observation's stored fields / idempotency_key — never the current
          // entity snapshot, which drifts after correct() and used to fall open
          // to every same-typed row on the source (PR #2393 QA).
          const typeFiltered = existingObservations.filter((obs) =>
            requestedEntityTypes.has(obs.entity_type)
          );
          const keyMatched = typeFiltered.filter(
            (obs) =>
              typeof obs.idempotency_key === "string" && obs.idempotency_key === idempotencyKey
          );
          const fieldMatched: ReplayObservation[] = [];
          for (const obs of typeFiltered) {
            const obsFields =
              obs.fields && typeof obs.fields === "object"
                ? (obs.fields as Record<string, unknown>)
                : null;
            if (!obsFields) continue;
            const matches = requestedEntities.some((requested) => {
              if (requested.entityType && requested.entityType !== obs.entity_type) {
                return false;
              }
              return Object.entries(requested.fields).every(
                ([key, value]) => obsFields[key] === value
              );
            });
            if (matches) fieldMatched.push(obs);
          }
          const resolved = keyMatched.length > 0 ? keyMatched : fieldMatched;
          if (resolved.length === 0 && typeFiltered.length >= 1) {
            throw new McpError(
              ErrorCode.InvalidParams,
              `ERR_IDEMPOTENCY_AMBIGUOUS: idempotency_key "${idempotencyKey}" matched a structured source whose interpretation source has ${typeFiltered.length} same-typed observation(s), but none match the requested fields or idempotency_key. Refusing to return sibling interpretations.`
            );
          }
          existingObservations = resolved;
        }

        const existingEntityIds =
          existingObservations.map(
            (obs: { id: string; entity_id: string; entity_type: string }) => obs.entity_id
          ) ?? [];
        const relatedData = await this.getRelatedEntitiesAndRelationships(
          existingEntityIds,
          userId,
          { includeSnapshots: options.includeRelatedSnapshots }
        );
        const { data: fragmentRows } = await db
          .from("raw_fragments")
          .select("fragment_key")
          .eq("source_id", existingSource.id)
          .eq("user_id", userId);
        const replayUnknownFieldNames = [
          ...new Set((fragmentRows ?? []).map((r: { fragment_key: string }) => r.fragment_key)),
        ].sort();

        // Issue #1840: on a deduplicated (idempotency-replay) store, the early
        // return must still surface the current snapshot in
        // `entity_snapshot_after`. Previously this path omitted the field, so
        // callers that validate writes by inspecting the response saw a false
        // empty snapshot ({}) even though getEntitySnapshot returned the real
        // one. No new observation is written, so we read the persisted snapshot
        // directly. Mark each entry `deduplicated: true` so callers can tell a
        // replay from a fresh write.
        const replaySnapshotByEntityId = new Map<string, Record<string, unknown>>();
        for (const replayEntityId of new Set<string>(existingEntityIds as string[])) {
          try {
            const snap = await getSnapshotForReplay(replayEntityId, userId);
            if (snap?.snapshot) {
              replaySnapshotByEntityId.set(
                replayEntityId,
                snap.snapshot as Record<string, unknown>
              );
            }
          } catch (snapErr) {
            logger.warn(
              `store replay: snapshot fetch failed for ${replayEntityId}: ${
                snapErr instanceof Error ? snapErr.message : String(snapErr)
              }`
            );
          }
        }

        return this.buildTextResponse({
          source_id: existingSource.id,
          entities:
            existingObservations.map(
              (obs: { id: string; entity_id: string; entity_type: string }) => ({
                entity_id: obs.entity_id,
                entity_type: obs.entity_type,
                observation_id: obs.id,
                entity_snapshot_after: replaySnapshotByEntityId.get(obs.entity_id) ?? null,
                deduplicated: true,
              })
            ) ?? [],
          unknown_fields_count: replayUnknownFieldNames.length,
          unknown_fields: replayUnknownFieldNames,
          related_entities: relatedData.entities,
          related_relationships: relatedData.relationships,
          ...storeRelationshipResponseFields(relationships, [], false),
        });
      }
    }

    const { preflightStructuredStoreOwnership } =
      await import("./services/store_ownership_admission.js");
    await preflightStructuredStoreOwnership(
      {
        userId,
        entities,
        sourcePriority,
        idempotencyKey: idempotencyKey!,
        strict,
      },
      "mcp"
    );

    // Store structured data as JSON source
    // Use replacer to handle BigInt values (convert to number)
    // #2242: each entity's effective data_origin is part of the stored payload
    // (and so of the idempotency content hash); unchanged when there is none.
    const { entitiesWithStoredDataOrigins } = await import("./services/provenance_data_origin.js");
    const dataOrigins = options.dataOrigins;
    const jsonContent = JSON.stringify(
      entitiesWithStoredDataOrigins(entities, dataOrigins),
      (key, value) => {
        if (typeof value === "bigint") {
          return Number(value);
        }
        return value;
      },
      2
    );
    const fileBuffer = Buffer.from(jsonContent, "utf-8");

    // The interpretation leg below writes through runInterpretation and returns
    // before the per-entity `store` capability check in the direct-store loop,
    // so it applies the same scope here, before the raw source or any entity is
    // written: the declared type and the type each entity resolves to, as
    // create_interpretation does. No-op without an agent identity.
    if (interpretation) {
      const { assertInterpretationStoreCapability } = await import("./services/interpretation.js");
      await assertInterpretationStoreCapability(userId, entities as Record<string, unknown>[]);
    }

    // Omit filename when not provided: agent-provided structured data has no real file origin.
    const filenameForStorage = originalFilename?.trim() || undefined;
    let storageResult: Awaited<ReturnType<typeof storeRawContent>>;
    try {
      storageResult = await storeRawContent({
        userId,
        fileBuffer,
        mimeType: "application/json",
        originalFilename: filenameForStorage,
        idempotencyKey,
        provenance: {
          upload_method: "mcp_store",
          client: "mcp",
          source_priority: sourcePriority,
          ...(await import("./services/store_write_state.js")).inProgressStoreWriteProvenance(),
        },
      });
    } catch (rawStorageErr) {
      // Surface idempotency collision as a structured McpError so clients receive
      // a clear -32602 InvalidParams rather than an opaque internal error.
      const msg = rawStorageErr instanceof Error ? rawStorageErr.message : String(rawStorageErr);
      if (msg.includes("Idempotency key reuse detected")) {
        throw new McpError(ErrorCode.InvalidParams, `ERR_IDEMPOTENCY_COLLISION: ${msg}`);
      }
      throw rawStorageErr;
    }

    const resolvedInterpretationSourceId =
      interpretation?.source_id ??
      options.interpretationSourceId ??
      (interpretation?.source_ref === "structured" ? storageResult.sourceId : undefined);
    if (interpretation && resolvedInterpretationSourceId) {
      const { runInterpretation } = await import("./services/interpretation.js");
      const result = await runInterpretation({
        userId,
        sourceId: resolvedInterpretationSourceId,
        extractedData: entities,
        dataOrigins,
        idempotencyKey,
        config: {
          provider: "agent",
          model_id: "unknown",
          temperature: 0,
          prompt_hash: "agent-provided",
          code_version: "unknown",
          ...(interpretation.interpretation_config ?? {}),
        },
      });

      // The entities above are already written, so a relationship that
      // cannot be created is reported rather than failing the whole call.
      const interpretationRelationshipsCreated: StoreRelationshipCreated[] = [];
      const interpretationRelationshipsRefused: StoreRelationshipRefused[] = [];
      if (relationships?.length) {
        const { relationshipsService } = await import("./services/relationships.js");
        for (const [relIndex, rel] of relationships.entries()) {
          const sourceEntityId =
            typeof rel.source_entity_id === "string"
              ? rel.source_entity_id
              : typeof rel.source_index === "number"
                ? result.entities[rel.source_index]?.entityId
                : undefined;
          const targetEntityId =
            typeof rel.target_entity_id === "string"
              ? rel.target_entity_id
              : typeof rel.target_index === "number"
                ? result.entities[rel.target_index]?.entityId
                : undefined;
          if (!sourceEntityId || !targetEntityId) {
            interpretationRelationshipsRefused.push(
              unresolvedRelationshipRefusal(relIndex, rel, sourceEntityId, targetEntityId)
            );
            continue;
          }
          try {
            await relationshipsService.createRelationship({
              relationship_type: rel.relationship_type as RelationshipType,
              source_entity_id: sourceEntityId,
              target_entity_id: targetEntityId,
              source_id: resolvedInterpretationSourceId,
              metadata: rel.metadata ?? {},
              user_id: userId,
            });
            interpretationRelationshipsCreated.push({
              relationship_type: rel.relationship_type,
              source_entity_id: sourceEntityId,
              target_entity_id: targetEntityId,
            });
          } catch (relError) {
            logger.warn(
              `store (interpretation): failed to create relationship ${rel.relationship_type} ${sourceEntityId} -> ${targetEntityId}:`,
              relError instanceof Error ? relError.message : String(relError)
            );
            interpretationRelationshipsRefused.push(
              relationshipRefusalFromError(relIndex, rel, sourceEntityId, targetEntityId, relError)
            );
          }
        }
      }

      // Every observation and relationship is written; record it on the source so
      // a replay of this key knows the write finished (#2144).
      const { confirmStoreWriteComplete, storeWriteCompletionResponseFields } =
        await import("./services/store_write_state.js");
      const storeWriteCompletion = await confirmStoreWriteComplete(storageResult.sourceId, userId);

      return this.buildTextResponse({
        source_id: storageResult.sourceId,
        interpretation_source_id: resolvedInterpretationSourceId,
        interpretation_id: result.interpretationId,
        entities: result.entities.map((entity, idx) => ({
          observation_index: idx,
          entity_id: entity.entityId,
          entity_type: entity.entityType,
          observation_id: entity.observationId,
        })),
        unknown_fields_count: result.unknownFieldsCount,
        unknown_fields: result.unknownFieldNames,
        ...(result.noSchemaEntityTypes && result.noSchemaEntityTypes.length > 0
          ? { no_schema_entity_types: result.noSchemaEntityTypes }
          : {}),
        ...(result.hint ? { hint: result.hint } : {}),
        relationships_created: interpretationRelationshipsCreated,
        ...storeRelationshipResponseFields(relationships, interpretationRelationshipsRefused),
        ...storeWriteCompletionResponseFields(storeWriteCompletion, {
          hasInterpretation: true,
          hasIdempotencyKey: Boolean(idempotencyKey),
        }),
      });
    }

    // Process structured entities directly (no interpretation run)
    //
    // Pre-resolution pass (#203): validate that every entity in the batch can
    // be resolved before writing any observations. Without this, an error on
    // entity N leaves entities 0..N-1 already committed (partial write). The
    // pre-pass uses commit=false so it only tests derivation without touching
    // the DB. The commit pass below runs only when all entities pass.
    const preResolutionIssues: Array<{ index: number; entityType: string; message: string }> = [];
    // One fresh set per pass when resuming (#2144): see `resumeClaimedEntityIds`.
    const preClaimedEntityIds = resumeSourceId !== undefined ? new Set<string>() : undefined;
    for (let preIdx = 0; preIdx < entities.length; preIdx++) {
      const preEntityData = entities[preIdx];
      const preEntityType =
        (preEntityData.entity_type as string) || (preEntityData.type as string) || "generic";
      const preFields: Record<string, unknown> = { ...preEntityData };
      delete preFields.entity_type;
      delete preFields.type;
      delete preFields.schema_version;
      delete preFields.target_id;
      const preTargetId =
        typeof preEntityData.target_id === "string"
          ? (preEntityData.target_id as string)
          : undefined;
      try {
        const preResult = await resolveEntityWithTrace({
          entityType: preEntityType,
          fields: preFields,
          userId,
          commit: false,
          strict,
          targetId: preTargetId,
          resumeSourceId,
          resumeClaimedEntityIds: preClaimedEntityIds,
        });
        preClaimedEntityIds?.add(preResult.entityId);
      } catch (err) {
        if (
          err instanceof CanonicalNameUnresolvedError ||
          err instanceof MergeRefusedError ||
          err instanceof EntityOwnerConflictError
        ) {
          preResolutionIssues.push({
            index: preIdx,
            entityType: preEntityType,
            message: (err as Error).message,
          });
        } else {
          throw err;
        }
      }
    }
    if (preResolutionIssues.length > 0) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `store: ${preResolutionIssues.length} entity resolution issue(s) in batch — no entities were written. ` +
          preResolutionIssues
            .map((iss) => `[entity ${iss.index}, type=${iss.entityType}] ${iss.message}`)
            .join(" | ")
      );
    }

    const createdEntities: Array<{
      entityId: string;
      entityType: string;
      observationId: string;
      canonicalName: string;
      resolverPath: string[];
      identityBasis: string;
      identityRule: string;
      action: string;
      deduplicated: boolean;
      duplicateCandidates?: import("./services/entity_resolution.js").ResolverDuplicateCandidate[];
    }> = [];
    // Track the resolved fields per observation index for schema-driven store_warnings.
    const resolvedFieldsByIndex = new Map<number, Record<string, unknown>>();
    // Track constraint violations in "warn" mode per observation index (#1756).
    const constraintViolationsByIndex = new Map<
      number,
      import("./services/field_constraints.js").ConstraintViolation[]
    >();
    const insertedObservationIds = new Set<string>();
    let unknownFieldsCount = 0;
    const unknownFieldNamesSet = new Set<string>();
    // A second fresh set for the commit pass (#2144): the pre-pass above is a
    // separate pass and must not mark rows as claimed for this one.
    const commitClaimedEntityIds = resumeSourceId !== undefined ? new Set<string>() : undefined;

    for (const [entityIndex, entityData] of entities.entries()) {
      // Extract entity_type (support both 'entity_type' and 'type' fields)
      let entityType = storeEntityTypeOf(entityData);

      // Exclude entity_type, type, target_id, and schema_version from field
      // validation — they are metadata consumed by the store pipeline, not
      // entity-data fields.  schema_version in particular was routed to
      // unknownFields (and thus raw_fragments) when the DB-registered schema
      // didn't declare it, inflating unknown_fields_count.
      const fieldsToValidate = { ...entityData };
      delete fieldsToValidate.entity_type;
      delete fieldsToValidate.type;
      delete fieldsToValidate.schema_version;

      const targetIdForResolve =
        typeof (entityData as Record<string, unknown>).target_id === "string"
          ? ((entityData as Record<string, unknown>).target_id as string)
          : undefined;
      delete fieldsToValidate.target_id;

      // Extract an explicit canonical_name from the payload before schema
      // validation. validateFieldsWithConverters routes it to unknownFields
      // when the schema's fields dict doesn't declare it, which causes the
      // resolver to fall back to heuristic derivation (e.g. from `title`)
      // and silently ignore the caller-supplied value. We hoist it here so
      // it is available as a resolver hint regardless of schema declaration.
      const explicitCanonicalName =
        typeof (fieldsToValidate as Record<string, unknown>).canonical_name === "string" &&
        ((fieldsToValidate as Record<string, unknown>).canonical_name as string).trim() !== ""
          ? ((fieldsToValidate as Record<string, unknown>).canonical_name as string)
          : undefined;

      const { getSchemaDefinition, resolveEntityTypeFromAlias } =
        await import("./services/schema_definitions.js");

      // DB-registered schemas take priority over code-defined aliases.
      // A user who registered `organization` should not have it silently
      // remapped to the built-in `company` alias.
      let schema = await schemaRegistry.loadActiveSchema(entityType, userId);

      if (!schema && !getSchemaDefinition(entityType)) {
        const canonicalFromAlias = resolveEntityTypeFromAlias(entityType);
        if (canonicalFromAlias) {
          entityType = canonicalFromAlias;
          schema = await schemaRegistry.loadActiveSchema(entityType, userId);
        }
      }

      let codeSchema = getSchemaDefinition(entityType);

      // Schema-agnostic duplicate-type collapse: before auto-creating a new
      // schema for this candidate, check whether an existing registered type
      // is semantically equivalent (alias, normalized, or same singular form).
      // If so, redirect storage to the canonical type instead of creating a
      // near-duplicate schema like `place`/`places`.
      if (!schema) {
        const { findEquivalentEntityType } = await import("./services/entity_type_equivalence.js");
        const match = await findEquivalentEntityType(entityType, { userId });
        if (match) {
          logger.warn(
            `[STORE] Collapsing new entity_type "${entityType}" -> existing ` +
              `"${match.canonical_entity_type}" (reason: ${match.reason}). ` +
              `Set schema.aliases explicitly if this is wrong.`
          );
          entityType = match.canonical_entity_type;
          schema = await schemaRegistry.loadActiveSchema(entityType, userId);
          codeSchema = getSchemaDefinition(entityType);
        }
      }

      // R2 regression fix: structured-store validation must honor the same
      // code-defined fallback that entity resolution already uses. Without
      // this, known types like `conversation_message` are misclassified as
      // unknown when no active DB schema row exists, which wrongly routes them
      // into schema inference and triggers the R2 registration error.
      if (!schema && codeSchema) {
        schema = {
          id: "",
          entity_type: codeSchema.entity_type,
          schema_version: codeSchema.schema_version || "1.0",
          schema_definition: codeSchema.schema_definition,
          reducer_config: codeSchema.reducer_config,
          active: true,
          created_at: new Date().toISOString(),
        };
      }

      if (!schema) {
        // Bundles m2: gate auto-create on the configured schema mode. Default
        // mode `evolving` always allows (parity). `guided` permits only
        // bundle-provided types; `locked` blocks all auto-create.
        const { checkAutoCreateAllowed } = await import("./services/bundles/index.js");
        const autoCreateDecision = checkAutoCreateAllowed(entityType);
        if (!autoCreateDecision.allowed) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `ERR_SCHEMA_MODE_${autoCreateDecision.reason.toUpperCase()}: ${autoCreateDecision.message}`
          );
        }

        // Auto-create user-specific schema from structured data
        logger.error(`[STORE] No schema found for "${entityType}", inferring from data structure`);

        const { inferSchemaFromEntities } = await import("./services/schema_inference.js");

        const inferredSchema = await inferSchemaFromEntities(entities, entityType);

        // Use global scope for default test user, user-specific otherwise
        const defaultUserId = "00000000-0000-0000-0000-000000000000";
        const isDefaultUser = userId === defaultUserId;

        // Check if this is a test schema (by entity_type pattern)
        const isTestEntityType =
          /^test$/i.test(entityType) ||
          /^test_/i.test(entityType) ||
          /_test$/i.test(entityType) ||
          /^test\d+$/i.test(entityType) ||
          /^test_record$/i.test(entityType) ||
          /^test_entity$/i.test(entityType) ||
          /^test_schema$/i.test(entityType) ||
          /^auto_test/i.test(entityType) ||
          /_auto_test/i.test(entityType);

        // Mark test schemas with metadata
        const metadata = isTestEntityType
          ? { test: true, test_marked_at: new Date().toISOString() }
          : undefined;

        schema = await schemaRegistry.register({
          entity_type: entityType,
          schema_version: "1.0",
          schema_definition: inferredSchema.schemaDefinition,
          reducer_config: inferredSchema.reducerConfig,
          user_id: isDefaultUser ? undefined : userId,
          user_specific: !isDefaultUser,
          activate: true,
          metadata,
        });

        logger.error(
          `[STORE] Auto-created ${isDefaultUser ? "global" : "user-specific"} schema for "${entityType}" ` +
            `(version 1.0, ${Object.keys(inferredSchema.schemaDefinition.fields).length} fields)`
        );
      }

      // Capability scoping: an AAuth-admitted agent is limited to the
      // (op, entity_type) pairs declared on its grant. Mirrors the HTTP
      // `/store` gate in actions.ts (`enforceAgentCapability("store", …)`)
      // so an AAuth-authenticated MCP session gets exactly the REST scope —
      // never broader. The limits follow the request's capability ceiling,
      // not how it authenticated: a signature that names a grant pinning no
      // key fails closed even under OAuth/Bearer. Callers with no AAuth
      // signature (plain OAuth/Bearer users, anonymous callers) are
      // unaffected.
      {
        const { enforceAgentCapability, contextFromAgentIdentity } =
          await import("./services/agent_capabilities.js");
        const { getCurrentAgentIdentity } = await import("./services/request_context.js");
        const capabilityCtx = contextFromAgentIdentity(getCurrentAgentIdentity());
        if (capabilityCtx) {
          enforceAgentCapability("store", [entityType], capabilityCtx);
        }
      }

      // Protected-entity-types guard: reject agent-authored writes to
      // governance state (e.g. `agent_grant`) unless the caller's grant
      // explicitly authorises them. Runs here so the MCP path matches
      // the HTTP `storeStructuredForApi` capability gate.
      {
        const { assertCanWriteProtected } = await import("./services/protected_entity_types.js");
        const { getCurrentAgentIdentity, getCurrentAAuthAdmission } =
          await import("./services/request_context.js");
        assertCanWriteProtected({
          entity_type: entityType,
          op: "store",
          identity: getCurrentAgentIdentity(),
          admission: getCurrentAAuthAdmission(),
        });
      }

      // Validate fields against schema (with converter support)
      const validationResult = validateFieldsWithConverters(
        fieldsToValidate,
        schema.schema_definition.fields
      );
      const validFields = validationResult.validFields;
      const unknownFields = validationResult.unknownFields;
      const originalValues = validationResult.originalValues;

      // Write-time value constraint enforcement (#1756).
      // Run on the schema-validated fields so type-coerced values are checked.
      {
        const cvPolicy = schema.schema_definition.constraint_violation_policy ?? "reject";
        const violations = collectConstraintViolations(
          validFields,
          schema.schema_definition.fields,
          { entityType, schemaVersion: schema.schema_version }
        );
        if (violations.length > 0) {
          if (cvPolicy === "reject") {
            const cvErr = new ConstraintViolationError(violations);
            throw new McpError(
              ErrorCode.InvalidParams,
              `Observation ${createdEntities.length} (${entityType}): ${cvErr.message}`
            );
          }
          // "warn" — stash on a per-observation-index accumulator so the
          // schema-driven store_warnings pass below can surface them as
          // CONSTRAINT_VIOLATION entries without re-running the checks.
          constraintViolationsByIndex.set(createdEntities.length, violations);
        }
      }

      // When canonical_name was supplied explicitly but is not a declared
      // schema field, validateFieldsWithConverters routes it to unknownFields
      // and the resolver never sees it. Remove it from unknownFields (so it
      // doesn't inflate unknown_fields_count or create a raw_fragment) and
      // inject it into the resolver-only fields so the derivation honors the
      // caller's intent. The value is intentionally NOT added to validFields
      // so it is not stored as an observation field unless the schema declares it.
      if (explicitCanonicalName && !schema.schema_definition.fields["canonical_name"]) {
        delete (unknownFields as Record<string, unknown>)["canonical_name"];
      }

      // Hoist heuristic identity keys (name, full_name, title, email, url)
      // from unknownFields into the resolver so the entity resolver can use
      // them as fallback identity when canonical_name_fields are absent or
      // incomplete. These keys are consumed only by the resolver — they are
      // NOT stored as observation fields and should NOT inflate
      // unknown_fields_count. Same pattern as the canonical_name hoist above.
      const HEURISTIC_IDENTITY_KEYS = ["name", "full_name", "title", "email", "url"] as const;
      const hoistedIdentityFields: Record<string, unknown> = {};
      for (const key of HEURISTIC_IDENTITY_KEYS) {
        if (
          key in unknownFields &&
          unknownFields[key] != null &&
          typeof unknownFields[key] === "string" &&
          (unknownFields[key] as string).trim() !== ""
        ) {
          hoistedIdentityFields[key] = unknownFields[key];
          delete (unknownFields as Record<string, unknown>)[key];
        }
      }

      const fieldsForResolver = {
        ...(explicitCanonicalName && !schema.schema_definition.fields["canonical_name"]
          ? { canonical_name: explicitCanonicalName }
          : {}),
        ...hoistedIdentityFields,
        ...validFields,
      };

      // Include date-like unknown fields in the observation so they flow into the snapshot
      // and timeline derivation, even when not yet in the entity schema.
      const { getDateLikeFields } = await import("./services/timeline_events.js");
      const dateLikeUnknowns = getDateLikeFields(unknownFields);
      const fieldsForObservation =
        Object.keys(dateLikeUnknowns).length > 0
          ? { ...validFields, ...dateLikeUnknowns }
          : validFields;

      // Resolve entity (user-scoped) and capture the resolver trace so we
      // can surface action / canonical_name / resolver_path per observation.
      //
      // Pass the full fieldsToValidate (all user-supplied fields minus entity_type/
      // type/target_id) so the resolver can use heuristic identity keys that are
      // not declared schema fields — e.g. `canonical_name`, `name`, `external_id`.
      // Without this, those keys are stripped by validateFieldsWithConverters and
      // the resolver sees an empty map, causing ERR_CANONICAL_NAME_UNRESOLVED even
      // when the caller explicitly supplies `canonical_name`. Observation storage
      // still uses `fieldsForObservation` (schema-valid + date-like extras only).
      let entityId: string;
      let resolverTrace: {
        canonicalName: string;
        path: string[];
        identityBasis: string;
        identityRule: string;
        action: string;
        duplicateCandidates?: import("./services/entity_resolution.js").ResolverDuplicateCandidate[];
      };
      try {
        const result = await resolveEntityWithTrace({
          entityType,
          fields: fieldsForResolver,
          userId,
          commit: true,
          strict,
          targetId: targetIdForResolve,
          resumeSourceId,
          resumeClaimedEntityIds: commitClaimedEntityIds,
        });
        commitClaimedEntityIds?.add(result.entityId);
        entityId = result.entityId;
        resolverTrace = {
          canonicalName: result.trace.canonicalName,
          path: result.trace.path,
          identityBasis: result.trace.identityBasis,
          identityRule: result.trace.identityRule,
          action: result.trace.action,
          ...(result.trace.duplicateCandidates && result.trace.duplicateCandidates.length > 0
            ? { duplicateCandidates: result.trace.duplicateCandidates }
            : {}),
        };
      } catch (err) {
        if (err instanceof CanonicalNameUnresolvedError) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Observation ${createdEntities.length} (${entityType}): ${err.message}`
          );
        }
        if (err instanceof MergeRefusedError) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Observation ${createdEntities.length} (${entityType}): ${err.message}`
          );
        }
        // EntityOwnerConflictError (and anything else) falls through here
        // un-wrapped. Should already have been caught by the pre-resolution
        // pass above (same fields, same userId, commit:false) — this is
        // defense in depth. Re-thrown as-is so the outer MCP dispatcher's
        // EntityOwnerConflictError branch runs `error.toErrorEnvelope()`.
        throw err;
      }

      const { storeConvertedOriginals, storeUnknownFields } =
        await import("./services/raw_fragments.js");
      const schemaVer = schema?.schema_version || "1.0";

      await storeConvertedOriginals({
        sourceId: storageResult.sourceId,
        userId,
        entityId,
        entityType,
        schemaVersion: schemaVer,
        originalValues,
        validFields,
      });

      const unknownFieldsResult = await storeUnknownFields({
        sourceId: storageResult.sourceId,
        userId,
        entityId,
        entityType,
        schemaVersion: schemaVer,
        unknownFields,
      });
      unknownFieldsCount += unknownFieldsResult.count;
      for (const f of unknownFieldsResult.fields) unknownFieldNamesSet.add(f);

      // If this store produced unknown fields, lazily check whether any of them
      // are already declared in the active schema — a sign of schema-lag misrouting
      // (issue #142). Queue a background repair job if so (best-effort, non-blocking).
      if (unknownFieldsCount > 0 && schema) {
        const declaredFields = new Set(Object.keys(schema.schema_definition.fields ?? {}));
        const hasMisfiled = Object.keys(unknownFields).some((k) => declaredFields.has(k));
        if (hasMisfiled) {
          const { queueSchemaLagRepair } = await import("./services/schema_lag_repair.js");
          queueSchemaLagRepair(entityType, userId).catch(() => {
            /* best-effort */
          });
        }
      }

      // Create observation directly (no interpretation_id).
      // Use fieldsForObservation so date-like unknowns are in the observation and thus
      // in the snapshot and timeline, even when not in the schema yet.
      const observationId = generateObservationId(
        storageResult.sourceId,
        null,
        entityId,
        fieldsForObservation
      );
      // Consistency fix: scope the existing-observation check to (id, user_id).
      // Without the user_id filter, a same-content observation written by a
      // different user (same observationId due to content-addressed hashing)
      // would cause this insert to be skipped, leaving the current user with
      // no observation despite store returning success (write/read gap).
      const { data: existingObservation, error: existingObservationError } =
        await findExistingObservation(observationId, userId, "id");

      if (existingObservationError) {
        throw new Error(
          `Failed to check existing observation ${observationId}: ${existingObservationError.message}`
        );
      }

      if (!existingObservation) {
        // Stamp agent attribution (Phase 1) so the Inspector can show the
        // writing agent for structured-store observations too.
        const { getCurrentAttribution: _structuredAttrib } =
          await import("./services/request_context.js");
        const { withDataOriginProvenance } = await import("./services/provenance_data_origin.js");
        const structuredAttribution = withDataOriginProvenance(
          _structuredAttrib(),
          dataOrigins?.[entityIndex]
        );
        const observedAt = new Date().toISOString();
        const { error: obsError } = await insertObservationRow(
          buildObservationRow({
            id: observationId,
            entity_id: entityId,
            entity_type: entityType,
            schema_version: schema?.schema_version || "1.0",
            source_id: storageResult.sourceId,
            interpretation_id: null, // No interpretation run for structured data
            observed_at: observedAt,
            specificity_score: 1.0, // Structured data has high specificity
            source_priority: sourcePriority, // Use provided priority (default 100)
            observation_source: observationSource ?? DEFAULT_OBSERVATION_SOURCE,
            source_peer_id: sourcePeerId || undefined,
            fields: fieldsForObservation,
            user_id: userId,
            identity_basis: resolverTrace.identityBasis,
            identity_rule: resolverTrace.identityRule,
            idempotency_key: idempotencyKey || undefined,
            provenance: structuredAttribution,
          })
        );

        if (obsError) {
          throw new Error(`Failed to create observation: ${obsError.message}`);
        }
        insertedObservationIds.add(observationId);
      }

      resolvedFieldsByIndex.set(
        createdEntities.length,
        fieldsToValidate as Record<string, unknown>
      );
      createdEntities.push({
        entityId,
        entityType,
        observationId,
        canonicalName: resolverTrace.canonicalName,
        resolverPath: resolverTrace.path,
        identityBasis: resolverTrace.identityBasis,
        identityRule: resolverTrace.identityRule,
        action: resolverTrace.action,
        // Issue #1840: an existing observation row means this store deduplicated
        // (no new observation was inserted). Surface it so callers can tell a
        // replay from a fresh write on the normal (non-idempotency-replay) path.
        deduplicated: Boolean(existingObservation),
        ...(resolverTrace.duplicateCandidates && resolverTrace.duplicateCandidates.length > 0
          ? { duplicateCandidates: resolverTrace.duplicateCandidates }
          : {}),
      });
    }

    // Compute and store snapshots for all entities
    const snapshotByEntityId = new Map<string, Record<string, unknown>>();
    // Issue #1839: capture each entity's prior and post-reduction snapshot so
    // the store_warnings loop below can detect a NULL_CLEARED_FIELD event (an
    // incoming null clearing a prior non-null value under highest_priority).
    const priorSnapshotByEntityId = new Map<string, Record<string, unknown>>();
    const newSnapshotByEntityId = new Map<string, Record<string, unknown>>();
    // #1963: auto-link may retract a stale reference-field edge when a field's
    // resolved target changes. A retraction *failure* must reach the caller —
    // otherwise a stale duplicate edge can survive while store reports success,
    // the exact silent-drift class this fix closes. Keyed by entity_id; the
    // store_warnings loop below emits these onto the response.
    const autoLinkRetractionByEntityId = new Map<
      string,
      {
        entity_type: string;
        retracted: number;
        retraction_failures: number;
        failed_target_entity_ids: string[];
        failed_retractions: Array<{
          field: string;
          relationship_type: string;
          target_entity_id: string;
        }>;
      }
    >();
    const { observationReducer } = await import("./reducers/observation_reducer.js");
    const { resolveOwnedObservations } = await import("./services/attachment_resolution.js");
    for (const createdEntity of createdEntities) {
      // Substrate events must not depend on the snapshot recompute: a new entity
      // has to announce itself with `entity.created` even when the snapshot
      // cannot be computed. `emitted` keeps this to one emission per entity.
      let storeEventsEmitted = false;
      let priorSnapshotForEvents: Record<string, unknown> = {};
      const emitStoreEventsOnce = (
        snapshotAfter: Record<string, unknown> | null,
        timestamp: string
      ) => {
        if (storeEventsEmitted || !insertedObservationIds.has(createdEntity.observationId)) {
          return;
        }
        storeEventsEmitted = true;
        emitStoreWriteEvents({
          user_id: userId,
          entity_id: createdEntity.entityId,
          entity_type: createdEntity.entityType,
          observation_id: createdEntity.observationId,
          timestamp,
          is_new_entity: createdEntity.action === "created",
          prior_snapshot: priorSnapshotForEvents,
          snapshot_after: snapshotAfter,
          source_id: storageResult.sourceId,
          idempotency_key: idempotencyKey,
          observation_source: observationSource ?? DEFAULT_OBSERVATION_SOURCE,
          source_peer_id: sourcePeerId ?? undefined,
        });
      };
      try {
        const { data: priorSnapRow } = await db
          .from("entity_snapshots")
          .select("snapshot")
          .eq("entity_id", createdEntity.entityId)
          .eq("user_id", userId)
          .maybeSingle();
        const priorSnapshot =
          (priorSnapRow?.snapshot as Record<string, unknown> | null | undefined) ?? {};
        priorSnapshotForEvents = priorSnapshot;
        priorSnapshotByEntityId.set(createdEntity.entityId, priorSnapshot);

        // #2343: the observations ATTACHED to this entity, through the
        // declared resolution layer (attachment_resolution.ts), scoped to the
        // current user so cross-user data does not bleed into this snapshot.
        // `null` means the id is redirected (a merge tombstone): it owns no
        // snapshot, so nothing is upserted under it. That is not an error for
        // the store caller — attaching an observation to a merged-away id is a
        // legitimate write; only the snapshot ownership question says no.
        let allObservations: unknown[] | null = null;
        try {
          allObservations = await resolveOwnedObservations(createdEntity.entityId, userId);
        } catch (err) {
          logger.error(
            `Failed to get observations for entity ${createdEntity.entityId}:`,
            err instanceof Error ? err.message : String(err)
          );
          // Whether the id was merged away is unknown. A new entity cannot be, so
          // it still announces itself; for an existing entity the entity event is
          // omitted rather than risk a phantom event under a tombstone id.
          if (createdEntity.action === "created") {
            emitStoreEventsOnce(null, new Date().toISOString());
          }
          continue;
        }
        if (allObservations === null) {
          logger.info(
            `[STORE] ${createdEntity.entityId} is redirected; no snapshot written under it.`
          );
          continue;
        }

        if (allObservations && allObservations.length > 0) {
          // Map database observations to reducer's expected format
          const mappedObservations = (allObservations as any[]).map((obs: any) => ({
            id: obs.id,
            entity_id: obs.entity_id,
            entity_type: obs.entity_type,
            schema_version: obs.schema_version,
            source_id: obs.source_id || "",
            observed_at: obs.observed_at,
            specificity_score: obs.specificity_score,
            source_priority: obs.source_priority,
            observation_source: obs.observation_source ?? undefined,
            fields: obs.fields,
            created_at: obs.created_at,
            user_id: obs.user_id,
            entity_lifecycle_kind: obs.entity_lifecycle_kind,
            entity_lifecycle_sequence: obs.entity_lifecycle_sequence,
            entity_lifecycle_target_id: obs.entity_lifecycle_target_id,
          }));

          // Compute snapshot
          const snapshot = await observationReducer.computeSnapshot(
            createdEntity.entityId,
            mappedObservations
          );

          if (!snapshot) {
            // Skip snapshot and timeline derivation, but still announce the write.
            emitStoreEventsOnce(null, new Date().toISOString());
            continue;
          }

          // Issue #1839: record the post-reduction snapshot before the embedding
          // upsert, so the NULL_CLEARED_FIELD warning's "field actually cleared"
          // check is independent of embedding availability.
          newSnapshotByEntityId.set(
            snapshot.entity_id,
            (snapshot.snapshot as Record<string, unknown>) || {}
          );

          const rowWithEmbedding = await prepareEntitySnapshotWithEmbedding({
            entity_id: snapshot.entity_id,
            entity_type: snapshot.entity_type,
            schema_version: snapshot.schema_version,
            snapshot: snapshot.snapshot,
            computed_at: snapshot.computed_at,
            observation_count: snapshot.observation_count,
            last_observation_at: snapshot.last_observation_at,
            provenance: snapshot.provenance,
            user_id: snapshot.user_id,
          });
          await upsertEntitySnapshotWithEmbedding(rowWithEmbedding);
          snapshotByEntityId.set(
            snapshot.entity_id,
            (snapshot.snapshot as Record<string, unknown>) || {}
          );

          const sameTypeInBatch = createdEntities.filter(
            (e) => e.entityType === createdEntity.entityType
          ).length;
          const { upsertTimelineEventsForEntitySnapshot } =
            await import("./services/timeline_events.js");
          let timelineSchema: SchemaDefinition | null = null;
          try {
            const { schemaRegistry } = await import("./services/schema_registry.js");
            const entry = await schemaRegistry.loadActiveSchema(
              snapshot.entity_type,
              snapshot.user_id || userId
            );
            timelineSchema = entry?.schema_definition ?? null;
          } catch {
            timelineSchema = null;
          }
          await upsertTimelineEventsForEntitySnapshot({
            entityType: snapshot.entity_type,
            entityId: snapshot.entity_id,
            sourceId: storageResult.sourceId,
            userId: snapshot.user_id || userId,
            snapshot: (snapshot.snapshot as Record<string, unknown>) || {},
            sameTypeInSourceBatch: sameTypeInBatch,
            schema: timelineSchema,
          });

          // This path fetches through the attachment-resolution seam (#2343)
          // but still computes and upserts the snapshot inline rather than via
          // recomputeSnapshot(), because it also derives embeddings, timeline
          // events with batch counts, and change events. So it must re-derive
          // the entity-level canonical_name itself. Without this, a corrective
          // observation (e.g.
          // stripping an emoji from `name` via target_id) updates the snapshot
          // while entities.canonical_name stays frozen at its creation value —
          // and canonical_name is what entity lists and search display.
          // Non-fatal by design: a store must not fail over a display name.
          try {
            const { maybeRederiveCanonicalName } =
              await import("./services/snapshot_computation.js");
            await maybeRederiveCanonicalName({
              entityId: snapshot.entity_id,
              entityType: snapshot.entity_type,
              userId: snapshot.user_id || userId,
              snapshot: (snapshot.snapshot as Record<string, unknown>) || {},
              schema: timelineSchema,
            });
          } catch (err) {
            logger.warn(
              `[STORE] Failed to re-derive canonical_name for ${snapshot.entity_id}: ` +
                (err instanceof Error ? err.message : String(err))
            );
          }

          const newSnapshot =
            (snapshot.snapshot as Record<string, unknown> | null | undefined) ?? {};
          const emitTs = snapshot.computed_at || new Date().toISOString();
          emitStoreEventsOnce(newSnapshot, emitTs);

          // Schema-driven auto-linking of reference_fields → typed edges.
          if (timelineSchema?.reference_fields?.length) {
            try {
              const { autoLinkReferenceFields } =
                await import("./services/schema_reference_linking.js");
              const autoLinkResult = await autoLinkReferenceFields({
                entityId: snapshot.entity_id,
                entityType: snapshot.entity_type,
                fields: (snapshot.snapshot as Record<string, unknown>) || {},
                schema: timelineSchema,
                userId: snapshot.user_id || userId,
                sourceId: storageResult.sourceId,
                commit,
              });
              if (autoLinkResult.retracted > 0 || autoLinkResult.retraction_failures > 0) {
                autoLinkRetractionByEntityId.set(snapshot.entity_id, {
                  entity_type: snapshot.entity_type,
                  retracted: autoLinkResult.retracted,
                  retraction_failures: autoLinkResult.retraction_failures,
                  failed_target_entity_ids: autoLinkResult.failed_retraction_target_entity_ids,
                  failed_retractions: autoLinkResult.failed_retractions,
                });
              }
            } catch (linkErr) {
              logger.warn(
                `[STORE] Auto-link reference fields failed for ` +
                  `${snapshot.entity_type}/${snapshot.entity_id}: ` +
                  (linkErr instanceof Error ? linkErr.message : String(linkErr))
              );
            }
          }
        }
      } catch (error) {
        logger.error(
          `Failed to compute snapshot for entity ${createdEntity.entityId}:`,
          error instanceof Error ? error.message : "Unknown error"
        );
        emitStoreEventsOnce(null, new Date().toISOString());
      }
      // Empty observation set: nothing to snapshot, but the observation was written.
      emitStoreEventsOnce(null, new Date().toISOString());
    }

    // Create relationships between just-created entities when requested (e.g. one-call chat: message PART_OF conversation).
    // Each relationship is created independently: one that cannot be created
    // is reported in relationships_refused and the rest proceed.
    const relationshipsCreated: StoreRelationshipCreated[] = [];
    const relationshipsRefused: StoreRelationshipRefused[] = [];
    if (relationships?.length) {
      const { relationshipsService } = await import("./services/relationships.js");
      const entityIds = createdEntities.map((e) => e.entityId);
      for (const [relIndex, rel] of relationships.entries()) {
        const sourceEntityId =
          typeof rel.source_entity_id === "string"
            ? rel.source_entity_id
            : typeof rel.source_index === "number"
              ? entityIds[rel.source_index]
              : undefined;
        const targetEntityId =
          typeof rel.target_entity_id === "string"
            ? rel.target_entity_id
            : typeof rel.target_index === "number"
              ? entityIds[rel.target_index]
              : undefined;
        if (!sourceEntityId || !targetEntityId) {
          logger.warn(
            `store_structured: relationship reference out of range or missing ` +
              `(source=${"source_index" in rel ? rel.source_index : rel.source_entity_id}, ` +
              `target=${"target_index" in rel ? rel.target_index : rel.target_entity_id}, ` +
              `entities.length=${entityIds.length}); skipping`
          );
          relationshipsRefused.push(
            unresolvedRelationshipRefusal(relIndex, rel, sourceEntityId, targetEntityId)
          );
          continue;
        }
        try {
          await relationshipsService.createRelationship({
            relationship_type: rel.relationship_type as RelationshipType,
            source_entity_id: sourceEntityId,
            target_entity_id: targetEntityId,
            source_id: storageResult.sourceId,
            metadata: rel.metadata ?? {},
            user_id: userId,
          });
          relationshipsCreated.push({
            relationship_type: rel.relationship_type,
            source_entity_id: sourceEntityId,
            target_entity_id: targetEntityId,
          });
        } catch (relError) {
          logger.warn(
            `store_structured: failed to create relationship ${rel.relationship_type} ${sourceEntityId} -> ${targetEntityId}:`,
            relError instanceof Error ? relError.message : String(relError)
          );
          relationshipsRefused.push(
            relationshipRefusalFromError(relIndex, rel, sourceEntityId, targetEntityId, relError)
          );
        }
      }
    }

    // Get related entities and relationships for all created entities
    const relatedData = await this.getRelatedEntitiesAndRelationships(
      createdEntities.map((e) => e.entityId),
      userId,
      { includeSnapshots: options.includeRelatedSnapshots }
    );

    // Schema-driven store_warnings: non-blocking warnings declared in the schema
    // when none of the listed fields are present in the observation payload.
    // Schema-agnostic — no per-type branches; the schema drives it.
    const schemaStoreWarnings: Array<{
      code: string;
      message: string;
      observation_index: number;
      entity_type: string;
      entity_id: string;
      // Optional structured payload for codes whose remediation needs machine-
      // readable fields (e.g. AUTO_LINK_RETRACTION_FAILED lists the stale edges
      // to delete_relationship). Omitted by codes that carry no extra data.
      details?: Record<string, unknown>;
    }> = [];
    // Issue #1559: surface a non-fatal signal when a stored observation omits a
    // field its schema marks `required: true`. Mirror of the unknown_fields
    // contract — the write is accepted; the caller repairs in-turn via correct().
    const requiredFieldsMissing: Array<{
      entity_type: string;
      field: string;
      observation_index: number;
    }> = [];
    // Issue #1549: the unknown_fields hint must reflect whether the flagged
    // schema(s) actually support update_schema_incremental (requires
    // canonical_name_fields). Track it so the batch hint names the working path.
    let anyUnknownFieldSchemaHasIdentityConfig = false;
    for (let i = 0; i < createdEntities.length; i++) {
      const e = createdEntities[i];
      const entityFields = resolvedFieldsByIndex.get(i) ?? {};
      let schemaEntry;
      try {
        schemaEntry = await schemaRegistry.loadActiveSchema(e.entityType, userId);
      } catch {
        // Best-effort; never block store on registry IO failure.
      }
      const schemaDef = schemaEntry?.schema_definition;
      const storeWarningRules = schemaDef?.store_warnings;
      if (storeWarningRules?.length) {
        for (const rule of storeWarningRules) {
          // Never inline the condition check here: a rule shape the evaluator
          // does not understand must yield a warning, never a throw. A thrown
          // TypeError from an advisory rule surfaced as DB_QUERY_FAILED and
          // made whole entity types unwritable (#2165, #2170).
          const evaluation = evaluateStoreWarningRule(rule, entityFields);
          if (evaluation.fired) {
            schemaStoreWarnings.push({
              code: evaluation.code,
              message: evaluation.message,
              observation_index: i,
              entity_type: e.entityType,
              entity_id: e.entityId,
            });
          }
        }
      }

      // Schema-driven content_field warning: when a schema declares
      // `content_field`, emit MISSING_CONTENT_FIELD if the stored payload
      // omits that field or leaves it empty. See issue #949.
      const contentField = schemaDef?.content_field;
      if (contentField) {
        const value = entityFields[contentField];
        const isMissing =
          value === undefined || value === null || (typeof value === "string" && value === "");
        if (isMissing) {
          schemaStoreWarnings.push({
            code: "MISSING_CONTENT_FIELD",
            message:
              `${e.entityType} stored without its primary content field "${contentField}". ` +
              "For document-derived entities, include the full original markdown/prose " +
              "in this field; structured fields complement it but do not replace it.",
            observation_index: i,
            entity_type: e.entityType,
            entity_id: e.entityId,
          });
        }
      }

      const schemaFieldDefs = schemaDef?.fields;
      if (schemaFieldDefs) {
        const declaredFieldNames = new Set(Object.keys(schemaFieldDefs));
        let entityHadUnknown = false;

        // Issue #1552: emit a per-field UNKNOWN_FIELD store_warning for each
        // undeclared field present on this entity. Driven by the batch
        // unknownFieldNamesSet (the authoritative source for the top-level
        // unknown_fields[] list) intersected with this entity's payload, so the
        // store_warning entries stay consistent with the top-level list (hoisted
        // identity fields and date-like unknowns promoted to the observation are
        // already excluded from that set and so are not re-flagged here).
        for (const key of Object.keys(entityFields)) {
          if (NON_SCHEMA_META_KEYS.has(key)) continue;
          if (entityFields[key] === undefined) continue;
          if (declaredFieldNames.has(key)) continue;
          if (!unknownFieldNamesSet.has(key)) continue;
          entityHadUnknown = true;
          schemaStoreWarnings.push({
            code: "UNKNOWN_FIELD",
            message:
              `${e.entityType} stored with field "${key}" that is not declared on its ` +
              "active schema. The value is preserved on the observation but excluded from " +
              "the entity snapshot until the field is added to the schema.",
            observation_index: i,
            entity_type: e.entityType,
            entity_id: e.entityId,
          });
        }

        if (
          entityHadUnknown &&
          Array.isArray(schemaDef?.canonical_name_fields) &&
          schemaDef.canonical_name_fields.length > 0
        ) {
          anyUnknownFieldSchemaHasIdentityConfig = true;
        }

        // Issue #1559: missing required fields.
        for (const [fieldName, fieldDef] of Object.entries(schemaFieldDefs)) {
          if (fieldName === "schema_version") continue;
          if (!fieldDef?.required) continue;
          const value = entityFields[fieldName];
          const isMissing =
            value === undefined || value === null || (typeof value === "string" && value === "");
          if (isMissing) {
            requiredFieldsMissing.push({
              entity_type: e.entityType,
              field: fieldName,
              observation_index: i,
            });
            schemaStoreWarnings.push({
              code: "MISSING_REQUIRED_FIELD",
              message:
                `${e.entityType} stored without required field "${fieldName}". The schema marks ` +
                "this field required; the write was accepted but the entity is incomplete. " +
                "Use correct() to supply the missing field.",
              observation_index: i,
              entity_type: e.entityType,
              entity_id: e.entityId,
            });
          }
        }
      }

      // Write-time constraint violations in "warn" mode (#1756): emit
      // CONSTRAINT_VIOLATION entries collected during the entity-processing loop.
      const warnViolations = constraintViolationsByIndex.get(i);
      if (warnViolations?.length) {
        for (const v of warnViolations) {
          schemaStoreWarnings.push({
            code: "CONSTRAINT_VIOLATION",
            message: `${e.entityType} field "${v.field}" failed constraint "${v.constraint}": ${v.message}`,
            observation_index: i,
            entity_type: e.entityType,
            entity_id: e.entityId,
          });
        }
      }

      // Issue #1755: SOURCE_PRIORITY_IGNORED — non-blocking advisory warning
      // when the caller sets a non-default source_priority but none of the
      // fields being written will actually honour it. This happens when every
      // field's merge policy is `last_write` (the auto-discovered-schema
      // default) or `merge_array` — both ignore source_priority entirely.
      // The warning is emitted regardless of whether the entity has a
      // registered schema (no schema → all fields effectively last_write).
      {
        const { buildSourcePriorityIgnoredWarning } =
          await import("./services/source_priority_warning.js");
        const spWarn = buildSourcePriorityIgnoredWarning({
          sourcePriority,
          writtenFields: entityFields,
          mergePolicies: schemaEntry?.reducer_config?.merge_policies,
          observationIndex: i,
          entityType: e.entityType,
          entityId: e.entityId,
        });
        if (spWarn) schemaStoreWarnings.push(spWarn);

        // Issue #1838: SOURCE_PRIORITY_ESCALATION — mirror-image advisory. A
        // write at the DEFAULT source_priority (100) into a `highest_priority`
        // field silently OUTRANKS any prior observation written with an
        // explicit lower priority. Non-blocking; reuses the same import.
        const { buildSourcePriorityEscalationWarning } =
          await import("./services/source_priority_warning.js");
        const spEsc = buildSourcePriorityEscalationWarning({
          sourcePriority,
          writtenFields: entityFields,
          mergePolicies: schemaEntry?.reducer_config?.merge_policies,
          observationIndex: i,
          entityType: e.entityType,
          entityId: e.entityId,
        });
        if (spEsc) schemaStoreWarnings.push(spEsc);
      }

      // Issue #1839: NULL_CLEARED_FIELD — non-blocking advisory warning when an
      // incoming null clears a prior non-null value under a `highest_priority`
      // field. The clear is by design (null is an explicit tombstone), but it
      // is silent today; this surfaces the data-loss vector. Warn-only: no
      // change to snapshot computation or clearing semantics.
      {
        const mergePolicies = schemaEntry?.reducer_config?.merge_policies;
        if (mergePolicies) {
          const priorSnapshot = priorSnapshotByEntityId.get(e.entityId) ?? {};
          const newSnapshot = newSnapshotByEntityId.get(e.entityId) ?? {};
          const { buildNullClearedFieldWarning } =
            await import("./services/null_cleared_field_warning.js");
          for (const field of Object.keys(entityFields)) {
            const nullWarn = buildNullClearedFieldWarning({
              field,
              strategy: mergePolicies[field]?.strategy,
              prior_value: priorSnapshot[field],
              incoming_value: entityFields[field],
              new_value: newSnapshot[field],
              observation_index: i,
              entity_type: e.entityType,
              entity_id: e.entityId,
            });
            if (nullWarn) schemaStoreWarnings.push(nullWarn);
          }
        }
      }
    }

    // #2241: OBSERVATION_SOURCE_OMITTED — the request did not say what kind of
    // write this was, so every observation was stored as `unspecified`. Judged
    // on the raw request value (an explicit `unspecified` does not warn) and
    // emitted once per request, because observation_source is request-scoped.
    {
      const { buildObservationSourceOmittedWarning } =
        await import("./services/observation_source_warning.js");
      const first = createdEntities[0];
      const obsSourceWarn = buildObservationSourceOmittedWarning({
        rawObservationSource: observationSource,
        firstStored: first
          ? { observation_index: 0, entity_type: first.entityType, entity_id: first.entityId }
          : undefined,
      });
      if (obsSourceWarn) schemaStoreWarnings.push(obsSourceWarn);
    }

    // #1963: surface auto-link edge retractions on the MCP store response so a
    // retraction — and especially a retraction *failure* — is never silent. A
    // failure means a superseded reference-field edge may still be live despite
    // store reporting success.
    for (let i = 0; i < createdEntities.length; i++) {
      const rec = autoLinkRetractionByEntityId.get(createdEntities[i].entityId);
      if (!rec) continue;
      if (rec.retraction_failures > 0) {
        schemaStoreWarnings.push({
          code: "AUTO_LINK_RETRACTION_FAILED",
          message:
            `Auto-link retraction failed for ${rec.retraction_failures} stale ` +
            `reference-field edge(s) on ${rec.entity_type}/${createdEntities[i].entityId}. ` +
            `A superseded edge (e.g. a prior works_at) may still be live even though ` +
            `the store succeeded. To clean up, call delete_relationship for each stale ` +
            `edge in details.stale_edges, or re-run the store.`,
          observation_index: i,
          entity_type: rec.entity_type,
          entity_id: createdEntities[i].entityId,
          details: {
            stale_edges: rec.failed_retractions.map((f) => ({
              source_entity_id: createdEntities[i].entityId,
              target_entity_id: f.target_entity_id,
              relationship_type: f.relationship_type,
              field_name: f.field,
            })),
          },
        });
      } else if (rec.retracted > 0) {
        schemaStoreWarnings.push({
          code: "AUTO_LINK_EDGE_RETRACTED",
          message:
            `Retracted ${rec.retracted} stale auto-linked reference-field edge(s) on ` +
            `${rec.entity_type}/${createdEntities[i].entityId} because the field's ` +
            `resolved target changed (#1963).`,
          observation_index: i,
          entity_type: rec.entity_type,
          entity_id: createdEntities[i].entityId,
        });
      }
    }

    // Issue #1549: conditional unknown_fields hint. update_schema_incremental
    // requires canonical_name_fields, else it dead-ends on
    // ERR_SCHEMA_MISSING_IDENTITY_CONFIG. Only prescribe it when at least one
    // flagged schema has identity config; otherwise point at the path that works.
    const unknownFieldsHint =
      unknownFieldsCount === 0
        ? undefined
        : anyUnknownFieldSchemaHasIdentityConfig
          ? "Undeclared fields are preserved on the observation but excluded from the entity " +
            "snapshot. To promote them, call update_schema_incremental to add the fields, then " +
            "set migrate_existing: true to backfill existing observations. If an existing " +
            "declared field already fits the data, prefer correct()-ing into that field instead."
          : "Undeclared fields are preserved on the observation but excluded from the entity " +
            "snapshot. This schema has no canonical_name_fields, so update_schema_incremental " +
            "would fail with ERR_SCHEMA_MISSING_IDENTITY_CONFIG. Instead: correct() the data into " +
            "an already-declared field (use describe_entity_type to see declared fields), or call " +
            "register_schema with a new version that adds the field.";
    // FU-2026-05-001: conversation_message_count.
    // When a conversation_message entity was created/updated in this request,
    // resolve its PART_OF target conversation and count sibling
    // conversation_messages so neotoma_turn_summary (FU-2026-05-002) can
    // populate `msg N/M` without an extra retrieval round-trip.
    let conversationMessageCount: number | null = null;
    try {
      const conversationMessageEntityIds = createdEntities
        .filter((e) => e.entityType === "conversation_message")
        .map((e) => e.entityId);
      if (conversationMessageEntityIds.length > 0) {
        const { data: partOfRows } = await db
          .from("relationship_snapshots")
          .select("target_entity_id")
          .eq("user_id", userId)
          .eq("relationship_type", "PART_OF")
          .in("source_entity_id", conversationMessageEntityIds);
        const conversationIds: string[] = [];
        for (const row of (partOfRows ?? []) as Array<{ target_entity_id?: string | null }>) {
          if (typeof row.target_entity_id === "string" && row.target_entity_id.length > 0) {
            conversationIds.push(row.target_entity_id);
          }
        }
        const uniqueConversationIds = Array.from(new Set(conversationIds));
        if (uniqueConversationIds.length > 0) {
          const { data: siblingRows } = await db
            .from("relationship_snapshots")
            .select("source_entity_id")
            .eq("user_id", userId)
            .eq("relationship_type", "PART_OF")
            .in("target_entity_id", uniqueConversationIds);
          const siblingIds: string[] = [];
          for (const row of (siblingRows ?? []) as Array<{
            source_entity_id?: string | null;
          }>) {
            if (typeof row.source_entity_id === "string" && row.source_entity_id.length > 0) {
              siblingIds.push(row.source_entity_id);
            }
          }
          const uniqueSiblingIds = Array.from(new Set(siblingIds));
          if (uniqueSiblingIds.length > 0) {
            const { count } = await db
              .from("entity_snapshots")
              .select("entity_id", { count: "exact", head: true })
              .eq("user_id", userId)
              .eq("entity_type", "conversation_message")
              .in("entity_id", uniqueSiblingIds);
            if (typeof count === "number") conversationMessageCount = count;
          }
        }
      }
    } catch (err) {
      logger.warn(
        `store: conversation_message_count computation failed: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }

    // Every observation and relationship is written; record it on the source so
    // a replay of this key knows the write finished (#2144).
    const { confirmStoreWriteComplete, storeWriteCompletionResponseFields } =
      await import("./services/store_write_state.js");
    const storeWriteCompletion = await confirmStoreWriteComplete(storageResult.sourceId, userId);

    return this.buildTextResponse({
      source_id: storageResult.sourceId,
      entities: createdEntities.map((e, idx) => ({
        observation_index: idx,
        entity_id: e.entityId,
        entity_type: e.entityType,
        observation_id: e.observationId,
        action: e.action,
        canonical_name: e.canonicalName,
        resolver_path: e.resolverPath,
        identity_basis: e.identityBasis,
        identity_rule: e.identityRule,
        entity_snapshot_after: snapshotByEntityId.get(e.entityId) ?? null,
        deduplicated: e.deduplicated,
        ...(e.duplicateCandidates && e.duplicateCandidates.length > 0
          ? {
              prefix_duplicate_candidates: e.duplicateCandidates.map((c) => ({
                code: c.code,
                entity_type: c.entityType,
                candidate_entity_id: c.candidateEntityId,
                candidate_canonical_name: c.candidateCanonicalName,
                ...(c.truncated ? { truncated: c.truncated, matched_count: c.matched_count } : {}),
              })),
            }
          : {}),
      })),
      unknown_fields_count: unknownFieldsCount,
      unknown_fields: Array.from(unknownFieldNamesSet).sort(),
      ...(unknownFieldsHint ? { hint: unknownFieldsHint } : {}),
      ...(requiredFieldsMissing.length > 0
        ? { required_fields_missing: requiredFieldsMissing }
        : {}),
      ...(conversationMessageCount !== null
        ? { conversation_message_count: conversationMessageCount }
        : {}),
      related_entities: relatedData.entities,
      related_relationships: relatedData.relationships,
      relationships_created: relationshipsCreated,
      ...storeRelationshipResponseFields(relationships, relationshipsRefused),
      ...storeWriteCompletionResponseFields(storeWriteCompletion, {
        hasInterpretation: false,
        hasIdempotencyKey: Boolean(idempotencyKey),
      }),
      ...(schemaStoreWarnings.length > 0 ? { store_warnings: schemaStoreWarnings } : {}),
    });
  }

  // FU-125: MCP correct() Tool
  private async correctTransaction(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const { applyCorrectionTransaction, CorrectionTransactionError } =
      await import("./services/correction_transaction.js");
    const body =
      args as import("./services/correction_transaction.js").CorrectionTransactionOptions;
    const userId = this.getAuthenticatedUserId(body?.user_id);
    try {
      assertFilterablePreconditions(body);
      return this.buildTextResponse(await applyCorrectionTransaction({ ...body, user_id: userId }));
    } catch (error) {
      if (error instanceof CorrectionTransactionError)
        throw new McpError(ErrorCode.InvalidParams, error.message, {
          code: error.code,
          hint: "Read current entity snapshots and resolve conflicts; retry an uncertain request with exactly the original payload and key.",
        });
      throw error;
    }
  }

  private async correct(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = CorrectEntityRequestSchema.parse(args);

    // Use authenticated user_id, validate if provided
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    // Capability scoping + governance guard for the correct op. Mirrors the
    // HTTP `/correct` handler in actions.ts so an AAuth-admitted MCP session
    // is limited to the (correct, entity_type) pairs on its grant and cannot
    // correct protected governance state it was not granted. No-op for
    // non-admitted callers.
    {
      const { enforceAgentCapability, contextFromAgentIdentity } =
        await import("./services/agent_capabilities.js");
      const { assertCanWriteProtectedBatch } = await import("./services/protected_entity_types.js");
      const { getCurrentAgentIdentity, getCurrentAAuthAdmission } =
        await import("./services/request_context.js");
      const correctCtx = contextFromAgentIdentity(getCurrentAgentIdentity());
      if (correctCtx) {
        enforceAgentCapability("correct", [parsed.entity_type], correctCtx);
      }
      assertCanWriteProtectedBatch({
        entity_types: [parsed.entity_type],
        op: "correct",
        identity: getCurrentAgentIdentity(),
        admission: getCurrentAAuthAdmission(),
      });
    }

    // Validate entity ownership
    const { data: entity, error: entityError } = await db
      .from("entities")
      .select("*")
      .eq("id", parsed.entity_id)
      .eq("user_id", userId)
      .single();

    if (entityError || !entity) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Entity not found or not owned by user: ${parsed.entity_id}`
      );
    }

    const {
      createCorrection,
      resolveCorrectionSchema,
      buildCorrectionResponse,
      CorrectionSchemaNotFoundError,
      CorrectionEntityTypeMismatchError,
      CorrectionIdempotencyMismatchError,
      FieldVersionConflictError,
      createCorrectionWithVersionPrecondition,
    } = await import("./services/correction.js");

    // Issue #1540: resolve the schema and determine whether `field` is declared
    // via the shared helper, so the HTTP /correct handler cannot diverge. A
    // schema-registry IO failure propagates here (not coerced to "declared");
    // a missing schema throws CorrectionSchemaNotFoundError. A field not
    // declared on the schema is no longer rejected — store()'s append path is
    // mirrored: the correction is accepted, the value is preserved on the
    // observation and routed to raw_fragments, but the reducer projects only
    // declared fields so the value does not surface in the snapshot until the
    // field is added to the schema. The response carries `unknown_field: true`.
    let schemaVersion: string;
    let isUnknownField: boolean;
    try {
      ({ schemaVersion, isUnknownField } = await resolveCorrectionSchema(
        parsed.entity_type,
        parsed.field,
        userId
      ));
    } catch (schemaErr) {
      if (schemaErr instanceof CorrectionSchemaNotFoundError) {
        throw new McpError(ErrorCode.InvalidParams, schemaErr.message);
      }
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to resolve schema for correction: ${
          schemaErr instanceof Error ? schemaErr.message : String(schemaErr)
        }`
      );
    }

    try {
      const correctionParams = {
        entity_id: parsed.entity_id,
        entity_type: parsed.entity_type,
        field: parsed.field,
        value: parsed.value,
        schema_version: schemaVersion,
        user_id: userId,
        idempotency_key: parsed.idempotency_key,
      };
      const result =
        typeof parsed.expected_version === "string"
          ? await createCorrectionWithVersionPrecondition({
              ...correctionParams,
              expected_version: parsed.expected_version,
              overwrite: parsed.overwrite,
            })
          : await createCorrection(correctionParams);

      if (isUnknownField) {
        // Best-effort raw_fragments mirror (parity with the store interpretation
        // path). Never fail the correction if the fragment write fails — the
        // observation is the durable record.
        try {
          const { storeFragment } = await import("./services/raw_fragments.js");
          await storeFragment({
            sourceId: result.observation_id,
            userId,
            entityId: parsed.entity_id,
            entityType: parsed.entity_type,
            schemaVersion: schemaVersion,
            key: parsed.field,
            value: parsed.value,
            reason: "unknown_field",
          });
        } catch (fragErr) {
          logger.warn(
            `[correct] raw_fragments mirror failed for ${parsed.entity_type}.${parsed.field}: ${
              fragErr instanceof Error ? fragErr.message : String(fragErr)
            }`
          );
        }
      }

      return this.buildTextResponse(
        buildCorrectionResponse({
          observation_id: result.observation_id,
          entity_id: parsed.entity_id,
          entity_type: parsed.entity_type,
          field: parsed.field,
          value: result.value,
          isUnknownField,
          replayed: result.replayed,
          entity_version: result.entity_version,
        })
      );
    } catch (corrErr) {
      if (corrErr instanceof FieldVersionConflictError) {
        throw new McpError(ErrorCode.InvalidRequest, corrErr.message, {
          ...corrErr.toErrorEnvelope(),
          hint: "Re-read the entity snapshot and retry with its current entity_version as expected_version.",
        });
      }
      if (corrErr instanceof CorrectionIdempotencyMismatchError) {
        throw new McpError(ErrorCode.InvalidParams, corrErr.message, {
          code: corrErr.code,
          idempotency_key: corrErr.idempotencyKey,
          hint: "Use a new idempotency_key for a distinct correction payload.",
        });
      }
      if (corrErr instanceof CorrectionEntityTypeMismatchError) {
        throw new McpError(ErrorCode.InvalidParams, corrErr.message, {
          code: corrErr.code,
          entity_id: corrErr.entityId,
          supplied_entity_type: corrErr.suppliedEntityType,
          stored_entity_type: corrErr.storedEntityType,
        });
      }
      // A grant refusal keeps its capability_denied envelope (mapped centrally).
      if (corrErr instanceof AgentCapabilityError) throw corrErr;
      if (corrErr instanceof EntityOwnerConflictError) {
        // Re-throw as-is (not wrapped in McpError) so the outer MCP
        // dispatcher's EntityOwnerConflictError branch runs
        // `error.toErrorEnvelope()` and reports `entity_owner_conflict`
        // rather than a generic InternalError. In practice this entity was
        // already proven same-owner above before createCorrection ran; this
        // is defense in depth against a future call site skipping that check.
        throw corrErr;
      }
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to create correction: ${corrErr instanceof Error ? corrErr.message : String(corrErr)}`
      );
    }
  }

  // Waxwing ADR (ent_4b41bb83a4faf4428a73bfc8): patch_array_item — atomic
  // keyed-item patch for structured array fields. Sibling of correct(); see
  // src/services/array_item_patch.ts for the mechanism and openapi.yaml for
  // the contract shared with the HTTP /patch_array_item handler.
  private async patchArrayItem(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = PatchArrayItemRequestSchema.parse(args);
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    try {
      const { loadArrayItemPatchTarget, patchArrayItem } =
        await import("./services/array_item_patch.js");
      const target = await loadArrayItemPatchTarget({
        entityId: parsed.entity_id,
        userId,
        suppliedEntityType: parsed.entity_type,
      });

      const { enforceAgentCapability, contextFromAgentIdentity } =
        await import("./services/agent_capabilities.js");
      const { assertCanWriteProtectedBatch } = await import("./services/protected_entity_types.js");
      const { getCurrentAgentIdentity, getCurrentAAuthAdmission } =
        await import("./services/request_context.js");
      const patchCtx = contextFromAgentIdentity(getCurrentAgentIdentity());
      if (patchCtx) {
        enforceAgentCapability("correct", [target.entity_type], patchCtx);
      }
      assertCanWriteProtectedBatch({
        entity_types: [target.entity_type],
        op: "correct",
        identity: getCurrentAgentIdentity(),
        admission: getCurrentAAuthAdmission(),
      });

      const result = await patchArrayItem({
        entity_id: parsed.entity_id,
        entity_type: parsed.entity_type,
        user_id: userId,
        field: parsed.field,
        key_field: parsed.key_field,
        key_value: parsed.key_value,
        item: parsed.item as Record<string, unknown>,
        expected_item_version: parsed.expected_item_version,
        expected_item_absent: parsed.expected_item_absent,
        idempotency_key: parsed.idempotency_key,
      });

      if (result.status === "conflict") {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `Stale expected_item_version for ${parsed.entity_type}.${parsed.field}[${parsed.key_field}=${JSON.stringify(parsed.key_value)}]`,
          {
            code: "ERR_ARRAY_ITEM_CONFLICT",
            entity_id: result.entity_id,
            entity_type: result.entity_type,
            field: result.field,
            key_field: result.key_field,
            key_value: result.key_value,
            current_item: result.conflict?.current_item ?? null,
            current_item_version: result.conflict?.current_item_version ?? null,
            expected_item_version: result.conflict?.expected_item_version ?? null,
            expected_item_absent: parsed.expected_item_absent ?? false,
            hint: "Re-apply the intended change to current_item and retry with current_item_version as expected_item_version.",
          }
        );
      }

      return this.buildTextResponse({
        entity_id: result.entity_id,
        entity_type: result.entity_type,
        field: result.field,
        key_field: result.key_field,
        key_value: result.key_value,
        observation_id: result.observation_id,
        item: result.item,
        item_version: result.item_version,
        array_length: result.array_length,
        snapshot: result.snapshot,
        replayed: result.replayed ?? false,
      });
    } catch (patchErr) {
      if (patchErr instanceof McpError) throw patchErr;
      if (patchErr instanceof EntityOwnerConflictError) throw patchErr;
      if (patchErr instanceof AgentCapabilityError) throw patchErr;
      // Instance store-policy denials/unavailability: re-throw as-is (not
      // wrapped in McpError) so the outer executeTool dispatcher's dedicated
      // branches run `error.toErrorEnvelope()` and report the structured
      // denial/unavailable envelope instead of a generic InternalError.
      // patchArrayItem() writes through createCorrection exactly like
      // correct(), so it can be refused by the same instance-level policy.
      if (patchErr instanceof StorePolicyDeniedError) throw patchErr;
      if (patchErr instanceof StorePolicyUnavailableError) throw patchErr;
      {
        const { CorrectionIdempotencyMismatchError } = await import("./services/correction.js");
        if (patchErr instanceof CorrectionIdempotencyMismatchError) {
          throw new McpError(ErrorCode.InvalidParams, patchErr.message, {
            code: patchErr.code,
            idempotency_key: patchErr.idempotencyKey,
            hint: "Use a new idempotency_key for a distinct patch payload.",
          });
        }
      }
      {
        const {
          ArrayItemKeyFieldMismatchError,
          ArrayItemPolicyRequiredError,
          ArrayItemEntityTypeMismatchError,
        } = await import("./services/array_item_patch.js");
        if (
          patchErr instanceof ArrayItemKeyFieldMismatchError ||
          patchErr instanceof ArrayItemPolicyRequiredError ||
          patchErr instanceof ArrayItemEntityTypeMismatchError
        ) {
          throw new McpError(ErrorCode.InvalidParams, patchErr.message, patchErr.toErrorEnvelope());
        }
      }
      if (patchErr instanceof Error && patchErr.message.startsWith("Entity not found")) {
        throw new McpError(ErrorCode.InvalidParams, patchErr.message);
      }
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to patch array item: ${patchErr instanceof Error ? patchErr.message : String(patchErr)}`
      );
    }
  }

  // neotoma#1619: publish_rendered_page — one call from rendered_page to a
  // guest-accessible share URL.
  private async handlePublishRenderedPage(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const a = (args ?? {}) as Record<string, unknown>;
    const userId = this.getAuthenticatedUserId(
      typeof a.user_id === "string" ? a.user_id : undefined
    );

    // Agent grants: publishing mints a guest_access_token for the page (a new
    // page is also stored as a rendered_page, checked by the store below).
    assertCurrentAgentMay("store", ["guest_access_token"]);

    const { publishRenderedPage, PublishRenderedPageError } =
      await import("./services/rendered_page/publish.js");

    try {
      const result = await publishRenderedPage(
        {
          entityId: typeof a.entity_id === "string" ? a.entity_id : undefined,
          title: typeof a.title === "string" ? a.title : undefined,
          htmlBody: typeof a.html_body === "string" ? a.html_body : undefined,
          customCss: typeof a.custom_css === "string" ? a.custom_css : undefined,
          metaDescription: typeof a.meta_description === "string" ? a.meta_description : undefined,
          idempotencyKey: typeof a.idempotency_key === "string" ? a.idempotency_key : undefined,
          userId,
        },
        // create callback: reuse the structured-store append path so the new
        // rendered_page lands with full provenance and object-safe fields.
        async (fields) => {
          const entity: Record<string, unknown> = {
            entity_type: "rendered_page",
            title: fields.title,
            html_body: fields.html_body,
          };
          if (fields.custom_css !== undefined) entity.custom_css = fields.custom_css;
          if (fields.meta_description !== undefined)
            entity.meta_description = fields.meta_description;

          const response = await this.storeStructuredInternal(
            fields.userId,
            [entity],
            100,
            fields.idempotencyKey
          );
          const text = response.content?.[0]?.text ?? "{}";
          const parsed = JSON.parse(text) as {
            entities?: Array<{ entity_id?: string }>;
          };
          const newId = parsed.entities?.[0]?.entity_id;
          if (!newId) {
            throw new Error("Failed to create rendered_page: no entity_id returned from store.");
          }
          return newId;
        }
      );

      return this.buildTextResponse(result);
    } catch (err) {
      if (err instanceof PublishRenderedPageError) {
        // Structured envelope: stable code + optional hint/details, not prose in message.
        throw new McpError(ErrorCode.InvalidParams, err.message, {
          code: err.code,
          ...err.envelope,
        });
      }
      throw new McpError(ErrorCode.InternalError, err instanceof Error ? err.message : String(err));
    }
  }

  // FU-126: MCP merge_entities() Tool
  private async mergeEntities(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = MergeEntitiesRequestSchema.parse(args);
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    // Agent grants: `merge` on both entities' stored types, before any write
    // (outside the try below so a refusal keeps its capability_denied envelope).
    await assertCurrentAgentMayOnEntities("merge", userId, [
      parsed.from_entity_id,
      parsed.to_entity_id,
    ]);

    const {
      mergeEntities: mergeEntitiesService,
      EntityNotFoundError,
      EntityAlreadyMergedError,
    } = await import("./services/entity_merge.js");

    try {
      const result = await mergeEntitiesService({
        fromEntityId: parsed.from_entity_id,
        toEntityId: parsed.to_entity_id,
        userId,
        mergeReason: parsed.merge_reason,
        mergedBy: "mcp",
      });

      return this.buildTextResponse({
        merge_id: result.merge_id,
        from_entity_id: parsed.from_entity_id,
        to_entity_id: parsed.to_entity_id,
        observations_moved: result.observations_moved,
        relationships_repointed: result.relationships_repointed,
        merged_at: result.merged_at,
        merge_reason: parsed.merge_reason,
      });
    } catch (err) {
      if (err instanceof EntityNotFoundError) {
        throw new McpError(ErrorCode.InvalidParams, err.message);
      }
      if (err instanceof EntityAlreadyMergedError) {
        throw new McpError(ErrorCode.InvalidParams, err.message);
      }
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to merge entities: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  // R5: MCP split_entity() Tool — inverse of merge_entities. Re-points a
  // predicate-selected subset of an entity's observations onto a new (or
  // pre-existing) entity to repair over-merges. Mirrors the HTTP
  // POST /entities/split handler in actions.ts and the mergeEntities() shape.
  private async splitEntity(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = SplitEntityRequestSchema.parse(args);
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    // Agent grants: `split` on the source's stored type, the new entity's type
    // and, when the split targets an existing entity, its stored type.
    await assertCurrentAgentMayOnEntities(
      "split",
      userId,
      [parsed.source_entity_id, parsed.new_entity.target_entity_id ?? ""],
      [parsed.new_entity.entity_type]
    );

    const {
      splitEntity: splitEntityService,
      EntityNotFoundError,
      EntityAlreadyMergedError,
      SplitPredicateMatchedNothingError,
      SplitPredicateMatchedAllError,
      IdempotencyMismatchError,
    } = await import("./services/entity_split.js");

    try {
      const result = await splitEntityService({
        sourceEntityId: parsed.source_entity_id,
        userId,
        predicate: parsed.predicate,
        newEntity: {
          entity_type: parsed.new_entity.entity_type,
          canonical_name: parsed.new_entity.canonical_name,
          target_entity_id: parsed.new_entity.target_entity_id,
        },
        idempotencyKey: parsed.idempotency_key,
        reason: parsed.reason,
        splitBy: "mcp",
      });

      return this.buildTextResponse({
        split_id: result.split_id,
        source_entity_id: result.source_entity_id,
        new_entity_id: result.new_entity_id,
        observations_moved: result.observations_moved,
        split_at: result.split_at,
        replayed: result.replayed,
        reason: parsed.reason,
      });
    } catch (err) {
      if (
        err instanceof EntityNotFoundError ||
        err instanceof EntityAlreadyMergedError ||
        err instanceof SplitPredicateMatchedNothingError ||
        err instanceof SplitPredicateMatchedAllError ||
        err instanceof IdempotencyMismatchError
      ) {
        throw new McpError(ErrorCode.InvalidParams, err.message);
      }
      if (err instanceof EntityOwnerConflictError) {
        throw new McpError(ErrorCode.InvalidRequest, err.message, err.toErrorEnvelope());
      }
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to split entity: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * MCP list_potential_duplicates: read-only fuzzy duplicate detector (R5).
   * Never auto-merges; returns ranked candidate pairs so an operator or agent
   * can invoke `merge_entities`.
   */
  private async listPotentialDuplicates(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const rawArgs = (args ?? {}) as {
      entity_type?: unknown;
      threshold?: unknown;
      limit?: unknown;
      user_id?: unknown;
    };
    const entityType = typeof rawArgs.entity_type === "string" ? rawArgs.entity_type : "";
    if (!entityType) {
      throw new McpError(ErrorCode.InvalidParams, "entity_type is required");
    }
    const userId = this.getAuthenticatedUserId(
      typeof rawArgs.user_id === "string" ? rawArgs.user_id : undefined
    );

    const threshold =
      typeof rawArgs.threshold === "number"
        ? rawArgs.threshold
        : typeof rawArgs.threshold === "string"
          ? Number(rawArgs.threshold)
          : undefined;
    if (threshold !== undefined && (Number.isNaN(threshold) || threshold <= 0 || threshold > 1)) {
      throw new McpError(ErrorCode.InvalidParams, "threshold must be a number in (0, 1]");
    }
    const limit =
      typeof rawArgs.limit === "number"
        ? rawArgs.limit
        : typeof rawArgs.limit === "string"
          ? Number(rawArgs.limit)
          : undefined;
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 1 || limit > 200)) {
      throw new McpError(ErrorCode.InvalidParams, "limit must be an integer in [1, 200]");
    }

    const { findDuplicateCandidates } = await import("./services/duplicate_detection.js");
    const candidates = await findDuplicateCandidates({
      entityType,
      userId,
      threshold,
      limit,
    });

    return this.buildTextResponse({
      candidates,
      entity_type: entityType,
      threshold: threshold ?? null,
    });
  }

  /** MCP delete_entity: delete an entity via deletion observation (immutable, reversible for audit) */
  private async deleteEntity(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = DeleteEntityRequestSchema.parse(args);
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    // Agent grants: `delete` on the stored type (and the type the request
    // names), before the deletion observation is written.
    await assertCurrentAgentMayOnEntities(
      "delete",
      userId,
      [parsed.entity_id],
      [parsed.entity_type]
    );

    const result = await softDeleteEntityService(
      parsed.entity_id,
      parsed.entity_type,
      userId,
      parsed.reason
    );

    if (!result.success) {
      throw new McpError(ErrorCode.InternalError, result.error ?? "Delete entity failed");
    }

    return this.buildTextResponse({
      success: true,
      entity_id: result.entity_id,
      observation_id: result.observation_id,
      message: "Entity deleted. Excluded from snapshots and default queries.",
    });
  }

  /** MCP delete_relationship: delete a relationship via deletion observation (immutable, reversible for audit) */
  private async deleteRelationship(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = DeleteRelationshipRequestSchema.parse(args);
    const userId = this.getAuthenticatedUserId(parsed.user_id);
    const relationshipKey = `${parsed.relationship_type}:${parsed.source_entity_id}:${parsed.target_entity_id}`;

    // Discovery guard (#277): mirrors the HTTP /delete_relationship handler.
    // Deletion requires the exact relationship_type between two entities, but a
    // caller who does not know the type can only guess. Without this check the
    // soft-delete silently "succeeds" by writing a deletion observation for an
    // edge that never existed, masking the gap. Verify a live (non-deleted)
    // relationship matches the supplied triple first; if not, raise a not-found
    // MCP error carrying the same structured discovery hint pointing to
    // `list_relationships`. The guard lives here (and in the HTTP handler)
    // rather than inside softDeleteRelationship because the GDPR bulk-deletion
    // path intentionally writes deletion tombstones for every observed edge.
    const { relationshipsService } = await import("./services/relationships.js");
    const liveRelationship = await relationshipsService.getRelationshipSnapshot(
      parsed.relationship_type,
      parsed.source_entity_id,
      parsed.target_entity_id,
      userId
    );
    if (!liveRelationship) {
      throw new McpError(
        ErrorCode.InvalidParams,
        "No live relationship matches the supplied relationship_type, source_entity_id, and target_entity_id.",
        {
          code: "RESOURCE_NOT_FOUND",
          relationship_type: parsed.relationship_type,
          source_entity_id: parsed.source_entity_id,
          target_entity_id: parsed.target_entity_id,
          hint:
            "Call list_relationships with source_entity_id and target_entity_id to discover the " +
            "relationship_type(s) between these two entities, then retry delete_relationship with " +
            "one of the returned types.",
        }
      );
    }

    // Deletion changes the same live edge state as creation and restoration.
    // Apply the shared relationship capability after the discovery guard and
    // before the deletion observation is written.
    const { enforceCurrentAgentRelationshipWrites } =
      await import("./services/relationship_write_capability.js");
    await enforceCurrentAgentRelationshipWrites({
      userId,
      relationships: [
        {
          relationship_type: parsed.relationship_type,
          source_entity_id: parsed.source_entity_id,
          target_entity_id: parsed.target_entity_id,
        },
      ],
    });

    const result = await softDeleteRelationshipService(
      relationshipKey,
      parsed.relationship_type,
      parsed.source_entity_id,
      parsed.target_entity_id,
      userId,
      parsed.reason
    );

    if (!result.success) {
      throw new McpError(ErrorCode.InternalError, result.error ?? "Delete relationship failed");
    }

    return this.buildTextResponse({
      success: true,
      relationship_key: result.entity_id,
      observation_id: result.observation_id,
      message: "Relationship deleted. Excluded from snapshots and default queries.",
    });
  }

  /** MCP restore_entity: restore a deleted entity via restoration observation (priority 1001, overrides deletion) */
  private async restoreEntity(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = RestoreEntityRequestSchema.parse(args);
    const userId = this.getAuthenticatedUserId(parsed.user_id);

    // Agent grants: `restore` on the stored type (and the type the request
    // names), before the restoration observation is written.
    await assertCurrentAgentMayOnEntities(
      "restore",
      userId,
      [parsed.entity_id],
      [parsed.entity_type]
    );

    const result = await restoreEntityService(
      parsed.entity_id,
      parsed.entity_type,
      userId,
      parsed.reason
    );

    if (!result.success) {
      if (result.not_found) {
        // Same response for a missing entity and another user's entity.
        throw new McpError(ErrorCode.InvalidParams, result.error ?? "Entity not found", {
          code: "RESOURCE_NOT_FOUND",
        });
      }
      throw new McpError(ErrorCode.InternalError, result.error ?? "Restore entity failed");
    }

    return this.buildTextResponse({
      success: true,
      entity_id: result.entity_id,
      observation_id: result.observation_id,
      message: "Entity restored. Now visible in snapshots and default queries.",
    });
  }

  /** MCP restore_relationship: restore a deleted relationship via an observation above prior edge priority */
  private async restoreRelationship(
    args: unknown
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = RestoreRelationshipRequestSchema.parse(args);
    const userId = this.getAuthenticatedUserId(parsed.user_id);
    const relationshipKey = `${parsed.relationship_type}:${parsed.source_entity_id}:${parsed.target_entity_id}`;

    let result: Awaited<ReturnType<typeof restoreRelationshipService>>;
    try {
      result = await restoreRelationshipService(
        relationshipKey,
        parsed.relationship_type,
        parsed.source_entity_id,
        parsed.target_entity_id,
        userId,
        parsed.reason
      );
    } catch (error) {
      if (error instanceof UnregisteredRelationshipTypeError) {
        throw new McpError(ErrorCode.InvalidParams, error.message, {
          code: error.code,
          relationship_type: error.relationshipType,
          hint: error.hint,
        });
      }
      throw error;
    }

    if (!result.success) {
      if (result.not_found) {
        // Restore only revives a relationship the caller already holds. A
        // missing relationship and another user's get the same response.
        throw new McpError(ErrorCode.InvalidParams, result.error ?? "Relationship not found", {
          code: "RESOURCE_NOT_FOUND",
        });
      }
      throw new McpError(ErrorCode.InternalError, result.error ?? "Restore relationship failed");
    }

    return this.buildTextResponse({
      success: true,
      relationship_key: result.entity_id,
      observation_id: result.observation_id,
      message: "Relationship restored. Now visible in snapshots and default queries.",
    });
  }

  /**
   * Parse resource URI into structured resource identifier with query parameters
   */
  private parseResourceUri(uri: string): {
    type: string;
    entityType?: string;
    entityId?: string;
    year?: string;
    month?: string;
    sourceId?: string;
    relationshipType?: string;
    queryParams?: {
      limit?: number;
      offset?: number;
      sort?: string;
      order?: "asc" | "desc";
      entity_type?: string;
      relationship_type?: string;
      user_id?: string;
    };
  } {
    if (uri.startsWith("ui://")) {
      const uriWithoutScheme = uri.substring("ui://".length);
      const [pathPart] = uriWithoutScheme.split("?");
      const [serverName, resourceName, extraSegment] = pathPart.split("/").filter(Boolean);
      if (serverName === "neotoma" && resourceName === "timeline_widget" && !extraSegment) {
        return { type: "ui_timeline_widget" };
      }
      if (serverName === "neotoma" && resourceName === "turn-summary" && !extraSegment) {
        return { type: "ui_turn_summary_widget" };
      }
      throw new McpError(ErrorCode.InvalidRequest, `Unrecognized UI resource URI format: ${uri}`);
    }

    // Validate scheme
    if (!uri.startsWith("neotoma://")) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `Invalid resource URI scheme. Expected 'neotoma://' or 'ui://', got: ${uri}`
      );
    }

    // Extract path and query string
    const uriWithoutScheme = uri.substring("neotoma://".length);
    const [pathPart, queryString] = uriWithoutScheme.split("?");
    const segments = pathPart.split("/").filter(Boolean);

    if (segments.length === 0) {
      throw new McpError(ErrorCode.InvalidRequest, "Invalid resource URI: no path specified");
    }

    // Parse query parameters if present
    let queryParams:
      | {
          limit?: number;
          offset?: number;
          sort?: string;
          order?: "asc" | "desc";
          entity_type?: string;
          relationship_type?: string;
          user_id?: string;
        }
      | undefined;

    if (queryString) {
      const params = new URLSearchParams(queryString);
      queryParams = {};

      // Parse limit (max 1000)
      if (params.has("limit")) {
        const limit = parseInt(params.get("limit")!, 10);
        if (!isNaN(limit) && limit > 0 && limit <= 1000) {
          queryParams.limit = limit;
        }
      }

      // Parse offset
      if (params.has("offset")) {
        const offset = parseInt(params.get("offset")!, 10);
        if (!isNaN(offset) && offset >= 0) {
          queryParams.offset = offset;
        }
      }

      // Parse sort field.
      //
      // SECURITY (advisory 2026-08-07-sort-by-order-by-sql-injection): the
      // resource-collection handlers (handleSourceCollection,
      // handleRelationshipCollection[All]) interpolate this value into an
      // ORDER BY via `.order(sortField)`. Validate it as a bare column
      // identifier at the source — mirroring the entity_queries.ts guard — so
      // these sinks do not rely solely on the sqlite adapter's fail-closed
      // backstop. A non-identifier value is dropped, so each handler falls back
      // to its safe default column rather than surfacing a raw SQLite error.
      if (params.has("sort")) {
        const requestedSort = params.get("sort")!;
        if (isValidSnapshotFieldName(requestedSort)) {
          queryParams.sort = requestedSort;
        }
      }

      // Parse order (asc/desc)
      if (params.has("order")) {
        const order = params.get("order")!.toLowerCase();
        if (order === "asc" || order === "desc") {
          queryParams.order = order;
        }
      }

      // Parse entity_type filter
      if (params.has("entity_type")) {
        queryParams.entity_type = params.get("entity_type")!;
      }

      // Parse relationship_type filter
      if (params.has("relationship_type")) {
        queryParams.relationship_type = params.get("relationship_type")!;
      }

      // Parse user_id filter (UUID format)
      if (params.has("user_id")) {
        const userId = params.get("user_id")!;
        // Validate UUID format
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (uuidRegex.test(userId)) {
          queryParams.user_id = userId;
        }
      }
    }

    // Parse based on first segment
    const [first, second, third] = segments;

    // entities (all entities)
    if (first === "entities" && !second) {
      return { type: "entity_collection_all", queryParams };
    }

    // entities/{entity_type}
    if (first === "entities" && second) {
      return { type: "entity_collection", entityType: second, queryParams };
    }

    // entity/{entity_id}
    if (first === "entity" && second && !third) {
      return { type: "entity", entityId: second };
    }

    // entity/{entity_id}/observations
    if (first === "entity" && second && third === "observations") {
      return { type: "entity_observations", entityId: second };
    }

    // entity/{entity_id}/relationships
    if (first === "entity" && second && third === "relationships") {
      return { type: "entity_relationships", entityId: second };
    }

    // relationships (all relationships)
    if (first === "relationships" && !second) {
      return { type: "relationship_collection_all", queryParams };
    }

    // relationships/{relationship_type}
    if (first === "relationships" && second) {
      return { type: "relationship_collection", relationshipType: second, queryParams };
    }

    // timeline/{year} or timeline/{year-month}
    if (first === "timeline" && second) {
      const timeMatch = second.match(/^(\d{4})(?:-(\d{2}))?$/);
      if (timeMatch) {
        const [, year, month] = timeMatch;
        if (month) {
          return { type: "timeline_month", year, month, queryParams };
        }
        return { type: "timeline_year", year, queryParams };
      }
      throw new McpError(
        ErrorCode.InvalidRequest,
        `Invalid timeline format. Expected YYYY or YYYY-MM, got: ${second}`
      );
    }

    // source/{source_id}
    if (first === "source" && second) {
      return { type: "source", sourceId: second, queryParams };
    }

    // sources
    if (first === "sources" && !second) {
      return { type: "source_collection", queryParams };
    }

    // entity_types
    if (first === "entity_types" && !second) {
      return { type: "entity_types" };
    }

    // ui/timeline_widget
    if (first === "ui" && second === "timeline_widget") {
      return { type: "ui_timeline_widget" };
    }

    throw new McpError(ErrorCode.InvalidRequest, `Unrecognized resource URI format: ${uri}`);
  }

  /**
   * Resource handler: Get all entities (generic collection)
   */
  private async handleEntityCollectionAll(queryParams?: {
    limit?: number;
    offset?: number;
    sort?: string;
    order?: "asc" | "desc";
    entity_type?: string;
    user_id?: string;
  }): Promise<any> {
    // Always the authenticated user; a user_id query param must match it.
    const userId = this.getAuthenticatedUserId(queryParams?.user_id);
    try {
      const { queryEntities } = await import("./services/entity_queries.js");

      // Apply query parameters
      const limit = queryParams?.limit || 100;
      const offset = queryParams?.offset || 0;
      const entityTypeFilter = queryParams?.entity_type;
      const scope = currentRetrieveScope({
        narrows: !entityTypeFilter,
        operation: "resources/read",
      });
      const allowedTypes = scope?.kind === "types" ? scope.types : undefined;

      // Get entities with filters
      const entities = await queryEntities({
        userId,
        entityType: entityTypeFilter,
        entityTypes: entityTypeFilter ? undefined : allowedTypes,
        includeMerged: false,
        limit,
        offset,
      });

      // Get total count and metadata
      let countQuery = db
        .from("entities")
        .select("*", { count: "exact", head: true })
        .is("merged_to_entity_id", null);

      if (userId) {
        countQuery = countQuery.eq("user_id", userId);
      }

      if (entityTypeFilter) {
        countQuery = countQuery.eq("entity_type", entityTypeFilter);
      } else if (allowedTypes) {
        countQuery = countQuery.in("entity_type", allowedTypes);
      }

      const { count, error: countError } = await countQuery;

      if (countError) {
        logger.warn("Failed to count entities:", countError);
      }

      // Get last_updated timestamp
      let latestQuery = db
        .from("entities")
        .select("updated_at, created_at")
        .is("merged_to_entity_id", null);

      if (userId) {
        latestQuery = latestQuery.eq("user_id", userId);
      }

      if (entityTypeFilter) {
        latestQuery = latestQuery.eq("entity_type", entityTypeFilter);
      } else if (allowedTypes) {
        latestQuery = latestQuery.in("entity_type", allowedTypes);
      }

      const { data: latestEntity } = await latestQuery
        .order("updated_at", { ascending: false })
        .limit(1)
        .single();

      return {
        type: "entity_collection_all",
        category: "entities",
        entities,
        total: count || 0,
        returned: entities.length,
        ...(allowedTypes ? { narrowed_by_capability: true } : {}),
        has_more: (count || 0) > entities.length,
        last_updated:
          latestEntity?.updated_at || latestEntity?.created_at || new Date().toISOString(),
        uri: "neotoma://entities",
      };
    } catch (error) {
      logger.warn("Failed to get entities:", error);
      return {
        type: "entity_collection_all",
        category: "entities",
        entities: [],
        total: 0,
        returned: 0,
        has_more: false,
        uri: "neotoma://entities",
        error: error instanceof Error ? error.message : "Failed to retrieve entities",
      };
    }
  }

  /**
   * Resource handler: Get entity collection by type
   */
  private async handleEntityCollection(
    entityType: string,
    queryParams?: {
      limit?: number;
      offset?: number;
      sort?: string;
      order?: "asc" | "desc";
      user_id?: string;
    }
  ): Promise<any> {
    // Always the authenticated user; a user_id query param must match it.
    const userId = this.getAuthenticatedUserId(queryParams?.user_id);
    try {
      const { queryEntities } = await import("./services/entity_queries.js");

      // Apply query parameters
      const limit = queryParams?.limit || 100;
      const offset = queryParams?.offset || 0;

      const entities = await queryEntities({
        userId,
        entityType,
        includeMerged: false,
        limit,
        offset,
      });

      // Get total count
      let countQuery = db
        .from("entities")
        .select("*", { count: "exact", head: true })
        .eq("entity_type", entityType)
        .is("merged_to_entity_id", null);

      if (userId) {
        countQuery = countQuery.eq("user_id", userId);
      }

      const { count, error: countError } = await countQuery;

      if (countError) {
        logger.warn(`Failed to count entities of type ${entityType}:`, countError);
      }

      // Get last_updated timestamp
      let latestQuery = db
        .from("entities")
        .select("updated_at, created_at")
        .eq("entity_type", entityType)
        .is("merged_to_entity_id", null);

      if (userId) {
        latestQuery = latestQuery.eq("user_id", userId);
      }

      const { data: latestEntity } = await latestQuery
        .order("updated_at", { ascending: false })
        .limit(1)
        .single();

      return {
        type: "entity_collection",
        category: "entities",
        entity_type: entityType,
        entities,
        total: count || 0,
        returned: entities.length,
        has_more: (count || 0) > entities.length,
        last_updated:
          latestEntity?.updated_at || latestEntity?.created_at || new Date().toISOString(),
        uri: `neotoma://entities/${entityType}`,
      };
    } catch (error) {
      logger.warn(`Failed to get entities of type ${entityType}:`, error);
      return {
        type: "entity_collection",
        category: "entities",
        entity_type: entityType,
        entities: [],
        total: 0,
        returned: 0,
        has_more: false,
        uri: `neotoma://entities/${entityType}`,
        error: error instanceof Error ? error.message : `Failed to retrieve ${entityType} entities`,
      };
    }
  }

  /**
   * Resource handler: Get individual entity
   */
  private async handleIndividualEntity(entityId: string): Promise<any> {
    const userId = this.getAuthenticatedUserId();
    if (!(await isVisibleEntityForRead(entityId, userId)))
      throw new McpError(ErrorCode.InvalidRequest, `Entity not found: ${entityId}`);

    // Get entity
    const { data: entity, error: entityError } = await db
      .from("entities")
      .select("*")
      .eq("id", entityId)
      .eq("user_id", userId)
      .single();

    if (entityError || !entity) {
      throw new McpError(ErrorCode.InvalidRequest, `Entity not found: ${entityId}`);
    }

    // Get snapshot
    const { data: snapshot, error: snapshotError } = await db
      .from("entity_snapshots")
      .select("*")
      .eq("entity_id", entityId)
      .eq("user_id", userId)
      .single();

    if (snapshotError) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to get entity snapshot: ${snapshotError.message}`
      );
    }

    return {
      type: "entity",
      entity_id: entityId,
      entity_type: entity.entity_type,
      canonical_name: entity.canonical_name,
      snapshot: snapshot?.snapshot || {},
      provenance: snapshot?.provenance || {},
      observation_count: snapshot?.observation_count || 0,
      last_observation_at: snapshot?.last_observation_at,
    };
  }

  /**
   * Resource handler: Get entity observations
   */
  private async handleEntityObservations(entityId: string): Promise<any> {
    const userId = this.getAuthenticatedUserId();
    if (!(await isVisibleEntityForRead(entityId, userId)))
      throw new McpError(ErrorCode.InvalidRequest, `Entity not found: ${entityId}`);

    const { data: observations, error } = await db
      .from("observations")
      .select("*")
      .eq("entity_id", entityId)
      .eq("user_id", userId)
      .order("observed_at", { ascending: false })
      .limit(100);

    if (error) {
      throw new McpError(ErrorCode.InternalError, `Failed to get observations: ${error.message}`);
    }

    // Get total count
    const { count, error: countError } = await db
      .from("observations")
      .select("*", { count: "exact", head: true })
      .eq("entity_id", entityId)
      .eq("user_id", userId);

    if (countError) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to count observations: ${countError.message}`
      );
    }

    return {
      type: "entity_observations",
      entity_id: entityId,
      observations: observations || [],
      total: count || 0,
      uri: `neotoma://entity/${entityId}/observations`,
    };
  }

  /**
   * Resource handler: Get entity relationships
   */
  private async handleEntityRelationships(
    entityId: string,
    auditRootWouldBeRefused = false
  ): Promise<any> {
    const userId = this.getAuthenticatedUserId();
    if (!(await isVisibleEntityForRead(entityId, userId)))
      throw new McpError(ErrorCode.InvalidRequest, `Entity not found: ${entityId}`);
    const retrieveScope = narrowingScopeForList("resources/read", {
      refusalLogged: true,
      skipAuditLog: auditRootWouldBeRefused,
    });
    const relationshipColumns = ["source_entity_id", "target_entity_id"];

    // Get outbound relationships
    const { data: outbound, error: outError } = await narrowQueryToScope(
      db
        .from("relationship_snapshots")
        .select("*")
        .eq("source_entity_id", entityId)
        .eq("user_id", userId),
      retrieveScope,
      relationshipColumns,
      userId
    );

    if (outError) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to get outbound relationships: ${outError.message}`
      );
    }

    // Get inbound relationships
    const { data: inbound, error: inError } = await narrowQueryToScope(
      db
        .from("relationship_snapshots")
        .select("*")
        .eq("target_entity_id", entityId)
        .eq("user_id", userId),
      retrieveScope,
      relationshipColumns,
      userId
    );

    if (inError) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to get inbound relationships: ${inError.message}`
      );
    }

    return {
      type: "entity_relationships",
      entity_id: entityId,
      outbound_relationships: outbound || [],
      inbound_relationships: inbound || [],
      total_outbound: outbound?.length || 0,
      total_inbound: inbound?.length || 0,
      ...(retrieveScope ? { narrowed_by_capability: true } : {}),
      uri: `neotoma://entity/${entityId}/relationships`,
    };
  }

  /**
   * Resource handler: Get timeline events for a year
   */
  private async handleTimelineYear(
    year: string,
    queryParams?: {
      limit?: number;
      offset?: number;
      user_id?: string;
    }
  ): Promise<any> {
    // Always the authenticated user; a user_id query param must match it.
    const userId = this.getAuthenticatedUserId(queryParams?.user_id);
    try {
      const startDate = `${year}-01-01T00:00:00Z`;
      const endDate = `${parseInt(year) + 1}-01-01T00:00:00Z`;

      // Apply query parameters
      const limit = queryParams?.limit || 1000;
      const offset = queryParams?.offset || 0;
      const retrieveScope = narrowingScopeForList("resources/read", { refusalLogged: true });

      let query = narrowQueryToScope(
        db
          .from("timeline_events")
          .select("*")
          .eq("user_id", userId)
          .gte("event_timestamp", startDate)
          .lt("event_timestamp", endDate),
        retrieveScope,
        ["entity_id"],
        userId
      ).order("event_timestamp", { ascending: false });

      if (offset > 0) {
        query = query.range(offset, offset + limit - 1);
      } else {
        query = query.limit(limit);
      }

      const { data: events, error } = await query;

      if (error) {
        logger.warn("Failed to get timeline events:", error);
      }

      // Get total count
      const { count, error: countError } = await narrowQueryToScope(
        db
          .from("timeline_events")
          .select("*", { count: "exact", head: true })
          .eq("user_id", userId)
          .gte("event_timestamp", startDate)
          .lt("event_timestamp", endDate),
        retrieveScope,
        ["entity_id"],
        userId
      );

      if (countError) {
        logger.warn("Failed to count timeline events:", countError);
      }

      return {
        type: "timeline",
        category: "timeline",
        year,
        events: events || [],
        total: count || 0,
        returned: (events || []).length,
        ...(retrieveScope ? { narrowed_by_capability: true } : {}),
        has_more: (count || 0) > (events || []).length,
        last_updated:
          events && events.length > 0 ? events[0].event_timestamp : new Date().toISOString(),
        uri: `neotoma://timeline/${year}`,
      };
    } catch (error) {
      logger.warn(`Failed to get timeline for year ${year}:`, error);
      return {
        type: "timeline",
        category: "timeline",
        year,
        events: [],
        total: 0,
        returned: 0,
        has_more: false,
        uri: `neotoma://timeline/${year}`,
        error: error instanceof Error ? error.message : `Failed to retrieve timeline for ${year}`,
      };
    }
  }

  /**
   * Resource handler: Get timeline events for a specific month
   */
  private async handleTimelineMonth(
    year: string,
    month: string,
    queryParams?: {
      limit?: number;
      offset?: number;
      user_id?: string;
    }
  ): Promise<any> {
    // Always the authenticated user; a user_id query param must match it.
    const userId = this.getAuthenticatedUserId(queryParams?.user_id);
    try {
      const startDate = `${year}-${month}-01T00:00:00Z`;
      const nextMonth =
        parseInt(month) === 12 ? "01" : String(parseInt(month) + 1).padStart(2, "0");
      const nextYear = parseInt(month) === 12 ? String(parseInt(year) + 1) : year;
      const endDate = `${nextYear}-${nextMonth}-01T00:00:00Z`;

      // Apply query parameters
      const limit = queryParams?.limit || 1000;
      const offset = queryParams?.offset || 0;
      const retrieveScope = narrowingScopeForList("resources/read", { refusalLogged: true });

      let query = narrowQueryToScope(
        db
          .from("timeline_events")
          .select("*")
          .eq("user_id", userId)
          .gte("event_timestamp", startDate)
          .lt("event_timestamp", endDate),
        retrieveScope,
        ["entity_id"],
        userId
      );

      query = query.order("event_timestamp", { ascending: false });

      if (offset > 0) {
        query = query.range(offset, offset + limit - 1);
      } else {
        query = query.limit(limit);
      }

      const { data: events, error } = await query;

      if (error) {
        logger.warn("Failed to get timeline events:", error);
      }

      // Get total count
      const { count, error: countError } = await narrowQueryToScope(
        db
          .from("timeline_events")
          .select("*", { count: "exact", head: true })
          .eq("user_id", userId)
          .gte("event_timestamp", startDate)
          .lt("event_timestamp", endDate),
        retrieveScope,
        ["entity_id"],
        userId
      );

      if (countError) {
        logger.warn("Failed to count timeline events:", countError);
      }

      return {
        type: "timeline",
        category: "timeline",
        year,
        month,
        events: events || [],
        total: count || 0,
        returned: (events || []).length,
        ...(retrieveScope ? { narrowed_by_capability: true } : {}),
        has_more: (count || 0) > (events || []).length,
        last_updated:
          events && events.length > 0 ? events[0].event_timestamp : new Date().toISOString(),
        uri: `neotoma://timeline/${year}-${month}`,
      };
    } catch (error) {
      logger.warn(`Failed to get timeline for ${year}-${month}:`, error);
      return {
        type: "timeline",
        category: "timeline",
        year,
        month,
        events: [],
        total: 0,
        returned: 0,
        has_more: false,
        uri: `neotoma://timeline/${year}-${month}`,
        error:
          error instanceof Error
            ? error.message
            : `Failed to retrieve timeline for ${year}-${month}`,
      };
    }
  }

  /**
   * Resource handler: Get source
   */
  private async handleSource(sourceId: string): Promise<any> {
    const userId = this.getAuthenticatedUserId();
    const { getOwnedSource } = await import("./services/scoped_reads.js");

    let source: Record<string, any> | null = null;
    try {
      source = await getOwnedSource(sourceId, userId);
    } catch {
      source = null;
    }

    if (!source) {
      throw new McpError(ErrorCode.InvalidRequest, `Source not found: ${sourceId}`);
    }

    // Get observations created from this source
    const { data: observations, error: obsError } = await db
      .from("observations")
      .select("id, entity_id, entity_type")
      .eq("source_id", sourceId)
      .eq("user_id", userId)
      .limit(100);

    if (obsError) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to get observations: ${obsError.message}`
      );
    }

    return {
      type: "source",
      source_id: sourceId,
      mime_type: source.mime_type,
      file_size: source.file_size,
      content_hash: source.content_hash,
      created_at: source.created_at,
      observations: observations || [],
      observation_count: observations?.length || 0,
      uri: `neotoma://source/${sourceId}`,
    };
  }

  /**
   * Resource handler: Get all sources
   */
  private async handleSourceCollection(queryParams?: {
    limit?: number;
    offset?: number;
    sort?: string;
    order?: "asc" | "desc";
    user_id?: string;
  }): Promise<any> {
    // Always the authenticated user; a user_id query param must match it.
    const userId = this.getAuthenticatedUserId(queryParams?.user_id);
    try {
      // Apply query parameters
      const limit = queryParams?.limit || 100;
      const offset = queryParams?.offset || 0;
      const sortField = queryParams?.sort || "created_at";
      const sortOrder = queryParams?.order === "asc";

      let query = db
        .from("sources")
        .select("id, mime_type, file_size, content_hash, created_at, user_id")
        .eq("user_id", userId)
        .order(sortField, { ascending: sortOrder });

      if (offset > 0) {
        query = query.range(offset, offset + limit - 1);
      } else {
        query = query.limit(limit);
      }

      const { data: sources, error } = await query;

      if (error) {
        logger.warn("Failed to get sources:", error);
      }

      // Get total count
      const { count, error: countError } = await db
        .from("sources")
        .select("*", { count: "exact", head: true })
        .eq("user_id", userId);

      if (countError) {
        logger.warn("Failed to count sources:", countError);
      }

      return {
        type: "source_collection",
        category: "sources",
        sources: sources || [],
        total: count || 0,
        returned: (sources || []).length,
        has_more: (count || 0) > (sources || []).length,
        last_updated:
          sources && sources.length > 0 ? sources[0].created_at : new Date().toISOString(),
        uri: "neotoma://sources",
      };
    } catch (error) {
      logger.warn("Failed to get sources:", error);
      return {
        type: "source_collection",
        category: "sources",
        sources: [],
        total: 0,
        returned: 0,
        has_more: false,
        uri: "neotoma://sources",
        error: error instanceof Error ? error.message : "Failed to retrieve sources",
      };
    }
  }

  /**
   * Resource handler: Get all relationships (generic collection)
   */
  private async handleRelationshipCollectionAll(queryParams?: {
    limit?: number;
    offset?: number;
    sort?: string;
    order?: "asc" | "desc";
    relationship_type?: string;
    user_id?: string;
  }): Promise<any> {
    // Always the authenticated user; a user_id query param must match it.
    const userId = this.getAuthenticatedUserId(queryParams?.user_id);
    try {
      // Apply query parameters
      const limit = queryParams?.limit || 100;
      const offset = queryParams?.offset || 0;
      const sortField = queryParams?.sort || "last_observation_at";
      const sortOrder = queryParams?.order === "asc";
      const relationshipTypeFilter = queryParams?.relationship_type;
      const retrieveScope = narrowingScopeForList("resources/read", { refusalLogged: true });
      const relationshipColumns = ["source_entity_id", "target_entity_id"];

      let query = db
        .from("relationship_snapshots")
        .select(
          "relationship_key, relationship_type, source_entity_id, target_entity_id, snapshot, computed_at, last_observation_at"
        )
        .eq("user_id", userId);

      if (relationshipTypeFilter) {
        query = query.eq("relationship_type", relationshipTypeFilter);
      }
      query = narrowQueryToScope(query, retrieveScope, relationshipColumns, userId);

      query = query.order(sortField, { ascending: sortOrder });

      if (offset > 0) {
        query = query.range(offset, offset + limit - 1);
      } else {
        query = query.limit(limit);
      }

      const { data: relationships, error } = await query;

      if (error) {
        logger.warn("Failed to get relationships:", error);
      }

      // Get total count
      let countQuery = db
        .from("relationship_snapshots")
        .select("*", { count: "exact", head: true })
        .eq("user_id", userId);

      if (relationshipTypeFilter) {
        countQuery = countQuery.eq("relationship_type", relationshipTypeFilter);
      }
      countQuery = narrowQueryToScope(countQuery, retrieveScope, relationshipColumns, userId);

      const { count, error: countError } = await countQuery;

      if (countError) {
        logger.warn("Failed to count relationships:", countError);
      }

      return {
        type: "relationship_collection_all",
        category: "relationships",
        relationships: relationships || [],
        total: count || 0,
        returned: (relationships || []).length,
        ...(retrieveScope ? { narrowed_by_capability: true } : {}),
        has_more: (count || 0) > (relationships || []).length,
        last_updated:
          relationships && relationships.length > 0
            ? relationships[0].computed_at
            : new Date().toISOString(),
        uri: "neotoma://relationships",
      };
    } catch (error) {
      logger.warn("Failed to get relationships:", error);
      return {
        type: "relationship_collection_all",
        category: "relationships",
        relationships: [],
        total: 0,
        returned: 0,
        has_more: false,
        uri: "neotoma://relationships",
        error: error instanceof Error ? error.message : "Failed to retrieve relationships",
      };
    }
  }

  /**
   * Resource handler: Get relationships by type
   */
  private async handleRelationshipCollection(
    relationshipType: string,
    queryParams?: {
      limit?: number;
      offset?: number;
      sort?: string;
      order?: "asc" | "desc";
      user_id?: string;
    }
  ): Promise<any> {
    // Always the authenticated user; a user_id query param must match it.
    const userId = this.getAuthenticatedUserId(queryParams?.user_id);
    try {
      // Apply query parameters
      const limit = queryParams?.limit || 100;
      const offset = queryParams?.offset || 0;
      const sortField = queryParams?.sort || "last_observation_at";
      const sortOrder = queryParams?.order === "asc";
      const retrieveScope = narrowingScopeForList("resources/read", { refusalLogged: true });
      const relationshipColumns = ["source_entity_id", "target_entity_id"];

      let query = narrowQueryToScope(
        db
          .from("relationship_snapshots")
          .select(
            "relationship_key, relationship_type, source_entity_id, target_entity_id, snapshot, computed_at, last_observation_at"
          )
          .eq("user_id", userId)
          .eq("relationship_type", relationshipType),
        retrieveScope,
        relationshipColumns,
        userId
      );

      query = query.order(sortField, { ascending: sortOrder });

      if (offset > 0) {
        query = query.range(offset, offset + limit - 1);
      } else {
        query = query.limit(limit);
      }

      const { data: relationships, error } = await query;

      if (error) {
        logger.warn("Failed to get relationships:", error);
      }

      // Get total count for this type
      const countQuery = narrowQueryToScope(
        db
          .from("relationship_snapshots")
          .select("*", { count: "exact", head: true })
          .eq("user_id", userId)
          .eq("relationship_type", relationshipType),
        retrieveScope,
        relationshipColumns,
        userId
      );

      const { count, error: countError } = await countQuery;

      if (countError) {
        logger.warn("Failed to count relationships:", countError);
      }

      return {
        type: "relationship_collection",
        category: "relationships",
        relationship_type: relationshipType,
        relationships: relationships || [],
        total: count || 0,
        returned: (relationships || []).length,
        ...(retrieveScope ? { narrowed_by_capability: true } : {}),
        has_more: (count || 0) > (relationships || []).length,
        last_updated:
          relationships && relationships.length > 0
            ? relationships[0].computed_at
            : new Date().toISOString(),
        uri: `neotoma://relationships/${relationshipType}`,
      };
    } catch (error) {
      logger.warn(`Failed to get relationships of type ${relationshipType}:`, error);
      return {
        type: "relationship_collection",
        category: "relationships",
        relationship_type: relationshipType,
        relationships: [],
        total: 0,
        returned: 0,
        has_more: false,
        uri: `neotoma://relationships/${relationshipType}`,
        error:
          error instanceof Error
            ? error.message
            : `Failed to retrieve ${relationshipType} relationships`,
      };
    }
  }

  /**
   * Resource handler: Get all entity types (schema-level discovery resource)
   */
  private async handleEntityTypes(): Promise<any> {
    const userId = this.getAuthenticatedUserId();
    try {
      const { SchemaRegistryService } = await import("./services/schema_registry.js");
      const schemaRegistry = new SchemaRegistryService();
      const entityTypes = await schemaRegistry.listEntityTypes(undefined, userId);

      // Return simplified entity type information for discovery
      return {
        type: "entity_types",
        category: "schema",
        entity_types: entityTypes.map((et) => ({
          entity_type: et.entity_type,
          schema_version: et.schema_version,
          field_count: et.field_names?.length || 0,
        })),
        total: entityTypes.length,
        uri: "neotoma://entity_types",
      };
    } catch (error) {
      logger.warn("Failed to get entity types:", error);
      return {
        type: "entity_types",
        category: "schema",
        entity_types: [],
        total: 0,
        uri: "neotoma://entity_types",
        error: error instanceof Error ? error.message : "Failed to retrieve entity types",
      };
    }
  }

  /**
   * Per-instance error wiring only. Process-level signal handlers are NOT
   * registered here: `NeotomaServer` is constructed per request on the
   * 2026-07-28 stateless path and per call on several HTTP routes, and a
   * `process.on` closure over `this` would keep every such instance (and the
   * credentials it resolved) reachable for the life of the process. The stdio
   * entrypoint installs its handlers once per process in {@link run}.
   */
  private setupErrorHandler(): void {
    this.mcpServer.server.onerror = (error) => {
      logger.error("[MCP Error]", error);
    };
  }

  async run(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.mcpServer.server.connect(transport);
    installStdioSignalHandlers(() => this.mcpServer.server.close());
    logger.info("[Neotoma MCP] Server running on stdio");

    await this.startAutoEnhancement();
  }

  /**
   * Run MCP server with StreamableHTTP transport (HTTP-based)
   * Used when MCP server is integrated into Express HTTP server
   */
  async runHTTP(transport: StreamableHTTPServerTransport): Promise<void> {
    await this.mcpServer.server.connect(transport);
    logger.info("[Neotoma MCP] Server running on StreamableHTTP");

    await this.startAutoEnhancement();
  }

  /**
   * Ensure the auto-enhancement processor is running (shared by both transports).
   *
   * The processor is one process-wide timer, not one per server instance: on
   * the HTTP transport a NeotomaServer is minted per MCP session, and each used
   * to start its own 30 s interval that nothing ever cleared. Repeat calls are
   * no-ops, so nothing needs to stop it when a session closes.
   */
  private async startAutoEnhancement(): Promise<void> {
    try {
      const { startAutoEnhancementProcessor } =
        await import("./services/auto_enhancement_processor.js");
      startAutoEnhancementProcessor(30000);
    } catch (error: any) {
      // Don't fail server startup if processor fails - log and continue
      logger.error(`[Neotoma MCP] Failed to start auto-enhancement processor: ${error.message}`);
    }
  }
}
