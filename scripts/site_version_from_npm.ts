/** Resolve the version used by the static site build. */
import { readFileSync } from "node:fs";

const fallbackPath = new URL("../frontend/src/site/published_package_version.json", import.meta.url);
export const committedSiteVersion: string = (JSON.parse(readFileSync(fallbackPath, "utf8")) as { version: string }).version;

export async function resolveSiteVersion(
  fetchImpl: typeof fetch = fetch,
  attempts = 3,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms))
): Promise<string> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl("https://registry.npmjs.org/neotoma/latest", {
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) throw new Error(`npm registry HTTP ${response.status}`);
      const payload = (await response.json()) as { version?: unknown };
      if (typeof payload.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(payload.version)) {
        throw new Error("npm registry returned an invalid version");
      }
      return payload.version;
    } catch (error) {
      if (attempt === attempts) {
        console.warn(`Warning: npm latest unavailable (${String(error)}); using committed site version ${committedSiteVersion}.`);
      } else {
        await wait(250 * attempt);
      }
    }
  }
  return committedSiteVersion;
}
