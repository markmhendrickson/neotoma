# MCP OAuth Implementation

Details of the OAuth 2.0 Authorization Code flow with PKCE used by the Neotoma MCP server.

## Overview

Neotoma uses OAuth 2.0 with PKCE for MCP client authentication. The flow supports both local (built-in auth) and remote (auth server) backends.

## Endpoints

All endpoints are registered on the Express app without an `/api/` prefix:

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/.well-known/oauth-authorization-server` | GET | RFC 8414 discovery |
| `/.well-known/oauth-protected-resource` | GET | Protected resource metadata |
| `/mcp/oauth/initiate` | POST | Start OAuth flow (frontend-initiated) |
| `/mcp/oauth/authorize` | GET | Authorization endpoint (Cursor Connect) |
| `/mcp/oauth/key-auth` | GET/POST | Key-auth preflight gate |
| `/mcp/oauth/local-login` | GET/POST | Show confirmation; submit approval or decline |
| `/mcp/oauth/callback` | GET | Auth code callback |
| `/mcp/oauth/token` | POST | Token exchange (SDK-managed) |
| `/mcp/oauth/register` | POST | Dynamic client registration |
| `/mcp/oauth/status` | GET | Connection status polling |
| `/mcp/oauth/connections` | GET | List connections |
| `/mcp/oauth/connections/:id` | DELETE | Revoke connection |

## Flow: Cursor Connect (Remote via Tunnel)

```mermaid
sequenceDiagram
    participant Cursor
    participant Server as Neotoma Server
    participant Browser

    Cursor->>Server: GET /mcp (no auth)
    Server-->>Cursor: 401 + WWW-Authenticate
    Note over Cursor: Shows "Connect" button
    Cursor->>Server: GET /.well-known/oauth-authorization-server
    Server-->>Cursor: Discovery JSON
    Cursor->>Server: POST /mcp/oauth/register (dynamic client reg)
    Server-->>Cursor: client_id
    Cursor->>Browser: Open /mcp/oauth/authorize?...PKCE params
    Browser->>Server: GET /mcp/oauth/authorize
    Server->>Browser: Redirect to /mcp/oauth/key-auth (if required)
    Browser->>Server: POST /mcp/oauth/key-auth (key hex or mnemonic)
    Server->>Browser: Session cookie, redirect back to authorize
    Server->>Browser: GET local-login confirmation page
    Browser->>Server: POST /mcp/oauth/local-login (state, confirmation, decision)
    Server->>Server: Create connection + local auth
    Server-->>Browser: Redirect to cursor:// with code+state
    Browser-->>Cursor: cursor:// deeplink with code
    Cursor->>Server: POST /mcp/oauth/token (code + code_verifier)
    Server-->>Cursor: access_token + refresh_token
    Cursor->>Server: GET /mcp (Bearer access_token)
    Server-->>Cursor: MCP tools available
```

## Flow: Frontend-Initiated (OAuth Page)

1. User visits `/oauth` in the Neotoma frontend.
2. Supplies a client name and optional callback.
3. Frontend calls `POST /mcp/oauth/initiate`; the server assigns `connectionId`. A supplied `connection_id` is ignored with a response note.
4. Server generates PKCE, stores state, returns `authUrl`, `connectionId` and `expiresAt`; use this ID for polling.
5. User clicks "Open Authorization Page" → browser opens `authUrl`.
6. If key-auth required, user provides key/mnemonic.
7. The signed-in owner approves the POST confirmation form; the server creates the connection and redirects to frontend `/oauth?connection_id=...&status=success`. Decline creates no connection.
8. Frontend shows success; user copies `connection_id` for MCP config.

The initiate response uses `authUrl`, `connectionId` and `expiresAt` in place of `auth_url`, `connection_id` and `expires_at`, respectively.

## Key-Auth Gate

When `NEOTOMA_REQUIRE_KEY_FOR_OAUTH=true` (default), the `/mcp/oauth/authorize` endpoint redirects to `/mcp/oauth/key-auth` before allowing OAuth. The user must provide:

- Private key hex (`NEOTOMA_KEY_FILE_PATH` contents), or
- BIP-39 mnemonic (`NEOTOMA_MNEMONIC` + optional passphrase)

A 15-minute httpOnly session cookie is set after successful key-auth.

## Callback validation and confirmation

Every request, including loopback, uses the same callback allow-list. Supported
client schemes, loopback URLs, the configured HTTPS server origin, built-in
hosted callbacks and exact `NEOTOMA_OAUTH_TRUSTED_CALLBACK_URLS` entries qualify.
See the [complete callback rules](../api/rest_api.md#authorize-mcp-clients).

`OAUTH_REDIRECT_URI_INVALID` is the initiate endpoint's callback allow-list
refusal for the supplied or default URL. `OAUTH_INVALID_REDIRECT_URI` is the
service's URL-format or unsupported-scheme validation error, used by registration
and OAuth flow helpers. The registration endpoint exposes that service error as
`error: "invalid_redirect_uri"`.

Every local connection requires an owner session and an explicit POST approval.
GET shows the confirmation form; POST submits the owner-session cookie, state,
confirmation token and approval or decline decision. If
`NEOTOMA_REQUIRE_KEY_FOR_OAUTH=false` and no owner session exists, sign-in stops
with a message; set `NEOTOMA_REQUIRE_KEY_FOR_OAUTH=true` to enable key
authentication, or sign in with configured Google sign-in, then start again.

OAuth uses `config.apiBase`, resolved from `NEOTOMA_HOST_URL` or tunnel discovery.
`NEOTOMA_PUBLIC_BASE_URL` is used by AAuth authority resolution and does not replace
`NEOTOMA_HOST_URL` for OAuth. A separate public frontend callback must have an exact
entry in `NEOTOMA_OAUTH_TRUSTED_CALLBACK_URLS` if no other rule matches.

SQLite holds the pending state row. Client details, confirmation tokens and owner
sessions stay in process memory for the pending flow. A restart or another process
cannot resume that flow; start again from the client. Use process affinity under a
load balancer. Pending requests expire after ten minutes.

## Token Management

- **Access tokens**: 1-hour expiry, cached in memory.
- **Refresh tokens**: Encrypted at rest (AES-256-GCM via `MCP_TOKEN_ENCRYPTION_KEY`).
- **Token refresh**: Automatic, with 5-minute buffer before expiry.
- **Connection revocation**: Via `DELETE /mcp/oauth/connections/:id` or frontend UI.

## Environment Variables

| Variable | Purpose |
|----------|---------|
| `NEOTOMA_HOST_URL` | Base URL for OAuth redirects and discovery. Auto-discovered from tunnel URL file if not set. |
| `NEOTOMA_REQUIRE_KEY_FOR_OAUTH` | Require key-auth before OAuth (default: `true`). |
| `NEOTOMA_MCP_TOKEN_ENCRYPTION_KEY` | AES-256 key for encrypting refresh tokens (64 hex chars). |
| `NEOTOMA_OAUTH_CLIENT_ID` | Pre-registered OAuth client ID (optional; dynamic registration if not set). |
| `NEOTOMA_OAUTH_REDIRECT_BASE_URL` | Override OAuth callback base URL (advanced; defaults to `NEOTOMA_HOST_URL`). |
| `NEOTOMA_BEARER_TOKEN` | Shared bearer token alternative to OAuth (for scripts or single-user). |

## Implementation Files

- `src/actions.ts` — Express route definitions, auth middleware, `isLocalRequest`
- `src/services/mcp_oauth.ts` — OAuth service (PKCE, state management, token encryption, `isRedirectUriAllowedForTunnel`)
- `src/services/mcp_oauth_errors.ts` — Structured OAuth error types
- `src/services/oauth_key_gate.ts` — Key-auth session management
- `src/services/oauth_state.ts` — In-memory OAuth state for provider flows
- `src/config.ts` — `discoverTunnelUrl`, `config.apiBase`
- `frontend/src/components/OAuthPage.tsx` — Frontend OAuth UI

## Related Documents

- [tunnels.md](tunnels.md) — Tunnel setup and security
- [auth.md](../subsystems/auth.md) — Authentication overview
- [mcp_cursor_setup.md](mcp_cursor_setup.md) — Cursor setup with OAuth
- [mcp_oauth_troubleshooting.md](mcp_oauth_troubleshooting.md) — Troubleshooting
- [rest_api.md](../api/rest_api.md) — REST API reference

### Confirmation form policy

Local sign-in uses a GET confirmation page followed by POST
`/mcp/oauth/local-login` with the page's state and confirmation token and the same
owner-session cookie. The form policy includes only the pending, allow-listed
callback URL alongside `'self'`; its host, port and path are explicit. Both the
page and the approval response carry this policy. For client URLs without a host,
approval presents a Return to client link instead of a form redirect.
