Neotoma v0.33.1 improves how files are sent to `store`.

## Highlights

- **The CLI follows the server's `file_path` response.** `neotoma store --file-path`, `ingest`, `upload` and transcript import resend the file as `file_content` with its `mime_type` when the server asks for bytes. Reference storage and files too large to inline report the server's error and hint.
- **Ed25519 signed REST requests have bounded replay protection.** A signature now covers the method, path with query, a `Created` timestamp, a `Nonce` and the raw body. The same server process refuses reuse of a nonce by the same key inside the 60-second timestamp window (`AUTH_SIGNATURE_REPLAYED`); another process or a restarted one relies on the timestamp window alone. The server refuses a timestamp outside that window (`AUTH_SIGNATURE_STALE`) and a signature sent to another method or path (`AUTH_INVALID`). The check is always on. ([#2214](https://github.com/markmhendrickson/neotoma/issues/2214))

## Breaking changes

- **The CLI refuses the local transport for a remote target.** A data command that would run on the local transport (the offline-first default or `--offline`) now fails when `--base-url`, `NEOTOMA_BASE_URL`, or a stored `base_url` in `~/.config/neotoma/config.json` names a host other than this machine, instead of serving the command from the local SQLite database. The target is parsed the way Node parses request URLs, so `http:example.com`, backslash, mixed-case and whitespace-padded spellings are refused too; a value that is not a valid `http(s)` URL is refused and not echoed. Add `--api-only` (or `NEOTOMA_API_ONLY=1`) to send the command to the remote instance, or unset the remote URL to use local storage. See `docs/developer/cli_reference.md`.
- **A stored remote `base_url` now wins over the local port file.** When `~/.config/neotoma/config.json` holds a remote `base_url`, the CLI resolves to it rather than to a locally running API discovered through the port file. Combined with the refusal above, such a configuration needs `--api-only` on data commands.
- **Ed25519 signed requests use a new header and signed message.** Send `Authorization: Bearer <key> Signature <sig> Created <unix seconds> Nonce <nonce>` and sign `neotoma-signed-request-v1`, method, path with query, `Created`, `Nonce` and body (see `docs/subsystems/auth.md`). The previous header, which signed only the body, is refused with 401 `AUTH_SIGNATURE_MALFORMED` and a hint naming the new format. `signRequest`, `verifyRequest` and `createAuthHeader` in `src/crypto/auth.ts` take the request target (`{ method, path, body }`) instead of a body. Before this release the REST middleware read the whole header after `Bearer` as the key, so a signed Ed25519 request never reached signature verification.

## Security hardening

- Ed25519 request signatures bind the request method and path to a 60-second timestamp window. The same server process refuses a nonce reused by the same key inside that window. Used nonces are recorded in memory per process; another process or a restarted one relies on the timestamp window alone (see [known limitations](../../../known_limitations.md)). This bounds the replay described in [#2214](https://github.com/markmhendrickson/neotoma/issues/2214).
- The [v0.33.1 security review](security_review.md) records the signed-request review scope, checks, and residual risks.
