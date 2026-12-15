Neotoma v0.33.1 makes `file_path` handling consistent across store intake paths.

## Behavior changes

- `POST /store` and MCP `store` apply the same file locality determination across file intake paths, including the MCP overflow intake.

## Breaking changes

- An MCP overflow intake carrying `file_path` on a remote instance returns `ERR_FILE_PATH_IS_SERVER_LOCAL`. The structured hint says: "Send the file as file_content (base64) with mime_type, using the MCP store tool or POST /store." Send `file_content` and `mime_type` for this request shape. See `tests/contract/legacy_payloads/CHANGES.md`.
