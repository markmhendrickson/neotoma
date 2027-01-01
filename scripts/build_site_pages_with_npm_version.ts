#!/usr/bin/env tsx
/** Build the browser bundle and static export with the same resolved npm version. */
import { spawnSync } from "node:child_process";
import { resolveSiteVersion } from "./site_version_from_npm";

const version = await resolveSiteVersion();
const env = { ...process.env, VITE_PUBLISHED_PACKAGE_VERSION: version };
for (const [command, args] of [
  ["npm", ["run", "build:ui"]],
  ["tsx", ["--tsconfig", "frontend/tsconfig.json", "scripts/build_github_pages_site.tsx"]],
] as const) {
  const result = spawnSync(command, args, { stdio: "inherit", env, shell: process.platform === "win32" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
