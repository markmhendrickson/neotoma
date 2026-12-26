# Connect Claude Desktop to Neotoma

Claude Desktop loads local MCP servers from its user configuration. Neotoma setup writes the Desktop destination when `--tool claude-desktop` is selected, regardless of install scope.

Release reference: v0.26.0 (`b6ae615`, October 27th, 2026). The path was checked against source `4779784` and vendor documentation on October 24th, 2026; that source is included in this release. Installed-host compatibility and Windows behavior were not smoke tested.

**Path:** CLI setup for local stdio MCP by default.

## Before connecting

Local setup installs a CLI, initializes local profiles, and may write host MCP, instruction, and permission files; optional hooks or skills can capture later events. Read [what changes on your system](../../topics/install/system-changes.md) before running the command.

Follow the [human connection index](https://neotoma.io/install/) to install and initialize Neotoma. The `neotoma` executable must be on the same machine that runs a local stdio host. Use `neotoma status --json` to inspect Neotoma-side state. Remote connections require a reachable authenticated HTTPS `/mcp` endpoint; local stdio does not make a service remote. Keep credentials out of shared project files.

## Configure

```bash
neotoma setup --tool claude-desktop
```

The command writes Claude Desktop's user configuration. If you select a signed HTTP transport preset (`a`, `d`, or `e`), setup creates a local signing keypair when one is missing. Inspect Claude Desktop's actual MCP config and restart the app. A remote Claude connector is a separate host workflow requiring a reachable authenticated endpoint; it is not configured by this local stdio command.

## Verify and recover

Inspect `claude_desktop_config.json`, restart Desktop, and call `retrieve_entities` for a known entity. If the file was not written, inspect the CLI output and the target path. An empty retrieval is not evidence that a data profile is empty; test a known positive.

## Sources

- [MCP Desktop quickstart](https://modelcontextprotocol.io/quickstart/user)
