# MCP overview

How agents connect to Neotoma through MCP and where to find setup and protocol details.

Applies to v0.25.0 and main.

## Scope
This document covers a curated overview of Neotoma MCP usage and links to canonical MCP references. It does not replace the full MCP specification or OAuth implementation details.

## Purpose
Provide a single entry point for MCP documentation with links to setup guides, the MCP spec, and authentication references.

## Invariants
1. MCP actions MUST follow the MCP specification.
2. MCP mutations MUST respect Neotoma's record boundary and explicit user control.
3. MCP examples MUST be deterministic and free of credentials.

## Definitions
- **MCP**: Model Context Protocol used by AI tools to access Neotoma.
- **Action catalog**: The list of supported MCP actions and schemas.
- **Setup guide**: Tool specific instructions for MCP integration.

## When to use CLI vs MCP

- **Local (same machine as repo):** Prefer the **Neotoma CLI** for all Neotoma operations. Invoke commands directly (e.g. `neotoma entities list`). The CLI is more reliable locally (no MCP server spawn/sync issues). Use MCP only if the user explicitly configures it.
- **Remote (tunnel, ChatGPT, cloud):** Use **MCP** over HTTP with your instance's configured HTTPS URL.

For local development and agents running in the repo, the CLI is the recommended interface; MCP is recommended for remote clients.

## Transport choice: stdio (local) vs HTTP (remote)

- **Stdio:** Use for local clients (Cursor, Claude Code, Codex on the same machine as the Neotoma repo). Client spawns the server; better recovery after sleep.
- **HTTP:** Use for remote access (tunnel, ChatGPT, or another HTTPS deployment).

See setup guides for config examples and comparison table.

## Setup guides by harness

The table below lists every supported harness with its setup guide and whether `neotoma setup --tool <name>` auto-installs the MCP server entry. `neotoma setup --help` lists five hosts: `claude-code`, `claude-desktop`, `cursor`, `codex`, `openclaw`. The argument parser (`toolFromString` in [`src/cli/permissions.ts`](../../src/cli/permissions.ts)) also accepts `windsurf`, `continue`, and `vscode`, but the MCP step of `neotoma setup` only targets the Cursor, Claude Code, and Codex configs (`mcpHarness` in `src/cli/index.ts`), so configure those three hosts by hand with the guides below. Other harnesses use their native MCP-add command or a manual config file. Whether `setup` should install those three hosts is tracked in [#2681](https://github.com/markmhendrickson/neotoma/issues/2681).

| Harness | Guide | Auto-install | Transport | Notes |
|---------|-------|--------------|-----------|-------|
| Cursor | [`mcp_cursor_setup.md`](mcp_cursor_setup.md) | `neotoma setup --tool cursor` | stdio (local) or HTTP | Source of truth for `.cursor/mcp.json`; sync to other clients via `npm run sync:mcp` |
| Claude Code | [`mcp_claude_code_setup.md`](mcp_claude_code_setup.md) | `neotoma setup --tool claude-code` | stdio (local) or HTTP | OAuth supported; writes user + project scopes |
| Codex CLI | [`mcp_codex_remote_setup.md`](mcp_codex_remote_setup.md) | `neotoma setup --tool codex` for local stdio; remote HTTP uses `codex mcp add` | stdio or HTTP | The guide gives Codex-specific remote OAuth steps; repo config sync covers local stdio only |
| Claude Desktop | [`mcp_claude_code_setup.md`](mcp_claude_code_setup.md) | `neotoma setup --tool claude-desktop --install-scope user` updates an existing Desktop config | stdio | The default project scope writes a project MCP config instead; no allowlist patch |
| Windsurf | [`mcp_windsurf_setup.md`](mcp_windsurf_setup.md) | manual (see guide) | stdio (local) or HTTP | Edit `~/.codeium/windsurf/mcp_config.json` by hand |
| Continue | [`mcp_continue_setup.md`](mcp_continue_setup.md) | manual (see guide) | stdio (local) or HTTP | Edit Continue's `config.json` by hand |
| VS Code | [`mcp_vscode_setup.md`](mcp_vscode_setup.md) | manual (see guide) | stdio (local) or HTTP | Copilot Chat MCP integration; edit `.vscode/mcp.json` by hand |
| OpenClaw | [`mcp_openclaw_setup.md`](mcp_openclaw_setup.md) | `neotoma setup --tool openclaw` | stdio (local) or HTTP | Native plugin manages permissions; allowlist patch is skipped; installs skills under `.openclaw/skills/` |
| IronClaw | [`docs/developer/mcp_ironclaw_setup.md`](mcp_ironclaw_setup.md) | use `ironclaw mcp add` | HTTP recommended | No `neotoma setup --tool ironclaw`; configured via IronClaw's own MCP commands |
| Letta | [`mcp_letta_setup.md`](mcp_letta_setup.md) | manual | streamable HTTP, SSE, or stdio | TypeScript SDK or HTTP endpoint; no `neotoma setup` integration |
| ChatGPT Apps connector | [`chatgpt_apps_setup.md`](chatgpt_apps_setup.md) | manual | HTTP (MCP endpoint) | Public HTTPS required; ChatGPT Developer Mode |
| ChatGPT Custom GPT Actions | [`chatgpt_actions_setup.md`](chatgpt_actions_setup.md) | manual | HTTP (OpenAPI, not MCP) | Uses `openapi.yaml` as the action schema; distinct from MCP |
| Mobile (iOS/Android) | [`mcp/mobile_setup.md`](mcp/mobile_setup.md) | manual | HTTP | Tunnel-backed; no native auto-install |

## Other canonical references
- **MCP specification**: [`docs/specs/MCP_SPEC.md`](../specs/MCP_SPEC.md)
- **MCP server instructions** (loaded at runtime): [`docs/developer/mcp/`](mcp/) — `instructions.md`, `unauthenticated.md`, `tool_descriptions.yaml`
- **Agent CLI config** (unified MCP for Cursor, Claude Code, Codex): [`agent_cli_configuration.md`](agent_cli_configuration.md)
- **OAuth implementation**: [`mcp_oauth_implementation.md`](mcp_oauth_implementation.md)
- **Authentication summary**: [`mcp_authentication_summary.md`](mcp_authentication_summary.md)

## What MCP provides
MCP exposes structured actions for:
1. Storing structured data and files.
2. Retrieving entities, observations, relationships, and timeline events.
3. Correcting and reinterpreting observations.
4. Schema recommendations and updates.

## Diagrams
```mermaid
flowchart TD
    aiTool[AITool] -->|"MCP action"| mcpServer[McpServer]
    mcpServer -->|"Validate and store"| record[NeotomaRecord]
    record -->|"Response"| mcpServer
    mcpServer -->|"MCP response"| aiTool
```

## Examples

**Storing:** Use the **structured** path (store with `entities`) for conversation- or tool-sourced data; use the **unstructured** path (store with `file_content`/`file_path`) for file- or resource-sourced data. See MCP_SPEC section 2.6 for the full rule.

The JSON blocks below are arguments to the named MCP tool; the tool name is not an `action` field in the payload.

### Store a structured entity
```json
{
  "idempotency_key": "task-quarterly-report-001",
  "entities": [
    {
      "entity_type": "task",
      "title": "Review quarterly report",
      "status": "open"
    }
  ]
}
```

### Store chat turn with batched relationships (preferred)
```json
{
  "idempotency_key": "conversation-chat-12-1731680000000",
  "entities": [
    { "entity_type": "conversation", "title": "Inbox check" },
    {
      "entity_type": "agent_message",
      "role": "user",
      "content": "show me the emails in my inbox",
      "turn_key": "chat:12"
    },
    { "entity_type": "task", "title": "Follow up on invoice", "status": "open" }
  ],
  "relationships": [
    { "relationship_type": "PART_OF", "source_index": 1, "target_index": 0 },
    { "relationship_type": "REFERS_TO", "source_index": 1, "target_index": 2 }
  ]
}
```

Use one `store` call with a batched `relationships` array when the linked entities are in the same request. Reserve `create_relationship` for fallback cases or links that target entities outside the request (for example, `EMBEDS` to a file interpretation entity).

### Store a file from a co-located MCP server (unstructured)

Call `store` with `file_path` only when the path exists on the **Neotoma server's** filesystem. A local stdio server on the same machine can read this path. A remote HTTP server cannot read a file on the client machine; it rejects that request with `ERR_FILE_PATH_IS_SERVER_LOCAL`.

```json
{
  "idempotency_key": "file-example-local-001",
  "file_path": "/srv/neotoma/example.txt",
  "mime_type": "text/plain",
  "original_filename": "example.txt"
}
```

### Store a file over remote HTTP MCP

Call `store` with base64-encoded bytes in `file_content` and the matching `mime_type`. This payload works when the MCP client and Neotoma are on different machines; the example bytes decode to `Hello, Neotoma!` followed by a newline. For larger files, the REST multipart upload route `POST /sources/upload` retains a source but does not create an asset entity or let `store` consume its `source_id`. It is not an MCP tool. Read `max_upload_bytes` from `GET /server-info` before uploading.

```json
{
  "idempotency_key": "file-example-remote-001",
  "file_content": "SGVsbG8sIE5lb3RvbWEhCg==",
  "mime_type": "text/plain",
  "original_filename": "example.txt"
}
```

### Retrieve entities
```json
{
  "entity_type": "task",
  "limit": 5,
  "offset": 0
}
```

## Testing requirements
1. Verify MCP actions conform to `docs/specs/MCP_SPEC.md`.
2. Validate OAuth setup using the relevant setup guide.

## Agent MCP behavior tests
Use the agent MCP behavior suite to validate that MCP instructions trigger the expected tool calls and stored entities.

**Fixture matrix:** `tests/fixtures/agent_mcp_cases.json`  
**Test entrypoint:** `tests/agent/mcp_instruction_behavior.test.ts`  
**Command:** `npm run test:agent-mcp`

**Required environment for headless runners:**
- `AGENT_TEST_ENABLED=true` to enable the suite
- `AGENT_TEST_RUNNER=claude_code` (default) or `cursor_cli`
- `AGENT_CLI_COMMAND` pointing to a wrapper command that reads:
  - `AGENT_PROMPT_PATH` (prompt file)
  - `AGENT_ATTACHMENTS_PATH` (JSON attachments list)
  - `AGENT_TRACE_PATH` (write NDJSON tool-call trace)

**Trace format:**
Each NDJSON line must be JSON with at least:
```json
{"tool":"store","arguments":{...},"result":{...}}
```

## Agent Instructions
### When to Load This Document
Load this document when providing MCP entry points or curating MCP documentation navigation.

### Required Co-Loaded Documents
- `docs/NEOTOMA_MANIFEST.md`
- `docs/specs/MCP_SPEC.md`
- `docs/conventions/documentation_standards.md`

### Constraints Agents Must Enforce
1. Links MUST point to canonical MCP docs.
2. Examples MUST be deterministic and credential free.
3. Terminology MUST match the MCP spec.

### Forbidden Patterns
- Duplicating the MCP spec content in this overview
- Using real tokens or credentials in examples
- Omitting required sections

### Validation Checklist
- [ ] Purpose, Scope, Invariants, Definitions present
- [ ] Links to MCP spec and setup guides included
- [ ] Examples are deterministic and credential free
- [ ] Agent Instructions included
