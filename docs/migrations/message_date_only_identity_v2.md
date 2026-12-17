# Message date-only identity v2.0

`message` v2.0 keeps the existing ordered `(thread_id, sender, sent_at)` and
`(sender, sent_at)` rules. When `sent_at` is an ISO date without a time, both
rules append a SHA-256 digest of `body`. Repeated imports of the same body
resolve to the same entity. A date-only message without a nonblank body is
refused because its identity is incomplete. Full timestamps keep their v1.0
identity.

## Activation and existing data

The built-in v2.0 definition is available for registration. Existing active
v1.0 registrations are preserved by the normal schema seeder; activating v2.0
is an explicit schema upgrade. The old schema and observations remain intact.

Activate with MCP `register_schema`, passing the complete built-in `message`
v2.0 `schema_definition` and `reducer_config`, `schema_version: "2.0"`, and
`activate: true`. Read back `describe_entity_type("message")` and confirm
version 2.0 and `date_only_identity_digest` before re-importing. The CLI
`schemas register --schema` accepts field definitions only, so it cannot
register this complete identity declaration.

For a source previously imported under v1.0, re-submit each original message
as a new v2.0 observation after activation. In particular, if two bodies were
collapsed into one old entity, submit both original message payloads
separately. This creates deterministic v2.0 entity IDs without editing the
old observations or source. Inspect the new entities and their bodies before
retiring or relating the legacy entity. Re-imports under v2.0 use the body
digest and do not create another entity for the same message.

The upgrade does not automatically re-key old entities or move their
relationships; consumers that hold an old entity ID continue to reference
that legacy record until their owner chooses to reconcile it.
