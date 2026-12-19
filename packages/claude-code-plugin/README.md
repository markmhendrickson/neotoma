# Neotoma lifecycle hooks

This directory is the **Claude Code** marketplace plugin (`plugin.json` + Python hooks). The **same package** also contains a **Cursor** hook map (`.cursor/hooks.json` → `packages/cursor-hooks`) so one checkout can wire both editors; lifecycle names and implementations differ per harness, but the intent matches: baseline capture, retrieval injection where the API supports it, and a stop-turn safety net. **MCP and CLI** stay the portable Neotoma surface for any agent.

It pairs with the Neotoma MCP server for agent-driven structured storage — hooks are the "reliability floor" (lifecycle-visible capture and markers), while MCP is the "quality ceiling" (rich, schema-typed extraction the agent performs deliberately).

## Harness compatibility

| Surface | What this repo wires | Notes |
| --- | --- | --- |
| **MCP / CLI** | Works in any agent or editor | Harness-agnostic; same store/retrieve contract everywhere. |
| **Claude Code** | `plugin.json` → `hooks/*.py` | Includes `PreCompact` for compaction markers. |
| **Cursor** | `.cursor/hooks.json` → `cursor-hooks` dist | Uses Cursor hook names (`sessionStart`, `beforeSubmitPrompt`, …); includes `postToolUseFailure`. Compaction hooks follow whatever Cursor exposes. |

## What it does (Claude Code hooks)

| Hook | Purpose |
| --- | --- |
| `SessionStart` | Records the Claude Code session as a `conversation` entity. |
| `UserPromptSubmit` | Injects retrieval context (recent timeline + `@identifier` matches) via `additionalContext`, and captures the user message as `agent_message`. |
| `PostToolUse` | Logs a `tool_invocation` observation for every tool call — passive observability. |
| `PreCompact` | Snapshots a `context_event` marker before Claude Code summarizes the context window. |
| `Stop` | Persists the assistant's final reply as an `agent_message` safety net. |

The plugin deliberately does not do LLM-based entity extraction from chat or tool output. That stays in the agent's hands via MCP, preserving Neotoma's "no inference" guarantee.

## Install

### From the Neotoma marketplace (recommended)

```bash
# In Claude Code
/plugin marketplace add markmhendrickson/neotoma
/plugin install neotoma
```

### Local development

The `claude plugin install` CLI only resolves **marketplace** plugins (`name@marketplace`), not `.` or `./packages/...` paths. This package ships `.claude-plugin/marketplace.json` (`neotoma-marketplace`); register the directory, then install:

```bash
git clone https://github.com/markmhendrickson/neotoma
cd neotoma
claude plugin marketplace add "$(pwd)/packages/claude-code-plugin"
claude plugin install neotoma@neotoma-marketplace
```

## Prerequisites

1. A running Neotoma server. Start one with `neotoma api start --background`. See [install.md](https://github.com/markmhendrickson/neotoma/blob/main/install.md).
2. The `neotoma-client` Python package: `pip install neotoma-client`.

## Configuration

Environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `NEOTOMA_BASE_URL` | see below | Neotoma API root. |
| `NEOTOMA_TOKEN` | `dev-local` | Auth token for the Neotoma API. |
| `NEOTOMA_LOG_LEVEL` | `warn` | `debug`, `info`, `warn`, `error`, `silent`. |

The hooks pick a server in the same order as the Neotoma CLI. `NEOTOMA_BASE_URL` comes first. Next is the server of a running `neotoma` session (`NEOTOMA_SESSION_API_PORT`, else `NEOTOMA_SESSION_DEV_PORT` or `NEOTOMA_SESSION_PROD_PORT` chosen by `NEOTOMA_SESSION_ENV`). With `NEOTOMA_MCP_USE_LOCAL_PORT_FILE=1`, the port in the project's `.dev-serve/local_http_port_<dev|prod>` file comes next. Then `base_url` from the CLI config (`~/.config/neotoma/config.json`, written by `neotoma init`). Without any of those, they look for a local API on port 3080 (dev) or 3180 (prod), trying `NEOTOMA_SESSION_ENV` or the config's `preferred_env` first, then any port in the config's `extra_api_ports` / `known_api_ports` or `NEOTOMA_API_PORTS`. A found port counts only when it answers the Neotoma health check (`GET /health` returning `{"ok": true}`); any other service listening there is ignored. A scheme written in capitals (`HTTPS://`) is accepted. The token is never read from the CLI config. If no server is found, the hooks record nothing and say so once per session in one line.

All hooks are best-effort: a failure in the plugin never blocks your turn. Errors are logged to stderr and the agent continues.

A failed write is not silent. Hooks stay fail-open and never retry, but a failed write shows one warning per session (also returned as the hook `systemMessage`) that names the failure class and HTTP status only, never the payload, address or token. The plugin also says once per session when `NEOTOMA_BASE_URL` or `NEOTOMA_TOKEN` is not set, or when the bundled client cannot be imported (for example a Python without `httpx`). It keeps the time of the last successful write and a count of consecutive failures in `write-health.json` in the hook state directory (`NEOTOMA_HOOK_STATE_DIR`, default `~/.neotoma/hook-state`), and session start warns when recent writes have been failing. These notices follow `NEOTOMA_LOG_LEVEL`: at `silent` or `error` nothing is printed and no hook message is returned.

## Relationship to the MCP server

You can run both at once — they are designed to coexist:

- **MCP** handles structured, agent-driven writes: the agent calls `store_structured` with typed entities and schema-inferred fields.
- **Hooks** handle the lifecycle events MCP cannot see: session start, prompt arrival, compaction, stop. They also guarantee a baseline capture if the agent forgets to call MCP.

Idempotency keys are shared across both layers so nothing is double-counted.

## License

MIT
