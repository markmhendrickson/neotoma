// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { setApiUrl } from "@/api/client";
import { useServerInfo } from "@/hooks/use_infra";
import { ServerIdentity } from "./server_identity";

const firstTarget = "https://first.example.test";
const secondTarget = "https://second.example.test";

function response(mode: string, url = `${firstTarget}/server-info`): Response {
  const result = new Response(JSON.stringify({ apiBase: firstTarget, server_mode: mode }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  Object.defineProperty(result, "url", { value: url });
  return result;
}

function mount(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function ServerInfoData() {
    const info = useServerInfo();
    return createElement(
      "output",
      { "data-testid": "server-info-mode" },
      info.data?.server_mode ?? "unavailable"
    );
  }
  render(
    createElement(
      QueryClientProvider,
      { client },
      createElement("div", null, createElement(ServerIdentity), createElement(ServerInfoData))
    )
  );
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
    expect(screen.getByTestId("server-info-mode").textContent).toBe("local");

    setApiUrl(secondTarget);
    await waitFor(() =>
      expect(screen.getByRole("status").getAttribute("aria-label")).toBe(
        "Server: second.example.test, Instance type unavailable"
      )
    );
    finishSecond(response("hosted_sandbox", `${secondTarget}/server-info`));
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

  it("rejects server info answered by a different origin after a redirect", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response("hosted_sandbox", "https://other.example.test/server-info"))
    );
    setApiUrl(firstTarget);
    const client = mount();

    await waitFor(() =>
      expect(client.getQueryState(["server-info", firstTarget])?.status).toBe("error")
    );
    expect(screen.getByRole("status").getAttribute("aria-label")).toBe(
      "Server: first.example.test, Instance type unavailable"
    );
    expect(screen.getByTestId("server-info-mode").textContent).toBe("unavailable");
  });

  it("shows the mode when a same-origin redirect answers server info", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response("local_sandbox", `${firstTarget}/redirected/server-info`))
    );
    setApiUrl(firstTarget);
    mount();

    await screen.findByRole("status", { name: /first\.example\.test, Demo/ });
    expect(screen.getByTestId("server-info-mode").textContent).toBe("local_sandbox");
  });

  it("hides cached server info from all consumers after a redirected refetch", async () => {
    let responseUrl = `${firstTarget}/server-info`;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => Promise.resolve(response("local", responseUrl)))
    );
    setApiUrl(firstTarget);
    const client = mount();
    await screen.findByRole("status", { name: /first\.example\.test, Private instance/ });

    responseUrl = "https://other.example.test/server-info";
    await client.invalidateQueries({ queryKey: ["server-info", firstTarget] });
    await waitFor(() =>
      expect(client.getQueryState(["server-info", firstTarget])?.status).toBe("error")
    );
    expect(screen.getByTestId("server-info-mode").textContent).toBe("unavailable");
    expect(screen.getByRole("status").getAttribute("aria-label")).toBe(
      "Server: first.example.test, Instance type unavailable"
    );
  });
});
