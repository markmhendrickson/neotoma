/**
 * MCP Authentication Service
 *
 * Validates session tokens for MCP server authentication
 */

import { getDb } from "../repositories/db/connection.js";
import { config } from "../config.js";
import { getSharedGraphUserId } from "./google_oidc.js";
import { getLocalAuthUserById } from "./local_auth.js";
import { getOrCreateMemberAttributionId } from "./member_attribution.js";
import {
  digestsMatch,
  isOrdinaryConnectionRow,
  parseUsableScopedRow,
  ScopedConnectionInvalidError,
  scopedTokenDigest,
  type ScopedReadPrincipal,
} from "./scoped_read_connection.js";

export interface ValidatedUser {
  /**
   * Graph scope: the user_id every read and write is scoped to. Under
   * NEOTOMA_SHARED_GRAPH_USER_ID this is the shared graph owner, NOT the person
   * who signed in. This is the authorization principal and must stay the only
   * input to data scoping (#2228).
   */
  userId: string;
  /**
   * Email of the person actually signed in. Under shared-graph mode this is the
   * teammate's verified Google address, not the graph owner's — before #2228 it
   * was resolved from `userId` and so could only ever be the owner's.
   */
  email?: string;
  /** Per-email user_id of the signer, set only when distinct from `userId`. */
  authenticatedUserId?: string;
  /** True when this session's graph scope was remapped by shared-graph mode. */
  sharedGraph?: boolean;
  /**
   * Write-attribution id of the signed-in member behind this session (#2240):
   * the random per-instance id `getOrCreateMemberAttributionId` maps to the
   * per-email user id a verified sign-in recorded on the connection row. Set
   * whether or not the signer differs from the graph scope, because a write
   * needs to name its author either way. Absent when the row carries no
   * recorded sign-in (key-entry or bearer-gate sign-ins, rows that predate
   * identity recording) or the id cannot be resolved — never back-filled from
   * `userId`, which on a shared graph names the owner, not the author.
   */
  actorId?: string;
  /**
   * Set only when the bearer is a scoped read credential. Resolved from the
   * stored row on every call; never cached, never derived from the request.
   */
  scopedRead?: ScopedReadPrincipal;
}

/**
 * Authenticate a bearer against the scoped lookup domain: the SHA-256 digest
 * of the presented credential, compared in constant time with `token_digest`.
 * Returns null only when no row carries that digest. Any matched row that is
 * invalid, partial, expired (`grant_expires_at` is authoritative) or revoked
 * throws, so the caller cannot fall back to another bearer interpretation.
 */
export async function resolveScopedReadPrincipal(
  token: string,
  now: Date = new Date()
): Promise<ScopedReadPrincipal | null> {
  const digest = scopedTokenDigest(token);
  const db = await getDb();
  const row = (await db
    .prepare(
      "SELECT user_id, access_token_expires_at, revoked_at, access_mode, allowed_entity_types, grant_expires_at, token_digest, grant_id FROM mcp_oauth_connections WHERE token_digest = ?"
    )
    .get(digest)) as Record<string, unknown> | undefined;
  if (!row) return null;
  if (!digestsMatch(digest, row.token_digest)) throw new ScopedConnectionInvalidError();
  if (row.revoked_at !== null && row.revoked_at !== undefined) {
    throw new ScopedConnectionInvalidError();
  }
  if (typeof row.user_id !== "string" || row.user_id.length === 0) {
    throw new ScopedConnectionInvalidError();
  }
  const scope = parseUsableScopedRow(
    {
      user_id: row.user_id,
      revoked_at: row.revoked_at,
      access_mode: row.access_mode,
      allowed_entity_types: row.allowed_entity_types,
      grant_expires_at: row.grant_expires_at,
      token_digest: row.token_digest,
      grant_id: row.grant_id,
      access_token_expires_at: row.access_token_expires_at,
    },
    now
  );
  return {
    ...scope,
    graphOwner: row.user_id,
    grantId: row.grant_id as string,
    revoked: false,
  };
}

/**
 * True when the bearer's digest names any scoped row, live or not. A failed
 * lookup answers true so callers fail closed.
 */
export async function bearerIsScopedCredential(token: string): Promise<boolean> {
  if (!token) return false;
  try {
    const db = await getDb();
    const row = await db
      .prepare("SELECT 1 AS hit FROM mcp_oauth_connections WHERE token_digest = ?")
      .get(scopedTokenDigest(token));
    return Boolean(row);
  } catch {
    return true;
  }
}

export class ScopedReadNotPermittedError extends Error {
  readonly code = "AUTH_SCOPED_READ_NOT_PERMITTED";

  constructor() {
    super("Scoped read operations are not enabled on this server yet");
    this.name = "ScopedReadNotPermittedError";
  }
}

/** Check every presented credential before another admission path can stamp an owner. */
export async function assertNoScopedCredentialInRequest(request: {
  headers: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
  cookies?: Record<string, unknown>;
}): Promise<void> {
  const rawHeaders = [request.headers.authorization, request.headers.Authorization].filter(
    (value) => value !== undefined
  );
  const headers = rawHeaders.flatMap((value) =>
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : []
  );
  const bearerMatches = headers.flatMap((header) => [
    ...header.matchAll(/(?:^|[,\s])Bearer\s+([^\s,;]+)/gi),
  ]);
  // Remote storage has no scoped columns; leave admission to the existing path.
  if (config.storageBackend !== "local") {
    return;
  }
  const body =
    request.body && typeof request.body === "object"
      ? (request.body as Record<string, unknown>)
      : {};
  const candidates: unknown[] = [
    ...bearerMatches.map((match) => match[1]),
    request.query?.access_token,
    body.access_token,
    body.guest_access_token,
    ...Object.values(request.cookies ?? {}),
  ];
  for (const candidate of candidates) {
    const values = Array.isArray(candidate) ? candidate : [candidate];
    for (const value of values) {
      if (typeof value === "string" && (await bearerIsScopedCredential(value))) {
        // A digest match owns this credential even when the grant is unusable.
        // Resolve validity before choosing the refusal code.
        let principal: ScopedReadPrincipal | null;
        try {
          principal = await resolveScopedReadPrincipal(value);
        } catch {
          throw new ScopedConnectionInvalidError();
        }
        if (!principal) throw new ScopedConnectionInvalidError();
        throw new ScopedReadNotPermittedError();
      }
    }
  }
}

/** Query keys that can carry a credential; any of them beside a scoped Bearer is refused. */
const QUERY_CREDENTIAL_KEY = /(token|auth|session|credential|api_?key|secret|password|bearer)/i;

/**
 * The scoped entrance check shared by POST /mcp and GET
 * /mcp-interaction-instructions, so the two cannot drift.
 *
 * Answers `none` when no Authorization Bearer is a scoped credential (the
 * caller continues on its ordinary path), `mixed` when a scoped Bearer is
 * present together with any other credential source, and `{ token }` when the
 * request carries exactly one `Authorization: Bearer <scoped>` header and
 * nothing else that could name a credential, session or connection. Other
 * sources are: a second Authorization value, any cookie, an `Mcp-Session-Id`
 * or `X-Connection-Id` header (any value), and a credential-like query
 * parameter. A failed credential lookup counts as scoped, so it fails closed.
 */
export async function classifyScopedEntrance(request: {
  headers: Record<string, unknown>;
  rawHeaders?: string[];
  query?: Record<string, unknown>;
  cookies?: Record<string, unknown>;
}): Promise<"none" | "mixed" | { token: string }> {
  // Node keeps only the first Authorization field in headers. Use the wire
  // fields so a second credential cannot disappear before classification.
  const wireHeaders = request.rawHeaders;
  const headerValues = wireHeaders
    ? wireHeaders.flatMap((name, index) =>
        index % 2 === 0 && name.toLowerCase() === "authorization"
          ? [wireHeaders[index + 1]]
          : []
      )
    : [request.headers.authorization, request.headers.Authorization].flatMap((value) =>
        typeof value === "string"
          ? [value]
          : Array.isArray(value)
            ? value.filter((item): item is string => typeof item === "string")
            : []
      );
  const tokens = headerValues.flatMap((header) =>
    [...header.matchAll(/(?:^|[,\s])Bearer\s+([^\s,;]+)/gi)].map((match) => match[1])
  );
  let scoped = false;
  for (const value of tokens) {
    if (await bearerIsScopedCredential(value)) scoped = true;
  }
  if (!scoped) return "none";
  const exact =
    headerValues.length === 1 ? /^Bearer\s+([^\s,;]+)$/i.exec(headerValues[0]) : null;
  const hasOther =
    !exact ||
    request.headers.cookie !== undefined ||
    Object.keys(request.cookies ?? {}).length > 0 ||
    request.headers["mcp-session-id"] !== undefined ||
    request.headers["x-connection-id"] !== undefined ||
    Object.keys(request.query ?? {}).some((key) => QUERY_CREDENTIAL_KEY.test(key));
  return hasOther ? "mixed" : { token: exact[1] };
}

/**
 * The scoped principal for a request whose only Authorization credential is a
 * single scoped Bearer, or null when the Authorization header carries no
 * scoped credential. Throws {@link ScopedConnectionInvalidError} for an
 * unusable grant and {@link ScopedReadNotPermittedError} when any other part of
 * the request (query, body, cookies, a second bearer) also carries a scoped
 * credential. The scoped read routes answer only from the returned principal,
 * so another ordinary credential on the request cannot broaden it.
 */
export async function resolveScopedReadBearer(request: {
  headers: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
  cookies?: Record<string, unknown>;
}): Promise<ScopedReadPrincipal | null> {
  if (config.storageBackend !== "local") return null;
  const raw = [request.headers.authorization, request.headers.Authorization].filter(
    (value) => value !== undefined
  );
  if (raw.length !== 1 || typeof raw[0] !== "string") return null;
  const matches = [...raw[0].matchAll(/(?:^|[,\s])Bearer\s+([^\s,;]+)/gi)];
  if (matches.length !== 1) return null;
  if (!(await bearerIsScopedCredential(matches[0][1]))) return null;
  let principal: ScopedReadPrincipal | null;
  try {
    principal = await resolveScopedReadPrincipal(matches[0][1]);
  } catch {
    throw new ScopedConnectionInvalidError();
  }
  if (!principal) throw new ScopedConnectionInvalidError();
  await assertNoScopedCredentialInRequest({ ...request, headers: {} });
  return principal;
}

/** Owner-only authentication entrance. Scoped credentials must never become owner sessions. */
export async function validateOwnerSessionToken(token: string): Promise<ValidatedUser> {
  const validated = await validateSessionToken(token);
  if (validated.scopedRead) throw new ScopedReadNotPermittedError();
  return validated;
}

/**
 * Scoped-principal authentication entrance, the counterpart of validateOwnerSessionToken: it
 * accepts only a live scoped read credential and refuses every other principal, so a route that
 * serves scoped callers cannot be reached with an owner session by mistake.
 */
export async function validateScopedSessionToken(token: string): Promise<ValidatedUser> {
  const validated = await validateSessionToken(token);
  if (!validated.scopedRead) throw new ScopedConnectionInvalidError();
  return validated;
}

/**
 * Validate a session token and extract user information.
 *
 * A session token is valid only if it maps to a live (non-revoked, unexpired)
 * row in `mcp_oauth_connections`. A token that matches no such row is rejected
 * — claims decoded from the token itself are never trusted.
 *
 * SECURITY: a previous revision fell back to decoding the bearer as an
 * UNVERIFIED JWT and trusting its `sub`/`email` claims when no connection row
 * matched. That is an authentication bypass: the token is fully
 * attacker-controlled, so `Bearer <base64url({alg:none})>.<base64url({sub:<any
 * user_id>})>.x` authenticated the caller as any user over the public internet
 * (there was no local-only gate despite the "local-only" comment; the claimed
 * `user_id` is derivable as sha256(email)). The fix enforces the same
 * fail-closed invariant the Ed25519 bearer path adopted after advisory
 * 2026-08-07-ed25519-bearer-forged-key-auth-bypass: a bearer that does not
 * resolve to a pre-provisioned principal must be rejected, never mapped to a
 * caller-supplied identity.
 *
 * @param token - access_token issued by the OAuth flow
 * @returns User information including user_id
 * @throws Error if the token is unknown, revoked, or expired
 */
export async function validateSessionToken(token: string): Promise<ValidatedUser> {
  // Resolve the digest first so an ordinary access-token collision cannot
  // broaden a scoped credential into an owner session.
  const scopedRead = await resolveScopedReadPrincipal(token);
  if (scopedRead) return { userId: scopedRead.graphOwner, scopedRead };
  const db = await getDb();
  const connection = (await db
    .prepare(
      "SELECT user_id, access_token_expires_at, authenticated_user_id, authenticated_email, access_mode, allowed_entity_types, grant_expires_at, token_digest, grant_id FROM mcp_oauth_connections WHERE access_token = ? AND revoked_at IS NULL"
    )
    .get(token)) as
    | {
        user_id?: string;
        access_token_expires_at?: string;
        authenticated_user_id?: string | null;
        authenticated_email?: string | null;
      }
    | undefined;

  // A scoped row never authenticates through the ordinary access_token
  // lookup, even if its access_token column holds a placeholder.
  if (connection && !isOrdinaryConnectionRow(connection as Record<string, unknown>)) {
    throw new ScopedConnectionInvalidError();
  }

  if (!connection?.user_id) {
    // Fail closed: a bearer that matches no live connection is not a valid
    // session. Never decode and trust the token's own claims (see SECURITY
    // note above).
    throw new Error("Invalid session token");
  }

  if (
    connection.access_token_expires_at &&
    new Date(connection.access_token_expires_at).getTime() < Date.now()
  ) {
    throw new Error("Local session token expired");
  }

  // #2228: `user_id` is the graph scope and stays the sole basis for data
  // access. The email, in contrast, must describe the person signed in. When
  // shared-graph mode remapped the scope, the connection row carries the
  // signer's verified identity; prefer it.
  //
  // Rows without authenticated_*:
  //   - Non-shared-graph (E4): fall back to getLocalAuthUserById(user_id) —
  //     user_id IS the signer, so the lookup is correct.
  //   - Shared-graph residual (E4b): user_id is the SHARED OWNER. Looking up
  //     email from it fabricates the owner's address as "who signed in" —
  //     the #2228 failure class until re-auth. Omit email and still emit
  //     sharedGraph so consumers degrade instead of mislabeling.
  const authenticatedEmail = connection.authenticated_email ?? undefined;
  const authenticatedUserId = connection.authenticated_user_id ?? undefined;
  const sharedOwnerId = getSharedGraphUserId();
  const isSharedGraphScope = Boolean(sharedOwnerId && connection.user_id === sharedOwnerId);

  let email: string | undefined = authenticatedEmail;
  if (!email && !isSharedGraphScope) {
    email = (await getLocalAuthUserById(connection.user_id))?.email;
  }

  // Remapped identity columns, OR a shared-scope row with no recorded signer
  // (pre-migration residual — degraded but still shared-graph).
  const sharedGraph =
    Boolean(authenticatedUserId && authenticatedUserId !== connection.user_id) ||
    (isSharedGraphScope && !authenticatedEmail);

  const actorId = await getOrCreateMemberAttributionId(authenticatedUserId);

  return {
    userId: connection.user_id,
    ...(actorId ? { actorId } : {}),
    ...(email ? { email } : {}),
    ...(sharedGraph
      ? {
          sharedGraph: true as const,
          ...(authenticatedUserId ? { authenticatedUserId } : {}),
        }
      : {}),
  };
}
