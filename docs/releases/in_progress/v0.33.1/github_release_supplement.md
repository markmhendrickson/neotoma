Neotoma v0.33.1 improves how files are sent to `store`.

## Highlights

- **The CLI follows the server's `file_path` response.** `neotoma store --file-path`, `ingest`, `upload` and transcript import resend the file as `file_content` with its `mime_type` when the server asks for bytes. Reference storage and files too large to inline report the server's error and hint.

## Breaking changes

No breaking changes.

## Security hardening

No security-sensitive surfaces touched.
