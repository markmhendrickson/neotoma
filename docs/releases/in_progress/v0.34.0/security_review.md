# Security review — v0.34.0

Prepared manually using the `scripts/security/ai_review.js` review sections. Provider: `none` (manual review). `npm run security:ai-review` was not run.

## Scope and limits of this review

- Compare base: `v0.33.0`. Head: the `release/v0.34.0` candidate (version bump commit on top of `160aa27`).
- **The pull request list could not be derived from git history in this checkout.** The checkout is a shallow clone holding a single base commit (`160aa27`, "Read-only sign-in unit 7 of 9 ... (#3051)"). The `v0.33.0` tag and the commit that set `package.json` to `0.33.0` are not present, and the run had no network to deepen the clone. The range is reported as about 43 commits and 33 pull requests touching about 210 files, but no individual pull request other than #3051 can be named from the checkout.
- This review is therefore organized by **change area**, one section per item in the approved release notes, in risk order. Each area names the source and test files found in the tree at head and what their test bodies assert. Before execute, a reviewer with full history MUST run `git log --oneline --merges v0.33.0..HEAD` and confirm every pull request in the range maps to one of the areas below; any pull request that does not map is not covered by this review.
- Pull requests not individually identified: all of them except #3051. Each is covered only through the change area it belongs to.

## Gate results

| Gate | Command | Result |
|------|---------|--------|
| G1 | `npm run security:classify-diff -- --base v0.33.0 --head HEAD --json` | **Not run.** The base ref is not present in the shallow checkout. Treated as `sensitive=true` by inspection: the range changes `src/actions.ts` (signed requests, scoped grant routes), `src/services/mcp_oauth.ts`, `src/crypto/auth.ts` and new authentication paths for scoped read principals. |
| G2 | `npm run security:lint` | **Ran.** 0 errors, 142 warnings across 499 files: 134 `unauth-public-route` and 8 `local-dev-user-widening`. These warning classes match the existing baseline (for example `src/services/sandbox_mode.ts`, `src/shared/harness_force_mode.ts`); this run cannot diff them against v0.33.0. |
| G3 | `npm run security:manifest:check` | **Not run successfully.** Fails at import: `js-yaml` is not installed (no `node_modules`, no network to install). |
| G3 | `npm run test:security:auth-matrix` | **Not run.** `vitest` is not installed in this checkout. |
| G4 | `npm run security:ai-review` | Not run; this file was written manually. |

CI or the operator MUST run G1 against `v0.33.0`, `npm run security:manifest:check`, `npm run test:security:auth-matrix`, and the test files named below before Step 4.

## Findings by change area (risk order)

### 1. Authentication and signing

**1a. Read-only sign-in limited to chosen record types (includes #3051).**
- Source: `src/services/scoped_read_connection.ts`, `scoped_reads.ts`, `scoped_entity_reads.ts`, `scoped_meta_reads.ts`, `scoped_field_rules.ts`; grant routes `POST /mcp/oauth/scoped-grants` and `DELETE /mcp/oauth/scoped-grants/:grant_id` in `src/actions.ts`. Design: `docs/plans/read_only_type_scoped_sign_in.md`, `docs/plans/read_only_type_scoped_sign_in_read_surfaces.md`.
- Flags: `NEOTOMA_SCOPED_READS_ENABLED` and `NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED`, each on only when set to `"1"`. Both are off by default, which matches the release note.
- Alternate-path auth: a scoped principal authenticates only through the stored credential digest; grant ids and connection ids are not accepted as bearers; revoked and expired grants are refused. Issue requires a signed request from a declared operator key.
- Guest-access widening: none found. Reads are limited to allowed types; a missing record and an excluded record give the same not-found answer. Instance, peer, stats and relationship-type views stay refused for the scoped principal.
- Tests read: `tests/security/scoped_grant_operations.test.ts`, `scoped_grant_real_verifier`, `scoped_grant_policy_http`, `scoped_grant_remote_branch`, `scoped_grant_status_remote_route`, `scoped_connections_remote_route`, `scoped_read_rest_auth`, `scoped_read_entity_reads`, `scoped_read_schema_identity`, `scoped_source_and_relationship_reads`; `tests/services/scoped_read_authentication.test.ts`; `src/services/__tests__/scoped_read_connection.test.ts`. They drive a real Express app over HTTP, including refusal while each flag is off.
- New routes: the two grant routes MUST appear in `scripts/security/protected_routes_manifest.json`; this could not be confirmed (G3 not run).

**1b. Signed request checking.**
- Source: `src/crypto/auth.ts`, `src/services/signed_request_nonce_store.ts`, `src/actions.ts`.
- The signed message binds method, path with query, timestamp, nonce and body. Tests (`tests/security/ed25519_signed_request_replay.test.ts`, `tests/unit/signed_request_nonce_store.test.ts`) assert acceptance of a fresh request and refusal of nonce reuse, out-of-window timestamps, changed method, path, query or body, edited timestamp or nonce, the older header format and a malformed nonce.
- This is a header-format change for signed-request clients; it was documented as breaking in the v0.33.1 notes, which were not published as a separate release. See residual risks.

**1c. Sign-in return address checking.**
- Source: `src/services/mcp_oauth.ts` (`validateRedirectUri` and related helpers).
- Tests: `tests/integration/mcp_oauth_trusted_callback.test.ts`, `src/services/__tests__/mcp_oauth.test.ts`, `tests/contract/mcp_oauth_authorize_responses.test.ts`. A configured callback authorizes only its exact path; other paths on the same host, path walks and unconfigured hosts are refused; built-in hosts accept only their known callback paths; refusal bodies do not echo the request query.

### 2. Store and schema

**2a. Refused store leaves no record; in-batch collisions refused.** `storeStructuredForApi` in `src/actions.ts`. Tests `tests/integration/store_refusal_leaves_no_entity_row.test.ts` and `tests/integration/store_partial_write_2144.test.ts` assert no entity row remains after a refusal, including on replay. No authorization change.

**2b. Refused relationships reported.** `src/services/store_relationships.ts` (`relationships_refused`, `complete`). Tests in `tests/integration/relationship_write_capability_surfaces.test.ts` assert only allowed edges are written and refused edges are listed, on MCP and REST. Improves visibility of capability refusals; no widening.

**2c. File bytes restore and CLI resend.** `src/services/raw_storage.ts`, `src/cli/store_file_fallback.ts`. `tests/services/raw_storage.test.ts` asserts a stored file replaced by a link is rewritten in place without touching the outside file, and a linked parent directory is refused. The CLI resends bytes only after the server's explicit file-path refusal and not for reference storage (`tests/cli/cli_store_file_path_retry.test.ts`).

**2d. Merge reversal.** `src/services/entity_merge.ts` (`reverseEntityMerge`). Tests in `tests/integration/merge_repoint_relationship_edges.test.ts` assert reversal is refused for another user, an unknown id, a second reversal and changed state, and that a mid-way fault rolls back. The function is not reachable from a route, MCP tool or CLI command in `src/`, so it adds no new external surface in this release.

**2e. Identity matching and schema patterns.** `src/services/entity_resolution.ts`; `src/services/safe_pattern.ts`. `tests/security/schema_pattern_bounds.test.ts` asserts the newly accepted repeated-group shape still matches in bounded time on long failing inputs, and that variants with optional or varying separators stay refused.

### 3. Storage disclosure and Inspector

- `src/services/storage_disclosure.ts`. `tests/integration/storage_disclosure_surfaces.test.ts` asserts that a non-local caller (forwarded address or MCP HTTP session) receives the driver name but no database path or data directory, and that a remote database URL is never returned. Local detection relies on the existing local-request helper.
- Inspector: `src/services/inspector_mount.ts` sets the robots meta tag and `X-Robots-Tag` on private instances (`tests/integration/inspector_bundled_mount.test.ts`). That test file did not appear in a CI lane by search; see residual risks.

### 4. Publishing

- `.github/workflows/npm-publish.yml`: trusted publishing first with an empty token, token step only after that fails. `tests/scripts/npm_publish_workflow.test.mjs` runs the workflow scripts against a fake npm. The token remains a repository secret used only on fallback.

### 5. Remaining areas

- Health check write probe (`src/services/readiness.ts`), setup guide starter prompts, site version resolution, instruction file references, hosted config restart-policy check, and documentation reconciliation. No authentication, routing or data-access change found in these areas. Summary-level only: tests not read in depth for the documentation-only changes.

## Suggested negative tests

- A scoped principal requesting a type count or stats view is refused (asserted for `/stats`; repeat for any new count route if one is added).
- Grant issue and revoke routes refused without the operator flag on a deployed instance (post-deploy probe).
- Protected-routes manifest contains both scoped grant routes (G3 check).
- A storage disclosure request through a proxy hop with a local forwarded address does not receive the path when the instance is behind a trusted proxy.
- Run `tests/integration/inspector_bundled_mount.test.ts` in a CI lane so the noindex headers are enforced.

## Residual risks

- Pull request coverage is by change area, not by pull request, because history was unavailable. A pull request in the range that does not map to an area above is unreviewed.
- G1, G3 and the auth matrix did not run in this checkout.
- The signed-request nonce record is process-local; another or a restarted process relies on the timestamp window alone (documented in known limitations).
- The scoped read feature is off by default; its security posture when enabled depends on operator configuration of declared operator keys.
- The release notes do not carry a "Breaking changes" section. The v0.33.1 notes listed the signed-request header change and the account-check storage field rename as breaking, and both ship to npm users for the first time in this release.

## Sign-off

Verdict: **with-caveats**. No blocking finding was identified in the areas reviewed. Caveats: G1, G3 and the auth matrix must run in CI against the release head, and the pull request to change-area mapping must be confirmed from full history before Step 4.
