import { describe, expect, it } from "vitest";
import { isRedirectUriAllowedForTunnel } from "../../src/services/mcp_oauth.js";

describe("Claude hosted sign-in callbacks", () => {
  it("accepts the https callback on the default port", () => {
    for (const host of ["claude.ai", "www.claude.ai"]) {
      expect(isRedirectUriAllowedForTunnel(`https://${host}/api/mcp/auth_callback`)).toBe(true);
      expect(isRedirectUriAllowedForTunnel(`https://${host}:443/api/mcp/oauth/callback`)).toBe(
        true
      );
    }
  });

  it("refuses another scheme, a custom port or credentials in the URL", () => {
    for (const uri of [
      "http://claude.ai/api/mcp/auth_callback",
      "https://claude.ai:8443/api/mcp/auth_callback",
      "https://user@claude.ai/api/mcp/auth_callback",
      "https://user:pass@claude.ai/api/mcp/oauth/callback",
      "https://claude.ai.example.com/api/mcp/auth_callback",
    ]) {
      expect(isRedirectUriAllowedForTunnel(uri), uri).toBe(false);
    }
  });
});
