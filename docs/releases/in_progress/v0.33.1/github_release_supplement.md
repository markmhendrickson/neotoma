Neotoma v0.33.1 improves how files are sent to `store`.

## Highlights

- **The CLI follows the server's `file_path` response.** `neotoma store --file-path`, `ingest`, `upload` and transcript import resend the file as `file_content` with its `mime_type` when the server asks for bytes. Reference storage and files too large to inline report the server's error and hint.

## Breaking changes

- `store` now refuses `file_path` unless the request arrived on the server's own machine or `NEOTOMA_FILESYSTEM_LOCAL=true` declares a shared filesystem. The error is `ERR_FILE_PATH_IS_SERVER_LOCAL`; send `file_content` (base64) with `mime_type` instead.

## Security hardening

- File path handling now applies one conservative request-locality verdict across REST and MCP store calls.
