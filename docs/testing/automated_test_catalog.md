# Automated test catalog
## Scope
This document summarizes repo-wide automated test coverage and inventories every automated test file in the repository. It does not define test-writing standards, fixture rules, or route coverage policy.

## Purpose
Provide one canonical markdown source for what automated tests exist, how the major suites are run, and which validation commands keep the catalog current.

## Scope
This document covers:
- Repo-wide automated test inventory
- High-level suite and runner breakdowns
- Primary local and CI validation commands
- Catalog maintenance workflow

This document does not cover:
- Test quality policy
- Fixture design standards
- Feature-specific testing strategy
- Historical audit narratives

## Invariants
1. Every automated test file in the repo must appear in this catalog.
2. This catalog is generated from the repository tree, not maintained by hand.
3. When test files, suite directories, or validation lanes change, the catalog must be regenerated in the same change.
4. Policy changes belong in `docs/testing/testing_standard.md`; inventory changes belong here.

## Definitions
- **Automated test file**: A repo test source matched by this catalog's scanner (`tests/**`, `src/**`, `frontend/src/**`, `playwright/tests/**`).
- **Catalog generator**: `scripts/generate-automated-test-catalog.ts`, the only source allowed to rewrite this file.
- **Catalog validator**: `npm run validate:test-catalog`, which fails when this file drifts from the repo tree. It is the local, pre-PR advisory gate. CI does not use it: the baseline lane runs `npm run generate:test-catalog`, which renders this file rather than failing on drift, so a stale copy never blocks a pull request.

## Data models or schemas
None.

## Flows or sequences
1. Change or add tests.
2. Run `npm run generate:test-catalog`.
3. Review the generated markdown diff.
4. Run `npm run validate:test-catalog`.

```mermaid
flowchart TD
    ChangeTests[ChangeTests] --> GenerateCatalog[GenerateCatalog]
    GenerateCatalog --> ReviewDiff[ReviewDiff]
    ReviewDiff --> ValidateCatalog[ValidateCatalog]
```

## Examples
- Add `tests/integration/new_feature.test.ts` -> regenerate the catalog so the new file appears under the integration suite.
- Rename `tests/cli/old_name.test.ts` -> regenerate the catalog so the old path disappears and the new path appears.
- Add a new CI lane for tests -> update this document's command summary and run the validator.

## Testing requirements
- `npm run generate:test-catalog` must be run when automated test inventory changes.
- `npm run validate:test-catalog` should pass before merge, but does not block it.
- CI runs `npm run generate:test-catalog` in the baseline lane, which renders this file rather than failing on drift.

## Maintenance
- Canonical policy doc: `docs/testing/testing_standard.md`.
- Historical audit doc: `docs/testing/test_coverage_audit_summary.md`.
- Do not hand-edit suite inventory entries in this file. Update the generator or the repository tree, then regenerate.

## Repo-wide summary
- Total automated test files: **0**
- Backend and repo Vitest files: **0**
- Frontend Vitest files: **0**
- Playwright spec files: **0**

### Suite counts
| Suite | Files |
|---|---:|

## Primary validation commands
- `npm test`
- `npm run test:frontend`
- `npm run test:remote:critical`
- `npm run test:agent-mcp`
- `npm run validate:coverage`
- `npm run validate:test-catalog`
- `npm run validate:doc-deps`

## CI lanes
- Required baseline CI runs `type-check`, `lint`, `lint:site-copy`, `test:unit`, `npx vitest run tests/scripts/worktree_env_copy.test.ts`, `validate:coverage`, `generate:test-catalog`, and `validate:doc-deps` on Node 20; it then rebuilds on Node 24 and runs `NEOTOMA_REQUIRE_NATIVE_SQLITE=1 ./node_modules/.bin/vitest run tests/cli/backup_verify.test.ts` in the same required job. Missing native `DatabaseSync` fails rather than skips.
- Baseline CI also runs `python3 -m unittest discover -s tests/scripts -p test_schema_release_gate.py -v`: six owned native SQLite cases executing the freshly compiled schema release entry, with exact vocabulary/custom-row preservation and nonzero failure assertions. Required prerequisites fail rather than skip.
- Frontend CI runs `npm run test:frontend`.
- Site/export CI runs route, locale, and export validation tasks.
- Python SDK CI runs `pytest packages/client-python/tests/ -v` on Python 3.12.
- Remote integration nightly runs `npm run test:remote:critical` when enabled.

## Automated test suites
### Python unit tests
**Directory:** `packages/client-python/tests/`
**Runner:** `pytest`
**Command:** `pytest packages/client-python/tests/ -v`
**Requirements:** `pip install -e packages/client-python[dev]`
**Files (1):**
- `packages/client-python/tests/test_memory.py` — NeotomaMemory open/close turn lifecycle, with_memory wrapper, store_chat_turn and retrieve_or_store helpers, idempotency key contract, REFERS_TO deduplication, async acall with asyncio.to_thread

## Agent instructions
### When to load this document
Load this document when adding, removing, moving, or renaming automated tests, or when changing test commands or CI lanes.

### Required co-loaded documents
- `docs/testing/testing_standard.md`
- `docs/conventions/documentation_standards.md`

### Constraints agents must enforce
1. Regenerate this document when automated test inventory changes.
2. Validate this document before completing test-related changes.
3. Keep policy changes in `testing_standard.md`, not in the generated inventory sections here.

### Validation checklist
- [ ] Test inventory regenerated after test-file changes
- [ ] `npm run validate:test-catalog` passed
- [ ] Related policy docs updated if commands or CI lanes changed
