import { describe, expect, it, vi } from "vitest";
import { resolveSiteVersion, committedSiteVersion } from "../../scripts/site_version_from_npm";
import { checkLiveSiteVersion } from "../../scripts/check_live_site_version";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CONNECTIONS } from "../../src/shared/harness_connections";
import {
  PUBLISHED_PACKAGE_VERSION,
  installCommands,
} from "../../frontend/src/components/onepager/onepager_copy";

describe("published package guidance", () => {
  it("keeps served reader and install guidance on the shipped release", () => {
    const root = join(__dirname, "../..");
    const paths = ["README.md", "docs/README.md"];
    const walk = (dir: string) => {
      for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
        const relative = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(relative);
        else if (entry.name.endsWith(".md")) paths.push(relative);
      }
    };
    walk("docs/topics");
    walk("docs/guides/connections");
    for (const path of paths) {
      const text = readFileSync(join(root, path), "utf8");
      expect(text, path).not.toMatch(/neotoma@0\.25\.0|unreleased v0\.26\.0|v0\.26\.0 candidate|v0\.26\.0 candidates are not yet released/i);
    }
    for (const connection of CONNECTIONS)
      expect(connection.evidence.releasePin).toBe("b6ae615964bdc4ac2eed4bbd7b0429c4107afc0d");
  });
  it("keeps the public install command versionless", () => {
    expect(PUBLISHED_PACKAGE_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    expect(installCommands("claude-code")).toContain("npm install -g neotoma\n");
    expect(installCommands("claude-code")).not.toMatch(/npm install -g neotoma@/);
    expect(installCommands("claude-code")).toContain("neotoma init");
  });
});

const response = (body: string, status = 200) => new Response(body, { status });

describe("published site version", () => {
  it("uses npm latest for a successful build lookup", async () => {
    const fetchImpl = vi.fn(async () => response('{"version":"9.8.7"}')) as unknown as typeof fetch;
    expect(await resolveSiteVersion(fetchImpl, 1)).toBe("9.8.7");
  });

  it("retries and uses the committed version when npm is unreadable", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await resolveSiteVersion(fetchImpl, 3, async () => {})).toBe(committedSiteVersion);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("using committed site version"));
    warning.mockRestore();
  });

  it("embeds the resolved npm version in static HTML metadata", async () => {
    vi.stubEnv("VITE_PUBLISHED_PACKAGE_VERSION", "9.8.7");
    vi.resetModules();
    const { injectRouteMetaIntoHtml } = await import("../../frontend/src/site/seo_metadata");
    const html = injectRouteMetaIntoHtml('<html><head><script type="application/ld+json">{}</script></head><body></body></html>', "/");
    expect(html).toContain('"softwareVersion":"9.8.7"');
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("embeds the committed version when npm is unavailable", async () => {
    vi.stubEnv("VITE_PUBLISHED_PACKAGE_VERSION", "");
    vi.resetModules();
    const { injectRouteMetaIntoHtml } = await import("../../frontend/src/site/seo_metadata");
    const html = injectRouteMetaIntoHtml('<html><head><script type="application/ld+json">{}</script></head><body></body></html>', "/");
    expect(html).toContain(`"softwareVersion":"${committedSiteVersion}"`);
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("passes a current static page", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      response(url.includes("registry.npmjs.org") ? '{"version":"9.8.7"}' : '<script type="application/ld+json">{"softwareVersion":"9.8.7"}</script>')
    ) as unknown as typeof fetch;
    await expect(checkLiveSiteVersion("https://example.test/", fetchImpl)).resolves.toBeUndefined();
  });

  it("fails a stale static page", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      response(url.includes("registry.npmjs.org") ? '{"version":"9.8.7"}' : '<script type="application/ld+json">{"softwareVersion":"9.8.6"}</script>')
    ) as unknown as typeof fetch;
    await expect(checkLiveSiteVersion("https://example.test/", fetchImpl)).rejects.toThrow("differs from npm latest");
  });
});
