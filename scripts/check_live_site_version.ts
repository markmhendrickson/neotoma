#!/usr/bin/env tsx
/** Compare a deployed page's static SoftwareApplication version with npm latest. */
export async function checkLiveSiteVersion(url: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const [site, registry] = await Promise.all([
    fetchImpl(url),
    fetchImpl("https://registry.npmjs.org/neotoma/latest"),
  ]);
  if (!site.ok || !registry.ok) throw new Error(`Unable to read site or npm (HTTP ${site.status}, ${registry.status})`);
  const html = await site.text();
  const npmVersion = (await registry.json() as { version?: unknown }).version;
  if (typeof npmVersion !== "string" || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(npmVersion)) {
    throw new Error("npm latest version is invalid");
  }
  const match = html.match(/"softwareVersion"\s*:\s*"([^"]+)"/);
  if (!match) throw new Error("Static HTML has no SoftwareApplication softwareVersion");
  if (match[1] !== npmVersion) throw new Error(`Static site version ${match[1]} differs from npm latest ${npmVersion}`);
  console.log(`Static site version matches npm latest: ${npmVersion}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const url = process.argv[2];
  if (!url || !/^https?:\/\//.test(url)) {
    console.error("Usage: npx tsx scripts/check_live_site_version.ts <site-url>");
    process.exitCode = 1;
  } else {
    checkLiveSiteVersion(url).catch((error) => {
      console.error(String(error));
      process.exitCode = 1;
    });
  }
}
