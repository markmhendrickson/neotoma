import { getOpenApiInputSchemaOrThrow } from "./shared/openapi_schema.js";
import { REPO_SLUG_PATTERN } from "./shared/repo_slug.js";
import { CORRECTION_RULE_TEXT } from "./services/correction_identity.js";

export type ToolInputSchema = Record<string, unknown>;

/**
 * The `resolve_sync_conflict` description. The YAML mirror in
 * docs/developer/mcp/tool_descriptions.yaml must carry the same text; a unit test
 * (tests/unit/correct_description_parity.test.ts) fails if the two drift.
 */
export const RESOLVE_SYNC_CONFLICT_DESCRIPTION =
  "Resolve a replication conflict. prefer_remote (needs sender_peer_url) applies the remote snapshot's differing declared fields as one atomic correction transaction and returns fields_applied, fields_withheld (array fields that already hold a local correction, undeclared fields; capped, names never repeated in the message) and fields_withheld_count; ok:true with a non-empty fields_withheld means a partial apply. A remote entity_type that is protected, or a governance type not named in both the matching configured peer's entity_types and accept_governance_entity_types, is refused with ok false and nothing written. manual flags sync_conflict. prefer_remote and manual need the correct capability. prefer_local and last_write_wins keep local state; source_priority keeps local state and explains that priority does not displace a correction. A correction, including one applied by prefer_remote, holds until a later correction replaces it, while the current schema projects its field and the correction remains stored and associated with the entity.";

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

/**
 * Relationship types are NOT enumerated in any tool schema (#1972 / G25).
 *
 * History, kept because it records why the drift happened twice. Until #1972
 * these three hand-built schemas (`delete_relationship`,
 * `restore_relationship`, `get_relationship_snapshot`) carried a local
 * 8-member literal while `create_relationship` — whose schema comes from
 * OpenAPI — advertised 28. An edge written with any of the other 20 types was
 * therefore advertised to MCP clients as UNDELETABLE: a schema-validating
 * client refused the call before it reached a server that would have accepted
 * it. The first fix derived all four from `RelationshipTypeSchema.options`,
 * which made those four agree — but left fifteen further copies of the same
 * literal elsewhere in the tree, any of which could be wrong with no test
 * failing. One of them, `docs/developer/mcp/tool_descriptions.yaml`, WAS wrong
 * in the field: loaded into the live tool descriptions at server boot, it told
 * every LLM client the vocabulary was 8 types while the schema beside it said
 * 28.
 *
 * The vocabulary is now a runtime registry. These schemas advertise
 * `type: string` and point at `list_relationship_types`, so there is nothing
 * left here to drift. `tests/contract/relationship_type_single_source.test.ts`
 * fails if a literal enumeration comes back anywhere outside the seed file.
 */
const RELATIONSHIP_TYPE_DESCRIPTION =
  "Relationship type. The vocabulary is a runtime registry, not a closed enum: " +
  "call list_relationship_types to read what this instance accepts, and " +
  "register_relationship_type to add to it.";

/**
 * Build the complete list of Neotoma MCP tool definitions.
 *
 * @param descriptionOverrides - Optional map of tool name -> description that
 *   takes precedence over the hardcoded defaults (used by the MCP server to
 *   allow runtime description customization).
 * @param timelineWidgetResourceUri - Optional resource URI for the timeline
 *   widget, attached as _meta on list_timeline_events.
 * @param turnSummaryWidgetResourceUri - Optional resource URI for the turn
 *   summary widget, attached as _meta on neotoma_turn_summary.
 */
export function buildToolDefinitions(
  descriptionOverrides?: Map<string, string>,
  timelineWidgetResourceUri?: string,
  turnSummaryWidgetResourceUri?: string
): ToolDefinition[] {
  const desc = (name: string, fallback: string): string =>
    descriptionOverrides?.get(name) ?? fallback;

  const storeBaseSchema = getOpenApiInputSchemaOrThrow("store");
  const storeBaseProperties = ((storeBaseSchema as any).properties ?? {}) as Record<
    string,
    unknown
  >;

  const tools: ToolDefinition[] = [
    {
      name: "retrieve_file_url",
      description: desc("retrieve_file_url", "Retrieve a signed URL for accessing a file"),
      inputSchema: getOpenApiInputSchemaOrThrow("retrieve_file_url"),
    },
    {
      name: "retrieve_entity_snapshot",
      description: desc(
        "retrieve_entity_snapshot",
        "Retrieve the current snapshot of an entity with provenance information. Optional cutoffs over observations currently stored and associated with the entity: 'at' filters observations on observed_at, which public store and correct stamp with the server clock at write time, so it selects the currently associated observations recorded by T, not 'what was true in the world at T'; 'at_ingested' filters on created_at (row-insertion time), which prevents look-ahead from backfilled observations. When both are supplied, both bounds are applied. Domain date fields such as measured_at are ordinary fields, not a time axis; native valid-time queries are not supported. list_relationships and retrieve_related_entities accept the same cutoffs."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("retrieve_entity_snapshot"),
    },
    {
      name: "list_observations",
      description: desc(
        "list_observations",
        "List observations currently associated with a given entity. A currently deleted owned entity returns not found."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("list_observations"),
    },
    {
      name: "retrieve_field_provenance",
      description: desc(
        "retrieve_field_provenance",
        "Retrieve complete provenance for one visible snapshot field: observation_ids, observations (every contributor, requested field only, actual write metadata) and sources (safe metadata, no file paths). Singular source_observation/source/observed_at are the most recent contributor, not a merged-field winner. source is null for a source-less correction. Unavailable references fail with PROVENANCE_INTEGRITY_ERROR; no partial chain."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("retrieve_field_provenance"),
    },
    {
      name: "create_relationship",
      description: desc("create_relationship", "Create a typed relationship between two entities"),
      inputSchema: getOpenApiInputSchemaOrThrow("create_relationship"),
    },
    {
      name: "create_relationships",
      description: desc(
        "create_relationships",
        "Create multiple typed relationships between existing entities in one batch"
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("create_relationships"),
    },
    {
      name: "list_relationships",
      description: desc(
        "list_relationships",
        "List relationships for an entity, or discover the relationship type(s) between two specific entities. Filter by entity_id (with direction), or by source_entity_id and/or target_entity_id, and optionally relationship_type. To discover the type before delete_relationship, pass both source_entity_id and target_entity_id: each returned relationship carries its relationship_type. Soft-deleted relationships are excluded by default, so a deleted edge will not be re-offered for deletion; pass include_deleted: true to include them for audit. Paginated via limit/offset. Pass at (cutoff on observed_at) and/or at_ingested (cutoff on created_at) to filter observations currently stored and associated with each entity by T, not event (valid) time. Both bounds apply when both are given; at_ingested also excludes backfills, observations written after T even if their observed time is earlier. As of T an edge is listed only if the edge and both of its endpoint entities exist as of T. Liveness is decided from the observations visible at T, so soft-deleted edges are excluded unless include_deleted is true. It replays observations in memory, so it costs more than a current read. Current entity deletion visibility also applies, even for an earlier cutoff. The response carries an as_of echo."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("list_relationships"),
    },
    {
      name: "query_contacts_at_company",
      description: desc(
        "query_contacts_at_company",
        "Answer \"who do we have connected at company X\": resolve company_name to the canonical company entity (exact-normalized match first, then a conservative fuzzy pass — the same resolution order used when a contact's organization field auto-links to a company at store time) and return every contact linked to it via a live works_at edge. Read-only: never creates a company entity — when no company matches, returns company: null and an empty contacts list. Optional owner_user_id scopes the search to a specific partner's network (must equal the authenticated user's id today; no cross-tenant admission yet); omit to search the authenticated user's own graph."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("query_contacts_at_company"),
    },
    {
      name: "get_relationship_snapshot",
      description: desc(
        "get_relationship_snapshot",
        "Get the current snapshot of a specific relationship with provenance"
      ),
      inputSchema: {
        type: "object",
        properties: {
          relationship_type: {
            type: "string",
            description: RELATIONSHIP_TYPE_DESCRIPTION,
          },
          source_entity_id: {
            type: "string",
            description: "Source entity ID",
          },
          target_entity_id: {
            type: "string",
            description: "Target entity ID",
          },
        },
        required: ["relationship_type", "source_entity_id", "target_entity_id"],
      },
    },
    {
      name: "retrieve_entities",
      description: desc(
        "retrieve_entities",
        "Query entities with filters (type, pagination). Returns entities with their snapshots."
      ),
      inputSchema: {
        type: "object",
        properties: {
          read_mode: {
            type: "string",
            enum: ["exact_identity"],
            description:
              "Bounded same-view read with one entity_type and one snapshot_filters string equality. Supply no other options.",
          },
          entity_type: {
            type: "string",
            description:
              "Optional single entity type filter (for example: post, task, contact). Combined as a union with `entity_types` when both are supplied.",
          },
          entity_types: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional multi-type filter. When non-empty, results are restricted to entities whose type is in this list (IN filter), OR-combined with `entity_type`. An empty array is treated as no filter.",
          },
          search: {
            type: "string",
            description:
              "Canonical free-text query for lexical/semantic retrieval. Cannot be combined with published filters or non-default sorting.",
          },
          search_query: {
            type: "string",
            description: "Compatibility alias for `search`.",
          },
          query: {
            type: "string",
            description: "Compatibility alias for `search`.",
          },
          similarity_threshold: {
            type: "number",
            description:
              "Semantic distance threshold when `search` is used. Lower is stricter (typical 1.0-1.05).",
          },
          limit: {
            type: "integer",
            minimum: 1,
            description:
              "Maximum number of entities to return (default 100). Capped at 500 when `include_snapshots` is true (the default), since each snapshot is hydrated synchronously; lower the page size or set `include_snapshots=false` for larger pages.",
          },
          offset: {
            type: "integer",
            minimum: 0,
            description:
              "Deprecated in favor of `cursor`. Still accepted for back-compat but internally bounded: values above 2000 are rejected with a structured hint pointing to `cursor`. Supplying a non-zero `offset` together with `cursor` is rejected as a validation error; use one or the other. (default 0).",
            deprecated: true,
          },
          cursor: {
            type: "string",
            description:
              "Opaque keyset pagination cursor from a previous response's `next_cursor`. Returns the next page in O(page size) time regardless of position, unlike `offset` which is bounded and deprecated. Only supported with the default `sort_by=entity_id`; cannot be combined with `search` or a non-zero `offset`. Reusing a cursor after changing `sort_order` returns a structured error.",
          },
          include_total: {
            type: "boolean",
            description:
              "When false, omit total and skip counting for non-search listings; search still counts matches while gathering candidates (default true).",
          },
          sort_by: {
            type: "string",
            description:
              "Sort field. Non-default values cannot be combined with `search`. " +
              "Predefined values: `entity_id`, `canonical_name`, `observation_count`, " +
              "`last_observation_at`, `submitted_at` (orders by `snapshot.created_at`). " +
              "In addition, `snapshot.<field>` is supported for any snapshot field " +
              "(e.g. `snapshot.period_end` for time-series entity types such as `usage_digest`). " +
              "The field value is sorted lexicographically as a string, so ISO-8601 date strings " +
              "must use a consistent format so that lexicographic order matches temporal order.",
          },
          sort_order: {
            type: "string",
            enum: ["asc", "desc"],
            description: "Sort direction. `desc` cannot be combined with `search`.",
          },
          published: {
            type: "boolean",
            description: "Filter by snapshot.published. Cannot be combined with `search`.",
          },
          published_after: {
            type: "string",
            description:
              "Inclusive lower bound for snapshot.published_date (ISO date/datetime). Cannot be combined with `search`.",
          },
          published_before: {
            type: "string",
            description:
              "Inclusive upper bound for snapshot.published_date (ISO date/datetime). Cannot be combined with `search`.",
          },
          include_snapshots: {
            type: "boolean",
            description:
              "When false, omit snapshot/provenance/raw_fragments payloads for lightweight responses.",
          },
          include_merged: {
            type: "boolean",
            description: "Whether to include merged entities (default false).",
          },
          user_id: {
            type: "string",
            description: "Optional explicit user ID (normally inferred from auth context).",
          },
          updated_since: {
            type: "string",
            description:
              "ISO 8601 timestamp. Return only entities whose updated_at is greater than or equal to this value.",
          },
          created_since: {
            type: "string",
            description:
              "ISO 8601 timestamp. Return only entities whose created_at is greater than or equal to this value.",
          },
          exclude_bookkeeping: {
            type: "boolean",
            description:
              "When true, omit chat bookkeeping types (`conversation`, `conversation_message`, etc.) from results. Default false. Has no effect when `entity_type` already filters to a bookkeeping type.",
            default: false,
          },
          snapshot_filters: {
            type: "object",
            description:
              "Filter entities by snapshot field values. Each key is a snake_case snapshot field name " +
              "(e.g. `status`, `priority`); the value specifies operator and comparison value. Filters " +
              "are applied server-side via `snapshot->>{field}` JSONB extraction, so only entities whose " +
              "snapshot contains a matching value are returned. Example: " +
              '`{ "status": { "op": "eq", "value": "active" } }` returns only entities with ' +
              '`snapshot.status === "active"`. Supported ops: `eq`, `in`, `gt`, `lt`, `gte`, `lte`, ' +
              "`contains`, `contains_word`. " +
              "`contains` is a raw case-insensitive SUBSTRING match — " +
              '`{ "title": { "op": "contains", "value": "CTO" } }` also matches "director" and ' +
              '"doctor", and `"COO"` matches "coordinator". Prefer `contains_word` when you mean a ' +
              "whole word/token: it matches only when the value appears as a complete token " +
              'delimited by punctuation or whitespace, so `"CTO"` matches "VP, CTO" and ' +
              '"CTO & Co-founder" but not "director"; `"Care"` does not match "Careers". ' +
              'Punctuation inside the term is handled: `"O\'Brien"`, `"R&D"`, and `"100%"` ' +
              "match their stored values (separators in the term are normalized the same way " +
              "as the stored value). Case-insensitivity for `contains_word` is ASCII-only.",
            additionalProperties: {
              type: "object",
              required: ["op"],
              properties: {
                op: {
                  type: "string",
                  enum: ["eq", "in", "gt", "lt", "gte", "lte", "contains", "contains_word"],
                },
                value: {},
              },
            },
          },
        },
        required: [],
      },
    },
    {
      name: "list_timeline_events",
      description:
        "Query timeline events with filters (type, date range, source). Returns chronological events derived from date fields in sources.",
      inputSchema: getOpenApiInputSchemaOrThrow("list_timeline_events"),
      annotations: { readOnlyHint: true },
      ...(timelineWidgetResourceUri
        ? {
            _meta: {
              ui: { resourceUri: timelineWidgetResourceUri },
              "openai/outputTemplate": timelineWidgetResourceUri,
            },
          }
        : {}),
    },
    {
      name: "retrieve_entity_by_identifier",
      description: desc(
        "retrieve_entity_by_identifier",
        "Retrieve entity by identifier (name, email, etc.) across entity types or specific type. Set include_observations=true to hydrate each match with recent observations in the same call (useful for collapsing resolve/snapshot/list sequences)."
      ),
      inputSchema: {
        type: "object",
        properties: {
          identifier: {
            type: "string",
            description:
              "Identifier to search for (name, email, tax_id, etc.) - will be normalized",
          },
          entity_type: {
            type: "string",
            description:
              "Optional: Limit search to specific entity type (e.g., 'company', 'person')",
          },
          by: {
            type: "string",
            description:
              "Restrict snapshot-field matching to a single field (e.g. 'email', 'domain', 'company'). When omitted, checks a default identity-bearing set (name, full_name, title, email, domain, company).",
          },
          limit: {
            type: "integer",
            minimum: 1,
            description: "Max matching entities (default 100).",
          },
          include_observations: {
            type: "boolean",
            description:
              "When true, include recent observations per matched entity (ordered by observed_at desc).",
            default: false,
          },
          observations_limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description:
              "Max observations per entity when include_observations is true (default 20, max 200).",
            default: 20,
          },
        },
        required: ["identifier"],
      },
    },
    {
      name: "identify_entity_by_signals",
      description: desc(
        "identify_entity_by_signals",
        "Resolve an entity from a multi-signal bundle (name, email, company, domain, phone, and open-ended string props). Returns best_match with identity_score, resolution_band (high/medium/low/unresolved), ranked candidates, and matched_signals. Use when you have partial or combined identity information and want a single-call resolution with confidence scoring."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("identify_entity_by_signals"),
    },
    {
      name: "retrieve_related_entities",
      description: desc(
        "retrieve_related_entities",
        "Retrieve entities connected to a given entity via relationships. Supports n-hop traversal. Pass at and/or at_ingested to filter observations currently stored and associated with each entity by T, not event (valid) time; same meaning as on retrieve_entity_snapshot, and at_ingested also excludes backfills. An edge is returned only if the edge and both endpoint entities exist as of T, entity snapshots are replayed as of T, and edges soft-deleted as of T are excluded (the current read does not filter soft-deleted edges). Current deletion visibility takes precedence over at and at_ingested: an entity deleted later stays hidden from historical traversal. It replays observations in memory, so it costs more than a current read; max_hops is not capped, so keep it small."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_id: {
            type: "string",
            description: "Starting entity ID",
          },
          relationship_types: {
            type: "array",
            items: { type: "string" },
            description:
              "Filter by relationship types (e.g., ['PART_OF', 'REFERS_TO']). If empty, includes all types.",
          },
          direction: {
            type: "string",
            enum: ["inbound", "outbound", "both"],
            description: "Direction of relationships to traverse",
            default: "both",
          },
          max_hops: {
            type: "number",
            description: "Maximum number of relationship hops (1 = direct, 2 = 2-hop, etc.)",
            default: 1,
          },
          include_entities: {
            type: "boolean",
            description: "Whether to include full entity snapshots in response",
            default: true,
          },
          at: {
            type: "string",
            description:
              "Write-time cutoff on observed_at (ISO 8601), not event (valid) time: the state reduced from currently stored and associated observations at T. Same meaning as 'at' on retrieve_entity_snapshot; edges, endpoint existence and entity snapshots are reduced from observations currently stored and associated at T, so anything written after T is excluded.",
          },
          at_ingested: {
            type: "string",
            description:
              "Write-time cutoff on created_at (ISO 8601): a cutoff over observations currently stored and associated with each entity. Same meaning as 'at_ingested' on retrieve_entity_snapshot; also excludes backfills (observations written after T even if their observed time is earlier). When both are supplied, both bounds apply.",
          },
        },
        required: ["entity_id"],
      },
    },
    {
      name: "retrieve_graph_neighborhood",
      description: desc(
        "retrieve_graph_neighborhood",
        "Retrieve complete graph neighborhood around a node (entity or source): related entities, relationships, sources, and events. Currently deleted entities are hidden; this tool has no as_of cutoff parameter."
      ),
      inputSchema: {
        type: "object",
        properties: {
          node_id: {
            type: "string",
            description: "Node ID (entity_id or source_id) to get neighborhood for",
          },
          node_type: {
            type: "string",
            enum: ["entity", "source"],
            description: "Type of node ('entity' for entities, 'source' for sources)",
            default: "entity",
          },
          include_relationships: {
            type: "boolean",
            description: "Include relationships in response",
            default: true,
          },
          include_sources: {
            type: "boolean",
            description: "Include related sources in response",
            default: true,
          },
          include_events: {
            type: "boolean",
            description: "Include timeline events in response",
            default: true,
          },
          include_observations: {
            type: "boolean",
            description: "Include observations (for entities only)",
            default: false,
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 500,
            description: "Maximum number of relationships to return. Default 100, max 500.",
            default: 100,
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "Number of relationships to skip (for pagination). Default 0.",
            default: 0,
          },
        },
        required: ["node_id"],
      },
    },
    {
      name: "store",
      description: desc(
        "store",
        "Save, create, or record entities and files into Neotoma. Use this tool to store any structured data — tasks, notes, contacts, transactions, events, plans, issues, receipts, decisions, or any other entity type. Also handles file uploads (base64 or path). Alias names: store, save, create entity, add record, ingest, persist. For files: provide EITHER file_content (base64-encoded) + mime_type OR file_path. For structured data: provide entities array. File inputs are stored raw with content-addressed SHA-256 deduplication per user. Agents should parse and extract entities before storing when they need structured data from a file; include an explicit interpretation block only when those entities are source-derived and should create a Source -> Interpretation -> Observation provenance link. Ordinary structured/chat-native stores omit interpretation and keep observations.interpretation_id null. Every entity must carry entity_type as a non-empty string (the type shortcut is not accepted); a missing or malformed entity_type is refused with ERR_INVALID_ENTITY_TYPE before anything is written. IMPORTANT FOR STRUCTURED DATA: When storing structured entities with an unregistered entity_type, the system automatically infers and creates a user-specific schema from the data structure. Agents must include ALL fields from the source data, not just fields that match the entity schema. Schema fields are stored in observations (validated), while non-schema fields are automatically stored in raw_fragments. The response's related_entities array is compact by default ({id, entity_type, canonical_name} per entity linked to what you stored); pass include_related_snapshots: true only if you need each related entity's full row and snapshot, otherwise retrieve it by id."
      ),
      inputSchema: {
        ...storeBaseSchema,
        type: "object",
        properties: {
          ...storeBaseProperties,
          file_content: {
            type: "string",
            description:
              "Base64-encoded file content. Use file_path for local files instead of base64 encoding.",
          },
          file_path: {
            type: "string",
            description:
              "A path on the SERVER's filesystem, not yours. The file is read by the Neotoma instance, so this only works when your client runs on the same machine as the instance — the axis is co-located vs remote, not desktop vs web. Against a hosted or otherwise remote instance it cannot see your disk and is rejected with ERR_FILE_PATH_IS_SERVER_LOCAL. To send a file from a remote client: upload the bytes (POST /sources/upload, multipart/form-data) and pass the returned source_id, or inline small files with file_content (base64) + mime_type. MIME type is auto-detected from the content or extension when not provided.",
          },
          mime_type: {
            type: "string",
            description:
              "MIME type (e.g., 'application/pdf', 'text/csv') - required with file_content, optional with file_path (auto-detected from extension)",
          },
          original_filename: {
            type: "string",
            description:
              "Original filename or source label (optional). For unstructured: auto-detected from file_path if not provided. For structured (entities): omit when data is agent-provided (no file origin); the source will have no filename. Pass only when mirroring a real file name or when a display label is desired.",
          },
          source_storage: {
            type: "string",
            enum: ["inline", "reference"],
            description:
              "Storage mode for file ingestion. Default 'inline' copies bytes into the database (portable, durable). 'reference' stores only a path + metadata row without copying bytes — zero DB bloat, but host-local and depends on the file staying in place. Requires file_path (not file_content). Derivations (observations/entities) are still materialized at ingest. Use 'reference' for large local files you control; use 'inline' for anything that must be shared or portable.",
          },
        },
      },
    },
    {
      name: "parse_file",
      description: desc(
        "parse_file",
        "Parse local or base64-encoded files into agent-readable text and page images without storing anything. Use for PDFs or other files you need to inspect before structured storing."
      ),
      inputSchema: {
        type: "object",
        properties: {
          file_content: {
            type: "string",
            description: "Base64-encoded file content.",
          },
          file_path: {
            type: "string",
            description: "Local file path. Preferred in local environments.",
          },
          mime_type: {
            type: "string",
            description: "Optional MIME type. Auto-detected from file_path when omitted.",
          },
          original_filename: {
            type: "string",
            description: "Optional filename hint for MIME detection and PDF parsing.",
          },
        },
        required: [],
      },
    },
    {
      name: "correct_transaction",
      description:
        "Atomically compare and correct declared fields on multiple entities. Supply each loaded observation count and expected fields. Any conflict, denied write or snapshot mismatch rolls back every change. Retry the identical request and key after uncertainty. This primitive does not authorize application-level approval.",
      inputSchema: getOpenApiInputSchemaOrThrow("correct_transaction"),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    {
      name: "correct",
      description: `Create a priority-1000 correction observation to override lower-priority extracted fields. ${CORRECTION_RULE_TEXT} Read back the entity snapshot and field provenance before claiming the correction took effect. On a merge_array field send the complete list you want, not just the change (pass [] to clear it, and expected_version if another writer may change it concurrently).`,
      inputSchema: {
        type: "object",
        properties: {
          user_id: {
            type: "string",
            description: "Optional. Inferred from authentication if omitted.",
          },
          entity_id: {
            type: "string",
            description: "Entity ID to correct",
          },
          entity_type: {
            type: "string",
            description: "Entity type",
          },
          field: {
            type: "string",
            description: "Field name to correct",
          },
          value: {
            description: "Corrected value",
          },
          idempotency_key: {
            type: "string",
            description: "Required. Client-provided idempotency key for replay-safe corrections.",
          },
          expected_version: {
            type: "string",
            description:
              "Optional opaque entity_version from a current entity read. A stale token returns ERR_FIELD_VERSION_CONFLICT and writes nothing.",
          },
          overwrite: {
            type: "boolean",
            description: "Apply even when expected_version is stale. Ignored when it is omitted.",
          },
        },
        required: ["entity_id", "entity_type", "field", "value", "idempotency_key"],
      },
    },
    {
      name: "patch_array_item",
      description: desc(
        "patch_array_item",
        "Atomically patch one item of a structured array field by key, instead of read-modify-full-array-write. Loads the current array fresh, finds/replaces the item matching key_field/key_value, and writes the reconciled array as one new observation. Concurrent patches to DIFFERENT keys both survive. Pass expected_item_version (from a prior patch's response) to detect a same-key race, or expected_item_absent for race-safe creation; a conflict returns the current item instead of overwriting."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("patch_array_item"),
    },
    {
      name: "merge_entities",
      description: desc(
        "merge_entities",
        "Merge duplicate entities. Rewrites observations from source entity to target entity and marks source as merged."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("merge_entities"),
    },
    {
      name: "split_entity",
      description: desc(
        "split_entity",
        "R5 inverse of merge_entities. Re-points a predicate-selected subset of an entity's observations onto a new or pre-existing entity to repair over-merges (typically the pre-v1.2 heuristic name_key:title collapse on session-scoped types). Schema-agnostic predicate — supply any of observed_at_gte, source_id_in, or observation_field_equals. Split reassigns observations to another entity by rebinding entity_id; it does not change their content fields. Idempotent via (user_id, idempotency_key) — reuse with a different predicate returns ERR_IDEMPOTENCY_MISMATCH. Typed relationships remain bound to the source; rebuild them with create_relationship."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("split_entity"),
    },
    {
      name: "list_potential_duplicates",
      description: desc(
        "list_potential_duplicates",
        "List candidate duplicate entity pairs for an entity_type. Read-only; never auto-merges. Hand off confirmed pairs to merge_entities."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_type: {
            type: "string",
            description: "Entity type to scan for duplicates (e.g. contact, company).",
          },
          threshold: {
            type: "number",
            minimum: 0,
            maximum: 1,
            description:
              "Similarity threshold in (0, 1]. Defaults to the schema's duplicate_detection_threshold or 0.85.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum number of candidate pairs to return. Defaults to 50.",
          },
          user_id: {
            type: "string",
            description: "Optional. Inferred from authentication if omitted.",
          },
        },
        required: ["entity_type"],
      },
    },
    {
      name: "delete_entity",
      description: desc(
        "delete_entity",
        "Hide an entity from snapshot and entity-list reads through a lifecycle observation. Other reads may still return it (issue #2010). After the explicit authority cutover, serialized action sequence controls visibility; before cutover, existing legacy behavior applies. Each accepted request is a separate action, without an idempotency key or conditional rollback baseline. There is no supported public path for hard erasure."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_id: {
            type: "string",
            description: "Entity ID to delete",
          },
          entity_type: {
            type: "string",
            description: "Entity type (e.g. company, person)",
          },
          reason: {
            type: "string",
            description: "Optional reason for deletion (audit)",
          },
          user_id: {
            type: "string",
            description: "Optional. Inferred from authentication if omitted.",
          },
        },
        required: ["entity_id", "entity_type"],
      },
    },
    {
      name: "delete_relationship",
      description: desc(
        "delete_relationship",
        "Delete a relationship. Requires the exact relationship_type between the two entities; if unknown, call list_relationships with source_entity_id and target_entity_id first to discover it. Creates a deletion observation so the relationship is excluded from snapshots and queries. Reversible through a restoration action. Returns 404 with a discovery hint when no live relationship matches the supplied triple."
      ),
      inputSchema: {
        type: "object",
        properties: {
          relationship_type: {
            type: "string",
            description:
              "Exact relationship type of the existing edge — the same vocabulary " +
              "create_relationship writes. " +
              RELATIONSHIP_TYPE_DESCRIPTION,
          },
          source_entity_id: {
            type: "string",
            description: "Source entity ID",
          },
          target_entity_id: {
            type: "string",
            description: "Target entity ID",
          },
          reason: {
            type: "string",
            description: "Optional reason for deletion (audit)",
          },
          user_id: {
            type: "string",
            description: "Optional. Inferred from authentication if omitted.",
          },
        },
        required: ["relationship_type", "source_entity_id", "target_entity_id"],
      },
    },
    {
      name: "restore_entity",
      description: desc(
        "restore_entity",
        "Restore visibility of an entity through a lifecycle observation and expose its current factual reduction, including ordinary facts accepted while hidden. After the explicit authority cutover, serialized action sequence controls visibility; before cutover, existing legacy behavior applies. Each accepted request is a separate action, without an idempotency key or historical beforeimage restoration."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_id: {
            type: "string",
            description: "Entity ID to restore",
          },
          entity_type: {
            type: "string",
            description: "Entity type (e.g. company, person)",
          },
          reason: {
            type: "string",
            description: "Optional reason for restoration (audit)",
          },
          user_id: {
            type: "string",
            description: "Optional. Inferred from authentication if omitted.",
          },
        },
        required: ["entity_id", "entity_type"],
      },
    },
    {
      name: "restore_relationship",
      description: desc(
        "restore_relationship",
        "Restore a deleted relationship. Creates a restoration observation that outranks earlier observations. Relationship becomes visible in snapshots and queries again; later explicit deletion remains possible."
      ),
      inputSchema: {
        type: "object",
        properties: {
          relationship_type: {
            type: "string",
            description:
              "Exact relationship type of the existing edge — the same vocabulary " +
              "create_relationship writes. " +
              RELATIONSHIP_TYPE_DESCRIPTION,
          },
          source_entity_id: {
            type: "string",
            description: "Source entity ID",
          },
          target_entity_id: {
            type: "string",
            description: "Target entity ID",
          },
          reason: {
            type: "string",
            description: "Optional reason for restoration (audit)",
          },
          user_id: {
            type: "string",
            description: "Optional. Inferred from authentication if omitted.",
          },
        },
        required: ["relationship_type", "source_entity_id", "target_entity_id"],
      },
    },
    {
      name: "get_entity_type_counts",
      description: desc(
        "get_entity_type_counts",
        "Return canonical entity counts by entity_type for the authenticated user, sorted by count descending. Use this when you need row counts by type; do not infer counts from list_entity_types field_count."
      ),
      inputSchema: {
        type: "object",
        properties: {
          user_id: {
            type: "string",
            description: "Optional. Inferred from authentication if omitted.",
          },
        },
        required: [],
      },
    },
    {
      name: "list_relationship_types",
      description: desc(
        "list_relationship_types",
        "List the relationship types this instance PERMITS. This is the registry census, " +
          "not a survey of what has been written: a type registered a moment ago with zero " +
          "edges appears here, which is what you need when discovering what you may write " +
          "BEFORE writing it. Call this instead of assuming a fixed vocabulary. " +
          "source_entity_types, target_entity_types, inverse and symmetric are advisory " +
          "metadata and are NOT enforced at write time; acyclic IS enforced. edge_count, " +
          "when requested, means rows written and is never evidence of registration."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("list_relationship_types"),
    },
    {
      name: "register_relationship_type",
      description: desc(
        "register_relationship_type",
        "Add a relationship type to this instance's vocabulary, so an edge you need can be " +
          "named rather than bent onto an existing type or simulated as a field on an entity. " +
          "Registration is append-only: re-registering supersedes with a newer row, " +
          "deregistering appends a deactivated one, and nothing is updated in place. " +
          'scope defaults to "user"; registering at "global" scope changes the vocabulary ' +
          "for every tenant and requires an explicit register_relationship_type capability. " +
          "Read the result back with list_relationship_types."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("register_relationship_type"),
    },
    {
      name: "list_entity_types",
      description: desc(
        "list_entity_types",
        "List all available entity types with their schema information and optional planning declarations. registry_coverage certifies a complete registered planning-level census only for an unfiltered, fully acquired principal-scoped registry result; fallback, invalid and incomplete reads are unknown. Optionally filter by keyword to find entity types relevant to your data. Uses hybrid search: keyword matching first (deterministic), then vector semantic search (semantic similarity). Use this action before storing structured data to determine the correct entity_type. Each version shown is the one YOUR writes resolve against: a schema scoped to you wins over the instance-wide one. describe_entity_type resolves the same way, so the two agree."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("list_entity_types"),
    },
    {
      name: "describe_entity_type",
      description: desc(
        "describe_entity_type",
        "Return the full schema for one entity_type: field names, types, descriptions, and which fields are required. Call this before store when you know the entity_type but not its declared fields, so the first store lands with no unknown_fields and no required_fields_missing warnings. The schema returned is the one YOUR writes resolve against: if this instance holds a schema scoped to you for this type, that is what you get, otherwise the instance-wide one. list_entity_types resolves the same way, so the two agree. Read-only."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("describe_entity_type"),
    },
    {
      name: "describe_instance_policy",
      description: desc(
        "describe_instance_policy",
        'Return this instance\'s data policy: what it is for, which entity types are in or out of scope, and which person-data gates it enforces. Call this on a new session against an unfamiliar instance, before storing, so your first write complies instead of being rejected. Returns {"policy": null, "entity_id": null} when the instance has no policy configured. entity_id is opaque — pass it to correct() when updating the policy remotely. Read-only.'
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("describe_instance_policy"),
    },
    {
      name: "analyze_schema_candidates",
      description: desc(
        "analyze_schema_candidates",
        "Analyze raw_fragments to identify fields that should be promoted to schema fields. Returns recommendations with confidence scores based on frequency and type consistency."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_type: {
            type: "string",
            description: "Entity type to analyze (optional, analyzes all if not provided)",
          },
          user_id: {
            type: "string",
            description: "User ID for user-specific analysis (optional)",
          },
          min_frequency: {
            type: "number",
            description: "Minimum frequency threshold (default: 5)",
            default: 5,
          },
          min_confidence: {
            type: "number",
            description: "Minimum confidence score 0-1 (default: 0.8)",
            default: 0.8,
          },
        },
        required: [],
      },
    },
    {
      name: "audit_undeclared_fragments",
      description: desc(
        "audit_undeclared_fragments",
        "Audit accumulated undeclared raw_fragments awaiting schema declaration. Values stored for fields not on an entity type's active schema are stored on observations but excluded from the snapshot until the field is declared. This read-only report lists, per entity_type, the fragment_keys not declared on the active schema, how many distinct entities carry each, and total occurrences — surfacing the stored-but-invisible backlog so it can be triaged into analyze_schema_candidates / register_schema / update_schema_incremental. Pair with the unknown_fields / required_fields_missing repair workflow described in the MCP instructions."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("audit_undeclared_fragments"),
    },
    {
      name: "get_schema_recommendations",
      description:
        "Get schema update recommendations for an entity type from raw_fragments analysis, agent suggestions, or inference.",
      inputSchema: {
        type: "object",
        properties: {
          entity_type: {
            type: "string",
            description: "Entity type to get recommendations for",
          },
          user_id: {
            type: "string",
            description: "User ID for user-specific recommendations (optional)",
          },
          source: {
            type: "string",
            enum: ["raw_fragments", "agent", "inference", "all"],
            description: "Recommendation source (default: all)",
          },
          status: {
            type: "string",
            enum: ["pending", "approved", "rejected"],
            description: "Filter by recommendation status (default: pending)",
          },
        },
        required: ["entity_type"],
      },
    },
    {
      name: "update_schema_incremental",
      description: desc(
        "update_schema_incremental",
        "Incrementally update a schema by adding or removing fields, replacing the entity type's identity rule via canonical_name_fields, or replacing schema_definition.planning via a standalone planning declaration. Omitted planning preserves the current declaration; read_only never grants write authority. Adding fields creates a minor version bump; removing fields or changing canonical_name_fields creates a major version bump. Removed fields are excluded from future snapshots via schema-projection filtering, and removing a field does not delete observation data; re-adding the field shows stored values again. canonical_name_fields changes apply to new writes only — they do not retroactively re-key existing entities. Optionally migrates existing raw_fragments to observations for historical data backfill."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_type: {
            type: "string",
            description: "Entity type to update",
          },
          fields_to_add: {
            type: "array",
            description: "Fields to add to schema",
            items: {
              type: "object",
              properties: {
                field_name: { type: "string" },
                field_type: {
                  type: "string",
                  enum: ["string", "number", "date", "boolean", "array", "object"],
                },
                required: { type: "boolean", default: false },
                reducer_strategy: {
                  type: "string",
                  enum: ["last_write", "highest_priority", "most_specific", "merge_array"],
                },
              },
              required: ["field_name", "field_type"],
            },
          },
          fields_to_remove: {
            type: "array",
            description:
              "Field names to remove from schema (triggers major version bump). Removing a field does not delete observation data; re-add it later to show stored values again.",
            items: { type: "string" },
          },
          canonical_name_fields: {
            type: "array",
            description:
              'Replace the entity type\'s identity rule (how canonical_name / entity identity is derived). Triggers a major version bump. Each item is a single field name (string) or an all-required composite ({composite:[...]}). Rules are ORDERED PRECEDENCE WITH FALLBACK: the resolver uses the first rule whose fields are all present, not an unordered set. Example: [{"composite":["linkedin_url"]},"email","name"] keys on linkedin_url when present, else email, else name. Omit to keep the current rule. Passing [] clears the rule, but only succeeds when the schema also declares identity_opt_out; otherwise it is rejected (a schema must declare canonical_name_fields OR identity_opt_out). The existing reducer_config is preserved automatically — this is the safe way to re-key a type without reconstructing it. Applies to NEW writes only; it does NOT retroactively re-key existing entities (they keep their stored canonical_name until re-derived), so re-keying will not by itself merge existing duplicates. To see the current rule before replacing it, call describe_entity_type first; the update response also echoes the resolved canonical_name_fields.',
            items: {
              oneOf: [
                { type: "string" },
                {
                  type: "object",
                  properties: { composite: { type: "array", items: { type: "string" } } },
                  required: ["composite"],
                },
              ],
            },
          },
          planning: {
            type: "object",
            additionalProperties: false,
            required: ["level"],
            description:
              "Replace the registry planning-stratum declaration; omit to preserve. No edit or execution grant.",
            properties: { level: { type: "number" }, read_only: { type: "boolean" } },
          },
          schema_version: {
            type: "string",
            description: "New schema version (auto-increments if not provided)",
          },
          user_specific: {
            type: "boolean",
            description:
              'Explicit scope override. Omit this to write to whichever scope your own read of the schema resolved (global row, or your user-scoped override if you have one) — the common case, and the safe default. Pass true to create or extend a user-specific override for you even if you currently resolve the global row. Pass false to extend the global row even if you have a user-scoped override: the new global version is built from the current global schema, never from your override; if the type has no global registry row and no code-defined baseline (but has your user-scoped schema), the call returns ERR_SCHEMA_SCOPE_MISMATCH. The response\'s "scope" field reports which scope was actually written.',
          },
          user_id: {
            type: "string",
            description: "User ID for user-specific schema (required if user_specific=true)",
          },
          activate: {
            type: "boolean",
            description:
              "Activate schema immediately so it applies to new data (default: true). If false, schema is registered but not active.",
            default: true,
          },
          migrate_existing: {
            type: "boolean",
            description:
              'Migrate existing raw_fragments to observations for historical data backfill (default: false). Note: New data automatically uses updated schema after activation, migration is only for old data. The response\'s "migrated_existing" reflects whether anything actually promoted, and "migration_result.skipped" names any fragment groups that did not (e.g. ambiguous ownership, already promoted by a prior call) — a request with migrate_existing: true can legitimately promote zero fragments.',
            default: false,
          },
          force: {
            type: "boolean",
            description:
              'Bypass the entity-type naming guards (forbidden test-artifact patterns and the plural-name guard) for this call only. Required when entity_type is rejected with a message naming "force: true" as the remedy — e.g. a name the plural guard misclassifies (like "hypothesis"). Does not affect any other validation.',
            default: false,
          },
        },
        required: ["entity_type"],
      },
    },
    {
      name: "register_schema",
      description: desc(
        "register_schema",
        "Register a new schema or schema version (global or user-specific). This is also where you configure per-field CONFLICT RESOLUTION via reducer_config: pick a merge strategy per field (last_write [default], highest_priority, most_specific, merge_array) plus tie-breakers (observed_at, source_priority). To make an observation's source_priority actually take effect, set that field's strategy to highest_priority here — under the default last_write, source_priority is recorded but ignored."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("register_schema"),
    },
    {
      name: "create_interpretation",
      description: desc(
        "create_interpretation",
        "Create an interpretation row for an existing source from agent-extracted flat entities. Observations produced by this tool are linked to both source_id and interpretation_id. Use **`store`** with an interpretation block when the source-derived extraction can be batched in one store call."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("create_interpretation"),
    },
    {
      name: "list_interpretations",
      description: desc(
        "list_interpretations",
        "List interpretation runs for the authenticated user, optionally filtered by source_id."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("list_interpretations"),
    },
    {
      name: "get_authenticated_user",
      description:
        "Get the authenticated user ID for the current MCP session. Returns the user_id that is automatically used for all authenticated actions, plus a storage block: storage_backend is the active database driver (sqlite or libsql) and db_url_configured says whether a remote database URL is set. Read them together: sqlite = local file; libsql with db_url_configured false = local file; libsql with db_url_configured true = remote database (no db_path); db_in_memory true = in-process database with no file. The database URL is never returned.",
      inputSchema: {
        type: "object",
        properties: {},
        required: [],
      },
    },
    {
      name: "get_session_identity",
      description:
        "Resolve the current session's attribution: trust tier, AAuth / clientInfo fields, active anonymous-write policy, and whether the session is eligible for trusted writes. Safe to call as a preflight health check; does not write any rows.",
      inputSchema: {
        type: "object",
        properties: {},
        required: [],
      },
    },
    {
      name: "health_check_snapshots",
      description: desc(
        "health_check_snapshots",
        "Check for stale entity snapshots (snapshots with observation_count=0 but observations exist). Returns health status and count of stale snapshots."
      ),
      inputSchema: {
        type: "object",
        properties: {
          auto_fix: {
            type: "boolean",
            description: "If true, automatically recompute stale snapshots (default: false)",
            default: false,
          },
        },
        required: [],
      },
    },
    {
      name: "list_recent_changes",
      description: desc(
        "list_recent_changes",
        "List the most recently changed records across core Neotoma tables (entities, sources, observations, interpretations, relationships, timeline_events) for the authenticated user. Returns items ordered by latest activity_at."
      ),
      inputSchema: {
        type: "object",
        properties: {
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum number of items to return (default 50, max 200).",
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "Pagination offset (default 0).",
          },
        },
        required: [],
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "submit_entity",
      description: desc(
        "submit_entity",
        "Generic config-driven entity submission. Requires an active submission_config row for the target entity_type (operator-seeded; repo does not seed default submission_config rows). Creates the primary entity and, when configured, a linked conversation + initial message and optional guest_access_token. Does not run the GitHub-first issue mirror — use submit_issue for issues with GitHub discoverability."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_type: {
            type: "string",
            description:
              "Target entity type (must match an active submission_config target_entity_type).",
          },
          fields: {
            type: "object",
            additionalProperties: true,
            description:
              "Payload merged into the primary entity row (schema-required fields must be present).",
          },
          initial_message: {
            type: "string",
            description:
              "When conversation threading is enabled, overrides the first message body (defaults to fields.body or fields.content when omitted).",
          },
        },
        required: ["entity_type", "fields"],
      },
    },
    {
      name: "add_entity_message",
      description: desc(
        "add_entity_message",
        "Append a conversation_message to the thread linked to a submitted entity (RESolves conversation via REFERS_TO from the root entity, or creates one)."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_id: { type: "string", description: "Root submitted entity id." },
          message: { type: "string", description: "Message body (markdown)." },
        },
        required: ["entity_id", "message"],
      },
    },
    {
      name: "get_entity_submission_status",
      description: desc(
        "get_entity_submission_status",
        "Return retrieve_entity_snapshot (JSON) for a submitted entity. Pass guest_access_token when using submit-time token read-back."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_id: { type: "string" },
          guest_access_token: { type: "string", description: "Optional token from submit_entity." },
        },
        required: ["entity_id"],
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "list_entity_submissions",
      description: desc(
        "list_entity_submissions",
        "List entities of a given type for the authenticated user (retrieve_entities wrapper)."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_type: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 200 },
          offset: { type: "integer", minimum: 0 },
        },
        required: ["entity_type"],
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "sync_entity_submissions",
      description: desc(
        "sync_entity_submissions",
        "Sync external mirrors for submissions. entity_type issue delegates to GitHub issue sync; other types return a no-op payload until additional providers exist."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_type: { type: "string", description: "Defaults to issue when omitted." },
        },
        required: [],
      },
    },
    {
      name: "submit_issue",
      description: desc(
        "submit_issue",
        "Submit an issue to the operator's Neotoma instance (canonical store). " +
          "For public issues, optionally publishes to GitHub first for discoverability. " +
          "For private issues, stays within Neotoma only (never touches GitHub). " +
          "Creates a local `issue` entity + associated conversation for tracking. " +
          "Submits to the operator Neotoma instance (default base URL when unset: https://neotoma.markmhendrickson.com). Override with NEOTOMA_ISSUES_TARGET_URL or issues.target_url in config. " +
          "When a non-empty target URL is configured, the tool fails (MCP error) if that remote store is unreachable or rejects the request; a local row with sync_pending may still be written first. " +
          "When the operator accepts the issue, the response includes guest_access_token for token-scoped get_issue_status / add_issue_message read-back when the local snapshot does not already carry the token. " +
          "When `pushed_to_github` is false for a public issue, read `github_mirror_guidance` for recommended auth + manual GitHub create + entity update steps. " +
          "To file issues about a repo other than the one Neotoma is globally configured for, pass `target_repo` in `owner/repo` format. This overrides the GitHub mirror destination only — the Neotoma authoring home remains unchanged. " +
          "Reporter environment is REQUIRED: callers MUST provide at least one of `reporter_git_sha` or `reporter_app_version` (the SHA you reproduced against and/or the CLI/app version). Submissions missing both are rejected with `error_code: ERR_REPORTER_ENVIRONMENT_REQUIRED`. " +
          "No prior identity is required to submit: a remote caller with no Bearer token, no AAuth signature and no guest access token may open an issue whenever the operator instance's `issue` guest access policy permits guest writes. The `guest_access_token` is an OUTPUT of a successful submit, not a precondition for it, so first contact needs no credential. Anonymity covers submission ONLY — use the returned token for `add_issue_message` / `get_issue_status`. An operator can close the inbox with `NEOTOMA_ACCESS_POLICY_ISSUE=closed`, after which unauthenticated submits are rejected with `AUTH_REQUIRED`."
      ),
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Issue title." },
          body: { type: "string", description: "Issue body in markdown." },
          labels: {
            type: "array",
            items: { type: "string" },
            description: "Labels to apply (e.g. bug, doc_gap, enhancement).",
          },
          visibility: {
            type: "string",
            enum: ["public", "private"],
            description:
              "Use 'private' for PII-sensitive issues (Neotoma only, no GitHub mirror). Default: 'public'.",
          },
          reporter_git_sha: {
            type: "string",
            description:
              "Required (this OR reporter_app_version). Reporter git SHA (`git rev-parse HEAD`).",
          },
          reporter_git_ref: {
            type: "string",
            description: "Optional reporter git ref / branch name.",
          },
          reporter_channel: {
            type: "string",
            description: "Optional reporter channel (e.g. ci, local).",
          },
          reporter_app_version: {
            type: "string",
            description:
              "Required (this OR reporter_git_sha). Reporter app / CLI version (semver).",
          },
          reporter_ci_run_id: { type: "string", description: "Optional CI or workflow run id." },
          reporter_patch_source_id: {
            type: "string",
            description: "Optional source id for reporter patch artifact.",
          },
          target_repo: {
            type: "string",
            description:
              "Optional GitHub mirror destination override (`owner/repo`). " +
              "Use when filing issues about a repo other than the one Neotoma is globally configured for " +
              "(e.g. `markmhendrickson/ateles`). Overrides only the GitHub mirror — Neotoma authoring home is unchanged.",
          },
          conversation_turn_id: {
            type: "string",
            description:
              "Entity ID of the conversation turn (conversation_message entity) where this issue was observed. When provided, a REFERS_TO relationship is created from the filed issue to the conversation turn so the origin is traceable.",
          },
        },
        required: ["title", "body"],
        // Keep the top-level schema to a plain object for Codex/OpenAI
        // function-tool compatibility. The server still enforces that callers
        // provide at least one of reporter_git_sha or reporter_app_version.
      },
    },
    {
      name: "add_issue_message",
      description: desc(
        "add_issue_message",
        "Add a message to an existing issue thread. Pass Neotoma `issue` entity_id (from submit_issue, get_issue_status, or Inspector). Submits to the configured operator Neotoma instance first, creates a conversation_message locally, and may push a GitHub comment when the issue has a GitHub mirror. " +
          "Remote auth: when the local row mirrors a remote operator issue, the operator instance requires either (a) a guest_access_token — pass the token returned by submit_issue, or read it from the local issue entity snapshot — or (b) an agent_grant configured by the operator for your agent identity. " +
          "If the issue snapshot already stores guest_access_token you may omit it here; the server reads it automatically. " +
          "If add_issue_message returns AUTH_REQUIRED, it means neither path is satisfied: check that guest_access_token from submit_issue was preserved on the local entity, or ask the operator to configure an agent_grant via Inspector → Agents → Grants. " +
          "If the remote Neotoma append fails after local and/or GitHub side effects are recorded, the response includes `remote_submission_error` instead of throwing so callers do not create duplicate fallback comments. " +
          "On public issue threads, pass at least one of `reporter_git_sha` / `reporter_app_version` so each message records the environment it was authored against. Missing both emits a server-side warning; the message still persists."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_id: {
            type: "string",
            description:
              "Neotoma `issue` entity_id. Use the id returned by submit_issue or Inspector.",
          },
          issue_number: {
            type: "integer",
            minimum: 1,
            description:
              "GitHub issue number in the configured repo; use entity_id for private/local issues.",
          },
          body: { type: "string", description: "Message body in markdown." },
          guest_access_token: {
            type: "string",
            description:
              "Optional guest-scoped token for operator Neotoma read-through / remote append when mirroring a remote issue. If omitted, the issue entity's stored guest_access_token is used when present.",
          },
          reporter_git_sha: {
            type: "string",
            description:
              "Reporter git SHA (`git rev-parse HEAD`) the message author is testing against. Soft requirement on public issue threads.",
          },
          reporter_git_ref: {
            type: "string",
            description: "Optional reporter git ref / branch name.",
          },
          reporter_channel: {
            type: "string",
            description: "Optional reporter channel (e.g. ci, local).",
          },
          reporter_app_version: {
            type: "string",
            description:
              "Reporter app / CLI version (semver) the message author is testing. Soft requirement on public issue threads.",
          },
        },
        required: ["body"],
        // Keep the top-level schema to a plain object for Codex/OpenAI
        // function-tool compatibility. The server still enforces that callers
        // provide entity_id or issue_number.
      },
    },
    {
      name: "get_issue_status",
      description: desc(
        "get_issue_status",
        "Get the current status of an issue including its conversation messages. Pass Neotoma `issue` entity_id (from submit_issue or Inspector). " +
          "When the local row mirrors an operator issue (remote_entity_id + issues.target_url), fetches the latest status and thread from that target instance first. " +
          "Pass guest_access_token when the mirror requires a guest token and it is not stored on the local issue snapshot. " +
          "When the issue has a GitHub mirror, implicitly syncs from GitHub if local data is stale (>5min). Pass skip_sync=true to skip only the GitHub refresh."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_id: {
            type: "string",
            description:
              "Neotoma `issue` entity_id. Use the id returned by submit_issue or Inspector.",
          },
          issue_number: {
            type: "integer",
            minimum: 1,
            description:
              "GitHub issue number in the configured repo; use entity_id for private/local issues.",
          },
          skip_sync: {
            type: "boolean",
            description:
              "Skip implicit sync from GitHub when the issue has github_number (does not skip operator read-through for mirrored issues).",
          },
          guest_access_token: {
            type: "string",
            description:
              "Optional guest-scoped token for operator read-through when the local issue mirrors remote_entity_id on issues.target_url. If omitted, guest_access_token on the issue snapshot is used when present.",
          },
        },
        required: [],
        // Keep the top-level schema to a plain object for Codex/OpenAI
        // function-tool compatibility. The server still enforces that callers
        // provide entity_id or issue_number.
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "sync_issues",
      description: desc(
        "sync_issues",
        "Sync local Neotoma with a GitHub repo's issues. Pull leg: GitHub issues and their messages " +
          "are pulled into local entities. Push leg: local public issues with no github_number are " +
          "sanitized (PII stripped) and created on GitHub, then updated locally with the returned " +
          "number/url. Target repo defaults to the server-configured repo (NEOTOMA_ISSUES_REPO); pass " +
          "`repo` (`owner/name`) to mirror a different repo for one call without changing server config. " +
          "The push leg is ON by default only for the configured default repo and OFF for any other " +
          "`repo` unless `push: true` is passed. Pass `commit: false` for a dry run that reports what " +
          "would be created, updated and pushed and writes nothing. Requires a GitHub token: " +
          "NEOTOMA_ISSUES_GITHUB_TOKEN in the server environment (or `gh auth login` on the server host). " +
          "Supports filtering by state, labels, and since date."
      ),
      inputSchema: {
        type: "object",
        properties: {
          state: {
            type: "string",
            enum: ["open", "closed", "all"],
            description: "Filter by issue state. Default: 'all'.",
          },
          labels: {
            type: "array",
            items: { type: "string" },
            description: "Filter by labels.",
          },
          since: {
            type: "string",
            description: "Only sync issues updated after this ISO date.",
          },
          repo: {
            type: "string",
            pattern: REPO_SLUG_PATTERN,
            description:
              "GitHub repository to mirror, `owner/name`. Defaults to the server-configured repo (`NEOTOMA_ISSUES_REPO` / `issues.repo`). Must be the configured repo or be listed in the server's `NEOTOMA_ISSUES_ALLOWED_REPOS` (or `issues.allowed_repos`). A malformed or non-permitted value is rejected before any GitHub request or write.",
          },
          push: {
            type: "boolean",
            description:
              "Run the push leg (local public → GitHub). Default: true when `repo` is omitted or equals the configured default repo; false for any other `repo`. Pass true to opt in for another repo.",
          },
          commit: {
            type: "boolean",
            description:
              "When false, dry run: report what would be created, updated and pushed (`plan`) and write nothing locally or on GitHub. Default: true.",
          },
        },
      },
    },
    {
      name: "subscribe",
      description: desc(
        "subscribe",
        "Create a substrate event subscription (webhook or SSE). Requires at least one of entity_types, entity_ids, or event_types. Webhook delivery requires webhook_url (HTTPS in production). The signing secret is returned only in this response. Give it to the user or store it in the receiver now; later reads do not return it, and it cannot be used to filter. To get a new one, unsubscribe and subscribe again."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("subscribe"),
    },
    {
      name: "unsubscribe",
      description: desc(
        "unsubscribe",
        "Deactivate a subscription by subscription_id (soft delete via correction)."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("unsubscribe"),
    },
    {
      name: "list_subscriptions",
      description: desc(
        "list_subscriptions",
        "List active substrate event subscriptions for the current user (webhook secrets omitted)."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("list_subscriptions"),
    },
    {
      name: "get_subscription_status",
      description: desc(
        "get_subscription_status",
        "Get current snapshot for one subscription by subscription_id (webhook secret omitted)."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("get_subscription_status"),
    },
    {
      name: "add_peer",
      description: desc(
        "add_peer",
        "Register a Neotoma peer for cross-instance sync (Phase 5). Stores a peer_config entity; returns shared_secret when auth_method is shared_secret and none was supplied. Governance entity types (e.g. issue, subscription) are refused from a peer until accept_governance_entity_types is set with correct on its peer_config; add_peer does not set it. The shared secret is returned only in this response; keep it now, later reads do not return it and it cannot be used to filter. To set a new one, use correct on field shared_secret of the peer_config entity and set the same value on the other instance (adding the same peer_id again is refused)."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("add_peer"),
    },
    {
      name: "remove_peer",
      description: desc(
        "remove_peer",
        "Deactivate a peer_config row by peer_id (soft delete via correction)."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("remove_peer"),
    },
    {
      name: "list_peers",
      description: desc(
        "list_peers",
        "List configured Neotoma peers for the current user (shared_secret redacted)."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("list_peers"),
    },
    {
      name: "get_peer_status",
      description: desc(
        "get_peer_status",
        "Return one peer_config snapshot by peer_id (secret redacted)."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("get_peer_status"),
    },
    {
      name: "sync_peer",
      description: desc(
        "sync_peer",
        "Run bounded peer sync: push eligible local observations to the peer and pull eligible remote snapshots for bilateral catch-up. Pulled rows whose entity_type is not admitted are counted in refused; pushed rows the peer refuses by entity type are counted in refused_by_peer, not failed."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("sync_peer"),
    },
    {
      name: "resolve_sync_conflict",
      description: desc("resolve_sync_conflict", RESOLVE_SYNC_CONFLICT_DESCRIPTION),
      inputSchema: getOpenApiInputSchemaOrThrow("resolve_sync_conflict"),
    },
    {
      name: "neotoma_turn_summary",
      description: desc(
        "neotoma_turn_summary",
        "Compute the per-turn Neotoma status line (msg N/M, stored K, retrieved L) plus an optional ui:// widget URI for ext-apps clients. Call at the end of every turn after the closing assistant store completes. Pass the assistant message's conversation_id and turn_key; the server resolves stored/retrieved/issue entities, turn ordinal, and total message count. Agents emit the returned status_line in the user-visible reply; ext-apps clients additionally render widget_uri inline when present."
      ),
      inputSchema: getOpenApiInputSchemaOrThrow("neotoma_turn_summary"),
      ...(turnSummaryWidgetResourceUri
        ? {
            _meta: {
              ui: { resourceUri: turnSummaryWidgetResourceUri },
              "openai/outputTemplate": turnSummaryWidgetResourceUri,
            },
          }
        : {}),
    },
    {
      name: "npm_check_update",
      description: desc(
        "npm_check_update",
        "Check if a newer npm version is available. Returns updateAvailable, message, and suggestedCommand. Call at session start to encourage user to upgrade."
      ),
      inputSchema: {
        type: "object",
        properties: {
          packageName: {
            type: "string",
            description: "npm package name (e.g. neotoma)",
          },
          currentVersion: {
            type: "string",
            description: "Current version reported by the client",
          },
          distTag: {
            type: "string",
            description: "Dist tag to check (default: latest)",
            default: "latest",
          },
          include_release_notes: {
            type: "boolean",
            description:
              "When true, fetches npm version metadata and optional GitHub release body (best-effort); adds release_url and excerpts. Default false to limit registry/GitHub load.",
            default: false,
          },
          include_capability_delta: {
            type: "boolean",
            description:
              "When true, adds new_tools, removed_tools, and capability_delta_recommendation to the response — a machine-readable list of MCP tools that were added or removed between currentVersion and the latest release. Sourced from the committed capability manifest (generated, not hand-maintained). Default false.",
            default: false,
          },
        },
        required: ["packageName", "currentVersion"],
      },
    },
    {
      name: "publish_rendered_page",
      description: desc(
        "publish_rendered_page",
        "Turn a rendered_page into a ready-to-share guest URL in one call. Pass an existing rendered_page entity_id, OR inline { title, html_body, custom_css } to create one first. Mints a guest_access_token scoped to that page and returns the absolute `…/entities/<id>/html?access_token=<token>` URL plus ttl_seconds — the link works for non-authenticated viewers. html_body is injected verbatim into a server template; do NOT include <html>/<head>/<body> wrappers. Note: each call mints a fresh token (raw tokens are not stored, only hashed), so repeated calls return new working URLs rather than a single stable one. A link opens only that page and lasts the shorter of its stored lifetime and NEOTOMA_GUEST_TOKEN_TTL_SECONDS (default 30 days); if a link returns 401 GUEST_TOKEN_INVALID, call publish_rendered_page again for a fresh link."
      ),
      inputSchema: {
        type: "object",
        properties: {
          entity_id: {
            type: "string",
            description:
              "Existing rendered_page entity id to publish. Omit to create a new page from the inline fields below.",
          },
          title: {
            type: "string",
            description:
              "Page title (used when creating a new rendered_page). Rendered into <title> and the <h1> if no html_body header overrides.",
          },
          html_body: {
            type: "string",
            description:
              "Page body HTML, injected verbatim into the server template. Do NOT include <html>/<head>/<body> wrappers. Used when creating a new rendered_page.",
          },
          custom_css: {
            type: "string",
            description:
              "Optional CSS injected as an inline <style> in <head> (used when creating a new rendered_page).",
          },
          meta_description: {
            type: "string",
            description:
              "Optional <meta name=description> value, escaped on render (used when creating a new rendered_page).",
          },
          idempotency_key: {
            type: "string",
            description:
              "Optional idempotency key for the inline-create path (mutating op). Same key + same content reuses the same rendered_page instead of creating a duplicate. Ignored when entity_id is supplied.",
          },
          user_id: {
            type: "string",
            description: "Optional. Inferred from authentication if omitted.",
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "manage_bundles",
      description: desc(
        "manage_bundles",
        "Inspect and manage Neotoma bundles (the deliverable unit shipping schemas, record-type docs, and skills). action=list returns all bundles with type/version/enabled/always_active/provides count; action=info (with bundle) returns full manifest detail; action=install/enable/disable (with bundle) toggle persisted enable state. Default-install bundles (core, infrastructure, core_workflows) are always active and cannot be disabled. Disabling a schema bundle stops its types from auto-creating under guided/locked while preserving existing data. Returns structured JSON."
      ),
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "info", "install", "enable", "disable"],
            description: "The bundle management action to perform.",
          },
          bundle: {
            type: "string",
            description:
              "Bundle name. Required for info, install, enable, and disable; ignored for list.",
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  ];

  return tools;
}

/** All tool names that Neotoma registers. */
export const NEOTOMA_TOOL_NAMES = [
  "retrieve_file_url",
  "retrieve_entity_snapshot",
  "list_observations",
  "retrieve_field_provenance",
  "create_relationship",
  "create_relationships",
  "list_relationships",
  "query_contacts_at_company",
  "get_relationship_snapshot",
  "retrieve_entities",
  "list_timeline_events",
  "retrieve_entity_by_identifier",
  "identify_entity_by_signals",
  "retrieve_related_entities",
  "retrieve_graph_neighborhood",
  "store",
  "parse_file",
  "correct",
  "correct_transaction",
  "patch_array_item",
  "merge_entities",
  "split_entity",
  "list_potential_duplicates",
  "delete_entity",
  "delete_relationship",
  "restore_entity",
  "restore_relationship",
  "get_entity_type_counts",
  "list_entity_types",
  "list_relationship_types",
  "register_relationship_type",
  "describe_entity_type",
  "describe_instance_policy",
  "analyze_schema_candidates",
  "audit_undeclared_fragments",
  "get_schema_recommendations",
  "update_schema_incremental",
  "register_schema",
  "create_interpretation",
  "list_interpretations",
  "get_authenticated_user",
  "get_session_identity",
  "health_check_snapshots",
  "list_recent_changes",
  "submit_issue",
  "add_issue_message",
  "get_issue_status",
  "sync_issues",
  "submit_entity",
  "add_entity_message",
  "get_entity_submission_status",
  "list_entity_submissions",
  "sync_entity_submissions",
  "subscribe",
  "unsubscribe",
  "list_subscriptions",
  "get_subscription_status",
  "add_peer",
  "remove_peer",
  "list_peers",
  "get_peer_status",
  "sync_peer",
  "resolve_sync_conflict",
  "npm_check_update",
  "neotoma_turn_summary",
  "publish_rendered_page",
  "manage_bundles",
] as const;

export type NeotomaToolName = (typeof NEOTOMA_TOOL_NAMES)[number];
