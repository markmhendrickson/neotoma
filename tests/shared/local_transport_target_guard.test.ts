/**
 * Issue #2462: the exported local-transport sink refuses a remote or invalid
 * base URL itself, so a direct caller cannot be served from local storage when
 * it named a remote target. On main these calls started the local API child and
 * returned a client for it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getLocalTransportClient,
  shutdownLocalTransport,
} from "../../src/shared/local_transport.js";

describe("getLocalTransportClient target guard", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await shutdownLocalTransport();
  });

  it.each(["https://remote.example", "HTTPS://Remote.Example/", "http:\\\\remote.example"])(
    "refuses remote base URL %s instead of returning a local client",
    async (baseUrl) => {
      await expect(getLocalTransportClient({ baseUrl })).rejects.toThrow(
        /remote API target is configured.*--api-only/
      );
    }
  );

  it.each(["ftp://remote.example", "not a url"])(
    "refuses invalid base URL %s with the value redacted",
    async (baseUrl) => {
      const err = await getLocalTransportClient({ baseUrl }).then(
        () => null,
        (e: Error) => e
      );
      expect(err?.message).toMatch(/not a valid http\(s\) URL \(value redacted\)/);
      expect(err?.message).not.toContain(baseUrl);
    }
  );
});
