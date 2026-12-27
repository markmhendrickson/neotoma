---
path: /peer-sync
locale: en
page_title: Peer sync
shell: detail
translation_status: canonical
nav_group: reference
nav_order: 60
---

Peer sync lets two explicit Neotoma instances exchange selected entity state without a central hub. Each side stores immutable sync-originated observations and the reducer computes snapshots locally, so peers stay independent stores of truth that converge through signed webhooks. Available since v0.12.0.

Use peer sync when:

<ul className="list-none pl-0 space-y-2 mb-6">
  <li className="text-[15px] leading-7 text-muted-foreground">
    A team operator wants to mirror selected entity types (issues, product feedback, runbook notes) from a personal instance to a shared "central" instance.
  </li>
  <li className="text-[15px] leading-7 text-muted-foreground">
    Two self-hosted instances need to stay in step without a hosted broker.
  </li>
  <li className="text-[15px] leading-7 text-muted-foreground">
    A hosted operator instance wants to receive guest-tagged entities from many personal instances over a signed webhook.
  </li>
</ul>

## MCP tools

- `add_peer({ peer_id, peer_name, peer_url, direction, entity_types, sync_scope?, auth_method, ... })` — registers a remote instance. Returns a generated `shared_secret` when `auth_method: "shared_secret"` and no secret is provided. The secret is shown once when the peer is created and is not returned by later reads. Save it then; to set a new one, correct `shared_secret` on the `peer_config` entity on both instances.
- `list_peers()` — enumerates registered peers and their `last_sync_at`.
- `get_peer_status({ peer_id })` — peer snapshot plus `remote_health` (a `/health` probe and a semver compatibility verdict, the same gate the `neotoma compat` CLI uses).
- `remove_peer({ peer_id })` — deactivates a peer.
- `sync_peer({ peer_id, limit? })` — bounded outbound batch (default 200, max 500). Requires `NEOTOMA_PUBLIC_BASE_URL` and `NEOTOMA_LOCAL_PEER_ID`.
- `resolve_sync_conflict({ entity_id, strategy, sender_peer_url?, guest_access_token? })` — `prefer_remote` re-fetches the remote snapshot; `prefer_local` retains local state; `manual` flags the entity for operator review.

## HTTP routes

<TableScrollWrapper className={DOC_TABLE_SCROLL_OUTER_CLASS}>
  <table className="w-full text-[14px] leading-6 border-collapse md:rounded-lg md:overflow-hidden md:border md:border-border">
    <thead>
      <tr className="border-b border-border">
        <th className="px-4 py-3 text-left font-semibold text-foreground bg-muted w-[8ch]">Method</th>
        <th className="px-4 py-3 text-left font-semibold text-foreground bg-muted">Path</th>
        <th className="px-4 py-3 text-left font-semibold text-foreground bg-muted">Purpose</th>
      </tr>
    </thead>
    <tbody>
      <tr className="border-b border-border hover:bg-muted/50 transition-colors">
        <td className="px-4 py-3 align-top"><code>GET</code></td>
        <td className="px-4 py-3 align-top"><code>/peers/{"{peer_id}"}</code></td>
        <td className="px-4 py-3 align-top text-muted-foreground">Snapshot + <code>remote_health</code>.</td>
      </tr>
      <tr className="border-b border-border hover:bg-muted/50 transition-colors">
        <td className="px-4 py-3 align-top"><code>POST</code></td>
        <td className="px-4 py-3 align-top"><code>/peers</code></td>
        <td className="px-4 py-3 align-top text-muted-foreground">Add peer.</td>
      </tr>
      <tr className="border-b border-border hover:bg-muted/50 transition-colors">
        <td className="px-4 py-3 align-top"><code>POST</code></td>
        <td className="px-4 py-3 align-top"><code>/peers/{"{peer_id}"}/sync</code></td>
        <td className="px-4 py-3 align-top text-muted-foreground">Bounded outbound batch.</td>
      </tr>
      <tr className="border-b border-border hover:bg-muted/50 transition-colors">
        <td className="px-4 py-3 align-top"><code>POST</code></td>
        <td className="px-4 py-3 align-top"><code>/sync/webhook</code></td>
        <td className="px-4 py-3 align-top text-muted-foreground">Inbound signed notification (HMAC <code>X-Neotoma-Sync-Signature-256</code> or AAuth).</td>
      </tr>
      <tr className="hover:bg-muted/50 transition-colors">
        <td className="px-4 py-3 align-top"><code>POST</code></td>
        <td className="px-4 py-3 align-top"><code>/peers/resolve_sync_conflict</code></td>
        <td className="px-4 py-3 align-top text-muted-foreground">Strategy-based conflict resolution.</td>
      </tr>
    </tbody>
  </table>
</TableScrollWrapper>

## Environment

- `NEOTOMA_PUBLIC_BASE_URL` — public base URL of this API (no trailing slash). Used as `sender_peer_url` on outbound sync so the peer can fetch entity snapshots back.
- `NEOTOMA_LOCAL_PEER_ID` — stable id this instance presents as `sender_peer_id`. Must match the value the peer recorded as their `peer_id` for you.
- `NEOTOMA_HOSTED_MODE` — controls the outbound host guard for hosted / multi-tenant deployments. When `NEOTOMA_HOSTED_MODE` is unset, the guard follows the HTTP bind host: it is off for a loopback-only bind (the default `127.0.0.1`, `localhost`, `::1`) and on for any other `NEOTOMA_HTTP_HOST` (for example `0.0.0.0`). A non-loopback bind always enforces, whatever `NEOTOMA_HOSTED_MODE` says. The flag can only force enforcement on for a loopback bind: `1` / `true` / `yes` (or any unrecognised value) turns it on there, and `0` / `false` / `no` / `off` leave the loopback default (off) unchanged. Hosted / multi-tenant deployments MUST set `NEOTOMA_HOSTED_MODE=1`: a multi-tenant server bound to `127.0.0.1` behind a tunnel or reverse proxy is not covered by the bind-host rule, so the flag is required there. When the guard is on, the inbound webhook handler rejects any `sender_peer_url` whose host is a private, loopback, or link-local address or a local name. This blocks a hostile peer from naming `http://127.0.0.1` to coerce snapshot fetches against the host's loopback.

## Example

Register a peer and run a bounded outbound sync:

```bash
# On the personal instance
neotoma peers add \
  --peer-id central \
  --name "Team Central" \
  --url https://central.example.com \
  --types issue,product_feedback \
  --target-user-id <central_user_uuid>

neotoma peers status central
neotoma peers sync central
```

The personal instance batches up to 200 changed observations (default `limit`), POSTs them to `https://central.example.com/sync/webhook` with `X-Neotoma-Sync-Signature-256`, and writes the resulting `last_sync_at` watermark back to its own `peer_config` row. Replays of the same signed payload are deduplicated by idempotency key so a flaky network does not produce duplicate observations.

`issue` is a governance entity type, so the central instance refuses issues from this peer until its operator accepts them. On the central instance, correct the `peer_config` that describes the personal instance:

```bash
neotoma corrections create <peer_config_entity_id> \
  --entity-type peer_config \
  --field-name accept_governance_entity_types \
  --corrected-value '["issue"]'
```

If the personal instance also pulls issues back from central, run the same correction there on its `central` peer. `product_feedback` needs no opt-in. Until then, central answers each issue delivery with `403 SYNC_ENTITY_TYPE_REFUSED` and a pull counts issue rows as `refused`.

## Selective sync

Set `sync_scope: "tagged"` on the peer and stamp eligible entities with `sync_peers: ["central"]`. Only those entities are delivered:

```json
{
  "entity_type": "issue",
  "title": "Reset MCP token after rotation",
  "sync_peers": ["central"]
}
```

## Loop prevention via subscriptions

For steady-state propagation, create a substrate [subscription](/subscriptions) with `sync_peer_id: "central"`. The bridge skips events whose `source_peer_id` matches the destination, so replicated rows do not bounce back. Replicated writes carry `observation_source: "sync"` and rank below local sources in the reducer's default tie-breaking.

## Full reference

[`docs/subsystems/peer_sync.md`](https://github.com/markmhendrickson/neotoma/blob/main/docs/subsystems/peer_sync.md) covers the full inbound / outbound paths (`sync_webhook_inbound.ts`, `sync_webhook_outbound.ts`, `peer_sync_batch.ts`, `full_sync.ts`, `conflict_resolver.ts`), the semver compatibility rules in `src/semver_compat.ts`, and the seeded `peer_config` schema.

See [substrate subscriptions](/subscriptions), [security hardening](/security-hardening), [API reference](/api), and [MCP reference](/mcp).
.
