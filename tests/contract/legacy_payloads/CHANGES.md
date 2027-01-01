# Legacy-payload outcome flips

One entry per payload whose declared `outcome` changed in a release. The release supplement's **Breaking changes** section links to this file.

Format: one bullet per flip, keyed by the Neotoma version that introduced the new outcome. Name the fixture path and the before/after state.

## v0.33.0

- No payload fixture flips: the new outcome needs a guest token, so `tests/security/guest_current_view_only.test.ts` and `tests/security/guest_entity_list_reads.test.ts` exercise it instead of the unauthenticated replay runner. `GET /entities/:id/observations` and `GET /entities/:id/relationships` now refuse every guest principal with `403 GUEST_TOKEN_SCOPE`; previously a guest whose link covered the record could read them when the type's access mode allowed it. A guest reads the record through `GET /entities/:id` or `GET /entities/:id/html`. The refusal carries no structured hint yet. Named in the v0.33.0 supplement's **Breaking changes** section.

## v0.29.1

- No payload fixture flips: the new outcome needs stored state, so `tests/security/guest_issue_submit_token_scope.test.ts` exercises it instead of the single-request replay runner. A guest issue submit (`POST /issues/submit` from a guest principal, or carrying `github_number`, `github_url`, `author`, `local_issue_id` or `submission_timestamp`) now creates only a new issue and thread. A `github_number` or `local_issue_id` that already identifies a stored issue or issue thread is refused with `400 ERR_ISSUE_IDENTITY_IN_USE` before anything is written, with `details.extra.identity_field`, `details.extra.entity_type` and a structured `details.hint`. A submit retried with the same identifier, which was previously accepted, now gets this 400. Client note (the hint's text): nothing was written. If you are retrying a submit whose response was lost, the first submit may already have created the issue: check it with `get_issue_status` and that issue's guest access token, or, without the token, submit again with a new `local_issue_id` (or with neither `local_issue_id` nor `submission_timestamp`, so the server assigns one) and accept that this may create a second issue. `github_number` takes precedence over `local_issue_id`, so when you pass `github_number` for an issue synced from GitHub a new `local_issue_id` does not change the identity: post to that issue with `add_issue_message` and its guest access token instead. Include this compatibility note in the shipping release supplement's **Breaking changes** section.

## v0.29.0

- `v0.28.x/register_schema_counted_quantifier_pattern` seeded as `rejected`. Schema registration now reads a counted quantifier (`{n}`, `{n,}`, `{n,m}`) whose counts have any number of digits, including zero-padded counts, the way the regular-expression engine does; as in the engine, a count at or above 2147483647 (2^31 − 1) is read as having no upper limit. The limit this applies to is unchanged: a repeated group whose inner part has variable length is refused when the group's outer repeat count is above 5 (`MAX_OUTER_REPEAT_WITH_VARIABLE_INNER` in `src/services/safe_pattern.ts`) or unbounded (`+`, `*`, `{n,}`). The refusal is `400 SCHEMA_VALIDATION_FAILED` with `details.refusal` `"shape"` and `details.hint` "Use a fixed count on the inner part (for example {3} instead of + or {1,32}), remove the inner quantifier, or repeat the group at most 5 times." (the 5 is rendered from that constant). What changes is that padded or very long spellings of counts that were already refused are now refused too: `^(\d+){000006}$` and `^(\d+){1000000}$` are refused as `^(\d+){6}$` already was, where previously registration did not recognise those spellings as counts and accepted them. Rewrite example, one per option in the hint: before, `^(\d+){000006}$` (refused); after, `^(\d{3}){6}$` (fixed inner count), `^\d{6,}$` (inner quantifier removed, with the group's count folded into one open-ended count; matches the same strings as the original), or `^(\d+){5}$` (group repeated at most 5 times). An earlier, unreleased wording of this hint suggested a bounded inner range such as `{1,32}`; such a range is still variable and is still refused, so the hint no longer suggests it. Schemas that are already stored keep loading. Include this compatibility note in the shipping release supplement's **Breaking changes** section.
- `v0.28.x/register_schema_repeated_group_pattern` seeded as `rejected`. Schema registration now refuses some regular-expression pattern shapes (for example backreferences, some nested variable quantifiers and some overlapping repeated alternations; the list is not exhaustive) and enforces pattern length and count limits; the error is `400 SCHEMA_VALIDATION_FAILED` and its `details.hint` explains the rewrite. Schemas that are already stored keep loading. Include this compatibility note in the shipping release supplement's **Breaking changes** section.

## v0.28.0

- `v0.27.x/register_schema_invalid_planning` seeded as `rejected`. The optional `schema_definition.planning` declaration is now reserved for `{ level: finite number, read_only?: boolean }`; a malformed value that previously passed as opaque schema metadata returns `400 VALIDATION_INVALID_FORMAT` with a structured `details.hint`. Existing definitions without the declaration are unchanged. Include this compatibility note in the shipping release supplement's **Breaking changes** section.

## v0.26.0

- `v0.25.x/store_entity_field_named_data_origin` seeded as `rejected` (#2242). `data_origin` inside an `entities[]` item is now a reserved per-entity origin override (an object with at least `kind`), peeled off before field validation like `target_id` / `intent`. An entity whose own free-form field was named `data_origin` now gets `400 VALIDATION_INVALID_FORMAT` at `entities[i].data_origin`, with a structured `details.hint` to rename the field (e.g. to `origin_label`). The release supplement's "Breaking changes" section must name this. Request-level `data_origin` is additive.
- `v0.25.x/create_interpretation_entity_field_named_data_origin` seeded as `rejected` (#2242). `create_interpretation` does not apply a per-entity origin yet, so it now refuses a `data_origin` key inside an `entities[]` item with `400 VALIDATION_INVALID_FORMAT` at `entities[i].data_origin`, instead of storing it as an unknown field. The structured `details.hint` points the caller at `store` with `data_origin`, or at renaming its own field (e.g. to `origin_label`). The release supplement's "Breaking changes" section must name this too.
- `tests/contract/fixtures/legacy_relationship_grant_without_scope.json` records an authorization-seam tightening for pre-`relationship_types` `create_relationship` grants. The grant record remains accepted, but its edge-write outcome changes from admitted by `op` + `entity_types` to `capability_denied` unless one entry also covers the relationship type and both endpoint entity types. Missing or empty `relationship_types` denies the write, and the structured hint names the complete replacement entry. This is an authorization outcome change rather than an HTTP payload-validation flip, so the fixture is exercised by `tests/contract/relationship_write_grant_contract.test.ts` instead of the unauthenticated legacy-payload replay runner.

## v0.24.0

- `v0.23.x/create_relationship_unowned_target` seeded as `rejected`. The fixture lives under `v0.23.x/` because it replays a payload v0.23.x accepted; v0.24.0 is the release that introduced the rejection. `POST /create_relationship` (and MCP `create_relationship`, and the relationship leg of `store` / `create_interpretation`, all via `relationshipsService.createRelationship`) requires both `source_entity_id` and `target_entity_id` to be entities the caller owns; an unowned or nonexistent endpoint is refused with `404 RESOURCE_NOT_FOUND`. `store` and `create_interpretation` report a refused relationship in `relationships_refused` rather than failing the call — see docs/subsystems/relationships.md § 6.1.
- `v0.23.x/create_relationship_unowned_target` gains a `hint_match: "/must be entities you own/i"` assertion. `POST /create_relationship`'s direct-call rejection (REST and MCP) previously omitted a structured `hint` on this error, unlike the identical refusal surfaced through `store`/`create_interpretation`'s `relationships_refused` array. Both direct-call paths now carry the same hint text ("Both endpoints must be entities you own. Store the entity first, or in the same store call referenced by index, then link it."). The hint assertion is new in the same release that introduced the `rejected` outcome above.

## v0.19.0

- `v0.19.x/store_no_instance_policy_configured` seeded as `valid` (no flip). Instance store-policy enforcement (#1974/#1975) adds a new error code `ERR_STORE_POLICY_DENIED`, but it is **not** a breaking change: an instance with no `instance_policy` entity denies nothing, and a configured policy defaults to `enforcement: "advisory"` (declared to agents, violating writes still accepted). Rejection is operator-activated via `enforcement: "enforced"`, not release-activated. The fixture pins that guarantee by storing a `payment_profile` — the issue's canonical "should be denied on a shared instance" example — and asserting it still succeeds on a policy-free instance. A future release that flips the default to `enforced` would be breaking and must flip this fixture to `rejected`.

## v0.5.0

- `v0.4.x/store_person_attributes_wrapped` flipped from `valid` → `rejected`. The v0.5.0 reducer refactor removed resolver tolerance for the pre-0.5 `{ entity_type, attributes: { ... } }` shape. Callers now see `ERR_STORE_RESOLUTION_FAILED` → `ERR_CANONICAL_NAME_UNRESOLVED` with `seen_fields: ["attributes"]` (or `["entity_type", "attributes"]`).

## v0.5.1

- Same fixture updated to assert a structured `hint` on the rejection ("Payload looks like the pre-0.5 `attributes`-nested shape; flatten fields to top level."). No outcome flip; only the hint assertion is new.

## v0.6.0

- `v0.6.x/store_conversation_without_id` seeded as `rejected`. The `conversation` schema bumps to v1.2 declaring `canonical_name_fields: ["conversation_id"]` and `name_collision_policy: "reject"` (R1 + R2 of the conversation-collision plan). Two conversations in one payload with identical `title` and no `conversation_id` used to silently collapse into one entity via heuristic `name_key:title`; the second turn now returns `ERR_STORE_RESOLUTION_FAILED` / `ERR_MERGE_REFUSED` with a structured `hint.text` matching `/declare.+conversation_id/i` and `hint.required_identity_fields` carrying the schema-derived identity key list (R4). Release supplement: `docs/releases/in_progress/v0.6.0/github_release_supplement.md` § Breaking changes.
- `v0.6.x/guest_issues_submit_removed`, `guest_issues_thread_removed`, `guest_issues_messages_removed`, and `guest_entities_removed` seeded as `rejected`. The `/guest/*` URL prefix was removed; callers must use `POST /issues/submit`, `POST /issues/status`, `POST /issues/add_message`, and `GET /entities/{id}` with AAuth or scoped guest-token credentials.

## v0.12.0

- `v0.12.x/store_relationship_non_ent_entity_id` flipped from valid to rejected: store relationship ids now require ent_ prefix.
- `v0.12.x/issues_submit_without_reporter_env` seeded as `rejected`. `submit_issue` now requires at least one of `reporter_git_sha` or `reporter_app_version`; submissions missing both fail with `error_code: ERR_REPORTER_ENVIRONMENT_REQUIRED` and a structured `details.acceptable_field_groups` envelope listing the alternatives. Release supplement: `docs/releases/in_progress/v0.12.0/github_release_supplement.md` § Breaking changes.

## v0.13.0

- `v0.13.x/create_relationship_extra_fields` seeded as `rejected`. `POST /create_relationship` previously declared an open schema in OpenAPI; the handler has always rejected undeclared fields via Zod. The spec now declares `additionalProperties: false` with the three required fields and three optional fields, matching handler behavior. Callers sending extra fields were already receiving 400 errors; this fixture documents that the outcome is unchanged. Release supplement: `docs/releases/in_progress/v0.13.0/github_release_supplement.md` § Breaking changes.

## v0.15.1

- `v0.15.x/delete_relationship_wrong_type` seeded as `rejected` (#277). `POST /delete_relationship` with a `(relationship_type, source_entity_id, target_entity_id)` triple that does not match a live edge previously returned `200` after writing a no-op deletion observation; it now returns `404 RESOURCE_NOT_FOUND` with a structured `details.hint` matching `/list_relationships/`. The prior `200` was a silent no-op (it deleted nothing), so no useful contract was narrowed, but the response status observably flipped `200` → `404`. Release supplement: `docs/releases/in_progress/v0.15.1/github_release_supplement.md` § Behavior changes / Breaking changes.

## v0.18.9

- `v0.18.x/entities_query_deep_offset` seeded as `rejected` (#1943). `POST /entities/query` accepted arbitrarily deep `offset` on every prior version; it is now capped at 2000 and deprecated, rejecting with `VALIDATION_INVALID_FORMAT` and a structured `details.hint` matching `/cursor/`. The offset path is O(offset) — the server re-scanned and discarded `offset` visible rows in JS per page, with a deleted-id round trip per chunk — which pinned the synchronous single-threaded SQLite backend and froze a hosted instance for 4.8–7.5s per call, blocking `/health` and every concurrent request. Callers migrate by dropping `offset` and paging with `cursor` / `next_cursor`, which is constant-time at any depth. Note the cap sits deliberately above the reported repro depth (`offset: 1300`), so the exact client that triggered the bug keeps working on the legacy path while the unbounded case is closed.
- `v0.18.x/entities_query_large_snapshot_page` seeded as `rejected` (#1943). `POST /entities/query` accepted an unbounded `limit` alongside `include_snapshots: true`; `limit` is now capped at 500 when snapshots are requested, rejecting with `VALIDATION_INVALID_FORMAT` and a structured `details.hint` matching `/include_snapshots/`. Each snapshot hydrates synchronously on the event loop, so a large page monopolized it — the same freeze class as the deep-offset case, reached by page size rather than depth. Callers migrate by requesting ≤500 per page (walking the rest with `cursor`) or setting `include_snapshots: false`, which is not capped.

## v0.33.1

- `v0.33.x/oauth_initiate_callback` is `rejected` with `OAUTH_REDIRECT_URI_INVALID` and a callback-configuration hint. Initiate validates the supplied or default callback for every request.

## v0.33.0 file_path handling

- `v0.32.x/store_file_path_nonlocal` seeded as `rejected`. A POST /store request with a file_path is refused when the server is configured as nonlocal. The response carries `ERR_FILE_PATH_IS_SERVER_LOCAL` and a structured `details.hint` directing callers to file_content, mime_type, and inline storage.

