/**
 * Schema and identity reads for a read-only, type-scoped sign-in (build unit 7
 * of docs/plans/read_only_type_scoped_sign_in.md and its read-surface note).
 *
 * Like the entity reads, a scoped principal never reaches the owner handlers
 * for these routes. The request gate hands it to {@link handleScopedMetaRead}:
 *
 * - `GET /schemas` lists only allowed, registered types. The list and its
 *   total are filtered to the allowlist before pagination. Each type carries
 *   only the field names and types the grant's issuance-time safe-field set
 *   names and the live schema still declares as non-reference fields. No
 *   description, metadata, reference target or other free text is returned.
 * - `GET /schemas/{entity_type}` returns the same projection for one allowed
 *   type. An unregistered and an excluded type answer the identical generic
 *   not-found.
 * - `GET /me`, `GET /session` and `POST /get_authenticated_user` return only
 *   `access_mode`, `allowed_entity_types` and `grant_expires_at`: no user id,
 *   email, credential or count.
 *
 * Every other route stays refused by the request gate, including instance
 * policy, access policies, peers, stats and relationship-type listings.
 * Missing or unreadable scope data refuses. Enforcement does not read
 * NEOTOMA_ENFORCE_AGENT_RETRIEVE.
 */

import type { ScopedReadPrincipal } from "./scoped_read_connection.js";
import {
  allowlistOf,
  badRequest,
  exposableFields,
  isResponse,
  liveDefinition,
  notFound,
  onlyKnownKeys,
  pageOf,
  refused,
  safeFieldsOf,
  type SafeFieldSets,
  type ScopedReadRequest,
  type ScopedReadResponse,
} from "./scoped_entity_reads.js";

const SCHEMA_ROUTE = /^\/schemas\/([^/]+)$/;
const IDENTITY_GET_ROUTES = new Set(["/me", "/session"]);

export function isScopedMetaReadRoute(method: string, path: string): boolean {
  if (method === "GET" && (path === "/schemas" || SCHEMA_ROUTE.test(path))) return true;
  if (method === "GET" && IDENTITY_GET_ROUTES.has(path)) return true;
  return method === "POST" && path === "/get_authenticated_user";
}

interface ScopedSchemaProjection {
  entity_type: string;
  fields: Record<string, { type: string }>;
}

/**
 * The scoped schema projection for one allowed type, or null when the type
 * has no registered schema. Field names come from the grant's safe-field set
 * intersected with the live schema; only each field's declared type is kept.
 */
async function projectSchema(
  entityType: string,
  userId: string,
  safe: SafeFieldSets
): Promise<ScopedSchemaProjection | null> {
  const definition = await liveDefinition(entityType, userId);
  if (!definition || !definition.fields || typeof definition.fields !== "object") return null;
  const exposed = await exposableFields(entityType, userId, safe);
  const fields: Record<string, { type: string }> = {};
  for (const name of [...exposed].sort()) {
    const type = definition.fields[name]?.type;
    if (typeof type === "string") fields[name] = { type };
  }
  return { entity_type: entityType, fields };
}

function identityOf(principal: ScopedReadPrincipal, allowed: string[]): ScopedReadResponse {
  const expiresAt = principal.expiresAt;
  if (principal.mode !== "read_only_types" || typeof expiresAt !== "string" || !expiresAt) {
    return refused();
  }
  return {
    status: 200,
    body: {
      access_mode: principal.mode,
      allowed_entity_types: [...allowed].sort(),
      grant_expires_at: expiresAt,
    },
  };
}

export async function handleScopedMetaRead(
  principal: ScopedReadPrincipal,
  request: ScopedReadRequest
): Promise<ScopedReadResponse> {
  let allowed: string[];
  let safe: SafeFieldSets;
  try {
    allowed = allowlistOf(principal);
    safe = safeFieldsOf(principal, allowed);
  } catch {
    return refused();
  }
  const userId = principal.graphOwner;
  const { method, path } = request;
  const query = request.query ?? {};

  if (method === "GET" && IDENTITY_GET_ROUTES.has(path)) {
    const unknown = onlyKnownKeys(query, []);
    if (unknown) return unknown;
    return identityOf(principal, allowed);
  }
  if (method === "POST" && path === "/get_authenticated_user") {
    const body = request.body ?? {};
    if (typeof body !== "object" || Array.isArray(body)) {
      return badRequest("Request body must be a JSON object");
    }
    const unknown = onlyKnownKeys(body as Record<string, unknown>, []);
    if (unknown) return unknown;
    return identityOf(principal, allowed);
  }
  if (method === "GET" && path === "/schemas") {
    const unknown = onlyKnownKeys(query, ["entity_type", "keyword", "limit", "offset"]);
    if (unknown) return unknown;
    const page = pageOf(query);
    if (isResponse(page)) return page;
    const { entity_type: filterType, keyword } = query;
    if (filterType !== undefined && (typeof filterType !== "string" || filterType === "")) {
      return badRequest("entity_type must be a nonempty string");
    }
    if (keyword !== undefined && typeof keyword !== "string") {
      return badRequest("keyword must be a string");
    }
    let candidates = [...allowed].sort();
    if (filterType !== undefined) {
      // Unregistered and excluded types answer alike: neither is distinguishable.
      // The generic not-found is for those two only; a keyword that matches
      // nothing is an empty list, as on the ordinary schema list.
      if (!allowed.includes(filterType)) return notFound();
      if (!(await projectSchema(filterType, userId, safe))) return notFound();
      candidates = [filterType];
    }
    if (keyword) {
      const term = keyword.toLowerCase();
      candidates = candidates.filter((type) => type.toLowerCase().includes(term));
    }
    const schemas: ScopedSchemaProjection[] = [];
    for (const type of candidates) {
      const projection = await projectSchema(type, userId, safe);
      if (projection) schemas.push(projection);
    }
    return {
      status: 200,
      body: {
        schemas: schemas.slice(page.offset, page.offset + page.limit),
        total: schemas.length,
        limit: page.limit,
        offset: page.offset,
      },
    };
  }
  const match = method === "GET" ? SCHEMA_ROUTE.exec(path) : null;
  if (match) {
    let entityType: string;
    try {
      entityType = decodeURIComponent(match[1]);
    } catch {
      return badRequest("Malformed entity type");
    }
    const unknown = onlyKnownKeys(query, []);
    if (unknown) return unknown;
    if (!allowed.includes(entityType)) return notFound();
    const projection = await projectSchema(entityType, userId, safe);
    if (!projection) return notFound();
    return { status: 200, body: projection };
  }
  return refused();
}
