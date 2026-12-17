# Known limitations

This page lists specific behaviours of the current build that a developer or an integrating agent will run into. Each entry says what you will observe, any workaround, and the issue that tracks it. An entry is removed from this page when its fix ships.

Applies to `neotoma@0.33.0`. Every entry has a tracking issue.

**Install and setup**

- [CLI data commands need a token after a plain npm install](#cli-data-commands-need-a-token-after-a-plain-npm-install)
- [`neotoma init` adds a Cursor MCP entry without asking](#neotoma-init-adds-a-cursor-mcp-entry-without-asking)
- [`neotoma init` and `neotoma setup` write different MCP entries on separate databases](#neotoma-init-and-neotoma-setup-write-different-mcp-entries-on-separate-databases)
- [`neotoma setup --tool` configures five hosts](#neotoma-setup---tool-configures-five-hosts)

**Writes and corrections**

- [A correction, or a stored date, is not checked against the declared type](#a-correction-or-a-stored-date-is-not-checked-against-the-declared-type)
- [A stored value of the wrong type is left out of the snapshot and reported as undeclared](#a-stored-value-of-the-wrong-type-is-left-out-of-the-snapshot-and-reported-as-undeclared)
- [A store that fails partway does not always say what was stored](#a-store-that-fails-partway-does-not-always-say-what-was-stored)

**Reads and export**

- [As-of reads cover only some reads](#as-of-reads-cover-only-some-reads)
- [Export carries current state only](#export-carries-current-state-only)
- [Not every read says whether its answer is complete](#not-every-read-says-whether-its-answer-is-complete)

**Identity and attribution**

- [Source and observation IDs can differ between instances](#source-and-observation-ids-can-differ-between-instances)
- [Who wrote or corrected a value is the writer's own claim](#who-wrote-or-corrected-a-value-is-the-writers-own-claim)
- [A signed request can be replayed within 60 seconds on another server process](#a-signed-request-can-be-replayed-within-60-seconds-on-another-server-process)

**Surfaces and logs**

- [MCP, REST and the CLI are separate implementations](#mcp-rest-and-the-cli-are-separate-implementations)
- [Log encryption does not encrypt log files](#log-encryption-does-not-encrypt-log-files)
- [The `npm_check_update` tool ignores `NO_UPDATE_NOTIFIER`](#the-npm_check_update-tool-ignores-no_update_notifier)
- [Claude Code hooks fail quietly when the local API is not running](#claude-code-hooks-fail-quietly-when-the-local-api-is-not-running)

## Install and setup

### CLI data commands need a token after a plain npm install

**What you will observe.** After `npm install -g neotoma` and `neotoma init`, CLI data commands such as `neotoma store` return `AUTH_REQUIRED: Missing Bearer token`. A plain npm install points the CLI at the production profile, which needs a token.

**Workaround.** Prefix the command with `dev` (for example `neotoma dev store ...`), or set `NEOTOMA_ENV=development`.

**Tracking.** [#1905](https://github.com/markmhendrickson/neotoma/issues/1905)

### `neotoma init` adds a Cursor MCP entry without asking

**What you will observe.** `neotoma init` applies its default plan without prompts unless you pass `--interactive`. It creates a config directory, two local SQLite databases (`neotoma.db` for the development profile and `neotoma.prod.db` for production) and an env file, and it adds one MCP entry, `neotoma` (production profile, `neotoma.prod.db`), to Cursor's MCP config (`~/.cursor/mcp.json`) whether or not Cursor is installed.

**Workaround.** Run `neotoma init --interactive` to choose each step, or remove the entry from `~/.cursor/mcp.json` afterwards.

**Tracking.** [#2703](https://github.com/markmhendrickson/neotoma/issues/2703)

### `neotoma init` and `neotoma setup` write different MCP entries on separate databases

**What you will observe.** `neotoma init` writes one MCP entry, `neotoma`, which runs with the production profile and uses `neotoma.prod.db`. `neotoma setup --yes` writes two: `neotoma-dev`, which uses the development database (`neotoma.db`), and `neotoma`, on `neotoma.prod.db`. An agent connected to one entry does not see what an agent on the other entry stored.

**Workaround.** Connect every agent that should share a record to the same entry, and remove or disable the other one.

**Tracking.** [#2704](https://github.com/markmhendrickson/neotoma/issues/2704)

### `neotoma setup --tool` configures five hosts

**What you will observe.** `neotoma setup --tool` supports `claude-code`, `cursor`, `codex`, `openclaw`, and `claude-desktop`. `--tool windsurf`, `--tool continue`, and `--tool vscode` are accepted and exit successfully, but they write the MCP entry to `.cursor/mcp.json`, which is Cursor's file, and create no configuration for the host you named. Nothing warns that this happened.

**Workaround.** Configure Windsurf, Continue, and VS Code by hand, using the per-host guides in the [integrations matrix](integrations/matrix.md).

**Tracking.** [#2691](https://github.com/markmhendrickson/neotoma/issues/2691)

## Writes and corrections

### A correction, or a stored date, is not checked against the declared type

**What you will observe.** `correct()` writes the value it is given into the snapshot even when the field declares another type: correcting a `number` field to the string `"thirty"` leaves `"thirty"` in the snapshot. On store, a `date` field accepts any string, so a value such as `"not a date"` is kept in the snapshot as the date.

**Workaround.** Check values against the declared types (`describe_entity_type`) in the writing agent before you call `correct()` or store a date.

**Tracking.** [#2699](https://github.com/markmhendrickson/neotoma/issues/2699)

### A stored value of the wrong type is left out of the snapshot and reported as undeclared

**What you will observe.** On store, a value whose type does not match a declared field (a string for a `number` field, or a number for a `string` field) is kept on the observation but left out of the snapshot. The store response lists the field under `unknown_fields`, and its hint describes the field as undeclared, although the schema declares it.

**Workaround.** When a declared field appears in `unknown_fields`, compare the value with the declared type (`describe_entity_type`) and store it again with that type.

**Tracking.** [#2219](https://github.com/markmhendrickson/neotoma/issues/2219) (item 2)

### A store that fails partway does not always say what was stored

**What you will observe.** A `store` call is not one database transaction: it writes entities and observations one after another. If it fails or times out partway, the first response does not always say what was stored, and a timeout or 502 error does not say whether the write landed. For a committed structured `store` with an idempotency key, a same-key retry finishes missing observations. If that request carries an interpretation, the retry instead returns `ERR_STORE_WRITE_INCOMPLETE` with the missing entity indexes because it cannot safely resume the interpretation run. MCP does not repair keys stranded before the completion marker was introduced, although HTTP can repair a legacy key when its observations are on the keyed source. `create_relationships` takes no idempotency key and reports no per-item outcome for a batch that stops partway.

**Workaround.** Retry a committed structured store with the same idempotency key, then read the record back. If the retry reports `ERR_STORE_WRITE_INCOMPLETE`, resend only the entities at `missing_entity_indexes` under a new key and recreate the request's relationships separately by entity ID. For a legacy key over MCP, read back the entities instead of treating a replay as proof of completion.

**Tracking.** [#2144](https://github.com/markmhendrickson/neotoma/issues/2144) (umbrella), [#2657](https://github.com/markmhendrickson/neotoma/issues/2657), [#2656](https://github.com/markmhendrickson/neotoma/issues/2656)

## Reads and export

### As-of reads cover only some reads

**What you will observe.** Three MCP reads take a historical cutoff: `retrieve_entity_snapshot` for one entity, `list_relationships`, and `retrieve_related_entities`. Both cutoffs are write clocks, so they return the state as recorded by T. `at` filters `observed_at`, which public `store` and `correct` stamp from the server clock when they write the observation; `at_ingested` filters the row-insertion clock in `created_at`. Neither cutoff is valid time: domain dates such as `measured_at` and `date` are ordinary fields, and Neotoma does not yet represent valid-time intervals. On the two relationship reads an edge is visible at cutoff T only if the edge and both of its entities are. There is still no historical cutoff across the rest of the record: `retrieve_entities` (lists, counts, search ranking, sorting), `list_timeline_events`, `retrieve_graph_neighborhood` and `GET /relationships` return current state only.

**Workaround.** Find the entities you need with a current-state query, then read each one with `retrieve_entity_snapshot` and `at` or `at_ingested`. For domain-time questions, store the relevant dates as fields and apply the date or interval logic in the consuming application.

**Tracking.** [#2700](https://github.com/markmhendrickson/neotoma/issues/2700) for record-wide as-of reads; [#2034](https://github.com/markmhendrickson/neotoma/issues/2034) for valid-time intervals.

### Export carries current state only

**What you will observe.** `neotoma entities export` writes each entity's current fields. `neotoma snapshots export` adds a per-field provenance map (field to the observation ID that set it) and attribution summaries. The Markdown mirror writes entities, relationships, sources, and timeline days. None of them writes the observations themselves, so an export does not carry observation history, and importing it into an empty instance with `neotoma entities import` gives each entity one new observation. Earlier values and per-entity as-of reads do not survive the round trip.

**Workaround.** To move or back up a record with its history, copy the data directory (the SQLite database and the source files) rather than exporting. One entity's full history can be read with `list_observations` or `GET /entities/{id}/observations`.

**Tracking.** [#2250](https://github.com/markmhendrickson/neotoma/issues/2250)

### Not every read says whether its answer is complete

**What you will observe.** Entity list and search reads (MCP `retrieve_entities`, REST `POST /entities/query`, and `neotoma entities list`) return a `read_contract` whose coverage state says whether the result is complete, paginated, truncated, partial, or unknown ([PR #2612](https://github.com/markmhendrickson/neotoma/pull/2612)). Other reads carry no completeness statement: identifier lookup, relationships, observations, timeline events, and type counts. `list_timeline_events` filtered by `event_type` turns a database error into an empty result with `total: 0`. `get_entity_type_counts` can disagree with `retrieve_entities` for the same type, and list reads can omit `raw_fragments` for later entities in a large page. An empty or short result is therefore not always proof that nothing is stored.

**Workaround.** Where `read_contract` is present, check its coverage state before treating an empty result as absence. Elsewhere, confirm with a second read, such as an entity list for the type.

**Tracking.** [#2597](https://github.com/markmhendrickson/neotoma/issues/2597), [#2380](https://github.com/markmhendrickson/neotoma/issues/2380), [#2554](https://github.com/markmhendrickson/neotoma/issues/2554)

## Identity and attribution

### Source and observation IDs can differ between instances

**What you will observe.** Entity IDs are derived from the entity type and its identifying fields, so the same record gets the same entity ID on every install, unless tenant-scoped entity IDs are on (`NEOTOMA_SANDBOX_MODE` or `NEOTOMA_TENANT_SCOPED_ENTITY_IDS`). Source and observation IDs also depend on the user and on the interpretation run. A source ID hashes the owning user's ID with the content, and an observation ID hashes the source ID, the interpretation run, the entity, and the fields. The stdio MCP server writes as the shared local development user, so its source and observation IDs repeat across installs. The HTTP server, and therefore the CLI, runs by default (a loopback bind with no auth, outside production) in `local_sandbox` mode, which gives each install its own fingerprinted local user, so the same data stored on two installs gets different source and observation IDs. Each interpretation run also gets a new observation ID. The original two-install probe covered 0.25.0 and the code now included in v0.26.0:

- `neotoma store` from the CLI (`--offline`), whose local server ran in `local_sandbox` mode: same entity ID, different source and observation IDs.
- stdio MCP `store`, under the shared local development user: the entity, source, and observation IDs all repeat.
- stdio MCP file `store` followed by `create_interpretation`: the source ID repeats and the observation ID differs.

**Workaround.** Match records across instances by entity ID. Do not rely on source or observation IDs matching across instances.

**Tracking.** [#2681](https://github.com/markmhendrickson/neotoma/issues/2681) (item 2)

### Who wrote or corrected a value is the writer's own claim

**What you will observe.** Each observation records the writer in its provenance. Unless the writer signs its requests with an agent identity (AAuth), that record is what the client says about itself: the client name from the MCP `initialize` handshake, or an `X-Client-Name` header over the REST API, stored with the attribution tier `unverified_client`. A REST write without that header records no writer. The `neotoma` CLI never sends the header, so CLI writes record no writer. Separately from writer attribution, a `store` that omits `observation_source` records `unspecified` and returns an `OBSERVATION_SOURCE_OMITTED` warning. Send an explicit source kind if the distinction matters.

**Workaround.** Where attribution has to be verifiable, give each agent a signed identity and a grant; see the [AAuth reference](subsystems/aauth.md). Treat `unverified_client` attribution as a label, not as proof.

**Tracking.** [#2256](https://github.com/markmhendrickson/neotoma/issues/2256)

### A signed request can be replayed within 60 seconds on another server process

**What you will observe.** An Ed25519 signed REST request is bound to its method, path, timestamp and nonce, and the server refuses a timestamp more than 60 seconds off and a nonce the same key already used. The record of used nonces is held in memory by each server process. A captured request sent to a different process behind the same address, or sent again within 60 seconds after a restart, is accepted once more. AAuth signatures carry a `created` timestamp checked against the same 60-second window, but no nonce, so an AAuth request can be replayed within that window on any process.

**Workaround.** Run a single server process per data directory, and send writes with an `idempotency_key` so a replayed write is recorded once.

**Tracking.** [#2214](https://github.com/markmhendrickson/neotoma/issues/2214)

## Surfaces and logs

### MCP, REST and the CLI are separate implementations

**What you will observe.** The MCP `store` handler is a separate implementation from REST `POST /store`, and some checks differ. Guided schema mode rejects a type that no enabled bundle provides over MCP, but REST creates it. A same-key retry of a key stranded before the completion marker existed is resumed over HTTP and replayed as a success over MCP. Both store handlers record an omitted `observation_source` as `unspecified` and return `OBSERVATION_SOURCE_OMITTED`. Writer attribution differs (see the attribution entry above). By default, the CLI writes as a per-install local user (the HTTP server's `local_sandbox` mode) and the stdio MCP server writes as the shared local development user, so in one data directory each surface sees only its own records.

**Workaround.** Read through the surface that wrote the data. Do not take a result seen through one surface as proof of the same result through another.

**Tracking.** [#2599](https://github.com/markmhendrickson/neotoma/issues/2599), [#2629](https://github.com/markmhendrickson/neotoma/issues/2629), [#2652](https://github.com/markmhendrickson/neotoma/issues/2652), [#2224](https://github.com/markmhendrickson/neotoma/issues/2224)

### Log encryption does not encrypt log files

**What you will observe.** `NEOTOMA_LOG_ENCRYPTION_ENABLED=true` is read into configuration, but no log writer uses it, so log files are written in plaintext whether or not it is set. `neotoma logs tail --decrypt` therefore finds no encrypted lines to decrypt.

**Workaround.** Keep the log directory on an encrypted volume and restrict who can read it. Do not rely on the flag.

**Tracking.** [#2698](https://github.com/markmhendrickson/neotoma/issues/2698)

### The `npm_check_update` tool ignores `NO_UPDATE_NOTIFIER`

**What you will observe.** `NO_UPDATE_NOTIFIER=1` turns off the CLI's daily update check and the stdio MCP server's own checks. The `npm_check_update` MCP tool, whose description asks agents to call it at session start, does not read the variable: when an agent calls it, the server can request the latest version from the npm registry.

**Workaround.** Deny the `npm_check_update` tool in your MCP client's tool permissions if no registry request may be made.

**Tracking.** [#2705](https://github.com/markmhendrickson/neotoma/issues/2705)

### Claude Code hooks fail quietly when the local API is not running

**What you will observe.** The Claude Code plugin's hooks post each turn to `http://127.0.0.1:3080` unless `NEOTOMA_BASE_URL` is set. The hooks send each prompt, the assistant's final reply, and the first 400 characters of each tool call's input and output to that URL, so a remote `NEOTOMA_BASE_URL` receives session content. When nothing is listening there, the turn is not captured. Failures to store the reply, tool calls, and the pre-compaction snapshot are logged at debug level, which is off by default (`NEOTOMA_LOG_LEVEL` defaults to `warn`); failures at session start and on prompt submission are logged at `warn` on stderr.

**Workaround.** Start the local API (`neotoma api start --background`) before the session, or point `NEOTOMA_BASE_URL` at an API that is running. Set `NEOTOMA_LOG_LEVEL=debug` to see every capture failure. Point `NEOTOMA_BASE_URL` only at an API you trust with session content.

**Tracking.** [#2706](https://github.com/markmhendrickson/neotoma/issues/2706)
