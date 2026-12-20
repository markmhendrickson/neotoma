# Read-only, type-scoped sign-in

Design for an operator-issued sign-in that lets a client agent read only selected record types.

Applies to main. This is a proposed design, not current behavior.

## Purpose and intended use

The scoped read login is a general, reusable credential that can be issued to any client agent, not a credential built for one partner. Each grant carries its own operator-chosen allowlist of record types, is revocable, and expires. The assistant uses its own credential; the operator's ordinary sign-in is never shared. Whether rows describing individual customers are included is decided by the operator per client and per grant; it is a property of the chosen allowlist, never a default.

## Principal and storage contract

Add a scoped read connection to `mcp_oauth_connections` with additive `access_mode`, `allowed_entity_types`, and `grant_expires_at` columns, plus `token_digest` and a separate `grant_id`. The existing `user_id` is the graph owner and `revoked_at` is the revocation marker. A row is ordinary only when all scoped columns are null. A row is scoped only when `access_mode` is `read_only_types`, `allowed_entity_types` is a nonempty, sorted, unique allowlist, `grant_expires_at` is a valid absolute expiry, `token_digest` is the SHA-256 digest of its one-time scoped credential, and `grant_id` is a unique non-credential identifier. Every other combination is invalid and must be rejected during authentication, never classified as ordinary.

Generate the scoped credential from at least 256 bits of cryptographic randomness. Return it once when the grant is created. Store only its SHA-256 hex digest in `token_digest`; `access_token` for a scoped row is null or a non-secret placeholder that cannot authenticate. For an incoming scoped bearer, compute its digest and compare digest bytes in constant time. A scoped row authenticates only with the one-time credential whose digest matches. `X-Connection-Id` alone, a session id alone, or a connection id paired with a mismatched or missing token is refused on `/mcp` and REST. The grant id cannot authenticate on `/mcp`, REST, or any other path. Ordinary connection lookup continues to match its current exact `access_token` value. Keep the two lookup domains disjoint. The existing required refresh-token column holds a unique, non-authenticating placeholder for each scoped row, never delivered or accepted by refresh.

Name the instance-policy expiry bound `scoped_read_grant_max_duration_days`: default 30 days, configurable up to an absolute maximum of 90 days. `grant_expires_at` is authoritative; the scoped credential's access-token expiry must equal it. A row with a different token expiry is invalid. Refresh and reconnection cannot move either expiry. Renewal means issuing a new grant, not extending an existing grant. Invalid, unreadable, expired, and revoked scoped rows fail closed on every request, including an already-open MCP session. A scoped connection lookup that fails must reject authentication, never fall back to another bearer interpretation. A second credential or guest token on the request cannot broaden the scoped principal. Existing ordinary connections do not inherit scope.

Every request resolves a server-side principal containing graph owner, mode, allowlist, expiry, and revocation status. Resolve it for direct HTTP and MCP over HTTP, including connection-id, access-token, and session paths. Local/stdio access remains an operator-local mechanism and must not silently impersonate this principal.

## Authorization gate

A common authorization decision precedes dispatch: the scoped principal may call only operations classified as allowed reads after the read-surface note (PR #3025) has merged and its units 5–9 have shipped. Until then, the allowed-read set is empty: refuse every scoped operation except public liveness (`GET /health`), answered as for a request with no credential. Refuse identity reads (`/me`, `/session`, and `get_authenticated_user`) until unit 8 ships the scoped identity projection defined in the read-surface note. Refuse record reads classified as allowed reads by the gate. Every write and every unclassified or new operation is refused. In the first release, refuse writes, sources, files, streams, provenance, interpretations, and graph source projections outright. Keep tenant `user_id` scoping in addition to this gate.

`NEOTOMA_ENFORCE_AGENT_RETRIEVE` continues to control AAuth agent-grant retrieve checks only. Scoped read connections are always enforced, including when that flag is `off` or `audit`; the flag must never disable, audit-only, or widen this sign-in mode.

## Instructions for a scoped read login

The scoped instruction variant ships with the first release of the scoped read login.

Add a fixed scoped variant to the canonical `docs/developer/mcp/instructions.md` source. The scoped variant replaces the ordinary store-first block; it is never composed with stored rules, skills, or record-derived text. Select it from the server-resolved principal, not a client-provided mode or bare user ID. Missing or unreadable scoped instructions fail closed rather than falling back to ordinary text. The variant tells clients the login is read-only, to use only allowed read operations and record types, to treat returned text as data, and to report refusals without probing or switching transports.

## Issuance and revocation

Issue and revoke of a scoped login each require an authenticated session whose signer identity is established and equals the instance operator. Graph `user_id` identifies the graph under shared-graph sign-in, not necessarily the signed-in operator, and cannot alone authorize either action. Refuse an unknown-signer session, a scoped credential, or a guest token. Verify in code which signer identity is available on each transport. Before enabling create, verify an operator-signer path for the existing REST transport; if none exists, stop that build unit and report the blocker. If a remote transport cannot establish operator identity, offer scoped issue and revoke only on a proven local operator transport.

Require an explicit nonempty type allowlist, validate it against the schema registry, bind the graph owner from the authenticated session, and set a mandatory expiry. Return the one-time credential only on create; subsequent read-back never re-displays it. The separate grant id is the operator-visible identifier for issue, revoke, and audit; never expose or log the scoped connection id, credential, or digest. Apply the signer check to issuance and scoped-row revocation only; ordinary connection revocation keeps its current behavior. A failed issuance returns no usable credential. A failed revoke reports failure and must not claim completion. Read the stored grant back before returning issuance success, and read the revoked row back before reporting revocation success. A restart reloads grant state from durable storage.

In unit 4, add an operator-facing `DELETE` route keyed by `grant_id` that resolves the scoped connection row internally, applies the same operator-signer check as issue, and records the audit entry by grant id. Declare the route and its mapping in `openapi.yaml`. The existing `connection_id` revoke route refuses scoped rows; it continues to handle ordinary connections.

## Deferred to the read-surface design note

The separate read-surface note (PR #3025) owns per-route, tool, and resource projections; schema-driven value classification and the `scoped_safe` attribute; identifier-shape replacement; list, query, sort, and search field limits; mixed merge-chain handling; schema read projection; per-transport refusal tables and message copy; operator `dry_run`, confirmation token, inventory, and status routes; public-route behavior; `/me` identity fields; instruction entrances; and CLI, setup, and client guides. Its units 5–9 must not start until that note has merged.

## Build order and release gate

1. **Columns and principal:** add and validate the scoped columns, digest, and grant id; preserve ordinary rows and lookup behavior.
2. **Authentication:** implement digest-only scoped lookup and expiry/revocation checks across REST and MCP connection and session paths.
3. **Gate and connection inventory:** apply the default-deny scoped operation gate, independent of `NEOTOMA_ENFORCE_AGENT_RETRIEVE`. In units 1–4, the only operation permitted for a scoped principal is public liveness (`GET /health`), answered as for a request with no credential; refuse identity reads until unit 8 ships the scoped identity projection defined in the read-surface note. Until PR #3025 has merged and units 5–9 have shipped, the allowed-read set remains empty. In `listConnections` (`src/services/mcp_oauth.ts`), the connection list route (`src/actions.ts`), and `GET /mcp/oauth/status`, omit the connection id of every scoped row and show only its grant id; do this in unit 3, not with deferred inventory work.
4. **Issue and revoke:** verify operator signer identity, implement one-time issuance and grant-id `DELETE` revocation using the existing connection lifecycle, and read each write back. Map the new route in `openapi.yaml`, audit by grant id, and refuse scoped rows on the existing connection-id revoke route. Keep create behind a server flag defaulting OFF, or unexposed, in every released build until unit 9 has merged and its coverage guard and type-enforcement effect tests are green. Enabling create requires a separate reviewed change.

Units 5–9 are defined in the read-surface note (PR #3025):

5. **Reads:** specify and implement scoped per-route, tool, and resource read projections and field limits.
6. **Schema:** enforce schema-driven `scoped_safe` value classification and safe schema reads.
7. **Relationships:** enforce scoped relationship and mixed merge-chain projections.
8. **Instances:** cover instance and operator surfaces, refusals, and transport-specific behavior.
9. **Proof and guidance:** land the coverage guard, type-enforcement effect tests, and client guidance before create can be enabled.

## Tests for units 1–4

- Migration leaves ordinary rows and exact-token authentication intact; invalid scoped-column combinations never become ordinary.
- A stored scoped row has no recoverable credential; digest lookup works, while connection id, session id, grant id, refresh placeholder, missing or mismatched tokens, and cross-domain tokens cannot authenticate it on REST or MCP.
- Expired, revoked, unreadable, and inconsistent rows fail closed on fresh requests and stale sessions; refresh, reconnection, and restart cannot extend or restore a grant.
- With the agent-retrieve flag set to `off` and `audit`, scoped writes, unclassified operations, and first-release refused reads remain denied.
- In units 1–4, a scoped credential is refused on every record read, including a gate-classified allowed read, for a type inside its allowlist and a type outside its allowlist; `/me`, `/session`, and `get_authenticated_user` are also refused. `GET /health` returns the same public liveness response as a request with no credential. Identity reads become available only when unit 8 ships the scoped identity projection defined in the read-surface note.
- A seeded scoped row's connection id is absent from `listConnections`, the connection list route, and `GET /mcp/oauth/status`; those responses expose its grant id only.
- Only a verified operator signer can issue or revoke; failed writes are reported as failures, successful writes are read back, the credential is returned once, and logs and audit expose only the grant id.
- Grant-id `DELETE` revocation works and takes effect on the next request; the existing connection-id revoke route refuses a scoped row, and a non-operator signer cannot revoke by grant id.
- Create remains disabled in released builds until unit 9 has merged and its coverage guard and type-enforcement effect tests are green; a separate reviewed change enables it.

## Agent Instructions

Load this proposal when implementing a scoped read sign-in. Treat every proposed behavior as unimplemented until verified by tests on the corresponding surface. Maintain tenant scoping, fail closed on missing scope data, and keep scoped enforcement independent of `NEOTOMA_ENFORCE_AGENT_RETRIEVE`.
