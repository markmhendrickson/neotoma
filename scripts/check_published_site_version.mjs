import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const pinPath = resolve(root, "frontend/src/site/published_package_version.json");
const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

try {
  const pinned = JSON.parse(readFileSync(pinPath, "utf8")).version;
  if (typeof pinned !== "string" || !semver.test(pinned)) {
    throw new Error("Site published package version pin is missing or invalid");
  }

  const output = execFileSync("npm", ["view", "neotoma", "version", "--json"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
  }).trim();
  const published = JSON.parse(output);
  if (typeof published !== "string" || !semver.test(published)) {
    throw new Error("npm returned an invalid published version");
  }
  if (pinned !== published) {
    throw new Error(`Site pin ${pinned} does not match npm latest ${published}`);
  }
  console.log(`Site install guidance matches npm latest ${published}`);
} catch (error) {
  console.error(`Published site version check failed: ${error.message}`);
  process.exitCode = 1;
}
