import { db } from "../../db.js";
import { getDb } from "../../repositories/db/connection.js";
import { certifySnapshotPopulation } from "../../services/entity_population_certificate.js";
import {
  queryEntities,
  normalizeEntityTypeFilter,
  computeNextCursor,
  filterCurrentLifecycleRecords,
} from "../../services/entity_queries.js";
import { decodeCursor } from "../../services/entity_cursor.js";
import { BOOKKEEPING_ENTITY_TYPES } from "../../services/memory_export.js";
import { suggestSingular } from "../../services/entity_type_guard.js";
import { logger } from "../../utils/logger.js";
import { assertFilterableFields, nameHoldsValue } from "../../services/secret_fields.js";
import { loadWithheldValues } from "../../services/secret_names.js";
import { enforceCurrentAgentRetrieveScope } from "../../services/agent_capabilities.js";
import { semanticSearchEntities } from "../../services/entity_semantic_search.js";
import {
  loadConceptTypeSynonyms,
  schemaRegistry,
  isHigherPrecedenceSchemaRow,
  type SchemaRegistryEntry,
} from "../../services/schema_registry.js";
import type { EntityWithProvenance } from "../../services/entity_queries.js";
import {
  createEntityReadContract,
  serviceEntityReadRequest,
  predicateValue,
  type EntityReadRequest,
  type EntityReadTrace,
  type EntityReadContract,
  type EntityFallbackReason,
} from "../entity_read_contract.js";

// Shared, dependency-free normalizer (#1572). Imported (and re-exported below
// for back-compat) so the schema registry can use the same function without an
// import cycle. See src/shared/search_normalization.ts.
import { normalizeSearchText } from "../search_normalization.js";
// Haystack builders live in a shared module so the snapshot writers that fill
// entity_snapshots.search_text build exactly the text search builds.
import {
  buildEntityLexicalSearchText,
  buildEntityLexicalSearchTextFromNormalized,
  loadRawFragmentTextByEntityId,
  searchableName,
  stringifySnapshot,
} from "../entity_search_text.js";

export interface SnapshotFilter {
  op: "eq" | "in" | "gt" | "lt" | "gte" | "lte" | "contains" | "contains_word";
  value?: unknown;
}

interface QueryEntitiesParams {
  readRequest?: EntityReadRequest;
  userId: string;
  entityType?: string;
  /**
   * Multi-type filter. When non-empty, results are restricted to entities whose
   * `entity_type` is in this list (an IN filter), OR-combined with the singular
   * `entityType`. Honored on the plain-listing, lexical, and semantic search
   * paths so a non-empty value is never silently ignored (#1562).
   */
  entityTypes?: string[];
  includeMerged?: boolean;
  includeSnapshots?: boolean;
  includeTotal?: boolean;
  sortBy?: string;
  sortOrder?: "asc" | "desc";
  published?: boolean;
  publishedAfter?: string;
  publishedBefore?: string;
  search?: string;
  similarityThreshold?: number;
  limit?: number;
  offset?: number;
  /** #1943: opaque keyset cursor; see EntityQueryOptions.cursor. */
  cursor?: string;
  updatedSince?: string;
  createdSince?: string;
  /** R3: filter entities by the identity_basis carried on their observations. */
  identityBasis?:
    | "schema_rule"
    | "schema_lookup"
    | "heuristic_name"
    | "heuristic_fallback"
    | "target_id";
  snapshotFilters?: Record<string, SnapshotFilter>;
  /**
   * When true, omit chat bookkeeping types (`conversation`, `conversation_message`,
   * etc.) from results. Default false — bookkeeping is included unless the caller
   * opts in. Has no effect when `entityType` already filters to a bookkeeping type.
   */
  excludeBookkeeping?: boolean;
}

const MAX_LEXICAL_CANDIDATES = 5000;

/** Extra lexical/semantic rank when a query token equals the row's entity_type (e.g. "plan" → plan). */
export const ENTITY_TYPE_KEYWORD_BOOST = 280;

/**
 * Generic English stopwords that carry no identity signal in a descriptive
 * multi-term query. Used only by the partial-token fallback (#1551) to avoid
 * letting filler words inflate overlap scores; strict all-token matching is
 * unaffected. Intentionally limited to domain-agnostic function words — no
 * site- or fixture-specific noise tokens (#1573): precision on descriptive
 * queries is the job of PARTIAL_MATCH_MIN_OVERLAP_RATIO, not an ad-hoc
 * denylist that would accrete a new entry every time a query trips the gate.
 */
const PARTIAL_MATCH_STOP_TOKENS = new Set([
  "a",
  "an",
  "and",
  "or",
  "the",
  "to",
  "of",
  "for",
  "with",
]);

/**
 * Minimum fraction of meaningful query tokens an entity must contain for the
 * partial-token fallback to surface it (#1551). Keeps precision reasonable on
 * long descriptive queries while still recovering rows that overlap most terms.
 */
const PARTIAL_MATCH_MIN_OVERLAP_RATIO = 0.5;

/**
 * Concept tokens / phrases present in a query that bridge to entity types.
 * Scans single tokens and adjacent token pairs (e.g. "bank account"). The
 * concept → entity_type map is supplied by the caller from schema
 * `query_synonyms` declarations (see {@link loadConceptTypeSynonyms}); this
 * function holds no hardcoded type knowledge per
 * docs/foundation/schema_agnostic_design_rules.md.
 */
export function conceptEntityTypeHints(
  searchTokens: string[],
  conceptSynonyms: Map<string, string>
): Set<string> {
  const hints = new Set<string>();
  if (conceptSynonyms.size === 0) {
    return hints;
  }
  for (let i = 0; i < searchTokens.length; i++) {
    const single = searchTokens[i];
    const singleHit = single ? conceptSynonyms.get(single) : undefined;
    if (singleHit) {
      hints.add(singleHit);
    }
    if (i + 1 < searchTokens.length) {
      const pair = `${searchTokens[i]} ${searchTokens[i + 1]}`;
      const pairHit = conceptSynonyms.get(pair);
      if (pairHit) {
        hints.add(pairHit);
      }
    }
  }
  return hints;
}

interface LexicalSearchEntityIdsParams {
  readTrace?: EntityReadTrace;
  userId: string;
  entityType?: string;
  /** Multi-type filter, OR-combined with `entityType` (#1562). */
  entityTypes?: string[];
  includeMerged?: boolean;
  search: string;
  /** Omit chat bookkeeping rows from product search (Inspector header, /search). */
  excludeBookkeeping?: boolean;
}

export function shouldExcludeBookkeepingFromSearch(entityType?: string): boolean {
  if (!entityType) {
    return true;
  }
  return !BOOKKEEPING_ENTITY_TYPES.has(entityType);
}

type SnapshotRow = {
  entity_id: string;
  snapshot?: unknown;
};

type LexicalMatch = {
  entityId: string;
  canonicalName: string;
  score: number;
};

// Re-export the shared normalizer (imported above) so existing references to
// `normalizeSearchText` from this module keep resolving (#1572).
export { normalizeSearchText };
export { buildEntityLexicalSearchText, buildEntityLexicalSearchTextFromNormalized };

const NO_VALUES: ReadonlySet<string> = new Set();

export function matchesSearchTokens(searchableText: string, searchTokens: string[]): boolean {
  return matchesNormalizedTokens(normalizeSearchText(searchableText), searchTokens);
}

/**
 * Same as `matchesSearchTokens` for text that is already normalized (e.g. the
 * haystack from `buildEntityLexicalSearchTextFromNormalized`), so the hot
 * lexical-search loop does not clean each entity's text a second time.
 */
export function matchesNormalizedTokens(normalizedText: string, searchTokens: string[]): boolean {
  if (searchTokens.length === 0) return false;
  return searchTokens.every((token) => normalizedText.includes(token));
}

/** True when a token matches entity_type exactly or as a conventional plural (plans → plan). */
export function searchTokenMatchesEntityType(token: string, entityType: string): boolean {
  const normalizedType = normalizeSearchText(entityType);
  const normalizedToken = normalizeSearchText(token);
  if (!normalizedType || !normalizedToken) {
    return false;
  }
  if (normalizedToken === normalizedType) {
    return true;
  }
  const singularToken = suggestSingular(normalizedToken);
  return singularToken === normalizedType;
}

export function entityTypeKeywordBoost(entityType: string, searchTokens: string[]): number {
  for (const token of searchTokens) {
    if (searchTokenMatchesEntityType(token, entityType)) {
      return ENTITY_TYPE_KEYWORD_BOOST;
    }
  }
  return 0;
}

function tokenIsEntityTypeFilter(token: string, typeFilterTokens: Set<string>): boolean {
  for (const typeToken of typeFilterTokens) {
    if (searchTokenMatchesEntityType(token, typeToken)) {
      return true;
    }
  }
  return false;
}

export function buildEntityTypeFilterTokens(
  searchTokens: string[],
  knownEntityTypes: Set<string>
): Set<string> {
  const filters = new Set<string>();
  for (const token of searchTokens) {
    const normalizedToken = normalizeSearchText(token);
    if (knownEntityTypes.has(normalizedToken)) {
      filters.add(normalizedToken);
      continue;
    }
    const singularToken = suggestSingular(normalizedToken);
    if (singularToken && knownEntityTypes.has(singularToken)) {
      filters.add(singularToken);
    }
  }
  return filters;
}

/**
 * Multi-word queries often include registered entity type names in titles
 * (e.g. "Schema Packs Strategy" should match a plan, not filter to strategy rows).
 * Drop type-filter tokens when removing them still leaves two or more text tokens.
 */
export function refineTypeFilterTokens(
  searchTokens: string[],
  typeFilterTokens: Set<string>
): Set<string> {
  if (typeFilterTokens.size === 0 || searchTokens.length <= 1) {
    return typeFilterTokens;
  }
  const textTokens = searchTokens.filter(
    (token) => !tokenIsEntityTypeFilter(token, typeFilterTokens)
  );
  if (textTokens.length >= 2) {
    return new Set();
  }
  return typeFilterTokens;
}

/** When the query names an entity type, that token filters by type instead of snapshot text. */
export function textTokensForEntityMatch(
  searchTokens: string[],
  entityType: string,
  typeFilterTokens: Set<string>
): string[] {
  if (typeFilterTokens.size === 0) {
    return searchTokens;
  }
  const normalizedEntityType = normalizeSearchText(entityType);
  const satisfiesTypeFilter = [...typeFilterTokens].some(
    (typeToken) =>
      normalizedEntityType === typeToken || searchTokenMatchesEntityType(typeToken, entityType)
  );
  if (!satisfiesTypeFilter) {
    return searchTokens;
  }
  return searchTokens.filter((token) => !tokenIsEntityTypeFilter(token, typeFilterTokens));
}

async function loadKnownEntityTypes(
  userId: string,
  candidateEntityTypes: Iterable<string>,
  readTrace?: EntityReadTrace
): Promise<Set<string>> {
  const known = new Set<string>();
  for (const entityType of candidateEntityTypes) {
    const normalized = normalizeSearchText(entityType);
    if (normalized) {
      known.add(normalized);
    }
  }

  const { data, error } = await db.from("schema_registry").select("entity_type").eq("active", true);
  if (error) {
    readTrace?.reasons.add("schema_registry_unavailable");
    logger.warn(`[lexicalSearch] Failed to load schema entity types: ${error.message}`);
    return known;
  }

  for (const row of (data ?? []) as Array<{ entity_type: string }>) {
    const normalized = normalizeSearchText(row.entity_type);
    if (normalized) {
      known.add(normalized);
    }
  }

  return known;
}

/** Map type-filter tokens to schema `entity_type` strings for a narrow candidate query. */
async function resolveEntityTypesForTypeFilters(
  typeFilterTokens: Set<string>,
  readTrace?: EntityReadTrace
): Promise<string[]> {
  if (typeFilterTokens.size === 0) {
    return [];
  }

  const { data, error } = await db.from("schema_registry").select("entity_type").eq("active", true);
  if (error) {
    readTrace?.reasons.add("schema_registry_unavailable");
    // Degrade gracefully: a transient schema_registry hiccup should not 500
    // the entire search request. Returning an empty set falls back to the
    // unfiltered candidate query (capped at MAX_LEXICAL_CANDIDATES), matching
    // the symmetric loadKnownEntityTypes behavior just above.
    logger.warn(
      `[lexicalSearch] Failed to resolve entity types for search filters: ${error.message}`
    );
    return [];
  }

  const matched = new Set<string>();
  for (const row of (data ?? []) as Array<{ entity_type: string }>) {
    for (const token of typeFilterTokens) {
      if (searchTokenMatchesEntityType(token, row.entity_type)) {
        matched.add(row.entity_type);
        break;
      }
    }
  }

  return [...matched];
}

function compareSearchRank(
  aEntityId: string,
  aEntityType: string,
  bEntityId: string,
  bEntityType: string,
  orderMap: Map<string, number>,
  searchTokens: string[],
  orderedIds: string[]
): number {
  const ai = orderMap.get(aEntityId) ?? 9999;
  const bi = orderMap.get(bEntityId) ?? 9999;
  const aRank = orderedIds.length - ai + entityTypeKeywordBoost(aEntityType, searchTokens);
  const bRank = orderedIds.length - bi + entityTypeKeywordBoost(bEntityType, searchTokens);
  if (bRank !== aRank) {
    return bRank - aRank;
  }
  return ai - bi;
}

/**
 * Candidates scored between event-loop yields during lexical search, so one
 * large scan cannot hold the main event loop for seconds.
 */
export const LEXICAL_SEARCH_YIELD_INTERVAL = 500;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Non-strict retrieval strategies that can contribute to a search result set.
 * Surfaced to callers via the `applied_search_strategies` response field so a
 * relaxed-pass match is distinguishable from an exact one (#1495/#1496/#1551
 * silent-behavior advisory).
 */
export type SearchStrategy = "strict" | "semantic" | "partial_overlap" | "concept_bridge";

type LexicalCandidateRow = {
  id: string;
  canonical_name: string;
  entity_type: string;
  /** 1 when the row's stored search_text is NULL (or it has no snapshot row). */
  search_text_null: number;
};

type LexicalCandidateScope = {
  userId: string;
  /** Empty = any type. */
  types: string[];
  includeMerged: boolean;
  /** Untyped search: only the first MAX_LEXICAL_CANDIDATES ids (by id) are candidates. */
  capped: boolean;
  excludeBookkeeping: boolean;
};

type LexicalCandidateFilter =
  | { kind: "all"; tokens: string[] }
  | { kind: "overlap"; tokens: string[]; required: number; conceptTypes: string[] };

function placeholders(count: number): string {
  return new Array(count).fill("?").join(", ");
}

/** Shared WHERE for the lexical candidate queries over `entities e`. */
function lexicalCandidateScopeSql(scope: LexicalCandidateScope): {
  sql: string;
  params: unknown[];
} {
  const clauses: string[] = ["e.user_id = ?"];
  const params: unknown[] = [scope.userId];
  if (scope.types.length > 0) {
    clauses.push(`e.entity_type IN (${placeholders(scope.types.length)})`);
    params.push(...scope.types);
  }
  if (!scope.includeMerged) {
    clauses.push("e.merged_to_entity_id IS NULL");
  }
  if (scope.capped) {
    // Same population as the old capped listing: the first N ids for the user,
    // before the bookkeeping exclusion (which the old path applied in code).
    clauses.push(
      `e.id IN (SELECT c.id FROM entities c WHERE c.user_id = ?${
        scope.includeMerged ? "" : " AND c.merged_to_entity_id IS NULL"
      } ORDER BY c.id LIMIT ${MAX_LEXICAL_CANDIDATES})`
    );
    params.push(scope.userId);
  }
  if (scope.excludeBookkeeping) {
    const bookkeeping = [...BOOKKEEPING_ENTITY_TYPES];
    clauses.push(`e.entity_type NOT IN (${placeholders(bookkeeping.length)})`);
    params.push(...bookkeeping);
  }
  return { sql: clauses.join(" AND "), params };
}

async function countCappedLexicalCandidates(scope: LexicalCandidateScope): Promise<number> {
  const conn = await getDb();
  const row = (await conn
    .prepare(
      `SELECT COUNT(*) AS n FROM (SELECT c.id FROM entities c WHERE c.user_id = ?${
        scope.includeMerged ? "" : " AND c.merged_to_entity_id IS NULL"
      } ORDER BY c.id LIMIT ${MAX_LEXICAL_CANDIDATES})`
    )
    .get(scope.userId)) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * Candidate rows for lexical search, filtered in SQL on the stored normalized
 * `entity_snapshots.search_text` so only rows that can match are returned and
 * loaded. A NULL search_text (or no snapshot row) means "check this row the old
 * way": it is always returned and judged by the unchanged code-side match.
 * `instr` on the stored text finds exactly the substrings `includes` finds on
 * the freshly built text, which brief 1 keeps NULL-or-equal.
 */
async function loadLexicalCandidateRows(
  scope: LexicalCandidateScope,
  filter: LexicalCandidateFilter
): Promise<LexicalCandidateRow[]> {
  const where = lexicalCandidateScopeSql(scope);
  const params: unknown[] = [...where.params];
  let textFilter: string;
  if (filter.kind === "all") {
    textFilter =
      filter.tokens.length === 0
        ? "1"
        : filter.tokens.map(() => "instr(s.search_text, ?) > 0").join(" AND ");
    params.push(...filter.tokens);
  } else {
    const hits = filter.tokens.map(() => "(instr(s.search_text, ?) > 0)").join(" + ");
    const concept =
      filter.conceptTypes.length > 0
        ? `CASE WHEN e.entity_type IN (${placeholders(filter.conceptTypes.length)}) THEN 1 ELSE 0 END`
        : "0";
    textFilter = `(${hits}) > 0 AND (${hits}) + ${concept} >= ?`;
    params.push(...filter.tokens, ...filter.tokens, ...filter.conceptTypes, filter.required);
  }
  const conn = await getDb();
  const rows = (await conn
    .prepare(
      `SELECT e.id AS id, e.canonical_name AS canonical_name, e.entity_type AS entity_type,
              (s.search_text IS NULL) AS search_text_null
       FROM entities e LEFT JOIN entity_snapshots s ON s.entity_id = e.id
       WHERE ${where.sql} AND (s.search_text IS NULL OR (${textFilter}))
       ORDER BY e.id`
    )
    .all(...params)) as LexicalCandidateRow[];
  return rows;
}

export async function lexicalSearchEntityIds(params: LexicalSearchEntityIdsParams): Promise<{
  entityIds: string[];
  total: number;
  strategies: Set<SearchStrategy>;
}> {
  const {
    userId,
    entityType,
    entityTypes,
    includeMerged = false,
    search,
    excludeBookkeeping = false,
  } = params;
  const typeFilter = normalizeEntityTypeFilter(entityType, entityTypes);
  const strategies = new Set<SearchStrategy>();
  if (params.readTrace) params.readTrace.effective_types = typeFilter;
  const normalizedSearch = normalizeSearchText(search);
  const searchTokens = normalizedSearch.split(" ").filter(Boolean);
  if (searchTokens.length === 0) {
    return { entityIds: [], total: 0, strategies };
  }

  const registryTypes = await loadKnownEntityTypes(userId, [], params.readTrace);
  const typeFilterTokens = refineTypeFilterTokens(
    searchTokens,
    buildEntityTypeFilterTokens(searchTokens, registryTypes)
  );
  // Concept → type hints ("bank account" → financial_account) so the partial
  // fallback can credit a type match even when the literal type name is absent
  // from the query (#1496). The concept → entity_type map comes from schema
  // `query_synonyms` declarations, not hardcoded here. Only used to boost
  // ranking, never to narrow the candidate set away from the full scan.
  const conceptSynonyms = await loadConceptTypeSynonyms(userId);
  const conceptTypeHints = conceptEntityTypeHints(searchTokens, conceptSynonyms);

  // Resolve the candidate type scope exactly as before; the rows themselves are
  // now filtered in SQL against entity_snapshots.search_text (see
  // loadLexicalCandidateRows), so only rows that can match leave the worker.
  let candidateTypes: string[] = typeFilter;
  let candidateLimitApplied = false;
  if (typeFilter.length === 0) {
    if (typeFilterTokens.size > 0) {
      const matchingTypes = await resolveEntityTypesForTypeFilters(
        typeFilterTokens,
        params.readTrace
      );
      if (matchingTypes.length > 0) {
        candidateTypes = matchingTypes;
        if (params.readTrace) params.readTrace.effective_types = matchingTypes;
      } else {
        candidateLimitApplied = true;
      }
    } else {
      candidateLimitApplied = true;
    }
  }

  const candidateScope: LexicalCandidateScope = {
    userId,
    types: candidateTypes,
    includeMerged,
    capped: candidateLimitApplied,
    excludeBookkeeping,
  };

  if (candidateLimitApplied && params.readTrace) {
    if ((await countCappedLexicalCandidates(candidateScope)) >= MAX_LEXICAL_CANDIDATES)
      params.readTrace.candidate_capped = true;
  }

  // Only words every candidate type must contain go into the SQL filter: the
  // search words minus the type-filter words. The exact per-type check
  // (textTokensForEntityMatch) still runs below on the returned rows.
  const requiredTokens = searchTokens.filter(
    (token) => !tokenIsEntityTypeFilter(token, typeFilterTokens)
  );
  const strictRows = await loadLexicalCandidateRows(candidateScope, {
    kind: "all",
    tokens: requiredTokens,
  });
  // Every NULL row in scope is always returned (it cannot be filtered in SQL),
  // so counting them here is free: it is how many rows in this search's scope
  // the search_text backfill has still to fill.
  if (params.readTrace) {
    params.readTrace.search_text_null_remaining = strictRows.reduce(
      (n, row) => n + (Number(row.search_text_null) ? 1 : 0),
      0
    );
  }

  type Candidate = {
    id: string;
    canonical_name: string;
    entity_type: string;
    normalizedCanonical: string;
    normalizedSnapshot: string;
    searchableText: string;
    textTokens: string[];
  };

  const candidateCache = new Map<string, Candidate>();
  const materialize = async (rows: LexicalCandidateRow[]): Promise<Candidate[]> => {
    const missing = rows.filter((row) => !candidateCache.has(row.id)).map((row) => row.id);
    const snapshotMap = new Map<string, unknown>();
    const chunkSize = 500;
    for (let i = 0; i < missing.length; i += chunkSize) {
      const chunk = missing.slice(i, i + chunkSize);
      const { data: snapshots, error: snapshotsError } = await db
        .from("entity_snapshots")
        .select("entity_id, snapshot")
        .in("entity_id", chunk);
      if (snapshotsError) {
        throw new Error(`Failed lexical snapshot query: ${snapshotsError.message}`);
      }
      for (const snapshot of (snapshots || []) as SnapshotRow[]) {
        snapshotMap.set(snapshot.entity_id, snapshot.snapshot);
      }
    }
    const fragmentTextByEntityId = await loadRawFragmentTextByEntityId(missing);
    // Earlier stored values count too, even when the current snapshot no longer
    // holds the field: a name can still carry a value kept in an observation.
    const withheldValues = await loadWithheldValues(missing, userId);
    if (params.readTrace) {
      params.readTrace.lexical_rows_loaded =
        (params.readTrace.lexical_rows_loaded ?? 0) + missing.length;
    }
    const out: Candidate[] = [];
    let built = 0;
    for (const entity of rows) {
      const cached = candidateCache.get(entity.id);
      if (cached) {
        out.push(cached);
        continue;
      }
      built += 1;
      if (built % LEXICAL_SEARCH_YIELD_INTERVAL === 0) {
        await yieldToEventLoop();
      }
      const normalizedCanonical = normalizeSearchText(
        nameHoldsValue(entity.canonical_name, withheldValues.get(entity.id) ?? NO_VALUES)
          ? ""
          : searchableName(entity.canonical_name, snapshotMap.get(entity.id))
      );
      const normalizedSnapshot = normalizeSearchText(stringifySnapshot(snapshotMap.get(entity.id)));
      const candidate: Candidate = {
        id: entity.id,
        canonical_name: entity.canonical_name,
        entity_type: entity.entity_type,
        normalizedCanonical,
        normalizedSnapshot,
        searchableText: buildEntityLexicalSearchTextFromNormalized(
          normalizedCanonical,
          normalizedSnapshot,
          fragmentTextByEntityId.get(entity.id)
        ),
        textTokens: textTokensForEntityMatch(searchTokens, entity.entity_type, typeFilterTokens),
      };
      candidateCache.set(entity.id, candidate);
      out.push(candidate);
    }
    return out;
  };

  if (params.readTrace) params.readTrace.lexical_rows_loaded = 0;
  const strictCandidates = await materialize(strictRows);

  const knownEntityTypes = await loadKnownEntityTypes(
    userId,
    strictCandidates.map((candidate) => candidate.entity_type),
    params.readTrace
  );
  for (const token of typeFilterTokens) {
    knownEntityTypes.add(token);
  }

  const lexicalMatches: LexicalMatch[] = [];
  let scanned = 0;
  for (const candidate of strictCandidates) {
    scanned += 1;
    if (scanned % LEXICAL_SEARCH_YIELD_INTERVAL === 0) {
      await yieldToEventLoop();
    }
    const { normalizedCanonical, normalizedSnapshot, searchableText, textTokens } = candidate;
    if (matchesNormalizedTokens(searchableText, textTokens)) {
      let score = 0;
      if (normalizedCanonical.includes(normalizedSearch)) {
        score += 300;
      }
      if (normalizedSnapshot.includes(normalizedSearch)) {
        score += 180;
      }
      if (searchableText.startsWith(normalizedSearch)) {
        score += 40;
      }
      for (const token of searchTokens) {
        if (normalizedCanonical.includes(token)) {
          score += 24;
        }
        if (normalizedSnapshot.includes(token)) {
          score += 10;
        }
      }
      score += entityTypeKeywordBoost(candidate.entity_type, searchTokens);
      strategies.add("strict");
      lexicalMatches.push({
        entityId: candidate.id,
        canonicalName: candidate.canonical_name,
        score,
      });
    }
  }

  // Partial-token fallback (#1496, #1551): strict all-token matching drops rows
  // for descriptive multi-term queries ("bank account Ibercaja Wise") and long
  // queries whose terms only partially overlap a stored title/body. When no row
  // satisfies the strict every-token gate, recover rows that contain at least
  // PARTIAL_MATCH_MIN_OVERLAP_RATIO of the *meaningful* query tokens, ranked by
  // overlap count. Concept→type hints credit a type match (financial_account
  // for "bank account"). This only runs as a fallback, so precision on queries
  // that already match exactly is unchanged. The overlap gate is also applied in
  // SQL (a second candidate query) so only rows that can qualify are loaded.
  if (lexicalMatches.length === 0) {
    const meaningfulTokens = searchTokens.filter(
      (token) => token.length > 1 && !PARTIAL_MATCH_STOP_TOKENS.has(token)
    );
    if (meaningfulTokens.length >= 2) {
      const required = Math.max(
        2,
        Math.ceil(meaningfulTokens.length * PARTIAL_MATCH_MIN_OVERLAP_RATIO)
      );
      const partialRows = await loadLexicalCandidateRows(candidateScope, {
        kind: "overlap",
        tokens: meaningfulTokens,
        required,
        conceptTypes: [...conceptTypeHints],
      });
      const partialCandidates = await materialize(partialRows);
      let partialScanned = 0;
      for (const candidate of partialCandidates) {
        partialScanned += 1;
        if (partialScanned % LEXICAL_SEARCH_YIELD_INTERVAL === 0) {
          await yieldToEventLoop();
        }
        const conceptMatch = conceptTypeHints.has(candidate.entity_type);
        let overlap = 0;
        for (const token of meaningfulTokens) {
          if (candidate.searchableText.includes(token)) {
            overlap += 1;
          }
        }
        // A concept→type hint counts as one satisfied token so e.g. an
        // "Ibercaja Wise" financial_account is recovered for "bank account
        // ibercaja wise" even though "bank"/"account" are not in its text.
        const effectiveOverlap = conceptMatch ? overlap + 1 : overlap;
        if (overlap === 0) {
          continue;
        }
        if (effectiveOverlap < required) {
          continue;
        }
        let score = effectiveOverlap * 20;
        strategies.add("partial_overlap");
        if (conceptMatch) {
          score += ENTITY_TYPE_KEYWORD_BOOST;
          strategies.add("concept_bridge");
        }
        if (candidate.normalizedCanonical) {
          for (const token of meaningfulTokens) {
            if (candidate.normalizedCanonical.includes(token)) {
              score += 12;
            }
          }
        }
        lexicalMatches.push({
          entityId: candidate.id,
          canonicalName: candidate.canonical_name,
          score,
        });
      }
    }
  }

  lexicalMatches.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    const canonicalCompare = a.canonicalName.localeCompare(b.canonicalName);
    if (canonicalCompare !== 0) {
      return canonicalCompare;
    }
    return a.entityId.localeCompare(b.entityId);
  });

  const matchedIds = lexicalMatches.map((match) => match.entityId);

  return { entityIds: matchedIds, total: matchedIds.length, strategies };
}

async function countVisibleEntities(params: {
  readTrace?: EntityReadTrace;
  userId: string;
  entityType?: string;
  entityTypes?: string[];
  includeMerged?: boolean;
  published?: boolean;
  publishedAfter?: string;
  publishedBefore?: string;
  updatedSince?: string;
  createdSince?: string;
}): Promise<number> {
  const {
    userId,
    entityType,
    entityTypes,
    includeMerged = false,
    published,
    publishedAfter,
    publishedBefore,
    updatedSince,
    createdSince,
  } = params;

  const typeFilter = normalizeEntityTypeFilter(entityType, entityTypes);
  const applyTypeFilter = <
    T extends { eq: (c: string, v: string) => T; in: (c: string, v: string[]) => T },
  >(
    query: T,
    column: string
  ): T => {
    if (typeFilter.length === 1) {
      return query.eq(column, typeFilter[0]);
    }
    if (typeFilter.length > 1) {
      return query.in(column, typeFilter);
    }
    return query;
  };

  // ateles#576: count with an indexed aggregate over entity_snapshots instead
  // of re-deriving deletion state from the observation log on every request.
  //
  // The previous implementation loaded every matching entity id, then walked
  // them in chunks of 500, and for each chunk selected `entity_id,
  // source_priority, observed_at, fields` for EVERY observation of those
  // entities — sorting each chunk in a temp b-tree — only to keep the top row
  // per entity and discard the rest. At ~166k entities that is ~334 sequential
  // statements reading (and JSON-parsing) essentially the whole observations
  // table, on every request, no matter how small the requested `limit`. That is
  // the per-request overhead behind the reported 25-81s `limit: 1` queries, and
  // it explains why the event loop stayed free while requests hung: the process
  // was waiting on DB I/O, not computing.
  //
  // Two invariants make the snapshot table sufficient on its own:
  //   - Deleted: a soft-deleted entity has NO entity_snapshots row (the reducer
  //     returns null for it and the writers drop the row; see
  //     getDeletedEntityIds in services/entity_queries.ts).
  //   - Merged:  `mergeEntities` deletes the merged-away entity's snapshot row
  //     in the SAME transaction that sets `merged_to_entity_id`
  //     (services/entity_merge.ts steps 7 and 9).
  // So counting snapshot rows already excludes both, and the default listing —
  // what agents and apps actually issue — is a single COUNT(*).
  //
  // Known asymmetry with the PAGE path: getDeletedEntityIds
  // (services/entity_queries.ts) separates "never-observed" (no snapshot row,
  // but also no observation row — live) from "genuinely deleted" (no snapshot
  // row AND a deletion observation) via a bounded existence probe against
  // `observations`. This count does not do that probe, so a never-observed
  // entity is excluded from the DEFAULT count while still appearing on the
  // PAGE. Accepted per the same rationale documented on the filtered path
  // below (#2267 review): both writers that create a bare `entities` row do so
  // as a precursor to writing its first observation in the same flow, so the
  // never-observed state is transient in production. Closing this gap would
  // require the same bounded probe here, reintroducing per-request
  // observation-log cost proportional to the unresolved-candidate count — the
  // exact overhead this fix removes. Revisit if a write path is ever added
  // that leaves entities in the never-observed state for longer than a single
  // transaction.
  const countLiveSnapshots = () => {
    let q = db.from("entity_snapshots").select("entity_id", { count: "exact", head: true });
    q = q.eq("user_id", userId);
    q = applyTypeFilter(q, "entity_type");
    return q;
  };

  // #2267 review: `includeMerged: true` asks for merged entities to be counted
  // back IN. That is an ADDITIVE term, not a filter — merged-away entities have
  // no snapshot row (`mergeEntities` step 9 deletes it), so counting snapshot
  // rows can never produce them no matter which path runs. Routing it to the
  // filtered path, whose final step also counts snapshot rows, made
  // `include_merged: true` return exactly the same total as `false`.
  // It is now satisfied by adding an indexed count of merged-away `entities`
  // rows on top of the live-snapshot count. `updated_at` / `created_at` live on
  // `entities` and remain genuine filters.
  const needsEntityTableFilters = Boolean(updatedSince) || Boolean(createdSince);
  const needsSnapshotJsonFilters =
    published !== undefined || Boolean(publishedAfter) || Boolean(publishedBefore);

  // Counts merged-away entities via an indexed lookup on `entities`. Used as an
  // additive term whenever `include_merged` is set, on both count paths.
  const countMergedAway = () => {
    let q = db
      .from("entities")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .not("merged_to_entity_id", "is", null);
    q = applyTypeFilter(q, "entity_type");
    return q;
  };

  if (!needsEntityTableFilters && !needsSnapshotJsonFilters) {
    const { hasRecordedEntityLifecycleCutover } =
      await import("../../services/entity_lifecycle_storage.js");
    const cutover = await hasRecordedEntityLifecycleCutover(await getDb());
    let count: number | null;
    let error: { message: string } | null;
    if (cutover) {
      // Recorded authority replaces snapshot presence as visibility proof.
      // Preserve the existing snapshot population/count convention, while
      // validating those candidates through the same full selector as pages.
      let query = db.from("entity_snapshots").select("entity_id").eq("user_id", userId);
      query = applyTypeFilter(query, "entity_type");
      const result = await query;
      error = result.error;
      count = error
        ? null
        : (await filterCurrentLifecycleRecords(result.data ?? [], userId)).length;
    } else {
      const result = await countLiveSnapshots();
      count = result.count ?? null;
      error = result.error;
    }
    if (error) {
      throw new Error(`Failed to count visible entities: ${error.message}`);
    }
    let total = count ?? 0;
    if (includeMerged) {
      const { count: mergedCount, error: mergedError } = await countMergedAway();
      if (mergedError) {
        throw new Error(`Failed to count merged entities: ${mergedError.message}`);
      }
      total += mergedCount ?? 0;
    }
    if (params.readTrace) {
      params.readTrace.count_exact = await certifySnapshotPopulation(userId, typeFilter);
      if (!params.readTrace.count_exact)
        params.readTrace.reasons.add("count_population_unverified");
    }
    return total;
  }

  // Filtered path: resolve candidate ids from `entities` (indexed, no
  // observation reads), then keep those that still have a snapshot row.
  // Merged-away candidates are counted directly instead — they never have a
  // snapshot row, so the presence check below cannot see them.
  let entityIdQuery = db.from("entities").select("id, merged_to_entity_id").eq("user_id", userId);
  entityIdQuery = applyTypeFilter(entityIdQuery, "entity_type");
  if (!includeMerged) {
    entityIdQuery = entityIdQuery.is("merged_to_entity_id", null);
  }
  if (updatedSince) {
    entityIdQuery = entityIdQuery.gte("updated_at", updatedSince);
  }
  if (createdSince) {
    entityIdQuery = entityIdQuery.gte("created_at", createdSince);
  }
  if (needsSnapshotJsonFilters) {
    let snapshotQuery = db.from("entity_snapshots").select("entity_id").eq("user_id", userId);
    snapshotQuery = applyTypeFilter(snapshotQuery, "entity_type");
    if (published !== undefined) {
      snapshotQuery = snapshotQuery.eq("snapshot->>published", published ? "true" : "false");
    }
    if (publishedAfter) {
      snapshotQuery = snapshotQuery.gte("snapshot->>published_date", publishedAfter);
    }
    if (publishedBefore) {
      snapshotQuery = snapshotQuery.lte("snapshot->>published_date", publishedBefore);
    }
    const { data: snapshotRows, error: snapshotError } = await snapshotQuery;
    if (snapshotError) {
      throw new Error(`Failed to query snapshot ids for count: ${snapshotError.message}`);
    }
    const snapshotEntityIds = (snapshotRows || []).map(
      (row: { entity_id: string }) => row.entity_id
    );
    if (snapshotEntityIds.length === 0) {
      return 0;
    }
    entityIdQuery = entityIdQuery.in("id", snapshotEntityIds);
  }

  const { data: entityRows, error: entityError } = await entityIdQuery;
  if (entityError) {
    throw new Error(`Failed to query entity ids for count: ${entityError.message}`);
  }
  if (!entityRows || entityRows.length === 0) {
    return 0;
  }

  // Partition on merge state: merged-away rows are counted as-is when
  // `include_merged` is set (they have no snapshot row to find), and were
  // already excluded by the query above when it is not.
  const mergedCandidateCount = entityRows.filter((row: { merged_to_entity_id?: string | null }) =>
    Boolean(row.merged_to_entity_id)
  ).length;
  const candidateIds = entityRows
    .filter((row: { merged_to_entity_id?: string | null }) => !row.merged_to_entity_id)
    .map((row: { id: string }) => row.id);

  // Keep the candidates that still have a snapshot row (i.e. are not deleted),
  // in bounded chunks — a bound parameter list, not a scan. Starts from the
  // merged tally so a page of only merged-away candidates still counts.
  let liveCount = mergedCandidateCount;
  const chunkSize = 500;
  const { hasRecordedEntityLifecycleCutover } =
    await import("../../services/entity_lifecycle_storage.js");
  const cutover = await hasRecordedEntityLifecycleCutover(await getDb());
  for (let i = 0; i < candidateIds.length; i += chunkSize) {
    const chunk = candidateIds.slice(i, i + chunkSize);
    if (!cutover) {
      const { count, error } = await db
        .from("entity_snapshots")
        .select("entity_id", { count: "exact", head: true })
        .eq("user_id", userId)
        .in("entity_id", chunk);
      if (error) throw new Error(`Failed to count live entities: ${error.message}`);
      liveCount += count ?? 0;
      continue;
    }
    const { data, error } = await db
      .from("entity_snapshots")
      .select("entity_id")
      .eq("user_id", userId)
      .in("entity_id", chunk);
    if (error) {
      throw new Error(`Failed to count live entities: ${error.message}`);
    }
    liveCount += (await filterCurrentLifecycleRecords(data ?? [], userId)).length;
  }

  if (params.readTrace) {
    params.readTrace.count_exact = await certifySnapshotPopulation(
      userId,
      typeFilter,
      candidateIds
    );
    if (!params.readTrace.count_exact) params.readTrace.reasons.add("count_population_unverified");
  }

  return liveCount;
}

/** Advisory domain diagnostics use the canonical scoped catalog, never the
 * legacy search type-hint query (which has broader historical visibility). */
async function entityReadDiagnostics(
  userId: string,
  types: string[],
  fields: string[],
  readTrace?: EntityReadTrace
): Promise<EntityReadContract["diagnostics"]> {
  if (types.length === 0)
    return fields.length
      ? [{ code: "diagnostics_unavailable", reason: "untyped_field_scope" }]
      : [];
  let rows: SchemaRegistryEntry[];
  try {
    rows = await schemaRegistry.listActiveSchemas(userId);
  } catch {
    readTrace?.reasons.add("schema_registry_unavailable");
    return [{ code: "diagnostics_unavailable", reason: "schema_registry_unavailable" }];
  }
  const grouped = new Map<string, SchemaRegistryEntry[]>();
  for (const row of rows) {
    // Existing loadGlobalSchema authority is scope-based, irrespective of
    // legacy owner metadata. Foreign user-scoped rows are never admitted.
    if (row.scope !== "global" && !(row.scope === "user" && row.user_id === userId)) continue;
    const group = grouped.get(row.entity_type) ?? [];
    group.push(row);
    grouped.set(row.entity_type, group);
  }
  const diagnostics: EntityReadContract["diagnostics"] = [];
  for (const type of types) {
    const group = grouped.get(type) ?? [];
    if (!group.length) {
      diagnostics.push({
        code: "missing_entity_type",
        reason: "not_in_visible_active_catalog",
        entity_type: type,
      });
      continue;
    }
    let selected = group[0];
    for (const row of group.slice(1))
      if (isHigherPrecedenceSchemaRow(row, selected, userId)) selected = row;
    const sameScope = group.filter(
      (row) =>
        row.scope === selected.scope &&
        (selected.scope === "global" || row.user_id === selected.user_id)
    );
    if (
      sameScope.length !== 1 ||
      !selected.schema_definition?.fields ||
      typeof selected.schema_definition.fields !== "object" ||
      Array.isArray(selected.schema_definition.fields)
    ) {
      readTrace?.reasons.add("schema_registry_ambiguous");
      diagnostics.push({
        code: "diagnostics_unavailable",
        reason: "ambiguous_or_invalid_active_schema",
        entity_type: type,
      });
      continue;
    }
    for (const field of fields)
      if (!Object.hasOwn(selected.schema_definition.fields, field))
        diagnostics.push({
          code: "missing_field",
          reason: "not_in_visible_active_schema",
          entity_type: type,
          field,
        });
  }
  if (
    diagnostics.some((item) => item.code === "missing_entity_type" || item.code === "missing_field")
  )
    diagnostics.push({
      code: "diagnostics_unavailable",
      reason: "bounded_near_miss_suggestions_unavailable",
    });
  return diagnostics;
}

async function queryEntitiesFromLexicalSearch(params: {
  readTrace?: EntityReadTrace;
  userId: string;
  entityType?: string;
  entityTypes?: string[];
  includeMerged?: boolean;
  includeSnapshots?: boolean;
  sortBy?: QueryEntitiesParams["sortBy"];
  sortOrder?: QueryEntitiesParams["sortOrder"];
  published?: boolean;
  publishedAfter?: string;
  publishedBefore?: string;
  updatedSince?: string;
  createdSince?: string;
  identityBasis?: QueryEntitiesParams["identityBasis"];
  search: string;
  excludeBookkeeping: boolean;
  limit: number;
  offset: number;
}): Promise<{
  entities: EntityWithProvenance[];
  total: number;
  strategies: Set<SearchStrategy>;
}> {
  const {
    entityIds: lexicalIds,
    total: lexicalTotal,
    strategies,
  } = await lexicalSearchEntityIds({
    userId: params.userId,
    entityType: params.entityType,
    entityTypes: params.entityTypes,
    includeMerged: params.includeMerged,
    search: params.search,
    excludeBookkeeping: params.excludeBookkeeping,
    readTrace: params.readTrace,
  });

  if (lexicalIds.length === 0) {
    return { entities: [], total: 0, strategies };
  }

  const paginatedIds = lexicalIds.slice(params.offset, params.offset + params.limit);
  const entities = await queryEntities({
    userId: params.userId,
    entityType: params.entityType,
    entityTypes: params.entityTypes,
    includeMerged: params.includeMerged,
    includeSnapshots: params.includeSnapshots,
    sortBy: params.sortBy,
    sortOrder: params.sortOrder,
    published: params.published,
    publishedAfter: params.publishedAfter,
    publishedBefore: params.publishedBefore,
    updatedSince: params.updatedSince,
    createdSince: params.createdSince,
    limit: paginatedIds.length,
    offset: 0,
    entityIds: paginatedIds,
    identityBasis: params.identityBasis,
    readTrace: params.readTrace,
  });
  if (entities.length < paginatedIds.length)
    params.readTrace?.reasons.add("candidate_materialization_partial");

  const orderMap = new Map(paginatedIds.map((id, i) => [id, i]));
  entities.sort((a, b) => {
    const ai = orderMap.get(a.entity_id) ?? 9999;
    const bi = orderMap.get(b.entity_id) ?? 9999;
    return ai - bi;
  });

  return { entities, total: lexicalTotal, strategies };
}

/**
 * Which retrieval strategy actually answered a query. Exposed to callers so a
 * silent semantic→lexical degradation (e.g. when the embedding provider is
 * unavailable) is observable rather than invisible. See issue #1506.
 *   - "none"            — no search text; plain listing/filter path.
 *   - "semantic"        — semantic (embedding) search answered the query.
 *   - "lexical_typed"   — entity-type token detected; typed lexical search.
 *   - "lexical_fallback"— semantic was attempted but returned nothing usable,
 *                          so lexical substring matching answered instead.
 */
export type EntitySearchMode = "none" | "semantic" | "lexical_typed" | "lexical_fallback";

type QueryEntitiesWithCountResult = {
  entities: EntityWithProvenance[];
  total?: number;
  excluded_merged: boolean;
  /**
   * Non-strict retrieval strategies that contributed to a `search` result set
   * (#1495/#1496/#1551 silent-behavior signal). `undefined` for non-search
   * listings; an empty array when a search matched nothing.
   */
  applied_search_strategies?: SearchStrategy[];
  search_mode: EntitySearchMode;
  /**
   * #1943: opaque keyset cursor to fetch the next page, present only on the
   * plain-listing path (default `entity_id` sort, no `search`) when a full page
   * was returned. `undefined` when there is no next page or the query is not
   * cursor-eligible.
   */
  next_cursor?: string;
  read_contract: EntityReadContract;
  /**
   * Present (`true`) only when an untyped query was narrowed to the entity
   * types an admitted agent grant may `retrieve`
   * (`NEOTOMA_ENFORCE_AGENT_RETRIEVE=1`; never set in `audit` mode). Omitted otherwise.
   */
  narrowed_by_capability?: true;
};

/**
 * Entity query with the opt-in agent-grant retrieve scope applied before the
 * query runs (shared by REST `/entities/query` and MCP `retrieve_entities`).
 * A typed query is refused if any requested type is outside the grant; an
 * untyped query is narrowed to the grant's types, so `total` and pagination
 * describe exactly the rows that can be returned.
 */
export async function queryEntitiesWithCount(
  params: QueryEntitiesParams
): Promise<QueryEntitiesWithCountResult> {
  const requestedTypes = normalizeEntityTypeFilter(params.entityType, params.entityTypes);
  // In audit mode the scope is always null (the query runs unnarrowed) and an
  // untyped query under a type-limited grant is logged as `would_narrow`.
  const scope = enforceCurrentAgentRetrieveScope(requestedTypes, {
    narrows: requestedTypes.length === 0,
  });
  if (scope && scope.kind === "types" && requestedTypes.length === 0) {
    const narrowed = await queryEntitiesWithCountUnscoped({
      ...params,
      entityType: undefined,
      entityTypes: scope.types,
    });
    return { ...narrowed, narrowed_by_capability: true };
  }
  return queryEntitiesWithCountUnscoped(params);
}

async function queryEntitiesWithCountUnscoped(params: QueryEntitiesParams): Promise<{
  entities: EntityWithProvenance[];
  total?: number;
  excluded_merged: boolean;
  /**
   * Non-strict retrieval strategies that contributed to a `search` result set
   * (#1495/#1496/#1551 silent-behavior signal). `undefined` for non-search
   * listings; an empty array when a search matched nothing.
   */
  applied_search_strategies?: SearchStrategy[];
  search_mode: EntitySearchMode;
  /**
   * #1943: opaque keyset cursor to fetch the next page, present only on the
   * plain-listing path (default `entity_id` sort, no `search`) when a full page
   * was returned. `undefined` when there is no next page or the query is not
   * cursor-eligible.
   */
  next_cursor?: string;
  read_contract: EntityReadContract;
}> {
  const startedAt = new Date().toISOString();
  assertFilterableFields([params.sortBy, ...Object.keys(params.snapshotFilters ?? {})]);
  const readTrace: EntityReadTrace = { reasons: new Set() };
  const {
    userId,
    entityType,
    entityTypes,
    includeMerged = false,
    includeSnapshots = true,
    includeTotal = true,
    sortBy = "entity_id",
    sortOrder = "asc",
    published,
    publishedAfter,
    publishedBefore,
    search,
    similarityThreshold,
    limit = 100,
    offset = 0,
    cursor,
    updatedSince,
    createdSince,
    identityBasis,
    snapshotFilters,
    excludeBookkeeping = false,
  } = params;

  // Union of singular + plural type filters, honored across all retrieval
  // paths (#1562). Empty when no type filter is requested.
  const typeFilter = normalizeEntityTypeFilter(entityType, entityTypes);

  let entities: EntityWithProvenance[];
  let total: number | undefined;
  // Collected only on the search path; left undefined for plain listings so
  // the response omits `applied_search_strategies` entirely.
  let appliedStrategies: Set<SearchStrategy> | undefined;
  let searchMode: EntitySearchMode = "none";
  let fallbackReason: EntityFallbackReason | undefined;
  let effectiveExcludeBookkeeping = false;
  const bookkeepingOverride =
    excludeBookkeeping && typeFilter.some((t) => BOOKKEEPING_ENTITY_TYPES.has(t));

  if (search && search.trim()) {
    appliedStrategies = new Set<SearchStrategy>();
    const trimmedSearch = search.trim();
    const searchTokens = normalizeSearchText(trimmedSearch).split(" ").filter(Boolean);
    const registryTypes = await loadKnownEntityTypes(userId, [], readTrace);
    const typeFilterTokens = refineTypeFilterTokens(
      searchTokens,
      buildEntityTypeFilterTokens(searchTokens, registryTypes)
    );
    // Bookkeeping exclusion is caller-controlled (per docs/foundation/product_principles.md
    // §10.2 Explicit Over Implicit). If the caller explicitly filters to a bookkeeping
    // entity_type, the explicit type filter wins and excludeBookkeeping is ignored.
    effectiveExcludeBookkeeping = excludeBookkeeping && !bookkeepingOverride;

    const lexicalParams = {
      readTrace,
      userId,
      entityType,
      entityTypes,
      includeMerged,
      includeSnapshots,
      sortBy,
      sortOrder,
      published,
      publishedAfter,
      publishedBefore,
      updatedSince,
      createdSince,
      identityBasis,
      search: trimmedSearch,
      excludeBookkeeping: effectiveExcludeBookkeeping,
      limit,
      offset,
    };

    if (typeFilterTokens.size > 0) {
      logger.info(
        `[queryEntitiesWithCount] typed lexical search: userId=${userId} search=${trimmedSearch.slice(0, 50)} typeTokens=${[...typeFilterTokens].join(",")} entityType=${entityType ?? "(any)"}`
      );
      const lexicalResult = await queryEntitiesFromLexicalSearch(lexicalParams);
      entities = lexicalResult.entities;
      total = lexicalResult.total;
      for (const strategy of lexicalResult.strategies) appliedStrategies.add(strategy);
      searchMode = "lexical_typed";
    } else {
      logger.info(
        `[queryEntitiesWithCount] semantic search path: userId=${userId} search=${trimmedSearch.slice(0, 50)} entityType=${entityType ?? "(any)"}`
      );
      const {
        entityIds,
        total: semanticTotal,
        fallbackReason: semanticFallbackReason,
      } = await semanticSearchEntities({
        readTrace,
        searchText: trimmedSearch,
        userId,
        entityType,
        entityTypes,
        includeMerged,
        similarityThreshold,
        limit,
        offset,
      });

      if (entityIds.length > 0) {
        entities = await queryEntities({
          userId,
          entityType,
          entityTypes,
          includeMerged,
          includeSnapshots,
          sortBy,
          sortOrder,
          published,
          publishedAfter,
          publishedBefore,
          limit,
          offset: 0,
          entityIds,
          updatedSince,
          createdSince,
          identityBasis,
          readTrace,
        });
        if (entities.length < entityIds.length)
          readTrace.reasons.add("candidate_materialization_partial");
        if (effectiveExcludeBookkeeping) {
          entities = entities.filter((entity) => !BOOKKEEPING_ENTITY_TYPES.has(entity.entity_type));
        }
        if (entities.length > 0) {
          const orderMap = new Map(entityIds.map((id, i) => [id, i]));
          entities.sort((a, b) =>
            compareSearchRank(
              a.entity_id,
              a.entity_type,
              b.entity_id,
              b.entity_type,
              orderMap,
              searchTokens,
              entityIds
            )
          );
          total = semanticTotal;
          appliedStrategies.add("semantic");
          searchMode = "semantic";
        } else {
          const lexicalResult = await queryEntitiesFromLexicalSearch(lexicalParams);
          entities = lexicalResult.entities;
          total = lexicalResult.total;
          for (const strategy of lexicalResult.strategies) appliedStrategies.add(strategy);
          searchMode = "lexical_fallback";
          fallbackReason = "filtered_candidates_exhausted";
        }
      } else {
        const lexicalResult = await queryEntitiesFromLexicalSearch(lexicalParams);
        entities = lexicalResult.entities;
        total = lexicalResult.total;
        for (const strategy of lexicalResult.strategies) appliedStrategies.add(strategy);
        searchMode = "lexical_fallback";
        fallbackReason = semanticFallbackReason ?? "no_usable_candidates";
      }
    }
  } else {
    entities = await queryEntities({
      userId,
      entityType,
      entityTypes,
      includeMerged,
      includeSnapshots,
      sortBy,
      sortOrder,
      published,
      publishedAfter,
      publishedBefore,
      limit,
      offset,
      cursor,
      updatedSince,
      createdSince,
      identityBasis,
      snapshotFilters,
      readTrace,
    });

    // R3: when filtering by identity_basis, the visible count must reflect
    // the same pre-filter, so derive the total from the non-paginated result
    // set rather than counting all entities.
    const previousPage = cursor ? decodeCursor(cursor, { sortOrder }) : undefined;
    const cursorTotal = previousPage?.total;
    if (!includeTotal) {
      total = undefined;
    } else if (cursorTotal !== undefined) {
      total = cursorTotal;
      readTrace.count_exact = previousPage?.count_exact;
      readTrace.count_capped = previousPage?.count_capped;
      if (readTrace.count_exact === false) readTrace.reasons.add("count_population_unverified");
    } else if (identityBasis || snapshotFilters) {
      const allMatches = await queryEntities({
        userId,
        entityType,
        entityTypes,
        includeMerged,
        includeSnapshots: false,
        sortBy,
        sortOrder,
        published,
        publishedAfter,
        publishedBefore,
        limit: 10000,
        offset: 0,
        updatedSince,
        createdSince,
        identityBasis,
        snapshotFilters,
        readTrace,
      });
      total = allMatches.length;
      if (allMatches.length >= 10000) readTrace.count_capped = true;
    } else {
      total = await countVisibleEntities({
        readTrace,
        userId,
        entityType,
        entityTypes,
        includeMerged,
        published,
        publishedAfter,
        publishedBefore,
        updatedSince,
        createdSince,
      });
    }
  }

  if (searchMode !== "none") {
    readTrace.ordering = { field: "search_rank", direction: "desc", tie_breaker: "entity_id" };
    readTrace.continuation_supported = false;
  }
  if (!includeTotal) total = undefined;

  // #1943: only the plain-listing path (no search) supports keyset cursors;
  // search reorders by relevance so an entity_id cursor is meaningless there.
  const nextCursor =
    searchMode === "none"
      ? (computeNextCursor(entities, {
          sortBy,
          sortOrder,
          limit,
          total: includeTotal ? total : undefined,
          countExact: includeTotal ? readTrace.count_exact : undefined,
          countCapped: includeTotal ? readTrace.count_capped : undefined,
        }) ?? undefined)
      : undefined;

  // Legacy search type-hint lookup is intentionally unchanged. Its derived
  // filter can name a foreign private schema; the new envelope may describe
  // that executed predicate by digest, never disclose a private catalog name.
  const acquiredTypes = readTrace.effective_types ?? typeFilter;
  let disclosedTypes = acquiredTypes;
  if (readTrace.effective_types && typeFilter.length === 0 && acquiredTypes.length) {
    try {
      const visible = new Set(
        (await schemaRegistry.listActiveSchemas(userId)).map((row) => row.entity_type)
      );
      disclosedTypes = acquiredTypes.filter((type) => visible.has(type));
    } catch {
      disclosedTypes = [];
      readTrace.reasons.add("schema_registry_unavailable");
    }
    if (disclosedTypes.length !== acquiredTypes.length)
      readTrace.reasons.add("applied_type_scope_redacted");
  }

  return {
    entities,
    ...(total === undefined ? {} : { total }),
    excluded_merged: !includeMerged,
    applied_search_strategies: appliedStrategies ? [...appliedStrategies].sort() : undefined,
    search_mode: searchMode,
    next_cursor: nextCursor,
    read_contract: createEntityReadContract({
      request:
        params.readRequest ??
        serviceEntityReadRequest(params as unknown as Record<string, unknown>),
      mode: searchMode,
      fallbackReason,
      types: disclosedTypes,
      bookkeepingOverride: searchMode !== "none" && bookkeepingOverride,
      includeMerged,
      includeSnapshots,
      sortBy: searchMode === "none" ? sortBy : "search_rank",
      sortOrder: searchMode === "none" ? sortOrder : "desc",
      limit,
      offset,
      cursor,
      nextCursor,
      total,
      returned: entities.length,
      startedAt,
      trace: readTrace,
      diagnostics: await entityReadDiagnostics(
        userId,
        disclosedTypes,
        searchMode === "none" ? Object.keys(snapshotFilters ?? {}) : [],
        readTrace
      ),
      predicates: [
        ...(readTrace.effective_types?.length && typeFilter.length === 0
          ? [{ field: "entity_type", op: "in", value: predicateValue(readTrace.effective_types) }]
          : []),
        ...(searchMode !== "none"
          ? [
              {
                field: "search",
                op: "ranked_query",
                value: predicateValue(
                  searchMode === "semantic" ? search!.trim() : normalizeSearchText(search!.trim())
                ),
              },
            ]
          : []),
        ...(searchMode !== "none" && excludeBookkeeping
          ? [
              {
                field: "exclude_bookkeeping",
                op: "eq",
                value: predicateValue(effectiveExcludeBookkeeping),
              },
            ]
          : []),
        ...(searchMode === "semantic" && readTrace.distance_threshold_applied
          ? [
              {
                field: "similarity_threshold",
                op: "lt",
                value: predicateValue(similarityThreshold),
              },
            ]
          : []),
        ...(published !== undefined
          ? [{ field: "published", op: "eq", value: predicateValue(published) }]
          : []),
        ...(publishedAfter
          ? [{ field: "published_date", op: "gte", value: predicateValue(publishedAfter) }]
          : []),
        ...(publishedBefore
          ? [{ field: "published_date", op: "lte", value: predicateValue(publishedBefore) }]
          : []),
        ...(updatedSince
          ? [{ field: "updated_at", op: "gte", value: predicateValue(updatedSince) }]
          : []),
        ...(createdSince
          ? [{ field: "created_at", op: "gte", value: predicateValue(createdSince) }]
          : []),
        ...(identityBasis
          ? [{ field: "identity_basis", op: "eq", value: predicateValue(identityBasis) }]
          : []),
        ...(searchMode === "none"
          ? Object.entries(snapshotFilters ?? {}).map(([field, filter]) => ({
              field,
              op: filter.op,
              value: predicateValue(filter.value),
            }))
          : []),
      ],
    }),
  };
}

export function filterEntitiesBySearch<T extends { canonical_name: string }>(
  entities: T[],
  search?: string
): T[] {
  if (!search) return entities;
  const normalized = search.toLowerCase();
  return entities.filter((entity) => entity.canonical_name.toLowerCase().includes(normalized));
}
