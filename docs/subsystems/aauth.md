# AAuth

## Purpose

Defines **AAuth** — Neotoma's mechanism for cryptographically verifiable
*agent identity* on every write. AAuth lives alongside (not in place of)
Neotoma's human user authentication: where `user_id` answers "whose data
is this?", AAuth answers "which agent wrote it?". The pair is stamped
onto every observation, relationship, source, interpretation, and
timeline event.

This document is the canonical hub for the AAuth wire format, signature
verification middleware, and trust-tier derivation. It is the upstream
spec for the verifier in `src/middleware/aauth_verify.ts`, the agent-
identity resolution in `src/crypto/agent_identity.ts`, and the
attribution policy seam in `src/services/attribution_policy.ts`.

## Scope

Covers:

- The AAuth wire format (RFC 9421 HTTP Message Signatures + the
  `aa-agent+jwt` agent token).
- Signature verification rules (which fields are covered, how the
  authority is resolved, replay protection).
- The trust-tier contract and the derivation cascade across AAuth,
  attestation, operator allowlists, and the `clientInfo` / HTTP
  fallback channels.
- Per-request precedence between AAuth, `clientInfo`, HTTP fallback
  headers, and OAuth connection ids.
- Operator policy knobs (`NEOTOMA_ATTRIBUTION_POLICY`,
  `NEOTOMA_MIN_ATTRIBUTION_TIER`, `NEOTOMA_ATTRIBUTION_POLICY_JSON`).
- The diagnostic surface on `GET /session` and the
  `attribution_decision` structured log.

Does NOT cover (linked specs do):

- Cryptographic attestation envelopes and per-format verifiers — see
  [`docs/subsystems/aauth_attestation.md`](./aauth_attestation.md).
- CLI-side keypair generation, hardware backends, and attestation
  minting — see
  [`docs/subsystems/aauth_cli_attestation.md`](./aauth_cli_attestation.md).
- End-to-end integration walkthrough for new agents — see
  [`docs/subsystems/agent_attribution_integration.md`](./agent_attribution_integration.md).
- Per-agent capability scoping (`(op, entity_type)` allow-lists) — see
  [`docs/subsystems/agent_capabilities.md`](./agent_capabilities.md).
- Human-user authentication (`getAuthenticatedUserId`, OAuth, key-gated
  Bearer) — see [`docs/subsystems/auth.md`](./auth.md).

## What AAuth is (and is not)

AAuth is **agent authentication**, not human authorization. Concretely:

- A writing agent owns a stable keypair (software or hardware-backed)
  and a JWT (`typ: "aa-agent+jwt"`) carrying `iss` (issuer / fleet),
  `sub` (agent identity within the issuer), and a `cnf.jwk`
  confirmation key.
- The agent signs each HTTP request with that key per RFC 9421.
- Neotoma verifies the signature, derives a `trust_tier`, and stamps
  `(agent_thumbprint, agent_sub, agent_iss, trust_tier, ...)` onto the
  resulting durable rows.
- Bearer tokens, OAuth, and MCP `connection_id` continue to resolve
  the human `user_id`. AAuth never bypasses user-scope resolution.

If AAuth is absent, Neotoma falls back to MCP `clientInfo` or
`X-Client-Name` / `X-Client-Version` HTTP headers as a self-reported
attribution channel. Self-reported channels never reach the
`hardware`, `operator_attested`, or `software` tiers — the highest
they earn is `unverified_client`.

## Wire format

AAuth identifies a writing agent over **two channels**, in precedence
order:

1. **AAuth (signed request).** The request carries:

   - `Signature` — the signature bytes (RFC 9421).
   - `Signature-Input` — the signature parameters. Signed write methods
     (`POST`, `PUT`, `PATCH`, `DELETE`) MUST cover `@method`, `@path`,
     `content-digest` whenever a body is present, and `signature-key`.
     The CLI and proxy signers also cover `@authority` and, with a body,
     `content-type`. An empty body supplied by a signer includes a digest.
   - `Signature-Key` — the agent's JWK plus an `aa-agent+jwt` agent
     token. The JWT carries:
     - `typ: "aa-agent+jwt"`
     - `iss`, `sub`, `iat`
     - `cnf.jwk` (confirmation key)
     - optionally `cnf.attestation` (see
       [`aauth_attestation.md`](./aauth_attestation.md))

   Neotoma verifies against the canonical `authority` configured via
   `NEOTOMA_AAUTH_AUTHORITY`, then `NEOTOMA_PUBLIC_BASE_URL`, then
   `config.apiBase` (with a final `localhost` fallback). URL values are
   normalized to host and port. The verifier uses this configured value
   for covered authority components instead of the request's `Host`.

2. **MCP `clientInfo` fallback.** On `initialize` the MCP transport
   self-reports `{ name, version }`. Generic names (`mcp`, `client`,
   `mcp-client`, `unknown`, `anonymous`, …) are dropped through
   `normaliseClientNameWithReason` and treated as if `clientInfo` were
   absent. Non-MCP HTTP callers can pass the same information via the
   `X-Client-Name` and `X-Client-Version` headers.

A successful AAuth verification populates `agent_thumbprint`
(RFC 7638), `agent_sub`, `agent_iss`, `agent_algorithm`, and
`agent_public_key`. A populated `clientInfo` populates `client_name`
and `client_version`. Both halves are persisted; the cascade below
chooses the *trust tier*.

## Verification rules

Performed by `src/middleware/aauth_verify.ts`:

1. Requests without AAuth headers continue through existing human-user
   authentication and attribution rules.
2. Verify the HTTP signature with `@hellocoop/httpsig`, using the configured
   canonical authority for covered authority components. The AAuth profile
   requires coverage of `signature-key` on every signed request.
3. For signed `POST`, `PUT`, `PATCH` and `DELETE`, require `@method` and
   `@path` in the component list of the verified signature label. With a
   body, also require a covered `content-digest` header and original body
   bytes. Parsed JSON alone is insufficient. The library recomputes the
   digest from those bytes and compares it with the supplied header before
   accepting the signature.
4. Decode the agent-token JWT to obtain identity and optional attestation.
   Enforce `exp` when present, with 60 seconds of clock leeway. A different
   `typ` produces a warning; the
   identity claims retain the existing attribution rules.
5. Extract `iat` for attestation binding and resolve the signing key's
   pinned grant, operator allowlist and optional attestation to determine
   attribution.

Signed writes that fail verification or coverage return HTTP 401 with
`error_code: "AAUTH_SIGNATURE_INVALID"`, including in non-strict mode.
Coverage failures set `details.reason` to `signature_components_missing` and
list the missing component names in `details.missing_components` and the message;
missing original body bytes use `raw_body_unavailable` with guidance to send JSON
through the supported entry point or configure original-byte capture.
The server captures raw bytes for JSON bodies; other content types require a
parser that supplies the original bytes. For external clients the minimum write
component set is `@method`, `@path`, `signature-key`, plus `content-digest` whenever
a body is present. First-party signers also supply and cover a digest for an
empty body. `@target-uri` does not replace `@path`.
The CLI, proxy and agent-site signers supply these components. Deploy updated
signers before the server. Query and authority coverage are optional; this contract
does not require a separate replay cache. Other verification
failures retain the library or JWT reason. Claimed subjects configured in
`NEOTOMA_STRICT_AAUTH_SUBS` retain `AAUTH_REQUIRED` responses.

Read methods retain their existing verification rules: signed failures
continue without AAuth attribution unless strict mode or strict-subject
rules require rejection. Attestation failures prevent tier promotion and
are recorded in `attribution.decision`; they do not by themselves reject a
valid HTTP signature.

## Trust tiers

A single enum is stamped onto every durable row. Tier resolution lives
in `src/crypto/agent_identity.ts` — services and clients MUST read the
already-resolved `AgentIdentity.trust_tier` from the per-request
context and never re-derive it.

| Tier                | When                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `hardware`          | AAuth verified AND the JWT carries a `cnf.attestation` the verifier accepts AND (v0.12.0+) the bound key is not revoked.                   |
| `operator_attested` | AAuth verified AND the signing key is listed in `NEOTOMA_OPERATOR_ATTESTED_THUMBPRINTS`, or is pinned by an active grant whose `match_iss` (or `match_iss:match_sub`) is in `NEOTOMA_OPERATOR_ATTESTED_ISSUERS` / `NEOTOMA_OPERATOR_ATTESTED_SUBS`. |
| `software`          | AAuth verified, but no attestation envelope (or attestation failed and operator allowlist did not match), regardless of signing algorithm. |
| `unverified_client` | No AAuth, but `clientInfo.name` (or `X-Client-Name`) survived normalisation.                                                              |
| `anonymous`         | Nothing distinctive — generic or absent `clientInfo`, no AAuth, no fallback header.                                                        |

### Verification cascade

```mermaid
flowchart TD
  start[Request] --> hasSig{AAuth Signature header?}
  hasSig -- no --> hasClient{Non-generic clientInfo<br/>or X-Client-Name?}
  hasClient -- yes --> tierUC[unverified_client]
  hasClient -- no --> tierAnon[anonymous]
  hasSig -- yes --> verSig{Signature verifies?}
  verSig -- no --> hasClient
  verSig -- yes --> hasAtt{cnf.attestation present?}
  hasAtt -- yes --> attOK{Attestation verifier accepts?}
  attOK -- yes --> revOK{Key not revoked?}
  revOK -- yes --> tierHW[hardware]
  revOK -- no --> tierSW[software]
  attOK -- no --> allowList{iss / iss:sub in<br/>operator allowlist?}
  hasAtt -- no --> allowList
  allowList -- yes --> tierOA[operator_attested]
  allowList -- no --> tierSW
```

## Per-request precedence

For each request Neotoma walks these inputs in order; the first
populated field at each layer wins:

```
AAuth (verified signature + JWT) → agent_thumbprint, agent_sub, agent_iss,
                                   agent_algorithm, agent_public_key
        │
        ▼
clientInfo.name + version        → client_name, client_version
        │
        ▼
X-Client-Name + X-Client-Version → client_name, client_version
        │
        ▼
OAuth connection id              → connection_id
        │
        ▼
(nothing)                        → anonymous
```

Bearer tokens resolve only `user_id`; they do not mint an attribution
tier above `anonymous` on their own.

## Operator policy

The server publishes the active policy on `GET /session` under
`policy`:

| Field              | Controlled by                                                            | Default |
| ------------------ | ------------------------------------------------------------------------ | ------- |
| `anonymous_writes` | `NEOTOMA_ATTRIBUTION_POLICY=allow\|warn\|reject`                         | `allow` |
| `min_tier`         | `NEOTOMA_MIN_ATTRIBUTION_TIER=hardware\|software\|unverified_client`     | unset   |
| `per_path`         | `NEOTOMA_ATTRIBUTION_POLICY_JSON={"observations":"reject", …}`           | unset   |

Behaviour:

- `reject` returns `HTTP 403 ATTRIBUTION_REQUIRED` with `min_tier` and
  `current_tier` in the error envelope.
- `warn` stamps an `X-Neotoma-Attribution-Warning` response header and
  emits an `attribution_decision` log line, but completes the write.
- `allow` is silent.
- `min_tier` and `per_path` compose: a per-path `reject` always wins
  over the global `allow`.

Per-agent fine-grained capability scoping (`(op, entity_type)` allow-
lists) is layered on top — see
[`agent_capabilities.md`](./agent_capabilities.md).

## Diagnostic surface

Every AAuth verification emits a structured log event
`attribution_decision` with at least:

- `signature_present` — was a `Signature` header on the request?
- `signature_verified` — did the cryptographic check pass?
- `signature_error_code` — (when applicable) why verification failed
  (`signature_components_missing`, `raw_body_unavailable`, `signature_invalid`,
  `jwt_expired`, `jwt_decode_failed`, `verification_threw`, …).
- `attestation_outcome` — (when present) result of the per-format
  verifier (`verified`, `format_unsupported`, `key_binding_failed`,
  `challenge_mismatch`, `chain_invalid`, …).
- `revocation_outcome` — (v0.12.0+) `not_checked`, `live`, `revoked`,
  or `error_skipped`.
- `resolved_tier` — final tier as stamped onto the request context.

The same fields are exposed on `GET /session` under
`attribution.decision` so client preflight tooling can surface them
without scraping logs.

## Preflight (mandatory for new integrators)

Before enabling writes, an integrator MUST call `GET /session` (or
the `get_session_identity` MCP tool, or `neotoma auth session` over
the CLI) and confirm:

- `attribution.decision.signature_verified === true` (when AAuth is
  intended).
- `attribution.tier` is `hardware`, `operator_attested`, or
  `software` for signed clients, or at least `unverified_client` when
  intentionally relying on `clientInfo` only.
- `eligible_for_trusted_writes === true`.

Generic `clientInfo.name` values are normalised to `anonymous` and
WILL fail the preflight under any non-`allow` policy.

## Transport parity

The same identity contract is threaded through every transport:

- HTTP `/mcp` (MCP-over-HTTP).
- Direct REST routes (`/store`, `/observations/create`,
  `/create_relationship`, `/correct`, `/session`, …).
- MCP stdio.
- CLI-over-MCP and CLI-over-HTTP.

Per-transport notes live in
[`agent_attribution_integration.md`](./agent_attribution_integration.md).

## Where to go next

- Wire format walkthrough and integrator checklist:
  [`agent_attribution_integration.md`](./agent_attribution_integration.md).
- Hardware attestation (Apple SE, WebAuthn-packed, TPM 2.0):
  [`aauth_attestation.md`](./aauth_attestation.md).
- CLI keygen, hardware backends, attestation minting:
  [`aauth_cli_attestation.md`](./aauth_cli_attestation.md).
- Per-agent capability scoping:
  [`agent_capabilities.md`](./agent_capabilities.md).
- Human-user authentication (`user_id` resolution, OAuth, Bearer):
  [`auth.md`](./auth.md).
