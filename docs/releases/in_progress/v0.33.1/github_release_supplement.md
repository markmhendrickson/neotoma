Neotoma v0.33.1 improves how files are sent to `store`.

## Highlights

- **The CLI follows the server's `file_path` response.** `neotoma store --file-path`, `ingest`, `upload` and transcript import resend the file as `file_content` with its `mime_type` when the server asks for bytes. Reference storage and files too large to inline report the server's error and hint.
- **Ed25519 signed REST requests have bounded replay protection.** A signature now covers the method, path with query, a `Created` timestamp, a `Nonce` and the raw body. The same server process refuses reuse of a nonce by the same key inside the 60-second timestamp window (`AUTH_SIGNATURE_REPLAYED`); another process or a restarted one relies on the timestamp window alone. The server refuses a timestamp outside that window (`AUTH_SIGNATURE_STALE`) and a signature sent to another method or path (`AUTH_INVALID`). The check is always on. ([#2214](https://github.com/markmhendrickson/neotoma/issues/2214))

## Breaking changes

- **Local sign-in uses explicit confirmation.** Initiate returns a server-assigned `connectionId`; a supplied `connection_id` is ignored with a response note. Every callback, including on loopback requests, must match the callback allow-list. A signed-in owner submits the confirmation form to approve or decline. Pending confirmations are process-local; start again from the client after a restart. With key authentication disabled and no owner session, sign-in stops with guidance.
- **AAuth writes use explicit signed components.** Cover `@method`, `@path` and `signature-key`, plus `content-digest` when a body is present. First-party signers also supply and cover a digest for an empty body. Signed writes that cannot be verified return 401; missing coverage names the required components and provides a hint. Deploy the updated first-party signers before the server. Query and authority coverage are optional. See the [AAuth contract](../../../subsystems/aauth.md).

- `store` now refuses `file_path` unless the request arrived on the server's own machine or `NEOTOMA_FILESYSTEM_LOCAL=true` declares a shared filesystem. The error is `ERR_FILE_PATH_IS_SERVER_LOCAL`; send `file_content` (base64) with `mime_type` instead.

- **Ed25519 signed requests use a new header and signed message.** Send `Authorization: Bearer <key> Signature <sig> Created <unix seconds> Nonce <nonce>` and sign `neotoma-signed-request-v1`, method, path with query, `Created`, `Nonce` and body (see `docs/subsystems/auth.md`). The previous header, which signed only the body, is refused with 401 `AUTH_SIGNATURE_MALFORMED` and a hint naming the new format. `signRequest`, `verifyRequest` and `createAuthHeader` in `src/crypto/auth.ts` take the request target (`{ method, path, body }`) instead of a body. Before this release the REST middleware read the whole header after `Bearer` as the key, so a signed Ed25519 request never reached signature verification.

- **The account-check storage block names the real database driver.** `GET /me`, `POST /get_authenticated_user`, the MCP `get_authenticated_user` tool and `neotoma auth whoami` now return `storage.storage_backend` as `sqlite` or `libsql` (was always `local`), add a `storage.db_url_configured` boolean (true when a remote database URL is set; the URL is never returned), and rename the absolute path field `storage.sqlite_db` to `storage.db_path` with no alias. `db_path` is omitted when the database is remote. Clients that matched `storage_backend: "local"` or read `sqlite_db` must switch to the new fields. ([#2071](https://github.com/markmhendrickson/neotoma/issues/2071))

## Security hardening

- File path handling now applies one conservative request-locality verdict across REST and MCP store calls.
- Ed25519 request signatures bind the request method and path to a 60-second timestamp window. The same server process refuses a nonce reused by the same key inside that window. Used nonces are recorded in memory per process; another process or a restarted one relies on the timestamp window alone (see [known limitations](../../../known_limitations.md)). This bounds the replay described in [#2214](https://github.com/markmhendrickson/neotoma/issues/2214).
- The [v0.33.1 security review](security_review.md) records the signed-request review scope, checks, and residual risks.
