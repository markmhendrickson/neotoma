# History guarantee 6: hash-linked observations

This note specifies per-entity observation chains, an integrity verifier, and the limits imposed by reassignment and erasure.

Applies to a proposed change on main. No observation chain or verify command ships today.

## Purpose

Make alteration, omission, or reordering of retained observation history detectable within a defined trust boundary. The verifier reports what it could prove. It does not certify that an observation was true, that a source was interpreted correctly, or that a database administrator has not rewritten an unanchored database and its hashes.

## Scope and current boundary

The chain covers entity observations, including corrections and entity lifecycle observations. It does not silently inherit the proposed `state_events.previous_event_hash` and `state_events.event_hash` fields from [the earlier blockchain assessment](../architecture/blockchain_readiness_assessment.md). The current SQLite `observations` table has neither field, and `state_events` is not a live observation log. The `event_hash` statement in [`column_encryption.ts`](../../src/crypto/column_encryption.ts) describes an unimplemented design; [issue #2695](https://github.com/markmhendrickson/neotoma/issues/2695) tracks that misleading comment.

This is a design for future code, not a change to public history or integrity claims. The current per-entity `at` and `at_ingested` read, current-only export, and soft deletion keep their documented limits.

## Invariants

1. A chain belongs to one user and one **origin entity**. Each accepted observation is appended once to the chain of the entity that owned it when first recorded. Later merges and splits do not change that origin or any committed hash.
2. The predecessor is the immediately preceding committed entry in that chain's recorded append order. `observed_at` is an asserted fact time and may be backdated; it never chooses a predecessor. The first entry has a null predecessor and sequence 1.
3. One serialized transaction assigns the next sequence, inserts the observation and its chain entry, and advances the chain head. A conflict retries the entire transaction. A failure leaves neither an unchained observation nor an advanced head. A duplicate observation ID returns its existing entry without appending again.
4. The hash commits to the exact persisted observation representation and a versioned, canonical encoding of immutable metadata. It excludes mutable `entity_id` ownership and current snapshots. It includes the user, origin entity, observation ID, sequence, predecessor hash, schema version, source and interpretation references, observed and ingestion times, and stored content bytes. Null and absent values have distinct encodings. The hash function is SHA-256 with a domain and encoding version prefix.
5. The stored entry and head alone are not an external proof. A writer able to replace the entire database can rewrite both. A stronger claim needs a trusted, independently retained head commitment or signature, with a stated key and retention policy.

## Data model and write boundary

Add an append-only `observation_chain_entries` relation keyed by `(user_id, origin_entity_id, sequence)`. An observation entry has a unique, non-null observation ID. A transition entry has a null observation ID and a unique operation ID within its chain. Each entry holds `previous_hash`, `entry_hash`, `encoding_version`, `entry_kind`, `recorded_at`, and, for a removal, the removal metadata described below. Keep the current head and sequence in an `observation_chain_heads` relation, updated with compare-and-swap inside the same transaction. The canonical observation bytes are read from the row as persisted, after any repository-layer encryption. Hash the stored ciphertext including its IV and authentication tag when a column is encrypted; hash the stored plaintext bytes when it is not. Do not decrypt and reserialize fields during verification. Store hash fields outside encrypted payload columns. The proposed `state_events` names are not reused because those rows do not represent the live observation history.

The entry's origin entity remains stable even if `observations.entity_id` is rewritten. Do not put mutable owner IDs in the immutable content commitment. A separate append-only ownership transition record binds a merge or split operation ID, observation IDs, origin chain positions, old and new current owners, operation kind, and recorded order. Its digest is committed to the affected entities' chains in the same transaction as the reassignment and existing merge or split audit row. A current entity's history may therefore be a composition of several origin chains and transition records; it is not represented as one silently rehashed chain. Verify each contributing chain and every transition before reporting the current entity as verified. Reject missing, duplicated, cyclic, cross-user, or conflicting transitions.

The migration must classify preexisting rows as `legacy_unanchored` until a complete, count-bound backfill records their deterministic order and a baseline head. A reconstructed baseline is not evidence that the rows were intact before migration. New writes must not rely on that baseline to claim earlier history was verified. Backfill and live writes need writer exclusion or an equivalent serialized cutover.

## Verify command contract

The future `neotoma history verify --entity <id>` command uses the authorized user's graph. A whole-record variant may page through entities later; it must not return success after checking only the first page. The command performs an exhaustive read, validates each chain entry's shape and sequence, recomputes hashes for retained rows, checks predecessor and head links, checks every relevant ownership transition and its audit row, and checks a trusted head commitment if one exists. It never repairs or changes the record.

Report a machine-readable result plus a concise human summary: scope and user, chain origin IDs, entries examined, trusted head identifier if any, status, first failing sequence and observation ID when available, and reason code. Statuses are `verified_anchored`, `internally_consistent_unanchored`, `legacy_unanchored`, `erasure_gap`, and `failed_or_unknown`. A mismatch, missing row, malformed entry, incomplete page, read error, or unverifiable transition returns a nonzero exit code and `failed_or_unknown`. `erasure_gap` also returns nonzero for a request for full content verification. Never turn a read error or a removed payload into a green verification result. A healthy local chain without a trusted independent head reports `internally_consistent_unanchored`, not tamper-proof.

## Merge and split

The current [merge service](../../src/services/entity_merge.ts) and [split service](../../src/services/entity_split.ts) reassign `observations.entity_id`. A future chain implementation must leave origin chains intact and add the transition records described above. A merge of A into B records A's transferred observation IDs and its merge audit ID, then verifies B by checking B's chain, A's chain, and the transfer. A split records the selected observation IDs and source and destination owners; both views verify against the original chain and the split transition. Replays use the existing split idempotency key and operation IDs, and add no second transition. If the atomic transition write fails, the ownership update rolls back. The verifier must not treat a moved row's current `entity_id` as proof of its original owner.

## Lawful erasure

Soft deletion only adds a lifecycle observation and leaves historical content in place. It is not erasure. Normal writes and corrections do not edit stored observation content, but merge, split, maintenance, internal deletion routines, and encryption migration can reassign, remove, or rewrite stored observations. The database does not enforce append-only storage. The current hard-erasure service is incomplete and is not evidence that data was irretrievably removed; see [deletion design](../subsystems/deletion.md).

For a future lawful erasure, use a durable, idempotent deletion operation because database rows and source bytes in separate storage cannot share one atomic commit. In a database transaction, record the authorized operation ID, exact observation positions and source objects, their storage modes and ownership, and a `pending_erasure` state before deleting anything. Block normal reads of the targeted content and report verification as `failed_or_unknown` while that state is pending; a pending operation is never a completed erasure. On restart, resume the same operation from its durable targets and recorded progress. An inaccessible target, failed delete, failed storage acknowledgement, or interrupted database commit leaves it pending for retry or explicit investigation, not a success receipt.

For Neotoma-controlled source bytes, delete each identified object idempotently and verify absence with the storage provider before finalizing. Recheck source references and ownership under serialization: a source object shared with records outside the authorized erasure scope must not be deleted or represented as erased. Either expand the authorized scope and erase every dependent copy, or leave this operation pending with the shared object named only by an opaque identifier. For `storage_mode='reference'`, Neotoma controls no referenced bytes: removing its own reference and derived content does not prove deletion at the external path. Keep external-byte erasure pending unless an authorized external owner supplies independently verifiable deletion evidence for the exact object; otherwise issue only a narrowly scoped Neotoma-held-data result, never a receipt claiming the external bytes were erased. The same boundary applies to backups and replicas until their retention or deletion is verified.

After all in-scope byte deletions and absence checks succeed, one database transaction removes the covered observation content and Neotoma-held references, appends the removal entry in the origin chain without rewriting the original entry, and marks the operation ready for confirmation. The removal entry names the removed chain position and original entry hash, an opaque removal operation ID, removal time, verified deletion scope, and a receipt identifier. Read back the removal entry, operation state, and absence of in-scope content; only then atomically persist an authenticated receipt bound to that identifier and scope with the completed state, and issue it to the requester. A failed read-back or receipt write remains fail-closed and resumable; replay must not mint a second entry or conflicting receipt. The entry and receipt contain no erased payload, source text, personal names, or reversible field values. Preserve the original entry and successor links. Verification checks the receipt's scope, the completed operation, and surviving links, but cannot recompute the erased entry hash. It reports `erasure_gap` with the affected positions, never full content verification. A removed row without a valid removal entry, an entry without a verified receipt, or a pending operation fails closed.

Hashes and stable IDs may themselves remain personal data or enable guessing of low-entropy values. The erasure workflow needs legal and privacy review of retained markers, metadata, keys, backups, and head commitments before activation. If that review requires removing an original hash or link, the verifier reports a permanent gap rather than manufacturing a new continuous chain. No claim of lawful erasure follows from this design alone.

## Build dependencies and checks

This note can land before earlier history work. Later code needs: a complete observation write inventory with one transactional append path; a stable recorded-ingestion order rather than `observed_at`; exhaustive, failure-aware history reads; and the supported merge, split, and erasure audit boundaries. It does not depend on whole-record as-of queries, current-only export expansion, `state_events`, Merkle trees, or blockchain anchoring. Trusted-head verification is a separate dependency for a stronger tamper-evidence claim.

Implementation checks must cover two appends, a backdated observation, duplicate replay, parallel writers, transaction rollback, tampered content and predecessor, omitted first and last entries, unreadable and partial reads, merge and split composition, replayed transitions, and erasure markers. Erasure checks must cover failed or interrupted byte deletion, restart recovery, storage absence verification failure, a shared object, an external reference without deletion evidence, final transaction rollback, and receipt read-back failure; none may report completed erasure. A test must fail against the pre-change behavior before it is accepted as evidence. Surface tests are needed for every exposed command, REST route, MCP tool, and SDK method. The verify result must distinguish an intact unanchored chain from a trusted anchored one.

## Agent Instructions

### When to Load This Document

Load this note when implementing or reviewing observation-chain writes, integrity verification, merge and split history, or erasure behavior.

### Constraints Agents Must Enforce

Keep the origin chain immutable. Fail closed on incomplete reads. Preserve the distinction between local consistency, independent anchoring, and erasure gaps.
