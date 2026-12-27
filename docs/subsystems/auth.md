# Neotoma Authentication and Authorization

_(Auth Flows, Permissions, and Access Control)_

## Authentication

**Provider:** Local auth (built-in) or OAuth
**Flows:**

- Local dev stub (no credentials)
- OAuth (when configured)
- Key-derived Bearer token (when encryption enabled)
  **Token:** JWT or Bearer token, validated on every request.

## User-ID Resolution

All user-scoped endpoints resolve the effective `user_id` through a single helper, `getAuthenticatedUserId(req, providedUserId?)` in `src/actions.ts`. Do not introduce a parallel resolution path.

Resolution order:

1. **Auth middleware has set `req.authenticatedUserId`** (Bearer, OAuth, or local-dev session):
   - If `providedUserId` is absent or matches the authenticated user → return the authenticated user.
   - If `providedUserId` differs, the authenticated user is `LOCAL_DEV_USER_ID` (`00000000-0000-0000-0000-000000000000`), and the request is a loopback request that signed in without a token (no Bearer token) outside production → allow the override (dev / test flows). Sign-ins that carry a token do not get the override.
   - `NEOTOMA_ALLOW_DEV_USER_ID_OVERRIDE=1` allows the override for every sign-in that resolves to `LOCAL_DEV_USER_ID`, for test setups that pass `user_id` together with a token.
   - If `providedUserId` differs otherwise → reject with an error (session authZ cannot be bypassed).
2. **No session set** (no auth middleware or explicit Bearer-skip): fall back to `providedUserId` from the body or query.

**Implications for new endpoints:**

- Always call `getAuthenticatedUserId` with the caller-provided value (body `user_id` for POST/PATCH, query `user_id` for GET/DELETE).
- Never read `req.body.user_id` or `req.query.user_id` directly for authorization.
- New read endpoints that accept a `user_id` query parameter must declare it in `openapi.yaml` (see `docs/architecture/openapi_contract_flow.md`).
- The `LOCAL_DEV_USER_ID` override is a deliberate dev-flow affordance limited to loopback requests without a token (or `NEOTOMA_ALLOW_DEV_USER_ID_OVERRIDE=1`); widening it to other users or sign-in paths requires an explicit security review.

## Shared-graph identity vs graph scope (`GET /me`)

When `NEOTOMA_SHARED_GRAPH_USER_ID` is set, two concepts travel on the same session and must not be collapsed (#2228):

| Field                   | Meaning                                                                          |
| ----------------------- | -------------------------------------------------------------------------------- |
| `user_id`               | **Graph scope** — the shared owner id all reads/writes are scoped to             |
| `email`                 | **Signed-in identity** — the verified Google email of the teammate who signed in |
| `authenticated_user_id` | Per-email local-auth id of that teammate (only when distinct from `user_id`)     |
| `shared_graph`          | `true` when this session operates on the shared graph                            |

Data scoping (`getAuthenticatedUserId`, store/retrieve) continues to use `user_id` alone. Inspector and CLI consumers treat `email` as who is signed in and `user_id` as whose graph.

### Static bearer token identity

A static bearer token (`NEOTOMA_BEARER_TOKEN`, or the retiring slot during a handover) acts as the local dev user. When `NEOTOMA_SHARED_GRAPH_USER_ID` is set to a usable UUID, it acts as the shared owner on REST and MCP alike, so a service token sees the team's records and skills. Writes made with it land in the shared graph, and `GET /me` reports `shared_graph: true` with no `email`. Without that setting the behaviour is the same as before.

On MCP the identity is marked by a connection id that only the `/mcp` HTTP gate assigns. Stdio, the WebSocket bridge and the process environment never honour it, so a caller cannot claim the shared owner without presenting the token. A session opened before the setting changed keeps its earlier identity until it reconnects.

### Annotated responses

**Fully remapped shared-graph session** (teammate has signed in after identity columns exist):

```json
{
  "user_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  "email": "teammate@example.com",
  "shared_graph": true,
  "authenticated_user_id": "11111111-2222-3333-4444-555555555555"
}
```

- `email` / `authenticated_user_id` = identity (who signed in)
- `user_id` = scope (shared graph); never label it as the viewer's own account id
- `shared_graph` = true

**Non-shared-graph session** (env unset): additive fields are omitted so existing consumers keep the prior shape:

```json
{
  "user_id": "11111111-2222-3333-4444-555555555555",
  "email": "solo@example.com"
}
```

**Pre-migration residual** (shared-graph env on; connection row has `user_id` = shared owner and NULL `authenticated_*`): identity is **unknown** until the teammate signs in again. `email` is omitted — never fabricated from the graph owner's local-auth row — and `shared_graph` is still `true` without `authenticated_user_id`:

```json
{
  "user_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  "shared_graph": true
}
```

Integrators and UI must treat missing `email` under `shared_graph: true` as “unknown — re-authenticate,” not as “the graph owner.”

### Write attribution (`provenance.authenticated_actor_id`)

Write-path records made under a signed-in session record the member who made them, alongside the graph they land in (#2240). The record's `user_id` is the graph; `provenance.authenticated_actor_id` is the member, so two members writing to one shared graph produce distinguishable records.

- **Covered.** `store` and `correct` observations, relationship observations, timeline events, sources and interpretation runs — on REST, MCP stateless and MCP session. **Not covered yet:** deletes and restores, merges and splits, and observations derived from an interpretation run (the member is on the run). A delete observation's `deleted_by` records the graph `user_id`, which on a shared graph is the owner, not the member who deleted.
- **Value and privacy property.** A random UUID minted on this instance the first time the member's session is resolved, stored in `member_attribution_ids` (`src/services/member_attribution.ts`). It is pseudonymous: it is not derived from the email or from the member's `user_id` (which is an unkeyed hash of the email), so it cannot be recomputed from a list of addresses, and the same person has a different id on every instance. Anyone with read access to this instance's database can map it back to a member; nothing else can. Deleting a member's row in `member_attribution_ids` severs that link for every record carrying the id, without rewriting the records.
- **Resolving it to a member.** No API does this yet. An operator with database access can look it up in `member_attribution_ids` (`attribution_id` → `local_user_id`, the id `/me` reports for that member as `authenticated_user_id` under shared-graph mode).
- **Not `/me`'s `authenticated_user_id`.** Different value and different presence rule. `/me` reports the member's local-auth id, and only when it differs from `user_id`. Provenance carries the attribution id whenever a verified sign-in stands behind the write, including on a single-user instance. Do not infer "shared graph" from its presence on a record, and do not try to join the two.
- **Guests never see it.** Responses to a guest (entity-scoped token) principal are stripped of `authenticated_actor_id` at any depth, and so are guest event streams.
- **Fails closed.** Only a verified sign-in produces one. A static bearer token (`NEOTOMA_BEARER_TOKEN`), the key-derived MCP token, local no-auth, an AAuth grant, sandbox sessions, local CLI dispatch, a connection row with no recorded sign-in, and any failure to resolve the id all write **no** `authenticated_actor_id`. It is never back-filled from `user_id`. Read absence as “unknown”. A member whose connection predates identity recording writes unattributed records until they sign in again.
- **Provenance only.** It is not an authorization input: `getAuthenticatedUserId` and every query stay on `user_id`. Clients cannot set it; every write path builds provenance server-side. Agents neither set nor read it, so the MCP and CLI agent instructions are unchanged.
- **Forward only.** Records written before this change carry none; they are not rewritten.
- **Not signing.** It says which member's session made the write, not which agent signed it — that is `agent_sub` / `attribution_tier` (#2256). The two are independent and a record can carry both.

## Authorization

**Per-user isolation is enforced today, in application code, on every user-scoped read.** This is not a future RLS aspiration — it ships and is regression-tested.

- Every user-scoped query applies `.eq("user_id", userId)` before returning rows. The `userId` is the value resolved by `getAuthenticatedUserId` (see [User-ID Resolution](#user-id-resolution)), never a raw body/query field. Enforcement lives in `src/services/entity_queries.ts` (observations, entities, snapshots, relationships) and the per-handler query builders in `src/server.ts`.
- A caller cannot read across tenants by supplying someone else's id: `getAuthenticatedUserId` rejects a `providedUserId` that differs from the authenticated identity (the only exception is the `LOCAL_DEV_USER_ID` dev stub overriding to an explicit test user).
- The protection covers **graph and relationship reads**, not just flat entity lists. Cross-user `entity_id` / `source_id` lookups, `/list_relationships`, and `/retrieve_graph_neighborhood` all return empty rather than leaking another tenant's data.
- This is asserted by `tests/security/tenant_isolation_matrix.test.ts` (regression coverage for advisory **GHSA-wrr4-782v-jhwh**): user A, knowing a cross-user identifier, cannot reach user B's data through any read path.

**Two distinct multi-tenant models** — do not conflate them:

| Model                        | Isolation mechanism                                                                                  | Use                                                                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **One instance, many users** | Per-`user_id` scoping enforced on every query (above), with AAuth binding the request to an identity | A single hosted server backing multiple users/tenants — the SaaS-memory-backend case                                                     |
| **Instance-per-tenant**      | Physical: each tenant is a separate SQLite database / data directory                                 | Fleet of independent deployments; see [`docs/plans/multi-tenant-operational-patterns.md`](../plans/multi-tenant-operational-patterns.md) |

The **local single-user default** (`LOCAL_DEV_USER_ID`, no credentials) is a convenience for one-machine development, not the multi-user contract. Under authenticated access (OAuth, Bearer, or AAuth), the per-`user_id` scoping above is what governs who can read what.

**Database-level RLS** (a Postgres `auth.uid()` policy) remains a possible future hardening layer that would enforce the same boundary _below_ the application. It is defense-in-depth, not the current line of defense — the application-layer scoping above is the enforced contract today.

## Ed25519 signed requests (REST)

The REST auth middleware (`restAuthMiddleware` in `src/actions.ts`) accepts an Ed25519 public key as a Bearer token only when the key is pre-provisioned to a user and the request carries a signature. MCP and the CLI do not use this scheme. Header format:

```
Authorization: Bearer <base64url public key> Signature <base64url signature> Created <unix seconds> Nonce <nonce>
```

The signature covers these bytes (`buildSignedRequestMessage` in `src/crypto/auth.ts`):

```
neotoma-signed-request-v1\n<METHOD>\n<path with query>\n<Created>\n<Nonce>\n<raw body bytes>
```

- **Method and path binding.** `<METHOD>` is upper-cased. `<path with query>` is the request target exactly as the server receives it (`req.originalUrl`), with no normalisation: `/entities?limit=1`, `/entities?limit=5` and `/entities/` are three different targets. A proxy that rewrites the path breaks the signature. The body is the raw request body; it is empty when the request has none.
- **Timestamp.** `Created` is whole Unix seconds. The server accepts it when `|now - Created| <= 60` (`SIGNED_REQUEST_MAX_SKEW_SECONDS`); exactly 60 seconds is accepted, 61 is refused.
- **Nonce.** 16-128 characters of `[A-Za-z0-9_-]`; `createAuthHeader` uses 24 random bytes (32 characters). The same server process records a nonce until `Created + 60` and refuses reuse by the same key while it is live. After that the timestamp check refuses the request. The record (`src/services/signed_request_nonce_store.ts`) is in memory per server process; another process or a restarted one relies on the timestamp window alone. It holds at most 10,000 live nonces per key and 100,000 in total, and refuses new nonces at either limit rather than evicting live ones; the per-key limit keeps one key from using up the room other keys need.
- **Order of checks.** Field format, then signature, then timestamp, then nonce. A nonce is recorded only for a valid, fresh signature.

| Outcome                                                                                                | Status                  | `error_code`                  | `details.reason`                                                           |
| ------------------------------------------------------------------------------------------------------ | ----------------------- | ----------------------------- | -------------------------------------------------------------------------- |
| `Created` or `Nonce` absent or malformed, including the pre-#2214 header that carried only `Signature` | 401                     | `AUTH_SIGNATURE_MALFORMED`    | `created_missing`, `created_malformed`, `nonce_missing`, `nonce_malformed` |
| Signature does not cover this method, path, timestamp, nonce and body under this key                   | 403                     | `AUTH_INVALID`                | (none)                                                                     |
| Valid signature, `Created` outside the window                                                          | 401                     | `AUTH_SIGNATURE_STALE`        | `stale`                                                                    |
| Valid, fresh signature whose nonce this key already used                                               | 401                     | `AUTH_SIGNATURE_REPLAYED`     | `replayed`                                                                 |
| Nonce record full for this key, or in total                                                            | 503 + `Retry-After: 60` | `AUTH_SIGNATURE_UNVERIFIABLE` | `key_nonce_limit`, `nonce_store_full`                                      |

A proxy that rewrites the path or query causes the 403 `AUTH_INVALID` refusal because the server verifies the request target it receives.

There is no setting to accept unsigned, body-only, or stale signatures. Known gaps: a replay sent to a different server process, or sent within 60 seconds after a restart, is not caught by the nonce record; the 60-second timestamp window still bounds it (see `docs/known_limitations.md`).

## AAuth (Agent Authentication) and the Trust-Tier Contract

AAuth gives every write a cryptographically verifiable _agent identity_ that is orthogonal to the human `user_id` above. Where `user_id` answers "whose data is this?", AAuth answers "which agent wrote it?". The two live side-by-side on every durable row.

### Wire channels

Per-request identity is resolved from (in precedence order):

1. **AAuth** — RFC 9421 HTTP Message Signatures plus an `aa-agent+jwt` agent token (`Signature`, `Signature-Input`, `Signature-Key` headers). Signed writes cover `@method`, `@path` and `signature-key`, plus `content-digest` when a body is present. First-party signers also supply and cover a digest for an empty body. `@authority` is optional; reads retain their existing rules.
2. **MCP `clientInfo`** — the self-reported `{ name, version }` from `initialize`. Generic names (`mcp`, `client`, `anonymous`, …) are dropped via `normaliseClientNameWithReason`.
3. **HTTP fallback headers** — `X-Client-Name` / `X-Client-Version` for non-MCP callers (CLI, tools that cannot wield `clientInfo`). Same normalisation as MCP.
4. **OAuth connection id** — last-resort correlate when none of the above fire.

### Trust-tier contract

A single enum is stamped onto every observation, relationship, source, interpretation, and timeline event:

| Tier                | When                                                                                |
| ------------------- | ----------------------------------------------------------------------------------- |
| `hardware`          | AAuth verified AND signing algorithm is `ES256` or `EdDSA`.                         |
| `software`          | AAuth verified with any other algorithm.                                            |
| `unverified_client` | No AAuth, but a non-generic `clientInfo.name` / `X-Client-Name` survived filtering. |
| `anonymous`         | Nothing distinctive. `client_info` may have been too generic or absent.             |

Tier derivation is centralised in `src/crypto/agent_identity.ts`; the policy seam that rejects or warns based on tier is `enforceAttributionPolicy` in `src/services/attribution_policy.ts`. Do not re-derive tiers in services or clients — always read the resolved `AgentIdentity` from the per-request context.

### Bearer / AAuth / clientInfo precedence

Precedence for the _user_ is always the OAuth / bearer / local-dev chain documented above — AAuth never bypasses user-scope resolution. Within that user scope, the attribution identity is resolved from AAuth → clientInfo → X-Client-Name → OAuth connection. Bearer tokens provide `user_id` only; they do not mint an attribution tier above `anonymous` on their own.

### Attribution policy knobs

The server publishes its active policy on `GET /session` under `policy`:

| Field              | Controlled by                                                        | Default |
| ------------------ | -------------------------------------------------------------------- | ------- |
| `anonymous_writes` | `NEOTOMA_ATTRIBUTION_POLICY=allow\|warn\|reject`                     | `allow` |
| `min_tier`         | `NEOTOMA_MIN_ATTRIBUTION_TIER=hardware\|software\|unverified_client` | unset   |
| `per_path`         | `NEOTOMA_ATTRIBUTION_POLICY_JSON={"observations":"reject", …}`       | unset   |

`reject` returns HTTP 403 `ATTRIBUTION_REQUIRED` with `min_tier` / `current_tier`. `warn` stamps an `X-Neotoma-Attribution-Warning` header + structured log; `allow` is silent.

### Preflight (mandatory for new integrators)

Before enabling writes, call `GET /session` (or `get_session_identity` over MCP, or `neotoma auth session` via CLI) and confirm:

- `attribution.decision.signature_verified === true` (when AAuth is intended).
- `attribution.tier` is `hardware` or `software` (for signed clients) or at least `unverified_client` for clientInfo-only fallback.
- `eligible_for_trusted_writes === true`.

### Where to go next

- Full integration guide (wire format, diagnostics, transport parity, troubleshooting): [`docs/subsystems/agent_attribution_integration.md`](./agent_attribution_integration.md).
- Fleet quickstart (AAuth key setup, fleet schemas, snapshot export + drift): [`docs/developer/fleet_onboarding.md`](../developer/fleet_onboarding.md).
- Capability scoping (per-agent `(op, entity_type)` allow-lists): [`docs/subsystems/agent_capabilities.md`](./agent_capabilities.md).

## Agent grants: retrieve scope

An agent grant lists capabilities as `(op, entity_types)` entries. Writes have always been checked against `store`, `correct` and the other write ops. The `retrieve` op is checked on entity reads only when the setting `NEOTOMA_ENFORCE_AGENT_RETRIEVE` asks for it. It has three modes:

| Value                                          | Mode      | Effect                                                                                                                                                                                               |
| ---------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| unset, or any value other than `1` and `audit` | `off`     | Reads behave exactly as before and run no extra check. Default.                                                                                                                                      |
| `audit`                                        | `audit`   | The same decisions as `1` are computed, but nothing is refused or narrowed: every read runs as if the setting were off, and one log line is written per decision `1` would have refused or narrowed. |
| `1`                                            | `enforce` | The `retrieve` list is enforced, as described below.                                                                                                                                                 |

Only the exact values `1` and `audit` count (`AUDIT`, `true`, `yes`, `0` and an empty value are `off`). At startup the server writes one log line, `{"event":"retrieve_scope_mode","mode":"off"|"audit"|"enforce"}`, so the log shows which mode a running instance is in. A near-miss value (set, non-empty, and neither `1` nor `audit`) is treated as `off` and also writes one warn line, `retrieve_scope_setting_unrecognised`, saying a retrieve-scope setting is set but not recognised; the value itself is never written.

Only a request signed with a key pinned to an active grant (an admitted grant) is bound by the grant's `retrieve` list. A plain bearer token, OAuth, local or unsigned caller is never limited by a grant. This is by design: a grant scopes an agent, not the account owner.

With the setting on (`1`) and an admitted grant:

- A grant with no `retrieve` entry refuses every entity read (fail closed). A `retrieve` entry that names no types also refuses.
- A read of one named entity (by id, by identifier, snapshot, observations, field provenance) resolves the entity's type first and refuses unless the type is listed. A `"*"` entry allows every type.
- A typed query (`entity_type` or `entity_types`) is refused if any requested type is not listed.
- An untyped query is narrowed to the listed types before it runs, so `total` and pagination describe the narrowed result. The response then carries `narrowed_by_capability: true`.

Which type is checked after a cross-type merge:

- Entity reads check the entity's type. A merged-away id is followed through its merge chain, as the readers follow it, and every entity on the chain must be covered. A chain that ends in a cycle, runs past the depth cap, or stops at an entity that still carries a merge link (a hop lookup failed) is refused unless the grant has a `"*"` entry.
- An untyped observation listing filters on the observation row's `entity_type`. A merge moves observations to the surviving entity but leaves that column unchanged, so the row keeps the type it was written under.

Identifier lookups and entity queries differ on purpose. An identifier lookup names what it wants, so it is refused when any matched entity, typed lookup or not, is outside the grant: a raw entity id matches whatever its type. An untyped entity query asks for a set, so it is narrowed to the listed types instead, and the caller is told through `narrowed_by_capability`.

A refusal is HTTP 403 `capability_denied` with `op: "retrieve"` and the refused `entity_type`, the same envelope writes use. Over MCP the same envelope arrives as the error `data`. One shared helper, `enforceAgentRetrieveScope` in `src/services/agent_capabilities.ts`, makes the decision for both surfaces.

Coverage is decided per operation in `src/shared/retrieve_scope_classification.ts`. Every `operationId` in `openapi.yaml`, MCP tool, and MCP resource kind has one class; an MCP tool mapped to an operation takes that operation's class. `tests/contract/retrieve_scope_coverage_guard.test.ts` fails when an operation, tool, or resource handler kind has no class. Unknown resource kinds take the full-scope gate.

| Class             | Behaviour with the setting on (`1`) and an admitted grant                                    | Operations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_entity`     | Per-entity check; typed query refuses; untyped query narrowed                                | `listEntities`, `queryEntities`, `getEntityById`, `getEntityHtml`, `getEntityObservations`, `listObservations`, `queryObservations`, `getEntitySnapshot`, `listObservationsForEntity`, `getFieldProvenance`, `retrieveEntityByIdentifier`, `getTimelineById` (its entity is checked)                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `read_scoped`     | Root entity checked where one is named; neighbours, rows or counts narrowed to allowed types | `retrieveRelatedEntities`, `retrieveGraphNeighborhood`, `getEntityRelationships`, `listRelationshipsForEntity`, `listRelationships`, `listTimeline`, `getRecordActivity`, MCP `get_entity_type_counts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `read_full_scope` | Needs a `"*"` retrieve entry; a type-limited grant is refused with 403                       | `getFileUrl`, `listPotentialDuplicates`, `listSources`, `getSourceById`, `getSourceRelationships`, `getComplianceScorecard`, `listAgentGrants`, `getAgentGrant`, `getRecentConversations`, `getRecentConversation`, `getConversationTurnIndex`, `getRelationshipById`, `getRelationshipSnapshot`, `listInterpretations`, `getStats`, `getUsage`, `queryContactsAtCompany`, `identifyEntityBySignals`, `issuesGetStatus`, `analyzeSchemaCandidates`, `auditUndeclaredFragments`, `getSchemaRecommendations`, `healthCheckSnapshots`, `listSubscriptions`, `getSubscriptionStatus`, `eventsStream`, `listSyncEntities`, MCP `manage_bundles`, `get_entity_submission_status`, `list_entity_submissions` |
| `exempt`          | Not checked: returns no entity data                                                          | health and readiness, server info, OpenAPI and instruction text, OAuth and sign-in flows, `getMe`, `getAuthenticatedUser`, `getSessionInfo`, schema and relationship-type metadata, instance and access policy, peer configuration, MCP `parse_file` and `npm_check_update`; the `/mcp` transport (each tool is classified on its own)                                                                                                                                                                                                                                                                                                                                                                |
| `write`           | Governed by the write capabilities, not `retrieve`                                           | every mutation (store, correct, merge, split, delete, restore, relationship, schema, issue, subscription, peer and grant writes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

Details for the `read_scoped` reads:

- Related entities and graph neighbourhood refuse when the root entity's type is not allowed. Edges whose other endpoint is of a type the grant may not read are dropped, and so is anything reached only through such an entity. For an entity-root graph neighbourhood, timeline events are kept only when their entity type is allowed; a source row is kept only when every entity backed by that source has an allowed type. The response carries `narrowed_by_capability: true`. A graph neighbourhood of a source node, and a related-entities read with an as-of cutoff, need a `"*"` entry.
- The paged neighbourhood relationship list is narrowed before `total_count` and paging are computed.
- `get_entity_type_counts` returns counts only for allowed types; `total_entities` is their sum.

Relationship, timeline and recent-change lists (REST `listRelationships`, `listRelationshipsForEntity`, `getEntityRelationships`, `listTimeline`, `getRecordActivity`; MCP `list_relationships`, `list_timeline_events`, `list_recent_changes`; the `neotoma://relationships`, `neotoma://relationships/{type}`, `neotoma://entity/{id}/relationships` and `neotoma://timeline/...` resources) are narrowed inside the query, before `total`/`total_count`, `has_more` and paging are computed, so counts and pages describe the narrowed rows. The response carries `narrowed_by_capability: true`.

- A relationship is kept only when both endpoint entities have an allowed type.
- A timeline event is kept only when its entity has an allowed type. An event with no entity is dropped.
- A recent-change row is kept only when it names an entity of an allowed type (entity, observation and timeline rows) or, for a relationship row, both endpoints are of allowed types. Source and interpretation rows name no entity and are dropped.
- Fail closed: an entity that cannot be resolved (no row, another user's, no type), and an id merged away into an entity of a disallowed type, exclude the row. A merged-away id is allowed only when its merge chain ends at an entity with no merge link within the depth cap and every entity on the chain, the id's own row included, has an allowed type; this is the rule entity reads use. The depth cap is the resolver's: at most `MAX_ATTACHMENT_RESOLUTION_DEPTH` entities are walked, so the end of the chain must be reached within one fewer merge links. An empty-string merge link counts as no link in the query, as it does in the resolver and in the recent-change feed; a whitespace-only link is a link to a missing entity (the resolver agrees; the feed treats it as none, and the query errs on the side of excluding). `tests/integration/agent_retrieve_capability_lists.test.ts` runs the resolver and the query over the same chains (cycle, depth cap, missing hop, another user's entity, empty-string link) and asserts they agree.
- The relationships of one named entity (`getEntityRelationships`, the entity relationships resource) refuse when the entity's type is not allowed, as the related-entities read does. A list that only filters on an entity (`entity_id`, `source_entity_id`, `target_entity_id`) narrows instead of refusing. An as-of relationship read is narrowed after the replay and before `total` and paging.
- `getTimelineById` reads one named event: it checks the event's entity (merge chain included). An event with no entity, or whose entity does not resolve, needs a `"*"` entry.
- A `"*"` grant reads everything as before. A grant with no `retrieve` entry is refused on all of these reads.

MCP `resources/read` applies the same scope within the `/mcp` transport. Individual entity and observation resources check the entity and its merge chain; typed entity collections check their requested type; untyped entity collections apply the granted types before counting and paging. Relationship and timeline resources apply the narrowing described above. Source and unknown resource kinds require a `"*"` retrieve entry. The entity-types resource and static UI widgets are metadata-only. A caller without an admitted grant, or with the setting off, keeps the existing behaviour.

Out of scope, stated plainly:

- `read_full_scope` reads are not narrowed. A type-limited grant cannot use them at all; a `"*"` grant reads them in full. This includes single-edge reads (`getRelationshipById`, `getRelationshipSnapshot`) and the per-agent activity read (`getAgentRecords`).
- Writes that return entity data (for example `store` or `merge`) are governed by the write capabilities only.
- `identify_entity_by_signals` (REST `identifyEntityBySignals`) is still refused for a type-limited grant until per-type narrowing exists for it; it needs a `"*"` entry.
- MCP `resources/list` still advertises resource names and counts across types. This round gates `resources/read` payloads; narrowing discovery metadata is separate work.

### Audit mode

`NEOTOMA_ENFORCE_AGENT_RETRIEVE=audit` lets an operator see what enforcement would do before turning it on. The decision is made by the same helper, `enforceAgentRetrieveScope`, so audit and enforce cannot disagree. In audit mode that helper never throws and never returns a scope, so every refusal and every narrowing site (REST routes, the default-deny gate, MCP tools, `resources/read`) lets the read through unchanged. Nothing is refused, no response carries `narrowed_by_capability`, and totals, pagination and rows are those of a read with the setting off.

Only requests with an admitted grant are audited, the same condition as enforce mode. Plain bearer, OAuth, local and unsigned callers, and signed callers whose key matches no grant, write no line.

Each decision that `1` would have refused is logged as `would_refuse`; each untyped read that `1` would have limited to the grant's types is logged as `would_narrow`. That includes the relationship, timeline and recent-change lists: in audit mode they return every row, set no `narrowed_by_capability`, and write one `would_narrow` line per read, labelled with the REST operation id, the MCP tool name, or `resources/read`. `would_narrow` is written whenever a type-limited grant reaches a site that narrows (an untyped list, count, or the edge and source branches of a graph read that actually run); it states that enforce would have applied the grant's types there, and may overstate what enforce would drop, since the read can contain nothing outside those types. A read that enforce would refuse (the named entity is of a type the grant may not read, or the grant has no `retrieve` entry) is logged once as `would_refuse` and not also as `would_narrow`, because enforce never reaches the narrowing. Nothing audit mode adds can fail a read: a lookup made only to compute a line is skipped, or its error dropped, and the read runs as it would with the setting off; enforce mode keeps failing closed on the same error. A line is a JSON object logged at warn level, with exactly these fields:

```json
{
  "event": "retrieve_scope_audit",
  "agent_label": "...",
  "operation": "...",
  "tool": null,
  "outcome": "would_refuse",
  "entity_types": ["contact"],
  "allowed_types": ["task"],
  "allowed_count": 1,
  "count": 1,
  "run_id": null
}
```

- `agent_label` is the admitted grant's agent label (the calling role).
- `operation` is the REST `operationId` where known (the route pattern for an undeclared route, `unclassified_route` for a path that matches no classified route, `resources/read` for an MCP resource read), else `null`. For an MCP tool call it is the operation the tool maps to, when it has one. It is never the request path.
- `tool` is the MCP tool name for a tool call, else `null`.
- `outcome` is `would_refuse` or `would_narrow`.
- `entity_types` lists the entity types the read asked for, or `["*"]` when it named none. `allowed_types` lists the grant's `retrieve` types, or `["*"]`, with the number of names in `allowed_count` (`null` for `*`). Each list is capped at 50 names, and a name is cut at 64 characters.
- `count` is how many occurrences the line stands for: `1` for the line written at the first occurrence, and the number of repeats for the summary line written when the window ends (below).
- `run_id` is the caller's run label, read from the request header `x-neotoma-run-id` (any letter case) on REST and on MCP over HTTP. It is written only when the value is a single header of letters, digits, dash, underscore and dot, at most 64 characters (the sanitiser `sanitizeRetrieveAuditRunId` in `src/services/retrieve_scope_audit.ts`); it is `null` when the header is absent, empty, repeated, too long or contains anything else, and an invalid value is never echoed or logged. It is a log label only: it is carried on the request context separately from the agent identity, never stamped into write attribution or stored data, and never an input to a refusal or narrowing decision. The header is not declared per route in `openapi.yaml`. Stdio and in-process callers send no headers, so their lines carry `null`.

A line never holds entity ids, field values, content, query text, tokens, keys or headers. Type names are the strings the request named (cut at 64 characters), not values read from data.

Audit never fails a read and never takes the process down. Every step of it (writing a line, the window timer, eviction, the call from the decision helper) swallows its own errors, and the extra lookups audit mode runs to compute a decision (for example resolving an entity's type before a by-id read) also swallow theirs: on an audit-side error the line is dropped and the read proceeds exactly as with the setting off. At most once per 60 seconds one neutral `retrieve_scope_audit_error` line (a reason, never ids or error text) is written to the error stream. Enforce mode is unchanged: a lookup error there still fails the read.

Repeats are folded so a chatty agent cannot flood the log. A decision is written once per request, the first occurrence of an (agent label, operation, tool, outcome, type set, run id) key is written at once, and repeats within 60 seconds are only counted. The count is written as one more line (`count` greater than 1) when the window ends or at the key's next occurrence. At most 1000 keys are held; the oldest are evicted first (their pending count is written). The in-memory counters are readable with `getRetrieveScopeAuditCounters()` in `src/services/retrieve_scope_audit.ts`.

Audit mode computes the decision, so it runs the same lookups enforce mode runs (for example, resolving an entity's type before a by-id read); it costs those reads and nothing else.

### Default deny over registered routes

The REST gate is default deny. With the setting on (`1`) and an admitted grant, a request is let through to its handler only when it matches a classified route that is `read_entity` or `read_scoped` (the handler runs the per-type check), `exempt` or `write`. Every other request, including one that matches no classified route, needs a `"*"` retrieve entry and is otherwise refused with the 403 `capability_denied` envelope. When a static path and a param path both match, the most restrictive class wins. Callers without a grant, and every caller with the setting off, are unaffected. In audit mode the gate refuses nothing and logs the refusal as `would_refuse`, labelled with the matched route (or `unclassified_route`).

Classification covers every route the Express app registers, not only `openapi.yaml`. Routes with no `operationId` (aliases, site and UI pages, legacy paths) are classified in `UNDECLARED_ROUTE_RETRIEVE_CLASS`. `tests/contract/retrieve_scope_registered_routes.test.ts` reads the live route table and fails when a registered route has no class.

Undeclared read aliases refused for a type-limited grant: `POST /api/issues/status`, `GET /sources/{id}/content`, `GET /turns`, `GET /turns/{turn_key}`, `GET /agents`, `GET /agents/{key}`, `GET /agents/{key}/records`, `GET /submit/{entity_type}/{entity_id}`, `GET /bundles`, `GET /bundles/{name}`. `GET /entities/{id}/markdown` is `read_entity` (its handler runs the round 1 check).

Exempt routes with no `operationId` (no entity data):

| Route                                                                           | Reason                                              |
| ------------------------------------------------------------------------------- | --------------------------------------------------- |
| `GET /`                                                                         | Landing page and instance metadata                  |
| `GET /.well-known/aauth-resource.json`, `GET /.well-known/mcp/server-card.json` | Discovery metadata                                  |
| `GET /docs`, `GET /docs/*`                                                      | Bundled documentation                               |
| `GET /favicon.ico`, `GET /robots.txt`                                           | Static files                                        |
| `GET /openapi_actions.yaml`                                                     | API description                                     |
| `GET /mcp/oauth/google/start`, `GET /mcp/oauth/google/callback`                 | Authentication flow                                 |
| `GET /sandbox/terms`, `GET /sandbox/report/status`                              | Static terms; report status by its own access token |
| `ALL /entities`                                                                 | Hinted 404 for misuse of the collection path        |
| `ALL /mcp`                                                                      | MCP transport; each tool is classified on its own   |
| `GET /assets/*`, `GET /inspector/assets/*`                                      | Inspector bundle assets served by static middleware |

Inspector pages served by the SPA fallback match no route, so a type-limited grant is refused there too. Browsers do not carry agent grants, so this affects only signed agent requests.

## Read-only scoped sign-in: entity and observation reads

A read-only scoped credential (`access_mode = read_only_types`) reaches the entity and observation reads only when `NEOTOMA_SCOPED_READS_ENABLED=1` (any other value, or unset, is off). This default-off setting is separate from `NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED`, which gates issuing grants; the final enablement unit turns reads on. With it off, every scoped request is refused with `AUTH_SCOPED_READ_NOT_PERMITTED`. Enforcement does not read `NEOTOMA_ENFORCE_AGENT_RETRIEVE`. Behavior, implemented in `src/services/scoped_entity_reads.ts`:

- Reads cover `GET /entities`, `POST /entities/query`, `GET /entities/{id}` and its `observations` form, `POST /get_entity_snapshot`, `POST /get_field_provenance`, `POST /retrieve_entity_by_identifier`, `GET /observations`, `POST /list_observations` and `POST /observations/query`, scoped to the grant's graph owner.
- A record is in scope only when its resolved root type, every entity merged into it, and every contributing observation's recorded type are allowed. Lists and search drop the rest in the query, before count, order and pagination. Observations are also filtered by their own recorded type and owner.
- A missing, excluded, mixed-chain or undecidable named record, and an explicit `entity_type` filter naming an unregistered or excluded type, answer one 404 in the standard error envelope, wrapped as `{ "error": { "error_code", "message" } }` (`ScopedReadNotFound` in `openapi.yaml`): `error_code` `RESOURCE_NOT_FOUND` and a fixed message, no timestamp, identical in every case. Other scoped refusals and validation errors use the same wrapped envelope, with a timestamp.
- Fields default to unsafe. A response carries identity metadata (entity id, type, timestamps) plus only the scalar fields named for that type in the grant's issuance-time safe-field set (`scopedSafeFields` on the scoped principal) that the live schema still declares as non-reference fields. A grant with no set for a type exposes no fields of that type; until issuance captures `scoped_safe_fields`, no grant carries a set. Source, file, interpretation, agent and other id fields, undeclared fields and objects are always dropped. The canonical name is derived from stored fields, so it is classified too: it is returned, searched and matched only for a type whose grant set names `canonical_name` and whose live identity rule draws only on fields the grant exposes; otherwise it is `null`. Identifier-shaped substrings (entity ids, UUIDs, scoped connection ids `scn_…` and grant ids `grt_…`, and the `scoped_…` and `grant_…` forms issued today, any case, wherever they sit in the text) in kept strings and canonical names are replaced with `[identifier]`.
- Search (`search` on the list reads) matches the canonical name only, for types whose name is exposable to the grant, and the name is matched as returned (identifier-shaped text replaced first, so hidden text cannot change which records match), and the reply carries a `search` report (`matched_fields`, `searched_types`, `unsearched_types`, `supported`); `supported: false` means nothing was evaluated, which is different from no match. Search over granted safe fields and scoped markdown follow in unit 5b. Lists order by creation time descending, then id. `retrieve_entity_by_identifier` is narrowed to an exact entity id, plus an exact match on the returned canonical name for exposable types; stored field values (an email, a domain) are not searched and `by` is refused. The reply carries `scoped_match_fields` (`entity_id`, and `canonical_name` only when a requested type exposes its name) and `scoped_name_match_types`, and `total` counts all matches before `limit`.
- A typed observation query returns observations by their own recorded type among the allowed chain's members, whatever the root's type. Field provenance, rendered HTML and markdown stay refused for in-scope records (markdown has no scoped response contract in `openapi.yaml` yet).
- MCP tools and resources over a scoped credential are not part of this unit: `POST /mcp` keeps refusing a scoped credential with `AUTH_SCOPED_READ_NOT_PERMITTED` until the scoped MCP transport and instruction unit (build unit 11) lands, so a client reads through the HTTP routes above until then. Tool descriptions and instructions carry no scoped wording until that unit. Scoped reads stay off by default, so nothing is reachable this way before the activation change that follows units 5b, 9 and 11.

## Read-only scoped sign-in: schema and identity reads

Under the same `NEOTOMA_SCOPED_READS_ENABLED=1` setting, a scoped credential also reaches these reads, implemented in `src/services/scoped_meta_reads.ts`. Enforcement does not read `NEOTOMA_ENFORCE_AGENT_RETRIEVE`.

- `GET /schemas` lists only allowed, registered types; `total` counts those types only and pagination runs after that filter. Each entry is a `ScopedSchemaProjection`: the type name and the field names that the grant's issuance-time safe-field set names and the live schema still declares as non-reference, non-internal fields AND classifies `scoped_safe: true` on a plain string, number, boolean or date, each with its declared type only. An empty `fields` means no field of that type qualifies (no shipped schema carries the classification yet, and a grant with no set names none); it does not mean the type has no fields. Descriptions, metadata, reference targets and `registry_coverage` are omitted. `entity_type`, `keyword`, `limit` and `offset` are accepted; any other parameter, including `user_id`, is refused.
- `GET /schemas/{entity_type}` returns the same projection for one allowed type. An unregistered and an excluded type, and an `entity_type` filter on the list naming either, answer the identical `ScopedReadNotFound` 404.
- `GET /me`, `GET /session` and `POST /get_authenticated_user` return only `access_mode`, `allowed_entity_types` and `grant_expires_at` (`ScopedReadIdentity` in `openapi.yaml`), with no user id, email, credential or count.
- Instance policy, access policies, peers, stats, relationship-type listings and connection views stay refused with `AUTH_SCOPED_READ_NOT_PERMITTED`, as does every schema write. MCP `list_entity_types`, `get_entity_type_counts`, `get_session_identity`, `resources/list` and `resources/read` stay behind the `POST /mcp` refusal until build unit 11.
- A non-object POST body is a 400 validation error; an unreadable stored snapshot or observation fails the read.

## MCP Authentication

MCP clients MUST authenticate using OAuth 2.0 Authorization Code flow with PKCE (recommended) or session tokens (deprecated).

### OAuth Flow (Recommended)

**Authentication Flow:**

1. MCP client initiates OAuth via `POST /mcp/oauth/initiate`; the server assigns `connectionId` and returns it for polling and configuration
2. Backend generates PKCE challenge and returns authorization URL
3. User opens the authorization URL, signs in, and reviews the connection confirmation form
4. User approves connection
5. Auth provider redirects to callback URL with authorization code
6. Backend exchanges code for access token and refresh token
7. Backend stores encrypted refresh token in database
8. MCP client polls `GET /mcp/oauth/status` until status is "active"
9. MCP client passes `connection_id` in environment variable during initialization
10. MCP server retrieves refresh token, obtains access token, extracts `user_id`
11. All subsequent MCP actions use authenticated `user_id`

**Implementation:**

```typescript
// MCP initialization with OAuth connection
// Set environment variable in mcp.json:
{
  "env": {
    "NEOTOMA_CONNECTION_ID": "cursor-2025-01-21-abc123"
  }
}
```

**OAuth Endpoints:**

- `POST /mcp/oauth/initiate` - Start OAuth flow, get authorization URL
- `GET /mcp/oauth/callback` - OAuth callback, exchange code for tokens
- `GET /mcp/oauth/status` - Check connection status
- `GET /mcp/oauth/connections` - List user's connections (authenticated)
- `DELETE /mcp/oauth/connections/:connection_id` - Revoke connection (authenticated)

**Security:**

- PKCE prevents authorization code interception attacks
- Refresh tokens are encrypted at rest (AES-256-GCM)
- Access tokens are cached and automatically refreshed
- Users can revoke connections via UI
- OAuth state expires after 10 minutes
- All tokens validated via auth provider

### Local Auth (Local Backend)

Local mode uses a built-in auth provider. OAuth endpoints remain the same, but the authorization step is handled by a local login page.

**Local flow summary (key-gated OAuth):**

1. Client opens `GET /mcp/oauth/authorize` with PKCE parameters.
2. If the browser session has not been key-authenticated, Neotoma redirects to `/mcp/oauth/key-auth`.
3. User provides private key hex or mnemonic (plus optional passphrase); Neotoma validates against configured key source and caches a short-lived session.
4. Neotoma shows the client, callback and access on GET `/mcp/oauth/local-login`. The signed-in owner submits POST with `state` and the session-bound `confirmation`, choosing Approve or Decline. Approval creates the connection under the signed-in identity and returns `code` and `state`; decline creates no connection.
5. Client exchanges `code` at `POST /mcp/oauth/token` and uses the returned access token.

**OAuth with local backend (encryption off):**

- OAuth is allowed only after key-auth preflight (`/mcp/oauth/key-auth`) succeeds.
- `dev_stub` bypass is disabled.
- **For every request, including loopback:** The server requires an owner session and explicit confirmation. Callbacks must match the configured HTTPS server origin, a supported client scheme, loopback, a built-in hosted callback or an exact configured callback URL. See [REST API callbacks](../api/rest_api.md#authorize-mcp-clients).
- If key-auth is unavailable for a user/session, remote access should use `Authorization: Bearer <NEOTOMA_BEARER_TOKEN>` instead of OAuth. See [tunnels.md](../developer/tunnels.md#security).

**Base URL when running locally:**

The redirect to the local login page uses `NEOTOMA_HOST_URL` (or the default `http://localhost:3080` in development). If your `.env` has `NEOTOMA_HOST_URL=https://dev.neotoma.io`, the browser will open dev.neotoma.io for login even when the API process is running on your machine. For local-only use, set `NEOTOMA_HOST_URL=http://localhost:3080` or leave it unset, and point Cursor at `http://localhost:3080/mcp`.

**Deployment with multiple instances (local backend):**

The local state row is stored in SQLite; pending client details, confirmation tokens and owner sessions are process-local. A restart loses those in-memory values, and another process cannot complete the request even when it shares SQLite. Start again from the client after a restart. Use a single process or route all `/mcp/oauth` requests to the same process for the ten-minute pending flow. The confirmation page explains when a request is no longer available.

### Key-Based Auth and Encryption (Local Backend)

When `NEOTOMA_ENCRYPTION_ENABLED=true`, local authentication and data encryption use a single cryptographic root: either an Ed25519 private key file or a BIP-39 mnemonic phrase.

**Key derivation:**

Three separate keys are derived from the root secret using HKDF (RFC 5869):

1. **Auth Key** (`neotoma-auth-v1`): Ed25519 seed for signing and authentication. Suitable for future event signing.
2. **Data Key** (`neotoma-data-v1`): AES-256-GCM key for encrypting sensitive DB columns (observations.fields, entity_snapshots.snapshot, etc.).
3. **Log Key** (`neotoma-logs-v1`): AES-256-GCM key for encrypting persistent log entries.

**Key sources:**

| Source           | Config                                                        | Use case                                                     |
| ---------------- | ------------------------------------------------------------- | ------------------------------------------------------------ |
| Private key file | `NEOTOMA_KEY_FILE_PATH`                                       | Machine-bound; key never leaves device                       |
| Mnemonic phrase  | `NEOTOMA_MNEMONIC` (+ optional `NEOTOMA_MNEMONIC_PASSPHRASE`) | Backup-friendly; same mnemonic restores access on any device |

**Mnemonic flow:**

1. User provides 12 or 24-word BIP-39 mnemonic.
2. BIP-39 PBKDF2 derives a 512-bit seed.
3. Seed feeds HKDF; Auth, Data, Log keys derived identically to the private key path.

**What is encrypted (local backend):**

- Content columns: observations.fields, entity_snapshots.snapshot, entity_snapshots.provenance, relationship_snapshots.snapshot, relationship_snapshots.provenance, raw_fragments.fragment_value, raw_fragments.fragment_envelope
- Not encrypted: IDs, timestamps, entity types, hash chain fields, signatures (needed for querying and future blockchain compatibility)

**Key loss warning:** Without the key file or mnemonic, encrypted data is unrecoverable.

### Session Token Flow (Deprecated)

**Will be removed in a future version. Use OAuth instead.**

**Authentication Flow:**

1. User signs in (frontend)
2. Frontend obtains `access_token` (JWT) from session
3. MCP client passes session token in environment variable during initialization
4. MCP server validates token
5. MCP server extracts `user_id` from validated token
6. All subsequent MCP actions use authenticated `user_id`

**Implementation:**

```typescript
// MCP initialization with session token (deprecated)
{
  "env": {
    "NEOTOMA_SESSION_TOKEN": "access_token_here"
  }
}
```

**Limitations:**

- Tokens expire when user signs out or after inactivity
- Requires manual token copying from web UI
- No automatic token refresh
- Less secure for long-lived connections

## Rotating the static bearer (handover slot)

`NEOTOMA_BEARER_TOKEN` is a single value shared by every consumer that uses it, so changing it alone is a hard cut: every consumer still holding the old value gets 401 at once. The handover slot lets the server accept the retiring value alongside the new one for a bounded window, so consumers can switch one at a time. Implementation: `src/services/bearer_slots.ts`.

| Variable                                   | Meaning                                                                                                                                       |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEOTOMA_BEARER_TOKEN`                     | The current bearer. During a rotation, set this to the **new** value.                                                                         |
| `NEOTOMA_BEARER_TOKEN_PREVIOUS`            | The bearer being retired. Accepted only while the window is open.                                                                             |
| `NEOTOMA_BEARER_TOKEN_PREVIOUS_EXPIRES_AT` | Absolute ISO-8601 instant with an explicit offset (`2026-11-01T12:00:00Z`). Required. At most 7 days ahead of the moment the server reads it. |

**Semantics.**

- **Same principal, same grants.** A request with the retiring bearer takes exactly the branch a request with the current bearer takes, on both the REST middleware and the `/mcp` gate. The slot adds no scope.
- **Bounded.** The retiring bearer is rejected from the expiry instant on, without a restart. The window bounds the credential being retired, so a rotation abandoned half-way ends with the old value dead rather than alive.
- **Explicit retire.** Unsetting `NEOTOMA_BEARER_TOKEN_PREVIOUS` and `NEOTOMA_BEARER_TOKEN_PREVIOUS_EXPIRES_AT` together retires the old value immediately. Unsetting only the value also rejects it, but the leftover expiry is reported as `auth_bearer_handover_disabled` (`value_missing`) at ERROR.
- **Constant time.** Both configured values are compared through SHA-256 digests and `timingSafeEqual`, and both comparisons always run, so neither the value, its length, nor which slot matched leaks through timing.
- **Not accepted at OAuth key-auth preflight.** `/mcp/oauth/key-auth` accepts the current bearer only: that preflight mints a durable OAuth connection, and a retiring credential must not mint one that outlives its window.
- **Only the static bearer.** The key-derived MCP token (`NEOTOMA_KEY_FILE_PATH` / `NEOTOMA_MNEMONIC`) has no slot; it rotates with the key. With `NEOTOMA_ENCRYPTION_ENABLED=true` the static bearer, and therefore the slot, is not consulted at all.

**Fail closed.** The slot is disabled — the server accepts the current bearer only and logs `auth_bearer_handover_disabled` at ERROR with a `reason` — when the retiring value is set without an expiry (`expiry_missing`), the expiry is not an instant with an offset (`expiry_malformed`), the expiry is more than 7 days ahead (`expiry_beyond_max_window`), the retiring value contains whitespace or control characters (`value_malformed`), equals the current bearer (`value_equals_primary`), is set without a current bearer (`primary_unset`), or is empty while an expiry is set (`value_missing`).

**Logged events** (no event carries a bearer value or any digest of one):

| Event                            | Level | When                                                                                                                                                                                                                                                                                      |
| -------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth_bearer_handover_active`    | WARN  | Boot, while a window is open: `expires_at`, `seconds_remaining`                                                                                                                                                                                                                           |
| `auth_bearer_handover_expired`   | WARN  | Boot, after the window closed with the variables still set; or once, at the first rejection of the retiring bearer after the window closes while the server runs                                                                                                                          |
| `auth_bearer_handover_disabled`  | ERROR | Boot, when the slot is misconfigured (reasons above)                                                                                                                                                                                                                                      |
| `auth_bearer_previous_slot_used` | WARN  | A request authenticated with the retiring bearer (REST or MCP): `surface` (`rest`/`mcp`), `method`, `path`, `user_agent`, `client_name` (`X-Client-Name`), `expires_at`, `uses_since_last_event`. At most one line per client per minute; uses in between are counted into the next line. |

The REST request log line also reads `auth_method=bearer_env_previous` instead of `auth_method=bearer_env` for those requests.

**Rotation procedure.**

1. **Stage.** Generate the new value. In one secrets update (one restart), set `NEOTOMA_BEARER_TOKEN` to the new value, `NEOTOMA_BEARER_TOKEN_PREVIOUS` to the old value, and `NEOTOMA_BEARER_TOKEN_PREVIOUS_EXPIRES_AT` to the end of the window. On Fly, pipe the three `NAME=value` lines into `fly secrets import -a <app>` from a program that holds the values, so no value reaches shell history or a terminal. Confirm the boot log shows `auth_bearer_handover_active`, not `auth_bearer_handover_disabled`.
2. **Verify both.** After the deploy has finished on every machine, `GET /session` with each value returns 200 and the same `user_id`. (This check itself emits one `auth_bearer_previous_slot_used` line.)
3. **Switch consumers** to the new value one at a time. Have each consumer send a distinct `X-Client-Name` (or `User-Agent`) first: the audit event identifies clients only by those two self-reported headers, so consumers that send the same ones share one line.
4. **Watch for stragglers.** Each `auth_bearer_previous_slot_used` line is a client still on the old value, labelled by its `User-Agent` and `X-Client-Name`. The labels are advisory (self-reported); the line's existence is not. When no line has appeared for longer than your slowest consumer's polling interval, every consumer has switched.
5. **Retire.** Unset `NEOTOMA_BEARER_TOKEN_PREVIOUS` and `NEOTOMA_BEARER_TOKEN_PREVIOUS_EXPIRES_AT` (or let the window expire, then unset them). Verify `GET /session` with the old value returns 401 and with the new value returns 200.

**Rollback** during the window, without cutting consumers that already switched: swap the roles — `NEOTOMA_BEARER_TOKEN` = old value, `NEOTOMA_BEARER_TOKEN_PREVIOUS` = new value, with a fresh expiry — so both keep working while consumers move back. Setting the old value as primary and unsetting the slot is a hard cut for every consumer already on the new value; do that only when the new value itself must die at once.

**What retiring does not undo.** Anything a retiring bearer created while it was valid — agent grants, guest tokens, OAuth connections minted before the rotation began — is not revoked by retiring it. When the reason for rotating is a suspected leak, review those after the retire.

## Error Handling

| Error Code                    | Meaning                                                         | HTTP Status            |
| ----------------------------- | --------------------------------------------------------------- | ---------------------- |
| `AUTH_REQUIRED`               | No token provided                                               | 401                    |
| `AUTH_INVALID`                | Invalid token or Ed25519 request signature that does not verify | 401 or 403 (signature) |
| `AUTH_EXPIRED`                | Token expired                                                   | 401                    |
| `AUTH_SIGNATURE_MALFORMED`    | Ed25519 signed request lacks a usable `Created` or `Nonce`      | 401                    |
| `AUTH_SIGNATURE_STALE`        | Ed25519 signature timestamp outside the 60-second window        | 401                    |
| `AUTH_SIGNATURE_REPLAYED`     | Ed25519 signature nonce already used by this key                | 401                    |
| `AUTH_SIGNATURE_UNVERIFIABLE` | Nonce record full; retry after `Retry-After`                    | 503                    |
| `FORBIDDEN`                   | Insufficient permissions                                        | 403                    |

## Agent Instructions

Load when implementing auth logic, securing endpoints, or adding permissions.
Required co-loaded: `docs/subsystems/privacy.md`, `docs/subsystems/errors.md`
Constraints:

- MUST validate tokens on every request
- MUST NOT log tokens or PII
- MUST use RLS for data isolation (future)
