# Security review — v0.33.1

Prepared manually using the `scripts/security/ai_review.js` review sections. This review covers the signed REST request changes in PR #2997 and the documentation corrections in this fix round. The task classified the change as sensitive; the release diff classifier was not run in this checkout because no release base ref is available here. This document does not certify the full release security lane.

## Scope

- Reviewed `src/actions.ts` signed-request middleware, `src/crypto/auth.ts` message construction and verification, `src/services/signed_request_nonce_store.ts`, the signed-request security tests, and the v0.33.1 auth and release documentation.
- Provider: `none` (manual review). `npm run security:ai-review` was not run.
- The REST signature binds method, received path with query, timestamp, nonce, and raw body. Signature verification returns 403 `AUTH_INVALID` when those bytes do not match.

## Findings

- **Alternate-path auth:** The signed-key branch in `src/actions.ts` requires a provisioned key and a verified request signature before admitting the request. The reviewed change does not add a route or change the MCP or CLI authentication path.
- **Proxy trust:** Signature verification uses the path with query received by the server. A proxy rewrite changes the signed bytes and causes a 403 `AUTH_INVALID` refusal. This review found no new forwarded-header or loopback trust decision in the signed-request path.
- **Local-dev widening:** The reviewed signed-request path does not use a local-development identity fallback.
- **Unauthenticated public route:** The reviewed change does not register a new route. Manifest validation remains a release-lane check.
- **Guest-access widening:** The reviewed change does not modify guest-token issuance or guest-access policy.
- **AAuth downgrade:** The reviewed change does not alter AAuth admission or attribution.
- **Replay boundary:** `src/services/signed_request_nonce_store.ts` keeps used nonces in memory per process and refuses a live nonce reused by the same key. The 60-second timestamp check bounds requests that reach another process or a restarted one; those processes do not share the nonce record. The store refuses a new nonce when its per-key or global live-entry limit is full.

## Suggested negative tests

- `tests/security/ed25519_signed_request_replay.test.ts` contains REST cases for a reused nonce, stale timestamp, changed method, path, query and body, and malformed legacy headers. These tests were inspected, not run in this checkout.
- `tests/unit/signed_request_nonce_store.test.ts` covers the nonce record. Run both files in CI along with `npm run test:security:auth-matrix` and `npm run security:manifest:check`.

## Residual risks

- The nonce record is process-local and lost on restart. A second process or a restarted process relies on the timestamp window alone.
- No integrated or deployed security test was run for this review. `npm run security:lint`, `npm run security:manifest:check`, and `npm run test:security:auth-matrix` remain unverified in this checkout because dependencies are not installed.

## Sign-off

| Reviewer | Verdict | Date |
| --- | --- | --- |
| Cicada (manual, scoped review) | with-caveats | 2026-12-16 |

The caveats above must be resolved by the normal release security lane against the final release commit before release.
