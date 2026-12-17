---
title: Configuration Reference
summary: The data directory model, environments, and the NEOTOMA_* environment variables an operator sets.
category: operations
audience: operator
visibility: public
order: 10
tags: [configuration, environment, env, operations]
---

# Configuration Reference

Neotoma is configured by environment variables and a data directory. No `.env` is required for a default local install; set variables only to override defaults. This page lists the operator-relevant variables. The repository `.env.example` documents the full set.

## Data directory

All state lives under one directory you control, set by `NEOTOMA_DATA_DIR` (default: a local `data/` directory). It contains the SQLite database, content-addressed file storage for sources, logs, and (when enabled) the canonical mirror. Back this directory up to back up Neotoma.

Resolution order for the data directory and variables: a project-local `.env`, then `~/.config/neotoma/.env`, then built-in defaults.

### Under test, the user-level step is refused

A test-shaped process — one with `VITEST` set, `NODE_ENV=test`, or `NEOTOMA_REQUIRE_EXPLICIT_DATA_DIR=1` — does **not** fall back to `~/.config/neotoma/.env` for its data directory. If it reaches that step it stops and exits non-zero, naming the variable to set.

The reason is that the user-level config names the data directory holding real data. A test process, or a CLI child a test spawns without passing `NEOTOMA_DATA_DIR` through, would otherwise read and write that directory silently and succeed — so the mistake is invisible, and a test can pass on residue left in real data rather than on the code under test.

So set `NEOTOMA_DATA_DIR` to a test-scoped directory, and pass it explicitly to every CLI child process a test spawns rather than relying on inheritance. To exercise the user-level fallback deliberately, set `NEOTOMA_ALLOW_USER_ENV_IN_TEST=1`.

Nothing changes for normal operation: the interactive CLI, the server, and every non-test entry point resolve the data directory exactly as the order above describes.

## Environments

`NEOTOMA_ENV` selects the profile: `development` (default) or `production`. The profiles use separate database files, source directories, and logs so a dev stack never touches prod data. Production also changes default ports and tightens auth expectations.

### Production detection: one rule for every caller

Every production-gated security check — the `/mcp` and REST local-caller gate, webhook URL scheme enforcement, and the root-landing mode resolver — reads production status through one shared detector (`src/shared/environment.ts`), and that detector applies **the same rule to every caller with no exceptions**:

**The process is production when EITHER variable says so.** Concretely:

- `NEOTOMA_ENV` resolves to `production` or `prod` (case-insensitive, trimmed) → production, regardless of `NODE_ENV`.
- `NEOTOMA_ENV` resolves to `development`, `dev`, or `test` → falls through to `NODE_ENV`: production only if `NODE_ENV=production`.
- `NEOTOMA_ENV` is set to anything else — unset entirely aside — is **not** treated as an operator's deliberate "not production" choice. A typo, a not-yet-implemented profile name like `staging`, or any other non-recognized value resolves to **production** and never falls through to `NODE_ENV`. One rate-limited warning is written to stderr at first use, naming the unrecognized value and the recognized set, so the mistake is diagnosable rather than a silent downgrade.
- `NEOTOMA_ENV` is unset → falls through to `NODE_ENV`: production only if `NODE_ENV=production`.

This means an explicit `NEOTOMA_ENV=development` **no longer overrides** a `NODE_ENV=production` set elsewhere (by a host process, a build tool, or a parent shell) — either variable saying production is now sufficient, everywhere this detector is consulted, including webhook URL scheme enforcement. This is a deliberate reversal from an earlier revision of this detector, made because an unconditional "either wins" is the only rule that cannot be loosened by a caller-specific exception: the previous "an explicit `NEOTOMA_ENV` always wins" precedence let `NEOTOMA_ENV=development` alongside `NODE_ENV=production` relax webhook URL scheme enforcement to allow plaintext `http:` deliveries that were previously blocked.

**Migration note:** before ateles ent_1cc5662e217133323890a90f, a deploy that set only `NODE_ENV=production` — the shape a bare `Dockerfile` produces with `ENV NODE_ENV=production` and no `NEOTOMA_ENV` — was treated as development by these checks, so a loopback caller on that deploy was granted local-development trust it should not have had. If your deployment relies on `NODE_ENV=production` alone to select Neotoma's production profile for the checks above, no action is needed — it is now honoured.

**Escape hatch for running a production-built bundle locally.** If you run a **production-built bundle locally** for development (`NODE_ENV=production` set by your build tooling, with no `NEOTOMA_ENV`), that process is now treated as production by these checks. Setting `NEOTOMA_ENV=development` does **not** opt back out — that would reopen the exact loosening described above. Instead:

- Set `NEOTOMA_TRUST_PROD_LOOPBACK=1` (the existing opt-in from the loopback-trust migration) if you specifically need a loopback caller to be treated as local despite the process being production; or
- Set `NODE_ENV` to something other than `production` (unset it, or `NODE_ENV=development`) if that is within your control, so the process is genuinely not production.

This does not change `NEOTOMA_ENV`'s own resolution for data locality (data directory, database file, default ports) — those still read `NEOTOMA_ENV` only, as documented above, and are unaffected by this section.

**Runtime diagnostics.** A production refusal at the local-caller gate now names which signal caused it — `NEOTOMA_ENV=production is set`, `NODE_ENV=production is set (NEOTOMA_ENV is unset)`, or `NEOTOMA_ENV="<value>" is not a recognized value` — in the rate-limited stderr line it emits, including for the bare-loopback case (a loopback socket with no forwarded-for header at all, the common no-reverse-proxy shape), which previously refused with no diagnostic at all.

## Core variables

| Variable                                       | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Default                                 |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `NEOTOMA_ENV`                                  | `development` or `production`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `development`                           |
| `NEOTOMA_DATA_DIR`                             | Root data directory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | local `data/`                           |
| `NEOTOMA_REQUIRE_EXPLICIT_DATA_DIR`            | `1` demands an explicit `NEOTOMA_DATA_DIR`: refuse the `~/.config/neotoma/.env` fallback and exit non-zero. Implied by `VITEST` / `NODE_ENV=test`                                                                                                                                                                                                                                                                                                                                                                                                         | unset                                   |
| `NEOTOMA_ALLOW_USER_ENV_IN_TEST`               | `1` re-permits that fallback in a test-shaped process, for a test that means to exercise it                                                                                                                                                                                                                                                                                                                                                                                                                                                               | unset                                   |
| `NEOTOMA_ALLOW_DEV_USER_ID_OVERRIDE`           | `1` lets a caller-supplied `user_id` replace the local development user for every sign-in that resolves to that user (default: only for local requests without a token, outside production). For test setups.                                                                                                                                                                                                                                                                                                                                             |
| `NEOTOMA_SQLITE_PATH`                          | Explicit database file path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `{dataDir}/neotoma.db` (dev)            |
| `NEOTOMA_DB_BACKEND`                           | DB driver: `sqlite` (synchronous, zero-config) or `libsql` (concurrent — statements run off the event loop via worker-hosted driver for local files, or @libsql/client for remote sqld/Turso, so slow queries can't freeze the server; recommended for hosted/agent-heavy/shared instances)                                                                                                                                                                                                                                                               | `sqlite`                                |
| `NEOTOMA_DB_URL`                               | libsql connection URL (`file:` for embedded local, `http(s)://`/`libsql://` for remote sqld/Turso)                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `file:{NEOTOMA_SQLITE_PATH}`            |
| `NEOTOMA_DB_AUTH_TOKEN`                        | Auth token for remote libsql connections                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | unset                                   |
| `NEOTOMA_DB_READER_WORKERS`                    | Read-only worker connections for the local `libsql` backend (WAL lets them run concurrently with the writer). Reads go to the least-loaded reader, so raising this adds capacity rather than just slots. Reads outside a transaction do not wait for write transactions on the worker reader pool (with at least one reader)                                                                                                                                                                                                                              | `2`                                     |
| `NEOTOMA_DB_STATEMENT_TIMEOUT_MS`              | Per-statement budget for reads on that reader pool. On expiry the caller gets a timeout error at once and the reader is retired from the pool with a replacement spawned, so one runaway query cannot hold a pool slot indefinitely. The synchronous driver cannot be interrupted mid-statement, so a retired reader is shut down only after its statement returns, never while it is inside a native call. Writes and statements inside a transaction are never timed out. `0` disables                                                                  | `30000`                                 |
| `NEOTOMA_DB_MAX_RETIRED_WORKERS`               | How many retired readers (see `NEOTOMA_DB_STATEMENT_TIMEOUT_MS`) may finish their statements at once. At the cap a timed-out read still returns its timeout error, but its reader stays in the pool, so later reads queue behind it instead of adding threads; a warning names the setting                                                                                                                                                                                                                                                                | `max(4, 2 × NEOTOMA_DB_READER_WORKERS)` |
| `NEOTOMA_DB_ORPHAN_GRACE_MS`                   | How long shutdown (`close()`) waits for a busy reader before stopping it, and the interval of the warning about a retired reader that is still finishing. A retired reader is never stopped on this clock                                                                                                                                                                                                                                                                                                                                                 | `30000`                                 |
| `NEOTOMA_DROP_ORPHAN_ENTITY_FTS`               | `1` drops, at open, the five leftover `entity_fts_*` triggers some older databases carry, which make every snapshot write read the whole `entity_search_fts` table. It removes the leftover full-text triggers and the unused `entity_search_fts` and `entity_fts_rows` tables they maintain (freeing their disk space), and does not change search results. Check with `SELECT type, name FROM sqlite_master WHERE name LIKE 'entity_fts_%' OR name LIKE 'entity_search_fts%'`; it deletes the rows of those tables (derived copies, nothing reads them) | off                                     |
| `NEOTOMA_SCHEMA_REGISTRY_CACHE`                | In-memory cache of active-schema lookups. Set `off` (or `0`, `false`) to read `schema_registry` on every lookup. Writes made by this process are visible at once either way; see [Schema registry §3.2](../subsystems/schema_registry.md#32-active-schema)                                                                                                                                                                                                                                                                                                | on                                      |
| `NEOTOMA_SCHEMA_REGISTRY_CACHE_CHECK_MS`       | How often a cached server re-checks for `schema_registry` writes made by another process on the same file (for example the CLI's `neotoma access set`), so the longest such a write goes unseen. `0` re-checks on every lookup. Values above 60000 are capped at 60000; an unparseable or negative value uses the default                                                                                                                                                                                                                                 | `250`                                   |
| `NEOTOMA_RAW_STORAGE_DIR`                      | Content-addressed source files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `{dataDir}/sources`                     |
| `NEOTOMA_LOGS_DIR` / `NEOTOMA_EVENT_LOG_PATH`  | Log directory and event log file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | under `{dataDir}/logs`                  |
| `NEOTOMA_HOST_URL` / `NEOTOMA_PUBLIC_BASE_URL` | Public URL of this instance                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | auto-discovered or unset                |

### When to opt into `NEOTOMA_DB_BACKEND=libsql`

Stay on the default `sqlite` backend until you have a concrete reason to switch. Switch to `libsql` when **either** of these is true:

- You operate a **hosted, multi-user, or agent-heavy instance** where a single slow query (e.g. a deep-offset paginated query) has been observed to block health checks or other callers — this was the production symptom that motivated the concurrent backend (see `docs/infrastructure/deployment.md` § SQLite concurrency and the multi-writer model).
- You are moving a database file to a **remote sqld/Turso URL** (`NEOTOMA_DB_URL=libsql://...` or `http(s)://...`), which requires the `libsql` backend regardless of load.

Before flipping the variable on an existing database, run `npx tsx scripts/validate_libsql_migration.ts <path-to-db>` — it proves the file adopts safely under libsql (integrity check, per-table row-count parity, snapshot hydration spot check) without mutating the original file.

## Server and ports

| Variable                             | Purpose                                                                                                                                                                                                                                                                                                                   | Default                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `NEOTOMA_HTTP_PORT` (or `HTTP_PORT`) | HTTP API and HTTP MCP port                                                                                                                                                                                                                                                                                                | `3080` dev, `3180` prod                   |
| `NEOTOMA_HTTP_HOST`                  | HTTP listener bind address (explicit opt-in for non-loopback)                                                                                                                                                                                                                                                             | `127.0.0.1`                               |
| `WS_PORT`                            | WebSocket MCP bridge port                                                                                                                                                                                                                                                                                                 | `8280`                                    |
| `NEOTOMA_WS_HOST`                    | WebSocket MCP bridge bind address (explicit opt-in for non-loopback). Prefer `127.0.0.1` for loopback; write an IPv6 loopback bare (`::1`, not `[::1]`, which fails to start with exit 1). `localhost` resolves to a single address family on some hosts (for example IPv6 `::1` only), so IPv4 clients may not reach it. | `127.0.0.1`                               |
| `NEOTOMA_MCP_INSTANCE_SKILL_HINTS`   | Append an `[INSTANCE SKILLS]` section to the MCP instructions listing the instance's enabled graph-stored `skill` rows, so MCP-only clients can discover them. Set `0` or `false` to omit the section entirely.                                                                                                           | on (`0` / `false` disables)               |
| `NEOTOMA_ACCESS_LOG`                 | Per-request access log format: `json`, `dev` or `off`. See [Access log](#access-log)                                                                                                                                                                                                                                      | `json` beyond loopback, `dev` on loopback |
| `NEOTOMA_ACCESS_LOG_FULL_IP`         | Set `1` to log full `client_ip` and `peer_ip` addresses in the `json` access log instead of redacted prefixes. Use it only while tracing a specific client, on a log destination whose retention you control.                                                                                                             | off (redacted prefixes)                   |

The server binds loopback-only by default so a self-hosted install is never reachable from the LAN unless you opt in. Set `NEOTOMA_HTTP_HOST=0.0.0.0` for a Fly/Docker deployment fronted by its own network boundary or auth, or for a tunnel client — see [Deployment Modes](deployment.md). The WebSocket MCP bridge follows the same convention with `NEOTOMA_WS_HOST`: it listens on loopback by default, so a client on another host can reach it only after you set that variable (for example `NEOTOMA_WS_HOST=0.0.0.0` behind a network boundary or auth of your own).

### Access log

The HTTP server writes one access line per request to standard output. `NEOTOMA_ACCESS_LOG` selects the format:

- `json`: one JSON object per line, written when the response finishes.
- `dev`: morgan's compact `dev` format (method, path, status, timing).
- `off`: no access line.

Unset or unrecognised values default to `json` when `NEOTOMA_HTTP_HOST` is beyond loopback and `dev` on a loopback bind.

Each `json` line carries these fields:

| Field                 | Type           | Value                                                                                                                                                                                                                                                                                          |
| --------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ts`                  | string         | Request start, ISO 8601 UTC                                                                                                                                                                                                                                                                    |
| `request_id`          | string         | Server-generated UUID. Returned in the `x-request-id` response header                                                                                                                                                                                                                          |
| `incoming_request_id` | string or null | Caller-supplied `x-request-id` when well formed (8-128 of `A-Za-z0-9._-`); null otherwise. Never used as `request_id`                                                                                                                                                                          |
| `method`              | string         | HTTP method                                                                                                                                                                                                                                                                                    |
| `path`                | string         | Request path without the query string                                                                                                                                                                                                                                                          |
| `query_keys`          | string[]       | Query parameter names, sorted. Values are never logged                                                                                                                                                                                                                                         |
| `status`              | number         | Response status                                                                                                                                                                                                                                                                                |
| `duration_ms`         | number         | Time from request start to response finish                                                                                                                                                                                                                                                     |
| `bytes`               | number or null | Response `Content-Length`; null for streamed or chunked responses                                                                                                                                                                                                                              |
| `user_id`             | string or null | Authenticated user id; null when the request resolved none                                                                                                                                                                                                                                     |
| `auth_method`         | string         | Label the auth middleware recorded (for example `bearer_env`, `session_bearer`, `aauth_admitted`, `guest_capability`); `none` when no auth ran                                                                                                                                                 |
| `agent`               | string or null | Admitted AAuth grant label; null otherwise                                                                                                                                                                                                                                                     |
| `client_ip`           | string or null | Redacted prefix (`a.b.c.x/24`, IPv6 `a:b:c::/48`) unless `NEOTOMA_ACCESS_LOG_FULL_IP=1`. On Fly (`FLY_APP_NAME` set): `fly-client-ip`. When the socket peer is in `NEOTOMA_TRUSTED_PROXY_IPS`: the nearest untrusted `x-forwarded-for` hop, read from the right. Otherwise: the socket address |
| `peer_ip`             | string or null | Connecting socket address, redacted like `client_ip`. Always present, so a supplied header never replaces the real source                                                                                                                                                                      |
| `user_agent`          | string or null | `User-Agent`, truncated to 120 characters                                                                                                                                                                                                                                                      |
| `service`             | string         | `neotoma-api`                                                                                                                                                                                                                                                                                  |
| `health`              | boolean        | True for `/health`, `/ready` and `/ready/storage`. These requests are logged, not skipped                                                                                                                                                                                                      |
| `aborted`             | boolean        | True when the client closed the connection before the response finished; `status` is then not a sent status                                                                                                                                                                                    |

Example (synthetic values, shown indented; the written line is a single line):

```json
{
  "ts": "2026-01-02T03:04:05.678Z",
  "request_id": "3f2a9c1e-0b4d-4e8a-9f61-2c7d5e8a1b90",
  "incoming_request_id": null,
  "method": "POST",
  "path": "/store",
  "query_keys": [],
  "status": 200,
  "duration_ms": 41.27,
  "bytes": 512,
  "user_id": "00000000-0000-0000-0000-000000000001",
  "auth_method": "bearer_env",
  "agent": null,
  "client_ip": "203.0.113.x/24",
  "peer_ip": "192.0.2.x/24",
  "user_agent": "example-client/1.0",
  "service": "neotoma-api",
  "health": false,
  "aborted": false
}
```

Redaction rule: the line never carries request or response bodies, header values other than the truncated user agent, cookie values, tokens, keys or query values. `tests/unit/access_log.test.ts` sends a bearer token, a cookie, a key header and secret-shaped query values and asserts none appear in the line.

The `json` line includes the user id and redacted address prefixes so a hosted log can answer who made a request, from where and when. Apply the hosted log destination's retention to it accordingly, and more strictly when `NEOTOMA_ACCESS_LOG_FULL_IP=1` adds full addresses.

See [Running the Server](running_the_server.md) for transports and processes.

### Read log

The HTTP server writes one `read` line to standard output for each call to a logged read operation (listed below), naming which entities the call returned. A log shipper can keep these lines outside the instance; see [neotoma#1872](https://github.com/markmhendrickson/neotoma/issues/1872) for the in-database read record. The line is written whenever `NEOTOMA_ACCESS_LOG` is not `off`, in both `json` and `dev` modes. There is no separate setting.

Only the HTTP server process writes the line, over REST (`surface: "rest"`) and over MCP served at `/mcp` (`"mcp"`). The stdio MCP transport writes nothing, because its standard output carries the protocol messages. In-process callers of the tool dispatcher (the CLI's local transport and plugins) also write nothing. A CLI command that talks to a server over HTTP is logged there as a `rest` read.

The logged reads are the operations marked `readLog` in `src/shared/contract_mappings.ts`, on both their REST route and their MCP tool: entity query and list, entity detail, snapshot, identifier and signal lookup, contacts at a company, observations, field provenance, relationships and relationship snapshots, related entities, graph neighborhood, timeline, potential duplicates, recent changes (`GET /record_activity`, `list_recent_changes`) and one agent's records (`GET /agents/{key}/records`). The helper reads are also logged: issue status (`POST /issues/status`, its alias `POST /api/issues/status`, and `get_issue_status`), the markdown and HTML renderings of one entity (`GET /entities/{id}/markdown`, `GET /entities/{id}/html`), submission status (`GET /submit/{entity_type}/{entity_id}`, `get_entity_submission_status`) and the submission list (`list_entity_submissions`). An issue status line counts the one issue it names; its messages carry no entity ids. MCP `resources/read` is logged for the resource kinds that return entity records, observations, relationships or timeline events (`READ_RESOURCE_KINDS` in `src/services/read_log.ts`), with `operation` set to `resources/read:<kind>`, for example `resources/read:entity`. Route matching ignores letter case and a trailing slash, as the server's routing does. There is one line per call, not per entity. A failed or refused read also writes a line, with `count: 0`.

The read log covers the general entity read operations and the helper reads named above, not every operation that returns stored data. Every other operation is classified: the reads below are not logged, each with a reason, and writes and operations that return no entity data follow the rule and table after it. `tests/unit/read_log_classification.test.ts` reads this table: it fails when an HTTP operation of any method (declared in `openapi.yaml` or registered in `src/actions.ts`), a read-type MCP tool or an MCP resource kind is not logged, not listed here and not a write or non-read (see below), and when a row here names an operation that no longer exists or is also logged. An MCP tool counts as read-type unless its name starts with a write verb (`store`, `correct`, `create`, `delete`, `restore`, `merge`, `split`, `register`, `update`, `submit`, `add`, `remove`, `sync`, `subscribe`, `unsubscribe`, `resolve`, `publish`, `patch`).

<!-- read-log-exclusions:start -->

| Read                                              | Surface | Reason                                                                                     |
| ------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------ |
| `GET /get_file_url`                               | rest    | Returns a signed file URL, not entity records                                              |
| `GET /health`                                     | rest    | Liveness probe                                                                             |
| `GET /ready`                                      | rest    | Readiness probe                                                                            |
| `GET /ready/storage`                              | rest    | Storage write check                                                                        |
| `GET /openapi.yaml`                               | rest    | API description                                                                            |
| `GET /openapi_actions.yaml`                       | rest    | API description                                                                            |
| `GET /server-info`                                | rest    | Server metadata                                                                            |
| `GET /mcp-interaction-instructions`               | rest    | Agent instruction text                                                                     |
| `GET /me`                                         | rest    | The caller's own session details                                                           |
| `GET /session`                                    | rest    | The caller's own session details                                                           |
| `GET /mcp/oauth/authorize`                        | rest    | OAuth flow step                                                                            |
| `GET /mcp/oauth/status`                           | rest    | OAuth flow step                                                                            |
| `GET /mcp/oauth/connections`                      | rest    | OAuth connection list, not entity records                                                  |
| `GET /mcp/oauth/callback`                         | rest    | OAuth flow step                                                                            |
| `GET /mcp/oauth/key-auth`                         | rest    | OAuth flow step                                                                            |
| `GET /mcp/oauth/local-login`                      | rest    | OAuth flow step                                                                            |
| `GET /mcp/oauth/authorization-details`            | rest    | OAuth flow step                                                                            |
| `GET /mcp/oauth/google/start`                     | rest    | OAuth flow step                                                                            |
| `GET /mcp/oauth/google/callback`                  | rest    | OAuth flow step                                                                            |
| `GET /.well-known/oauth-authorization-server`     | rest    | Discovery metadata                                                                         |
| `GET /.well-known/oauth-protected-resource`       | rest    | Discovery metadata                                                                         |
| `GET /.well-known/oauth-protected-resource/mcp`   | rest    | Discovery metadata                                                                         |
| `GET /.well-known/openid-configuration`           | rest    | Discovery metadata                                                                         |
| `GET /.well-known/mcp/server-card.json`           | rest    | Discovery metadata                                                                         |
| `GET /.well-known/aauth-resource.json`            | rest    | Discovery metadata                                                                         |
| `GET /`                                           | rest    | Landing page                                                                               |
| `GET /favicon.ico`                                | rest    | Static asset                                                                               |
| `GET /robots.txt`                                 | rest    | Static asset                                                                               |
| `GET /sandbox/session`                            | rest    | Sandbox session helper                                                                     |
| `GET /sandbox/terms`                              | rest    | Sandbox terms page                                                                         |
| `GET /sandbox/report/status`                      | rest    | Sandbox report status                                                                      |
| `GET /sources`                                    | rest    | Returns sources, not entity records                                                        |
| `GET /sources/{id}`                               | rest    | Returns a source, not an entity record                                                     |
| `GET /sources/{id}/content`                       | rest    | Returns source content, not entity records                                                 |
| `GET /sources/{id}/relationships`                 | rest    | Returns relationship rows for one source (entity ids, no entity contents); not yet logged  |
| `GET /interpretations`                            | rest    | Returns interpretations, not entity records                                                |
| `GET /recent_conversations`                       | rest    | Returns conversation and message entities as summaries with message text; not yet logged   |
| `GET /recent_conversations/{conversation_id}`     | rest    | Returns one conversation entity and its messages with message text; not yet logged         |
| `GET /conversations/{conversation_id}/turn-index` | rest    | Returns one conversation's turns with message previews and entity ids; not yet logged      |
| `GET /turns`                                      | rest    | Returns conversation turn entities as summaries; not yet logged                            |
| `GET /turns/{turn_key}`                           | rest    | Returns one conversation turn entity with its messages; not yet logged                     |
| `GET /admin/compliance/scorecard`                 | rest    | Compliance counts derived from turn entities, no entity records                            |
| `GET /agents`                                     | rest    | Agent directory built from write provenance, not entity records                            |
| `GET /agents/{key}`                               | rest    | One agent directory entry built from write provenance                                      |
| `GET /agents/grants`                              | rest    | Returns the caller's `agent_grant` entities as grant policy; not yet logged                |
| `GET /agents/grants/{id}`                         | rest    | Returns one `agent_grant` entity as grant policy; not yet logged                           |
| `GET /schemas`                                    | rest    | Schema                                                                                     |
| `GET /schemas/{entity_type}`                      | rest    | Schema                                                                                     |
| `GET /instance-policy`                            | rest    | Policy                                                                                     |
| `GET /access_policies`                            | rest    | Policy                                                                                     |
| `GET /stats`                                      | rest    | Statistics                                                                                 |
| `GET /usage`                                      | rest    | Statistics                                                                                 |
| `GET /events/stream`                              | rest    | Server-sent change notifications for one subscription, not a read result                   |
| `GET /peers`                                      | rest    | Peer configuration                                                                         |
| `GET /peers/{peer_id}`                            | rest    | Peer configuration                                                                         |
| `GET /bundles`                                    | rest    | Bundle configuration                                                                       |
| `GET /bundles/{name}`                             | rest    | Bundle configuration                                                                       |
| `POST /mcp`                                       | rest    | MCP transport; each tool call and resource read is classified by its own name              |
| `POST /analyze_schema_candidates`                 | rest    | Schema analysis                                                                            |
| `POST /audit_undeclared_fragments`                | rest    | Schema analysis                                                                            |
| `POST /get_schema_recommendations`                | rest    | Schema analysis                                                                            |
| `POST /list_relationship_types`                   | rest    | Schema                                                                                     |
| `POST /turn_summary`                              | rest    | Turn status line with counts, not entity records                                           |
| `POST /get_authenticated_user`                    | rest    | The caller's own session details                                                           |
| `POST /health_check_snapshots`                    | rest    | Health statistics                                                                          |
| `POST /list_subscriptions`                        | rest    | Subscription configuration                                                                 |
| `POST /get_subscription_status`                   | rest    | Subscription configuration                                                                 |
| `POST /sync/entities`                             | rest    | Returns entity records to a verified peer of the same instance for sync, not an agent read |
| `retrieve_file_url`                               | mcp     | Returns a signed file URL, not entity records                                              |
| `parse_file`                                      | mcp     | Parses a supplied file; reads no stored records                                            |
| `list_interpretations`                            | mcp     | Returns interpretations, not entity records                                                |
| `get_entity_type_counts`                          | mcp     | Statistics                                                                                 |
| `list_entity_types`                               | mcp     | Schema                                                                                     |
| `list_relationship_types`                         | mcp     | Schema                                                                                     |
| `describe_entity_type`                            | mcp     | Schema                                                                                     |
| `describe_instance_policy`                        | mcp     | Policy                                                                                     |
| `analyze_schema_candidates`                       | mcp     | Schema analysis                                                                            |
| `audit_undeclared_fragments`                      | mcp     | Schema analysis                                                                            |
| `get_schema_recommendations`                      | mcp     | Schema analysis                                                                            |
| `get_authenticated_user`                          | mcp     | The caller's own session details                                                           |
| `get_session_identity`                            | mcp     | The caller's own session details                                                           |
| `health_check_snapshots`                          | mcp     | Health statistics                                                                          |
| `list_subscriptions`                              | mcp     | Subscription configuration                                                                 |
| `get_subscription_status`                         | mcp     | Subscription configuration                                                                 |
| `list_peers`                                      | mcp     | Peer configuration                                                                         |
| `get_peer_status`                                 | mcp     | Peer configuration                                                                         |
| `npm_check_update`                                | mcp     | Package update check                                                                       |
| `neotoma_turn_summary`                            | mcp     | Turn status line with counts, not entity records                                           |
| `manage_bundles`                                  | mcp     | Bundle configuration                                                                       |
| `resources/read:source`                           | mcp     | Returns a source, not an entity record                                                     |
| `resources/read:source_collection`                | mcp     | Returns sources, not entity records                                                        |
| `resources/read:entity_types`                     | mcp     | Schema                                                                                     |
| `resources/read:ui_timeline_widget`               | mcp     | Static widget HTML                                                                         |
| `resources/read:ui_turn_summary_widget`           | mcp     | Static widget HTML                                                                         |

<!-- read-log-exclusions:end -->

Writes and operations that return no entity data are not reads. A `PUT`, `PATCH` or `DELETE` operation is a write. A `POST` operation is a write when the first word of its `operationId`, or for a route `openapi.yaml` does not declare, of its last path segment, is a write verb: the MCP write verbs above plus `revoke`, `suspend`, `batch`, `bulk`, `recompute` and `apply`. The other `POST` operations that are not reads are listed here; the guard fails when a row names an operation that no longer exists or is also logged or excluded.

<!-- read-log-non-reads:start -->

| Operation                                        | Surface | Reason                    |
| ------------------------------------------------ | ------- | ------------------------- |
| `POST /mcp/oauth/initiate`                       | rest    | OAuth flow step           |
| `POST /mcp/oauth/token`                          | rest    | OAuth flow step           |
| `POST /mcp/oauth/key-auth`                       | rest    | OAuth flow step           |
| `POST /mcp/oauth/sign-out`                       | rest    | OAuth flow step           |
| `POST /mcp/oauth/register`                       | rest    | OAuth client registration |
| `POST /auth/dev-signin`                          | rest    | Local sign-in step        |
| `POST /issues/add_message`                       | rest    | Write                     |
| `POST /issues/submit`                            | rest    | Write                     |
| `POST /issues/sync`                              | rest    | Write                     |
| `POST /submit/{entity_type}/{entity_id}/message` | rest    | Write                     |
| `POST /sandbox/session/new`                      | rest    | Sandbox session helper    |
| `POST /sandbox/session/redeem`                   | rest    | Sandbox session helper    |
| `POST /sandbox/session/reset`                    | rest    | Sandbox session helper    |
| `POST /sandbox/report`                           | rest    | Write                     |
| `POST /github/webhook`                           | rest    | Inbound webhook write     |
| `POST /sources/upload`                           | rest    | Write                     |

<!-- read-log-non-reads:end -->

The line never carries entity contents, snapshot fields, search text or query values. A search term is logged only as its length.

| Field          | Type           | Value                                                                                                                          |
| -------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `ts`           | string         | Time the line was written, ISO 8601 UTC                                                                                        |
| `event`        | string         | Always `read`                                                                                                                  |
| `request_id`   | string or null | The access log's `request_id` for the HTTP request carrying the call; null when the access log is not `json`                   |
| `user_id`      | string or null | Authenticated user id                                                                                                          |
| `surface`      | string         | `rest` or `mcp`                                                                                                                |
| `operation`    | string         | REST `operationId` (for example `queryEntities`) or MCP tool name (for example `retrieve_entities`)                            |
| `agent`        | string or null | Admitted AAuth grant label, the same value the access log carries; null otherwise                                              |
| `auth_method`  | string         | The access log's auth label; `none` when none was recorded                                                                     |
| `status`       | string         | `ok`, `refused` (401, 403 or a capability refusal) or `error`                                                                  |
| `http_status`  | number or null | Response status for REST calls; null for MCP                                                                                   |
| `entity_types` | object         | Entity type to number of returned entities of that type, for example `{"task": 3, "issue": 1}`; `{}` when nothing was returned |
| `count`        | number         | Number of distinct entities returned                                                                                           |
| `entity_ids`   | string[]       | Returned entity ids, at most 50                                                                                                |
| `truncated`    | boolean        | True when more than 50 entities were returned                                                                                  |
| `query_length` | number or null | Length of the `search` or `query` argument; null when the call had none                                                        |

An entity counts as returned when the result holds an object with an `entity_type` and an `entity_id`. Ids referenced from inside a returned entity (for example in its snapshot) are not counted.

Example (synthetic values, shown indented; the written line is a single line):

```json
{
  "ts": "2026-01-02T03:04:05.712Z",
  "event": "read",
  "request_id": "3f2a9c1e-0b4d-4e8a-9f61-2c7d5e8a1b90",
  "user_id": "00000000-0000-0000-0000-000000000001",
  "surface": "mcp",
  "operation": "retrieve_entities",
  "agent": "example-agent",
  "auth_method": "aauth_admitted",
  "status": "ok",
  "http_status": null,
  "entity_types": { "task": 2, "issue": 1 },
  "count": 3,
  "entity_ids": [
    "ent_0000000000000000000000a1",
    "ent_0000000000000000000000a2",
    "ent_0000000000000000000000b1"
  ],
  "truncated": false,
  "query_length": 12
}
```

## Auth and access

| Variable                              | Purpose                                                                                                                                                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NEOTOMA_REQUIRE_KEY_FOR_OAUTH`       | Require a key for OAuth connections                                                                                                                                                                                |
| `NEOTOMA_OAUTH_CLIENT_ID`             | MCP OAuth client id (hosted mode)                                                                                                                                                                                  |
| `NEOTOMA_OAUTH_TRUSTED_CALLBACK_URLS` | Comma-separated **exact** callback URLs additionally trusted to receive an authorization code when the authorize request arrives via a tunnel. Empty by default. See below.                                        |
| `NEOTOMA_SANDBOX_MODE`                | Opt into the public hosted-sandbox profile                                                                                                                                                                         |
| `NEOTOMA_ALLOW_SEARCH_INDEXING`      | Explicitly allow search indexing for a private instance with `true`, `1`, `yes`, or `on` (case-insensitive). Default off; blank and unrecognized values stay off. The public sandbox keeps its existing crawler policy. |
| `NEOTOMA_REFUSE_MODE`                 | `warn` or `enforce` when a no-auth, non-loopback topology is detected                                                                                                                                              |
| `NEOTOMA_ENFORCE_AGENT_RETRIEVE`      | `1` enforces the `retrieve` grant scope on entity reads; `audit` only logs what `1` would refuse or narrow. See [Agent grants: retrieve scope](../subsystems/auth.md#agent-grants-retrieve-scope).                 |
| `NEOTOMA_MAX_UPLOAD_BYTES`            | Largest file accepted by `POST /sources/upload`. Default 64 MiB; a set value that is not a positive integer (blank included) refuses uploads. |
| `NEOTOMA_UPLOAD_READ_TIMEOUT_MS`      | How long one upload body may take to arrive before 408. Default 120000; an unusable value keeps the default. |

### Trusted OAuth callback URLs

When an authorize request reaches a local-backend instance over a tunnel, the `redirect_uri` must be on an allowlist, so an authorization code is never handed to a third-party site. Built in are the `cursor:`/`vscode:`/`app:` schemes, localhost and loopback, this instance's own origin, and the ChatGPT and Claude callbacks.

To let a **self-hosted first-party app** complete sign-in against a hosted instance, set its callback URL:

```bash
NEOTOMA_OAUTH_TRUSTED_CALLBACK_URLS=https://app.example.com/auth/callback
```

Several entries are comma-separated. Rules worth knowing before you set it:

- **Exact full URLs, not origins.** The example above authorises `https://app.example.com/auth/callback` and **not** `https://app.example.com/anything-else`. Configure every callback path you need.
- **https only**, unless the host is loopback. A plaintext `http://` entry to any other host is rejected rather than honoured.
- **A bad entry rejects the whole list, and the server will not start.** See below.

#### What the server compares

A redirect is accepted when the request's callback and a configured entry agree on **scheme, host, port and path** — all four. In detail:

| Part               | How it is compared                                                                                                                                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scheme             | Must match. `https` does not authorise its `http` twin.                                                                                                                                                                                                                   |
| Host               | Case-**insensitive**. `APP.EXAMPLE.COM` matches `app.example.com`.                                                                                                                                                                                                        |
| Port               | Must match, but a default port is equivalent to none: `https://app.example.com` = `https://app.example.com:443`.                                                                                                                                                          |
| Path               | Case-**sensitive**. `/Auth/Callback` does **not** match `/auth/callback`. A trailing slash is insignificant in either direction. Dot segments resolve first, so `/auth/callback/../admin` is compared as `/auth/admin`. An encoded slash (`%2F`) is not a path separator. |
| Query and fragment | **Ignored on both sides**, so the usual `?code=...&state=...` callback matches.                                                                                                                                                                                           |
| Userinfo           | Any URL carrying `user:password@` is rejected.                                                                                                                                                                                                                            |

If a redirect is refused, the `400` response names the callback URL the server actually compared (scheme, host and path — query and fragment are stripped) and says how many entries are configured. That is usually enough to tell a near miss — a trailing slash, a port, a case difference — from a typo or an unset variable, without needing server logs.

#### A malformed entry fails the whole list, loudly

If **any** entry cannot be used as a trusted callback URL, the entire list is rejected and **the server fails to start** with an error naming the offending entry by position and value. Entries 1 and 3 do not quietly survive a bad entry 2.

This is deliberate. The friendlier alternative — skip the bad entry, honour the rest — makes the allowlist enforce something other than what you wrote, with no signal that it did: the refusal a dropped entry produces looks exactly like an exact-match miss. A startup failure is noisy, but it happens immediately and before any sign-in is served, rather than surfacing weeks later as an unexplained OAuth failure.

Entries are rejected when they are unparseable, use a scheme other than `https:`/`http:`, are plaintext `http:` to a non-loopback host, or carry `user:password@` userinfo. To recover, either fix the entry the error names, or unset the variable entirely to fall back to the built-in allowlist.

> The variable is `NEOTOMA_OAUTH_TRUSTED_CALLBACK_URLS`. Early planning notes for this feature called it `NEOTOMA_TRUSTED_OAUTH_CALLBACKS`; that name was never implemented and setting it has no effect.

See [Deployment Modes](deployment.md) and [Agent Access Control](agent_access_control.md).

## Encryption

| Variable                                           | Purpose                                       |
| -------------------------------------------------- | --------------------------------------------- |
| `NEOTOMA_ENCRYPTION_ENABLED`                       | Turn on AES-256-GCM at-rest column encryption |
| `NEOTOMA_KEY_FILE_PATH`                            | Path to a 32-byte key file                    |
| `NEOTOMA_MNEMONIC` / `NEOTOMA_MNEMONIC_PASSPHRASE` | BIP-39 mnemonic key source                    |
| `NEOTOMA_LOG_ENCRYPTION_ENABLED`                   | Encrypt the event log                         |
| `NEOTOMA_MCP_TOKEN_ENCRYPTION_KEY`                 | Encrypt stored MCP OAuth tokens               |

See [Encryption and Key Management](encryption.md).

## Search, inspector, and docs

| Variable                                                                                     | Purpose                                                                      |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `OPENAI_API_KEY`                                                                             | Enables semantic vector search (embeddings); keyword search works without it |
| `NEOTOMA_INSPECTOR_DISABLE` / `NEOTOMA_PUBLIC_INSPECTOR_URL` / `NEOTOMA_INSPECTOR_BASE_PATH` | Control the bundled Inspector                                                |
| `NEOTOMA_DOCS_SHOW_INTERNAL`                                                                 | Show `visibility: internal` docs in the in-app `/docs` browser               |

## Limits and mirror

`NEOTOMA_MIRROR_ENABLED`, `NEOTOMA_MIRROR_PATH`, `NEOTOMA_MIRROR_KINDS`, and `NEOTOMA_MIRROR_GIT_ENABLED` control the canonical Markdown mirror (see [the mirror](../subsystems/markdown_mirror.md)). Per-user limits such as max peers and max subscriptions are configurable; see the federation docs.

## Verify

Run `neotoma doctor` to validate the resolved configuration, database, and security posture. For the exhaustive variable list with inline notes, read `.env.example` in the repository root.
