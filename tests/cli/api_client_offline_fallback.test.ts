import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type AnyClient = {
  GET: ReturnType<typeof vi.fn>;
  POST: ReturnType<typeof vi.fn>;
  PUT: ReturnType<typeof vi.fn>;
  DELETE: ReturnType<typeof vi.fn>;
};

const remoteClient: AnyClient = {
  GET: vi.fn(),
  POST: vi.fn(),
  PUT: vi.fn(),
  DELETE: vi.fn(),
};

const localClient: AnyClient = {
  GET: vi.fn(),
  POST: vi.fn(),
  PUT: vi.fn(),
  DELETE: vi.fn(),
};

const createClientMock = vi.fn(() => remoteClient);
const getLocalTransportClientMock = vi.fn(async () => localClient);

vi.mock("openapi-fetch", () => ({
  default: createClientMock,
}));

vi.mock("../../src/shared/local_transport.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/shared/local_transport.ts")>();
  return {
    // The real guard, so these tests prove a remote target never reaches local storage.
    assertLocalTransportTargetIsLocal: actual.assertLocalTransportTargetIsLocal,
    getLocalTransportClient: getLocalTransportClientMock,
  };
});

describe("api_client transport modes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.NEOTOMA_FORCE_LOCAL_TRANSPORT;
    delete process.env.NEOTOMA_DISABLE_OFFLINE_FALLBACK;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("falls back to local transport on network failure", async () => {
    const networkErr = new Error("fetch failed", { cause: { code: "ECONNREFUSED" } as Error });
    remoteClient.POST.mockRejectedValueOnce(networkErr);
    localClient.POST.mockResolvedValueOnce({ data: { entities: [] }, error: undefined });

    const { createApiClient } = await import("../../src/shared/api_client.ts");
    const api = createApiClient({
      baseUrl: "http://localhost:3080",
      token: "token-1",
      useOfflineFallback: true,
    });

    const result = await api.POST("/entities/query", { body: { limit: 1 } as never });
    expect(result).toEqual({ data: { entities: [] }, error: undefined });
    expect(getLocalTransportClientMock).toHaveBeenCalledWith({
      baseUrl: "http://localhost:3080",
      token: "token-1",
      // The API client's own fetch, which applies the CLI credential rule.
      fetch: expect.any(Function),
    });
    expect(localClient.POST).toHaveBeenCalledWith("/entities/query", { body: { limit: 1 } });
  });

  it("does not implicitly fallback on network failure by default", async () => {
    const networkErr = new Error("fetch failed", { cause: { code: "ECONNREFUSED" } as Error });
    remoteClient.POST.mockRejectedValueOnce(networkErr);

    const { createApiClient } = await import("../../src/shared/api_client.ts");
    const api = createApiClient({
      baseUrl: "http://localhost:3080",
      token: "token-1",
    });

    await expect(api.POST("/entities/query", { body: { limit: 1 } as never })).rejects.toThrow(
      "fetch failed"
    );
    expect(getLocalTransportClientMock).not.toHaveBeenCalled();
  });

  it("does not fallback for /health checks", async () => {
    remoteClient.GET.mockRejectedValueOnce(new Error("fetch failed"));

    const { createApiClient } = await import("../../src/shared/api_client.ts");
    const api = createApiClient({ baseUrl: "http://localhost:3080" });

    await expect(api.GET("/health", {} as never)).rejects.toThrow("fetch failed");
    expect(getLocalTransportClientMock).not.toHaveBeenCalled();
  });

  it("uses local transport directly when --offline mode is enabled", async () => {
    process.env.NEOTOMA_FORCE_LOCAL_TRANSPORT = "true";
    localClient.GET.mockResolvedValueOnce({ data: { status: "ok" }, error: undefined });

    const { createApiClient } = await import("../../src/shared/api_client.ts");
    const api = createApiClient({ baseUrl: "http://localhost:3080" });
    const result = await api.GET("/stats", {} as never);

    expect(result).toEqual({ data: { status: "ok" }, error: undefined });
    expect(remoteClient.GET).not.toHaveBeenCalled();
    expect(localClient.GET).toHaveBeenCalledWith("/stats", {} as never);
  });

  it("forwards baseUrl and token to local transport so env resolution respects NEOTOMA_ENV", async () => {
    // NEOTOMA_ENV is consumed inside local_transport's resolveLocalTransportEnv,
    // which is mocked here. What we verify at this layer is that the forced-local
    // path forwards the exact baseUrl/token pair the local transport needs to
    // (a) identify the API port and (b) read its own env precedence. This guards
    // the original bug where dev/prod DB file selection depended only on baseUrl.
    process.env.NEOTOMA_FORCE_LOCAL_TRANSPORT = "true";
    process.env.NEOTOMA_ENV = "production";
    localClient.POST.mockResolvedValueOnce({ data: { ok: true }, error: undefined });

    const { createApiClient } = await import("../../src/shared/api_client.ts");
    const api = createApiClient({ baseUrl: "http://localhost:3080", token: "tok-prod" });
    await api.POST("/entities/query", { body: { limit: 1 } as never });

    expect(getLocalTransportClientMock).toHaveBeenCalledWith({
      baseUrl: "http://localhost:3080",
      token: "tok-prod",
      // The API client's own fetch, which applies the CLI credential rule.
      fetch: expect.any(Function),
    });
    expect(remoteClient.POST).not.toHaveBeenCalled();
    delete process.env.NEOTOMA_ENV;
  });

  it("forceHttpTransport overrides NEOTOMA_FORCE_LOCAL_TRANSPORT so AAuth signing applies", async () => {
    // The in-process local transport makes no HTTP request, so RFC 9421 request
    // signing has nothing to sign. AAuth-attributed calls must ride HTTP even
    // when the env forces local transport.
    process.env.NEOTOMA_FORCE_LOCAL_TRANSPORT = "true";
    remoteClient.GET.mockResolvedValueOnce({ data: { status: "ok" }, error: undefined });

    const { createApiClient } = await import("../../src/shared/api_client.ts");
    const api = createApiClient({ baseUrl: "http://localhost:3080", forceHttpTransport: true });
    const result = await api.GET("/session", {} as never);

    expect(result).toEqual({ data: { status: "ok" }, error: undefined });
    expect(remoteClient.GET).toHaveBeenCalledWith("/session", {} as never);
    expect(getLocalTransportClientMock).not.toHaveBeenCalled();
  });

  it("forceHttpTransport disables the offline->local fallback (which would bypass signing)", async () => {
    const networkErr = new Error("fetch failed", { cause: { code: "ECONNREFUSED" } as Error });
    remoteClient.POST.mockRejectedValueOnce(networkErr);

    const { createApiClient } = await import("../../src/shared/api_client.ts");
    const api = createApiClient({
      baseUrl: "http://localhost:3080",
      forceHttpTransport: true,
      useOfflineFallback: true, // would normally fall back, but forceHttpTransport wins
    });

    await expect(api.POST("/store", { body: {} as never })).rejects.toThrow("fetch failed");
    expect(getLocalTransportClientMock).not.toHaveBeenCalled();
  });

  it("refuses a remote target on forced local transport instead of writing locally", async () => {
    process.env.NEOTOMA_FORCE_LOCAL_TRANSPORT = "true";

    const { createApiClient } = await import("../../src/shared/api_client.ts");
    const api = createApiClient({ baseUrl: "https://hosted.example.com" });

    await expect(api.POST("/store", { body: {} as never })).rejects.toThrow(
      /https:\/\/hosted\.example\.com is a remote Neotoma instance/
    );
    expect(getLocalTransportClientMock).not.toHaveBeenCalled();
    expect(localClient.POST).not.toHaveBeenCalled();
    expect(remoteClient.POST).not.toHaveBeenCalled();
  });

  it("refuses the network-error fallback to local storage for a remote target", async () => {
    const networkErr = new Error("fetch failed", { cause: { code: "ECONNREFUSED" } as Error });
    remoteClient.POST.mockRejectedValueOnce(networkErr);

    const { createApiClient } = await import("../../src/shared/api_client.ts");
    const api = createApiClient({
      baseUrl: "https://hosted.example.com",
      useOfflineFallback: true,
    });

    await expect(api.POST("/store", { body: {} as never })).rejects.toThrow(
      /https:\/\/hosted\.example\.com is a remote Neotoma instance/
    );
    expect(getLocalTransportClientMock).not.toHaveBeenCalled();
    expect(localClient.POST).not.toHaveBeenCalled();
  });
});
