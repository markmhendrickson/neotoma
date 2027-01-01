# Neotoma Error Handling — Error Codes and Propagation

_(Structured Error Envelope and Canonical Error Codes)_

## Local crash record

The server appends JavaScript exit diagnostics to `crash_log.jsonl` in its configured data directory, beside the database. The file is created with mode `0600`. The file itself is never a symbolic link or a hard-linked file (the server refuses to write through either). The data directory is the location the operator configured and is used as configured: if it, or a folder above it, is a link, the record follows it, exactly as the database does. It stops growing at about 256 KiB (roughly 100 crashes; processes that crash at the same moment can each add one record past that): move the file aside to start recording again, and keep the moved file if you are still investigating. The server never reads the file back, rewrites it or removes anything from it.

Each record is one line of JSON: a timestamp, the kind (`unhandled_rejection`, `uncaught_exception`, or `exit`), the process id (`pid`), a `run_id` unique to that process run, the exit code, `after_error` (on `exit` lines), the error type, an operating-system error code when the error has one, source locations from the stack, the server and Node versions, and process uptime. Only a real `Error` is described: a rejection with any other value (an object, a string) records the kind and exit code and nothing from the value. The error type is the nearest built-in type (`TypeError`, `RangeError`, `Error`, and so on), never a name the code assigned. The error code is kept only when it is one the operating system defines (`ENOENT`, `EACCES`, and so on); any other code is application-assigned and is not kept. A source location is written relative to the server's install directory (for example `dist/actions.js:120:15`), and only for a file that exists there; frames from Node itself and from dependencies (anything under `node_modules`) are not recorded, and no machine or user directory name is written.

Each record starts on its own line, so a line left incomplete by a process that was killed mid-write stays a separate line. Read the file line by line and skip any line that does not parse.

To find the latest confirmed process end, take the last `exit` line that parses (unless the file has stopped growing: then newer lines are missing until the file is moved aside). An `exit` line is written whenever a process exits with a non-zero code, so it is the proof that a process ended. Every line carries a `run_id` unique to one process run; match lines to a process by `run_id` only, never by position or timestamp, because lines from processes that crash at the same moment can interleave. An `exit` line with `after_error: true` means that process also wrote a complete error line with the same exit code; the stack on the error line with the same `run_id` is then the best available evidence, but it shows the matching code, not a proven cause. `after_error: false` means that process wrote no complete error line with that code (for example an explicit `process.exit(3)`); that line has no error type and no locations.

An `unhandled_rejection` or `uncaught_exception` line with no `exit` line of the same `run_id` has an unknown outcome: another handler may have dealt with the error and the process carried on, or the process may have been killed before it could write its `exit` line. Do not read such a line as a crash on its own.

An absent file or an empty one does not show that nothing crashed. The record is best effort: it is skipped, without any change to the exit code, when the data directory cannot be written or the record path is a symbolic link, a hard-linked file, a named pipe or already full, and always on a platform that cannot open the path without following links (Windows). A native abort, an out-of-memory kill, or any other end before JavaScript can run leaves no line.

## Envelope Taxonomy

Two envelope shapes exist. Pick the right one and do not mix them.

### 1. Standard envelope

Emitted by `buildErrorEnvelope(code, message, details?)` in `src/actions.ts`. Used for most API errors.

```typescript
interface ErrorEnvelope {
  error_code: string; // e.g., 'INGESTION_INVALID_FILE'
  message: string; // Human-readable description
  details?: Record<string, any>; // Additional context (no PII)
  trace_id?: string; // Distributed tracing ID
  timestamp: string; // ISO 8601
}
```

Wire format: `{ error: ErrorEnvelope }`.

### 2. Resolution envelope (`ERR_STORE_RESOLUTION_FAILED`)

Emitted by the `/store` endpoint when one or more entities fail to resolve during a structured store. Carries per-entity `issues[]` so clients can show each row's failure independently.

```typescript
interface StoreResolutionErrorEnvelope {
  error: {
    code: "ERR_STORE_RESOLUTION_FAILED";
    message: string;
    issues: Array<{
      code: string; // e.g., 'ERR_CANONICAL_NAME_UNRESOLVED', 'ERR_MERGE_REFUSED', 'ERR_CONVERSATION_MESSAGE_ROLE_CONFLICT'
      message: string;
      details?: Record<string, any>;
      // R4 (conversation_entity_collision_fix): `hint` may be a free-form
      // string (legacy shape) OR a structured object carrying both the
      // caller-facing text AND a schema-derived list of identity fields.
      hint?:
        | string
        | {
            text: string;
            required_identity_fields?: {
              entity_type: string;
              required: boolean; // true iff name_collision_policy === "reject"
              any_of_fields: string[]; // single-field canonical rules
              composite_fields: string[][]; // every field in at least one group
            };
          };
    }>;
  };
}
```

The `hint` field carries upgrade guidance that the client can surface verbatim (e.g., "Payload looks like the pre-0.5 `attributes`-nested shape; flatten fields to top level."). Do not concatenate upgrade text into `message`; use `hint`.

When a schema declares `name_collision_policy: "reject"` (R1/R2), a refused resolution emits `issues[].hint` as an object: `text` carries the short, verbatim-surfaceable instruction (e.g. `"Declare \`conversation_id\` on entity_type \"conversation\" to match deterministically."`) and `required_identity_fields`carries the schema-derived field contract the caller can program against without parsing prose. See`RequiredIdentityFields`in`openapi.yaml`and the implementation in`src/services/schema_registry.ts#deriveRequiredIdentityFields`.

### Tightening-change hint obligation

Whenever a change causes a previously-accepted request shape to start returning an `ERR_*` envelope, the **same** change ships a structured `hint` populated with migration text — not a follow-up release, not a post-hoc retrofit.

Concretely:

- A PR that narrows validation (adds `additionalProperties: false`, promotes a field from optional to required, tightens an enum, rejects a nested shape a resolver previously tolerated) MUST populate `hint` on the emitted error alongside the tightening.
- A PR that deprecates an alias or field MUST populate `hint` pointing to the replacement the same release ships.
- The `hint` string is surfaceable to end users verbatim; it contains the upgrade path, not diagnostic jargon. Example: `"Payload looks like the pre-0.5 'attributes'-nested shape; flatten fields to top level."`
- The matching legacy-payload fixture (`tests/contract/legacy_payloads/`) is updated in the same PR: the payload moves from `valid` to `rejected` and the fixture asserts the `hint` string.

The motivating case is the v0.5.0 `attributes`-nested regression: resolver tolerance for `{ entity_type, attributes: {...} }` was removed, the validator started rejecting the shape, but no `hint` shipped and no fixture flagged the tightening. The rule exists so the next tightening cannot repeat that pattern.

Process wiring: the pre-PR checklist in `docs/architecture/change_guardrails_rules.mdc` names this obligation, the release-skill preflight (`.cursor/skills/release/SKILL.md`) surfaces any uncovered tightening into the supplement's "Breaking changes" section, and the legacy-payload corpus (`tests/contract/legacy_payloads/`) fails CI when a payload's outcome flips without a `hint` assertion.

### Picking the right envelope

- Use the **standard envelope** for single-object failures (auth, validation, resource-not-found, DB, ingestion).
- Use the **resolution envelope** only when the error carries multiple per-row issues from a batch operation (currently only `/store`).

### Adding fields

Both envelopes are declared in `openapi.yaml` `components/schemas`. Any new field (including `hint`, `details` sub-keys, new issue codes) follows the OpenAPI contract flow: spec first, regenerate types, populate from server, test at contract level. See `docs/architecture/openapi_contract_flow.md`.

## Canonical Error Codes

### Ingestion Errors

| Code                          | Meaning                 | HTTP | Retry? |
| ----------------------------- | ----------------------- | ---- | ------ |
| `INGESTION_FILE_TOO_LARGE`    | File exceeds size limit | 400  | No     |
| `INGESTION_UNSUPPORTED_TYPE`  | File type not supported | 400  | No     |
| `INGESTION_OCR_FAILED`        | OCR processing failed   | 500  | Yes    |
| `INGESTION_EXTRACTION_FAILED` | Field extraction failed | 500  | No     |

### Auth Errors

| Code                             | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | HTTP       | Retry?                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------- |
| `AUTH_REQUIRED`                  | No token provided                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 401        | No                                                                           |
| `AUTH_INVALID`                   | Invalid token (401), or Ed25519 request signature that does not verify (403)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 401 or 403 | No                                                                           |
| `AUTH_EXPIRED`                   | Token expired                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 401        | No                                                                           |
| `AUTH_SCOPED_READ_NOT_PERMITTED` | A scoped read credential was presented for an operation it may not perform: any write, any route outside the scoped entity and observation reads, an unclassified parameter, field provenance, rendered HTML, or markdown. Until `NEOTOMA_SCOPED_READS_ENABLED=1` (separate from the grant-issuance setting), every scoped request is refused this way. Also returned when a scoped read cannot be decided (an unreadable snapshot, observation fields or safe-field set); the body never echoes the stored data. This refusal applies even when another credential is present. | 403        | No                                                                           |
| `AUTH_SIGNATURE_MALFORMED`       | Ed25519 signed request lacks a usable `Created` or `Nonce`; `details.reason` names the field (docs/subsystems/auth.md § Ed25519 signed requests)                                                                                                                                                                                                                                                                                                                                                                                                                                | 401        | No                                                                           |
| `AUTH_SIGNATURE_STALE`           | Ed25519 signature valid but its `Created` timestamp is more than 60 seconds from the server clock                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 401        | No                                                                           |
| `AUTH_SIGNATURE_REPLAYED`        | Ed25519 signature nonce already used by this key inside the window                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 401        | No                                                                           |
| `AUTH_SIGNATURE_UNVERIFIABLE`    | Nonce record full, so reuse could not be checked; the request is refused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 503        | Yes (after `Retry-After`)                                                    |
| `FORBIDDEN`                      | Insufficient permissions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 403        | No                                                                           |
| `GUEST_TOKEN_INVALID`            | Guest link is unknown, malformed, expired, revoked or deleted, or was sent to a route that does not accept links. The cause is deliberately not reported.                                                                                                                                                                                                                                                                                                                                                                                                                       | 401        | No (get a new link; for a rendered page, call `publish_rendered_page` again) |
| `GUEST_TOKEN_SCOPE`              | A valid guest link was presented for an item it does not cover                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 403        | No (get a link for that item)                                                |
| `ADMISSION_UNAVAILABLE`          | The request carried a verified AAuth signature and no Bearer token, and the server could not look up the agent's grant (for example a busy or timed-out database read). The request is refused, not admitted. Sent with a `Retry-After` header; `details.retry_after_seconds` carries the same value. MCP `/mcp` answers the same 503 with JSON-RPC error `-32001` (shared with the other `/mcp` auth errors) and `data.error_code: "ADMISSION_UNAVAILABLE"`.                                                                                                                   | 503        | Yes (retry the request unchanged)                                            |

`ADMISSION_UNAVAILABLE` exists so a transient grant-lookup failure is not reported as `AUTH_REQUIRED` "Missing Bearer token": the caller's credential may be fine, the server just could not check it. A signed request with no matching grant, and an unsigned request, still get `AUTH_REQUIRED`. The admission reason for this case is `lookup_failed` (reported as `aauth.admission_reason` by `GET /session`).

`GUEST_TOKEN_INVALID` and `GUEST_TOKEN_SCOPE` are separate from `AUTH_INVALID`, `AUTH_EXPIRED` and `FORBIDDEN` because the person holding the link has no credential to refresh or permission to request: they need a new link from whoever shared it. The message text is the same for every cause of `GUEST_TOKEN_INVALID`.

### Database Errors

| Code                      | Meaning                                                                                                                                                                                                                                                                                                                                                                                              | HTTP | Retry? |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------ |
| `DB_CONNECTION_FAILED`    | Cannot connect to DB                                                                                                                                                                                                                                                                                                                                                                                 | 503  | Yes    |
| `READ_UNAVAILABLE`        | A database read timed out or its reader was unavailable; sent with `Retry-After`. Also sent on any authenticated route, writes included, when the credential lookup itself cannot complete; the request was not run, so retrying is safe. On `/mcp` it arrives as a JSON-RPC error (`-32001`) with `error_code` and `retry_after_seconds` in `error.data`, like the other `/mcp` admission refusals. | 503  | Yes    |
| `DB_QUERY_FAILED`         | Query execution failed                                                                                                                                                                                                                                                                                                                                                                               | 500  | Yes    |
| `DB_CONSTRAINT_VIOLATION` | Unique constraint violated                                                                                                                                                                                                                                                                                                                                                                           | 409  | No     |

For MCP `retrieve_entity_snapshot`, `list_observations`, `list_relationships`, `get_relationship_snapshot`, `retrieve_entities`, `retrieve_related_entities`, and `retrieve_graph_neighborhood` (entity nodes), an unavailable read returns an error result whose text carries `READ_UNAVAILABLE`, whether classification came from the error code or a recognized timeout message. An MCP-side retry hint is planned separately.

### Validation Errors

| Code                        | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | HTTP      | Retry?                     |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | -------------------------- |
| `VALIDATION_MISSING_FIELD`  | Required field missing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 400       | No                         |
| `VALIDATION_INVALID_FORMAT` | Invalid field format                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 400       | No                         |
| `ERR_UNKNOWN_FIELD`         | Request body contained a top-level field not declared by the operation's closed schema (`additionalProperties: false`). `details` carries `unknown_fields`, `json_paths`, `allowed_fields`, and `operation`.                                                                                                                                                                                                                                                                                                                        | 400       | No                         |
| `CURSOR_OFFSET_CONFLICT`    | CLI-only (`neotoma entities list`): `--cursor` and `--offset` were both supplied explicitly. They are mutually exclusive ways to state where a page starts, so the CLI rejects the pair rather than silently dropping one. Surfaced as `hint.code` in `--json` output. The equivalent server-side rejection is `VALIDATION_INVALID_FORMAT`.                                                                                                                                                                                         | n/a (CLI) | No                         |
| `INVALID_CURSOR`            | Pagination `cursor` is malformed, carries an unsupported version, or was minted under a different `sort_order` than the current request (#1943). `details` carries `code`, `message`, and a flat `hint`. Not retryable with the same token: drop the cursor and restart the walk from the first page.                                                                                                                                                                                                                               | 400       | No                         |
| `ERR_CURSOR_COMBINATION`    | A `cursor` was paired with a parameter whose query shape cannot honour a keyset seek: a non-zero `offset`, a non-default `sort_by`, `search`, or `published`/`snapshot_filters` (#1943). Distinct from the tightenings below — these combinations were never valid, so this is a coherence guard, not a migration. Surfaced as the issue's `params.code` (REST: lifted to `details.hint`; MCP: on the error `data`). The `hint` names the way out — drop the conflicting parameter, or page that query shape with `offset` instead. | 400       | No                         |
| `INVALID_QUERY_FIELD`       | A filter, sort, identifier match or transaction precondition named a signing-secret field (`webhook_secret`, `shared_secret`). `details` carries `field` and `hint`; MCP: invalid-params error with the same data.                                                                                                                                                                                                                                                                                                                  | 400       | No; query on another field |
| `SOURCE_CONTENT_WITHHELD`   | `GET /sources/{id}/content` for a source that holds a signing-secret field, on a record of any type, and is not a recognized plain file upload. Stored files are served unaltered or not at all; read the entities instead. Recognized file uploads are not affected.                                                                                                                                                                                                                                                               | 403       | No                         |

### Resource Errors

| Code                 | Meaning            | HTTP | Retry? |
| -------------------- | ------------------ | ---- | ------ |
| `RESOURCE_NOT_FOUND` | Resource not found | 404  | No     |

### Correction / Concurrency Errors

Waxwing ADR (`ent_4b41bb83a4faf4428a73bfc8`, "Prevent lost updates when concurrent sessions refresh session_digest workboards"). The conflict codes are additive, optional preconditions — a caller that never supplies the version field never sees them. The validation codes fail closed before any observation is written.
| Code | Meaning | HTTP | Retry? |
|------|---------|------|--------|
| `ERR_FIELD_VERSION_CONFLICT` | `/correct` was called with an `expected_version` that no longer matches the entity's current opaque `entity_version` (and `overwrite` was not set). The token includes the append-only observation count, so it changes for every committed observation even when two writes share a millisecond timestamp. No observation was written. `details` carries `entity_id`, `field`, `stored_version`, `expected_version`. Entity-scoped: any field changing trips it, not just the one being corrected. | 409 | Yes, with a fresh `entity_version` as `expected_version` |
| `ERR_IDEMPOTENCY_MISMATCH` | A correction or keyed-item patch reused an already committed `idempotency_key` with a different canonical request payload. The original committed result remains authoritative and no new observation is written. | 400 | No; use a new key for a distinct payload |
| `ERR_STORE_WRITE_INCOMPLETE` | An `idempotency_key` was replayed whose original write did not finish, and the request carries an `interpretation`, so the write cannot be resumed under that key: a fresh interpretation run would change every observation id. Over HTTP `/store` it is a 409 whose `details` carry `source_id`, `entities_requested`, `entities_written`, `missing_entity_indexes` and `hint`; over MCP `store` it is an invalid-params error with the same summary under `data`, and there is no HTTP status. The original request's relationships were not written: recreate them by entity id, looking each id up by the entity's identifying fields (the error does not return ids). Requests without an `interpretation` never see this code; a replay of an unfinished write resumes it instead (see `docs/architecture/idempotence_pattern.md` § Store write completion). | 409 (HTTP only) | No; resend only the entities named in `details.missing_entity_indexes` under a new key. Resending the full payload writes a second set of observations to the entities already written |
| `ERR_ENTITY_TYPE_MISMATCH` | `/correct` was called with an `entity_type` that differs from the target entity's authoritative stored type. The shared correction service refuses before writing, so a decoy unprotected type cannot weaken capability or protected-type enforcement. | 400 | No; correct the request type |
| `ERR_INVALID_ENTITY_TYPE` | A structured `store` entity does not carry an `entity_type` that is a non-empty string (missing, blank, non-string, or the `type` shortcut instead), or an interpretation entity declares a type in `entity_type` or `type` that is not a string. Refused on REST and MCP alike, for every caller kind, before anything is written. REST: 400 with `hint`; MCP: invalid-params error with the same code and `hint` under `data`. | 400 | No; give each entity an `entity_type` string |
| `ERR_ARRAY_ITEM_CONFLICT` | `patch_array_item` was called with an `expected_item_version` that no longer matches the stored item's content-hash version (or the item does not exist yet, when the caller expected it to). No observation was written. `details` carries `entity_id`, `field`, `key_field`, `key_value`, `current_item`, `current_item_version`, `expected_item_version` — enough to retry without a second read. | 409 | Yes, with the fresh `current_item_version` |
| `ERR_ARRAY_ITEM_POLICY_REQUIRED` | `patch_array_item` targeted a field that is not an array with an active `merge_array_by_key` policy and declared `key_field`. The operation refuses rather than silently falling back to whole-field last-write semantics. | 400 | No; register or update the keyed reducer policy first |
| `ERR_ARRAY_ITEM_KEY_FIELD_MISMATCH` | The request's `key_field` differs from the active schema's declared key for the field. No observation was written. | 400 | No; use the declared key field |
| `ERR_ARRAY_ITEM_ENTITY_TYPE_MISMATCH` | The request's `entity_type` differs from the target entity's stored type. The stored type, not caller input, is used for authorization checks. No observation was written. | 400 | No; correct the request type |
| `ERR_GUEST_TOKEN_ORIGINAL_STALE` | `POST /guest-access-tokens/{id}/revoke`: `expected_observation_id` does not name a complete, unrevoked original record of this token. No observation was written. | 409 | No; read the token's observations and send the id of its original grant record |
| `ERR_GUEST_TOKEN_IDEMPOTENCY_CONFLICT` | `POST /guest-access-tokens/{id}/revoke`: the `idempotency_key` already committed a revocation for a different token or original record. The committed revocation is unchanged and no observation was written. | 409 | No; use a new key for a different request |
| `ERR_GUEST_TOKEN_HISTORY_UNREADABLE` | `POST /guest-access-tokens/{id}/revoke`: a record on the token cannot be read, names a different token hash, or carries an unreadable revocation time, so the token's state cannot be determined. The guest token is refused in the same case. No observation was written. | 409 | No; repair or remove the unreadable record first |

### MCP Transport Errors (`POST /mcp`)

These ride in a JSON-RPC error's `error.data` (`{ error_code, message, hint, details? }`), not the standard envelope, because `/mcp` answers in JSON-RPC. The JSON-RPC `error.code` is listed alongside. None of them repeats a header value or a credential.
| Code | Meaning | HTTP | Retry? |
|------|---------|------|--------|
| `MCP_HEADER_VALUE_REJECTED` | `Mcp-Method` or `Mcp-Name` carried a value shaped like a credential or personal data, or not shaped like a JSON-RPC method, tool/prompt name or served resource URI (`neotoma://`, `ui://`). JSON-RPC `-32020`. Applies to both protocol eras. `details` carries `header` and `reason` (`credential_shaped`, `personal_data_shaped`, `malformed`); `hint` says to send only the method and name, or omit the header. | 400 | No |
| `MCP_HEADER_MISMATCH` | 2026-07-28 request: `MCP-Protocol-Version`, `Mcp-Method` or `Mcp-Name` is missing or does not equal the `_meta` version, JSON-RPC method or target name. JSON-RPC `-32020`. `hint` names the headers to mirror. | 400 | No |
| `MCP_REQUEST_META_INVALID` | 2026-07-28 request: `params._meta` lacks the protocol version or client capabilities. JSON-RPC `-32602`. `hint`: send them on every request, or send `initialize` to use 2025-11-25. | 400 | No |
| `MCP_UNSUPPORTED_PROTOCOL_VERSION` | 2026-07-28 request names a protocol version this server does not serve statelessly. JSON-RPC `-32022`. `data` also carries `supported` and, for a plain revision date, `requested`. | 400 | No |
| `MCP_AUTH_CONNECTION_INVALID` | 2026-07-28 request: the connection id is unknown, expired or revoked. Returned before any method runs, with `WWW-Authenticate: Bearer ... error="invalid_token"`. JSON-RPC `-32001`. `hint`: remove `X-Connection-Id` and connect again. | 401 | No |
| `MCP_AUTH_UNRESOLVED` | 2026-07-28 request: the credential passed the `/mcp` gate but could not be resolved to a user (for example an OAuth lookup failure). JSON-RPC `-32001`. | 401 | Yes |

## Error Propagation

Errors propagate **up** the layer stack:

```
Domain throws → Application catches → Application returns ErrorEnvelope → UI displays
```

```typescript
// Domain layer
async function extractFields(text: string): Promise<Fields> {
  if (!text) {
    throw new ExtractionError("EXTRACTION_FAILED", "Empty text");
  }
  // ...
}
// Application layer
async function ingestFile(file: File): Promise<Result<Record, ErrorEnvelope>> {
  try {
    const fields = await extractFields(text);
    // ...
  } catch (error) {
    if (error instanceof ExtractionError) {
      return {
        error: {
          error_code: error.code,
          message: error.message,
          timestamp: new Date().toISOString(),
        },
      };
    }
    throw error; // Unexpected error
  }
}
```

## Agent Instructions

Load when implementing error handling, defining new error types, or debugging failures.
Required co-loaded: `docs/architecture/architecture.md`, `docs/subsystems/privacy.md`
Constraints:

- MUST use ErrorEnvelope structure
- MUST NOT include PII in error messages
- MUST distinguish transient vs permanent errors
- MUST include trace_id for debugging
