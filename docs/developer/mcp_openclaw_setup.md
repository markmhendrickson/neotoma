# OpenClaw MCP Setup Guide

This guide covers connecting OpenClaw to Neotoma through MCP. OpenClaw is a first-class harness target for `neotoma setup` and uses a native plugin for permissions rather than a command allowlist.

## Compatibility status

- Neotoma installation is client-agnostic (`npm install -g neotoma`, `neotoma init`)
- `neotoma setup --tool openclaw --yes` auto-installs the MCP server entry and the published skills under `.openclaw/skills/`
- Both stdio and HTTP MCP transports are supported; stdio is recommended for local installs
- Permissions are managed by the OpenClaw native plugin, not by a CLI-managed allowlist (Neotoma's `setup` step skips the allowlist patch for OpenClaw on purpose)

## Prerequisites

- Neotoma installed and initialized:

```bash
npm install -g neotoma
neotoma init
```

- Node.js available on PATH
- OpenClaw environment with MCP client support

## Option A: Auto-install via neotoma setup (recommended)

```bash
neotoma setup --tool openclaw --yes
```

This installs the Neotoma MCP server entry and the published skills into `.openclaw/skills/`. Permissions are not patched (OpenClaw uses its native plugin instead).

Alternatively, run the MCP config command directly:

```bash
neotoma mcp config --user-level --yes
```

## Option B: Manual — stdio (local install)

For the installed-package stdio example below, run `node -p "process.execPath"` and `npm root -g`, then replace the two example paths with the absolute Node.js executable and `<npm root -g>/neotoma/dist/index.js`. Confirm that file exists. This is the launch shape used by Neotoma's MCP config writer. A source checkout uses its absolute `scripts/run_neotoma_mcp_stdio_prod.sh` path instead.

If your OpenClaw environment cannot spawn `neotoma setup`, configure the MCP server entry manually. OpenClaw reads the same `mcpServers` JSON format as Cursor:

```json
{
  "mcpServers": {
    "neotoma": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/npm/root/neotoma/dist/index.js"],
      "env": { "NEOTOMA_ACTIONS_DISABLE_AUTOSTART": "1", "NEOTOMA_ENV": "production" }
    }
  }
}
```

If `neotoma` is not on `PATH` from OpenClaw's launch environment, use the absolute path (run `which neotoma` to find it) or the launcher script:

```json
{
  "mcpServers": {
    "neotoma": {
      "command": "/absolute/path/to/neotoma/scripts/run_neotoma_mcp_stdio_prod.sh"
    }
  }
}
```

Run `npm run build:server` once after cloning the repo if you use the launcher script.

## Option C: HTTP MCP (remote or containerized)

Use HTTP when OpenClaw cannot spawn local stdio processes or when Neotoma runs remotely.

1. Start Neotoma API/MCP in the target environment
2. Configure OpenClaw to connect to the Neotoma MCP HTTP endpoint
3. Provide required auth headers/tokens for your environment

For remote transport and auth details, see:

- [`mcp_cursor_setup.md`](mcp_cursor_setup.md)
- [`mcp_authentication_summary.md`](mcp_authentication_summary.md)

## CLI fallback

If OpenClaw in your environment does not expose MCP yet, run Neotoma via CLI:

```bash
neotoma entities list --type task
neotoma store --json='[{"entity_type":"task","title":"Follow up","status":"open"}]'
```

## Verification checklist

- OpenClaw can see Neotoma MCP tools (or CLI commands succeed)
- `retrieve_entities` returns data
- `store` creates a test record and can be read back

## After you connect: starter prompts

The connection works. Paste this prompt for a first useful exchange built from your own data:

```
Look at what you have stored for me in Neotoma: the entity types and how many of each, and a few recent entities. Then suggest four starter prompts that use real names from my data: one lookup, one relationship question, one thing to save, and one scoped summary. Do not invent names. Count my data as empty when it holds no domain entities: ignore conversation bookkeeping types such as conversation, conversation_message, agent_message and conversation_turn, and any other type that only records chat turns. If my data is empty, say so and give the four prompts with placeholders.
```

[Starter prompts after you connect](mcp_starter_prompts.md) lists the four prompt kinds to copy directly and what to do on an empty instance.

## Troubleshooting

- If tools do not appear, verify path and executable permissions for the stdio script
- If HTTP fails, verify base URL, auth token/header, and reachable port
- If startup fails after updates, rebuild server with `npm run build:server`
