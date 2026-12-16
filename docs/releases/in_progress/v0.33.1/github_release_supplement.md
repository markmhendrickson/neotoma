Neotoma v0.33.1 improves how files are sent to `store`.

## Highlights

- **The CLI follows the server's `file_path` response.** `neotoma store --file-path`, `ingest`, `upload` and transcript import resend the file as `file_content` with its `mime_type` when the server asks for bytes. Reference storage and files too large to inline report the server's error and hint.
- **Ed25519 signed REST requests cannot be replayed.** A signature now covers the method, path with query, a `Created` timestamp, a single-use `Nonce` and the raw body. The server refuses a timestamp more than 60 seconds from its clock (`AUTH_SIGNATURE_STALE`), a nonce the key already used (`AUTH_SIGNATURE_REPLAYED`) and a signature sent to another method or path (`AUTH_INVALID`). The check is always on. ([#2214](https://github.com/markmhendrickson/neotoma/issues/2214))

## Breaking changes

- **Ed25519 signed requests use a new header and signed message.** Send `Authorization: Bearer <key> Signature <sig> Created <unix seconds> Nonce <nonce>` and sign `neotoma-signed-request-v1`, method, path with query, `Created`, `Nonce` and body (see `docs/subsystems/auth.md`). The previous header, which signed only the body, is refused with 401 `AUTH_SIGNATURE_MALFORMED` and a hint naming the new format. `signRequest`, `verifyRequest` and `createAuthHeader` in `src/crypto/auth.ts` take the request target (`{ method, path, body }`) instead of a body. Before this release the REST middleware read the whole header after `Bearer` as the key, so a signed Ed25519 request never reached signature verification.

## Security hardening

- Ed25519 request signatures are bound to a 60-second timestamp window, a single-use nonce per key, and the request method and path, closing the unbounded replay described in [#2214](https://github.com/markmhendrickson/neotoma/issues/2214). Used nonces are recorded in memory per process; a replay to another process or within 60 seconds of a restart is bounded only by the timestamp window (`docs/known_limitations.md`).
