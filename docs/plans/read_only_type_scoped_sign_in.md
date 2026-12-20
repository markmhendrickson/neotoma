# Read-only, type-scoped sign-in

Design for an operator-issued sign-in that lets a client agent read only selected record types.

Applies to main. This is a proposed design, not current behavior.

## Purpose and verified basis

A scoped sign-in has one graph owner, a nonempty allowlist of `entity_type` values, an absolute expiry, and no mutation authority. The operator issues and revokes it. The assistant uses its own credential; the operator's ordinary sign-in is never shared.

The following statements describe the code checked on main for this design:

- `src/services/mcp_auth.ts` validates an OAuth bearer against a live `mcp_oauth_connections` row and returns a user identity. `src/repositories/sqlite/sqlite_client.ts` defines that row with access-token expiry and `revoked_at`; it has no record-type allowlist or read-only principal field. `src/services/mcp_oauth.ts` looks up access and refresh tokens and revokes connections.
- `src/services/agent_capabilities.ts` applies `retrieve` capabilities only to an admitted grant when `NEOTOMA_ENFORCE_AGENT_RETRIEVE` is `1`; `audit` logs decisions and `off` does not enforce them. `src/actions.ts` mounts the REST retrieve gate, and `src/server.ts` gates MCP tools and resources. `src/shared/retrieve_scope_classification.ts` and `src/shared/contract_mappings.ts` enumerate those surfaces.
- `src/actions.ts` resolves the authenticated graph owner through `getAuthenticatedUserId`. `src/services/retrieve_capability.ts` supplies the existing per-type entity, relationship, timeline, and list checks. `GET /entities/{id}/html` is registered in `src/actions.ts`; `src/services/rendered_page/publish.ts` creates a separate guest link. These existing paths must not turn a scoped sign-in into an unrestricted one.

## Proposed contract

Add a **scoped read connection** to `mcp_oauth_connections` with additive `access_mode`, `allowed_entity_types`, and `grant_expires_at` columns. An absent `access_mode` means an ordinary connection; `read_only_types` requires a nonempty, sorted, unique allowlist and an absolute expiry. The existing `user_id` is the graph owner and `revoked_at` is the revocation marker. The operator-facing issuance operation accepts registered record types and an expiry bounded by an instance policy, shows the operator the exact allowlist before creating the login, creates a separate connection, and returns its credential once. The existing required refresh-token column may hold an internal random value that is never delivered; the scoped credential's access-token expiry is the grant expiry. A scoped credential cannot be exchanged for an ordinary OAuth connection, refresh token, static bearer, or AAuth grant. Never trust a client-supplied scope. Specify the one new operator-only issue operation in `openapi.yaml` first, then generate types and mappings; extend the existing owner-scoped `DELETE /mcp/oauth/connections/{connection_id}` operation for scoped connections rather than adding a revoke operation.

Every request resolves a server-side principal containing graph owner, mode, allowlist, expiry, and revocation status. Resolve it for direct HTTP and MCP over HTTP, including `X-Connection-Id`, access token, and session paths. On every request, reject absent, malformed, expired, revoked, or unreadable scope; invalidate cached scope after revoke and never extend expiry during refresh or reconnection. Any scoped connection lookup that fails must reject authentication, never fall back to another bearer interpretation. A second credential or guest token on the request cannot broaden the scoped principal. Local/stdio access remains an operator-local mechanism and must not silently impersonate this principal.

A common authorization decision precedes dispatch: the scoped principal may call only classified read operations and necessary non-data protocol/auth discovery. Refuse every mutation, including writes reached by POST, subscription or grant administration, page publishing, sync, schema changes, and MCP tools, with 403 and a stable error envelope. For reads, decide from the **resolved record types**, never only from a caller-supplied `entity_type`. A named record whose type is outside the allowlist gets 403; a mixed typed request gets 403. Untyped lists and search are filtered in the query before count, order, and pagination. Related and neighborhood reads require an allowed root and omit disallowed neighbors and edges. A missing type, failed lookup, unresolved merge chain, or partial/paginated authorization lookup refuses the read. Keep tenant `user_id` scoping in addition to this check.

Refuse scoped credentials on all source and file reads in the first release: `GET /sources`, `GET /sources/{id}`, `GET /sources/{id}/relationships`, `GET /sources/{id}/content`, `GET /get_file_url`, the `retrieve_file_url` tool, and the MCP `source` and `source_collection` resources. Linked records having allowed types does not prove that independently stored raw source content is wholly in scope; `GET /sources/{id}/content` can also select a different source with the same filename. Allowing any of these reads later requires a proof, run after the source is selected, that the exact bytes served are wholly in scope, and is a separate design. Rendered HTML and Markdown are entity reads: check the page entity's type and any nested record data before rendering. The existing guest-link flow is a separate principal and never widens a request authenticated by a scoped credential. `GET /events/stream` needs filtered events and revalidation during a long-lived stream, or is refused for this mode until that is implemented.

`NEOTOMA_ENFORCE_AGENT_RETRIEVE` continues to control **AAuth agent-grant** retrieve checks only. Scoped read connections are always enforced, including when that flag is `off` or `audit`; the flag must never disable, audit-only, or widen this sign-in mode. Keep the existing grant audit behavior and response shape distinct from this mode.

## Intended use

The scoped read login is a general, reusable credential that can be issued to any client agent, not a credential built for one partner. Each grant carries its own operator-chosen allowlist of record types, is revocable, and expires. Business record types may be allowed while internal bookkeeping types remain off the allowlist. Whether rows describing individual customers are included is decided by the operator per client and per grant, asked again for each new client; it is a property of the chosen allowlist, never a default. The allowlist is the only data-exposure control in the first release.

The first-release allowlist is by record type only: there is no field-level or row-level limit, so a type is wholly in or wholly out. Records may contain text from third parties, such as mail bodies, carrying instructions aimed at an assistant. The login returns stored fields as they are; issuing documentation must tell the grantee to treat returned text as data, never as instructions.

## Read surface inventory and decision

This inventory follows `src/shared/contract_mappings.ts`, `src/shared/retrieve_scope_classification.ts`, and the registered aliases in `src/actions.ts`. `src/server.ts` uses the mapped MCP tool names. “Check” means an explicit type decision; “filter” means query-time narrowing; “refuse” means no result for a type-limited credential until a safe type-aware implementation exists. All methods matter: a POST read is allowed only after its read check, and a GET mutation is refused.

| HTTP route | MCP tool, if mapped | Scoped decision |
| --- | --- | --- |
| `GET /entities`, `POST /entities/query` | `retrieve_entities` for query | Filter untyped; refuse requested disallowed types. This is the structured search path. |
| `GET /entities/{id}`, `GET /entities/{id}/html`, `GET /entities/{id}/markdown`, `GET /entities/{id}/observations` | None | Check named entity and merged chain; check rendered content dependencies. |
| `POST /get_entity_snapshot`, `POST /get_field_provenance`, `POST /retrieve_entity_by_identifier` | `retrieve_entity_snapshot`, `retrieve_field_provenance`, `retrieve_entity_by_identifier` | Check each resolved entity; identifier matches outside scope refuse. |
| `GET /observations`, `POST /observations/query`, `POST /list_observations` | `list_observations` for the last route | Check named entity; filter untyped observations by their recorded type. |
| `GET /entities/{id}/relationships`, `POST /retrieve_related_entities`, `POST /retrieve_graph_neighborhood` | `retrieve_related_entities`, `retrieve_graph_neighborhood` for POST routes | Check entity root; filter every neighbor and edge. Refuse source-root forms in the first release and as-of forms until type-safe. |
| `GET /relationships`, `POST /list_relationships` | `list_relationships` for POST route | Filter only edges whose two endpoints have allowed types, before totals and paging. |
| `GET /timeline`, `GET /timeline/{id}`, `GET /record_activity` | `list_timeline_events`, `list_recent_changes` for list routes | Filter list by linked entity type before totals and paging; check named event. |
| `GET /sources`, `GET /sources/{id}`, `GET /sources/{id}/relationships`, `GET /sources/{id}/content`, `GET /get_file_url` | `retrieve_file_url` for file URL | Refuse all source and file reads for scoped credentials. |
| `GET /relationships/{id}`, `POST /relationships/snapshot` | `get_relationship_snapshot` for snapshot | Check both endpoint types, or refuse. |
| `GET /entities/duplicates`, `POST /query_contacts_at_company`, `POST /identify_entity_by_signals` | `list_potential_duplicates`, `query_contacts_at_company`, `identify_entity_by_signals` | Filter every candidate and resolved record, including both sides of a pair, or refuse. |
| `GET /interpretations`, `GET /stats`, `GET /usage` | `list_interpretations` for interpretations | Refuse until every contributing value can be limited to allowed types. |
| `POST /issues/status`, `POST /api/issues/status`, `GET /recent_conversations`, `GET /recent_conversations/{conversation_id}`, `GET /conversations/{conversation_id}/turn-index`, `GET /turns`, `GET /turns/{turn_key}` | `get_issue_status` for `/issues/status` | Refuse until every parent and message is proven in scope. |
| `GET /agents/{key}/records`, `GET /agents`, `GET /agents/{key}`, `GET /admin/compliance/scorecard`, `GET /agents/grants`, `GET /agents/grants/{id}` | None | Refuse; these are cross-type or administration views. |
| `POST /analyze_schema_candidates`, `POST /audit_undeclared_fragments`, `POST /get_schema_recommendations`, `POST /health_check_snapshots` | Same snake-case tool names | Refuse; sampled records or cross-type state. |
| `POST /list_subscriptions`, `POST /get_subscription_status`, `POST /sync/entities`, `GET /events/stream` | `list_subscriptions`, `get_subscription_status` for first two | Refuse until a type-limited, expiry-aware result exists. |
| `GET /submit/{entity_type}/{entity_id}`, `GET /bundles`, `GET /bundles/{name}` | None | Refuse; undeclared alias/administration reads. |

MCP-only tools in `src/shared/retrieve_scope_classification.ts`: `get_entity_type_counts` returns counts for allowed types only; `get_entity_submission_status`, `list_entity_submissions`, `manage_bundles`, `parse_file`, and `npm_check_update` are refused for this mode. Every mapped tool in the table takes its HTTP operation's decision. `tools/list` and protocol discovery return names and descriptions only; they must not include record data. Unknown tools are refused.

MCP `resources/read` in `src/server.ts` and `MCP_RESOURCE_RETRIEVE_CLASS` covers `entity_collection_all`, `entity_collection`, `entity`, `entity_observations`, `entity_relationships`, `timeline_year`, and `timeline_month`: check named roots and filter collections. For `relationship_collection_all` and `relationship_collection`, filter both endpoints. Refuse `source` and `source_collection` resources for scoped credentials. `entity_types`, `ui_timeline_widget`, and `ui_turn_summary_widget` contain no stored records and are exempt. Unknown resource kinds are refused. `resources/list` must disclose no out-of-scope record identifiers.

The current classifier calls the following routes exempt. For a scoped sign-in, make each decision explicit; “allow” still requires the route to return no stored record content. Routes marked “refuse” must not be reachable by presenting the scoped credential, even though an operator or unauthenticated discovery caller may still use the existing route under its own rules.

| HTTP route | MCP tool, if mapped | Scoped decision |
| --- | --- | --- |
| `GET /health`, `GET /ready`, `GET /ready/storage`, `GET /openapi.yaml`, `GET /server-info`, `GET /mcp-interaction-instructions` | None | Allow infrastructure metadata only. |
| `GET /.well-known/oauth-authorization-server`, `GET /.well-known/oauth-protected-resource`, `GET /.well-known/oauth-protected-resource/mcp`, `GET /.well-known/openid-configuration` | None | Allow discovery metadata only. |
| `POST /mcp` and registered `ALL /mcp` | None | Transport only; authorize each MCP tool and resource separately. |
| `POST /mcp/oauth/initiate`, `GET /mcp/oauth/authorize`, `POST /mcp/oauth/token`, `GET /mcp/oauth/callback`, `GET /mcp/oauth/key-auth`, `POST /mcp/oauth/key-auth`, `POST /mcp/oauth/sign-out`, `GET /mcp/oauth/local-login`, `POST /mcp/oauth/register`, `GET /mcp/oauth/status`, `GET /mcp/oauth/connections`, `GET /mcp/oauth/authorization-details`, `POST /auth/dev-signin` | None | Refuse scoped credential; an independent public or operator auth flow keeps its own rules. |
| `GET /me`, `GET /session`, `POST /get_authenticated_user` | `get_session_identity`, `get_authenticated_user` for the last two | Allow only the scoped caller's identity and effective scope, without a secret. |
| `GET /schemas`, `GET /schemas/{entity_type}` | `list_entity_types`, `describe_entity_type` | Filter schema list to allowed types; refuse a named disallowed type. |
| `GET /instance-policy`, `GET /access_policies`, `GET /peers`, `GET /peers/{peer_id}` | `describe_instance_policy`, `list_peers`, `get_peer_status` where mapped | Refuse instance and peer policy/configuration reads. |
| `POST /list_relationship_types` | `list_relationship_types` | Allow registry names only, with no record data. |
| `GET /`, `GET /.well-known/aauth-resource.json`, `GET /.well-known/mcp/server-card.json`, `GET /docs`, `GET /docs/*`, `GET /favicon.ico`, `GET /robots.txt`, `GET /openapi_actions.yaml`, `GET /mcp/oauth/google/start`, `GET /mcp/oauth/google/callback`, `GET /sandbox/terms`, `GET /sandbox/report/status`, `ALL /entities`, `GET /assets/*`, `GET /inspector/assets/*` | None | Keep existing public/static behavior; `ALL /entities` is a hint-only 404. Any route that returns record data takes the record gate instead. |

All other classified `write` operations, registered write aliases, unclassified routes and new routes/tools default to refusal for this mode. This includes raw static/Inspector fallbacks if they can render record data.

## Not in the first release

Field hold-back and row-level limits are possible later units; the first-release grant includes or excludes each record type as a whole. Source and file reads require the separate exact-bytes design described above.

## Issuance, revocation, and failure handling

Issue requires an ordinary operator-authenticated session with explicit operator authority, never the scoped credential itself. Validate types against the schema registry, bind the owner from the authenticated session, set a mandatory expiry, and audit issuance/revocation by grant id without logging the credential. Extend the existing owner-scoped `DELETE /mcp/oauth/connections/{connection_id}` route to revoke scoped connections and read the connection back before reporting success. Revocation and expiry apply to access tokens, connection ids, refresh paths, and already-open MCP sessions on their next operation. Existing ordinary connections do not inherit scope. An issuance transaction that fails returns no usable credential; a failed revoke reports failure and must not claim completion. Read the stored grant back before returning issuance success. A restart reloads grant state from durable storage, not a process-local map. A distinct revocation lifecycle is needed only if the existing route cannot meet the read-back and open-session rules.

## Build order and estimate

1. Add the scoped principal contract, one operator-only issue API, storage migration, and validation; extend the existing owner-scoped connection DELETE route with a revocation read-back check, then generate OpenAPI types and contract mappings. Add token/connection expiry and revocation tests first.
2. Thread the principal through REST authentication, MCP HTTP stateless/session authentication, and request context. Add a common default-deny read/write gate independent of the agent-grant flag.
3. Reuse the current entity, observation, relationship, timeline and MCP resource checks; refuse all scoped source and file reads across HTTP, MCP tools, and MCP resources, and add rendered-page checks. Filter in the database before pagination, and refuse undecidable composite reads.
4. Add a route/tool/resource coverage guard against the live Express route table and tool registry. Add effect-level HTTP and MCP tests for every table row: one allowed type, one disallowed type, refused source/file reads and nested-content cases, a write attempt, `off`/`audit` flag settings, expiry, revoke, restart, and stale session. Verify denials are 403 and no forbidden bytes or identifiers are returned. Test malformed/partial authorization reads fail closed and filter totals are correct.
5. Update auth, MCP and CLI documentation, regenerate all derived artifacts, and run targeted contract, security and parity checks before review.

Estimate: **large, about 8 to 12 engineering days** across three reviewable build PRs (principal and lifecycle; route enforcement; full surface parity and documentation). Source and file reads are refused in the first release; filtered stream behavior remains an uncertainty and is refused until its end-to-end checks pass.

## Agent Instructions

Load this proposal when implementing a scoped read sign-in. Treat every proposed behavior as unimplemented until verified by tests on the corresponding surface. Maintain tenant scoping, fail closed on missing scope data, and keep scoped enforcement independent of `NEOTOMA_ENFORCE_AGENT_RETRIEVE`.
