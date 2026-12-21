import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getRefreshToken, setAuthSession, setAuthToken } from "../api/client";
import SettingsPage from "./settings";

vi.mock("@/hooks/use_infra", () => ({
  useHealthCheck: () => ({ data: { ok: true } }),
  useServerInfo: () => ({ data: undefined }),
  // The server can still identify the key session after local tokens are cleared.
  useMe: () => ({ data: { user_id: "test-user" } }),
  useHealthCheckSnapshots: () => ({ data: undefined, isPending: false }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/components/layout/page_shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) =>
    createElement("main", null, children),
}));
vi.mock("@/components/shared/session_attestation_card", () => ({
  SessionAttestationCard: () => null,
}));
vi.mock("@/components/shared/inspector_theme_toggle", () => ({
  InspectorThemeToggle: () => null,
}));
vi.mock("@/components/shared/attribution_summary", () => ({
  AttributionSummary: () => null,
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) =>
    createElement("div", null, children),
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: () => null,
}));
vi.mock("@/lib/oauth_signin", () => ({
  isOAuthSignInSupported: () => true,
  startOAuthSignIn: vi.fn(),
}));

const values = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => values.set(key, value),
  removeItem: (key: string) => values.delete(key),
});

describe("Settings sign-out availability", () => {
  beforeEach(() => values.clear());

  it("offers Sign out for an Inspector OAuth session instead of Sign in", () => {
    setAuthSession({ access_token: "access", refresh_token: "refresh" });
    expect(getRefreshToken()).toBe("refresh");

    const html = renderToStaticMarkup(createElement(SettingsPage));
    expect(html).toContain("Sign out");
    expect(html).not.toContain("Sign in");
  });

  it("offers Sign in without an OAuth session even when a manual token exists", () => {
    setAuthToken("manual");
    const html = renderToStaticMarkup(createElement(SettingsPage));
    expect(html).toContain("Sign in");
    expect(html).not.toContain("Sign out");
  });

  it("does not offer Sign out when no session exists", () => {
    const html = renderToStaticMarkup(createElement(SettingsPage));
    expect(html).toContain("Sign in");
    expect(html).not.toContain("Sign out");
  });
});
