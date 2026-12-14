import { pathToFileURL } from "node:url";
import { REPO_VERSION } from "../frontend/src/site/site_data";

export async function checkSitePublishedVersion(
  getRegistryVersion: () => Promise<string>,
  siteVersion = REPO_VERSION
): Promise<void> {
  const registryVersion = await getRegistryVersion();
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(registryVersion)) {
    throw new Error("npm registry returned an invalid neotoma version");
  }
  if (siteVersion !== registryVersion) {
    throw new Error(`Site install version ${siteVersion} differs from npm ${registryVersion}`);
  }
}

async function getRegistryVersion(): Promise<string> {
  const response = await fetch("https://registry.npmjs.org/neotoma/latest");
  if (!response.ok) throw new Error(`npm registry request failed: HTTP ${response.status}`);
  const data: unknown = await response.json();
  if (typeof data !== "object" || data === null || !("version" in data)) {
    throw new Error("npm registry response has no version");
  }
  return String(data.version);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkSitePublishedVersion(getRegistryVersion)
    .then(() => console.log(`Site install version ${REPO_VERSION} matches npm`))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
