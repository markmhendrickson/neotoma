Neotoma v0.33.1 makes `file_path` handling follow where the HTTP server listens.

## Highlights

- **File paths follow the listener address.** REST and MCP `store` use the HTTP listener address when deciding whether `file_path` refers to the same machine.
- **The CLI follows the server's `file_path` response.** `neotoma store --file-path`, `ingest`, `upload` and transcript import resend the file as `file_content` with its `mime_type` when the server asks for bytes. Reference storage and files too large to inline report the server's error and hint.

## Breaking changes

- Only `true`, `1`, `yes`, or `on` in `NEOTOMA_FILESYSTEM_LOCAL` select local file handling; other non-blank values do not, and a blank value counts as unset.
- A refused `file_path` returns `ERR_FILE_PATH_IS_SERVER_LOCAL` with a structured hint. Send `file_content` with `mime_type` and `source_storage` "inline" instead.
- An instance listening beyond this machine, including through the WebSocket bridge or dev proxy, no longer reads `file_path` unless `NEOTOMA_FILESYSTEM_LOCAL=true`. Set that option when the caller and server share a filesystem, or send file bytes with `file_content` or `/sources/upload`.
- The same check now uses the shared production setting, so `NEOTOMA_ENV` values the server treats as production also stop `file_path` being read, not only `NODE_ENV=production`. Set `NEOTOMA_FILESYSTEM_LOCAL=true` to keep reading it.
- Starting the server on a non-loopback address now requires `NEOTOMA_HTTP_HOST` to declare it.

## Security hardening

Reviewed in the release's security review before publishing.
