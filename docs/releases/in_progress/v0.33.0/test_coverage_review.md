# Test coverage review: v0.33.0

Range: `v0.32.0..ca8665fa8` (17 commits: #2951, #2952, #2953, #2954). Reviewed by Phoenicurus (automated preparation pass; operator approval pending), 2026-12-11.

## Code review

Verdict: **APPROVED-WITH-NOTES**. 0 blocking, 4 advisory, 2 nit.

```
[ADVISORY] test-coverage
File: .github/workflows/ci_test_lanes.yml, package.json
Rule: a mechanism that does not bind is not a control
Finding: agent_retrieve_capability_lists, agent_retrieve_capability_audit and agent_retrieve_audit_run_id are in no CI lane, so the narrowing and audit behavior has no CI gate beyond the unit tests.
Fix: add the three files to test:contract-parity.

[ADVISORY] hint-quality
File: src/services/guest_access_token.ts:133
Rule: tightening-change hint obligation
Finding: a guest refused on the two lists gets the general GUEST_TOKEN_SCOPE message, which suggests asking for another link. No link opens these lists, and no structured hint says so.
Fix: add a hint naming GET /entities/:id. The supplement's Breaking changes section states it meanwhile.

[ADVISORY] silent-behavior
File: src/services/recent_record_activity.ts
Rule: retrieve scope
Finding: a narrowed recent-change row still carries source_id and source_filename, while reading a source needs a "*" grant. Enforce mode only.
Fix: null the source columns on narrowed rows, or document the exposure.

[ADVISORY] doc-completeness
File: src/services/retrieve_scope_audit.ts
Rule: performance claims
Finding: the cost of the recursive merge-chain query on a large database is unmeasured (stated in #2953). Enforce mode only.
Fix: benchmark before recommending the setting on a large instance.

[NIT] docs
File: src/actions.ts (GET /entities/:id)
Finding: a comment still refers to related-entity expansion, which was removed for guests.

[NIT] docs
File: src/services/retrieve_scope_audit.ts (header comment)
Finding: the header says run_id is "null today", but #2953 fills it from a header.
```

Checklist:

- OpenAPI and generated types move together; `openapi:bc-diff` reports no breaking changes and five added response fields. The guest access change is named in the supplement's Breaking changes section, and recorded in `tests/contract/legacy_payloads/CHANGES.md`.
- State Layer, determinism, immutability: no strategy logic, no new ids or clock in stored data, no update of observations or sources. The audit clock is observability only.
- Schema-agnostic design: no `entity_type` branch added.
- Auth: see `security_review.md`.
- Agent instructions: one sentence added to the MCP block and mirrored in the CLI file's retrieval notes.
- New CLI commands, MCP tools, routes and storage migrations: none.

## Surfaces

| Surface | Classification | Tests |
|---|---|---|
| Guest links: current view only | Covers user-observable behavior end-to-end | `tests/security/guest_current_view_only.test.ts`, `guest_entity_list_reads.test.ts`, `guest_token_signed_identity.test.ts`: real HTTP, five access modes, query and Bearer tokens |
| Narrowed relationship, timeline and recent-change lists | Covers user-observable behavior end-to-end (not in CI, see advisory) | `tests/integration/agent_retrieve_capability_lists.test.ts` (REST, MCP tools, resources, totals and paging), `tests/unit/scoped_entity_ids.test.ts` |
| Audit mode | Covers user-observable behavior end-to-end (integration part not in CI) | `tests/integration/agent_retrieve_capability_audit.test.ts`, `tests/unit/retrieve_scope_audit.test.ts` |
| Startup mode line | Covers the function only; accepted as a log line | `tests/unit/retrieve_scope_mode_announce.test.ts` |
| `x-neotoma-run-id` | Covers user-observable behavior end-to-end (not in CI) | `tests/integration/agent_retrieve_audit_run_id.test.ts` (REST and `/mcp`) |
| Claude Code plugin notices and `invoked_at` | Covers hook behavior with a fake client; no server round trip | `tests/scripts/test_claude_code_plugin_hook_visibility.py`, in CI |

No surface is classified BLOCKING. There is no data migration, destructive operation, file parser or new command in this range.

## Test run (preparation environment)

- Changed TypeScript tests plus the MCP instruction invariants: 17 files, 528 passed.
- `tests/security` and `tests/contract`: 61 files, 1268 passed, 1 skipped.
- Plugin hook tests: 35 passed.
- `type-check`, `lint` (0 errors), `format:check`, `validate:test-catalog`, `security:manifest:check`: pass.
- A first run of `tests/security` and `tests/contract` failed 36 cases because the preparation runner overrode `NEOTOMA_DATA_DIR`, which put the test server and the workers on different databases. Without the override every case passes.
- Full suite from the commit hook, before the version bump was committed: 10179 passed, 21 failed in 6 files. Five files (`correction_incremental_snapshot_lifecycle_cutover`, `mcp_entity_variations`, `mcp_store_variations`, `shared_graph_identity`, `source_content_download_filename`) fail one case each in this environment and fail the same way on unmodified `ca8665fa8`. The other 17 failures are all in `entity_lifecycle_executor_program`, whose tool refuses to run while `package.json` differs from HEAD (`src/maintenance/entity_lifecycle_migration.ts`, `candidate`). The file passes on unmodified `ca8665fa8` and is re-run on the committed candidate. The bump commit used the hook's `SKIP_TESTS=1` with this reason recorded; its type-check, lint, format and copy stages ran.
- `CI test lanes` is green on `ca8665fa8` (run 48738196044).
