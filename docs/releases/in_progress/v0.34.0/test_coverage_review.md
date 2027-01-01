# Test coverage review — v0.34.0

## Scope and limits of this review

- Compare base: `v0.33.0`. The checkout is a shallow clone with one base commit (`160aa27`, #3051); the `v0.33.0` tag and earlier commits are not present and there was no network to fetch them. **Individual pull requests in the range (reported as about 33) could not be listed from git history.** Coverage is reviewed per user-facing surface, one section per item in the approved release notes, in risk order. Before execute, map every pull request from `git log --oneline --merges v0.33.0..HEAD` to a section below; a pull request that maps to none is not covered.
- Test bodies were read, not only file names. No test was run: `node_modules` is absent, so `vitest`, `tsx` and `prettier` are unavailable offline.

## Code review

`/review v0.33.0..HEAD` was **not run**: the base ref is not in the checkout. Verdict: not available. CI's automated release-PR review (`@claude review`, Step 3.7 2b) must supply it before Step 4.

## Surfaces

### 1. Read-only sign-in limited to chosen record types (off by default)
- Tests: `tests/security/scoped_grant_*.test.ts`, `tests/security/scoped_read_*.test.ts`, `tests/security/scoped_connections_remote_route.test.ts`, `tests/security/scoped_source_and_relationship_reads.test.ts`, `tests/services/scoped_read_authentication.test.ts`, `src/services/__tests__/scoped_read_connection.test.ts`.
- Assert: operator-only issue with signed requests; refusal with each flag off; expiry default and cap; no credential or grant left after a failed insert; revoked and expired grants refused; reads, search and schema lists limited to allowed types; identity returns only mode, types and expiry; instance, peers and stats refused.
- Classification: **covers user-observable behavior end-to-end** (real Express app over HTTP).

### 2. Signed request checking
- Tests: `tests/security/ed25519_signed_request_replay.test.ts`, `tests/unit/signed_request_nonce_store.test.ts`.
- Assert: fresh request accepted; nonce reuse, timestamp outside the window, changed method, path, query or body, edited headers, older header format and malformed nonce refused.
- Classification: **end-to-end** (REST surface).

### 3. Sign-in return address checking
- Tests: `tests/integration/mcp_oauth_trusted_callback.test.ts`, `tests/contract/mcp_oauth_authorize_responses.test.ts`, `src/services/__tests__/mcp_oauth.test.ts`.
- Assert: exact configured callback path accepted; other paths, path walks and unconfigured hosts refused; built-in hosts limited to known callback paths.
- Added by #3060: `tests/unit/mcp_oauth_confirmation.test.ts` asserts the confirmation page answers a try-again page (503, no redirect, request still pending) when the pending request cannot be read on the first read and on the final read at approve and decline (the new tests failed with the change removed); `tests/unit/aauth_verify_middleware.test.ts` and `tests/unit/aauth_write_signing.test.ts` cover the signer and verifier handling.
- Classification: **end-to-end** (authorize route).

### 4. Refused store leaves no record; in-batch collision refused; dry run reports it
- Tests: `tests/integration/store_refusal_leaves_no_entity_row.test.ts`, `tests/integration/store_partial_write_2144.test.ts`, `tests/contract/store_dry_run_batch_collision.test.ts` (PR CI lane).
- Assert: after each refusal path, including two new records colliding under `create_new`, `strict` or `name_collision_policy: reject`, and on replay, no entity row remains and type counts are exact. Calls `storeStructuredForApi` directly. The dry run: two new records of one batch that collide under `name_collision_policy: reject`, sent with `commit: false` through `storeStructuredForApi` (the core behind `POST /store`), are refused with `ERR_STORE_RESOLUTION_FAILED` and an `ERR_MERGE_REFUSED` issue on the second record; the entity count and the source count are unchanged; a non-colliding pair still plans. The test went red with the dry-run collision check removed (the batch's pending-id set disabled in `src/actions.ts`) and green with it restored.
- Classification: dry-run collision report on the REST store path: **covers user-observable behavior** (store core, no HTTP round trip).
- Known gap, MCP `store` tool: driven in process with the same batch and `commit: false`, the MCP plan path (`src/server.ts`, the `if (!commit)` block of the structured store) answers `plan: true` with both records as `would_create`. It resolves each record without the batch's pending ids, so it does not report the collision. Nothing is written, and the real store refuses the second record. Resolution for this release: the release note names `POST /store` as the surface that reports the collision and says the MCP plan does not report it yet, so the claim matches the tested behaviour. Passing the pending ids in the MCP plan path, with an MCP case in the test, is a follow-up outside this release (tracked in https://github.com/markmhendrickson/neotoma/issues/3058).

### 5. Refused relationships reported in the store answer
- Tests: `tests/integration/relationship_write_capability_surfaces.test.ts`, `tests/integration/store_partial_write_2144.test.ts`, `tests/integration/mcp_store_plan_mode_no_writes.test.ts`, `tests/contract/openapi_schema.test.ts`.
- Assert: MCP and REST list the refused edge in `relationships_refused` and write only allowed edges; replay and empty plan report `complete: false`; the schema declares the fields.
- Classification: **end-to-end** on both surfaces.

### 6. File bytes restore; CLI resends bytes
- Tests: `tests/services/raw_storage.test.ts`, `tests/cli/cli_store_file_path_retry.test.ts`, `tests/unit/store_file_fallback.test.ts`.
- Assert: deleted or truncated stored file restored under the same source id; link replacement handled in place; the built CLI (`store`, `ingest`, `upload`) resends bytes after the server's file-path refusal and not for reference storage.
- Classification: CLI part **end-to-end**; restore part **helper only** (service level, no HTTP round trip). Advisory gap: add a `POST /store` round trip that deletes the stored file and re-stores the same bytes.

### 7. Merge reversal
- Tests: `tests/integration/merge_repoint_relationship_edges.test.ts`.
- Assert: reversal restores entities, observations, relationships and snapshots exactly; refused with state unchanged for malformed inverse, second reversal, unknown id, other user, later merge or changed state; mid-way fault rolls back.
- Classification: **helper only**. `reverseEntityMerge` is not reachable from a route, MCP tool or CLI command in `src/`, so there is no user surface to test yet. The release note says the inverse "can be applied"; that holds at the service level only. Listed for the operator in the release-candidate message.

### 8. Identity matching keeps title-like URL parts
- Tests: `tests/services/entity_resolution.test.ts`.
- Assert: URLs with title-like path parts give distinct ids and keep the full URL; a personal name with a title prefix is still normalized.
- Classification: **helper only**. Advisory: add a store round trip with two such URLs asserting two entities.

### 9. Schema patterns with separator-led repeated groups
- Tests: `tests/security/schema_pattern_bounds.test.ts`, `tests/services/schema_stored_pattern_load.test.ts`, legacy fixture `register_schema_repeated_group_pattern.outcome.yaml`.
- Assert: the separator-led repeated group is accepted, unsafe variants refused, matching bounded on long failing inputs.
- Classification: **helper only** for the new acceptance (validator level), with the legacy-payload fixture covering the register-schema outcome.

### 10. Storage backend disclosure
- Tests: `tests/integration/storage_disclosure_surfaces.test.ts`, `storage_disclosure_opens_file.test.ts`, `get_authenticated_user_environment.test.ts`, `tests/unit/storage_disclosure.test.ts`, `tests/unit/inspector_storage_detail.test.ts`, `tests/cli/cli_admin_commands.test.ts`.
- Also covered: `tests/unit/secret_fields.test.ts` and the `tests/integration/signing_secret_*.test.ts` suites (they run in a pull request lane of `ci_test_lanes.yml`) assert that read and export surfaces return selected stored fields only where the release allows it, on REST, MCP and CLI paths.
- Assert: for sqlite, local libsql, remote and memory, `GET /me`, `POST /get_authenticated_user` and MCP `get_authenticated_user` report the driver; local callers get the path; non-local callers get no path and no URL.
- Classification: **end-to-end** for API, MCP and CLI; **helper only** for the Inspector (string helper, no rendered test).

### 11. Inspector server identity, noindex, signed-out guidance
- Tests: `inspector/src/components/layout/server_identity.test.ts`, `inspector/src/components/shared/empty_state.test.ts`, `tests/integration/inspector_bundled_mount.test.ts`.
- Assert: robots meta and `X-Robots-Tag` on private instance HTML and deep links, sandbox stays indexable; server identity component status across target switches; signed-out page shows the server URL and guidance links.
- Classification: **end-to-end** for headers, component-level for UI. Advisory: `inspector_bundled_mount.test.ts` was not found in any CI lane by search, and the Inspector component tests are not in `test:unit`.

### 12. Health check fails when the store cannot write
- Tests: `tests/unit/readiness_storage_write_probe.test.ts`.
- Assert: probe outcomes (ok, write failure, free-space floor, timeout, skipped, caching) on a real temp volume; `GET /ready` stays 200 on write failure unless `NEOTOMA_READY_REQUIRE_WRITE=1`, then 503; `GET /ready/storage` returns 503 on failure. Exercised through builder functions, not HTTP.
- Classification: **helper only**. Behaviour note: by default `/ready` does not fail on a write failure; `/ready/storage` and the opt-in flag do. Listed for the operator in the release-candidate message.

### 13. History and correction wording by write path
- Tests: none dedicated. Adjacent wording guards: `tests/contract/snapshot_temporal_cutoff_wording.test.ts`, `tests/unit/llms_txt_claims.test.ts`.
- Classification: documentation only; no behaviour change to test. Summary-level only: tests not read in depth.

### 14. Setup guide starter prompts
- Tests: `tests/unit/docs/mcp_setup_starter_prompts_parity.test.ts`, with mutation cases proving the check fails on a broken guide.
- Classification: **end-to-end** (documentation check).

### 15. npm trusted publishing with token fallback
- Tests: `tests/scripts/npm_publish_workflow.test.mjs` (baseline lane) runs the workflow's scripts against a fake npm: trusted publishing attempted with an empty token; token step only after failure; already-published version skipped; summary names the path used.
- Classification: **end-to-end at the workflow-script level** (npm faked).

### 16. Install pin, site version, instruction references, hosted config drift
- Tests: `tests/unit/site_published_install.test.ts`, `tests/unit/agent_instruction_references.test.ts`, `tests/contract/fly_deploy_config.test.ts`.
- Assert: site version from npm latest with fallback (fetch mocked); instruction files reference only existing paths; every hosted config has the expected restart policy and health check path.
- Classification: **end-to-end** for reference and config checks; **helper only** for the npm lookup. Note: the test asserts the public install command is versionless, while the release note says install guidance pins the published version. Listed for the operator.

### 17. Documentation reconciliation (business-data scope, history and compliance pages)
- Documentation only. No test. Summary-level only: tests not read in depth.

## Gate summary

- BLOCKING: 0. Surface 4: the REST dry-run case is covered by `tests/contract/store_dry_run_batch_collision.test.ts`; the MCP plan gap is a known gap that the release note states (see surface 4).
- Helper-only gaps (advisory): surfaces 6, 7, 8, 9, 10 (Inspector), 12, 16 (npm lookup).
- Coverage by pull request is unconfirmed because history was unavailable.
