import { getFieldProvenance, FieldProvenanceError } from "./services/field_provenance.js";
import { buildStorageDisclosure } from "./services/storage_disclosure.js";
import {
  OrdinaryConnectionNotFoundError,
  ScopedConnectionInvalidError,
  ScopedGrantAlreadyRevokedError,
  ScopedGrantNotFoundError,
  ScopedGrantRequestError,
  type ScopedReadPrincipal,
} from "./services/scoped_read_connection.js";
import {
  handleScopedEntityRead,
  isScopedEntityReadRoute,
  SCOPED_REFUSAL_CODE,
  scopedReadsEnabled,
} from "./services/scoped_entity_reads.js";
import { handleScopedMetaRead, isScopedMetaReadRoute } from "./services/scoped_meta_reads.js";
import {
  assertNoScopedCredentialInRequest,
  resolveScopedReadBearer,
  ScopedReadNotPermittedError,
} from "./services/mcp_auth.js";
import {
  assertCurrentAgentMayStoreEntityTypes,
  assertStoreEntityTypesNamed,
  InvalidEntityTypeError,
  preflightStructuredStoreAdmission,
  type StructuredStoreApiParams,
  type StoreRelationshipRef,
} from "./services/store_admission.js";
import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { z } from "zod";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";
import { db } from "./db.js";
import { config } from "./config.js";
import { appendCrashRecord } from "./services/crash_record.js";
import fs from "fs";
import path from "path";
import { writeLocalHttpPortFile } from "./utils/local_http_port_file.js";
import { buildContentDisposition } from "./utils/content_disposition.js";
import { WorkerDbAbortError } from "./repositories/worker/worker_file_database.js";
import {
  isReadUnavailable,
  READ_UNAVAILABLE_CODE,
  READ_UNAVAILABLE_MESSAGE,
  READ_UNAVAILABLE_RETRY_AFTER_SECONDS,
} from "./services/read_unavailable.js";
import { peekCachedDb } from "./repositories/db/connection.js";
import yaml from "js-yaml";
import {
  ensurePublicKeyRegistered,
  getPublicKey,
  getUserIdFromBearerToken,
  isBearerTokenValid,
} from "./services/public_key_registry.js";
import { SIGNED_REQUEST_MAX_SKEW_SECONDS, parseAuthHeader, verifyRequest } from "./crypto/auth.js";
import { claimSignedRequestNonce } from "./services/signed_request_nonce_store.js";
import { encryptResponseMiddleware } from "./middleware/encrypt_response.js";
import { unknownFieldsGuard } from "./middleware/unknown_fields_guard.js";
import {
  aauthVerify,
  getAAuthContextFromRequest,
  getAttributionDecisionFromRequest,
} from "./middleware/aauth_verify.js";
import { attributionContext } from "./middleware/attribution_context.js";
import { dbAbortContext } from "./middleware/db_abort_context.js";
import { aauthAdmission, getAAuthAdmissionFromRequest } from "./middleware/aauth_admission.js";
import { buildSessionInfo, normalizeSessionOrigin } from "./services/session_info.js";
import { evaluateStoreWarningRule } from "./services/store_warning_rule.js";
import {
  composeReadyResponse,
  buildStorageReadyResponse,
  createStorageWriteProbe,
  probeReadiness,
} from "./services/readiness.js";
import { AttributionPolicyError, enforceAttributionPolicy } from "./services/attribution_policy.js";
import { OverridePolicyViolationError } from "./services/override_validation.js";
import { EntityOwnerConflictError } from "./services/entity_resolution.js";
import { UnregisteredRelationshipTypeError } from "./services/relationships.js";
import { OwnedEntityNotFoundError, SOURCES_STORAGE_BUCKET } from "./services/scoped_reads.js";
import {
  invalidEntityIdRelationshipRefusal,
  relationshipRefusalFromError,
  storeRelationshipResponseFields,
  unattemptedStoreRelationshipResponseFields,
  unresolvedRelationshipRefusal,
  type StoreRelationshipCreated,
  type StoreRelationshipRefused,
} from "./services/store_relationships.js";
import { CursorError } from "./services/entity_cursor.js";
import { assertNoShadowedRoutes } from "./services/route_shadowing.js";
import { StorePolicyDeniedError, StorePolicyUnavailableError } from "./services/instance_policy.js";
import {
  AgentCapabilityError,
  getAgentRetrieveMode,
  contextFromAgentIdentity,
  enforceAgentCapability,
} from "./services/agent_capabilities.js";
import {
  ISSUE_THREAD_ENTITY_TYPES,
  assertCurrentAgentMay,
  assertCurrentAgentMayLink,
  assertCurrentAgentMayOnEntities,
  assetEntityTypeForMimeType,
} from "./services/mutation_capability.js";
import { AccessPolicyError, type GuestIdentity } from "./services/access_policy.js";
import type { EntityWithProvenance } from "./services/entity_queries.js";
import {
  GUEST_TOKEN_INVALID_CODE,
  GUEST_TOKEN_INVALID_MESSAGE,
  GUEST_TOKEN_SCOPE_CODE,
  GuestTokenInvalidError,
  GuestTokenScopeError,
  checkGuestTokenForEntity,
  hashGuestAccessToken,
  validateGuestAccessToken as validateGuestToken,
} from "./services/guest_access_token.js";
import { subscriptionWithinGuestScope } from "./services/subscriptions/guest_scope.js";
import { IssueTransportError, IssueValidationError } from "./services/issues/errors.js";
import { externalActorFromCallerInput } from "./services/issues/external_actor_builder.js";
import {
  getCurrentAAuthAdmission,
  getCurrentAgentIdentity,
  getCurrentAttribution,
  getCurrentExternalActor,
  runWithAuthenticatedPrincipal,
  runWithExternalActor,
  runWithRequestContext,
} from "./services/request_context.js";
import { assertCanWriteProtectedBatch } from "./services/protected_entity_types.js";
import {
  createMcpLookupReceiptObserver,
  observeMcpLookupResponse,
} from "./services/mcp_lookup_timing.js";
import { redactMemberAttribution } from "./services/attribution_redaction.js";
import {
  SECRET_FIELD_NAMES,
  withholdSecretFields,
  holdsNameFields,
  SecretFieldQueryError,
  SECRET_FIELD_QUERY_HINT,
  assertFilterablePreconditions,
  isSecretRow,
  isSecretRowValueKey,
  isFileUploadSource,
  mayMentionSecretName,
  structuredSourceHoldsSecrets,
} from "./services/secret_fields.js";
import { withholdStoredNames, withholdStoredSnapshot } from "./services/secret_names.js";
import {
  createAgentIdentity as buildAgentIdentity,
  type ExternalActor,
  type AgentIdentity,
  getAgentIdentityFromRequest,
  normaliseClientName,
} from "./crypto/agent_identity.js";
import { initServerKeys } from "./services/encryption_service.js";
import {
  storeRawContent,
  downloadRawContent,
  resolveLocalSourceFilePath,
  SourceFileNotFoundError,
} from "./services/raw_storage.js";
import { attachSourceLabelsToObservations } from "./services/observation_source_label.js";
import {
  isFilesystemLocalToCaller,
  buildFilePathServerLocalError,
  decodeFileContent,
  FileInputError,
} from "./services/file_input_diagnostics.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  adoptRecoveredSessionId,
  completeSyntheticMcpHandshake,
  mintMcpHttpSession,
  unknownSessionJsonRpcBody,
  type McpHttpSessionMaps,
} from "./mcp_http_session.js";
import {
  describeMcpStandardHeadersForLog,
  headerRejectionJsonRpcBody,
  jsonRpcIdOf,
  readClientInfoFromMeta,
  readRequestMeta,
  screenMcpStandardHeaders,
  selectMcpHttpEra,
  validateModernMcpRequest,
} from "./mcp_http_stateless.js";
import { NeotomaServer } from "./server.js";
import { logger } from "./utils/logger.js";
import { isOutboundHostGuardEnabled } from "./services/net/private_host_guard.js";
import {
  storeWriteCompletionResponseFields,
  type StoreWriteCompletion,
} from "./services/store_write_state.js";
import { withPatternBudget, SchemaPatternRefusalError } from "./services/safe_pattern.js";
import { formatRequestLogLine } from "./utils/safe_request_log_format.js";
import { connectionIdForLog } from "./utils/connection_id_log.js";
import { emitStoreWriteEvents } from "./events/substrate_store_emit.js";
import { OAuthError } from "./services/mcp_oauth_errors.js";
import {
  ensureLocalDevUser,
  ensureLocalSandboxUser,
  ensureSandboxAauthUser,
  ensureSandboxPublicUser,
  LOCAL_DEV_USER_ID,
  SANDBOX_PUBLIC_USER_ID,
} from "./services/local_auth.js";
import {
  buildSandboxBootBannerLines,
  decidePostureReconciliation,
  extractBoundHost,
  isSandboxMode,
  privateInstanceRobotsMiddleware,
  resolveForceMode,
  resolveRefusePolicy,
  resolveSandboxMode,
  sandboxDestructiveGuard,
  sandboxHeaderMiddleware,
  type NeotomaSandboxModeName,
} from "./services/sandbox_mode.js";
import {
  createSandboxSession,
  redeemOneTimeCode,
  resolveSessionFromRequest,
  revokeSession,
  purgeSessionUserData,
  sweepExpiredSessions,
  SESSION_COOKIE_NAME,
  type SandboxSession,
} from "./services/sandbox/sessions.js";
import { seedForSession } from "./services/sandbox/seeder.js";
import { getSandboxPack } from "./services/sandbox/pack_registry.js";
import {
  buildEndpointsMap,
  buildLandingContext,
  buildRootLandingJson,
  buildRootLandingMarkdown,
  buildRobotsTxt,
  readGitSha,
  readNeotomaConfigEnvironment,
  readPackageVersion,
  resolveLandingMode,
  wantsHtml as acceptWantsHtml,
  wantsMarkdown as acceptWantsMarkdown,
} from "./services/root_landing/index.js";
import { mountDocsRoutes } from "./services/docs/index.js";
import {
  installInspectorLegacyRedirect,
  installInspectorRootStaticAssets,
  installInspectorSpaFallback,
  installInspectorSpaShellEarly,
  resolveBundledInspectorDir,
} from "./services/inspector_mount.js";
import {
  EMBED_ALLOWED_ORIGINS_ENV,
  applyFrameAncestorsToCsp,
  buildFrameAncestorsDirective,
  embedCorsHeaders,
  isEmbedReadEndpoint,
  isEmbedShellPath,
  isOriginAllowed,
  parseAllowedEmbedOrigins,
} from "./services/embed_cross_origin.js";
import { getSandboxTermsResponse } from "./services/sandbox/terms.js";
import { resolveSandboxReportTransport } from "./services/sandbox/transport.js";
import type { SandboxReportReason } from "./services/sandbox/types.js";
import type { SubstrateEvent } from "./events/types.js";
import { getDb } from "./repositories/db/connection.js";
import { getMcpAuthToken } from "./crypto/mcp_auth_token.js";
import {
  announceBearerHandoverStatus,
  matchConfiguredBearer,
  recordPreviousBearerUse,
} from "./services/bearer_slots.js";
import {
  isOauthKeyCredentialValid,
  normalizeOauthNextPath,
  OAuthKeySessionStore,
} from "./services/oauth_key_gate.js";
import type { BoundIdentity } from "./services/oauth_key_gate.js";
import {
  buildGoogleAuthorizeUrl,
  createGoogleSigninNonce,
  consumeGoogleSigninNonce,
  exchangeGoogleAuthorizationCode,
  getSharedGraphUserId,
  GoogleIdTokenError,
  isGoogleSigninEnabled,
  verifyGoogleIdToken,
} from "./services/google_oidc.js";
import {
  resolveStaticBearerUserId,
  STATIC_BEARER_SHARED_GRAPH_CONNECTION_ID,
} from "./services/static_bearer_identity.js";
import {
  AnalyzeSchemaCandidatesRequestSchema,
  AuditUndeclaredFragmentsRequestSchema,
  CorrectEntityRequestSchema,
  PatchArrayItemRequestSchema,
  CreateInterpretationRequestSchema,
  CreateRelationshipsRequestSchema,
  CreateRelationshipRequestSchema,
  DeleteEntityRequestSchema,
  DeleteRelationshipRequestSchema,
  IssuesBulkEntityIdsRequestSchema,
  IssuesAddMessageRequestSchema,
  IssuesGetStatusRequestSchema,
  IssuesSubmitRequestSchema,
  IssuesSyncRequestSchema,
  EntitiesQueryRequestSchema,
  EntitySnapshotRequestSchema,
  FieldProvenanceRequestSchema,
  GetSchemaRecommendationsRequestSchema,
  ListObservationsRequestSchema,
  ListRelationshipsRequestSchema,
  MergeEntitiesRequestSchema,
  SplitEntityRequestSchema,
  ObservationsQueryRequestSchema,
  RegisterSchemaRequestSchema,
  RelationshipSnapshotRequestSchema,
  RestoreEntityRequestSchema,
  RestoreRelationshipRequestSchema,
  RetrieveEntityByIdentifierSchema,
  RetrieveGraphNeighborhoodSchema,
  RetrieveRelatedEntitiesSchema,
  RELATIONSHIP_ENTITY_ID_FORMAT_HINT,
  RELATIONSHIP_ENTITY_ID_FORMAT_ISSUE_CODE,
  ObservationSourceSchema,
  StoreRequestSchema,
  UpdateSchemaIncrementalRequestSchema,
} from "./shared/action_schemas.js";
import { DEFAULT_OBSERVATION_SOURCE } from "./services/observation_insert.js";
import { getMimeTypeFromExtension } from "./services/file_text_extraction.js";
import { queryEntitiesWithCount } from "./shared/action_handlers/entity_handlers.js";
import {
  currentRetrieveScope,
  enforceFullRetrieveScope,
  enforceRetrieveBinding,
  enforceRetrieveForEntityIds,
  enforceRetrieveForEntityTypes,
  enforceRetrieveForEventEntity,
  filterEdgesToScope,
  filterRelationshipRowsToScope,
  narrowQueryToScope,
  narrowTraversalToScope,
  narrowingScopeForList,
  retrieveScopeIsTypeLimited,
  runWithRetrieveAuditOperation,
  filterSourceIdsToScope,
} from "./services/retrieve_capability.js";
import { retrieveAuditRunIdFromHeaders } from "./services/retrieve_scope_audit.js";
import {
  retrieveGateTargetForRequest,
  retrieveRouteAuditLabel,
} from "./shared/retrieve_scope_classification.js";
import {
  EXACT_IDENTITY_REQUEST_MESSAGE,
  exactIdentityRequested,
  readExactIdentity,
} from "./shared/action_handlers/exact_identity_read.js";
import { retrieveEntityByIdentifierWithFallback } from "./shared/action_handlers/entity_identifier_handler.js";
import {
  prepareEntitySnapshotWithEmbedding,
  upsertEntitySnapshotWithEmbedding,
} from "./services/entity_snapshot_embedding.js";
import { isNeotomaEntityId } from "./shared/neotoma_entity_id.js";
import { NON_SCHEMA_META_KEYS } from "./shared/schema_meta_keys.js";
import { readOpenApiActionsFile, readOpenApiFile } from "./shared/openapi_file.js";
import { buildSmitheryServerCard } from "./mcp_server_card.js";
import {
  listRecentRecordActivity,
  parseRecordActivityTypesQuery,
} from "./services/recent_record_activity.js";
import {
  getRecentConversationById,
  listRecentConversations,
} from "./services/recent_conversations.js";
import { listConversationTurns, getConversationTurn } from "./services/conversation_turn.js";
import { listBundles, getBundleInfo } from "./services/bundles/index.js";
import { getTimelineEventForUser, listTimelineEventsForUser } from "./services/timeline_query.js";
import { buildComplianceScorecard } from "./services/compliance/scorecard.js";
import { getAgent, listAgentRecords, listAgents } from "./services/agents_directory.js";
import { computeEntitySnapshotAtTime } from "./services/entity_snapshot_at_time.js";
import {
  asOfEcho,
  hasAsOfCutoff,
  listRelationshipsAsOf,
  retrieveRelatedEntitiesAsOf,
} from "./services/record_as_of.js";
import { isProductionEnvironment } from "./shared/environment.js";
import { isLoopbackHost, resolveBindHostFromEnv } from "./shared/bind_host.js";
import { connectionLocality } from "./services/request_locality.js";
import {
  jsonAccessLog,
  resolveAccessLogFormat,
  setRequestAuthMethod,
} from "./services/access_log.js";
import {
  installHttpReadLogWriter,
  readLogEnabled,
  matchRestReadRoute,
  recordReadLogResult,
  restReadLog,
  restReadLogPlainBody,
} from "./services/read_log.js";
// import { setupDocumentationRoutes } from "./routes/documentation.js";

type ErrorEnvelope = {
  error_code: string;
  message: string;
  details?: Record<string, unknown>;
  trace_id?: string;
  timestamp: string;
};

// Set to true during startHTTPServer() when resolveSandboxMode() returns
// "local_sandbox". Read by getAuthenticatedUserId() to substitute the
// per-install fingerprinted sandbox principal for the shared nil UUID fallback.
let _localSandboxActive = false;

// Resolved server mode (set during startHTTPServer()). Read by /me and any
// other route that needs to surface the active mode to clients. Defaults to
// null until the resolver runs at boot.
let _resolvedServerMode: NeotomaSandboxModeName | null = null;

/** Exposed for the /me route and any other surface that needs the boot-time mode verdict. */
export function getResolvedServerMode(): NeotomaSandboxModeName | null {
  return _resolvedServerMode;
}

export const app = express();
// First, so every handler and nested request scope below sees where the call came from.
app.use(connectionLocality(requestArrivedOnThisMachine));
app.use(cookieParser());
// Resolve scoped credentials before CORS preflight, static routes, or any
// other handler can answer. Public liveness ignores credentials by design.
app.use(async (req, res, next) => {
  if (req.method === "GET" && req.path === "/health") return next();
  try {
    // A classified scoped read is answered after body parsing, from the
    // scoped principal alone; every other scoped request is refused here.
    // Admitted only once the instance opts in (default off); otherwise the
    // scoped credential is refused below exactly as before.
    if (
      scopedReadsEnabled() &&
      (isScopedEntityReadRoute(req.method, req.path) || isScopedMetaReadRoute(req.method, req.path))
    ) {
      const principal = await resolveScopedReadBearer(req);
      if (principal) {
        res.locals.scopedReadPrincipal = principal;
        return next();
      }
    }
    await assertNoScopedCredentialInRequest(req);
    return next();
  } catch (error) {
    if (isReadUnavailable(error)) return sendReadUnavailable(res, req);
    if (error instanceof ScopedReadNotPermittedError) {
      return sendError(res, 403, error.code, error.message);
    }
    if (error instanceof ScopedConnectionInvalidError) {
      return sendError(res, 401, "AUTH_INVALID", "Unauthorized - invalid authentication token");
    }
    return next(error);
  }
});
app.use(privateInstanceRobotsMiddleware());
const mcpLookupReceiptObserver = createMcpLookupReceiptObserver();
if (mcpLookupReceiptObserver) app.use(mcpLookupReceiptObserver);
// Trust proxy headers (required for express-rate-limit when X-Forwarded-For is present)
app.set("trust proxy", true);
// Configure CSP to allow CDN scripts for the uploader and API connects
// SECURITY: CSP tightened per docs/reports/security_audit_2026_04_22.md S-9.
// Operators who need to broaden connectSrc (e.g. self-hosted API at a
// different origin) can set NEOTOMA_CSP_CONNECT_SRC to a comma-separated list.
const extraConnectSrc = (runtimeEnv().NEOTOMA_CSP_CONNECT_SRC || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://unpkg.com"],
        connectSrc: ["'self'", ...extraConnectSrc],
        imgSrc: ["'self'", "data:"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://unpkg.com"],
        objectSrc: ["'none'"],
        frameSrc: ["'self'"],
        // The Inspector is served over plain HTTP on loopback (127.0.0.1:3080
        // / :3180). With `upgrade-insecure-requests` set, browsers rewrite
        // subresource fetches to https://, which fails with
        // ERR_SSL_PROTOCOL_ERROR on the loopback dev server. Drop the default
        // directive — TLS in production is enforced by the reverse proxy and
        // HSTS, not by this header.
        upgradeInsecureRequests: null,
      },
    },
  })
);
// ── Official cross-origin Inspector-embed support (opt-in, secure by default) ──
//
// When NEOTOMA_EMBED_ALLOWED_ORIGINS lists one or more host origins, an
// allowlisted host may iframe `/embed/graph` directly and its browser may
// `fetch()` the two graph read endpoints cross-origin — WITHOUT running a
// same-origin reverse proxy. Two response behaviors change, ONLY for
// allowlisted traffic:
//
//   1. Embed shell paths (`/embed/*`) get `Content-Security-Policy:
//      frame-ancestors 'self' <origins>` and drop `X-Frame-Options`, so the
//      allowlisted host can frame them. Non-embed paths are untouched.
//   2. The two blessed read endpoints (`/entities/query`,
//      `/retrieve_graph_neighborhood`) get scoped CORS (exact-origin echo,
//      never `*`, no credentials) + preflight handling — and ONLY those two.
//      Write endpoints are never CORS-enabled here, so a browser on an
//      allowlisted origin can never reach `/store`,`/correct`,… cross-origin.
//
// SECURE BY DEFAULT: with no allowlist configured, this middleware is inert and
// every response is byte-identical to the locked-down `'self'`/`SAMEORIGIN`
// posture. Registered AFTER Helmet (so it can override the `X-Frame-Options`
// Helmet set and rewrite Helmet's CSP), BEFORE the global `cors()` (so it owns
// the embed preflight and its response is not pre-empted), and before the auth
// stack (so a CORS preflight OPTIONS is answered without a bearer, as browsers
// require).
const embedAllowedOrigins = parseAllowedEmbedOrigins(runtimeEnv()[EMBED_ALLOWED_ORIGINS_ENV]);
if (embedAllowedOrigins.length > 0) {
  logger.info(
    `[EmbedCORS] Cross-origin Inspector embed enabled for: ${embedAllowedOrigins.join(", ")}`
  );
}
app.use((req, res, next) => {
  if (embedAllowedOrigins.length === 0) return next();

  const requestOrigin = req.headers.origin;
  const reqPath = req.path;

  // (1) Relax framing on the embed shell so an allowlisted host can iframe it.
  // Applied on embed paths (framing is enforced by the browser against the CSP
  // `frame-ancestors` list, which is itself restricted to the configured
  // origins — so emitting it grants nothing beyond the allowlist). Rewrite the
  // existing Helmet CSP if present, else set a standalone `frame-ancestors`
  // policy, and remove `X-Frame-Options` (which has no allowlist form and would
  // otherwise still block the frame).
  if (isEmbedShellPath(reqPath)) {
    const existingCsp = res.getHeader("Content-Security-Policy");
    if (typeof existingCsp === "string") {
      res.setHeader(
        "Content-Security-Policy",
        applyFrameAncestorsToCsp(existingCsp, embedAllowedOrigins)
      );
    } else {
      const directive = buildFrameAncestorsDirective(embedAllowedOrigins);
      if (directive) res.setHeader("Content-Security-Policy", directive);
    }
    res.removeHeader("X-Frame-Options");
  }

  // (2) Scoped CORS on the two blessed read endpoints, only for an allowlisted
  // Origin. Preflight (OPTIONS) is answered here directly with 204.
  if (isEmbedReadEndpoint(reqPath) && isOriginAllowed(requestOrigin, embedAllowedOrigins)) {
    const canonical = new URL(requestOrigin as string).origin;
    for (const [name, value] of Object.entries(embedCorsHeaders(canonical))) {
      res.setHeader(name, value);
    }
    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }
  }

  return next();
});

// Configure CORS to allow frontend origin
const corsOptions = {
  origin: runtimeEnv().NEOTOMA_FRONTEND_URL || runtimeEnv().FRONTEND_URL || "http://localhost:5195",
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "X-Connection-Id",
    "mcp-session-id",
  ],
  exposedHeaders: ["Content-Type", "x-request-id"],
  optionsSuccessStatus: 200, // Some legacy browsers (IE11, various SmartTVs) choke on 204
};
app.use(cors(corsOptions));

// Capture raw body for AAuth HTTP Message Signature verification. The JSON
// parser's `verify` hook runs before the body is consumed, so we can stash a
// Buffer on `req.rawBody` without affecting downstream handlers that read
// `req.body` as parsed JSON. See src/middleware/aauth_verify.ts.
app.use(
  express.json({
    limit: "10mb",
    verify: (req, _res, buf) => {
      (req as { rawBody?: Buffer }).rawBody = Buffer.from(buf);
    },
  })
);
// Per-request access log. `NEOTOMA_ACCESS_LOG` selects `json` (one structured
// line per request, written on response finish so it sees the resolved user),
// `dev` (morgan's compact format) or `off`. The default is `json` when the
// server binds beyond loopback and `dev` for a loopback bind. See
// docs/operations/configuration.md "Access log".
const accessLogBindHost = resolveHttpBindHost();
const accessLogFormat = resolveAccessLogFormat(runtimeEnv().NEOTOMA_ACCESS_LOG, accessLogBindHost);
if (accessLogFormat === "json") {
  app.use(jsonAccessLog({ addresses: (req) => accessLogAddresses(req) }));
} else if (accessLogFormat === "dev") {
  app.use(
    morgan<express.Request, express.Response>("dev", {
      // Suppress identity-bearing URLs independently of route spelling or method.
      skip: (req) => exactIdentityRequested(req.query),
    })
  );
}
// Per-call read log (src/services/read_log.ts): one JSON line per read
// request listing the entities it returned. Shares the `NEOTOMA_ACCESS_LOG`
// setting and is off only when that setting is `off`. MCP calls served here
// write the same line from the tool dispatcher in src/server.ts. Lines reach
// standard output only after `startHTTPServer` installs the writer, so a
// process that imports this module without serving HTTP writes nothing.
if (readLogEnabled(runtimeEnv().NEOTOMA_ACCESS_LOG)) {
  app.use(restReadLog());
}
// A credential in a JSON body is available only after parsing. Check this
// before shape validation and dispatch too.
app.use(async (req, res, next) => {
  if (req.method === "GET" && req.path === "/health") return next();
  if (!req.body || typeof req.body !== "object") return next();
  const body = req.body as Record<string, unknown>;
  if (body.access_token === undefined && body.guest_access_token === undefined) return next();
  try {
    await assertNoScopedCredentialInRequest(req);
    return next();
  } catch (error) {
    if (error instanceof ScopedReadNotPermittedError) {
      return sendError(res, 403, error.code, error.message);
    }
    if (error instanceof ScopedConnectionInvalidError) {
      return sendError(res, 401, "AUTH_INVALID", "Unauthorized - invalid authentication token");
    }
    return next(error);
  }
});
// Scoped read principal (stamped above): answer from the type-scoped read
// service and never fall through to the owner handlers.
app.use(async (req, res, next) => {
  const principal = res.locals.scopedReadPrincipal as ScopedReadPrincipal | undefined;
  if (!principal) return next();
  try {
    const request = {
      method: req.method,
      path: req.path,
      query: req.query as Record<string, unknown>,
      body: req.body,
    };
    const result = isScopedMetaReadRoute(req.method, req.path)
      ? await handleScopedMetaRead(principal, request)
      : await handleScopedEntityRead(principal, request);
    if (result.contentType) {
      res.setHeader("Content-Type", result.contentType);
      return res.status(result.status).send(result.body as string);
    }
    if (result.exact) return res.status(result.status).json(result.body);
    if (result.status >= 400) {
      // HTTP data routes answer the standard envelope, wrapped as
      // `{ error: { error_code, message, timestamp } }`.
      const { error_code, message } = (
        result.body as { error: { error_code: string; message: string } }
      ).error;
      return res.status(result.status).json({ error: buildErrorEnvelope(error_code, message) });
    }
    return res.status(result.status).json(result.body);
  } catch (error) {
    logError("ScopedEntityRead", req, error);
    return res.status(403).json({
      error: buildErrorEnvelope(SCOPED_REFUSAL_CODE, "Scoped read could not be authorized"),
    });
  }
});
app.use(unknownFieldsGuard);

// Sandbox-mode response header. Stamped on every response so clients can
// detect public-sandbox deployments (sandbox.neotoma.io) without an extra
// API call. See src/services/sandbox_mode.ts.
if (isSandboxMode()) {
  app.use(sandboxHeaderMiddleware);
  logger.info(
    "[Sandbox] NEOTOMA_SANDBOX_MODE=1 — bearer bypass to SANDBOX_PUBLIC_USER_ID, destructive routes gated, weekly reset expected"
  );
}

// Inspector SPA mount at the server root `/` (content-negotiation
// unification, plan ent_1f176dbbe9a39e6bbad27f1f). Deliberately registered
// before all auth / rate-limit middleware so the SPA shell + assets are
// reachable without a bearer — the API calls the SPA makes still flow through
// the normal auth stack below.
//
//   - installInspectorRootStaticAssets: serves /assets/*, /favicon.svg from
//     dist/inspector at the server root. The SPA is built with
//     VITE_PUBLIC_BASE_PATH=/ so its asset + router base resolve here.
//   - installInspectorLegacyRedirect: 308 /inspector/* → /* so stale links
//     (MCP instructions, conversation summary URLs) keep working without a
//     second SPA mount.
//
// The SPA shell is served by the content-negotiation handler in two places:
//   - installInspectorSpaShellEarly (registered just before the auth gate):
//     browser HTML requests to SPA client routes (/sources, /entities/:id, …)
//     get the shell BEFORE the JSON data routes can intercept them.
//   - installInspectorSpaFallback (registered at the END): catches any
//     remaining unmatched HTML request. Both reuse the same handler.
installInspectorRootStaticAssets(app, runtimeEnv(), logger);
installInspectorLegacyRedirect(app, logger);

// ── Sandbox session endpoints ───────────────────────────────────────────
// Registered before general auth so the session handshake works for
// unauthenticated visitors. Routes exist only when NEOTOMA_SANDBOX_MODE=1.
if (isSandboxMode()) {
  const sessionRateLimit = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `ip:${ipKeyGenerator(req.ip || "")}`,
    validate: { trustProxy: false } as never,
  });

  // Create an ephemeral session AND seed its pack fixtures. Seeding runs the
  // seed entrypoint against this server over HTTP authenticated as the new
  // session's bearer, so the chosen pack's entities land in the visitor's
  // workspace. Seeding failures are non-fatal (the session is still usable,
  // just empty) — they are logged so a broken pack is visible in ops logs, and
  // surfaced to the caller via `seed_status` so the picker can distinguish a
  // legitimately empty pack from a seeding failure (explicit-over-implicit).
  type SeedStatus = "seeded" | "skipped" | "failed";
  const createAndSeedSession = async (
    packId: string
  ): Promise<{ session: SandboxSession; seedStatus: SeedStatus }> => {
    const session = await createSandboxSession(packId);
    const pack = getSandboxPack(session.packId);
    // Packs with seedPolicy "none" (e.g. the empty pack) legitimately seed
    // nothing — that is "skipped", not a failure.
    if (!pack || pack.seedPolicy === "none" || !pack.manifestPath) {
      return { session, seedStatus: "skipped" };
    }
    try {
      const baseUrl =
        runtimeEnv().NEOTOMA_SANDBOX_BASE_URL?.trim() ||
        `http://127.0.0.1:${runtimeEnv().HTTP_PORT?.trim() || "3180"}`;
      const seeded = await seedForSession({
        packId: session.packId,
        baseUrl,
        bearer: session.bearerToken,
        logger: (msg) => logger.info(`[Sandbox][seed] ${msg}`),
      });
      return { session, seedStatus: seeded ? "seeded" : "failed" };
    } catch (err) {
      logger.error(
        `[Sandbox] seeding failed for session ${session.userId} (pack ${session.packId}): ${(err as Error).message}`
      );
      return { session, seedStatus: "failed" };
    }
  };

  app.post("/sandbox/session/new", sessionRateLimit, async (req, res) => {
    try {
      const packId = typeof req.body?.pack_id === "string" ? req.body.pack_id : "generic";
      const { session, seedStatus } = await createAndSeedSession(packId);
      res.cookie(SESSION_COOKIE_NAME, session.bearerToken, {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        expires: new Date(session.expiresAt),
      });
      res.json({
        one_time_code: session.oneTimeCode,
        expires_at: session.expiresAt,
        pack_id: session.packId,
        seed_status: seedStatus,
      });
    } catch (err) {
      logger.error(`[Sandbox] session/new failed: ${(err as Error).message}`);
      res
        .status(500)
        .json({ error_code: "SESSION_CREATE_FAILED", message: (err as Error).message });
    }
  });

  app.post("/sandbox/session/redeem", async (req, res) => {
    try {
      const code = typeof req.body?.code === "string" ? req.body.code : "";
      if (!code) {
        res.status(400).json({ error_code: "MISSING_CODE", message: "code is required" });
        return;
      }
      const result = await redeemOneTimeCode(code);
      if (!result) {
        res
          .status(404)
          .json({ error_code: "INVALID_CODE", message: "Code expired or already redeemed" });
        return;
      }
      res.cookie(SESSION_COOKIE_NAME, result.bearerToken, {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        expires: new Date(result.expiresAt),
      });
      res.json({
        bearer_token: result.bearerToken,
        user_id: result.userId,
        expires_at: result.expiresAt,
        pack_id: result.packId,
      });
    } catch (err) {
      logger.error(`[Sandbox] session/redeem failed: ${(err as Error).message}`);
      res
        .status(500)
        .json({ error_code: "SESSION_REDEEM_FAILED", message: (err as Error).message });
    }
  });

  app.get("/sandbox/session", async (req, res) => {
    const session = await resolveSessionFromRequest(req);
    if (!session) {
      res.status(401).json({ error_code: "NO_SESSION", message: "No active sandbox session" });
      return;
    }
    res.json({
      user_id: session.userId,
      pack_id: session.packId,
      created_at: session.createdAt,
      expires_at: session.expiresAt,
    });
  });

  app.post("/sandbox/session/reset", async (req, res) => {
    const session = await resolveSessionFromRequest(req);
    if (!session) {
      res.status(401).json({ error_code: "NO_SESSION", message: "No active sandbox session" });
      return;
    }
    const packId = typeof req.body?.pack_id === "string" ? req.body.pack_id : undefined;
    await purgeSessionUserData(session.userId);
    const { session: newSession, seedStatus } = await createAndSeedSession(
      packId ?? session.packId
    );
    res.cookie(SESSION_COOKIE_NAME, newSession.bearerToken, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      expires: new Date(newSession.expiresAt),
    });
    res.json({
      user_id: newSession.userId,
      pack_id: newSession.packId,
      expires_at: newSession.expiresAt,
      seed_status: seedStatus,
    });
  });

  app.delete("/sandbox/session", async (req, res) => {
    const session = await resolveSessionFromRequest(req);
    if (!session) {
      res.status(401).json({ error_code: "NO_SESSION", message: "No active sandbox session" });
      return;
    }
    await revokeSession(session.userId);
    await purgeSessionUserData(session.userId);
    res.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
    res.json({ ok: true });
  });

  setInterval(
    () => {
      sweepExpiredSessions()
        .then((purged) => {
          if (purged > 0) {
            logger.info(`[Sandbox] Swept ${purged} expired session(s)`);
          }
        })
        .catch((err) => {
          logger.error(`[Sandbox] session sweep failed: ${(err as Error).message}`);
        });
    },
    15 * 60 * 1000
  );

  logger.info("[Sandbox] Session endpoints registered");
}

// Rate limiters for OAuth endpoints
// validate.trustProxy: false — we use trust proxy behind one proxy; skip strict IP check
const rateLimitOptions = {
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false } as const,
};

// SECURITY: timing-safe equality for short operator-controlled tokens.
// Plain `===` leaks token length and prefix matches via response time.
// See docs/reports/security_audit_2026_04_22.md S-13.
function safeCompareTokens(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

// SECURITY: internal-seeding bypass for the sandbox write rate limit.
//
// Per-session pack seeding (createAndSeedSession -> seedForSession) spawns a
// child process that POSTs many /store + /create_relationships writes back to
// this server over loopback. Those writes share one IP (the server's own), so
// the per-IP sandbox write limit throttles seeding — worst under concurrent
// visitors. We mint a random token at boot, export it into the environment the
// seed child inherits, and let requests carrying it skip the write rate limit.
//
// This does NOT open a bypass for visitors: the token is random per boot and
// only ever reaches the spawned seed child (never the public surface), and the
// header is compared in constant time. Destructive-route gating is unaffected
// (seeding never calls destructive routes), and per-user write limits remain.
const SANDBOX_SEED_TOKEN_HEADER = "x-neotoma-seed-token";
const SANDBOX_SEED_TOKEN = runtimeEnv().NEOTOMA_SANDBOX_SEED_TOKEN?.trim() || randomUUID();
runtimeEnv().NEOTOMA_SANDBOX_SEED_TOKEN = SANDBOX_SEED_TOKEN;
function isInternalSeedRequest(req: express.Request): boolean {
  const token = req.header(SANDBOX_SEED_TOKEN_HEADER);
  return (
    typeof token === "string" && token.length > 0 && safeCompareTokens(token, SANDBOX_SEED_TOKEN)
  );
}

// SECURITY: write-path rate limiting (docs/reports/
// security_audit_2026_04_22.md S-8). Keyed by authenticated user when
// available so a single abusive client does not starve others. Operators
// can tune with NEOTOMA_WRITE_RATE_LIMIT_PER_MIN.
const WRITE_RATE_LIMIT_PER_MIN = Math.max(
  1,
  Number.parseInt(runtimeEnv().NEOTOMA_WRITE_RATE_LIMIT_PER_MIN || "", 10) || 120
);
/** Build the shared write limiter; exported so its limiting effect is testable without a listener. */
export function createWriteRateLimit(max: number = WRITE_RATE_LIMIT_PER_MIN) {
  return rateLimit({
    windowMs: 60 * 1000,
    max,
    keyGenerator: (req) => {
      const userId =
        ((req as express.Request & { authenticatedUserId?: string }).authenticatedUserId as
          | string
          | undefined) || "";
      if (userId) return `u:${userId}`;
      // Use the library-provided IPv6-safe key helper; keying directly on
      // req.ip lets IPv6 callers rotate the low-64 bits to bypass limits.
      return `ip:${ipKeyGenerator(req.ip || "")}`;
    },
    skip: isInternalSeedRequest,
    message: "Write rate limit exceeded, please slow down",
    ...rateLimitOptions,
  });
}

const writeRateLimit = createWriteRateLimit();

// SECURITY: guest-capable write routes (issue submission / thread append,
// subscribe / unsubscribe) should not share the broader `/store` bucket.
// Key by cryptographic guest identity first, then scoped guest token, then IP.
const GUEST_WRITE_RATE_LIMIT_PER_MIN = Math.max(
  1,
  Number.parseInt(runtimeEnv().NEOTOMA_GUEST_WRITE_RATE_LIMIT_PER_MIN || "", 10) || 30
);

// SECURITY: sandbox write paths share a single user_id, so keying only by
// user starves legitimate callers when one IP abuses the endpoint. Sandbox
// rate limiter keys by IP so each visitor gets their own bucket, and uses a
// tighter per-minute cap tuned for the `sandbox.neotoma.io` demo.
const SANDBOX_WRITE_RATE_LIMIT_PER_MIN = Math.max(
  1,
  Number.parseInt(runtimeEnv().NEOTOMA_SANDBOX_WRITE_RATE_LIMIT_PER_MIN || "", 10) || 30
);
const sandboxWriteRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: SANDBOX_WRITE_RATE_LIMIT_PER_MIN,
  keyGenerator: (req) => `ip:${ipKeyGenerator(req.ip || "")}`,
  skip: isInternalSeedRequest,
  message: "Sandbox write rate limit exceeded. Install Neotoma locally for unlimited use.",
  ...rateLimitOptions,
});

/**
 * Sandbox-only middleware. Applies the tighter sandbox write rate limit +
 * destructive-op gate before every write-adjacent handler runs. Skipped on
 * non-sandbox deployments so local/dev Fly behaviour is unchanged.
 */
function sandboxWriteGate(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): void {
  if (!isSandboxMode()) return next();
  sandboxDestructiveGuard(req, res, (destructiveErr?: unknown) => {
    if (destructiveErr) return next(destructiveErr);
    if (res.headersSent) return;
    // Only POST/PUT/PATCH/DELETE hit the write bucket.
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
      return sandboxWriteRateLimit(req, res, next);
    }
    next();
  });
}
const oauthInitiateLimit = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 5,
  message: "Too many OAuth initiation requests, please try again later",
  ...rateLimitOptions,
});

const oauthCallbackLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: "Too many OAuth callback requests, please try again later",
  ...rateLimitOptions,
});

const oauthTokenLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  message: "Too many token requests, please try again later",
  ...rateLimitOptions,
});

const oauthRegisterLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: "Too many registration requests, please try again later",
  ...rateLimitOptions,
});

// Favicon (no-auth) to avoid 401 noise when not present on disk
app.get("/favicon.ico", (_req, res) => res.status(204).end());

// ============================================================================
// Root landing page + robots.txt (no-auth, content-negotiated)
// ============================================================================
// HTML for browsers (identity, harness connect snippets, Learn index, plus a
// prominent "Open Inspector" CTA pointing at /inspector when the bundled SPA
// is available). JSON/markdown for agents/curl (same content, structured).
//
// NOTE: The Inspector itself lives at `/inspector` because the API route
// namespace (`/entities`, `/relationships`, `/schemas`, etc.) overlaps with
// Inspector client routes. A future feature unit migrates the API to `/api/*`
// and the Inspector to `/`. See plan ent_c1d65039242aa2a920d805c7.
//
// See src/services/root_landing/index.ts for the agent-facing payload.
{
  const bundled = resolveBundledInspectorDir();
  if (bundled) {
    logger.info(
      `[Inspector] Bundled SPA detected at ${bundled}; landing page surfaces "Open Inspector" CTA.`
    );
  }
}
app.get("/", (req, res, next) => {
  try {
    const ctx = buildLandingContext(req);
    res.setHeader("Cache-Control", "public, max-age=60");
    // For HTML requests the Inspector SPA is the primary UI in EVERY mode,
    // hosted_sandbox included: fall through to the SPA fallback handler
    // (installInspectorSpaFallback) so the Inspector's HomePage loads at root.
    // In sandbox the HomePage renders the pack picker (SandboxPackPicker) that
    // previously lived on this server-rendered landing page. Agents/curl still
    // get the structured JSON/Markdown payload below.
    if (acceptWantsHtml(req.headers.accept)) {
      return next();
    }
    // JSON and Markdown consumers (agents, curl) always get the structured
    // server-rendered payload regardless of mode.
    if (acceptWantsMarkdown(req.headers.accept)) {
      res.type("text/markdown; charset=utf-8");
      return res.send(buildRootLandingMarkdown(ctx));
    }
    return res.type("application/json").json(buildRootLandingJson(ctx));
  } catch (err) {
    logger.error("[RootLanding] Failed to render landing page", { err });
    return res
      .status(500)
      .type("application/json")
      .json({
        error: "root_landing_error",
        error_description: (err as Error).message,
      });
  }
});

app.get("/robots.txt", (req, res) => {
  try {
    const ctx = buildLandingContext(req);
    res.setHeader("Cache-Control", "public, max-age=300");
    return res.type("text/plain").send(buildRobotsTxt(ctx.publicDocsUrl));
  } catch (err) {
    logger.error("[RootLanding] Failed to render robots.txt", { err });
    return res.status(500).type("text/plain").send("# error rendering robots.txt\n");
  }
});

// ============================================================================
// /docs — server-rendered markdown documentation index (no-auth, read-only)
// ============================================================================
// Reads markdown from the repo `docs/` directory at request time, applies
// frontmatter inference + visibility filtering, and renders categorized HTML.
// See src/services/docs/index.ts for the canonical implementation.
mountDocsRoutes(app);

// Smithery / MCP registry static metadata when automatic scan cannot finish (same host as /mcp)
app.get("/.well-known/mcp/server-card.json", (_req, res) => {
  const override = runtimeEnv().NEOTOMA_MCP_SERVER_CARD_JSON?.trim();
  if (override) {
    try {
      const parsed = JSON.parse(override) as Record<string, unknown>;
      res.type("application/json");
      return res.json(parsed);
    } catch {
      return res.status(500).type("application/json").json({
        error: "invalid_server_card_json",
        error_description: "NEOTOMA_MCP_SERVER_CARD_JSON is not valid JSON",
      });
    }
  }
  res.type("application/json");
  res.json(buildSmitheryServerCard());
});

// ============================================================================
// OAuth discovery (RFC 8414 / MCP Authorization) for Cursor and other clients
// ============================================================================

app.get("/.well-known/oauth-authorization-server", (req, res) => {
  const forwardedProto = req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const forwardedHost = req.header("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || req.header("host");
  const proto = forwardedProto || req.protocol || "http";
  const base = host ? `${proto}://${host}` : config.apiBase;
  logger.info("[MCP OAuth] Discovery request received", {
    host: req.header("host") ?? null,
    resolved_base: base,
    user_agent: req.header("user-agent") ?? null,
  });
  res.setHeader("Content-Type", "application/json");
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/mcp/oauth/authorize`,
    token_endpoint: `${base}/mcp/oauth/token`,
    registration_endpoint: `${base}/mcp/oauth/register`,
    scopes_supported: ["openid", "email"],
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
  });
});

// Both the bare path and the resource-suffixed form are served (#2049).
// RFC 9728 §3.1 locates a resource's metadata by appending the resource's own
// path, so a client whose resource is `/mcp` probes
// `/.well-known/oauth-protected-resource/mcp`. Express does not match that
// against the bare route, so it previously fell through to the catch-all auth
// guard and 401'd — the same bootstrap failure as the deadlock described below,
// reached by a different path. Registering both makes either probe order work.
app.get(
  ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"],
  async (req, res) => {
    const forwardedProto = req.header("x-forwarded-proto")?.split(",")[0]?.trim();
    const forwardedHost = req.header("x-forwarded-host")?.split(",")[0]?.trim();
    const host = forwardedHost || req.header("host");
    const proto = forwardedProto || req.protocol || "http";
    const base = host ? `${proto}://${host}` : config.apiBase;
    logger.info("[MCP OAuth] Protected resource metadata request received", {
      host: req.header("host") ?? null,
      resolved_base: base,
      has_authorization: Boolean(
        (req.headers["authorization"] || req.headers["Authorization"]) as string | undefined
      ),
      has_connection_id: Boolean(req.headers["x-connection-id"] || req.headers["X-Connection-Id"]),
    });
    // Validate X-Connection-Id here so Cursor gets consistent invalid_token signal (helps trigger Connect prompt)
    //
    // This document is NOT gated on authentication (#2049). RFC 9728 §3 makes
    // protected-resource metadata the unauthenticated bootstrap entry point: its
    // entire job is to tell a caller with no credentials where to obtain them. An
    // earlier revision returned 401 here when neither Authorization nor
    // X-Connection-Id was present, with a `WWW-Authenticate` naming THIS URL as
    // the place to look — a self-referential deadlock. A client 401'd at /mcp
    // follows the header here, is 401'd again pointing back here, and the login
    // flow never starts, so no credential can resolve it. The sibling
    // /.well-known/oauth-authorization-server was always public (RFC 8414 requires
    // the same); that asymmetry was the bug, not the design.
    const authHeader = (req.headers["authorization"] || req.headers["Authorization"]) as
      | string
      | undefined;
    const connectionIdHeader = req.headers["x-connection-id"] || req.headers["X-Connection-Id"];

    // If X-Connection-Id is sent, validate it. Invalid/expired connection → 401 with error=invalid_token
    // so Cursor may clear stored credentials and show Connect button.
    if (connectionIdHeader && !authHeader?.startsWith("Bearer ")) {
      try {
        const { getAccessTokenForConnection } = await import("./services/mcp_oauth.js");
        await getAccessTokenForConnection(connectionIdHeader as string);
      } catch {
        const wwwAuth = `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", error="invalid_token", error_description="Connection invalid or expired. Remove X-Connection-Id from mcp.json and click Connect to re-authenticate."`;
        res.setHeader("WWW-Authenticate", wwwAuth);
        return res.status(401).json({
          error: "invalid_token",
          error_description:
            "Connection invalid or expired. Remove X-Connection-Id from mcp.json and click Connect to re-authenticate.",
        });
      }
    }

    res.setHeader("Content-Type", "application/json");
    res.json({
      // RFC 9728 §3: `resource` is the identifier the client binds its token
      // request to. Without it a client that validates the metadata document
      // cannot confirm the document describes the resource it is trying to
      // reach, and has to guess.
      resource: `${base}/mcp`,
      authorization_servers: [base],
    });
  }
);

// OIDC discovery is not offered — return an explicit 404 rather than letting this
// path fall through to the catch-all auth guard, which answers 401 (#2049).
//
// A 401 on a route that does not exist tells an OIDC-first client "this endpoint
// is real, you are just unauthenticated", sending it into the same dead end the
// protected-resource deadlock created: it retries against a document that will
// never serve it. A 404 says "not offered here", which correctly makes the client
// fall back to RFC 8414 /.well-known/oauth-authorization-server.
//
// Deliberately NOT a synthetic 200 alias of the OAuth authorization-server
// metadata: that would advertise a second, parallel discovery contract Neotoma
// does not actually implement. Revisit only if a real OIDC stack is scoped.
app.get("/.well-known/openid-configuration", (_req, res) => {
  res.status(404).json({
    error: "not_found",
    error_description:
      "This server does not offer OpenID Connect discovery. Use " +
      "/.well-known/oauth-authorization-server (RFC 8414) instead.",
  });
});

// AAuth resource server metadata. Exposed publicly so AAuth client libraries
// can auto-configure issuer / supported algs / signature window without an
// out-of-band conversation. Neotoma is verifier-only: it never hosts agent
// JWKs, so jwks_uri is null and agents convey their public keys per-request
// via the Signature-Key header (with thumbprint binding via the jkt claim).
// See docs/proposals/agent-trust-framework.md and src/middleware/aauth_verify.ts.
app.get("/.well-known/aauth-resource.json", (_req, res) => {
  const authorityHost = canonicalAauthAuthority();
  const issuer = authorityHost.startsWith("http") ? authorityHost : `https://${authorityHost}`;
  res.setHeader("Content-Type", "application/json");
  res.json({
    issuer,
    client_name: "Neotoma",
    signature_window: 60,
    supported_algs: ["ES256", "EdDSA"],
    supported_typ: ["aa-agent+jwt"],
    jwks_uri: null,
    jwks_uri_reason:
      "Neotoma is verifier-only; agent JWKs are conveyed per-request via the Signature-Key header (with thumbprint binding via the jkt claim).",
  });
});

// Server info endpoint (no-auth) - exposes server port for MCP configuration
// When NEOTOMA_MCP_PROXY_URL or MCP_PROXY_URL is set (e.g. ngrok tunnel), mcpUrl uses it so "Add to Cursor" uses the proxy.
// Extended to include version, git_sha, and endpoints map so the Inspector
// Settings page can surface "This instance" and "Endpoints" info without
// requiring auth.
export function createServerInfoHandler(
  resolvedMode: () => NeotomaSandboxModeName | null
): express.RequestHandler {
  return (req, res) => {
    const httpPortEnv = runtimeEnv().NEOTOMA_HTTP_PORT || runtimeEnv().HTTP_PORT;
    const httpPort = httpPortEnv ? parseInt(httpPortEnv, 10) : config.httpPort || 3080;
    const mcpBase =
      runtimeEnv().NEOTOMA_MCP_PROXY_URL || runtimeEnv().MCP_PROXY_URL || config.apiBase;
    const base = mcpBase.replace(/\/$/, "");
    const mcpUrl = base.endsWith("/mcp") ? base : `${base}/mcp`;
    const mode = resolveLandingMode(req);
    const serverMode = resolvedMode();
    res.json({
      httpPort,
      apiBase: config.apiBase,
      mcpUrl,
      neotoma_env: readNeotomaConfigEnvironment(),
      ...(serverMode ? { server_mode: serverMode } : {}),
      version: readPackageVersion(),
      git_sha: readGitSha(),
      endpoints: buildEndpointsMap(mode),
    });
  };
}
app.get("/server-info", createServerInfoHandler(getResolvedServerMode));

/**
 * Response header on GET /mcp-interaction-instructions naming the composition
 * served: `user` when the caller authenticated and the text is the one a
 * session initialize returns for that user (standing rules first). Absent on
 * the global text, so an unauthenticated response is unchanged.
 */
export const INSTRUCTIONS_COMPOSITION_HEADER = "X-Neotoma-Instructions-Composition";

/**
 * Resolve the caller of a public route that serves more to an authenticated
 * caller. Only a request carrying a Bearer header is attempted, and it goes
 * through {@link restAuthMiddleware} itself, so a token is accepted here
 * exactly when it is accepted on a protected route. Any request the
 * middleware would refuse (or that resolves to no user principal) returns
 * null and is served as unauthenticated; nothing is written to `res`.
 */
async function resolveOptionalBearerUserId(req: express.Request): Promise<string | null> {
  const headerAuth = (req.headers.authorization || req.headers.Authorization || "") as string;
  if (!headerAuth.startsWith("Bearer ")) return null;
  // Absorbs whatever the middleware would send on refusal; the route then
  // answers as it does for an unauthenticated caller.
  const discard: express.Response = new Proxy({} as express.Response, {
    // `then` stays undefined: the middleware returns `sendError(res, ...)`,
    // and a callable `then` would make that awaited value a never-settling
    // thenable.
    get: (_target, prop) => {
      if (prop === "then") return undefined;
      if (prop === "headersSent") return false;
      return () => discard;
    },
  });
  let accepted = false;
  try {
    await restAuthMiddleware(req, discard, () => {
      accepted = true;
    });
    if (!accepted) return null;
    return await getAuthenticatedUserId(req);
  } catch {
    return null;
  }
}

app.get("/mcp-interaction-instructions", async (req, res) => {
  // Uses the shared extractor rather than an inlined fence regex, and appends
  // the instance policy through the shared composer (#1974), so this surface
  // cannot drift from the MCP handshake and the CLI.
  const {
    readMcpInstructionsMarkdown,
    extractFirstFencedCodeBlock,
    resolveNeotomaPackageRoot,
    composeInstructions,
  } = await import("./mcp_instruction_doc.js");

  let text: string | null = null;
  for (const root of [config.projectRoot, resolveNeotomaPackageRoot()]) {
    const raw = readMcpInstructionsMarkdown(root);
    if (!raw) continue;
    text = extractFirstFencedCodeBlock(raw);
    if (text) break;
  }

  if (!text) {
    res.status(404).json({ error: "instructions_not_found" });
    return;
  }

  // An authenticated caller gets the text a session initialize returns for
  // it, built by the same server composition, so the two cannot drift.
  // The body depends on the Authorization header, so every response varies
  // on it; the per-user text is private to that caller (matching the
  // discover result's cacheScope "private") and must not sit in a shared cache.
  res.setHeader("Vary", "Authorization");
  const userId = await resolveOptionalBearerUserId(req);
  if (userId) {
    const composed = await new NeotomaServer().buildInstructionsForUser(userId);
    res.setHeader(INSTRUCTIONS_COMPOSITION_HEADER, "user");
    res.setHeader("Cache-Control", "private");
    res.type("text/plain").send(composed);
    return;
  }

  let policySection = "";
  try {
    const { getInstancePolicy, renderInstancePolicyInstructions } =
      await import("./services/instance_policy.js");
    policySection = renderInstancePolicyInstructions(await getInstancePolicy());
  } catch {
    // An unreadable policy degrades to the global instructions rather than
    // failing the request.
  }

  // A caller whose credentials did not resolve gets the global text led by the
  // fixed notice that standing rules are served after authentication, so the
  // absence of rules is never read as "none" (same line server/discover carries).
  const { STANDING_RULES_AFTER_AUTHENTICATION_NOTICE } =
    await import("./services/standing_rules.js");
  res.type("text/plain").send(
    composeInstructions({
      base: text,
      policySection,
      standingRulesSection: STANDING_RULES_AFTER_AUTHENTICATION_NOTICE,
    })
  );
});

// ============================================================================
// MCP StreamableHTTP Endpoint (OAuth-enabled MCP transport)
// ============================================================================

// Store MCP transports by session ID
const mcpTransports = new Map<string, StreamableHTTPServerTransport>();
// Store server instances by session ID to preserve authentication state
const mcpServerInstances = new Map<string, NeotomaServer>();

// ----------------------------------------------------------------------------
// MCP SSE keepalive (issue #1483)
//
// The MCP StreamableHTTP transport (SDK >= 1.29) holds a long-lived GET SSE
// stream open for server-initiated messages, but the SDK emits no heartbeat
// frames on that stream and Node's `keepAliveTimeout` only governs socket
// reuse, not application-level idle. A reverse proxy (Cloudflare Tunnel,
// nginx, ngrok) or the client's own idle timeout then silently closes the
// idle stream mid-session; `/health` stays green because the process is alive,
// only the stream is gone. The client loses the tool registry and the only
// recovery is a manual disconnect/reconnect.
//
// Fix: for the standalone GET SSE stream we (1) inject `X-Accel-Buffering: no`
// onto the SDK's `text/event-stream` response so buffering proxies flush each
// frame immediately, (2) enable TCP keepalive on the socket, and (3) write a
// periodic SSE comment frame (`: hb\n\n`) so intermediaries and clients see
// regular traffic and never treat the stream as idle. SSE comment lines are
// ignored by the client per the spec and interleave safely between the SDK's
// own events because Node serializes writes on the response stream.
//
// The heartbeat interval is env-configurable; a value of 0 (or any value <= 0)
// disables the heartbeat for parity with the prior behavior.
//
// Note on the SDK's `retryInterval` option: it is intentionally NOT used here.
// In SDK 1.29 `retryInterval` only emits an SSE `retry:` field inside the
// *priming event*, which the transport writes solely on the POST->SSE path and
// solely when an `eventStore` is configured (resumability opt-in). We do not
// configure an event store, and the stream that drops is the standalone GET
// SSE stream, which never emits a priming event. Setting `retryInterval` would
// therefore be an inert knob with no runtime effect, so it is omitted. Instead
// we write the SSE `retry:` field ourselves as the first frame on the GET SSE
// stream (issue #1503); see MCP_SSE_RETRY_MS / parseMcpSseRetryMs below.

/** Default MCP SSE heartbeat interval in ms when the env var is unset/invalid. */
export const MCP_SSE_KEEPALIVE_DEFAULT_MS = 25_000;

/**
 * Parse the `NEOTOMA_MCP_SSE_KEEPALIVE_MS` env value into a heartbeat interval.
 *
 * Only an unset / empty / non-numeric value falls back to the default. A
 * literal `0` (or any negative number) is a VALID, intentional "disable the
 * heartbeat" sentinel and MUST flow through unchanged to the `keepaliveMs <= 0`
 * guard in `attachMcpSseKeepalive` — using `parseInt(...) || DEFAULT` would
 * silently coerce `0`/negatives back to the default and break the documented
 * disable knob (issue #1483 review BLOCKING finding).
 */
export function parseMcpSseKeepaliveMs(raw: string | undefined): number {
  if (raw === undefined) return MCP_SSE_KEEPALIVE_DEFAULT_MS;
  const trimmed = raw.trim();
  if (trimmed === "") return MCP_SSE_KEEPALIVE_DEFAULT_MS;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) ? parsed : MCP_SSE_KEEPALIVE_DEFAULT_MS;
}

const MCP_SSE_KEEPALIVE_MS = parseMcpSseKeepaliveMs(runtimeEnv().NEOTOMA_MCP_SSE_KEEPALIVE_MS);

// ----------------------------------------------------------------------------
// MCP SSE reconnect hint (issue #1503)
//
// The SSE spec defines a `retry:` field that tells the client how many
// milliseconds to wait before reconnecting after the stream drops. Without it,
// a client that sees an unexpected close (proxy idle reap, NAT timeout) has no
// server-provided guidance and may not reconnect promptly — the exact silent
// failure mode in #1503 where Claude.ai loses the Neotoma tool registry until a
// manual disconnect/reconnect. We write the `retry:` field as the very first
// frame on the standalone GET SSE stream (right after the SDK flushes headers),
// so the client records it on open and honors it on the *next* disconnect.
//
// This is independent of the keepalive heartbeat (#1483): the retry hint is
// emitted even when the heartbeat is disabled, because reconnect guidance is
// useful regardless of whether we are also sending warm-keeping pings.

/** Default MCP SSE `retry:` reconnect hint in ms when the env var is unset/invalid. */
export const MCP_SSE_RETRY_DEFAULT_MS = 3_000;

/**
 * Parse the `NEOTOMA_MCP_SSE_RETRY_MS` env value into a reconnect-hint interval.
 *
 * Mirrors {@link parseMcpSseKeepaliveMs}: only an unset / empty / non-numeric
 * value falls back to the default. A literal `0` (or any negative number) is a
 * VALID "do not emit a retry frame" sentinel and MUST flow through unchanged to
 * the `retryMs <= 0` guard in `attachMcpSseKeepalive`.
 */
export function parseMcpSseRetryMs(raw: string | undefined): number {
  if (raw === undefined) return MCP_SSE_RETRY_DEFAULT_MS;
  const trimmed = raw.trim();
  if (trimmed === "") return MCP_SSE_RETRY_DEFAULT_MS;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) ? parsed : MCP_SSE_RETRY_DEFAULT_MS;
}

const MCP_SSE_RETRY_MS = parseMcpSseRetryMs(runtimeEnv().NEOTOMA_MCP_SSE_RETRY_MS);

/**
 * Attach SSE keepalive behavior to a `/mcp` GET request before the transport
 * takes over the response. Safe to call on every GET `/mcp`; it is a no-op
 * once the response finishes and tears itself down when the stream closes.
 *
 * Exported for unit testing of the heartbeat lifecycle. See issue #1483.
 */
export function attachMcpSseKeepalive(
  req: express.Request,
  res: express.Response,
  options?: { keepaliveMs?: number; retryMs?: number; logger?: { warn: (msg: string) => void } }
): void {
  const keepaliveMs = options?.keepaliveMs ?? MCP_SSE_KEEPALIVE_MS;
  const retryMs = options?.retryMs ?? MCP_SSE_RETRY_MS;
  const log = options?.logger ?? logger;

  // Inject X-Accel-Buffering only when the SDK actually opens an SSE stream.
  // The @hono/node-server adapter calls res.writeHead() with a fresh header
  // record built from the SDK's Web Response, so headers set earlier via
  // res.setHeader() would be discarded; patching writeHead is the only place
  // that survives. We add the header solely for text/event-stream responses
  // so plain JSON-RPC POST replies are unaffected.
  const originalWriteHead = res.writeHead as typeof res.writeHead;
  let writeHeadPatched = true;
  let retryFrameWritten = false;
  (res as express.Response).writeHead = function patchedWriteHead(
    this: express.Response,
    ...args: Parameters<typeof res.writeHead>
  ): express.Response {
    let isSseStream = false;
    try {
      const contentType = String(res.getHeader("content-type") || "").toLowerCase();
      isSseStream = contentType.includes("text/event-stream");
      if (writeHeadPatched && isSseStream && !res.getHeader("x-accel-buffering")) {
        res.setHeader("X-Accel-Buffering", "no");
      }
    } catch {
      // Header inspection is best-effort; never block the response.
    }
    const result = originalWriteHead.apply(this, args) as express.Response;
    // Once headers are flushed for an SSE stream, write the SSE `retry:` field
    // as the first frame so the client records the reconnect delay on open and
    // honors it on the next unexpected close (#1503). SSE comment/field frames
    // interleave safely before the SDK's own events. Carries no PII.
    if (writeHeadPatched && isSseStream && !retryFrameWritten && retryMs > 0) {
      retryFrameWritten = true;
      try {
        res.write(`retry: ${retryMs}\n\n`);
      } catch {
        // Non-fatal: the heartbeat below remains the primary keepalive.
      }
    }
    return result;
  } as typeof res.writeHead;

  // Enable OS-level TCP keepalive so the kernel probes the peer and the
  // connection is not reaped by an idle NAT/proxy before our heartbeat fires.
  // Bound the probe delay independently of the app-level heartbeat: even when
  // the heartbeat is disabled (keepaliveMs <= 0) we still want a sane,
  // proxy-survivable TCP probe interval, so clamp into [15s, 60s].
  const TCP_KEEPALIVE_MIN_MS = 15_000;
  const TCP_KEEPALIVE_MAX_MS = 60_000;
  const tcpKeepaliveDelay =
    keepaliveMs > 0
      ? Math.min(Math.max(keepaliveMs, TCP_KEEPALIVE_MIN_MS), TCP_KEEPALIVE_MAX_MS)
      : TCP_KEEPALIVE_MIN_MS;
  const socket = res.socket ?? req.socket;
  if (socket && typeof socket.setKeepAlive === "function") {
    try {
      socket.setKeepAlive(true, tcpKeepaliveDelay);
    } catch {
      // Non-fatal: heartbeat frames below are the primary mechanism.
    }
  }

  if (keepaliveMs <= 0) {
    return;
  }

  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
  };

  // Runtime guard for the X-Accel-Buffering injection. The writeHead patch
  // assumes the @hono/node-server adapter calls our patched res.writeHead; a
  // future adapter that snapshots the original method reference before we patch
  // would silently no-op the header, re-enabling proxy buffering. FakeRes in
  // the unit test cannot reproduce that adapter behavior, so warn once at
  // runtime if the SSE stream has ticked several times without the header
  // landing — operators learn the proxy-flush path regressed.
  const ACCEL_BUFFERING_WARN_AFTER_TICKS = 5;
  let ticksOnStream = 0;
  let accelBufferingWarned = false;

  heartbeat = setInterval(() => {
    // Only write once the SSE stream is established (headers sent) and still
    // writable. For non-SSE responses (plain POST replies) headersSent flips
    // after a synchronous write and writableEnded becomes true, so this stops
    // on its own without ever emitting a stray frame into a JSON body.
    if (res.writableEnded || res.destroyed) {
      stop();
      return;
    }
    if (!res.headersSent) {
      return;
    }
    const contentType = String(res.getHeader("content-type") || "").toLowerCase();
    if (!contentType.includes("text/event-stream")) {
      // Not an SSE stream (e.g. a buffered JSON-RPC reply); nothing to keep
      // alive. Stop so we never corrupt a non-SSE body.
      stop();
      return;
    }
    ticksOnStream += 1;
    if (
      !accelBufferingWarned &&
      ticksOnStream >= ACCEL_BUFFERING_WARN_AFTER_TICKS &&
      !res.getHeader("x-accel-buffering")
    ) {
      accelBufferingWarned = true;
      log.warn(
        "[MCP HTTP] SSE stream is alive but X-Accel-Buffering header is absent after " +
          `${ticksOnStream} heartbeats; a buffering proxy may delay frames. The ` +
          "res.writeHead patch may not be reaching the SDK adapter (possible @hono/node-server upgrade)."
      );
    }
    try {
      // Bare SSE comment frame: ignored by clients, keeps the stream warm.
      res.write(": hb\n\n");
    } catch {
      stop();
    }
  }, keepaliveMs);
  if (typeof heartbeat.unref === "function") {
    heartbeat.unref();
  }

  const cleanup = () => {
    stop();
    if (writeHeadPatched) {
      writeHeadPatched = false;
      (res as express.Response).writeHead = originalWriteHead;
    }
  };
  res.on("close", cleanup);
  res.on("finish", cleanup);
  req.on("close", cleanup);
}

function isLoopbackAddress(value: string | undefined): boolean {
  const remote = (value || "").trim().toLowerCase();
  if (!remote) return false;
  if (remote === "127.0.0.1" || remote === "::1") return true;
  if (remote.startsWith("127.")) return true;
  if (remote.startsWith("::ffff:127.")) return true;
  return false;
}

/**
 * Forwarding marks disqualify a file path even when a proxy connects over loopback.
 * forwardedForValues parses only XFF and permits trusted hops for auth; file
 * paths require the stricter verdict across all forwarding marks.
 */
const FILE_PATH_FORWARDING_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "forwarded",
  "via",
  "cf-connecting-ip",
  "true-client-ip",
  "x-client-ip",
  "fastly-client-ip",
  "x-cluster-client-ip",
  "x-original-forwarded-for",
] as const;

const FILE_PATH_FORWARDING_PREFIXES = [
  "x-forwarded-",
  "x-envoy-",
  "x-original-",
  "cf-",
  "fly-",
  "x-azure-",
  "x-amzn-",
] as const;

/** Stricter file-path verdict at the HTTP boundary; reuses the auth loopback helper. */
export function requestArrivedOnThisMachine(req: express.Request): boolean {
  if (!isLoopbackAddress(req.socket?.localAddress)) return false;
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  return Object.keys(req.headers).every((header) => {
    const name = header.toLowerCase();
    return (
      !FILE_PATH_FORWARDING_HEADERS.includes(
        name as (typeof FILE_PATH_FORWARDING_HEADERS)[number]
      ) &&
      !FILE_PATH_FORWARDING_PREFIXES.some((prefix) => name.startsWith(prefix)) &&
      !["client-ip", "connecting-ip", "real-ip"].some((part) => name.includes(part))
    );
  });
}

/**
 * Parse NEOTOMA_TRUSTED_PROXY_IPS into an array of IP/CIDR strings.
 * Accepts comma-separated values. Returns empty array when unset.
 */
function parseTrustedProxyIPs(env: NodeJS.ProcessEnv = runtimeEnv()): string[] {
  const raw = env.NEOTOMA_TRUSTED_PROXY_IPS || "";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Returns true when the given IP is within the configured NEOTOMA_TRUSTED_PROXY_IPS.
 * Supports exact IPv4 match, IPv4 /8–/32 CIDR notation, and ::ffff:<ipv4> mapped addresses.
 * When NEOTOMA_TRUSTED_PROXY_IPS is not set this always returns false.
 */
export function isTrustedProxyIP(ip: string, env: NodeJS.ProcessEnv = runtimeEnv()): boolean {
  const candidates = parseTrustedProxyIPs(env);
  if (candidates.length === 0) return false;

  // Strip IPv4-mapped IPv6 prefix for comparison
  const normalized = ip.trim().replace(/^::ffff:/i, "");
  // A non-IP string (or a non-IPv4 string reaching the CIDR branch below)
  // must never land inside a configured range by accident: the dotted-part
  // coercion below is otherwise lenient about what it accepts as a number.
  if (!isIP(normalized)) return false;

  for (const candidate of candidates) {
    if (candidate === normalized || candidate === ip.trim()) return true;

    // Simple IPv4 CIDR check (covers the common case: 100.64.0.0/10 for Cloudflare Tunnel egress)
    const slashIdx = candidate.indexOf("/");
    if (slashIdx !== -1 && isIP(normalized) === 4) {
      const cidrBase = candidate.slice(0, slashIdx);
      const prefixLen = parseInt(candidate.slice(slashIdx + 1), 10);
      if (!isNaN(prefixLen) && prefixLen >= 0 && prefixLen <= 32 && isIP(cidrBase) === 4) {
        const ipParts = normalized.split(".").map(Number);
        const cidrParts = cidrBase.split(".").map(Number);
        if (ipParts.length === 4 && cidrParts.length === 4) {
          const ipNum =
            ((ipParts[0] << 24) | (ipParts[1] << 16) | (ipParts[2] << 8) | ipParts[3]) >>> 0;
          const cidrNum =
            ((cidrParts[0] << 24) | (cidrParts[1] << 16) | (cidrParts[2] << 8) | cidrParts[3]) >>>
            0;
          const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
          if ((ipNum & mask) === (cidrNum & mask)) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Redact an IP for log output. IPv4 is shown as `a.b.c.x/24`; IPv6 as `a:b::/48`.
 * Set NEOTOMA_DEBUG_TUNNEL=1 in the operator environment to bypass redaction
 * and surface the full address. Raw client IPs are PII; the default log path
 * MUST NOT emit them. See docs/subsystems/privacy.md.
 */
function redactIpForLog(ip: string): string {
  const trimmed = ip.trim();
  if (trimmed.includes(":")) {
    const address = trimmed.split("%", 1)[0]!;
    if (isIP(address) !== 6) return "<redacted>";
    const [head, tail] = address.split("::");
    const left = head ? head.split(":") : [];
    const right = tail ? tail.split(":") : [];
    const last = right.at(-1) ?? left.at(-1);
    if (last?.includes(".")) {
      const octets = last.split(".").map(Number);
      const hextets = [
        ((octets[0]! << 8) | octets[1]!).toString(16),
        ((octets[2]! << 8) | octets[3]!).toString(16),
      ];
      if (right.length) right.splice(-1, 1, ...hextets);
      else left.splice(-1, 1, ...hextets);
    }
    const missing = tail === undefined ? 0 : 8 - left.length - right.length;
    const expanded = [...left, ...Array<string>(missing).fill("0"), ...right];
    const prefix = expanded
      .slice(0, 3)
      .map((hextet) => parseInt(hextet, 16).toString(16))
      .join(":");
    return `${prefix}::/48`;
  }
  const v4 = trimmed.split(".");
  if (v4.length === 4) {
    return `${v4[0]}.${v4[1]}.${v4[2]}.x/24`;
  }
  return "<redacted>";
}

function forwardedForValues(req: express.Request): string[] {
  const raw = req.headers["x-forwarded-for"] || req.headers["X-Forwarded-For"];
  const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return values
    .flatMap((value) => String(value).split(","))
    .map((value) => value.trim())
    .filter(Boolean);
}

/** Strip the IPv4-mapped IPv6 prefix so `::ffff:a.b.c.d` redacts as IPv4. */
function unmapIPv4(ip: string): string {
  return ip.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
}

/**
 * Request id and auth method label the access log carries, for the MCP read
 * log line (src/services/read_log.ts) written from inside the tool dispatcher.
 */
function readLogRequestFields(req: express.Request): {
  requestId: string | null;
  authMethod: string | null;
  retrieveAuditRunId: string | null;
} {
  const r = req as express.Request & { requestId?: string; authMethod?: string };
  return {
    requestId: r.requestId ?? null,
    authMethod: r.authMethod ?? null,
    // Run label for the retrieve-scope audit line only (never stored or an auth input).
    retrieveAuditRunId: retrieveAuditRunIdFromHeaders(req.headers),
  };
}

/**
 * Client and peer addresses for the access log (src/services/access_log.ts).
 *
 * `peer_ip` is always the connecting socket address. `client_ip` starts as the
 * peer and is replaced from a header only when the header's source is trusted:
 * - `fly-client-ip` only when the process runs on Fly (`FLY_APP_NAME` set),
 *   where the platform proxy sets that header;
 * - `x-forwarded-for` only when the peer is a configured trusted proxy
 *   (`NEOTOMA_TRUSTED_PROXY_IPS`), taking the nearest untrusted hop from the
 *   right.
 * Both values are redacted with `redactIpForLog` unless
 * `NEOTOMA_ACCESS_LOG_FULL_IP=1`. Logging only: never feeds a trust decision.
 */
export function accessLogAddresses(
  req: express.Request,
  env: NodeJS.ProcessEnv = runtimeEnv()
): { client_ip: string | null; peer_ip: string | null } {
  const rawPeer = req.socket?.remoteAddress;
  const peer = rawPeer ? unmapIPv4(rawPeer) : null;
  let client = peer;
  if (peer) {
    const onFly = Boolean(env.FLY_APP_NAME?.trim());
    const platform = onFly ? req.header("fly-client-ip")?.split(",")[0]?.trim() : undefined;
    if (platform && isIP(unmapIPv4(platform))) {
      client = unmapIPv4(platform);
    } else if (isTrustedProxyIP(peer, env)) {
      const hops = forwardedForValues(req);
      for (let i = hops.length - 1; i >= 0; i--) {
        const hop = unmapIPv4(hops[i]!);
        if (isTrustedProxyIP(hop, env)) continue;
        if (isIP(hop)) client = hop;
        break;
      }
    }
  }
  const full = env.NEOTOMA_ACCESS_LOG_FULL_IP === "1";
  const shown = (ip: string | null) => (ip === null ? null : full ? ip : redactIpForLog(ip));
  return { client_ip: shown(client), peer_ip: shown(peer) };
}

// isProductionEnvironment is imported from ./shared/environment.js — see that
// module's docstring for the EITHER-variable-says-production precedence.

/**
 * Names which signal caused `isProductionEnvironment()` to resolve true, for
 * diagnostic text only — never used for the determination itself. An
 * operator seeing a refusal they didn't expect needs to know whether it's
 * their own `NEOTOMA_ENV`, an inherited `NODE_ENV`, or a NEOTOMA_ENV typo,
 * without having to already know this precedence rule exists.
 */
function describeProductionSource(env: NodeJS.ProcessEnv = runtimeEnv()): string {
  const neotomaEnvRaw = (env.NEOTOMA_ENV ?? "").trim();
  const neotomaEnv = neotomaEnvRaw.toLowerCase();
  const nodeEnv = (env.NODE_ENV ?? "").trim().toLowerCase();
  if (neotomaEnv === "production" || neotomaEnv === "prod") {
    return `NEOTOMA_ENV=${neotomaEnvRaw} is set`;
  }
  if (neotomaEnvRaw.length > 0 && !["development", "dev", "test"].includes(neotomaEnv)) {
    return `NEOTOMA_ENV=${JSON.stringify(neotomaEnvRaw)} is not a recognized value (development, dev, test, production, prod)`;
  }
  if (nodeEnv === "production") {
    return `NODE_ENV=production is set${neotomaEnvRaw.length === 0 ? " (NEOTOMA_ENV is unset)" : ""}`;
  }
  return "the process environment resolves to production";
}

// Rate-limits the "loopback/trusted chain, but nearest hop isn't itself a
// trusted proxy" diagnostic below so a hot path (a same-host sidecar that
// always sends this shape) can't flood stderr. One line per interval is
// enough for an operator to notice and go fix their config; it never
// includes header values, only the setting names to use.
const UNTRUSTED_NEAREST_HOP_LOG_INTERVAL_MS = 60_000;
let lastUntrustedNearestHopLogAt = 0;

function logUntrustedNearestHopOncePerInterval(): void {
  const now = Date.now();
  if (now - lastUntrustedNearestHopLogAt < UNTRUSTED_NEAREST_HOP_LOG_INTERVAL_MS) return;
  lastUntrustedNearestHopLogAt = now;
  process.stderr.write(
    `[neotoma] isLocalRequest: production request refused (${describeProductionSource()}) — ` +
      "loopback socket with a forwarded chain of only loopback/trusted hops, but the nearest " +
      "hop is not itself a configured trusted proxy. Set NEOTOMA_TRUSTED_PROXY_IPS to the " +
      "nearest hop's address (or its enclosing CIDR), or set NEOTOMA_TRUST_PROD_LOOPBACK=1 for " +
      "a single-host deployment.\n"
  );
}

// Rate-limits the bare-loopback (no forwarded-for header at all) production
// refusal below. Before this, the most common self-hosted shape — no
// reverse proxy, so `forwardedFor.length === 0` — refused silently: nothing
// distinguished this refusal from any other auth failure. Mirrors
// logUntrustedNearestHopOncePerInterval's style: one line per interval,
// names the settings that change the outcome, never echoes header/IP
// values (there are none on this path to echo).
const BARE_LOOPBACK_REFUSAL_LOG_INTERVAL_MS = 60_000;
let lastBareLoopbackRefusalLogAt = 0;

function logBareLoopbackRefusalOncePerInterval(): void {
  const now = Date.now();
  if (now - lastBareLoopbackRefusalLogAt < BARE_LOOPBACK_REFUSAL_LOG_INTERVAL_MS) return;
  lastBareLoopbackRefusalLogAt = now;
  process.stderr.write(
    `[neotoma] isLocalRequest: production request refused (${describeProductionSource()}) — ` +
      "loopback socket with no forwarded-for header is not local-trusted in production. Set " +
      "NEOTOMA_TRUST_PROD_LOOPBACK=1 for a genuinely single-host deployment, or set " +
      "NEOTOMA_ENV=development if this process is not actually production. See " +
      'docs/operations/configuration.md "Environments" for the full precedence rule.\n'
  );
}

/**
 * True when the request is genuinely local to this process.
 *
 * SECURITY: a same-host reverse proxy (Caddy, nginx, Cloudflare tunnel, etc.)
 * connects to Node over loopback even for public internet callers. In
 * production, loopback alone is therefore not enough to grant local-dev auth.
 *
 * X-Forwarded-For can only disqualify a caller, never qualify one: a loopback
 * socket with an all-loopback forwarded chain is treated like a loopback
 * socket with no forwarded header, so in production it is not local.
 *
 * NEOTOMA_TRUSTED_PROXY_IPS: comma-separated list of IPs or IPv4 CIDRs whose
 * XFF entries are trusted and do not disqualify a loopback-socket request from
 * being considered local. In production, a forwarded chain whose nearest hop
 * is one of these addresses is treated as local. Use this for tunnel setups where cloudflared (or
 * similar) injects a non-loopback XFF entry that represents a controlled
 * internal hop, not a public internet caller.
 *
 * The XFF IP that cloudflared injects depends on its forwarding mode:
 * - Warp / CGNAT mode: typically 100.64.x.x (CGNAT range, NEOTOMA_TRUSTED_PROXY_IPS=100.64.0.0/10)
 * - Passthrough mode: the upstream client IP (Vercel egress, CDN edge, etc.)
 *
 * To find the actual IP: start the server, make a request through the tunnel,
 * and check Neotoma stderr for "isLocalRequest rejected: XFF contains <ip>".
 * Set NEOTOMA_TRUSTED_PROXY_IPS to that IP or its enclosing CIDR.
 *
 * NEOTOMA_TRUSTED_PROXY_IPS and NEOTOMA_TRUST_PROD_LOOPBACK=1 are independent
 * and can coexist. NEOTOMA_TRUST_PROD_LOOPBACK=1 bypasses the XFF check
 * entirely and remains valid for single-host deployments without a tunnel.
 */
export function isLocalRequest(req: express.Request): boolean {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;

  const forwardedFor = forwardedForValues(req);
  if (forwardedFor.length > 0) {
    // A forwarded-for entry disqualifies the request as local unless every
    // entry is either a loopback address or an explicitly trusted proxy IP.
    const untrusted = forwardedFor.filter((ip) => !isLoopbackAddress(ip) && !isTrustedProxyIP(ip));
    if (untrusted.length > 0) {
      const debugTunnel = runtimeEnv().NEOTOMA_DEBUG_TUNNEL === "1";
      const displayed = debugTunnel
        ? untrusted.join(", ")
        : untrusted.map(redactIpForLog).join(", ");
      process.stderr.write(
        `[neotoma] isLocalRequest: loopback socket rejected because XFF contains untrusted IP(s): ${displayed}. ` +
          `Set NEOTOMA_TRUSTED_PROXY_IPS to trust these addresses` +
          (debugTunnel ? "" : " (set NEOTOMA_DEBUG_TUNNEL=1 to see full IPs)") +
          `.\n`
      );
      return false;
    }
    // A chain that passes that check is only "not disqualified"; forwarded
    // headers never qualify a caller on their own. In production the chain
    // counts as local only when its nearest hop is a configured trusted proxy
    // (NEOTOMA_TRUSTED_PROXY_IPS); otherwise the environment rule below
    // applies, exactly as when no X-Forwarded-For is present. Development is
    // unchanged: a loopback socket is local there either way.
    const nearestHop = forwardedFor[forwardedFor.length - 1]!;
    if (isProductionEnvironment() && isTrustedProxyIP(nearestHop)) return true;

    // The chain passed the untrusted-entry check above (every hop is
    // loopback or a trusted proxy), but in production it still didn't
    // qualify because the nearest hop specifically isn't a trusted proxy
    // (e.g. it's loopback, or NEOTOMA_TRUSTED_PROXY_IPS is unset). Without
    // this line that refusal is silent: the branch above only fires when an
    // untrusted IP is present, and this chain has none. Only log when the
    // request is actually about to be refused — not when
    // NEOTOMA_TRUST_PROD_LOOPBACK=1 will still admit it below. Never echo
    // header values here — only the setting names an operator needs.
    if (isProductionEnvironment() && runtimeEnv().NEOTOMA_TRUST_PROD_LOOPBACK !== "1") {
      logUntrustedNearestHopOncePerInterval();
    }
  }

  if (isProductionEnvironment() && runtimeEnv().NEOTOMA_TRUST_PROD_LOOPBACK === "1") {
    return true;
  }

  if (isProductionEnvironment()) {
    // A bare loopback socket with NO forwarded-for header at all (the most
    // common self-hosted, no-reverse-proxy shape) is refused here. When
    // forwardedFor.length > 0, any refusal was already logged above by
    // logUntrustedNearestHopOncePerInterval (or the untrusted-XFF branch);
    // only log here for the genuinely silent case, to avoid double-logging.
    if (forwardedFor.length === 0) {
      logBareLoopbackRefusalOncePerInterval();
    }
    return false;
  }

  return true;
}

/**
 * Connection ids that name a development identity rather than a stored OAuth
 * connection: `dev-local` / `dev-local-http` (assigned by the /mcp gate to a
 * local caller in development mode) and `test-connection-bypass` (honoured by
 * the MCP server only under the test runner).
 */
const DEVELOPMENT_CONNECTION_IDS: ReadonlySet<string> = new Set([
  "dev-local",
  "dev-local-http",
  "test-connection-bypass",
]);

export function isDevelopmentConnectionId(value: unknown): boolean {
  return typeof value === "string" && DEVELOPMENT_CONNECTION_IDS.has(value);
}

/**
 * Whether a client-sent development connection id may be honoured for this
 * request. Mirrors the conditions under which the /mcp gate assigns one
 * itself, so sending the header never grants more than omitting it:
 *
 *   - development mode: encryption disabled, and `isLocalRequest`'s own
 *     environment rule (non-production `NEOTOMA_ENV`, or the explicit
 *     `NEOTOMA_TRUST_PROD_LOOPBACK=1` opt-in);
 *   - a local caller by `isLocalRequest`: loopback socket address, and every
 *     X-Forwarded-For hop loopback or a configured trusted proxy. Forwarded
 *     headers can only disqualify a caller, never qualify one.
 */
export function developmentConnectionIdAllowed(req: express.Request): boolean {
  if (config.encryption.enabled) return false;
  return isLocalRequest(req);
}

/**
 * Set (or, with `undefined`, remove) the request's X-Connection-Id to the
 * value the /mcp gate resolved. Both `req.headers` and `req.rawHeaders` are
 * rewritten, because the MCP transport builds its request from `rawHeaders`.
 * The MCP server does not read this header for identity (it reads the gate's
 * decision from the request context); keeping both copies in step means no
 * downstream reader sees a value the gate did not resolve.
 */
function setGateConnectionIdHeader(req: express.Request, value: string | undefined): void {
  if (value === undefined) delete req.headers["x-connection-id"];
  else req.headers["x-connection-id"] = value;
  const raw = req.rawHeaders;
  if (!Array.isArray(raw)) return;
  const kept: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (String(raw[i]).toLowerCase() !== "x-connection-id") kept.push(raw[i]!, raw[i + 1]!);
  }
  if (value !== undefined) kept.push("X-Connection-Id", value);
  raw.splice(0, raw.length, ...kept);
}

const OAUTH_KEY_SESSION_COOKIE = "neotoma_oauth_key_session";
/** Exported for tests asserting the cookie maxAge and the server-side session
 *  expiry agree — the invariant setOAuthKeySessionCookie's docstring names. */
export const oauthKeySessions = new OAuthKeySessionStore();

/**
 * Lifetime of a SIGN-IN session (Google). Distinct from the key-entry gate's
 * short default: a user who signs in expects to stay signed in, whereas the
 * key-entry gate deliberately closes fast. Reusing the 15-minute gate TTL for
 * sign-in is what logged hosted-instance users out every quarter hour (#2005).
 *
 * Override with NEOTOMA_SIGN_IN_SESSION_TTL_MIN (minutes). Default 7 days.
 */
export const DEFAULT_SIGN_IN_SESSION_TTL_MIN = 7 * 24 * 60;

/** Upper bound for the sign-in TTL override: 365 days in minutes. A value past
 *  this is a typo (an extra zero), not an intent — without a ceiling,
 *  "9999999999999" yields a ~19-million-year session. Mirrors the low-end
 *  guard rather than guarding only one side (#2007 qa lens). */
export const MAX_SIGN_IN_SESSION_TTL_MIN = 365 * 24 * 60;

/**
 * Parse NEOTOMA_SIGN_IN_SESSION_TTL_MIN into milliseconds. Exported (and pure)
 * so the override's precedence and malformed-input behavior are directly
 * testable — a silently-wrong TTL here reintroduces exactly the desync class
 * this change fixes.
 *
 * Precedence: an integer within (0, MAX_SIGN_IN_SESSION_TTL_MIN] wins.
 * Everything else — unset, non-numeric, zero, negative, or above the ceiling —
 * falls back to the 7-day default rather than producing a degenerate session.
 *
 * Note on parseInt semantics, deliberately kept: "7.5" truncates to 7 minutes
 * and "1e10" parses as 1 minute (parseInt stops at the 'e'). Both are accepted
 * as-is because they are in-range integers after parsing; the fallback exists
 * for values that are absent, unparseable, or out of range, not to second-guess
 * a caller who wrote a decimal. Asserted in tests so the behavior is documented
 * rather than incidental.
 */
export function resolveSignInSessionTtlMs(raw: string | undefined): number {
  const parsed = Number.parseInt(raw || "", 10);
  const inRange = Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_SIGN_IN_SESSION_TTL_MIN;
  const minutes = inRange ? parsed : DEFAULT_SIGN_IN_SESSION_TTL_MIN;
  return minutes * 60 * 1000;
}

const SIGN_IN_SESSION_TTL_MS = resolveSignInSessionTtlMs(
  runtimeEnv().NEOTOMA_SIGN_IN_SESSION_TTL_MIN
);

function readCookie(req: express.Request, name: string): string | undefined {
  const header = (req.headers["cookie"] || req.headers["Cookie"] || "") as string;
  if (!header) return undefined;
  const parts = header.split(";").map((part) => part.trim());
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    if (key !== name) continue;
    return decodeURIComponent(part.slice(eq + 1));
  }
  return undefined;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderOauthPage(params: {
  title: string;
  subtitle?: string;
  contentHtml: string;
}): string {
  const subtitle = params.subtitle ? `<p class="subtitle">${escapeHtml(params.subtitle)}</p>` : "";
  return `<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(params.title)}</title>
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400&display=swap" rel="stylesheet" />
    <style>
      :root {
        color-scheme: light dark;
        --background: 38 22% 98%;
        --foreground: 28 22% 18%;
        --card: 35 20% 96%;
        --card-foreground: 28 22% 18%;
        --primary: 12 48% 38%;
        --primary-foreground: 0 0% 100%;
        --muted: 35 18% 94%;
        --muted-foreground: 28 14% 44%;
        --border: 32 18% 88%;
        --input: 32 18% 88%;
        --ring: 12 48% 38%;
        --radius: 0.5rem;
      }
      body {
        margin: 0;
        font-family: "Inter", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 0.8125rem;
        line-height: 1.6;
        background: hsl(var(--background));
        color: hsl(var(--foreground));
      }
      .wrap {
        max-width: 860px;
        margin: 48px auto;
        padding: 0 16px;
      }
      .card {
        background: hsl(var(--card));
        color: hsl(var(--card-foreground));
        border: 1px solid hsl(var(--border));
        border-radius: var(--radius);
        box-shadow: 0 10px 28px rgba(52, 35, 26, 0.08);
        padding: 24px;
      }
      h1 {
        margin: 0 0 8px;
        font-size: 1.75rem;
        font-weight: 700;
        line-height: 1.2;
        letter-spacing: -0.02em;
      }
      .subtitle {
        margin: 0 0 20px;
        color: hsl(var(--muted-foreground));
        font-size: 15px;
      }
      .tabs {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
        margin-bottom: 16px;
      }
      .tab-btn {
        border: 1px solid hsl(var(--border));
        background: hsl(var(--background));
        color: hsl(var(--foreground));
        border-radius: 999px;
        padding: 8px 12px;
        font-size: 14px;
        cursor: pointer;
      }
      .tab-btn.active {
        background: hsl(var(--primary));
        border-color: hsl(var(--primary));
        color: hsl(var(--primary-foreground));
      }
      .tab-panel {
        display: none;
      }
      .tab-panel.active {
        display: block;
      }
      .row {
        margin-bottom: 12px;
      }
      label {
        display: block;
        margin-bottom: 6px;
        font-size: 14px;
        font-weight: 600;
      }
      input, textarea {
        width: 100%;
        box-sizing: border-box;
        border: 1px solid hsl(var(--input));
        border-radius: calc(var(--radius) - 2px);
        background: hsl(var(--background));
        color: hsl(var(--foreground));
        padding: 10px 12px;
        font-size: 14px;
        font-family: inherit;
      }
      textarea {
        min-height: 96px;
        resize: vertical;
      }
      input:focus-visible, textarea:focus-visible, .tab-btn:focus-visible, button:focus-visible, .btn-link:focus-visible {
        outline: 2px solid hsl(var(--ring));
        outline-offset: 1px;
      }
      .help {
        margin: 6px 0 0;
        color: hsl(var(--muted-foreground));
        font-size: 13px;
      }
      .notice {
        margin-top: 14px;
        padding: 10px 12px;
        border: 1px solid hsl(32 85% 75%);
        background: hsl(35 20% 95%);
        color: hsl(24 55% 32%);
        border-radius: calc(var(--radius) - 2px);
        font-size: 13px;
      }
      .actions {
        margin-top: 16px;
        display: flex;
        gap: 10px;
        align-items: center;
        flex-wrap: wrap;
      }
      button, .btn-link {
        border: 0;
        border-radius: calc(var(--radius) - 2px);
        padding: 10px 14px;
        font-size: 14px;
        cursor: pointer;
        font-weight: 600;
        background: hsl(var(--primary));
        color: hsl(var(--primary-foreground));
        text-decoration: none;
      }
      .btn-link.secondary {
        border: 1px solid hsl(var(--border));
        background: hsl(var(--muted));
        color: hsl(var(--foreground));
      }
      code {
        font-family: "JetBrains Mono", "Fira Code", "Roboto Mono", "Courier New", monospace;
        font-size: 0.8125rem;
        overflow-wrap: anywhere;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --background: 222 47% 11%;
          --foreground: 210 40% 95%;
          --card: 217 33% 18%;
          --card-foreground: 210 40% 95%;
          --primary: 217 91% 60%;
          --primary-foreground: 0 0% 100%;
          --muted: 217 33% 25%;
          --muted-foreground: 215 20% 65%;
          --border: 217 33% 25%;
          --input: 217 33% 25%;
          --ring: 217 91% 60%;
        }
        body {
          background: hsl(var(--background));
          color: hsl(var(--foreground));
        }
        .card {
          background: hsl(var(--card));
          border-color: hsl(var(--border));
          box-shadow: none;
        }
        .notice {
          border-color: hsl(32 65% 32%);
          background: hsl(24 34% 20%);
          color: hsl(42 95% 72%);
        }
      }
    </style>
  </head>
  <body>
    <div class="wrap">
      <div class="card">
        <h1>${escapeHtml(params.title)}</h1>
        ${subtitle}
        ${params.contentHtml}
      </div>
    </div>
  </body>
</html>`;
}

function hasValidOAuthKeySession(req: express.Request): boolean {
  const token = readCookie(req, OAUTH_KEY_SESSION_COOKIE);
  return oauthKeySessions.isValid(token);
}

/**
 * Issue an OAuth key-session cookie. `ttlMs` covers BOTH the server-side
 * session and the cookie's own maxAge — they must agree, or the browser keeps
 * presenting a cookie the server has already forgotten (or vice versa).
 * Omit it for the short key-entry gate; pass SIGN_IN_SESSION_TTL_MS for
 * sign-in (#2005).
 */
export function setOAuthKeySessionCookie(
  req: express.Request,
  res: express.Response,
  ttlMs?: number
): string {
  const token = oauthKeySessions.create(Date.now(), ttlMs);
  const forwardedProto =
    ((req.headers["x-forwarded-proto"] || req.headers["X-Forwarded-Proto"]) as string | undefined)
      ?.split(",")[0]
      ?.trim()
      ?.toLowerCase() || "";
  const secure = req.secure || req.protocol === "https" || forwardedProto === "https";
  res.cookie(OAUTH_KEY_SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/mcp/oauth",
    maxAge: ttlMs != null && ttlMs > 0 ? ttlMs : 15 * 60 * 1000,
  });
  return token;
}

/**
 * End the caller's OAuth key-session, if any: revoke it in the server-side
 * store (so the token and any bound identity stop resolving) and tell the
 * browser to drop the cookie. The clear uses the same name, path and flags the
 * cookie was issued with, or browsers keep the original. Used by sign-out and
 * by a failed sign-in, so a failed attempt never leaves an earlier session live.
 */
export function endOAuthKeySession(req: express.Request, res: express.Response): boolean {
  const token = readCookie(req, OAUTH_KEY_SESSION_COOKIE);
  const ended = oauthKeySessions.revoke(token);
  const forwardedProto =
    ((req.headers["x-forwarded-proto"] || req.headers["X-Forwarded-Proto"]) as string | undefined)
      ?.split(",")[0]
      ?.trim()
      ?.toLowerCase() || "";
  const secure = req.secure || req.protocol === "https" || forwardedProto === "https";
  res.clearCookie(OAUTH_KEY_SESSION_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/mcp/oauth",
  });
  return ended;
}

/**
 * Resolve the GRAPH SCOPE user_id a Google-verified session (if any) mapped to
 * this request — the user_id whose graph is read and written. Under
 * shared-graph mode this is the shared owner, not the signer; use
 * {@link getGoogleVerifiedIdentity} to learn who signed in (#2228).
 */
export function getGoogleVerifiedUserId(req: express.Request): string | undefined {
  const token = readCookie(req, OAUTH_KEY_SESSION_COOKIE);
  // getBoundUser enforces session validity itself, so an expired session can
  // never resolve a user even if a binding is still in memory.
  return oauthKeySessions.getBoundUser(token);
}

/**
 * Resolve the full identity bound to a Google-verified session: the graph being
 * operated on plus, when shared-graph mode remapped the scope, the verified
 * email and per-email user_id of the person who signed in (#2228).
 *
 * Session validity is enforced by the store, so an expired session resolves to
 * undefined rather than a stale identity.
 */
export function getGoogleVerifiedIdentity(req: express.Request): BoundIdentity | undefined {
  const token = readCookie(req, OAUTH_KEY_SESSION_COOKIE);
  return oauthKeySessions.getBoundIdentity(token);
}

/**
 * Derive the canonical `@authority` the AAuth profile requires (AAuth §10.3.1).
 * We trust explicit configuration first, then fall back to the host the
 * process is actually listening on. We must NOT trust `Host:` headers from
 * the request path — an attacker could smuggle signatures authored against
 * a different authority. See src/middleware/aauth_verify.ts.
 */
export function canonicalAauthAuthority(): string {
  const explicit = runtimeEnv().NEOTOMA_AAUTH_AUTHORITY?.trim();
  if (explicit) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(explicit)) {
      try {
        const url = new URL(explicit);
        return url.host;
      } catch {
        return explicit;
      }
    }
    return explicit;
  }
  const publicBase = runtimeEnv().NEOTOMA_PUBLIC_BASE_URL?.trim();
  if (publicBase) {
    try {
      return new URL(publicBase).host;
    } catch {
      // Keep falling through to apiBase; malformed env should not break boot.
    }
  }
  try {
    const url = new URL(config.apiBase);
    return url.host;
  } catch {
    return "localhost";
  }
}

function resolvePublicAppOriginFromRequest(req: express.Request): {
  origin?: string;
  source?: "configured" | "request";
} {
  const configured = normalizeSessionOrigin(runtimeEnv().NEOTOMA_PUBLIC_BASE_URL);
  if (configured) return { origin: configured, source: "configured" };

  const host = req.get("host");
  if (!host) return {};

  const forwardedProto = req.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const protocol = forwardedProto || req.protocol;
  return {
    origin: normalizeSessionOrigin(`${protocol}://${host}`),
    source: "request",
  };
}

// AAuth middleware — runs before every handler so `req.aauth` is populated
// uniformly across HTTP surfaces. Non-blocking by design (see middleware
// docstring), so OAuth, bearer-token, and unauthenticated clients keep
// flowing through unchanged. Mounted on `/` (instead of the narrower
// per-route list used previously) so direct-write endpoints like `/store`,
// `/observations/create`, `/create_relationship`, and `/correct` honour
// AAuth headers with the same semantics as the MCP handler. See
// `docs/subsystems/agent_attribution_integration.md` for the full matrix.
app.use(
  aauthVerify({
    authority: canonicalAauthAuthority(),
    verbose: runtimeEnv().NEOTOMA_AAUTH_VERBOSE === "1",
  })
);

// Thread the resolved agent identity into the per-request
// `AsyncLocalStorage` context for every request. `attributionContext` is
// purely wiring — write-path services call `enforceAttributionPolicy` to
// turn the identity into a policy decision. Routes that resolve a richer
// server-level identity (the MCP HTTP handler is the canonical example)
// may nest a more specific `runWithRequestContext` — nested scopes
// shadow outer ones exactly as intended.
app.use(attributionContext());

// Bind a per-request AbortSignal so DB reads stop consuming a reader-pool slot
// when the client hangs up (#2217). Reads only — a write must not be abandoned
// half-applied. No-op on backends without a worker pool.
app.use(dbAbortContext());

// Stronger AAuth Admission plan: resolve verified AAuth identities to
// `agent_grant` entities and stamp `req.aauthAdmission` /
// `req.authenticatedUserId`. Runs after attributionContext so the
// admission middleware can nest a richer request context (admission +
// identity) for downstream guards. Cheap public discovery routes are
// short-circuited inside the middleware.
app.use(aauthAdmission());

// Opt-in agent-grant retrieve scope (NEOTOMA_ENFORCE_AGENT_RETRIEVE=1),
// default deny: a request that is not a classified route whose handler runs
// the per-type check, an exempt route or a write (see
// src/shared/retrieve_scope_classification.ts, which covers every registered
// route, aliases included) needs a `"*"` retrieve entry on an admitted grant.
// Callers without a grant are unaffected. With the setting off this returns
// before reading the request context. Logs nothing.
//
// With NEOTOMA_ENFORCE_AGENT_RETRIEVE=audit the same decision is computed but
// nothing is refused: a refusal enforce mode would have made is logged once
// (src/services/retrieve_scope_audit.ts) and the request proceeds. The route's
// operation id labels every audit line written while the request runs.
app.use((req, res, next) => {
  const mode = getAgentRetrieveMode();
  if (mode === "off") return next();
  const operationId = retrieveGateTargetForRequest(req.method, req.path);
  const operation = mode === "audit" ? retrieveRouteAuditLabel(req.method, req.path) : null;
  return runWithRetrieveAuditOperation({ operation }, () => {
    if (!operationId) return next();
    try {
      enforceFullRetrieveScope(operationId);
    } catch (error) {
      if (error instanceof AgentCapabilityError) {
        return res
          .status(403)
          .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
      }
      return next(error);
    }
    return next();
  });
});

// MCP StreamableHTTP endpoint (GET, POST, DELETE)
// This endpoint enables Cursor's "Connect" button for OAuth authentication
app.all("/mcp", async (req, res) => {
  try {
    const forwardedProto = req.header("x-forwarded-proto")?.split(",")[0]?.trim();
    const forwardedHost = req.header("x-forwarded-host")?.split(",")[0]?.trim();
    const host = forwardedHost || req.header("host");
    const proto = forwardedProto || req.protocol || "http";
    const base = host ? `${proto}://${host}` : config.apiBase;
    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    // Dual-era dispatch (#2070), decided from request SHAPE before any
    // credential is read so credential material is never threaded into both
    // branches: a request carrying Mcp-Session-Id, or an `initialize` body,
    // takes the legacy session path; a session-less POST whose `_meta`
    // declares a protocol version takes the 2026-07-28 stateless path.
    const mcpEra = selectMcpHttpEra(req);

    // Mcp-Method / Mcp-Name are gateway-visible. A value shaped like a
    // credential or personal data is rejected on either era, before auth, and
    // is never echoed or logged: only header presence and length are logged.
    if (req.method === "POST") {
      const headerRejection = screenMcpStandardHeaders(req);
      if (headerRejection) {
        logger.warn(
          `[MCP HTTP] Rejected ${headerRejection.header} header (reason=${headerRejection.reason}, length=${headerRejection.length}); ${describeMcpStandardHeadersForLog(req)}`
        );
        return res
          .status(400)
          .json(headerRejectionJsonRpcBody(headerRejection, jsonRpcIdOf(req.body)));
      }
    }

    // Check for authentication BEFORE processing MCP requests
    // When encryption off: no auth by default; optional NEOTOMA_BEARER_TOKEN (or OAuth)
    // When encryption on: require Bearer token derived from private key (same key as data encryption)
    const authHeader = (req.headers["authorization"] || req.headers["Authorization"]) as
      | string
      | undefined;
    let connectionIdHeader = (req.headers["x-connection-id"] || req.headers["X-Connection-Id"]) as
      | string
      | undefined;
    let bearerValidated = false;
    let primaryBearerValidated = false;

    // A second credential must not turn a scoped bearer into an owner session.
    try {
      await assertNoScopedCredentialInRequest(req);
    } catch (error) {
      if (
        error instanceof ScopedReadNotPermittedError ||
        error instanceof ScopedConnectionInvalidError
      ) {
        return res.status(401).json({ error: "invalid_token" });
      }
      if (isReadUnavailable(error)) return sendReadUnavailable(res, req);
      throw error;
    }

    // Development connection identities are assigned by this gate, not by the
    // client. A client-sent value is honoured only where the gate would assign
    // the same identity itself: a local caller in development mode. Anywhere
    // else it is dropped, so the request is authenticated exactly as if the
    // header had been omitted. The MCP server takes its connection id from the
    // gate's resolved value (request context and session mint below), not from
    // the header; the header is removed from both header views as well.
    // The static-bearer shared-graph id is only ever assigned by this gate
    // (below), never honoured from a client, local or not.
    if (
      connectionIdHeader === STATIC_BEARER_SHARED_GRAPH_CONNECTION_ID ||
      (isDevelopmentConnectionId(connectionIdHeader) && !developmentConnectionIdAllowed(req))
    ) {
      setGateConnectionIdHeader(req, undefined);
      connectionIdHeader = undefined;
    }

    // Key-derived Bearer token is accepted whenever a key source is configured (regardless of
    // NEOTOMA_ENCRYPTION_ENABLED). This lets tunnel setups authenticate via `neotoma auth mcp-token`
    // without enabling full data-at-rest encryption.
    const mcpExpectedToken = getMcpAuthToken();
    if (authHeader?.startsWith("Bearer ") && mcpExpectedToken) {
      const token = authHeader.slice(7).trim();
      if (safeCompareTokens(token, mcpExpectedToken)) {
        setGateConnectionIdHeader(req, "dev-local");
        connectionIdHeader = "dev-local";
        bearerValidated = true;
      }
    }

    if (config.encryption.enabled) {
      // Encryption on: only key-derived Bearer is accepted; no further no-Bearer paths.
    } else {
      // Encryption off: local requests can use no-auth. HTTP (insecure) defaults to anonymous 000... user; HTTPS/localhost can use dev-local.
      if (!authHeader?.startsWith("Bearer ") && !connectionIdHeader) {
        if (isLocalRequest(req)) {
          const isInsecure = req.protocol === "http" || !(req as any).secure;
          if (isInsecure) {
            setGateConnectionIdHeader(req, "dev-local-http");
            connectionIdHeader = "dev-local-http";
          } else {
            setGateConnectionIdHeader(req, "dev-local");
            connectionIdHeader = "dev-local";
          }
        }
      }
      if (authHeader?.startsWith("Bearer ") && runtimeEnv().NEOTOMA_BEARER_TOKEN) {
        const token = authHeader.slice(7).trim();
        // Either configured slot (primary, or the retiring bearer while its
        // handover window is open) takes the SAME branch: same principal,
        // same grants. See src/services/bearer_slots.ts.
        const slot = matchConfiguredBearer(token);
        if (slot) {
          primaryBearerValidated = slot === "primary";
          if (slot === "previous") {
            recordPreviousBearerUse({
              surface: "mcp",
              method: req.method,
              path: req.path,
              userAgent: req.headers["user-agent"],
              clientName: req.headers["x-client-name"],
            });
          }
          // Shared-graph mode: the static token acts as the shared graph owner
          // (see src/services/static_bearer_identity.ts). Otherwise dev-local,
          // unchanged.
          const staticBearerConnectionId = getSharedGraphUserId()
            ? STATIC_BEARER_SHARED_GRAPH_CONNECTION_ID
            : "dev-local";
          setGateConnectionIdHeader(req, staticBearerConnectionId);
          connectionIdHeader = staticBearerConnectionId;
          bearerValidated = true;
        }
      }
      if (authHeader?.startsWith("Bearer ") && !bearerValidated && !connectionIdHeader) {
        try {
          const token = authHeader.slice(7).trim();
          const { validateTokenAndGetConnectionId } = await import("./services/mcp_oauth.js");
          const { connectionId } = await validateTokenAndGetConnectionId(token);
          setGateConnectionIdHeader(req, connectionId);
          connectionIdHeader = connectionId;
          bearerValidated = true;
        } catch (error) {
          if (isReadUnavailable(error)) throw error;
          logger.info("[MCP HTTP] Invalid or expired Bearer token. Returning 401 invalid_token.");
          const desc =
            "Invalid or expired Bearer token. Remove Authorization from mcp.json and click Connect to re-authenticate.";
          const wwwAuthHeader = `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", error="invalid_token", error_description="${desc}"`;
          res.setHeader("WWW-Authenticate", wwwAuthHeader);
          if (req.method === "POST" && req.body && typeof req.body === "object") {
            return res.status(401).json({
              jsonrpc: "2.0",
              error: {
                code: -32001,
                message: desc,
              },
              id: req.body?.id ?? null,
            });
          }
          return res.status(401).json({
            error: "invalid_token",
            error_description: desc,
          });
        }
      }
    }

    // Stronger AAuth Admission: a verified AAuth identity that resolves
    // to an active `agent_grant` for some user is a valid remote auth
    // path. Bearer / OAuth / X-Connection-Id remain fully supported.
    const aauthAdmissionForRequest = getAAuthAdmissionFromRequest(req);
    const aauthAdmitted = !!(aauthAdmissionForRequest && aauthAdmissionForRequest.admitted);
    const hasAuth = !!(bearerValidated || connectionIdHeader || aauthAdmitted);

    // When encryption is on, only the key-derived token is accepted
    if (config.encryption.enabled && connectionIdHeader !== "dev-local") {
      const wwwAuthHeader = `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`;
      res.setHeader("WWW-Authenticate", wwwAuthHeader);
      const msg =
        "Encryption is enabled. Use MCP token from your private key: run 'neotoma auth mcp-token' and add Authorization: Bearer <token> to mcp.json.";
      if (req.method === "POST" && req.body && typeof req.body === "object") {
        return res.status(401).json({
          jsonrpc: "2.0",
          error: { code: -32001, message: msg },
          id: req.body?.id ?? null,
        });
      }
      return res.status(401).json({ error: "Unauthorized", error_description: msg });
    }

    // Return 401 if: no auth (regardless of session existence)
    // This matches oauth-repro's app.all("/mcp*", ...) pattern
    // After OAuth, Cursor will send Bearer token or connection_id, so we allow through
    // Fix: Changed from (!sessionId && !hasAuth) to (!hasAuth) to ensure 401 on first protected call
    // even if Cursor establishes a session first (via GET for SSE)
    if (!hasAuth) {
      // Signed request whose grant lookup failed: refused, but retryable.
      if (isAdmissionLookupFailure(req)) {
        res.setHeader("Retry-After", String(ADMISSION_UNAVAILABLE_RETRY_AFTER_SECONDS));
        if (req.method === "POST" && req.body && typeof req.body === "object") {
          return res.status(503).json({
            jsonrpc: "2.0",
            error: {
              code: -32001,
              message: ADMISSION_UNAVAILABLE_MESSAGE,
              data: { error_code: "ADMISSION_UNAVAILABLE" },
            },
            id: req.body?.id ?? null,
          });
        }
        return sendAdmissionUnavailable(res);
      }
      const wwwAuthHeader = `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`;
      res.setHeader("WWW-Authenticate", wwwAuthHeader);
      const unauthMessage = config.requireKeyForOauth
        ? "Unauthorized: Authentication required (key-authenticated OAuth or Bearer token)."
        : "Unauthorized: Authentication required";

      // For POST requests with JSON-RPC body, return JSON-RPC error format
      if (req.method === "POST" && req.body && typeof req.body === "object") {
        return res.status(401).json({
          jsonrpc: "2.0",
          error: {
            code: -32001,
            message: unauthMessage,
          },
          id: req.body?.id ?? null,
        });
      }
      // For GET/DELETE requests, return simple 401
      return res.status(401).json({
        error: unauthMessage,
      });
    }

    // Validate X-Connection-Id when it is the auth method (no Bearer was validated above).
    // Invalid IDs return 401 so Cursor shows Connect button instead of blocking on
    // "Loading tools". dev-local and dev-local-http skip lookup: reaching this point they
    // were either assigned by this gate or passed the local-development check above.
    // An unvalidated Bearer does not excuse the lookup: the connection id is then the
    // only credential on the request.
    if (
      connectionIdHeader &&
      connectionIdHeader !== "dev-local" &&
      connectionIdHeader !== "dev-local-http" &&
      !bearerValidated
    ) {
      try {
        const { getAccessTokenForConnection } = await import("./services/mcp_oauth.js");
        await getAccessTokenForConnection(connectionIdHeader as string);
      } catch {
        logger.info(
          `[MCP HTTP] Invalid or expired X-Connection-Id (${connectionIdForLog(connectionIdHeader)}). Returning 401 to show Connect button.`
        );
        // RFC 6750: error=invalid_token signals client to clear credentials and re-authenticate.
        // Use consistent error format so Cursor may show Connect prompt.
        const desc =
          "Connection invalid or expired. Remove X-Connection-Id from mcp.json and click Connect to re-authenticate.";
        const wwwAuthHeader = `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", error="invalid_token", error_description="${desc}"`;
        res.setHeader("WWW-Authenticate", wwwAuthHeader);
        if (req.method === "POST" && req.body && typeof req.body === "object") {
          return res.status(401).json({
            jsonrpc: "2.0",
            error: {
              code: -32001,
              message: desc,
            },
            id: req.body?.id ?? null,
          });
        }
        return res.status(401).json({
          error: "invalid_token",
          error_description: desc,
        });
      }
    }

    // 2026-07-28 stateless path (#2070). Identity is resolved from this
    // request's own credentials (validated above) on a FRESH NeotomaServer that
    // is discarded when the request ends. Nothing is read from or written to
    // the session maps, so any API instance can serve any request behind a
    // plain round-robin load balancer, and concurrent requests never share an
    // instance.
    if (mcpEra === "modern") {
      const modernRejection = validateModernMcpRequest(req);
      if (modernRejection) {
        logger.info(
          `[MCP HTTP] Rejected 2026-07-28 request (${modernRejection.logReason}); ${describeMcpStandardHeadersForLog(req)}`
        );
        return res.status(modernRejection.httpStatus).json(modernRejection.body);
      }
      const body = req.body as Record<string, unknown>;
      const statelessServer = new NeotomaServer();
      statelessServer.primeStatelessRequest({
        // The gate's resolved connection id, never the request header.
        connectionId: connectionIdHeader,
        aauthContext: getAAuthContextFromRequest(req),
        clientInfo: readClientInfoFromMeta(readRequestMeta(body)),
        appOrigin: resolvePublicAppOriginFromRequest(req),
      });
      const shaped = await runWithRequestContext(
        {
          agentIdentity: statelessServer.getAgentIdentity(),
          attributionDecision: getAttributionDecisionFromRequest(req),
          aauthAdmission: aauthAdmissionForRequest,
          mcpConnectionId: connectionIdHeader ?? null,
          ...readLogRequestFields(req),
        },
        () => statelessServer.handleStatelessRequest(body, { headers: req.headers })
      );
      if (!shaped) {
        return res.status(202).end();
      }
      if (shaped.authFailure) {
        // Same challenge the credential gate above sends, so a client shows
        // its Connect / re-authenticate flow.
        res.setHeader(
          "WWW-Authenticate",
          shaped.authFailure === "invalid_connection"
            ? `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", error="invalid_token"`
            : `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`
        );
      }
      return res.status(shaped.status).json(shaped.body);
    }

    // Legacy session path (2025-11-25 and earlier). Unchanged by #2070.
    // A qualified lookup can disconnect while stale-session recovery is still pending.
    const mcpLookupTiming = primaryBearerValidated ? observeMcpLookupResponse(req, res) : undefined;
    // Get or create transport
    let transport = sessionId ? mcpTransports.get(sessionId) : undefined;
    let serverInstance: NeotomaServer | undefined = sessionId
      ? mcpServerInstances.get(sessionId)
      : undefined;

    const mcpSessionMaps: McpHttpSessionMaps = {
      transports: mcpTransports,
      servers: mcpServerInstances,
    };

    const rpcIdForUnknownSession =
      req.body &&
      typeof req.body === "object" &&
      !Array.isArray(req.body) &&
      "id" in req.body &&
      (typeof (req.body as { id: unknown }).id === "string" ||
        typeof (req.body as { id: unknown }).id === "number")
        ? (req.body as { id: string | number }).id
        : null;

    if (!transport && req.method === "POST" && isInitializeRequest(req.body)) {
      // Client-driven initialize: mint a fresh session (ignores any stale session id).
      const minted = await mintMcpHttpSession(
        req,
        mcpSessionMaps,
        resolvePublicAppOriginFromRequest,
        connectionIdHeader
      );
      transport = minted.transport;
      serverInstance = minted.serverInstance;
    } else if (
      !transport &&
      req.method === "POST" &&
      typeof sessionId === "string" &&
      sessionId.length > 0 &&
      req.body &&
      typeof req.body === "object" &&
      !isInitializeRequest(req.body)
    ) {
      // Recover-in-place (neotoma#2100): authenticated POST with an unknown session
      // id and a non-initialize body mints a new transport, completes a server-side
      // initialize handshake, then serves the original call under the new session id.
      // Auth already passed above — do not mint on 401 paths.
      try {
        const minted = await mintMcpHttpSession(
          req,
          mcpSessionMaps,
          resolvePublicAppOriginFromRequest,
          connectionIdHeader
        );
        const handshakeOk = await completeSyntheticMcpHandshake(minted.transport);
        const recoveredSessionId = minted.transport.sessionId;
        if (!handshakeOk || !recoveredSessionId) {
          logger.warn(
            `[MCP HTTP] Recover-in-place handshake failed for stale Mcp-Session-Id (first 8 chars): ${sessionId.slice(0, 8)}...`
          );
          return res.status(404).json(unknownSessionJsonRpcBody(rpcIdForUnknownSession));
        }
        transport = minted.transport;
        serverInstance = minted.serverInstance;
        adoptRecoveredSessionId(req, recoveredSessionId);
        logger.info(
          `[MCP HTTP] Recovered unknown/expired session (stale first 8: ${sessionId.slice(0, 8)}...) → new session ${recoveredSessionId.slice(0, 8)}...`
        );
      } catch (recoverError: unknown) {
        logger.warn(
          `[MCP HTTP] Recover-in-place failed for stale Mcp-Session-Id (first 8 chars): ${sessionId.slice(0, 8)}...`,
          recoverError
        );
        return res.status(404).json(unknownSessionJsonRpcBody(rpcIdForUnknownSession));
      }
    } else if (!transport) {
      const hadSessionHeader = typeof sessionId === "string" && sessionId.length > 0;
      if (hadSessionHeader) {
        // GET/DELETE unknown session, or POST only after mint/handshake failure above.
        logger.warn(
          `[MCP HTTP] Unknown or expired Mcp-Session-Id (first 8 chars): ${sessionId!.slice(0, 8)}... server restart or stale client state`
        );
        return res.status(404).json(unknownSessionJsonRpcBody(rpcIdForUnknownSession));
      }
      return res.status(400).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message:
            "Bad Request: No MCP session on this request. Send an initialize JSON-RPC message first, then include the mcp-session-id response header on every subsequent POST. (MCP 2026-07-28 clients: send no session and carry io.modelcontextprotocol/protocolVersion and clientCapabilities in params._meta instead.)",
        },
        id: rpcIdForUnknownSession,
      });
    }

    // Thread AAuth / clientInfo fallback attribution into the server for
    // this request. On reused sessions the clientInfo was captured at
    // initialize time; we still refresh the AAuth context since each POST
    // may carry its own signature (Phase 1.4).
    const aauthContext = getAAuthContextFromRequest(req);
    if (serverInstance) {
      serverInstance.setSessionAgentIdentity(aauthContext);
      // Thread the admission (grant match) so the MCP initialize auth
      // resolution and the per-tool capability gate can read it from the
      // session. The transport runs inside a nested runWithRequestContext
      // that does not re-carry the ALS admission, so the session field is the
      // reliable channel. `aauthAdmissionForRequest` is resolved above.
      serverInstance.setSessionAdmission(aauthAdmissionForRequest);
    }

    // Build the provenance attribution to propagate via AsyncLocalStorage so
    // write-path services (observations, relationships, sources, …) stamp
    // every row with the resolved identity without plumbing through call
    // sites. The server instance is the authoritative source since it also
    // knows the clientInfo from initialize. Fall back to a request-scoped
    // identity when no server instance is available yet (pre-init POSTs
    // never actually reach this branch, but defense in depth).
    const connectionIdHeaderForCtx =
      req.headers["x-connection-id"] || req.headers["X-Connection-Id"];
    const fallbackIdentity = (() => {
      if (serverInstance) return serverInstance.getAgentIdentity();
      const connId = Array.isArray(connectionIdHeaderForCtx)
        ? connectionIdHeaderForCtx[0]
        : connectionIdHeaderForCtx;
      if (!aauthContext && !connId) return null;
      return buildAgentIdentity({
        publicKey: aauthContext?.publicKey,
        thumbprint: aauthContext?.thumbprint,
        algorithm: aauthContext?.algorithm,
        sub: aauthContext?.sub,
        iss: aauthContext?.iss,
        clientName: normaliseClientName(undefined),
        connectionId: typeof connId === "string" ? connId : undefined,
      });
    })();

    // For the long-lived GET SSE stream, attach keepalive (heartbeat frames +
    // X-Accel-Buffering + TCP keepalive) before the transport takes over the
    // response, so the stream survives proxy/client idle timeouts (#1483).
    // The helper inspects the response content-type at write time and is a
    // no-op for buffered JSON-RPC POST replies.
    if (req.method === "GET") {
      attachMcpSseKeepalive(req, res);
    }

    // Handle request with the transport inside the attribution context.
    // Include aauthAdmission in the outer context so the per-async-chain ALS
    // isolation carries the correct per-request admission into the transport
    // handler and all nested runWithRequestContext scopes (initialize,
    // callTool). This replaces the previous single-field
    // serverInstance.setSessionAdmission() pattern, which had a cross-request
    // race: concurrent requests from different grant owners shared one mutable
    // field on the NeotomaServer instance (one per MCP session), so request B's
    // setSessionAdmission() could overwrite the field before request A read it,
    // causing A to authenticate / dispatch as B's user_id. The ALS is
    // per-async-chain: each HTTP POST to /mcp runs in its own chain and sees
    // only its own aauthAdmission value. `aauthAdmissionForRequest` was already
    // resolved above (from the aauthAdmission() middleware on req).
    const attributionDecision = getAttributionDecisionFromRequest(req);
    await runWithRequestContext(
      {
        agentIdentity: fallbackIdentity,
        attributionDecision,
        aauthAdmission: aauthAdmissionForRequest,
        // The gate's resolved connection id: the MCP server reads this, never
        // the request's X-Connection-Id header.
        mcpConnectionId: connectionIdHeader ?? null,
        mcpLookupTiming,
        ...readLogRequestFields(req),
      },
      () => transport!.handleRequest(req, res, req.body)
    );
  } catch (error: any) {
    logger.error("[MCP HTTP] Request error:", error);
    if (!res.headersSent) {
      if (isReadUnavailable(error)) return sendReadUnavailable(res, req);
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// Basic redaction helpers for safer debug logs
const SENSITIVE_FIELDS = new Set([
  "token",
  "access_token",
  "accessToken",
  "refresh_token",
  "refreshToken",
  "id_token",
  "idToken",
  "public_token",
  "publicToken",
  "bearer_token",
  "bearerToken",
  "password",
  "secret",
  "api_key",
  "apiKey",
  "client_secret",
  "clientSecret",
  "authorization",
  "Authorization",
  "mnemonic",
  "private_key",
  "privateKey",
]);

function redactHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const clone = { ...headers } as Record<string, unknown>;
  if (clone.authorization) clone.authorization = "[REDACTED]";
  if (clone.Authorization) clone.Authorization = "[REDACTED]";
  // A connection id authenticates on its own at /mcp, so it is a credential.
  for (const key of Object.keys(clone)) {
    if (key.toLowerCase() === "x-connection-id") clone[key] = connectionIdForLog(clone[key]);
  }
  return clone;
}

function redactSensitiveFields(obj: unknown): unknown {
  if (typeof obj === "string" && mayMentionSecretName(obj)) {
    // A JSON-encoded parameter carries the same names one level down.
    try {
      const parsed = JSON.parse(obj) as unknown;
      if (parsed && typeof parsed === "object") return redactSensitiveFields(parsed);
    } catch {
      return obj;
    }
  }
  if (!obj || typeof obj !== "object") {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map(redactSensitiveFields);
  }

  const redacted = { ...(obj as Record<string, unknown>) };
  const secretRow = isSecretRow(redacted);
  for (const key in redacted) {
    const lowerKey = key.toLowerCase();
    if (
      SENSITIVE_FIELDS.has(key) ||
      SENSITIVE_FIELDS.has(lowerKey) ||
      SECRET_FIELD_NAMES.has(lowerKey) ||
      (secretRow && isSecretRowValueKey(key))
    ) {
      redacted[key] = "[REDACTED]";
    } else {
      redacted[key] = redactSensitiveFields(redacted[key]);
    }
  }
  return redacted;
}

function redactEntityReadInput(value: unknown): unknown {
  return exactIdentityRequested(value)
    ? { read_mode: "exact_identity" }
    : redactSensitiveFields(value);
}

function logDebug(event: string, req: express.Request, extra?: Record<string, unknown>): void {
  const safe = {
    method: req.method,
    path: req.path,
    query: redactEntityReadInput(req.query),
    headers: redactHeaders(req.headers as Record<string, unknown>),
    body: redactEntityReadInput(req.body),
    ...(extra ? (redactSensitiveFields(extra) as Record<string, unknown>) : {}),
  };
  // eslint-disable-next-line no-console
  console.debug(formatRequestLogLine("DEBUG", event, safe));
}

function logWarn(event: string, req: express.Request, extra?: Record<string, unknown>): void {
  const safe = {
    method: req.method,
    path: req.path,
    query: redactEntityReadInput(req.query),
    headers: redactHeaders(req.headers as Record<string, unknown>),
    body: redactEntityReadInput(req.body),
    ...(extra ? (redactSensitiveFields(extra) as Record<string, unknown>) : {}),
  };
  // eslint-disable-next-line no-console
  console.warn(formatRequestLogLine("WARN", event, safe));
}

function sanitizeRedirectUriForLog(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

function logError(
  event: string,
  req: express.Request,
  error: unknown,
  extra?: Record<string, unknown>
): void {
  // SECURITY: stacks are gated on development. Production log sinks are often
  // shared with lower-trust consumers; keeping stacks there leaks file paths
  // and internal structure. Operators who need stacks can set
  // NEOTOMA_LOG_STACKS=1. See docs/reports/security_audit_2026_04_22.md S-5.
  const includeStacks =
    config.environment !== "production" ||
    runtimeEnv().NEOTOMA_LOG_STACKS === "1" ||
    runtimeEnv().NEOTOMA_LOG_STACKS === "true";
  const payload = {
    method: req.method,
    path: req.path,
    query: redactEntityReadInput(req.query),
    headers: redactHeaders(req.headers as Record<string, unknown>),
    body: redactEntityReadInput(req.body),
    error:
      error instanceof Error
        ? {
            name: error.name,
            message: error.message,
            ...(includeStacks ? { stack: error.stack } : {}),
          }
        : redactSensitiveFields(error),
    ...(extra ? (redactSensitiveFields(extra) as Record<string, unknown>) : {}),
  };
  // eslint-disable-next-line no-console
  console.error(formatRequestLogLine("ERROR", event, payload));
}

function buildErrorEnvelope(
  errorCode: string,
  message: string,
  details?: Record<string, unknown>,
  traceId?: string
): ErrorEnvelope {
  return {
    error_code: errorCode,
    message,
    details,
    trace_id: traceId,
    timestamp: new Date().toISOString(),
  };
}

function sendError(
  res: express.Response,
  status: number,
  errorCode: string,
  message: string,
  details?: Record<string, unknown>
): express.Response {
  return res.status(status).json(buildErrorEnvelope(errorCode, message, details));
}

/** Seconds a caller should wait before retrying after `ADMISSION_UNAVAILABLE`. */
const ADMISSION_UNAVAILABLE_RETRY_AFTER_SECONDS = 3;
function sendReadUnavailable(res: express.Response, req?: express.Request): express.Response {
  res.setHeader("Retry-After", String(READ_UNAVAILABLE_RETRY_AFTER_SECONDS));
  // `/mcp` answers in JSON-RPC, as the other admission refusals on that route do. Some gates run
  // before the body is parsed, so the request id is echoed only when it is known.
  if (
    req &&
    req.method === "POST" &&
    (req.originalUrl ?? req.path).split("?")[0].startsWith("/mcp")
  ) {
    const id =
      req.body && typeof req.body === "object" ? (req.body as { id?: unknown }).id : undefined;
    return res.status(503).json({
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message: READ_UNAVAILABLE_MESSAGE,
        data: {
          error_code: READ_UNAVAILABLE_CODE,
          retry_after_seconds: READ_UNAVAILABLE_RETRY_AFTER_SECONDS,
        },
      },
      id: id ?? null,
    });
  }
  return sendError(res, 503, READ_UNAVAILABLE_CODE, READ_UNAVAILABLE_MESSAGE, {
    retry_after_seconds: READ_UNAVAILABLE_RETRY_AFTER_SECONDS,
  });
}
const ADMISSION_UNAVAILABLE_MESSAGE =
  "The agent identity on this request could not be checked right now. " +
  "Retry the request unchanged.";

/**
 * True when the request carried a verified AAuth signature whose grant
 * lookup failed (a transient server-side error, not a missing grant) and
 * no Bearer token. Such a request stays refused, but the route gate
 * answers a retryable 503 instead of a "Missing Bearer token" 401.
 */
function isAdmissionLookupFailure(req: express.Request): boolean {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) return false;
  return getAAuthAdmissionFromRequest(req)?.reason === "lookup_failed";
}

function sendAdmissionUnavailable(res: express.Response): express.Response {
  res.setHeader("Retry-After", String(ADMISSION_UNAVAILABLE_RETRY_AFTER_SECONDS));
  return sendError(res, 503, "ADMISSION_UNAVAILABLE", ADMISSION_UNAVAILABLE_MESSAGE, {
    retry_after_seconds: ADMISSION_UNAVAILABLE_RETRY_AFTER_SECONDS,
  });
}

type ZodValidationIssueLike = {
  code?: string;
  message?: string;
  path?: Array<string | number>;
  params?: {
    code?: string;
    hint?: string;
  };
};

function getRelationshipEntityIdFormatIssues(issues: unknown): ZodValidationIssueLike[] {
  if (!Array.isArray(issues)) {
    return [];
  }
  return issues.filter((issue): issue is ZodValidationIssueLike => {
    if (!issue || typeof issue !== "object") {
      return false;
    }
    const params = (issue as ZodValidationIssueLike).params;
    return (
      params?.code === RELATIONSHIP_ENTITY_ID_FORMAT_ISSUE_CODE &&
      params?.hint === RELATIONSHIP_ENTITY_ID_FORMAT_HINT
    );
  });
}

function sendStoreValidationError(res: express.Response, issues: unknown): express.Response {
  const relationshipIdFormatIssues = getRelationshipEntityIdFormatIssues(issues);
  if (relationshipIdFormatIssues.length > 0) {
    return res.status(400).json({
      error: {
        code: "ERR_STORE_RESOLUTION_FAILED",
        message: "Structured store relationship validation failed.",
        issues: relationshipIdFormatIssues.map((issue) => ({
          code: RELATIONSHIP_ENTITY_ID_FORMAT_ISSUE_CODE,
          message: issue.message ?? "Relationship entity id format is invalid.",
          details: {
            path: issue.path ?? [],
          },
          hint: issue.params?.hint ?? RELATIONSHIP_ENTITY_ID_FORMAT_HINT,
        })),
      },
    });
  }
  return sendValidationError(res, issues);
}

/**
 * Lift a structured `hint` off the first Zod issue that carries one.
 *
 * Zod nests custom issue metadata under `params`, so a `ctx.addIssue({ params:
 * { hint } })` lands at `details.issues[].params.hint`. Clients (and the
 * legacy-payload replay harness, per docs/subsystems/errors.md § Tightening-change
 * hint obligation) read the migration hint from the flat `details.hint` slot that
 * every other standard-envelope error uses. Without this lift, a tightening can
 * populate `hint` exactly as the guardrail requires and still be invisible to the
 * gate meant to catch it.
 */
function firstIssueHint(issues: unknown): string | undefined {
  if (!Array.isArray(issues)) return undefined;
  for (const issue of issues) {
    const hint = (issue as { params?: { hint?: unknown } } | null)?.params?.hint;
    if (typeof hint === "string" && hint.length > 0) return hint;
  }
  return undefined;
}

function sendValidationError(res: express.Response, issues: unknown): express.Response {
  const hint = firstIssueHint(issues);
  return res.status(400).json(
    buildErrorEnvelope("VALIDATION_INVALID_FORMAT", "Invalid request payload.", {
      issues,
      ...(hint ? { hint } : {}),
    })
  );
}

// Public health endpoint (no auth)
//
// LIVENESS ONLY. This reads package.json off disk and never touches the
// database, so it returns 200 throughout a total read outage. Do not use it as
// a Fly health check or as a watchdog's healthy verdict — use /ready below.
app.get("/health", (_req, res) => {
  let version = "0.0.0";
  try {
    const pkgPath = path.join(config.projectRoot || process.cwd(), "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as { version?: string };
    version = pkg.version || "0.0.0";
  } catch {
    // fallback
  }
  return res.json({ ok: true, version });
});

// Public readiness endpoint (no auth). This is what Fly's health check hits —
// see the [[http_service.checks]] block in fly.toml.
//
// Unlike /health above, it exercises the real read path and returns 503 when
// the database is unreachable, erroring, or too slow. See
// src/services/readiness.ts for exactly what a passing result does and does
// not prove.
//
// The body also reports checks.storage_write (free-space floor plus a synced
// probe file next to the database). By default that result does not change the
// status code; NEOTOMA_READY_REQUIRE_WRITE=1 makes it. /ready/storage below is
// the check that fails on it. See docs/operations/health_checks.md.
const storageWriteProbe = createStorageWriteProbe({
  dir: path.dirname(config.sqlitePath),
  log: (message) => logger.warn(message),
});

app.get("/ready", async (_req, res) => {
  const response = await composeReadyResponse(
    probeReadiness(db),
    storageWriteProbe.check(),
    storageWriteProbe.config.requireForReady
  );
  if (response.body.checks.database === "failed") {
    logger.warn(`[Ready] database probe failed after ${response.body.latency_ms}ms: read_failed`);
  }
  return res.status(response.status).json(response.body);
});

// Public storage check (no auth): 503 when the probe write or the free-space
// floor fails, 200 otherwise (including when the probe is disabled). Results
// are cached, so request volume cannot become write volume.
app.get("/ready/storage", async (_req, res) => {
  const response = buildStorageReadyResponse(await storageWriteProbe.check());
  return res.status(response.status).json(response.body);
});

// ============================================================================
// Sandbox endpoints
//
// Public-read routes that power the Inspector's /sandbox page at
// sandbox.neotoma.io. These endpoints are mounted regardless of
// NEOTOMA_SANDBOX_MODE so a self-hosted Neotoma can still surface its own
// terms/report forms if operators want to.
// ============================================================================

app.get("/sandbox/terms", (_req, res) => {
  return res.json(getSandboxTermsResponse());
});

// Tight per-IP limiter for /sandbox/report so bots can't flood the forwarder.
const SANDBOX_REPORT_RATE_LIMIT_PER_MIN = Math.max(
  1,
  Number.parseInt(runtimeEnv().NEOTOMA_SANDBOX_REPORT_RATE_LIMIT_PER_MIN || "", 10) || 5
);
const sandboxReportRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: SANDBOX_REPORT_RATE_LIMIT_PER_MIN,
  keyGenerator: (req) => `ip:${ipKeyGenerator(req.ip || "")}`,
  message:
    "Sandbox report rate limit exceeded. Please wait a minute before submitting another report.",
  ...rateLimitOptions,
});

const VALID_REPORT_REASONS: ReadonlyArray<SandboxReportReason> = [
  "abuse",
  "pii_leak",
  "illegal_content",
  "spam",
  "bug",
  "other",
];

app.post("/sandbox/report", sandboxReportRateLimit, async (req, res) => {
  try {
    const body = (req.body ?? {}) as Partial<{
      reason: string;
      description: string;
      entity_id: string;
      url: string;
      reporter_contact: string;
      metadata: Record<string, unknown>;
    }>;

    const reason = body.reason as SandboxReportReason | undefined;
    if (!reason || !VALID_REPORT_REASONS.includes(reason)) {
      return sendError(
        res,
        400,
        "VALIDATION_INVALID_FIELD",
        `reason must be one of: ${VALID_REPORT_REASONS.join(", ")}`
      );
    }
    const description = (body.description ?? "").toString().trim();
    if (!description) {
      return sendError(res, 400, "VALIDATION_MISSING_FIELD", "description is required");
    }

    const submitterIp = req.ip || "";
    const transport = resolveSandboxReportTransport();
    const result = await transport.submit(
      {
        reason,
        description,
        entity_id: body.entity_id,
        url: body.url,
        reporter_contact: body.reporter_contact,
        metadata: body.metadata,
      },
      submitterIp
    );
    return res.json(result);
  } catch (err) {
    logError("SandboxReportSubmit", req, err);
    return sendError(res, 500, "SANDBOX_REPORT_ERROR", (err as Error).message);
  }
});

app.get("/sandbox/report/status", async (req, res) => {
  try {
    const accessToken = (req.query.access_token || "").toString().trim();
    if (!accessToken) {
      return sendError(res, 400, "VALIDATION_MISSING_FIELD", "access_token is required");
    }
    const transport = resolveSandboxReportTransport();
    const result = await transport.status(accessToken);
    return res.json(result);
  } catch (err) {
    const msg = (err as Error).message;
    if (/not found/i.test(msg)) {
      return sendError(res, 404, "NOT_FOUND", msg);
    }
    logError("SandboxReportStatus", req, err);
    return sendError(res, 500, "SANDBOX_REPORT_ERROR", msg);
  }
});

// ============================================================================
// MCP OAuth Endpoints
// ============================================================================

// Initiate MCP OAuth flow
app.post("/mcp/oauth/initiate", oauthInitiateLimit, async (req, res) => {
  try {
    const { client_name, redirect_uri } = req.body ?? {};
    if (client_name !== undefined && typeof client_name !== "string") {
      return sendError(res, 400, "VALIDATION_INVALID_FIELD", "client_name must be a string");
    }
    const connectionId = randomUUID();

    const { initiateOAuthFlow } = await import("./services/mcp_oauth.js");

    // Tunnel preflight: warn when apiBase is localhost but request arrives via tunnel
    if (!isLocalRequest(req) && /^https?:\/\/(localhost|127\.0\.0\.1)/i.test(config.apiBase)) {
      logger.warn(
        `[MCP OAuth] Tunnel request detected but config.apiBase is ${config.apiBase}. ` +
          `OAuth callbacks may fail. Set NEOTOMA_HOST_URL to the tunnel URL or restart the server after the tunnel starts.`
      );
    }

    const frontendBase =
      runtimeEnv().NEOTOMA_FRONTEND_URL || runtimeEnv().FRONTEND_URL || "http://localhost:5195";
    const finalRedirectUri =
      typeof redirect_uri === "string" && redirect_uri.length > 0
        ? redirect_uri
        : config.storageBackend === "local"
          ? `${frontendBase}/oauth`
          : `${config.apiBase}/mcp/oauth/callback`;
    const { isRedirectUriAllowedForTunnel } = await import("./services/mcp_oauth.js");
    if (!isRedirectUriAllowedForTunnel(finalRedirectUri)) {
      return sendError(res, 400, "OAUTH_REDIRECT_URI_INVALID", oauthRedirectRefusal, {
        hint: "Use a supported callback or configure its exact URL in NEOTOMA_OAUTH_TRUSTED_CALLBACK_URLS.",
      });
    }
    const result = await initiateOAuthFlow(connectionId, client_name, finalRedirectUri);

    return res.json({
      ...result,
      ...(Object.prototype.hasOwnProperty.call(req.body ?? {}, "connection_id")
        ? {
            notes: [
              "connection_id was ignored; use the returned connectionId for polling and configuration.",
            ],
          }
        : {}),
    });
  } catch (error: any) {
    logError("MCPOAuthInitiate", req, error);

    // Check if it's a structured OAuthError
    if (error instanceof OAuthError) {
      const oauthError = error as {
        code: string;
        message: string;
        statusCode: number;
        retryable?: boolean;
        details?: Record<string, any>;
      };

      return res.status(oauthError.statusCode).json({
        error_code: oauthError.code,
        error: oauthError.message,
        message: oauthError.message,
        retryable: oauthError.retryable || false,
        details: oauthError.details,
        timestamp: new Date().toISOString(),
        ...(oauthError.code === "OAUTH_CLIENT_REGISTRATION_FAILED" && {
          hint: "Enable 'Allow Dynamic OAuth Apps' in auth server, or set NEOTOMA_OAUTH_CLIENT_ID in .env file",
        }),
      });
    }

    // Fallback for non-OAuth errors
    const isConfigError =
      error.message?.includes("client_id not configured") ||
      error.message?.includes("OAUTH_CLIENT_ID");
    const statusCode = isConfigError ? 400 : 500;

    return res.status(statusCode).json({
      error_code: isConfigError ? "OAUTH_CLIENT_REGISTRATION_FAILED" : "INTERNAL_ERROR",
      error: error.message,
      message: error.message,
      timestamp: new Date().toISOString(),
      ...(isConfigError && {
        hint: "Enable 'Allow Dynamic OAuth Apps' in auth server, or set NEOTOMA_OAUTH_CLIENT_ID in .env file",
      }),
    });
  }
});

// OAuth callback endpoint
app.get("/mcp/oauth/callback", oauthCallbackLimit, async (req, res) => {
  try {
    if (config.storageBackend === "local") {
      return res.status(400).send("Local OAuth callback is disabled. Use /mcp/oauth/local-login.");
    }

    const { code, state } = req.query;

    if (!code || !state || typeof code !== "string" || typeof state !== "string") {
      return res.status(400).send("Missing code or state parameter");
    }

    const { handleOAuthCallback, isDirectClientCallbackUri } =
      await import("./services/mcp_oauth.js");
    const { connectionId, redirectUri, clientState } = await handleOAuthCallback(code, state);

    // If client provided a redirect_uri (Cursor, CLI, or other), send code+state there
    const isLocalCallback = isDirectClientCallbackUri(redirectUri);
    if (isLocalCallback) {
      const params = new URLSearchParams({ code: connectionId, state: clientState ?? state });
      const redirectUrl = `${redirectUri}?${params.toString()}`;
      return res.redirect(redirectUrl);
    }

    // Default: redirect to frontend success page
    const frontendBase =
      runtimeEnv().NEOTOMA_FRONTEND_URL || runtimeEnv().FRONTEND_URL || "http://localhost:5195";
    const successUrl = `${frontendBase}/oauth?connection_id=${encodeURIComponent(connectionId)}&status=success`;
    return res.redirect(successUrl);
  } catch (error: any) {
    logError("MCPOAuthCallback", req, error);

    // Extract structured error information
    let errorCode = "OAUTH_TOKEN_EXCHANGE_FAILED";
    let errorMessage = error.message || "OAuth callback failed";
    let errorDetails: string | undefined;

    if (error instanceof OAuthError) {
      errorCode = error.code;
      errorMessage = error.message;
      if (error.details) {
        errorDetails = JSON.stringify(error.details);
      }
    }

    // Build error URL with structured error information
    const params = new URLSearchParams({
      status: "error",
      error_code: errorCode,
      error: errorMessage,
    });
    if (errorDetails) {
      params.set("error_details", errorDetails);
    }

    const frontendBaseForError =
      runtimeEnv().NEOTOMA_FRONTEND_URL || runtimeEnv().FRONTEND_URL || "http://localhost:5195";
    const errorUrl = `${frontendBaseForError}/oauth?${params.toString()}`;
    return res.redirect(errorUrl);
  }
});

// RFC 8414 authorization endpoint (GET) for Cursor and other OAuth clients
app.get("/mcp/oauth/key-auth", async (req, res) => {
  if (!config.requireKeyForOauth) {
    const nextPath = normalizeOauthNextPath((req.query.next as string | undefined) || undefined);
    return res.redirect(nextPath);
  }

  const nextPath = normalizeOauthNextPath((req.query.next as string | undefined) || undefined);
  if (hasValidOAuthKeySession(req)) {
    return res.redirect(nextPath);
  }

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  const nextPathEscaped = escapeHtml(nextPath);
  const hasBearerFallback = Boolean((runtimeEnv().NEOTOMA_BEARER_TOKEN || "").trim());
  const defaultCredentialMode = hasBearerFallback ? "bearer" : "private_key";
  const googleEnabled = isGoogleSigninEnabled();
  const googleStartHref = `/mcp/oauth/google/start?next=${encodeURIComponent(nextPath)}`;
  return res.send(
    renderOauthPage({
      title: "Authenticate OAuth preflight",
      subtitle: "Choose one credential path below, then continue to complete OAuth authorization.",
      contentHtml: `
      ${
        googleEnabled
          ? `<div class="actions" style="margin-bottom: 1rem;">
        <a class="btn-link" href="${escapeHtml(googleStartHref)}">Sign in with Google</a>
      </div>
      <div class="notice">Signs you in as your own Neotoma user if your Google account's verified email is on this server's approved list. Doesn't require a private key.</div>
      <hr style="margin: 1.5rem 0; border: none; border-top: 1px solid hsl(var(--border));" />`
          : ""
      }
      <form method="post" action="/mcp/oauth/key-auth" id="oauth-key-auth-form">
        <input type="hidden" name="next" value="${nextPathEscaped}" />
        <input type="hidden" name="credential_mode" id="credential_mode" value="${defaultCredentialMode}" />
        <div class="tabs" role="tablist" aria-label="Credential paths">
          ${hasBearerFallback ? `<button type="button" class="tab-btn ${defaultCredentialMode === "bearer" ? "active" : ""}" data-tab="bearer">Bearer token</button>` : ""}
          <button type="button" class="tab-btn ${defaultCredentialMode === "private_key" ? "active" : ""}" data-tab="private_key">Private key hex</button>
          <button type="button" class="tab-btn" data-tab="mnemonic">Mnemonic</button>
        </div>

        <section class="tab-panel ${defaultCredentialMode === "private_key" ? "active" : ""}" data-panel="private_key">
          <div class="row">
            <label for="private_key_hex">Private key hex</label>
            <input id="private_key_hex" name="private_key_hex" type="password" autocomplete="off" />
            <p class="help">Use the same private key configured for this server.</p>
          </div>
        </section>

        <section class="tab-panel" data-panel="mnemonic">
          <div class="row">
            <label for="mnemonic">Mnemonic phrase</label>
            <textarea id="mnemonic" name="mnemonic" autocomplete="off"></textarea>
          </div>
          <div class="row">
            <label for="mnemonic_passphrase">Mnemonic passphrase (optional)</label>
            <input id="mnemonic_passphrase" name="mnemonic_passphrase" type="password" autocomplete="off" />
          </div>
        </section>

        ${
          hasBearerFallback
            ? `<section class="tab-panel ${defaultCredentialMode === "bearer" ? "active" : ""}" data-panel="bearer">
          <div class="row">
            <label for="bearer_token">Bearer token</label>
            <input id="bearer_token" name="bearer_token" type="password" autocomplete="off" />
            <p class="help">Useful for default/local-user setups using <code>NEOTOMA_BEARER_TOKEN</code>.</p>
          </div>
        </section>`
            : ""
        }

        <div class="notice">
          OAuth key preflight is enabled on this server. If you cannot provide key credentials, configure
          <code>NEOTOMA_BEARER_TOKEN</code> and use Bearer auth directly.
        </div>

        <div class="actions">
          <button type="submit">Authenticate and continue</button>
        </div>
      </form>

      <script>
        (function() {
          const form = document.getElementById('oauth-key-auth-form');
          if (!form) return;
          const modeInput = document.getElementById('credential_mode');
          const buttons = Array.from(form.querySelectorAll('.tab-btn'));
          const panels = Array.from(form.querySelectorAll('.tab-panel'));
          function activate(tab) {
            buttons.forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tab));
            panels.forEach((panel) => panel.classList.toggle('active', panel.dataset.panel === tab));
            if (modeInput) modeInput.value = tab;
          }
          buttons.forEach((btn) => {
            btn.addEventListener('click', () => activate(btn.dataset.tab || 'private_key'));
          });
        })();
      </script>
      `,
    })
  );
});

app.post("/mcp/oauth/key-auth", express.urlencoded({ extended: true }), async (req, res) => {
  const nextPath = normalizeOauthNextPath((req.body?.next as string | undefined) || undefined);

  if (!config.requireKeyForOauth) {
    return res.redirect(nextPath);
  }

  const defaultCredentialMode = (runtimeEnv().NEOTOMA_BEARER_TOKEN || "").trim()
    ? "bearer"
    : "private_key";
  const postedMode = ((req.body?.credential_mode as string | undefined) || "").trim();
  const postedBearer = ((req.body?.bearer_token as string | undefined) || "").trim();
  // Robust fallback: if a bearer token was submitted, prioritize bearer validation even if
  // tab state/JS failed to set credential_mode.
  const credentialMode = postedBearer.length > 0 ? "bearer" : postedMode || defaultCredentialMode;
  const result =
    credentialMode === "bearer"
      ? isOauthKeyCredentialValid({ bearerToken: req.body?.bearer_token })
      : credentialMode === "mnemonic"
        ? isOauthKeyCredentialValid({
            mnemonic: req.body?.mnemonic,
            mnemonicPassphrase: req.body?.mnemonic_passphrase,
          })
        : isOauthKeyCredentialValid({
            privateKeyHex: req.body?.private_key_hex,
          });

  if (!result.ok) {
    // A failed sign-in ends any session this browser already holds, rather
    // than leaving it valid behind the error page.
    endOAuthKeySession(req, res);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const retryHref = `/mcp/oauth/key-auth?next=${encodeURIComponent(nextPath)}`;
    return res.status(401).send(
      renderOauthPage({
        title: "Authentication failed",
        subtitle: result.reason || "Unable to validate credentials.",
        contentHtml: `<div class="actions">
          <a class="btn-link secondary" href="${escapeHtml(retryHref)}">Try again</a>
        </div>`,
      })
    );
  }

  setOAuthKeySessionCookie(req, res);
  return res.redirect(nextPath);
});

/**
 * Sign out: end the OAuth key-session on the server and clear its cookie.
 * POST only, so a plain link or image load cannot sign someone out; the
 * cookie's SameSite=Lax already keeps it off cross-site POSTs. Idempotent: a
 * request with no session, or an already-ended one, still gets the cookie
 * cleared and the same response.
 */
app.post("/mcp/oauth/sign-out", (req, res) => {
  endOAuthKeySession(req, res);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.status(200).send(
    renderOauthPage({
      title: "Signed out",
      subtitle: "Your session on this server has ended.",
      contentHtml: `<div class="actions">
          <a class="btn-link secondary" href="/mcp/oauth/key-auth">Sign in again</a>
        </div>`,
    })
  );
});

/**
 * "Sign in with Google" entry point. Additive to, and independent of, the
 * key/mnemonic/bearer credential form above — feature-flagged off unless
 * NEOTOMA_GOOGLE_CLIENT_ID + NEOTOMA_APPROVED_EMAILS are both configured.
 * AUTH-LAYER ONLY: this establishes who the person is (their own user_id
 * via the existing per-email primitive); it does not touch data-sharing or
 * read-scoping.
 */
app.get("/mcp/oauth/google/start", async (req, res) => {
  if (!isGoogleSigninEnabled()) {
    return res.status(404).send("Not found");
  }
  const nextPath = normalizeOauthNextPath((req.query.next as string | undefined) || undefined);
  const nonce = createGoogleSigninNonce(nextPath);
  const redirectUri = `${req.protocol}://${req.get("host") || ""}/mcp/oauth/google/callback`;
  try {
    const authorizeUrl = buildGoogleAuthorizeUrl({ redirectUri, nonce });
    return res.redirect(authorizeUrl);
  } catch (error: any) {
    logError("GoogleOAuthStart", req, error);
    return res.status(500).send(error?.message ?? "Failed to start Google sign-in");
  }
});

app.get("/mcp/oauth/google/callback", async (req, res) => {
  if (!isGoogleSigninEnabled()) {
    return res.status(404).send("Not found");
  }

  const errorParam = (req.query.error as string | undefined)?.trim();
  const code = (req.query.code as string | undefined)?.trim();
  const nonceParam = (req.query.state as string | undefined)?.trim();

  // The pending request this sign-in was started for, once the sign-in link's
  // nonce is read. A failure page uses it to offer a retry that resumes the
  // request instead of a route that needs parameters.
  const nonceEntry = nonceParam ? consumeGoogleSigninNonce(nonceParam) : undefined;
  const resumeNext = nonceEntry ? normalizeOauthNextPath(nonceEntry.next) : undefined;

  const failWith = (subtitle: string) => {
    // Same rule as the key/mnemonic/bearer form: a failed sign-in ends any
    // session this browser already holds.
    endOAuthKeySession(req, res);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const actions: string[] = [];
    if (resumeNext) {
      actions.push(
        `<a class="btn-link" href="/mcp/oauth/google/start?next=${encodeURIComponent(resumeNext)}">Try Google sign-in again</a>`
      );
    }
    if (config.requireKeyForOauth && resumeNext) {
      const keyAuthHref = `/mcp/oauth/key-auth?next=${encodeURIComponent(resumeNext)}`;
      actions.push(
        `<a class="btn-link secondary" href="${escapeHtml(keyAuthHref)}">Back to authentication</a>`
      );
    }
    const contentHtml = actions.length
      ? `<div class="actions">${actions.join("")}</div>`
      : "<p>Start again from your client to request a new connection.</p>";
    return res.status(401).send(
      renderOauthPage({
        title: "Google sign-in failed",
        subtitle,
        contentHtml,
      })
    );
  };

  if (errorParam) {
    logger.warn("[Google OAuth] Callback returned an error", { error: errorParam });
    return failWith("Google sign-in was cancelled or denied.");
  }
  if (!code || !nonceParam) {
    return failWith("Missing code or state from Google callback.");
  }

  if (!nonceEntry) {
    return failWith("This sign-in link has expired or was already used. Please try again.");
  }
  // Same nextPath contract as the key/mnemonic/bearer path above: normalized
  // back to a /mcp/oauth/* path (typically /mcp/oauth/authorize?...), never
  // an external URL.
  const nextPath = resumeNext as string;

  const redirectUri = `${req.protocol}://${req.get("host") || ""}/mcp/oauth/google/callback`;

  try {
    const { idToken } = await exchangeGoogleAuthorizationCode({ code, redirectUri });
    const { email } = await verifyGoogleIdToken(idToken);

    // Resolve the verified email to a stable user_id via the EXISTING per-email
    // primitive (local_auth.ts) — the same primitive createLocalAuthUser /
    // hashEmailToUserId already uses elsewhere. By default this person is
    // admitted as their own isolated user_id, same as any other local-auth user.
    const { createLocalAuthUser } = await import("./services/local_auth.js");
    const { randomBytes } = await import("node:crypto");
    // Password is unused for Google-authenticated users (they never log in
    // with it) — generate an unguessable throwaway so createLocalAuthUser's
    // shared code path is satisfied without weakening any other account.
    const throwawayPassword = randomBytes(32).toString("hex");
    const perEmailUser = await createLocalAuthUser(email, throwawayPassword);

    // Shared-graph opt-in: when NEOTOMA_SHARED_GRAPH_USER_ID is set, an
    // approved teammate (the email already passed the allowlist inside
    // verifyGoogleIdToken) is bound to the shared graph's user_id instead of
    // their isolated per-email one — so the whole allowlisted team, plus the
    // bearer/MCP identity that owns the data, share one populated graph. Unset
    // → isolated per-email behavior (unchanged). See getSharedGraphUserId.
    const sharedGraphUserId = getSharedGraphUserId();
    // A configured-but-rejected value means NEOTOMA_SHARED_GRAPH_USER_ID is set
    // to something unusable (malformed, or the nil UUID). The signer silently
    // falls back to their isolated per-email graph, which looks like an empty
    // team graph rather than an error — so say so once per sign-in.
    if (!sharedGraphUserId && (runtimeEnv().NEOTOMA_SHARED_GRAPH_USER_ID || "").trim()) {
      logWarn("SharedGraphUserIdRejected", req, {
        reason: "not a usable UUID (malformed or nil); falling back to isolated per-email graph",
      });
    }
    const resolvedUserId = sharedGraphUserId ?? perEmailUser.id;

    // Mark this browser session as Google-verified and bound to the resolved
    // user_id, exactly the same OAuth key-session cookie the private-key/
    // mnemonic/bearer path sets. `/mcp/oauth/authorize` -> `/mcp/oauth/
    // local-login` then runs completely unmodified, except local-login now
    // resolves the user via this session instead of always ensureLocalDevUser().
    // Sign-in gets the long session TTL, not the key-entry gate's 15 minutes,
    // and the user binding lives in the same store so it expires with it (#2005).
    //
    // #2228: bind the verified identity ALONGSIDE the graph scope. Previously
    // only `resolvedUserId` was bound, so under shared-graph mode the verified
    // Google email was discarded here and every downstream surface resolved the
    // email from the shared user_id — telling a signed-in teammate they were the
    // graph owner. `graphUserId` still decides which graph is read and written;
    // the identity fields only say who is doing it.
    const sessionToken = setOAuthKeySessionCookie(req, res, SIGN_IN_SESSION_TTL_MS);
    oauthKeySessions.bindUser(sessionToken, {
      graphUserId: resolvedUserId,
      authenticatedUserId: perEmailUser.id,
      authenticatedEmail: email,
    });

    return res.redirect(nextPath);
  } catch (error: any) {
    logError("GoogleOAuthCallback", req, error);
    if (error instanceof GoogleIdTokenError) {
      if (error.code === "EMAIL_NOT_APPROVED") {
        return failWith("Your Google account is not on the approved list for this server.");
      }
      if (error.code === "EMAIL_NOT_VERIFIED") {
        return failWith("Your Google account's email is not verified.");
      }
      return failWith("Google sign-in could not be verified.");
    }
    return failWith(error?.message ?? "Google sign-in failed.");
  }
});

/** Send a browser-facing authorize refusal as plain text, as declared in openapi.yaml. */
function sendAuthorizeRefusal(res: express.Response, status: number, message: string) {
  return res.status(status).type("text/plain").send(message);
}

// RFC 8414 authorization endpoint (GET) for Cursor and other OAuth clients
app.get("/mcp/oauth/authorize", async (req, res) => {
  try {
    const redirect_uri = req.query.redirect_uri as string | undefined;
    const state = req.query.state as string | undefined;
    const code_challenge = req.query.code_challenge as string | undefined;
    const code_challenge_method = req.query.code_challenge_method as string | undefined;
    const client_id = req.query.client_id as string | undefined;
    const dev_stub = req.query.dev_stub as string | undefined;
    logger.info("[MCP OAuth] Authorize request received", {
      client_id: client_id ?? null,
      redirect_uri: sanitizeRedirectUriForLog(redirect_uri),
      has_state: Boolean(state),
      has_pkce: Boolean(code_challenge) && code_challenge_method === "S256",
      host: req.header("host") ?? null,
    });

    if (!redirect_uri) {
      logger.warn("[MCP OAuth] Authorize rejected: missing redirect_uri");
      return sendAuthorizeRefusal(res, 400, "redirect_uri is required");
    }
    if (!state) {
      logger.warn("[MCP OAuth] Authorize rejected: missing state");
      return sendAuthorizeRefusal(res, 400, "state is required");
    }
    const { isOpenAiCustomGptRedirectUri } = await import("./services/mcp_oauth.js");
    const isOpenAiCustomGptRedirect = isOpenAiCustomGptRedirectUri(redirect_uri);
    const hasPkce = code_challenge && code_challenge_method === "S256";

    if (!hasPkce && !isOpenAiCustomGptRedirect) {
      logger.warn("[MCP OAuth] Authorize rejected: missing PKCE for non-OpenAI redirect", {
        redirect_uri: sanitizeRedirectUriForLog(redirect_uri),
      });
      return sendAuthorizeRefusal(
        res,
        400,
        "code_challenge and code_challenge_method=S256 are required"
      );
    }
    {
      const { isRedirectUriAllowedForTunnel } = await import("./services/mcp_oauth.js");
      if (!isRedirectUriAllowedForTunnel(redirect_uri)) {
        logger.warn("[MCP OAuth] Authorize callback did not match the allow-list", {
          trusted_callback_urls_configured: config.oauthTrustedCallbackUrls.length,
        });
        return sendAuthorizeRefusal(res, 400, oauthRedirectRefusal);
      }
    }
    if (config.requireKeyForOauth && !hasValidOAuthKeySession(req)) {
      const nextPath = normalizeOauthNextPath(req.originalUrl);
      return res.redirect(`/mcp/oauth/key-auth?next=${encodeURIComponent(nextPath)}`);
    }
    if (dev_stub === "1" || dev_stub === "true") {
      return sendAuthorizeRefusal(
        res,
        400,
        "dev_stub is disabled. OAuth requires key authentication via /mcp/oauth/key-auth."
      );
    }

    if (config.storageBackend === "local") {
      const { randomUUID } = await import("node:crypto");
      const connectionId = randomUUID();
      const {
        createLocalAuthorizationRequest,
        generatePKCE: generatePKCEFromService,
        OAUTH_CODE_PROVENANCE,
      } = await import("./services/mcp_oauth.js");

      const pkce = hasPkce
        ? undefined
        : (() => {
            const p = generatePKCEFromService();
            return { codeChallenge: p.codeChallenge, codeVerifier: p.codeVerifier };
          })();

      const authRequest = await createLocalAuthorizationRequest({
        connectionId,
        clientId: client_id,
        redirectUri: redirect_uri,
        clientState: state,
        codeChallenge: pkce ? pkce.codeChallenge : (code_challenge as string),
        codeVerifier: pkce?.codeVerifier,
        authorizationCodeProvenance: hasPkce
          ? OAUTH_CODE_PROVENANCE.CLIENT_PKCE
          : OAUTH_CODE_PROVENANCE.OPENAI_CUSTOM_GPT_NO_PKCE,
      });
      // Keep local OAuth redirects on the current origin (tunnel or localhost) even if
      // authRequest.authUrl was built from a different absolute base URL.
      try {
        const parsed = new URL(authRequest.authUrl);
        logger.info("[MCP OAuth] Authorize accepted (local backend)", {
          connection_id: connectionIdForLog(connectionId),
          redirect_uri: sanitizeRedirectUriForLog(redirect_uri),
        });
        return res.redirect(`${parsed.pathname}${parsed.search}`);
      } catch {
        logger.info("[MCP OAuth] Authorize accepted (local backend fallback URL)", {
          connection_id: connectionIdForLog(connectionId),
          redirect_uri: sanitizeRedirectUriForLog(redirect_uri),
        });
        return res.redirect(authRequest.authUrl);
      }
    }

    const { randomUUID } = await import("node:crypto");
    const connectionId = randomUUID();
    const { initiateOAuthFlow, generatePKCE: generatePKCEFromService } =
      await import("./services/mcp_oauth.js");
    const serverPkce = hasPkce
      ? undefined
      : (() => {
          const p = generatePKCEFromService();
          return { codeVerifier: p.codeVerifier, codeChallenge: p.codeChallenge };
        })();
    const result = await initiateOAuthFlow(
      connectionId,
      client_id ?? undefined,
      redirect_uri,
      state,
      serverPkce
    );
    logger.info("[MCP OAuth] Authorize accepted (remote backend)", {
      connection_id: connectionIdForLog(connectionId),
      redirect_uri: sanitizeRedirectUriForLog(redirect_uri),
    });

    return res.redirect(result.authUrl);
  } catch (error: any) {
    logError("MCPOAuthAuthorize", req, error);
    return sendAuthorizeRefusal(res, 500, error.message ?? "Authorization failed");
  }
});

const oauthRedirectRefusal =
  "The supplied redirect_uri, or the default callback when omitted, did not match the callback allow-list. " +
  "The server compares it with the HTTPS origin configured by NEOTOMA_HOST_URL, supported client and loopback URLs, " +
  "built-in hosted callbacks, and exact URLs in NEOTOMA_OAUTH_TRUSTED_CALLBACK_URLS. " +
  "URLs with user information are not accepted; built-in hosted callbacks require HTTPS without an explicit non-default port.";

function sendOauthRestartPage(res: express.Response, status = 400) {
  res.setHeader("Cache-Control", "no-store");
  return res
    .status(status)
    .type("html")
    .send(
      renderOauthPage({
        title: "Connection request unavailable",
        subtitle: "This request is invalid, expired or no longer available in this server process.",
        contentHtml: "<p>Start again from your client to request a new connection.</p>",
      })
    );
}

function sendOauthTryAgainPage(res: express.Response) {
  res.setHeader("Cache-Control", "no-store");
  return res
    .status(503)
    .type("html")
    .send(
      renderOauthPage({
        title: "Connection request could not be checked",
        subtitle: "Nothing was approved.",
        contentHtml:
          "<p>Try again in a moment by reopening this connection request from your client. Nothing is created until you approve it.</p>",
      })
    );
}

function sendOauthOwnerSessionPage(res: express.Response, nextPath: string) {
  res.setHeader("Cache-Control", "no-store");
  const googleHref = `/mcp/oauth/google/start?next=${encodeURIComponent(normalizeOauthNextPath(nextPath))}`;
  const signIn = isGoogleSigninEnabled()
    ? `<div class="actions"><a class="btn-link" href="${escapeHtml(googleHref)}">Sign in with Google</a></div><p>After you sign in, this request continues where it stopped.</p>`
    : "<p>Google sign-in is not configured on this server, so set <code>NEOTOMA_REQUIRE_KEY_FOR_OAUTH=true</code> to enable key authentication, then start again from your client.</p>";
  return res
    .status(400)
    .type("html")
    .send(
      renderOauthPage({
        title: "Sign-in session required",
        subtitle: "NEOTOMA_REQUIRE_KEY_FOR_OAUTH=false does not create an owner session.",
        contentHtml: signIn,
      })
    );
}

function allowOauthFormRedirect(res: express.Response, redirectUri: string): void {
  const target = new URL(redirectUri);
  if (!target.host) return;
  const source = `${target.protocol}//${target.host}${target.pathname.replace(/[;'"\s]/g, (value) => encodeURIComponent(value).replace(/'/g, "%27"))}`;
  const policy = String(res.getHeader("Content-Security-Policy") ?? "form-action 'self'");
  res.setHeader(
    "Content-Security-Policy",
    policy.replace(
      /(^|;)\s*form-action[^;]*/,
      (_match, separator) => `${separator}form-action 'self' ${source}`
    )
  );
}

// Local OAuth confirmation page (local backend only).
app.get("/mcp/oauth/local-login", async (req, res) => {
  if (config.storageBackend !== "local") {
    return res.status(404).send("Not found");
  }

  const state = (req.query.state as string | undefined)?.trim();
  if (!state) {
    return sendOauthRestartPage(res);
  }
  if (config.requireKeyForOauth && !hasValidOAuthKeySession(req)) {
    const nextPath = normalizeOauthNextPath(req.originalUrl);
    return res.redirect(`/mcp/oauth/key-auth?next=${encodeURIComponent(nextPath)}`);
  }

  // When encryption is enabled: OAuth is not supported (MCP handler requires key-derived token)
  if (config.encryption.enabled) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.send(
      renderOauthPage({
        title: "OAuth unavailable with encryption",
        subtitle:
          "When NEOTOMA_ENCRYPTION_ENABLED=true, authenticate with a key-derived Bearer token instead of OAuth.",
        contentHtml: `
          <ol>
            <li>Run <code>neotoma auth mcp-token</code> to generate your token.</li>
            <li>Add header config (for example in <code>.cursor/mcp.json</code>):<br /><code>"headers": { "Authorization": "Bearer &lt;your-token&gt;" }</code></li>
            <li>Remove <code>X-Connection-Id</code> if present.</li>
            <li>Restart your MCP client.</li>
          </ol>
          <div class="actions">
            <a class="btn-link secondary" href="https://github.com/neotoma/neotoma/blob/main/docs/developer/mcp_oauth_troubleshooting.md">MCP OAuth troubleshooting</a>
          </div>
        `,
      })
    );
  }

  if (!hasValidOAuthKeySession(req)) {
    const nextPath = normalizeOauthNextPath(req.originalUrl);
    if (!config.requireKeyForOauth) return sendOauthOwnerSessionPage(res, nextPath);
    return res.redirect(`/mcp/oauth/key-auth?next=${encodeURIComponent(nextPath)}`);
  }
  try {
    const { createLocalAuthorizationConfirmation } = await import("./services/mcp_oauth.js");
    const details = await createLocalAuthorizationConfirmation(
      state,
      readCookie(req, OAUTH_KEY_SESSION_COOKIE)!
    );
    allowOauthFormRedirect(res, details.redirectUri);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.send(
      renderOauthPage({
        title: "Approve connection",
        subtitle: "Confirm access for this client using your signed-in account.",
        contentHtml: `
        <p>Client (self-reported): <strong>${escapeHtml(details.clientName || details.clientId || "Unnamed client")}</strong></p>
        ${details.clientId && details.clientId !== details.clientName ? `<p>Client ID: <code>${escapeHtml(details.clientId)}</code></p>` : ""}
        <p>Redirect: <code>${escapeHtml(details.redirectUri)}</code></p>
        <p>Access: read and write your Neotoma data as your account.</p>
        <form method="post" action="/mcp/oauth/local-login">
          <input type="hidden" name="state" value="${escapeHtml(state)}" />
          <input type="hidden" name="confirmation" value="${escapeHtml(details.confirmation)}" />
          <button type="submit" name="decision" value="approve">Approve this connection</button>
          <button type="submit" name="decision" value="decline">Decline</button>
        </form>
        <p>If you did not expect this request, decline it or close this tab. No access is granted until you approve.</p>
        <p>After approval, return to your client. You can close this tab when the client has connected.</p>`,
      })
    );
  } catch (error: any) {
    if (error?.code === "OAUTH_STATE_UNAVAILABLE") return sendOauthTryAgainPage(res);
    return sendOauthRestartPage(res);
  }
});

app.post("/mcp/oauth/local-login", express.urlencoded({ extended: false }), async (req, res) => {
  if (config.storageBackend !== "local") return res.status(404).send("Not found");
  if (!hasValidOAuthKeySession(req)) {
    const resumePath = "/mcp/oauth/local-login?state=" + encodeURIComponent(req.body?.state ?? "");
    if (!config.requireKeyForOauth) return sendOauthOwnerSessionPage(res, resumePath);
    return res.redirect(`/mcp/oauth/key-auth?next=${encodeURIComponent(resumePath)}`);
  }
  if (config.encryption.enabled)
    return res.status(400).send("OAuth is unavailable with encryption");
  const state = typeof req.body?.state === "string" ? req.body.state : "";
  const confirmation = typeof req.body?.confirmation === "string" ? req.body.confirmation : "";
  try {
    const { consumeLocalAuthorizationConfirmation } = await import("./services/mcp_oauth.js");
    const details = await consumeLocalAuthorizationConfirmation(
      state,
      confirmation,
      readCookie(req, OAUTH_KEY_SESSION_COOKIE)!
    );
    if (req.body?.decision === "decline") {
      const { declineLocalAuthorization } = await import("./services/mcp_oauth.js");
      await declineLocalAuthorization(state);
      res.setHeader("Cache-Control", "no-store");
      return res.type("html").send(
        renderOauthPage({
          title: "Connection declined",
          subtitle: "No connection was created. The client will not be signed in.",
          contentHtml:
            "<p>You can close this tab. To connect later, start again from your client.</p>",
        })
      );
    }
    if (req.body?.decision !== undefined && req.body.decision !== "approve") {
      return sendOauthRestartPage(res);
    }
    allowOauthFormRedirect(res, details.redirectUri);
    res.setHeader("Cache-Control", "no-store");
    // Use the graph scope and identity recorded by the signed-in session.
    const googleIdentity = getGoogleVerifiedIdentity(req);
    const resolvedUserId = googleIdentity?.graphUserId ?? (await ensureLocalDevUser()).id;
    const { completeLocalAuthorization } = await import("./services/mcp_oauth.js");
    const { connectionId, code, redirectUri, clientState } = await completeLocalAuthorization(
      state,
      resolvedUserId,
      undefined,
      {
        authenticatedUserId: googleIdentity?.authenticatedUserId,
        authenticatedEmail: googleIdentity?.authenticatedEmail,
      }
    );
    const frontendBase =
      runtimeEnv().NEOTOMA_FRONTEND_URL || runtimeEnv().FRONTEND_URL || "http://localhost:5195";
    const frontendOauth = `${frontendBase}/oauth`;
    if (redirectUri) {
      if (!clientState && redirectUri.startsWith(frontendOauth)) {
        // The bundled web frontend's own success page — not an OAuth `code`
        // redemption target, so the stable connection_id (for display) is
        // fine here and intentionally different from the `code` param below.
        const successUrl = `${frontendOauth}?connection_id=${encodeURIComponent(connectionId)}&status=success`;
        return res.redirect(successUrl);
      }
      // `code` is the single-use authorization code (see completeLocalAuthorization);
      // it must never be connectionId, which is a stable, reusable handle.
      const params = new URLSearchParams({
        code,
        state: clientState ?? "",
      });
      const target = new URL(redirectUri);
      for (const [key, value] of params) target.searchParams.set(key, value);
      if (!target.host) {
        return res.type("html").send(
          renderOauthPage({
            title: "Connection approved",
            subtitle: "Return to your client to finish connecting.",
            contentHtml: `<a class="btn-link" href="${escapeHtml(target.toString())}">Return to client</a><p>After returning to your client, you can close this tab.</p>`,
          })
        );
      }
      return res.redirect(target.toString());
    }
    return res.redirect(
      `${frontendOauth}?connection_id=${encodeURIComponent(connectionId)}&status=success`
    );
  } catch (error: any) {
    logger.warn("[MCP OAuth] Local confirmation could not be completed", {
      code: error?.code ?? "OAUTH_AUTHORIZATION_FAILED",
    });
    if (error?.code === "OAUTH_STATE_UNAVAILABLE") return sendOauthTryAgainPage(res);
    const status = error?.code === "OAUTH_STATE_INVALID" || error?.statusCode === 400 ? 400 : 401;
    return sendOauthRestartPage(res, status);
  }
});

// RFC 8414 token endpoint (POST) for Cursor and other OAuth clients
app.post(
  "/mcp/oauth/token",
  oauthTokenLimit,
  express.urlencoded({ extended: true }),
  async (req, res) => {
    try {
      const grant_type = req.body?.grant_type;
      const code = req.body?.code;
      const code_verifier = req.body?.code_verifier;
      const refresh_token = req.body?.refresh_token;
      logger.info("[MCP OAuth] Token request received", {
        grant_type: grant_type ?? null,
        has_code: typeof code === "string" && code.length > 0,
        code_hint: typeof code === "string" ? code.slice(0, 8) : null,
        has_code_verifier: typeof code_verifier === "string" && code_verifier.length > 0,
        has_refresh_token: typeof refresh_token === "string" && refresh_token.length > 0,
        host: req.header("host") ?? null,
      });

      if (grant_type !== "authorization_code" && grant_type !== "refresh_token") {
        logger.warn("[MCP OAuth] Token rejected: unsupported grant_type", {
          grant_type: grant_type ?? null,
        });
        return res.status(400).json({
          error: "unsupported_grant_type",
          error_description: "Only authorization_code and refresh_token are supported",
        });
      }
      if (grant_type === "refresh_token") {
        if (!refresh_token || typeof refresh_token !== "string") {
          logger.warn("[MCP OAuth] Token refresh rejected: missing refresh_token");
          return res
            .status(400)
            .json({ error: "invalid_request", error_description: "refresh_token is required" });
        }

        const { refreshAccessToken } = await import("./services/mcp_oauth.js");
        const token = await refreshAccessToken(refresh_token);
        logger.info("[MCP OAuth] Token refreshed", {
          has_refresh_token: Boolean((token as { refresh_token?: string }).refresh_token),
        });

        res.setHeader("Content-Type", "application/json");
        return res.json(token);
      }
      if (!code || typeof code !== "string") {
        logger.warn("[MCP OAuth] Token rejected: missing code");
        return res
          .status(400)
          .json({ error: "invalid_request", error_description: "code is required" });
      }
      const { getTokenResponseForConnection } = await import("./services/mcp_oauth.js");
      const token = await getTokenResponseForConnection(
        code,
        typeof code_verifier === "string" && code_verifier.length > 0 ? code_verifier : undefined
      );
      logger.info("[MCP OAuth] Token issued", {
        code_hint: code.slice(0, 8),
        has_refresh_token: Boolean((token as { refresh_token?: string }).refresh_token),
      });

      res.setHeader("Content-Type", "application/json");
      return res.json(token);
    } catch (error: any) {
      logError("MCPOAuthToken", req, error);
      return res.status(400).json({
        error: "invalid_grant",
        error_description: error.message ?? "Token exchange failed",
      });
    }
  }
);

// RFC 7591 Dynamic Client Registration (for Cursor and other MCP clients)
app.post("/mcp/oauth/register", oauthRegisterLimit, async (req, res) => {
  try {
    const body = req.body as { redirect_uris?: string[]; client_name?: string; scope?: string };
    if (!body || typeof body !== "object") {
      return res.status(400).json({
        error: "invalid_request",
        error_description: "Request body must be JSON object with redirect_uris",
      });
    }
    const { handleDynamicRegistration } = await import("./services/mcp_oauth.js");
    const reg = await handleDynamicRegistration({
      redirect_uris: body.redirect_uris ?? [],
      client_name: body.client_name,
      scope: body.scope,
    });
    res.setHeader("Content-Type", "application/json");
    return res.status(201).json(reg);
  } catch (error: any) {
    logError("MCPOAuthRegister", req, error);
    if (error instanceof OAuthError) {
      const oauth = error as { code?: string; message?: string; statusCode?: number };
      const status = oauth.statusCode ?? 400;
      const code =
        oauth.code === "OAUTH_INVALID_REDIRECT_URI"
          ? "invalid_redirect_uri"
          : status >= 500
            ? "server_error"
            : "invalid_client_metadata";
      return res.status(status).json({
        error: code,
        error_description: oauth.message ?? "Registration failed",
      });
    }
    return res.status(400).json({
      error: "invalid_client_metadata",
      error_description: error.message ?? "Dynamic client registration failed",
    });
  }
});

// Get connection status
app.get("/mcp/oauth/status", async (req, res) => {
  try {
    const { connection_id, grant_id } = req.query;

    for (const [name, value] of [
      ["connection_id", connection_id],
      ["grant_id", grant_id],
    ] as const) {
      if (value !== undefined && typeof value !== "string") {
        return sendError(res, 400, "VALIDATION_INVALID_FIELD", `${name} must be a single value`);
      }
    }
    // Count supplied keys, not truthy values: an empty value is still a supplied key.
    if ((connection_id !== undefined ? 1 : 0) + (grant_id !== undefined ? 1 : 0) !== 1) {
      return sendError(
        res,
        400,
        "VALIDATION_MISSING_FIELD",
        "Provide exactly one of connection_id or grant_id"
      );
    }

    const { getConnectionStatus, getScopedGrantStatus, isScopedConnectionIdentifier } =
      await import("./services/mcp_oauth.js");
    const { isCanonicalGrantId } = await import("./services/scoped_read_connection.js");
    if (typeof grant_id === "string") {
      if (!isCanonicalGrantId(grant_id)) {
        return sendError(
          res,
          400,
          "VALIDATION_INVALID_FIELD",
          "grant_id is not a valid grant identifier"
        );
      }
      const status = await getScopedGrantStatus(grant_id);
      return res.json({ status, grant_id });
    }
    if (typeof connection_id !== "string" || connection_id.length === 0) {
      return sendError(res, 400, "VALIDATION_INVALID_FIELD", "connection_id must not be empty");
    }
    if (await isScopedConnectionIdentifier(connection_id)) {
      return sendError(res, 400, "VALIDATION_INVALID_FIELD", "Use grant_id for this status lookup");
    }
    const status = await getConnectionStatus(connection_id);

    return res.json({ status, connection_id });
  } catch (error: any) {
    logError("MCPOAuthStatus", req, error);
    return sendError(res, 500, "DB_QUERY_FAILED", error.message);
  }
});

// List user's MCP connections (authenticated)
/**
 * A grant operation needs a verified signature from the instance operator's own key. The operator
 * declares those keys in `NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS` (a comma-separated list of
 * RFC 7638 thumbprints). The verified signer's thumbprint must be on it; the broader
 * `operator_attested` tier means the operator vouches for a key, not that the signer is the
 * operator, so it does not qualify, and neither does any other tier. With no list configured, every
 * request is refused.
 */
export function hasOperatorSigner(req: express.Request): boolean {
  const decision = getAttributionDecisionFromRequest(req);
  if (decision?.signature_present !== true || decision.signature_verified !== true) return false;
  const thumbprint = getAAuthContextFromRequest(req)?.thumbprint?.trim();
  if (!thumbprint) return false;
  const declared = (runtimeEnv().NEOTOMA_SCOPED_GRANT_OPERATOR_THUMBPRINTS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  return declared.includes(thumbprint);
}

// Issuance remains disabled in released builds until the scoped read surfaces ship.
app.post("/mcp/oauth/scoped-grants", async (req, res) => {
  try {
    await assertNoScopedCredentialInRequest(req);
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer "))
      return sendError(res, 401, "AUTH_REQUIRED", "Authorization header required");
    const { validateOwnerSessionToken } = await import("./services/mcp_auth.js");
    let userId: string;
    try {
      ({ userId } = await validateOwnerSessionToken(header.substring(7)));
    } catch {
      return sendError(res, 401, "AUTH_INVALID", "Invalid or expired token");
    }
    if (!hasOperatorSigner(req)) {
      return sendError(
        res,
        403,
        "AUTH_SCOPED_READ_NOT_PERMITTED",
        "Verified operator signer required"
      );
    }
    if (runtimeEnv().NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED !== "1") {
      return sendError(
        res,
        403,
        "AUTH_SCOPED_READ_NOT_PERMITTED",
        "Scoped grant issuance is disabled"
      );
    }
    const { allowed_entity_types, duration_days } = req.body ?? {};
    if (
      !Array.isArray(allowed_entity_types) ||
      allowed_entity_types.length === 0 ||
      (duration_days !== undefined &&
        (!Number.isInteger(duration_days) || duration_days < 1 || duration_days > 90))
    ) {
      return sendError(
        res,
        400,
        "VALIDATION_INVALID_FIELD",
        "A registered type allowlist and duration of at most 90 days are required"
      );
    }
    const { issueScopedReadGrant } = await import("./services/mcp_oauth.js");
    const grant = await issueScopedReadGrant(userId, allowed_entity_types, duration_days);
    return res.status(201).json(grant);
  } catch (error) {
    if (error instanceof ScopedGrantRequestError)
      return sendError(res, 400, "VALIDATION_INVALID_FIELD", error.message);
    if (error instanceof ScopedReadNotPermittedError)
      return sendError(res, 403, error.code, error.message);
    if (error instanceof ScopedConnectionInvalidError)
      return sendError(res, 401, "AUTH_INVALID", "Invalid or expired token");
    logError("MCPOAuthIssueScopedGrant", req, error);
    return sendError(res, 500, "DB_QUERY_FAILED", "Scoped grant issuance failed");
  }
});

app.delete("/mcp/oauth/scoped-grants/:grant_id", async (req, res) => {
  try {
    await assertNoScopedCredentialInRequest(req);
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer "))
      return sendError(res, 401, "AUTH_REQUIRED", "Authorization header required");
    const { validateOwnerSessionToken } = await import("./services/mcp_auth.js");
    let userId: string;
    try {
      ({ userId } = await validateOwnerSessionToken(header.substring(7)));
    } catch {
      return sendError(res, 401, "AUTH_INVALID", "Invalid or expired token");
    }
    if (!hasOperatorSigner(req))
      return sendError(
        res,
        403,
        "AUTH_SCOPED_READ_NOT_PERMITTED",
        "Verified operator signer required"
      );
    const { revokeScopedReadGrant } = await import("./services/mcp_oauth.js");
    await revokeScopedReadGrant(req.params.grant_id, userId);
    return res.json({ success: true });
  } catch (error) {
    if (error instanceof ScopedGrantRequestError)
      return sendError(res, 400, "VALIDATION_INVALID_FIELD", error.message);
    if (
      error instanceof ScopedGrantNotFoundError ||
      error instanceof ScopedGrantAlreadyRevokedError
    )
      return sendError(res, 404, "NOT_FOUND", "Scoped grant not found or already revoked");
    if (error instanceof ScopedReadNotPermittedError)
      return sendError(res, 403, error.code, error.message);
    if (error instanceof ScopedConnectionInvalidError)
      return sendError(res, 401, "AUTH_INVALID", "Invalid or expired token");
    logError("MCPOAuthRevokeScopedGrant", req, error);
    return sendError(res, 500, "DB_QUERY_FAILED", "Scoped grant revocation failed");
  }
});

app.get("/mcp/oauth/connections", async (req, res) => {
  try {
    await assertNoScopedCredentialInRequest(req);
    // Extract bearer token
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return sendError(res, 401, "AUTH_REQUIRED", "Authorization header required");
    }

    const token = authHeader.substring(7);

    // Validate token and get user
    const { validateOwnerSessionToken } = await import("./services/mcp_auth.js");
    const { userId } = await validateOwnerSessionToken(token);

    // List connections
    const { listConnections, ConnectionInventoryInvalidError } =
      await import("./services/mcp_oauth.js");
    let connections;
    try {
      connections = await listConnections(userId);
    } catch (inventoryError) {
      // A malformed stored record is a server-side data problem, not a permission refusal: the
      // operator's credentials are valid, so say the inventory is unavailable.
      if (inventoryError instanceof ConnectionInventoryInvalidError) {
        logError("MCPOAuthListConnections", req, inventoryError);
        return sendError(res, 500, "DB_QUERY_FAILED", inventoryError.message);
      }
      throw inventoryError;
    }

    return res.json({ connections });
  } catch (error: any) {
    if (error instanceof ScopedReadNotPermittedError) {
      return sendError(res, 403, error.code, error.message);
    }
    if (error instanceof ScopedConnectionInvalidError) {
      return sendError(res, 401, "AUTH_INVALID", "Invalid or expired token");
    }
    logError("MCPOAuthListConnections", req, error);
    return sendError(res, 401, "AUTH_INVALID", "Invalid or expired token");
  }
});

// Revoke MCP connection (authenticated)
app.delete("/mcp/oauth/connections/:connection_id", async (req, res) => {
  try {
    await assertNoScopedCredentialInRequest(req);
    // Extract bearer token
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return sendError(res, 401, "AUTH_REQUIRED", "Authorization header required");
    }

    const token = authHeader.substring(7);
    const { connection_id } = req.params;

    // Validate token and get user
    const { validateOwnerSessionToken } = await import("./services/mcp_auth.js");
    const { userId } = await validateOwnerSessionToken(token);

    // Revoke connection
    const { revokeConnection } = await import("./services/mcp_oauth.js");
    await revokeConnection(connection_id, userId);

    return res.json({ success: true });
  } catch (error: any) {
    if (error instanceof ScopedReadNotPermittedError) {
      return sendError(res, 403, error.code, error.message);
    }
    if (error instanceof ScopedConnectionInvalidError) {
      return sendError(res, 401, "AUTH_INVALID", "Invalid or expired token");
    }
    if (error instanceof OrdinaryConnectionNotFoundError) {
      return sendError(res, 404, "NOT_FOUND", "Connection not found");
    }
    logError("MCPOAuthRevokeConnection", req, error);
    return sendError(res, 500, "DB_QUERY_FAILED", error.message);
  }
});

// Get OAuth authorization details (proxy to avoid CORS)
// This endpoint proxies requests to OAuth 2.1 Server to avoid CORS issues
app.get("/mcp/oauth/authorization-details", async (req, res) => {
  logger.info(
    `[MCP OAuth] Authorization details request: authorization_id=${req.query.authorization_id}`
  );
  try {
    await assertNoScopedCredentialInRequest(req);
    // Extract bearer token
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return sendError(res, 401, "AUTH_REQUIRED", "Authorization header required");
    }

    const token = authHeader.substring(7);
    const { authorization_id } = req.query;

    if (!authorization_id || typeof authorization_id !== "string") {
      return sendError(res, 400, "VALIDATION_MISSING_FIELD", "authorization_id is required");
    }

    // Validate token and get user (ensures user is authenticated)
    const { validateOwnerSessionToken } = await import("./services/mcp_auth.js");
    await validateOwnerSessionToken(token);

    const db = await getDb();
    const stateData = (await db
      .prepare("SELECT redirect_uri FROM mcp_oauth_state WHERE state = ?")
      .get(authorization_id)) as { redirect_uri?: string } | undefined;

    if (!stateData?.redirect_uri) {
      return res.status(404).json({
        error: "Authorization not found",
        error_description:
          "The authorization_id has expired or is invalid. Please try the OAuth flow again.",
      });
    }

    return res.json({
      id: authorization_id,
      status: "approved",
      client_id: "local_mcp_oauth_client",
      redirect_uri: stateData.redirect_uri,
    });
  } catch (error: any) {
    if (error instanceof ScopedReadNotPermittedError) {
      return sendError(res, 403, error.code, error.message);
    }
    if (error instanceof ScopedConnectionInvalidError) {
      return sendError(res, 401, "AUTH_INVALID", "Invalid or expired token");
    }
    logError("MCPOAuthAuthorizationDetails", req, error);
    return sendError(res, 500, "DB_QUERY_FAILED", error.message);
  }
});

// Dev-only endpoint to sign in as a specific user (for development/testing)
app.post("/auth/dev-signin", async (req, res) => {
  // Only allow in development mode
  if (config.environment !== "development") {
    return sendError(res, 403, "FORBIDDEN", "Dev signin only available in development mode");
  }
  return sendError(res, 403, "FORBIDDEN", "Dev signin endpoint is disabled in local-only mode");
});

type UserPrincipal = {
  kind: "user";
  userId: string;
};

type GuestPrincipal = {
  kind: "guest";
  guestId: GuestIdentity;
  agentIdentity?: AgentIdentity | null;
  accessToken?: string;
};

type RoutePrincipal = UserPrincipal | GuestPrincipal;

function requestPrincipal(req: express.Request): RoutePrincipal | undefined {
  return (req as express.Request & { principal?: RoutePrincipal }).principal;
}

function stampUserPrincipal(req: express.Request, userId: string): void {
  (req as any).authenticatedUserId = userId;
  (req as express.Request & { principal?: RoutePrincipal }).principal = {
    kind: "user",
    userId,
  };
}

/**
 * Records that the request signed in as the local dev user through the
 * loopback no-token path (no Bearer token). `getAuthenticatedUserId`
 * honours a caller-supplied `user_id` only for requests carrying this mark
 * (or when `NEOTOMA_ALLOW_DEV_USER_ID_OVERRIDE=1`). Every token-based path
 * leaves it unset.
 */
function markLocalNoTokenSignIn(req: express.Request): void {
  (req as express.Request & { localNoTokenSignIn?: boolean }).localNoTokenSignIn = true;
}

/**
 * Whether a caller-supplied `user_id` may replace the local dev user for this
 * request: only for a loopback request that signed in without a token, outside
 * production, unless `NEOTOMA_ALLOW_DEV_USER_ID_OVERRIDE=1` is set.
 */
function devUserIdOverrideAllowed(req: express.Request): boolean {
  if (runtimeEnv().NEOTOMA_ALLOW_DEV_USER_ID_OVERRIDE === "1") return true;
  const localNoToken =
    (req as express.Request & { localNoTokenSignIn?: boolean }).localNoTokenSignIn === true;
  return localNoToken && !isProductionEnvironment();
}

function stampGuestPrincipal(req: express.Request, principal: GuestPrincipal): void {
  (req as express.Request & { principal?: RoutePrincipal }).principal = principal;
}

function guestAccessTokenFromRequest(req: express.Request): string | undefined {
  const explicitToken = explicitGuestAccessTokenFromRequest(req);
  if (explicitToken) return explicitToken;

  const headerAuth = (req.headers.authorization || req.headers.Authorization || "") as string;
  if (headerAuth.startsWith("Bearer ")) {
    const token = headerAuth.slice("Bearer ".length).trim();
    if (token) return token;
  }
  return undefined;
}

function explicitGuestAccessTokenFromRequest(req: express.Request): string | undefined {
  const queryToken = req.query.access_token;
  if (typeof queryToken === "string" && queryToken.trim()) return queryToken.trim();
  const body = req.body as { access_token?: unknown; guest_access_token?: unknown } | undefined;
  if (typeof body?.guest_access_token === "string" && body.guest_access_token.trim()) {
    return body.guest_access_token.trim();
  }
  if (typeof body?.access_token === "string" && body.access_token.trim()) {
    return body.access_token.trim();
  }
  return undefined;
}

/**
 * Static path segments under `/entities/` that are routes in their own right,
 * not entity ids. The `/entities/:id` family of guest-eligible reads must never
 * treat these as an id (issue #2208): `/entities/duplicates` matched the
 * `:id`-shaped guest regex below, so a guest principal could be stamped onto a
 * route whose handler calls `getAuthenticatedUserId()` and 500s.
 *
 * Keep in sync with the `app.get("/entities/<segment>")` registrations. The
 * boot-time assertion in `assertNoShadowedRoutes()` fails the process if a new
 * static `/entities/*` route is added without being registered ahead of
 * `/entities/:id`, which is the other half of this invariant.
 */
export const RESERVED_ENTITY_PATH_SEGMENTS = new Set(["duplicates", "merge", "split", "query"]);

/** Exported for unit tests: routes where guest (AAuth / guest token) may be stamped before handlers run. */
export function routeAcceptsGuestPrincipal(req: Pick<express.Request, "method" | "path">): boolean {
  const path = req.path;
  if (
    req.method === "POST" &&
    (path === "/issues/submit" ||
      path === "/api/issues/submit" ||
      path === "/issues/status" ||
      path === "/api/issues/status" ||
      path === "/issues/add_message" ||
      path === "/api/issues/add_message" ||
      path === "/subscribe" ||
      path === "/unsubscribe" ||
      path === "/list_subscriptions" ||
      path === "/get_subscription_status")
  ) {
    return true;
  }
  if (req.method === "GET") {
    if (path === "/events/stream") return true;
    return routeIsEntityDetailRead(req);
  }
  return false;
}

/**
 * GET /entities/:id and its /observations, /relationships and /html reads. A
 * guest principal is stamped on all of them so the answer is uniform; the
 * handlers of /observations and /relationships then refuse it
 * (`refuseGuestEntityListRead`), and an admitted agent with no guest token
 * reads all of them as its grant owner (`maybeStampAdmittedEntityReader`).
 */
function routeIsEntityDetailRead(req: Pick<express.Request, "method" | "path">): boolean {
  if (req.method !== "GET") return false;
  const match = /^\/entities\/([^/]+)(?:\/(?:observations|relationships|html))?$/.exec(req.path);
  if (!match) return false;
  // Fail closed: a reserved static segment is a route, not an entity id, so it
  // is not guest-eligible unless it is explicitly listed as such above.
  return !RESERVED_ENTITY_PATH_SEGMENTS.has(match[1]);
}

/**
 * Stronger AAuth Admission: when the request carries a verified AAuth identity
 * that the admission middleware resolved to an active `agent_grant`, stamp the
 * grant owner as the user principal. The admission middleware has already set
 * `req.authenticatedUserId`; it must still match, so a later auth step that
 * replaced it is never overridden here.
 */
function stampAdmittedAAuthPrincipal(req: express.Request): boolean {
  const admission = getAAuthAdmissionFromRequest(req);
  if (
    !admission?.admitted ||
    !admission.user_id ||
    (req as any).authenticatedUserId !== admission.user_id
  ) {
    return false;
  }
  stampUserPrincipal(req, admission.user_id);
  setRequestAuthMethod(req, "aauth_admitted");
  logger.info(
    `[Auth] ${req.method} ${req.path} auth_method=aauth_admitted user_id=${admission.user_id} grant_id=${admission.grant_id ?? "?"}`
  );
  return true;
}

/**
 * An admitted agent reading an entity with no guest token reads as its grant
 * owner, the same as on POST /entities/query, and not as a guest. Without this
 * the no-Bearer branches stamp it as a guest first (it is signed, so it has a
 * thumbprint), and the entity type's guest access policy then refuses it.
 *
 * A request that presents a guest token (as `access_token` or as a Bearer) is
 * left to the guest path and judged by that token. Issue, subscription and
 * event-stream routes are not entity reads and keep their guest handling.
 * Sandbox mode keeps its own per-thumbprint attribution.
 */
function maybeStampAdmittedEntityReader(req: express.Request): boolean {
  if (!routeIsEntityDetailRead(req)) return false;
  if (isSandboxMode()) return false;
  if (guestAccessTokenFromRequest(req)) return false;
  return stampAdmittedAAuthPrincipal(req);
}

/**
 * Exported for unit tests: the two issue-write routes that extend local-loopback
 * trust to unauthenticated requests. A local request to `/issues/submit` or
 * `/issues/add_message` with no `Authorization: Bearer` header falls through to
 * the local dev user — the same offline-developer trust the entity-read routes
 * already grant (see `resolveGuestUserId`). This is the ONLY place that trust is
 * widened; every other route still requires a Bearer token, and remote requests
 * (non-loopback / untrusted XFF) get AUTH_REQUIRED on these routes too.
 */
export function routeAllowsLocalIssueWriteFallback(
  req: Pick<express.Request, "method" | "path">
): boolean {
  const path = req.path;
  return (
    req.method === "POST" &&
    (path === "/issues/submit" ||
      path === "/api/issues/submit" ||
      path === "/issues/add_message" ||
      path === "/api/issues/add_message")
  );
}

/** Exported for unit tests: guest-capable routes that mutate state and should consume a guest write-rate budget. */
export function routeConsumesGuestWriteBudget(
  req: Pick<express.Request, "method" | "path">
): boolean {
  const path = req.path;
  return (
    req.method === "POST" &&
    (path === "/issues/submit" ||
      path === "/api/issues/submit" ||
      path === "/issues/add_message" ||
      path === "/api/issues/add_message" ||
      path === "/subscribe" ||
      path === "/unsubscribe")
  );
}

/** Exported for unit tests: guest-rate-limit key precedence is thumbprint -> guest token -> IP. */
export function guestWriteRateLimitKey(req: express.Request): string {
  const principal = requestPrincipal(req);
  if (principal?.kind === "guest") {
    const thumbprint = principal.guestId.thumbprint?.trim();
    if (thumbprint) {
      return `guest-thumbprint:${thumbprint}`;
    }
    const accessToken = principal.accessToken ?? principal.guestId.accessToken;
    if (typeof accessToken === "string" && accessToken.trim()) {
      return `guest-token:${hashGuestAccessToken(accessToken.trim()).slice(0, 16)}`;
    }
  }
  return `ip:${ipKeyGenerator(req.ip || "")}`;
}

const guestWriteRateLimitMiddleware = rateLimit({
  windowMs: 60 * 1000,
  max: GUEST_WRITE_RATE_LIMIT_PER_MIN,
  keyGenerator: guestWriteRateLimitKey,
  message: "Guest write rate limit exceeded, please slow down",
  ...rateLimitOptions,
});

function guestWriteRateLimit(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): void {
  if (!routeConsumesGuestWriteBudget(req)) return next();
  if (requestPrincipal(req)?.kind !== "guest") return next();
  void guestWriteRateLimitMiddleware(req, res, next);
}

/**
 * Issue *submission* is the one route a third party may reach with no identity
 * at all: the guest access token is minted BY the submit, so requiring one to
 * perform it is a chicken-and-egg that closes the inbox to first contact.
 *
 * Deliberately submit-only. `add_message` stays authenticated: by the time a
 * reporter has a thread to append to, they hold the token returned by their
 * submit, so anonymity buys nothing there — and letting an unidentified caller
 * write into an existing thread is a strictly wider blast radius than letting
 * them open a new one. The token is what proves "I opened this thread".
 */
export function routeAcceptsAnonymousIssueSubmit(
  req: Pick<express.Request, "method" | "path">
): boolean {
  return (
    req.method === "POST" && (req.path === "/issues/submit" || req.path === "/api/issues/submit")
  );
}

function buildAnonymousGuestPrincipal(): GuestPrincipal {
  return { kind: "guest", guestId: {}, agentIdentity: null, accessToken: undefined };
}

function buildGuestPrincipalFromRequest(req: express.Request): GuestPrincipal | null {
  const agentIdentity = getCurrentAgentIdentity();
  const accessToken = guestAccessTokenFromRequest(req);
  const guestId: GuestIdentity = {
    thumbprint: agentIdentity?.thumbprint,
    sub: agentIdentity?.sub,
    iss: agentIdentity?.iss,
    accessToken,
  };
  if (!guestId.thumbprint && !guestId.accessToken) {
    return null;
  }
  return {
    kind: "guest",
    guestId,
    agentIdentity,
    accessToken,
  };
}

async function maybeStampGuestPrincipal(req: express.Request): Promise<boolean> {
  if (!routeAcceptsGuestPrincipal(req)) return false;
  const guestPrincipal = buildGuestPrincipalFromRequest(req);
  if (!guestPrincipal) {
    // No AAuth signature and no guest token: for issue submission this is the
    // NORMAL first contact from a third party's agent, since the token is an
    // OUTPUT of the submit rather than a precondition for it (#1953). Remains
    // the operator's switch — NEOTOMA_ACCESS_POLICY_ISSUE=closed shuts it.
    if (!routeAcceptsAnonymousIssueSubmit(req)) return false;
    const { resolveAccessPolicy } = await import("./services/access_policy.js");
    const mode = await resolveAccessPolicy("issue");
    if (mode !== "submit_only" && mode !== "submitter_scoped" && mode !== "open") {
      return false;
    }
    stampGuestPrincipal(req, buildAnonymousGuestPrincipal());
    return true;
  }

  // The presented token is validated by the route's guest resolver, which
  // answers an invalid token with 401 GUEST_TOKEN_INVALID whether it arrived
  // as `access_token` or as `Authorization: Bearer`.
  stampGuestPrincipal(req, guestPrincipal);
  return true;
}

async function resolveRoutePrincipal(
  req: express.Request,
  accept: ReadonlyArray<RoutePrincipal["kind"]>
): Promise<RoutePrincipal> {
  if (accept.includes("guest") && explicitGuestAccessTokenFromRequest(req)) {
    const guestPrincipal = buildGuestPrincipalFromRequest(req);
    if (guestPrincipal) {
      stampGuestPrincipal(req, guestPrincipal);
      return guestPrincipal;
    }
  }

  const existing = requestPrincipal(req);
  if (existing && accept.includes(existing.kind)) return existing;

  if (accept.includes("guest")) {
    const guestPrincipal = buildGuestPrincipalFromRequest(req);
    if (guestPrincipal && (await maybeStampGuestPrincipal(req))) {
      return requestPrincipal(req) as GuestPrincipal;
    }
  }

  if (accept.includes("user")) {
    // Local-loopback trust for the two issue-write routes: a local request with
    // no Bearer token resolves to the local dev user instead of failing
    // AUTH_REQUIRED. This mirrors the existing local fallback in
    // `resolveGuestUserId` and keeps `neotoma issues create` working offline
    // (gh-CLI auth alone does not configure a Neotoma Bearer token). Scoped as
    // narrowly as possible: ONLY these routes, ONLY local requests, ONLY when
    // no Bearer header is present — remote/Bearer requests fall through to the
    // normal `getAuthenticatedUserId` gate below.
    const headerAuth = (req.headers.authorization || req.headers.Authorization || "") as string;
    if (
      routeAllowsLocalIssueWriteFallback(req) &&
      isLocalRequest(req) &&
      !headerAuth.startsWith("Bearer ")
    ) {
      const userId = _localSandboxActive
        ? (await ensureLocalSandboxUser()).id
        : (await ensureLocalDevUser()).id;
      // Stamp the principal so a later `getAuthenticatedUserId` in the handler
      // resolves the same local user without re-tripping the missing-Bearer gate.
      stampUserPrincipal(req, userId);
      if (!_localSandboxActive) markLocalNoTokenSignIn(req);
      return { kind: "user", userId };
    }

    const userId = await getAuthenticatedUserId(
      req,
      ((req.body as { user_id?: string } | undefined)?.user_id ??
        (req.query.user_id as string | undefined)) as string | undefined
    );
    return { kind: "user", userId };
  }

  throw new Error("Not authenticated - route does not accept the resolved principal");
}

/**
 * Derive a userId for a guest principal from the validated token grant.
 *
 * Resolution order:
 *   1. `(req as any).authenticatedUserId` — set by earlier auth middleware
 *      (covers the rare case where user-level auth was stamped before the
 *      guest branch).
 *   2. The `user_id` stored on the `guest_access_token` entity that matches
 *      the guest's access token. This is the owner who generated the token.
 *   3. Local-only fallback: when the request originates from localhost and
 *      does not carry a Bearer token, use the local dev user. This keeps
 *      local-only developer flows working without a real token grant.
 *
 * Returns `null` for non-guest principals so callers can fall through to
 * `getAuthenticatedUserId`. Throws for remote/hosted guests that cannot
 * be resolved — prevents silent mis-attribution.
 */
export async function resolveGuestUserId(
  req: express.Request,
  principal: RoutePrincipal
): Promise<string | null> {
  if (principal.kind !== "guest") return null;

  const authenticatedUserId = (req as any).authenticatedUserId;
  if (authenticatedUserId) return authenticatedUserId;

  if (principal.guestId.accessToken) {
    // A presented token must pass the shared validity check (known, unexpired,
    // unrevoked) before it maps to an owner.
    if (!(await principalGuestGrant(principal))) {
      throw new GuestTokenInvalidError();
    }
    const tokenHash = hashGuestAccessToken(principal.guestId.accessToken);
    const tokenEntityId = `guest_token_${tokenHash.slice(0, 16)}`;
    const { data: tokenEntity } = await db
      .from("entities")
      .select("user_id")
      .eq("id", tokenEntityId)
      .single();
    if (tokenEntity?.user_id) {
      return tokenEntity.user_id;
    }
  }

  const headerAuth = (req.headers.authorization || "") as string;
  if (isLocalRequest(req) && !headerAuth.startsWith("Bearer ")) {
    // In local_sandbox mode return the per-install fingerprinted principal so
    // that different installs (e.g. two different browsers on the same machine
    // pointing at distinct data dirs) resolve to distinct users rather than the
    // shared nil-UUID LOCAL_DEV_USER_ID. Outside local_sandbox mode (e.g. pure
    // dev with explicit auth configured) continue to use the nil-UUID fallback.
    if (_localSandboxActive) {
      return (await ensureLocalSandboxUser()).id;
    }
    return (await ensureLocalDevUser()).id;
  }

  throw new Error(
    "Not authenticated - guest principal cannot resolve a user_id: no valid token grant and not a local request"
  );
}

/**
 * Subscription and event-stream routes are guest-capable (`routeAcceptsGuestPrincipal`),
 * but a guest access token is only ever minted scoped to specific `entity_ids`
 * (the issue thread it opened, the rendered page it was handed — see
 * `generateGuestAccessToken` call sites). `resolveGuestUserId` resolves the
 * TOKEN OWNER's account id so the subscription/event services can query by
 * `user_id`, but that account id is not itself a permission — a guest must
 * still be confined to the entity_ids its own token names, not the rest of
 * that account's subscriptions and events.
 *
 * Returns the resolved owner `userId` plus the guest's granted `entity_ids`
 * (`null` for a non-guest principal, or for the local-dev fallback where
 * there is no real token grant to narrow — those callers already run with
 * full local trust). Throws if a guest principal has no entity-scoped grant:
 * there is nothing to scope to, so the safe default is to refuse rather than
 * silently fall back to the owner's whole graph.
 */
async function resolveGuestSubscriptionScope(
  req: express.Request,
  principal: RoutePrincipal
): Promise<{ userId: string; entityIds: string[] | null }> {
  if (principal.kind !== "guest") {
    const userId = await getAuthenticatedUserId(
      req,
      ((req.body as { user_id?: string } | undefined)?.user_id ??
        (req.query.user_id as string | undefined)) as string | undefined
    );
    return { userId, entityIds: null };
  }

  const authenticatedUserId = (req as any).authenticatedUserId;
  if (authenticatedUserId) {
    // Resolved via verified AAuth admission, not a per-entity guest token —
    // treat as the local trust boundary already vetted upstream.
    return { userId: authenticatedUserId, entityIds: null };
  }

  if (principal.guestId.accessToken) {
    const tokenGrant = await principalGuestGrant(principal);
    if (!tokenGrant) {
      throw new GuestTokenInvalidError();
    }
    const userId = await resolveGuestUserId(req, principal);
    if (!userId) {
      throw new Error("Not authenticated - guest access token did not resolve an owner");
    }
    if (!tokenGrant.entity_ids.length) {
      throw new GuestTokenScopeError();
    }
    return { userId, entityIds: tokenGrant.entity_ids };
  }

  const headerAuth = (req.headers.authorization || "") as string;
  if (isLocalRequest(req) && !headerAuth.startsWith("Bearer ")) {
    const userId = await resolveGuestUserId(req, principal);
    if (!userId) {
      throw new Error("Not authenticated - local guest fallback did not resolve an owner");
    }
    return { userId, entityIds: null };
  }

  throw new Error(
    "Not authenticated - guest principal cannot resolve a subscription scope: no valid token grant and not a local request"
  );
}

/** A principal's token is validated once per request; the result is shared. */
const principalGrantCache = new WeakMap<
  GuestPrincipal,
  Promise<Awaited<ReturnType<typeof validateGuestToken>>>
>();

function principalGuestGrant(principal: GuestPrincipal) {
  const accessToken = principal.guestId.accessToken;
  if (!accessToken) return Promise.resolve(null);
  let cached = principalGrantCache.get(principal);
  if (!cached) {
    cached = validateGuestToken(accessToken);
    principalGrantCache.set(principal, cached);
    // Do not keep a failed read: the next call reads again.
    cached.catch(() => principalGrantCache.delete(principal));
  }
  return cached;
}

async function assertValidGuestAccessToken(principal: GuestPrincipal): Promise<void> {
  if (!principal.guestId.accessToken) return;
  if (!(await principalGuestGrant(principal))) {
    throw new GuestTokenInvalidError();
  }
}

/**
 * Guest access governed ONLY by the type-level access policy (plus the
 * submitter-scoped token/thumbprint rules). Used by every guest write route and
 * by every guest read route that is not a share-link route. Never consults the
 * entity-scoped precedence in resolveGuestShareLinkEntityAccess.
 */
async function resolveGuestPolicyGovernedEntityAccess(
  principal: GuestPrincipal,
  entityId: string,
  expectedEntityType?: string
): Promise<{ userId: string; entityType: string }> {
  await assertValidGuestAccessToken(principal);

  const accessToken = principal.guestId.accessToken;
  const tokenOnly = Boolean(accessToken && !principal.guestId.thumbprint);

  const { data: entity, error: entityError } = await db
    .from("entities")
    .select("id, entity_type, user_id")
    .eq("id", entityId)
    .single();

  if (entityError || !entity || (expectedEntityType && entity.entity_type !== expectedEntityType)) {
    // A token-only caller gets the same answer for an unknown item as for an
    // item its token does not name.
    if (tokenOnly) throw new GuestTokenScopeError();
    throw new Error(
      expectedEntityType === "issue" ? "Issue entity not found." : "Entity not found."
    );
  }

  // A guest token is a grant for the entities it covers and for nothing else,
  // under every policy mode. A caller holding only a token must present one
  // that covers this entity; a signed agent identity is judged separately.
  const tokenCovers =
    accessToken !== undefined &&
    (
      await checkGuestTokenForEntity(
        accessToken,
        entityId,
        entity,
        await principalGuestGrant(principal)
      )
    ).state === "granted";
  if (tokenOnly && !tokenCovers) {
    throw new GuestTokenScopeError();
  }

  const { resolveGuestReadAccess } = await import("./services/access_policy.js");
  const decision = await resolveGuestReadAccess(entity.entity_type, principal.guestId);
  if (!decision.allowed) {
    throw new AccessPolicyError({
      op: "retrieve",
      entityType: entity.entity_type,
      mode: decision.mode,
      reason: decision.reason,
    });
  }

  if (tokenOnly) {
    return { userId: entity.user_id, entityType: entity.entity_type };
  }

  if (decision.scopeFilter === "submitter_only") {
    if (tokenCovers) {
      return { userId: entity.user_id, entityType: entity.entity_type };
    }

    const { data: observations } = await db
      .from("observations")
      .select("id, agent_thumbprint")
      .eq("entity_id", entityId)
      .eq("user_id", entity.user_id);
    const hasMatch = observations?.some((obs: { agent_thumbprint?: string }) => {
      return Boolean(
        principal.guestId.thumbprint && obs.agent_thumbprint === principal.guestId.thumbprint
      );
    });
    if (!hasMatch) {
      throw new AccessPolicyError({
        op: "retrieve",
        entityType: entity.entity_type,
        mode: decision.mode,
        reason: "submitter_scoped_no_matching_token_or_thumbprint",
      });
    }
  }

  return { userId: entity.user_id, entityType: entity.entity_type };
}

type GuestShareLinkAccess =
  | { kind: "not_found" }
  | { kind: "found"; userId: string; entityType: string; viaToken: boolean };

/**
 * Guest READ access for the two share-link routes only: GET /entities/:id/html
 * and GET /entities/:id. A valid, unexpired, unrevoked guest token that names
 * exactly this entity id grants access to that entity before the type policy is
 * consulted. A merged entity is not served through a token (the redirect would
 * return a different entity's content), and the caller must re-check deletion
 * and identity on the loaded entity. Every other case falls through to the
 * policy-governed resolver unchanged. Not for writes and not for other routes.
 */
async function resolveGuestShareLinkEntityAccess(
  principal: GuestPrincipal,
  entityId: string
): Promise<GuestShareLinkAccess> {
  await assertValidGuestAccessToken(principal);
  const token = principal.guestId.accessToken;
  if (token) {
    // Share links are granted only by a token that NAMES the entity; the
    // issue-submitter rule applies through the policy-governed resolver only.
    const check = await checkGuestTokenForEntity(
      token,
      entityId,
      undefined,
      await principalGuestGrant(principal)
    );
    if (check.state === "granted" && check.reason === "named") {
      const { data: entity } = await db
        .from("entities")
        .select("id, entity_type, user_id, merged_to_entity_id")
        .eq("id", entityId)
        .single();
      if (!entity || entity.merged_to_entity_id) return { kind: "not_found" };
      return {
        kind: "found",
        userId: entity.user_id,
        entityType: entity.entity_type,
        viaToken: true,
      };
    }
  }
  const access = await resolveGuestPolicyGovernedEntityAccess(principal, entityId);
  return { kind: "found", ...access, viaToken: false };
}

type GuestEntityDetailRead =
  | { kind: "readable"; entity: EntityWithProvenance }
  | { kind: "not_found" }
  | { kind: "refused"; error: Error };

/**
 * The single read decision for one entity and one guest caller, used by
 * GET /entities/:id and GET /entities/:id/html, so they cannot differ. Access is resolved by `resolveGuestShareLinkEntityAccess`
 * (a token that names the entity, otherwise the type policy with the
 * submitter-scoped rules); a deleted or merged entity is `not_found` for every
 * caller. Whatever it returns as `readable` has `entity_id` equal to the
 * requested id. A refusal is returned with the error the route answers with,
 * never thrown, so a caller can decide per entity.
 */
async function decideGuestEntityDetailRead(
  principal: GuestPrincipal,
  entityId: string
): Promise<GuestEntityDetailRead> {
  let access: GuestShareLinkAccess;
  try {
    access = await resolveGuestShareLinkEntityAccess(principal, entityId);
  } catch (error) {
    if (
      error instanceof GuestTokenInvalidError ||
      error instanceof GuestTokenScopeError ||
      error instanceof AccessPolicyError
    ) {
      return { kind: "refused", error };
    }
    throw error;
  }
  if (access.kind === "not_found") return { kind: "not_found" };
  // A merged entity is answered as absent for every guest caller: the decision
  // is about the requested entity only, so a merge redirect is never followed.
  const { data: row, error: rowError } = await db
    .from("entities")
    .select("id, merged_to_entity_id")
    .eq("id", entityId)
    .eq("user_id", access.userId)
    .maybeSingle();
  if (rowError) throw rowError;
  if (!row || (row as { merged_to_entity_id?: string | null }).merged_to_entity_id) {
    return { kind: "not_found" };
  }
  const { getEntityWithProvenance } = await import("./services/entity_queries.js");
  const entity = await getEntityWithProvenance(entityId, false, access.userId);
  if (!entity) return { kind: "not_found" };
  // Invariant: whatever this decision returns as readable is the requested
  // entity, never another one.
  if (entity.entity_id !== entityId) return { kind: "not_found" };
  return { kind: "readable", entity };
}

/**
 * A guest link serves the current view of a record: `GET /entities/:id` and
 * `GET /entities/:id/html`. The per-entity observation list and relationship
 * list are for the owner and for an admitted agent that presents no guest
 * token, so a guest principal (token as `access_token` or Bearer, or a signed
 * identity with no matching grant) is answered here under every access mode.
 *
 * A presented token is validated first, so an unknown, expired or revoked token
 * answers 401 as on every other guest route. Every other guest then gets the
 * same 403 whether or not the entity exists or the token names it.
 */
async function refuseGuestEntityListRead(principal: GuestPrincipal): Promise<never> {
  await assertValidGuestAccessToken(principal);
  throw new GuestTokenScopeError();
}

// Inspector SPA shell — early content-negotiation handler. Registered BEFORE
// the auth gate and the JSON data routes (/sources, /entities/:id, /schemas, …)
// so that a browser navigating to a SPA client route (Accept: text/html) gets
// the SPA shell instead of a 401/JSON from the data route. API / agent / curl
// clients (Accept: application/json | */* | absent) fall through to the real
// data route. Excludes API-only paths (isApiOnlyPath, incl. /openapi*.yaml and
// /me) and entity rendered-page surfaces (/entities/:id/html|markdown).
// Registered after GET / and mountDocsRoutes (so the hosted_sandbox funnel and
// docs HTML still win). Routes that register LATER (e.g. /me at ~3306,
// /openapi.yaml at ~9960) are NOT shadowed because their paths are in the
// API-only deny-list, so this handler next()s them through.
installInspectorSpaShellEarly(app, runtimeEnv(), logger);

// Public key-based authentication middleware
// MCP-style auth (same patterns as /mcp): encryption off = no auth or dev token; encryption on = key-derived token
/**
 * REST principal resolution for every route registered after it. Named (not
 * inline) so GET /mcp-interaction-instructions, which is public and registered
 * before it, can resolve an optional Bearer caller through this same function
 * rather than a second resolver (see {@link resolveOptionalBearerUserId}).
 *
 * That public route calls this function with a throwaway response object
 * whose methods do nothing. Code here must therefore not rely on side effects
 * of a real response (cookies, `res.locals`, headers set for later handlers):
 * only the `next()` call and the principal it establishes reach the route.
 */
export async function restAuthMiddleware(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): Promise<unknown> {
  // Bypass auth only for truly public endpoints (no user data)
  if (
    req.method === "OPTIONS" ||
    (req.method === "GET" &&
      (req.path === "/openapi.yaml" ||
        req.path === "/openapi_actions.yaml" ||
        req.path === "/health" ||
        req.path === "/ready" ||
        req.path === "/ready/storage")) ||
    (req.method === "POST" && req.path === "/auth/dev-signin")
  ) {
    return next();
  }

  const headerAuth = (req.headers.authorization || req.headers.Authorization || "") as string;

  // Run before local, sandbox cookie, AAuth, guest and connection admissions.
  try {
    await assertNoScopedCredentialInRequest(req);
  } catch (error) {
    if (isReadUnavailable(error)) return sendReadUnavailable(res, req);
    if (error instanceof ScopedReadNotPermittedError) {
      return sendError(res, 403, error.code, error.message);
    }
    if (error instanceof ScopedConnectionInvalidError) {
      return sendError(res, 401, "AUTH_INVALID", "Invalid or expired token");
    }
    throw error;
  }

  // Local mode: when storage is local and request is from localhost, no Bearer → default user.
  // In local_sandbox mode (_localSandboxActive) use the per-install fingerprinted principal
  // instead of the shared nil-UUID LOCAL_DEV_USER_ID so different installs resolve to
  // distinct users (closes the v0.11.1 advisory fallback path for local deployments).
  if (
    config.storageBackend === "local" &&
    isLocalRequest(req) &&
    !headerAuth.startsWith("Bearer ")
  ) {
    if (maybeStampAdmittedEntityReader(req)) return next();
    if (await maybeStampGuestPrincipal(req)) {
      setRequestAuthMethod(req, "guest_capability");
      logger.info(`[Auth] ${req.method} ${req.path} auth_method=guest_capability`);
      return next();
    }
    if (_localSandboxActive) {
      const sandboxUser = await ensureLocalSandboxUser();
      stampUserPrincipal(req, sandboxUser.id);
      setRequestAuthMethod(req, "local_sandbox");
      logger.info(
        `[Auth] ${req.method} ${req.path} auth_method=local_sandbox user_id=${sandboxUser.id}`
      );
      return next();
    }
    const devUser = await ensureLocalDevUser();
    stampUserPrincipal(req, devUser.id);
    markLocalNoTokenSignIn(req);
    setRequestAuthMethod(req, "local_no_bearer");
    logger.info(
      `[Auth] ${req.method} ${req.path} auth_method=local_no_bearer user_id=${devUser.id}`
    );
    return next();
  }

  // Sandbox ephemeral session: resolve from cookie or Bearer token before
  // falling back to the shared public user. Expired/revoked sessions 401.
  if (isSandboxMode()) {
    const sessionInfo = await resolveSessionFromRequest(req);
    if (sessionInfo) {
      stampUserPrincipal(req, sessionInfo.userId);
      setRequestAuthMethod(req, "sandbox_session");
      logger.info(
        `[Auth] ${req.method} ${req.path} auth_method=sandbox_session user_id=${sessionInfo.userId}`
      );
      return next();
    }
  }

  // Sandbox mode: public deployment at sandbox.neotoma.io where anonymous
  // callers are attributed to SANDBOX_PUBLIC_USER_ID without a Bearer. AAuth
  // still runs (earlier in the chain via aauthVerify) so agents exercising the
  // full AAuth roundtrip get their hardware/software tier. Destructive admin
  // routes are separately gated by sandboxDestructiveGuard.
  if (isSandboxMode() && !headerAuth.startsWith("Bearer ")) {
    // α (sandbox attribution partitioning): when the request carries a verified
    // AAuth signature, attribute writes/reads to a deterministic per-thumbprint
    // user instead of the shared SANDBOX_PUBLIC_USER_ID. Same key on two
    // requests resolves to the same user_id; different keys → different
    // user_ids. Unsigned requests keep the public-user fallback unchanged.
    // Read partitioning falls out automatically because every read path scopes
    // queries by req.authenticatedUserId.
    const aauthCtx = (
      req as express.Request & { aauth?: { verified?: boolean; thumbprint?: string } }
    ).aauth;
    if (aauthCtx?.verified === true && typeof aauthCtx.thumbprint === "string") {
      const aauthUser = await ensureSandboxAauthUser(aauthCtx.thumbprint);
      stampUserPrincipal(req, aauthUser.id);
      setRequestAuthMethod(req, "sandbox_aauth");
      logger.info(
        `[Auth] ${req.method} ${req.path} auth_method=sandbox_aauth user_id=${aauthUser.id} thumbprint=${aauthCtx.thumbprint}`
      );
      return next();
    }
    const sandboxUser = await ensureSandboxPublicUser();
    stampUserPrincipal(req, sandboxUser.id);
    setRequestAuthMethod(req, "sandbox_public");
    logger.info(
      `[Auth] ${req.method} ${req.path} auth_method=sandbox_public user_id=${sandboxUser.id}`
    );
    return next();
  }

  // MCP-style auth (aligns CLI and REST API with MCP). Local requests can skip Bearer; tunnel requires Bearer or OAuth.
  // Key-derived bearer token is accepted whenever a key source is configured, regardless of whether full encryption
  // is enabled. This allows tunnel setups (Cloudflare, autossh, etc.) to authenticate via key-derived Bearer
  // even when NEOTOMA_ENCRYPTION_ENABLED is not set.
  const mcpExpectedToken = getMcpAuthToken();
  if (headerAuth.startsWith("Bearer ") && mcpExpectedToken) {
    const token = headerAuth.slice(7).trim();
    if (safeCompareTokens(token, mcpExpectedToken)) {
      const devUser = await ensureLocalDevUser();
      stampUserPrincipal(req, devUser.id);
      setRequestAuthMethod(req, "bearer_mcp_token");
      logger.info(
        `[Auth] ${req.method} ${req.path} auth_method=bearer_mcp_token user_id=${devUser.id}`
      );
      return next();
    }
  }

  if (config.encryption.enabled) {
    // Encryption on: no further no-Bearer paths — all non-key auth is rejected below.
  } else {
    if (!headerAuth.startsWith("Bearer ")) {
      if (maybeStampAdmittedEntityReader(req)) return next();
      if (await maybeStampGuestPrincipal(req)) {
        setRequestAuthMethod(req, "guest_capability");
        logger.info(`[Auth] ${req.method} ${req.path} auth_method=guest_capability`);
        return next();
      }
      if (isLocalRequest(req)) {
        if (_localSandboxActive) {
          const sandboxUser = await ensureLocalSandboxUser();
          stampUserPrincipal(req, sandboxUser.id);
          setRequestAuthMethod(req, "local_sandbox");
          logger.info(
            `[Auth] ${req.method} ${req.path} auth_method=local_sandbox user_id=${sandboxUser.id}`
          );
          return next();
        }
        const devUser = await ensureLocalDevUser();
        stampUserPrincipal(req, devUser.id);
        markLocalNoTokenSignIn(req);
        setRequestAuthMethod(req, "local_no_bearer");
        logger.info(
          `[Auth] ${req.method} ${req.path} auth_method=local_no_bearer user_id=${devUser.id}`
        );
        return next();
      }
    }
    if (headerAuth.startsWith("Bearer ") && runtimeEnv().NEOTOMA_BEARER_TOKEN) {
      const token = headerAuth.slice(7).trim();
      // Either configured slot takes the SAME branch: same principal, same
      // grants. See src/services/bearer_slots.ts.
      const slot = matchConfiguredBearer(token);
      if (slot) {
        if (slot === "previous") {
          recordPreviousBearerUse({
            surface: "rest",
            method: req.method,
            path: req.path,
            userAgent: req.headers["user-agent"],
            clientName: req.headers["x-client-name"],
          });
        }
        // Shared-graph mode resolves the static token to the shared graph
        // owner; otherwise the local dev user, as before.
        const staticBearerUserId = await resolveStaticBearerUserId();
        stampUserPrincipal(req, staticBearerUserId);
        // Report the shared graph on GET /me for a static token acting as the shared owner.
        if (getSharedGraphUserId() && staticBearerUserId === getSharedGraphUserId()) {
          (req as any).signedInSharedGraph = true;
        }
        setRequestAuthMethod(req, slot === "previous" ? "bearer_env_previous" : "bearer_env");
        logger.info(
          `[Auth] ${req.method} ${req.path} auth_method=${slot === "previous" ? "bearer_env_previous" : "bearer_env"} user_id=${staticBearerUserId}`
        );
        return next();
      }
    }
  }

  // Stronger AAuth Admission: a verified AAuth identity that resolved
  // to an active `agent_grant` is a valid remote auth path. The
  // admission middleware has already populated `req.aauthAdmission`
  // and `req.authenticatedUserId`. We accept it here even when no
  // Bearer is present so agents holding an active grant can reach
  // direct write routes (`/store`, `/observations/create`,
  // `/create_relationship`, `/correct`) without OAuth/Bearer.
  if (stampAdmittedAAuthPrincipal(req)) return next();

  // Bearer required for remaining paths (Ed25519, OAuth)
  if (!headerAuth.startsWith("Bearer ")) {
    if (await maybeStampGuestPrincipal(req)) {
      setRequestAuthMethod(req, "guest_capability");
      logger.info(`[Auth] ${req.method} ${req.path} auth_method=guest_capability`);
      return next();
    }
    logWarn("AuthMissingBearer", req);
    if (explicitGuestAccessTokenFromRequest(req)) {
      // A guest token was presented on a route that does not accept it.
      return sendError(res, 401, GUEST_TOKEN_INVALID_CODE, GUEST_TOKEN_INVALID_MESSAGE);
    }
    // A signed request whose grant lookup failed is still refused, but as
    // a retryable 503: the credential may be fine, the check was not run.
    if (isAdmissionLookupFailure(req)) return sendAdmissionUnavailable(res);
    // Plan ent_b4958d038bd41e8694fe0aef Phase 5: surface sandbox availability
    // in the 401 envelope so UIs can replace the hard "Missing Bearer token"
    // error with a sandbox-session onboarding affordance when one is live.
    const sandboxLive = isSandboxMode();
    return sendError(res, 401, "AUTH_REQUIRED", "Missing Bearer token", {
      hint: sandboxLive
        ? "Hosted sandbox is enabled; visit /sandbox/session/new to mint an ephemeral session, " +
          "or sign in with a bearer token."
        : "AAuth-signed agents can authenticate without Bearer once an active agent_grant matches their identity. " +
          "Create a grant via Inspector → Agents → Grants.",
      sandbox: sandboxLive
        ? {
            available: true,
            mode: "hosted_sandbox",
            session_endpoints: {
              create: "/sandbox/session/new",
              redeem: "/sandbox/session/redeem",
            },
          }
        : { available: false },
    });
  }

  // A signed Ed25519 header carries more than the token
  // (`Bearer <key> Signature <sig> Created <ts> Nonce <nonce>`), so the key is
  // the token after `Bearer`, not the rest of the header. Unsigned headers keep
  // the whole remainder as the token, as before.
  const {
    bearerToken: signedBearerToken,
    signature: ed25519Signature,
    created: signatureCreated,
    nonce: signatureNonce,
  } = parseAuthHeader(headerAuth);
  const bearerToken = ed25519Signature
    ? signedBearerToken
    : headerAuth.slice("Bearer ".length).trim();

  // Ed25519 bearer path.
  //
  // SECURITY (advisory 2026-08-07-ed25519-bearer-forged-key-auth-bypass):
  // The bearer token IS a public key (base64url of 32 raw bytes). Possession
  // of a public key must NEVER authenticate — anyone can present any public
  // key. Two invariants close the prior forged-key bypass:
  //
  //   1. A valid request Signature is MANDATORY. It proves possession of the
  //      corresponding private key. A request without a signature is rejected,
  //      not silently accepted (the old `if (signature && req.body)` made the
  //      check optional, so an unsigned forged key sailed through).
  //   2. The key must map to a PRE-PROVISIONED userId. `ensurePublicKeyRegistered`
  //      auto-registers any syntactically-valid 32-byte key, so its `true` return
  //      means "well-formed", not "known". Only a key that was registered WITH a
  //      userId (getUserIdFromBearerToken) is a real principal; a bare
  //      auto-registered key resolves to `undefined` and must fall through to the
  //      reject path — never to a caller-supplied `user_id` in getAuthenticatedUserId.
  // #2240: the signed-in person behind a session bearer, for write
  // attribution. Set ONLY from a verified sign-in recorded on the connection
  // row; every other auth path above (static tokens, key-derived token, local
  // no-auth, AAuth grant, sandbox) leaves it unset, so their writes carry no
  // person rather than defaulting to one.
  let sessionActorId: string | undefined;
  const registered = ensurePublicKeyRegistered(bearerToken);
  const registeredUserId = registered ? getUserIdFromBearerToken(bearerToken) : undefined;
  if (registered && isBearerTokenValid(bearerToken) && registeredUserId && ed25519Signature) {
    // The signature must cover this method, path (with query), a timestamp
    // within the skew window, a nonce not yet used by this key, and the raw
    // body (#2214). A header without `Created` / `Nonce` (the pre-#2214
    // shape) is refused.
    const rawBody = (req as { rawBody?: Buffer }).rawBody;
    const signedBody = rawBody ?? (typeof req.body === "string" ? req.body : "");
    const nowSeconds = Math.floor(Date.now() / 1000);
    const verification = verifyRequest(
      { method: req.method, path: req.originalUrl, body: signedBody },
      { signature: ed25519Signature, created: signatureCreated, nonce: signatureNonce },
      bearerToken,
      nowSeconds
    );
    if (!verification.ok) {
      logWarn("AuthInvalidSignature", req, { reason: verification.reason });
      if (verification.reason === "signature_invalid") {
        return sendError(res, 403, "AUTH_INVALID", "Invalid request signature");
      }
      if (verification.reason === "stale") {
        return sendError(
          res,
          401,
          "AUTH_SIGNATURE_STALE",
          "Request signature timestamp is outside the accepted window",
          {
            reason: "stale",
            max_skew_seconds: SIGNED_REQUEST_MAX_SKEW_SECONDS,
            hint: "Sign each request when it is sent, with a synchronised clock.",
          }
        );
      }
      return sendError(res, 401, "AUTH_SIGNATURE_MALFORMED", "Request signature is incomplete", {
        reason: verification.reason,
        hint:
          "Send `Authorization: Bearer <key> Signature <sig> Created <unix seconds> Nonce <nonce>`, " +
          "signing method, path, Created, Nonce and body (see docs/subsystems/auth.md).",
      });
    }
    const nonceClaim = claimSignedRequestNonce(
      bearerToken,
      verification.nonce,
      verification.created + SIGNED_REQUEST_MAX_SKEW_SECONDS,
      nowSeconds
    );
    if (nonceClaim === "replayed") {
      logWarn("AuthReplayedSignature", req);
      return sendError(
        res,
        401,
        "AUTH_SIGNATURE_REPLAYED",
        "Request signature nonce was already used",
        { reason: "replayed", hint: "Sign every request with a new nonce." }
      );
    }
    if (nonceClaim === "key_full" || nonceClaim === "store_full") {
      // Fail closed: a nonce that cannot be recorded is not accepted.
      const reason = nonceClaim === "key_full" ? "key_nonce_limit" : "nonce_store_full";
      logWarn("AuthNonceStoreFull", req, { reason });
      res.setHeader("Retry-After", String(SIGNED_REQUEST_MAX_SKEW_SECONDS));
      return sendError(
        res,
        503,
        "AUTH_SIGNATURE_UNVERIFIABLE",
        "Request signature could not be checked for reuse right now",
        { reason, retry_after_seconds: SIGNED_REQUEST_MAX_SKEW_SECONDS }
      );
    }

    // Attach public key to request for encryption service
    (req as any).publicKey = getPublicKey(bearerToken);
    (req as any).bearerToken = bearerToken;
    // Bind the request to the pre-provisioned principal. The caller cannot
    // override this via a `user_id` param — getAuthenticatedUserId keys off the
    // stamped principal, and the Ed25519 fall-through that trusted a
    // caller-supplied user_id has been removed.
    stampUserPrincipal(req, registeredUserId);
    setRequestAuthMethod(req, "ed25519_bearer");
    logger.info(
      `[Auth] ${req.method} ${req.path} auth_method=ed25519_bearer user_id=${registeredUserId}`
    );
  } else {
    // Try to validate as session token
    try {
      const { validateOwnerSessionToken } = await import("./services/mcp_auth.js");
      const validated = await validateOwnerSessionToken(bearerToken);
      // Attach user_id and email to request for user-scoped queries and /me.
      // The stamped principal remains the GRAPH SCOPE user_id — data scoping
      // must not move to the per-email identity (#2228). The identity fields
      // are carried separately, for /me to report, and are never read by
      // getAuthenticatedUserId.
      stampUserPrincipal(req, validated.userId);
      (req as any).authenticatedUserEmail = validated.email;
      (req as any).signedInUserId = validated.authenticatedUserId;
      (req as any).signedInSharedGraph = validated.sharedGraph === true;
      (req as any).bearerToken = bearerToken;
      sessionActorId = validated.actorId;
      setRequestAuthMethod(req, "session_bearer");
      logger.info(
        `[Auth] ${req.method} ${req.path} auth_method=session_bearer user_id=${validated.userId}`
      );
    } catch (authError) {
      if (isReadUnavailable(authError)) return sendReadUnavailable(res, req);
      // A scoped credential whose row is invalid, expired or revoked (or whose
      // lookup failed) is refused outright: no guest-token or sandbox fallback.
      if (authError instanceof ScopedReadNotPermittedError) {
        return sendError(res, 403, authError.code, authError.message);
      }
      if (authError instanceof ScopedConnectionInvalidError) {
        logWarn("AuthScopedReadInvalid", req);
        return sendError(res, 401, "AUTH_INVALID", "Unauthorized - invalid authentication token");
      }
      if (await maybeStampGuestPrincipal(req)) {
        setRequestAuthMethod(req, "guest_capability");
        logger.info(`[Auth] ${req.method} ${req.path} auth_method=guest_capability`);
        return next();
      }
      // Sandbox: a Bearer that resolves to no valid identity is almost always a
      // returning visitor whose ephemeral sandbox session expired or was wiped
      // by the weekly reset — the Inspector SPA keeps replaying the stale
      // localStorage bearer. 401-walling it leaves the visitor stuck: the home,
      // /me, and even DELETE /sandbox/session all 401, and the HttpOnly cookie
      // can't be cleared client-side. Degrade to the anonymous public user
      // (the same floor unauthenticated sandbox requests already get above) and
      // clear the stale cookie so the Inspector loads and the pack picker lets
      // them start fresh. This does NOT widen the trust boundary: anonymous is
      // already the sandbox floor, writes stay gated by sandboxWriteGate /
      // sandboxDestructiveGuard, and AAuth-only routes by aauthRequired.
      if (isSandboxMode()) {
        res.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
        const sandboxUser = await ensureSandboxPublicUser();
        stampUserPrincipal(req, sandboxUser.id);
        setRequestAuthMethod(req, "sandbox_public_stale_bearer");
        logger.info(
          `[Auth] ${req.method} ${req.path} auth_method=sandbox_public_stale_bearer user_id=${sandboxUser.id}`
        );
        return next();
      }
      // Not a valid token
      logWarn("AuthInvalidToken", req, {
        error: authError instanceof Error ? authError.message : String(authError),
      });
      return sendError(res, 401, "AUTH_INVALID", "Unauthorized - invalid authentication token");
    }
  }

  if (sessionActorId) {
    // Carry the person into the request-scoped attribution context so every
    // write-path service stamps it into provenance as `authenticated_actor_id`
    // (#2240). Provenance only: the stamped graph principal above still
    // decides which graph is read and written.
    return runWithAuthenticatedPrincipal({ actorId: sessionActorId }, () => next());
  }
  return next();
}
app.use(restAuthMiddleware);

// Response encryption middleware (applies to all authenticated routes)
app.use(encryptResponseMiddleware);
// Read log body capture below encryption (src/services/read_log.ts): records
// the plain body's entity ids and types for the read line, so an encrypted
// response is not logged as an empty read. Never changes the response.
app.use(restReadLogPlainBody());

// #2240: member write-attribution (`provenance.authenticated_actor_id`) is for
// members of the graph, not for a guest holding an entity-scoped token. Wrap
// res.json for every request and redact at send time when the principal is a
// guest — decided at send time because some routes stamp the guest principal
// inside the handler (resolveRoutePrincipal), after this middleware runs.
// Registered after encryptResponseMiddleware so it runs first on send.
app.use((req, res, next) => {
  const sendJson = res.json.bind(res);
  res.json = ((body?: unknown) =>
    sendJson(
      requestPrincipal(req)?.kind === "guest" ? redactMemberAttribution(body) : body
    )) as typeof res.json;
  next();
});

// Signing secrets are shown once when created and are not returned by later
// reads. Applies to every principal. A handler that has just created a secret
// sets `res.locals.revealSecretOnce`. Registered after
// encryptResponseMiddleware so it runs first on send.
app.use((req, res, next) => {
  const sendJson = res.json.bind(res);
  res.json = ((body?: unknown) => {
    if (res.locals.revealSecretOnce === true) return sendJson(body);
    const cleaned = withholdSecretFields(body);
    if (!holdsNameFields(cleaned)) return sendJson(cleaned);
    // Names are checked against stored values before the response is written.
    withholdStoredNames(cleaned)
      .then(sendJson)
      .catch((error: unknown) => {
        logger.error(
          `Failed to prepare entity names: ${error instanceof Error ? error.message : String(error)}`
        );
        res.status(500);
        sendJson(buildErrorEnvelope("DB_QUERY_FAILED", "Failed to prepare the response"));
      });
    return res;
  }) as typeof res.json;
  next();
});

// Sandbox-mode write gate: destructive routes blocked + tighter per-IP rate
// limit on all write methods. No-op outside sandbox.
app.use(sandboxWriteGate);

// Current session (authenticated user details)
app.get("/me", async (req, res) => {
  try {
    const userId = (req as any).authenticatedUserId;
    const email = (req as any).authenticatedUserEmail;
    if (!userId) {
      return sendError(res, 401, "AUTH_REQUIRED", "Not authenticated");
    }
    // SECURITY: only disclose absolute filesystem paths to local callers.
    // Remote (tunnel) callers receive just the backend label. See
    // docs/reports/security_audit_2026_04_22.md S-10.
    const storage = buildStorageDisclosure({ includePaths: isLocalRequest(req) });
    // Surface the boot-resolved server mode so clients (Inspector, CLI) can
    // dispatch UI/behavior without inferring from indirect signals. Falls back
    // to the legacy `_localSandboxActive` reading when the resolver has not
    // run yet (e.g. in test harnesses that drive the app without
    // startHTTPServer()).
    const sandboxMode: NeotomaSandboxModeName | null =
      _resolvedServerMode ?? (_localSandboxActive ? "local_sandbox" : null);
    // #2228: report identity and scope as two things, not one.
    //   user_id               — the graph being operated on (unchanged meaning)
    //   email                 — WHO is signed in when known; may be absent on a
    //                           pre-migration shared-graph residual (unknown,
    //                           not owner-fabricated)
    //   shared_graph          — true whenever this session is on a shared graph,
    //                           including the degraded residual with no recorded
    //                           signer (must not require authenticated_user_id)
    //   authenticated_user_id — present only when the remapped signer id is set
    const signedInUserId = (req as any).signedInUserId as string | undefined;
    const sharedGraph = (req as any).signedInSharedGraph === true;
    return res.json({
      user_id: userId,
      email: email ?? undefined,
      storage,
      ...(sandboxMode ? { sandbox_mode: sandboxMode } : {}),
      ...(sharedGraph ? { shared_graph: true } : {}),
      ...(signedInUserId ? { authenticated_user_id: signedInUserId } : {}),
    });
  } catch (error: any) {
    logError("GetMe", req, error);
    return sendError(res, 401, "AUTH_REQUIRED", error.message ?? "Not authenticated");
  }
});

/**
 * Helper to extract authenticated user_id from request.
 * Supports: middleware-set user (Bearer / OAuth / dev-local / AAuth admission),
 * session token, Ed25519 bearer.
 *
 * Stronger AAuth Admission plan: admitted AAuth callers carry
 * `req.authenticatedUserId` resolved from the matching `agent_grant`'s
 * owner. This helper applies the same `user_id` mismatch rules to them
 * as to OAuth/Bearer — payload-driven user pivots are rejected. The
 * local-dev override remains available only for the local dev user;
 * AAuth admission can never resolve to that id, so admitted agents are
 * structurally locked to their grant owner.
 * @param req - Express request object
 * @param providedUserId - Optional user_id from request body/query
 * @returns Authenticated user_id
 * @throws Error if not authenticated or user_id mismatch
 */
// Exported for the security regression test that asserts the fail-closed
// behaviour for unresolved Bearer principals
// (advisory 2026-08-07-ed25519-bearer-forged-key-auth-bypass).
export async function getAuthenticatedUserId(
  req: express.Request,
  providedUserId?: string
): Promise<string> {
  const principal = requestPrincipal(req);
  if (principal?.kind === "guest") {
    throw new Error("Not authenticated - guest principal cannot resolve a user_id");
  }
  const authenticatedUserId = (req as any).authenticatedUserId;
  const aauthAdmissionForRequest = getAAuthAdmissionFromRequest(req);
  if (authenticatedUserId) {
    if (providedUserId && providedUserId !== authenticatedUserId) {
      // AAuth admission: never honour payload user_id overrides — the
      // grant owner is the only valid scope for an admitted agent.
      // Bearer/OAuth flows fall through to the existing rules below.
      if (aauthAdmissionForRequest?.admitted) {
        throw new Error(
          `user_id parameter (${providedUserId}) does not match admitted AAuth user (${authenticatedUserId}); grants only resolve to their owner`
        );
      }
      // When authenticated as the local dev user through the loopback no-token
      // path (outside production), allow a body/query user_id override for CLI
      // tests and dev flows. Token-based sign-ins do not get it unless
      // NEOTOMA_ALLOW_DEV_USER_ID_OVERRIDE=1. The sandbox public user is
      // excluded so public sandbox callers stay on their own user.
      if (
        authenticatedUserId === LOCAL_DEV_USER_ID &&
        authenticatedUserId !== SANDBOX_PUBLIC_USER_ID &&
        devUserIdOverrideAllowed(req)
      ) {
        return providedUserId;
      }
      throw new Error(
        `user_id parameter (${providedUserId}) does not match authenticated user (${authenticatedUserId})`
      );
    }
    return authenticatedUserId;
  }

  // No principal was resolved by the auth middleware. Fail closed.
  //
  // SECURITY (advisory 2026-08-07-ed25519-bearer-forged-key-auth-bypass):
  // Previously this tail returned the caller-supplied `user_id` for any request
  // carrying a Bearer header, on the assumption that "token validation happens
  // in middleware". A forged public key was accepted by that middleware without
  // proving possession of the private key, so this line handed an attacker the
  // scope of their choice (e.g. the shared nil-UUID owner). A request that
  // reaches here has NOT been authenticated to any principal — there is no
  // trustworthy `user_id` to return, regardless of what the caller provided.
  throw new Error("Not authenticated - no resolved principal for request");
}

/**
 * Helper to handle errors in API endpoints, including authentication errors
 */
/**
 * `AgentGrantPinConflictError` from `services/agent_grants.ts`, matched by
 * its stable code so this module need not import the grants service
 * eagerly.
 */
function isGrantPinConflict(
  error: unknown
): error is Error & { code: "agent_grant_pin_conflict"; field: string } {
  return (
    error instanceof Error && (error as { code?: unknown }).code === "agent_grant_pin_conflict"
  );
}

function handleApiError(
  req: express.Request,
  res: express.Response,
  error: unknown,
  defaultMessage: string,
  errorCode: string = "DB_QUERY_FAILED",
  logContext?: string
): express.Response {
  if (isReadUnavailable(error) && matchRestReadRoute(req.method, req.path) !== null)
    return sendReadUnavailable(res);
  if (error instanceof GuestTokenInvalidError) {
    return sendError(res, 401, GUEST_TOKEN_INVALID_CODE, GUEST_TOKEN_INVALID_MESSAGE);
  }
  if (error instanceof GuestTokenScopeError) {
    return sendError(res, 403, GUEST_TOKEN_SCOPE_CODE, error.message);
  }
  if (error instanceof Error && error.message.includes("Not authenticated")) {
    return res.status(401).json(
      buildErrorEnvelope("AUTH_REQUIRED", "Authentication required.", {
        detail: error.message,
      })
    );
  }
  if (error instanceof Error && error.message.includes("user_id parameter")) {
    return res.status(403).json(
      buildErrorEnvelope("FORBIDDEN", "user_id does not match authenticated user.", {
        detail: error.message,
      })
    );
  }
  if (error instanceof AttributionPolicyError) {
    logWarn(logContext || "AttributionPolicyRejection", req, error.toErrorEnvelope());
    return res
      .status(403)
      .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
  }
  if (error instanceof AgentCapabilityError) {
    logWarn(logContext || "AgentCapabilityRejection", req, error.toErrorEnvelope());
    return res
      .status(403)
      .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
  }
  if (isGrantPinConflict(error)) {
    logWarn(logContext || "AgentGrantPinConflict", req, { code: error.code });
    return res
      .status(409)
      .json(
        buildErrorEnvelope(error.code, error.message, { code: error.code, field: error.field })
      );
  }
  if (error instanceof AccessPolicyError) {
    logWarn(logContext || "AccessPolicyRejection", req, error.toErrorEnvelope());
    return res
      .status(403)
      .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
  }
  if (error instanceof OverridePolicyViolationError) {
    logWarn(logContext || "OverridePolicyRejection", req, error.toErrorEnvelope());
    return res
      .status(403)
      .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
  }
  if (error instanceof EntityOwnerConflictError) {
    // Writes resolve only to entities the writer owns (tenant isolation).
    // Never leaks the other owner's identity or fields — see the error's
    // own doc comment.
    logWarn(logContext || "EntityOwnerConflictRejection", req, error.toErrorEnvelope());
    return res
      .status(error.statusCode)
      .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
  }
  if (error instanceof CursorError) {
    logWarn(logContext || "CursorRejection", req, error.toErrorEnvelope());
    return res
      .status(error.statusCode)
      .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
  }
  if (error instanceof StorePolicyDeniedError) {
    logWarn(logContext || "StorePolicyDenied", req, {
      denied_count: error.denied.length,
      reason_codes: [...new Set(error.denied.map((denial) => denial.reason_code))].sort(),
    });
    return res.status(400).json({ error: error.toErrorEnvelope() });
  }
  if (error instanceof StorePolicyUnavailableError) {
    // 503, not 400: the write was refused because the instance could not read
    // its own policy, which is a service-side fault the caller can retry — not
    // a statement about the payload. A 400 here would tell an agent its data
    // was wrong and invite it to narrow what it stores in response to an
    // outage. Logged at error level because an enforcing instance that cannot
    // read its policy is refusing every write.
    logError(logContext || "StorePolicyUnavailable", req, error, {
      code: error.code,
      cause: error.cause_message,
    });
    return res
      .status(503)
      .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
  }
  if (error instanceof IssueValidationError) {
    logWarn(logContext || "IssueValidationError", req, {
      code: error.code,
      details: error.toErrorEnvelopeDetails(),
    });
    return res
      .status(400)
      .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelopeDetails()));
  }
  if (error instanceof IssueTransportError) {
    logWarn(logContext || "IssueTransportError", req, {
      code: error.code,
      details: error.toErrorEnvelopeDetails(),
    });
    return res
      .status(error.status)
      .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelopeDetails()));
  }
  // A raw store/store_structured/correct targeting entity_type: "agent_grant"
  // that fails assertAgentGrantFieldValid's pre-persist shape check (invalid
  // capabilities, status, or label) is a client input error, not a server
  // fault — surface it as 400 rather than masking it as a 500
  // DB_QUERY_FAILED, matching the ergonomic /agents/grants routes'
  // errorEnvelopeFromGrantError. Matched by name (not `instanceof`) to avoid
  // a static import cycle: agent_grants.ts lazy-imports actions.js for the
  // same reason (writeGrantEntity's comment).
  if (error instanceof Error && error.name === "AgentGrantValidationError") {
    const e = error as Error & { code?: string; statusCode?: number; field?: string };
    logWarn(logContext || "AgentGrantValidationError", req, {
      code: e.code,
      field: e.field,
      detail: e.message,
    });
    return res
      .status(e.statusCode ?? 400)
      .json(
        buildErrorEnvelope(e.code ?? "agent_grant_invalid", e.message, { field: e.field ?? null })
      );
  }
  if (error instanceof SecretFieldQueryError) {
    return res.status(400).json(
      buildErrorEnvelope("INVALID_QUERY_FIELD", error.message, {
        field: error.field,
        hint: SECRET_FIELD_QUERY_HINT,
      })
    );
  }
  // SECURITY (advisory 2026-08-07-sort-by-order-by-sql-injection): a rejected
  // snapshot field name (sort_by / snapshot_filters) or an unsafe column
  // reference caught by the sqlite adapter is a client input error, not a server
  // fault — surface it as a 400 so it is not masked as a 500 DB_QUERY_FAILED, and
  // so the negative test asserts a stable status. Matched by name to avoid a
  // static import cycle with the dynamically-imported query module.
  if (
    error instanceof Error &&
    (error.name === "InvalidSnapshotFieldError" ||
      error.message.startsWith("Unsafe column reference rejected:"))
  ) {
    // Log the full message (with the rejected value) server-side for debugging,
    // but do NOT echo the caller-supplied field string back in the response —
    // reflecting rejected input, even sanitized, is needless. Return a generic
    // detail that names the constraint. (Vanellus review, PR #2129, non-blocking.)
    logWarn(logContext || "InvalidQueryField", req, { detail: error.message });
    return res.status(400).json(
      buildErrorEnvelope("INVALID_QUERY_FIELD", "Invalid query field name.", {
        detail:
          "Query field names (sort_by / snapshot_filters keys) must be bare identifiers matching ^[A-Za-z_][A-Za-z0-9_]*$.",
      })
    );
  }
  logError(logContext || "APIError", req, error);
  // SECURITY: do not echo raw Error.message to clients in production; SQLite /
  // filesystem errors frequently leak paths and schema. In development we keep
  // the detailed message for debugging. See docs/reports/
  // security_audit_2026_04_22.md S-5.
  const includeDetail =
    config.environment !== "production" ||
    runtimeEnv().NEOTOMA_VERBOSE_ERRORS === "1" ||
    runtimeEnv().NEOTOMA_VERBOSE_ERRORS === "true";
  const message = includeDetail && error instanceof Error ? error.message : defaultMessage;
  return res.status(500).json(buildErrorEnvelope(errorCode, message));
}

// Schemas

// ============================================================================
// v0.2.15 Entity-Based HTTP API Endpoints
// ============================================================================

// Shared entity-query executor backing both POST /entities/query and the
// GET /entities REST alias. `rawInput` is the already-shaped request payload
// (POST body, or query-string params coerced by coerceEntitiesQueryParams).
// REQUIRES AUTHENTICATION - all queries filtered by authenticated user_id.
async function runEntitiesQuery(
  req: express.Request,
  res: express.Response,
  rawInput: unknown
): Promise<express.Response> {
  if (exactIdentityRequested(rawInput)) {
    try {
      const userId = await getAuthenticatedUserId(req);
      const exact_identity = await readExactIdentity(rawInput, userId);
      if (!exact_identity)
        return sendError(res, 400, "VALIDATION_ERROR", EXACT_IDENTITY_REQUEST_MESSAGE);
      return res.set("Cache-Control", "no-store").json({ exact_identity });
    } catch (error) {
      return handleApiError(req, res, error, "Could not verify exact identity");
    }
  }

  const parsed = EntitiesQueryRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    logWarn("ValidationError:entities_query", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    // Get authenticated user_id (REQUIRED). user_id is used for SECURITY
    // scoping only via getAuthenticatedUserId; it is never read directly off
    // the request for access control.
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);

    const {
      entity_type,
      entity_types,
      search,
      limit,
      offset,
      cursor,
      sort_by,
      sort_order,
      published,
      published_after,
      published_before,
      include_snapshots,
      include_total,
      include_merged,
      updated_since,
      created_since,
      identity_basis,
      snapshot_filters,
      exclude_bookkeeping,
    } = parsed.data;
    const {
      entities,
      total,
      applied_search_strategies,
      search_mode,
      next_cursor,
      read_contract,
      narrowed_by_capability,
    } = await queryEntitiesWithCount({
      readRequest: {
        raw: (req.method === "GET" ? req.query : rawInput) as Record<string, unknown>,
        surface: req.method === "GET" ? "http_get" : "http_post",
        consumed: [...Object.keys(parsed.data), "query", "search_query"],
      },
      userId,
      entityType: entity_type,
      entityTypes: entity_types,
      includeMerged: include_merged,
      includeSnapshots: include_snapshots,
      includeTotal: include_total,
      sortBy: sort_by,
      sortOrder: sort_order,
      published,
      publishedAfter: published_after,
      publishedBefore: published_before,
      search,
      limit,
      offset,
      cursor,
      updatedSince: updated_since,
      createdSince: created_since,
      identityBasis: identity_basis,
      snapshotFilters: snapshot_filters,
      excludeBookkeeping: exclude_bookkeeping,
    });

    return res.json({
      entities,
      ...(total === undefined ? {} : { total }),
      limit,
      offset,
      read_contract,
      ...(applied_search_strategies ? { applied_search_strategies } : {}),
      search_mode,
      ...(next_cursor ? { next_cursor } : {}),
      ...(narrowed_by_capability ? { narrowed_by_capability } : {}),
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to query entities",
      "DB_QUERY_FAILED",
      "APIError:entities_query"
    );
  }
}

// Coerce GET /entities query-string parameters into the shape
// EntitiesQueryRequestSchema expects. Query strings are always strings, so
// numeric, boolean, and JSON-object fields are converted here; values that
// fail conversion are passed through unchanged so Zod surfaces a 400.
function coerceEntitiesQueryParams(query: express.Request["query"]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const readString = (key: string): string | undefined => {
    const value = query[key];
    if (typeof value === "string") return value;
    if (Array.isArray(value) && typeof value[0] === "string") return value[0];
    return undefined;
  };
  const parseBool = (value: string): boolean | string => {
    if (value === "true") return true;
    if (value === "false") return false;
    return value;
  };

  for (const key of [
    "entity_type",
    "search",
    "query",
    "search_query",
    "sort_by",
    "sort_order",
    "published_after",
    "published_before",
    "user_id",
    "updated_since",
    "created_since",
    "identity_basis",
    "cursor",
  ]) {
    const value = readString(key);
    if (value !== undefined) out[key] = value;
  }

  for (const key of ["limit", "offset"]) {
    const value = readString(key);
    if (value !== undefined && value !== "") {
      const num = Number(value);
      out[key] = Number.isNaN(num) ? value : num;
    }
  }

  for (const key of [
    "published",
    "include_snapshots",
    "include_total",
    "include_merged",
    "exclude_bookkeeping",
  ]) {
    const value = readString(key);
    if (value !== undefined) out[key] = parseBool(value);
  }

  const snapshotFilters = readString("snapshot_filters");
  if (snapshotFilters !== undefined && snapshotFilters !== "") {
    try {
      out.snapshot_filters = JSON.parse(snapshotFilters);
    } catch {
      out.snapshot_filters = snapshotFilters;
    }
  }

  return out;
}

// GET /entities - REST/GET alias of POST /entities/query (issue #1499).
// Maps query-string params to the same handler so consumers that issue
// `GET /entities?entity_type=...&search=...` no longer hit a 404 and silently
// degrade. REQUIRES AUTHENTICATION - identical user scoping to the POST path.
app.get("/entities", async (req, res) => {
  if (exactIdentityRequested(req.query))
    return sendError(res, 400, "VALIDATION_ERROR", "Exact identity requires POST /entities/query.");
  return runEntitiesQuery(req, res, coerceEntitiesQueryParams(req.query));
});

// POST /api/entities/query - Query entities with filters
// REQUIRES AUTHENTICATION - all queries filtered by authenticated user_id
app.post("/entities/query", async (req, res) => {
  return runEntitiesQuery(req, res, req.body);
});

// Hinted 404 fallback for the /entities collection path. GET is handled above
// and POST/PUT/DELETE/PATCH on the bare collection are misuse; respond with a
// structured hint (in `details`, never concatenated into `message`) that
// points callers at the canonical list and query endpoints so the mistake is
// self-correcting. See issue #1499.
app.all("/entities", (req, res) => {
  return sendError(res, 404, "RESOURCE_NOT_FOUND", `No ${req.method} route on /entities.`, {
    hint: "List entities with GET /entities?entity_type=...&search=..., or query with POST /entities/query.",
    method: req.method,
    supported: ["GET /entities", "POST /entities/query"],
  });
});

// IMPORTANT (issue #2208): this static route MUST stay registered before
// `GET /entities/:id` below. Express matches first-wins, so a param route
// registered earlier would capture `id = "duplicates"` and 404. The
// boot-time assertion in assertNoShadowedRoutes() enforces this invariant.
// GET /entities/duplicates - List candidate duplicate entity pairs (R5).
// Read-only fuzzy post-hoc detector. Never auto-merges. Hands off to
// /entities/merge once an operator or agent confirms a pair.
app.get("/entities/duplicates", async (req, res) => {
  try {
    const entityType =
      typeof req.query.entity_type === "string" ? req.query.entity_type : undefined;
    if (!entityType) {
      return sendError(
        res,
        400,
        "VALIDATION_INVALID_FORMAT",
        "entity_type query parameter is required"
      );
    }
    const providedUserId = typeof req.query.user_id === "string" ? req.query.user_id : undefined;
    const authenticatedUserId = await getAuthenticatedUserId(req, providedUserId);
    if (providedUserId && providedUserId !== authenticatedUserId) {
      return sendError(res, 403, "FORBIDDEN", "user_id does not match authenticated user.");
    }

    const thresholdRaw = typeof req.query.threshold === "string" ? req.query.threshold : undefined;
    const limitRaw = typeof req.query.limit === "string" ? req.query.limit : undefined;

    const threshold = thresholdRaw ? Number(thresholdRaw) : undefined;
    if (threshold !== undefined && (Number.isNaN(threshold) || threshold <= 0 || threshold > 1)) {
      return sendError(
        res,
        400,
        "VALIDATION_INVALID_FORMAT",
        "threshold must be a number in (0, 1]"
      );
    }
    const limit = limitRaw ? Number(limitRaw) : undefined;
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 1 || limit > 200)) {
      return sendError(
        res,
        400,
        "VALIDATION_INVALID_FORMAT",
        "limit must be an integer in [1, 200]"
      );
    }

    const { findDuplicateCandidates } = await import("./services/duplicate_detection.js");
    const candidates = await findDuplicateCandidates({
      entityType,
      userId: authenticatedUserId,
      threshold,
      limit,
    });

    return res.json({
      candidates,
      entity_type: entityType,
      threshold: threshold ?? null,
    });
  } catch (error) {
    logError("APIError:entities_duplicates", req, error);
    const message = error instanceof Error ? error.message : "Failed to list potential duplicates";
    return sendError(res, 500, "DB_QUERY_FAILED", message);
  }
});

// GET /api/entities/:id - Get entity detail with snapshot and provenance (FU-601)
// REQUIRES AUTHENTICATION - verifies entity belongs to authenticated user
app.get("/entities/:id", async (req, res) => {
  try {
    const entityId = req.params.id;
    const principal = await resolveRoutePrincipal(req, ["user", "guest"]);

    if (principal.kind === "guest") {
      // The same per-entity decision related-entity expansion uses.
      const decision = await decideGuestEntityDetailRead(principal, entityId);
      if (decision.kind === "refused") throw decision.error;
      if (decision.kind === "not_found") {
        return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
      }
      return res.json(decision.entity);
    }
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const { data: entity, error: entityError } = await db
      .from("entities")
      .select("id, user_id")
      .eq("id", entityId)
      .eq("user_id", userId) // SECURITY: Only return if belongs to authenticated user
      .single();

    if (isReadUnavailable(entityError)) return sendReadUnavailable(res);
    if (entityError || !entity) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
    }
    await enforceRetrieveForEntityIds([entityId], userId);

    const { getEntityWithProvenance } = await import("./services/entity_queries.js");
    const entityWithProvenance = await getEntityWithProvenance(entityId, false);

    if (!entityWithProvenance) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
    }

    // OpenAPI + clients expect `EntitySnapshot` at the root (not `{ entity: ... }`).
    return res.json(entityWithProvenance);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get entity",
      "DB_QUERY_FAILED",
      "APIError:entity_detail"
    );
  }
});

// GET /api/entities/:id/markdown - Canonical markdown rendering of an entity
// snapshot (Phase 4). Backs Inspector's markdown preview panel and the
// `neotoma memory-export` CLI. Deterministic: same inputs produce byte-for-byte
// identical output across calls, matching the filesystem mirror.
app.get("/entities/:id/markdown", async (req, res) => {
  try {
    const entityId = req.params.id;
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);

    const { data: entity, error: entityError } = await db
      .from("entities")
      .select("id, user_id")
      .eq("id", entityId)
      .eq("user_id", userId)
      .single();

    if (entityError || !entity) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
    }
    await enforceRetrieveForEntityIds([entityId], userId);

    const { getEntityWithProvenance } = await import("./services/entity_queries.js");
    const current = await getEntityWithProvenance(entityId);
    if (!current) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
    }

    let schemaFieldOrder: string[] | undefined;
    try {
      const { schemaRegistry } = await import("./services/schema_registry.js");
      const schema = await schemaRegistry.loadActiveSchema(current.entity_type, userId);
      if (schema?.schema_definition?.fields) {
        schemaFieldOrder = Object.keys(schema.schema_definition.fields);
      }
    } catch {
      // Alphabetical fallback when schema is unavailable.
    }

    const { renderEntityMarkdown } = await import("./services/canonical_markdown.js");
    const markdown = renderEntityMarkdown(
      {
        entity_id: current.entity_id ?? entityId,
        entity_type: current.entity_type,
        schema_version: current.schema_version ?? "1.0",
        // Names and fields are checked against every stored version, as in the JSON reads.
        snapshot: await withholdStoredSnapshot(
          current.entity_id ?? entityId,
          (current.snapshot as Record<string, unknown>) ?? {}
        ),
        computed_at: current.computed_at ?? null,
        observation_count: current.observation_count ?? 0,
        last_observation_at: current.last_observation_at ?? null,
      },
      schemaFieldOrder
    );

    // etag is derived from last_observation_at — any new observation moves it,
    // which is exactly the Phase 4 optimistic concurrency boundary.
    const etag = current.last_observation_at
      ? `W/"${Buffer.from(current.last_observation_at).toString("base64")}"`
      : undefined;
    if (etag) res.setHeader("ETag", etag);
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    // The reply is text, so name the returned entity for the read log.
    recordReadLogResult(res, {
      entity_id: current.entity_id ?? entityId,
      entity_type: current.entity_type,
    });
    return res.send(markdown);
  } catch (error) {
    if (error instanceof Error && error.message.includes("Not authenticated")) {
      return sendError(res, 401, "AUTH_REQUIRED", error.message);
    }
    return handleApiError(
      req,
      res,
      error,
      "Failed to render entity markdown",
      "DB_QUERY_FAILED",
      "APIError:entity_markdown"
    );
  }
});

// GET /entities/:id/html - Render a `rendered_page` entity as a standalone HTML
// page. Accepts ?access_token=<guest_token> for unauthenticated (guest) reads;
// authenticated users may omit it. 404s for any entity_type other than
// `rendered_page` so the publish surface stays explicit.
app.get("/entities/:id/html", async (req, res) => {
  try {
    const entityId = req.params.id;
    const principal = await resolveRoutePrincipal(req, ["user", "guest"]);

    let current: EntityWithProvenance | null;
    if (principal.kind === "guest") {
      // The same per-entity decision as GET /entities/:id.
      const decision = await decideGuestEntityDetailRead(principal, entityId);
      if (decision.kind === "refused") throw decision.error;
      current = decision.kind === "readable" ? decision.entity : null;
    } else {
      const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
      const { data: entity, error: entityError } = await db
        .from("entities")
        .select("id, user_id, entity_type")
        .eq("id", entityId)
        .eq("user_id", userId)
        .single();
      if (entityError || !entity) {
        return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
      }
      await enforceRetrieveForEntityIds([entityId], userId);
      const { getEntityWithProvenance } = await import("./services/entity_queries.js");
      current = await getEntityWithProvenance(entityId, false);
    }
    if (!current) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
    }
    if (current.entity_type !== "rendered_page") {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity is not a rendered_page");
    }

    const snap = (current.snapshot ?? {}) as Record<string, unknown>;
    const title = typeof snap.title === "string" ? snap.title : "Untitled";
    const htmlBody = typeof snap.html_body === "string" ? snap.html_body : "";
    const metaDescription =
      typeof snap.meta_description === "string" ? snap.meta_description : undefined;
    const customCss = typeof snap.custom_css === "string" ? snap.custom_css : undefined;

    const { renderRenderedPageHtml } = await import("./services/rendered_page/html_template.js");
    const html = renderRenderedPageHtml({ title, htmlBody, metaDescription, customCss });

    const etag = current.last_observation_at
      ? `W/"${Buffer.from(current.last_observation_at).toString("base64")}"`
      : undefined;
    if (etag) res.setHeader("ETag", etag);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    // Author scripts stay blocked. Opted-in copy blocks permit only the fixed
    // renderer-owned helper, confined to an opaque-origin sandbox.
    const { renderedPageContentSecurityPolicy } =
      await import("./services/rendered_page/copy_controls.js");
    res.setHeader("Content-Security-Policy", renderedPageContentSecurityPolicy(htmlBody));
    res.setHeader("X-Content-Type-Options", "nosniff");
    // The reply is HTML, so name the returned entity for the read log.
    recordReadLogResult(res, {
      entity_id: current.entity_id ?? entityId,
      entity_type: current.entity_type,
    });
    return res.send(html);
  } catch (error) {
    if (error instanceof GuestTokenInvalidError || error instanceof GuestTokenScopeError) {
      return handleApiError(req, res, error, "Failed to render entity HTML");
    }
    if (error instanceof Error && error.message.includes("Not authenticated")) {
      if (isAdmissionLookupFailure(req)) return sendAdmissionUnavailable(res);
      return sendError(res, 401, "AUTH_REQUIRED", "Missing Bearer token", {
        hint: "AAuth-signed agents can authenticate without Bearer once an active agent_grant matches their identity. Create a grant via Inspector → Agents → Grants.",
        sandbox: { available: false },
      });
    }
    return handleApiError(
      req,
      res,
      error,
      "Failed to render entity HTML",
      "DB_QUERY_FAILED",
      "APIError:entity_html"
    );
  }
});

// POST /entities/:id/batch_correct - Atomic multi-field correction (Phase 4).
// Shares the same backend as Phase 4b `neotoma edit` CLI; the Inspector Edit
// tab issues one of these per save instead of N POST /correct calls so the
// optimistic concurrency check and schema validation are atomic.
app.post("/entities/:id/batch_correct", async (req, res) => {
  try {
    const entityId = req.params.id;
    const userId = await getAuthenticatedUserId(req, req.body?.user_id as string | undefined);

    const { data: entity, error: entityError } = await db
      .from("entities")
      .select("id, user_id")
      .eq("id", entityId)
      .eq("user_id", userId)
      .single();

    if (entityError || !entity) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
    }

    const body = req.body as
      | {
          changes?: Array<{ field: string; value: unknown }>;
          expected_last_observation_at?: string | null;
          overwrite?: boolean;
          idempotency_prefix?: string;
        }
      | undefined;
    if (!body?.changes || !Array.isArray(body.changes)) {
      return sendError(res, 400, "VALIDATION_ERROR", "`changes` array is required");
    }

    const { applyBatchCorrection } = await import("./services/batch_correction.js");
    const result = await applyBatchCorrection({
      entity_id: entityId,
      user_id: userId,
      expected_last_observation_at: body.expected_last_observation_at ?? null,
      overwrite: body.overwrite === true,
      changes: body.changes,
      idempotency_prefix: body.idempotency_prefix,
    });

    if (result.status === "conflict") {
      return res.status(409).json({ success: false, ...result });
    }
    if (result.status === "validation_error") {
      return res.status(400).json({ success: false, ...result });
    }
    return res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof Error && error.message.includes("Not authenticated")) {
      return sendError(res, 401, "AUTH_REQUIRED", error.message);
    }
    // Capability denial: same 403 `capability_denied` envelope as /correct.
    if (error instanceof AgentCapabilityError) {
      return handleApiError(
        req,
        res,
        error,
        "Failed to apply batch correction",
        "DB_QUERY_FAILED",
        "AgentCapabilityRejection:entity_batch_correct"
      );
    }
    logError("APIError:entity_batch_correct", req, error);
    const message = error instanceof Error ? error.message : "Failed to apply batch correction";
    return sendError(res, 500, "DB_QUERY_FAILED", message);
  }
});

// GET /api/entities/:id/observations - Get observations for entity (FU-601)
// REQUIRES AUTHENTICATION - verifies entity belongs to authenticated user
app.get("/entities/:id/observations", async (req, res) => {
  try {
    const entityId = req.params.id;
    const principal = await resolveRoutePrincipal(req, ["user", "guest"]);
    // A guest link serves the current view only (GET /entities/:id and /html).
    if (principal.kind === "guest") await refuseGuestEntityListRead(principal);
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const { data: entity, error: entityError } = await db
      .from("entities")
      .select("id")
      .eq("id", entityId)
      .eq("user_id", userId) // SECURITY: Only return if belongs to authenticated user
      .single();

    if (isReadUnavailable(entityError)) return sendReadUnavailable(res);
    if (entityError || !entity) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
    }
    await enforceRetrieveForEntityIds([entityId], userId);

    const limit = parseInt(req.query.limit as string) || 100;
    const offset = parseInt(req.query.offset as string) || 0;

    // Get observations for this entity - filter by user_id for security
    const { data, error, count } = await db
      .from("observations")
      .select("*", { count: "exact" })
      .eq("entity_id", entityId)
      .eq("user_id", userId) // SECURITY: Only return observations for authenticated user
      .order("observed_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) throw error;

    const rows = (data || []) as Record<string, unknown>[];
    const enriched = await attachSourceLabelsToObservations(userId, rows);

    return res.json({
      observations: enriched,
      total: count || 0,
      limit,
      offset,
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get observations",
      "DB_QUERY_FAILED",
      "APIError:entity_observations"
    );
  }
});

// GET /api/entities/:id/relationships - Get relationships for entity (FU-601)
// REQUIRES AUTHENTICATION - verifies entity belongs to authenticated user
app.get("/entities/:id/relationships", async (req, res) => {
  try {
    const entityId = req.params.id;
    const principal = await resolveRoutePrincipal(req, ["user", "guest"]);
    // A guest link serves the current view only (GET /entities/:id and /html).
    if (principal.kind === "guest") await refuseGuestEntityListRead(principal);
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    // A grant with no retrieve entry is refused whether or not the entity
    // exists (enforce: 403; audit: one would_refuse line), before any lookup.
    const bindingRefusalLogged = enforceRetrieveBinding();
    const { data: entity, error: entityError } = await db
      .from("entities")
      .select("id")
      .eq("id", entityId)
      .eq("user_id", userId) // SECURITY: Only return if belongs to authenticated user
      .single();

    if (isReadUnavailable(entityError)) return sendReadUnavailable(res);
    if (entityError || !entity) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
    }

    // Opt-in agent-grant retrieve scope: the named entity must be covered,
    // and edges whose other endpoint is of a type the grant may not read are
    // dropped by the query itself.
    const rootWouldBeRefused =
      (await enforceRetrieveForEntityIds([entityId], userId, {
        refusalLogged: bindingRefusalLogged,
      })) || bindingRefusalLogged;
    // Audit mode: a read enforce would refuse has no `would_narrow` to log.
    const retrieveScope = narrowingScopeForList(undefined, { skipAuditLog: rootWouldBeRefused });
    const relationshipColumns = ["source_entity_id", "target_entity_id"];

    // Get relationships where this entity is the source - filter by user_id
    const { data: outgoing, error: outgoingError } = await narrowQueryToScope(
      db
        .from("relationship_snapshots")
        .select("*")
        .eq("source_entity_id", entityId)
        .eq("user_id", userId), // SECURITY: Only return relationships for authenticated user
      retrieveScope,
      relationshipColumns,
      userId
    );

    if (outgoingError) throw outgoingError;

    // Get relationships where this entity is the target - filter by user_id
    const { data: incoming, error: incomingError } = await narrowQueryToScope(
      db
        .from("relationship_snapshots")
        .select("*")
        .eq("target_entity_id", entityId)
        .eq("user_id", userId), // SECURITY: Only return relationships for authenticated user
      retrieveScope,
      relationshipColumns,
      userId
    );

    if (incomingError) throw incomingError;

    // Add id field for frontend compatibility (use relationship_key)
    const formatRelationships = (rels: any[]) =>
      (rels || []).map((rel: any) => ({
        ...rel,
        id: rel.relationship_key,
      }));

    const formattedOutgoing = formatRelationships(outgoing);
    const formattedIncoming = formatRelationships(incoming);

    const expandEntities = req.query.expand_entities === "true";
    let relatedEntities: Record<string, any> | undefined;

    if (expandEntities) {
      const relatedIds = new Set<string>();
      for (const rel of [...(outgoing || []), ...(incoming || [])]) {
        if (rel.source_entity_id && rel.source_entity_id !== entityId)
          relatedIds.add(rel.source_entity_id);
        if (rel.target_entity_id && rel.target_entity_id !== entityId)
          relatedIds.add(rel.target_entity_id);
      }
      if (relatedIds.size > 0) {
        const idsArr = Array.from(relatedIds);
        const [snapshotsResult, entitiesResult] = await Promise.all([
          db.from("entity_snapshots").select("*").in("entity_id", idsArr).eq("user_id", userId),
          db
            .from("entities")
            .select("id, canonical_name, entity_type")
            .in("id", idsArr)
            .eq("user_id", userId),
        ]);
        if (isReadUnavailable(snapshotsResult.error)) throw snapshotsResult.error;
        if (isReadUnavailable(entitiesResult.error)) throw entitiesResult.error;

        // Merge snapshot + entity rows so callers always get canonical_name
        // and entity_type even when the snapshot row is missing.
        const canonicalNames = new Map<string, string>();
        const entityTypes = new Map<string, string>();
        if (!entitiesResult.error && entitiesResult.data) {
          for (const ent of entitiesResult.data) {
            if (ent.canonical_name) canonicalNames.set(ent.id, ent.canonical_name);
            if (ent.entity_type) entityTypes.set(ent.id, ent.entity_type);
          }
        }

        relatedEntities = {};
        if (!snapshotsResult.error && snapshotsResult.data) {
          for (const e of snapshotsResult.data) {
            if (!e.canonical_name && canonicalNames.has(e.entity_id)) {
              e.canonical_name = canonicalNames.get(e.entity_id);
            }
            if (!e.entity_type && entityTypes.has(e.entity_id)) {
              e.entity_type = entityTypes.get(e.entity_id);
            }
            relatedEntities[e.entity_id] = e;
          }
        }
        // Fill in entities that have no snapshot row yet.
        for (const rid of idsArr) {
          if (relatedEntities[rid]) continue;
          relatedEntities[rid] = {
            entity_id: rid,
            canonical_name: canonicalNames.get(rid) ?? null,
            entity_type: entityTypes.get(rid) ?? null,
          };
        }

        // Resolve schema-derived entity_type_label via the registry once per
        // distinct type (best effort; non-fatal).
        try {
          const { SchemaRegistryService } = await import("./services/schema_registry.js");
          const registry = new SchemaRegistryService();
          const distinctTypes = [...new Set(Array.from(entityTypes.values()).filter(Boolean))];
          const labelByType = new Map<string, string>();
          for (const t of distinctTypes) {
            const schema = await registry.loadActiveSchema(t, userId);
            if (schema?.metadata?.label) labelByType.set(t, schema.metadata.label);
          }
          for (const rid of Object.keys(relatedEntities)) {
            const type = relatedEntities[rid]?.entity_type;
            if (type && labelByType.has(type)) {
              relatedEntities[rid].entity_type_label = labelByType.get(type);
            }
          }
        } catch (err) {
          // Ignore — expansions without labels are still useful.
          console.warn(
            "Failed to attach entity_type_label to related entities:",
            err instanceof Error ? err.message : err
          );
        }
      }
    }

    // Decorate relationship rows with top-level convenience fields so clients
    // don't have to look up `related_entities` per row. Only populated when
    // `expand_entities=true`.
    const decorateRelationship = (rel: any) => {
      if (!relatedEntities) return rel;
      const src = relatedEntities[rel.source_entity_id];
      const tgt = relatedEntities[rel.target_entity_id];
      return {
        ...rel,
        source_entity_name: src?.canonical_name ?? null,
        source_entity_type: src?.entity_type ?? null,
        source_entity_type_label: src?.entity_type_label ?? null,
        target_entity_name: tgt?.canonical_name ?? null,
        target_entity_type: tgt?.entity_type ?? null,
        target_entity_type_label: tgt?.entity_type_label ?? null,
      };
    };

    const decoratedOutgoing = expandEntities
      ? formattedOutgoing.map(decorateRelationship)
      : formattedOutgoing;
    const decoratedIncoming = expandEntities
      ? formattedIncoming.map(decorateRelationship)
      : formattedIncoming;

    const responseBody: Record<string, any> = {
      outgoing: decoratedOutgoing,
      incoming: decoratedIncoming,
      relationships: [...decoratedOutgoing, ...decoratedIncoming],
      ...(retrieveScope ? { narrowed_by_capability: true } : {}),
    };
    if (relatedEntities) {
      responseBody.related_entities = relatedEntities;
    }

    return res.json(responseBody);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get relationships",
      "DB_QUERY_FAILED",
      "APIError:entity_relationships"
    );
  }
});

// GET /api/schemas - List all schemas (FU-XXX)
// REQUIRES AUTHENTICATION - returns global schemas + user-specific schemas for authenticated user
app.get("/schemas", async (req, res) => {
  try {
    // Get authenticated user_id (REQUIRED)
    // For Ed25519 tokens, user_id may be in query params; for session tokens, it's extracted from token
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);

    const keyword = req.query.keyword as string | undefined;
    const filterEntityType = req.query.entity_type as string | undefined;
    const limitRaw = req.query.limit as string | undefined;
    const offsetRaw = req.query.offset as string | undefined;
    const limit = limitRaw && /^\d+$/.test(limitRaw) ? Math.max(0, parseInt(limitRaw, 10)) : 100;
    const offset = offsetRaw && /^\d+$/.test(offsetRaw) ? Math.max(0, parseInt(offsetRaw, 10)) : 0;

    const { SchemaRegistryService } = await import("./services/schema_registry.js");
    const schemaRegistry = new SchemaRegistryService();

    // Get schemas — scoped to this principal so the version each row reports is
    // the one this caller's reads and writes actually resolve.
    //
    // #2356: this passed no userId. `listEntityTypes` then had no way to apply
    // the user-overrides-global precedence, so the version it reported for a
    // type with an active user-scoped override was decided by row order — and
    // disagreed with `GET /schemas/:entity_type`, `describe_entity_type` and the
    // write path, all of which resolve scoped. The post-filter below only ever
    // restricted WHICH entity types appear; it never corrected the version, so
    // it could not compensate. `userId` is already required above, so scoping
    // here changes no caller's authorization, only the accuracy of the version.
    const catalog = await schemaRegistry.listEntityTypesResult(keyword, userId);
    const allSchemas = catalog.entity_types;
    const summary = req.query.summary === "true";
    if (summary) {
      const selected = filterEntityType
        ? allSchemas.filter((schema) => schema.entity_type === filterEntityType)
        : allSchemas;
      const sorted = [...selected].sort((a, b) => a.entity_type.localeCompare(b.entity_type));
      const page = sorted.slice(offset, offset + limit);
      const reasons = [...catalog.registry_coverage.reasons];
      if (filterEntityType) reasons.push("filtered");
      if (offset !== 0 || page.length !== sorted.length) reasons.push("paginated");
      const complete = catalog.registry_coverage.state === "complete" && reasons.length === 0;
      return res.json({
        schemas: page.map(
          ({ entity_type, schema_version, field_names, planning, planning_error }) => ({
            entity_type,
            schema_version,
            field_count: field_names.length,
            ...(planning ? { planning } : {}),
            ...(planning_error ? { planning_error } : {}),
          })
        ),
        total: sorted.length,
        limit,
        offset,
        registry_coverage: {
          ...catalog.registry_coverage,
          state: complete ? "complete" : "unknown",
          reasons: [...new Set(reasons)].sort(),
          returned_count: page.length,
          exhausted: complete,
          scope: { ...catalog.registry_coverage.scope, entity_type: filterEntityType || null },
        },
      });
    }

    // Filter to only show global schemas (user_id is null) or user-specific schemas for this user
    // Also fetch metadata (including icons) for each schema
    const { data: dbSchemas, error: dbError } = await db
      .from("schema_registry")
      .select("entity_type, metadata")
      .eq("active", true)
      .or(`user_id.is.null,user_id.eq.${userId}`); // SECURITY: Only global or user's schemas

    if (dbError) throw dbError;

    const allowedEntityTypes = new Set((dbSchemas || []).map((s: any) => s.entity_type));
    let filteredSchemas = allSchemas.filter((s) => allowedEntityTypes.has(s.entity_type));

    // Filter by entity_type if provided
    if (filterEntityType) {
      filteredSchemas = filteredSchemas.filter((s) => s.entity_type === filterEntityType);
    }

    // Enrich schemas with metadata (including icons)
    const schemaMetadataMap = new Map(
      (dbSchemas || []).map((s: any) => [s.entity_type, s.metadata || {}])
    );

    const enrichedSchemas = filteredSchemas.map((schema) => ({
      ...schema,
      metadata: schemaMetadataMap.get(schema.entity_type) || {},
    }));

    // Filter out test schemas (marked with metadata.test === true)
    const productionSchemas = enrichedSchemas.filter((schema) => {
      const metadata = (schema.metadata || {}) as Record<string, unknown>;
      return metadata["test"] !== true;
    });

    const sortedSchemas = productionSchemas.sort((a, b) =>
      String(a.entity_type).localeCompare(String(b.entity_type))
    );
    const paginatedSchemas = sortedSchemas.slice(offset, offset + limit);

    return res.json({
      schemas: paginatedSchemas,
      registry_coverage: {
        ...catalog.registry_coverage,
        state: "unknown",
        exhausted: false,
        returned_count: paginatedSchemas.length,
        reasons: [
          ...new Set([...catalog.registry_coverage.reasons, "legacy_filtered_view"]),
        ].sort(),
        scope: { ...catalog.registry_coverage.scope, entity_type: filterEntityType || null },
      },
      total: productionSchemas.length,
      limit,
      offset,
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to list schemas",
      "DB_QUERY_FAILED",
      "APIError:schemas_list"
    );
  }
});

// GET /api/schemas/:entity_type - Get specific schema (FU-XXX)
// GET /instance-policy — describe this instance's data policy (#1974/#1975).
//
// Deliberately takes no user_id or instance identifier: the policy is
// instance-wide, so every authenticated caller sees the same record and there
// is no parameter through which one caller could address another scope. Auth is
// still required — the policy shape reveals what kind of data the instance
// handles.
app.get("/instance-policy", async (req, res) => {
  try {
    await getAuthenticatedUserId(req, undefined);
    const { getInstancePolicyResult } = await import("./services/instance_policy.js");
    const result = await getInstancePolicyResult();
    // Explicit null, never 404 and never {} — "no policy configured" must not
    // be mistakable for "denies everything". entity_id rides alongside so a
    // remote client (CLI `instance-policy set`) can resolve the id needed to
    // `correct` an existing policy without a local database connection.
    return res.json({ policy: result.policy ?? null, entity_id: result.entity_id ?? null });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to read instance policy",
      "DB_QUERY_FAILED",
      "APIError:instance-policy"
    );
  }
});

app.get("/schemas/:entity_type", async (req, res) => {
  try {
    const entityType = decodeURIComponent(req.params.entity_type);
    const { SchemaRegistryService } = await import("./services/schema_registry.js");
    const schemaRegistry = new SchemaRegistryService();

    // SECURITY (GHSA-f48j-993h-g6qr): `user_id` selects the schema SCOPE that
    // loadActiveSchema reads — a user-scoped row shadows the global one — so it
    // carries the safety meaning for this route and must be validated against
    // the authenticated principal, never used as supplied.
    //
    // This route previously initialised `userId` straight from
    // `req.query.user_id` and ran its own Bearer/session handling, so the query
    // value became the scope rather than a request for one. That bespoke block
    // is removed in favour of the shared guard its sibling GET /schemas already
    // uses. Nothing is lost by removing it: the app-wide auth middleware runs
    // ahead of this route (this path is not on the public allowlist, which is
    // only /openapi*.yaml, /health and /ready), validates Ed25519 bearers
    // *including the request signature*, falls through to the same
    // validateSessionToken for session bearers, stamps the principal, and 401s
    // an unresolvable token. The route-level copy did strictly less — no
    // signature verification, and a silent fall-through that kept the
    // caller-supplied id when validation failed.
    //
    // Legitimate callers are unaffected: the CLI's optional --user-id and the
    // eval harness pass nothing by default, so the principal resolves itself,
    // and getAuthenticatedUserId still honours the local-dev override for CLI
    // and dev flows. Built-in/code-defined schema discovery is unchanged — it
    // is the fallback below, reached the same way once the scope is resolved.
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);

    // Try to load active schema (global or user-specific), then fallback to code-defined schemas
    let schema = await schemaRegistry.loadActiveSchema(entityType, userId);

    if (!schema) {
      const { ENTITY_SCHEMAS } = await import("./services/schema_definitions.js");
      const normalized = entityType.toLowerCase().trim().replace(/\s+/g, "_");
      const codeSchema = ENTITY_SCHEMAS[entityType] ?? ENTITY_SCHEMAS[normalized];
      if (codeSchema) {
        schema = {
          id: "",
          entity_type: codeSchema.entity_type,
          schema_version: codeSchema.schema_version,
          schema_definition: codeSchema.schema_definition,
          reducer_config: codeSchema.reducer_config,
          active: true,
          created_at: new Date().toISOString(),
        };
      }
    }

    if (!schema) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", `Schema not found: ${entityType}`);
    }

    return res.json(schema);
  } catch (error) {
    // Routed through handleApiError so a rejected user_id surfaces as 403 and an
    // unresolved principal as 401 — the same mapping GET /schemas gets. The
    // previous bespoke catch turned every failure into a 500, which would have
    // reported the guard's refusal as a server fault.
    return handleApiError(
      req,
      res,
      error,
      "Failed to get schema",
      "DB_QUERY_FAILED",
      "APIError:schema_detail"
    );
  }
});

/**
 * Fetch the most recent `relationship_observations.provenance` for each
 * relationship_key in the supplied set, and return the resulting
 * agent-attribution block keyed by relationship_key.
 *
 * `RelationshipSnapshot.provenance` is reducer provenance (field →
 * observation_id) and is NOT the AAuth / clientInfo attribution block the
 * Inspector wants to render. The actual attribution lives on the
 * contributing `relationship_observations` rows' `provenance` column (see
 * `src/crypto/agent_identity.ts` and `src/services/interpretation.ts`). To
 * avoid overloading the existing field, relationship responses now expose a
 * separate top-level `agent_attribution` field derived here.
 */
async function fetchLatestRelationshipAttribution(
  relationshipKeys: string[],
  userId: string
): Promise<Record<string, Record<string, unknown>>> {
  if (relationshipKeys.length === 0) return {};
  const { data, error } = await db
    .from("relationship_observations")
    .select("relationship_key, provenance, observed_at")
    .in("relationship_key", relationshipKeys)
    .eq("user_id", userId)
    .order("observed_at", { ascending: false });
  if (isReadUnavailable(error)) throw error;
  if (error || !data) return {};
  const out: Record<string, Record<string, unknown>> = {};
  for (const row of data as Array<{
    relationship_key: string;
    provenance: unknown;
    observed_at: string;
  }>) {
    if (out[row.relationship_key]) continue; // first (most recent) wins
    const prov = normaliseJsonBlob(row.provenance);
    if (prov && hasAttributionKeys(prov)) {
      out[row.relationship_key] = prov;
    }
  }
  return out;
}

function normaliseJsonBlob(value: unknown): Record<string, unknown> | null {
  if (!value) return null;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function hasAttributionKeys(obj: Record<string, unknown>): boolean {
  return (
    typeof obj.agent_public_key === "string" ||
    typeof obj.agent_thumbprint === "string" ||
    typeof obj.agent_sub === "string" ||
    typeof obj.client_name === "string" ||
    typeof obj.attribution_tier === "string" ||
    typeof obj.connection_id === "string"
  );
}

// GET /api/relationships - List all relationships with filtering (FU-XXX)
// REQUIRES AUTHENTICATION - all queries filtered by authenticated user_id
app.get("/relationships", async (req, res) => {
  try {
    // Get authenticated user_id (REQUIRED)
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);

    const relationshipType = req.query.relationship_type as string | undefined;
    const sourceEntityId = req.query.source_entity_id as string | undefined;
    const targetEntityId = req.query.target_entity_id as string | undefined;
    const limit = parseInt(req.query.limit as string) || 100;
    const offset = parseInt(req.query.offset as string) || 0;

    // Build query - ALWAYS filter by authenticated user_id
    let query = db
      .from("relationship_snapshots")
      .select("*", { count: "exact" })
      .eq("user_id", userId); // SECURITY: Always filter by authenticated user

    if (relationshipType) {
      query = query.eq("relationship_type", relationshipType);
    }
    if (sourceEntityId) {
      query = query.eq("source_entity_id", sourceEntityId);
    }
    if (targetEntityId) {
      query = query.eq("target_entity_id", targetEntityId);
    }

    // Opt-in agent-grant retrieve scope: only edges with both endpoints of an
    // allowed type, applied before the count and the page.
    const retrieveScope = narrowingScopeForList();
    query = narrowQueryToScope(
      query,
      retrieveScope,
      ["source_entity_id", "target_entity_id"],
      userId
    );

    // Stable pagination: tiebreak on the `relationship_key` primary key so rows
    // sharing a `last_observation_at` value (batch upserts) keep a fixed order
    // across paginated calls (docs/architecture/determinism.md). Same defect
    // class as issue #368 on /list_relationships and /retrieve_graph_neighborhood.
    const { data, error, count } = await query
      .order("last_observation_at", { ascending: false })
      .order("relationship_key", { ascending: true })
      .range(offset, offset + limit - 1);

    if (error) throw error;

    // Get unique entity IDs to fetch entity details
    const entityIds = new Set<string>();
    (data || []).forEach((rel: any) => {
      entityIds.add(rel.source_entity_id);
      entityIds.add(rel.target_entity_id);
    });

    // Fetch entity details - filter by user_id for security
    let entityMap = new Map<string, { canonical_name: string; entity_type: string }>();
    if (entityIds.size > 0) {
      const { data: entities, error: entityError } = await db
        .from("entities")
        .select("id, canonical_name, entity_type")
        .in("id", Array.from(entityIds))
        .eq("user_id", userId); // SECURITY: Only return entities for authenticated user

      if (isReadUnavailable(entityError)) throw entityError;
      if (!entityError && entities) {
        entityMap = new Map(
          entities.map((e: any) => [
            e.id,
            { canonical_name: e.canonical_name, entity_type: e.entity_type },
          ])
        );
      }
    }

    // Fetch latest agent attribution per relationship from
    // relationship_observations.provenance. The snapshot's own `provenance`
    // field is reducer provenance (field → observation_id), not AAuth /
    // clientInfo attribution, so we surface agent attribution separately.
    const attributionByKey = await fetchLatestRelationshipAttribution(
      (data || []).map((rel: any) => rel.relationship_key),
      userId
    );

    // Add id field and entity information for frontend compatibility
    const relationships = (data || []).map((rel: any) => {
      const sourceEntity = entityMap.get(rel.source_entity_id);
      const targetEntity = entityMap.get(rel.target_entity_id);
      const agentAttribution = attributionByKey[rel.relationship_key] ?? null;

      return {
        ...rel,
        id: rel.relationship_key,
        source_canonical_name: sourceEntity?.canonical_name,
        source_entity_type: sourceEntity?.entity_type,
        target_canonical_name: targetEntity?.canonical_name,
        target_entity_type: targetEntity?.entity_type,
        agent_attribution: agentAttribution,
      };
    });

    return res.json({
      relationships,
      total: count || 0,
      limit,
      offset,
      ...(retrieveScope ? { narrowed_by_capability: true } : {}),
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to list relationships",
      "DB_QUERY_FAILED",
      "APIError:relationships_list"
    );
  }
});

// GET /api/relationships/:id - Get specific relationship (FU-XXX)
// REQUIRES AUTHENTICATION - verifies relationship belongs to authenticated user
// Note: id is actually relationship_key (composite key)
app.get("/relationships/:id", async (req, res) => {
  try {
    // Get authenticated user_id (REQUIRED)
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);

    const relationshipKey = decodeURIComponent(req.params.id);

    // Verify relationship exists and belongs to authenticated user
    const { data, error } = await db
      .from("relationship_snapshots")
      .select("*")
      .eq("relationship_key", relationshipKey)
      .eq("user_id", userId) // SECURITY: Only return if belongs to authenticated user
      .single();

    if (error) {
      if (error.code === "PGRST116") {
        return sendError(
          res,
          404,
          "RESOURCE_NOT_FOUND",
          `Relationship not found: ${relationshipKey}`
        );
      }
      throw error;
    }

    // Fetch entity details - filter by user_id for security
    const { data: sourceEntity } = await db
      .from("entities")
      .select("canonical_name, entity_type")
      .eq("id", data.source_entity_id)
      .eq("user_id", userId) // SECURITY: Only return if belongs to authenticated user
      .single();

    const { data: targetEntity } = await db
      .from("entities")
      .select("canonical_name, entity_type")
      .eq("id", data.target_entity_id)
      .eq("user_id", userId) // SECURITY: Only return if belongs to authenticated user
      .single();

    // Derive agent attribution from the most recent contributing
    // relationship_observations.provenance row.
    const attributionByKey = await fetchLatestRelationshipAttribution(
      [data.relationship_key],
      userId
    );

    // Add id field and entity information for frontend compatibility
    return res.json({
      ...data,
      id: data.relationship_key,
      source_canonical_name: sourceEntity?.canonical_name,
      source_entity_type: sourceEntity?.entity_type,
      target_canonical_name: targetEntity?.canonical_name,
      target_entity_type: targetEntity?.entity_type,
      agent_attribution: attributionByKey[data.relationship_key] ?? null,
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get relationship",
      "DB_QUERY_FAILED",
      "APIError:relationship_detail"
    );
  }
});

// POST /api/relationships/snapshot - Get relationship snapshot with provenance
app.post("/relationships/snapshot", async (req, res) => {
  const parsed = RelationshipSnapshotRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:get_relationship_snapshot", req, { issues: parsed.error.issues });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const { relationship_type, source_entity_id, target_entity_id, user_id } = parsed.data;
    const userId = await getAuthenticatedUserId(req, user_id);
    const relationshipKey = `${relationship_type}:${source_entity_id}:${target_entity_id}`;

    const { data: snapshot, error: snapshotError } = await db
      .from("relationship_snapshots")
      .select("*")
      .eq("relationship_key", relationshipKey)
      .eq("user_id", userId)
      .maybeSingle();

    if (snapshotError) throw snapshotError;
    if (!snapshot) {
      return sendError(
        res,
        404,
        "RESOURCE_NOT_FOUND",
        `Relationship not found: ${relationshipKey}`
      );
    }

    const { data: observations, error: obsError } = await db
      .from("relationship_observations")
      .select(
        "id, source_id, observed_at, specificity_score, source_priority, metadata, provenance"
      )
      .eq("relationship_key", relationshipKey)
      .eq("user_id", userId)
      .order("observed_at", { ascending: false });

    if (obsError) throw obsError;

    // Derive the snapshot-level agent attribution from the most recent
    // observation that carries attribution keys. Reducer provenance on the
    // snapshot row is intentionally left untouched (it is a field →
    // observation_id map, not AAuth / clientInfo data).
    let agentAttribution: Record<string, unknown> | null = null;
    for (const obs of (observations ?? []) as Array<{
      provenance: unknown;
    }>) {
      const prov = normaliseJsonBlob(obs.provenance);
      if (prov && hasAttributionKeys(prov)) {
        agentAttribution = prov;
        break;
      }
    }

    return res.json({
      snapshot: { ...snapshot, agent_attribution: agentAttribution },
      observations: observations ?? [],
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get relationship snapshot",
      "DB_QUERY_FAILED",
      "APIError:relationship_snapshot"
    );
  }
});

// GET /api/timeline - Get timeline events with filtering (FU-303)
// REQUIRES AUTHENTICATION - filters events through timeline_events.user_id
app.get("/timeline", async (req, res) => {
  try {
    // Get authenticated user_id (REQUIRED)
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);

    const startDate = req.query.start_date as string | undefined;
    const endDate = req.query.end_date as string | undefined;
    const eventType = req.query.event_type as string | undefined;
    const entityId = req.query.entity_id as string | undefined;
    const limit = parseInt(req.query.limit as string) || 100;
    const offset = parseInt(req.query.offset as string) || 0;
    const rawOrderBy = String(req.query.order_by ?? "event_timestamp")
      .trim()
      .toLowerCase();

    // Opt-in agent-grant retrieve scope: only events whose entity has an
    // allowed type, applied before the count and the page.
    const timeline = await listTimelineEventsForUser(userId, {
      startDate,
      endDate,
      eventType,
      entityId,
      limit,
      offset,
      orderBy: rawOrderBy,
      retrieveScope: narrowingScopeForList(),
    });
    return res.json(timeline);
  } catch (error) {
    if (error instanceof Error && error.message.includes("Not authenticated")) {
      return sendError(res, 401, "AUTH_REQUIRED", error.message);
    }
    if (error instanceof AgentCapabilityError) {
      return handleApiError(req, res, error, "Failed to get timeline");
    }
    logError("APIError:timeline", req, error);
    const message = error instanceof Error ? error.message : "Failed to get timeline";
    // Include error code if available (for db errors)
    const errorCode = (error as any)?.code;
    const errorDetails = errorCode ? { code: errorCode, message } : { message };
    return sendError(res, 500, "DB_QUERY_FAILED", message, errorDetails);
  }
});

// GET /api/timeline/:id - Get one timeline event by ID (FU-303)
// REQUIRES AUTHENTICATION - verifies event belongs to authenticated user
app.get("/timeline/:id", async (req, res) => {
  try {
    const eventId = decodeURIComponent(req.params.id);
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    // A grant with no retrieve entry is refused whether or not the event exists
    // (enforce: 403; audit: one would_refuse line), before any lookup.
    const bindingRefusalLogged = enforceRetrieveBinding();

    const event = await getTimelineEventForUser(userId, eventId);
    if (!event) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Timeline event not found");
    }
    // Opt-in agent-grant retrieve scope: the event's entity must be covered.
    await enforceRetrieveForEventEntity(event.entity_id, userId, "getTimelineById", {
      refusalLogged: bindingRefusalLogged,
    });

    return res.json({ event });
  } catch (error) {
    if (error instanceof Error && error.message.includes("Not authenticated")) {
      return sendError(res, 401, "AUTH_REQUIRED", error.message);
    }
    if (error instanceof AgentCapabilityError) {
      return handleApiError(req, res, error, "Failed to get timeline event");
    }
    logError("APIError:timeline_detail", req, error);
    const message = error instanceof Error ? error.message : "Failed to get timeline event";
    const errorCode = (error as { code?: string })?.code;
    const errorDetails = errorCode ? { code: errorCode, message } : { message };
    return sendError(res, 500, "DB_QUERY_FAILED", message, errorDetails);
  }
});

// GET /api/record_activity - Cross-table recent rows for inspector (ordered by latest timestamps)
// REQUIRES AUTHENTICATION
app.get("/record_activity", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const limit = parseInt(String(req.query.limit ?? "50"), 10) || 50;
    const offset = parseInt(String(req.query.offset ?? "0"), 10) || 0;
    const recordTypes = parseRecordActivityTypesQuery(req.query.record_types);
    // Opt-in agent-grant retrieve scope: only rows whose entity (or, for an
    // edge, both endpoints) has an allowed type, applied before paging.
    const retrieveScope = narrowingScopeForList();
    const result = await listRecentRecordActivity(userId, {
      limit,
      offset,
      ...(recordTypes?.length ? { recordTypes } : {}),
      ...(retrieveScope ? { retrieveScopeTypes: retrieveScope.types } : {}),
    });
    return res.json(retrieveScope ? { ...result, narrowed_by_capability: true } : result);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to list recent record activity",
      "DB_QUERY_FAILED",
      "APIError:record_activity"
    );
  }
});

// GET /api/agents — Directory of distinct agents seen across the write-path tables
// REQUIRES AUTHENTICATION
app.get("/agents", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const result = await listAgents(userId);
    return res.json(result);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to list agents",
      "DB_QUERY_FAILED",
      "APIError:agents_list"
    );
  }
});

// ============================================================================
// /agents/grants — Stronger AAuth Admission management surface
//
// Ergonomic wrappers over the agent_grant entity store for the Inspector
// grants page and CLI tooling. The structured-store routes
// (`store_structured`, `correct`) remain available for agents that hold
// the bootstrap capability and want to manage grants programmatically.
// All routes require an authenticated user and operate strictly within
// that user's scope. Cross-user grant access is rejected at the route
// layer (not just the UI). See docs/subsystems/agent_attribution_integration.md.
//
// REGISTERED BEFORE `/agents/:key` so Express's first-match ordering does
// not route `/agents/grants` into the observed-agents handler.
// ============================================================================

const grantsCommonHandlers = {
  errorEnvelopeFromGrantError: (err: unknown) => {
    const e = err as { code?: string; statusCode?: number; message?: string };
    if (
      e &&
      typeof e === "object" &&
      typeof e.code === "string" &&
      typeof e.statusCode === "number"
    ) {
      return {
        statusCode: e.statusCode,
        envelope: buildErrorEnvelope(e.code.toUpperCase(), e.message ?? "Grant error", {
          code: e.code,
        }),
      };
    }
    return null;
  },
};

app.get("/agents/grants", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const { listGrantsForUser } = await import("./services/agent_grants.js");
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const query = typeof req.query.q === "string" ? req.query.q : undefined;
    const grants = await listGrantsForUser(userId, {
      status: (status as any) || "all",
      query,
    });
    return res.json({ grants });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to list agent grants",
      "DB_QUERY_FAILED",
      "APIError:agents_grants_list"
    );
  }
});

app.get("/agents/grants/:id", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const { getGrant } = await import("./services/agent_grants.js");
    const grant = await getGrant(userId, req.params.id);
    if (!grant) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", `Agent grant not found: ${req.params.id}`);
    }
    return res.json({ grant });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to fetch agent grant",
      "DB_QUERY_FAILED",
      "APIError:agents_grants_detail"
    );
  }
});

app.post("/agents/grants", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(
      req,
      (req.body?.user_id as string | undefined) ?? undefined
    );
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { createGrant, grantAdmissionWarnings } = await import("./services/agent_grants.js");
    const grant = await createGrant(userId, {
      label: typeof body.label === "string" ? body.label : "",
      capabilities: Array.isArray(body.capabilities) ? (body.capabilities as any) : [],
      status: (body.status as any) ?? "active",
      match_sub: typeof body.match_sub === "string" ? body.match_sub : null,
      match_iss: typeof body.match_iss === "string" ? body.match_iss : null,
      match_thumbprint: typeof body.match_thumbprint === "string" ? body.match_thumbprint : null,
      notes: typeof body.notes === "string" ? body.notes : null,
    });
    const warnings = grantAdmissionWarnings(grant);
    return res.status(201).json(warnings.length > 0 ? { grant, warnings } : { grant });
  } catch (error) {
    const mapped = grantsCommonHandlers.errorEnvelopeFromGrantError(error);
    if (mapped) {
      return res.status(mapped.statusCode).json(mapped.envelope);
    }
    return handleApiError(
      req,
      res,
      error,
      "Failed to create agent grant",
      "DB_QUERY_FAILED",
      "APIError:agents_grants_create"
    );
  }
});

app.patch("/agents/grants/:id", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(
      req,
      (req.body?.user_id as string | undefined) ?? undefined
    );
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { updateGrantFields, grantAdmissionWarnings } =
      await import("./services/agent_grants.js");
    const updates: Record<string, unknown> = {};
    if (typeof body.label === "string") updates.label = body.label;
    if (Array.isArray(body.capabilities)) updates.capabilities = body.capabilities;
    if (body.notes === null || typeof body.notes === "string") updates.notes = body.notes;
    if (body.match_sub === null || typeof body.match_sub === "string")
      updates.match_sub = body.match_sub;
    if (body.match_iss === null || typeof body.match_iss === "string")
      updates.match_iss = body.match_iss;
    if (body.match_thumbprint === null || typeof body.match_thumbprint === "string") {
      updates.match_thumbprint = body.match_thumbprint;
    }
    const grant = await updateGrantFields(userId, req.params.id, updates as any);
    const warnings = grantAdmissionWarnings(grant);
    return res.json(warnings.length > 0 ? { grant, warnings } : { grant });
  } catch (error) {
    const mapped = grantsCommonHandlers.errorEnvelopeFromGrantError(error);
    if (mapped) {
      return res.status(mapped.statusCode).json(mapped.envelope);
    }
    return handleApiError(
      req,
      res,
      error,
      "Failed to update agent grant",
      "DB_QUERY_FAILED",
      "APIError:agents_grants_update"
    );
  }
});

async function setGrantStatusRoute(
  req: express.Request,
  res: express.Response,
  next: "active" | "suspended" | "revoked"
) {
  try {
    const userId = await getAuthenticatedUserId(
      req,
      (req.body?.user_id as string | undefined) ?? undefined
    );
    const { setStatus } = await import("./services/agent_grants.js");
    const grant = await setStatus(userId, req.params.id, next);
    return res.json({ grant });
  } catch (error) {
    const mapped = grantsCommonHandlers.errorEnvelopeFromGrantError(error);
    if (mapped) {
      return res.status(mapped.statusCode).json(mapped.envelope);
    }
    return handleApiError(
      req,
      res,
      error,
      `Failed to ${next === "active" ? "restore" : next} agent grant`,
      "DB_QUERY_FAILED",
      `APIError:agents_grants_${next}`
    );
  }
}

app.post("/guest-access-tokens/:id/revoke", async (req, res) => {
  try {
    if (requestPrincipal(req)?.kind === "guest")
      return res
        .status(403)
        .json(buildErrorEnvelope("FORBIDDEN", "Owner authentication is required."));
    const userId = await getAuthenticatedUserId(req);
    const { revokeGuestAccessToken, GuestTokenRevocationError } =
      await import("./services/guest_access_token.js");
    try {
      if (Object.keys(req.query).length)
        throw new GuestTokenRevocationError(400, "Query parameters are not accepted.");
      return res.json(await revokeGuestAccessToken(userId, req.params.id, req.body));
    } catch (error) {
      if (error instanceof GuestTokenRevocationError)
        return res.status(error.status).json(buildErrorEnvelope(error.code, error.message));
      throw error;
    }
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Guest token revocation failed.",
      "DB_QUERY_FAILED",
      "APIError:guest_token_revoke"
    );
  }
});

app.post("/agents/grants/:id/suspend", (req, res) => setGrantStatusRoute(req, res, "suspended"));
app.post("/agents/grants/:id/revoke", (req, res) => setGrantStatusRoute(req, res, "revoked"));
app.post("/agents/grants/:id/restore", (req, res) => setGrantStatusRoute(req, res, "active"));

// GET /api/agents/:key — One agent's identity + rollup counts
// REQUIRES AUTHENTICATION
app.get("/agents/:key", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const agentKey = decodeURIComponent(req.params.key);
    const agent = await getAgent(userId, agentKey);
    if (!agent) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", `Agent not found: ${agentKey}`);
    }
    return res.json({ agent });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get agent",
      "DB_QUERY_FAILED",
      "APIError:agents_detail"
    );
  }
});

// GET /api/agents/:key/records — Records (observations / sources / relationships / etc.)
// written by this agent, in `RecordActivityItem` shape for reuse in the
// Inspector's activity feed component.
// REQUIRES AUTHENTICATION
app.get("/agents/:key/records", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const agentKey = decodeURIComponent(req.params.key);
    const limit = parseInt(String(req.query.limit ?? "50"), 10) || 50;
    const offset = parseInt(String(req.query.offset ?? "0"), 10) || 0;
    const result = await listAgentRecords(userId, agentKey, limit, offset);
    return res.json(result);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to list agent records",
      "DB_QUERY_FAILED",
      "APIError:agents_records"
    );
  }
});

// GET /recent_conversations/:conversation_id — Inspector: one conversation with nested messages
app.get("/recent_conversations/:conversation_id", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const conversationId = String(req.params.conversation_id ?? "").trim();
    const item = await getRecentConversationById(userId, conversationId);
    if (!item) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Conversation not found");
    }
    return res.json(item);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to load conversation",
      "DB_QUERY_FAILED",
      "APIError:recent_conversation_detail"
    );
  }
});

// GET /recent_conversations — Inspector: conversations with nested messages (SQLite)
app.get("/recent_conversations", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const limit = parseInt(String(req.query.limit ?? "25"), 10) || 25;
    const offset = parseInt(String(req.query.offset ?? "0"), 10) || 0;
    const activity_after =
      typeof req.query.activity_after === "string" ? req.query.activity_after.trim() || null : null;
    const activity_before =
      typeof req.query.activity_before === "string"
        ? req.query.activity_before.trim() || null
        : null;
    const agentKeyRaw = typeof req.query.agent_key === "string" ? req.query.agent_key.trim() : "";
    // UI and bookmarks may send agent_key=all; never treat that as a real deriveAgentKey value.
    const agent_key =
      agentKeyRaw.length > 0 && agentKeyRaw.toLowerCase() !== "all" ? agentKeyRaw : null;
    const result = await listRecentConversations(userId, limit, offset, {
      activity_after,
      activity_before,
      agent_key,
    });
    return res.json(result);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to list recent conversations",
      "DB_QUERY_FAILED",
      "APIError:recent_conversations"
    );
  }
});

// GET /bundles — Inspector: installed-bundle directory (Bundles m4 surfacing).
// Read-only. Lists every bundle in the registry with its install/enable state
// and manifest metadata. Enable/disable mutations are intentionally NOT exposed
// over HTTP in this PR — they need the AAuth admin gate deferred from m3 (see
// `assertAdminGateHook` in src/services/bundles/activation.ts). This route is
// Inspector-serving only and is intentionally absent from openapi.yaml (mirrors
// /turns and /recent_conversations); auth is consistent with those routes via
// getAuthenticatedUserId. Tracking: plan ent_089da2ecebc3bd804d63dcf2.
app.get("/bundles", async (req, res) => {
  try {
    // Resolve the caller (auth parity with other Inspector routes); the bundle
    // registry is process-global, not user-scoped, so the id is not used to
    // filter — it just enforces the same auth contract as /turns.
    await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    return res.json({ bundles: listBundles() });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to list bundles",
      "DB_QUERY_FAILED",
      "APIError:bundles"
    );
  }
});

// GET /bundles/:name — Inspector: full manifest detail for one bundle (404 if
// unknown). Read-only; see the /bundles note above for the deferred mutations.
app.get("/bundles/:name", async (req, res) => {
  try {
    await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const name = String(req.params.name ?? "").trim();
    const info = getBundleInfo(name);
    if (!info) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", `Bundle "${name}" not found`);
    }
    return res.json(info);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to load bundle",
      "DB_QUERY_FAILED",
      "APIError:bundle_detail"
    );
  }
});

// GET /turns — Inspector: paginated conversation_turn index
app.get("/turns", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const limit = parseInt(String(req.query.limit ?? "25"), 10) || 25;
    const offset = parseInt(String(req.query.offset ?? "0"), 10) || 0;
    const harness = typeof req.query.harness === "string" ? req.query.harness.trim() || null : null;
    const status = typeof req.query.status === "string" ? req.query.status.trim() || null : null;
    const activity_after =
      typeof req.query.activity_after === "string" ? req.query.activity_after.trim() || null : null;
    const activity_before =
      typeof req.query.activity_before === "string"
        ? req.query.activity_before.trim() || null
        : null;
    const result = await listConversationTurns(userId, limit, offset, {
      harness,
      status,
      activity_after,
      activity_before,
    });
    return res.json(result);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to list turns",
      "DB_QUERY_FAILED",
      "APIError:turns"
    );
  }
});

// GET /turns/:turn_key — Inspector: conversation_turn detail
app.get("/turns/:turn_key", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const turnKey = decodeURIComponent(req.params.turn_key);
    const result = await getConversationTurn(userId, turnKey);
    if (!result) {
      return res.status(404).json({ error: "Turn not found", code: "NOT_FOUND" });
    }
    return res.json(result);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get turn",
      "DB_QUERY_FAILED",
      "APIError:turn_detail"
    );
  }
});

// GET /admin/compliance/scorecard — Inspector: aggregated hook compliance (SQLite)
app.get("/admin/compliance/scorecard", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const since = typeof req.query.since === "string" ? req.query.since : undefined;
    const until = typeof req.query.until === "string" ? req.query.until : undefined;
    const group_by = typeof req.query.group_by === "string" ? req.query.group_by : undefined;
    const min_turns = parseInt(String(req.query.min_turns ?? ""), 10);
    const min_backfill_rate = parseFloat(String(req.query.min_backfill_rate ?? ""));
    const top_missed_steps = parseInt(String(req.query.top_missed_steps ?? ""), 10);
    const include_synthetic =
      req.query.include_synthetic === "1" ||
      String(req.query.include_synthetic).toLowerCase() === "true";

    const result = await buildComplianceScorecard(userId, {
      since,
      until,
      group_by,
      min_turns: Number.isFinite(min_turns) ? min_turns : undefined,
      min_backfill_rate: Number.isFinite(min_backfill_rate) ? min_backfill_rate : undefined,
      top_missed_steps: Number.isFinite(top_missed_steps) ? top_missed_steps : undefined,
      include_synthetic,
    });
    return res.json(result);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to build compliance scorecard",
      "DB_QUERY_FAILED",
      "APIError:compliance_scorecard"
    );
  }
});

// GET /api/sources - Get source list (FU-301)
app.get("/sources", async (req, res) => {
  try {
    // Get authenticated user_id (REQUIRED)
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);

    const search = req.query.search as string | undefined;
    const mimeType = req.query.mime_type as string | undefined;
    const sourceType = req.query.source_type as string | undefined;
    const limit = parseInt(req.query.limit as string) || 100;
    const offset = parseInt(req.query.offset as string) || 0;

    // Build query - ALWAYS filter by authenticated user_id
    let query = db.from("sources").select("*", { count: "exact" }).eq("user_id", userId); // SECURITY: Always filter by authenticated user

    // Filter by MIME/type query.
    // UX behavior: "wav" should match either MIME (audio/wav) OR filename extension (.wav).
    if (mimeType) {
      // SECURITY: strip commas so user input cannot break out of the
      // PostgREST-style `.or(...)` syntax and inject extra clauses. The `.or`
      // builder splits on commas to parse its parts. See docs/reports/
      // security_audit_2026_04_22.md S-3.
      const mimeNeedle = mimeType.trim().replace(/,/g, "");
      if (mimeNeedle.includes("/")) {
        query = query.ilike("mime_type", `%${mimeNeedle}%`);
      } else if (mimeNeedle.length > 0) {
        query = query.or(`mime_type.ilike.%${mimeNeedle}%,original_filename.ilike.%${mimeNeedle}%`);
      }
    }

    // Filter by source type (partial match for UX consistency)
    if (sourceType) {
      query = query.ilike("source_type", `%${sourceType}%`);
    }

    // Search in filenames
    if (search) {
      query = query.ilike("original_filename", `%${search}%`);
    }

    // Sort by created_at descending (most recent first)
    query = query.order("created_at", { ascending: false });

    // Pagination
    query = query.range(offset, offset + limit - 1);

    const { data, error, count } = await query;

    if (error) throw error;

    return res.json({
      sources: data || [],
      total: count || 0,
      limit,
      offset,
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get sources",
      "DB_QUERY_FAILED",
      "APIError:sources_list"
    );
  }
});

// GET /api/sources/:id - Get source detail (FU-302)
// REQUIRES AUTHENTICATION - verifies source belongs to authenticated user
app.get("/sources/:id", async (req, res) => {
  try {
    // Get authenticated user_id (REQUIRED)
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);

    const sourceId = req.params.id;

    // Verify source exists and belongs to authenticated user
    const { data: source, error } = await db
      .from("sources")
      .select("*")
      .eq("id", sourceId)
      .eq("user_id", userId) // SECURITY: Only return if belongs to authenticated user
      .single();

    if (error) {
      if (error.code === "PGRST116") {
        return sendError(res, 404, "RESOURCE_NOT_FOUND", "Source not found");
      }
      throw error;
    }

    if (!source) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Source not found");
    }

    const filesystemAbsolutePath = resolveLocalSourceFilePath(
      source.storage_url as string | null | undefined
    );
    const payload =
      filesystemAbsolutePath != null
        ? { ...source, filesystem_absolute_path: filesystemAbsolutePath }
        : { ...source };

    return res.json(payload);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get source",
      "DB_QUERY_FAILED",
      "APIError:source_detail"
    );
  }
});

// GET /api/sources/:id/relationships - Relationships tied to this source
// Includes (1) relationship_observations stamped with this source_id and
// (2) relationship_snapshots touching any entity that has observations from this source.
// REQUIRES AUTHENTICATION
app.get("/sources/:id/relationships", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const sourceId = req.params.id;
    const expandEntities = req.query.expand_entities === "true";

    const { data: sourceRow, error: srcErr } = await db
      .from("sources")
      .select("id")
      .eq("id", sourceId)
      .eq("user_id", userId)
      .single();

    if (srcErr || !sourceRow) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Source not found");
    }

    const snapByKey = new Map<string, Record<string, unknown>>();

    const { data: relObsRows, error: relObsErr } = await db
      .from("relationship_observations")
      .select("relationship_key")
      .eq("source_id", sourceId)
      .eq("user_id", userId);

    if (relObsErr) throw relObsErr;

    const keysFromRelObs = [
      ...new Set(
        (relObsRows || [])
          .map((r: { relationship_key?: string }) => r.relationship_key)
          .filter((k: string | undefined): k is string => typeof k === "string" && k.length > 0)
      ),
    ];

    if (keysFromRelObs.length > 0) {
      const { data: snapsFromKeys, error: snapsErr } = await db
        .from("relationship_snapshots")
        .select("*")
        .in("relationship_key", keysFromRelObs)
        .eq("user_id", userId);

      if (snapsErr) throw snapsErr;
      for (const row of snapsFromKeys || []) {
        snapByKey.set(
          (row as { relationship_key: string }).relationship_key,
          row as Record<string, unknown>
        );
      }
    }

    const { data: obsRows, error: obsErr } = await db
      .from("observations")
      .select("entity_id")
      .eq("source_id", sourceId)
      .eq("user_id", userId);

    if (obsErr) throw obsErr;

    const entityIds = [
      ...new Set(
        (obsRows || [])
          .map((o: { entity_id?: string }) => o.entity_id)
          .filter((e: string | undefined): e is string => typeof e === "string" && e.length > 0)
      ),
    ];

    if (entityIds.length > 0) {
      const { data: outSnaps, error: outErr } = await db
        .from("relationship_snapshots")
        .select("*")
        .eq("user_id", userId)
        .in("source_entity_id", entityIds);

      if (outErr) throw outErr;
      for (const row of outSnaps || []) {
        const rel = row as { relationship_key: string };
        snapByKey.set(rel.relationship_key, row as Record<string, unknown>);
      }

      const { data: inSnaps, error: inErr } = await db
        .from("relationship_snapshots")
        .select("*")
        .eq("user_id", userId)
        .in("target_entity_id", entityIds);

      if (inErr) throw inErr;
      for (const row of inSnaps || []) {
        const rel = row as { relationship_key: string };
        snapByKey.set(rel.relationship_key, row as Record<string, unknown>);
      }
    }

    let relationships = [...snapByKey.values()].map((rel) => ({
      ...rel,
      id: rel.relationship_key,
    })) as Array<Record<string, unknown>>;

    relationships.sort((a, b) =>
      String(b.last_observation_at ?? "").localeCompare(String(a.last_observation_at ?? ""))
    );

    let relatedEntities: Record<string, unknown> | undefined;

    if (expandEntities && relationships.length > 0) {
      const relatedIds = new Set<string>();
      for (const rel of relationships) {
        const sId = rel.source_entity_id as string | undefined;
        const tId = rel.target_entity_id as string | undefined;
        if (sId) relatedIds.add(sId);
        if (tId) relatedIds.add(tId);
      }

      if (relatedIds.size > 0) {
        const idsArr = Array.from(relatedIds);
        const [snapshotsResult, entitiesResult] = await Promise.all([
          db.from("entity_snapshots").select("*").in("entity_id", idsArr).eq("user_id", userId),
          db
            .from("entities")
            .select("id, canonical_name, entity_type")
            .in("id", idsArr)
            .eq("user_id", userId),
        ]);

        const canonicalNames = new Map<string, string>();
        const entityTypes = new Map<string, string>();
        if (!entitiesResult.error && entitiesResult.data) {
          for (const ent of entitiesResult.data as Array<{
            id: string;
            canonical_name?: string;
            entity_type?: string;
          }>) {
            if (ent.canonical_name) canonicalNames.set(ent.id, ent.canonical_name);
            if (ent.entity_type) entityTypes.set(ent.id, ent.entity_type);
          }
        }

        relatedEntities = {};
        if (!snapshotsResult.error && snapshotsResult.data) {
          for (const e of snapshotsResult.data as Array<
            Record<string, unknown> & { entity_id?: string }
          >) {
            const eid = e.entity_id;
            if (!eid) continue;
            if (!e.canonical_name && canonicalNames.has(eid)) {
              e.canonical_name = canonicalNames.get(eid);
            }
            if (!e.entity_type && entityTypes.has(eid)) {
              e.entity_type = entityTypes.get(eid);
            }
            relatedEntities[eid] = e;
          }
        }
        for (const rid of idsArr) {
          if (relatedEntities[rid]) continue;
          relatedEntities[rid] = {
            entity_id: rid,
            canonical_name: canonicalNames.get(rid) ?? null,
            entity_type: entityTypes.get(rid) ?? null,
          };
        }

        try {
          const { SchemaRegistryService } = await import("./services/schema_registry.js");
          const registry = new SchemaRegistryService();
          const distinctTypes = [...new Set(Array.from(entityTypes.values()).filter(Boolean))];
          const labelByType = new Map<string, string>();
          for (const t of distinctTypes) {
            const schema = await registry.loadActiveSchema(t, userId);
            if (schema?.metadata?.label) labelByType.set(t, schema.metadata.label as string);
          }
          for (const rid of Object.keys(relatedEntities)) {
            const type = (relatedEntities[rid] as { entity_type?: string }).entity_type;
            if (type && labelByType.has(type)) {
              (relatedEntities[rid] as { entity_type_label?: string }).entity_type_label =
                labelByType.get(type);
            }
          }
        } catch (err) {
          console.warn(
            "Failed to attach entity_type_label to related entities (source relationships):",
            err instanceof Error ? err.message : err
          );
        }
      }
    }

    if (expandEntities && relatedEntities) {
      relationships = relationships.map((rel) => {
        const src = relatedEntities![rel.source_entity_id as string] as
          | { canonical_name?: string; entity_type?: string; entity_type_label?: string }
          | undefined;
        const tgt = relatedEntities![rel.target_entity_id as string] as
          | { canonical_name?: string; entity_type?: string; entity_type_label?: string }
          | undefined;
        return {
          ...rel,
          source_entity_name: src?.canonical_name ?? null,
          source_entity_type: src?.entity_type ?? null,
          source_entity_type_label: src?.entity_type_label ?? null,
          target_entity_name: tgt?.canonical_name ?? null,
          target_entity_type: tgt?.entity_type ?? null,
          target_entity_type_label: tgt?.entity_type_label ?? null,
        };
      });
    }

    const attributionByKey = await fetchLatestRelationshipAttribution(
      relationships.map((r) => r.relationship_key as string),
      userId
    );

    relationships = relationships.map((rel) => ({
      ...rel,
      agent_attribution: attributionByKey[rel.relationship_key as string] ?? null,
    }));

    const responseBody: Record<string, unknown> = { relationships };
    if (relatedEntities) {
      responseBody.related_entities = relatedEntities;
    }

    return res.json(responseBody);
  } catch (error) {
    logError("APIError:source_relationships", req, error);
    const message = error instanceof Error ? error.message : "Failed to get source relationships";
    return sendError(res, 500, "DB_QUERY_FAILED", message);
  }
});

// GET /api/sources/:id/content - Download raw source file content
// REQUIRES AUTHENTICATION - verifies source belongs to authenticated user
app.get("/sources/:id/content", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const sourceId = req.params.id;

    const { data: source, error } = await db
      .from("sources")
      .select("*")
      .eq("id", sourceId)
      .eq("user_id", userId)
      .single();

    if (error) {
      if (error.code === "PGRST116") {
        return sendError(res, 404, "RESOURCE_NOT_FOUND", "Source not found");
      }
      throw error;
    }
    if (!source) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Source not found");
    }
    let sourceToServe = source;

    // Some observations point to a structured JSON source row, while the actual
    // file (PDF/CSV/etc.) exists as a sibling source with the same filename.
    if (
      (source.mime_type || "").toLowerCase() === "application/json" &&
      typeof source.original_filename === "string" &&
      source.original_filename.trim()
    ) {
      const { data: siblingSource, error: siblingError } = await db
        .from("sources")
        .select("*")
        .eq("user_id", userId)
        .eq("original_filename", source.original_filename)
        .not("id", "eq", source.id)
        .not("mime_type", "eq", "application/json")
        .order("file_size", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (siblingError) throw siblingError;
      if (siblingSource?.storage_url) {
        sourceToServe = siblingSource;
      }
    }

    if (!sourceToServe.storage_url) {
      return sendError(res, 404, "NO_CONTENT", "Source has no stored file content");
    }

    const buffer = await downloadRawContent(sourceToServe.storage_url);
    const filename = sourceToServe.original_filename || `source-${sourceId}`;
    const rawMime = (sourceToServe.mime_type || "").trim().toLowerCase();
    let mimeType = (sourceToServe.mime_type || "").trim() || "application/octet-stream";
    if (!rawMime || rawMime === "application/octet-stream") {
      const f = filename.toLowerCase();
      if (f.endsWith(".wav")) mimeType = "audio/wav";
      else if (f.endsWith(".mp3")) mimeType = "audio/mpeg";
      else if (f.endsWith(".m4a")) mimeType = "audio/mp4";
      else if (f.endsWith(".aac")) mimeType = "audio/aac";
      else if (f.endsWith(".ogg") || f.endsWith(".oga")) mimeType = "audio/ogg";
      else if (f.endsWith(".flac")) mimeType = "audio/flac";
      else if (f.endsWith(".webm")) mimeType = "audio/webm";
      else if (f.endsWith(".pdf")) mimeType = "application/pdf";
      else if (f.endsWith(".png")) mimeType = "image/png";
      else if (f.endsWith(".jpg") || f.endsWith(".jpeg")) mimeType = "image/jpeg";
      else if (f.endsWith(".gif")) mimeType = "image/gif";
      else if (f.endsWith(".webp")) mimeType = "image/webp";
    }
    const inline = /^(application\/pdf|text\/|image\/|audio\/)/i.test(mimeType);
    // Stored bytes are served unaltered or not at all.
    // Only a recognized plain file upload is served without a look at its content.
    if (!isFileUploadSource(sourceToServe.provenance) && structuredSourceHoldsSecrets(buffer)) {
      return sendError(
        res,
        403,
        "SOURCE_CONTENT_WITHHELD",
        "This source holds a signing secret, which is returned only when it is created, so its content cannot be downloaded.",
        { hint: "Read the entities created from this source instead." }
      );
    }

    res.setHeader("Content-Type", mimeType);
    res.setHeader("Content-Length", buffer.length);
    res.setHeader(
      "Content-Disposition",
      buildContentDisposition(inline ? "inline" : "attachment", filename, `source-${sourceId}`)
    );
    return res.send(buffer);
  } catch (error) {
    if (error instanceof SourceFileNotFoundError) {
      return sendError(res, 404, "SOURCE_FILE_NOT_FOUND", error.message);
    }
    return handleApiError(
      req,
      res,
      error,
      "Failed to download source content",
      "DOWNLOAD_FAILED",
      "APIError:source_content"
    );
  }
});

// GET /api/interpretations - Get interpretations with filters (FU-302)
// REQUIRES AUTHENTICATION - all queries filtered by authenticated user_id
app.get("/interpretations", async (req, res) => {
  try {
    // Get authenticated user_id (REQUIRED)
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);

    const sourceId = req.query.source_id as string | undefined;
    const limit = parseInt(req.query.limit as string) || 100;
    const offset = parseInt(req.query.offset as string) || 0;

    // Build query - ALWAYS filter by authenticated user_id
    let query = db.from("interpretations").select("*", { count: "exact" }).eq("user_id", userId); // SECURITY: Always filter by authenticated user

    if (sourceId) {
      query = query.eq("source_id", sourceId);
    }

    query = query.order("started_at", { ascending: false });
    query = query.range(offset, offset + limit - 1);

    const { data, error, count } = await query;

    if (error) throw error;

    return res.json({
      interpretations: data || [],
      total: count || 0,
      limit,
      offset,
    });
  } catch (error) {
    logError("APIError:interpretations_list", req, error);
    const message = error instanceof Error ? error.message : "Failed to get interpretations";
    return sendError(res, 500, "DB_QUERY_FAILED", message);
  }
});

app.post("/interpretations/create", async (req, res) => {
  const parsed = CreateInterpretationRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:interpretations_create", req, { issues: parsed.error.issues });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    // Same per-type `store` capability scope `/store` applies, before any
    // source lookup or write. No-op without an agent identity.
    const { assertInterpretationStoreCapability, runInterpretation } =
      await import("./services/interpretation.js");
    await assertInterpretationStoreCapability(
      userId,
      parsed.data.entities as Record<string, unknown>[]
    );
    const { data: source, error: sourceError } = await db
      .from("sources")
      .select("id")
      .eq("id", parsed.data.source_id)
      .eq("user_id", userId)
      .maybeSingle();
    if (sourceError) throw sourceError;
    if (!source) {
      return sendError(res, 404, "SOURCE_NOT_FOUND", "Source not found for authenticated user");
    }

    const interpretationResult = await runInterpretation({
      userId,
      sourceId: parsed.data.source_id,
      extractedData: parsed.data.entities as Record<string, unknown>[],
      config: normalizeInterpretationConfig(parsed.data.interpretation_config) as any,
    });

    const relationshipsCreated: StoreRelationshipCreated[] = [];
    const relationshipsRefused: StoreRelationshipRefused[] = [];
    if (parsed.data.relationships?.length) {
      const { relationshipsService } = await import("./services/relationships.js");
      for (const [relIndex, rel] of (
        parsed.data.relationships as StoreRelationshipRef[]
      ).entries()) {
        const sourceEntityId =
          typeof rel.source_entity_id === "string"
            ? rel.source_entity_id
            : typeof rel.source_index === "number"
              ? interpretationResult.entities[rel.source_index]?.entityId
              : undefined;
        const targetEntityId =
          typeof rel.target_entity_id === "string"
            ? rel.target_entity_id
            : typeof rel.target_index === "number"
              ? interpretationResult.entities[rel.target_index]?.entityId
              : undefined;
        if (!sourceEntityId || !targetEntityId) {
          relationshipsRefused.push(
            unresolvedRelationshipRefusal(relIndex, rel, sourceEntityId, targetEntityId)
          );
          continue;
        }
        if (typeof rel.source_entity_id === "string" && !isNeotomaEntityId(sourceEntityId)) {
          logger.warn(
            `[interpretations/create] Skipping relationship: invalid source_entity_id ` +
              `(expected ent_ + 24 hex): ${String(rel.source_entity_id)}`
          );
          relationshipsRefused.push(
            invalidEntityIdRelationshipRefusal(relIndex, rel, sourceEntityId, targetEntityId)
          );
          continue;
        }
        if (typeof rel.target_entity_id === "string" && !isNeotomaEntityId(targetEntityId)) {
          logger.warn(
            `[interpretations/create] Skipping relationship: invalid target_entity_id ` +
              `(expected ent_ + 24 hex): ${String(rel.target_entity_id)}`
          );
          relationshipsRefused.push(
            invalidEntityIdRelationshipRefusal(relIndex, rel, sourceEntityId, targetEntityId)
          );
          continue;
        }
        // The interpretation's entities are already written, so a relationship
        // that cannot be created is reported rather than failing the call.
        try {
          await relationshipsService.createRelationship({
            source_entity_id: sourceEntityId,
            target_entity_id: targetEntityId,
            relationship_type: rel.relationship_type as never,
            source_id: parsed.data.source_id,
            metadata: rel.metadata ?? {},
            user_id: userId,
          });
          relationshipsCreated.push({
            relationship_type: rel.relationship_type,
            source_entity_id: sourceEntityId,
            target_entity_id: targetEntityId,
          });
        } catch (relErr) {
          relationshipsRefused.push(
            relationshipRefusalFromError(relIndex, rel, sourceEntityId, targetEntityId, relErr)
          );
        }
      }
    }

    return res.json({
      success: true,
      interpretation_id: interpretationResult.interpretationId,
      source_id: parsed.data.source_id,
      entities: interpretationResult.entities.map((entity) => ({
        entity_id: entity.entityId,
        entity_type: entity.entityType,
        observation_id: entity.observationId,
      })),
      observations_created: interpretationResult.observationsCreated,
      unknown_fields_count: interpretationResult.unknownFieldsCount,
      unknown_fields: interpretationResult.unknownFieldNames,
      ...(interpretationResult.hint ? { hint: interpretationResult.hint } : {}),
      relationships_created: relationshipsCreated,
      ...(relationshipsRefused.length > 0 ? { relationships_refused: relationshipsRefused } : {}),
      ...(interpretationResult.noSchemaEntityTypes &&
      interpretationResult.noSchemaEntityTypes.length > 0
        ? { no_schema_entity_types: interpretationResult.noSchemaEntityTypes }
        : {}),
    });
  } catch (error) {
    // Capability denial: same 403 `capability_denied` envelope as `/store`.
    if (error instanceof AgentCapabilityError) {
      return handleApiError(
        req,
        res,
        error,
        "Failed to create interpretation",
        "INTERPRETATION_CREATE_FAILED",
        "AgentCapabilityRejection:interpretations_create"
      );
    }
    if (error instanceof InvalidEntityTypeError) {
      logWarn("InvalidEntityTypeError:interpretations_create", req, { code: error.code });
      return sendError(res, 400, error.code, error.message, { hint: error.hint });
    }
    logError("APIError:interpretations_create", req, error);
    const message = error instanceof Error ? error.message : "Failed to create interpretation";
    return sendError(res, 500, "INTERPRETATION_CREATE_FAILED", message);
  }
});

// GET /api/observations - Get observations with filters (FU-302, FU-601)
// REQUIRES AUTHENTICATION - all queries filtered by authenticated user_id
app.get("/observations", async (req, res) => {
  try {
    // Get authenticated user_id (REQUIRED)
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);

    const sourceId = req.query.source_id as string | undefined;
    const entityId = req.query.entity_id as string | undefined;
    const limit = parseInt(req.query.limit as string) || 100;
    const offset = parseInt(req.query.offset as string) || 0;

    // Build query - ALWAYS filter by authenticated user_id
    let query = db.from("observations").select("*", { count: "exact" }).eq("user_id", userId); // SECURITY: Always filter by authenticated user

    if (sourceId) {
      query = query.eq("source_id", sourceId);
    }

    if (entityId) {
      query = query.eq("entity_id", entityId);
    }

    // Opt-in agent-grant retrieve scope: a named entity must be covered;
    // otherwise the grant's types become the filter before the query runs.
    if (entityId) await enforceRetrieveForEntityIds([entityId], userId);
    const retrieveScope = currentRetrieveScope({ narrows: !entityId });
    const narrowedByCapability = retrieveScope?.kind === "types" && !entityId;
    if (retrieveScope?.kind === "types") {
      query = query.in("entity_type", retrieveScope.types);
    }

    query = query.order("observed_at", { ascending: false });
    query = query.range(offset, offset + limit - 1);

    const { data, error, count } = await query;

    if (error) throw error;

    const rows = (data || []) as Record<string, unknown>[];
    const enriched = await attachSourceLabelsToObservations(userId, rows);

    return res.json({
      observations: enriched,
      total: count || 0,
      limit,
      offset,
      ...(narrowedByCapability ? { narrowed_by_capability: true } : {}),
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get observations",
      "DB_QUERY_FAILED",
      "APIError:observations_list"
    );
  }
});

// GET /api/stats - Get dashboard statistics (FU-305)
// REQUIRES AUTHENTICATION - all stats filtered by authenticated user_id
app.get("/stats", async (req, res) => {
  try {
    // Get authenticated user_id (REQUIRED)
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);

    const { getDashboardStats } = await import("./services/dashboard_stats.js");
    const stats = await getDashboardStats(userId); // SECURITY: Stats filtered by authenticated user

    return res.json(stats);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get dashboard stats",
      "DB_QUERY_FAILED",
      "APIError:dashboard_stats"
    );
  }
});

// GET /usage - Get Inspector usage statistics
// REQUIRES AUTHENTICATION - all usage stats filtered by authenticated user_id
app.get("/usage", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);

    const { getUsageStats } = await import("./services/dashboard_stats.js");
    const stats = await getUsageStats(userId);

    return res.json(stats);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get usage stats",
      "DB_QUERY_FAILED",
      "APIError:usage_stats"
    );
  }
});

// GET /access_policies - List effective guest access policies
// REQUIRES AUTHENTICATION
app.get("/access_policies", async (req, res) => {
  try {
    await getAuthenticatedUserId(req);

    const { loadAccessPolicies, DEFAULT_MODE } = await import("./services/access_policy.js");
    const policies = await loadAccessPolicies();

    return res.json({ policies, default_mode: DEFAULT_MODE });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to load access policies",
      "DB_QUERY_FAILED",
      "APIError:access_policies"
    );
  }
});

// POST /api/observations/create - Create observation for entity
// REQUIRES AUTHENTICATION - validates user_id matches authenticated user
app.post("/observations/create", async (req, res) => {
  const schema = z.object({
    entity_type: z.string(),
    entity_identifier: z.string(),
    fields: z.record(z.unknown()),
    source_priority: z.number().optional().default(100),
    // Shared enum (#2241): an inline copy here had drifted from the store
    // schema's once already; reuse the single source instead.
    observation_source: ObservationSourceSchema.optional(),
    source_peer_id: z.string().min(1).optional(),
    user_id: z.string().uuid(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:observations_create", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    // Get authenticated user_id and validate it matches provided user_id
    const authenticatedUserId = await getAuthenticatedUserId(req, parsed.data.user_id);

    const {
      entity_type,
      entity_identifier,
      fields,
      source_priority,
      observation_source,
      source_peer_id,
      user_id,
    } = parsed.data;

    // SECURITY: Ensure provided user_id matches authenticated user
    if (user_id !== authenticatedUserId) {
      return res
        .status(403)
        .json(buildErrorEnvelope("FORBIDDEN", "user_id does not match authenticated user."));
    }

    // Same per-type `store` capability scope `/store` applies, before the
    // entity is resolved or created. No-op without an agent identity.
    assertCurrentAgentMayStoreEntityTypes([entity_type]);

    const { resolveEntity } = await import("./services/entity_resolution.js");
    const { createObservation } = await import("./services/observation_storage.js");
    const { getSnapshot, recomputeSnapshot } = await import("./services/snapshot_computation.js");

    const entity_id = await resolveEntity({
      entityType: entity_type,
      fields: { name: entity_identifier },
      userId: user_id,
    });

    const obsData = await createObservation({
      entity_id,
      entity_type,
      schema_version: "1.0",
      source_id: null,
      interpretation_id: null,
      observed_at: new Date().toISOString(),
      specificity_score: 1.0,
      source_priority,
      observation_source,
      source_peer_id,
      fields,
      user_id,
    });

    await recomputeSnapshot(entity_id, user_id);
    const snapshot = await getSnapshot(entity_id, user_id);

    return res.json({
      observation_id: obsData.id,
      entity_id,
      snapshot: snapshot?.snapshot || {},
    });
  } catch (error) {
    // Capability denial: same 403 `capability_denied` envelope as `/store`.
    if (error instanceof AgentCapabilityError) {
      return handleApiError(
        req,
        res,
        error,
        "Failed to create observation",
        "DB_QUERY_FAILED",
        "AgentCapabilityRejection:observations_create"
      );
    }
    logError("APIError:observations_create", req, error);
    const message = error instanceof Error ? error.message : "Failed to create observation";
    return res.status(500).json(buildErrorEnvelope("DB_QUERY_FAILED", message));
  }
});

function normalizeInterpretationConfig(
  configInput?: Record<string, unknown>
): Record<string, unknown> {
  return {
    extractor_type: "agent",
    extractor_version: "unknown",
    schema_version: "1.0",
    ...configInput,
  };
}

async function createInterpretationRunForSource(params: {
  userId: string;
  sourceId: string;
  interpretationConfig?: Record<string, unknown>;
}): Promise<string> {
  enforceAttributionPolicy("interpretations", getCurrentAgentIdentity());
  const attribution = getCurrentAttribution();
  const { data, error } = await db
    .from("interpretations")
    .insert({
      user_id: params.userId,
      source_id: params.sourceId,
      interpretation_config: normalizeInterpretationConfig(params.interpretationConfig),
      status: "running",
      started_at: new Date().toISOString(),
      ...(Object.keys(attribution).length > 0 ? { provenance: attribution } : {}),
    })
    .select("id")
    .single();

  if (error) {
    throw new Error(`Failed to create interpretation run: ${error.message}`);
  }
  return data.id as string;
}

async function completeInterpretationRun(params: {
  interpretationId: string;
  observationsCreated: number;
  unknownFieldsCount?: number;
}): Promise<void> {
  await db
    .from("interpretations")
    .update({
      status: "completed",
      completed_at: new Date().toISOString(),
      observations_created: params.observationsCreated,
      unknown_fields_count: params.unknownFieldsCount ?? 0,
    })
    .eq("id", params.interpretationId);
}

/**
 * Structured store entry point.
 *
 * A committing store is a write: once it starts it runs to completion and is
 * not cancelled by the caller's abort signal, and a second call for the same
 * idempotency key waits for the first (#2144). See `runKeyedStoreWrite`.
 * Plan mode (`commit: false`) writes nothing and the conditional path is its
 * own atomic transaction, so both run as before.
 */
export async function storeStructuredForApi(params: StructuredStoreApiParams) {
  // One pattern-evaluation budget per store request.
  const run = () => withPatternBudget(() => storeStructuredForApiUnguarded(params));
  if (params.commit === false || params.expectedEntityAbsent === true) {
    return run();
  }
  const { runKeyedStoreWrite } = await import("./services/store_write_state.js");
  return runKeyedStoreWrite(params.userId, params.idempotencyKey, run);
}

async function storeStructuredForApiUnguarded(params: StructuredStoreApiParams) {
  const {
    userId,
    entities,
    sourcePriority,
    observationSource,
    sourcePeerId,
    idempotencyKey,
    originalFilename,
    relationships,
    interpretation,
    interpretationSourceId,
    commit: commitInput,
    strict: strictInput,
    dataOrigins,
  } = params;
  const commit = commitInput !== false;
  const strict = strictInput === true;
  await preflightStructuredStoreAdmission(params);
  const { resolveEntityWithTrace, CanonicalNameUnresolvedError, MergeRefusedError } =
    await import("./services/entity_resolution.js");
  // R4: lazy import so the structured-store handler can attach required
  // identity-field hints when resolving fails under a reject policy.
  const registryModule = await import("./services/schema_registry.js");
  const deriveRequiredIdentityFields = registryModule.deriveRequiredIdentityFields;
  type RequiredIdentityFields = NonNullable<
    Awaited<ReturnType<typeof deriveRequiredIdentityFields>>
  >;

  if (params.expectedEntityAbsent === true) {
    const { storeConditionalStructured } = await import("./services/store_conditional.js");
    return storeConditionalStructured({
      userId,
      entities,
      sourcePriority,
      observationSource,
      idempotencyKey,
      originalFilename,
      strict,
      dataOrigin: dataOrigins?.[0],
    });
  }

  // Compute hash of incoming content before querying so we can detect
  // idempotency-key reuse with different content (issue #186). Each entity's
  // effective data_origin (#2242) is part of the stored payload, so a replay
  // with a different origin is a mismatch rather than a silent drop; with no
  // origin the stored JSON is unchanged.
  const { entitiesWithStoredDataOrigins } = await import("./services/provenance_data_origin.js");
  const storedEntities = entitiesWithStoredDataOrigins(entities, dataOrigins);
  const incomingJsonContent = JSON.stringify(storedEntities, (key, value) => {
    if (typeof value === "bigint") {
      return Number(value);
    }
    return value;
  });
  const { computeContentHash: _computeContentHash } = await import("./services/raw_storage.js");
  const incomingContentHash = _computeContentHash(Buffer.from(incomingJsonContent, "utf-8"));

  if (commit) {
    const { assertLegacyStoreKeyMode } = await import("./services/store_condition_keys.js");
    const { getDb } = await import("./repositories/db/connection.js");
    await assertLegacyStoreKeyMode(await getDb(), userId, idempotencyKey);
  }

  const { data: existingSource, error: existingSourceError } = await db
    .from("sources")
    .select("id, content_hash, provenance")
    .eq("user_id", userId)
    .eq("idempotency_key", idempotencyKey)
    .maybeSingle();

  if (existingSourceError) {
    throw existingSourceError;
  }

  if (existingSource) {
    // If content hash differs, the caller reused an idempotency_key with
    // materially different content. Reject with a clear error rather than
    // silently skipping the write. See docs/architecture/idempotence_pattern.md.
    if (existingSource.content_hash && existingSource.content_hash !== incomingContentHash) {
      const mismatchErr = new Error(
        `ERR_IDEMPOTENCY_MISMATCH: idempotency_key "${idempotencyKey}" was already used with different content. ` +
          "Use a new idempotency_key for a different payload."
      ) as Error & { code: string; hint: string };
      mismatchErr.code = "ERR_IDEMPOTENCY_MISMATCH";
      mismatchErr.hint =
        "Each unique payload must use a unique idempotency_key. " +
        "To update an entity, omit the idempotency_key or use a new one.";
      throw mismatchErr;
    }
  }

  // A recorded key is not a finished write (#2144): the source row is created
  // before any observation, so a loop that stopped part way leaves a key that
  // looks done. `resumeIncompleteWrite` is true when the earlier attempt did
  // not finish; the replay branch below is then skipped and the ordinary write
  // path runs again over the same source. That is safe because observation ids
  // are deterministic (source, entity, fields), so entities already written
  // resolve to their existing observation and only the missing ones are added.
  let resumeIncompleteWrite = false;
  if (existingSource && commit) {
    const storeWriteState = await import("./services/store_write_state.js");
    const recordedState = storeWriteState.readStoreWriteState(existingSource.provenance);
    const incomplete =
      recordedState === "in_progress" ||
      (recordedState === undefined &&
        storeWriteState.legacyWriteLooksIncomplete({
          entities,
          observationCount: (
            await (
              await import("./services/observation_storage.js")
            ).listObservationsForSource(existingSource.id, userId)
          ).length,
          observationsOnKeyedSource: !interpretation?.source_id && !interpretationSourceId,
        }));
    if (incomplete) {
      if (interpretation) {
        // A resumed write would open a fresh interpretation run, whose id is
        // part of each observation id, so the entities already written would
        // be written a second time. Report the incomplete write instead.
        // Count where the interrupted attempt wrote its observations: the
        // interpretation's own source when it names one (same resolution as
        // `observationSourceId` below and the MCP path), else the keyed source.
        const summary = await storeWriteState.summarizeUnfinishedStore({
          userId,
          sourceId: interpretation.source_id ?? interpretationSourceId ?? existingSource.id,
          entities: entities as Array<Record<string, unknown>>,
        });
        const incompleteErr = new Error(
          `ERR_STORE_WRITE_INCOMPLETE: idempotency_key "${idempotencyKey}" belongs to a store ` +
            `that did not finish writing (${summary.entities_written} of ` +
            `${summary.entities_requested} entities have an observation). It cannot be resumed ` +
            "under the same key because the request carries an interpretation."
        ) as Error & { code: string; hint: string; details: Record<string, unknown> };
        incompleteErr.code = "ERR_STORE_WRITE_INCOMPLETE";
        incompleteErr.hint = storeWriteState.incompleteStoreHint(summary);
        incompleteErr.details = { ...summary };
        throw incompleteErr;
      }
      resumeIncompleteWrite = true;
    }
  }

  if (existingSource && !resumeIncompleteWrite) {
    const { listObservationsForSource } = await import("./services/observation_storage.js");
    const existingObs = await listObservationsForSource(existingSource.id, userId);

    // Issue #1860 (mirrors the #1840 MCP-path fix in src/server.ts): on a
    // deduplicated (idempotency-replay) store, the early return must still
    // surface the current snapshot in `entity_snapshot_after` and mark each
    // entry `deduplicated: true` — matching the MCP transport. Previously the
    // offline/HTTP path omitted both, so callers validating writes by
    // inspecting the response saw a false empty snapshot even though
    // getSnapshot returned the real one. No new observation is written, so we
    // read the persisted snapshot directly.
    const { getSnapshot: getSnapshotForReplay } =
      await import("./services/snapshot_computation.js");
    const replaySnapshotByEntityId = new Map<string, Record<string, unknown>>();
    for (const replayEntityId of new Set<string>(existingObs.map((obs) => obs.entity_id))) {
      try {
        const snap = await getSnapshotForReplay(replayEntityId, userId);
        if (snap?.snapshot) {
          replaySnapshotByEntityId.set(replayEntityId, snap.snapshot as Record<string, unknown>);
        }
      } catch (snapErr) {
        logger.warn(
          `store replay: snapshot fetch failed for ${replayEntityId}: ${
            snapErr instanceof Error ? snapErr.message : String(snapErr)
          }`
        );
      }
    }

    const existingEntities = existingObs.map((obs) => ({
      entity_id: obs.entity_id,
      entity_type: obs.entity_type,
      observation_id: obs.id,
      entity_snapshot_after: replaySnapshotByEntityId.get(obs.entity_id) ?? null,
      deduplicated: true,
    }));

    // Idempotency replay: the source row already exists for
    // (user_id, idempotency_key) with identical content. No new observations
    // or entities were written. Callers distinguish this from a zero-commit
    // fresh write via the `replayed: true` flag (v0.5.1+).
    // See docs/architecture/idempotence_pattern.md.
    return {
      success: true,
      replayed: true,
      source_id: existingSource.id,
      entities_created: 0,
      observations_created: existingEntities.length,
      entities: existingEntities,
      ...storeRelationshipResponseFields(relationships, [], false),
    };
  }

  // Instance store-policy enforcement (#1975).
  //
  // Placed before `storeRawContent` — not merely before the observation writes
  // — because that call persists the `sources` row. A store call is not wrapped
  // in a transaction, so a denial raised after it would leave an orphaned
  // source row behind for a request that returned "rejected, 0 persisted".
  // For a data-protection control, an error that says rejected while data sits
  // in the database is the worst possible failure mode.
  //
  // Evaluates the raw request entities rather than the post-resolution
  // `resolved` array (computed further down): the policy predicates read
  // `entity_type` and field presence, both available here, and resolution runs
  // after the source write.
  {
    const { assertStorePolicyAllows } = await import("./services/instance_policy.js");
    const { schemaRegistry: policySchemaRegistry } = await import("./services/schema_registry.js");

    const policyCandidates = entities.map((entityData) => {
      const raw = (entityData ?? {}) as Record<string, unknown>;
      const candidateFields = { ...raw };
      delete candidateFields.entity_type;
      delete candidateFields.type;
      return {
        entity_type: (raw.entity_type as string) || (raw.type as string) || "generic",
        fields: candidateFields,
      };
    });

    await assertStorePolicyAllows(policyCandidates, async (entityType) => {
      const entry = await policySchemaRegistry.loadActiveSchema(entityType, userId);
      return entry?.schema_definition ?? null;
    });
  }

  const { preflightStructuredStoreOwnership } =
    await import("./services/store_ownership_admission.js");
  if (commit) await preflightStructuredStoreOwnership(params);

  const { createObservation } = await import("./services/observation_storage.js");

  const jsonContent = incomingJsonContent;
  const filenameForStorage = originalFilename?.trim() || undefined;

  // Plan mode (`commit: false`, CLI `--plan`/`--dry-run`) must be genuinely
  // side-effect-free: no `sources` row, no raw-storage upload. storeRawContent
  // persists both, so it must not run at all when not committing. Everything
  // storageResult feeds below — resolvedInterpretationSourceId,
  // observationSourceId, and interpretationId — is consumed exclusively
  // inside `if (commit)` blocks further down (observation creation, event
  // emission, auto-linking), so a null placeholder here is never written to
  // a row; pass 1 entity resolution (resolveEntityWithTrace, below) takes no
  // source id at all.
  const storageResult = commit
    ? await storeRawContent({
        userId,
        fileBuffer: Buffer.from(jsonContent, "utf-8"),
        mimeType: "application/json",
        originalFilename: filenameForStorage,
        idempotencyKey,
        provenance: {
          upload_method: "api_store",
          client: "api",
          source_priority: sourcePriority,
          ...(await import("./services/store_write_state.js")).inProgressStoreWriteProvenance(),
        },
      })
    : null;

  const resolvedInterpretationSourceId =
    interpretation?.source_id ??
    interpretationSourceId ??
    (interpretation?.source_ref === "structured" ? storageResult?.sourceId : undefined);
  const interpretationId =
    commit && interpretation && resolvedInterpretationSourceId
      ? await createInterpretationRunForSource({
          userId,
          sourceId: resolvedInterpretationSourceId,
          interpretationConfig: interpretation.interpretation_config,
        })
      : null;
  const observationSourceId = resolvedInterpretationSourceId ?? storageResult?.sourceId;

  // Two-pass: first resolve every entity with trace (so CanonicalNameUnresolvedError
  // / MergeRefusedError land per-observation before any writes), then commit
  // observations/snapshots/relationships. In plan mode we stop after pass 1.
  interface ResolvedEntity {
    observation_index: number;
    entity_type: string;
    entity_id: string;
    fields: Record<string, unknown>;
    trace: {
      canonical_name: string;
      resolver_path: string[];
      identity_basis: string;
      identity_rule: string;
      action: "created" | "matched_existing" | "would_create" | "would_match_existing" | "extended";
      /**
       * Non-fatal resolver warnings (R2/R3). Present when a schema declares
       * `name_collision_policy: "warn"` and resolution landed on an existing
       * entity via a heuristic path. See `ResolverWarning` in
       * `src/services/entity_resolution.ts`.
       */
      warnings?: Array<{
        code: string;
        policy: string;
        entity_type: string;
        identity_basis: string;
        identity_rule: string;
      }>;
      /**
       * Existing entities surfaced as possible duplicates by the single-token
       * prefix-match pass. See `ResolverDuplicateCandidate` in
       * `src/services/entity_resolution.ts`.
       */
      duplicate_candidates?: Array<{
        code: string;
        entity_type: string;
        candidate_entity_id: string;
        candidate_canonical_name: string;
      }>;
    };
    intent?: string;
    targetId?: string;
  }

  interface ResolutionIssue {
    observation_index: number;
    entity_type: string;
    code:
      | "ERR_CANONICAL_NAME_UNRESOLVED"
      | "ERR_MERGE_REFUSED"
      | "ERR_CONVERSATION_MESSAGE_ROLE_CONFLICT"
      | "entity_owner_conflict";
    message: string;
    details: Record<string, unknown>;
    /**
     * R4: hint may be a free-form string (legacy attributes-hint) or a
     * structured object when derived from a schema `name_collision_policy:
     * reject` refusal. See OpenAPI `StoreResolutionIssue.hint` oneOf and
     * `RequiredIdentityFields`.
     */
    hint?: string | { text: string; required_identity_fields?: RequiredIdentityFields };
  }

  // v0.5.1: structured guidance for the v0.5.0 breaking change where callers
  // nested fields under `attributes`. If resolution failed and the only
  // observed top-level keys are `attributes` (plus optionally `entity_type`),
  // surface a hint pointing callers at the flat-payload convention.
  function buildAttributesHint(seenFields: unknown): string | undefined {
    if (!Array.isArray(seenFields)) return undefined;
    const keys = seenFields.filter((k): k is string => typeof k === "string");
    if (keys.length === 0) return undefined;
    const nonMetaKeys = keys.filter((k) => k !== "entity_type");
    if (nonMetaKeys.length === 1 && nonMetaKeys[0] === "attributes") {
      return (
        "Payload nests fields under `attributes`. Since v0.5.0, /store expects " +
        "fields at the top level of each entity object (e.g. `{ entity_type, " +
        "title, canonical_name, ... }`). Move keys out of `attributes` and retry."
      );
    }
    return undefined;
  }

  // Resolution pass plus every pre-write refusal check. `passCommit: false`
  // resolves without touching the entities table.
  const runResolutionPass = async (passCommit: boolean): Promise<ResolvedEntity[]> => {
    const resolved: ResolvedEntity[] = [];
    const issues: ResolutionIssue[] = [];
    // One fresh set per resolution pass when resuming (#2144): an entity an
    // earlier payload of this request already resolved to is a collision between
    // two payloads, not this write's own row, so a later payload landing on it is
    // judged by the ordinary strict / collision rules.
    const resumeClaimedEntityIds = resumeIncompleteWrite ? new Set<string>() : undefined;
    // Without writes, a record an earlier payload of this batch would create
    // does not exist yet, so a later payload landing on it would also read as
    // `would_create` and pass checks the committing pass applies once the first
    // payload has inserted the row. Keep the ids this pass would create so the
    // resolver judges a later payload on one of them as a collision.
    const batchPendingEntityIds = passCommit ? undefined : new Set<string>();

    for (let observation_index = 0; observation_index < entities.length; observation_index++) {
      const entityData = entities[observation_index];
      let entity_type = entityData.entity_type as string;
      if (!entity_type) {
        throw new Error("entity_type is required for each entity");
      }

      // Per-entity overrides: `intent: "create_new"` is shorthand for strict on
      // this record; `target_id` forces extend mode (bypass derivation).
      const intent =
        typeof (entityData as Record<string, unknown>).intent === "string"
          ? ((entityData as Record<string, unknown>).intent as string)
          : undefined;
      const targetId =
        typeof (entityData as Record<string, unknown>).target_id === "string"
          ? ((entityData as Record<string, unknown>).target_id as string)
          : undefined;
      const effectiveStrict = strict || intent === "create_new";

      // Schema-agnostic duplicate-type collapse (e.g. `places` -> `place`,
      // aliased-type -> canonical). Applied before storing so the resolved
      // entity_id hashes into the canonical type rather than a near-duplicate.
      try {
        const { schemaRegistry } = await import("./services/schema_registry.js");
        const active = await schemaRegistry.loadActiveSchema(entity_type, userId);
        if (!active) {
          const { findEquivalentEntityType } =
            await import("./services/entity_type_equivalence.js");
          const match = await findEquivalentEntityType(entity_type, { userId });
          if (match) {
            logger.warn(
              `[STORE] Collapsing new entity_type "${entity_type}" -> existing ` +
                `"${match.canonical_entity_type}" (reason: ${match.reason}).`
            );
            entity_type = match.canonical_entity_type;
          }
        }
      } catch (equivErr) {
        logger.warn(
          `Equivalence check failed for ${entity_type}: ${
            equivErr instanceof Error ? equivErr.message : String(equivErr)
          }`
        );
      }

      const {
        entity_type: _removedType,
        intent: _removedIntent,
        target_id: _removedTargetId,
        ...fields
      } = entityData as Record<string, unknown>;
      void _removedType;
      void _removedIntent;
      void _removedTargetId;

      try {
        const result = await resolveEntityWithTrace({
          entityType: entity_type,
          fields,
          userId,
          commit: passCommit,
          strict: effectiveStrict,
          targetId,
          // Resuming this key's own interrupted write: entity rows it created
          // are not merge targets (#2144).
          resumeSourceId: resumeIncompleteWrite ? existingSource?.id : undefined,
          resumeClaimedEntityIds,
          batchPendingEntityIds,
        });
        resumeClaimedEntityIds?.add(result.entityId);
        if (result.trace.action === "would_create") batchPendingEntityIds?.add(result.entityId);
        resolved.push({
          observation_index,
          entity_type,
          entity_id: result.entityId,
          fields,
          trace: {
            canonical_name: result.trace.canonicalName,
            resolver_path: result.trace.path,
            identity_basis: result.trace.identityBasis,
            identity_rule: result.trace.identityRule,
            action: result.trace.action,
            ...(result.trace.warnings && result.trace.warnings.length > 0
              ? {
                  warnings: result.trace.warnings.map((w) => ({
                    code: w.code,
                    policy: w.policy,
                    entity_type: w.entityType,
                    identity_basis: w.identityBasis,
                    identity_rule: w.identityRule,
                  })),
                }
              : {}),
            ...(result.trace.duplicateCandidates && result.trace.duplicateCandidates.length > 0
              ? {
                  duplicate_candidates: result.trace.duplicateCandidates.map((c) => ({
                    code: c.code,
                    entity_type: c.entityType,
                    candidate_entity_id: c.candidateEntityId,
                    candidate_canonical_name: c.candidateCanonicalName,
                    ...(c.truncated
                      ? { truncated: c.truncated, matched_count: c.matched_count }
                      : {}),
                  })),
                }
              : {}),
          },
          intent,
          targetId,
        });
      } catch (err) {
        if (err instanceof CanonicalNameUnresolvedError) {
          const hint = buildAttributesHint(err.seenFields);
          issues.push({
            observation_index,
            entity_type,
            code: "ERR_CANONICAL_NAME_UNRESOLVED",
            message: err.message,
            details: {
              seen_fields: err.seenFields,
              attempted_value: err.attemptedValue,
            },
            ...(hint ? { hint } : {}),
          });
        } else if (err instanceof MergeRefusedError) {
          // R4: when the refusal comes from a schema `name_collision_policy: reject`,
          // include a structured hint listing the caller-facing identity fields so
          // the agent sees exactly which key(s) to supply on the next attempt. The
          // derivation reads the schema registry — no per-type branching here.
          let hint: { text: string; required_identity_fields?: RequiredIdentityFields } | undefined;
          if (err.reason === "schema_policy") {
            try {
              const required = await deriveRequiredIdentityFields(entity_type, userId);
              if (
                required &&
                (required.anyOfFields.length > 0 || required.compositeFields.length > 0)
              ) {
                const anyLabel =
                  required.anyOfFields.length > 0
                    ? required.anyOfFields.map((f) => `\`${f}\``).join(" or ")
                    : "";
                const compositeLabel =
                  required.compositeFields.length > 0
                    ? required.compositeFields
                        .map((group) => `all of [${group.map((f) => `\`${f}\``).join(", ")}]`)
                        .join(" or ")
                    : "";
                const combined = [anyLabel, compositeLabel].filter(Boolean).join(" or ");
                hint = {
                  text:
                    `Declare ${combined} on entity_type "${entity_type}" to match deterministically. ` +
                    "See docs/foundation/entity_resolution.md.",
                  required_identity_fields: required,
                };
              }
            } catch {
              // Hint is best-effort; never block the error surface on registry IO.
            }
          }
          issues.push({
            observation_index,
            entity_type,
            code: "ERR_MERGE_REFUSED",
            message: err.message,
            details: {
              entity_id: err.entityId,
              canonical_name: err.canonicalName,
              resolver_path: err.resolverPath,
              reason: err.reason,
              ...(err.policy ? { policy: err.policy } : {}),
            },
            ...(hint ? { hint } : {}),
          });
        } else if (err instanceof EntityOwnerConflictError) {
          // Tenant-isolation refusal: surfaced as a structured per-observation
          // issue like its siblings above, never silently downgraded to a 500
          // and never mixed into `resolved` as if the write had happened. This
          // batch's aggregate wrapper (ERR_STORE_RESOLUTION_FAILED, below)
          // answers with a flat 400 for every issue code including this one —
          // consistent with every sibling resolution refusal on this endpoint.
          // The single-target, non-batch entrance (`/correct`, via
          // handleApiError) answers this same `entity_owner_conflict` code with
          // a true top-level 409, matching the ruled REST contract there.
          issues.push({
            observation_index,
            entity_type,
            code: err.code,
            message: err.message,
            details: {
              entity_id: err.entityId,
            },
          });
        } else {
          throw err;
        }
      }
    }

    function isConversationMessageEntityType(entityType: string): boolean {
      const t = entityType.toLowerCase();
      return t === "conversation_message" || t === "agent_message";
    }

    function senderKindFromSnapshotOrFields(snap: Record<string, unknown>): string | undefined {
      const raw = snap.sender_kind ?? snap.role;
      if (typeof raw === "string") return raw.toLowerCase().trim();
      return undefined;
    }

    function turnKeyFromSnapshotOrFields(snap: Record<string, unknown>): string {
      const tk = snap.turn_key;
      return typeof tk === "string" ? tk.trim() : "";
    }

    function overlayConversationMessageFields(
      base: Record<string, unknown>,
      incoming: Record<string, unknown>
    ): Record<string, unknown> {
      const out: Record<string, unknown> = { ...base };
      for (const k of ["sender_kind", "role", "content", "turn_key"] as const) {
        if (k in incoming) {
          out[k] = incoming[k];
        }
      }
      return out;
    }

    const orderedResolved = [...resolved].sort((a, b) => a.observation_index - b.observation_index);
    const snapshotCache = new Map<string, Record<string, unknown>>();
    const rolledConversationMessage = new Map<string, Record<string, unknown>>();

    for (const r of orderedResolved) {
      if (!isConversationMessageEntityType(r.entity_type)) continue;

      const incomingSender = senderKindFromSnapshotOrFields(r.fields);
      const incomingTurnKey = turnKeyFromSnapshotOrFields(r.fields);
      if (!incomingTurnKey) continue;

      let priorDb = snapshotCache.get(r.entity_id);
      if (priorDb === undefined) {
        const { data: priorSnapRow } = await db
          .from("entity_snapshots")
          .select("snapshot")
          .eq("entity_id", r.entity_id)
          .eq("user_id", userId)
          .maybeSingle();
        priorDb = (priorSnapRow?.snapshot as Record<string, unknown> | null | undefined) ?? {};
        snapshotCache.set(r.entity_id, priorDb);
      }

      const rolled =
        rolledConversationMessage.get(r.entity_id) ??
        (Object.keys(priorDb).length > 0 ? { ...priorDb } : {});

      const priorSender = senderKindFromSnapshotOrFields(rolled);
      const priorTurnKey = turnKeyFromSnapshotOrFields(rolled);

      if (
        incomingSender === "assistant" &&
        priorSender === "user" &&
        priorTurnKey === incomingTurnKey
      ) {
        issues.push({
          observation_index: r.observation_index,
          entity_type: r.entity_type,
          code: "ERR_CONVERSATION_MESSAGE_ROLE_CONFLICT",
          message:
            "conversation_message would merge assistant payload into the existing user message row because `turn_key` matches the user-phase key. Use `{conversation_id}:{turn_id}:assistant` for the closing message.",
          details: {
            entity_id: r.entity_id,
            turn_key: incomingTurnKey,
            prior_sender_kind: priorSender,
            incoming_sender_kind: incomingSender,
          },
          hint: 'Set turn_key to "{conversation_id}:{turn_id}:assistant" for the assistant closing store; never reuse the user-phase turn_key without that suffix.',
        });
      }

      rolledConversationMessage.set(
        r.entity_id,
        overlayConversationMessageFields(rolled, r.fields)
      );
    }

    if (issues.length > 0) {
      const aggregate = new Error(
        `Structured store refused: ${issues.length} observation(s) failed resolution.`
      ) as Error & {
        code: string;
        issues: ResolutionIssue[];
      };
      aggregate.code = "ERR_STORE_RESOLUTION_FAILED";
      aggregate.issues = issues;
      throw aggregate;
    }

    // Write-time value constraint enforcement (#1756).
    // Run before any observation writes so a "reject" policy aborts the whole
    // batch cleanly (mirrors the ERR_STORE_RESOLUTION_FAILED aggregate pattern).
    // Constraint violations in "warn" mode are deferred to the schemaStoreWarnings
    // pass below where the schema is re-loaded alongside the other warnings.
    {
      const { schemaRegistry: cvSchemaRegistry } = await import("./services/schema_registry.js");
      const { collectConstraintViolations, ConstraintViolationError } =
        await import("./services/field_constraints.js");

      const constraintIssues: Array<{
        observation_index: number;
        entity_type: string;
        message: string;
      }> = [];

      for (const r of resolved) {
        let cvSchemaEntry;
        try {
          cvSchemaEntry = await cvSchemaRegistry.loadActiveSchema(r.entity_type, userId);
        } catch {
          // Best-effort; never block store on registry IO failure.
        }
        if (!cvSchemaEntry?.schema_definition?.fields) continue;
        const cvPolicy = cvSchemaEntry.schema_definition.constraint_violation_policy ?? "reject";
        const violations = collectConstraintViolations(
          r.fields,
          cvSchemaEntry.schema_definition.fields,
          { entityType: r.entity_type, schemaVersion: cvSchemaEntry.schema_version }
        );
        if (violations.length === 0) continue;

        if (cvPolicy === "reject") {
          const cvErr = new ConstraintViolationError(violations);
          constraintIssues.push({
            observation_index: r.observation_index,
            entity_type: r.entity_type,
            message: cvErr.message,
          });
        }
        // "warn" mode violations are surfaced in the schemaStoreWarnings pass below.
      }

      if (constraintIssues.length > 0) {
        const cvAggregate = new Error(
          `Structured store refused: ${constraintIssues.length} observation(s) failed constraint validation.`
        ) as Error & {
          code: string;
          issues: Array<{ observation_index: number; entity_type: string; message: string }>;
        };
        cvAggregate.code = "ERR_CONSTRAINT_VIOLATION";
        cvAggregate.issues = constraintIssues;
        throw cvAggregate;
      }
    }

    return resolved;
  };

  // A refused store must leave no half-created row behind: resolution with
  // `commit: true` inserts the entity row for a new record, so a refusal raised
  // after it (constraint violation, a failed sibling payload, a role conflict)
  // would strand that row with no observation and no snapshot. When committing,
  // run the resolution pass and every refusal check above once without writes
  // first; only a batch that passes all of them is resolved again with writes.
  if (commit) await runResolutionPass(false);
  const resolved = await runResolutionPass(commit);

  const createdEntities: Array<{
    entity_id: string;
    entity_type: string;
    observation_id: string | null;
    observation_index: number;
    action: ResolvedEntity["trace"]["action"];
    canonical_name: string;
    resolver_path: string[];
    identity_basis: string;
    identity_rule: string;
    warnings?: ResolvedEntity["trace"]["warnings"];
    prefix_duplicate_candidates?: ResolvedEntity["trace"]["duplicate_candidates"];
    entity_snapshot_after: Record<string, unknown> | null;
  }> = [];

  // Issue #1839: capture each entity's prior and post-reduction snapshot so the
  // store_warnings loop below can detect a NULL_CLEARED_FIELD event (an incoming
  // null clearing a prior non-null value under highest_priority). Keyed by
  // entity_id.
  const priorSnapshotByEntityId = new Map<string, Record<string, unknown>>();
  const newSnapshotByEntityId = new Map<string, Record<string, unknown>>();

  // #1963: auto-link may retract a stale reference-field edge (e.g. a contact's
  // organization moved companies). A retraction *failure* must not be silent —
  // that would reproduce the very silent-drift bug this fix exists to close, one
  // layer up. Accumulate per-observation retraction outcomes here so the
  // schemaStoreWarnings pass below can surface them on the store response.
  const autoLinkRetractionByObsIndex = new Map<
    number,
    {
      entity_type: string;
      entity_id: string;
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

  for (const r of resolved) {
    let observation_id: string | null = null;
    let snapshotAfter: Record<string, unknown> | null = null;

    if (commit) {
      // Invariant: storageResult is only ever null when `commit` is false
      // (plan mode skips storeRawContent entirely — see above). Reaching this
      // branch with a null observationSourceId would mean an observation is
      // about to be written with no traceable source, which is worse than
      // failing loudly here.
      if (observationSourceId === undefined) {
        throw new Error(
          "Internal invariant violated: commit=true but no source id was resolved " +
            "(storeRawContent should have run under commit mode)."
        );
      }

      const { data: priorSnapRow } = await db
        .from("entity_snapshots")
        .select("snapshot")
        .eq("entity_id", r.entity_id)
        .eq("user_id", userId)
        .maybeSingle();
      const priorSnapshot =
        (priorSnapRow?.snapshot as Record<string, unknown> | null | undefined) ?? {};
      priorSnapshotByEntityId.set(r.entity_id, priorSnapshot);

      const obsData = await createObservation({
        entity_id: r.entity_id,
        entity_type: r.entity_type,
        schema_version: "1.0",
        source_id: observationSourceId,
        interpretation_id: interpretationId,
        observed_at: new Date().toISOString(),
        specificity_score: 1.0,
        source_priority: sourcePriority,
        observation_source: observationSource,
        source_peer_id: sourcePeerId ?? undefined,
        fields: r.fields,
        user_id: userId,
        identity_basis: r.trace.identity_basis,
        identity_rule: r.trace.identity_rule,
        data_origin: dataOrigins?.[r.observation_index],
      });
      observation_id = obsData.id;

      try {
        const { recomputeSnapshot } = await import("./services/snapshot_computation.js");
        const snap = await recomputeSnapshot(r.entity_id, userId);
        snapshotAfter =
          (snap as { snapshot?: Record<string, unknown> } | null | undefined)?.snapshot ?? null;
        if (snapshotAfter) newSnapshotByEntityId.set(r.entity_id, snapshotAfter);
      } catch (snapshotErr) {
        logger.warn(`Snapshot recompute failed for ${r.entity_id}: ${snapshotErr}`);
      }

      const obsRow = obsData as { observed_at?: string; id: string };
      const emitTs = obsRow.observed_at ?? new Date().toISOString();
      const obsSourceLabel =
        observationSource === undefined || observationSource === null
          ? DEFAULT_OBSERVATION_SOURCE
          : String(observationSource);
      // A null snapshot can mean the id is redirected (merged away): it owns no
      // entity, so no entity event is announced under it. This is the same
      // ownership check MCP store uses (resolveOwnedObservations === null).
      // A new entity cannot be merged away, so it always announces itself. If
      // the check itself fails for an existing entity we cannot tell, and the
      // safer choice is to omit the entity event: observation.created still
      // goes out, whereas a phantom entity.updated under a tombstone id would
      // mislead subscribers.
      let emitEntityEvent = true;
      if (!snapshotAfter && r.trace.action !== "created") {
        try {
          const { resolveOwnedObservations } = await import("./services/attachment_resolution.js");
          emitEntityEvent = (await resolveOwnedObservations(r.entity_id, userId)) !== null;
        } catch (ownershipErr) {
          logger.warn(`Ownership check failed for ${r.entity_id}: ${ownershipErr}`);
          emitEntityEvent = false;
        }
      }
      emitStoreWriteEvents({
        user_id: userId,
        entity_id: r.entity_id,
        entity_type: r.entity_type,
        observation_id: obsRow.id,
        timestamp: emitTs,
        is_new_entity: r.trace.action === "created",
        prior_snapshot: priorSnapshot,
        snapshot_after: snapshotAfter,
        emit_entity_event: emitEntityEvent,
        source_id: observationSourceId,
        idempotency_key: idempotencyKey,
        observation_source: obsSourceLabel,
        source_peer_id: sourcePeerId ?? undefined,
      });

      // Schema-driven auto-linking: if the entity's active schema declares
      // reference_fields, create typed relationships to the referenced
      // entities (REFERS_TO by default). Silent fallback when no schema or no
      // match exists — never invent targets.
      try {
        const { schemaRegistry } = await import("./services/schema_registry.js");
        const schemaEntry = await schemaRegistry.loadActiveSchema(r.entity_type, userId);
        if (schemaEntry?.schema_definition?.reference_fields?.length) {
          const { autoLinkReferenceFields } =
            await import("./services/schema_reference_linking.js");
          const autoLinkResult = await autoLinkReferenceFields({
            entityId: r.entity_id,
            entityType: r.entity_type,
            fields: r.fields,
            schema: schemaEntry.schema_definition,
            userId,
            sourceId: observationSourceId,
            commit,
          });
          if (autoLinkResult.retracted > 0 || autoLinkResult.retraction_failures > 0) {
            autoLinkRetractionByObsIndex.set(r.observation_index, {
              entity_type: r.entity_type,
              entity_id: r.entity_id,
              retracted: autoLinkResult.retracted,
              retraction_failures: autoLinkResult.retraction_failures,
              failed_target_entity_ids: autoLinkResult.failed_retraction_target_entity_ids,
              failed_retractions: autoLinkResult.failed_retractions,
            });
          }
        }
      } catch (linkErr) {
        logger.warn(
          `Auto-link reference fields failed for ${r.entity_type}/${r.entity_id}: ${
            linkErr instanceof Error ? linkErr.message : String(linkErr)
          }`
        );
      }

      // Schema-driven derived-entity extraction: if the entity's active schema
      // declares `derived_entities`, evaluate each rule and create matching
      // entities linked back to the source entity. Non-fatal: failures are
      // logged and skipped, never blocking the primary store.
      if (commit) {
        try {
          const { schemaRegistry: schemaReg2 } = await import("./services/schema_registry.js");
          const schemaEntry2 = await schemaReg2.loadActiveSchema(r.entity_type, userId);
          if (schemaEntry2?.schema_definition?.derived_entities?.length) {
            const { extractDerivedEntities } =
              await import("./services/schema_derived_entity_extraction.js");
            await extractDerivedEntities({
              entityId: r.entity_id,
              entityType: r.entity_type,
              fields: r.fields,
              schema: schemaEntry2.schema_definition,
              schemaVersion: schemaEntry2.schema_version,
              userId,
              sourceId: observationSourceId,
              idempotencyKey,
            });
          }
        } catch (derivedErr) {
          logger.warn(
            `Derived entity extraction failed for ${r.entity_type}/${r.entity_id}: ${
              derivedErr instanceof Error ? derivedErr.message : String(derivedErr)
            }`
          );
        }
      }
    }

    createdEntities.push({
      entity_id: r.entity_id,
      entity_type: r.entity_type,
      observation_id,
      observation_index: r.observation_index,
      action: r.trace.action,
      canonical_name: r.trace.canonical_name,
      resolver_path: r.trace.resolver_path,
      identity_basis: r.trace.identity_basis,
      identity_rule: r.trace.identity_rule,
      ...(r.trace.warnings && r.trace.warnings.length > 0 ? { warnings: r.trace.warnings } : {}),
      ...(r.trace.duplicate_candidates && r.trace.duplicate_candidates.length > 0
        ? { prefix_duplicate_candidates: r.trace.duplicate_candidates }
        : {}),
      entity_snapshot_after: snapshotAfter,
    });
  }

  // Relationships (parity with MCP store_structured). Indices are resolved
  // against the observation order; commit=false skips creation.
  // Each relationship is created independently: one that cannot be created
  // is reported in relationships_refused and the rest proceed.
  const relationshipsCreated: StoreRelationshipCreated[] = [];
  const relationshipsRefused: StoreRelationshipRefused[] = [];
  if (commit && relationships && relationships.length > 0) {
    const { relationshipsService } = await import("./services/relationships.js");
    for (const [relIndex, rel] of relationships.entries()) {
      const sourceEntityId =
        typeof rel.source_entity_id === "string"
          ? rel.source_entity_id
          : typeof rel.source_index === "number"
            ? resolved[rel.source_index]?.entity_id
            : undefined;
      const targetEntityId =
        typeof rel.target_entity_id === "string"
          ? rel.target_entity_id
          : typeof rel.target_index === "number"
            ? resolved[rel.target_index]?.entity_id
            : undefined;
      if (!sourceEntityId || !targetEntityId) {
        logger.warn(
          `[STORE] Skipping relationship: invalid source reference ` +
            `(source_index=${rel.source_index}, source_entity_id=${rel.source_entity_id}) ` +
            `or target reference (target_index=${rel.target_index}, ` +
            `target_entity_id=${rel.target_entity_id}); have ${resolved.length} entities.`
        );
        relationshipsRefused.push(
          unresolvedRelationshipRefusal(relIndex, rel, sourceEntityId, targetEntityId)
        );
        continue;
      }
      if (typeof rel.source_entity_id === "string" && !isNeotomaEntityId(sourceEntityId)) {
        logger.warn(
          `[STORE] Skipping relationship: source_entity_id is not a valid Neotoma id ` +
            `(expected ent_ + 24 hex): ${String(rel.source_entity_id)}`
        );
        relationshipsRefused.push(
          invalidEntityIdRelationshipRefusal(relIndex, rel, sourceEntityId, targetEntityId)
        );
        continue;
      }
      if (typeof rel.target_entity_id === "string" && !isNeotomaEntityId(targetEntityId)) {
        logger.warn(
          `[STORE] Skipping relationship: target_entity_id is not a valid Neotoma id ` +
            `(expected ent_ + 24 hex): ${String(rel.target_entity_id)}`
        );
        relationshipsRefused.push(
          invalidEntityIdRelationshipRefusal(relIndex, rel, sourceEntityId, targetEntityId)
        );
        continue;
      }
      try {
        await relationshipsService.createRelationship({
          source_entity_id: sourceEntityId,
          target_entity_id: targetEntityId,
          relationship_type: rel.relationship_type as never,
          source_id: observationSourceId,
          metadata: rel.metadata ?? {},
          user_id: userId,
        });
        relationshipsCreated.push({
          relationship_type: rel.relationship_type,
          source_entity_id: sourceEntityId,
          target_entity_id: targetEntityId,
        });
      } catch (relErr) {
        logger.warn(
          `Failed to create relationship ${rel.relationship_type} ` +
            `${sourceEntityId} -> ${targetEntityId}: ${
              relErr instanceof Error ? relErr.message : String(relErr)
            }`
        );
        relationshipsRefused.push(
          relationshipRefusalFromError(relIndex, rel, sourceEntityId, targetEntityId, relErr)
        );
      }
    }
  }

  // Every observation (and the request's relationships) is written. Record
  // that on the keyed source so a replay of this key knows the write finished
  // (#2144). Before this point a replay resumes the write instead of reporting
  // whatever happened to land.
  let storeWriteCompletion: StoreWriteCompletion = { state: "complete" };
  if (commit && storageResult) {
    const { confirmStoreWriteComplete } = await import("./services/store_write_state.js");
    storeWriteCompletion = await confirmStoreWriteComplete(storageResult.sourceId, userId);
  }

  // R3: aggregate non-fatal resolver warnings across the batch so callers
  // (agents, Inspector, CI) can audit identity quality without walking every
  // entity.trace. PII-free by construction — see ResolverWarning shape.
  const aggregatedWarnings: Array<{
    code: string;
    policy: string;
    observation_index: number;
    entity_type: string;
    entity_id: string;
    identity_basis: string;
    identity_rule: string;
  }> = [];
  for (const e of createdEntities) {
    if (!e.warnings) continue;
    for (const w of e.warnings) {
      aggregatedWarnings.push({
        code: w.code,
        policy: w.policy,
        observation_index: e.observation_index,
        entity_type: e.entity_type,
        entity_id: e.entity_id,
        identity_basis: w.identity_basis,
        identity_rule: w.identity_rule,
      });
    }
  }

  // Schema-driven store_warnings: emit non-blocking warnings declared in the
  // schema when none of the listed fields are present in the observation payload.
  // These are schema-agnostic — no per-type branches here; the schema drives it.
  const schemaStoreWarnings: Array<{
    code: string;
    message: string;
    observation_index: number;
    entity_type: string;
    entity_id: string;
    // Optional structured payload for codes whose remediation needs machine-
    // readable fields (e.g. AUTO_LINK_RETRACTION_FAILED lists the stale edges to
    // delete_relationship). Omitted by codes that carry no extra data.
    details?: Record<string, unknown>;
  }> = [];
  // Issue #1552 / #1559: surface a non-fatal signal when a stored observation
  // carries fields the schema does not declare (dropped from the snapshot
  // projection by the reducer) or omits fields the schema marks `required`.
  // Both mirror each other and the existing unknown_fields contract — the write
  // is accepted; the caller repairs in-turn (correct() into a declared field,
  // or register/extend the schema). No storage change here; the reducer already
  // projects only declared fields, so undeclared values are preserved on the
  // observation but invisible until the schema declares them.
  const unknownFieldNamesSet = new Set<string>();
  const requiredFieldsMissing: Array<{
    entity_type: string;
    field: string;
    observation_index: number;
  }> = [];
  // Track whether any flagged entity's schema declares identity config, so the
  // batch hint can prescribe the path that actually works (issue #1549).
  let anyUnknownFieldSchemaHasIdentityConfig = false;
  {
    const { schemaRegistry } = await import("./services/schema_registry.js");
    for (const r of resolved) {
      let schemaEntry;
      try {
        schemaEntry = await schemaRegistry.loadActiveSchema(r.entity_type, userId);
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
          const evaluation = evaluateStoreWarningRule(rule, r.fields);
          if (evaluation.fired) {
            schemaStoreWarnings.push({
              code: evaluation.code,
              message: evaluation.message,
              observation_index: r.observation_index,
              entity_type: r.entity_type,
              entity_id: r.entity_id,
            });
          }
        }
      }

      // Schema-driven content_field warning: when a schema declares
      // `content_field`, emit MISSING_CONTENT_FIELD if the stored payload
      // omits that field or leaves it empty. See issue #949.
      const contentField = schemaDef?.content_field;
      if (contentField) {
        const value = r.fields[contentField];
        const isMissing =
          value === undefined || value === null || (typeof value === "string" && value === "");
        if (isMissing) {
          schemaStoreWarnings.push({
            code: "MISSING_CONTENT_FIELD",
            message:
              `${r.entity_type} stored without its primary content field "${contentField}". ` +
              "For document-derived entities, include the full original markdown/prose " +
              "in this field; structured fields complement it but do not replace it.",
            observation_index: r.observation_index,
            entity_type: r.entity_type,
            entity_id: r.entity_id,
          });
        }
      }

      // Unknown-field (#1552) and missing-required (#1559) signals require a
      // schema to compare against. When no schema is declared the no_schema /
      // raw_fragments path (handled elsewhere) already covers the caller.
      const schemaFieldDefs = schemaDef?.fields;
      if (schemaFieldDefs) {
        const declaredFieldNames = new Set(Object.keys(schemaFieldDefs));
        let entityHadFlaggedField = false;

        // Unknown fields: present on the payload but not declared by the schema.
        for (const key of Object.keys(r.fields)) {
          if (NON_SCHEMA_META_KEYS.has(key)) continue;
          const value = r.fields[key];
          if (value === undefined) continue;
          if (!declaredFieldNames.has(key)) {
            unknownFieldNamesSet.add(key);
            entityHadFlaggedField = true;
            schemaStoreWarnings.push({
              code: "UNKNOWN_FIELD",
              message:
                `${r.entity_type} stored with field "${key}" that is not declared on its ` +
                "active schema. The value is preserved on the observation but is dropped from " +
                "the entity snapshot until the field is added to the schema. To surface it: " +
                "re-store or correct() the data into an already-declared field, or add the " +
                "field via register_schema (or update_schema_incremental when the schema " +
                "declares canonical_name_fields).",
              observation_index: r.observation_index,
              entity_type: r.entity_type,
              entity_id: r.entity_id,
            });
          }
        }

        // Missing required fields: declared `required: true` but absent/empty.
        for (const [fieldName, fieldDef] of Object.entries(schemaFieldDefs)) {
          if (fieldName === "schema_version") continue;
          if (!fieldDef?.required) continue;
          const value = r.fields[fieldName];
          const isMissing =
            value === undefined || value === null || (typeof value === "string" && value === "");
          if (isMissing) {
            entityHadFlaggedField = true;
            requiredFieldsMissing.push({
              entity_type: r.entity_type,
              field: fieldName,
              observation_index: r.observation_index,
            });
            schemaStoreWarnings.push({
              code: "MISSING_REQUIRED_FIELD",
              message:
                `${r.entity_type} stored without required field "${fieldName}". The schema marks ` +
                "this field required; the write was accepted but the entity is incomplete. " +
                "Use correct() to supply the missing field.",
              observation_index: r.observation_index,
              entity_type: r.entity_type,
              entity_id: r.entity_id,
            });
          }
        }

        if (
          entityHadFlaggedField &&
          Array.isArray(schemaDef?.canonical_name_fields) &&
          schemaDef.canonical_name_fields.length > 0
        ) {
          anyUnknownFieldSchemaHasIdentityConfig = true;
        }
      }

      // Write-time constraint violations in "warn" mode (#1756).
      // "reject" violations were already handled before the observation write
      // loop; only "warn" policies reach this point.
      if (schemaDef?.fields) {
        const cvPolicy = schemaDef.constraint_violation_policy ?? "reject";
        if (cvPolicy === "warn") {
          const { collectConstraintViolations: _cvCollect } =
            await import("./services/field_constraints.js");
          const warnViolations = _cvCollect(r.fields, schemaDef.fields, {
            entityType: r.entity_type,
            schemaVersion: schemaEntry?.schema_version,
          });
          for (const v of warnViolations) {
            schemaStoreWarnings.push({
              code: "CONSTRAINT_VIOLATION",
              message: `${r.entity_type} field "${v.field}" failed constraint "${v.constraint}": ${v.message}`,
              observation_index: r.observation_index,
              entity_type: r.entity_type,
              entity_id: r.entity_id,
            });
          }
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
          writtenFields: r.fields,
          mergePolicies: schemaEntry?.reducer_config?.merge_policies,
          observationIndex: r.observation_index,
          entityType: r.entity_type,
          entityId: r.entity_id,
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
          writtenFields: r.fields,
          mergePolicies: schemaEntry?.reducer_config?.merge_policies,
          observationIndex: r.observation_index,
          entityType: r.entity_type,
          entityId: r.entity_id,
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
          const priorSnapshot = priorSnapshotByEntityId.get(r.entity_id) ?? {};
          const newSnapshot = newSnapshotByEntityId.get(r.entity_id) ?? {};
          const { buildNullClearedFieldWarning } =
            await import("./services/null_cleared_field_warning.js");
          for (const field of Object.keys(r.fields)) {
            const nullWarn = buildNullClearedFieldWarning({
              field,
              strategy: mergePolicies[field]?.strategy,
              prior_value: priorSnapshot[field],
              incoming_value: r.fields[field],
              new_value: newSnapshot[field],
              observation_index: r.observation_index,
              entity_type: r.entity_type,
              entity_id: r.entity_id,
            });
            if (nullWarn) schemaStoreWarnings.push(nullWarn);
          }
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
    const firstStored = [...resolved].sort((a, b) => a.observation_index - b.observation_index)[0];
    const obsSourceWarn = buildObservationSourceOmittedWarning({
      rawObservationSource: observationSource,
      firstStored,
    });
    if (obsSourceWarn) schemaStoreWarnings.push(obsSourceWarn);
  }

  // #1963: surface auto-link edge retractions on the store response so a
  // retraction — and especially a retraction *failure* — is never silent. A
  // failure means a stale reference-field edge may still be live despite the
  // store reporting success, so it is emitted as its own actionable warning.
  for (const [obsIndex, rec] of autoLinkRetractionByObsIndex) {
    if (rec.retraction_failures > 0) {
      schemaStoreWarnings.push({
        code: "AUTO_LINK_RETRACTION_FAILED",
        message:
          `Auto-link retraction failed for ${rec.retraction_failures} stale ` +
          `reference-field edge(s) on ${rec.entity_type}/${rec.entity_id}. ` +
          `A superseded edge (e.g. a prior works_at) may still be live even though ` +
          `the store succeeded. To clean up, call delete_relationship for each ` +
          `stale edge in details.stale_edges, or re-run the store.`,
        observation_index: obsIndex,
        entity_type: rec.entity_type,
        entity_id: rec.entity_id,
        // Structured remediation: each entry is a ready-to-use delete_relationship
        // argument set, so the caller needs no knowledge of its own schema.
        details: {
          stale_edges: rec.failed_retractions.map((f) => ({
            source_entity_id: rec.entity_id,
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
          `${rec.entity_type}/${rec.entity_id} because the field's resolved target ` +
          `changed (#1963).`,
        observation_index: obsIndex,
        entity_type: rec.entity_type,
        entity_id: rec.entity_id,
      });
    }
  }

  const unknownFieldNames = Array.from(unknownFieldNamesSet).sort();
  // Conditional hint (#1549): update_schema_incremental requires the schema to
  // declare canonical_name_fields, else it dead-ends on
  // ERR_SCHEMA_MISSING_IDENTITY_CONFIG. Only prescribe it when at least one
  // flagged schema has identity config; otherwise point at the path that works.
  const unknownFieldsHint =
    unknownFieldNames.length === 0
      ? undefined
      : anyUnknownFieldSchemaHasIdentityConfig
        ? "Undeclared fields are preserved on the observation but excluded from the entity " +
          "snapshot. To promote them, call update_schema_incremental to add the fields to the " +
          "schema, then set migrate_existing: true to backfill existing observations. If an " +
          "existing declared field already fits the data, prefer correct()-ing into that field."
        : "Undeclared fields are preserved on the observation but excluded from the entity " +
          "snapshot. This schema has no canonical_name_fields, so update_schema_incremental " +
          "would fail with ERR_SCHEMA_MISSING_IDENTITY_CONFIG. Instead: correct() the data into " +
          "an already-declared field (use describe_entity_type to see declared fields), or call " +
          "register_schema with a new version that adds the field.";

  if (commit && interpretationId) {
    await completeInterpretationRun({
      interpretationId,
      observationsCreated: createdEntities.filter((e) => e.observation_id).length,
      unknownFieldsCount: 0,
    });
  }

  // FU-2026-05-001: conversation_message_count.
  // When this request created/updated a conversation_message linked to a
  // conversation via PART_OF, return the post-commit count of all sibling
  // conversation_messages so neotoma_turn_summary (FU-2026-05-002) can populate
  // `msg N/M` without an extra retrieval round-trip.
  let conversationMessageCount: number | null = null;
  if (commit) {
    try {
      const conversationMessageEntityIds = createdEntities
        .filter(
          (e: { entity_type?: string; entity_id?: string }) =>
            e.entity_type === "conversation_message" &&
            typeof e.entity_id === "string" &&
            e.entity_id.length > 0
        )
        .map((e: { entity_id?: string }) => e.entity_id as string);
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
  }

  return {
    success: true,
    replayed: false,
    commit,
    source_id: commit && storageResult ? storageResult.sourceId : null,
    ...(interpretationId
      ? { interpretation_id: interpretationId, interpretation_source_id: observationSourceId }
      : {}),
    entities_created: commit
      ? createdEntities.filter((e) => e.action === "created" || e.action === "extended").length
      : 0,
    observations_created: commit ? createdEntities.length : 0,
    entities: createdEntities,
    relationships_created: relationshipsCreated,
    ...storeWriteCompletionResponseFields(storeWriteCompletion, {
      hasInterpretation: Boolean(interpretation),
      hasIdempotencyKey: Boolean(idempotencyKey),
    }),
    ...storeRelationshipResponseFields(relationships, relationshipsRefused, commit),
    ...(aggregatedWarnings.length > 0 ? { warnings: aggregatedWarnings } : {}),
    ...(schemaStoreWarnings.length > 0 ? { store_warnings: schemaStoreWarnings } : {}),
    ...(unknownFieldNames.length > 0
      ? {
          unknown_fields: unknownFieldNames,
          unknown_fields_count: unknownFieldNames.length,
          ...(unknownFieldsHint ? { hint: unknownFieldsHint } : {}),
        }
      : {}),
    ...(requiredFieldsMissing.length > 0 ? { required_fields_missing: requiredFieldsMissing } : {}),
    ...(conversationMessageCount !== null
      ? { conversation_message_count: conversationMessageCount }
      : {}),
  };
}

// KNOWN SCOPE BOUNDARY (release-preparation finding, v0.22.0): this raw-file
// path does NOT call assertStorePolicyAllows / the instance-policy gate.
// Unlike storeStructuredForApi/storeStructuredInternal/createCorrection (see
// tests/unit/instance_policy_write_path_coverage.test.ts), raw file uploads
// never construct a typed entity with an entity_type, so the policy's
// out_of_scope_entity_types / max_sensitivity_class gates have no evaluable
// target here today. An instance with enforcement: "enforced" still accepts
// arbitrary raw file content through this path. See the "Known scope
// boundary" section in src/services/instance_policy.ts's docblock.
export async function storeUnstructuredForApi(params: {
  userId: string;
  fileContent?: string;
  fileBuffer?: Buffer;
  filePath?: string;
  mimeType: string;
  idempotencyKey?: string;
  originalFilename?: string;
  sourceType?: string;
  storageMode?: "inline" | "reference";
  /**
   * Plan mode (CLI `--plan`/`--dry-run`, request `commit: false`): must be
   * genuinely side-effect-free. Defaults to true (commit) so every existing
   * caller that never passed this field keeps writing exactly as before.
   * When false, neither storeRawContent nor storeRawReference runs — no
   * `sources` row, no raw-storage upload, no reference row — and the
   * response reports `commit: false` with source-derived fields nulled,
   * mirroring storeStructuredForApi's plan-mode response shape.
   */
  commit?: boolean;
}) {
  const {
    fileContent,
    fileBuffer,
    filePath,
    mimeType,
    idempotencyKey,
    originalFilename,
    sourceType,
    userId,
    storageMode = "inline",
    commit = true,
  } = params;
  // decodeFileContent rejects non-base64 instead of letting Node discard the
  // invalid characters and store corrupted bytes (#2325).
  const resolvedFileBuffer =
    fileBuffer ?? (fileContent !== undefined ? decodeFileContent(fileContent) : undefined);
  if (!resolvedFileBuffer && storageMode !== "reference") {
    throw new Error("fileContent or fileBuffer is required for inline storage");
  }

  if (!commit) {
    // Nothing to persist in plan mode: no bytes uploaded, no `sources` row,
    // no reference row. `content_hash` is still safe (and useful) to report
    // since it's a pure function of the caller's own bytes/path, computed
    // without touching storage or the database.
    if (storageMode === "reference") {
      if (!filePath) {
        throw new Error("filePath is required for reference storage mode");
      }
      return {
        commit: false,
        source_id: null,
        storage_mode: "reference",
        reference_path: filePath,
        mime_type: mimeType,
      };
    }
    const { computeContentHash } = await import("./services/raw_storage.js");
    return {
      commit: false,
      source_id: null,
      content_hash: computeContentHash(resolvedFileBuffer!),
      file_size: resolvedFileBuffer!.length,
      deduplicated: false,
      bytes_restored: false,
      entities_created: 0,
      observations_created: 0,
    };
  }

  // Agent grants: an upload is recorded under its asset type (the type the
  // MCP leg writes for the same bytes). Checked before the source is stored.
  assertCurrentAgentMay("store", [assetEntityTypeForMimeType(mimeType)], { guestCapable: true });

  if (storageMode === "reference") {
    if (!filePath) {
      throw new Error("filePath is required for reference storage mode");
    }
    const absolutePath = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(process.cwd(), filePath);

    const { storeRawReference } = await import("./services/raw_storage.js");
    const referenceResult = await storeRawReference({
      userId,
      absolutePath,
      mimeType,
      originalFilename: originalFilename?.trim() || undefined,
      idempotencyKey,
      provenance: { upload_method: "api_store_reference", client: "api" },
    });

    return {
      source_id: referenceResult.sourceId,
      content_hash: referenceResult.contentHash,
      storage_mode: "reference",
      reference_path: referenceResult.path,
      file_size: referenceResult.sizeBytes,
      mime_type: referenceResult.mimeType,
    };
  }

  const resolvedIdempotencyKey =
    idempotencyKey ??
    (await import("node:crypto")).createHash("sha256").update(resolvedFileBuffer!).digest("hex");

  const storageResult = await storeRawContent({
    userId,
    fileBuffer: resolvedFileBuffer!,
    mimeType,
    originalFilename: originalFilename?.trim() || undefined,
    sourceType,
    idempotencyKey: resolvedIdempotencyKey,
    provenance: { upload_method: "api_store_unstructured", client: "api" },
  });

  return {
    source_id: storageResult.sourceId,
    content_hash: storageResult.contentHash,
    file_size: storageResult.fileSize,
    deduplicated: storageResult.deduplicated,
    bytes_restored: storageResult.bytesRestored,
    entities_created: 0,
    observations_created: 0,
  };
}

// Shared handler body for the unified /store endpoint. Extracted so that the
// sandbox-only POST /sandbox/aauth-only/store route below can reuse the exact
// same write semantics (validation, auth, structured + unstructured flows,
// error envelopes) without duplicating logic. Both routes funnel through
// getAuthenticatedUserId, which honors the α attribution partitioning applied
// in the sandbox bypass above.
async function handleStorePost(
  req: express.Request,
  res: express.Response
): Promise<express.Response | void> {
  const parsed = StoreRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:store", req, {
      issues: parsed.error.issues,
    });
    return sendStoreValidationError(res, parsed.error.issues);
  }

  let storeDataOrigins: StructuredStoreApiParams["dataOrigins"];
  // #2242: peel the reserved per-entity `data_origin` key off every entity and
  // resolve each entity's effective origin (entity → request → none) before
  // anything else reads the entities, so no downstream path sees it as a field.
  if (parsed.data.entities?.length) {
    const { splitEntityDataOrigins } = await import("./services/provenance_data_origin.js");
    const split = splitEntityDataOrigins(parsed.data.entities, parsed.data.data_origin);
    parsed.data.entities = split.entities;
    storeDataOrigins = split.origins;
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    if (
      parsed.data.file_path &&
      !isFilesystemLocalToCaller(runtimeEnv(), requestArrivedOnThisMachine(req))
    ) {
      const error = buildFilePathServerLocalError(parsed.data.file_path);
      return sendError(res, 400, error.code, error.message, {
        ...error.details,
        hint: error.hint,
      });
    }
    const { assertConditionalStoreRequest } = await import("./services/store_condition_request.js");
    assertConditionalStoreRequest(parsed.data);
    const hasEntities = Boolean(parsed.data.entities?.length);
    // Every entity must name its type as a non-empty string, for every caller
    // kind, before either leg of the request writes anything.
    if (hasEntities) assertStoreEntityTypesNamed(parsed.data.entities!);
    const hasFileContent = Boolean(parsed.data.file_content && parsed.data.mime_type);
    const hasFilePath = Boolean(parsed.data.file_path);
    const hasUnstructured = hasFileContent || hasFilePath;

    // Agent grants on the file leg, before either leg writes, so a combined
    // entities-and-file call refused on the file writes no entities either.
    if (hasUnstructured && parsed.data.commit !== false) {
      const uploadMime =
        parsed.data.mime_type ||
        (parsed.data.file_path
          ? getMimeTypeFromExtension(path.extname(parsed.data.file_path).toLowerCase())
          : undefined);
      assertCurrentAgentMay("store", [assetEntityTypeForMimeType(uploadMime)], {
        guestCapable: true,
      });
    }

    if (hasEntities && hasUnstructured && parsed.data.commit !== false) {
      const { claimCombinedStoreKeys } = await import("./services/store_combined_admission.js");
      await claimCombinedStoreKeys(
        {
          userId,
          entities: parsed.data.entities!,
          sourcePriority: parsed.data.source_priority,
          idempotencyKey: parsed.data.idempotency_key!,
          relationships: parsed.data.relationships,
          interpretation: parsed.data.interpretation,
          sourcePeerId: parsed.data.source_peer_id,
          strict: parsed.data.strict,
        },
        {
          key: parsed.data.file_idempotency_key,
          content: parsed.data.file_content,
          filePath: parsed.data.file_path,
        }
      );
    }

    let structuredResult: Record<string, unknown> | undefined;
    let unstructuredResult: Record<string, unknown> | undefined;

    const storeUnstructuredFromRequest = async (): Promise<Record<string, unknown> | null> => {
      const fileContent = parsed.data.file_content;
      let mimeType = parsed.data.mime_type;
      let originalFilename = parsed.data.original_filename;
      let resolvedFileBuffer: Buffer | undefined;

      if (hasFilePath) {
        // `file_path` resolves against *this* process's filesystem. On a remote
        // instance it cannot mean the caller's disk, and the old failure here
        // was a bare Node ENOENT — worse than MCP's, which at least named the
        // path. Both transports now fail identically (#2325).
        if (!isFilesystemLocalToCaller(runtimeEnv(), requestArrivedOnThisMachine(req))) {
          const serverLocal = buildFilePathServerLocalError(parsed.data.file_path as string);
          sendError(res, 400, serverLocal.code, serverLocal.message, {
            ...serverLocal.details,
            hint: serverLocal.hint,
          });
          return null;
        }

        const resolvedPath = path.isAbsolute(parsed.data.file_path as string)
          ? (parsed.data.file_path as string)
          : path.resolve(process.cwd(), parsed.data.file_path as string);

        if (!fs.existsSync(resolvedPath)) {
          sendError(res, 400, "ERR_FILE_NOT_FOUND", `File not found: ${resolvedPath}`, {
            file_path: parsed.data.file_path,
          });
          return null;
        }

        if (parsed.data.source_storage === "reference") {
          // For reference mode, don't read the file buffer, just use the path
          if (!mimeType) {
            const ext = path.extname(resolvedPath).toLowerCase();
            mimeType = getMimeTypeFromExtension(ext) || "application/octet-stream";
          }
          originalFilename = originalFilename || path.basename(resolvedPath);
        } else {
          // For inline mode, read the file buffer
          resolvedFileBuffer = fs.readFileSync(resolvedPath);
          if (!mimeType) {
            const ext = path.extname(resolvedPath).toLowerCase();
            mimeType = getMimeTypeFromExtension(ext) || "application/octet-stream";
          }
          originalFilename = originalFilename || path.basename(resolvedPath);
        }
      }

      if (
        (!fileContent && !resolvedFileBuffer && parsed.data.source_storage !== "reference") ||
        !mimeType
      ) {
        sendError(
          res,
          400,
          "VALIDATION_ERROR",
          "Unstructured store requires file_content+mime_type or file_path"
        );
        return null;
      }

      return await storeUnstructuredForApi({
        userId,
        fileContent,
        fileBuffer: resolvedFileBuffer,
        filePath: parsed.data.file_path,
        mimeType,
        idempotencyKey:
          parsed.data.file_idempotency_key ??
          (!hasEntities ? parsed.data.idempotency_key : undefined),
        originalFilename,
        sourceType: (parsed.data as Record<string, unknown>).source_type as string | undefined,
        storageMode: parsed.data.source_storage,
        commit: parsed.data.commit,
      });
    };

    if (hasUnstructured && parsed.data.interpretation?.source_ref === "unstructured") {
      const result = await storeUnstructuredFromRequest();
      if (!result) {
        return;
      }
      unstructuredResult = result;
    }

    if (hasEntities) {
      if (!parsed.data.idempotency_key) {
        return sendError(
          res,
          400,
          "VALIDATION_ERROR",
          "idempotency_key is required when entities are provided"
        );
      }
      const doStore = () =>
        storeStructuredForApi({
          userId,
          entities: parsed.data.entities as Record<string, unknown>[],
          expectedEntityAbsent: parsed.data.expected_entity_absent,
          sourcePriority: parsed.data.source_priority ?? 100,
          observationSource: parsed.data.observation_source,
          sourcePeerId: parsed.data.source_peer_id,
          idempotencyKey: parsed.data.idempotency_key!,
          originalFilename: parsed.data.original_filename,
          relationships: parsed.data.relationships as StoreRelationshipRef[] | undefined,
          interpretation: parsed.data.interpretation,
          interpretationSourceId:
            parsed.data.interpretation?.source_ref === "unstructured" &&
            unstructuredResult &&
            typeof unstructuredResult.source_id === "string"
              ? unstructuredResult.source_id
              : undefined,
          commit: (parsed.data as { commit?: boolean }).commit,
          strict: (parsed.data as { strict?: boolean }).strict,
          dataOrigins: storeDataOrigins,
        });

      // A request body can only claim an external actor; verified tiers are
      // assigned by server-side verification paths, never taken from input.
      const bodyActor: ExternalActor | undefined = parsed.data.external_actor
        ? externalActorFromCallerInput(parsed.data.external_actor)
        : undefined;
      const existingActor = getCurrentExternalActor();
      if (bodyActor && !existingActor) {
        structuredResult = (await runWithExternalActor(bodyActor, doStore)) as Record<
          string,
          unknown
        >;
      } else {
        structuredResult = await doStore();
      }
    }

    if (hasUnstructured && !unstructuredResult) {
      const result = await storeUnstructuredFromRequest();
      if (!result) {
        return;
      }
      unstructuredResult = result;
    }

    if (structuredResult && unstructuredResult) {
      return res.json({
        structured: structuredResult,
        unstructured: unstructuredResult,
        ...(parsed.data.relationships !== undefined
          ? {
              relationships_refused: structuredResult.relationships_refused,
              complete: structuredResult.complete,
            }
          : {}),
      });
    }
    if (structuredResult) {
      return res.json(structuredResult);
    }
    return res.status(200).json({
      ...unstructuredResult,
      ...unattemptedStoreRelationshipResponseFields(parsed.data.relationships),
    });
  } catch (error) {
    if (error instanceof Error && error.message.includes("Not authenticated")) {
      return sendError(res, 401, "AUTH_REQUIRED", error.message);
    }
    // A bad file input is the caller's payload, not a server fault: 400 with
    // the code, never the generic 500 below. Falling through would have made a
    // non-base64 `file_content` look like a server outage (#2325).
    if (error instanceof FileInputError) {
      logWarn("FileInputError:store", req, { code: error.code });
      return sendError(res, 400, error.code, error.message, {
        ...error.details,
        ...(error.hint ? { hint: error.hint } : {}),
      });
    }
    const errCode =
      error && typeof error === "object" ? (error as { code?: string }).code : undefined;
    const { StoreConditionError } = await import("./services/store_condition_keys.js");
    if (error instanceof StoreConditionError) {
      const status =
        error.code === "VALIDATION_ERROR"
          ? 400
          : error.code === "STORE_RECEIPT_UNCERTAIN" || error.code === "STORE_CONDITIONAL_FAILED"
            ? 503
            : 409;
      return res.status(status).json({ error: error.toErrorEnvelope() });
    }
    if (isGrantPinConflict(error)) {
      logWarn("AgentGrantPinConflict:store", req, { code: error.code });
      return sendError(res, 409, error.code, error.message, { field: error.field });
    }
    if (error instanceof InvalidEntityTypeError) {
      logWarn("InvalidEntityTypeError:store", req, { code: error.code });
      return sendError(res, 400, error.code, error.message, { hint: error.hint });
    }
    if (errCode === "ERR_FORBIDDEN_ENTITY_TYPE" || errCode === "ERR_PLURAL_ENTITY_TYPE") {
      const message = error instanceof Error ? error.message : String(error);
      logWarn("EntityTypeGuardError:store", req, { code: errCode, message });
      return sendError(res, 400, errCode, message);
    }
    if (errCode === "ERR_IDEMPOTENCY_MISMATCH") {
      const message = error instanceof Error ? error.message : "Idempotency key mismatch";
      const hint = (error as { hint?: string }).hint;
      logWarn("IdempotencyMismatch:store", req, { message });
      return res.status(400).json({
        error: {
          code: "ERR_IDEMPOTENCY_MISMATCH",
          message,
          hint: hint ?? "Use a new idempotency_key for a different payload.",
        },
      });
    }
    if (error && typeof error === "object" && errCode === "ERR_IDEMPOTENCY_COLLISION") {
      const message = error instanceof Error ? error.message : String(error);
      logWarn("IdempotencyCollision:store", req, { message });
      return sendError(res, 409, "ERR_IDEMPOTENCY_COLLISION", message);
    }
    if (error && typeof error === "object" && errCode === "ERR_STORE_WRITE_INCOMPLETE") {
      const message = error instanceof Error ? error.message : String(error);
      const hint = (error as { hint?: string }).hint;
      logWarn("StoreWriteIncomplete:store", req, { message });
      const incompleteDetails = (error as { details?: Record<string, unknown> }).details;
      return sendError(res, 409, "ERR_STORE_WRITE_INCOMPLETE", message, {
        ...(hint ? { hint } : {}),
        ...(incompleteDetails ?? {}),
      });
    }
    if (error && typeof error === "object" && errCode === "ERR_STORE_POLICY_DENIED") {
      const err = error as {
        message: string;
        denied: Array<{
          entity_index: number;
          entity_type?: string;
          reason_code: string;
          hint: string;
          policy_id?: string;
        }>;
      };
      // Log counts and reason codes only. The denied entities' field values are
      // exactly the data the policy refused to hold, so they must not reach the
      // log either (guardrails MUST NOT 11).
      logWarn("StorePolicyDenied:store", req, {
        denied_count: err.denied?.length ?? 0,
        reason_codes: [...new Set((err.denied ?? []).map((d) => d.reason_code))].sort(),
      });
      return res.status(400).json({
        error: {
          code: "ERR_STORE_POLICY_DENIED",
          message: err.message,
          denied: err.denied ?? [],
        },
      });
    }
    if (error instanceof StorePolicyUnavailableError) {
      // MUST sit beside its DENIED sibling, not fall through to the generic
      // 500 below. `/correct` gets 503 from the shared `handleApiError`, but
      // this handler catches first and never reaches it — so without this
      // branch REST `/store` answered 500 DB_QUERY_FAILED while MCP, /correct,
      // the docs, and the declared envelope all promised 503 retryable:true.
      //
      // The status is the entire contract here. 500 reads as "this request
      // broke the server" and a well-behaved agent responds by changing the
      // payload; 503 + retryable:true reads as "ask again unchanged". Getting
      // it wrong makes an agent narrow what it stores because the instance
      // could not read its own policy — the failure this split exists to
      // prevent, arriving through the surface it was built for.
      logError("StorePolicyUnavailable:store", req, error, {
        code: error.code,
        cause: error.cause_message,
      });
      // Nested under `error` to match the DENIED sibling directly above, so a
      // client reading `error.code` finds both policy outcomes in one place.
      // `toErrorEnvelope()` already carries code + message + retryable + hint.
      return res.status(503).json({ error: error.toErrorEnvelope() });
    }
    if (error && typeof error === "object" && errCode === "ERR_STORE_RESOLUTION_FAILED") {
      const err = error as {
        message: string;
        issues: Array<{
          observation_index: number;
          entity_type: string;
          code: string;
          message: string;
          details: Record<string, unknown>;
          hint?: string;
        }>;
      };
      logWarn("StoreResolutionError:store", req, {
        issue_count: err.issues?.length ?? 0,
      });
      return res.status(400).json({
        error: {
          code: "ERR_STORE_RESOLUTION_FAILED",
          message: err.message,
          issues: err.issues ?? [],
        },
      });
    }
    if (error && typeof error === "object" && errCode === "ERR_CONSTRAINT_VIOLATION") {
      const err = error as {
        message: string;
        issues: Array<{
          observation_index: number;
          entity_type: string;
          message: string;
        }>;
      };
      logWarn("ConstraintViolationError:store", req, {
        issue_count: err.issues?.length ?? 0,
      });
      return res.status(400).json({
        error: {
          code: "ERR_CONSTRAINT_VIOLATION",
          message: err.message,
          issues: err.issues ?? [],
        },
      });
    }
    if (error && typeof error === "object" && errCode === "ERR_FLAT_PACKED_ROWS") {
      const err = error as {
        message: string;
        detection: {
          prefix?: string;
          indices?: number[];
          suggestedEntities?: Array<Record<string, unknown>>;
          exampleKeys?: string[];
        };
      };
      logWarn("FlatPackedRowsError:store", req, {
        prefix: err.detection.prefix,
        row_count: err.detection.indices?.length ?? 0,
      });
      return res.status(400).json({
        error: {
          code: "ERR_FLAT_PACKED_ROWS",
          message: err.message,
          prefix: err.detection.prefix,
          row_count: err.detection.indices?.length ?? 0,
          example_keys: err.detection.exampleKeys ?? [],
          suggested_entities: err.detection.suggestedEntities ?? [],
        },
      });
    }
    if (error instanceof UnregisteredRelationshipTypeError) {
      return sendError(res, error.statusCode, error.code, error.message, {
        relationship_type: error.relationshipType,
        hint: error.hint,
      });
    }
    // A capability refusal is the caller's authorization, not a server fault:
    // 403 with the same envelope `handleApiError` gives every other route.
    // Falling through made a denied edge (or entity type) read as a retryable
    // 500 DB_QUERY_FAILED.
    if (error instanceof AgentCapabilityError) {
      logWarn("AgentCapabilityRejection:store", req, error.toErrorEnvelope());
      return res
        .status(403)
        .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
    }
    logError("APIError:store", req, error);
    const message = error instanceof Error ? error.message : "Failed to store payload";
    return sendError(res, 500, "DB_QUERY_FAILED", message);
  }
}

// POST /api/store - Unified store for structured, unstructured, or combined payloads
app.post("/store", writeRateLimit, handleStorePost);

// POST /github/webhook - Receive verified GitHub webhook events
import { verifyGithubSignature, mapEventToStore } from "./services/github_webhook.js";
import { runtimeEnv } from "./config_embedded.js";

app.post(
  "/github/webhook",
  express.raw({ type: "application/json", limit: "1mb" }),
  async (req: express.Request, res: express.Response) => {
    const secret = runtimeEnv().GITHUB_WEBHOOK_SECRET;
    if (!secret) {
      return res.status(503).json({
        error: { code: "WEBHOOK_NOT_CONFIGURED", message: "GITHUB_WEBHOOK_SECRET is not set." },
      });
    }

    const signatureHeader = req.headers["x-hub-signature-256"] as string | undefined;
    if (!signatureHeader) {
      return res.status(401).json({
        error: { code: "SIGNATURE_MISSING", message: "X-Hub-Signature-256 header is required." },
      });
    }

    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body as string);
    if (!verifyGithubSignature(rawBody, signatureHeader, secret)) {
      return res.status(401).json({
        error: { code: "SIGNATURE_INVALID", message: "Webhook signature verification failed." },
      });
    }

    const deliveryId = (req.headers["x-github-delivery"] as string) ?? `unknown-${Date.now()}`;
    const event = (req.headers["x-github-event"] as string) ?? "";

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody.toString("utf-8"));
    } catch {
      return res.status(400).json({
        error: { code: "INVALID_JSON", message: "Could not parse webhook body." },
      });
    }

    const storePayload = mapEventToStore(event, payload, deliveryId);
    if (!storePayload) {
      return res.status(200).json({ status: "ignored", event, action: (payload as any).action });
    }

    try {
      const userId = await getAuthenticatedUserId(req);
      const result = await runWithExternalActor(storePayload.external_actor, () =>
        storeStructuredForApi({
          userId,
          entities: storePayload.entities,
          sourcePriority: 100,
          observationSource: storePayload.observation_source,
          idempotencyKey: storePayload.idempotency_key,
          relationships: storePayload.relationships as StoreRelationshipRef[],
        })
      );
      return res.status(200).json({ status: "processed", delivery_id: deliveryId, result });
    } catch (error) {
      logError("APIError:github_webhook", req, error);
      const message = error instanceof Error ? error.message : "Webhook processing failed";
      return sendError(res, 500, "WEBHOOK_PROCESSING_FAILED", message);
    }
  }
);

// POST /sync/webhook — inbound cross-instance sync notifications (Phase 5).
// Verified with the shared secret stored on the matching `peer_config` row.
app.post(
  "/sync/webhook",
  express.raw({ type: "application/json", limit: "2mb" }),
  async (req, res) => {
    const rawReq = req as express.Request & { rawBody?: Buffer };
    const rawBody = rawReq.rawBody
      ? rawReq.rawBody.toString("utf8")
      : Buffer.isBuffer(req.body)
        ? req.body.toString("utf8")
        : String((req as express.Request).body ?? "");
    const signatureHeader =
      (req.headers["x-neotoma-sync-signature-256"] as string | undefined) ??
      (req.headers["X-Neotoma-Sync-Signature-256"] as string | undefined);
    const aauthContext = getAAuthContextFromRequest(req);
    try {
      const { applyInboundSyncWebhook } = await import("./services/sync/sync_webhook_inbound.js");
      const result = await applyInboundSyncWebhook({
        rawBody,
        signatureHeader,
        verifiedAauthThumbprint: aauthContext?.thumbprint,
      });
      return res.status(200).json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "SIGNATURE_INVALID" || msg === "PEER_UNKNOWN_OR_INACTIVE") {
        return sendError(res, 401, "SYNC_WEBHOOK_UNAUTHORIZED", msg);
      }
      if (msg === "INVALID_JSON" || msg.startsWith("VALIDATION_ERROR")) {
        return sendError(res, 400, "VALIDATION_ERROR", msg);
      }
      if (msg.startsWith("REMOTE_ENTITY_TYPE_REFUSED")) {
        const { SYNC_ENTITY_TYPE_REFUSED_ERROR_CODE } =
          await import("./services/sync/remote_snapshot_admission.js");
        return sendError(res, 403, SYNC_ENTITY_TYPE_REFUSED_ERROR_CODE, msg);
      }
      logError("APIError:sync_webhook", req, err);
      return sendError(res, 500, "SYNC_WEBHOOK_FAILED", msg);
    }
  }
);

// POST /sync/entities — authenticated peer listing for bilateral sync pulls.
app.post(
  "/sync/entities",
  express.raw({ type: "application/json", limit: "2mb" }),
  async (req, res) => {
    const rawReq = req as express.Request & { rawBody?: Buffer };
    const rawBody = rawReq.rawBody
      ? rawReq.rawBody.toString("utf8")
      : Buffer.isBuffer(req.body)
        ? req.body.toString("utf8")
        : String((req as express.Request).body ?? "");
    const signatureHeader =
      (req.headers["x-neotoma-sync-signature-256"] as string | undefined) ??
      (req.headers["X-Neotoma-Sync-Signature-256"] as string | undefined);
    const aauthContext = getAAuthContextFromRequest(req);
    try {
      const { applyInboundSyncEntitiesRequest } =
        await import("./services/sync/sync_webhook_inbound.js");
      const result = await applyInboundSyncEntitiesRequest({
        rawBody,
        signatureHeader,
        verifiedAauthThumbprint: aauthContext?.thumbprint,
      });
      return res.status(200).json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "SIGNATURE_INVALID" || msg === "PEER_UNKNOWN_OR_INACTIVE") {
        return sendError(res, 401, "SYNC_WEBHOOK_UNAUTHORIZED", msg);
      }
      if (msg === "INVALID_JSON" || msg.startsWith("VALIDATION_ERROR")) {
        return sendError(res, 400, "VALIDATION_ERROR", msg);
      }
      logError("APIError:sync_entities", req, err);
      return sendError(res, 500, "SYNC_ENTITIES_FAILED", msg);
    }
  }
);

// GET /peers — list configured Neotoma peers (authenticated user).
app.get("/peers", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req);
    const { listPeersForUser } = await import("./services/sync/peer_ops.js");
    const peers = await listPeersForUser(userId);
    return res.json({ peers });
  } catch (error) {
    logError("APIError:peers_list", req, error);
    const message = error instanceof Error ? error.message : "Failed to list peers";
    return sendError(res, 500, "DB_QUERY_FAILED", message);
  }
});

// POST /peers — add a peer configuration.
app.post("/peers", express.json(), async (req, res) => {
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
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return sendValidationError(res, parsed.error.issues);
  }
  try {
    const userId = await getAuthenticatedUserId(req);
    const { addPeerForUser } = await import("./services/sync/peer_ops.js");
    const out = await addPeerForUser({ userId, ...parsed.data });
    res.locals.revealSecretOnce = true;
    return res.status(201).json(out);
  } catch (error) {
    if (error instanceof AgentCapabilityError) {
      return handleApiError(req, res, error, "Failed to add peer");
    }
    logError("APIError:peers_add", req, error);
    const message = error instanceof Error ? error.message : "Failed to add peer";
    if (message.includes("Maximum peers")) {
      return sendError(res, 400, "PEER_LIMIT", message);
    }
    return sendError(res, 500, "PEER_ADD_FAILED", message);
  }
});

// POST /peers/resolve_sync_conflict — resolve a replication conflict. `prefer_remote`
// and `manual` write correction-tier values, so they run the same `correct` capability
// gate as `/correct`; `prefer_remote` applies the differing fields as one correction
// transaction and reports applied and withheld fields. Registered before
// `/peers/:peer_id` so `resolve_sync_conflict` is not captured as a peer_id.
app.post("/peers/resolve_sync_conflict", express.json(), async (req, res) => {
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
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return sendValidationError(res, parsed.error.issues);
  }
  try {
    const userId = await getAuthenticatedUserId(req);
    const { resolveSyncConflict } = await import("./services/sync/conflict_resolver.js");
    const result = await resolveSyncConflict({
      userId,
      entity_id: parsed.data.entity_id,
      strategy: parsed.data.strategy,
      sender_peer_url: parsed.data.sender_peer_url,
      guest_access_token: parsed.data.guest_access_token,
    });
    return res.json(result);
  } catch (error) {
    // A capability or protected-type refusal is the caller's authorization,
    // not a server fault: 403 with the envelope `/correct` returns.
    if (error instanceof AgentCapabilityError) {
      logWarn("AgentCapabilityRejection:peers_resolve", req, error.toErrorEnvelope());
      return res
        .status(403)
        .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
    }
    logError("APIError:peers_resolve", req, error);
    const message = error instanceof Error ? error.message : "resolve failed";
    return sendError(res, 500, "PEER_RESOLVE_FAILED", message);
  }
});

// GET /peers/:peer_id — peer status snapshot (secret redacted).
app.get("/peers/:peer_id", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req);
    const { getPeerStatusForUser } = await import("./services/sync/peer_ops.js");
    const payload = await getPeerStatusForUser({ userId, peer_id: req.params.peer_id });
    if (!payload) {
      return sendError(res, 404, "NOT_FOUND", "peer not found");
    }
    return res.json(payload);
  } catch (error) {
    logError("APIError:peers_status", req, error);
    const message = error instanceof Error ? error.message : "Failed to load peer";
    return sendError(res, 500, "DB_QUERY_FAILED", message);
  }
});

// DELETE /peers/:peer_id — deactivate peer.
app.delete("/peers/:peer_id", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req);
    // Agent grants: removing a peer corrects its peer_config.
    assertCurrentAgentMay("correct", ["peer_config"]);
    const { removePeerForUser } = await import("./services/sync/peer_ops.js");
    await removePeerForUser({ userId, peer_id: req.params.peer_id });
    return res.json({ success: true });
  } catch (error) {
    if (error instanceof AgentCapabilityError) {
      return handleApiError(req, res, error, "Failed to remove peer");
    }
    logError("APIError:peers_remove", req, error);
    const message = error instanceof Error ? error.message : "Failed to remove peer";
    if (message.includes("not found")) {
      return sendError(res, 404, "NOT_FOUND", message);
    }
    return sendError(res, 500, "PEER_REMOVE_FAILED", message);
  }
});

// POST /peers/:peer_id/sync — bounded outbound sync webhooks (see full_sync.ts).
app.post("/peers/:peer_id/sync", express.json(), async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req);
    const bodySchema = z.object({ limit: z.number().int().positive().max(500).optional() });
    const bodyParsed = bodySchema.safeParse(req.body ?? {});
    const limit = bodyParsed.success ? bodyParsed.data.limit : undefined;
    // Agent grants: a sync run sends local data to the peer and advances the
    // peer_config watermark; pulled rows are still checked per type by store.
    assertCurrentAgentMay("correct", ["peer_config"]);
    const { syncPeerFull } = await import("./services/sync/full_sync.js");
    const result = await syncPeerFull({ userId, peer_id: req.params.peer_id, limit });
    return res.json(result);
  } catch (error) {
    if (error instanceof AgentCapabilityError) {
      return handleApiError(req, res, error, "sync_peer failed");
    }
    logError("APIError:peers_sync", req, error);
    const message = error instanceof Error ? error.message : "sync_peer failed";
    return sendError(res, 500, "PEER_SYNC_FAILED", message);
  }
});

// γ-write: sandbox-only route that EXPLICITLY requires a verified AAuth
// signature before delegating to the same handleStorePost handler. Unlike the
// global /store endpoint (which accepts bearer auth, sandbox public-user
// fallback, OR AAuth-derived attribution), this route makes AAuth admission
// the gate: unsigned requests get 401 here. The route is only registered when
// isSandboxMode() is true, so it does not exist in production. Demo value:
// shows identity-bound provenance — a write performed by an AAuth-signed
// agent lands under the per-thumbprint user from α and is round-trippable via
// /entities/query, /entities/:id, and /stats scoped to that same identity.
if (isSandboxMode()) {
  const aauthRequired: express.RequestHandler = (req, res, next) => {
    const aauthCtx = (
      req as express.Request & { aauth?: { verified?: boolean; thumbprint?: string } }
    ).aauth;
    if (aauthCtx?.verified === true && typeof aauthCtx.thumbprint === "string") {
      return next();
    }
    return sendError(
      res,
      401,
      "AAUTH_REQUIRED",
      "POST /sandbox/aauth-only/store requires a verified AAuth signature (RFC 9421 + aa-agent+jwt)."
    );
  };
  app.post("/sandbox/aauth-only/store", writeRateLimit, aauthRequired, handleStorePost);
  logger.info("[Sandbox] AAuth-required write route enabled at POST /sandbox/aauth-only/store");
}

// POST /api/observations/query - Query observations
app.post("/observations/query", async (req, res) => {
  const parsed = ObservationsQueryRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:observations_query", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    // Get authenticated user_id (REQUIRED)
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);

    const {
      observation_id,
      entity_id,
      entity_type,
      source_id,
      limit,
      offset,
      updated_since,
      created_since,
    } = parsed.data;

    // Build query - ALWAYS filter by authenticated user_id
    let query = db.from("observations").select("*", { count: "exact" }).eq("user_id", userId); // SECURITY: Always filter by authenticated user

    if (observation_id) {
      query = query.eq("id", observation_id);
    }

    if (entity_id) {
      query = query.eq("entity_id", entity_id);
    }

    if (entity_type) {
      query = query.eq("entity_type", entity_type);
    }

    if (source_id) {
      query = query.eq("source_id", source_id);
    }

    // Opt-in agent-grant retrieve scope: requested types and a named entity
    // must be covered; otherwise the grant's types become the filter before
    // the query runs, so `total` matches the rows.
    if (entity_type) enforceRetrieveForEntityTypes([entity_type]);
    if (entity_id) await enforceRetrieveForEntityIds([entity_id], userId);
    const retrieveScope = currentRetrieveScope({ narrows: !entity_type && !entity_id });
    const narrowedByCapability = retrieveScope?.kind === "types" && !entity_type && !entity_id;
    if (retrieveScope?.kind === "types") {
      query = query.in("entity_type", retrieveScope.types);
    }

    if (updated_since) {
      // Observations are immutable; treat updated_since as a synonym for
      // observed_at >= updated_since so clients have a single "since" knob.
      query = query.gte("observed_at", updated_since);
    }

    if (created_since) {
      query = query.gte("observed_at", created_since);
    }

    query = query.order("observed_at", { ascending: false }).range(offset, offset + limit - 1);

    const { data, error, count } = await query;

    if (error) throw error;

    return res.json({
      observations: data || [],
      total: count || 0,
      limit,
      offset,
      ...(narrowedByCapability ? { narrowed_by_capability: true } : {}),
    });
  } catch (error) {
    if (isReadUnavailable(error)) return sendReadUnavailable(res);
    if (error instanceof Error && error.message.includes("Not authenticated")) {
      return sendError(res, 401, "AUTH_REQUIRED", error.message);
    }
    if (error instanceof AgentCapabilityError) {
      return handleApiError(req, res, error, "Failed to query observations");
    }
    logError("APIError:observations_query", req, error);
    const message = error instanceof Error ? error.message : "Failed to query observations";
    return sendError(res, 500, "DB_QUERY_FAILED", message);
  }
});

// NOTE: `GET /entities/duplicates` is registered earlier in this file,
// immediately before `GET /entities/:id`. A static path must be registered
// before any param route that would also match it (issue #2208).

// POST /api/entities/merge - Merge duplicate entities
// REQUIRES AUTHENTICATION - validates user_id matches authenticated user and entities belong to user
app.post("/entities/merge", async (req, res) => {
  const parsed = MergeEntitiesRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:entities_merge", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const authenticatedUserId = await getAuthenticatedUserId(req, parsed.data.user_id);

    const { from_entity_id, to_entity_id, merge_reason, user_id: providedUserId } = parsed.data;
    const user_id = providedUserId || authenticatedUserId;

    if (providedUserId && providedUserId !== authenticatedUserId) {
      return sendError(res, 403, "FORBIDDEN", "user_id does not match authenticated user.");
    }

    // Agent grants: `merge` on both entities' stored types, before any write.
    await assertCurrentAgentMayOnEntities("merge", user_id, [from_entity_id, to_entity_id]);

    const { mergeEntities } = await import("./services/entity_merge.js");
    const result = await mergeEntities({
      fromEntityId: from_entity_id,
      toEntityId: to_entity_id,
      userId: user_id,
      mergeReason: merge_reason,
      mergedBy: "http_api",
    });

    return res.json(result);
  } catch (error) {
    if (error instanceof AgentCapabilityError) {
      return handleApiError(req, res, error, "Failed to merge entities");
    }
    const { EntityNotFoundError, EntityAlreadyMergedError } =
      await import("./services/entity_merge.js");
    if (error instanceof EntityNotFoundError) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", error.message);
    }
    if (error instanceof EntityAlreadyMergedError) {
      return sendError(res, 400, "VALIDATION_INVALID_FORMAT", error.message);
    }
    logError("APIError:entities_merge", req, error);
    const message = error instanceof Error ? error.message : "Failed to merge entities";
    return sendError(res, 500, "DB_QUERY_FAILED", message);
  }
});

// POST /api/entities/split - R5 inverse of /entities/merge.
// REQUIRES AUTHENTICATION - all ids scoped to authenticated user.
app.post("/entities/split", async (req, res) => {
  const parsed = SplitEntityRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:entities_split", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const authenticatedUserId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const providedUserId = parsed.data.user_id;
    if (providedUserId && providedUserId !== authenticatedUserId) {
      return sendError(res, 403, "FORBIDDEN", "user_id does not match authenticated user.");
    }
    const userId = providedUserId || authenticatedUserId;

    // Agent grants: `split` on the source's stored type, the new entity's
    // type and, when the split targets an existing entity, its stored type.
    await assertCurrentAgentMayOnEntities(
      "split",
      userId,
      [parsed.data.source_entity_id, parsed.data.new_entity.target_entity_id ?? ""],
      [parsed.data.new_entity.entity_type]
    );

    const { splitEntity } = await import("./services/entity_split.js");
    const result = await splitEntity({
      sourceEntityId: parsed.data.source_entity_id,
      userId,
      predicate: parsed.data.predicate,
      newEntity: {
        entity_type: parsed.data.new_entity.entity_type,
        canonical_name: parsed.data.new_entity.canonical_name,
        target_entity_id: parsed.data.new_entity.target_entity_id,
      },
      idempotencyKey: parsed.data.idempotency_key,
      reason: parsed.data.reason,
      splitBy: "http_api",
    });

    return res.json(result);
  } catch (error) {
    if (error instanceof AgentCapabilityError) {
      return handleApiError(req, res, error, "Failed to split entity");
    }
    const {
      EntityNotFoundError,
      EntityAlreadyMergedError,
      SplitPredicateMatchedNothingError,
      SplitPredicateMatchedAllError,
      IdempotencyMismatchError,
    } = await import("./services/entity_split.js");
    if (error instanceof EntityNotFoundError) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", error.message);
    }
    if (error instanceof EntityAlreadyMergedError) {
      return sendError(res, 400, "VALIDATION_INVALID_FORMAT", error.message);
    }
    if (error instanceof SplitPredicateMatchedNothingError) {
      return sendError(res, 400, "VALIDATION_INVALID_FORMAT", error.message);
    }
    if (error instanceof SplitPredicateMatchedAllError) {
      return sendError(res, 400, "VALIDATION_INVALID_FORMAT", error.message);
    }
    if (error instanceof IdempotencyMismatchError) {
      return sendError(res, 400, "ERR_IDEMPOTENCY_MISMATCH", error.message);
    }
    if (error instanceof EntityOwnerConflictError) {
      logWarn("EntityOwnerConflictRejection", req, error.toErrorEnvelope());
      return res
        .status(error.statusCode)
        .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
    }
    logError("APIError:entities_split", req, error);
    const message = error instanceof Error ? error.message : "Failed to split entity";
    return sendError(res, 500, "DB_QUERY_FAILED", message);
  }
});

// MCP Actions for Observation Architecture (FU-061)

// Get entity snapshot with provenance
app.post("/get_entity_snapshot", async (req, res) => {
  const parsed = EntitySnapshotRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:get_entity_snapshot", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  const { entity_id, at, at_ingested, include_cleared_fields } = parsed.data;

  let userId: string;
  try {
    userId = await getAuthenticatedUserId(req);
  } catch (err) {
    if (isReadUnavailable(err)) return sendReadUnavailable(res);
    return sendError(res, 401, "UNAUTHORIZED", (err as Error).message);
  }

  try {
    await enforceRetrieveForEntityIds([entity_id], userId);
  } catch (err) {
    return handleApiError(req, res, err, "Failed to read entity");
  }

  // When at/at_ingested cutoffs are requested, use the shared observation-replay
  // helper so the offline path honours them with the same semantics as the MCP
  // path in server.ts. Without cutoffs, fall through to the fast materialized
  // entity_snapshots table read.
  if (at || at_ingested || include_cleared_fields) {
    try {
      const result = await computeEntitySnapshotAtTime(entity_id, userId, at, at_ingested, {
        includeClearedFields: include_cleared_fields,
      });
      if (include_cleared_fields && !at && !at_ingested) {
        const { isEntityDeleted } = await import("./services/deletion.js");
        if (result && (await isEntityDeleted(result.entity_id, userId)))
          return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
      }
      if (result === null) {
        return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
      }
      logDebug("Success:get_entity_snapshot:at_time", req, { entity_id, at, at_ingested });
      return res.json(await withSnapshotDataOrigins(result, userId));
    } catch (err) {
      logError("Error:get_entity_snapshot:at_time", req, err);
      return sendError(res, 500, "DB_QUERY_FAILED", (err as Error).message);
    }
  }

  // Materialization is derived state. Validate owned current authority before
  // serving its row, including restrictive corruption acquisition failures.
  // The check reads the entity's lifecycle authority rows, not its whole
  // observation history (#2792).
  try {
    const { isOwnedEntityHiddenAfterCutover } = await import("./services/current_state_reads.js");
    const { hasRecordedEntityLifecycleCutover } =
      await import("./services/entity_lifecycle_storage.js");
    const { getDb } = await import("./repositories/db/connection.js");
    if (
      (await hasRecordedEntityLifecycleCutover(await getDb())) &&
      (await isOwnedEntityHiddenAfterCutover(entity_id, userId))
    )
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
  } catch (err) {
    logError("Error:get_entity_snapshot:authority", req, err);
    return sendError(res, 500, "DB_QUERY_FAILED", "Entity lifecycle authority acquisition failed");
  }

  // No cutoffs: return the existing owned materialized factual snapshot.
  const { data, error } = await db
    .from("entity_snapshots")
    .select("*")
    .eq("entity_id", entity_id)
    .eq("user_id", userId)
    .single();

  if (error) {
    if (isReadUnavailable(error)) return sendReadUnavailable(res);
    if (error.code === "PGRST116") {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "Entity not found");
    }
    logError("DbError:get_entity_snapshot", req, error);
    return sendError(res, 500, "DB_QUERY_FAILED", error.message);
  }

  logDebug("Success:get_entity_snapshot", req, { entity_id });
  return res.json(await withSnapshotDataOrigins(data, userId));
});

/**
 * #2242: attach `data_origins` (observation_id → caller-claimed origin) for the
 * observations a snapshot's field provenance cites. The key is omitted when no
 * cited observation carries an origin, so pre-#2242 responses are unchanged.
 * Mirrors MCP `retrieve_entity_snapshot`.
 */
async function withSnapshotDataOrigins<T extends { provenance?: unknown } | null>(
  snapshot: T,
  userId: string
): Promise<T> {
  if (!snapshot || typeof snapshot !== "object") return snapshot;
  const { collectSnapshotDataOrigins } = await import("./services/provenance_data_origin.js");
  const dataOrigins = await collectSnapshotDataOrigins(snapshot.provenance, userId);
  if (Object.keys(dataOrigins).length === 0) return snapshot;
  return { ...snapshot, data_origins: dataOrigins };
}

// List observations for entity
app.post("/list_observations", async (req, res) => {
  const parsed = ListObservationsRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:list_observations", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  const { entity_id, limit = 100, offset = 0, updated_since, created_since } = parsed.data;

  let userId: string;
  try {
    userId = await getAuthenticatedUserId(req);
  } catch (err) {
    if (isReadUnavailable(err)) return sendReadUnavailable(res);
    return sendError(res, 401, "UNAUTHORIZED", (err as Error).message);
  }

  try {
    await enforceRetrieveForEntityIds([entity_id], userId);
  } catch (err) {
    return handleApiError(req, res, err, "Failed to read entity");
  }

  let query = db.from("observations").select("*").eq("entity_id", entity_id).eq("user_id", userId);

  if (updated_since) {
    query = query.gte("observed_at", updated_since);
  }
  if (created_since) {
    query = query.gte("observed_at", created_since);
  }

  const { data, error } = await query
    .order("observed_at", { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    if (isReadUnavailable(error)) return sendReadUnavailable(res);
    logError("DbError:list_observations", req, error);
    return sendError(res, 500, "DB_QUERY_FAILED", error.message);
  }

  logDebug("Success:list_observations", req, {
    entity_id,
    count: data?.length || 0,
  });
  return res.json({ observations: data || [] });
});

// Get field provenance (trace field to source documents)
app.post("/get_field_provenance", async (req, res) => {
  const parsed = FieldProvenanceRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:get_field_provenance", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  const { entity_id, field } = parsed.data;

  let userId: string;
  try {
    userId = await getAuthenticatedUserId(req);
  } catch (err) {
    return sendError(res, 401, "UNAUTHORIZED", (err as Error).message);
  }

  try {
    await enforceRetrieveForEntityIds([entity_id], userId);
  } catch (err) {
    return handleApiError(req, res, err, "Failed to read entity");
  }

  try {
    return res.json(await getFieldProvenance(entity_id, field, userId));
  } catch (error) {
    if (error instanceof FieldProvenanceError) {
      return res.status(error.statusCode).json(error.toErrorEnvelope());
    }
    return sendError(res, 500, "DB_QUERY_FAILED", "Failed to query field provenance");
  }
});

// Create relationship
app.post("/create_relationship", async (req, res) => {
  const parsed = CreateRelationshipRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:create_relationship", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  const { relationship_type, source_entity_id, target_entity_id, source_id, metadata, user_id } =
    parsed.data;

  const { relationshipsService } = await import("./services/relationships.js");

  try {
    const userId = await getAuthenticatedUserId(req, user_id);
    const relationship = await relationshipsService.createRelationship({
      relationship_type,
      source_entity_id,
      target_entity_id,
      source_id: source_id || null,
      metadata: metadata || {},
      user_id: userId,
    });

    logDebug("Success:create_relationship", req, {
      relationship_key: relationship.relationship_key,
    });
    return res.json(relationship);
  } catch (error) {
    if (error instanceof UnregisteredRelationshipTypeError) {
      return sendError(res, error.statusCode, error.code, error.message, {
        relationship_type: error.relationshipType,
        hint: error.hint,
      });
    }
    if (error instanceof OwnedEntityNotFoundError) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", error.message, {
        entity_id: error.entityId,
        hint:
          "Both endpoints must be entities you own. Store the entity first, or in the " +
          "same store call referenced by index, then link it.",
      });
    }
    // Relationship-type + endpoint-type capability refusal, raised inside
    // relationshipsService.createRelationship (the shared edge-write gate).
    if (error instanceof AgentCapabilityError) {
      logWarn("AgentCapabilityRejection:create_relationship", req, error.toErrorEnvelope());
      return res
        .status(403)
        .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
    }
    logError("RelationshipCreationError:create_relationship", req, error);
    return sendError(
      res,
      500,
      "DB_QUERY_FAILED",
      error instanceof Error ? error.message : "Failed to create relationship"
    );
  }
});

// Create relationships in batch
app.post("/create_relationships", async (req, res) => {
  const parsed = CreateRelationshipsRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:create_relationships", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  const { relationships, source_id, user_id } = parsed.data;
  const { relationshipsService } = await import("./services/relationships.js");

  try {
    const userId = await getAuthenticatedUserId(req, user_id);
    const created = [];
    const errors = [];
    for (const [index, relationship] of relationships.entries()) {
      try {
        const snapshot = await relationshipsService.createRelationship({
          relationship_type: relationship.relationship_type,
          source_entity_id: relationship.source_entity_id,
          target_entity_id: relationship.target_entity_id,
          source_id: relationship.source_id || source_id || null,
          metadata: relationship.metadata || {},
          user_id: userId,
        });
        created.push({
          index,
          ...snapshot,
        });
      } catch (error) {
        const item: Record<string, unknown> = {
          index,
          relationship,
          error: error instanceof Error ? error.message : String(error),
        };
        // Batch semantics stay HTTP 200 so successful siblings are retained,
        // but a capability denial must keep the same machine-actionable repair
        // contract as the single-item endpoint. Agents rely on code/op/hint;
        // reducing this to error.message turns a recoverable refusal opaque.
        if (error instanceof AgentCapabilityError) {
          Object.assign(item, error.toErrorEnvelope());
        }
        errors.push(item);
      }
    }

    logDebug("Success:create_relationships", req, {
      requested: relationships.length,
      created: created.length,
      errors: errors.length,
    });
    return res.json({
      success: errors.length === 0,
      requested: relationships.length,
      created_count: created.length,
      error_count: errors.length,
      relationships: created,
      errors,
    });
  } catch (error) {
    logError("RelationshipCreationError:create_relationships", req, error);
    return sendError(
      res,
      500,
      "DB_QUERY_FAILED",
      error instanceof Error ? error.message : "Failed to create relationships"
    );
  }
});

// List relationships
app.post("/list_relationships", async (req, res) => {
  const parsed = ListRelationshipsRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:list_relationships", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  const {
    entity_id,
    source_entity_id,
    target_entity_id,
    direction = "both",
    relationship_type,
    limit = 100,
    offset = 0,
    include_deleted = false,
    at,
    at_ingested,
  } = parsed.data;

  try {
    // Tenant isolation: resolve authenticated user and scope all queries to
    // their records. See docs/security/advisories/2026-05-21-relationship-
    // endpoint-tenant-isolation.md for context.
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);

    // Opt-in agent-grant retrieve scope: only edges with both endpoints of an
    // allowed type, applied before the count and the page.
    const retrieveScope = narrowingScopeForList();
    const narrowedByCapability = retrieveScope ? { narrowed_by_capability: true } : {};

    // Record-wide as-of read (#2700): same `at` / `at_ingested` write-clock
    // cutoffs as the single-entity snapshot. Replays relationship observations
    // instead of reading the materialized (current) snapshot rows.
    if (hasAsOfCutoff({ at, at_ingested })) {
      const replayed = await listRelationshipsAsOf(
        {
          userId,
          entityId: entity_id,
          sourceEntityId: source_entity_id,
          targetEntityId: target_entity_id,
          direction: direction as any,
          relationshipType: relationship_type,
          includeDeleted: include_deleted,
        },
        { at, at_ingested }
      );
      // The replay is held in memory, so it is narrowed before `total` and the page.
      const all = await filterRelationshipRowsToScope(replayed, retrieveScope, userId);
      const page = all.slice(offset, offset + limit);
      return res.json({
        relationships: page,
        total: all.length,
        total_count: all.length,
        limit,
        offset,
        as_of: asOfEcho({ at, at_ingested }),
        ...narrowedByCapability,
      });
    }

    // Flexible query supporting source_entity_id / target_entity_id in addition
    // to the legacy entity_id + direction pattern.
    //
    // Both the default and audit paths now paginate at the DB, keeping memory
    // O(limit) (issues #277 + #367/#369 + #1570):
    //   - include_deleted=false (default): soft-deleted edges are excluded via
    //     the materialized `is_live` column (#1570), so the live-edge filter is
    //     a DB predicate (`is_live = 1`). The DB applies the filter, exact
    //     count, and `.range()` pagination together — no load-then-filter in
    //     process. `is_live` is kept in sync with the highest-priority deletion
    //     observation by computeRelationshipSnapshot / softDeleteRelationship.
    //   - include_deleted=true (audit/history): no liveness filter; all rows
    //     (deleted included) are counted and paginated at the DB.
    let query = db
      .from("relationship_snapshots")
      .select("*", { count: "exact" })
      .eq("user_id", userId);

    if (!include_deleted) {
      query = query.eq("is_live", 1);
    }

    if (source_entity_id && target_entity_id) {
      query = query
        .eq("source_entity_id", source_entity_id)
        .eq("target_entity_id", target_entity_id);
    } else if (source_entity_id) {
      query = query.eq("source_entity_id", source_entity_id);
    } else if (target_entity_id) {
      query = query.eq("target_entity_id", target_entity_id);
    } else if (entity_id) {
      const normalizedDirection =
        direction === "incoming" || direction === "inbound"
          ? "incoming"
          : direction === "outgoing" || direction === "outbound"
            ? "outgoing"
            : "both";
      if (normalizedDirection === "outgoing") {
        query = query.eq("source_entity_id", entity_id);
      } else if (normalizedDirection === "incoming") {
        query = query.eq("target_entity_id", entity_id);
      } else {
        query = query.or(`source_entity_id.eq.${entity_id},target_entity_id.eq.${entity_id}`);
      }
    }

    if (relationship_type) {
      query = query.eq("relationship_type", relationship_type);
    }

    // Deterministic ordering: `last_observation_at` is mutable and produces ties
    // for rows upserted within the same millisecond (common in batch ingestion).
    // `relationship_key` is the table's primary key — a stable, unique, monotonic
    // tiebreaker that fully determines order. Without it, tied rows can move
    // between pages across successive calls, breaking pagination stability and
    // violating the determinism invariant (docs/architecture/determinism.md §
    // "Sorting MUST use deterministic tiebreakers"). See issue #368.
    query = query
      .order("last_observation_at", { ascending: false })
      .order("relationship_key", { ascending: true });

    query = narrowQueryToScope(
      query,
      retrieveScope,
      ["source_entity_id", "target_entity_id"],
      userId
    );

    // Both paths paginate at the DB now that liveness is a column (#1570): the
    // `is_live` predicate above already excludes soft-deleted edges on the
    // default path, so the exact count and the page slice both reflect the
    // correct (live, or all-when-include_deleted) set without loading the full
    // match into memory.
    query = query.range(offset, offset + limit - 1);

    const { data, error, count } = await query;
    if (error) {
      throw Object.assign(new Error(error.message), { cause: error });
    }

    // `count` is the exact total of rows matching the (filtered) query — live
    // edges only on the default path (#277/#1570), all rows on the audit path
    // (#367/#369).
    const paginated = data || [];
    const total = count ?? paginated.length;

    logDebug("Success:list_relationships", req, {
      entity_id,
      source_entity_id,
      target_entity_id,
      relationship_type,
      include_deleted,
      count: paginated.length,
      total,
    });
    // `total_count` is the canonical field name (matches
    // /retrieve_graph_neighborhood). `total` is retained as a deprecated alias
    // for back-compat with pre-existing clients. See issue #369.
    return res.json({
      relationships: paginated,
      total,
      total_count: total,
      limit,
      offset,
      ...narrowedByCapability,
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to query relationships",
      "DB_QUERY_FAILED",
      "RelationshipQueryError:list_relationships"
    );
  }
});

app.get("/get_file_url", async (req, res) => {
  const schema = z.object({
    file_path: z.string(),
    expires_in: z.coerce.number().optional(),
  });
  const parsed = schema.safeParse(req.query);
  if (!parsed.success) {
    logWarn("ValidationError:get_file_url", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }
  const { file_path, expires_in } = parsed.data;

  // Only sign a path that belongs to one of the caller's own sources. A path
  // owned by another user gets the same response as one that does not exist.
  // What gets signed is the matched row's stored location in the sources
  // bucket, never the caller's string.
  let ownedStorageKey: string;
  try {
    const userId = await getAuthenticatedUserId(req, undefined);
    const { getOwnedSourceByStoragePath } = await import("./services/scoped_reads.js");
    const owned = await getOwnedSourceByStoragePath(file_path, userId);
    if (!owned) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", "File not found");
    }
    ownedStorageKey = owned.storage_url;
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to create signed URL",
      "DB_QUERY_FAILED",
      "APIError:get_file_url"
    );
  }

  const bucket = SOURCES_STORAGE_BUCKET;
  const path = ownedStorageKey;

  const { data, error } = await db.storage.from(bucket).createSignedUrl(path, expires_in || 3600);
  if (error || !data?.signedUrl) {
    logError("StorageError:get_file_url", req, error, { bucket, path });
    return sendError(res, 500, "DB_QUERY_FAILED", error?.message ?? "Failed to create signed URL");
  }

  logDebug("Success:get_file_url", req, { path: file_path });
  return res.json({ url: data.signedUrl });
});

// ========== New HTTP REST endpoints for Phase 0 E2E test coverage ==========

// POST /retrieve_entity_by_identifier - Search for entity by identifier
app.post("/retrieve_entity_by_identifier", async (req, res) => {
  const parsed = RetrieveEntityByIdentifierSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:retrieve_entity_by_identifier", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const { identifier, entity_type, by, limit, include_observations, observations_limit } =
      parsed.data;
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const result = await retrieveEntityByIdentifierWithFallback({
      identifier,
      entityType: entity_type,
      userId,
      limit: limit ?? 100,
      by,
      includeObservations: include_observations,
      observationsLimit: observations_limit,
    });

    logDebug("Success:retrieve_entity_by_identifier", req, {
      identifier,
      count: result.entities.length,
    });
    return res.json(result);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to retrieve entity by identifier",
      "DB_QUERY_FAILED",
      "APIError:retrieve_entity_by_identifier"
    );
  }
});

// POST /retrieve_related_entities - Get entities connected via relationships
app.post("/retrieve_related_entities", async (req, res) => {
  const parsed = RetrieveRelatedEntitiesSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:retrieve_related_entities", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const {
      entity_id,
      relationship_types,
      direction = "both",
      max_hops = 1,
      include_entities = true,
      at,
      at_ingested,
    } = parsed.data;
    const userId = await getAuthenticatedUserId(req, undefined);
    await enforceRetrieveForEntityIds([entity_id], userId);

    // Record-wide as-of read (#2700): edges, endpoint existence and entity
    // snapshots are all answered as recorded by the cutoff.
    if (hasAsOfCutoff({ at, at_ingested })) {
      enforceFullRetrieveScope("retrieve_related_entities with an as-of cutoff");
      const result = await retrieveRelatedEntitiesAsOf(
        {
          entityId: entity_id,
          userId,
          relationshipTypes: relationship_types,
          direction,
          maxHops: max_hops,
          includeEntities: include_entities,
        },
        { at, at_ingested }
      );
      return res.json({
        relationships: result.relationships,
        entities: result.entities,
        as_of: asOfEcho({ at, at_ingested }),
      });
    }

    // Breadth-first traversal up to max_hops. Mirrors the MCP handler
    // (server.ts retrieveRelatedEntities): a visited set provides cycle
    // protection and de-duplicates entities discovered via multiple paths.
    // max_hops defaults to 1, so single-hop callers see identical results.
    const relationships: any[] = [];
    const visited = new Set<string>([entity_id]);
    const relatedIds = new Set<string>();
    let currentLevel = [entity_id];

    for (let hop = 0; hop < max_hops; hop++) {
      const nextLevel: string[] = [];

      for (const currentId of currentLevel) {
        // Get outbound relationships
        if (direction === "outbound" || direction === "both") {
          let query = db
            .from("relationship_snapshots")
            .select("*")
            .eq("source_entity_id", currentId)
            .eq("user_id", userId)
            .order("relationship_key", { ascending: true });

          if (relationship_types && relationship_types.length > 0) {
            query = query.in("relationship_type", relationship_types);
          }

          const { data, error } = await query;
          if (isReadUnavailable(error)) throw error;
          if (!error && data) {
            relationships.push(...data);
            for (const rel of data) {
              if (!visited.has(rel.target_entity_id)) {
                visited.add(rel.target_entity_id);
                relatedIds.add(rel.target_entity_id);
                nextLevel.push(rel.target_entity_id);
              }
            }
          }
        }

        // Get inbound relationships
        if (direction === "inbound" || direction === "both") {
          let query = db
            .from("relationship_snapshots")
            .select("*")
            .eq("target_entity_id", currentId)
            .eq("user_id", userId)
            .order("relationship_key", { ascending: true });

          if (relationship_types && relationship_types.length > 0) {
            query = query.in("relationship_type", relationship_types);
          }

          const { data, error } = await query;
          if (isReadUnavailable(error)) throw error;
          if (!error && data) {
            relationships.push(...data);
            for (const rel of data) {
              if (!visited.has(rel.source_entity_id)) {
                visited.add(rel.source_entity_id);
                relatedIds.add(rel.source_entity_id);
                nextLevel.push(rel.source_entity_id);
              }
            }
          }
        }
      }

      if (nextLevel.length === 0) break;
      currentLevel = nextLevel;
    }

    // Agent-grant retrieve scope: drop edges to types the grant may not read,
    // and anything reached only through them.
    const narrowed = await narrowTraversalToScope(entity_id, relationships, userId);
    if (narrowed) {
      relationships.splice(0, relationships.length, ...narrowed.edges);
      relatedIds.clear();
      for (const id of narrowed.entityIds) relatedIds.add(id);
    }

    // Get entities if requested
    let entities: any[] = [];
    if (include_entities && relatedIds.size > 0) {
      const { data, error } = await db
        .from("entities")
        .select("*")
        .eq("user_id", userId)
        .order("canonical_name", { ascending: true })
        .order("id", { ascending: true })
        .in("id", Array.from(relatedIds));

      if (isReadUnavailable(error)) throw error;
      if (!error && data) {
        entities = data;
      }
    }

    logDebug("Success:retrieve_related_entities", req, {
      entity_id,
      count: relationships.length,
      max_hops,
    });
    return res.json({
      relationships,
      entities,
      ...(narrowed ? { narrowed_by_capability: true } : {}),
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to retrieve related entities",
      "DB_QUERY_FAILED",
      "APIError:retrieve_related_entities"
    );
  }
});

// POST /retrieve_graph_neighborhood - Get complete graph neighborhood
app.post("/retrieve_graph_neighborhood", async (req, res) => {
  const parsed = RetrieveGraphNeighborhoodSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:retrieve_graph_neighborhood", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const {
      node_id,
      node_type = "entity",
      include_relationships = true,
      include_sources = true,
      include_events: _include_events = true,
      include_observations = false,
      limit = 100,
      offset = 0,
    } = parsed.data;

    // Tenant isolation: scope all queries to the authenticated user.
    // See docs/security/advisories/2026-05-21-relationship-endpoint-
    // tenant-isolation.md for context.
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);

    const result: any = { node_id, node_type };

    // Agent-grant retrieve scope: the root entity must be readable; a source
    // node returns observations of any type, so it needs a "*" grant.
    if (node_type === "entity") await enforceRetrieveForEntityIds([node_id], userId);
    else enforceFullRetrieveScope("retrieve_graph_neighborhood for a source node");
    // Consult the scope (which logs `would_narrow` in audit mode) only when the
    // edge branch will run, so a read that returns no edges logs nothing.
    const narrowEdges =
      node_type === "entity" && include_relationships && retrieveScopeIsTypeLimited();

    if (node_type === "entity") {
      // Get entity
      const { data: entity, error: entityError } = await db
        .from("entities")
        .select("*")
        .eq("id", node_id)
        .eq("user_id", userId)
        .single();

      if (!entityError && entity) {
        result.entity = entity;
      }

      // Get relationships if requested
      if (include_relationships && narrowEdges) {
        // Narrow to edges whose endpoints the grant may read BEFORE counting
        // and paging, so total_count agrees with the rows.
        const { data: allEdges, error: allError } = await db
          .from("relationship_snapshots")
          .select("*")
          .or(`source_entity_id.eq.${node_id},target_entity_id.eq.${node_id}`)
          .eq("user_id", userId)
          .order("last_observation_at", { ascending: false })
          .order("relationship_key", { ascending: true });
        if (allError) throw allError;
        const kept = (await filterEdgesToScope((allEdges || []) as any[], userId)) ?? [];
        result.total_count = kept.length;
        result.has_more = offset + limit < kept.length;
        const page = kept.slice(offset, offset + limit);
        result.relationships = page;
        result.narrowed_by_capability = true;
        const relatedEntityIds = Array.from(
          new Set(
            page
              .flatMap((r: any) => [r.source_entity_id, r.target_entity_id])
              .filter((id: string) => typeof id === "string" && id.length > 0 && id !== node_id)
          )
        );
        if (relatedEntityIds.length > 0) {
          const { data: relatedEntities, error: relatedEntitiesError } = await db
            .from("entities")
            .select("*")
            .in("id", relatedEntityIds)
            .eq("user_id", userId);
          if (!relatedEntitiesError) {
            result.related_entities = (relatedEntities || []).map(({ id, ...rest }: any) => ({
              entity_id: id,
              id,
              ...rest,
            }));
          }
        }
      } else if (include_relationships) {
        // Count total relationships for pagination metadata
        const { count: totalCount, error: countError } = await db
          .from("relationship_snapshots")
          .select("*", { count: "exact", head: true })
          .or(`source_entity_id.eq.${node_id},target_entity_id.eq.${node_id}`)
          .eq("user_id", userId);

        const total = countError ? 0 : (totalCount ?? 0);
        result.total_count = total;
        result.has_more = offset + limit < total;

        // Deterministic ordering before paginating: this query previously had no
        // `.order()` clause, so Postgres scan order (unspecified) decided which
        // rows landed on each page — non-deterministic across calls. Order by the
        // mutable `last_observation_at` first, then by the primary key
        // `relationship_key` as a stable, unique tiebreaker so pagination is
        // reproducible (docs/architecture/determinism.md). See issue #368.
        const { data: relationships, error: relError } = await db
          .from("relationship_snapshots")
          .select("*")
          .or(`source_entity_id.eq.${node_id},target_entity_id.eq.${node_id}`)
          .eq("user_id", userId)
          .order("last_observation_at", { ascending: false })
          .order("relationship_key", { ascending: true })
          .range(offset, offset + limit - 1);

        if (!relError) {
          result.relationships = relationships || [];
          const relatedEntityIds = Array.from(
            new Set(
              (relationships || [])
                .flatMap((relationship: any) => [
                  relationship.source_entity_id,
                  relationship.target_entity_id,
                ])
                .filter(
                  (entityId: string | undefined): entityId is string =>
                    typeof entityId === "string" && entityId.length > 0 && entityId !== node_id
                )
            )
          );
          if (relatedEntityIds.length > 0) {
            const { data: relatedEntities, error: relatedEntitiesError } = await db
              .from("entities")
              .select("*")
              .in("id", relatedEntityIds)
              .eq("user_id", userId);

            if (!relatedEntitiesError) {
              // Expose the canonical `entity_id` (issue #276) so callers can
              // correlate against relationships[].source_entity_id /
              // target_entity_id. Keep `id` as a deprecated alias with the same
              // value for one minor release to avoid breaking callers that read
              // the legacy field. Prefer `entity_id`; `id` will be removed later.
              result.related_entities = (relatedEntities || []).map(({ id, ...rest }: any) => ({
                entity_id: id,
                id,
                ...rest,
              }));
            }
          }
        }
      }

      // Get observations if requested
      if (include_observations) {
        const { data: observations, error: obsError } = await db
          .from("observations")
          .select("*")
          .eq("entity_id", node_id)
          .eq("user_id", userId);

        if (!obsError) {
          result.observations = observations || [];
        }
      }

      // Get sources if requested
      if (include_sources && include_observations) {
        const sourceIds = result.observations?.map((o: any) => o.source_id).filter(Boolean) || [];
        if (sourceIds.length > 0) {
          const allowedSourceIds = await filterSourceIdsToScope(sourceIds, userId);
          const { data: sources, error: srcError } =
            allowedSourceIds.length > 0
              ? await db
                  .from("sources")
                  .select("*")
                  .in("id", allowedSourceIds)
                  .eq("user_id", userId)
              : { data: [], error: null };

          if (!srcError) {
            result.sources = sources || [];
            // Reached only when sources were read and filtered above.
            if (retrieveScopeIsTypeLimited()) result.narrowed_by_capability = true;
          }
        }
      }
    } else if (node_type === "source") {
      // Get source
      const { data: source, error: srcError } = await db
        .from("sources")
        .select("*")
        .eq("id", node_id)
        .eq("user_id", userId)
        .single();

      if (!srcError && source) {
        result.source = source;
      }

      // Get observations from this source
      if (include_observations) {
        const { data: observations, error: obsError } = await db
          .from("observations")
          .select("*")
          .eq("source_id", node_id)
          .eq("user_id", userId);

        if (!obsError) {
          result.observations = observations || [];
        }
      }
    }

    logDebug("Success:retrieve_graph_neighborhood", req, { node_id });
    return res.json(result);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to retrieve graph neighborhood",
      "DB_QUERY_FAILED",
      "APIError:retrieve_graph_neighborhood"
    );
  }
});

// POST /delete_entity - Soft delete entity
app.post("/delete_entity", async (req, res) => {
  const parsed = DeleteEntityRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:delete_entity", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const { entity_id, entity_type, reason } = parsed.data;

    // Agent grants: `delete` on the stored type (and the type the request
    // names), before the deletion observation is written.
    await assertCurrentAgentMayOnEntities("delete", userId, [entity_id], [entity_type]);

    const { softDeleteEntity } = await import("./services/deletion.js");

    const result = await softDeleteEntity(entity_id, entity_type, userId, reason);

    if (!result.success) {
      const status = result.error === "Entity not found" ? 404 : 500;
      return sendError(res, status, "DELETE_FAILED", result.error || "Failed to delete entity");
    }

    logDebug("Success:delete_entity", req, { entity_id });
    return res.json({ success: true, entity_id, observation_id: result.observation_id });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to delete entity",
      "DB_QUERY_FAILED",
      "APIError:delete_entity"
    );
  }
});

// POST /issues/bulk_close — Close issues (GitHub PATCH when linked), persist closed state
app.post("/issues/bulk_close", async (req, res) => {
  const parsed = IssuesBulkEntityIdsRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:issues_bulk_close", req, { issues: parsed.error.issues });
    return sendValidationError(res, parsed.error.issues);
  }
  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    // Agent grants: closing corrects the issue (and its GitHub state).
    await assertCurrentAgentMayOnEntities("correct", userId, parsed.data.entity_ids, ["issue"]);
    const { bulkCloseIssues } = await import("./services/issues/inspector_bulk.js");
    const { results } = await bulkCloseIssues(userId, parsed.data.entity_ids);
    logDebug("Success:issues_bulk_close", req, { count: results.length });
    return res.json({ results });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to bulk close issues",
      "DB_QUERY_FAILED",
      "APIError:issues_bulk_close"
    );
  }
});

// POST /issues/bulk_remove — Close on GitHub when linked and open, then soft-delete locally
app.post("/issues/bulk_remove", async (req, res) => {
  const parsed = IssuesBulkEntityIdsRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:issues_bulk_remove", req, { issues: parsed.error.issues });
    return sendValidationError(res, parsed.error.issues);
  }
  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    // Agent grants: removal closes and soft-deletes the issue.
    await assertCurrentAgentMayOnEntities("delete", userId, parsed.data.entity_ids, ["issue"]);
    const { bulkRemoveIssues } = await import("./services/issues/inspector_bulk.js");
    const { results } = await bulkRemoveIssues(userId, parsed.data.entity_ids);
    logDebug("Success:issues_bulk_remove", req, { count: results.length });
    return res.json({ results });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to bulk remove issues",
      "DB_QUERY_FAILED",
      "APIError:issues_bulk_remove"
    );
  }
});

// POST /issues/add_message — Append thread message (MCP add_issue_message parity)
// Alias under /api for same-origin Inspector when operators proxy only /api/* to Node.
const handleIssuesAddMessageHttp: express.RequestHandler = async (req, res) => {
  const parsed = IssuesAddMessageRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:issues_add_message", req, { issues: parsed.error.issues });
    return sendValidationError(res, parsed.error.issues);
  }
  try {
    const principal = await resolveRoutePrincipal(req, ["user", "guest"]);
    const userId =
      principal.kind === "guest"
        ? (
            await resolveGuestPolicyGovernedEntityAccess(
              principal,
              parsed.data.entity_id?.trim() || "",
              "issue"
            )
          ).userId
        : await getAuthenticatedUserId(req, parsed.data.user_id);
    // Agent grants on the owner path: a thread message is an issue-thread
    // write (and a GitHub comment). The in-process operations layer below does
    // not carry the caller's grant, so the check runs here, before anything is
    // written. The guest path stays scoped by its guest access token.
    if (principal.kind !== "guest") {
      assertCurrentAgentMay("store", ISSUE_THREAD_ENTITY_TYPES, { guestCapable: true });
      // Edges from the issue to entities the caller names.
      await assertCurrentAgentMayLink(
        userId,
        "issue",
        "REFERS_TO",
        parsed.data.entity_ids_to_link ?? [],
        { guestCapable: true }
      );
    }
    const { createOperations } = await import("./core/operations.js");
    const { NeotomaServer } = await import("./server.js");
    const { addIssueMessage, appendGuestIssueMessage } =
      await import("./services/issues/issue_operations.js");
    const server = new NeotomaServer();
    const ops = createOperations({ server, userId });
    try {
      const result =
        principal.kind === "guest"
          ? {
              github_comment_id: null,
              ...(await appendGuestIssueMessage(ops, {
                issue_entity_id: parsed.data.entity_id?.trim() || "",
                body: parsed.data.body,
              })),
              pushed_to_github: false,
              submitted_to_neotoma: true,
            }
          : await addIssueMessage(ops, {
              entity_id: parsed.data.entity_id?.trim() || undefined,
              issue_number: parsed.data.issue_number,
              body: parsed.data.body,
              ...(parsed.data.guest_access_token
                ? { guest_access_token: parsed.data.guest_access_token.trim() }
                : {}),
              ...(parsed.data.reporter_git_sha
                ? { reporter_git_sha: parsed.data.reporter_git_sha }
                : {}),
              ...(parsed.data.reporter_git_ref
                ? { reporter_git_ref: parsed.data.reporter_git_ref }
                : {}),
              ...(parsed.data.reporter_channel
                ? { reporter_channel: parsed.data.reporter_channel }
                : {}),
              ...(parsed.data.reporter_app_version
                ? { reporter_app_version: parsed.data.reporter_app_version }
                : {}),
              ...(parsed.data.entity_ids_to_link
                ? { entity_ids_to_link: parsed.data.entity_ids_to_link }
                : {}),
            });
      logDebug("Success:issues_add_message", req, { message_entity_id: result.message_entity_id });
      return res.json(result);
    } finally {
      await ops.dispose();
    }
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to add issue message",
      "ISSUE_MESSAGE_FAILED",
      "APIError:issues_add_message"
    );
  }
};
app.post("/issues/add_message", guestWriteRateLimit, handleIssuesAddMessageHttp);
app.post("/api/issues/add_message", guestWriteRateLimit, handleIssuesAddMessageHttp);

// POST /issues/submit — Create issue (MCP submit_issue parity)
const handleIssuesSubmitHttp: express.RequestHandler = async (req, res) => {
  const parsed = IssuesSubmitRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:issues_submit", req, { issues: parsed.error.issues });
    return sendValidationError(res, parsed.error.issues);
  }
  try {
    const principal = await resolveRoutePrincipal(req, ["user", "guest"]);
    const guestSubmitPayload = Boolean(
      parsed.data.github_url ||
      parsed.data.github_number ||
      parsed.data.author ||
      parsed.data.local_issue_id ||
      parsed.data.submission_timestamp
    );
    const userId =
      principal.kind === "guest" && !principal.accessToken
        ? (await ensureLocalDevUser()).id
        : principal.kind === "guest" || guestSubmitPayload
          ? ((await resolveGuestUserId(req, principal)) ??
            (await getAuthenticatedUserId(req, parsed.data.user_id)))
          : await getAuthenticatedUserId(req, parsed.data.user_id);
    // Agent grants on the owner path: it writes an issue thread under the
    // owner and may open a GitHub issue. The in-process operations layer below
    // does not carry the caller's grant, so the check runs here, before
    // anything is written. The guest path stays under access policy, as for
    // any guest.
    if (!(principal.kind === "guest" || guestSubmitPayload)) {
      assertCurrentAgentMay("store", ISSUE_THREAD_ENTITY_TYPES, { guestCapable: true });
      // Edges from the new issue to entities the caller names.
      await assertCurrentAgentMayLink(
        userId,
        "issue",
        "REFERS_TO",
        [...(parsed.data.entity_ids_to_link ?? []), parsed.data.conversation_turn_id ?? ""],
        { guestCapable: true }
      );
    }
    const { createOperations } = await import("./core/operations.js");
    const { NeotomaServer } = await import("./server.js");
    const { submitIssue, submitGuestIssue } = await import("./services/issues/issue_operations.js");
    const server = new NeotomaServer();
    const ops = createOperations({ server, userId });
    try {
      const result = await (async () => {
        if (principal.kind === "guest" || guestSubmitPayload) {
          const guestResult = await submitGuestIssue(ops, {
            userId,
            title: parsed.data.title,
            body: parsed.data.body,
            labels: parsed.data.labels,
            visibility: parsed.data.visibility,
            githubUrl: parsed.data.github_url,
            githubNumber: parsed.data.github_number,
            author: parsed.data.author,
            local_issue_id: parsed.data.local_issue_id,
            submission_timestamp: parsed.data.submission_timestamp,
            reporter_git_sha: parsed.data.reporter_git_sha,
            reporter_git_ref: parsed.data.reporter_git_ref,
            reporter_channel: parsed.data.reporter_channel,
            reporter_app_version: parsed.data.reporter_app_version,
          });
          return {
            issue_number: 0,
            github_url: "",
            entity_id: guestResult.issue_entity_id,
            issue_entity_id: guestResult.issue_entity_id,
            conversation_id: guestResult.conversation_id,
            remote_entity_id: guestResult.issue_entity_id,
            pushed_to_github: false,
            submitted_to_neotoma: true,
            guest_access_token: guestResult.guest_access_token,
            entity_ids: guestResult.entity_ids,
            github_mirror_guidance: null,
          };
        }
        return submitIssue(ops, {
          title: parsed.data.title,
          body: parsed.data.body,
          labels: parsed.data.labels,
          visibility: parsed.data.visibility,
          reporter_git_sha: parsed.data.reporter_git_sha,
          reporter_git_ref: parsed.data.reporter_git_ref,
          reporter_channel: parsed.data.reporter_channel,
          reporter_app_version: parsed.data.reporter_app_version,
          reporter_ci_run_id: parsed.data.reporter_ci_run_id,
          reporter_patch_source_id: parsed.data.reporter_patch_source_id,
          ...(parsed.data.target_repo ? { target_repo: parsed.data.target_repo } : {}),
          ...(parsed.data.entity_ids_to_link
            ? { entity_ids_to_link: parsed.data.entity_ids_to_link }
            : {}),
          ...(parsed.data.conversation_turn_id
            ? { conversation_turn_id: parsed.data.conversation_turn_id }
            : {}),
        });
      })();
      logDebug("Success:issues_submit", req, { entity_id: result.entity_id });
      return res.json(result);
    } finally {
      await ops.dispose();
    }
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to submit issue",
      "ISSUE_SUBMIT_FAILED",
      "APIError:issues_submit"
    );
  }
};
app.post("/issues/submit", guestWriteRateLimit, handleIssuesSubmitHttp);
app.post("/api/issues/submit", guestWriteRateLimit, handleIssuesSubmitHttp);

// POST /issues/status — Issue status + thread (MCP get_issue_status parity)
const handleIssuesGetStatusHttp: express.RequestHandler = async (req, res) => {
  const parsed = IssuesGetStatusRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:issues_status", req, { issues: parsed.error.issues });
    return sendValidationError(res, parsed.error.issues);
  }
  try {
    const principal = await resolveRoutePrincipal(req, ["user", "guest"]);
    const issueEntityId = parsed.data.entity_id?.trim() || "";
    const userId =
      principal.kind === "guest"
        ? (await resolveGuestPolicyGovernedEntityAccess(principal, issueEntityId, "issue")).userId
        : await getAuthenticatedUserId(req, parsed.data.user_id);
    const { createOperations } = await import("./core/operations.js");
    const { NeotomaServer } = await import("./server.js");
    const { getIssueStatus, loadIssueStatusFromGraph } =
      await import("./services/issues/issue_operations.js");
    const { loadIssuesConfig } = await import("./services/issues/config.js");
    const server = new NeotomaServer();
    const ops = createOperations({ server, userId });
    try {
      const result =
        principal.kind === "guest"
          ? await loadIssueStatusFromGraph(ops, issueEntityId, await loadIssuesConfig())
          : await getIssueStatus(ops, {
              entity_id: parsed.data.entity_id?.trim() || undefined,
              issue_number: parsed.data.issue_number,
              skip_sync: parsed.data.skip_sync,
              ...(parsed.data.guest_access_token
                ? { guest_access_token: parsed.data.guest_access_token.trim() }
                : {}),
            });
      logDebug("Success:issues_status", req, { issue_entity_id: result.issue_entity_id });
      return res.json(result);
    } finally {
      await ops.dispose();
    }
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get issue status",
      "ISSUE_STATUS_FAILED",
      "APIError:issues_status"
    );
  }
};
app.post("/issues/status", handleIssuesGetStatusHttp);
app.post("/api/issues/status", handleIssuesGetStatusHttp);

// POST /issues/sync — GitHub mirror ingest (MCP sync_issues parity)
const handleIssuesSyncHttp: express.RequestHandler = async (req, res) => {
  const parsed = IssuesSyncRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:issues_sync", req, { issues: parsed.error.issues });
    return sendValidationError(res, parsed.error.issues);
  }
  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    // Agent grants: a sync stores new issue threads, corrects existing ones
    // and can push local issues to GitHub.
    assertCurrentAgentMay("store", ISSUE_THREAD_ENTITY_TYPES);
    assertCurrentAgentMay("correct", ISSUE_THREAD_ENTITY_TYPES);
    const { createOperations } = await import("./core/operations.js");
    const { NeotomaServer } = await import("./server.js");
    const { syncIssuesFromGitHub } = await import("./services/issues/sync_issues_from_github.js");
    const server = new NeotomaServer();
    const ops = createOperations({ server, userId });
    try {
      const result = await syncIssuesFromGitHub(ops, {
        since: parsed.data.since,
        state: parsed.data.state,
        labels: parsed.data.labels,
        repo: parsed.data.repo,
        push: parsed.data.push,
        commit: parsed.data.commit,
      });
      logDebug("Success:issues_sync", req, {
        repo: result.repo,
        dry_run: result.dry_run,
        issues_synced: result.issues_synced,
        messages_synced: result.messages_synced,
        issues_pushed: result.issues_pushed,
        push_errors: result.push_errors,
      });
      return res.json(result);
    } finally {
      await ops.dispose();
    }
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to sync issues",
      "ISSUE_SYNC_FAILED",
      "APIError:issues_sync"
    );
  }
};
app.post("/issues/sync", handleIssuesSyncHttp);
app.post("/api/issues/sync", handleIssuesSyncHttp);

// POST /restore_entity - Restore soft-deleted entity
app.post("/restore_entity", async (req, res) => {
  const parsed = RestoreEntityRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:restore_entity", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const { entity_id, entity_type, reason } = parsed.data;

    // Agent grants: `restore` on the stored type (and the type the request
    // names), before the restoration observation is written.
    await assertCurrentAgentMayOnEntities("restore", userId, [entity_id], [entity_type]);

    const { restoreEntity } = await import("./services/deletion.js");

    const result = await restoreEntity(entity_id, entity_type, userId, reason);

    if (!result.success) {
      if (result.not_found) {
        // Same response for a missing entity and another user's entity.
        return sendError(res, 404, "RESOURCE_NOT_FOUND", result.error || "Entity not found");
      }
      return sendError(res, 500, "RESTORE_FAILED", result.error || "Failed to restore entity");
    }

    logDebug("Success:restore_entity", req, { entity_id });
    return res.json({ success: true, entity_id, observation_id: result.observation_id });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to restore entity",
      "DB_QUERY_FAILED",
      "APIError:restore_entity"
    );
  }
});

// POST /delete_relationship - Soft delete relationship
app.post("/delete_relationship", async (req, res) => {
  const parsed = DeleteRelationshipRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:delete_relationship", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const { relationship_type, source_entity_id, target_entity_id, reason } = parsed.data;

    // Discovery guard (#277): deletion requires the exact relationship_type
    // between two entities, but a caller who does not know the type can only
    // guess. Without this check the soft-delete silently "succeeds" by writing
    // a deletion observation for an edge that never existed, masking the gap.
    // Verify a live (non-deleted) relationship matches the supplied triple
    // first; if not, return 404 with a structured hint pointing to
    // `list_relationships` for type discovery.
    const { relationshipsService } = await import("./services/relationships.js");
    const liveRelationship = await relationshipsService.getRelationshipSnapshot(
      relationship_type,
      source_entity_id,
      target_entity_id,
      userId
    );
    if (!liveRelationship) {
      return sendError(
        res,
        404,
        "RESOURCE_NOT_FOUND",
        "No live relationship matches the supplied relationship_type, source_entity_id, and target_entity_id.",
        {
          relationship_type,
          source_entity_id,
          target_entity_id,
          hint:
            "Call list_relationships with source_entity_id and target_entity_id to discover the " +
            "relationship_type(s) between these two entities, then retry delete_relationship with " +
            "one of the returned types.",
        }
      );
    }

    // Tombstoning a live edge changes the same relationship state that the
    // create/restore capability governs. Enforce the admitted grant after the
    // discovery guard (so a missing edge stays not-found) and before writing
    // the deletion observation.
    const { enforceCurrentAgentRelationshipWrites } =
      await import("./services/relationship_write_capability.js");
    await enforceCurrentAgentRelationshipWrites({
      userId,
      relationships: [{ relationship_type, source_entity_id, target_entity_id }],
    });

    const { softDeleteRelationship } = await import("./services/deletion.js");

    // Construct relationship key
    const relationshipKey = `${relationship_type}:${source_entity_id}:${target_entity_id}`;

    const result = await softDeleteRelationship(
      relationshipKey,
      relationship_type,
      source_entity_id,
      target_entity_id,
      userId,
      reason
    );

    if (!result.success) {
      return sendError(res, 500, "DELETE_FAILED", result.error || "Failed to delete relationship");
    }

    logDebug("Success:delete_relationship", req, {
      relationship_type,
      source_entity_id,
      target_entity_id,
    });
    return res.json({ success: true, observation_id: result.observation_id });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to delete relationship",
      "DB_QUERY_FAILED",
      "APIError:delete_relationship"
    );
  }
});

// POST /restore_relationship - Restore soft-deleted relationship
app.post("/restore_relationship", async (req, res) => {
  const parsed = RestoreRelationshipRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:restore_relationship", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const { relationship_type, source_entity_id, target_entity_id, reason } = parsed.data;

    const { restoreRelationship } = await import("./services/deletion.js");

    // Construct relationship key
    const relationshipKey = `${relationship_type}:${source_entity_id}:${target_entity_id}`;

    const result = await restoreRelationship(
      relationshipKey,
      relationship_type,
      source_entity_id,
      target_entity_id,
      userId,
      reason
    );

    if (!result.success) {
      if (result.not_found) {
        // Restore only revives a relationship the caller already holds. A
        // missing relationship and another user's get the same response.
        return sendError(res, 404, "RESOURCE_NOT_FOUND", result.error || "Relationship not found");
      }
      return sendError(
        res,
        500,
        "RESTORE_FAILED",
        result.error || "Failed to restore relationship"
      );
    }

    logDebug("Success:restore_relationship", req, {
      relationship_type,
      source_entity_id,
      target_entity_id,
    });
    return res.json({ success: true, observation_id: result.observation_id });
  } catch (error) {
    if (error instanceof UnregisteredRelationshipTypeError) {
      return sendError(res, error.statusCode, error.code, error.message, {
        relationship_type: error.relationshipType,
        hint: error.hint,
      });
    }
    return handleApiError(
      req,
      res,
      error,
      "Failed to restore relationship",
      "DB_QUERY_FAILED",
      "APIError:restore_relationship"
    );
  }
});

// POST /analyze_schema_candidates - Analyze raw fragments for schema promotion
app.post("/analyze_schema_candidates", async (req, res) => {
  const parsed = AnalyzeSchemaCandidatesRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:analyze_schema_candidates", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const { entity_type, min_frequency = 5, min_confidence = 0.8 } = parsed.data;

    // Query raw_fragments for field frequency analysis
    let query = db.from("raw_fragments").select("fragment_key, frequency_count, entity_type");

    if (entity_type) {
      query = query.eq("entity_type", entity_type);
    }

    if (userId) {
      query = query.eq("user_id", userId);
    }

    const { data: fragments, error } = await query;

    if (error) {
      logError("DbError:analyze_schema_candidates", req, error);
      return sendError(res, 500, "DB_QUERY_FAILED", error.message);
    }

    // Analyze field frequency
    const fieldFrequency = new Map<string, number>();
    (fragments || []).forEach((frag: any) => {
      const key = String(frag.fragment_key ?? "");
      if (!key) return;
      const increment =
        typeof frag.frequency_count === "number" && Number.isFinite(frag.frequency_count)
          ? frag.frequency_count
          : 1;
      const count = fieldFrequency.get(key) ?? 0;
      fieldFrequency.set(key, count + increment);
    });

    // Build candidates
    const candidates = Array.from(fieldFrequency.entries())
      .filter(([, count]) => count >= min_frequency)
      .map(([field_name, frequency]) => {
        const confidence = Math.min(frequency / 100, 1);
        const recommendedType =
          /\b(date|dated|dob)\b/i.test(field_name) || /_at$/i.test(field_name) ? "date" : "string";
        return {
          field_name,
          frequency,
          confidence,
          recommended_type: recommendedType,
        };
      })
      .filter((c) => c.confidence >= min_confidence)
      .sort((a, b) => {
        if (b.frequency !== a.frequency) return b.frequency - a.frequency;
        return a.field_name.localeCompare(b.field_name);
      });

    logDebug("Success:analyze_schema_candidates", req, { entity_type, count: candidates.length });
    return res.json({ candidates });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to analyze schema candidates",
      "DB_QUERY_FAILED",
      "APIError:analyze_schema_candidates"
    );
  }
});

// POST /audit_undeclared_fragments - Report undeclared raw_fragments awaiting
// schema declaration (#1576). Delegates to the shared service so the HTTP and
// MCP surfaces return the same audit.
app.post("/audit_undeclared_fragments", async (req, res) => {
  const parsed = AuditUndeclaredFragmentsRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:audit_undeclared_fragments", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const { schemaRecommendationService } = await import("./services/schema_recommendation.js");
    const audit = await schemaRecommendationService.auditUndeclaredFragments({
      entity_type: parsed.data.entity_type,
      user_id: userId,
    });

    return res.json({
      audit,
      total_entity_types: audit.length,
      total_undeclared_fields: audit.reduce((sum, t) => sum + t.undeclared_fields.length, 0),
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to audit undeclared fragments",
      "DB_QUERY_FAILED",
      "APIError:audit_undeclared_fragments"
    );
  }
});

// POST /get_schema_recommendations - Get schema update recommendations
app.post("/get_schema_recommendations", async (req, res) => {
  const parsed = GetSchemaRecommendationsRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:get_schema_recommendations", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const { entity_type, source, status } = parsed.data;

    // Query schema_recommendations table
    let query = db.from("schema_recommendations").select("*").eq("entity_type", entity_type);

    if (userId) {
      query = query.eq("user_id", userId);
    }

    if (source && source !== "all") {
      query = query.eq("source", source);
    }

    if (status) {
      query = query.eq("status", status);
    }

    const { data: recommendations, error } = await query
      .order("confidence_score", { ascending: false })
      .order("created_at", { ascending: false });

    if (error) {
      logError("DbError:get_schema_recommendations", req, error);
      return sendError(res, 500, "DB_QUERY_FAILED", error.message);
    }

    logDebug("Success:get_schema_recommendations", req, {
      entity_type,
      count: recommendations?.length,
    });
    return res.json({ recommendations: recommendations || [] });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get schema recommendations",
      "DB_QUERY_FAILED",
      "APIError:get_schema_recommendations"
    );
  }
});

// POST /update_schema_incremental - Incrementally update schema by adding or removing fields
//
// Routes through SchemaRegistryService.updateSchemaIncremental so that:
//   - Version bumps are consistent across CLI, MCP and HTTP.
//   - Schema-level declarations (canonical_name_fields, temporal_fields,
//     reference_fields, aliases) are preserved across incremental updates.
//   - migrate_existing correctly backfills raw_fragments → observations.
//   - Reducer policies track added/removed fields.
app.post("/update_schema_incremental", async (req, res) => {
  const parsed = UpdateSchemaIncrementalRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:update_schema_incremental", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const {
      entity_type,
      fields_to_add,
      fields_to_remove,
      canonical_name_fields,
      planning,
      schema_version,
      // #2374: no local `= false` default. `user_specific` stays
      // `undefined` when the caller omitted it, so `updateSchemaIncremental`
      // can defer to whichever scope its own read resolved instead of being
      // told "global" by a default this route manufactured.
      user_specific,
      activate = true,
      migrate_existing = false,
      force = false,
    } = parsed.data;

    // Agent grants: `register_schema` on the entity type, before any write.
    assertCurrentAgentMay("register_schema", [entity_type]);

    const { schemaRegistry, loadCodeDefinedSchemaEntry } =
      await import("./services/schema_registry.js");

    // #2454 / #2374 REST parity with the MCP handler: the existence guard
    // resolves the SAME row `updateSchemaIncremental` will read —
    // user-scope-preferred when `user_specific` is omitted or true,
    // global-only when the caller explicitly passed `user_specific: false`.
    // When the global-only lookup misses but a schema is active in the
    // caller's user scope, return ERR_SCHEMA_SCOPE_MISMATCH — never
    // ERR_NO_SCHEMA_FOR_ENTITY_TYPE with a register_schema hint.
    const registeredSchema = await schemaRegistry.loadActiveSchema(
      entity_type,
      user_specific === false ? undefined : userId
    );
    if (!registeredSchema) {
      const codeDefinedSchema = await loadCodeDefinedSchemaEntry(entity_type);
      if (!codeDefinedSchema) {
        const anyScopeSchema = await schemaRegistry.loadActiveSchema(entity_type, userId);
        if (anyScopeSchema) {
          const guardScope = user_specific === false ? "global" : "user";
          const foundScope = anyScopeSchema.scope ?? "global";
          return res.status(200).json({
            error: {
              error_code: "ERR_SCHEMA_SCOPE_MISMATCH",
              message:
                `An active schema for entity_type "${entity_type}" exists in ` +
                `"${foundScope}" scope, but this call resolved schemas in "${guardScope}" scope ` +
                "and found none there.",
              hint:
                `The existing SchemaDefinition for "${entity_type}" lives in ` +
                `"${foundScope}" scope. This call did not check that scope because ` +
                `user_specific was ${user_specific === false ? "false" : "true"}. ` +
                "This entity_type already has an active schema — creating a second one for it " +
                "risks leaving two active schema_registry rows for the same entity_type (see " +
                "#2374/#2378), after which the next incremental update can merge onto stale " +
                "state and drop fields. Instead, retry update_schema_incremental without " +
                "user_specific (the call then writes to whichever scope your schema resolves " +
                `to), or with user_specific: ${foundScope === "user"}.`,
              details: {
                entity_type,
                guard_scope: guardScope,
                found_scope: foundScope,
              },
            },
          });
        }

        return res.status(200).json({
          error: {
            error_code: "ERR_NO_SCHEMA_FOR_ENTITY_TYPE",
            message: `No schema is registered for entity_type "${entity_type}".`,
            hint:
              "No schema is registered for this entity_type. " +
              "update_schema_incremental requires an existing SchemaDefinition to extend. " +
              "Call register_schema first with a full schema_definition that includes " +
              "canonical_name_fields (or identity_opt_out), then optionally call " +
              "update_schema_incremental to add more fields. " +
              "Use analyze_schema_candidates to get field suggestions before registering.",
            details: {
              entity_type,
              no_schema_for_entity_type: true,
            },
          },
        });
      }
    }

    let newSchema;
    try {
      newSchema = await schemaRegistry.updateSchemaIncremental({
        entity_type,
        fields_to_add: (fields_to_add || []) as Parameters<
          typeof schemaRegistry.updateSchemaIncremental
        >[0]["fields_to_add"],
        fields_to_remove: fields_to_remove || [],
        // #2018: thread the identity-rule change through the HTTP/offline path.
        // Omitted here originally, so CLI/HTTP callers silently no-op'd the
        // re-key (the MCP server handler had it, but this Express route — which
        // the CLI offline transport uses — did not).
        canonical_name_fields,
        planning,
        schema_version,
        user_specific,
        // #2374: pass userId unconditionally — same reasoning as the MCP
        // handler. The service resolves scope from its own read, not from
        // whether this route pre-gated userId on user_specific.
        user_id: userId,
        activate,
        migrate_existing,
        // migrate_existing must scope to the authenticated caller so
        // raw_fragments stored by this user are promoted, matching the MCP
        // handler's migrate_user_id wiring (#2379 note: REST previously
        // relied solely on the service's `migrate_user_id ?? user_id`
        // fallback, which happened to cover this route, but stating it
        // explicitly here keeps the two surfaces in parity rather than
        // coincidentally agreeing).
        migrate_user_id: migrate_existing ? userId : undefined,
        force,
      });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (err instanceof SchemaPatternRefusalError) {
        return sendError(res, 400, "SCHEMA_VALIDATION_FAILED", err.message, {
          hint: err.remedy,
          refusal: err.refusal,
        });
      }
      if (code === "ERR_FORBIDDEN_ENTITY_TYPE" || code === "ERR_PLURAL_ENTITY_TYPE") {
        return sendError(res, 400, code, (err as Error).message);
      }
      throw err;
    }

    // #2379: derive migrated_existing from the ACTUAL result, never from
    // the `migrate_existing` request flag.
    const migrationResult = newSchema.migration_result;
    // #2374: report the scope actually written, read off the persisted row.
    const scopeWritten = newSchema.scope === "user" ? "user" : "global";

    logDebug("Success:update_schema_incremental", req, {
      entity_type,
      fields_added: (fields_to_add || []).length,
      fields_removed: (fields_to_remove || []).length,
      migrate_existing,
      migrated_existing: (migrationResult?.migrated_count ?? 0) > 0,
      scope: scopeWritten,
    });
    return res.json({
      success: true,
      schema: newSchema,
      schema_version: newSchema.schema_version,
      fields_added: (fields_to_add || []).map((f) => f.field_name),
      fields_removed: fields_to_remove || [],
      // Echo the resolved identity rule so CLI/HTTP callers can confirm the
      // re-key without a second describe_entity_type round trip (#2020 ux).
      canonical_name_fields:
        (newSchema.schema_definition as { canonical_name_fields?: unknown })
          .canonical_name_fields ?? null,
      activated: activate,
      // #2379: true only when the migration actually promoted something.
      migrated_existing: (migrationResult?.migrated_count ?? 0) > 0,
      // Present only when migrate_existing was requested this call.
      ...(migrationResult ? { migration_result: migrationResult } : {}),
      // #2374: the scope this call actually wrote to, read off the
      // persisted row rather than re-derived from the request.
      scope: scopeWritten,
      ...(scopeWritten === "user" ? { user_id: newSchema.user_id ?? null } : {}),
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to update schema incrementally",
      "DB_QUERY_FAILED",
      "APIError:update_schema_incremental"
    );
  }
});

// POST /register_schema - Register new schema or schema version
//
// Routes through SchemaRegistryService.register so that schema_definition and
// reducer_config are validated consistently across CLI, MCP and HTTP, and
// schema-level declarations (canonical_name_fields, temporal_fields,
// reference_fields, aliases) are rejected early when malformed.
/**
 * Relationship-type registry over REST (#1972 / G25).
 *
 * The census: types this instance PERMITS, not types that have edges. Mirrors
 * the MCP `list_relationship_types` handler so both surfaces read one registry.
 */
app.post("/list_relationship_types", async (req, res) => {
  const parsed = z
    .object({
      keyword: z.string().optional(),
      scope: z.enum(["user", "global"]).optional(),
      include_deactivated: z.boolean().optional(),
      include_edge_counts: z.boolean().optional(),
      user_id: z.string().optional(),
    })
    .safeParse(req.body ?? {});
  if (!parsed.success) {
    logWarn("ValidationError:list_relationship_types", req, { issues: parsed.error.issues });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const { relationshipTypeRegistry } = await import("./services/relationship_types/registry.js");

    const registrations = await relationshipTypeRegistry.list({
      user_id: userId,
      keyword: parsed.data.keyword,
      scope: parsed.data.scope,
      include_deactivated: parsed.data.include_deactivated,
    });

    // edge_count means "rows written" and is never evidence of registration —
    // conflating the two is the confusion this endpoint exists to end.
    const edgeCounts = new Map<string, number>();
    if (parsed.data.include_edge_counts) {
      const { data } = await db
        .from("relationship_snapshots")
        .select("relationship_type")
        .eq("user_id", userId);
      for (const row of (data ?? []) as Array<{ relationship_type: string }>) {
        edgeCounts.set(row.relationship_type, (edgeCounts.get(row.relationship_type) ?? 0) + 1);
      }
    }

    // #2482: mirror the MCP handler — never a bare `{ relationship_types: [],
    // total: 0 }`. See `RelationshipTypeRegistryService.describeEmpty`.
    const emptyReason =
      registrations.length === 0
        ? await relationshipTypeRegistry.describeEmpty({
            user_id: userId,
            keyword: parsed.data.keyword,
            scope: parsed.data.scope,
            include_deactivated: parsed.data.include_deactivated,
          })
        : null;

    return res.json({
      relationship_types: registrations.map((r) => ({
        ...r,
        ...(parsed.data.include_edge_counts
          ? { edge_count: edgeCounts.get(r.relationship_type) ?? 0 }
          : {}),
      })),
      total: registrations.length,
      ...(emptyReason ? { empty_reason: emptyReason.empty_reason, hint: emptyReason.hint } : {}),
    });
  } catch (err) {
    return handleApiError(
      req,
      res,
      err,
      "Failed to list relationship types",
      "DB_QUERY_FAILED",
      "list_relationship_types"
    );
  }
});

/**
 * Register a relationship type over REST (#1972 / G25).
 *
 * Authorization runs in the service layer before any state mutation, so this
 * surface and the MCP one inherit the same check rather than each carrying
 * their own.
 */
app.post("/register_relationship_type", async (req, res) => {
  const parsed = z
    .object({
      relationship_type: z.string(),
      description: z.string().optional(),
      // Defaults to "user" — the safe branch, inverting register_schema.
      scope: z.enum(["user", "global"]).default("user"),
      source_entity_types: z.array(z.string()).optional(),
      target_entity_types: z.array(z.string()).optional(),
      inverse: z.string().optional(),
      symmetric: z.boolean().optional(),
      acyclic: z.boolean().optional(),
      user_id: z.string().optional(),
    })
    .safeParse(req.body ?? {});
  if (!parsed.success) {
    logWarn("ValidationError:register_relationship_type", req, { issues: parsed.error.issues });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const { user_id: requestedUserId, ...registration } = parsed.data;
    const userId = await getAuthenticatedUserId(req, requestedUserId);

    {
      const { enforceRelationshipTypeCapabilityWithHint, contextFromAgentIdentity } =
        await import("./services/agent_capabilities.js");
      const ctx = contextFromAgentIdentity(getCurrentAgentIdentity());
      await enforceRelationshipTypeCapabilityWithHint(
        registration.relationship_type,
        registration.scope,
        ctx
      );
    }

    const { relationshipTypeRegistry, RelationshipTypeRegistrationError } =
      await import("./services/relationship_types/registry.js");

    try {
      const result = await relationshipTypeRegistry.register({
        ...registration,
        // Recorded on global rows too, unlike register_schema.
        created_by: userId,
        user_id: userId,
      });
      logDebug("Success:register_relationship_type", req, {
        relationship_type: result.relationship_type,
        scope: result.scope,
      });
      return res.json({
        success: true,
        relationship_type: result.relationship_type,
        scope: result.scope,
        state: result.state,
        registry_version: result.registry_version,
        registered_at: result.registered_at,
      });
    } catch (err) {
      if (err instanceof RelationshipTypeRegistrationError) {
        logWarn("ValidationError:register_relationship_type", req, { error: err.message });
        return sendError(res, err.statusCode, err.code, err.message, { hint: err.hint });
      }
      throw err;
    }
  } catch (err) {
    return handleApiError(
      req,
      res,
      err,
      "Failed to register relationship type",
      "DB_QUERY_FAILED",
      "register_relationship_type"
    );
  }
});

app.post("/register_schema", async (req, res) => {
  const parsed = RegisterSchemaRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:register_schema", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const {
      entity_type,
      schema_definition,
      reducer_config,
      schema_version = "1.0",
      user_specific = false,
      activate = false,
      force = false,
    } = parsed.data;

    // Agent grants: `register_schema` on the entity type, before any write.
    assertCurrentAgentMay("register_schema", [entity_type]);

    const { schemaRegistry } = await import("./services/schema_registry.js");

    // R2 back-compat: existing HTTP/CLI callers may register schemas
    // without declaring canonical_name_fields or identity_opt_out (e.g. the
    // bootstrap path from `neotoma schemas register`). Default to an
    // explicit identity_opt_out so registration still succeeds while
    // surfacing the gap loudly via startup logs and stats. Clients that
    // want strong identity should set `canonical_name_fields` on the
    // request payload.
    const definitionWithIdentity = (() => {
      const def = schema_definition as Record<string, unknown> | undefined;
      if (!def || typeof def !== "object") return schema_definition;
      if (def.canonical_name_fields || def.identity_opt_out) return schema_definition;
      logWarn("DefaultIdentityOptOut:register_schema", req, { entity_type });
      return { ...def, identity_opt_out: "heuristic_canonical_name" };
    })();

    let newSchema;
    try {
      newSchema = await schemaRegistry.register({
        entity_type,
        schema_version,
        schema_definition: definitionWithIdentity as unknown as Parameters<
          typeof schemaRegistry.register
        >[0]["schema_definition"],
        reducer_config: (reducer_config || { merge_policies: {} }) as unknown as Parameters<
          typeof schemaRegistry.register
        >[0]["reducer_config"],
        user_id: userId,
        user_specific,
        activate,
        force,
      });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const message = err instanceof Error ? err.message : String(err);
      logWarn("ValidationError:register_schema", req, { error: message });
      if (err instanceof SchemaPatternRefusalError) {
        return sendError(res, 400, "SCHEMA_VALIDATION_FAILED", message, {
          hint: err.remedy,
          refusal: err.refusal,
        });
      }
      if (code === "ERR_FORBIDDEN_ENTITY_TYPE" || code === "ERR_PLURAL_ENTITY_TYPE") {
        return sendError(res, 400, code, message);
      }
      return sendError(res, 400, "SCHEMA_VALIDATION_FAILED", message);
    }

    if (activate) {
      try {
        // #2356: name the principal when the registration was user-scoped, so
        // activation lands on that user's row rather than resolving scope from
        // an unscoped (entity_type, version) lookup that can match either row.
        await schemaRegistry.activate(
          entity_type,
          newSchema.schema_version,
          user_specific ? userId : undefined
        );
      } catch (err) {
        logWarn("ActivateError:register_schema", req, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    logDebug("Success:register_schema", req, { entity_type, schema_version });
    return res.json({
      success: true,
      schema: newSchema,
      schema_version: newSchema.schema_version,
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to register schema",
      "DB_QUERY_FAILED",
      "APIError:register_schema"
    );
  }
});

// POST /correct - Create correction observation to override field value
app.post("/corrections/transaction", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.body?.user_id as string | undefined);
    const { applyCorrectionTransaction, CorrectionTransactionError } =
      await import("./services/correction_transaction.js");
    try {
      assertFilterablePreconditions(req.body);
      return res.json(await applyCorrectionTransaction({ ...req.body, user_id: userId }));
    } catch (error) {
      if (error instanceof CorrectionTransactionError) {
        const status =
          error.code === "VALIDATION_ERROR" ? 400 : error.code === "RESOURCE_NOT_FOUND" ? 404 : 409;
        return sendError(res, status, error.code, error.message, {
          hint: "Read current entity snapshots and resolve conflicts; retry an uncertain request with exactly the original payload and key.",
        });
      }
      throw error;
    }
  } catch (error) {
    return handleApiError(req, res, error, "Correction transaction failed and was rolled back.");
  }
});

app.post("/correct", async (req, res) => {
  const parsed = CorrectEntityRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:correct", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const { entity_id, entity_type, field, value, idempotency_key, expected_version, overwrite } =
      parsed.data;

    const correctCtx = contextFromAgentIdentity(getCurrentAgentIdentity());
    if (correctCtx) {
      enforceAgentCapability("correct", [entity_type], correctCtx);
    }
    assertCanWriteProtectedBatch({
      entity_types: [entity_type],
      op: "correct",
      identity: getCurrentAgentIdentity(),
      admission: getCurrentAAuthAdmission(),
    });

    // Issue #1540 / BLOCKING 2+3: resolve the schema and the `unknown_field`
    // determination through the SAME shared helper the MCP correct() tool uses,
    // so the two transports cannot diverge. A schema-registry IO failure
    // propagates (it is NOT coerced to "declared field" — product principle
    // 10.2); a missing schema throws CorrectionSchemaNotFoundError, surfaced as
    // ERR_NO_SCHEMA_FOR_ENTITY_TYPE. Both reach the catch below.
    const {
      createCorrection,
      createCorrectionWithVersionPrecondition,
      resolveCorrectionSchema,
      buildCorrectionResponse,
    } = await import("./services/correction.js");

    const { schemaVersion: correctionSchemaVersion, isUnknownField } =
      await resolveCorrectionSchema(entity_type, field, userId);

    const correctionParams = {
      entity_id,
      entity_type,
      field,
      value,
      schema_version: correctionSchemaVersion,
      user_id: userId,
      idempotency_key,
    };
    const result =
      typeof expected_version === "string"
        ? await createCorrectionWithVersionPrecondition({
            ...correctionParams,
            expected_version,
            overwrite,
          })
        : await createCorrection(correctionParams);

    if (isUnknownField) {
      try {
        const { storeFragment } = await import("./services/raw_fragments.js");
        await storeFragment({
          sourceId: result.observation_id,
          userId,
          entityId: entity_id,
          entityType: entity_type,
          schemaVersion: correctionSchemaVersion,
          key: field,
          value,
          reason: "unknown_field",
        });
      } catch (fragErr) {
        logger.warn(
          `[correct] raw_fragments mirror failed for ${entity_type}.${field}: ${
            fragErr instanceof Error ? fragErr.message : String(fragErr)
          }`
        );
      }
    }

    logDebug("Success:correct", req, { entity_id, field });
    // Unified body shared with the MCP path (declared verbatim in
    // openapi.yaml CorrectResponse). The transport-only `success` and `snapshot`
    // fields are merged on top for HTTP callers.
    return res.json({
      success: true,
      snapshot: result.snapshot,
      ...buildCorrectionResponse({
        observation_id: result.observation_id,
        entity_id,
        entity_type,
        field,
        value: result.value,
        isUnknownField,
        replayed: result.replayed,
        entity_version: result.entity_version,
      }),
    });
  } catch (error) {
    // Parity with the MCP correct() path: a missing schema is a client error
    // (ERR_NO_SCHEMA_FOR_ENTITY_TYPE), not an internal failure. A schema-registry
    // IO failure is NOT swallowed here — it falls through to the generic 500
    // handler below instead of being coerced into a "declared field" outcome.
    const {
      CorrectionSchemaNotFoundError,
      CorrectionEntityTypeMismatchError,
      CorrectionIdempotencyMismatchError,
      FieldVersionConflictError,
    } = await import("./services/correction.js");
    if (error instanceof CorrectionSchemaNotFoundError) {
      logWarn("ValidationError:correct", req, { code: error.code });
      return res
        .status(400)
        .json(buildErrorEnvelope(error.code, error.message, { entity_type: error.entityType }));
    }
    if (error instanceof CorrectionEntityTypeMismatchError) {
      logWarn("ValidationError:correct", req, { code: error.code });
      return res.status(400).json(
        buildErrorEnvelope(error.code, error.message, {
          entity_id: error.entityId,
          supplied_entity_type: error.suppliedEntityType,
          stored_entity_type: error.storedEntityType,
        })
      );
    }
    if (error instanceof CorrectionIdempotencyMismatchError) {
      return res.status(400).json(
        buildErrorEnvelope(error.code, error.message, {
          idempotency_key: error.idempotencyKey,
          hint: "Use a new idempotency_key for a distinct correction payload.",
        })
      );
    }
    // Waxwing ADR: stale expected_version on /correct. Nothing was written —
    // the precondition check runs before createCorrection. Flat standard
    // envelope (error_code/message/details), matching the OpenAPI contract
    // and the sibling ERR_ARRAY_ITEM_CONFLICT 409 on /patch_array_item — NOT
    // wrapped under an `error` key (that shape is reserved for envelopes
    // like entity_owner_conflict that predate the standard envelope).
    if (error instanceof FieldVersionConflictError) {
      logWarn("VersionConflict:correct", req, { code: error.code, field: error.field });
      return res.status(409).json(
        buildErrorEnvelope(error.code, error.message, {
          entity_id: error.entityId,
          field: error.field,
          stored_version: error.storedVersion,
          expected_version: error.expectedVersion,
          hint: "Re-read the entity snapshot and retry with its current entity_version as expected_version.",
        })
      );
    }
    // Instance store-policy denial (#1975) — same envelope as /store, so a
    // caller handling one handles both.
    const { StorePolicyDeniedError } = await import("./services/instance_policy.js");
    if (error instanceof StorePolicyDeniedError) {
      logWarn("StorePolicyDenied:correct", req, {
        denied_count: error.denied.length,
        reason_codes: [...new Set(error.denied.map((d) => d.reason_code))].sort(),
      });
      return res.status(400).json({ error: error.toErrorEnvelope() });
    }
    return handleApiError(
      req,
      res,
      error,
      "Failed to create correction",
      "DB_QUERY_FAILED",
      "APIError:correct"
    );
  }
});

// POST /patch_array_item - Atomically patch one item of a structured array
// field by key (Waxwing ADR, ent_4b41bb83a4faf4428a73bfc8). Sibling of
// /correct; see openapi.yaml for the full contract.
app.post("/patch_array_item", writeRateLimit, async (req, res) => {
  const parsed = PatchArrayItemRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:patch_array_item", req, { issues: parsed.error.issues });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req, parsed.data.user_id);
    const {
      entity_id,
      entity_type,
      field,
      key_field,
      key_value,
      item,
      expected_item_version,
      expected_item_absent,
    } = parsed.data;

    // Resolve the authoritative entity type under the authenticated user
    // before capability/protected-type checks. The request's entity_type is a
    // consistency assertion, never an authorization input.
    const { loadArrayItemPatchTarget } = await import("./services/array_item_patch.js");
    const target = await loadArrayItemPatchTarget({
      entityId: entity_id,
      userId,
      suppliedEntityType: entity_type,
    });

    const correctCtx = contextFromAgentIdentity(getCurrentAgentIdentity());
    if (correctCtx) {
      enforceAgentCapability("correct", [target.entity_type], correctCtx);
    }
    assertCanWriteProtectedBatch({
      entity_types: [target.entity_type],
      op: "correct",
      identity: getCurrentAgentIdentity(),
      admission: getCurrentAAuthAdmission(),
    });

    const { patchArrayItem } = await import("./services/array_item_patch.js");
    const result = await patchArrayItem({
      entity_id,
      entity_type,
      user_id: userId,
      field,
      key_field,
      key_value,
      item,
      expected_item_version,
      expected_item_absent,
      idempotency_key: parsed.data.idempotency_key,
    });

    if (result.status === "conflict") {
      logWarn("VersionConflict:patch_array_item", req, { entity_id, field, key_field });
      return res.status(409).json(
        buildErrorEnvelope(
          "ERR_ARRAY_ITEM_CONFLICT",
          `Stale expected_item_version for ${entity_type}.${field}[${key_field}=${JSON.stringify(key_value)}]`,
          {
            entity_id,
            entity_type,
            field,
            key_field,
            key_value,
            current_item: result.conflict?.current_item ?? null,
            current_item_version: result.conflict?.current_item_version ?? null,
            expected_item_version: result.conflict?.expected_item_version ?? null,
            expected_item_absent: expected_item_absent ?? false,
            hint: "Re-apply the intended change to current_item and retry with current_item_version as expected_item_version.",
          }
        )
      );
    }

    return res.json({
      success: true,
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
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Entity not found")) {
      return sendError(res, 404, "RESOURCE_NOT_FOUND", error.message);
    }
    const { CorrectionIdempotencyMismatchError } = await import("./services/correction.js");
    if (error instanceof CorrectionIdempotencyMismatchError) {
      return res.status(400).json(
        buildErrorEnvelope(error.code, error.message, {
          idempotency_key: error.idempotencyKey,
          hint: "Use a new idempotency_key for a distinct patch payload.",
        })
      );
    }
    if (error instanceof EntityOwnerConflictError) {
      return res.status(409).json({ error: error.toErrorEnvelope() });
    }
    {
      const {
        ArrayItemKeyFieldMismatchError,
        ArrayItemPolicyRequiredError,
        ArrayItemEntityTypeMismatchError,
      } = await import("./services/array_item_patch.js");
      if (
        error instanceof ArrayItemKeyFieldMismatchError ||
        error instanceof ArrayItemPolicyRequiredError ||
        error instanceof ArrayItemEntityTypeMismatchError
      ) {
        logWarn("KeyFieldMismatch:patch_array_item", req, {
          code: error.code,
        });
        return res
          .status(error.statusCode)
          .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
      }
    }
    // Instance store-policy denial (#1975) — patchArrayItem() writes through
    // createCorrection exactly like /correct, so it can be refused by the
    // same instance-level write policy. Same envelope shape as /correct and
    // /store, so a caller handling one handles all three.
    const { StorePolicyDeniedError } = await import("./services/instance_policy.js");
    if (error instanceof StorePolicyDeniedError) {
      logWarn("StorePolicyDenied:patch_array_item", req, {
        denied_count: error.denied.length,
        reason_codes: [...new Set(error.denied.map((d) => d.reason_code))].sort(),
      });
      return res.status(400).json({ error: error.toErrorEnvelope() });
    }
    if (error instanceof StorePolicyUnavailableError) {
      logError("StorePolicyUnavailable:patch_array_item", req, error, {
        code: error.code,
        cause: error.cause_message,
      });
      return res
        .status(503)
        .json(buildErrorEnvelope(error.code, error.message, error.toErrorEnvelope()));
    }
    return handleApiError(
      req,
      res,
      error,
      "Failed to patch array item",
      "DB_QUERY_FAILED",
      "APIError:patch_array_item"
    );
  }
});

// POST /get_authenticated_user - Get authenticated user ID
// FU-2026-05-003: GET /conversations/:conversation_id/turn-index — Inspector
// per-turn anchor sections and turn timeline sidebar.
app.get("/conversations/:conversation_id/turn-index", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const identifier = String(req.params.conversation_id ?? "").trim();
    if (!identifier) {
      return sendError(
        res,
        400,
        "ERR_TURN_INDEX_BAD_REQUEST",
        "conversation_id path parameter is required"
      );
    }
    const { computeConversationTurnIndex, ConversationTurnIndexError } =
      await import("./services/conversation_turn_index.js");
    try {
      const result = await computeConversationTurnIndex({
        userId,
        conversationIdentifier: identifier,
      });
      return res.json(result);
    } catch (err) {
      if (err instanceof ConversationTurnIndexError) {
        return sendError(res, err.status, err.code, err.message);
      }
      throw err;
    }
  } catch (error) {
    return handleApiError(req, res, error, "Failed to compute conversation turn index");
  }
});

// FU-2026-05-002: neotoma_turn_summary — computes per-turn status line.
app.post("/turn_summary", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, undefined);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const conversationId =
      typeof body.conversation_id === "string" ? body.conversation_id : undefined;
    const turnKey = typeof body.turn_key === "string" ? body.turn_key : undefined;
    if (!conversationId || !turnKey) {
      return sendError(
        res,
        400,
        "ERR_TURN_SUMMARY_BAD_REQUEST",
        "conversation_id and turn_key are required"
      );
    }
    const { computeTurnSummary, TurnSummaryError } = await import("./services/turn_summary.js");
    try {
      const result = await computeTurnSummary({ userId, conversationId, turnKey });
      return res.json(result);
    } catch (err) {
      if (err instanceof TurnSummaryError) {
        return sendError(res, err.status, err.code, err.message);
      }
      throw err;
    }
  } catch (error) {
    return handleApiError(req, res, error, "Failed to compute turn summary");
  }
});

app.post("/get_authenticated_user", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, undefined);
    // Surface the active environment + DB so an agent can confirm it is on
    // the intended graph before writing (#1905). On a fresh npm install the
    // CLI local transport defaults to production while the server defaults to
    // development; exposing `environment` here lets a caller detect the split
    // instead of discovering it via silent-empty results. The driver and
    // remote flag come from the shared builder (#2071).
    // SECURITY: filesystem paths go to loopback callers only, as on GET /me.
    const storage = buildStorageDisclosure({
      includePaths: isLocalRequest(req),
      includeEnvironment: true,
    });

    logDebug("Success:get_authenticated_user", req, { user_id: userId });
    return res.json({ user_id: userId, storage });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get authenticated user",
      "AUTH_REQUIRED",
      "APIError:get_authenticated_user"
    );
  }
});

// GET /session — Resolved attribution for the current request.
//
// Read-only preflight used by local proxies and operators to verify the
// tier and identity fields Neotoma has resolved for a request BEFORE any
// write is attempted. Safe to call repeatedly; MUST NOT create rows or
// emit telemetry. See `src/services/session_info.ts` and
// `docs/subsystems/agent_attribution_integration.md`.
app.get("/session", async (req, res) => {
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const connectionIdHeader =
      (req.headers["x-connection-id"] as string | string[] | undefined) ??
      (req.headers["X-Connection-Id"] as string | string[] | undefined);
    const connectionId = Array.isArray(connectionIdHeader)
      ? connectionIdHeader[0]
      : connectionIdHeader;
    const rawClientName = typeof req.query.client_name === "string" ? req.query.client_name : null;
    const appOrigin = resolvePublicAppOriginFromRequest(req);
    const identity = getAgentIdentityFromRequest(req, {
      clientName: rawClientName,
      clientVersion: typeof req.query.client_version === "string" ? req.query.client_version : null,
      connectionId: typeof connectionId === "string" ? connectionId : null,
    });
    const session = buildSessionInfo({
      userId,
      identity,
      middlewareDecision: getAttributionDecisionFromRequest(req),
      rawClientInfoName: rawClientName,
      admission: getAAuthAdmissionFromRequest(req),
      appOrigin: appOrigin.origin,
      originSource: appOrigin.source,
    });
    return res.json(session);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to resolve session identity",
      "AUTH_REQUIRED",
      "APIError:session"
    );
  }
});

// POST /subscribe — Create substrate event subscription (webhook or SSE)
app.post("/subscribe", guestWriteRateLimit, async (req, res) => {
  const schema = z.object({
    user_id: z.string().optional(),
    entity_types: z.array(z.string()).optional(),
    entity_ids: z.array(z.string()).optional(),
    event_types: z.array(z.string()).optional(),
    delivery_method: z.enum(["webhook", "sse"]),
    webhook_url: z.string().optional(),
    webhook_secret: z.string().optional(),
    max_failures: z.number().int().min(1).max(100).optional(),
    sync_peer_id: z.string().min(1).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return sendValidationError(res, parsed.error.issues);
  }
  try {
    const principal = await resolveRoutePrincipal(req, ["user", "guest"]);
    const { userId, entityIds: guestScope } = await resolveGuestSubscriptionScope(req, principal);
    if (guestScope !== null) {
      // A scoped guest may only subscribe to entity_ids its own token names —
      // never a type-/event-only firehose over the owner's whole graph, and
      // never an entity_id outside its grant (issue: guest-capable
      // subscription routes must scope to the token owner's own subscriptions
      // and event feed).
      const requested = parsed.data.entity_ids ?? [];
      const granted = new Set(guestScope);
      const withinScope = requested.length > 0 && requested.every((id) => granted.has(id));
      if (!withinScope) {
        throw new GuestTokenScopeError();
      }
      // Guest delivery must stay bound to the guest credential's lifetime.
      // Only SSE delivery revalidates the token on every event; webhook and
      // peer-sync delivery run server-side with no credential attached, so a
      // guest may not create them.
      if (parsed.data.delivery_method !== "sse") {
        return sendError(
          res,
          403,
          "FORBIDDEN",
          "Guest access tokens may only create subscriptions with delivery_method sse"
        );
      }
      if (parsed.data.sync_peer_id !== undefined) {
        return sendError(
          res,
          403,
          "FORBIDDEN",
          "Guest access tokens may not attach a subscription to a sync peer"
        );
      }
    }
    const { subscribeUser } = await import("./services/subscriptions/subscription_actions.js");
    const result = await subscribeUser({
      userId,
      input: {
        entity_types: parsed.data.entity_types,
        entity_ids: parsed.data.entity_ids,
        event_types: parsed.data.event_types,
        delivery_method: parsed.data.delivery_method,
        webhook_url: parsed.data.webhook_url,
        webhook_secret: parsed.data.webhook_secret,
        max_failures: parsed.data.max_failures,
        sync_peer_id: parsed.data.sync_peer_id,
      },
    });
    // The one response that carries the new signing secret.
    res.locals.revealSecretOnce = true;
    return res.json(result);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to create subscription",
      "SUBSCRIPTION_ERROR",
      "APIError:subscribe"
    );
  }
});

// POST /unsubscribe — Deactivate subscription
app.post("/unsubscribe", guestWriteRateLimit, async (req, res) => {
  const schema = z.object({
    user_id: z.string().optional(),
    subscription_id: z.string().min(1),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return sendValidationError(res, parsed.error.issues);
  }
  try {
    const principal = await resolveRoutePrincipal(req, ["user", "guest"]);
    const { userId, entityIds: guestScope } = await resolveGuestSubscriptionScope(req, principal);
    const { unsubscribeUser, getSubscriptionStatus } =
      await import("./services/subscriptions/subscription_actions.js");
    if (guestScope !== null) {
      const target = await getSubscriptionStatus({
        userId,
        subscription_id: parsed.data.subscription_id,
      });
      if (!target || !subscriptionWithinGuestScope(guestScope, target.watch_entity_ids)) {
        throw new GuestTokenScopeError();
      }
    }
    // Agent grants: unsubscribing corrects the subscription (active=false).
    assertCurrentAgentMay("correct", ["subscription"], { guestCapable: true });
    await unsubscribeUser({ userId, subscription_id: parsed.data.subscription_id });
    return res.json({ success: true });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to unsubscribe",
      "SUBSCRIPTION_ERROR",
      "APIError:unsubscribe"
    );
  }
});

// POST /list_subscriptions — List subscriptions (secrets redacted)
app.post("/list_subscriptions", async (req, res) => {
  const schema = z.object({ user_id: z.string().optional() });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return sendValidationError(res, parsed.error.issues);
  }
  try {
    const principal = await resolveRoutePrincipal(req, ["user", "guest"]);
    const { userId, entityIds: guestScope } = await resolveGuestSubscriptionScope(req, principal);
    const { listSubscriptionsForUser, redactSubscriptionForClient } =
      await import("./services/subscriptions/subscription_actions.js");
    const rows = await listSubscriptionsForUser(userId);
    const scoped =
      guestScope === null
        ? rows
        : rows.filter((row) => subscriptionWithinGuestScope(guestScope, row.watch_entity_ids));
    return res.json({ subscriptions: scoped.map(redactSubscriptionForClient) });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to list subscriptions",
      "SUBSCRIPTION_ERROR",
      "APIError:list_subscriptions"
    );
  }
});

// POST /get_subscription_status — One subscription snapshot (secret redacted)
app.post("/get_subscription_status", async (req, res) => {
  const schema = z.object({
    user_id: z.string().optional(),
    subscription_id: z.string().min(1),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return sendValidationError(res, parsed.error.issues);
  }
  try {
    const principal = await resolveRoutePrincipal(req, ["user", "guest"]);
    const { userId, entityIds: guestScope } = await resolveGuestSubscriptionScope(req, principal);
    const { getSubscriptionStatus, redactSubscriptionForClient } =
      await import("./services/subscriptions/subscription_actions.js");
    const row = await getSubscriptionStatus({
      userId,
      subscription_id: parsed.data.subscription_id,
    });
    if (
      guestScope !== null &&
      row &&
      !subscriptionWithinGuestScope(guestScope, row.watch_entity_ids)
    ) {
      throw new GuestTokenScopeError();
    }
    if (!row) {
      return res.json({ subscription: null });
    }
    return res.json({ subscription: redactSubscriptionForClient(row) });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get subscription status",
      "SUBSCRIPTION_ERROR",
      "APIError:get_subscription_status"
    );
  }
});

// POST /submit/:entity_type — Generic submission (config-driven)
app.post("/submit/:entity_type", express.json(), async (req, res) => {
  const entity_type = req.params.entity_type;
  if (!entity_type || entity_type.includes("..")) {
    return sendError(res, 400, "VALIDATION_ERROR", "Invalid entity_type");
  }
  try {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<
      string,
      unknown
    >;
    const user_id = typeof body.user_id === "string" ? body.user_id : undefined;
    const initial_message =
      typeof body.initial_message === "string" ? body.initial_message : undefined;
    const fields =
      body.fields && typeof body.fields === "object" && !Array.isArray(body.fields)
        ? (body.fields as Record<string, unknown>)
        : Object.fromEntries(
            Object.entries(body).filter(([k]) => k !== "user_id" && k !== "initial_message")
          );
    const userId = await getAuthenticatedUserId(req, user_id);
    const { createOperations } = await import("./core/operations.js");
    const { NeotomaServer } = await import("./server.js");
    const server = new NeotomaServer();
    const ops = createOperations({ server, userId });
    const { submitEntity } = await import("./services/entity_submission/submission_service.js");
    const result = await submitEntity(ops, {
      userId,
      entity_type,
      fields,
      initial_message,
    });
    await ops.dispose();
    return res.json(result);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to submit entity",
      "SUBMISSION_ERROR",
      "APIError:submit_entity"
    );
  }
});

// POST /submit/:entity_type/:entity_id/message — Follow-up message on a submitted root entity
app.post("/submit/:entity_type/:entity_id/message", express.json(), async (req, res) => {
  const entity_id = req.params.entity_id;
  try {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<
      string,
      unknown
    >;
    const message =
      typeof body.message === "string"
        ? body.message
        : typeof body.body === "string"
          ? body.body
          : "";
    if (!message.trim()) {
      return sendError(res, 400, "VALIDATION_ERROR", "message or body is required");
    }
    const userId = await getAuthenticatedUserId(
      req,
      typeof body.user_id === "string" ? body.user_id : undefined
    );
    const { createOperations } = await import("./core/operations.js");
    const { NeotomaServer } = await import("./server.js");
    const server = new NeotomaServer();
    const ops = createOperations({ server, userId });
    const { addEntityMessage } = await import("./services/entity_submission/submission_service.js");
    const result = await addEntityMessage(ops, { userId, entity_id, message });
    await ops.dispose();
    return res.json(result);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to add entity message",
      "SUBMISSION_ERROR",
      "APIError:add_entity_message"
    );
  }
});

// GET /submit/:entity_type/:entity_id — Submission status (JSON snapshot); optional guest_access_token query
app.get("/submit/:entity_type/:entity_id", async (req, res) => {
  const entity_id = req.params.entity_id;
  const guest_access_token =
    typeof req.query.guest_access_token === "string" ? req.query.guest_access_token : undefined;
  try {
    const userId = await getAuthenticatedUserId(req, req.query.user_id as string | undefined);
    const { createOperations } = await import("./core/operations.js");
    const { NeotomaServer } = await import("./server.js");
    const server = new NeotomaServer();
    const ops = createOperations({ server, userId });
    const { getEntitySubmissionStatus } =
      await import("./services/entity_submission/submission_service.js");
    const result = await getEntitySubmissionStatus({ ops, entity_id, guest_access_token });
    await ops.dispose();
    return res.json(result);
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to get submission status",
      "SUBMISSION_ERROR",
      "APIError:get_entity_submission_status"
    );
  }
});

// GET /events/stream — SSE for an SSE-mode subscription
app.get("/events/stream", async (req, res) => {
  const subscription_id =
    typeof req.query.subscription_id === "string" ? req.query.subscription_id : "";
  if (!subscription_id) {
    return sendError(res, 400, "VALIDATION_ERROR", "subscription_id query parameter is required");
  }
  try {
    const principal = await resolveRoutePrincipal(req, ["user", "guest"]);
    const { userId, entityIds: guestScope } = await resolveGuestSubscriptionScope(req, principal);
    const { getSubscriptionStatus } =
      await import("./services/subscriptions/subscription_actions.js");
    const { registerSseClient, getRingEntriesAfter, ringHasId } =
      await import("./services/subscriptions/sse_hub.js");
    const { subscriptionMatchesEvent } =
      await import("./services/subscriptions/subscription_types.js");
    const { getEventsAfterSeq, hasDurableCursor } =
      await import("./services/subscriptions/event_log.js");

    const sub = await getSubscriptionStatus({ userId, subscription_id });
    if (
      guestScope !== null &&
      sub &&
      !subscriptionWithinGuestScope(guestScope, sub.watch_entity_ids)
    ) {
      throw new GuestTokenScopeError();
    }
    if (!sub) {
      return sendError(res, 404, "NOT_FOUND", "subscription not found");
    }
    if (!sub.active) {
      return sendError(res, 410, "SUBSCRIPTION_INACTIVE", "subscription is not active");
    }
    if (sub.delivery_method !== "sse") {
      return sendError(
        res,
        400,
        "INVALID_DELIVERY",
        "subscription must use delivery_method sse for this endpoint"
      );
    }

    const guestAccessToken = principal.kind === "guest" ? principal.guestId.accessToken : undefined;
    const authorize = guestAccessToken
      ? async (): Promise<boolean> => {
          let grant: Awaited<ReturnType<typeof validateGuestToken>>;
          try {
            grant = await validateGuestToken(guestAccessToken);
          } catch {
            return false; // records unreadable: stop the stream, never grant
          }
          return (
            grant !== null &&
            grant.entity_ids.length > 0 &&
            subscriptionWithinGuestScope(grant.entity_ids, sub.watch_entity_ids)
          );
        }
      : undefined;

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof (res as { flushHeaders?: () => void }).flushHeaders === "function") {
      (res as { flushHeaders: () => void }).flushHeaders();
    }

    const lastEventIdHeader = req.headers["last-event-id"];
    const lastEventId = Array.isArray(lastEventIdHeader) ? lastEventIdHeader[0] : lastEventIdHeader;

    // Resume strategy (#1464). The event id is the durable monotonic `seq`, so
    // it survives restarts. Resolve resume against, in order:
    //   1. the in-memory ring (hot path, fastest);
    //   2. the durable event log, if the cursor is still within retention but
    //      no longer in the ring (e.g. after a restart or a gap > buffer);
    //   3. a one-time `gap` signal, only when the cursor predates the retained
    //      window — a true unrecoverable gap that requires a full reconcile.
    const writeEvent = (id: string, ev: SubstrateEvent): void => {
      res.write(`id: ${id}\n`);
      res.write(`event: ${ev.event_type}\n`);
      // #2240: a guest stream never carries member write-attribution.
      const payload = principal.kind === "guest" ? redactMemberAttribution(ev) : ev;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    if (lastEventId !== undefined && !ringHasId(lastEventId)) {
      const cursorSeq = Number(lastEventId);
      if (Number.isFinite(cursorSeq) && (await hasDurableCursor(userId, cursorSeq))) {
        // Recoverable from durable storage: replay from the log, paging until
        // drained, then continue from the ring tail for anything newer.
        // Push the subscription's column-backed predicates into SQL so a narrow
        // subscription does not scan the whole user log. Payload-only predicates
        // (entity_type, peer-loop) are still enforced by subscriptionMatchesEvent
        // below — the SQL filter only narrows, never widens.
        const durableFilter = {
          eventTypes: sub.watch_event_types,
          entityIds: sub.watch_entity_ids,
        };
        let after = cursorSeq;
        for (;;) {
          const batch = await getEventsAfterSeq(userId, after, 1000, durableFilter);
          if (batch.length === 0) break;
          for (const d of batch) {
            if (subscriptionMatchesEvent(sub, d.event)) writeEvent(String(d.seq), d.event);
          }
          after = batch[batch.length - 1]!.seq;
          if (batch.length < 1000) break;
        }
      } else {
        // Cursor is gone (older than retention, or never valid): signal the gap
        // so the client reconciles, then resume from the current ring head.
        res.write(`event: gap\n`);
        res.write(
          `data: ${JSON.stringify({
            reason: "cursor_beyond_retention",
            requested_last_event_id: lastEventId,
            message:
              "Requested Last-Event-ID is older than the durable event-log " +
              "retention window (or not a valid cursor). Replaying from the " +
              "current head; reconcile via a full read for gap-free delivery.",
          })}\n\n`
        );
        for (const entry of getRingEntriesAfter(undefined, (ev) =>
          subscriptionMatchesEvent(sub, ev)
        )) {
          writeEvent(entry.id, entry.event);
        }
      }
    } else {
      // Cursor is in the ring (or this is a fresh subscriber): serve from ring.
      for (const entry of getRingEntriesAfter(lastEventId, (ev) =>
        subscriptionMatchesEvent(sub, ev)
      )) {
        writeEvent(entry.id, entry.event);
      }
    }

    const client = {
      userId,
      subscription: sub,
      res,
      lastEventId: lastEventId ?? undefined,
      ...(authorize ? { authorize } : {}),
    };
    const unregister = registerSseClient(client);

    const heartbeat = setInterval(() => {
      void (async () => {
        try {
          if (authorize && !(await authorize())) {
            clearInterval(heartbeat);
            unregister();
            res.end();
            return;
          }
          res.write(`event: ping\ndata: ${JSON.stringify({ t: Date.now() })}\n\n`);
        } catch {
          clearInterval(heartbeat);
          unregister();
          res.end();
        }
      })();
    }, 25_000);

    req.on("close", () => {
      clearInterval(heartbeat);
      unregister();
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to open event stream",
      "SUBSCRIPTION_ERROR",
      "APIError:events_stream"
    );
  }
});

// POST /health_check_snapshots - Check for stale entity snapshots
app.post("/health_check_snapshots", async (req, res) => {
  const schema = z.object({
    auto_fix: z.boolean().optional().default(false),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:health_check_snapshots", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const { auto_fix } = parsed.data;
    // Scoped to the authenticated user, matching the MCP handler.
    const userId = await getAuthenticatedUserId(req, undefined);

    // Query for stale snapshots (observation_count=0 but observations exist)
    const { data: staleSnapshots, error } = await db
      .from("entity_snapshots")
      .select("entity_id, entity_type, observation_count")
      .eq("observation_count", 0)
      .eq("user_id", userId);

    if (error) {
      logError("DbError:health_check_snapshots", req, error);
      return sendError(res, 500, "DB_QUERY_FAILED", error.message);
    }

    // Check if these entities actually have observations
    const staleEntities = [];
    for (const snapshot of staleSnapshots || []) {
      const { data: observations, error: obsError } = await db
        .from("observations")
        .select("id")
        .eq("entity_id", snapshot.entity_id)
        .eq("user_id", userId)
        .limit(1);

      if (!obsError && observations && observations.length > 0) {
        staleEntities.push(snapshot);
      }
    }

    let fixedCount = 0;
    let redirectedCount = 0;
    if (auto_fix && staleEntities.length > 0) {
      // Recompute snapshots for stale entities using observationReducer
      const { observationReducer } = await import("./reducers/observation_reducer.js");
      const { resolveOwnedObservations } = await import("./services/attachment_resolution.js");

      for (const entity of staleEntities) {
        try {
          // #2343: the observations ATTACHED to this entity, resolved through
          // the declared layer, and null when the id is redirected — a
          // tombstone owns no snapshot, so auto-fix must skip it rather than
          // upsert the survivor's snapshot under the tombstone's id.
          // Scoped to the caller, as the MCP handler is.
          const observations = await resolveOwnedObservations(entity.entity_id, userId);
          if (observations === null) {
            redirectedCount++;
            continue;
          }
          if (observations.length === 0) continue;

          // Recompute snapshot
          const newSnapshot = await observationReducer.computeSnapshot(
            entity.entity_id,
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
          console.error(`Failed to fix snapshot for ${entity.entity_id}:`, error);
        }
      }
    }

    logDebug("Success:health_check_snapshots", req, {
      stale_count: staleEntities.length,
      auto_fix,
    });
    return res.json({
      healthy: staleEntities.length === 0,
      message:
        staleEntities.length === 0
          ? "All snapshots healthy"
          : auto_fix
            ? `Found ${staleEntities.length} stale snapshots, fixed ${fixedCount}` +
              (redirectedCount > 0
                ? `, skipped ${redirectedCount} redirected (merged-away) id(s)`
                : "")
            : `Found ${staleEntities.length} stale snapshots`,
      checked: staleSnapshots?.length || 0,
      stale: staleEntities.length,
      fixed: auto_fix ? fixedCount : undefined,
      skipped_redirected: auto_fix ? redirectedCount : undefined,
      stale_snapshots: staleEntities,
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to check snapshot health",
      "DB_QUERY_FAILED",
      "APIError:health_check_snapshots"
    );
  }
});

// POST /recompute_snapshots_by_type - Batch recompute all snapshots for an entity type
app.post("/recompute_snapshots_by_type", async (req, res) => {
  const schema = z.object({
    entity_type: z.string(),
    dry_run: z.boolean().optional().default(false),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    logWarn("ValidationError:recompute_snapshots_by_type", req, {
      issues: parsed.error.issues,
    });
    return sendValidationError(res, parsed.error.issues);
  }

  try {
    const userId = await getAuthenticatedUserId(req);
    const { entity_type, dry_run } = parsed.data;

    const { data: snapshots, error: snapError } = await db
      .from("entity_snapshots")
      .select("entity_id")
      .eq("entity_type", entity_type)
      .eq("user_id", userId);

    if (snapError) {
      logError("DbError:recompute_snapshots_by_type", req, snapError);
      return sendError(res, 500, "DB_QUERY_FAILED", snapError.message);
    }

    const entityIds = (snapshots || []).map((s: { entity_id: string }) => s.entity_id);

    if (dry_run) {
      return res.json({
        entity_type,
        dry_run: true,
        entities_to_recompute: entityIds.length,
        entity_ids: entityIds,
      });
    }

    // Use recomputeSnapshot so that:
    //   - The active schema is loaded and applied (schema-driven canonical_name
    //     and timeline events).
    //   - Embedding preparation, snapshot upsert, and timeline event upsert
    //     all run through the shared pipeline.
    const { recomputeSnapshot } = await import("./services/snapshot_computation.js");
    let recomputed = 0;
    let errors = 0;
    const errorDetails: Array<{ entity_id: string; error: string }> = [];

    for (const entityId of entityIds) {
      try {
        const snapshot = await recomputeSnapshot(entityId, userId);
        if (snapshot) recomputed++;
      } catch (err) {
        errors++;
        errorDetails.push({
          entity_id: entityId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    logDebug("Success:recompute_snapshots_by_type", req, {
      entity_type,
      total: entityIds.length,
      recomputed,
      errors,
    });

    return res.json({
      entity_type,
      total: entityIds.length,
      recomputed,
      errors,
      error_details: errorDetails.length > 0 ? errorDetails : undefined,
    });
  } catch (error) {
    return handleApiError(
      req,
      res,
      error,
      "Failed to recompute snapshots",
      "DB_QUERY_FAILED",
      "APIError:recompute_snapshots_by_type"
    );
  }
});

// ========== End of Phase 0 endpoints ==========

// Chat endpoint removed - violates Application Layer constraint "MUST NOT contain conversational logic"
// Conversational interactions should be externalized to MCP-compatible agents per architecture

function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

/** True if url is a non-local base URL (safe to use as public server in OpenAPI). */
function isNonLocalBaseUrl(url: string): boolean {
  if (!url || !url.startsWith("http")) return false;
  try {
    return !isLocalHostname(new URL(url.replace(/\/$/, "")).hostname);
  } catch {
    return false;
  }
}

/** Request base URL (protocol + host) for import-from-URL; respects X-Forwarded-* when behind a proxy. When the request host is localhost and config.apiBase is set to a non-local URL (e.g. tunnel), use apiBase so the schema lists the public URL. */
function getRequestBaseUrl(req: express.Request): string {
  const forwardedProto = req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const forwardedHost = req.header("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || req.get("host") || "";
  const proto = forwardedProto || req.protocol || "http";
  const fromRequest = host ? `${proto}://${host}`.replace(/\/$/, "") : "";
  if (fromRequest) {
    try {
      const reqHostname = new URL(fromRequest).hostname;
      if (isLocalHostname(reqHostname)) {
        const baseUrl = (config.apiBase || "").replace(/\/$/, "");
        if (isNonLocalBaseUrl(baseUrl)) return baseUrl;
      }
    } catch {
      // use fromRequest
    }
  }
  return fromRequest;
}

/** Filter OpenAPI servers to only those with the same hostname as the request; if none match, use request origin. */
function filterServersToRequestHost(
  spec: { servers?: Array<{ url: string; description?: string }> },
  req: express.Request
): void {
  const requestBase = getRequestBaseUrl(req);
  if (!spec.servers?.length) return;
  let requestHostname: string;
  try {
    requestHostname = requestBase ? new URL(requestBase).hostname : "";
  } catch {
    return;
  }
  if (!requestHostname) return;
  const sameHost = spec.servers.filter((s) => {
    try {
      return new URL(s.url).hostname === requestHostname;
    } catch {
      return false;
    }
  });
  if (sameHost.length > 0) {
    spec.servers = sameHost;
  } else if (requestBase) {
    spec.servers = [{ url: requestBase, description: spec.servers[0]?.description }];
  }
}

/** If the spec still has a local server URL but we have a non-local apiBase (e.g. tunnel), use apiBase so import-from-URL gets the public root. */
function ensureNonLocalServerWhenConfigured(spec: {
  servers?: Array<{ url: string; description?: string }>;
}): void {
  if (!spec.servers?.length) return;
  const baseUrl = (config.apiBase || "").replace(/\/$/, "");
  if (!isNonLocalBaseUrl(baseUrl)) return;
  try {
    const first = new URL(spec.servers[0].url);
    if (isLocalHostname(first.hostname)) {
      spec.servers = [{ url: baseUrl, description: spec.servers[0].description }];
    }
  } catch {
    // leave as-is
  }
}

app.get("/openapi.yaml", (req, res) => {
  const openApiContent = readOpenApiFile();
  const spec = yaml.load(openApiContent) as {
    servers?: Array<{ url: string; description?: string }>;
  };
  filterServersToRequestHost(spec, req);
  ensureNonLocalServerWhenConfigured(spec);
  res.setHeader("Content-Type", "application/yaml");
  res.send(yaml.dump(spec, { lineWidth: -1 }));
});

app.get("/openapi_actions.yaml", (req, res) => {
  const content = readOpenApiActionsFile();
  const spec = yaml.load(content) as { servers?: Array<{ url: string; description?: string }> };
  filterServersToRequestHost(spec, req);
  ensureNonLocalServerWhenConfigured(spec);
  res.setHeader("Content-Type", "application/yaml");
  res.send(yaml.dump(spec, { lineWidth: -1 }));
});

// Documentation routes (FU-301) - must be before SPA fallback
// setupDocumentationRoutes(app); // TODO: Re-enable after implementing routes/documentation.ts

// Content-negotiation SPA fallback (plan ent_1f176dbbe9a39e6bbad27f1f).
//
// Registered LAST so it only matches paths no API route handled. For an
// unmatched GET with Accept: text/html, serves the Inspector shell so the
// SPA's client router can resolve the path. JSON / curl / agent requests
// fall through to the default 404. API-only prefixes (/me, /server-info,
// /sandbox/session, /.well-known/*, /mcp/*, /oauth/*, etc.) are explicitly
// excluded so they never serve HTML even with Accept: text/html.
//
// Mutations (POST/PATCH/DELETE) are not dispatched — only GET / HEAD.
installInspectorSpaFallback(app, runtimeEnv(), logger);

// SPA fallback - serve index.html for non-API routes (must be after all API routes)

/**
 * Emit a boot-time banner naming the resolved sandbox mode. Writes directly
 * to stderr (not via `logger`) so the banner is visible even when log level
 * is set to silent — operators must see refuse-mode warnings on every start.
 */
function emitSandboxBootBanner(
  mode: NeotomaSandboxModeName,
  reason: string,
  shouldRefuseBoot: boolean,
  refusePolicy: "warn" | "enforce",
  productionEnv: boolean
): void {
  // Line construction lives in sandbox_mode.ts (pure, unit-tested). See #1505.
  const lines = buildSandboxBootBannerLines({
    mode,
    reason,
    shouldRefuseBoot,
    refusePolicy,
    productionEnv,
  });
  process.stderr.write(lines.join("\n"));
}

/**
 * Fail the boot if any static route is unreachable because an earlier param
 * route matches it first (issue #2208). Runs after every route registration
 * and before the process binds a port: an unreachable route table is not a
 * runnable state, and a warning is what let `GET /entities/duplicates` ship
 * broken for months.
 */
function assertRouteTableIsReachable(): void {
  assertNoShadowedRoutes(app);
}

/**
 * Resolve the host the HTTP listener should bind to.
 *
 * Defaults to loopback-only (`127.0.0.1`) so a self-hosted instance is never
 * reachable from the LAN unless the operator explicitly opts in. Set
 * `NEOTOMA_HTTP_HOST` (e.g. `0.0.0.0` for a Fly/Docker deployment fronted by
 * its own auth, or a tunnel client) to bind elsewhere. This is the single
 * source of truth for the bind host — `tryListen` passes this value straight
 * to `app.listen`, and the boot-time sandbox-mode resolver below derives its
 * `loopbackBindOnly` signal from the same value, so the two can no longer
 * diverge the way they did prior to #<security-fix> (posture reported
 * loopback while the socket was actually open on all interfaces).
 */
export function resolveHttpBindHost(env: NodeJS.ProcessEnv = runtimeEnv()): string {
  return resolveBindHostFromEnv("NEOTOMA_HTTP_HOST", env);
}

// Re-exported so existing importers of `isLoopbackHost` from this module keep
// working; the implementation lives in `./shared/bind_host.ts`, which the
// standalone MCP WebSocket bridge also uses.
export { isLoopbackHost };

/**
 * Try to bind on a port/host; resolves with server and port, or rejects on
 * error (e.g. EADDRINUSE).
 *
 * This is the actual sink that opens the listening socket, and it is an
 * exported entry point in its own right (not merely an internal helper of
 * `startHTTPServer` below) — so the loopback-only default must live HERE,
 * not only in the sibling caller. Before this fix, `startHTTPServer` was the
 * only thing applying `resolveHttpBindHost()`'s safe default; a caller that
 * invoked `tryListen` directly with a missing/empty host (or `undefined`
 * coming through a loosely-typed call site) fell straight through to
 * `app.listen`, which binds all interfaces when `host` is falsy. That
 * reopened the exact all-interfaces exposure the loopback default exists to
 * close, just via a different entry point. See #<security-fix>.
 */
export function tryListen(
  port: number,
  host?: string | null
): Promise<{ server: ReturnType<express.Express["listen"]>; port: number }> {
  return new Promise((resolve, reject) => {
    const trimmedHost = typeof host === "string" ? host.trim() : "";
    const effectiveHost = trimmedHost.length > 0 ? trimmedHost : resolveHttpBindHost();
    if (effectiveHost.length === 0) {
      // resolveHttpBindHost() itself defaults to "127.0.0.1" and can only
      // return "" if that invariant is broken elsewhere — refuse rather than
      // handing `app.listen` an empty host, which Node treats as "all
      // interfaces" (the same failure mode this whole fix closes).
      reject(
        new Error(
          "tryListen: refusing to bind with an unresolved host (resolveHttpBindHost() " +
            "returned an empty string). Refusing rather than falling through to an " +
            "all-interfaces bind."
        )
      );
      return;
    }
    assertRouteTableIsReachable();
    const server = app.listen(port, effectiveHost, () => {
      // When `port === 0` the OS assigns an ephemeral port. We must report
      // the actually-bound port back to callers (the eval harness's
      // isolated server fixture writes it to NEOTOMA_SESSION_PORT_FILE so
      // the test harness can hit /health). Without this, a port file would
      // contain the literal "0" and the health probe would never connect.
      const addr = server.address();
      const boundPort =
        addr && typeof addr === "object" && typeof addr.port === "number" ? addr.port : port;

      // Extend keep-alive so MCP SSE streams and long-lived Inspector
      // connections survive behind reverse proxies (Cloudflare Tunnel,
      // ngrok, etc.). Node 18+ defaults keepAliveTimeout to 5 s, which is
      // shorter than most proxy idle timeouts (60–300 s) and causes the
      // proxy to receive a TCP RST mid-stream, triggering a 502/reconnect
      // cycle that looks like "bearer token expired." headersTimeout must
      // exceed keepAliveTimeout to avoid a Node bug where the socket is
      // closed before the headers timeout fires.
      // Both values are configurable via env vars (milliseconds).
      server.keepAliveTimeout = parseInt(runtimeEnv().NEOTOMA_KEEPALIVE_TIMEOUT_MS ?? "120000", 10);
      server.headersTimeout = parseInt(runtimeEnv().NEOTOMA_HEADERS_TIMEOUT_MS ?? "125000", 10);

      resolve({ server, port: boundPort });
    });
    server.once("error", (err: NodeJS.ErrnoException) => {
      server.close();
      reject(err);
    });
  });
}

// Export function to start HTTP server (called explicitly, not on import)
export async function startHTTPServer() {
  // The read log writes to standard output only in the HTTP server process
  // (src/services/read_log.ts); the stdio MCP transport never installs it.
  if (readLogEnabled(runtimeEnv().NEOTOMA_ACCESS_LOG)) installHttpReadLogWriter();
  // Stronger AAuth Admission plan: capabilities now live on agent_grant
  // entities. If the legacy NEOTOMA_AGENT_CAPABILITIES_* env vars are
  // still set, fail fast with a structured pointer to the migration
  // command. See docs/subsystems/agent_attribution_integration.md.
  const { assertNoLegacyCapabilityEnv, LegacyAgentCapabilityEnvError, announceAgentRetrieveMode } =
    await import("./services/agent_capabilities.js");
  announceAgentRetrieveMode();
  try {
    assertNoLegacyCapabilityEnv();
  } catch (err) {
    if (err instanceof LegacyAgentCapabilityEnvError) {
      logger.error(
        JSON.stringify({
          event: "boot_failed_legacy_agent_capabilities_env",
          variables: err.variables,
          migration_command: err.migrationCommand,
          message: err.message,
        })
      );
      throw err;
    }
    throw err;
  }

  // Report the bearer handover slot (NEOTOMA_BEARER_TOKEN_PREVIOUS) at boot,
  // so a misconfigured slot is loud at startup rather than at the first
  // consumer's 401. Fail-closed parsing lives in services/bearer_slots.ts.
  announceBearerHandoverStatus();

  // Initialize encryption service
  await initServerKeys();

  // Seed the built-in schema registry from ENTITY_SCHEMAS (issue #1968).
  //
  // Runs FIRST among the boot-time seeders so an unseeded instance has its
  // core types registered before the service-specific seeders below extend
  // them. `loadActiveSchema` is DB-only with no code fallback, so without this
  // a fresh instance silently loses store-time auto-linking. Seeding here (as
  // opposed to only in a Fly `release_command` or the RC redeploy script)
  // covers every deploy path, including ones not yet written.
  //
  // Strictly additive: entity types that already have an active global schema
  // are left untouched, so an operator's custom schema is never reverted.
  try {
    const { seedSchemaRegistryIfEmpty } = await import("./services/schema_registry_bootstrap.js");
    const summary = await seedSchemaRegistryIfEmpty();
    if (summary.registered.length > 0) {
      logger.info(
        `[SchemaRegistry] registry empty for ${summary.registered.length} type(s) → seeding: ` +
          `${summary.registered.join(", ")} (preserved ${summary.preserved.length} existing)`
      );
    } else {
      logger.info(
        `[SchemaRegistry] all ${summary.preserved.length} built-in schema(s) already registered; nothing to seed`
      );
    }
    if (summary.failed.length > 0) {
      logger.warn(
        `[SchemaRegistry] ${summary.failed.length} schema(s) failed to seed: ` +
          summary.failed.map((f) => `${f.entity_type} (${f.error})`).join("; ")
      );
    }
  } catch (err) {
    // Never block boot — a briefly-unavailable DB must not stop the server.
    logger.warn(`[SchemaRegistry] failed to seed built-in schemas: ${(err as Error).message}`);
  }

  // Seed the built-in relationship-type vocabulary (#1972 / G25).
  //
  // Runs immediately after the entity-schema seeder and BEFORE any request can
  // be served, because `relationshipsService.createRelationship` now validates
  // against this registry: an unseeded instance would refuse every edge,
  // including PART_OF. Strictly additive — a type with any existing effective
  // registration is left untouched, so an operator's deliberate registration
  // or deregistration survives a redeploy.
  try {
    const { seedBuiltInRelationshipTypes } =
      await import("./services/relationship_types/seed_registry.js");
    const summary = await seedBuiltInRelationshipTypes();
    if (summary.registered.length > 0) {
      logger.info(
        `[RelationshipTypes] seeded ${summary.registered.length} built-in type(s): ` +
          `${summary.registered.join(", ")} (preserved ${summary.preserved.length} existing)`
      );
    } else {
      logger.info(
        `[RelationshipTypes] all ${summary.preserved.length} built-in relationship type(s) ` +
          `already registered; nothing to seed`
      );
    }
    if (summary.failed.length > 0) {
      logger.warn(
        `[RelationshipTypes] ${summary.failed.length} type(s) failed to seed: ` +
          summary.failed.map((f) => `${f.relationship_type} (${f.error})`).join("; ")
      );
    }
  } catch (err) {
    logger.warn(
      `[RelationshipTypes] failed to seed built-in relationship types: ${(err as Error).message}`
    );
  }

  // Seed `issue` schema for the GitHub Issues integration.
  try {
    const { seedIssueSchema } = await import("./services/issues/seed_schema.js");
    await seedIssueSchema();
    logger.info("[Issues] issue schema seeded");
  } catch (err) {
    logger.warn(`[Issues] failed to seed issue schema: ${(err as Error).message}`);
  }

  // Seed generic `plan` schema (harness-authored plans, issue-resolution plans, ad-hoc agent plans).
  try {
    const { seedPlanSchema } = await import("./services/plans/seed_schema.js");
    await seedPlanSchema();
    logger.info("[Plans] plan schema seeded");
  } catch (err) {
    logger.warn(`[Plans] failed to seed plan schema: ${(err as Error).message}`);
  }

  // Seed `agent_session` + `session_transcript` schemas (transcript ingest).
  try {
    const { seedSessionSchemas } = await import("./services/sessions/seed_schema.js");
    await seedSessionSchemas();
    logger.info("[Sessions] agent_session + session_transcript schemas seeded");
  } catch (err) {
    logger.warn(`[Sessions] failed to seed session schemas: ${(err as Error).message}`);
  }

  // Seed `skill` schema (harness-mirrored skills, slash-command palette).
  try {
    const { seedSkillSchema } = await import("./services/skills/seed_schema.js");
    await seedSkillSchema();
    logger.info("[Skills] skill schema seeded");
  } catch (err) {
    logger.warn(`[Skills] failed to seed skill schema: ${(err as Error).message}`);
  }

  try {
    const { seedSubscriptionSchema } = await import("./services/subscriptions/seed_schema.js");
    await seedSubscriptionSchema();
    logger.info("[Subscriptions] subscription schema seeded");
  } catch (err) {
    logger.warn(`[Subscriptions] failed to seed subscription schema: ${(err as Error).message}`);
  }

  try {
    const { seedSubmissionDefaults } =
      await import("./services/entity_submission/seed_submission_defaults.js");
    await seedSubmissionDefaults();
    logger.info("[entity_submission] submission_config schema bootstrap complete");
  } catch (err) {
    logger.warn(
      `[entity_submission] failed submission_config schema bootstrap: ${(err as Error).message}`
    );
  }

  try {
    const { seedPeerConfigSchema } = await import("./services/sync/seed_peer_schema.js");
    await seedPeerConfigSchema();
    logger.info("[sync] peer_config schema seeded");
  } catch (err) {
    logger.warn(`[sync] failed to seed peer_config schema: ${(err as Error).message}`);
  }

  // Sandbox mode: ensure the `sandbox_abuse_report` entity type is registered
  // before any report comes in so forwarded records can attach cleanly to the
  // entity graph. Non-sandbox deployments still benefit from having the schema
  // available in case operators run a self-hosted abuse form.
  if (isSandboxMode()) {
    try {
      const { seedSandboxAbuseReportSchema } = await import("./services/sandbox/seed_schema.js");
      await seedSandboxAbuseReportSchema();
      logger.info("[Sandbox] sandbox_abuse_report schema seeded");
    } catch (err) {
      logger.warn(
        `[Sandbox] failed to seed sandbox_abuse_report schema: ${(err as Error).message}`
      );
    }
  }

  // ----------------------------------------------------------------------
  // Sandbox mode banner (plan ent_b4958d038bd41e8694fe0aef Phase 2).
  //
  // Resolve the effective sandbox mode at boot and emit a banner. The
  // resolver is informational in this first cut: when refusePolicy=warn
  // (default), a `refuse` verdict logs a loud advisory pointer but does
  // not halt boot. Set NEOTOMA_REFUSE_MODE=enforce to make the refuse
  // verdict abort startup with a non-zero exit code.
  //
  // The `authConfigured` signal is conservative: the in-memory public-key
  // registry starts empty (keys register on first verified request), so
  // boot-time we can only observe explicit operator signals
  // (NEOTOMA_REQUIRE_AUTH=1). Future operator-config integration can
  // extend this without changing the resolver shape.
  //
  // The bind topology is interpreted from the host the listener will actually
  // use. `resolveHttpBindHost()` defaults to `127.0.0.1` and is the SAME
  // function `tryListen` below passes to `app.listen` — so this posture
  // check can no longer drift from the real socket the way it did when this
  // env var was read here but never forwarded to `listen()`. Operators who
  // need LAN/tunnel reachability set NEOTOMA_HTTP_HOST=0.0.0.0 (or another
  // explicit non-loopback host) as a deliberate opt-in; the actual bound
  // address is re-verified against this value right after bind (see the
  // `tryListen` call site below) and a mismatch is logged loudly rather than
  // trusted silently.
  // ----------------------------------------------------------------------
  try {
    const intendedHost = resolveHttpBindHost();
    const loopbackBindOnly = isLoopbackHost(intendedHost);
    const productionEnv = isProductionEnvironment();
    const authConfigured = (runtimeEnv().NEOTOMA_REQUIRE_AUTH ?? "").trim() === "1";
    const refusePolicy = resolveRefusePolicy();
    const forceMode = resolveForceMode();
    // Hard-reject FORCE_MODE in production envs. The resolver itself ignores
    // the override under productionEnv, but a misconfigured deploy that sets
    // both NEOTOMA_ENV=production AND NEOTOMA_FORCE_MODE is almost certainly
    // a mistake — refuse boot rather than silently dropping the override.
    if (forceMode && productionEnv) {
      process.stderr.write(
        `\n[neotoma] FATAL: NEOTOMA_FORCE_MODE=${forceMode} is set but NEOTOMA_ENV=production. ` +
          `The force-mode override is a dev-only affordance and is not honored in production. ` +
          `Unset NEOTOMA_FORCE_MODE or change NEOTOMA_ENV. Exit code 1.\n\n`
      );
      process.exit(1);
    }
    if (forceMode) {
      process.stderr.write(
        `\n[neotoma] WARNING: NEOTOMA_FORCE_MODE=${forceMode} is active. ` +
          `This is a dev-only override; it bypasses the normal mode resolution.\n\n`
      );
    }
    const verdict = resolveSandboxMode({
      authConfigured,
      loopbackBindOnly,
      productionEnv,
      hostedSandboxEnabled: isSandboxMode(),
      refusePolicy,
      forceMode,
    });
    _resolvedServerMode = verdict.mode;
    emitSandboxBootBanner(
      verdict.mode,
      verdict.reason,
      verdict.shouldRefuseBoot,
      refusePolicy,
      productionEnv
    );
    if (verdict.shouldRefuseBoot) {
      // Refuse mode + enforce policy: hard exit. The banner above already
      // explains the why; do not start the listener.
      process.exit(1);
    }
    if (verdict.mode === "local_sandbox") {
      // Activate per-install sandbox principal. From this point forward,
      // unauthenticated local requests resolve to the fingerprinted sandbox
      // user rather than the shared nil-UUID LOCAL_DEV_USER_ID fallback.
      _localSandboxActive = true;
      try {
        const sandboxUser = await ensureLocalSandboxUser();
        logger.info(`[sandbox_mode] local_sandbox principal provisioned: ${sandboxUser.id}`);
      } catch (err) {
        // DB may not be initialised yet on very first boot; the principal will
        // be provisioned lazily on the first request. Do not block startup.
        logger.warn(
          `[sandbox_mode] eager sandbox principal provisioning failed (will retry on first request): ${(err as Error).message}`
        );
      }
    }
  } catch (err) {
    // This catch spans the WHOLE pre-bind sandbox-mode resolution, not just
    // banner emission (the comment used to say only "banner emission" — the
    // try-block above actually resolves the posture, decides shouldRefuseBoot,
    // and can process.exit(1)). If resolution itself throws, the posture was
    // NEVER determined at all: `_resolvedServerMode` is still whatever it was
    // before this boot (typically `null`), so proceeding here means starting
    // a listener with an unknown safety posture. Fail closed on that under
    // `enforce`, since "we could not tell" carries the same risk as "refuse".
    // Under `warn` (default), stay loud but non-fatal like every other
    // refuse+warn path in this file — untested self-host configs must not be
    // locked out by an unrelated resolution error.
    logger.warn(
      `[sandbox_mode] pre-bind posture resolution failed (mode is UNRESOLVED, not assumed safe): ${(err as Error).message}`
    );
    if (resolveRefusePolicy() === "enforce") {
      process.stderr.write(
        `\n[neotoma] FATAL: sandbox-mode posture could not be resolved before bind ` +
          `(${(err as Error).message}) and NEOTOMA_REFUSE_MODE=enforce. Refusing to start ` +
          `with an unknown safety posture. Exit code 1.\n\n`
      );
      process.exit(1);
    }
  }

  const httpPortEnv = runtimeEnv().NEOTOMA_HTTP_PORT || runtimeEnv().HTTP_PORT;
  const basePort = httpPortEnv ? parseInt(httpPortEnv, 10) : config.httpPort || 3080;
  const portFile = runtimeEnv().NEOTOMA_SESSION_PORT_FILE;
  const maxTries = 20;
  // basePort === 0 means OS-assigned ephemeral port; retrying on EADDRINUSE
  // makes no sense (and would try port 1, 2, ...). The eval harness uses
  // ephemeral ports to avoid colliding with the operator's dev server.
  const triesLimit = basePort === 0 ? 1 : maxTries;

  const bindHost = resolveHttpBindHost();

  for (let offset = 0; offset < triesLimit; offset++) {
    const port = basePort + offset;
    try {
      const { server, port: boundPort } = await tryListen(port, bindHost);

      // Re-derive the sandbox-mode posture from the ACTUAL bound address
      // rather than trusting the pre-bind intent above. `server.address()`
      // is only available after `listen` resolves, which is why the earlier
      // banner emission (needed pre-bind so `refuse`+`enforce` can abort
      // before the socket opens) uses `resolveHttpBindHost()` intent instead.
      // Both now read the same source of truth, so they should always agree;
      // this check exists to catch the rare case where Node's own address
      // normalization (e.g. IPv6 mapping) makes the bound address disagree
      // with the requested host, so the reported posture never silently
      // outlives the reality it describes.
      //
      // Unlike the pre-bind check, the socket is ALREADY OPEN here. A
      // `refuse`+`enforce` verdict discovered at this point must still stop
      // the process from serving — the fix is not "log it", it is "close the
      // socket, then exit" so nothing else in this function can proceed to
      // register the port file / log "listening" / accept a connection.
      let refuseAfterBind: { reason: string } | null = null;
      try {
        const boundHost = extractBoundHost(server.address());
        const decision = decidePostureReconciliation({
          boundHost,
          intendedHost: bindHost,
          refusePolicy: resolveRefusePolicy(),
          isLoopbackHost,
          resolve: (loopbackBindOnly) =>
            resolveSandboxMode({
              authConfigured: (runtimeEnv().NEOTOMA_REQUIRE_AUTH ?? "").trim() === "1",
              loopbackBindOnly,
              productionEnv:
                (runtimeEnv().NEOTOMA_ENV || "development").trim().toLowerCase() === "production" ||
                (runtimeEnv().NEOTOMA_ENV || "").trim().toLowerCase() === "prod",
              hostedSandboxEnabled: isSandboxMode(),
              refusePolicy: resolveRefusePolicy(),
              forceMode: resolveForceMode(),
            }),
        });
        if (decision.verdict) {
          _resolvedServerMode = decision.verdict.mode;
        }
        if (decision.shouldRefuseAndClose) {
          logger.error(`[sandbox_mode] ${decision.reason}`);
          refuseAfterBind = { reason: decision.reason };
        } else if (decision.reason !== "bound host matches intended posture") {
          logger.warn(`[sandbox_mode] ${decision.reason}`);
        }
      } catch (err) {
        // The posture could not be re-derived AT ALL after bind — this is
        // "unknown", not "safe". Under `enforce`, unknown must not be
        // allowed to keep serving on an already-open socket; under `warn`,
        // stay loud but non-fatal like the resolver's own refuse+warn path.
        const message = `post-bind posture reconciliation failed (posture is UNKNOWN, not assumed safe): ${(err as Error).message}`;
        logger.error(`[sandbox_mode] ${message}`);
        if (resolveRefusePolicy() === "enforce") {
          refuseAfterBind = { reason: message };
        }
      }

      if (refuseAfterBind) {
        process.stderr.write(
          `\n[neotoma] FATAL: ${refuseAfterBind.reason}\n` +
            `[neotoma] NEOTOMA_REFUSE_MODE=enforce — closing the listening socket and exiting. ` +
            `Exit code 1.\n\n`
        );
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        process.exit(1);
      }

      if (portFile) {
        fs.writeFileSync(portFile, String(boundPort), "utf-8");
      }
      // eslint-disable-next-line no-console
      console.log(`HTTP Actions listening on :${boundPort}`);
      // The bind host alone decides here (flag blanked): a non-loopback bind
      // keeps the outbound host guard on whatever NEOTOMA_HOSTED_MODE says.
      if (isOutboundHostGuardEnabled({ ...runtimeEnv(), NEOTOMA_HOSTED_MODE: "" })) {
        logger.info(
          "[outbound_host_guard] on because NEOTOMA_HTTP_HOST is not loopback; caller-supplied outbound URLs to private hosts are refused"
        );
      }
      if (runtimeEnv().NODE_ENV !== "test") {
        writeLocalHttpPortFile(config.projectRoot, boundPort, config.environment);
      }

      // Start background OAuth state cleanup job
      import("./services/mcp_oauth.js").then((oauth) => {
        oauth.startStateCleanupJob();
      });
      const subscriptionBridge =
        await import("./services/subscriptions/install_subscription_bridge.js");
      subscriptionBridge.installSubscriptionBridge();
      logger.info("[Subscriptions] substrate event bridge installed");
      // Fill entity_snapshots.search_text for existing rows, throttled, in the
      // background. Off unless NEOTOMA_SEARCH_TEXT_BACKFILL is on.
      import("./services/entity_search_text_backfill.js")
        .then((backfill) => backfill.startEntitySearchTextBackfillIfEnabled())
        .catch((error: unknown) => {
          logger.warn(
            `[search_text_backfill] not started: ${error instanceof Error ? error.message : String(error)}`
          );
        });
      return { server, port: boundPort };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EADDRINUSE" && offset < triesLimit - 1) {
        continue;
      }
      throw err;
    }
  }
}

/**
 * Structured, best-effort snapshot of the reader pool for the abandoned-abort
 * diagnostic below (#2483). `peekCachedDb()` never opens a connection and
 * `readerPoolStats()` is an `@internal` method that only the worker-hosted
 * (`libsql`) backend implements — duck-typed rather than imported by type, so
 * a backend without it (or not yet opened) degrades to `null` instead of
 * throwing from inside a crash handler.
 */
function readerPoolSnapshotForDiagnostics(): unknown {
  try {
    const current = peekCachedDb() as { readerPoolStats?: () => unknown } | null;
    if (current && typeof current.readerPoolStats === "function") {
      return current.readerPoolStats();
    }
  } catch {
    // Diagnostics must never themselves throw or mask the original error.
  }
  return null;
}

/**
 * Handle an unhandled promise rejection, narrowly for the abandoned-read abort
 * that crash-looped hosted Neotoma on 2026-09-23 (#2483).
 *
 * `guardAbandonedRead` (worker_file_database.ts) attaches a no-op `.catch()`
 * to every read on the reader pool so a caller who is still listening keeps
 * getting the real rejection while an abandoned one cannot become unhandled.
 * That guard is provably complete for every read reachable through
 * `WorkerStatement` — the prior investigation on #2483 traced every read path
 * to it and found no fire-and-forget read outside the pattern — but the
 * production trace shows an unhandled `WorkerDbAbortError` reaching here
 * anyway, so some path derives a promise the guard never sees (`dispatchRead`,
 * added by #2338, is the leading suspect per that investigation).
 *
 * Because the leaking path is unknown, this contains the SYMPTOM rather than
 * the cause: log everything needed to find it, and let the process live,
 * WITHOUT widening the class of error this applies to. `instanceof` (not a
 * message-substring match) keeps the scope to exactly the one error type this
 * incident is about — any other unhandled rejection falls through to `handler`
 * unchanged and exits exactly as it does today. This is deliberately NOT a
 * general `unhandledRejection` policy: a corrupt migration or an OOM must
 * still crash the process, as the guard's own doc comment says.
 *
 * Returns true when it handled (and thus suppressed) the rejection, so the
 * caller can decide whether to fall through to prior behavior — kept as a
 * plain function, rather than registering its own `process.on` listener, so
 * it composes with whatever the process already does for every other
 * rejection instead of racing a second competing handler.
 */
export function handleAbandonedAbortRejection(reason: unknown): boolean {
  if (!(reason instanceof WorkerDbAbortError)) return false;
  try {
    logger.error("[neotoma] unhandled WorkerDbAbortError contained (#2483)", {
      name: reason.name,
      message: reason.message,
      stack: reason.stack,
      cause: (reason as { cause?: unknown }).cause,
      readerPoolStats: readerPoolSnapshotForDiagnostics(),
      uptimeSeconds: process.uptime(),
    });
  } catch {
    // A diagnostics failure must never re-throw and must never prevent
    // suppressing the rejection below — that would recreate the exact crash
    // this handler exists to contain.
  }
  return true;
}

/**
 * Registers the process-wide containment for the #2483 abandoned-abort
 * crash: the `unhandledRejection` listener that suppresses an unhandled
 * `WorkerDbAbortError` (delegating to `handleAbandonedAbortRejection`) and
 * exits exactly as before for anything else, plus the raised stack trace
 * limit that makes the resulting diagnostic useful.
 *
 * Pulled into its own exported function, called from exactly one production
 * call site below, so a regression test can prove that call site is load
 * bearing: deleting it (while leaving this function's body untouched) must
 * turn the regression suite red, because nothing would register the
 * listener a real boot of this module performs. A test that instead called
 * this function directly would keep passing even if the production call
 * site were deleted, which is the exact gap #2483's QA review found.
 */
export function installAbandonedAbortContainment(): void {
  // Raised early, before anything can reject, so the NEXT occurrence of the
  // #2483 abort (or any other unhandled rejection) carries async frames past
  // the immediate `onAbort` callsite instead of the default 10. `onAbort`
  // (worker_file_database.ts) fires from an AbortSignal listener, which is
  // itself an async boundary — Node's default limit reliably truncates the
  // trace right at the point that matters, i.e. what SCHEDULED the abort.
  // 100 is generous relative to the default without being unbounded: V8
  // captures the stack only when an Error is actually constructed, so the
  // steady-state cost of a higher ceiling is paid exclusively on the rare
  // path that already logs a full event, not on every request.
  Error.stackTraceLimit = 100;

  // Node's default since v15 is `--unhandled-rejections=throw`: an unhandled
  // rejection is thrown as an uncaught exception, which crashes the process
  // exactly like the SIGABRT paths above. Nothing in this repo's Dockerfile,
  // fly.toml, or package.json start scripts overrides that flag, so
  // production runs under the default — this handler has to actually
  // suppress the crash for the one error type it targets, not merely observe
  // it, or the #2483 crash-loop continues unabated under this exact
  // configuration. Registered before `beforeExit`/`exit`/signal diagnostics
  // below so it is the first listener the event reaches; Node invokes every
  // `unhandledRejection` listener the same way regardless of order, but
  // ordering it first keeps the two related diagnostics adjacent in the
  // module's control flow.
  process.on("unhandledRejection", (reason) => {
    if (handleAbandonedAbortRejection(reason)) return;
    // Not the guarded error type: preserve today's behavior exactly. Node has
    // no supported way to "re-throw" an unhandled rejection from inside a
    // listener — once ANY listener is registered, Node considers the event
    // handled and will not also invoke its default `--unhandled-rejections`
    // behavior — so the equivalent is done explicitly: log it the way the
    // default handler would and exit non-zero, matching the crash this
    // process would otherwise have had.
    console.error("[neotoma] unhandled rejection (not contained):", reason);
    appendCrashRecord("unhandled_rejection", 1, reason, readPackageVersion());
    process.exit(1);
  });
}

// Only auto-start if not disabled AND if this is the main module
const isMainModule = import.meta.url === `file://${process.argv[1]}`;
if (runtimeEnv().NEOTOMA_ACTIONS_DISABLE_AUTOSTART !== "1" && isMainModule) {
  installAbandonedAbortContainment();

  process.on("uncaughtExceptionMonitor", (error) => {
    appendCrashRecord("uncaught_exception", 1, error, readPackageVersion());
  });

  // Exit diagnostics. A long-running server should never reach `beforeExit`:
  // that event only fires when the event loop has drained, i.e. nothing is
  // left holding the process open. In production this happened silently and
  // repeatedly — the process exited with code 0 every ~12 minutes with no
  // error and no signal, and because the exit was CLEAN the platform read it
  // as success and declined to restart, turning it into an outage
  // (neotoma#2094).
  //
  // Logging the active resources at that moment names what the loop was (and
  // was no longer) waiting on, which is the one piece of evidence needed to
  // find the handle that stops holding the server up. `exit` is logged too so
  // the code and reason are attributable even when the cause is external.
  process.on("beforeExit", (code) => {
    let resources: string[] = [];
    try {
      const getResources = (process as unknown as { getActiveResourcesInfo?: () => string[] })
        .getActiveResourcesInfo;
      if (typeof getResources === "function") resources = getResources.call(process);
    } catch {
      /* diagnostics must never themselves throw */
    }
    console.error(
      `[neotoma] beforeExit code=${code} — event loop drained; a long-running ` +
        `server should not reach here. activeResources=${JSON.stringify(resources)} ` +
        `uptime=${process.uptime().toFixed(1)}s`
    );
  });

  process.on("exit", (code) => {
    console.error(`[neotoma] exit code=${code} uptime=${process.uptime().toFixed(1)}s`);
    if (code !== 0) appendCrashRecord("exit", code, undefined, readPackageVersion());
  });

  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => {
      console.error(`[neotoma] received ${sig} uptime=${process.uptime().toFixed(1)}s`);
      process.exit(0);
    });
  }

  // Test-only escape hatch, inert in production: both env vars are never set
  // outside tests/integration/unhandled_abandoned_abort_containment.test.ts.
  // That suite needs to run THIS module as the real entrypoint — so
  // `installAbandonedAbortContainment()` above is invoked from the actual
  // production call site rather than called directly by the test — without
  // paying for a full HTTP/DB/migration boot on every case. Everything above
  // this line (containment install, stack trace limit, exit diagnostics,
  // signal handlers) runs identically to production; only the HTTP server
  // boot itself is skipped, and control is handed to a test-owned module
  // (never a repo file — the test writes it to a temp dir) that drives the
  // rest of the scenario. `actions.ts` itself stays test-agnostic: it knows
  // only "run whatever module I was pointed at", not anything about faults
  // or DB checks.
  //
  // Security review (Falco, PLAUSIBLE code_injection/test_escape_hatch,
  // #2484): an ungated `import()` of an env-supplied path at boot is a real
  // surface if an attacker can influence env vars — often already a stronger
  // position, but not one to widen further. Narrowed here rather than left
  // open: refuses when `NODE_ENV === "production"`, and the imported path
  // must resolve inside this repo's `node_modules/` under the exact prefix
  // the test's `entryDir` uses, so only a file the test itself just wrote
  // can be loaded — not an arbitrary path an attacker-controlled env could
  // otherwise point at.
  //
  // Follow-up hardening (Falco security run 1, #2484 CONFIRMED [BLOCKING]
  // path_traversal/guard_bypass): the containment checks below used to run
  // on `path.resolve(testModule)`, a lexical filesystem path, while the
  // actual load used `import(resolved)`, which the ESM loader parses as a
  // URL. A percent-encoded `..` segment, or a `?`/`#` delimiter, survives
  // `path.resolve()` unchanged but is interpreted differently by the URL
  // parser — so a crafted string could pass both checks yet load a
  // different file than the one checked. Fixed by resolving through
  // `fs.realpathSync` BEFORE either check (which also collapses a symlink
  // to its real target — Falco security run 2, [NON-BLOCKING]
  // test_escape_hatch symlink bypass) and then importing via
  // `pathToFileURL(realResolved).href`, so the loader receives the exact
  // canonical path the guard just checked — not a second, independently
  // parsed interpretation of the original string.
  if (runtimeEnv().NEOTOMA_ACTIONS_SKIP_HTTP_SERVER_FOR_TEST === "1") {
    const testModule = runtimeEnv().NEOTOMA_ACTIONS_TEST_FOLLOWUP_MODULE;
    const allowedTestModuleDir = path.join(process.cwd(), "node_modules");
    const allowedTestModulePrefix = ".neotoma-abort-contain-test-";
    if (testModule && runtimeEnv().NODE_ENV === "production") {
      console.error(
        "[neotoma] NEOTOMA_ACTIONS_TEST_FOLLOWUP_MODULE is set but NODE_ENV=production; refusing to import it."
      );
      process.exit(1);
    } else if (testModule) {
      let realResolved: string;
      let realAllowedTestModuleDir: string;
      try {
        // realpathSync resolves symlinks AND collapses any `..`/`.`
        // segments, encoded or not, to their actual filesystem target —
        // this is what makes the check below canonical rather than
        // lexical. It throws if the path (or the allowed dir) doesn't
        // exist, which is itself a legitimate refusal: a module that
        // isn't really there under the allowed prefix cannot be the
        // test's own freshly-written file.
        realResolved = fs.realpathSync(path.resolve(testModule));
        realAllowedTestModuleDir = fs.realpathSync(allowedTestModuleDir);
      } catch (err) {
        console.error(
          `[neotoma] NEOTOMA_ACTIONS_TEST_FOLLOWUP_MODULE (${testModule}) could not be resolved ` +
            `to a real path; refusing to import it. (${err instanceof Error ? err.message : String(err)})`
        );
        process.exit(1);
        throw err;
      }
      const relative = path.relative(realAllowedTestModuleDir, realResolved);
      const isUnderAllowedDir = !relative.startsWith("..") && !path.isAbsolute(relative);
      const dirName = path.basename(path.dirname(realResolved));
      const isAllowedPrefix = dirName.startsWith(allowedTestModulePrefix);
      if (!isUnderAllowedDir || !isAllowedPrefix) {
        console.error(
          `[neotoma] NEOTOMA_ACTIONS_TEST_FOLLOWUP_MODULE (${realResolved}) is outside the ` +
            `allowed test entry directory (${realAllowedTestModuleDir}/${allowedTestModulePrefix}*); refusing to import it.`
        );
        process.exit(1);
      } else {
        // Import the SAME canonical path that was just checked, as a file
        // URL rather than a second, independently-parsed string — this is
        // what closes the percent-encoding / `?` / `#` bypass above.
        import(pathToFileURL(realResolved).href).catch((err) => {
          console.error("[neotoma] test follow-up module failed:", err);
          process.exit(1);
        });
      }
    }
  } else {
    startHTTPServer().catch((err) => {
      console.error("Failed to start HTTP server:", err);
      process.exit(1);
    });
  }
}
