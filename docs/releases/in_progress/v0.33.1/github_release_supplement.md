Neotoma v0.33.1 makes `file_path` handling follow where the HTTP server listens.

## Highlights

- **File paths follow the listener address.** REST and MCP `store` use the HTTP listener address when deciding whether `file_path` refers to the same machine.
- **CLI store follows the server's `file_path` response.** With a local base URL, `neotoma store --file-path` retries with `file_content` and `mime_type` when the server asks for bytes. Reference storage reports the error and hint.

## Breaking changes

- Only `true`, `1`, `yes`, or `on` in `NEOTOMA_FILESYSTEM_LOCAL` select local file handling; other non-blank values do not, and a blank value counts as unset.
- A refused `file_path` returns `ERR_FILE_PATH_IS_SERVER_LOCAL` with a structured hint. Send `file_content` with `mime_type` and `source_storage` "inline" instead.
- An instance listening beyond this machine no longer reads `file_path` unless `NEOTOMA_FILESYSTEM_LOCAL=true`. Set that option when the caller and server share a filesystem, or send file bytes with `file_content` or `/sources/upload`.
- The same check now uses the shared production setting, so `NEOTOMA_ENV` values the server treats as production also stop `file_path` being read, not only `NODE_ENV=production`. Set `NEOTOMA_FILESYSTEM_LOCAL=true` to keep reading it.
