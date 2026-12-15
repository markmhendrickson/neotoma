Neotoma v0.33.0 limits guest share links to the current view of a record, lets operators preview agent read limits before enforcing them, and makes failed Claude Code plugin writes visible.

## Highlights

- **Share links show the current record and nothing else.** A guest link now reads only `GET /entities/:id` and `GET /entities/:id/html`; the observation and relationship lists answer `403 GUEST_TOKEN_SCOPE`.
- **See what agent read limits would block before turning them on.** `NEOTOMA_ENFORCE_AGENT_RETRIEVE=audit` logs each read that enforcement would refuse or narrow, and changes no response.
- **Agents with limited grants can list relationships, timelines and recent changes.** With enforcement on, these lists are narrowed to the grant's types instead of refused, and the response carries `narrowed_by_capability: true`.
- **Claude Code plugin recording failures are visible.** The plugin (0.1.2) warns once per session when a write fails, and `tool_invocation` records now carry `invoked_at`.

## Behavior changes

- **file_path follows where the server listens.** Only `true`, `1`, `yes`, or `on` in `NEOTOMA_FILESYSTEM_LOCAL` select local file handling; other nonblank values do not. Blank values use listener and environment defaults. REST and MCP provide a structured hint when file_path cannot be used.
- **CLI store follows the server's file_path response.** With a local base URL, `neotoma store --file-path` retries with file_content and mime_type when the server asks for bytes. Reference storage reports the error and hint.

- **Guest share links serve the current view only.**
  - Who: anyone who calls the API with a guest link (`access_token` or Bearer), or with a signed identity that has no matching grant.
  - Now: `GET /entities/:id/observations` and `GET /entities/:id/relationships` answer a guest with `403 GUEST_TOKEN_SCOPE` under every access mode, whether or not the record exists. An invalid link still gets `401 GUEST_TOKEN_INVALID`. An admitted agent that also presents a guest link is judged as a guest on these lists.
  - Unchanged: the record and its HTML page, owner reads, admitted agents that present no guest link, and the issue, subscription and event-stream routes.
  - Migration: see Breaking changes.

- **Limited agent grants: lists are narrowed instead of refused.**
  - Who: instances that run with `NEOTOMA_ENFORCE_AGENT_RETRIEVE=1` and give an agent a type-limited `retrieve` grant. The setting is off by default.
  - Before: relationship lists, the timeline and recent changes were refused with `403 capability_denied` unless the grant held `"*"`.
  - After: they return only what the grant's types allow, in REST, MCP tools and MCP resources. A relationship needs both endpoints to be of an allowed type. An event or change row needs its entity to be. Rows that cannot be resolved to an allowed type are left out. Counts and pages describe the narrowed rows. `GET /timeline/:id` checks the type of the event's entity.
  - Unchanged: a grant with no `retrieve` entry is still refused, a `"*"` grant reads everything, and callers without a grant are not limited.
  - Review grants before upgrading if you relied on these lists being refused: a type-limited agent can now read the parts its types cover.

## Runtime and operations

- **Audit mode for agent read limits.** `NEOTOMA_ENFORCE_AGENT_RETRIEVE` now accepts `audit` as well as `1`. Each read that enforcement would refuse or narrow writes one `retrieve_scope_audit` log line with the agent label, the operation, the MCP tool, the outcome (`would_refuse` or `would_narrow`) and the type names. Lines never hold record ids, field values or query text. Repeats within 60 seconds are folded into a count. Audit never fails a read.
- **Startup log line.** The server logs its mode once (`retrieve_scope_mode`: `off`, `audit` or `enforce`). A value that is set but not recognised is treated as `off` and logs one warning.
- **Run label.** A caller may send an `x-neotoma-run-id` header (letters, digits, dash, underscore and dot, up to 64 characters) to label its audit lines. It is a log label only: it is not stored and does not affect access.

## API surface & contracts

- New optional response field `narrowed_by_capability` on `GET /entities/{id}/relationships`, `GET /record_activity`, `GET /relationships`, `GET /timeline` and `POST /list_relationships`. It appears only when the list was narrowed.
- `openapi.yaml` now describes the guest refusal on the two per-entity lists.
- `npm run openapi:bc-diff` reports no breaking schema changes. It does not detect the guest access change, which is listed under Breaking changes.

## Agent-facing instruction changes (ship to every client)

- New rule in `docs/developer/mcp/instructions.md`: a list carrying `narrowed_by_capability: true` may be narrowed to the types the agent may read, so an empty result does not mean the record does not exist.

## Plugin / hooks / SDK changes

Claude Code plugin 0.1.2:

- `tool_invocation` records now carry `invoked_at`, and `tool_invocation_failure` records carry `observed_at`. Both are required by their schemas. Without `invoked_at`, calls in one turn could not be told apart.
- A failed write shows one warning per session, naming the failure class and HTTP status only. Hooks still never block the agent and never retry.
- The plugin says once per session when `NEOTOMA_BASE_URL` or `NEOTOMA_TOKEN` is not set, or when its bundled client cannot be imported. The notice also appears for a local server that needs neither.
- Session start warns when recent writes have been failing. `NEOTOMA_LOG_LEVEL=error` or `silent` hides all of these notices.

## Tests and validation

- New tests cover the guest rule, audit mode, the narrowed lists, the run label and the plugin notices.
- The plugin hook tests now run in the `baseline` CI lane.

## Security hardening

The diff classifier marked this release sensitive (`src/actions.ts`, `src/middleware/`, `openapi.yaml`).

- **Guest reads are narrower.** Surface: the two per-entity lists. The refusal runs before any record lookup, so the answer does not reveal whether a record exists. A regression would let a share link read beyond the current view. `tests/security/guest_current_view_only.test.ts` and `tests/security/guest_entity_list_reads.test.ts` catch it. Operator action: upgrade to v0.33.0 if you share records by guest link.
- **Limited agent grants read more lists.** Surface: relationship, timeline and recent-change lists, only with `NEOTOMA_ENFORCE_AGENT_RETRIEVE=1`. A regression would show an agent rows outside its types. `tests/integration/agent_retrieve_capability_lists.test.ts` covers this. Operator action: review type-limited grants.

Review: `docs/releases/in_progress/v0.33.0/security_review.md`. The deployed probe report will be `docs/releases/in_progress/v0.33.0/post_deploy_security_probes.md`. No advisory is opened or referenced.

## Breaking changes

- **file_path requires a local server listener or an explicit local setting.** Requests that use file_path when the server does not listen on loopback return `ERR_FILE_PATH_IS_SERVER_LOCAL` with a structured hint. Send file_content with mime_type and source_storage "inline" instead.

- **Guest links can no longer list observations or relationships.** `GET /entities/:id/observations` and `GET /entities/:id/relationships` return `403 GUEST_TOKEN_SCOPE` to a guest. The message suggests asking the sender for another link, but no guest link opens these lists. Read the record with `GET /entities/:id` or `GET /entities/:id/html`. An integration that needs the lists must use the owner's credentials or an admitted agent grant.
