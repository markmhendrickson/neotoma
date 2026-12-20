# VS Code (GitHub Copilot Chat MCP) Setup Guide

This guide covers connecting VS Code's GitHub Copilot Chat to Neotoma through MCP. VS Code reads `.vscode/mcp.json` in the workspace (project-level) for MCP server configuration, which Neotoma's project-level scanner detects automatically.

## Compatibility status

- Neotoma installation is client-agnostic (`npm install -g neotoma`, `neotoma init`)
- VS Code supports MCP servers in `.vscode/mcp.json` via the Copilot Chat Agent Mode (VS Code 1.99+)
- Both stdio and HTTP MCP transports are supported
- `neotoma mcp config` auto-detects `.vscode/mcp.json` by directory scan

## Prerequisites

- Neotoma installed and initialized:

```bash
npm install -g neotoma
neotoma init
```

- VS Code with GitHub Copilot Chat extension installed and GitHub Copilot subscription active.
- VS Code 1.99 or later (MCP support in Copilot Chat is generally available from 1.99).

## Option A: Host configuration

Configure VS Code manually with the current host format. `neotoma setup --tool vscode` can write Cursor configuration instead of VS Code configuration. Check `.vscode/mcp.json` and the tool picker.

## Option B: Manual — stdio (local install)

For the installed-package stdio example below, run `node -p "process.execPath"` and `npm root -g`, then replace the two example paths with the absolute Node.js executable and `<npm root -g>/neotoma/dist/index.js`. Confirm that file exists. This is the launch shape used by Neotoma's MCP config writer. A source checkout uses its absolute `scripts/run_neotoma_mcp_stdio_prod.sh` path instead.

Create or edit `.vscode/mcp.json` in your workspace root:

```json
{
  "servers": {
    "neotoma": {
      "type": "stdio",
      "command": "/absolute/path/to/node",
      "args": ["/absolute/npm/root/neotoma/dist/index.js"],
      "env": { "NEOTOMA_ACTIONS_DISABLE_AUTOSTART": "1", "NEOTOMA_ENV": "production" }
    }
  }
}
```

Use the absolute Node.js executable and the installed package entrypoint found with the read-only commands above.

VS Code picks up `.vscode/mcp.json` changes on file save without requiring a restart.

## Option C: Remote HTTP MCP

1. Start Neotoma with an HTTPS tunnel:

```bash
neotoma api start --env prod --tunnel
```

2. Add the HTTP entry to `.vscode/mcp.json`:

```json
{
  "servers": {
    "neotoma": {
      "type": "sse",
      "url": "https://<tunnel-host>/mcp"
    }
  }
}
```

For OAuth, run `neotoma auth login` and add the bearer token:

```json
{
  "servers": {
    "neotoma": {
      "type": "sse",
      "url": "https://<tunnel-host>/mcp",
      "headers": {
        "Authorization": "Bearer ${input:neotomaToken}"
      }
    }
  }
}
```

Using `${input:neotomaToken}` prompts VS Code to ask for the token on first use and store it in the VS Code secrets store.

## Accessing MCP tools in Copilot Chat

MCP tools registered in `.vscode/mcp.json` appear in Copilot Chat when using **Agent Mode** (`@workspace` → click the tools icon or type `#` to insert a tool). Neotoma tools such as `store`, `retrieve_entities`, and `retrieve_entity_by_identifier` will be listed.

## Verification checklist

- Open Copilot Chat in Agent Mode (the sparkle icon or `Ctrl+Shift+I`)
- Click the tools icon and confirm Neotoma tools appear
- Run a test: ask Copilot to call `retrieve_entities` — it should return data
- Ask Copilot to `store` a test entity and confirm it is visible from another MCP client

## After you connect: starter prompts

The connection works. Paste this prompt for a first useful exchange built from your own data:

```
Look at what you have stored for me in Neotoma: the entity types and how many of each, and a few recent entities. Then suggest four starter prompts that use real names from my data: one lookup, one relationship question, one thing to save, and one scoped summary. Do not invent names. Count my data as empty when it holds no domain entities: ignore conversation bookkeeping types such as conversation, conversation_message, agent_message and conversation_turn, and any other type that only records chat turns. If my data is empty, say so and give the four prompts with placeholders.
```

[Starter prompts after you connect](mcp_starter_prompts.md) lists the four prompt kinds to copy directly and what to do on an empty instance.

## Troubleshooting

- If tools do not appear, ensure Copilot Chat is in **Agent Mode**, not the default chat mode
- If the command is not found, confirm the absolute Node.js path and package entrypoint from the host environment
- If `.vscode/mcp.json` is not detected, verify the file is in the workspace root (same directory as `.vscode/`)
- MCP support requires GitHub Copilot Chat and a Copilot subscription; it is not available with Copilot Free

## Config file location

`.vscode/mcp.json` lives at the workspace root alongside `.vscode/settings.json`. It is safe to commit to version control — it does not contain secrets when using `${input:…}` for tokens. Add it to `.gitignore` if you prefer not to share MCP config with collaborators.

## Note on VS Code server format

VS Code's `.vscode/mcp.json` uses `servers` (not `mcpServers`) as the top-level key, and transport is declared via `"type": "stdio"` or `"type": "sse"` (not via a bare `command` or `url`). This differs from Cursor's format.
