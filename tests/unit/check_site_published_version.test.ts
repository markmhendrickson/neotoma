import { describe, expect, it, vi } from "vitest";
import { checkSitePublishedVersion } from "../../scripts/check_site_published_version";

describe("published site version check", () => {
  it("accepts the npm release when the site matches", async () => {
    const registry = vi.fn().mockResolvedValue("0.33.0");
    await expect(checkSitePublishedVersion(registry)).resolves.toBeUndefined();
    expect(registry).toHaveBeenCalledOnce();
  });

  it("fails when the site lags npm", async () => {
    await expect(checkSitePublishedVersion(async () => "0.34.0", "0.33.0")).rejects.toThrow(
      "Site install version 0.33.0 differs from npm 0.34.0"
    );
  });

  it("fails closed on an invalid registry version or read failure", async () => {
    await expect(checkSitePublishedVersion(async () => "undefined", "0.33.0")).rejects.toThrow(
      "invalid neotoma version"
    );
    await expect(
      checkSitePublishedVersion(async () => {
        throw new Error("registry unavailable");
      }, "0.33.0")
    ).rejects.toThrow("registry unavailable");
  });
});
