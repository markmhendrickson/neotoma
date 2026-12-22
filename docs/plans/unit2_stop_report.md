# Unit 2 stop report — scoped read grant issue and revoke

## Code paths checked

- `src/middleware/aauth_verify.ts`: `aauthVerify` sets a request attribution decision after signature verification. Its tier resolution selects `operator_attested` from the operator-managed allowlist and `hardware` from verified attestation. `getAttributionDecisionFromRequest` exposes that decision to REST handlers.
- `src/actions.ts`: the AAuth middleware is mounted before the OAuth routes. The existing connection list and connection-id delete routes use `assertNoScopedCredentialInRequest` and `validateOwnerSessionToken`; the delete route does not yet have a grant-id counterpart.
- `src/services/mcp_oauth.ts`: `revokeConnection` delegates to `revokeLocalConnection` on the local backend. `isScopedConnectionIdentifier` and `getScopedGrantStatus` already exist. The unit needs explicit write-effect verification in this lifecycle.
- `src/services/scoped_read_connection.ts`: `serializeScope` validates a nonempty registered type allowlist and expiry; digest helpers and scoped-row validation exist. `parseUsableScopedRow` currently validates against the 30-day default, so a configurable issuance duration above 30 days would also require aligning the read-side validator.
- `src/services/mcp_auth.ts`: `validateOwnerSessionToken` refuses scoped credentials; `resolveScopedReadPrincipal` authenticates by token digest and reads the stored scope on each request.
- `openapi.yaml` and `src/shared/contract_mappings.ts`: only the existing connection-id delete route is declared and mapped. The design calls for a new grant-id delete route and a disabled-by-default issue operation.

## Blocking environment condition

The checkout has no `node_modules` and no `openapi-typescript`, `prettier`, or `vitest` binary. `npm ci --ignore-scripts --offline` failed because the lockfile dependency `zwitch-2.0.4.tgz` is not cached. A normal `npm ci --ignore-scripts --no-audit --no-fund` failed without installing the tools; a direct registry check could not resolve `registry.npmjs.org`. `npm run openapi:generate` and `npm run format:check` both failed with missing executables. `python -m pytest --version` failed because `pytest` is not installed. No tests passed in this run.

No issue or revoke code is committed here: the OpenAPI-derived types and required security and contract checks could not be completed. Resume this unit in a runner with the lockfile dependencies available, then implement the routes, service writes with read-back, signer checks, and effect tests together.
