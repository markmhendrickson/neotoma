// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { setApiUrl } from "@/api/client";
import { ServerIdentity } from "./server_identity";

const firstTarget = "https://first.example.test";
const secondTarget = "https://second.example.test";

function response(mode: string): Response {
  return new Response(JSON.stringify({ apiBase: firstTarget, server_mode: mode }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function mount(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(createElement(QueryClientProvider, { client }, createElement(ServerIdentity)));
  return client;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("server identity across connection changes", () => {
  it("shows unavailable until the second target responds, then shows its identity", async () => {
    let finishSecond: (value: Response) => void = () => {};
    const secondResponse = new Promise<Response>((resolve) => {
      finishSecond = resolve;
    });
    let secondFetch: Promise<Response> = secondResponse;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        url.startsWith(firstTarget) ? Promise.resolve(response("local")) : secondFetch
      )
    );
    setApiUrl(firstTarget);
    const client = mount();
    await screen.findByRole("status", { name: /first\.example\.test, Private instance/ });

    setApiUrl(secondTarget);
    await waitFor(() =>
      expect(screen.getByRole("status").getAttribute("aria-label")).toBe(
        "Server: second.example.test, Instance type unavailable"
      )
    );
    finishSecond(response("hosted_sandbox"));
    await screen.findByRole("status", { name: /second\.example\.test, Public sandbox/ });

    secondFetch = Promise.resolve(new Response("Unavailable", { status: 503 }));
    const refresh = client.invalidateQueries({ queryKey: ["server-info", secondTarget] });
    await screen.findByRole("status", { name: /second\.example\.test, Instance type unavailable/ });
    await refresh;
    expect(screen.getByRole("status").getAttribute("aria-label")).toBe(
      "Server: second.example.test, Instance type unavailable"
    );
  });

  it("keeps the second target unavailable after a failed fetch", async () => {
    let failSecond: (value: Response) => void = () => {};
    const secondResponse = new Promise<Response>((resolve) => {
      failSecond = resolve;
    });
    const fetchMock = vi.fn((url: string) =>
      url.startsWith(firstTarget) ? Promise.resolve(response("local")) : secondResponse
    );
    vi.stubGlobal("fetch", fetchMock);
    setApiUrl(firstTarget);
    const client = mount();
    await screen.findByRole("status", { name: /first\.example\.test, Private instance/ });

    setApiUrl(secondTarget);
    await waitFor(() =>
      expect(screen.getByRole("status").getAttribute("aria-label")).toBe(
        "Server: second.example.test, Instance type unavailable"
      )
    );
    failSecond(new Response("Unavailable", { status: 503 }));
    await waitFor(() =>
      expect(client.getQueryState(["server-info", secondTarget])?.status).toBe("error")
    );
    expect(screen.getByRole("status").getAttribute("aria-label")).toBe(
      "Server: second.example.test, Instance type unavailable"
    );
  });
});
