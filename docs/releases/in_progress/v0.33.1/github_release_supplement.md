Neotoma v0.33.1 makes `file_path` handling follow where the HTTP server listens.

## Highlights

- **File paths follow the listener address.** REST and MCP `store` use the HTTP listener address when deciding whether `file_path` refers to the same machine.

## Breaking changes

- An instance listening beyond this machine no longer reads `file_path` unless `NEOTOMA_FILESYSTEM_LOCAL=true`. Set that option when the caller and server share a filesystem, or send file bytes with `file_content` or `/sources/upload`.
- The same check now uses the shared production setting, so `NEOTOMA_ENV` values the server treats as production also stop `file_path` being read, not only `NODE_ENV=production`. Set `NEOTOMA_FILESYSTEM_LOCAL=true` to keep reading it.
