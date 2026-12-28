# Security review — v0.34.0

Prepared manually using the `scripts/security/ai_review.js` review sections. Provider: `none` (manual review). `npm run security:ai-review` was run on the release head with provider `none` (scaffold only, no model); this file is the filled review.

## Scope and limits of this review

- Compare base: `v0.33.0`. Head: the release candidate head of pull request #3055.
- The first draft of this review was written on a shallow clone and was organized by change area without the commit list. The session has since run the gates on a full-history checkout and supplied the commit list; both are recorded below. This build is still a shallow clone, so the G1 result and the range below are the session's results, not reruns in this build.
- Range: `git log v0.33.0..HEAD` lists 98 commits at head `fb52e668f` (the last code commit; later commits change only documents). Every commit maps to a change area in "Findings by change area", or to "release and docs" when it touches only documentation, design notes or the release files. No commit falls outside the areas below, so no area was added.

### Commit to change area

Area keys: 1a read-only scoped sign-in; 1b signed requests; 1c sign-in return addresses; 2a refused store and in-batch collisions; 2b refused relationships; 2c file bytes restore and CLI resend; 2d merge reversal; 2e identity matching and schema patterns; 3 storage disclosure and Inspector; 4 publishing; 5 remaining areas; release and docs.

| Commit | Subject | Area |
|--------|---------|------|
| `fb52e668f` | Supplied signing secrets (peer shared secret, webhook secret) must be at least 6 characters, the length name matching can protect; a shorter one is refused with a validation error over REST, MCP and the service calls, and omitting it still generates one. Stored-value reads for name withholding are scoped by the entity's owner and read fragments under any key the way the redactor reads them | 3 |
| `26e208393` | Read and search: one reading of JSON text (layers up to four, unreadable text withheld) is used for field removal, value collection, name filtering and the lexical search text; names that are judged beside text that may name a signing field but cannot be read are withheld, and unreadable snapshot text is left out of the search text | 3 |
| `5df10233f` | Read and search: JSON text held as a string is read through nested layers (up to four), and text that may name a signing field but cannot be parsed, or nests deeper, is withheld whole rather than passed through; the same rule applies to raw fragment text in the lexical search haystack | 3 |
| `87510f5f0` | Read and search: entity data held as JSON text is read as the structure it encodes under any key (not a fixed set), including list items and the stored-value collection, and raw fragment text in the lexical search haystack is filtered the same way | 3 |
| `25b4f6f8d` | Mirror: a pass that cannot read the stored records it needs (entity and profile indexes, entity and profile rebuilds, local and remote) fails with a typed error that names no record, path or value instead of returning normally; both rebuilds report earlier files left in place the way the incremental path does; the local read recognizes only a missing table it queried, so another lookup failure still refuses the read | 3 |
| `9e10809ca` | Tests only: the raw-text and memory export reads, a name inside entity data held as JSON text, and stored source content that cannot be read and names a signing field written with JSON escapes (refused) | 3 |
| `650c509b6` | Read surfaces: the raw-text entity reads (REST markdown, MCP markdown) and the memory export check names against every stored version, as the JSON reads do; entity data held as JSON text is read as the structure it encodes, so a name inside it is replaced; a source that cannot be parsed and may name a signing field (plainly or with JSON escapes) is refused | 3 |
| `2a5f56b8c` | Mirror cleanup: a rebuild uses the same filtered view and ownership-based cleanup as an incremental write; an incomplete cleanup is reported to the caller (a typed error that names no path or value) and for owned files that cannot be read or were edited, whatever their names; a profile folder that is also the canonical folder keeps the canonical file; names compare under full Unicode case folding; the stored-field lookup also reads rows that write field names with JSON escapes | 3 |
| `367d165a8` | Mirror cleanup: every removal path needs proof that the mirror wrote the file for this record (manifest owner, including the owning profile, or the file's own header) and that it is unchanged; files left in place are reported without their paths; names are compared under Unicode normalization | 3 |
| `d2e2d9a86` | Mirror cleanup: earlier generated files are removed only when the mirror recorded them for the same record and they are unchanged; names that contain a short stored value as a whole word are replaced like longer ones | 3 |
| `938cf03da` | Mirror, search text, embeddings and CLI: finish the filtered view of stored records (ownership-based cleanup of earlier generated files, escaped field names, embedding text, recent-event labels) | 3 |
| `fc71fbd0e` | Search and mirror: apply stored values per record, load them for every searched name, and clean files generated from earlier names | 3 |
| `9c90bd770` | CLI: remove an import the local read no longer uses | 3 (cleanup only) |
| `354a8cdcb` | Release documents: record the gates on the new code head and refresh the test catalog | release and docs |
| `3b5e4d246` | Mirror and local read: build every output from one filtered view of the record | 3 |
| `6c5ff9b13` | Release documents: record the gates on the code head and refresh the test catalog | release and docs |
| `e0e7ec64d` | Test that the local database read refuses when the stored-value lookup fails | 3 (test only) |
| `899f6b918` | Profile file names use the withheld snapshot, earlier files are removed, and an unreadable stored-value lookup refuses the read | 3 |
| `349dc0955` | Merge main into the v0.34.0 release branch | release and docs (merge of main) |
| `351047c8f` | Readiness: closed /ready response contract and an HTTP-level effect test (#2281) (#3064) | 5 |
| `4ac5b5649` | Release notes: add the breaking-changes note for webhook and peer secrets | release and docs |
| `5b9ec7462` | README: state the REST path count that openapi.yaml now has | release and docs |
| `7ac1be485` | Release documents: cover the follow-up commits and refresh the test catalog | release and docs |
| `2493a936d` | Apply the same output handling to watch and stream outputs | 3 |
| `d876117b9` | Close two read-path gaps, declare the new refusal responses and run the new suites in a PR lane | 3 |
| `7d774ffe5` | Release documents: cover the sign-in routes change, the docs preview cleanup and the read-surface hardening on the exact head | release and docs |
| `833c6f981` | Harden how selected stored fields are returned by read surfaces | 3 |
| `57776ca92` | Merge main into the v0.34.0 release candidate | release and docs (merge of main) |
| `63c121984` | Sign-in routes, signer handling, redirect checks and documentation (#3060) | 1a, 1b, 1c |
| `880864565` | Clean up docs previews of every closed PR and add a weekly sweep (#3062) | 5 |
| `66be2f906` | Merge main into the v0.34.0 release candidate | release and docs (merge of main) |
| `9f8d3269a` | Read-only sign-in unit 8 of 9: prove first-release refusals (replaces 3052) (#3056) | 1a |
| `c77503c41` | Regenerate the test catalog for the dry-run collision test | release and docs |
| `44d021db7` | Record full-history gate results and the commit mapping in the v0.34.0 security review | release and docs |
| `0aa78ffbb` | Correct the v0.34.0 release supplement claims and add Breaking changes | release and docs |
| `2b0dc82de` | Test the dry-run report of an in-batch collision on the REST store path | 2a |
| `0c8f73064` | docs: state the 0.34.0 version in the README and known limitations | release and docs |
| `0cbd3e392` | Correct signed-request wording in v0.34.0 coverage review | release and docs |
| `f9b24049c` | Add v0.34.0 test coverage review | release and docs |
| `536ff0199` | Add v0.34.0 security review | release and docs |
| `d8c987dc4` | Bump version to 0.34.0 and update supported versions table | release and docs |
| `e98421cea` | Add v0.34.0 release supplement | release and docs |
| `160aa2701` | Read-only sign-in unit 7 of 9 (#3051) | 1a |
| `b0e7b88c0` | Disclose the real database to agents and the Inspector (#3049) | 3 |
| `f2cc629bd` | Read-only sign-in unit 5 of 9 (#3044) | 1a |
| `c5a85b97b` | docs: reconcile business data scope across core pages (#3038) | release and docs |
| `5e2be444d` | Scoped grants: operator issue and revoke over REST (#3037) | 1a |
| `686c1fa5e` | npm publish: try trusted publishing first, keep the token as a bridge (#3035) | 4 |
| `7228c5884` | Read-only sign-in: default-deny scoped dispatch and grant-only connection inventory (#3030) | 1a |
| `86f75e8c6` | docs: read-surface contract for the read-only, type-scoped sign-in (#3025) | 1a (design) |
| `8facdb2e8` | Scoped read authentication (#3028) | 1a |
| `cf0128829` | Read-only sign-in unit 1 of 9: scope columns and strict validation (#3026) | 1a |
| `f6c1e2efd` | Neotoma design: read-only type-scoped sign-in (#2994) | 1a (design) |
| `a26ac55fb` | Setup guides: after-connect starter prompts and parity test (#3022) | 5 |
| `9a28bd2d8` | Detect restart-policy drift in Fly configs (#3018) | 5 |
| `5096f02c1` | Use npm latest in public site builds (#3014) | 5 |
| `dddf61001` | Show server identity on every Inspector page (#3011) | 3 |
| `2988826aa` | Design observation append-only guard, lawful erasure, and compaction order (#3001) | release and docs (design only) |
| `3efb6503f` | Merge recovery slice: record and apply an inverse for entity merges (#2998) | 2d |
| `f460408e0` | Test incremental schema metadata after activation (#3000) | 2e (test only) |
| `85db5cd6f` | State history claims by write path in the public guides (#3006) | release and docs |
| `458399fb0` | Say when a correction wins, the same way in tool text, specs and sync docs (#3004) | release and docs |
| `abb74eb00` | Prevent indexing of private instances and guide signed-out visitors (#2992) | 3 |
| `4756c9849` | Bind Ed25519 request signatures to a timestamp, nonce, method and path (#2997) | 1b |
| `af80261a1` | State the correction condition in the sync, conflict and Inspector guides (#2990) | release and docs |
| `0c7881682` | Remove history guarantees from API descriptions and the deletion and compliance pages (#2985) | release and docs |
| `438c6c1f6` | CLI resends file bytes when the server refuses a file path (#2984) | 2c |
| `cda794ffa` | Pin the published version in site install guidance (#2979) | 5 |
| `0d04434dd` | Keep title-like URL tokens in person and contact identities (#2976) | 2e |
| `831145d4d` | store answers success when it refuses some or all of the call's relationships (#2965) | 2b |
| `694287939` | Lighten the Follow a Record visual plates (#2973) | release and docs |
| `791166561` | Match OAuth redirects to documented callback paths (#2971) | 1c |
| `bf254c43d` | Storing the same bytes again restores a missing stored file (#2977) | 2c |
| `91a3ce74d` | Health check that fails when the store cannot write (#2949) | 5 |
| `4a83930e3` | Point AGENTS.md and foundation-config at instruction files that exist (#2960) | 5 |
| `5ba8c1b2a` | Merge pull request #2959 | 2a |
| `a06294d42` | Merge pull request #2958 | 2a |
| `a80b8686c` | Refuse a target_id conflict against a record the same batch would create | 2a |
| `742a24bc4` | Regenerate the test catalog for the new store test | 2a |
| `d0f478242` | Fix the identity-basis type and reject-policy fixture; run the refused-store tests in CI | 2a |
| `aea283d26` | Refuse colliding new records of one batch in the dry run | 2a |
| `f0ff4fcbf` | Narrow the separator exception and add refusal tests | 2e |
| `a029c5edc` | Format actions.ts and give the refusal test's schema an identity rule | 2a |
| `0d29565b1` | fix(store): a refused store leaves no half-created entity row | 2a |
| `962466d40` | Accept separator-led repeated groups in schema patterns | 2e |

## Gate results

| Gate | Command | Result |
|------|---------|--------|
| G1 | `npm run security:classify-diff` (base `v0.33.0`, head `fb52e668f`) | **sensitive: true.** 342 changed files; 10 concerns: openapi-security, protected-routes-manifest, security-gates, auth-middleware, middleware, inspector-mount, root-landing, local-auth, subscriptions, sync. The count is higher than the earlier run because main's merged work since then (sign-in routes, docs previews, readiness response) is part of the diff. Run on a full-history checkout. |
| G2 | `npm run security:lint` | **0 errors, 142 warnings** across 501 files, run locally on head `fb52e668f`; also passed in the `security_gates` CI job. Warning classes unchanged from the baseline. |
| G3 | `npm run security:manifest:check` | **In sync** (135 routes), run locally on head `fb52e668f` and in CI. Both scoped grant routes and the new sign-in routes are in the manifest. |
| G3 | `npm run test:security:auth-matrix` | **Passed** locally on head `fb52e668f` (1 file, 19 tests: 18 passed, 1 skipped by design) and in CI. |
| Baseline | CI `baseline` job | **Passed** on this head. |
| G4 | `npm run security:ai-review` (provider `none`, base `v0.33.0`, head `fb52e668f`) | **Run.** Wrote the scaffold (sensitive true, 342 files) to a scratch path; this file carries the findings. The five-lens review of pull request #3055 (security, architecture, product, QA, UX) is the independent review for this release. |

Exact head: every gate above ran on head `fb52e668f`. Commits after it change only documents under `docs/releases/in_progress/v0.34.0/` (this review, the coverage review and the supplement), which the classifier does not treat as sensitive. Nothing in the gate table is still open; the lens reviews must pass on the final head, and the MCP plan gap in `test_coverage_review.md` surface 4 is stated in the release note rather than fixed in this release.

## Findings by change area (risk order)

### 1. Authentication and signing

**1a. Read-only sign-in limited to chosen record types (includes #3051).**
- Source: `src/services/scoped_read_connection.ts`, `scoped_reads.ts`, `scoped_entity_reads.ts`, `scoped_meta_reads.ts`, `scoped_field_rules.ts`; grant routes `POST /mcp/oauth/scoped-grants` and `DELETE /mcp/oauth/scoped-grants/:grant_id` in `src/actions.ts`. Design: `docs/plans/read_only_type_scoped_sign_in.md`, `docs/plans/read_only_type_scoped_sign_in_read_surfaces.md`.
- Flags: `NEOTOMA_SCOPED_READS_ENABLED` and `NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED`, each on only when set to `"1"`. Both are off by default, which matches the release note.
- Alternate-path auth: a scoped principal authenticates only through the stored credential digest; grant ids and connection ids are not accepted as bearers; revoked and expired grants are refused. Issue requires a signed request from a declared operator key.
- Guest-access widening: none found. Reads are limited to allowed types; a missing record and an excluded record give the same not-found answer. Instance, peer, stats and relationship-type views stay refused for the scoped principal.
- Tests read: `tests/security/scoped_grant_operations.test.ts`, `scoped_grant_real_verifier`, `scoped_grant_policy_http`, `scoped_grant_remote_branch`, `scoped_grant_status_remote_route`, `scoped_connections_remote_route`, `scoped_read_rest_auth`, `scoped_read_entity_reads`, `scoped_read_schema_identity`, `scoped_source_and_relationship_reads`; `tests/services/scoped_read_authentication.test.ts`; `src/services/__tests__/scoped_read_connection.test.ts`. They drive a real Express app over HTTP, including refusal while each flag is off.
- New routes: both grant routes appear in `scripts/security/protected_routes_manifest.json`, and the manifest check passed in CI on this head.

**1b. Signed request checking.**
- Source: `src/crypto/auth.ts`, `src/services/signed_request_nonce_store.ts`, `src/actions.ts`.
- The signed message binds method, path with query, timestamp, nonce and body. Tests (`tests/security/ed25519_signed_request_replay.test.ts`, `tests/unit/signed_request_nonce_store.test.ts`) assert acceptance of a fresh request and refusal of nonce reuse, out-of-window timestamps, changed method, path, query or body, edited timestamp or nonce, the older header format and a malformed nonce.
- #3060 extends the signer and verifier handling: `src/middleware/aauth_verify.ts`, `src/cli/aauth_signer.ts`, `src/proxy/aauth_client_signer.ts`. Tests: `tests/unit/aauth_verify_middleware.test.ts` (signed POST refusal for expired tokens and verifier errors), `tests/unit/aauth_write_signing.test.ts`.
- This is a header-format change for signed-request clients; it was documented as breaking in the v0.33.1 notes, which were not published as a separate release. See residual risks.

**1c. Sign-in return address checking.**
- Source: `src/services/mcp_oauth.ts` (`validateRedirectUri` and related helpers).
- Tests: `tests/integration/mcp_oauth_trusted_callback.test.ts`, `src/services/__tests__/mcp_oauth.test.ts`, `tests/contract/mcp_oauth_authorize_responses.test.ts`. A configured callback authorizes only its exact path; other paths on the same host, path walks and unconfigured hosts are refused; built-in hosts accept only their known callback paths; refusal bodies do not echo the request query.
- Added by #3060: the confirmation step for a connection request now answers a distinct try-again page (HTTP 503, not cacheable) when the pending request cannot be read, on the first read and on the final read at approve and decline, instead of the expired-request page; nothing is approved or declined in that case and the request stays pending. Source: `src/actions.ts`, `src/services/mcp_oauth.ts`, `src/services/mcp_oauth_errors.ts`. Tests: `tests/unit/mcp_oauth_confirmation.test.ts` (read failure on GET, approve and decline each assert 503, no redirect and the request still pending), `tests/integration/mcp_oauth_token_endpoint.test.ts`, `playwright/tests/oauth-flow.spec.ts`.

### 2. Store and schema

**2a. Refused store leaves no record; in-batch collisions refused.** `storeStructuredForApi` in `src/actions.ts`. Tests `tests/integration/store_refusal_leaves_no_entity_row.test.ts` and `tests/integration/store_partial_write_2144.test.ts` assert no entity row remains after a refusal, including on replay; `tests/contract/store_dry_run_batch_collision.test.ts` asserts the REST dry run reports an in-batch collision and writes nothing. No authorization change.

**2b. Refused relationships reported.** `src/services/store_relationships.ts` (`relationships_refused`, `complete`). Tests in `tests/integration/relationship_write_capability_surfaces.test.ts` assert only allowed edges are written and refused edges are listed, on MCP and REST. Improves visibility of capability refusals; no widening.

**2c. File bytes restore and CLI resend.** `src/services/raw_storage.ts`, `src/cli/store_file_fallback.ts`. `tests/services/raw_storage.test.ts` asserts a stored file replaced by a link is rewritten in place without touching the outside file, and a linked parent directory is refused. The CLI resends bytes only after the server's explicit file-path refusal and not for reference storage (`tests/cli/cli_store_file_path_retry.test.ts`).

**2d. Merge reversal.** `src/services/entity_merge.ts` (`reverseEntityMerge`). Tests in `tests/integration/merge_repoint_relationship_edges.test.ts` assert reversal is refused for another user, an unknown id, a second reversal and changed state, and that a mid-way fault rolls back. The function is not reachable from a route, MCP tool or CLI command in `src/`, so it adds no new external surface in this release.

**2e. Identity matching and schema patterns.** `src/services/entity_resolution.ts`; `src/services/safe_pattern.ts`. `tests/security/schema_pattern_bounds.test.ts` asserts the newly accepted repeated-group shape still matches in bounded time on long failing inputs, and that variants with optional or varying separators stay refused.

### 3. Storage disclosure and Inspector

- Read surfaces: a hardening change (`833c6f981`, with follow-ups `d876117b9`, `2493a936d`, `899f6b918`, `e0e7ec64d`, `3b5e4d246`, `9c90bd770`, `fc71fbd0e`, `938cf03da`, `d2e2d9a86`, `2a5f56b8c` and `87510f5f0`) narrows what read and export surfaces return for selected stored fields. It changes output only (fewer fields returned, never more); the generated file names in the file mirror are now built from the same filtered view, an unedited file the mirror recorded earlier for the same record, under a different or transformed name, is removed while untracked, edited and other-record files stay (the manifest now records which record, and for profile files which profile, a file was written for; a legacy file with no recorded owner and no header naming the record is left in place and reported, as is an edited or unreadable earlier file, and an unreadable manifest refuses the cleanup with a report), and titles and names, values kept only in earlier stored versions, and profile field filters are handled the same way on the incremental, rebuild and local read paths; field names written with JSON escapes, the text used for search and embeddings, and recent-event labels follow the same filtered view; a local database read refuses when a supporting lookup cannot be completed; it adds no route and no new authentication path. The source content route is declared in `openapi.yaml` with its refusal response and is in the protected routes manifest; the refusal and the query-field refusal are described in the MCP instructions. Tests: `tests/unit/secret_fields.test.ts` and the `tests/integration/signing_secret_*.test.ts` suites, which now run in a pull request lane of `ci_test_lanes.yml`.
- `src/services/storage_disclosure.ts`. `tests/integration/storage_disclosure_surfaces.test.ts` asserts that a non-local caller (forwarded address or MCP HTTP session) receives the driver name but no database path or data directory, and that a remote database URL is never returned. Local detection relies on the existing local-request helper.
- Inspector: `src/services/inspector_mount.ts` sets the robots meta tag and `X-Robots-Tag` on private instances (`tests/integration/inspector_bundled_mount.test.ts`). That test file did not appear in a CI lane by search; see residual risks.

### 4. Publishing

- `.github/workflows/npm-publish.yml`: trusted publishing first with an empty token, token step only after that fails. `tests/scripts/npm_publish_workflow.test.mjs` runs the workflow scripts against a fake npm. The token remains a repository secret used only on fallback.

### 5. Remaining areas

- Health check write probe (`src/services/readiness.ts`), setup guide starter prompts, site version resolution, instruction file references, hosted config restart-policy check, and documentation reconciliation. No authentication, routing or data-access change found in these areas. Summary-level only: tests not read in depth for the documentation-only changes.

## Suggested negative tests

- A scoped principal requesting a type count or stats view is refused (asserted for `/stats`; repeat for any new count route if one is added).
- Grant issue and revoke routes refused without the operator flag on a deployed instance (post-deploy probe).
- A storage disclosure request through a proxy hop with a local forwarded address does not receive the path when the instance is behind a trusted proxy.
- Run `tests/integration/inspector_bundled_mount.test.ts` in a CI lane so the noindex headers are enforced.

## Residual risks

- G1 was run by the session, not in this build; the result recorded above is the session's.
- The signed-request nonce record is process-local; another or a restarted process relies on the timestamp window alone (documented in known limitations).
- The scoped read feature is off by default; its security posture when enabled depends on operator configuration of declared operator keys.
- The signed-request header change and the account-check storage field rename were listed as breaking in the unpublished v0.33.1 notes and reach npm users first in this release; the v0.34.0 supplement now carries them in its "Breaking changes" section.

## Sign-off

Verdict: **with-caveats**. No blocking security finding was identified in the areas reviewed. G1 (sensitive), G2, G3 and the auth matrix have results recorded above, and every commit in the range maps to a change area. Caveats: `security:ai-review` was not run (provider none), so the independent review is the five-lens review of pull request #3055; the signed-request nonce record is per process.
