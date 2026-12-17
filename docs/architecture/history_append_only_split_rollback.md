# Append-only split and repair rollback design note

This note specifies how entity splits and schema-lag repair rollback can change effective state while retaining every observation row.

Applies to a proposed change after main. Today normal writes and corrections do not edit stored observation content, but merge, split, maintenance, internal deletion routines and encryption migration can reassign, remove or rewrite stored observations, and the database does not enforce append-only. This note changes only split and repair rollback; it does not add database enforcement. Related: #2340 and #2329.

## Scope and current write paths

- `src/services/entity_split.ts:splitEntity` selects observations by predicate, then updates their `entity_id` in `observations`. It inserts an `entity_splits` audit row only after snapshot recomputation. A failure between those steps can leave moved rows without a receipt.
- `src/services/schema_lag_repair.ts:rollbackRun` finds repair observations by `fields._migration_run_id`, deletes their rows in batches without checking each delete result, then recomputes snapshots. `repairEntityType` creates those rows; rollback must retain them as historical evidence.
- `scripts/audit_raw_fragments_schema_lag.ts:rollback` is a separately callable `--rollback` entry point for the same migration-run observations. It also deletes observation rows, so it must use the same append-only rollback path as `rollbackRun`.
- `src/services/observation_storage.ts:rewriteObservationEntityId` also updates `observations.entity_id` for merge. An append-only split must not introduce a second, incompatible attachment rule; merge should migrate to the same rule in #2329.

## Proposed append shape

Add one append-only, user-scoped attachment-event table keyed by a deterministic event id. Each row names `observation_id`, `user_id`, `operation_id`, `operation_kind`, `attached_entity_id` (nullable), and a committed action order. The observation's original `entity_id` is its initial attachment. A split appends one `move` event per selected observation, attaching it to the target; the source loses that attachment. A repair rollback appends one `detach` event per observation carrying the exact repair `run_id`, with a null target. Do not copy fact fields into the event or edit the original observation. The existing `entity_splits` row remains the split receipt; rollback gets a receipt keyed by `run_id`, with one evidence row per affected `user_id`, because rollback selects candidates across users. Both receipts carry the completeness evidence and affected-entity keys defined below, so a retry returns the same effective result and a missing event is detectable. Derive event ids from operation kind, operation id, and observation id; enforce uniqueness so retries cannot duplicate effects. Validate target ownership and preserve source, interpretation, and original observation provenance. Both `rollbackRun` and the script's `--rollback` command must call the same rollback service; neither may delete observations directly.

Resolve the latest committed attachment event for each observation, falling back to its original `entity_id` when no event exists. Resolution always uses the current event log; no read input selects an earlier attachment state (see As-of semantics). Order events by committed action order and a stable event-id tie break, never by wall-clock time alone. Reject an incomplete or conflicting operation rather than reducing a partial set (see Operation completeness evidence). Commit events and receipt atomically; recompute snapshots for every entity named by the receipt after commit. A failed recomputation must report failure; replay recomputes those snapshots from the receipt without appending events. Existing rows already moved or deleted before migration cannot yield their former membership from current data alone: backfill only known current attachment, retain legacy audit evidence, and do not claim reconstructed earlier membership.

## Operation completeness evidence

A receipt keyed only by `operation_id` or `run_id` proves an operation started, not that every event landed. Each receipt therefore records, in the same transaction as its events:

- `expected_event_count`: the number of observations the operation selected.
- `observation_set_digest`: SHA-256 over the selected observation ids, sorted ascending as byte strings and joined with `\n`.
- `operation_kind` and the target entity id (null for a detach).
- `affected_entity_ids`: sorted, distinct ids derived from the selected observations' original `entity_id` values, plus the split target. This is a queryable receipt key scoped by `user_id`, independent of the attachment events; it is never reconstructed from the events at read time.

Split selects observations by its predicate on the source; rollback selects observations whose `fields._migration_run_id` equals the exact `run_id`, and records count and digest per `user_id`. Selection and the digest are computed before any event is written. Selection fails closed: today `rollbackRun` ignores the candidate query error and skips rows whose `fields` JSON does not parse, so a failed read looks like an empty run. The new path refuses the rollback when the candidate read errors or any candidate row's `fields` is unreadable.

Read rule, applied by the service and raw SQLite resolvers before they reduce any operation's events:

1. For the requested `user_id` and entity id, query receipts by their persisted `affected_entity_ids` key, including rollback receipts even if no detach event remains. Also discover operations from events whose observation originally belongs to the entity or whose target is the entity, to detect receipt-less events. Load each discovered operation's complete, user-scoped event set and receipt before resolving membership; exhaust pagination and refuse a failed or partial read. If any event or receipt row is unreadable or malformed, membership is unknown.
2. For each operation, membership is unknown when the receipt is missing, when events exist without a receipt, when the event count differs from `expected_event_count`, when the digest over the events' observation ids differs from `observation_set_digest`, when an event's kind or target disagrees with the receipt, or when the receipt's affected-entity keys disagree with the complete event set and original observation ownership. An affected entity with zero surviving events is still discovered through the receipt.
3. Unknown membership fails closed: the snapshot, entity-scoped list or as-of read returns a structured error naming the operation id and stating that membership is unknown. It does not fall back to original `entity_id`, drop the operation, or reduce the events that are present. Snapshot recomputation for an affected entity refuses and leaves the stored snapshot unchanged.

Retry rule: a retry recomputes the selection. When a receipt exists and the new digest and affected-entity ids match, it validates the complete event set, then recomputes every snapshot named by the receipt before returning the recorded result. It never appends duplicate events or receipts. Recomputing all affected snapshots is idempotent, including after a crash between individual snapshot writes; a failed recomputation returns an explicit failure so replay can try again. When the digest or affected-entity ids differ (for example, a new observation now matches the run), it refuses and reports the mismatch instead of appending or returning success.

## Read changes

- Extend `src/services/attachment_resolution.ts:resolveAttachedObservations` and `resolveOwnedObservations` (#2340) with receipt-first discovery and event resolution for split difference, target union, and rollback exclusion. Keep merge alias resolution and its cycle/depth checks. Snapshot recomputation in `src/services/snapshot_computation.ts:recomputeSnapshot` already uses this seam.
- Apply identical attachment rules in `src/services/attachment_resolution_sqlite.ts` and the raw-handle snapshot reads in `src/repositories/sqlite/local_db_adapter.ts:recomputeEntitySnapshot` and `src/cli/index.ts:recomputeMergedDbSnapshots`.
- Audit direct observation readers, including `src/actions.ts` `/list_observations`, `/observations`, and as-of retrieval, plus `src/services/observation_storage.ts:hasObservationsForEntity`. Decide explicitly whether each returns physical history or effective membership; entity-scoped current and as-of reads must resolve current attachment, then apply their existing timestamp filters. Paginate **after** resolving membership so counts and pages agree. Preserve tenant filters and observation-id provenance in responses. Declare the unknown-membership error in `openapi.yaml` before exposing it; use one structured envelope across REST, MCP, and CLI, with an error code, the operation id in `details`, and a recovery `hint`.

## As-of semantics

Keep the current meaning of `at` and `at_ingested`. They filter observations on `observed_at` and `created_at` over the observations **currently** associated with the entity, as `openapi.yaml` and `src/tool_definitions.ts` already document. After this change, "currently associated" means current effective membership from the event log. Attachment events are not filtered by `at` or `at_ingested`.

Consequences:

- An as-of read for a time before a split does not show the pre-split membership. Moved observations appear under the target at every cutoff that admits their timestamps, and no longer appear under the source.
- An as-of read for a time before a repair rollback does not show the detached repair observations.
- Pre-action membership is visible only through physical history (the retained observation rows plus the attachment events), not through entity-scoped as-of reads.

An action cutoff, a read input that selects attachment state at an earlier committed action, is out of scope. Adding one needs a new declared input with REST, MCP and CLI parity (`openapi.yaml`, `src/tool_definitions.ts`, `src/shared/contract_mappings.ts`, `src/cli/index.ts`, `docs/developer/cli_reference.md`) and its own design note.

## Required effect test

In an integration test, save full `observations` rows before a two-observation split and before rolling back one repair run. Run each operation, then compare the saved rows by id byte-for-byte with the same physical rows afterward; assert the repair row still exists. Separately assert source/target snapshots, entity-scoped lists, and `at`/`at_ingested` reads show the post-action membership: after the split, an `at` cutoff earlier than the split still returns the moved observations under the target and not under the source; after the rollback, an `at` cutoff earlier than the rollback excludes the detached repair observations. Assert pre-action membership only through the physical history read and the attachment events. Retry each operation and assert no extra event rows; inject a receipt/event write failure and assert neither effective membership nor original rows change. Delete the only detach event for an entity directly in the test database after a committed rollback, leaving its original observation intact; assert receipt-key discovery still finds the operation and that the snapshot, entity-scoped list and as-of reads return the unknown-membership error rather than the original observation or a partial result. Repeat with a malformed event row, a receipt-less event, and a failed or partial event read. Inject a post-commit snapshot-recomputation failure, then replay after a simulated restart and assert the stored snapshot is repaired without new event rows. Exercise both service and exposed REST/MCP split shapes, the CLI rollback command, and the script's `--rollback` command; both rollback entry points must retain the physical rows.

## Build order

1. **Under 30 minutes:** Add the attachment-event schema, deterministic ids, receipt boundary with `expected_event_count` and `observation_set_digest`, and migration/backfill tests; leave existing writers unchanged.
2. **Under 30 minutes:** Declare the unknown-membership error shape and every exposing surface in `openapi.yaml` first; regenerate OpenAPI types and update `src/shared/contract_mappings.ts`, REST/MCP/CLI error envelopes, `src/tool_definitions.ts`, `docs/developer/mcp/instructions.md`, and `docs/developer/cli_agent_instructions.md` together, with contract and surface-parity tests. Then implement receipt-first, event-aware resolution in both service and raw SQLite seams, with as-of (current-association), tenancy, missing-all-events, malformed-event, failed/partial-read, and pagination tests. Switch snapshot and entity-scoped readers only after those contracts exist; keep physical-history reads explicit.
3. **Under 30 minutes:** Change `splitEntity` to append events and receipt atomically, remove its observation update, then add unchanged-row and effective-result tests on service, REST, and MCP.
4. **Under 30 minutes:** Change `src/services/schema_lag_repair.ts:rollbackRun` to append detach events and the affected-entity receipt, remove deletion, and make replay recompute every affected snapshot before returning success. Replace `scripts/audit_raw_fragments_schema_lag.ts:rollback` deletion and raw snapshot loop with a call to the same service. Test unchanged rows and effective results through both entry points, failed recomputation followed by replay, partial-write failure, and restart replay.
5. **Under 30 minutes:** Move merge's `rewriteObservationEntityId` path onto the same attachment mechanism, reconcile historical/read documentation, regenerate any other derived files whose sources changed, and run the targeted regression and validation checks before the PR.

## Agent Instructions

Load this note when implementing #2329 or changing split, merge, repair rollback, or attachment resolution. Preserve original observation rows and verify effective reads as well as physical history.
