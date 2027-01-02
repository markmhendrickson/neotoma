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
- Total automated test files: **969**
- Backend and repo Vitest files: **915**
- Frontend Vitest files: **27**
- Playwright spec files: **27**

### Suite counts
| Suite | Files |
|---|---:|
| Vitest unit tests | 280 |
| Vitest service tests | 72 |
| Source-adjacent tests | 73 |
| Vitest integration tests | 290 |
| Vitest CLI tests | 101 |
| Vitest contract tests | 36 |
| Vitest security tests | 43 |
| Vitest subscription tests | 7 |
| Vitest agent tests | 1 |
| Vitest fixture tests | 1 |
| Vitest helper tests | 1 |
| Vitest shared-environment tests | 1 |
| Frontend Vitest tests | 27 |
| Playwright E2E tests | 23 |
| Playwright Inspector E2E tests | 4 |
| Tests Performance | 4 |
| Tests Scripts | 5 |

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
### Vitest unit tests
**Directory:** `tests/unit/`
**Runner:** `vitest`
**Command:** `npm test -- tests/unit`
**Requirements:** Basic `.env` if required by the module under test.
**Files (280):**
- `tests/unit/aauth_admission_middleware_lookup_failed.test.ts`
- `tests/unit/aauth_admission.test.ts`
- `tests/unit/aauth_attestation_apple_se.test.ts`
- `tests/unit/aauth_attestation_revocation.test.ts`
- `tests/unit/aauth_attestation_tpm2.test.ts`
- `tests/unit/aauth_attestation_trust_config.test.ts`
- `tests/unit/aauth_attestation_verifier.test.ts`
- `tests/unit/aauth_attestation_webauthn_packed.test.ts`
- `tests/unit/aauth_authority_normalization.test.ts`
- `tests/unit/aauth_grant_key_binding.test.ts`
- `tests/unit/aauth_key_bound_identity.test.ts`
- `tests/unit/aauth_operator_allowlist.test.ts`
- `tests/unit/aauth_sdk_and_capability_flags.test.ts`
- `tests/unit/aauth_signer_jwk_override.test.ts`
- `tests/unit/aauth_tpm_structures.test.ts`
- `tests/unit/aauth_verify_middleware.test.ts`
- `tests/unit/aauth_write_signing.test.ts`
- `tests/unit/access_log.test.ts`
- `tests/unit/action_schemas_observation_source.test.ts`
- `tests/unit/action_schemas_validation.test.ts`
- `tests/unit/agent_capabilities.test.ts`
- `tests/unit/agent_grant_mutation_ops.test.ts`
- `tests/unit/agent_grant_pin_checks.test.ts`
- `tests/unit/agent_grants_service.test.ts`
- `tests/unit/agent_identity.test.ts`
- `tests/unit/agent_instruction_references.test.ts`
- `tests/unit/agent_memory.test.ts`
- `tests/unit/agents_grants_import.test.ts`
- `tests/unit/api_client_aauth_bearer.test.ts`
- `tests/unit/array_item_patch_atomic.test.ts`
- `tests/unit/attribution_diagnostics.test.ts`
- `tests/unit/attribution_policy.test.ts`
- `tests/unit/authenticated_principal_provenance.test.ts`
- `tests/unit/auto_enhancement_processor_single_timer.test.ts`
- `tests/unit/backfill_canonical_names_field_guard.test.ts`
- `tests/unit/bearer_slots.test.ts`
- `tests/unit/bigint_serialization.test.ts`
- `tests/unit/bundled_docs_nav.test.ts`
- `tests/unit/bundles_activation.test.ts`
- `tests/unit/bundles_loader.test.ts`
- `tests/unit/canonical_markdown_body_heading.test.ts`
- `tests/unit/capability_delta.test.ts`
- `tests/unit/classify_deploy_changes.test.ts`
- `tests/unit/cli_aauth_tbs_attestation.test.ts`
- `tests/unit/cli_aauth_tpm2_attestation.test.ts`
- `tests/unit/cli_aauth_yubikey_attestation.test.ts`
- `tests/unit/cli_agent_instructions_relationship_types.test.ts`
- `tests/unit/cli_bug_fixes.test.ts`
- `tests/unit/cli_observation_source_flag.test.ts`
- `tests/unit/cli_schema_register_reducer_config.test.ts`
- `tests/unit/client_correct.test.ts`
- `tests/unit/client_diagnose.test.ts`
- `tests/unit/client_helpers.test.ts`
- `tests/unit/client_read_unavailable.test.ts`
- `tests/unit/client_turn_report.test.ts`
- `tests/unit/compliance_scorecard.test.ts`
- `tests/unit/config_data_dir_resolution.test.ts`
- `tests/unit/config_db_backend.test.ts`
- `tests/unit/config_refuses_user_env_under_test.test.ts`
- `tests/unit/config_sqlite_path.test.ts`
- `tests/unit/config_trusted_callbacks.test.ts`
- `tests/unit/content_disposition.test.ts`
- `tests/unit/content_field_store_warning.test.ts`
- `tests/unit/conversation_schema_bootstrap.test.ts`
- `tests/unit/conversation_session_uuid_bridge.test.ts`
- `tests/unit/correct_description_parity.test.ts`
- `tests/unit/correction_transaction_error_parity.test.ts`
- `tests/unit/crash_record_platform_guard.test.ts`
- `tests/unit/cursor_hooks_context.test.ts`
- `tests/unit/cursor_hooks_external_data.test.ts`
- `tests/unit/cursor_hooks_small_model.test.ts`
- `tests/unit/db_driver_contract.test.ts`
- `tests/unit/db_idempotency_concurrency.test.ts`
- `tests/unit/db_libsql_nonblocking.test.ts`
- `tests/unit/db_libsql_remote_class.test.ts`
- `tests/unit/db_sqlite_gate_order.test.ts`
- `tests/unit/db_url_misconfig_guard.test.ts`
- `tests/unit/db_worker_file_database.test.ts`
- `tests/unit/deploy_image_input_contract.test.ts`
- `tests/unit/docs_hygiene.test.ts`
- `tests/unit/docs_sidebar_nav.test.ts`
- `tests/unit/docs_viewer_build.test.ts`
- `tests/unit/docs_viewer_dev_capture.test.ts`
- `tests/unit/docs_viewer_dev_protocol.test.ts`
- `tests/unit/docs_viewer_dev.test.ts`
- `tests/unit/docs_viewer_lint.test.ts`
- `tests/unit/docs_viewer_render.test.ts`
- `tests/unit/docs/index_builder_deprecation.test.ts`
- `tests/unit/docs/mcp_setup_starter_prompts_parity.test.ts`
- `tests/unit/drift_comparison.test.ts`
- `tests/unit/duplicate_detection.test.ts`
- `tests/unit/embedded_config.test.ts`
- `tests/unit/embedded_env_routing.test.ts`
- `tests/unit/embedded_issues_client.test.ts`
- `tests/unit/embedded_standard_pins.test.ts`
- `tests/unit/encrypt_response_middleware.test.ts`
- `tests/unit/entities_user_type_index.test.ts`
- `tests/unit/entity_id_tenant_scope.test.ts`
- `tests/unit/entity_queries_status_projection.test.ts`
- `tests/unit/entity_snapshot_embedding_withheld_names.test.ts`
- `tests/unit/env_contamination_audit.test.ts`
- `tests/unit/eval_backup_cli_contract.test.ts`
- `tests/unit/eval_harness_assertion_primitives.test.ts`
- `tests/unit/eval_harness_error_result.test.ts`
- `tests/unit/eval_harness_quarantine.test.ts`
- `tests/unit/eval_site_http_reader.test.ts`
- `tests/unit/ext_apps_widget_host.test.ts`
- `tests/unit/external_actor_badge.test.ts`
- `tests/unit/external_actor_builder.test.ts`
- `tests/unit/external_actor_promoter.test.ts`
- `tests/unit/external_actor_provenance.test.ts`
- `tests/unit/features/FU-2026-Q3-aauth-inspector-attestation-viz/agent_badge_tier_icon.test.ts`
- `tests/unit/field_constraints.test.ts`
- `tests/unit/file_input_diagnostics.test.ts`
- `tests/unit/filter_owned_entity_ids.test.ts`
- `tests/unit/github_issue_thread.test.ts`
- `tests/unit/github_mirror_guidance.test.ts`
- `tests/unit/github_pages_asset_paths.test.ts`
- `tests/unit/github_webhook.test.ts`
- `tests/unit/google_oidc_identity_resolution.test.ts`
- `tests/unit/google_oidc.test.ts`
- `tests/unit/harness_force_mode.test.ts`
- `tests/unit/hook_feedback_accumulator.test.ts`
- `tests/unit/html_to_markdown.test.ts`
- `tests/unit/i18n_routing.test.ts`
- `tests/unit/inspector_admin_unlock_url.test.ts`
- `tests/unit/inspector_agent_grant_capabilities.test.ts`
- `tests/unit/inspector_skin.test.ts`
- `tests/unit/inspector_storage_detail.test.ts`
- `tests/unit/instance_policy_lookup_index.test.ts`
- `tests/unit/instance_policy_write_path_coverage.test.ts`
- `tests/unit/instance_policy.test.ts`
- `tests/unit/instructions_index.test.ts`
- `tests/unit/issue_spec_schema.test.ts`
- `tests/unit/keepalive_timeout.test.ts`
- `tests/unit/list_timeline_events_unknown_type.test.ts`
- `tests/unit/llms_txt_claims.test.ts`
- `tests/unit/manage_bundles_tool.test.ts`
- `tests/unit/markdown_mirror_paths.test.ts`
- `tests/unit/mcp_config_scan_user_paths.test.ts`
- `tests/unit/mcp_dev_shim.test.ts`
- `tests/unit/mcp_header_screen_names.test.ts`
- `tests/unit/mcp_initialize_skills.test.ts`
- `tests/unit/mcp_initialize_version.test.ts`
- `tests/unit/mcp_instance_skill_hints.test.ts`
- `tests/unit/mcp_instruction_doc.test.ts`
- `tests/unit/mcp_instruction_token_budget.test.ts`
- `tests/unit/mcp_instructions_backup_restore.test.ts`
- `tests/unit/mcp_instructions_fallback_invariants.test.ts`
- `tests/unit/mcp_instructions_schema_scope_mismatch.test.ts`
- `tests/unit/mcp_instructions_skill_auto_loading.test.ts`
- `tests/unit/mcp_oauth_confirmation.test.ts`
- `tests/unit/mcp_proxy.test.ts`
- `tests/unit/mcp_resource_uri.test.ts`
- `tests/unit/mcp_server_authenticated_principal.test.ts`
- `tests/unit/mcp_server_card.test.ts`
- `tests/unit/mcp_sse_keepalive.test.ts`
- `tests/unit/member_attribution.test.ts`
- `tests/unit/mirror_manifest_scope.test.ts`
- `tests/unit/mirror_manifest_spellings.test.ts`
- `tests/unit/mirror_manifest.test.ts`
- `tests/unit/mirror_profiles.test.ts`
- `tests/unit/mirror_read_failure.test.ts`
- `tests/unit/mirror_rebuild_auth.test.ts`
- `tests/unit/mirror_rebuild_clean_e2e.test.ts`
- `tests/unit/mirror_rebuild_withheld_values.test.ts`
- `tests/unit/mirror_writeback_integration.test.ts`
- `tests/unit/mirror_writeback.test.ts`
- `tests/unit/neotoma_entity_id.test.ts`
- `tests/unit/null_cleared_field_warning.test.ts`
- `tests/unit/nullable_winning_projection.test.ts`
- `tests/unit/observation_insert_primitive.test.ts`
- `tests/unit/observation_reducer_comparator.test.ts`
- `tests/unit/observation_reducer_converters.test.ts`
- `tests/unit/observation_reducer_corrections_win.test.ts`
- `tests/unit/observation_reducer_highest_priority_tiebreak.test.ts`
- `tests/unit/observation_reducer_merge_array_by_key.test.ts`
- `tests/unit/observation_reducer_merge_array_correction.test.ts`
- `tests/unit/observation_reducer_merge_array_stringified.test.ts`
- `tests/unit/observation_reducer_observation_source.test.ts`
- `tests/unit/observation_reducer_projection.test.ts`
- `tests/unit/observation_reducer_provenance.test.ts`
- `tests/unit/observation_source_omitted_warning.test.ts`
- `tests/unit/opencode_plugin.test.ts`
- `tests/unit/parquet_reader.test.ts`
- `tests/unit/patch_array_item_store_policy_envelope.test.ts`
- `tests/unit/plan_schema_body_field.test.ts`
- `tests/unit/preference_schema.test.ts`
- `tests/unit/product_feedback_schema.test.ts`
- `tests/unit/protected_entity_types.test.ts`
- `tests/unit/publish_rendered_page_description_parity.test.ts`
- `tests/unit/pull_request_schema.test.ts`
- `tests/unit/read_log_classification.test.ts`
- `tests/unit/read_log_output_channel.test.ts`
- `tests/unit/read_log.test.ts`
- `tests/unit/reader_language_asset.test.ts`
- `tests/unit/reader_pool_midcall_timeout.test.ts`
- `tests/unit/readiness_probe.test.ts`
- `tests/unit/readiness_storage_write_probe.test.ts`
- `tests/unit/recover_json_array_string.test.ts`
- `tests/unit/relationship_batch_schemas.test.ts`
- `tests/unit/relationship_reducer.test.ts`
- `tests/unit/relationship_traversal_indexes.test.ts`
- `tests/unit/request_context.test.ts`
- `tests/unit/retrieve_scope_audit.test.ts`
- `tests/unit/retrieve_scope_mode_announce.test.ts`
- `tests/unit/root_landing_git_sha.test.ts`
- `tests/unit/root_landing_harness_snippets.test.ts`
- `tests/unit/root_landing_production_env.test.ts`
- `tests/unit/root_landing_site_nav_drift.test.ts`
- `tests/unit/safe_request_log_format.test.ts`
- `tests/unit/sandbox_boot_banner.test.ts`
- `tests/unit/sandbox_generic_manifest.test.ts`
- `tests/unit/sandbox_pack_registry.test.ts`
- `tests/unit/sandbox_reset.test.ts`
- `tests/unit/sandbox_seeder_command.test.ts`
- `tests/unit/schema_agent_instructions.test.ts`
- `tests/unit/schema_derived_entity_extraction.test.ts`
- `tests/unit/schema_incremental_metadata_preservation.test.ts`
- `tests/unit/schema_inference.test.ts`
- `tests/unit/schema_mode.test.ts`
- `tests/unit/schema_projection_lag.test.ts`
- `tests/unit/schema_registry_cache.test.ts`
- `tests/unit/schema_scoped_safe_validation.test.ts`
- `tests/unit/scoped_entity_ids.test.ts`
- `tests/unit/search_normalization.test.ts`
- `tests/unit/secret_fields.test.ts`
- `tests/unit/security_hardening.test.ts`
- `tests/unit/seo_metadata.test.ts`
- `tests/unit/services/bounded_identity_read.test.ts`
- `tests/unit/session_info.test.ts`
- `tests/unit/shared_environment.test.ts`
- `tests/unit/sign_in_session_wiring.test.ts`
- `tests/unit/signed_request_nonce_store.test.ts`
- `tests/unit/site_analytics_privacy.test.ts`
- `tests/unit/site_launch_readiness.test.ts`
- `tests/unit/site_migration_audit.test.ts`
- `tests/unit/site_onepager_copy.test.ts`
- `tests/unit/site_page_markdown.test.ts`
- `tests/unit/site_preview_build_flags.test.ts`
- `tests/unit/site_published_install.test.ts`
- `tests/unit/site_reader_analytics.test.ts`
- `tests/unit/site_reader_closeout.test.ts`
- `tests/unit/site_reader_dom_grammar.test.ts`
- `tests/unit/site_reader_url_safety.test.ts`
- `tests/unit/site_route_retirement.test.ts`
- `tests/unit/site_served_claims.test.ts`
- `tests/unit/site_ui_source_binding.test.ts`
- `tests/unit/skill_deprecation.test.ts`
- `tests/unit/snapshot_incremental_correction.test.ts`
- `tests/unit/source_priority_ignored_warning.test.ts`
- `tests/unit/spa_path.test.ts`
- `tests/unit/sqlite_connection_pragmas.test.ts`
- `tests/unit/sqlite_driver_pragma.test.ts`
- `tests/unit/sqlite_schema_init_concurrency.test.ts`
- `tests/unit/standing_rules_prose.test.ts`
- `tests/unit/standing_rules.test.ts`
- `tests/unit/static_bearer_gate_only_id.test.ts`
- `tests/unit/storage_disclosure.test.ts`
- `tests/unit/store_alias_dispatch.test.ts`
- `tests/unit/store_data_origin.test.ts`
- `tests/unit/store_file_fallback.test.ts`
- `tests/unit/store_path_write_indexes.test.ts`
- `tests/unit/store_strict_and_consistency.test.ts`
- `tests/unit/store_warning_rule.test.ts`
- `tests/unit/store_write_completion.test.ts`
- `tests/unit/submit_issue_dx.test.ts`
- `tests/unit/subscription_types.test.ts`
- `tests/unit/substrate_event_bus.test.ts`
- `tests/unit/test_prerequisites.test.ts`
- `tests/unit/timeline_events.test.ts`
- `tests/unit/timeline_query.test.ts`
- `tests/unit/turn_summary_widget.test.ts`
- `tests/unit/unknown_fields_guard.test.ts`
- `tests/unit/usage_digest_redaction.test.ts`
- `tests/unit/usage_digest_schema.test.ts`
- `tests/unit/usage_stats.test.ts`
- `tests/unit/webhook_url_allowed.test.ts`
- `tests/unit/workflow_playwright_runner_pin.test.ts`
- `tests/unit/workout_session_schema.test.ts`

### Vitest service tests
**Directory:** `tests/services/`
**Runner:** `vitest`
**Command:** `npm test -- tests/services`
**Requirements:** Basic `.env` if required by the module under test.
**Files (72):**
- `tests/services/agent_grant_cross_owner_conflict.test.ts`
- `tests/services/auto_enhancement_converter_detection.test.ts`
- `tests/services/auto_enhancement_processor.test.ts`
- `tests/services/by_id_write_ownership_conflict.test.ts`
- `tests/services/capability_registry.test.ts`
- `tests/services/company_resolution.test.ts`
- `tests/services/converter_detection_unit.test.ts`
- `tests/services/deploy_seed_wiring.test.ts`
- `tests/services/embed_cross_origin.test.ts`
- `tests/services/encryption_service.test.ts`
- `tests/services/entity_id_tenant_scope_resolution.test.ts`
- `tests/services/entity_lifecycle_inventory.test.ts`
- `tests/services/entity_lifecycle_selector.test.ts`
- `tests/services/entity_population_certificate.test.ts`
- `tests/services/entity_resolution_cross_owner_conflict.test.ts`
- `tests/services/entity_resolution_owner_conflict_tenant_scoped_unaffected.test.ts`
- `tests/services/entity_resolution_prefix_match.test.ts`
- `tests/services/entity_resolution.test.ts`
- `tests/services/entity_split_cross_owner_conflict.test.ts`
- `tests/services/entity_submission_github_handler.test.ts`
- `tests/services/entity_submission_validation.test.ts`
- `tests/services/entity_type_equivalence.test.ts`
- `tests/services/entity_type_guard.test.ts`
- `tests/services/field_canonicalization.test.ts`
- `tests/services/field_converters.test.ts`
- `tests/services/field_validation.test.ts`
- `tests/services/file_text_extraction.test.ts`
- `tests/services/finances_field_mapping.test.ts`
- `tests/services/flat_packed_detection.test.ts`
- `tests/services/instance_policy_scoped_bound.test.ts`
- `tests/services/interpretation.test.ts`
- `tests/services/mcp_auth.test.ts`
- `tests/services/observation_identity.test.ts`
- `tests/services/payload_identity.test.ts`
- `tests/services/payload_schema.test.ts`
- `tests/services/peer_sync_batch.test.ts`
- `tests/services/raw_fragments_isolation.test.ts`
- `tests/services/raw_storage_mime_map.test.ts`
- `tests/services/raw_storage.test.ts`
- `tests/services/relationship_type_registration.test.ts`
- `tests/services/relationship_type_security.test.ts`
- `tests/services/schema_definitions_agent_runtime.test.ts`
- `tests/services/schema_definitions.test.ts`
- `tests/services/schema_planning_declarations.test.ts`
- `tests/services/schema_recommendation.test.ts`
- `tests/services/schema_reference_fields_resolve_target_validation.test.ts`
- `tests/services/schema_reference_linking.test.ts`
- `tests/services/schema_registry_atomic.test.ts`
- `tests/services/schema_registry_bootstrap.test.ts`
- `tests/services/schema_registry_incremental.test.ts`
- `tests/services/schema_seeding_fresh_instance_gap.test.ts`
- `tests/services/schema_seeding_preserves_custom_identity.test.ts`
- `tests/services/schema_stored_pattern_load.test.ts`
- `tests/services/scoped_read_authentication.test.ts`
- `tests/services/scoped_safe_registration_surfaces.test.ts`
- `tests/services/session_seed_schema.test.ts`
- `tests/services/store_condition_identity.test.ts`
- `tests/services/store_condition_keys.test.ts`
- `tests/services/store_condition_schema.test.ts`
- `tests/services/store_conditional_race.test.ts`
- `tests/services/store_conditional.test.ts`
- `tests/services/store_entity_created_emission.test.ts`
- `tests/services/store_worker_backend_gate_contention.test.ts`
- `tests/services/summary.test.ts`
- `tests/services/sync_issues_from_github.test.ts`
- `tests/services/sync_issues_missing_token.test.ts`
- `tests/services/sync_peer_governance_admission.test.ts`
- `tests/services/sync_peer_ingest_hardening.test.ts`
- `tests/services/sync_peer_ingest_type_guard.test.ts`
- `tests/services/sync_peer_refusal_visibility.test.ts`
- `tests/services/sync_webhook_inbound.test.ts`
- `tests/services/sync_webhook_outbound.test.ts`

### Source-adjacent tests
**Directory:** `src/**/__tests__/` and `src/**/*.test.ts(x)`
**Runner:** `vitest`
**Command:** `npm test -- src`
**Requirements:** Basic `.env` if required by the module under test.
**Files (73):**
- `src/cli/parse_cli_corrected_value.test.ts`
- `src/crypto/crypto.test.ts`
- `src/proxy/mcp_stdio_proxy.test.ts`
- `src/record_types.test.ts`
- `src/release_notes_enrichment.test.ts`
- `src/repositories/sqlite/__tests__/local_db_adapter.test.ts`
- `src/repositories/sqlite/__tests__/reference_storage.test.ts`
- `src/semver_compat.test.ts`
- `src/services/__tests__/csv_chunking.test.ts`
- `src/services/__tests__/deletion.test.ts`
- `src/services/__tests__/entity_semantic_search.test.ts`
- `src/services/__tests__/local_auth.test.ts`
- `src/services/__tests__/local_entity_embedding.test.ts`
- `src/services/__tests__/mcp_oauth.test.ts`
- `src/services/__tests__/oauth_key_gate.test.ts`
- `src/services/__tests__/oauth_state.test.ts`
- `src/services/__tests__/overflow_sink.test.ts`
- `src/services/__tests__/override_validation.test.ts`
- `src/services/__tests__/raw_storage_reference.test.ts`
- `src/services/__tests__/schema_icon_service.test.ts`
- `src/services/__tests__/scoped_read_connection.test.ts`
- `src/services/__tests__/sightings_schema.test.ts`
- `src/services/__tests__/tunnel_oauth.test.ts`
- `src/services/access_policy.test.ts`
- `src/services/batch_correction.test.ts`
- `src/services/canonical_markdown.test.ts`
- `src/services/canonical_mirror_git.test.ts`
- `src/services/canonical_mirror.test.ts`
- `src/services/capability_delta.test.ts`
- `src/services/correction_transaction.test.ts`
- `src/services/docs/doc_frontmatter.test.ts`
- `src/services/docs/docs_root.test.ts`
- `src/services/docs/index_builder.test.ts`
- `src/services/docs/manifest_loader.test.ts`
- `src/services/docs/markdown_render.test.ts`
- `src/services/docs/render.test.ts`
- `src/services/docs/visibility.test.ts`
- `src/services/entity_cursor.test.ts`
- `src/services/entity_signal_resolver.test.ts`
- `src/services/entity_submission/submission_service.test.ts`
- `src/services/guest_access_token_revoke.test.ts`
- `src/services/guest_access_token.test.ts`
- `src/services/issues/body_newline_decode.test.ts`
- `src/services/issues/inspector_bulk.test.ts`
- `src/services/issues/issue_identity.test.ts`
- `src/services/issues/issue_operations.test.ts`
- `src/services/issues/neotoma_client.test.ts`
- `src/services/issues/observer_import.test.ts`
- `src/services/issues/redaction_guard.test.ts`
- `src/services/issues/repo_allowlist.test.ts`
- `src/services/issues/repo_discovery_resolver.test.ts`
- `src/services/issues/seed_schema.test.ts`
- `src/services/issues/sync_issues_push_writeback.test.ts`
- `src/services/memory_export.test.ts`
- `src/services/plans/capture_harness_plan.test.ts`
- `src/services/plans/seed_schema.test.ts`
- `src/services/rendered_page/conformance.test.ts`
- `src/services/rendered_page/copy_controls.test.ts`
- `src/services/rendered_page/publish_conformance_policy.test.ts`
- `src/services/rendered_page/publish.test.ts`
- `src/services/route_shadowing.test.ts`
- `src/services/sync/peer_health.test.ts`
- `src/shared/action_handlers/entity_handlers.test.ts`
- `src/shared/action_schemas.test.ts`
- `src/shared/spawn_platform.test.ts`
- `src/utils/__tests__/csv_summary.test.ts`
- `src/utils/__tests__/lucide_icons.test.ts`
- `src/utils/chat.test.ts`
- `src/utils/csv.test.ts`
- `src/utils/local_http_port_file.test.ts`
- `src/utils/property_keys.test.ts`
- `src/utils/property_sanitizer.test.ts`
- `src/version_check.test.ts`

### Vitest integration tests
**Directory:** `tests/integration/`
**Runner:** `vitest`
**Command:** `npm run test:integration` or `npx vitest run tests/integration`
**Requirements:** Database configured; remote-dependent subsets additionally need `RUN_REMOTE_TESTS=1`.
**Files (290):**
- `tests/integration/aauth_admission_lookup_failed.test.ts`
- `tests/integration/aauth_admitted_entity_detail_read.test.ts`
- `tests/integration/aauth_attribution_stamping.test.ts`
- `tests/integration/aauth_mcp_capability_parity.test.ts`
- `tests/integration/aauth_mcp_initialize_admission.test.ts`
- `tests/integration/aauth_mcp_session_admission_race.test.ts`
- `tests/integration/aauth_resource_metadata.test.ts`
- `tests/integration/aauth_revocation_e2e.test.ts`
- `tests/integration/aauth_sandbox_attribution_partition.test.ts`
- `tests/integration/aauth_sandbox_write_admission.test.ts`
- `tests/integration/aauth_tier_resolution.test.ts`
- `tests/integration/aauth_tpm2_e2e.test.ts`
- `tests/integration/aauth_webauthn_packed_e2e.test.ts`
- `tests/integration/agent_capabilities_store.test.ts`
- `tests/integration/agent_grant_thumbprint_pin_uniqueness.test.ts`
- `tests/integration/agent_memory_turn_lifecycle.test.ts`
- `tests/integration/agent_retrieve_audit_run_id.test.ts`
- `tests/integration/agent_retrieve_capability_audit.test.ts`
- `tests/integration/agent_retrieve_capability_lists.test.ts`
- `tests/integration/agent_retrieve_capability.test.ts`
- `tests/integration/agentic_eval_matrix.test.ts`
- `tests/integration/agents_directory_api.test.ts`
- `tests/integration/anonymous_write_policy.test.ts`
- `tests/integration/array_item_patch_conflict.test.ts`
- `tests/integration/atomic_null_projection.test.ts`
- `tests/integration/attachment_resolution_equivalence.test.ts`
- `tests/integration/attribution_parity.test.ts`
- `tests/integration/auto_link_retraction_organization_change.test.ts`
- `tests/integration/batch_correct_capability_parity.test.ts`
- `tests/integration/bearer_handover_slot.test.ts`
- `tests/integration/cli_init_bootstrap.test.ts`
- `tests/integration/cli_to_mcp_entities.test.ts`
- `tests/integration/cli_to_mcp_relationships.test.ts`
- `tests/integration/cli_to_mcp_schemas.test.ts`
- `tests/integration/cli_to_mcp_stats_snapshots.test.ts`
- `tests/integration/cli_to_mcp_store.test.ts`
- `tests/integration/company_entity_resolution_leads.test.ts`
- `tests/integration/conversation_turn_accrual.test.ts`
- `tests/integration/conversation_turn_index.test.ts`
- `tests/integration/correct_array_replaces.test.ts`
- `tests/integration/correct_http_mcp_parity.test.ts`
- `tests/integration/correct_unknown_field_append.test.ts`
- `tests/integration/correction_identity_rest_observations_create.test.ts`
- `tests/integration/correction_incremental_snapshot_lifecycle_cutover.test.ts`
- `tests/integration/correction_scalar_tiebreak_surfaces.test.ts`
- `tests/integration/correction_transaction_mcp_transport.test.ts`
- `tests/integration/correction_wins_every_field.test.ts`
- `tests/integration/cross_instance_issues.test.ts`
- `tests/integration/cross_type_merge_snapshot.test.ts`
- `tests/integration/csp_local_http.test.ts`
- `tests/integration/current_state_reads.test.ts`
- `tests/integration/cursor_hook_stop_backfill.test.ts`
- `tests/integration/dashboard_stats.test.ts`
- `tests/integration/db_abort_client_disconnect_survival.test.ts`
- `tests/integration/describe_entity_type.test.ts`
- `tests/integration/describe_instance_policy_auth.test.ts`
- `tests/integration/dev_user_id_override_scope.test.ts`
- `tests/integration/docs_route.test.ts`
- `tests/integration/embed_cross_origin_http.test.ts`
- `tests/integration/empty_registry_builtin_repair_e2e.test.ts`
- `tests/integration/entity_identifier_handler.test.ts`
- `tests/integration/entity_lifecycle_authority.test.ts`
- `tests/integration/entity_lifecycle_cutover.test.ts`
- `tests/integration/entity_lifecycle_executor_boundary.test.ts`
- `tests/integration/entity_lifecycle_executor_program.test.ts`
- `tests/integration/entity_lifecycle_ingress.test.ts`
- `tests/integration/entity_lifecycle_inventory.test.ts`
- `tests/integration/entity_lifecycle_legacy_native.test.ts`
- `tests/integration/entity_lifecycle_visibility_plans.test.ts`
- `tests/integration/entity_list_source_lookups.test.ts`
- `tests/integration/entity_mutation_capability_coverage.test.ts`
- `tests/integration/entity_queries_contains_word.test.ts`
- `tests/integration/entity_queries_cursor.test.ts`
- `tests/integration/entity_queries_deep_offset.test.ts`
- `tests/integration/entity_queries_status_column.test.ts`
- `tests/integration/entity_queries.test.ts`
- `tests/integration/entity_query_deleted_count.test.ts`
- `tests/integration/entity_read_contract_backend.test.ts`
- `tests/integration/entity_read_contract_semantic.test.ts`
- `tests/integration/entity_read_contract.test.ts`
- `tests/integration/entity_search_mode.test.ts`
- `tests/integration/entity_search_text_backfill_libsql.test.ts`
- `tests/integration/entity_search_text_backfill.test.ts`
- `tests/integration/entity_search_text_column_libsql.test.ts`
- `tests/integration/entity_search_text_column.test.ts`
- `tests/integration/events_stream.test.ts`
- `tests/integration/field_converters.test.ts`
- `tests/integration/field_provenance_contract_parity.test.ts`
- `tests/integration/field_provenance_corrected_and_merged.test.ts`
- `tests/integration/fixture_mcp_store_replay.test.ts`
- `tests/integration/flow_mutation_capability_coverage.test.ts`
- `tests/integration/gdpr_deletion.test.ts`
- `tests/integration/get_authenticated_user_environment.test.ts`
- `tests/integration/graph_neighborhood_pagination.test.ts`
- `tests/integration/graph_neighborhood_source_branch.test.ts`
- `tests/integration/guest_invalid_bearer_routes.test.ts`
- `tests/integration/guest_subscription_owner_scope.test.ts`
- `tests/integration/guest_token_isolation.test.ts`
- `tests/integration/guest_token_precedence_over_type_policy.test.ts`
- `tests/integration/guest_write_rate_limit.test.ts`
- `tests/integration/hook_failure_hint.test.ts`
- `tests/integration/http_related_entities_multihop.test.ts`
- `tests/integration/http_store_reference_source.test.ts`
- `tests/integration/icp_evaluate_surface_parity.test.ts`
- `tests/integration/idempotency_collision.test.ts`
- `tests/integration/idempotency_key_content_mismatch.test.ts`
- `tests/integration/idempotency_key_lookup_index.test.ts`
- `tests/integration/inspector_bundled_mount.test.ts`
- `tests/integration/inspector_content_negotiation.test.ts`
- `tests/integration/inspector_skinning.test.ts`
- `tests/integration/instance_policy_db_enforcement.test.ts`
- `tests/integration/instance_policy_entity_id_surface_parity.test.ts`
- `tests/integration/instance_policy_grant_bound_surface_parity.test.ts`
- `tests/integration/instance_policy_set_entity_id_surface_parity.test.ts`
- `tests/integration/instance_skills_initialize_effect.test.ts`
- `tests/integration/instructions_session_index.test.ts`
- `tests/integration/interpretation_fragment_ordering.test.ts`
- `tests/integration/interpretation_no_schema_fallback.test.ts`
- `tests/integration/interpretation_ownerless_refusal.test.ts`
- `tests/integration/interpretation_store.test.ts`
- `tests/integration/issue_207_list_timeline_events_unknown_type.test.ts`
- `tests/integration/issue_37_event_schema_projection.test.ts`
- `tests/integration/issues_local_auth_fallback.test.ts`
- `tests/integration/lexical_search_sql_filter.test.ts`
- `tests/integration/lexical_search.test.ts`
- `tests/integration/list_relationships_pagination.test.ts`
- `tests/integration/live_issues_tooling.test.ts`
- `tests/integration/mcp_actions_matrix.test.ts`
- `tests/integration/mcp_auto_enhancement.test.ts`
- `tests/integration/mcp_auto_schema_creation.test.ts`
- `tests/integration/mcp_connection_identity_gate_decision.test.ts`
- `tests/integration/mcp_correction_variations.test.ts`
- `tests/integration/mcp_development_connection_identity.test.ts`
- `tests/integration/mcp_entity_creation.test.ts`
- `tests/integration/mcp_entity_variations.test.ts`
- `tests/integration/mcp_get_entity_type_counts.test.ts`
- `tests/integration/mcp_graph_variations.test.ts`
- `tests/integration/mcp_handler_cross_user_scoping.test.ts`
- `tests/integration/mcp_http_connection_id_logging.test.ts`
- `tests/integration/mcp_http_method_name_headers.test.ts`
- `tests/integration/mcp_http_server_discover.test.ts`
- `tests/integration/mcp_http_stateless_auth_resolution.test.ts`
- `tests/integration/mcp_instance_skill_and_rule_delivery.test.ts`
- `tests/integration/mcp_invalid_bearer_auth.test.ts`
- `tests/integration/mcp_list_relationships_entity_filters.test.ts`
- `tests/integration/mcp_npm_check_update_capability_delta.test.ts`
- `tests/integration/mcp_npm_check_update.test.ts`
- `tests/integration/mcp_oauth_local_login_preflight_gate.test.ts`
- `tests/integration/mcp_oauth_sign_out.test.ts`
- `tests/integration/mcp_oauth_token_endpoint.test.ts`
- `tests/integration/mcp_oauth_trusted_callback.test.ts`
- `tests/integration/mcp_query_variations.test.ts`
- `tests/integration/mcp_relationship_variations.test.ts`
- `tests/integration/mcp_resource_variations.test.ts`
- `tests/integration/mcp_resources.test.ts`
- `tests/integration/mcp_retrieval_reliability.test.ts`
- `tests/integration/mcp_schema_actions.test.ts`
- `tests/integration/mcp_schema_variations.test.ts`
- `tests/integration/mcp_server_process_listeners.test.ts`
- `tests/integration/mcp_session_404_reconnect.test.ts`
- `tests/integration/mcp_session_recover_in_place.test.ts`
- `tests/integration/mcp_static_bearer_skill_delivery.test.ts`
- `tests/integration/mcp_stdio_attribution.test.ts`
- `tests/integration/mcp_stdio_server_discover.test.ts`
- `tests/integration/mcp_store_attribution_policy.test.ts`
- `tests/integration/mcp_store_canonical_name_unknown_fields.test.ts`
- `tests/integration/mcp_store_intra_batch_relationships.test.ts`
- `tests/integration/mcp_store_parquet.test.ts`
- `tests/integration/mcp_store_plan_mode_no_writes.test.ts`
- `tests/integration/mcp_store_raw_fragments_hint.test.ts`
- `tests/integration/mcp_store_reference_source.test.ts`
- `tests/integration/mcp_store_unknown_fields_names.test.ts`
- `tests/integration/mcp_store_unstructured.test.ts`
- `tests/integration/mcp_store_variations.test.ts`
- `tests/integration/mcp_target_id_identity_conflict.test.ts`
- `tests/integration/merge_repoint_relationship_edges.test.ts`
- `tests/integration/nonjson_csv_store_behavior.test.ts`
- `tests/integration/nonjson_fixtures_mcp_replay.test.ts`
- `tests/integration/observation_ingestion.test.ts`
- `tests/integration/observation_insert_sites_attribution.test.ts`
- `tests/integration/observation_insert_sites_characterization.test.ts`
- `tests/integration/observation_insert_sites_routing.test.ts`
- `tests/integration/observation_source_round_trip.test.ts`
- `tests/integration/observation_source_unspecified_default.test.ts`
- `tests/integration/orphan_entity_fts_triggers.test.ts`
- `tests/integration/override_policy_enforcement.test.ts`
- `tests/integration/payload_compiler.test.ts`
- `tests/integration/payload/payload_submission.test.ts`
- `tests/integration/peer_sync_subscription_reenable.test.ts`
- `tests/integration/peer_sync.test.ts`
- `tests/integration/plan_body_raw_fragment_backfill.test.ts`
- `tests/integration/process_issues_skill.test.ts`
- `tests/integration/public_key_registry.test.ts`
- `tests/integration/readiness_route.test.ts`
- `tests/integration/record_activity_attribution.test.ts`
- `tests/integration/record_wide_as_of.test.ts`
- `tests/integration/relationship_agent_attribution_api.test.ts`
- `tests/integration/relationship_delete_discovery_mcp.test.ts`
- `tests/integration/relationship_delete_discovery.test.ts`
- `tests/integration/relationship_liveness_pagination.test.ts`
- `tests/integration/relationship_pagination_determinism.test.ts`
- `tests/integration/relationship_query_determinism.test.ts`
- `tests/integration/relationship_snapshots.test.ts`
- `tests/integration/relationship_write_capability_surfaces.test.ts`
- `tests/integration/retrieval_transport_reliability.test.ts`
- `tests/integration/retrieve_graph_neighborhood_tenant_isolation.test.ts`
- `tests/integration/root_landing.test.ts`
- `tests/integration/sandbox_mode.test.ts`
- `tests/integration/sandbox_report.test.ts`
- `tests/integration/sandbox_seed_token_bypass.test.ts`
- `tests/integration/sandbox_stale_bearer_fallback.test.ts`
- `tests/integration/schema_planning_surface_parity.test.ts`
- `tests/integration/schema_recommendation_integration.test.ts`
- `tests/integration/schema_scope_resolution_parity.test.ts`
- `tests/integration/schema_scope_surface_parity.test.ts`
- `tests/integration/sdk_client_correct_http.test.ts`
- `tests/integration/sdk_client_correct_types.test.ts`
- `tests/integration/seed_then_works_at_e2e.test.ts`
- `tests/integration/session_introspection.test.ts`
- `tests/integration/shared_graph_identity.test.ts`
- `tests/integration/shared_graph_write_attribution.test.ts`
- `tests/integration/signing_secret_names.test.ts`
- `tests/integration/signing_secret_queries.test.ts`
- `tests/integration/signing_secret_reads.test.ts`
- `tests/integration/signing_secret_recovery.test.ts`
- `tests/integration/signing_secret_surfaces.test.ts`
- `tests/integration/signing_secret_watch.test.ts`
- `tests/integration/skill_lookup_not_found_hint.test.ts`
- `tests/integration/snapshot_ingestion_cutoff.test.ts`
- `tests/integration/snapshot_seam_callers.test.ts`
- `tests/integration/source_content_download_filename.test.ts`
- `tests/integration/ssrf_guard_cross_surface_parity.test.ts`
- `tests/integration/standing_rules_cli_instructions_print.test.ts`
- `tests/integration/standing_rules_cli_skipped_count.test.ts`
- `tests/integration/standing_rules_initialize_effect.test.ts`
- `tests/integration/standing_rules_initialize_lookup_failure.test.ts`
- `tests/integration/standing_rules_initialize_parity.test.ts`
- `tests/integration/standing_rules_initialize_skipped_count.test.ts`
- `tests/integration/standing_rules_isolated_server_initialize.test.ts`
- `tests/integration/standing_rules_skipped_count_entrances.test.ts`
- `tests/integration/standing_rules_stateless_entrances.test.ts`
- `tests/integration/storage_disclosure_opens_file.test.ts`
- `tests/integration/storage_disclosure_surfaces.test.ts`
- `tests/integration/store_abort_context_2144.test.ts`
- `tests/integration/store_builtin_identity_opt_out_schemas.test.ts`
- `tests/integration/store_canonical_name_recompute.test.ts`
- `tests/integration/store_capability_parity_observations_interpretations.test.ts`
- `tests/integration/store_conversation_message_count.test.ts`
- `tests/integration/store_conversation_message_role_conflict.test.ts`
- `tests/integration/store_data_origin.test.ts`
- `tests/integration/store_dedup_snapshot_after.test.ts`
- `tests/integration/store_exercise_log_device_schema.test.ts`
- `tests/integration/store_explicit_canonical_name.test.ts`
- `tests/integration/store_external_link_schema.test.ts`
- `tests/integration/store_null_cleared_field_warning.test.ts`
- `tests/integration/store_partial_write_2144.test.ts`
- `tests/integration/store_prefix_duplicate_candidates.test.ts`
- `tests/integration/store_reference_source_parity.test.ts`
- `tests/integration/store_refusal_leaves_no_entity_row.test.ts`
- `tests/integration/store_registered_schema_alias_precedence.test.ts`
- `tests/integration/store_related_entities_compact.test.ts`
- `tests/integration/store_required_unknown_field_signals.test.ts`
- `tests/integration/store_resolution_attributes_hint.test.ts`
- `tests/integration/store_source_priority_ignored_warning.test.ts`
- `tests/integration/store_structured_commit_invariant.test.ts`
- `tests/integration/store_unknown_fields_list.test.ts`
- `tests/integration/store_warning_condition_rule.test.ts`
- `tests/integration/submit_issue_advisory_alias.test.ts`
- `tests/integration/subscription_list.test.ts`
- `tests/integration/subscription_unsubscribe.test.ts`
- `tests/integration/sync_conflict_message_surfaces.test.ts`
- `tests/integration/sync_issues_handler_passthrough.test.ts`
- `tests/integration/sync_prefer_remote_corrections.test.ts`
- `tests/integration/sync_remote_governance_admission.test.ts`
- `tests/integration/sync_remote_snapshot_type_guard.test.ts`
- `tests/integration/sync_webhook_inbound.test.ts`
- `tests/integration/temporal_natural_surface_acceptance.test.ts`
- `tests/integration/transcription_contract.test.ts`
- `tests/integration/transport_parity_store_snapshot_auth.test.ts`
- `tests/integration/tunnel_auth.test.ts`
- `tests/integration/tunnel_discovery.test.ts`
- `tests/integration/turn_summary_mcp_apps.test.ts`
- `tests/integration/turn_summary.test.ts`
- `tests/integration/unhandled_abandoned_abort_containment.test.ts`
- `tests/integration/update_schema_incremental_cold_start.test.ts`
- `tests/integration/update_schema_incremental_defect_cluster.test.ts`
- `tests/integration/update_schema_incremental_envelope.test.ts`
- `tests/integration/update_schema_incremental_scope_mismatch.test.ts`
- `tests/integration/v0.2.0_ingestion.test.ts`
- `tests/integration/wellknown_discovery_unauthenticated.test.ts`

### Vitest CLI tests
**Directory:** `tests/cli/`
**Runner:** `vitest`
**Command:** `npm test -- tests/cli`
**Requirements:** Basic `.env`; some tests provision temp config homes automatically.
**Files (101):**
- `tests/cli/api_client_offline_fallback.test.ts`
- `tests/cli/backup_verify.test.ts`
- `tests/cli/cli_aauth_bearer.test.ts`
- `tests/cli/cli_aauth_local_transport.test.ts`
- `tests/cli/cli_aauth_raw_fetch.test.ts`
- `tests/cli/cli_access_commands.test.ts`
- `tests/cli/cli_admin_commands.test.ts`
- `tests/cli/cli_api_commands.test.ts`
- `tests/cli/cli_api_start_prod_advisory.test.ts`
- `tests/cli/cli_api_start_watch_flag.test.ts`
- `tests/cli/cli_array_item_patch_commands.test.ts`
- `tests/cli/cli_auth_commands.test.ts`
- `tests/cli/cli_command_coverage_guard.test.ts`
- `tests/cli/cli_correction_array_replace.test.ts`
- `tests/cli/cli_correction_commands.test.ts`
- `tests/cli/cli_cursor_offset_conflict.test.ts`
- `tests/cli/cli_direct_invocation_parity.test.ts`
- `tests/cli/cli_doctor_setup.test.ts`
- `tests/cli/cli_edit_commands.test.ts`
- `tests/cli/cli_entities_export.test.ts`
- `tests/cli/cli_entities_import.test.ts`
- `tests/cli/cli_entity_commands.test.ts`
- `tests/cli/cli_entity_subcommands.test.ts`
- `tests/cli/cli_error_envelope_preservation.test.ts`
- `tests/cli/cli_field_provenance.test.ts`
- `tests/cli/cli_infra_commands.test.ts`
- `tests/cli/cli_ingest_remote_upload.test.ts`
- `tests/cli/cli_init_commands.test.ts`
- `tests/cli/cli_init_env_targeting.test.ts`
- `tests/cli/cli_init_flags.test.ts`
- `tests/cli/cli_init_interactive.test.ts`
- `tests/cli/cli_issues_commands.test.ts`
- `tests/cli/cli_local_target_coverage_guard.test.ts`
- `tests/cli/cli_local_target_guard.test.ts`
- `tests/cli/cli_mcp_commands.test.ts`
- `tests/cli/cli_memory_export.test.ts`
- `tests/cli/cli_mirror.test.ts`
- `tests/cli/cli_observation_commands.test.ts`
- `tests/cli/cli_onboarding_commands.test.ts`
- `tests/cli/cli_query_commands.test.ts`
- `tests/cli/cli_read_unavailable.test.ts`
- `tests/cli/cli_recent_ingest.test.ts`
- `tests/cli/cli_recovery_hint.test.ts`
- `tests/cli/cli_relationship_commands.test.ts`
- `tests/cli/cli_schema_commands.test.ts`
- `tests/cli/cli_session_startup_ux.test.ts`
- `tests/cli/cli_smoke.test.ts`
- `tests/cli/cli_source_commands.test.ts`
- `tests/cli/cli_stats_commands.test.ts`
- `tests/cli/cli_status_doctor_alias.test.ts`
- `tests/cli/cli_store_commands.test.ts`
- `tests/cli/cli_store_data_origin.test.ts`
- `tests/cli/cli_store_file_path_retry.test.ts`
- `tests/cli/cli_store_file_vs_entities_parity.test.ts`
- `tests/cli/cli_store_observation_source.test.ts`
- `tests/cli/cli_store_plan_mode_no_writes.test.ts`
- `tests/cli/cli_timeline_commands.test.ts`
- `tests/cli/cli_user_id_propagation.test.ts`
- `tests/cli/config_api_discovery.test.ts`
- `tests/cli/config.test.ts`
- `tests/cli/cursor_hooks_global.test.ts`
- `tests/cli/db_migrate_encryption.test.ts`
- `tests/cli/db_migrate_env_split.test.ts`
- `tests/cli/db_repair_schema_lag.test.ts`
- `tests/cli/discover_to_parse_roundtrip.test.ts`
- `tests/cli/discovery_codex_sessions.test.ts`
- `tests/cli/discovery_harness.test.ts`
- `tests/cli/docs_cli_commands.test.ts`
- `tests/cli/eval_backup_cli_boundary.test.ts`
- `tests/cli/extract_user_cli_args.test.ts`
- `tests/cli/ingest_agent_sessions.test.ts`
- `tests/cli/instance_scripts.test.ts`
- `tests/cli/instance_skills_client.test.ts`
- `tests/cli/instance_skills.test.ts`
- `tests/cli/issues_import.test.ts`
- `tests/cli/issues_message.test.ts`
- `tests/cli/onboarding_import_session_entities.test.ts`
- `tests/cli/onboarding_import_transcripts.test.ts`
- `tests/cli/peers.test.ts`
- `tests/cli/processes_command.test.ts`
- `tests/cli/relationship_types_cli.test.ts`
- `tests/cli/relationships_create_refusal.test.ts`
- `tests/cli/reporter_setup.test.ts`
- `tests/cli/request_atomic_transaction.test.ts`
- `tests/cli/request_conditional_store.test.ts`
- `tests/cli/request_guest_revocation.test.ts`
- `tests/cli/request_guest_subscription.test.ts`
- `tests/cli/request_snapshot_temporal_cutoff.test.ts`
- `tests/cli/run_neotoma_mcp_launchers_bash_syntax.test.ts`
- `tests/cli/schemas_describe.test.ts`
- `tests/cli/schemas_force_flag.test.ts`
- `tests/cli/schemas_repair_plural_types.test.ts`
- `tests/cli/skills_mirror.test.ts`
- `tests/cli/skills_sync_instance_cli.test.ts`
- `tests/cli/sources_content_cli.test.ts`
- `tests/cli/test_command_detection.test.ts`
- `tests/cli/test_debug_tty.test.ts`
- `tests/cli/transcript_parser_codex_content.test.ts`
- `tests/cli/transcript_parser_codex_paths.test.ts`
- `tests/cli/transcript_parser_session_entities.test.ts`
- `tests/cli/transcript_parser.test.ts`

### Vitest contract tests
**Directory:** `tests/contract/`
**Runner:** `vitest`
**Command:** `npm test -- tests/contract`
**Requirements:** Generated contract artifacts present when the suite expects them.
**Files (36):**
- `tests/contract/cli_handler_dist_smoke.test.ts`
- `tests/contract/contract_mapping.test.ts`
- `tests/contract/contract_mcp_cli_parity.test.ts`
- `tests/contract/deploy_workflow_config.test.ts`
- `tests/contract/error_envelope_hint_declared.test.ts`
- `tests/contract/eval_site_http_ci_wiring.test.ts`
- `tests/contract/fly_deploy_config.test.ts`
- `tests/contract/get_entities_alias.test.ts`
- `tests/contract/git_env_isolation.test.ts`
- `tests/contract/ironclaw_integration.test.ts`
- `tests/contract/legacy_payloads/replay.test.ts`
- `tests/contract/mcp_oauth_authorize_responses.test.ts`
- `tests/contract/mcp_stdio_output_safety.test.ts`
- `tests/contract/mcp_tool_dispatch_coverage.test.ts`
- `tests/contract/native_sqlite_backup_ci_wiring.test.ts`
- `tests/contract/openapi_schema.test.ts`
- `tests/contract/openclaw_plugin.test.ts`
- `tests/contract/package_contents.test.ts`
- `tests/contract/package_scripts.test.ts`
- `tests/contract/relationship_type_enum_parity.test.ts`
- `tests/contract/relationship_type_single_source.test.ts`
- `tests/contract/relationship_write_grant_contract.test.ts`
- `tests/contract/retrieve_scope_coverage_guard.test.ts`
- `tests/contract/retrieve_scope_registered_routes.test.ts`
- `tests/contract/schema_planning_registration_contract.test.ts`
- `tests/contract/schema_tools_force_input_schema_2197.test.ts`
- `tests/contract/scoped_safe_schema_contract.test.ts`
- `tests/contract/sdk_client_store_shape.test.ts`
- `tests/contract/security_gates_ci_wiring.test.ts`
- `tests/contract/snapshot_temporal_cutoff_wording.test.ts`
- `tests/contract/store_dry_run_batch_collision.test.ts`
- `tests/contract/store_marker_unconfirmed.test.ts`
- `tests/contract/store_plan_mode_response_schema.test.ts`
- `tests/contract/sync_issues_contract.test.ts`
- `tests/contract/update_schema_incremental_canonical_parity_2018.test.ts`
- `tests/contract/vite_config.test.ts`

### Vitest security tests
**Directory:** `tests/security/`
**Runner:** `vitest`
**Command:** `npx vitest run tests/security`
**Requirements:** Use alongside the dedicated security validation scripts when changing auth or route protection.
**Files (43):**
- `tests/security/auth_topology_matrix.test.ts`
- `tests/security/cross_user_read_scoping.test.ts`
- `tests/security/ed25519_forged_key_auth_bypass.test.ts`
- `tests/security/ed25519_signed_request_replay.test.ts`
- `tests/security/exact_identity_transport.test.ts`
- `tests/security/file_path_mcp_route_locality.test.ts`
- `tests/security/file_path_request_locality.test.ts`
- `tests/security/guest_current_view_only.test.ts`
- `tests/security/guest_entity_list_reads.test.ts`
- `tests/security/guest_issue_submit_attribution.test.ts`
- `tests/security/guest_issue_submit_token_scope.test.ts`
- `tests/security/guest_token_entity_binding.test.ts`
- `tests/security/guest_token_signed_identity.test.ts`
- `tests/security/http_listener_bind_host.test.ts`
- `tests/security/mcp_resource_tenant_isolation.test.ts`
- `tests/security/provenance_read_scoping.test.ts`
- `tests/security/proxy_bind_host.test.ts`
- `tests/security/read_unavailable_remote_oauth.test.ts`
- `tests/security/read_unavailable_rest_routes.test.ts`
- `tests/security/rendered_page_csp.test.ts`
- `tests/security/sandbox_mode_resolver.test.ts`
- `tests/security/schema_pattern_bounds.test.ts`
- `tests/security/schemas_per_type_scope_guard.test.ts`
- `tests/security/scoped_connections_remote_route.test.ts`
- `tests/security/scoped_grant_operations.test.ts`
- `tests/security/scoped_grant_policy_http.test.ts`
- `tests/security/scoped_grant_real_verifier.test.ts`
- `tests/security/scoped_grant_remote_branch.test.ts`
- `tests/security/scoped_grant_status_remote_route.test.ts`
- `tests/security/scoped_read_entity_reads.test.ts`
- `tests/security/scoped_read_first_release_refusals.test.ts`
- `tests/security/scoped_read_rest_auth.test.ts`
- `tests/security/scoped_read_schema_identity.test.ts`
- `tests/security/scoped_source_and_relationship_reads.test.ts`
- `tests/security/sort_by_sql_injection.test.ts`
- `tests/security/ssrf_guarded_fetch_redirects.test.ts`
- `tests/security/ssrf_host_guard_alternate_loopback_forms.test.ts`
- `tests/security/ssrf_outbound_host_guard.test.ts`
- `tests/security/ssrf_sink_wiring.test.ts`
- `tests/security/store_external_actor_claim.test.ts`
- `tests/security/sync_protected_routes_manifest.test.ts`
- `tests/security/tenant_isolation_matrix.test.ts`
- `tests/security/ws_bridge_bind_host.test.ts`

### Vitest subscription tests
**Directory:** `tests/subscriptions/`
**Runner:** `vitest`
**Command:** `npx vitest run tests/subscriptions`
**Requirements:** Basic `.env`; some tests start an in-process HTTP server.
**Files (7):**
- `tests/subscriptions/durable_event_log.test.ts`
- `tests/subscriptions/guest_scope.test.ts`
- `tests/subscriptions/guest_write_rate_limit_routing.test.ts`
- `tests/subscriptions/sse_hub_dead_client_eviction.test.ts`
- `tests/subscriptions/sse_ring_gap_detection.test.ts`
- `tests/subscriptions/subscription_guest_auth.test.ts`
- `tests/subscriptions/subscription_loop_prevention.test.ts`

### Vitest agent tests
**Directory:** `tests/agent/`
**Runner:** `vitest`
**Command:** `npm run test:agent-mcp`
**Requirements:** Agent/provider-specific environment may be required for non-skipped cases.
**Files (1):**
- `tests/agent/mcp_instruction_behavior.test.ts`

### Vitest fixture tests
**Directory:** `tests/fixtures/`
**Runner:** `vitest`
**Command:** `npx vitest run tests/fixtures`
**Requirements:** Fixture files present in the repo checkout.
**Files (1):**
- `tests/fixtures/replay_graph.test.ts`

### Vitest helper tests
**Directory:** `tests/helpers/`
**Runner:** `vitest`
**Command:** `npx vitest run tests/helpers`
**Requirements:** Helper-specific fixtures present in the repo checkout.
**Files (1):**
- `tests/helpers/redact_for_test_report.test.ts`

### Vitest shared-environment tests
**Directory:** `tests/shared/`
**Runner:** `vitest`
**Command:** `npx vitest run tests/shared`
**Requirements:** Basic `.env`.
**Files (1):**
- `tests/shared/local_transport_env.test.ts`

### Frontend Vitest tests
**Directory:** `frontend/src/`
**Runner:** `vitest` with `jsdom`
**Command:** `npm run test:frontend`
**Requirements:** Run with `RUN_FRONTEND_TESTS=1` or the dedicated script.
**Files (27):**
- `frontend/src/bridge/websocket.test.ts`
- `frontend/src/components/Layout.site_chrome.test.tsx`
- `frontend/src/components/MainApp.docs-viewer.test.tsx`
- `frontend/src/components/MainApp.markdown-mirror.test.tsx`
- `frontend/src/components/onepager/EvaluationCard.test.tsx`
- `frontend/src/components/onepager/InterfaceExplorer.interactions.test.tsx`
- `frontend/src/components/onepager/overhead_scene_motion.test.ts`
- `frontend/src/components/onepager/PaperScene.spanish.test.tsx`
- `frontend/src/components/onepager/ProductBenefitPills.interactions.test.tsx`
- `frontend/src/components/onepager/SpanishOnePager.chrome.test.tsx`
- `frontend/src/components/onepager/ToolInstall.locale.test.tsx`
- `frontend/src/components/RetiredRouteStub.ssr.test.tsx`
- `frontend/src/components/RetiredRouteStub.test.tsx`
- `frontend/src/components/SeoHead.test.tsx`
- `frontend/src/components/subpages/EvaluatePage.icp_fit.test.tsx`
- `frontend/src/i18n/routing.spanish.test.ts`
- `frontend/src/lib/idempotency.test.ts`
- `frontend/src/main.storage_denied.test.tsx`
- `frontend/src/site/mdx_site_registry.test.ts`
- `frontend/src/site/repo_meta_client.test.ts`
- `frontend/src/site/site_data.test.ts`
- `frontend/src/site/spanish_route_set.test.ts`
- `frontend/src/utils/csv.test.ts`
- `frontend/src/utils/entity_display.test.ts`
- `frontend/src/utils/reader_analytics.test.ts`
- `frontend/src/utils/schema_icons.test.ts`
- `frontend/src/utils/vite_chunk_recovery.test.ts`

### Playwright E2E tests
**Directory:** `playwright/tests/`
**Runner:** `playwright`
**Command:** `npm run test:e2e`
**Requirements:** Playwright browsers installed; mock or real API configured per suite.
**Files (23):**
- `playwright/tests/auto-enhancement.spec.ts`
- `playwright/tests/design-system.spec.ts`
- `playwright/tests/entity-detail.spec.ts`
- `playwright/tests/entity-list.spec.ts`
- `playwright/tests/floating-settings-button.spec.ts`
- `playwright/tests/graph-data-integrity.spec.ts`
- `playwright/tests/interpretations.spec.ts`
- `playwright/tests/mcp-configuration.spec.ts`
- `playwright/tests/mcp-relationships.spec.ts`
- `playwright/tests/mcp-store-retrieve.spec.ts`
- `playwright/tests/not-found.spec.ts`
- `playwright/tests/oauth-flow.spec.ts`
- `playwright/tests/observations.spec.ts`
- `playwright/tests/onepager-mobile.spec.ts`
- `playwright/tests/relationship-detail.spec.ts`
- `playwright/tests/relationships-list.spec.ts`
- `playwright/tests/schema-detail.spec.ts`
- `playwright/tests/schemas-list.spec.ts`
- `playwright/tests/search-flow.spec.ts`
- `playwright/tests/site-page.spec.ts`
- `playwright/tests/source-detail.spec.ts`
- `playwright/tests/sources-list.spec.ts`
- `playwright/tests/upload-flow.spec.ts`

### Playwright Inspector E2E tests
**Directory:** `playwright/tests/inspector/`
**Runner:** `playwright`
**Command:** `npm run test:e2e:inspector`
**Requirements:** Inspector bundle built before execution.
**Files (4):**
- `playwright/tests/inspector/inspector-entity-detail.spec.ts`
- `playwright/tests/inspector/inspector-graph-render.spec.ts`
- `playwright/tests/inspector/inspector-issues.spec.ts`
- `playwright/tests/inspector/inspector-sandbox-pack-picker.spec.ts`

### Tests Performance
**Directory:** `tests/performance/`
**Runner:** `vitest`
**Command:** `npx vitest run tests/performance`
**Requirements:** Basic `.env` if required by the module under test.
**Files (4):**
- `tests/performance/entity_list_page.bench.test.ts`
- `tests/performance/entity_query_count.bench.test.ts`
- `tests/performance/graph_traversal.bench.test.ts`
- `tests/performance/history_length_reads.bench.test.ts`

### Tests Scripts
**Directory:** `tests/scripts/`
**Runner:** `vitest`
**Command:** `npx vitest run tests/scripts`
**Requirements:** Basic `.env` if required by the module under test.
**Files (5):**
- `tests/scripts/bundles_scaffold.test.ts`
- `tests/scripts/generate_automated_test_catalog.test.ts`
- `tests/scripts/launchd_cli_sync_tooling.test.ts`
- `tests/scripts/validate_libsql_migration.test.ts`
- `tests/scripts/worktree_env_copy.test.ts`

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
