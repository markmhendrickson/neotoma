Neotoma 0.34.0

This release collects the changes made since 0.33.0. Most make Neotoma clearer about what it holds and stricter about what it refuses. The larger new piece, read-only sign-in limited to chosen record types, is in the code but switched off, so nothing changes for anyone until a later release turns it on.

## Highlights

- Read-only sign-in limited to chosen record types is in the code but switched off.
- Signed requests are checked more tightly, which changes the header format (see Breaking changes).
- The account-check reply now names the real database driver (see Breaking changes).
- A refused store leaves no half-created record, and a merge of two records now records its inverse.

New, switched off by default
- Read-only sign-in limited to chosen record types: the design, the stored grants, operator issue and revoke of a grant, and the first read paths (records, observations, search, schemas, identity). Disabled unless an operator turns it on, and not yet usable end to end.

Clearer about what Neotoma holds
- Agents and the Inspector now see whether the database is a local file, a remote database or in memory, instead of always seeing "local file". Local callers still see the file path; remote callers do not.
- Every Inspector page shows which server it is talking to. Private instances ask search engines not to index them, and signed-out visitors get guidance.
- The storage health check (/ready/storage) now fails when the store cannot write, not only when it cannot answer. The main /ready check still answers 200 after a write failure unless NEOTOMA_READY_REQUIRE_WRITE=1 is set.
- Guides and API descriptions state history and correction behaviour by the way a record was written, and drop promises the code does not keep.

Safer stores and fewer silent failures
- A refused store leaves no half-created record behind. Two new records in one batch that would collide are refused. A dry run through `POST /store` reports the collision. The MCP `store` plan does not report it yet: it lists both records as new, and the real store then refuses the second.
- When a store refuses some or all of its relationships, the answer now says so instead of reporting plain success.
- Storing the same file bytes again restores a stored file whose bytes went missing. The command line resends the bytes when the server refuses a file path.
- A merge of two records now records its inverse. There is no command, tool or route to apply it yet, so recovery is internal for now.
- People and contacts keep title-like parts of web addresses when matching identities.
- Schema patterns accept repeated groups that begin with a separator.
- Signed requests are checked more tightly, including timestamp, nonce, method and path with replay checks, and sign-in return addresses must match the documented callback paths.

Setup, publishing and docs
- Setup guides show starter prompts after connecting, with a test that keeps them in step.
- Publishing to npm now tries trusted publishing first and keeps the token as a fallback.
- The site reads its published version from one data file, and the release steps set that file and the versioned install commands in the install docs in the release commit; site builds use the npm latest version; instruction files point at files that exist; hosted instance configs are checked for a restart-policy drift.
- Documentation was reconciled on business-data scope and on the history and compliance pages.

## Breaking changes

- **Ed25519 signed requests use a new header and signed message.** Send `Authorization: Bearer <key> Signature <sig> Created <unix seconds> Nonce <nonce>` and sign `neotoma-signed-request-v1`, method, path with query, `Created`, `Nonce` and body (see `docs/subsystems/auth.md`). The previous header, which signed only the body, is refused with 401 `AUTH_SIGNATURE_MALFORMED` and a hint naming the new format. `signRequest`, `verifyRequest` and `createAuthHeader` in `src/crypto/auth.ts` take the request target (`{ method, path, body }`) instead of a body. Before this release the REST middleware read the whole header after `Bearer` as the key, so a signed Ed25519 request never reached signature verification.

- **The account-check storage block names the real database driver.** `GET /me`, `POST /get_authenticated_user`, the MCP `get_authenticated_user` tool and `neotoma auth whoami` now return `storage.storage_backend` as `sqlite` or `libsql` (was always `local`), add a `storage.db_url_configured` boolean (true when a remote database URL is set; the URL is never returned), and rename the absolute path field `storage.sqlite_db` to `storage.db_path` with no alias. `db_path` is omitted when the database is remote. Clients that matched `storage_backend: "local"` or read `sqlite_db` must switch to the new fields. ([#2071](https://github.com/markmhendrickson/neotoma/issues/2071))

- **Webhook secrets and peer shared secrets are now returned only in the response that creates them.** Later reads, exports and queries omit them, for existing records too, and downloads of stored sources that hold one are refused. Delivery signing is unchanged. If you did not keep a webhook secret, recreate the subscription to get a new one. If you did not keep a peer secret, set a new `shared_secret` on both instances. A secret you supply yourself must be at least 6 characters; a shorter one is refused with a validation error, so omit it to have one generated.

## Security hardening

- Signed requests (Ed25519, REST): the signature now covers method, path with query, a timestamp, a nonce and the body, and a reused nonce or a timestamp outside the window is refused. Guards against a captured signed request being replayed or reused for a different request. Covered by tests/security/ed25519_signed_request_replay.test.ts and tests/unit/signed_request_nonce_store.test.ts. Operator action: clients that send signed requests must move to the new header (see Breaking changes). The nonce record is held per process.
- Read-only sign-in limited to chosen record types: off unless NEOTOMA_SCOPED_READS_ENABLED=1, and grant issue is off unless NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED=1. The grant routes POST /mcp/oauth/scoped-grants and DELETE /mcp/oauth/scoped-grants/{grant_id} require a signed request from a declared operator key and are listed in the protected-routes manifest. Guards against a scoped sign-in reading types outside its grant or authenticating by any path other than its stored credential. Covered by tests/security/scoped_grant_*.test.ts, tests/security/scoped_read_*.test.ts, tests/services/scoped_read_authentication.test.ts and the protected-routes manifest check. Operator action: none; leave both settings unset.
- Sign-in return addresses (MCP OAuth authorize): a configured callback is accepted only at its exact path, and built-in hosts only at their known callback paths. Guards against an authorization code being sent to an unregistered path. Covered by tests/integration/mcp_oauth_trusted_callback.test.ts, tests/contract/mcp_oauth_authorize_responses.test.ts and src/services/__tests__/mcp_oauth.test.ts. Operator action: none.
- Storage disclosure (GET /me, POST /get_authenticated_user, MCP get_authenticated_user): non-local callers get the driver name but no database path, data directory or database URL. Guards against leaking local paths or a remote database address. Covered by tests/integration/storage_disclosure_surfaces.test.ts. Operator action: none.
- Private instance indexing (Inspector): private instances send a robots noindex meta tag and an X-Robots-Tag header. Guards against private instance pages being indexed. Covered by tests/integration/inspector_bundled_mount.test.ts, which is not in a CI lane. Operator action: none.
- npm publishing: the publish workflow tries trusted publishing first and uses the token only if that fails. Covered by tests/scripts/npm_publish_workflow.test.mjs. Operator action: none.

Security review: see security_review.md in this release folder.
