/**
 * MCP OAuth Service
 *
 * Handles OAuth 2.0 Authorization Code flow with PKCE for MCP authentication
 */

import { randomBytes, createHash, createCipheriv, createDecipheriv, randomUUID } from "node:crypto";
import { getServiceRoleClient, db } from "../db.js";
import { isReadUnavailable } from "./read_unavailable.js";
import { logger } from "../utils/logger.js";
import { connectionIdForLog } from "../utils/connection_id_log.js";
import { config } from "../config.js";
import { OAuthError, createOAuthError } from "./mcp_oauth_errors.js";
import { clearDbCache, getDb } from "../repositories/db/connection.js";
import type { LocalDbClient } from "../repositories/sqlite/local_db_adapter.js";
import type { DbConnection } from "../repositories/db/driver.js";
import { runtimeEnv } from "../config_embedded.js";
import {
  DEFAULT_SCOPED_READ_LIFETIME_DAYS,
  isCanonicalGrantId,
  isOrdinaryConnectionRow,
  parseScopedColumns,
  parseUsableScopedRow,
  scopedTokenDigest,
  serializeScope,
  MAX_SCOPED_READ_LIFETIME_DAYS,
  ScopedGrantAlreadyRevokedError,
  OrdinaryConnectionNotFoundError,
  ScopedGrantNotFoundError,
  ScopedGrantRequestError,
} from "./scoped_read_connection.js";
import { ScopedReadNotPermittedError } from "./mcp_auth.js";
import { getInstancePolicyResult } from "./instance_policy.js";

// Cached service role client instance
let cachedServiceRoleClient: LocalDbClient | null = null;

/**
 * Get service role client for OAuth operations (bypasses RLS)
 * Client is cached to avoid recreation on every request
 * Used for:
 * - mcp_oauth_state operations (only allows service_role)
 * - mcp_oauth_connections operations (bypasses RLS)
 * - Dynamic OAuth client registration
 */
function getServiceRoleDbClient(): LocalDbClient {
  if (!cachedServiceRoleClient) {
    cachedServiceRoleClient = getServiceRoleClient();
  }
  return cachedServiceRoleClient;
}

// In-memory cache for dynamically registered client_id
// This avoids re-registering the same client on every request
let cachedClientId: string | null = null;
let cachedRedirectUri: string | null = null; // Track which redirect_uri was used for registration
let clientRegistrationPromise: Promise<string> | null = null;

interface PKCEChallenge {
  codeVerifier: string;
  codeChallenge: string;
}

interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

interface OAuthTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  /** Non-standard extension field (harmless per RFC 6749 §5.1, which allows
   *  additional response parameters). Lets a first-party client (the CLI) that
   *  needs the stable connection_id for X-Connection-Id resolve it from the
   *  token response, now that `code` — the value the client redeemed — is a
   *  single-use secret rather than the connection_id itself. */
  connection_id?: string;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface _MCPConnection {
  id: string;
  user_id: string;
  connection_id: string;
  refresh_token: string;
  access_token: string | null;
  access_token_expires_at: string | null;
  client_name: string | null;
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000; // Refresh 5 minutes before expiry

// Encryption key for refresh tokens (use environment variable or config)
const ENCRYPTION_KEY =
  runtimeEnv().NEOTOMA_MCP_TOKEN_ENCRYPTION_KEY ||
  runtimeEnv().MCP_TOKEN_ENCRYPTION_KEY ||
  config.mcpTokenEncryptionKey;
const isLocalBackend = config.storageBackend === "local";

export const OAUTH_CODE_PROVENANCE = {
  CLIENT_PKCE: "client_pkce",
  OPENAI_CUSTOM_GPT_NO_PKCE: "openai_custom_gpt_no_pkce",
} as const;

export type OAuthCodeProvenance =
  (typeof OAUTH_CODE_PROVENANCE)[keyof typeof OAUTH_CODE_PROVENANCE];

interface LocalOAuthStateRow {
  id: string;
  state: string;
  code_verifier: string;
  code_challenge: string | null;
  connection_id: string;
  redirect_uri: string;
  client_state: string | null;
  created_at: string;
  expires_at: string;
  final_redirect_uri: string | null;
  authorization_code_provenance: OAuthCodeProvenance;
}

interface LocalConnectionRow {
  id: string;
  /** Graph scope: the user_id all data access on this connection is scoped to. */
  user_id: string;
  connection_id: string;
  refresh_token: string;
  access_token: string | null;
  access_token_expires_at: string | null;
  client_name: string | null;
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
  /** Signed-in identity (#2228). NULL outside shared-graph mode and on rows
   *  written before the migration, where identity comes from `user_id`. */
  authenticated_user_id?: string | null;
  authenticated_email?: string | null;
  access_mode: string | null;
  allowed_entity_types: string | null;
  grant_expires_at: string | null;
  token_digest: string | null;
  grant_id: string | null;
}

/** Columns every LocalConnectionRow SELECT reads. Kept in one place so adding a
 *  column cannot silently miss one of the three lookup helpers. */
const LOCAL_CONNECTION_COLUMNS =
  "id, user_id, connection_id, refresh_token, access_token, access_token_expires_at, client_name, last_used_at, created_at, revoked_at, authenticated_user_id, authenticated_email, access_mode, allowed_entity_types, grant_expires_at, token_digest, grant_id";

function nowIso(): string {
  return new Date().toISOString();
}

function generateLocalToken(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

async function getLocalOAuthState(state: string): Promise<LocalOAuthStateRow | null> {
  const db = await getDb();
  const row = await db
    .prepare(
      "SELECT id, state, code_verifier, code_challenge, connection_id, redirect_uri, client_state, created_at, expires_at, final_redirect_uri, authorization_code_provenance FROM mcp_oauth_state WHERE state = ?"
    )
    .get(state);
  return row ? (row as LocalOAuthStateRow) : null;
}

async function getLocalOAuthStateForConnection(
  connectionId: string
): Promise<LocalOAuthStateRow | null> {
  const db = await getDb();
  const row = await db
    .prepare(
      "SELECT id, state, code_verifier, code_challenge, connection_id, redirect_uri, client_state, created_at, expires_at, final_redirect_uri, authorization_code_provenance FROM mcp_oauth_state WHERE connection_id = ?"
    )
    .get(connectionId);
  return row ? (row as LocalOAuthStateRow) : null;
}

interface LocalAuthorizationDetails {
  state: string;
  connectionId: string;
  clientId: string;
  clientName: string;
  codeChallenge: string;
  redirectUri: string;
  expiresAt: string;
}

const localAuthorizationDetails = new Map<string, LocalAuthorizationDetails>();
const localAuthorizationConfirmations = new Map<
  string,
  {
    sessionToken: string;
    details: LocalAuthorizationDetails;
  }
>();

function rememberLocalAuthorization(details: LocalAuthorizationDetails): void {
  for (const [state, entry] of localAuthorizationDetails) {
    if (Date.parse(entry.expiresAt) <= Date.now()) localAuthorizationDetails.delete(state);
  }
  for (const [token, entry] of localAuthorizationConfirmations) {
    if (Date.parse(entry.details.expiresAt) <= Date.now())
      localAuthorizationConfirmations.delete(token);
  }
  localAuthorizationDetails.set(details.state, Object.freeze({ ...details }));
}

export async function getLocalAuthorizationDetails(
  state: string
): Promise<LocalAuthorizationDetails> {
  validateState(state);
  let row: LocalOAuthStateRow | null;
  try {
    row = await getLocalOAuthState(state);
  } catch {
    // A failed read is not the same as a missing or expired request: say the
    // outcome is unknown so the person can try again. Still fail-closed.
    throw createOAuthError.stateUnavailable();
  }
  const details = localAuthorizationDetails.get(state);
  if (
    !row ||
    !details ||
    Date.parse(row.expires_at) <= Date.now() ||
    Date.parse(details.expiresAt) <= Date.now() ||
    row.connection_id !== details.connectionId ||
    row.code_challenge !== details.codeChallenge ||
    (row.final_redirect_uri ?? row.redirect_uri) !== details.redirectUri
  ) {
    throw createOAuthError.stateInvalid("Authorization request is invalid or expired");
  }
  return { ...details };
}

export async function createLocalAuthorizationConfirmation(state: string, sessionToken: string) {
  if (!sessionToken) throw createOAuthError.stateInvalid("Owner session is required");
  const details = await getLocalAuthorizationDetails(state);
  const confirmation = generateState();
  localAuthorizationConfirmations.set(confirmation, { sessionToken, details });
  return { ...details, confirmation };
}

export async function consumeLocalAuthorizationConfirmation(
  state: string,
  confirmation: string,
  sessionToken: string
): Promise<LocalAuthorizationDetails> {
  const entry = localAuthorizationConfirmations.get(confirmation);
  if (
    !entry ||
    !sessionToken ||
    entry.sessionToken !== sessionToken ||
    entry.details.state !== state
  ) {
    throw createOAuthError.stateInvalid("Confirmation is invalid or expired");
  }
  localAuthorizationConfirmations.delete(confirmation);
  const details = await getLocalAuthorizationDetails(state);
  if (JSON.stringify(details) !== JSON.stringify(entry.details)) {
    throw createOAuthError.stateInvalid("Authorization request has changed");
  }
  return details;
}

export async function declineLocalAuthorization(state: string): Promise<void> {
  await getLocalAuthorizationDetails(state);
  if (!(await consumeLocalOAuthStateOrUnavailable(state))) {
    throw createOAuthError.stateInvalid("Authorization request is invalid or expired");
  }
  localAuthorizationDetails.delete(state);
  for (const [token, entry] of localAuthorizationConfirmations) {
    if (entry.details.state === state) localAuthorizationConfirmations.delete(token);
  }
}

async function consumeLocalOAuthState(state: string): Promise<LocalOAuthStateRow | null> {
  const db = await getDb();
  return db.transaction(async (tx) => {
    const row = await tx.prepare("SELECT * FROM mcp_oauth_state WHERE state = ?").get(state);
    if (!row) return null;
    const deleted = await tx.prepare("DELETE FROM mcp_oauth_state WHERE state = ?").run(state);
    return deleted.changes === 1 ? (row as LocalOAuthStateRow) : null;
  });
}

/**
 * Read and delete the pending request. The two steps run in one transaction, so a
 * failure leaves the request as it was: report an unknown outcome the person can
 * retry, not a missing or expired request.
 */
async function consumeLocalOAuthStateOrUnavailable(
  state: string
): Promise<LocalOAuthStateRow | null> {
  try {
    return await consumeLocalOAuthState(state);
  } catch {
    throw createOAuthError.stateUnavailable();
  }
}

async function cleanupExpiredLocalStates(): Promise<void> {
  try {
    const db = await getDb();
    await db.prepare("DELETE FROM mcp_oauth_state WHERE expires_at < ?").run(nowIso());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(
      `[MCP OAuth] Local state cleanup failed (sqlitePath=${config.sqlitePath}): ${msg}. Clearing DB cache so next use will recreate the file if missing.`
    );
    clearDbCache();
  }
}

async function insertLocalOAuthState(payload: {
  state: string;
  codeVerifier: string;
  codeChallenge: string | null;
  connectionId: string;
  redirectUri: string;
  clientState?: string | null;
  finalRedirectUri?: string | null;
  expiresAt: string;
  authorizationCodeProvenance?: OAuthCodeProvenance;
}): Promise<void> {
  const db = await getDb();
  const id = randomUUID();
  await db
    .prepare(
      "INSERT INTO mcp_oauth_state (id, state, code_verifier, code_challenge, connection_id, redirect_uri, client_state, created_at, expires_at, final_redirect_uri, authorization_code_provenance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      id,
      payload.state,
      payload.codeVerifier,
      payload.codeChallenge,
      payload.connectionId,
      payload.redirectUri,
      payload.clientState ?? null,
      nowIso(),
      payload.expiresAt,
      payload.finalRedirectUri ?? null,
      payload.authorizationCodeProvenance ?? OAUTH_CODE_PROVENANCE.CLIENT_PKCE
    );
}

interface LocalOAuthCodeRow {
  id: string;
  code: string;
  code_challenge: string;
  connection_id: string;
  client_id: string | null;
  created_at: string;
  expires_at: string;
  authorization_code_provenance: OAuthCodeProvenance;
}

/** Authorization codes are short-lived: they exist only for the time between
 *  the authorize redirect completing and the client calling /mcp/oauth/token,
 *  which in every real client happens within seconds. Kept short so a code
 *  that is never redeemed does not remain a live secret for the full session
 *  lifetime that STATE_TTL_MS covers for the (separate) pre-authorization
 *  state row. */
const CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/** Mint a single-use authorization code bound to `codeChallenge` and
 *  `connectionId`, distinct from both the state token and the connection id.
 *  This is the value handed to the client as `code`; redeeming it is the only
 *  way to reach a token, and `redeemLocalOAuthCode` deletes the row on first
 *  use so a replayed code fails closed. */
async function insertLocalOAuthCode(payload: {
  connectionId: string;
  codeChallenge: string;
  clientId?: string | null;
  authorizationCodeProvenance: OAuthCodeProvenance;
}): Promise<string> {
  const db = await getDb();
  const id = randomUUID();
  const code = generateLocalToken("mcp_auth_code");
  const expiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString();
  await db
    .prepare(
      "INSERT INTO mcp_oauth_codes (id, code, code_challenge, connection_id, client_id, created_at, expires_at, authorization_code_provenance) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      id,
      code,
      payload.codeChallenge,
      payload.connectionId,
      payload.clientId ?? null,
      nowIso(),
      expiresAt,
      payload.authorizationCodeProvenance
    );
  return code;
}

async function getLocalOAuthCode(
  code: string,
  conn?: DbConnection
): Promise<LocalOAuthCodeRow | null> {
  const db = conn ?? (await getDb());
  const row = await db
    .prepare(
      "SELECT id, code, code_challenge, connection_id, client_id, created_at, expires_at, authorization_code_provenance FROM mcp_oauth_codes WHERE code = ?"
    )
    .get(code);
  return row ? (row as LocalOAuthCodeRow) : null;
}

async function deleteLocalOAuthCode(code: string, conn?: DbConnection): Promise<number> {
  const db = conn ?? (await getDb());
  const result = await db.prepare("DELETE FROM mcp_oauth_codes WHERE code = ?").run(code);
  return result.changes;
}

/**
 * Redeem a single-use authorization code: atomically acquire and consume it,
 * then verify that it is unexpired and SHA-256(codeVerifier)
 * base64url-matches the code_challenge it was minted with. A second
 * redemption of the same code — with either verifier — fails. Returns the
 * connection_id the code was bound to.
 *
 * This is the fix for the code=connection_id defect: previously any caller
 * who knew or guessed a connection_id could redeem it for a token directly,
 * with no verifier check and no consumption (getAccessTokenForConnection just
 * re-reads the connection row on every call). Now the value a client redeems
 * is this code, never the connection_id, and redemption is destructive.
 *
 * Atomicity: the lookup and deletion run inside one db.transaction() call.
 * Validation happens only after that transaction commits, so an acquired
 * code remains consumed even when later validation fails.
 * The deletion's affected-row count is the deciding single-use check, so
 * exactly one redemption attempt may acquire a code.
 */
async function redeemLocalOAuthCode(code: string, codeVerifier?: string): Promise<string> {
  const db = await getDb();
  const row = await db.transaction(async (tx) => {
    const row = await getLocalOAuthCode(code, tx);
    if (!row) {
      throw createOAuthError.tokenExchangeFailed("Authorization code is invalid or already used");
    }

    // Consume before validating so a failed attempt cannot leave the code
    // reusable. The affected-row count is the single-use decision point.
    const deleted = await deleteLocalOAuthCode(code, tx);
    if (deleted !== 1) {
      throw createOAuthError.tokenExchangeFailed("Authorization code is invalid or already used");
    }
    return row;
  });

  // This code intentionally runs after the consuming transaction commits.
  // Throwing here must not roll back the deletion.
  if (new Date(row.expires_at) < new Date()) {
    throw createOAuthError.tokenExchangeFailed("Authorization code has expired");
  }
  if (
    !codeVerifier &&
    row.authorization_code_provenance !== OAUTH_CODE_PROVENANCE.OPENAI_CUSTOM_GPT_NO_PKCE
  ) {
    throw createOAuthError.tokenExchangeFailed("code_verifier is required");
  }
  if (codeVerifier) {
    const computedChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    if (computedChallenge !== row.code_challenge) {
      throw createOAuthError.tokenExchangeFailed("code_verifier does not match code_challenge");
    }
  }
  return row.connection_id;
}

/**
 * Ordinary lookups (connection id, access token, refresh token) never resolve a
 * scoped or partially scoped row: a scoped row authenticates only through its
 * credential digest (`validateSessionToken`), and refresh never touches it.
 */
function ordinaryRowOrNull(row: unknown): LocalConnectionRow | null {
  if (!row) return null;
  return isOrdinaryConnectionRow(row as Record<string, unknown>)
    ? (row as LocalConnectionRow)
    : null;
}

async function assertOrdinaryLocalConnectionId(connectionId: string): Promise<void> {
  const localDb = await getDb();
  const row = await localDb
    .prepare(
      "SELECT access_mode, allowed_entity_types, grant_expires_at, token_digest, grant_id FROM mcp_oauth_connections WHERE connection_id = ?"
    )
    .get(connectionId);
  if (row && !isOrdinaryConnectionRow(row as Record<string, unknown>)) {
    throw new ScopedReadNotPermittedError();
  }
}

async function getLocalConnectionById(connectionId: string): Promise<LocalConnectionRow | null> {
  const db = await getDb();
  const row = await db
    .prepare(
      `SELECT ${LOCAL_CONNECTION_COLUMNS} FROM mcp_oauth_connections WHERE connection_id = ? AND revoked_at IS NULL`
    )
    .get(connectionId);
  return ordinaryRowOrNull(row);
}

async function getLocalConnectionByAccessToken(
  accessToken: string
): Promise<LocalConnectionRow | null> {
  const db = await getDb();
  const row = await db
    .prepare(
      `SELECT ${LOCAL_CONNECTION_COLUMNS} FROM mcp_oauth_connections WHERE access_token = ? AND revoked_at IS NULL`
    )
    .get(accessToken);
  return ordinaryRowOrNull(row);
}

async function getLocalConnectionByRefreshToken(
  refreshToken: string
): Promise<LocalConnectionRow | null> {
  const db = await getDb();
  const row = await db
    .prepare(
      `SELECT ${LOCAL_CONNECTION_COLUMNS} FROM mcp_oauth_connections WHERE refresh_token = ? AND revoked_at IS NULL`
    )
    .get(refreshToken);
  return ordinaryRowOrNull(row);
}

async function upsertLocalConnection(payload: {
  userId: string;
  connectionId: string;
  refreshToken: string;
  accessToken: string;
  accessTokenExpiresAt: string;
  clientName?: string | null;
  /** Signed-in identity to persist alongside the graph scope (#2228). Omitted
   *  by callers with no separate identity (token refresh, non-Google paths),
   *  where the row's existing identity is preserved rather than cleared. */
  authenticatedUserId?: string | null;
  authenticatedEmail?: string | null;
}): Promise<void> {
  const db = await getDb();
  await assertOrdinaryLocalConnectionId(payload.connectionId);
  const existing = await getLocalConnectionById(payload.connectionId);
  if (existing) {
    // A refresh (which carries no identity) must not erase the identity a
    // sign-in already recorded, or `/me` would silently revert to reporting the
    // graph owner's email after the first token refresh.
    const authenticatedUserId =
      payload.authenticatedUserId !== undefined
        ? payload.authenticatedUserId
        : (existing.authenticated_user_id ?? null);
    const authenticatedEmail =
      payload.authenticatedEmail !== undefined
        ? payload.authenticatedEmail
        : (existing.authenticated_email ?? null);
    await db
      .prepare(
        "UPDATE mcp_oauth_connections SET user_id = ?, refresh_token = ?, access_token = ?, access_token_expires_at = ?, client_name = ?, last_used_at = ?, revoked_at = NULL, authenticated_user_id = ?, authenticated_email = ? WHERE connection_id = ?"
      )
      .run(
        payload.userId,
        payload.refreshToken,
        payload.accessToken,
        payload.accessTokenExpiresAt,
        payload.clientName ?? null,
        nowIso(),
        authenticatedUserId,
        authenticatedEmail,
        payload.connectionId
      );
    return;
  }
  await db
    .prepare(
      "INSERT INTO mcp_oauth_connections (id, user_id, connection_id, refresh_token, access_token, access_token_expires_at, client_name, last_used_at, created_at, revoked_at, authenticated_user_id, authenticated_email) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      randomUUID(),
      payload.userId,
      payload.connectionId,
      payload.refreshToken,
      payload.accessToken,
      payload.accessTokenExpiresAt,
      payload.clientName ?? null,
      nowIso(),
      nowIso(),
      null,
      payload.authenticatedUserId ?? null,
      payload.authenticatedEmail ?? null
    );
}

async function updateLocalConnectionLastUsed(connectionId: string): Promise<void> {
  const db = await getDb();
  await assertOrdinaryLocalConnectionId(connectionId);
  await db
    .prepare("UPDATE mcp_oauth_connections SET last_used_at = ? WHERE connection_id = ?")
    .run(nowIso(), connectionId);
}

async function revokeLocalConnection(connectionId: string, userId: string): Promise<void> {
  const db = await getDb();
  await assertOrdinaryLocalConnectionId(connectionId);
  const result = await db
    .prepare(
      "UPDATE mcp_oauth_connections SET revoked_at = ? WHERE connection_id = ? AND user_id = ?"
    )
    .run(nowIso(), connectionId, userId);
  if (!result.changes) throw new OrdinaryConnectionNotFoundError();
}

/** Issue a credential only after its complete scoped row is durably readable. */
export async function issueScopedReadGrant(
  userId: string,
  types: string[],
  durationDays?: number
): Promise<{
  grant_id: string;
  credential: string;
  allowed_entity_types: string[];
  expires_at: string;
}> {
  if (!userId) throw new ScopedReadNotPermittedError();
  // The expiry bound is the instance policy's `scoped_read_grant_max_duration_days` (default 30,
  // never above the absolute 90-day cap). An unreadable policy refuses issuance rather than
  // guessing a bound.
  const policyResult = await getInstancePolicyResult({ requireUnambiguous: true });
  if (policyResult.lookup_failed) throw new Error("Instance policy could not be read");
  const configured = policyResult.policy?.scoped_read_grant_max_duration_days;
  if (configured === null) throw new Error("Instance policy grant duration bound is invalid");
  const maxDays = Math.min(
    configured ?? DEFAULT_SCOPED_READ_LIFETIME_DAYS,
    MAX_SCOPED_READ_LIFETIME_DAYS
  );
  // An omitted duration is the 30-day default (or a lower instance bound); the policy is a ceiling.
  const days = durationDays ?? Math.min(DEFAULT_SCOPED_READ_LIFETIME_DAYS, maxDays);
  if (!Number.isInteger(days) || days < 1 || days > maxDays) {
    throw new ScopedGrantRequestError(`duration_days must be a whole number from 1 to ${maxDays}`);
  }
  if (!Array.isArray(types) || types.length === 0) {
    throw new ScopedGrantRequestError("allowed_entity_types must name at least one record type");
  }
  const { schemaRegistry } = await import("./schema_registry.js");
  const registered = new Set<string>();
  for (const type of types) {
    if (typeof type !== "string" || !(await schemaRegistry.loadActiveSchema(type, userId))) {
      throw new ScopedGrantRequestError("allowed_entity_types must all be registered record types");
    }
    registered.add(type);
  }
  const now = new Date();
  const expiresAt = new Date(now.getTime() + days * 86400000).toISOString();
  const scope = serializeScope(
    types,
    expiresAt,
    MAX_SCOPED_READ_LIFETIME_DAYS,
    (type) => registered.has(type),
    now
  );
  const credential = randomBytes(32).toString("base64url");
  const id = randomUUID();
  const grantId = `grant_${randomBytes(16).toString("hex")}`;
  const connectionId = `scoped_${randomBytes(16).toString("hex")}`;
  const refreshPlaceholder = `scoped_refresh_${randomBytes(32).toString("hex")}`;
  const createdAt = now.toISOString();
  const row = {
    id,
    user_id: userId,
    connection_id: connectionId,
    refresh_token: refreshPlaceholder,
    access_token: null,
    access_token_expires_at: scope.grant_expires_at,
    created_at: createdAt,
    revoked_at: null,
    token_digest: scopedTokenDigest(credential),
    grant_id: grantId,
    ...scope,
  };
  if (isLocalBackend) {
    const localDb = await getDb();
    await localDb.transaction(async (tx) => {
      await tx
        .prepare(
          `INSERT INTO mcp_oauth_connections (${Object.keys(row).join(", ")}) VALUES (${Object.keys(
            row
          )
            .map(() => "?")
            .join(", ")})`
        )
        .run(...Object.values(row));
      const stored = await tx
        .prepare(
          `SELECT ${LOCAL_CONNECTION_COLUMNS} FROM mcp_oauth_connections WHERE grant_id = ? AND user_id = ?`
        )
        .get(grantId, userId);
      if (!stored || (stored as typeof row).token_digest !== row.token_digest)
        throw new Error("Scoped grant read-back failed");
      parseUsableScopedRow(stored as typeof row, new Date());
    });
  } else {
    const { error } = await db.from("mcp_oauth_connections").insert(row);
    if (error) throw error;
    const { data: stored, error: readError } = await db
      .from("mcp_oauth_connections")
      .select("*")
      .eq("grant_id", grantId)
      .eq("user_id", userId)
      .single();
    if (readError || !stored || stored.token_digest !== row.token_digest)
      throw new Error("Scoped grant read-back failed");
    parseUsableScopedRow(stored, new Date());
  }
  auditLog("scoped_grant_issued", { grantId, success: true });
  return {
    grant_id: grantId,
    credential,
    allowed_entity_types: JSON.parse(scope.allowed_entity_types as string),
    expires_at: scope.grant_expires_at as string,
  };
}

/** Revoke by the operator-facing grant id; never disclose the private connection id. */
export async function revokeScopedReadGrant(grantId: string, userId: string): Promise<void> {
  if (!userId) throw new ScopedReadNotPermittedError();
  if (!isCanonicalGrantId(grantId))
    throw new ScopedGrantRequestError("grant_id is not a valid grant identifier");
  const revokedAt = new Date().toISOString();
  if (isLocalBackend) {
    const localDb = await getDb();
    const result = await localDb
      .prepare(
        "UPDATE mcp_oauth_connections SET revoked_at = ? WHERE grant_id = ? AND user_id = ? AND access_mode = 'read_only_types' AND revoked_at IS NULL"
      )
      .run(revokedAt, grantId, userId);
    if (!result.changes) {
      const existing = await localDb
        .prepare(
          "SELECT grant_id FROM mcp_oauth_connections WHERE grant_id = ? AND user_id = ? AND access_mode = 'read_only_types'"
        )
        .get(grantId, userId);
      throw existing ? new ScopedGrantAlreadyRevokedError() : new ScopedGrantNotFoundError();
    }
    const stored = (await localDb
      .prepare("SELECT revoked_at FROM mcp_oauth_connections WHERE grant_id = ? AND user_id = ?")
      .get(grantId, userId)) as { revoked_at: string } | undefined;
    if (stored?.revoked_at !== revokedAt) throw new Error("Scoped grant revoke read-back failed");
  } else {
    const { data, error } = await db
      .from("mcp_oauth_connections")
      .update({ revoked_at: revokedAt })
      .eq("grant_id", grantId)
      .eq("user_id", userId)
      .eq("access_mode", "read_only_types")
      .is("revoked_at", null)
      .select("grant_id");
    if (error) throw error;
    if (data?.length !== 1) {
      const { data: existing, error: lookupError } = await db
        .from("mcp_oauth_connections")
        .select("grant_id")
        .eq("grant_id", grantId)
        .eq("user_id", userId)
        .eq("access_mode", "read_only_types");
      if (lookupError) throw lookupError;
      throw existing?.length
        ? new ScopedGrantAlreadyRevokedError()
        : new ScopedGrantNotFoundError();
    }
    const { data: stored, error: readError } = await db
      .from("mcp_oauth_connections")
      .select("revoked_at")
      .eq("grant_id", grantId)
      .eq("user_id", userId)
      .single();
    if (readError || stored?.revoked_at !== revokedAt)
      throw new Error("Scoped grant revoke read-back failed");
  }
  auditLog("scoped_grant_revoked", { grantId, success: true });
}

/**
 * Validate connection_id format
 * Must be alphanumeric with dashes and underscores, 1-100 characters
 */
function validateConnectionId(connectionId: string): void {
  if (!connectionId || typeof connectionId !== "string") {
    throw createOAuthError.stateInvalid("connection_id must be a non-empty string");
  }
  if (connectionId.length < 1 || connectionId.length > 100) {
    throw createOAuthError.stateInvalid("connection_id must be 1-100 characters");
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(connectionId)) {
    throw createOAuthError.stateInvalid(
      "connection_id must contain only alphanumeric characters, dashes, and underscores"
    );
  }
}

/**
 * Validate redirect URI format
 * Must be a valid URL (http/https for web, custom scheme for apps)
 */
function validateRedirectUri(redirectUri: string): void {
  if (!redirectUri || typeof redirectUri !== "string") {
    throw createOAuthError.invalidRedirectUri("redirect_uri must be a non-empty string");
  }
  try {
    const url = new URL(redirectUri);
    // Allow http/https for web, and custom schemes for apps (cursor://, vscode://, etc.)
    if (!url.protocol.match(/^(https?|cursor|vscode|app):$/)) {
      throw createOAuthError.invalidRedirectUri(`Invalid redirect URI protocol: ${url.protocol}`);
    }
  } catch {
    throw createOAuthError.invalidRedirectUri(`Invalid redirect URI format: ${redirectUri}`);
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Canonical form of a callback URL for exact comparison, or null if the URL is
 * unparseable or not one we will ever honour.
 *
 * Normalisation is delegated to the WHATWG URL parser wherever the parser and a
 * browser agree, because the browser is what will actually perform the redirect:
 *   - backslashes are resolved as slashes, the way a browser resolves them;
 *   - dot segments are resolved (`/auth/callback/../admin` becomes `/auth/admin`,
 *     which then simply fails to match the configured `/auth/callback`);
 *   - the host is lowercased; a default port (443/80) is dropped.
 * On top of that we:
 *   - compare protocol + host + port + pathname only, so a query string or
 *     fragment on the request cannot smuggle a mismatch past the comparison and
 *     equally cannot cause a legitimate callback carrying `?state=` to be refused;
 *   - preserve pathname case, which is correctly case-SENSITIVE (unlike the host);
 *   - treat a trailing slash as insignificant, since `/cb` and `/cb/` reach the
 *     same handler in every server we care about and an operator should not be
 *     punished for the difference;
 *   - refuse any URL carrying userinfo. `https://evil.com@app.example.com/cb` is
 *     harmless to the URL parser but is a well-worn way to make a URL read as one
 *     host to a human reviewing config and resolve as another;
 *   - refuse plaintext http: to anything but a loopback host, so an operator who
 *     misconfigures `http://evil.com/cb` fails closed rather than silently
 *     shipping authorization codes over the wire in cleartext.
 */
function canonicalCallbackUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const protocol = url.protocol.toLowerCase();
  if (protocol !== "https:" && protocol !== "http:") return null;
  // Credentials in a callback URL are never load-bearing and are a spoofing vector.
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!host) return null;
  // Plaintext only to loopback, where there is no wire to sniff.
  if (protocol === "http:" && !LOOPBACK_HOSTS.has(host)) return null;
  const port = url.port ? `:${url.port}` : "";
  // Trailing slash is insignificant; everything else about the path is significant.
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
  return `${protocol}//${host}${port}${path}`;
}

/**
 * Exact-match check against the operator-configured trusted callback URLs
 * (NEOTOMA_OAUTH_TRUSTED_CALLBACK_URLS). Empty by default.
 *
 * Deliberately matches a FULL callback URL rather than an origin: a configured
 * `https://app.example.com/auth/callback` authorises that one path and NOT
 * `https://app.example.com/anything-else`. Trusting a whole third-party origin is
 * the defect reported in #2215; this does not add a second instance of it.
 */
export function isRedirectUriInConfiguredAllowlist(redirectUri: string): boolean {
  if (config.oauthTrustedCallbackUrls.length === 0) return false;
  const candidate = canonicalCallbackUrl(redirectUri);
  if (!candidate) return false;
  for (const configured of config.oauthTrustedCallbackUrls) {
    const allowed = canonicalCallbackUrl(configured);
    // `allowed` is non-null for every entry that survives config parsing:
    // `parseTrustedCallbackUrls` in src/config.ts rejects the whole list at load
    // if any entry is malformed, so a bad entry can never reach here to be
    // silently skipped. The null-guard remains as a defence-in-depth belt on a
    // helper that is exported and could be called with an unvalidated list.
    if (allowed && allowed === candidate) return true;
  }
  return false;
}

/**
 * Callback allow-list for every authorization request, including loopback.
 * Includes supported app schemes, loopback, the configured HTTPS server origin,
 * built-in hosted callbacks and exact NEOTOMA_OAUTH_TRUSTED_CALLBACK_URLS entries.
 */
export function isRedirectUriAllowedForTunnel(redirectUri: string): boolean {
  if (!redirectUri || typeof redirectUri !== "string") return false;
  try {
    const url = new URL(redirectUri);
    const protocol = url.protocol.toLowerCase();
    const host = (url.hostname || "").toLowerCase();
    if (url.username || url.password) return false;
    if (protocol === "cursor:" || protocol === "vscode:" || protocol === "app:") return true;
    if (protocol !== "http:" && protocol !== "https:") return false;
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1")
      return true;
    // Compare the callback origin with the configured public server origin.
    if (protocol === "https:") {
      const publicBase = new URL(config.apiBase);
      if (publicBase.protocol === "https:" && url.origin === publicBase.origin) return true;
    }
    if (isOpenAiCustomGptRedirectUri(redirectUri)) return true;
    if (
      protocol === "https:" &&
      host === "chatgpt.com" &&
      url.port === "" &&
      !url.username &&
      !url.password &&
      (url.pathname === "/connector_platform_oauth_redirect" ||
        /^\/connector\/oauth\/[^/]+$/.test(url.pathname))
    )
      return true;
    // Operator-configured exact callback URLs. Additive: empty by default, and
    // checked only after every pre-existing rule has already declined.
    if (isRedirectUriInConfiguredAllowlist(redirectUri)) return true;
    if (
      protocol === "https:" &&
      url.port === "" &&
      (host === "claude.ai" || host === "www.claude.ai") &&
      (url.pathname === "/api/mcp/auth_callback" ||
        url.pathname === "/api/mcp/auth_callback/" ||
        url.pathname === "/api/mcp/oauth/callback" ||
        url.pathname === "/api/mcp/oauth/callback/")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * True only for client callbacks that receive the connection directly: the
 * cursor app scheme or an exact loopback host, judged on the parsed URL.
 */
export function isDirectClientCallbackUri(redirectUri: string | undefined | null): boolean {
  if (!redirectUri) return false;
  try {
    const url = new URL(redirectUri);
    if (url.username || url.password) return false;
    if (url.protocol === "cursor:") return true;
    if (url.protocol !== "http:") return false;
    const host = url.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

/** True only for the hosted callback origins used by OpenAI Custom GPT actions. */
export function isOpenAiCustomGptRedirectUri(redirectUri: string): boolean {
  try {
    const url = new URL(redirectUri);
    const host = url.hostname.toLowerCase();
    return (
      url.protocol.toLowerCase() === "https:" &&
      url.port === "" &&
      !url.username &&
      !url.password &&
      (host === "chatgpt.com" || host === "chat.openai.com") &&
      /^\/aip\/g-[^/]+\/oauth\/callback\/?$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * Validate state token format
 * Must be base64url string, reasonable length
 */
function validateState(state: string): void {
  if (!state || typeof state !== "string") {
    throw createOAuthError.stateInvalid("state must be a non-empty string");
  }
  if (state.length < 10 || state.length > 256) {
    throw createOAuthError.stateInvalid("state must be 10-256 characters");
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(state)) {
    throw createOAuthError.stateInvalid(
      "state must be base64url format (alphanumeric, dash, underscore)"
    );
  }
}

/**
 * Validate encryption key format
 * Must be 64 hex characters (32 bytes)
 */
function validateEncryptionKey(key: string | undefined): void {
  if (!key) {
    throw createOAuthError.encryptionKeyMissing();
  }
  if (typeof key !== "string") {
    throw createOAuthError.encryptionKeyInvalid("key must be a string");
  }
  if (key.length !== 64) {
    throw createOAuthError.encryptionKeyInvalid(
      `key must be 64 hex characters (got ${key.length})`
    );
  }
  if (!/^[0-9a-fA-F]{64}$/.test(key)) {
    throw createOAuthError.encryptionKeyInvalid("key must contain only hex characters (0-9, a-f)");
  }
}

/**
 * Generate PKCE challenge and verifier
 *
 * Creates a cryptographically secure code verifier and corresponding SHA-256 challenge
 * for OAuth 2.0 PKCE (Proof Key for Code Exchange) flow.
 *
 * @returns Object containing codeVerifier (128 chars) and codeChallenge (base64url SHA-256 hash)
 * @example
 * const { codeVerifier, codeChallenge } = generatePKCE();
 * // codeVerifier: "abc123..." (128 chars)
 * // codeChallenge: "xyz789..." (43 chars)
 */
export function generatePKCE(): PKCEChallenge {
  const codeVerifier = randomBytes(64)
    .toString("base64url")
    .replace(/[^a-zA-Z0-9-_]/g, "")
    .slice(0, 128);

  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

  return { codeVerifier, codeChallenge };
}

/**
 * Generate random state token
 */
function generateState(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Encrypt refresh token for storage
 * Exported for testing purposes only
 */
export function encryptRefreshToken(token: string): string {
  validateEncryptionKey(ENCRYPTION_KEY);

  const key = Buffer.from(ENCRYPTION_KEY, "hex");
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", key, iv);

  let encrypted = cipher.update(token, "utf8", "hex");
  encrypted += cipher.final("hex");

  const authTag = cipher.getAuthTag();

  // Format: iv:authTag:encrypted
  return `${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted}`;
}

const PLAIN_REFRESH_PREFIX = "plain:";

/**
 * Encrypt refresh token for storage when key is configured; otherwise for local backend only store plaintext with prefix.
 * Allows local OAuth approval to succeed without NEOTOMA_MCP_TOKEN_ENCRYPTION_KEY.
 */
function encryptRefreshTokenForStorage(token: string): string {
  if (ENCRYPTION_KEY) {
    return encryptRefreshToken(token);
  }
  if (isLocalBackend) {
    return PLAIN_REFRESH_PREFIX + token;
  }
  throw createOAuthError.encryptionKeyMissing();
}

/**
 * Decrypt refresh token from storage
 * Exported for testing purposes only
 */
export function decryptRefreshToken(encrypted: string): string {
  validateEncryptionKey(ENCRYPTION_KEY);

  const key = Buffer.from(ENCRYPTION_KEY, "hex");
  const parts = encrypted.split(":");

  if (parts.length !== 3) {
    throw createOAuthError.decryptionFailed("Invalid encrypted token format");
  }

  const iv = Buffer.from(parts[0], "hex");
  const authTag = Buffer.from(parts[1], "hex");
  const encryptedData = parts[2];

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(encryptedData, "hex", "utf8");
  decrypted += decipher.final("utf8");

  return decrypted;
}

/**
 * Register OAuth client dynamically using auth admin API
 *
 * This function registers an OAuth client when "Allow Dynamic OAuth Apps" is enabled.
 * The client_id is cached in memory to avoid re-registering on every request.
 *
 * Note: This requires "Allow Dynamic OAuth Apps" to be enabled in auth server.
 * If dynamic registration fails, users should manually register a client and set NEOTOMA_OAUTH_CLIENT_ID.
 */
async function registerOAuthClient(redirectUri: string): Promise<string> {
  // If registration is already in progress, wait for it
  if (clientRegistrationPromise) {
    return clientRegistrationPromise;
  }

  // If we have a cached client_id, check if redirect_uri matches
  // If redirect_uri changed, clear cache and re-register
  if (cachedClientId && cachedRedirectUri === redirectUri) {
    return cachedClientId;
  }

  // Redirect URI changed - clear cache and re-register
  if (cachedClientId && cachedRedirectUri !== redirectUri) {
    cachedClientId = null;
    cachedRedirectUri = null;
  }

  // Start registration
  clientRegistrationPromise = (async (): Promise<string> => {
    try {
      if (isLocalBackend) {
        const localClientId = "local_mcp_oauth_client";
        const db = await getDb();
        const existing = await db
          .prepare("SELECT id, client_id FROM mcp_oauth_client_state WHERE client_id = ?")
          .get(localClientId);
        if (!existing) {
          await db
            .prepare(
              "INSERT INTO mcp_oauth_client_state (id, client_id, redirect_uri, created_at) VALUES (?, ?, ?, ?)"
            )
            .run(randomUUID(), localClientId, redirectUri, nowIso());
        }
        cachedClientId = localClientId;
        cachedRedirectUri = redirectUri;
        return localClientId;
      }

      const clientName = "Neotoma MCP Client";
      const authServerUrl = config.authServerUrl;
      const authServiceKey = config.authServiceKey;

      if (!authServerUrl || !authServiceKey) {
        throw createOAuthError.clientRegistrationFailed(
          "Auth server URL or service key not configured"
        );
      }

      // Try JavaScript client method first (if available)
      const adminClient = getServiceRoleDbClient();
      const adminApi = adminClient.auth.admin as any;

      if (typeof adminApi.createOAuthClient === "function") {
        // Use JavaScript client method if available
        const { data, error } = await adminApi.createOAuthClient({
          name: clientName,
          redirect_uris: [redirectUri],
        });

        if (error) {
          logger.warn(`[MCP OAuth] Failed to register OAuth client via JS API: ${error.message}`);
          // Fall through to REST API fallback
        } else if (data?.client_id) {
          const registeredClientId = String(data.client_id);
          cachedClientId = registeredClientId;
          cachedRedirectUri = redirectUri; // Track which redirect_uri was used
          logger.info(
            `[MCP OAuth] Dynamically registered OAuth client via JS API: ${registeredClientId}`
          );
          return registeredClientId;
        }
      }

      // Fallback: Use REST API directly
      // This works even if the JavaScript client doesn't have the method
      // Note: The exact endpoint may vary - OAuth 2.1 Server is in beta
      // If this fails, manual registration is recommended
      logger.info(`[MCP OAuth] Attempting OAuth client registration via REST API...`);

      // Try the admin API endpoint for OAuth client registration
      // This endpoint may not be publicly documented yet (OAuth 2.1 Server is in beta)
      const registrationUrl = `${authServerUrl}/auth/v1/admin/oauth/clients`;

      const response = await fetch(registrationUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authServiceKey}`,
          apikey: authServiceKey,
        },
        body: JSON.stringify({
          name: clientName,
          redirect_uris: [redirectUri],
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        let errorMessage = `HTTP ${response.status}: ${response.statusText}`;

        try {
          const errorJson = JSON.parse(errorText);
          errorMessage = errorJson.error || errorJson.message || errorMessage;
        } catch {
          errorMessage = errorText || errorMessage;
        }

        logger.error(`[MCP OAuth] Failed to register OAuth client via REST API: ${errorMessage}`);

        // Check for common error cases
        if (
          errorMessage.includes("not enabled") ||
          errorMessage.includes("dynamic") ||
          errorMessage.includes("403") ||
          errorMessage.includes("Forbidden")
        ) {
          throw createOAuthError.clientRegistrationFailed(
            `Dynamic OAuth client registration is not enabled or not permitted. ` +
              `Enable "Allow Dynamic OAuth Apps" in auth server, ` +
              `or manually register a client and set NEOTOMA_OAUTH_CLIENT_ID environment variable.`,
            { errorMessage }
          );
        }

        throw createOAuthError.clientRegistrationFailed(
          `Failed to register OAuth client dynamically: ${errorMessage}. ` +
            `Ensure "Allow Dynamic OAuth Apps" is enabled in auth server, ` +
            `or manually register a client and set NEOTOMA_OAUTH_CLIENT_ID environment variable.`,
          { errorMessage }
        );
      }

      const data = await response.json();

      if (!data?.client_id) {
        throw createOAuthError.clientRegistrationFailed(
          "OAuth client registration succeeded but no client_id returned"
        );
      }

      // Cache the client_id (ensure it's a string)
      const registeredClientId = String(data.client_id);
      cachedClientId = registeredClientId;
      cachedRedirectUri = redirectUri; // Track which redirect_uri was used
      logger.info(
        `[MCP OAuth] Dynamically registered OAuth client via REST API: ${registeredClientId}`
      );

      return registeredClientId;
    } catch (error: any) {
      // Clear the promise so we can retry
      clientRegistrationPromise = null;
      throw error;
    }
  })();

  return clientRegistrationPromise;
}

/**
 * Get OAuth client_id, registering dynamically if needed
 *
 * This function:
 * 1. First checks if NEOTOMA_OAUTH_CLIENT_ID is set in config (manual registration)
 * 2. If not, attempts to register a client dynamically (requires "Allow Dynamic OAuth Apps")
 * 3. Caches the client_id to avoid re-registration
 */
async function getOrRegisterClientId(redirectUri: string): Promise<string> {
  // If client_id is explicitly configured, use it (manual registration takes precedence)
  if (config.oauthClientId) {
    return config.oauthClientId;
  }

  // Otherwise, try dynamic registration
  try {
    const clientId = await registerOAuthClient(redirectUri);

    if (!clientId) {
      throw createOAuthError.clientRegistrationFailed(
        "Dynamic registration returned null client_id"
      );
    }
    return clientId;
  } catch (error: any) {
    // If dynamic registration fails, provide helpful error message
    throw createOAuthError.clientRegistrationFailed(
      `OAuth client_id not configured and dynamic registration failed. ` +
        `Error: ${error.message}. ` +
        `Options: 1) Set NEOTOMA_OAUTH_CLIENT_ID in .env file, or ` +
        `2) Enable "Allow Dynamic OAuth Apps" in auth server.`,
      { originalError: error.message }
    );
  }
}

/**
 * Handle RFC 7591 Dynamic Client Registration requests.
 * Used by Cursor and other MCP clients that require registration_endpoint in discovery.
 * Registers a client for the given redirect_uris and returns client metadata.
 */
export async function handleDynamicRegistration(body: {
  redirect_uris: string[];
  client_name?: string;
  scope?: string;
}): Promise<{
  client_id: string;
  client_id_issued_at: number;
  redirect_uris: string[];
  grant_types_supported: string[];
  response_types_supported: string[];
  code_challenge_methods_supported: string[];
  scope?: string;
}> {
  const { redirect_uris, scope } = body;
  if (!Array.isArray(redirect_uris) || redirect_uris.length === 0) {
    throw new Error("redirect_uris is required and must be a non-empty array");
  }
  for (const uri of redirect_uris) {
    validateRedirectUri(uri);
  }
  const redirectUri = redirect_uris[0];
  const clientId = await getOrRegisterClientId(redirectUri);
  return {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris,
    grant_types_supported: ["authorization_code"],
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
    ...(scope && { scope }),
  };
}

/**
 * Create OAuth authorization URL
 *
 * Uses PKCE flow for OAuth 2.0 Authorization Code flow.
 *
 * **Automatic Client Registration:**
 * - If `NEOTOMA_OAUTH_CLIENT_ID` is not set, this function will attempt to register a client
 *   dynamically using auth admin createOAuthClient()
 * - This requires "Allow Dynamic OAuth Apps" to be enabled in auth server
 * - The registered `client_id` is cached in memory to avoid re-registration
 * - If dynamic registration fails, a clear error message is provided with instructions
 *
 * **Manual Client Registration (Alternative):**
 * - Set `NEOTOMA_OAUTH_CLIENT_ID` in `.env` file to use a manually registered client
 * - Manual registration takes precedence over dynamic registration
 */
export async function createAuthUrl(
  state: string,
  codeChallenge: string,
  redirectUri: string
): Promise<string> {
  // Validate inputs
  validateState(state);
  validateRedirectUri(redirectUri);

  if (isLocalBackend) {
    const localAuthUrl = new URL(`${config.apiBase}/mcp/oauth/local-login`);
    localAuthUrl.searchParams.set("state", state);
    return localAuthUrl.toString();
  }

  // Use config.authServerUrl instead of process.env directly
  const authServerUrl = config.authServerUrl;

  if (!authServerUrl) {
    throw createOAuthError.clientRegistrationFailed("Auth server URL not configured");
  }

  // Get or register client_id
  const clientId = await getOrRegisterClientId(redirectUri);

  // Use OAuth 2.1 Server endpoint (requires client_id)
  const authUrl = new URL(`${authServerUrl}/auth/v1/oauth/authorize`);
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  const finalAuthUrl = authUrl.toString();

  return finalAuthUrl;
}

/**
 * Clean up expired OAuth states
 */
async function cleanupExpiredStates(): Promise<void> {
  try {
    if (isLocalBackend) {
      await cleanupExpiredLocalStates();
      return;
    }

    // Use service role client to bypass RLS (mcp_oauth_state only allows service_role)
    const { error, count } = await getServiceRoleDbClient()
      .from("mcp_oauth_state")
      .delete()
      .lt("expires_at", new Date().toISOString());

    if (error) {
      logger.warn(`[MCP OAuth] Failed to cleanup expired states: ${error.message}`);
    } else if (count && count > 0) {
      logger.info(`[MCP OAuth] Cleaned up ${count} expired OAuth states`);
    }
  } catch (error: any) {
    logger.warn(`[MCP OAuth] Error during state cleanup: ${error.message}`);
  }
}

/**
 * Audit log for OAuth events
 * Logs security-relevant OAuth operations with full context
 */
function auditLog(
  event: string,
  context: {
    connectionId?: string;
    userId?: string;
    ipAddress?: string;
    success: boolean;
    errorMessage?: string;
    [key: string]: any;
  }
): void {
  // A connection id is a credential: audit lines carry its fingerprint only.
  const { connectionId, ...rest } = context;
  const auditEntry = {
    event,
    timestamp: new Date().toISOString(),
    ...rest,
    ...(connectionId !== undefined ? { connectionId: connectionIdForLog(connectionId) } : {}),
  };

  if (context.success) {
    logger.info(`[MCP OAuth Audit] ${event}`, auditEntry);
  } else {
    logger.warn(`[MCP OAuth Audit] ${event} FAILED`, auditEntry);
  }
}

/**
 * Background job for cleaning up expired OAuth states
 * Runs every 5 minutes to remove expired state tokens
 */
let cleanupInterval: NodeJS.Timeout | null = null;

/**
 * Start background cleanup job
 *
 * Starts periodic cleanup of expired OAuth states (runs every 5 minutes).
 * Should be called once when HTTP server starts.
 *
 * @example
 * startStateCleanupJob();
 * // Background job runs every 5 minutes
 */
export function startStateCleanupJob(): void {
  if (cleanupInterval) {
    logger.warn("[MCP OAuth] State cleanup job already running");
    return;
  }

  // Run cleanup every 5 minutes
  const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

  logger.info("[MCP OAuth] Starting background state cleanup job (runs every 5 minutes)");

  // Run cleanup immediately on start
  cleanupExpiredStates().catch((error) => {
    logger.error(`[MCP OAuth] Initial state cleanup failed: ${error.message}`);
  });

  // Schedule periodic cleanup
  cleanupInterval = setInterval(() => {
    cleanupExpiredStates().catch((error) => {
      logger.error(`[MCP OAuth] Scheduled state cleanup failed: ${error.message}`);
    });
  }, CLEANUP_INTERVAL_MS);
  // Do not keep the process alive (important for tests and CLI utilities).
  cleanupInterval.unref?.();
}

/**
 * Stop background cleanup job
 *
 * Stops periodic state cleanup. Should be called when server is shutting down.
 *
 * @example
 * stopStateCleanupJob();
 * // Background job stops
 */
export function stopStateCleanupJob(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
    logger.info("[MCP OAuth] Stopped background state cleanup job");
  }
}

/**
 * Initiate OAuth flow for MCP connection
 *
 * Creates OAuth authorization URL with PKCE challenge and stores state in database.
 * Returns authorization URL that user should visit to complete authentication.
 *
 * @param connectionId - Unique identifier for this MCP connection (alphanumeric, dashes, underscores)
 * @param clientName - Optional name of MCP client (e.g., "Cursor", "Claude Desktop")
 * @param redirectUri - Optional redirect URI (defaults to API callback endpoint)
 * @param clientState - Optional client state to return in callback (used by Cursor)
 * @returns Authorization URL, connection ID, and state expiration time
 * @throws {OAuthError} If connection_id format is invalid or state storage fails
 * @example
 * const result = await initiateOAuthFlow("cursor-2025-01-27-abc123", "Cursor");
 * // User should visit result.authUrl to complete authentication
 */
export async function initiateOAuthFlow(
  connectionId: string,
  clientName?: string,
  redirectUri?: string,
  clientState?: string,
  /** When provided (e.g. Custom GPT flow without client PKCE), use instead of generating. */
  serverPkce?: { codeVerifier: string; codeChallenge: string }
): Promise<{ authUrl: string; connectionId: string; expiresAt: string }> {
  // Validate inputs
  validateConnectionId(connectionId);
  if (redirectUri) {
    validateRedirectUri(redirectUri);
  }

  // Note: State cleanup is now handled by background job (runs every 5 minutes)
  // No need to clean up on every request

  // Generate or use provided PKCE
  const { codeVerifier, codeChallenge } =
    serverPkce && serverPkce.codeVerifier && serverPkce.codeChallenge ? serverPkce : generatePKCE();
  const state = generateState();

  const expiresAt = new Date(Date.now() + STATE_TTL_MS);
  const frontendBase =
    runtimeEnv().NEOTOMA_FRONTEND_URL || runtimeEnv().FRONTEND_URL || "http://localhost:5195";
  const finalRedirectUri = redirectUri ?? `${frontendBase}/oauth`;

  if (isLocalBackend) {
    await insertLocalOAuthState({
      state,
      codeVerifier,
      codeChallenge,
      connectionId,
      redirectUri: finalRedirectUri,
      finalRedirectUri,
      clientState: clientState ?? null,
      expiresAt: expiresAt.toISOString(),
    });
    rememberLocalAuthorization({
      state,
      connectionId,
      clientId: clientName ?? "MCP client",
      clientName: clientName ?? "MCP client",
      codeChallenge,
      redirectUri: finalRedirectUri,
      expiresAt: expiresAt.toISOString(),
    });
    const authUrl = await createAuthUrl(state, codeChallenge, finalRedirectUri);
    logger.info(
      `[MCP OAuth] Initiated local OAuth flow for connection (${connectionIdForLog(connectionId)})`
    );
    auditLog("oauth_flow_initiated", {
      connectionId,
      clientName,
      success: true,
    });
    return {
      authUrl,
      connectionId,
      expiresAt: expiresAt.toISOString(),
    };
  }

  // Auth server always redirects to our callback; we then redirect to finalRedirectUri (e.g. cursor://) if set
  // IMPORTANT: OAuth redirect URI must match what's registered in auth server exactly
  // Default to NEOTOMA_HOST_URL (or discovered tunnel URL) so OAuth callbacks are reachable from internet
  // Still allow explicit NEOTOMA_OAUTH_REDIRECT_BASE_URL or OAUTH_REDIRECT_BASE_URL override for edge cases
  const oauthRedirectBase =
    runtimeEnv().NEOTOMA_OAUTH_REDIRECT_BASE_URL ||
    runtimeEnv().OAUTH_REDIRECT_BASE_URL ||
    config.apiBase;
  const oauthRedirectUri = `${oauthRedirectBase}/mcp/oauth/callback`;

  const { error } = await getServiceRoleDbClient()
    .from("mcp_oauth_state")
    .insert({
      state,
      connection_id: connectionId,
      code_verifier: codeVerifier,
      redirect_uri: oauthRedirectUri, // Store the OAuth redirect URI (must match authorization URL)
      final_redirect_uri: finalRedirectUri ?? null, // Store the client's final redirect URI (e.g., cursor://)
      client_state: clientState ?? null,
      expires_at: expiresAt.toISOString(),
    });

  if (error) {
    logger.error(`[MCP OAuth] Failed to store OAuth state: ${error.message}`);

    // Provide helpful error message for schema cache issues
    if (error.message?.includes("Could not find") && error.message?.includes("column")) {
      throw createOAuthError.stateInvalid(
        `Database schema issue: ${error.message}. This usually means migrations haven't been applied or schema cache is stale. Run 'npm run migrate' to apply migrations.`,
        { originalError: error.message }
      );
    }

    throw createOAuthError.stateInvalid(`Failed to store state: ${error.message}`, {
      originalError: error.message,
    });
  }

  const authUrl = await createAuthUrl(state, codeChallenge, oauthRedirectUri);

  logger.info(
    `[MCP OAuth] Initiated OAuth flow for connection (${connectionIdForLog(connectionId)})`
  );

  // Audit log
  auditLog("oauth_flow_initiated", {
    connectionId,
    clientName,
    success: true,
  });

  return {
    authUrl,
    connectionId,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function createLocalAuthorizationRequest(params: {
  connectionId: string;
  clientId?: string;
  clientName?: string;
  redirectUri: string;
  clientState?: string;
  codeChallenge: string;
  /** When provided (e.g. Custom GPT flow without client PKCE), use instead of generating. Must match codeChallenge. */
  codeVerifier?: string;
  authorizationCodeProvenance?: OAuthCodeProvenance;
}): Promise<{ authUrl: string; connectionId: string; state: string; expiresAt: string }> {
  if (!isLocalBackend) {
    throw createOAuthError.stateInvalid(
      "Local authorization requests require local storage backend"
    );
  }

  validateConnectionId(params.connectionId);
  validateRedirectUri(params.redirectUri);

  const state = generateState();
  const expiresAt = new Date(Date.now() + STATE_TTL_MS);
  const codeVerifier = params.codeVerifier ?? generatePKCE().codeVerifier;

  await insertLocalOAuthState({
    state,
    codeVerifier,
    codeChallenge: params.codeChallenge,
    connectionId: params.connectionId,
    redirectUri: params.redirectUri,
    finalRedirectUri: params.redirectUri,
    clientState: params.clientState ?? null,
    expiresAt: expiresAt.toISOString(),
    authorizationCodeProvenance:
      params.authorizationCodeProvenance ?? OAUTH_CODE_PROVENANCE.CLIENT_PKCE,
  });

  rememberLocalAuthorization({
    state,
    connectionId: params.connectionId,
    clientId: params.clientId ?? "MCP client",
    clientName: params.clientName ?? params.clientId ?? "MCP client",
    codeChallenge: params.codeChallenge,
    redirectUri: params.redirectUri,
    expiresAt: expiresAt.toISOString(),
  });
  const authUrl = await createAuthUrl(state, params.codeChallenge, params.redirectUri);
  return {
    authUrl,
    connectionId: params.connectionId,
    state,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function completeLocalAuthorization(
  state: string,
  /** Graph scope — the user_id this connection's reads and writes are scoped to. */
  userId: string,
  clientName?: string | null,
  /** Verified identity of the signer, when shared-graph mode made it distinct
   *  from the graph scope (#2228). Recorded on the connection row so `/me` can
   *  report who signed in; it never affects which graph is accessed. */
  identity?: { authenticatedUserId?: string; authenticatedEmail?: string }
): Promise<{ connectionId: string; code: string; redirectUri?: string; clientState?: string }> {
  if (!isLocalBackend) {
    throw createOAuthError.stateInvalid("Local authorization completion requires local backend");
  }

  validateState(state);
  const stateData = await consumeLocalOAuthStateOrUnavailable(state);
  if (!stateData) {
    throw createOAuthError.stateInvalid(
      "This authorization link has expired or was already used. If you have not used it before, more than one server instance may be running and state was stored on a different instance. Use a single instance or enable sticky sessions for /mcp/oauth so the same instance handles the full flow. Otherwise, click Connect again in Cursor to start a new authorization."
    );
  }

  const details = localAuthorizationDetails.get(state);
  localAuthorizationDetails.delete(state);

  if (new Date(stateData.expires_at) < new Date()) {
    throw createOAuthError.stateExpired(state);
  }

  if (!stateData.code_challenge) {
    throw createOAuthError.stateInvalid("Authorization state is missing a code_challenge");
  }

  const tokens = {
    accessToken: generateLocalToken("local_access"),
    refreshToken: generateLocalToken("local_refresh"),
    expiresIn: 3600,
  };

  const encryptedRefreshToken = encryptRefreshTokenForStorage(tokens.refreshToken);
  const expiresAt = new Date(Date.now() + tokens.expiresIn * 1000);

  await upsertLocalConnection({
    userId,
    connectionId: stateData.connection_id,
    refreshToken: encryptedRefreshToken,
    accessToken: tokens.accessToken,
    accessTokenExpiresAt: expiresAt.toISOString(),
    clientName: clientName ?? details?.clientName ?? null,
    authenticatedUserId: identity?.authenticatedUserId ?? null,
    authenticatedEmail: identity?.authenticatedEmail ?? null,
  });

  // Mint the single-use authorization code the client will redeem at
  // /mcp/oauth/token, bound to the code_challenge presented at /authorize.
  // This is the value returned as `code` — never stateData.connection_id,
  // which is a long-lived, guessable-by-repetition handle and must not double
  // as a bearer secret (see redeemLocalOAuthCode for the exchange side).
  const code = await insertLocalOAuthCode({
    connectionId: stateData.connection_id,
    clientId: details?.clientId,
    codeChallenge: stateData.code_challenge,
    authorizationCodeProvenance:
      stateData.authorization_code_provenance === OAUTH_CODE_PROVENANCE.OPENAI_CUSTOM_GPT_NO_PKCE
        ? OAUTH_CODE_PROVENANCE.OPENAI_CUSTOM_GPT_NO_PKCE
        : OAUTH_CODE_PROVENANCE.CLIENT_PKCE,
  });

  auditLog("oauth_callback_success", {
    connectionId: stateData.connection_id,
    userId,
    success: true,
  });

  return {
    connectionId: stateData.connection_id,
    code,
    redirectUri: stateData.final_redirect_uri ?? stateData.redirect_uri ?? undefined,
    clientState: stateData.client_state ?? undefined,
  };
}

/**
 * Exchange authorization code for tokens using OAuth 2.1 Server token endpoint with PKCE
 */
async function exchangeCodeForTokens(
  code: string,
  codeVerifier: string,
  redirectUri: string,
  clientId: string
): Promise<OAuthTokens> {
  if (isLocalBackend) {
    throw createOAuthError.tokenExchangeFailed(
      "Local OAuth callback is disabled. Use /mcp/oauth/local-login for local auth."
    );
  }

  try {
    // Use OAuth 2.1 Server token endpoint with PKCE
    const tokenUrl = `${config.authServerUrl}/auth/v1/oauth/token`;

    const tokenResponse = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        apikey: config.authServiceKey,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
        client_id: clientId,
      }),
    });

    if (!tokenResponse.ok) {
      const errorText = await tokenResponse.text();
      logger.error(`[MCP OAuth] Token exchange failed: ${tokenResponse.status} ${errorText}`);

      let errorJson: any = null;
      try {
        errorJson = JSON.parse(errorText);
      } catch {
        // Not JSON
      }

      throw createOAuthError.tokenExchangeFailed(
        `Token exchange failed: ${tokenResponse.status} ${errorJson?.error_description || errorJson?.error || errorText}`,
        {
          status: tokenResponse.status,
          error: errorJson?.error,
          error_description: errorJson?.error_description,
          body: errorText,
        }
      );
    }

    const tokenJson = await tokenResponse.json();

    if (!tokenJson || !tokenJson.access_token) {
      logger.error(`[MCP OAuth] Invalid token response: missing access_token`);
      throw createOAuthError.tokenExchangeFailed("Invalid token response: missing access_token", {
        response: tokenJson,
      });
    }

    return {
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token || "",
      expiresIn: tokenJson.expires_in || 3600,
    };
  } catch (error: any) {
    logger.error(`[MCP OAuth] Token exchange error: ${error.message}`);

    if (error instanceof OAuthError) {
      throw error;
    }
    throw createOAuthError.tokenExchangeFailed(`Token exchange failed: ${error.message}`, {
      error: error.message,
    });
  }
}

async function exchangeRefreshTokenForTokens(refreshToken: string): Promise<OAuthTokens> {
  if (isLocalBackend) {
    throw createOAuthError.tokenExchangeFailed(
      "Remote refresh exchange is disabled for local backend"
    );
  }

  try {
    const tokenUrl = `${config.authServerUrl}/auth/v1/oauth/token`;
    const tokenResponse = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        apikey: config.authServiceKey,
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    });

    if (!tokenResponse.ok) {
      const errorText = await tokenResponse.text();
      logger.error(
        `[MCP OAuth] Refresh token exchange failed: ${tokenResponse.status} ${errorText}`
      );

      let errorJson: any = null;
      try {
        errorJson = JSON.parse(errorText);
      } catch {
        // Not JSON
      }

      throw createOAuthError.tokenExchangeFailed(
        `Refresh token exchange failed: ${tokenResponse.status} ${errorJson?.error_description || errorJson?.error || errorText}`,
        {
          status: tokenResponse.status,
          error: errorJson?.error,
          error_description: errorJson?.error_description,
          body: errorText,
        }
      );
    }

    const tokenJson = await tokenResponse.json();

    if (!tokenJson || !tokenJson.access_token) {
      logger.error("[MCP OAuth] Invalid refresh response: missing access_token");
      throw createOAuthError.tokenExchangeFailed("Invalid refresh response: missing access_token", {
        response: tokenJson,
      });
    }

    return {
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token || refreshToken,
      expiresIn: tokenJson.expires_in || 3600,
    };
  } catch (error: any) {
    logger.error(`[MCP OAuth] Refresh token exchange error: ${error.message}`);

    if (error instanceof OAuthError) {
      throw error;
    }
    throw createOAuthError.tokenExchangeFailed(`Refresh token exchange failed: ${error.message}`, {
      error: error.message,
    });
  }
}

/**
 * Handle OAuth callback and store connection
 *
 * Exchanges authorization code for access and refresh tokens, validates state,
 * and stores encrypted refresh token in database for long-lived authentication.
 *
 * @param code - Authorization code from OAuth provider
 * @param state - State token from OAuth flow (must match stored state)
 * @returns Connection ID, user ID, and optional redirect URI and client state
 * @throws {OAuthError} If state is invalid/expired, code exchange fails, or connection storage fails
 * @example
 * const result = await handleOAuthCallback(code, state);
 * // result.connectionId: "cursor-2025-01-27-abc123"
 * // result.userId: "44e026a5-..."
 */
export async function handleOAuthCallback(
  code: string,
  state: string
): Promise<{
  connectionId: string;
  userId: string;
  redirectUri?: string;
  clientState?: string;
}> {
  if (isLocalBackend) {
    throw createOAuthError.stateInvalid(
      "Local OAuth callback is disabled. Use /mcp/oauth/local-login."
    );
  }
  // Validate inputs
  validateState(state);

  // Note: State cleanup is now handled by background job (runs every 5 minutes)
  // No need to clean up on every request

  // Get and consume OAuth state
  // Use service role client to ensure we bypass RLS (mcp_oauth_state only allows service_role)
  const { data: stateData, error: stateError } = await getServiceRoleDbClient()
    .from("mcp_oauth_state")
    .select("*")
    .eq("state", state)
    .single();

  if (stateError || !stateData) {
    logger.error(`[MCP OAuth] Invalid or expired state: ${state}`);
    throw createOAuthError.stateInvalid(state);
  }

  // Delete state (consume it)
  // Use service role client to ensure we bypass RLS
  await getServiceRoleDbClient().from("mcp_oauth_state").delete().eq("state", state);

  // Check if state is expired
  if (new Date(stateData.expires_at) < new Date()) {
    throw createOAuthError.stateExpired(state);
  }

  // Get client_id (same one used during authorization)
  // Use the same redirect_uri to ensure we get the same client_id
  // stateData.redirect_uri is the OAuth redirect URI (oauthRedirectUri) stored during initiation
  const clientId = await getOrRegisterClientId(stateData.redirect_uri);

  // Exchange code for tokens
  // redirect_uri must match exactly what was used in the authorization URL
  const tokens = await exchangeCodeForTokens(
    code,
    stateData.code_verifier,
    stateData.redirect_uri,
    clientId
  );

  // Get user info from access token
  const { data: userData, error: userError } = await db.auth.getUser(tokens.accessToken);

  if (userError || !userData?.user) {
    logger.error(`[MCP OAuth] Failed to get user from token: ${userError?.message}`);
    throw createOAuthError.userInfoFailed(userError?.message || "No user found");
  }
  const userId = userData.user.id;

  // Encrypt refresh token
  const encryptedRefreshToken = encryptRefreshToken(tokens.refreshToken);

  // Store connection in database
  const expiresAt = new Date(Date.now() + tokens.expiresIn * 1000);

  const { error: insertError } = await db.from("mcp_oauth_connections").insert({
    user_id: userId,
    connection_id: stateData.connection_id,
    refresh_token: encryptedRefreshToken,
    access_token: tokens.accessToken,
    access_token_expires_at: expiresAt.toISOString(),
    client_name: null, // Will be updated later if provided
    last_used_at: new Date().toISOString(),
  });

  if (insertError) {
    logger.error(`[MCP OAuth] Failed to store connection: ${insertError.message}`);
    throw createOAuthError.stateInvalid(`Failed to store connection: ${insertError.message}`);
  }

  logger.info(
    `[MCP OAuth] Connection created (${connectionIdForLog(stateData.connection_id)}) for user: ${userId}`
  );

  // Audit log
  auditLog("oauth_callback_success", {
    connectionId: stateData.connection_id,
    userId,
    success: true,
  });

  return {
    connectionId: stateData.connection_id,
    userId,
    redirectUri: stateData.final_redirect_uri ?? stateData.redirect_uri ?? undefined,
    clientState: stateData.client_state ?? undefined,
  };
}

/**
 * Get valid access token for connection (refresh if needed)
 *
 * Returns cached access token if still valid (>5 minutes until expiry).
 * Automatically refreshes token using stored refresh token if expired or near expiration.
 *
 * @param connectionId - MCP connection identifier
 * @returns Access token and associated user ID
 * @throws {OAuthError} If connection not found, revoked, or token refresh fails
 * @example
 * const { accessToken, userId } = await getAccessTokenForConnection("cursor-2025-01-27-abc123");
 * // Use accessToken for authenticated requests
 */
export async function getAccessTokenForConnection(connectionId: string): Promise<{
  accessToken: string;
  /** Graph scope — the user_id this connection's reads and writes use. */
  userId: string;
  /**
   * The signed-in person a verified sign-in recorded on this connection
   * (#2228 column), for write attribution (#2240). Absent when the row
   * carries none; callers must not substitute `userId`.
   */
  authenticatedUserId?: string;
}> {
  // Validate input
  validateConnectionId(connectionId);

  if (isLocalBackend) {
    const connection = await getLocalConnectionById(connectionId);
    if (!connection) {
      logger.error(
        `[MCP OAuth] Connection not found (${connectionIdForLog(connectionId)}) (storage: ${config.storageBackend}). Re-run neotoma auth login to create a connection for this backend.`
      );
      throw createOAuthError.connectionNotFound(connectionId);
    }

    if (
      connection.access_token &&
      connection.access_token_expires_at &&
      new Date(connection.access_token_expires_at).getTime() - Date.now() > TOKEN_REFRESH_BUFFER_MS
    ) {
      await updateLocalConnectionLastUsed(connectionId);
      return {
        accessToken: connection.access_token,
        userId: connection.user_id,
        ...principalOf(connection),
      };
    }

    logger.info(
      `[MCP OAuth] Refreshing local access token for connection (${connectionIdForLog(connectionId)})`
    );
    auditLog("token_refresh_initiated", {
      connectionId,
      userId: connection.user_id,
      success: true,
    });

    const accessToken = generateLocalToken("local_access");
    const expiresAt = new Date(Date.now() + 3600 * 1000);
    await upsertLocalConnection({
      userId: connection.user_id,
      connectionId,
      refreshToken: connection.refresh_token,
      accessToken,
      accessTokenExpiresAt: expiresAt.toISOString(),
      clientName: connection.client_name,
    });

    return {
      accessToken,
      userId: connection.user_id,
      ...principalOf(connection),
    };
  }

  // Get connection from database
  const { data: connection, error } = await db
    .from("mcp_oauth_connections")
    .select("*")
    .eq("connection_id", connectionId)
    .is("revoked_at", null)
    .single();

  // A connection id never authenticates a scoped row.
  if (error || !connection || !isOrdinaryConnectionRow(connection)) {
    logger.error(
      `[MCP OAuth] Connection not found (${connectionIdForLog(connectionId)}) (storage: ${config.storageBackend}). Re-run neotoma auth login to create a connection for this backend.`
    );
    throw createOAuthError.connectionNotFound(connectionId);
  }

  // Check if cached access token is still valid
  if (
    connection.access_token &&
    connection.access_token_expires_at &&
    new Date(connection.access_token_expires_at).getTime() - Date.now() > TOKEN_REFRESH_BUFFER_MS
  ) {
    // Update last_used_at
    await db
      .from("mcp_oauth_connections")
      .update({ last_used_at: new Date().toISOString() })
      .eq("connection_id", connectionId);

    return {
      accessToken: connection.access_token,
      userId: connection.user_id,
      ...principalOf(connection),
    };
  }

  logger.info(
    `[MCP OAuth] Refreshing access token for connection (${connectionIdForLog(connectionId)})`
  );
  auditLog("token_refresh_initiated", {
    connectionId,
    userId: connection.user_id,
    success: true,
  });

  const providerRefreshToken = decryptRefreshToken(connection.refresh_token);
  const tokens = await exchangeRefreshTokenForTokens(providerRefreshToken);
  const encryptedRefreshToken =
    tokens.refreshToken === providerRefreshToken
      ? connection.refresh_token
      : encryptRefreshToken(tokens.refreshToken);
  const newExpiresAt = new Date(Date.now() + tokens.expiresIn * 1000);
  const { error: updateError } = await db
    .from("mcp_oauth_connections")
    .update({
      access_token: tokens.accessToken,
      refresh_token: encryptedRefreshToken,
      access_token_expires_at: newExpiresAt.toISOString(),
      last_used_at: new Date().toISOString(),
    })
    .eq("connection_id", connectionId)
    .is("revoked_at", null);

  if (updateError) {
    logger.error(`[MCP OAuth] Failed to persist refreshed token: ${updateError.message}`);
    throw createOAuthError.tokenExchangeFailed(
      `Failed to persist refreshed token: ${updateError.message}`
    );
  }

  return {
    accessToken: tokens.accessToken,
    userId: connection.user_id,
    ...principalOf(connection),
  };
}

/** The recorded signer on a connection row, as an optional spread (#2240). */
function principalOf(connection: { authenticated_user_id?: string | null }): {
  authenticatedUserId?: string;
} {
  const id = connection.authenticated_user_id;
  return typeof id === "string" && id.length > 0 ? { authenticatedUserId: id } : {};
}

export async function refreshAccessToken(refreshToken: string): Promise<OAuthTokenResponse> {
  if (!refreshToken || typeof refreshToken !== "string") {
    throw createOAuthError.tokenExchangeFailed("refresh_token is required");
  }

  if (isLocalBackend) {
    const connection = await getLocalConnectionByRefreshToken(refreshToken);
    if (!connection) {
      throw createOAuthError.connectionNotFound("Connection not found for refresh token");
    }

    logger.info(
      `[MCP OAuth] Refreshing local access token for connection (${connectionIdForLog(connection.connection_id)})`
    );
    auditLog("token_refresh_initiated", {
      connectionId: connection.connection_id,
      userId: connection.user_id,
      success: true,
    });

    const accessToken = generateLocalToken("local_access");
    const expiresAt = new Date(Date.now() + 3600 * 1000);
    await upsertLocalConnection({
      userId: connection.user_id,
      connectionId: connection.connection_id,
      refreshToken: connection.refresh_token,
      accessToken,
      accessTokenExpiresAt: expiresAt.toISOString(),
      clientName: connection.client_name,
    });

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000)),
      refresh_token: connection.refresh_token,
      scope: "openid email",
    };
  }

  const { data: connection, error } = await db
    .from("mcp_oauth_connections")
    .select("*")
    .eq("refresh_token", refreshToken)
    .is("revoked_at", null)
    .single();

  // Refresh never touches a scoped row (its refresh column is a placeholder).
  if (error || !connection || !isOrdinaryConnectionRow(connection)) {
    throw createOAuthError.connectionNotFound("Connection not found for refresh token");
  }

  logger.info(
    `[MCP OAuth] Refreshing access token via refresh_token for connection (${connectionIdForLog(connection.connection_id)})`
  );
  auditLog("token_refresh_initiated", {
    connectionId: connection.connection_id,
    userId: connection.user_id,
    success: true,
  });

  const providerRefreshToken = decryptRefreshToken(connection.refresh_token);
  const tokens = await exchangeRefreshTokenForTokens(providerRefreshToken);
  const encryptedRefreshToken =
    tokens.refreshToken === providerRefreshToken
      ? connection.refresh_token
      : encryptRefreshToken(tokens.refreshToken);
  const expiresAt = new Date(Date.now() + tokens.expiresIn * 1000);

  const { error: updateError } = await db
    .from("mcp_oauth_connections")
    .update({
      access_token: tokens.accessToken,
      refresh_token: encryptedRefreshToken,
      access_token_expires_at: expiresAt.toISOString(),
      last_used_at: new Date().toISOString(),
    })
    .eq("connection_id", connection.connection_id)
    .is("revoked_at", null);

  if (updateError) {
    logger.error(`[MCP OAuth] Failed to persist refreshed token: ${updateError.message}`);
    throw createOAuthError.tokenExchangeFailed(
      `Failed to persist refreshed token: ${updateError.message}`
    );
  }

  return {
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000)),
    refresh_token: encryptedRefreshToken,
    scope: "openid email",
  };
}

/**
 * Redeem a single-use authorization code for an OAuth token endpoint response.
 *
 * Used by Cursor and other RFC 8414-compliant OAuth clients calling
 * /mcp/oauth/token with grant_type=authorization_code. `code` is the
 * single-use value minted by completeLocalAuthorization/handleOAuthCallback
 * — never the connection_id. Except for a code minted through the explicit
 * OpenAI Custom GPT no-PKCE authorization path, `codeVerifier` must hash
 * (SHA-256, base64url) to the code_challenge presented at
 * /mcp/oauth/authorize. Both checks and the code's deletion happen in
 * redeemLocalOAuthCode/
 * handleOAuthCallback before any token is looked up, so a request that
 * reused a code or presented the wrong verifier never reaches a connection
 * row. Returns standard OAuth 2.0 token response format.
 *
 * @param code - Single-use authorization code from the authorize redirect
 * @param codeVerifier - PKCE verifier matching the code_challenge at /authorize;
 *   omitted only for a code carrying the OpenAI Custom GPT no-PKCE provenance
 * @returns OAuth token response with access_token, token_type, and expires_in
 * @throws {OAuthError} If the code is invalid, expired, already redeemed, or
 *   the verifier does not match
 * @example
 * const response = await getTokenResponseForConnection(code, codeVerifier);
 * // response.access_token: "eyJ..."
 * // response.token_type: "Bearer"
 * // response.expires_in: 3600
 */
/**
 * Build an OAuth token response for an already-established connection.
 *
 * Does not check any code or verifier — it trusts `connectionId` outright —
 * so it must NEVER be wired to the public /mcp/oauth/token route with a
 * caller-supplied connection id (that was exactly the code=connection_id
 * defect this module fixes). Legitimate callers are internal: renewal/
 * refresh paths that already resolved connectionId through a validated
 * credential, and getTokenResponseForConnection itself, after
 * redeemLocalOAuthCode has already proved the caller holds the right
 * verifier for a single-use code.
 */
export async function getTokenResponseByConnectionId(
  connectionId: string
): Promise<OAuthTokenResponse> {
  validateConnectionId(connectionId);
  const { accessToken } = await getAccessTokenForConnection(connectionId);
  const connection = await getLocalConnectionById(connectionId);
  const expiresAt = connection?.access_token_expires_at
    ? new Date(connection.access_token_expires_at).getTime()
    : Date.now() + 3600 * 1000;
  const expires_in = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  const response: OAuthTokenResponse = {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in,
    scope: "openid email",
    connection_id: connectionId,
  };
  if (connection?.refresh_token) {
    response.refresh_token = connection.refresh_token;
  }
  return response;
}

export async function getTokenResponseForConnection(
  code: string,
  codeVerifier?: string
): Promise<OAuthTokenResponse> {
  if (!isLocalBackend) {
    // Dead today (storageBackend is hardcoded "local"), but kept fail-closed
    // rather than silently falling through to the local path if that ever
    // changes: the remote/Supabase exchange has its own PKCE-checked endpoint
    // (exchangeCodeForTokens / handleOAuthCallback) and must not be bypassed.
    throw createOAuthError.tokenExchangeFailed(
      "Authorization code redemption requires local storage backend"
    );
  }

  const connectionId = await redeemLocalOAuthCode(code, codeVerifier);
  return getTokenResponseByConnectionId(connectionId);
}

/**
 * Validate Bearer token and get associated connection ID
 *
 * Validates the access token and returns the connection ID it belongs to.
 *
 * @param accessToken - Bearer access token from OAuth flow
 * @returns Connection ID and user ID
 * @throws {OAuthError} If token is invalid or no connection found
 * @example
 * const { connectionId, userId } = await validateTokenAndGetConnectionId("eyJ...");
 * // connectionId: "cursor-2025-01-27-abc123"
 */
export async function validateTokenAndGetConnectionId(
  accessToken: string
): Promise<{ connectionId: string; userId: string }> {
  if (isLocalBackend) {
    const { bearerIsScopedCredential, ScopedReadNotPermittedError } = await import("./mcp_auth.js");
    if (await bearerIsScopedCredential(accessToken)) throw new ScopedReadNotPermittedError();
    const connection = await getLocalConnectionByAccessToken(accessToken);
    if (!connection) {
      throw createOAuthError.connectionNotFound("Connection not found for access token");
    }
    if (
      connection.access_token_expires_at &&
      new Date(connection.access_token_expires_at).getTime() < Date.now()
    ) {
      throw createOAuthError.tokenRefreshFailed(connection.connection_id, "Access token expired");
    }
    return {
      connectionId: connection.connection_id,
      userId: connection.user_id,
    };
  }

  // Query mcp_oauth_connections for the access token
  const { data: connection, error } = await db
    .from("mcp_oauth_connections")
    .select("connection_id, user_id, access_token_expires_at")
    .eq("access_token", accessToken)
    .is("revoked_at", null)
    .single();

  if (error && isReadUnavailable(error)) throw error;
  if (error || !connection) {
    throw createOAuthError.connectionNotFound("Connection not found for access token");
  }
  if (
    connection.access_token_expires_at &&
    new Date(connection.access_token_expires_at).getTime() < Date.now()
  ) {
    throw createOAuthError.tokenRefreshFailed(connection.connection_id, "Access token expired");
  }

  return {
    connectionId: connection.connection_id,
    userId: connection.user_id,
  };
}

/**
 * Get connection status
 *
 * Checks if OAuth connection is pending (not yet authorized), active, or expired (revoked/deleted).
 *
 * @param connectionId - MCP connection identifier
 * @returns Connection status: "pending", "active", or "expired"
 * @example
 * const status = await getConnectionStatus("cursor-2025-01-27-abc123");
 * // status: "active" | "pending" | "expired"
 */
export async function getConnectionStatus(
  connectionId: string
): Promise<"pending" | "active" | "expired"> {
  // Validate input
  validateConnectionId(connectionId);

  if (isLocalBackend) {
    const connection = await getLocalConnectionById(connectionId);
    if (connection) {
      return connection.revoked_at ? "expired" : "active";
    }
    const state = await getLocalOAuthStateForConnection(connectionId);
    if (state) {
      return new Date(state.expires_at) > new Date() ? "pending" : "expired";
    }
    return "expired";
  }

  // Check if connection exists
  const { data: connection, error } = await db
    .from("mcp_oauth_connections")
    .select("revoked_at")
    .eq("connection_id", connectionId)
    .single();

  if (error || !connection) {
    // Check if pending in OAuth state
    // Use service role client to ensure we bypass RLS (mcp_oauth_state only allows service_role)
    const { data: state } = await getServiceRoleDbClient()
      .from("mcp_oauth_state")
      .select("expires_at")
      .eq("connection_id", connectionId)
      .single();

    if (state) {
      return new Date(state.expires_at) > new Date() ? "pending" : "expired";
    }

    return "expired";
  }

  if (connection.revoked_at) {
    return "expired";
  }

  return "active";
}

/** Public status lookup uses the operator-visible identifier, never the scoped connection id. */
export async function getScopedGrantStatus(grantId: string): Promise<"active" | "expired"> {
  if (!isCanonicalGrantId(grantId)) {
    throw createOAuthError.stateInvalid("grant_id is not a valid grant identifier");
  }
  if (!isLocalBackend) {
    const { data: row, error } = await db
      .from("mcp_oauth_connections")
      .select(
        "user_id, access_mode, allowed_entity_types, token_digest, grant_id, revoked_at, grant_expires_at, access_token_expires_at"
      )
      .eq("grant_id", grantId)
      .maybeSingle();
    // A failed read is not a known outcome; only a confirmed missing row is reported as expired.
    if (error) throw error;
    if (!row) return "expired";
    try {
      parseUsableScopedRow(row, new Date());
      return "active";
    } catch {
      return "expired";
    }
  }
  const localDb = await getDb();
  const row = (await localDb
    .prepare(
      "SELECT user_id, access_mode, allowed_entity_types, token_digest, grant_id, revoked_at, grant_expires_at, access_token_expires_at FROM mcp_oauth_connections WHERE grant_id = ?"
    )
    .get(grantId)) as
    | {
        user_id: string | null;
        access_mode: string | null;
        allowed_entity_types: string | null;
        token_digest: string | null;
        grant_id: string | null;
        revoked_at: string | null;
        grant_expires_at: string | null;
        access_token_expires_at: string | null;
      }
    | undefined;
  if (!row) return "expired";
  try {
    // The same validity decision authentication makes (revoked, owned, valid scope and lifetime),
    // so a grant is reported active only when its credential would be accepted.
    parseUsableScopedRow(row, new Date());
    return "active";
  } catch {
    return "expired";
  }
}

export async function isScopedConnectionIdentifier(connectionId: string): Promise<boolean> {
  let row: Record<string, unknown> | null | undefined;
  if (isLocalBackend) {
    const localDb = await getDb();
    row = (await localDb
      .prepare(
        "SELECT access_mode, grant_id, allowed_entity_types, grant_expires_at, token_digest FROM mcp_oauth_connections WHERE connection_id = ?"
      )
      .get(connectionId)) as Record<string, unknown> | undefined;
  } else {
    // A failed read must not read as "not scoped": the caller would then treat a scoped row as an
    // ordinary connection and echo its internal id. Surface the error instead.
    const { data, error } = await db
      .from("mcp_oauth_connections")
      .select("access_mode, grant_id, allowed_entity_types, grant_expires_at, token_digest")
      .eq("connection_id", connectionId)
      .maybeSingle();
    if (error) throw error;
    row = data as Record<string, unknown> | null;
  }
  return Boolean(row && Object.values(row).some((value) => value !== null));
}

/**
 * List user's MCP connections
 *
 * Returns all active (non-revoked) OAuth connections for a user.
 *
 * @param userId - User's UUID
 * @returns Array of connections with ID, client name, and timestamps
 * @throws {OAuthError} If database query fails
 * @example
 * const connections = await listConnections("44e026a5-...");
 * // connections: [{ connectionId: "cursor-...", clientName: "Cursor", ... }]
 */
/** A stored scoped connection row is malformed, so the inventory cannot be produced safely. */
export class ConnectionInventoryInvalidError extends Error {
  constructor() {
    super(
      "Connection inventory is unavailable because a stored connection record is invalid. No connection details are shown."
    );
    this.name = "ConnectionInventoryInvalidError";
  }
}

export async function listConnections(userId: string): Promise<
  Array<
    | {
        connectionId: string;
        clientName: string | null;
        createdAt: string;
        lastUsedAt: string | null;
      }
    | { grantId: string; clientName: string | null; createdAt: string; lastUsedAt: string | null }
  >
> {
  const project = (conn: {
    connection_id: string;
    grant_id: string | null;
    access_mode: string | null;
    allowed_entity_types: string | null;
    grant_expires_at: string | null;
    access_token_expires_at?: string | null;
    token_digest: string | null;
    client_name: string | null;
    created_at: string;
    last_used_at: string | null;
  }) => {
    const scoped = [
      conn.grant_id,
      conn.access_mode,
      conn.allowed_entity_types,
      conn.grant_expires_at,
      conn.token_digest,
    ].some((value) => value !== null);
    if (scoped) {
      // Validate the complete scoped row with the authentication rule before projecting it, so a
      // malformed row (missing types, noncanonical grant id, bad digest or expiry) fails closed.
      // Expiry is not judged here: an expired but unrevoked grant stays listed so it can be revoked.
      // The row is read as of just before its own expiry, and the lifetime ceiling is the absolute
      // cap the authentication path also uses, never the 30-day issuing default: a grant issued
      // under a longer instance-policy bound (up to 90 days), or under a bound lowered since, must
      // still be listed so its holder can find and revoke it.
      const expiry = Date.parse(conn.grant_expires_at ?? "");
      if (Number.isNaN(expiry)) throw new ConnectionInventoryInvalidError();
      try {
        parseScopedColumns(
          { ...conn, access_token_expires_at: conn.access_token_expires_at ?? null },
          MAX_SCOPED_READ_LIFETIME_DAYS,
          new Date(expiry - 1)
        );
      } catch {
        throw new ConnectionInventoryInvalidError();
      }
    }
    const shared = {
      clientName: conn.client_name,
      createdAt: conn.created_at,
      lastUsedAt: conn.last_used_at,
    };
    return scoped
      ? { grantId: conn.grant_id!, ...shared }
      : { connectionId: conn.connection_id, ...shared };
  };
  if (isLocalBackend) {
    const db = await getDb();
    const rows = await db
      .prepare(
        "SELECT connection_id, grant_id, access_mode, allowed_entity_types, grant_expires_at, access_token_expires_at, token_digest, client_name, created_at, last_used_at FROM mcp_oauth_connections WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC"
      )
      .all(userId);
    return (rows || []).map((conn: any) => project(conn));
  }

  const { data: connections, error } = await db
    .from("mcp_oauth_connections")
    .select(
      "connection_id, grant_id, access_mode, allowed_entity_types, grant_expires_at, access_token_expires_at, token_digest, client_name, created_at, last_used_at"
    )
    .eq("user_id", userId)
    .is("revoked_at", null)
    .order("created_at", { ascending: false });

  if (error) {
    logger.error(`[MCP OAuth] Failed to list connections: ${error.message}`);
    throw createOAuthError.connectionNotFound("Failed to list MCP connections");
  }

  return (connections || []).map((conn: any) => project(conn));
}

/**
 * Revoke MCP connection
 *
 * Soft-deletes OAuth connection by setting revoked_at timestamp.
 * Connection cannot be used after revocation.
 *
 * @param connectionId - MCP connection identifier to revoke
 * @param userId - User's UUID (for authorization)
 * @throws {OAuthError} If connection not found or revocation fails
 * @example
 * await revokeConnection("cursor-2025-01-27-abc123", "44e026a5-...");
 * // Connection is now revoked
 */
export async function revokeConnection(connectionId: string, userId: string): Promise<void> {
  // Validate inputs
  validateConnectionId(connectionId);

  if (isLocalBackend) {
    await revokeLocalConnection(connectionId, userId);
    logger.info(`[MCP OAuth] Connection revoked (${connectionIdForLog(connectionId)})`);
    auditLog("connection_revoked", {
      connectionId,
      userId,
      success: true,
    });
    return;
  }

  const { data: existing, error: existingError } = await db
    .from("mcp_oauth_connections")
    .select("access_mode, allowed_entity_types, grant_expires_at, token_digest, grant_id")
    .eq("connection_id", connectionId)
    .eq("user_id", userId)
    .maybeSingle();
  // A failed read is a storage failure, never "not found".
  if (existingError) {
    throw createOAuthError.connectionNotFound("Failed to read connection before revoke");
  }
  if (!existing) throw new OrdinaryConnectionNotFoundError();
  if (!isOrdinaryConnectionRow(existing)) throw new ScopedReadNotPermittedError();
  const revokedAt = new Date().toISOString();
  const { data: changed, error } = await db
    .from("mcp_oauth_connections")
    .update({ revoked_at: revokedAt })
    .eq("connection_id", connectionId)
    .eq("user_id", userId)
    .select("connection_id");

  if (error || changed?.length !== 1) {
    logger.error(`[MCP OAuth] Failed to revoke connection: ${error?.message ?? "no row changed"}`);
    throw createOAuthError.connectionNotFound("Failed to revoke connection");
  }
  const { data: confirmed, error: confirmError } = await db
    .from("mcp_oauth_connections")
    .select("revoked_at")
    .eq("connection_id", connectionId)
    .eq("user_id", userId)
    .single();
  if (confirmError || confirmed?.revoked_at !== revokedAt)
    throw new Error("Connection revoke read-back failed");

  logger.info(`[MCP OAuth] Connection revoked (${connectionIdForLog(connectionId)})`);

  // Audit log
  auditLog("connection_revoked", {
    connectionId,
    userId,
    success: true,
  });
}
