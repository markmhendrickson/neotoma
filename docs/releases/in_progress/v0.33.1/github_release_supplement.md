Neotoma v0.33.1 makes `file_path` handling follow where the request came from.

## Highlights

- **File paths follow the connection.** REST and MCP `store` over HTTP use the connection that carried the call when deciding whether `file_path` refers to the same machine.
- **The CLI follows the server's `file_path` response.** `neotoma store --file-path`, `ingest`, `upload` and transcript import resend the file as `file_content` with its `mime_type` when the server asks for bytes. Reference storage and files too large to inline report the server's error and hint.

## Breaking changes

- Only `true`, `1`, `yes`, or `on` in `NEOTOMA_FILESYSTEM_LOCAL` select local file handling; other non-blank values do not, and a blank value counts as unset.
- A refused `file_path` returns `ERR_FILE_PATH_IS_SERVER_LOCAL` with a structured hint. Send `file_content` with `mime_type` and `source_storage` "inline" instead.
- A request that does not arrive on this machine (a non-loopback connection, or one a proxy or tunnel marked as forwarded) no longer has its `file_path` read unless `NEOTOMA_FILESYSTEM_LOCAL=true`. The dev proxy now marks what it forwards. A request that does arrive over loopback is still refused when the instance is production or has a public `NEOTOMA_BASE_URL`. Set that option when the caller and server share a filesystem, or send file bytes with `file_content`.
- The same check now uses the shared production setting, so `NEOTOMA_ENV` values the server treats as production also stop `file_path` being read, not only `NODE_ENV=production`. Set `NEOTOMA_FILESYSTEM_LOCAL=true` to keep reading it.

## Security hardening

Reviewed in the release's security review before publishing.
