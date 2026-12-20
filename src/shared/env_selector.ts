/**
 * Validation for every value that selects which environment (and so which
 * database and API port) the CLI uses: the `--env` flag, `NEOTOMA_ENV`,
 * `NEOTOMA_SESSION_ENV`, `NEOTOMA_CLI_PREFERRED_ENV` and the stored config
 * `preferred_env`.
 *
 * An absent value (unset, null or blank) means "no selection" and the caller
 * applies its default. Any other value must be recognized; an unrecognized
 * value throws an error that names its source, never its contents, so a typo
 * cannot silently fall through to a build-origin or port heuristic and open
 * the other database.
 */

/** Where an environment selector came from. */
export type EnvSelectorSource =
  | "--env"
  | "NEOTOMA_ENV"
  | "NEOTOMA_SESSION_ENV"
  | "NEOTOMA_CLI_PREFERRED_ENV"
  | "the stored config preferred_env";

export type EnvSelection = "dev" | "prod";

/** Recognized spellings, shared by every selector. */
const RECOGNIZED: ReadonlyMap<string, EnvSelection> = new Map([
  ["dev", "dev"],
  ["development", "dev"],
  ["prod", "prod"],
  ["production", "prod"],
]);

/**
 * `NEOTOMA_ENV` also recognizes `test` (see `src/shared/environment.ts`).
 * `src/config.ts` gives `test` the development data directory, so it selects
 * the development database here too.
 */
const NEOTOMA_ENV_EXTRA: ReadonlyMap<string, EnvSelection> = new Map([["test", "dev"]]);

/** Error for an unrecognized selector. The value is never included. */
export class EnvSelectorError extends Error {
  constructor(public readonly source: EnvSelectorSource) {
    super(
      `The environment selected via ${source} is not recognized (value redacted). ` +
        `Use dev or prod, or unset it to use the default; ` +
        `Neotoma does not fall back to a build or port default.`
    );
    this.name = "EnvSelectorError";
  }
}

/**
 * Returns the selection, `null` when the value is absent, and throws
 * `EnvSelectorError` for any other value.
 */
export function parseEnvSelector(value: unknown, source: EnvSelectorSource): EnvSelection | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new EnvSelectorError(source);
  const normalized = value.trim().toLowerCase();
  if (normalized === "") return null;
  const selection =
    RECOGNIZED.get(normalized) ??
    (source === "NEOTOMA_ENV" ? NEOTOMA_ENV_EXTRA.get(normalized) : undefined);
  if (!selection) throw new EnvSelectorError(source);
  return selection;
}
