# Observation history: database guard and erasure design

This is a proposed design for history guarantee 4, not a description of a shipped guarantee. No schema, code, migration, or stored data changes with this note.

## Database rule

Install `BEFORE UPDATE` and `BEFORE DELETE` triggers on `observations` in the SQLite schema setup at `src/repositories/sqlite/sqlite_client.ts`. Each trigger must abort unless the statement runs inside the single named **observation history maintenance path**. Ordinary store, correct, merge, split, repair, and direct SQL connections must be unable to mutate existing rows. Keep `INSERT` available for new observations and corrections. The existing lifecycle tuple trigger in `src/services/entity_lifecycle_storage.ts` protects only selected columns; it does not provide this rule.

Implement the maintenance path as a dedicated internal transaction API, not a public request flag or a mutable table marker. A connection-local authorization check in the triggers may be enabled only for the duration of that transaction by trusted maintenance code. The writer transaction gate must exclude interleaving statements; rollback or process failure must clear authorization. Missing authorization, an unreadable authorization state, and unsupported driver behavior must abort the mutation. Do not drop triggers to perform maintenance. Prove the same behavior on every supported SQLite and libSQL backend before enabling the guard.

## Current mutation inventory

These are the production and operator-script paths found in code that **update or delete `observations`**, and therefore need migration to append-only semantics or the named maintenance path before the guard is installed:

| Path | Current mutation | Required disposition |
| --- | --- | --- |
| `src/services/entity_merge.ts` | Rewrites `entity_id` in a transaction | Preserve original rows; resolve merged ownership without rewriting history. |
| `src/services/entity_split.ts`, `src/services/observation_storage.ts` | Repoint `entity_id` | Replace with explicit immutable attachment/ownership history or route a justified data repair through maintenance. |
| `src/services/gdpr_deletion.ts` | Rewrites `fields` for cryptographic erasure; physically deletes rows | Move lawful erasure to maintenance and remove all content-bearing copies as described below. |
| `src/services/sandbox/sessions.ts` | Deletes an ephemeral user's observations | Route whole-session purge through maintenance. |
| `src/services/schema_lag_repair.ts`, `scripts/audit_raw_fragments_schema_lag.ts` | Delete repair-run observations on rollback | Replace rollback with compensating observations where possible; use audited maintenance only when physical removal is required. |
| `scripts/migrate/rename_agent_message_to_conversation_message.ts` | Rewrites `entity_type` | Make migration a bounded, audited maintenance operation before the guard is installed or under its maintenance path. |

Test setup and cleanup also delete or alter observation rows (notably `tests/helpers/cleanup_helpers.ts`, `tests/helpers/test_schema_helpers.ts`, `playwright/tests/entity-detail.spec.ts`, and direct SQL fixtures). Adapt them to isolated database disposal or explicit test-only maintenance; tests that intentionally try direct mutation must assert refusal. Include all test files in the implementation consumer sweep.

## Lawful erasure and compaction

An erasure request records a content-free removal event: request identifier, scope, timestamp, actor and method, with no removed values or recoverable content hash. In the same maintenance transaction, remove database content and its derived rows; make external source, key, backup, replica, and export cleanup idempotent and track its incomplete state until readback verifies removal. The scope includes observations, source bytes, raw fragments, snapshots, search indexes, exports, and other derived views. Reads after erasure show that removal happened but cannot return the removed content; replay and as-of reads must not resurrect it. A failure at any step leaves the request visibly incomplete and blocks a success receipt. `src/services/gdpr_deletion.ts` currently changes observation fields in place and has a key-deletion placeholder; it does not establish this end-to-end guarantee.

Issue [#2792](https://github.com/markmhendrickson/neotoma/issues/2792) proposes online compaction of consecutive identical observations. It is a distinct maintenance reason, never an erasure substitute: retain enough immutable occurrence information to preserve as-of results and provenance boundaries, not only the first and last values. Use bounded transactions, a dry run, a restorable backup, and before/after snapshot, as-of, and provenance checks. If exact history equivalence cannot be shown, refuse the compaction batch. Normal writes continue between batches.

## Build order: slices under 30 minutes each

1. Inventory all update/delete call sites and tests again; capture baseline direct-SQL, merge, split, repair, erasure, and as-of behavior.
2. Add the maintenance transaction API and fail-closed trigger tests for supported drivers, including rollback, restart, and concurrent writer cases; do not enable the trigger yet.
3. Migrate merge and split ownership semantics, then repair and script paths, with effect tests for current and historical reads.
4. Implement content-free removal events and complete erasure across content and derived stores; test interruption, readback, and backup policy.
5. Implement #2792 compaction through the same maintenance path with exact-history parity tests and bounded live batches.
6. Enable the database triggers after every writer and test fixture has been migrated; run the full contract and CI lanes, then update public guarantees only in the release that ships the behavior.
