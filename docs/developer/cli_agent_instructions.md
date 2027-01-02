---
description: "Prefer Neotoma MCP when installed and running; use CLI as backup when MCP is not available. Pointers to canonical MCP instructions; CLI cheat sheet only."
globs: ["**/*"]
alwaysApply: true
---

# Neotoma transport: MCP when available, CLI as backup

## Purpose

Use **Neotoma MCP** for Neotoma operations when it is installed and running in this environment. Use the **Neotoma CLI** as backup when MCP is not available (not installed, not running, or not in context). Behavioral rules (turn order, store recipes, retrieval, provenance, display, QA, onboarding, errors) live in **one** place: the fenced block in `docs/developer/mcp/instructions.md`, shipped with the package and sent to MCP clients.

**This file is the harness layer only** (transport, env, CLI examples). It is written to applied paths by `neotoma cli config --yes` (deprecated alias: `neotoma cli-instructions check`). It must **not** duplicate the full MCP instruction block, so agents that load both MCP instructions and this rule do not see two copies of the same contract.

When a Neotoma CLI session starts (dev or prod), applied rule files (e.g. `.cursor/rules/neotoma_cli.mdc`) are updated with an **Active environment** section (current env and `--env` flag). That happens on session start.

## Canonical behavioral instructions (read these for semantics)

| Situation                           | Action                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP tools visible in the session    | Follow MCP `instructions` / tool surface only for Neotoma behavior.                                                                                                                                                                                                                                                        |
| MCP not available                   | Run `neotoma instructions print` (same body as the MCP fenced block), or open `docs/developer/mcp/instructions.md` in the Neotoma package / checkout.                                                                                                                                                                      |
| Install / MCP / configuration tasks | Read `install.md` (repo root) **first**. It is the canonical CLI-driven setup sequence covering `neotoma auth keygen`, `neotoma mcp config`, LaunchAgent install, transport presets, and data-directory configuration. Do not substitute shell introspection or manual JSON/plist edits for the CLI commands it documents. |

Skill auto-loading at session start: on every MCP `initialize`, the harness detects and registers available workspace skills (`.claude/skills/`, `.cursor/skills/`, `.codex/skills/`); this is idempotent and applies every session. Full normative rule lives in the MCP fenced block (`docs/developer/mcp/instructions.md`); this is a transport-layer pointer only.

Backup restore safety: the offline precondition, staging/publication guarantees, recovery procedure, and crash boundary are canonical in the MCP fenced block (`docs/developer/mcp/instructions.md` → `[BACKUP RESTORE SAFETY]`) and are emitted by `neotoma instructions print`; this is a transport-layer pointer only.

Instance data policy: an instance may declare what it is for and what it will hold. Read it with `neotoma instance-policy show` (or the `describe_instance_policy` MCP tool); it is also appended to `neotoma instructions print` as a `## Instance Data Policy` section. Machine-readable show (`--json`) and MCP both return `{"policy": <object|null>, "entity_id": <string|null>}` — `entity_id` is opaque; pass it to `correct()` (or use `neotoma instance-policy set`) when updating the policy remotely rather than re-deriving or guessing it. A store or correct refused by that policy returns `ERR_STORE_POLICY_DENIED` — the whole request is rejected, nothing is persisted, and the payload must be fixed rather than retried unmodified. A store or correct that could not be CHECKED against the policy returns `ERR_STORE_POLICY_UNAVAILABLE` (HTTP 503, `retryable: true`) — an infrastructure fault, not a policy decision: retry the same payload rather than rewriting it. Full normative rule lives in the MCP fenced block (`docs/developer/mcp/instructions.md` → `[INSTANCE DATA POLICY]`); this is a transport-layer pointer only.

Index and dual-host notes: `docs/developer/agent_instructions.md`.

Peer sync (peers, `/sync/webhook`, env `NEOTOMA_PUBLIC_BASE_URL` / `NEOTOMA_LOCAL_PEER_ID`, `get_peer_status` remote_health): `docs/subsystems/peer_sync.md`. CLI `neotoma compat` uses the same semver rules as `remote_health.compatible`.

Instance skills / scripts (CLI-only, no MCP tool — materialization writes to the invoking machine's local filesystem, which has no server-side equivalent): `neotoma skills sync --include-instance-skills` additionally fetches `enabled` `skill` entities from the connected instance and materializes them into harnesses alongside package skills (package skills always win on name collision). `--include-instance-scripts` (implies the above) additionally fetches each skill's `EMBEDS`'d script attachments and writes them under `<skill>/scripts/`, gated by a hash-pin consent manifest (`~/.neotoma/instance-skills/approvals.json`) — an unapproved or changed script hash is refused and reported, never silently written; `--approve-scripts` records the current hash as approved (`--approve` is a deprecated, hidden alias). See `docs/developer/cli_reference.md` (Skills section) for full flag semantics and `docs/skills/skill_strategy.md` for the design.

## Transport and environment

- **When MCP is available (installed and running):** Prefer **MCP** for Neotoma operations (**`store`**, `create_relationship`, retrieval tools, etc.) per the MCP instruction block. Deprecated aliases `store_structured` / `store_unstructured` still work but map to the same **`store`** handler.
- **When both neotoma-dev and neotoma MCP servers are configured:** Default to **neotoma** (production) for retrieval/store/instruction precedence. Use **neotoma-dev** only when the user explicitly requests development behavior or the task is clearly dev-only.
- **Which database backs the instance:** `neotoma auth whoami` returns the same `storage` block as the MCP `get_authenticated_user` tool. Read the backend from `storage_backend` (`sqlite` or `libsql`) plus `db_url_configured`; check it once before the first write of a session; the normative rule, including how to confirm a remote database, is in `docs/developer/mcp/instructions.md`. This is a transport-layer pointer only.
- **When MCP is not available:** Use the **Neotoma CLI** as backup. Data commands are offline-first with in-process local transport by default. Use `--api-only` to require remote API; `--offline` forces local transport. For server commands (`api start`, `api stop`, `api logs`, `watch`), always pass `--env dev` or `--env prod`.
- **Restored file source:** A file replay through `neotoma upload --local --json` can return `bytes_restored: true` with the original `source_id`. Report that the source bytes were restored and verify them with `neotoma sources content <source_id>` before claiming the repair succeeded. The canonical store rule is in `docs/developer/mcp/instructions.md` under `[STORE RECIPES]`. A reference-only store (`source_storage: "reference"`) never restores bytes.
- **CLI with an AAuth key configured** (`~/.neotoma/aauth/private.jwk` or `NEOTOMA_AAUTH_PRIVATE_JWK_PATH`): every CLI HTTP request is signed and carries no bearer. If the instance answers 401 `AAUTH_SIGNATURE_INVALID`, the signature itself was refused and a bearer sent beside it is not consulted: read `details.reason`, fix the key or the clock, or run without the key (move it aside, or point `NEOTOMA_AAUTH_PRIVATE_JWK_PATH` at no file) to authenticate with `NEOTOMA_BEARER_TOKEN` or the stored login alone. Use `--with-bearer` only when the instance accepts the signature and also requires the bearer. With `NEOTOMA_CLI_AAUTH_DISABLE=1` or `NEOTOMA_CLI_AAUTH_ENABLE=0` set and a key configured, the CLI refuses to send; unset the variable or pass `--with-bearer`.
- **MCP 2026-07-28 clients over HTTP** (#2070): `POST /mcp` is dual-era. A request with no `Mcp-Session-Id` whose `params._meta` carries `io.modelcontextprotocol/protocolVersion` (plus `clientCapabilities`, and `clientInfo` for attribution) is served statelessly: no `initialize`, no session, identity from that request's own credentials. Call `server/discover` for instructions, capabilities and supported versions; it carries no per-user data (standing rules, instance skills), so read those with `retrieve_entities` (`entity_type: "standing_rule"` / `"skill"`). `Mcp-Method` / `Mcp-Name` carry only the method and the tool/resource/prompt name; a 400 naming either header means the value looked like a credential or personal data, so resend without it (credentials go only in `Authorization`). Legacy `initialize` + session clients are unchanged. Full normative rule lives in the MCP fenced block (`docs/developer/mcp/instructions.md` → `[INITIALIZATION]`); this is a transport-layer pointer only.

## CLI startup protocol (use-existing)

CLI uses connect-only startup for interactive sessions. It does not auto-start servers on session start. On no-args startup, it discovers running local API instances from session ports, defaults (`3080`, `3180`), remembered ports, and optional configured ports. If multiple instances are healthy, it applies `--env` as a preference and then prompts for explicit selection.

```bash
neotoma store --observation-source llm_summary --json='[...]'
neotoma entities list --type contact
neotoma schemas list
```

For server commands (`api start`, `api stop`, `api logs`, `watch`), pass `--env dev` or `--env prod`. For data commands, use `--base-url` for a specific target port, `--offline` to force local transport, or `--api-only` to disable fallback.

**`neotoma dev` / `neotoma prod` are environment shorthands.** They inject `--env dev` or `--env prod` for that invocation.

> **`--json=` syntax warning:** Always write `--json='[...]'` with **no space** between `--json` and `=`. The form `--json '[...]'` (space before the value) can fail silently in shell. For payloads longer than a few hundred characters, write entities to a temp file and use `--file <path>` instead.

## Store command quick reference (CLI backup)

When using the CLI (MCP not available):

```bash
neotoma store --observation-source llm_summary --json='[{"entity_type":"person","name":"Sarah"},{"entity_type":"task","title":"Pay Sarah $20","description":"Owe Sarah $20"}]'
```

Pass **`--observation-source`** on every store: `llm_summary` for content you extracted or summarized, `import` for file or batch loads, or `unspecified` when you cannot say. Omitting it stores `unspecified` and returns an `OBSERVATION_SOURCE_OMITTED` warning.

Each object in the array must be **flat** (all fields alongside `entity_type`). Do **not** wrap rows in a root **`attributes`** object — that pre-v0.5 shape is rejected with **`ERR_STORE_RESOLUTION_FAILED`**; see **`docs/developer/mcp/instructions.md`** [STORE RECIPES] (first bullets after the tool-parameter line).

For long payloads, use `neotoma store --observation-source llm_summary --file <path>` with a JSON file containing the entities array.

Combined-store files: the server reads `file_path` only when the request arrived on its own machine, or `NEOTOMA_FILESYSTEM_LOCAL=true` says caller and server share a filesystem. Otherwise `store` returns `ERR_FILE_PATH_IS_SERVER_LOCAL`; send `file_content` (base64) with `mime_type` instead (and `original_filename` when known).

If a keyed store times out or fails transiently, retry it with the same `idempotency_key` and the same payload: the retry finishes an interrupted write or replays a finished one; do not change either. **`ERR_STORE_WRITE_INCOMPLETE`** is the exception: the request carried an `interpretation`, so the same key cannot finish it and a same-key retry returns this error again. Resend only the entities at `missing_entity_indexes` under a new key (an empty list means every entity is stored; resend none). None of the request's relationships were written: recreate them by entity id, looking up each id by the entity's identifying fields with `neotoma entities search`. A request without an `interpretation` never returns this code.
`store` reply with `write_committed: true` + `store_write_completion: "unconfirmed"`: writes committed; treat as success, don't retry. Replay the same `idempotency_key` once only if `store_write_completion_note` says so; no key: no action.

Data origin (transport mapping for the MCP `data_origin` rule in **`docs/developer/mcp/instructions.md`**): pass `--data-origin '<json>'` (e.g. `'{"kind":"file","locator":"report.xlsx","part":"sheet=Q3;row=12"}'`) or a top-level `data_origin` key in a `--file` envelope; a `data_origin` key inside one entity overrides it for that entity.

## Relationship creation (CLI backup)

After storing entities, create relationships with:

```bash
neotoma relationships create --source-entity-id <entity_id> --target-entity-id <entity_id> --relationship-type PART_OF
neotoma relationships create --source-entity-id <msg_id> --target-entity-id <conv_id> --relationship-type PART_OF
neotoma relationships create --source-entity-id <container_id> --target-entity-id <asset_id> --relationship-type EMBEDS
```

Entity IDs are returned in the `store` response (`entities[].entity_id`). If `relationships create` fails or is unavailable, check `neotoma relationships --help` for current syntax.

Both `--source-entity-id` and `--target-entity-id` must be existing entities owned by the authenticated user; an endpoint that does not exist and one owned by another user are refused identically. Store the entity first, then link it. After a `store` call that named relationships, check `complete` or `relationships_refused` before reporting the write as done. `relationships_refused: []` with `complete: true` means all edges landed. `complete: false` means one or more were refused, the request was a plan (`commit: false`), or a replay where no edges were attempted in this call; verify the graph after a replay. A file-only store cannot create requested edges and reports each as refused; send structured entities or call `relationships create` after storing. See `docs/developer/mcp/instructions.md` [RELATIONSHIP CREATION] and `docs/subsystems/relationships.md` § 6.1.

For an admitted agent, one `create_relationship` capability entry must cover the operation, both endpoint entity types, and the relationship type. Partial entries do not compose. Missing or empty `relationship_types` denies edge writes, including for legacy grants; follow the structured `capability_denied` hint to update the existing grant rather than retrying with broader scope. The canonical rule, including delete, restore, and schema-auto-link behavior, is in `docs/developer/mcp/instructions.md` [RELATIONSHIP CREATION].

## Relationship creation guidance (canonical)

For when and how to link a newly stored entity to existing entities (pre-store candidate discovery, `retrieve_related_entities`, canonical relationship examples, direction convention), see `docs/developer/mcp/instructions.md` [RELATIONSHIP CREATION].

## Structured array patching (CLI backup)

For a field whose schema declares `strategy: "merge_array_by_key"`, patch one item by key instead of reading the whole array and writing it back:

```bash
neotoma array-item patch <entityId> <entityType> <field> <keyField> <keyValue> --item-json '{"status":"in_review"}'
neotoma array-item patch <entityId> <entityType> <field> <keyField> <keyValue> --item-json '{"status":"queued"}' --expected-item-absent
```

`keyValue` must be a string, boolean, or finite JSON number within the safe-integer range. A stale `--expected-item-version` (from a prior patch's `item_version`) returns a structured conflict (exit code non-zero, `status: "conflict"` with `current_item` / `current_item_version` in the JSON output) instead of overwriting; re-apply your change against `current_item` and retry with the fresh version. `--expected-item-absent` makes creation race-safe: exactly one concurrent creator succeeds. For non-array fields, read `entity_version` with `neotoma entities get`, then pass it to `neotoma corrections create <id> --expected-version <token>`; `--entity-type` is optional because the CLI resolves the stored type. See `docs/developer/mcp/instructions.md` [ENTITY & RELATIONSHIP LIFECYCLE] "Patching structured array fields" for the full contract. For a plain `merge_array` field, `neotoma corrections create --corrected-value '["a","b"]'` replaces the whole array with exactly that list (`'[]'` clears it), so send the complete list; to restore an earlier list pass a fresh `--idempotency-key`, because the default key is derived from the value and would replay the earlier correction.

## Pre-check before storing (CLI backup)

Before storing a new entity, check for an existing record to avoid duplicates:

```bash
neotoma entities search "Holly Blondin" --entity-type contact
neotoma entities list --type contact
```

If a matching entity exists, use its `entity_id` for relationship creation instead of creating a duplicate. Only store if no match is found.

## Schema audit (CLI backup)

The per-store `unknown_fields` signal (see the canonical "Full data fidelity" rule in `docs/developer/mcp/instructions.md`) repairs one write. To triage the _accumulated_ stranded backlog — fields stored to `raw_fragments` but excluded from the snapshot until a schema declares them — run the aggregate audit:

```bash
neotoma schemas audit-fragments                 # all entity types
neotoma schemas audit-fragments contact         # one entity type
```

It is read-only (declares nothing) and reports, per type, the undeclared `fragment_key`s with occurrence / affected-entity counts and a `schema_missing` flag. Use it before drafting `neotoma schemas update` (`update_schema_incremental`) / `register_schema` work to pick the high-occurrence fields to promote first.

**Scope mismatch (`ERR_SCHEMA_SCOPE_MISMATCH`):** `neotoma schemas update` without `--user-specific` / `--no-user-specific` writes to whichever scope your schema resolves to. The error means `--no-user-specific` checked global only while the schema is user-scoped: retry without the flag, or with `neotoma schemas update --user-specific`. Do not run `neotoma schemas register` for that error. Canonical behavioral rule: `neotoma instructions print` (search "Schema scope mismatch").

**Naming guard (`force`):** when `neotoma schemas update` or `neotoma schemas register` rejects an entity type name as plural or test-artifact-like, `--force` bypasses only those two naming checks; it does not skip the existence, scope, or identity guards. Rename the type instead unless the name is deliberate.

## Retrieval command quick reference (CLI backup)

When MCP is not available and prompt context may depend on prior memory:

```bash
# Identifier lookup
neotoma entities search "Acme Corp"

# Type-scoped queries — also covers named entity-type asks ("newest plans",
# "my tasks", "recent notes", "open issues"). See MCP instructions
# "Named entity-type routing" for the full behavioral rule.
neotoma entities list --type plan
neotoma entities list --type task
neotoma entities list --type event

# History/provenance lookup
neotoma observations list --entity-id <entity_id>

# Relationship expansion (when needed)
neotoma relationships list --entity-id <entity_id>
```

Use narrow queries first, then expand only if needed.

A list carrying `narrowed_by_capability: true` may be narrowed to the types you may read: an absent or empty result does not mean the record does not exist.

**Exact identity proof:** use `neotoma request --operation queryEntities --body '<json>' --json` with the request defined in [RETRIEVAL] under “Exact identity proof.” Use the POST form so the identity stays out of the URL.

**Entity-id identifiers:** when the identifier is a literal `entity_id` (`ent_<hex>`), `entities search` / `retrieve_entity_by_identifier` short-circuits to a direct primary-key lookup and returns that entity exclusively (`match_mode: "direct"`) — it does not run name/text matching that would surface tangential rows mentioning the id. If no entity has that id for the caller, the response is `{ entities: [], total: 0, match_mode: "none", hint: … }` where `hint` points to `retrieve_entity_snapshot`; treat that as an explicit not-found for the id. For a known exact id, `retrieve_entity_snapshot` (`neotoma entities snapshot <entity_id>`) is the canonical direct fetch. For an empty skill lookup that carries a `hint`, follow the canonical MCP instructions in `docs/developer/mcp/instructions.md`.

**Named entity-type routing:** see `docs/developer/mcp/instructions.md` (search "Named entity-type routing"). The CLI form is `neotoma entities list --type <entity_type>`. Run `neotoma instructions print` to see the canonical behavioral rule.

**Skipped standing rules:** `neotoma instructions print` carries the same `[STANDING RULES]` count line as MCP when stored rules lack rule text; follow `docs/developer/mcp/instructions.md` (`Session injection`).

**Agent-initiated file reads and dangling source-file citations:** see `docs/developer/mcp/instructions.md` [PROVENANCE] (search "Agent-initiated file reads") and [QA REFLECTION] (search "Dangling source-file citation check"). The persistence obligation for a file the agent reads itself (not just user-attached files) is identical in the CLI backup path, including its exception for secret-bearing files, whose bytes are never persisted: run `neotoma instructions print` to see the canonical behavioral rule before relying on a `source_file`-style field without a stored file asset.

**Deep pagination:** use `--cursor`, not `--offset`. Offset paging re-scans every prior row, so deep pages get slower the further you go and are rejected past a bounded depth (2000). Read the total on page one if needed, then use `--no-total` on continuation pages to skip recounting; default continuations recount and can show count drift. Pass the `next_cursor` from the previous response to `--cursor` to page in constant time at any depth:

A full walk, including the error branch — this is the canonical shape:

```bash
cursor=""
while :; do
  # NOTE the `2>&1`: with --json, SUCCESS goes to stdout but the ERROR envelope
  # goes to stderr. Capturing stdout alone would read an empty `.hint.code` on a
  # rejection, treat it as "no error", and silently report a completed walk over
  # a truncated dataset. Merge both streams so the error branch below can see it.
  if [ -z "$cursor" ]; then
    out=$(neotoma entities list --type contact --limit 100 --json 2>&1)
  else
    out=$(neotoma entities list --type contact --limit 100 --cursor "$cursor" --no-total --json 2>&1)
  fi

  # Every rejection carries a machine-readable code — branch on it, never on prose.
  code=$(jq -r '.hint.code // empty' <<<"$out")
  case "$code" in
    INVALID_CURSOR)          cursor=""; continue ;;  # stale/malformed token: restart the walk
    CURSOR_OFFSET_CONFLICT)  echo "bug: passed --offset alongside --cursor" >&2; exit 1 ;;
    "")                      : ;;                     # no error
    *)                       echo "unexpected: $code" >&2; exit 1 ;;
  esac

  jq -c '.entities[]' <<<"$out"                       # ... process the page ...

  cursor=$(jq -r '.next_cursor // empty' <<<"$out")
  [ -z "$cursor" ] && break                           # absent next_cursor = listing exhausted
done
```

A `READ_UNAVAILABLE` result means the answer is unknown, not that the record is absent; retry after a few seconds.

**Stream discipline:** with `--json`, a successful response is written to **stdout** and an error envelope to **stderr**. Any capture that reads stdout only (`out=$(cmd)`) will see an empty string on a rejection and — if it branches on `.hint.code` — mistake it for success. Always capture both (`2>&1`), as the loop above does, or check the exit status before parsing.

Treat the cursor as opaque and pass it back verbatim. It is absent from the response once the listing is exhausted — that absence is the terminator, so stop rather than re-sending the last cursor. Only valid with the default `entity_id` sort; cannot be combined with `--offset` or `--search`. On `INVALID_CURSOR` (stale token, or the sort changed mid-walk) drop the cursor and restart from the first page — never hand-edit the token. If you pass `--sort-order` explicitly on the first call, pass the same value on every page; omitting it after having set it explicitly counts as changing the sort and will be rejected. (The loop above sidesteps this by never passing `--sort-order`, relying on the default.) Same `cursor` / `next_cursor` contract as MCP `retrieve_entities` and the HTTP API — see `docs/developer/mcp/instructions.md` (search "Deep pagination").

**Snapshot cutoffs over currently stored observations (`at` / `at_ingested`):** `neotoma request --operation getEntitySnapshot --body '{"entity_id":"ent_…","at":"<ISO 8601>"}' --json`. `at` filters `observed_at`, which store and correct stamp with the server clock at write time: assertion time, not world time. `at_ingested` filters `created_at` (insert time); when both are set, both bounds apply. Domain dates (for example `measured_at`) are ordinary fields. Native valid-time queries are not supported, so a fact recorded late is absent from a cutoff before its write even when it describes an earlier date; see `docs/known_limitations.md` ("As-of reads are per entity and use write clocks") and [#2034](https://github.com/markmhendrickson/neotoma/issues/2034). Canonical wording: `docs/developer/mcp/instructions.md`.

## Inspector link origin (CLI backup)

When rendering Neotoma Inspector links from CLI-backed memory operations, first run `neotoma auth session` (or call `GET /session`) and use `origins.inspector_origin` when it is present. If the session response has no `origins.inspector_origin`, do not guess `sandbox.neotoma.io`, localhost, or any other default host; render unlinked entity labels/ids instead. This mirrors the MCP display rule and prevents wrong-instance links.

## Install verification

After running `neotoma setup --tool <harness> --yes`, two plain-text lines always appear on stdout (after the JSON report, if `--json` is active):

1. **Install-verification line** — grep for `Neotoma installed at` to confirm install succeeded. Format: `Neotoma installed at <path> (resolved via <manager>; v<version>; data_dir=<dir>; mcp=<transport>)`.
2. **Transport summary** — begins `Transport:` and describes only the Neotoma MCP entries this run wrote, one clause per entry with its server key and what its preset does. The line describes each written entry's mechanism (local command or HTTP endpoint, signed or not, and whether it forwards to an endpoint) and makes no claim that the entry, or Neotoma, makes no network requests. A preset `c` entry starts the stdio MCP server, which checks the npm registry for updates unless `NO_UPDATE_NOTIFIER=1`. When entries were written, the line adds that any other Neotoma entries in the MCP config are not described and were not checked. Setup may have repaired them or re-pointed them to a new port. When this run recorded no new entry (skipped, already configured, cancelled, dry run, or a repair), it says `Transport: This line describes no Neotoma MCP entry, because this run recorded no new one. Any existing entries, including any setup repaired or re-pointed to a new port, were not checked.` The line never includes a URL, host, port, path or command. The CLI and the stdio MCP server still check the npm registry for updates; set `NO_UPDATE_NOTIFIER=1` to disable those checks.

If the install-verification line is absent, check `neotoma status --json` (the `doctor` alias still works) for `neotoma.path_fix_hint` and surface it to the user.

## When to load

Load when configuring or documenting agent behavior, or when choosing between MCP and CLI for Neotoma operations. Applied in Cursor, Claude Code, and Codex via `.cursor/rules/`, `.claude/rules/`, `.codex/` (project or user).

## Related documents

- `docs/developer/agent_instructions.md` — Canonical map (MCP block, `instructions print`, dual-host)
- `docs/developer/mcp/instructions.md` — MCP interaction instructions (fenced block is source of truth)
- `docs/developer/agent_instructions_sync_rules.mdc` — Maintainer contract for editing instructions
- `docs/specs/MCP_SPEC.md` — Action catalog and entity type rules
- `docs/foundation/what_to_store.md` — Canonical rubric for what facts are worth storing
- `docs/developer/agent_cli_configuration.md` — Agent CLI configuration and MCP/CLI strategy
- `docs/developer/cli_reference.md` — CLI command reference

## Relationship type discovery and registration

This section is not part of the MCP instruction block (the fenced block that
`neotoma instructions print` emits and MCP clients receive), so it is carried here
in full for CLI-installed agents. It is kept verbatim with the section of the same
name in `docs/developer/mcp/instructions.md`; edit both together.

The vocabulary is instance data. Call `list_relationship_types` (CLI:
`neotoma relationship-types list`) before using an unfamiliar edge type. If the
meaning is absent, an authorized principal calls `register_relationship_type`
(CLI: `neotoma relationship-types register --relationship-type knows --description
"Explicit acquaintance"`). Registration defaults to user scope; global scope needs
an explicit global permission in the registration grant. An absent grant is refused,
including clients with no agent identity. Obtain a grant through the operator's
normal grant-administration process; do not retry with wider scope.

Refresh cached tool definitions after registration, verify the census includes the
type, create the edge, and read it back with its type filter. Endpoint type hints,
inverse and symmetry are advisory. Acyclic declarations are enforced on every edge
creation surface and cannot be removed by re-registering metadata.

An empty `list_relationship_types` result never means no vocabulary exists — the
built-in types (`PART_OF`, `REFERS_TO`, and 26 others) are always expected to be
present. When `relationship_types` is empty, the response carries `empty_reason`
and `hint`: `registry_unseeded` means the instance's registry (including the
built-ins) failed to seed and self-repairs on the very next read — call
`list_relationship_types` again rather than concluding the vocabulary is
unavailable; `filtered_to_empty` means a supplied `keyword` matched nothing —
retry without `keyword`. Do not call `register_relationship_type` to work around
either case: it registers a new custom type and cannot restore a missing built-in.

If a write refuses a **built-in** type name (`PART_OF`, `REFERS_TO`, etc.) as
unregistered, the error's `hint` says so explicitly and the remedy is the same as
above — call `list_relationship_types` and retry, not `register_relationship_type`.
If `register_relationship_type` itself refuses a built-in name for capability
reasons (no grant covering it), the denial may ALSO mention a possible seed/registry
cause — but only when the registry is genuinely unhealthy for that type; an ordinary
grant-scope refusal (the far more common case: your grant simply does not cover this
type) reads as a plain capability denial. Either way, request the grant through the
operator's normal grant-administration process; do not retry with wider scope, and
do not read a capability denial as evidence of a registry problem unless the denial
says so.

To re-type the historical `related_to` + `metadata.relation="knows"` convention,
register `knows`, list the old edges, and select only those with that exact metadata
value. For each selected edge, create `knows` with the same endpoints and provenance
metadata, read it back, then soft-delete the old edge. Do not delete the original
before verification. Repeating the same endpoints/type is idempotent; unrelated
`related_to` edges remain unchanged. This is an explicit consumer migration, never
automatic registry side effect.

Corrections: run `neotoma instructions print` and see the "Corrections" rule in `docs/developer/mcp/instructions.md` for correction priority, schema conditions, and observation lifecycle behavior.

Atomic correction transport: `neotoma request --operation correctTransaction --body '<json>'` uses the same contract as MCP `correct_transaction`, including compare-only `changes: []` participants with a declared expected field and at least one writing participant. See `docs/developer/atomic_corrections.md` and the canonical behavioral instructions for retry and precondition semantics.
The committed `atomic_keyed_array_disjoint_writers` replay scenario uses the actual isolated HTTP tool. It binds deterministic portable item-version tokens by asserting the server's returned versions, then verifies a stale same-key conflict with current item/version, reviewed reapplication, exact replay and changed-payload refusal. Snapshot observation counts prove refusals/replay add no writes and the disjoint row survives. The cassette contains requests only. Removing the item-version comparison makes the same scenario fail; simultaneous arrival and post-commit event behavior are separately covered by `tests/unit/array_item_patch_atomic.test.ts`, including queued identical entity-CAS retries. This replay does not claim live-model reasoning or simultaneous HTTP arrival.

## Planning declaration commands

Use `neotoma schemas update <type> --planning '<json>'` for the existing versioned
schema operation, and `neotoma schemas list --summary --limit <budget> --json`
for its compact catalog. The canonical declaration, preservation and complete-census
rules are in `neotoma instructions print` under `[PLANNING DECLARATIONS]`.

## Guest links for rendered pages

`publish_rendered_page` returns a guest link (`access_token`) for one `rendered_page`. A link opens only that page and lasts the shorter of its stored lifetime and `NEOTOMA_GUEST_TOKEN_TTL_SECONDS` (default 30 days). A refused link returns `401 GUEST_TOKEN_INVALID` (unknown, expired, revoked, or deleted) or `403 GUEST_TOKEN_SCOPE` (the link is for a different item). On `GUEST_TOKEN_INVALID`, re-publish with `publish_rendered_page` for a fresh link.
