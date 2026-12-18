import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Compass } from "lucide-react";
import { EmptyState } from "./empty_state";
import { MemoryRouter } from "react-router-dom";
import { ApiHttpError } from "@/api/client";
import { StatTotalsError } from "./stat_totals_grid";
import { SignedOutHome } from "@/pages/home";
import { Header } from "@/components/layout/header";
import type { ServerMode } from "@/types/api";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/client")>()),
  getApiUrl: () => "https://records.example.test",
}));

let serverMode: ServerMode = "local";
let sessionSignedIn = false;
vi.mock("@/hooks/use_infra", () => ({
  useServerInfo: () => ({ data: { apiBase: "https://records.example.test", server_mode: serverMode } }),
  useMe: () =>
    sessionSignedIn
      ? { data: { user_id: "synthetic-user" } }
      : { error: new Error("Unauthorized") },
}));
vi.mock("@/components/layout/header_search", () => ({ HeaderSearch: () => null }));
vi.mock("@/components/layout/mobile_nav_drawer", () => ({ MobileNavDrawer: () => null }));

/**
 * Smoke tests for the shared {@link EmptyState} primitive. We render to a
 * static HTML string (no jsdom required) and assert on a few stable
 * fragments: the title text, the description text, an actions slot, and
 * that a Lucide icon component is rendered into an `<svg>` with the
 * design-token color class.
 */
describe("EmptyState", () => {
  it("renders the title and optional description", () => {
    const html = renderToStaticMarkup(
      createElement(EmptyState, {
        title: "Nothing here yet",
        description: "Ingest your first record to see it.",
      }),
    );
    expect(html).toContain("Nothing here yet");
    expect(html).toContain("Ingest your first record to see it.");
    expect(html).toContain('role="status"');
  });

  it("renders a Lucide icon component with muted token color", () => {
    const html = renderToStaticMarkup(
      createElement(EmptyState, {
        icon: Compass,
        title: "Not found",
      }),
    );
    expect(html).toContain("<svg");
    expect(html).toContain("text-muted-foreground");
  });

  it("renders an actions slot when provided", () => {
    const html = renderToStaticMarkup(
      createElement(EmptyState, {
        title: "Empty",
        actions: createElement(
          "button",
          { type: "button", "data-testid": "open-settings" },
          "Open Settings",
        ),
      }),
    );
    expect(html).toContain('data-testid="open-settings"');
    expect(html).toContain("Open Settings");
  });

  it("omits the description container when description is absent", () => {
    const html = renderToStaticMarkup(
      createElement(EmptyState, { title: "Only the title" }),
    );
    expect(html).toContain("Only the title");
    // No description means no <p> sibling for muted text body
    expect(html).not.toMatch(/text-sm text-muted-foreground[^"]*">[^<]/);
  });
});

describe("StatTotalsError", () => {
  it("offers sign in for an unauthenticated totals request", () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(StatTotalsError, { error: new ApiHttpError(401, "Unauthorized") }),
      ),
    );
    expect(html).toContain("Sign in required");
    expect(html).toContain('href="/settings"');
    expect(html).not.toContain("Could not load totals");
  });

  it("keeps the existing error for other failures", () => {
    const html = renderToStaticMarkup(
      createElement(StatTotalsError, { error: new ApiHttpError(500, "Server error") }),
    );
    expect(html).toContain("Could not load totals");
    expect(html).toContain("Server error");
  });
});

describe("SignedOutHome", () => {
  it("shows the server and a working Settings link without totals or pinned panels", () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(SignedOutHome, { server: "https://example.test", again: false }),
      ),
    );
    expect(html).toContain("https://example.test");
    expect(html).toContain("This is a private Neotoma instance.");
    expect(html).toContain('href="/settings"');
    expect(html).toContain('href="https://sandbox.neotoma.io"');
    expect(html).toContain('href="https://neotoma.io/install"');
    expect(html).not.toContain("Could not load totals");
    expect(html).not.toContain("Pinned");
  });

  it("asks for sign-in again after an invalid session", () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(SignedOutHome, { server: "https://example.test", again: true }),
      ),
    );
    expect(html).toContain("Sign in again");
  });
});

describe("public server identity", () => {
  for (const [mode, label] of [
    ["hosted_sandbox", "Public sandbox"],
    ["local_sandbox", "Demo"],
    ["local", "Private instance"],
  ] as const) {
    for (const path of ["/", "/entities/ent_example"]) {
      for (const signedIn of [false, true]) {
        it(`${mode} appears on ${path} while ${signedIn ? "signed in" : "signed out"}`, () => {
          serverMode = mode;
          sessionSignedIn = signedIn;
          const html = renderToStaticMarkup(
            createElement(
              MemoryRouter,
              { initialEntries: [path] },
              createElement(Header),
            ),
          );
          expect(html).toContain("records.example.test");
          expect(html).toContain(label);
          expect(html).not.toContain("synthetic-user");
        });
      }
    }
  }
});
