/**
 * Fail-closed reads of the user's Neotoma config file (`config.json`).
 *
 * The file can carry an API target (`base_url`) and the local storage choice
 * (`preferred_env`). Treating an unreadable or malformed file as empty would
 * silently drop those values and fall through to local storage, so only a
 * missing file is treated as "no config". Every other failure throws a
 * `ConfigFileError` that names the file and the reason, never its contents.
 */
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import { EnvSelectorError, parseEnvSelector } from "./env_selector.js";

export class ConfigFileError extends Error {
  constructor(
    public readonly configPath: string,
    reason: string
  ) {
    super(
      `Cannot use the Neotoma config file ${configPath}: ${reason}. ` +
        `Fix or remove the file; Neotoma does not fall back to defaults while it is unusable.`
    );
    this.name = "ConfigFileError";
  }
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function readErrorReason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code ? `it could not be read (${code})` : "it could not be read";
}

/**
 * Parses config text. Throws `ConfigFileError` unless it is a JSON object whose
 * `base_url` (when present) is a string and whose `preferred_env` (when
 * present) is a recognized environment. The parser's message is not used, as
 * it can quote file contents.
 */
export function parseConfigFileText(raw: string, configPath: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigFileError(configPath, "it is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigFileError(configPath, "it is not a JSON object");
  }
  const baseUrl = (parsed as Record<string, unknown>).base_url;
  if (baseUrl !== undefined && baseUrl !== null && typeof baseUrl !== "string") {
    throw new ConfigFileError(configPath, "its base_url is not a string");
  }
  try {
    parseEnvSelector(
      (parsed as Record<string, unknown>).preferred_env,
      "the stored config preferred_env"
    );
  } catch (err) {
    if (!(err instanceof EnvSelectorError)) throw err;
    throw new ConfigFileError(configPath, "its preferred_env is not dev or prod");
  }
  return parsed as Record<string, unknown>;
}

/** Returns `null` only when the file does not exist; throws `ConfigFileError` otherwise. */
export async function readConfigFile(configPath: string): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await fs.readFile(configPath, "utf-8");
  } catch (err) {
    if (isMissing(err)) return null;
    throw new ConfigFileError(configPath, readErrorReason(err));
  }
  return parseConfigFileText(raw, configPath);
}

/** Synchronous variant of `readConfigFile` with the same contract. */
export function readConfigFileSync(configPath: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf-8");
  } catch (err) {
    if (isMissing(err)) return null;
    throw new ConfigFileError(configPath, readErrorReason(err));
  }
  return parseConfigFileText(raw, configPath);
}
