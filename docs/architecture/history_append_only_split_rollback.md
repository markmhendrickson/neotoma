# Append-only split and repair rollback design note

This note specifies how entity splits and schema-lag repair rollback can change effective state while retaining every observation row.

Applies to a proposed change after main; the current implementation still updates or deletes observation rows. Related: #2340 and #2329.

## Scope and current write paths

- `src/services/entity_split.ts:splitEntity` selects observations by predicate, then updates their `entity_id` in `observations`. It inserts an `entity_splits` audit row only after snapshot recomputation. A failure between those steps can leave moved rows without a receipt.
- `src/services/schema_lag_repair.ts:rollbackRun` finds repair observations by `fields._migration_run_id`, deletes their rows in batches without checking each delete result, then recomputes snapshots. `repairEntityType` creates those rows; rollback must retain them as historical evidence.
- `src/services/observation_storage.ts:rewriteObservationEntityId` also updates `observations.entity_id` for merge. An append-only split must not introduce a second, incompatible attachment rule; merge should migrate to the same rule in #2329.

## Proposed append shape

Add one append-only, user-scoped attachment-event table keyed by a deterministic event id. Each row names `observation_id`, `user_id`, `operation_id`, `operation_kind`, `attached_entity_id` (nullable), and a committed action order. The observation's original `entity_id` is its initial attachment. A split appends one `move` event per selected observation, attaching it to the target; the source loses that attachment. A repair rollback appends one `detach` event per observation carrying the exact repair `run_id`, with a null target. Do not copy fact fields into the event or edit the original observation. The existing `entity_splits` row remains the operation receipt; a rollback receipt keyed by `run_id` must make retries return the same effective result. Derive event ids from operation kind, operation id, and observation id; enforce uniqueness so retries cannot duplicate effects. Validate target ownership and preserve source, interpretation, and original observation provenance.

Resolve the latest committed attachment event for each observation at the requested action cutoff, falling back to its original `entity_id` when no event exists. Order events by committed action order and a stable event-id tie break, never by wall-clock time alone. Reject an incomplete or conflicting operation rather than reducing a partial set. Commit events and receipt atomically; recompute both split snapshots or the affected rollback snapshots after commit, and make a failed recompute retryable from the receipt. Existing rows already moved or deleted before migration cannot yield their former membership from current data alone: backfill only known current attachment, retain legacy audit evidence, and do not claim reconstructed earlier membership.

## Read changes

- Extend `src/services/attachment_resolution.ts:resolveAttachedObservations` and `resolveOwnedObservations` (#2340) with event resolution for split difference, target union, and rollback exclusion. Keep merge alias resolution and its cycle/depth checks. Snapshot recomputation in `src/services/snapshot_computation.ts:recomputeSnapshot` already uses this seam.
- Apply identical attachment rules in `src/services/attachment_resolution_sqlite.ts` and the raw-handle snapshot reads in `src/repositories/sqlite/local_db_adapter.ts:recomputeEntitySnapshot` and `src/cli/index.ts:recomputeMergedDbSnapshots`.
- Audit direct observation readers, including `src/actions.ts` `/list_observations`, `/observations`, and as-of retrieval, plus `src/services/observation_storage.ts:hasObservationsForEntity`. Decide explicitly whether each returns physical history or effective membership; entity-scoped current and as-of reads must resolve attachment at the matching cutoff. Paginate **after** resolving membership so counts and pages agree. Preserve tenant filters and observation-id provenance in responses.

## Required effect test

In an integration test, save full `observations` rows before a two-observation split and before rolling back one repair run. Run each operation, then compare the saved rows by id byte-for-byte with the same physical rows afterward; assert the repair row still exists. Separately assert source/target snapshots, entity-scoped lists, and as-of reads show the pre-action membership before the cutoff and the new membership after it. Retry each operation and assert no extra event rows; inject a receipt/event write failure and assert neither effective membership nor original rows change. Exercise both service and exposed REST/MCP split shapes, and the CLI rollback command.

## Build order

1. **Under 30 minutes:** Add the attachment-event schema, deterministic ids, receipt boundary, and migration/backfill tests; leave existing writers unchanged.
2. **Under 30 minutes:** Implement event-aware resolution in both service and raw SQLite seams, with cutoff, tenancy, malformed-event, and pagination tests. Switch snapshot and entity-scoped readers; keep physical-history reads explicit.
3. **Under 30 minutes:** Change `splitEntity` to append events and receipt atomically, remove its observation update, then add unchanged-row and effective-result tests on service, REST, and MCP.
4. **Under 30 minutes:** Change `rollbackRun` to append detach events and a retryable receipt, remove deletion, then test unchanged rows, CLI effect, partial-write failure, and replay.
5. **Under 30 minutes:** Move merge's `rewriteObservationEntityId` path onto the same attachment mechanism, reconcile historical/read documentation and generated contracts, and run the targeted regression and validation checks before the PR.

## Agent Instructions

Load this note when implementing #2329 or changing split, merge, repair rollback, or attachment resolution. Preserve original observation rows and verify effective reads as well as physical history.
