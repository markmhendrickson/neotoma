import { z } from "zod";
import { PlanningDeclarationSchema } from "./schema_planning.js";

import { isNeotomaEntityId } from "./neotoma_entity_id.js";
import { REPO_SLUG_FORMAT_MESSAGE, isValidRepoSlug } from "./repo_slug.js";
import { MAX_QUERY_OFFSET, MAX_SNAPSHOT_PAGE_SIZE } from "../services/entity_query_limits.js";

export const RELATIONSHIP_ENTITY_ID_FORMAT_HINT = "relationship_entity_id_format";
export const RELATIONSHIP_ENTITY_ID_FORMAT_ISSUE_CODE = "ERR_RELATIONSHIP_ENTITY_ID_FORMAT";

/**
 * #1943 tightenings on the entity-query surface. Both shapes below were accepted
 * before #1943 and now return a 400, so each ships a structured migration `hint`
 * alongside the tightening (docs/subsystems/errors.md § Tightening-change hint
 * obligation) and a matching legacy-payload fixture under
 * `tests/contract/legacy_payloads/v0.18.x/`.
 *
 * Hint text is surfaced to callers verbatim — it carries the upgrade path, not
 * diagnostic jargon about why the bound exists.
 */
export const ERR_OFFSET_TOO_DEEP_ISSUE_CODE = "ERR_OFFSET_TOO_DEEP";
export const OFFSET_TOO_DEEP_HINT =
  "Deep `offset` paging is no longer accepted past 2000: it re-scans every prior row, " +
  "so cost grows with depth. Page with `cursor` instead — read `next_cursor` from the " +
  "previous response and pass it back as `cursor` (drop `offset` entirely). Cursor paging " +
  "runs in constant time at any depth.";

/**
 * #1943: a `cursor` paired with a parameter whose query shape cannot honour a
 * keyset seek (offset, a non-entity_id sort, search, published filters,
 * snapshot_filters). Distinct from the two tightenings above: these combinations
 * were never valid, so this is a coherence guard, not a migration. Callers get a
 * structured `hint` naming the way out, matching the pattern this file already
 * sets for the tightenings (ux lens, #1946).
 */
export const ERR_CURSOR_COMBINATION_ISSUE_CODE = "ERR_CURSOR_COMBINATION";

export const ERR_SNAPSHOT_PAGE_TOO_LARGE_ISSUE_CODE = "ERR_SNAPSHOT_PAGE_TOO_LARGE";
export const SNAPSHOT_PAGE_TOO_LARGE_HINT =
  "`limit` above 500 is no longer accepted while `include_snapshots` is true: each snapshot " +
  "is hydrated synchronously. Either request 500 or fewer per page (use `cursor` to walk the " +
  "rest), or set `include_snapshots: false` if you only need identity fields, which lifts the cap.";

export const EntityIdSchema = z.object({
  entity_id: z.string(),
});

export const EntitySnapshotRequestSchema = z.object({
  entity_id: z.string(),
  include_cleared_fields: z.boolean().optional(),
  /**
   * Observation-time cutoff (ISO 8601). Computes the snapshot from currently stored
   * observations whose `observed_at` ≤ this timestamp. Public store and correct
   * stamp `observed_at` with the server clock at write time, so this answers
   * observations currently stored and associated with the entity by T, not "what was true in the world at T".
   * Domain date fields are ordinary fields, not a reducer time axis.
   */
  at: z.string().optional(),
  /**
   * Ingestion-time cutoff (ISO 8601). Computes the snapshot from currently stored
   * observations whose `created_at` (row-insertion time) ≤ this timestamp.
   * Public store and correct assign both timestamps during the write, but
   * assertion stamping and row insertion can occur at different moments.
   * The timestamps are not guaranteed to be identical. Neither cutoff
   * filters domain date fields.
   *
   * When both `at` and `at_ingested` are supplied, both bounds are applied
   * simultaneously (most conservative knowledge-as-of: an observation must
   * satisfy both `observed_at ≤ at` AND `created_at ≤ at_ingested`).
   */
  at_ingested: z.string().optional(),
  /**
   * Response text format. Defaults to `markdown` so MCP output is KV-cache
   * stable for LLMs (see canonical_markdown renderer). Use `json` for
   * machine-parseable output (e.g. CLI, tests, dashboards).
   */
  format: z.enum(["markdown", "json"]).optional(),
});

export const ListObservationsRequestSchema = z.object({
  entity_id: z.string(),
  limit: z.number().int().positive().optional().default(100),
  offset: z.number().int().nonnegative().optional().default(0),
  updated_since: z.string().optional(),
  created_since: z.string().optional(),
});

export const FieldProvenanceRequestSchema = z.object({
  entity_id: z.string(),
  field: z.string(),
});

/**
 * Relationship-type SHAPE validation (#1972 / G25).
 *
 * This was a closed 28-member `z.enum`. It is now a naming rule only:
 * MEMBERSHIP is decided against the runtime registry at the single enforcement
 * point in `services/relationships.ts`, not here.
 *
 * Splitting the two is the point. A Zod enum here was one of sixteen places
 * the vocabulary was written down and the only one of them a caller's error
 * message came from, so a type registered at runtime would have been refused
 * by the parser before the service that knew about it ever ran. Shape is
 * static and belongs here; membership is dynamic and does not.
 *
 * The pattern is casing-agnostic by necessity: the seeded vocabulary already
 * contains `PART_OF` and `part_of`, and `DEPENDS_ON` and `depends_on`.
 */
export const RELATIONSHIP_TYPE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export const RELATIONSHIP_TYPE_SHAPE_HINT =
  "Relationship type must be identifier-shaped: a letter, then letters, digits or " +
  "underscores, 1-64 characters. Call list_relationship_types to see the vocabulary " +
  "this instance accepts, or register_relationship_type to add to it.";

export const RelationshipTypeSchema = z.string().superRefine((value, ctx) => {
  if (!RELATIONSHIP_TYPE_NAME_PATTERN.test(value)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${RELATIONSHIP_TYPE_SHAPE_HINT} Received: ${JSON.stringify(value)}`,
      params: { code: "invalid_relationship_type_name", hint: RELATIONSHIP_TYPE_SHAPE_HINT },
    });
  }
});

export const CreateRelationshipRequestSchema = z.object({
  relationship_type: RelationshipTypeSchema,
  source_entity_id: z.string(),
  target_entity_id: z.string(),
  source_id: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
  user_id: z.string().optional(),
});

const CreateRelationshipBatchItemSchema = CreateRelationshipRequestSchema.omit({
  user_id: true,
}).extend({
  source_id: z.string().optional(),
});

export const CreateRelationshipsRequestSchema = z.object({
  relationships: z.array(CreateRelationshipBatchItemSchema).min(1),
  source_id: z.string().optional(),
  user_id: z.string().optional(),
});

const StoreRelationshipEndpointSchema = z.union([
  z.object({ source_index: z.number().int().min(0), source_entity_id: z.never().optional() }),
  z.object({ source_entity_id: z.string().min(1), source_index: z.never().optional() }),
]);

const StoreRelationshipTargetEndpointSchema = z.union([
  z.object({ target_index: z.number().int().min(0), target_entity_id: z.never().optional() }),
  z.object({ target_entity_id: z.string().min(1), target_index: z.never().optional() }),
]);

export const StoreRelationshipInputSchema = z
  .object({
    // Same shape rule as CreateRelationshipRequestSchema — previously a bare
    // z.string() here while create_relationship carried a 28-member enum, so
    // the two doors advertised different vocabularies. Membership is still the
    // service's job against the registry.
    relationship_type: RelationshipTypeSchema,
    source_index: z.number().int().min(0).optional(),
    source_entity_id: z.string().min(1).optional(),
    target_index: z.number().int().min(0).optional(),
    target_entity_id: z.string().min(1).optional(),
    metadata: z.record(z.unknown()).optional(),
  })
  .and(StoreRelationshipEndpointSchema)
  .and(StoreRelationshipTargetEndpointSchema)
  .superRefine((rel, ctx) => {
    if (typeof rel.source_entity_id === "string" && !isNeotomaEntityId(rel.source_entity_id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${RELATIONSHIP_ENTITY_ID_FORMAT_HINT}: source_entity_id must be a Neotoma entity id (ent_ followed by 24 lowercase hex digits, matching generateEntityId)`,
        path: ["source_entity_id"],
        params: {
          code: RELATIONSHIP_ENTITY_ID_FORMAT_ISSUE_CODE,
          hint: RELATIONSHIP_ENTITY_ID_FORMAT_HINT,
        },
      });
    }
    if (typeof rel.target_entity_id === "string" && !isNeotomaEntityId(rel.target_entity_id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${RELATIONSHIP_ENTITY_ID_FORMAT_HINT}: target_entity_id must be a Neotoma entity id (ent_ followed by 24 lowercase hex digits, matching generateEntityId)`,
        path: ["target_entity_id"],
        params: {
          code: RELATIONSHIP_ENTITY_ID_FORMAT_ISSUE_CODE,
          hint: RELATIONSHIP_ENTITY_ID_FORMAT_HINT,
        },
      });
    }
  });

/**
 * Record-wide as-of cutoffs (#2700). Same names and meaning as the
 * single-entity snapshot read (`EntitySnapshotRequestSchema`): `at` bounds an
 * observation's `observed_at`, `at_ingested` bounds its `created_at`, and
 * supplying both applies both (AND).
 */
const asOfTimestamp = (name: "at" | "at_ingested") =>
  z
    .string()
    .refine((value) => !isNaN(new Date(value).getTime()), {
      message: `Invalid timestamp format for '${name}'. Expected ISO 8601 format.`,
    })
    .optional();

export const AsOfCutoffFields = {
  at: asOfTimestamp("at"),
  at_ingested: asOfTimestamp("at_ingested"),
};

export const ListRelationshipsRequestSchema = z
  .object({
    ...AsOfCutoffFields,
    entity_id: z.string().optional(),
    source_entity_id: z.string().optional(),
    target_entity_id: z.string().optional(),
    direction: z
      .enum(["inbound", "outbound", "incoming", "outgoing", "both"])
      .optional()
      .default("both"),
    relationship_type: RelationshipTypeSchema.optional(),
    limit: z.number().int().positive().optional().default(100),
    offset: z.number().int().nonnegative().optional().default(0),
    include_deleted: z.boolean().optional().default(false),
    user_id: z.string().optional(),
  })
  .refine(
    (data) =>
      Boolean(
        data.entity_id || data.source_entity_id || data.target_entity_id || data.relationship_type
      ),
    {
      message:
        "At least one of entity_id, source_entity_id, target_entity_id, or relationship_type must be provided.",
    }
  );

/**
 * "Who do we have connected at company X" — read-only leads-graph lookup.
 * Resolves `company_name` (exact-normalized, then fuzzy) and returns the
 * contacts linked via a live `works_at` edge. See src/services/company_query.ts.
 */
export const QueryContactsAtCompanyRequestSchema = z.object({
  company_name: z.string().min(1, "company_name must not be empty"),
  /**
   * Which partner's network to search, matching the `user_id` override
   * pattern on ListRelationshipsRequestSchema. Must equal the authenticated
   * user's id today (no cross-tenant admission yet) — see
   * getAuthenticatedUserId in server.ts. Omit to search the authenticated
   * user's own graph.
   */
  owner_user_id: z.string().optional(),
  limit: z.number().int().positive().optional().default(100),
});

export const TimelineEventsRequestSchema = z.object({
  event_type: z.string().optional(),
  after_date: z.string().optional(),
  before_date: z.string().optional(),
  source_id: z.string().optional(),
  order_by: z.enum(["event_timestamp", "created_at"]).optional().default("event_timestamp"),
  limit: z.number().int().positive().optional().default(100),
  offset: z.number().int().nonnegative().optional().default(0),
});

const EntityQuerySortBySchema = z
  .union([
    z.enum([
      "entity_id",
      "canonical_name",
      "observation_count",
      "last_observation_at",
      /** ISO string at `snapshot.created_at` (e.g. GitHub issue opened / submitted time). */
      "submitted_at",
    ]),
    z.string().startsWith("snapshot."),
  ])
  .optional()
  .default("entity_id");
const EntityQuerySortOrderSchema = z.enum(["asc", "desc"]).optional().default("asc");

function validateEntityQueryCombinations(
  value: {
    search?: string;
    sort_by?: string;
    sort_order?: "asc" | "desc";
    published?: boolean;
    published_after?: string;
    published_before?: string;
    cursor?: string;
    offset?: number;
    limit?: number;
    include_snapshots?: boolean;
    snapshot_filters?: Record<string, unknown>;
  },
  ctx: z.RefinementCtx
): void {
  const normalizedSearch = typeof value.search === "string" ? value.search.trim() : "";
  const hasSearch = normalizedSearch.length > 0;
  const hasPublishedFilters =
    value.published !== undefined ||
    Boolean(value.published_after) ||
    Boolean(value.published_before);
  const hasNonDefaultSort =
    (value.sort_by && value.sort_by !== "entity_id") ||
    (value.sort_order && value.sort_order !== "asc");

  // #1943: cursor pagination.
  const hasCursor = typeof value.cursor === "string" && value.cursor.length > 0;

  // Cursor and a non-zero offset are two mutually exclusive ways to say "where to
  // start"; accepting both silently would hide a caller mistake. Offset defaults
  // to 0, so a bare cursor (offset omitted / 0) is fine.
  if (hasCursor && typeof value.offset === "number" && value.offset > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "cursor and offset cannot be combined; use one or the other",
      path: ["cursor"],
      params: {
        code: ERR_CURSOR_COMBINATION_ISSUE_CODE,
        hint: "Pass `cursor` alone. It already encodes where the walk resumes, so `offset` is redundant — drop `offset` entirely.",
      },
    });
  }

  // Keyset cursors are only sound for the default `entity_id` sort (unique,
  // index-backed key). Reject a cursor paired with any other sort rather than
  // silently falling back to offset (which would return results the caller
  // didn't ask to page this way). `undefined` is the entity_id default.
  if (hasCursor && value.sort_by !== undefined && value.sort_by !== "entity_id") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "cursor is only supported with the default sort_by=entity_id",
      path: ["cursor"],
      params: {
        code: ERR_CURSOR_COMBINATION_ISSUE_CODE,
        hint: "Keyset paging is only sound on the unique `entity_id` key. Either drop `sort_by` (the default is `entity_id`), or page this sort with `offset` instead of `cursor`.",
      },
    });
  }

  // Search reorders results by relevance (semantic/lexical), not by entity_id,
  // so a keyset cursor cannot page a search result set. Reject the combination
  // rather than return a page that ignores one of the two.
  if (hasCursor && hasSearch) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "cursor cannot be combined with search",
      path: ["cursor"],
      params: {
        code: ERR_CURSOR_COMBINATION_ISSUE_CODE,
        hint: "Search orders by relevance, not by `entity_id`, so a keyset cursor cannot resume it. Page search results with `offset`.",
      },
    });
  }

  // Published filters and snapshot_filters route the query into the
  // snapshot-driven scan (see `shouldUseSnapshotDrivenScan` in
  // entity_queries.ts), which paginates its own `snapshotQuery` by offset and
  // never applies the keyset seek. Accepting a cursor there would silently
  // ignore it and re-return the first page — the exact "returns a wrong page
  // instead of a structured error" failure the search/sort guards above exist
  // to prevent. Reject the combination for the same reason (#1943, qa lens).
  const hasSnapshotFilters =
    value.snapshot_filters != null && Object.keys(value.snapshot_filters).length > 0;
  if (hasCursor && (hasPublishedFilters || hasSnapshotFilters)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "cursor cannot be combined with published filters or snapshot_filters (they use a non-keyset scan); page those with offset, or remove the filters to use cursor",
      path: ["cursor"],
      params: {
        code: ERR_CURSOR_COMBINATION_ISSUE_CODE,
        hint: "These filters route the query into a snapshot-driven scan that cannot honour a keyset seek. Either drop the filters to use `cursor`, or page the filtered listing with `offset`.",
      },
    });
  }

  // Bound the legacy offset path: deep offset is O(offset) and blocks the event
  // loop (#1943). Point callers at cursor for deep pagination.
  //
  // This is a tightening — `offset: 3000` was accepted before #1943 — so it ships
  // a structured `hint` carrying the migration path, per docs/subsystems/errors.md
  // § Tightening-change hint obligation. The hint text is surfaced to callers
  // verbatim, so it states what to do, not why the bound exists.
  if (typeof value.offset === "number" && value.offset > MAX_QUERY_OFFSET) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `offset must not exceed ${MAX_QUERY_OFFSET}; use cursor for deep pagination`,
      path: ["offset"],
      params: {
        code: ERR_OFFSET_TOO_DEEP_ISSUE_CODE,
        hint: OFFSET_TOO_DEEP_HINT,
      },
    });
  }

  // Bound synchronous snapshot hydration: a large include_snapshots page
  // materializes an unbounded number of full snapshots on the event loop.
  // Also a tightening (`limit: 1000` with snapshots was accepted pre-#1943) —
  // same hint obligation applies.
  const includeSnapshots = value.include_snapshots !== false; // defaults true
  if (includeSnapshots && typeof value.limit === "number" && value.limit > MAX_SNAPSHOT_PAGE_SIZE) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `limit must not exceed ${MAX_SNAPSHOT_PAGE_SIZE} when include_snapshots is true; request fewer per page (optionally with cursor) or set include_snapshots=false`,
      path: ["limit"],
      params: {
        code: ERR_SNAPSHOT_PAGE_TOO_LARGE_ISSUE_CODE,
        hint: SNAPSHOT_PAGE_TOO_LARGE_HINT,
      },
    });
  }

  if (hasSearch && hasPublishedFilters) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "search cannot be combined with published filters (published, published_after, published_before)",
      path: ["search"],
    });
  }

  if (hasSearch && hasNonDefaultSort) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "search cannot be combined with non-default sorting (sort_by/sort_order)",
      path: ["search"],
    });
  }

  if (
    value.published_after &&
    value.published_before &&
    value.published_after.localeCompare(value.published_before) > 0
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "published_after must be less than or equal to published_before",
      path: ["published_after"],
    });
  }
}

const SnapshotFilterSchema = z.object({
  op: z.enum(["eq", "in", "gt", "lt", "gte", "lte", "contains", "contains_word"]),
  value: z.any(),
});

/**
 * Snapshot field names are interpolated into a PostgREST column reference
 * (`snapshot->>${field}`) in `queryEntities`. Constrain them to safe
 * identifier characters so a crafted key cannot smuggle PostgREST operators
 * or filter syntax into the column expression. Dotted paths (e.g.
 * `address.city`) are permitted for nested snapshot access; every segment
 * must be a snake_case identifier.
 */
const SnapshotFieldNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)*$/,
    "snapshot_filters keys must be snake_case field identifiers (optionally dotted)"
  );

const EntitiesQueryRequestBaseSchema = z
  .object({
    entity_type: z.string().optional(),
    /**
     * Multi-type filter. When non-empty, results are restricted to entities
     * whose `entity_type` is in this list (an IN filter), OR-combined with the
     * singular `entity_type`. An empty array is treated as no filter (#1562).
     */
    entity_types: z.array(z.string()).optional(),
    search: z.string().optional(),
    limit: z.number().int().positive().optional().default(100),
    offset: z.number().int().nonnegative().optional().default(0),
    /**
     * #1943: Opaque keyset pagination cursor. Pass the `next_cursor` from a
     * prior response to fetch the next page in O(page size) time regardless of
     * depth (offset pagination is O(offset) and blocks the event loop on deep
     * pages). Treat it as opaque and pass it back verbatim. Only valid with the
     * default `sort_by=entity_id`; cannot be combined with a non-zero `offset`.
     */
    cursor: z.string().optional(),
    sort_by: EntityQuerySortBySchema,
    sort_order: EntityQuerySortOrderSchema,
    published: z.boolean().optional(),
    published_after: z.string().optional(),
    published_before: z.string().optional(),
    include_snapshots: z.boolean().optional().default(true),
    include_total: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "When false, omit total and skip counting for non-search listings; search still counts matches while gathering candidates."
      ),
    include_merged: z.boolean().optional().default(false),
    user_id: z.string().optional(),
    updated_since: z.string().optional(),
    created_since: z.string().optional(),
    /**
     * When true, omit `conversation`, `conversation_message`, and other chat
     * bookkeeping types from results. Default false: bookkeeping entities are
     * included unless the caller explicitly opts in to exclusion. The Inspector
     * header search and `/search` UI pass `true` explicitly.
     * Has no effect when `entity_type` already filters to a single bookkeeping
     * type (the explicit type filter wins).
     */
    exclude_bookkeeping: z.boolean().optional().default(false),
    /**
     * R3: filter entities whose observations were resolved with the given
     * `identity_basis`. Satisfied when ANY observation for the entity carries
     * this basis. Enables the Inspector "Ambiguous/heuristic" filter without
     * joining observations client-side. See
     * `src/services/entity_resolution.ts#IdentityBasis`.
     */
    identity_basis: z
      .enum(["schema_rule", "schema_lookup", "heuristic_name", "heuristic_fallback", "target_id"])
      .optional(),
    /**
     * Filter entities by snapshot field values. Keys are field names (e.g. "status"),
     * values specify operator and comparison value.
     */
    snapshot_filters: z.record(SnapshotFieldNameSchema, SnapshotFilterSchema).optional(),
    /**
     * When set to `"canonical_key"`, group entities sharing the same
     * `canonical_key` snapshot field into one synthesized result per key (#1604).
     */
    collapse_by: z.enum(["canonical_key"]).optional(),
  })
  .superRefine(validateEntityQueryCombinations);

export const EntitiesQueryRequestSchema = z.preprocess((input) => {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }

  const raw = input as Record<string, unknown>;
  return {
    ...raw,
    // Compatibility aliases used by some MCP clients/tools.
    search: raw.search ?? raw.search_query ?? raw.query,
  };
}, EntitiesQueryRequestBaseSchema);

const RetrieveEntitiesRequestBaseSchema = z
  .object({
    user_id: z.string().optional(),
    entity_type: z.string().optional(),
    /**
     * Multi-type filter. When non-empty, results are restricted to entities
     * whose `entity_type` is in this list (an IN filter), OR-combined with the
     * singular `entity_type` when both are provided. An empty array is treated
     * as no filter. Honored on both the plain listing and search paths so a
     * caller passing `entity_types` is never silently given an unfiltered
     * result set (#1562).
     */
    entity_types: z.array(z.string()).optional(),
    search: z.string().optional(),
    /**
     * Distance threshold for semantic search (L2, range ~0.9–1.5 in practice).
     * Results with distance >= threshold are dropped. Lower = stricter matching.
     * Typical values: 1.0 (very strict), 1.02 (moderate), 1.05 (loose).
     * Only applied when search is provided.
     */
    similarity_threshold: z.number().min(0).max(2).optional(),
    limit: z.number().int().positive().optional().default(100),
    offset: z.number().int().nonnegative().optional().default(0),
    /**
     * #1943: Opaque keyset pagination cursor. Pass the `next_cursor` from a
     * prior response to fetch the next page in O(page size) time regardless of
     * depth (offset pagination is O(offset) and blocks the event loop on deep
     * pages). Treat it as opaque and pass it back verbatim. Only valid with the
     * default `sort_by=entity_id`; cannot be combined with a non-zero `offset`
     * or with `search`.
     */
    cursor: z.string().optional(),
    sort_by: EntityQuerySortBySchema,
    sort_order: EntityQuerySortOrderSchema,
    published: z.boolean().optional(),
    published_after: z.string().optional(),
    published_before: z.string().optional(),
    include_snapshots: z.boolean().optional().default(true),
    include_total: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "When false, omit total and skip counting for non-search listings; search still counts matches while gathering candidates."
      ),
    include_merged: z.boolean().optional().default(false),
    updated_since: z.string().optional(),
    created_since: z.string().optional(),
    /**
     * When true, omit `conversation`, `conversation_message`, and other chat
     * bookkeeping types from results. Default false: bookkeeping entities are
     * included unless the caller explicitly opts in to exclusion. The Inspector
     * header search and `/search` UI pass `true` explicitly.
     * Has no effect when `entity_type` already filters to a single bookkeeping
     * type (the explicit type filter wins).
     */
    exclude_bookkeeping: z.boolean().optional().default(false),
    /**
     * R3: filter entities whose observations were resolved with the given
     * `identity_basis`. Satisfied when ANY observation for the entity carries
     * this basis.
     */
    identity_basis: z
      .enum(["schema_rule", "schema_lookup", "heuristic_name", "heuristic_fallback", "target_id"])
      .optional(),
    /**
     * Filter entities by snapshot field values. Keys are field names (e.g. "status"),
     * values specify operator and comparison value.
     * Example: `{ "status": { "op": "eq", "value": "active" } }`
     */
    snapshot_filters: z.record(SnapshotFieldNameSchema, SnapshotFilterSchema).optional(),
    /**
     * When set to `"canonical_key"`, group entities that share the same
     * `canonical_key` snapshot field into one synthesized result per key (#1604).
     * The synthesized result carries `sightings` (array of per-entity source_id +
     * entity_id + seen_at), `max_significance` (max significance across the
     * group), and `sighting_count`. Entities without a canonical_key are returned
     * as-is alongside the collapsed groups. Underlying rows are never merged.
     */
    collapse_by: z.enum(["canonical_key"]).optional(),
  })
  .superRefine(validateEntityQueryCombinations);

export const RetrieveEntitiesRequestSchema = z.preprocess((input) => {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }

  const raw = input as Record<string, unknown>;
  return {
    ...raw,
    // Compatibility aliases used by some MCP clients/tools.
    search: raw.search ?? raw.search_query ?? raw.query,
  };
}, RetrieveEntitiesRequestBaseSchema);

export const ObservationsQueryRequestSchema = z.object({
  observation_id: z.string().optional(),
  entity_id: z.string().optional(),
  entity_type: z.string().optional(),
  source_id: z.string().optional(),
  limit: z.number().int().positive().optional().default(100),
  offset: z.number().int().nonnegative().optional().default(0),
  user_id: z.string().optional(),
  updated_since: z.string().optional(),
  created_since: z.string().optional(),
});

/**
 * Classification of the *kind* of write being performed, orthogonal to
 * numeric `source_priority`. See `Observation.observation_source` in
 * openapi.yaml for the full semantic contract. The default
 * (`unspecified`, see `DEFAULT_OBSERVATION_SOURCE`) is applied by the write
 * path, not at parse time, so the store handlers can still tell "the caller
 * omitted the field" (which earns an `OBSERVATION_SOURCE_OMITTED` store
 * warning) apart from "the caller sent `unspecified`" (which does not).
 * Omission is not a claim about lineage: before #2241 it was recorded as
 * `llm_summary`, which asserted model authorship nobody had declared.
 *
 * NOTE (v0.17 → v0.18 breaking change, issue #1841): this is a CLOSED enum.
 * v0.17 accepted arbitrary `observation_source` strings; v0.18 restricts them
 * to the values below — an intentional breaking change, not a regression.
 * Custom v0.17 labels (e.g. `cboe_live`, `stale_cache`) now belong in the
 * free-form `data_source` field; map the closest enum value here.
 */
export const OBSERVATION_SOURCE_VALUES = [
  "sensor",
  "llm_summary",
  "workflow_state",
  "human",
  "import",
  "sync",
  // Lineage sentinel (#2241): the caller did not classify the write. Kept
  // last so existing positional consumers of this list are undisturbed.
  "unspecified",
] as const;

export const ObservationSourceSchema = z.enum(OBSERVATION_SOURCE_VALUES);

export type ObservationSource = z.infer<typeof ObservationSourceSchema>;

/**
 * Data origin (#2242): where the stored data came from — the file, sheet row,
 * URL, message, or API endpoint — as opposed to who wrote it (attribution,
 * `external_actor`). Caller-supplied claim, never verified or dereferenced by
 * the server. Persisted under `observations.provenance.data_origin`.
 *
 * Widening this enum is additive; narrowing it is a breaking change.
 */
export const DATA_ORIGIN_KINDS = [
  "file",
  "url",
  "email",
  "message",
  "api",
  "manual",
  "other",
] as const;

/** Per-field length caps keep provenance blobs bounded. */
export const DATA_ORIGIN_LIMITS = {
  locator: 2048,
  url: 2048,
  part: 512,
  system: 256,
  producer: 512,
  notes: 2000,
} as const;

/**
 * The reserved per-entity control key that carries an entity-level origin
 * override inside `entities[]`, peeled off before field validation exactly
 * like `target_id` / `intent`.
 */
export const DATA_ORIGIN_ENTITY_KEY = "data_origin";

/**
 * Origin fields are single-line identifiers. Control characters (C0, DEL, C1)
 * and the Unicode line/paragraph separators are refused so a stored value can
 * never read as extra lines or fields on a text surface.
 */
// eslint-disable-next-line no-control-regex
const DATA_ORIGIN_CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;

export const DATA_ORIGIN_CONTROL_CHAR_MESSAGE =
  "data_origin fields must be single-line text without control characters";

function dataOriginText(max: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !DATA_ORIGIN_CONTROL_CHARS.test(value), {
      message: DATA_ORIGIN_CONTROL_CHAR_MESSAGE,
    });
}

/** True when an absolute URL embeds userinfo (`user[:pass]@host`). */
function urlHasUserinfo(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.username !== "" || parsed.password !== "";
  } catch {
    return false;
  }
}

export const DataOriginSchema = z
  .object({
    kind: z.enum(DATA_ORIGIN_KINDS),
    locator: dataOriginText(DATA_ORIGIN_LIMITS.locator).optional(),
    part: dataOriginText(DATA_ORIGIN_LIMITS.part).optional(),
    system: dataOriginText(DATA_ORIGIN_LIMITS.system).optional(),
    url: z
      .string()
      .max(DATA_ORIGIN_LIMITS.url)
      .url()
      .refine((value) => /^https?:\/\//i.test(value), {
        message: "data_origin.url must be an absolute http(s) URL",
      })
      .refine((value) => !DATA_ORIGIN_CONTROL_CHARS.test(value), {
        message: DATA_ORIGIN_CONTROL_CHAR_MESSAGE,
      })
      .refine((value) => !urlHasUserinfo(value), {
        message:
          "data_origin.url must not embed credentials (user:pass@); remove them before storing",
      })
      .optional(),
    producer: dataOriginText(DATA_ORIGIN_LIMITS.producer).optional(),
    retrieved_at: z.string().datetime({ offset: true }).optional(),
    notes: dataOriginText(DATA_ORIGIN_LIMITS.notes).optional(),
  })
  .strict()
  .refine((value) => value.kind === "manual" || Boolean(value.locator), {
    message: "data_origin.locator is required unless kind is 'manual'",
    path: ["locator"],
  });

export type DataOrigin = z.infer<typeof DataOriginSchema>;

/**
 * Structured hint for the one tightening #2242 introduces: an entity that
 * already carried its own field named `data_origin` now has it read as the
 * reserved origin override. Surfaced as `details.hint` (via issue
 * `params.hint`) per docs/subsystems/errors.md § Tightening-change hint
 * obligation.
 */
export const DATA_ORIGIN_ENTITY_KEY_HINT =
  "entities[i].data_origin is a reserved per-entity origin override: an object with at least " +
  '`kind` (e.g. {"kind":"file","locator":"report.xlsx"}). If this entity type stores its own ' +
  "field named data_origin, rename that field (e.g. to origin_label).";

/**
 * Validate every per-entity `data_origin` override in an `entities[]` array.
 * Entity objects are otherwise open, so this is the only place the reserved
 * key is checked; issues carry `[index, "data_origin", ...]` paths.
 */
export function refineEntityDataOrigins(
  entities: Array<Record<string, unknown>> | undefined,
  ctx: z.RefinementCtx
): void {
  if (!Array.isArray(entities)) return;
  entities.forEach((entity, index) => {
    if (!entity || typeof entity !== "object") return;
    if (!Object.prototype.hasOwnProperty.call(entity, DATA_ORIGIN_ENTITY_KEY)) return;
    const result = DataOriginSchema.safeParse(entity[DATA_ORIGIN_ENTITY_KEY]);
    if (result.success) return;
    for (const issue of result.error.issues) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index, DATA_ORIGIN_ENTITY_KEY, ...issue.path],
        message: `Invalid reserved data_origin override: ${issue.message}`,
        params: { hint: DATA_ORIGIN_ENTITY_KEY_HINT, cause: issue.code },
      });
    }
  });
}

/**
 * `data_origin` describes where *entities* came from. A file-only store has no
 * entity observations to stamp, and the stored file is already its own origin
 * record (the `sources` row), so the claim is refused rather than dropped.
 */
export function dataOriginHasEntities(data: {
  data_origin?: unknown;
  entities?: unknown[];
  intake?: { mode?: string };
}): boolean {
  if (data.data_origin === undefined || data.intake?.mode === "overflow") return true;
  return Array.isArray(data.entities) && data.entities.length > 0;
}

export const DATA_ORIGIN_WITHOUT_ENTITIES_ISSUE = {
  message:
    "data_origin applies to the entities in a store request; a file-only store already records " +
    "its origin as the stored source. Send entities with data_origin, or omit data_origin.",
  path: ["data_origin"],
};

export const StoreInterpretationInputSchema = z
  .object({
    source_id: z.string().min(1).optional(),
    source_ref: z.enum(["structured", "unstructured"]).optional(),
    interpretation_config: z.record(z.unknown()).optional(),
  })
  .refine((data) => Boolean(data.source_id || data.source_ref), {
    message: "interpretation requires source_id or source_ref",
  });

export type StoreInterpretationInput = z.infer<typeof StoreInterpretationInputSchema>;

/**
 * `create_interpretation` does not apply a per-entity `data_origin` yet
 * (#2242 follow-up). Refuse the reserved key there rather than letting it land
 * as an unknown field in raw_fragments, where its `unknown_fields` hint could
 * lead an agent to declare a schema field that `store` can never write.
 */
export const CREATE_INTERPRETATION_DATA_ORIGIN_HINT =
  "create_interpretation does not accept a per-entity data_origin override yet: send these " +
  "entities through store with data_origin (request-level or per entity), or omit the key. If " +
  "this entity type stores its own field named data_origin, rename that field (e.g. to origin_label).";

export function refuseEntityDataOriginKey(
  entities: Array<Record<string, unknown>> | undefined,
  ctx: z.RefinementCtx
): void {
  if (!Array.isArray(entities)) return;
  entities.forEach((entity, index) => {
    if (!entity || typeof entity !== "object") return;
    if (!Object.prototype.hasOwnProperty.call(entity, DATA_ORIGIN_ENTITY_KEY)) return;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [index, DATA_ORIGIN_ENTITY_KEY],
      message: "data_origin is a reserved key that create_interpretation does not accept",
      params: { hint: CREATE_INTERPRETATION_DATA_ORIGIN_HINT },
    });
  });
}

export const CreateInterpretationRequestSchema = z.object({
  source_id: z.string().min(1),
  entities: z.array(z.record(z.unknown())).min(1).superRefine(refuseEntityDataOriginKey),
  interpretation_config: z.record(z.unknown()).optional(),
  relationships: z.array(StoreRelationshipInputSchema).optional(),
  idempotency_key: z.string().min(1).optional(),
  user_id: z.string().optional(),
});

export const StoreStructuredRequestSchema = z.object({
  expected_entity_absent: z.boolean().optional(),
  commit: z.boolean().optional().default(true),
  strict: z.boolean().optional().default(false),
  entities: z.array(z.record(z.unknown())),
  relationships: z.array(StoreRelationshipInputSchema).optional(),
  interpretation: StoreInterpretationInputSchema.optional(),
  source_priority: z.number().optional().default(100),
  observation_source: ObservationSourceSchema.optional(),
  /** Cross-instance sync: stamp observations with this peer id (Phase 5). */
  source_peer_id: z.string().min(1).optional(),
  idempotency_key: z.string().min(1),
  user_id: z.string().optional(),
  original_filename: z.string().optional(),
});

/** REST store/unstructured: file_content (base64) + mime_type, raw storage only. */
export const StoreUnstructuredRequestSchema = z.object({
  expected_entity_absent: z.boolean().optional(),
  file_content: z.string(),
  mime_type: z.string().min(1),
  idempotency_key: z.string().min(1).optional(),
  original_filename: z.string().optional(),
  user_id: z.string().optional(),
});

/**
 * Intake routing hint for `store()` (#1604). When `mode === "overflow"`, the
 * store tool bypasses graph insertion and appends the raw payload to the
 * NEOTOMA_OVERFLOW_SINK JSONL file instead. Entities, idempotency_key, and
 * file inputs are all optional in overflow mode.
 */
export const IntakeHintSchema = z.object({
  mode: z.enum(["graph", "overflow"]).default("graph"),
  reason: z.string().optional(),
});

export type IntakeHint = z.infer<typeof IntakeHintSchema>;

export const ExternalActorInputSchema = z
  .object({
    provider: z.literal("github"),
    login: z.string().min(1),
    id: z.number(),
    type: z.enum(["User", "Bot", "Organization"]).optional().default("User"),
    verified_via: z
      .enum(["claim", "linked_attestation", "oauth_link", "webhook_signature"])
      .optional()
      .default("claim"),
    delivery_id: z.string().optional(),
    event_type: z.string().optional(),
    repository: z.string().optional(),
    event_id: z.number().optional(),
    comment_id: z.number().optional(),
  })
  .strict();

export const StoreRequestSchema = z
  .object({
    expected_entity_absent: z.boolean().optional(),
    /**
     * MCP `store` response shape: full snapshots in `related_entities` instead
     * of the compact `{id, entity_type, canonical_name}` default. No effect on
     * what is written.
     */
    include_related_snapshots: z.boolean().optional(),
    user_id: z.string().optional(),
    entities: z.array(z.record(z.unknown())).superRefine(refineEntityDataOrigins).optional(),
    relationships: z.array(StoreRelationshipInputSchema).optional(),
    interpretation: StoreInterpretationInputSchema.optional(),
    source_priority: z.number().optional().default(100),
    observation_source: ObservationSourceSchema.optional(),
    source_peer_id: z.string().min(1).optional(),
    external_actor: ExternalActorInputSchema.optional(),
    /**
     * Data origin (#2242) for every entity in this request; an entity's own
     * `data_origin` key overrides it. Stamped into observation provenance.
     */
    data_origin: DataOriginSchema.optional(),
    idempotency_key: z.string().min(1).optional(),
    file_idempotency_key: z.string().min(1).optional(),
    file_content: z.string().optional(),
    file_path: z.string().optional(),
    mime_type: z.string().min(1).optional(),
    original_filename: z.string().optional(),
    source_storage: z.enum(["inline", "reference"]).optional().default("inline"),
    /** Plan/dry-run: resolve and report action per observation, skip inserts. */
    commit: z.boolean().optional().default(true),
    /** Refuse merges that resolve to an existing entity without a deterministic rule. */
    strict: z.boolean().optional().default(false),
    /**
     * Intake routing hint (#1604). When `mode === "overflow"`, the payload is
     * written to NEOTOMA_OVERFLOW_SINK instead of the graph. Entities and
     * idempotency_key are optional in overflow mode.
     */
    intake: IntakeHintSchema.optional(),
  })
  .refine(
    (data) => {
      if (data.intake?.mode === "overflow") return true; // overflow bypasses entity requirement
      const hasEntities = Boolean(data.entities && data.entities.length > 0);
      const hasFileContent = Boolean(data.file_content && data.mime_type);
      const hasFilePath = Boolean(data.file_path);
      return hasEntities || hasFileContent || hasFilePath;
    },
    {
      message:
        "Must provide either entities, file_path, or file_content with mime_type (or use intake.mode='overflow')",
    }
  )
  .refine(dataOriginHasEntities, DATA_ORIGIN_WITHOUT_ENTITIES_ISSUE);

export const MergeEntitiesRequestSchema = z.object({
  from_entity_id: z.string(),
  to_entity_id: z.string(),
  merge_reason: z.string().optional(),
  user_id: z.string().optional(),
});

/**
 * R5: declarative predicate for `split_entity`. Schema-agnostic — every
 * form reads a column every observation row carries (entity_id,
 * observed_at, source_id, fields blob). See
 * `src/services/entity_split.ts#SplitPredicate`.
 */
export const SplitPredicateSchema = z
  .object({
    observed_at_gte: z.string().optional(),
    source_id_in: z.array(z.string()).optional(),
    observation_field_equals: z
      .object({
        field: z.string().min(1),
        value: z.string().optional(),
        value_starts_with: z.string().optional(),
      })
      .refine((v) => v.value !== undefined || v.value_starts_with !== undefined, {
        message: "observation_field_equals requires either `value` or `value_starts_with`",
      })
      .optional(),
  })
  .refine(
    (v) =>
      v.observed_at_gte !== undefined ||
      (v.source_id_in !== undefined && v.source_id_in.length > 0) ||
      v.observation_field_equals !== undefined,
    {
      message:
        "Split predicate must declare at least one of observed_at_gte, source_id_in, observation_field_equals",
    }
  );

export const SplitEntityRequestSchema = z.object({
  source_entity_id: z.string().min(1),
  predicate: SplitPredicateSchema,
  new_entity: z.object({
    entity_type: z.string().min(1),
    canonical_name: z.string().min(1),
    target_entity_id: z.string().optional(),
  }),
  idempotency_key: z.string().min(1),
  reason: z.string().optional(),
  user_id: z.string().optional(),
});

export const DeleteEntityRequestSchema = z.object({
  entity_id: z.string(),
  entity_type: z.string(),
  reason: z.string().optional(),
  user_id: z.string().optional(),
});

export const DeleteRelationshipRequestSchema = z.object({
  relationship_type: RelationshipTypeSchema,
  source_entity_id: z.string(),
  target_entity_id: z.string(),
  reason: z.string().optional(),
  user_id: z.string().optional(),
});

export const RestoreEntityRequestSchema = z.object({
  entity_id: z.string(),
  entity_type: z.string(),
  reason: z.string().optional(),
  user_id: z.string().optional(),
});

export const RestoreRelationshipRequestSchema = z.object({
  relationship_type: RelationshipTypeSchema,
  source_entity_id: z.string(),
  target_entity_id: z.string(),
  reason: z.string().optional(),
  user_id: z.string().optional(),
});

export const CorrectEntityRequestSchema = z.object({
  entity_id: z.string(),
  entity_type: z.string().optional().default("unknown"),
  field: z.string(),
  value: z.unknown(),
  idempotency_key: z.string().min(1),
  user_id: z.string().optional(),
  /**
   * Optional entity-level optimistic-concurrency precondition (Waxwing ADR,
   * ent_4b41bb83a4faf4428a73bfc8). When supplied, the correction is refused
   * with `ERR_FIELD_VERSION_CONFLICT` if the entity's current
   * collision-safe `entity_version` no longer matches — unless `overwrite` is also
   * true. Omitted (the default): zero behavior change from the legacy
   * unconditional-insert path.
   */
  expected_version: z.string().optional(),
  /**
   * When true, proceed even if `expected_version` is stale. Mirrors
   * `batch_correction.ts`'s `overwrite` flag. Ignored when
   * `expected_version` is not supplied.
   */
  overwrite: z.boolean().optional(),
});

export const PatchArrayItemRequestSchema = z.object({
  entity_id: z.string().min(1),
  entity_type: z.string().min(1),
  field: z.string().min(1),
  key_field: z.string().min(1),
  // Keyed reduction treats null/missing as an unkeyed legacy item, so the
  // write surface accepts only non-null JSON scalars as stable identities.
  key_value: z.union([
    z.string(),
    z.number().finite().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
    z.boolean(),
  ]),
  item: z.record(z.unknown()),
  expected_item_version: z.string().optional(),
  /** Refuse if the keyed item already exists; used for race-safe creation. */
  expected_item_absent: z.boolean().optional(),
  idempotency_key: z.string().min(1),
  user_id: z.string().optional(),
});

export const ListEntityTypesRequestSchema = z.object({
  keyword: z.string().optional(),
  summary: z.boolean().optional().default(false),
});

export const DescribeEntityTypeRequestSchema = z.object({
  entity_type: z.string(),
  user_id: z.string().optional(),
});

export const RetrieveEntityByIdentifierSchema = z.object({
  identifier: z.string(),
  entity_type: z.string().optional(),
  user_id: z.string().optional(),
  by: z.string().optional(),
  limit: z.number().int().positive().optional(),
  include_observations: z.boolean().optional().default(false),
  observations_limit: z.number().int().positive().max(200).optional().default(20),
});

export const RetrieveRelatedEntitiesSchema = z.object({
  ...AsOfCutoffFields,
  entity_id: z.string(),
  relationship_types: z.array(RelationshipTypeSchema).optional(),
  direction: z.enum(["inbound", "outbound", "both"]).optional().default("both"),
  max_hops: z.number().int().positive().optional().default(1),
  include_entities: z.boolean().optional().default(true),
});

/**
 * Signal bag for {@link IdentifyEntityBySignalsSchema}. All fields are
 * optional strings; the resolver accepts any combination. Fields beyond the
 * five named ones (name/email/company/domain/phone) are treated as open-ended
 * string signals with a default weight of 0.4.
 */
export const EntitySignalsSchema = z
  .object({
    name: z.string().optional(),
    email: z.string().optional(),
    company: z.string().optional(),
    domain: z.string().optional(),
    phone: z.string().optional(),
  })
  .catchall(z.string().optional());

export const IdentifyEntityBySignalsSchema = z.object({
  signals: EntitySignalsSchema,
  entity_type: z.string().optional(),
  entity_types: z.array(z.string()).optional(),
  max_candidates: z.number().int().min(1).max(20).optional().default(5),
  include_observations: z.boolean().optional().default(false),
  user_id: z.string().optional(),
});

export const RetrieveGraphNeighborhoodSchema = z.object({
  node_id: z.string(),
  node_type: z.enum(["entity", "source"]).optional().default("entity"),
  include_relationships: z.boolean().optional().default(true),
  include_sources: z.boolean().optional().default(true),
  include_events: z.boolean().optional().default(true),
  include_observations: z.boolean().optional().default(false),
  limit: z.number().int().min(1).max(500).optional().default(100),
  offset: z.number().int().min(0).optional().default(0),
  user_id: z.string().optional(),
});

export const RelationshipSnapshotRequestSchema = z.object({
  relationship_type: RelationshipTypeSchema,
  source_entity_id: z.string(),
  target_entity_id: z.string(),
  user_id: z.string().optional(),
});

export const AnalyzeSchemaCandidatesRequestSchema = z.object({
  entity_type: z.string().optional(),
  user_id: z.string().optional(),
  min_frequency: z.number().int().positive().optional().default(5),
  min_confidence: z.number().min(0).max(1).optional().default(0.8),
});

export const AuditUndeclaredFragmentsRequestSchema = z.object({
  entity_type: z.string().optional(),
  user_id: z.string().optional(),
});

export const GetSchemaRecommendationsRequestSchema = z.object({
  entity_type: z.string(),
  user_id: z.string().optional(),
  source: z.enum(["raw_fragments", "agent", "inference", "all"]).optional(),
  status: z.enum(["pending", "approved", "rejected"]).optional(),
});

export const UpdateSchemaIncrementalRequestSchema = z
  .object({
    entity_type: z.string().min(1),
    fields_to_add: z
      .array(
        z.object({
          field_name: z.string(),
          field_type: z.enum(["string", "number", "date", "boolean", "array", "object"]),
          required: z.boolean().default(false),
          reducer_strategy: z
            .enum([
              "last_write",
              "highest_priority",
              "most_specific",
              "merge_array",
              "merge_array_by_key",
            ])
            .optional(),
          reducer_key_field: z.string().min(1).optional(),
        })
      )
      .optional(),
    fields_to_remove: z.array(z.string()).optional(),
    // #2018 — replace the entity's identity rule (canonical_name_fields).
    // Each rule is either a single field name (string) or an all-required
    // composite ({composite: [...]}). Omit to preserve the current rule.
    canonical_name_fields: z
      .array(z.union([z.string(), z.object({ composite: z.array(z.string()) })]))
      .optional(),
    planning: PlanningDeclarationSchema.optional(),
    schema_version: z.string().optional(),
    // #2374: stays OPTIONAL with no `.default()`. Whether the caller stated
    // an explicit scope intent is itself meaningful — `updateSchemaIncremental`
    // now defers to whatever scope its OWN read resolved when this is
    // omitted, and only treats it as a hard override when present. A
    // `.default(false)` here would erase that distinction before the
    // service ever saw it, which is exactly how the write-scope bug
    // shipped: every caller that didn't think about scope got `false`
    // indistinguishable from a caller who explicitly wanted global.
    user_specific: z.boolean().optional(),
    user_id: z.string().optional(),
    activate: z.boolean().default(true),
    migrate_existing: z.boolean().default(false),
    force: z.boolean().default(false),
  })
  .refine(
    (data) =>
      (data.fields_to_add && data.fields_to_add.length > 0) ||
      (data.fields_to_remove && data.fields_to_remove.length > 0) ||
      data.canonical_name_fields !== undefined ||
      data.planning !== undefined,
    {
      message:
        "At least one of fields_to_add, fields_to_remove, canonical_name_fields, or planning must be provided",
    }
  )
  .superRefine((data, ctx) => {
    for (const [index, field] of (data.fields_to_add ?? []).entries()) {
      if (field.reducer_strategy === "merge_array_by_key" && !field.reducer_key_field) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["fields_to_add", index, "reducer_key_field"],
          message: "reducer_key_field is required for merge_array_by_key",
        });
      }
    }
  });

export const RegisterSchemaRequestSchema = z.object({
  entity_type: z.string().min(1),
  schema_definition: z.record(z.unknown()).superRefine((value, ctx) => {
    if (Object.prototype.hasOwnProperty.call(value, "planning")) {
      const result = PlanningDeclarationSchema.safeParse(value.planning);
      if (!result.success)
        for (const issue of result.error.issues) {
          ctx.addIssue({ ...issue, path: ["planning", ...issue.path] });
        }
    }
  }),
  reducer_config: z.record(z.unknown()),
  schema_version: z.string().default("1.0"),
  user_specific: z.boolean().default(false),
  user_id: z.string().optional(),
  activate: z.boolean().default(false),
  force: z.boolean().default(false),
});

/** Bulk inspector actions on `issue` entities (close on GitHub when linked, then persist / delete). */
export const IssuesBulkEntityIdsRequestSchema = z.object({
  entity_ids: z.array(z.string().min(1)).min(1).max(100),
  user_id: z.string().optional(),
});

/** Append a message to an issue thread (Inspector + HTTP); mirrors MCP add_issue_message. */
export const IssuesAddMessageRequestSchema = z
  .object({
    entity_id: z.string().min(1).optional(),
    issue_number: z.number().int().positive().optional(),
    body: z.string().min(1),
    guest_access_token: z.string().min(1).optional(),
    /**
     * Soft requirement on public issue threads: when both `reporter_git_sha`
     * and `reporter_app_version` are missing the server emits a warning but
     * still persists the message. See docs/subsystems/issues.md.
     */
    reporter_git_sha: z.string().optional(),
    reporter_git_ref: z.string().optional(),
    reporter_channel: z.string().optional(),
    reporter_app_version: z.string().optional(),
    entity_ids_to_link: z.array(z.string().min(1)).optional(),
    user_id: z.string().optional(),
  })
  .refine(
    (v) =>
      (typeof v.entity_id === "string" && v.entity_id.trim().length > 0) ||
      (typeof v.issue_number === "number" && v.issue_number > 0),
    { message: "Provide entity_id or issue_number" }
  );

/** Create issue (HTTP + CLI parity with MCP submit_issue). */
export const IssuesSubmitRequestSchema = z.object({
  title: z.string().min(1),
  body: z.string().min(1),
  labels: z.array(z.string()).optional(),
  visibility: z.enum(["public", "private"]).optional(),
  reporter_git_sha: z.string().optional(),
  reporter_git_ref: z.string().optional(),
  reporter_channel: z.string().optional(),
  reporter_app_version: z.string().optional(),
  reporter_ci_run_id: z.string().optional(),
  reporter_patch_source_id: z.string().optional(),
  github_url: z.string().optional(),
  github_number: z.number().int().positive().optional(),
  author: z.string().optional(),
  local_issue_id: z.string().optional(),
  submission_timestamp: z.string().optional(),
  target_repo: z
    .string()
    .regex(/^[^/\s]+\/[^/\s]+$/, {
      message: "target_repo must be in owner/repo format.",
    })
    .optional(),
  entity_ids_to_link: z.array(z.string().min(1)).optional(),
  conversation_turn_id: z.string().min(1).optional(),
  user_id: z.string().optional(),
});

/** Issue status read (HTTP + CLI parity with MCP get_issue_status). */
export const IssuesGetStatusRequestSchema = z
  .object({
    entity_id: z.string().min(1).optional(),
    issue_number: z.number().int().positive().optional(),
    skip_sync: z.boolean().optional(),
    guest_access_token: z.string().min(1).optional(),
    user_id: z.string().optional(),
  })
  .refine(
    (v) =>
      (typeof v.entity_id === "string" && v.entity_id.trim().length > 0) ||
      (typeof v.issue_number === "number" && v.issue_number > 0),
    { message: "Provide entity_id or issue_number" }
  );

/**
 * Validated `owner/name` GitHub repository slug for `sync_issues` (HTTP + CLI + MCP).
 * Strict on purpose: see `src/shared/repo_slug.ts`.
 */
export const IssuesSyncRepoSchema = z
  .string()
  .refine((v) => isValidRepoSlug(v), { message: REPO_SLUG_FORMAT_MESSAGE });

/** GitHub mirror ingest (HTTP + CLI parity with MCP sync_issues). */
export const IssuesSyncRequestSchema = z.object({
  since: z.string().optional(),
  state: z.enum(["open", "closed", "all"]).optional(),
  labels: z.array(z.string()).optional(),
  /**
   * GitHub repository to mirror, `owner/name`. Defaults to the server-configured repo
   * (`NEOTOMA_ISSUES_REPO` / `issues.repo`). Validated before any GitHub call or write.
   */
  repo: IssuesSyncRepoSchema.optional(),
  /**
   * Push leg (local public issues with no github_number -> GitHub). When omitted it
   * defaults to true for the configured default repo and to false for any other `repo`.
   * Pass true to opt in explicitly.
   */
  push: z.boolean().optional(),
  /**
   * When false, run as a dry run: read GitHub and local state, report what would be
   * created, updated and pushed, and write nothing (no local store/correct, no GitHub
   * create). Default true.
   */
  commit: z.boolean().optional(),
  user_id: z.string().optional(),
});
