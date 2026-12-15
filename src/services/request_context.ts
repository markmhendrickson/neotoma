/**
 * Async request-scoped context for Neotoma write-path attribution.
 *
 * The MCP `/mcp` endpoint receives AAuth-verified requests plus OAuth /
 * `clientInfo` fallback data, but writes happen deep inside services
 * (observation_storage, relationships, timeline_events, …) that live many
 * call frames below the HTTP handler. Passing an `AgentIdentity` through
 * every function signature would touch dozens of files; an
 * {@link AsyncLocalStorage} store propagates the same information without
 * any plumbing at call sites.
 *
 * Contract:
 * - The HTTP transport handler wraps each request in
 *   {@link runWithRequestContext} *before* dispatching into the MCP server.
 * - Stdio transport does not set a context; write-path services treat the
 *   absence of context the same as "anonymous / CLI-local" attribution.
 * - Nested writes inherit the outer context (which is exactly what we want:
 *   a single store_structured call that writes sources + observations +
 *   relationships should stamp them all with the same attribution).
 */

import { AsyncLocalStorage } from "node:async_hooks";

import type {
  AgentIdentity,
  AttributionDecisionDiagnostics,
  AttributionProvenance,
  AuthenticatedPrincipal,
  ExternalActor,
} from "../crypto/agent_identity.js";
import { toAttributionProvenance } from "../crypto/agent_identity.js";
import type { AAuthAdmissionContext } from "./protected_entity_types.js";
import type { McpLookupTiming } from "./mcp_lookup_timing.js";

export interface RequestContext {
  /** Resolved agent identity, or null when we have nothing to attribute. */
  agentIdentity: AgentIdentity | null;
  /**
   * Diagnostic decision captured by the AAuth middleware (signature-side
   * only). Consumed by `get_session_identity` so the MCP tool mirrors the
   * same shape `/session` returns. Optional: absent on stdio / CLI paths.
   */
  attributionDecision?: AttributionDecisionDiagnostics | null;
  /**
   * Result of the AAuth admission service for this request, when the
   * AAuth identity matched (or failed to match) an `agent_grant` entity.
   * Used by the protected-entity-types guard to decide whether an
   * admitted agent may mutate governance state. Absent on requests that
   * did not pass through admission (e.g. unsigned local stdio, public
   * discovery routes).
   */
  aauthAdmission?: AAuthAdmissionContext | null;
  /**
   * External actor (e.g. GitHub user) that authored the upstream artifact
   * being ingested. Stamped into `observations.provenance.external_actor`
   * alongside — but distinct from — the AAuth agent identity.
   */
  externalActor?: ExternalActor | null;
  /**
   * Domain-specific HTTP routes may validate a guest-facing submission and then
   * perform internal bookkeeping writes (for example, an issue conversation
   * thread). Those internal writes keep attribution but should not require the
   * guest to have direct generic `/store` access to every bookkeeping type.
   */
  bypassGuestStoreAccessPolicy?: boolean;
  /**
   * Connection id resolved by the `/mcp` HTTP gate for this request: a
   * development identity the gate assigned or admitted, a connection id it
   * validated, or `null` when the gate resolved none. The MCP server reads
   * this, never the request's own `X-Connection-Id` header, so a
   * connection-id-derived identity always matches the gate's decision.
   * Absent outside the `/mcp` HTTP route (stdio, REST).
   */
  mcpConnectionId?: string | null;
  /** Private timing state for one eligible legacy MCP HTTP lookup. */
  mcpLookupTiming?: McpLookupTiming;
  /**
   * The signed-in member whose session this request runs under (#2240),
   * resolved by the auth layer from a verified sign-in recorded on the OAuth
   * connection row, as their per-instance attribution id. Stamped into write
   * provenance as `authenticated_actor_id`.
   * Provenance only — never an input to data scoping. Null or absent whenever
   * no verified sign-in stands behind the request (static tokens, local
   * no-auth, AAuth grants, pre-identity connection rows): the write is then
   * left unattributed rather than attributed to a default person.
   */
  authenticatedPrincipal?: AuthenticatedPrincipal | null;
  /**
   * The access log's request id (src/services/access_log.ts) for the HTTP
   * request carrying this call, so the MCP read log line
   * (src/services/read_log.ts) shares it. Null or absent off HTTP or when
   * the JSON access log is not on.
   */
  requestId?: string | null;
  /** The access log's auth method label for the HTTP request, when known. */
  authMethod?: string | null;
  /**
   * Whether the HTTP connection that carried this call came from this machine
   * (see `requestArrivedOnThisMachine`). Absent off HTTP (stdio, CLI), where no
   * connection exists to judge.
   */
  callerOnThisMachine?: boolean;
  /**
   * Run label from the `x-neotoma-run-id` request header, already passed
   * through the audit sanitiser (retrieve_scope_audit.ts), or null when the
   * header is absent or not a valid label. A log label for the retrieve-scope
   * audit line only: never stamped into write attribution or stored data, and
   * never an input to any authorization decision.
   */
  retrieveAuditRunId?: string | null;
}

const storage = new AsyncLocalStorage<RequestContext>();

/**
 * Run `fn` with the given {@link RequestContext} active. Any nested async
 * work (awaits, promise chains, timers) inherits the context via Node's
 * async_hooks machinery.
 */
export function runWithRequestContext<T>(
  context: RequestContext,
  fn: () => Promise<T> | T
): Promise<T> | T {
  return storage.run(context, fn);
}

/** Fetch the current request context, or `null` outside of one. */
export function getRequestContext(): RequestContext | null {
  return storage.getStore() ?? null;
}

/**
 * Shorthand that returns the active agent identity, or `null` when no
 * context is active or the context has no identity.
 */
export function getCurrentAgentIdentity(): AgentIdentity | null {
  return storage.getStore()?.agentIdentity ?? null;
}

/**
 * Shorthand that returns the {@link AttributionProvenance} block for the
 * current request. Returns an empty object when no context / identity is
 * active, making it safe to spread into provenance JSON regardless.
 */
export function getCurrentAttribution(): AttributionProvenance {
  const store = storage.getStore();
  return toAttributionProvenance(
    store?.agentIdentity ?? null,
    store?.externalActor ?? null,
    store?.authenticatedPrincipal ?? null
  );
}

/**
 * Return the signed-in person for the active request (#2240), or `null` when
 * no verified sign-in stands behind it.
 */
export function getCurrentAuthenticatedPrincipal(): AuthenticatedPrincipal | null {
  return storage.getStore()?.authenticatedPrincipal ?? null;
}

/**
 * Run `fn` with the signed-in person attached to the current request context.
 * Clones the active context so every other slot is preserved, the same way
 * {@link runWithExternalActor} composes. Passing `null` clears the slot, which
 * is how a caller asserts "no verified person" for a nested scope.
 */
export function runWithAuthenticatedPrincipal<T>(
  principal: AuthenticatedPrincipal | null,
  fn: () => Promise<T> | T
): Promise<T> | T {
  const existing = storage.getStore();
  const merged: RequestContext = {
    ...(existing ?? { agentIdentity: null }),
    authenticatedPrincipal: principal,
  };
  return storage.run(merged, fn);
}

/**
 * Return the external actor from the active request context, if set.
 */
export function getCurrentExternalActor(): ExternalActor | null {
  return storage.getStore()?.externalActor ?? null;
}

/** The sanitised run label of the active request (audit log label only), or null. */
export function getCurrentRetrieveAuditRunId(): string | null {
  return storage.getStore()?.retrieveAuditRunId ?? null;
}

/** Read the middleware-stashed decision from the active async context. */
export function getCurrentAttributionDecision(): AttributionDecisionDiagnostics | null {
  return storage.getStore()?.attributionDecision ?? null;
}

/**
 * Read the AAuth admission record (set by the admission service in the
 * HTTP middleware chain) from the active async context. Returns `null`
 * when admission did not run for this request.
 */
export function getCurrentAAuthAdmission(): AAuthAdmissionContext | null {
  return storage.getStore()?.aauthAdmission ?? null;
}

/**
 * Read the connection id the `/mcp` HTTP gate resolved for this request, or
 * `null` when it resolved none (or no gate ran, e.g. stdio).
 */
export function getCurrentMcpConnectionId(): string | null {
  return storage.getStore()?.mcpConnectionId ?? null;
}

/**
 * Run `fn` with an {@link ExternalActor} attached to the current request
 * context. If a context already exists it is cloned with the actor slot
 * set; if no context is active a minimal one is created. Existing
 * `agentIdentity`, `attributionDecision`, and `aauthAdmission` are
 * preserved so this helper composes safely within the existing pipeline.
 */
export function runWithExternalActor<T>(
  actor: ExternalActor | null,
  fn: () => Promise<T> | T
): Promise<T> | T {
  const existing = storage.getStore();
  const merged: RequestContext = {
    agentIdentity: existing?.agentIdentity ?? null,
    attributionDecision: existing?.attributionDecision ?? null,
    aauthAdmission: existing?.aauthAdmission ?? null,
    externalActor: actor,
    bypassGuestStoreAccessPolicy: existing?.bypassGuestStoreAccessPolicy ?? false,
    mcpConnectionId: existing?.mcpConnectionId ?? null,
    authenticatedPrincipal: existing?.authenticatedPrincipal ?? null,
  };
  return storage.run(merged, fn);
}
