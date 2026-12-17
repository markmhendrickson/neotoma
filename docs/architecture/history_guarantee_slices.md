# History guarantees: record reads, transfer, and restore

This is a build plan, not a change to the current product contract. The limits in
[Known limitations](../known_limitations.md) remain the public description until
the corresponding behavior is implemented, tested, and released. `at` bounds
`observed_at`; `at_ingested` bounds `created_at`; both are write clocks, apply
together when supplied, and do not express domain valid time (#2034).

## Code basis and target contracts

| Work | Current code | Target behavior |
| --- | --- | --- |
| Record-wide as-of reads ([#2700](https://github.com/markmhendrickson/neotoma/issues/2700)) | `computeEntitySnapshotAtTime` in `src/services/entity_snapshot_at_time.ts` replays one entity but currently resolves a merged ID through its **current** attachment target. `src/services/record_as_of.ts` already replays relationship lists and related-entity traversal. `queryEntitiesWithCount` in `src/shared/action_handlers/entity_handlers.ts` serves MCP `retrieve_entities` and REST entity queries from current snapshots. `src/actions.ts` supplies GET/POST routes. | With a cutoff, select the user-owned historical entity population, replay each candidate through a cutoff-aware snapshot helper, then apply type, snapshot filters, search, ranking, sorting, total, and pagination to those historical values. Entities merged or deleted **after** the cutoff remain candidates; entities not visible or deleted **at** the cutoff do not. `total` describes the filtered historical set before pagination. Never use a current snapshot, current visibility, current merge target, or current search index to decide historical membership. Echo the applied cutoff and certify completeness; fail on an incomplete acquisition rather than return a plausible partial set. Keep the existing current-state fast path when no cutoff is supplied. |
| History-preserving export/import ([#2250](https://github.com/markmhendrickson/neotoma/issues/2250)) | `entities export` in `src/cli/index.ts` pages `/entities/query` and writes flattened current fields; `entities import` replays them through `/store`, creating new observations. `snapshots export` and the Markdown mirror are also current-state projections. | Add a separately named, versioned history archive and import path; retain existing projection exports as such. Include the immutable sources, interpretations, observations, relationship observations, lifecycle records, schema versions, and referenced file bytes needed to replay the same historical answers. Include a manifest with counts and digests. Preserve IDs and both observation clocks; ordinary `/store` cannot serve as the archive importer because it derives new observations. Validate format, ownership mapping, references, hashes, duplicate IDs, and completeness before publishing any imported state. Import into an empty compatible target first; define collision and cross-user behavior explicitly before allowing merge imports. Verify current and two as-of snapshots, provenance, edge visibility, and byte digests after a round trip. |
| Restore guarantee ([#2728](https://github.com/markmhendrickson/neotoma/issues/2728)) | `backup create` in `src/cli/index.ts` uses SQLite `VACUUM INTO`; `backup verify` and `inspectBackupDirectory` check the manifest, paths, optional checksums, and database integrity. `restoreBackupIntoTarget` stages members and attempts rollback for caught publication failures. CLI help explicitly says publication is not crash-wide atomic. | State the guarantee as an **offline, verified restore of the recorded backup members**, conditional on a successful command and subsequent readback. A verified SQLite file alone does not prove source-file completeness or history parity. Require a backup manifest that accounts for every referenced source asset, validate that set and its digests before touching the target, and read back representative historical records after restore. A failed or interrupted restore has unknown target state until recovery inspection; do not claim crash-atomic multi-file publication. Keep key material outside the archive and require the operator's existing key for encrypted data. |

## History import: authorization boundary (#2250)

The history importer writes rows that no ordinary write path can produce: preserved observation, source and relationship IDs, caller-supplied `observed_at` and `created_at`, and lifecycle records. That is a privileged capability, so it gets its own boundary rather than inheriting the `/store` rules.

**Current behaviour this design must not misstate.** Normal `store` and `correct` writes add new observations and do not edit stored content. Other code paths do change stored observations today: merge and split reassign them, maintenance and internal deletion routines remove them, and encryption migration rewrites them. The database does not enforce append-only storage. The history importer adds one more privileged writer; it does not create an append-only guarantee and the docs must not claim one.

**Who may import.**

- Only the **graph owner** may import history: the `user_id` resolved by `getAuthenticatedUserId` for a bearer, OAuth or local-auth caller acting for itself. On a shared graph only the shared owner identity may import; a member whose `authenticated_actor_id` differs from the graph owner is refused until a member policy is written.
- **Refused:** guest (entity-scoped token) principals, requests bound by an admitted agent grant (a grant scopes an agent, never the owner's import right), unauthenticated callers, and sandbox or guest-write paths. Refusal is a structured `ERR_*` with a `hint`, checked before any archive byte is staged.
- The archive's own `user_id` values are **never trusted**. Every imported row is assigned to the authenticated owner; a row whose archived owner does not match the manifest's single declared owner fails validation. Cross-user import (one archive, several owners) is out of scope and rejected.
- The first release imports only into an **empty compatible target** for that owner. A non-empty target is refused, not merged.
- Absent, unrecognized or malformed principal information takes the refusing branch (fail closed).

**Ordinary callers cannot supply history.** The preserved IDs and clocks travel only through the importer. `store`, `correct` and `entities import` must keep deriving observation IDs and `created_at` server-side; the importer's fields must not become accepted parameters on them. The new route is registered in `scripts/security/protected_routes_manifest.json` as auth-required (run `npm run security:manifest:write`), and its owner check is the only gate; there is no body or query flag that unlocks it.

**Required tests (slice 5).**

- `tests/security/history_import_authorization.test.ts`: a guest token, an agent-grant-signed request and an unauthenticated request each receive the refusal error, and a readback shows no source, observation or relationship row was written. The owner's request against an empty target succeeds and its rows read back with the archived IDs and both clocks.
- Same file: an ordinary caller passes archive-style fields (a chosen observation `id`, `created_at`, a past `observed_at` with a preserved source ID) through `store` and `correct`. The test reads the stored observation back and asserts its `id` and `created_at` were server-derived, not the supplied values.
- A row in `tests/security/tenant_isolation_matrix.test.ts`: user A cannot import into user B's graph. An archive whose manifest declares user B as owner, imported by user A, stores every row under A and none under B; a readback as B finds nothing.
- Each test must fail when the owner check is removed; confirm that once before relying on it.

## History import: surfaces and shared contract (#2250)

History import ships on two surfaces. Both call one handler, so authorization, validation and staging cannot diverge.

| Surface | Call shape | Notes |
| --- | --- | --- |
| CLI | `neotoma history import <archive_path> [--dry-run] [--json]` | New top-level `history` command group, separate from `entities import`, which stays a projection replay through `/store`. The CLI reads the archive locally, checks the manifest digest, then sends it to the REST route. It never writes the database directly. |
| REST | `POST /history/import`, operationId `importHistoryArchive` | Request body: the archive (manifest plus rows and file bytes, size-limited consistently with the server's body limit) and `dry_run`. Response: counts per record kind, the manifest digest, and `published: true` only after every row and asset is committed and read back. |

There is **no MCP tool** in the first release. Import is an owner-only bulk operation over file bytes, the same pattern as `revokeGuestAccessToken`. The contract mapping row records that choice instead of leaving it implicit.

**Shared contract.**

- `openapi.yaml` first: the `importHistoryArchive` path, a closed request schema (`additionalProperties: false`), the response schema, and the refusal and validation errors with structured `hint`. Then run `npm run openapi:generate` and commit `src/shared/openapi_types.ts`.
- One request schema in `src/shared/action_schemas.ts` and one handler in a new `src/shared/action_handlers/history_archive_handlers.ts`. The REST route in `src/actions.ts` and the CLI command both reach that handler; neither re-implements validation or the owner check.
- A row in `src/shared/contract_mappings.ts`: `operationId: "importHistoryArchive"`, `method: "post"`, `path: "/history/import"`, `adapter: "cli"`, `cliCommand: "history import"`, with a note stating it is owner-only and has no MCP tool. `MCP_ONLY_TOOLS` and the MCP-to-CLI maps stay unchanged.
- The route in `scripts/security/protected_routes_manifest.json` (see the authorization boundary above).
- `history` added to `tests/cli/cli_command_coverage_guard.test.ts`, and the command documented in `docs/developer/cli_reference.md`.

**Agent instructions.** Add one rule to the fenced block of `docs/developer/mcp/instructions.md`: an agent never uses `entities import` or `store` to restore history, and runs `neotoma history import` only when the owner asks for it. Mirror it in `docs/developer/cli_agent_instructions.md` through the anchor table, and update `docs/developer/agent_instructions.md` if the index needs a pointer. Run `tests/unit/mcp_instructions_fallback_invariants.test.ts`. Ship the rule with the command, not before.

**Parity test.** `tests/integration/history_import_surface_parity.test.ts` exports one fixture archive and imports it twice into two empty targets for the same owner:

- through REST, as a `POST /history/import` body;
- through the CLI, as `neotoma history import <path> --json` on the archive file.

Both runs must report identical counts and manifest digest. The test then compares the two targets: current snapshots, two as-of snapshots, provenance, relationship visibility and file byte digests must match. It also drives a guest token through each surface and asserts the same refusal error code on both. Contract coverage comes from `tests/contract/contract_mapping.test.ts` and `tests/contract/contract_mcp_cli_parity.test.ts`, which must pass with the new row.

## Build order (each slice under 30 minutes)

1. **Historical entity population, first slice.** In `src/services/record_as_of.ts`, add an owner-scoped candidate reader for `entities` with a stable `id` order and exhaustive pagination/count validation. Do not exclude rows because their *current* `merged_to_entity_id` or delete state changed after T. Return IDs only; do not yet replay snapshots or expose a query parameter. Reject duplicate, malformed, or mismatched owner rows and any failed page; return an explicitly complete set or throw, never a partial set. Reuse `validateAsOfCutoffs`. Add a focused integration test in `tests/integration/record_wide_as_of.test.ts`: two synthetic entities stored at T1 and a third at T2 must all be candidates, including one subsequently merged or deleted; a second user’s entity must be absent. Simulate a failed read and an incomplete page and assert rejection. The later replay step determines which candidates actually existed at T1. This is an internal primitive only; do not claim issue completion yet.
2. **Historical snapshot identity and query semantics.** Make `computeEntitySnapshotAtTime` resolve merge/lifecycle attachment **at the cutoff** rather than through `resolveAttachmentTarget`'s current target, with tests for merge and delete both before and after T. Then wire the candidate reader into `queryEntitiesWithCount`: replay each candidate, retain only those visible at T, and apply query operations to those historical snapshots. Add `at`/`at_ingested` to `openapi.yaml` first, regenerate types, and update request schemas in `src/shared/action_schemas.ts`, MCP tool definitions, and CLI query options together. Apply filters, lexical search, deterministic ranking/tiebreakers, sorting, total, pagination, and `read_contract` over replayed rows. Explicitly reject historical semantic ranking and incompatible cursor/filter combinations until defined; never silently fall back to current data. Cover MCP, REST POST/GET, and CLI with effect tests, plus tenant isolation and count/page parity.
3. **Other record reads.** Extend timeline and graph-neighborhood reads through the same visibility predicate and owner scope. Reuse `listRelationshipsAsOf`; reconstruct timeline membership from observations visible at the cutoff rather than current event rows. Add surface parity and failure tests.
4. **Archive format and exporter.** Specify the versioned manifest, sorted row serialization, file inventory, and digests. Implement an explicit history export separate from `entities export`; prove that a later correction and a deleted edge remain in the archive. Bound memory and detect pagination gaps or concurrent changes; fail closed if a consistent export cannot be obtained.
5. **Archive importer and round trip.** Enforce the authorization boundary above before staging, and build both import surfaces on the shared handler with the parity test described above. Stage and validate the entire archive, then commit rows and assets through a transactional or recoverable import path that preserves immutable IDs, clocks, and provenance. Test a fresh target and a deliberately failed import; compare current and historical reads after import.
6. **Restore evidence and wording.** Extend backup verification to certify referenced source assets and run focused restore tests for missing/corrupt assets, caught publication failures, and interrupted-state recovery instructions. Update user-facing guarantees only after the behavior ships; keep crash interruption explicitly outside the atomicity promise.

Each slice ends with its directly related tests and generated contract files where applicable. A slice that cannot prove its named effect remains open; a successful command or checksum alone is insufficient evidence of the historical answer.
