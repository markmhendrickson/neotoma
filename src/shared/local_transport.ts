import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, open } from "node:fs/promises";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import createClient from "openapi-fetch";
import type { paths } from "./openapi_types.js";
import { isEmbeddedMode, runtimeEnv, userStateDir } from "../config_embedded.js";
import { readConfigFileSync } from "./config_file.js";
import { parseEnvSelector, type EnvSelection } from "./env_selector.js";
import {
  LOCAL_TRANSPORT_CALLER_SOURCE,
  classifyBaseUrlTarget,
  invalidTargetOnLocalTransportError,
  remoteTargetOnLocalTransportError,
} from "./base_url_target.js";

type LocalTransportClient = ReturnType<typeof createClient<paths>>;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/** Base URL of the started local API child (`http://127.0.0.1:<port>`). */
let localClientPromise: Promise<string> | null = null;
let localApiChild: ChildProcess | null = null;
let localTransportKillHandler: (() => void) | null = null;

function resolveProjectRoot(): string {
  return __dirname.includes("/dist/") || __dirname.endsWith("/dist/shared")
    ? join(__dirname, "..", "..")
    : join(__dirname, "..", "..");
}

function portFromBaseUrl(baseUrl?: string): number | null {
  if (!baseUrl) return null;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.port) return Number(parsed.port);
    return parsed.protocol === "https:" ? 443 : 80;
  } catch {
    return null;
  }
}

/**
 * Reads preferred_env from ~/.config/neotoma/config.json. Returns null when the
 * file is missing or sets no preferred_env; an unreadable or malformed file, or
 * an unrecognized preferred_env, throws (fail closed) rather than silently
 * choosing the default database.
 */
function readPreferredEnvFromCliConfig(): "production" | "development" | null {
  const parsed = readConfigFileSync(join(userStateDir(), "config.json"));
  return toTransportEnv(parseEnvSelector(parsed?.preferred_env, "the stored config preferred_env"));
}

function toTransportEnv(selection: EnvSelection | null): "production" | "development" | null {
  if (selection === null) return null;
  return selection === "prod" ? "production" : "development";
}

/**
 * Resolves the environment for the local transport child process, in priority order:
 *   1. NEOTOMA_ENV ("production" | "development") — set by bootstrap (`neotoma dev`/`prod`)
 *   2. NEOTOMA_SESSION_ENV ("prod" | "dev") — set by `--env` flag in runCli
 *   3. NEOTOMA_CLI_PREFERRED_ENV ("prod" | "dev") — inherited from parent session
 *   4. preferred_env in ~/.config/neotoma/config.json — sticky across invocations
 *   5a. Build-origin heuristic: dist/ builds are npm-installed end-user installs → production
 *   5b. Port inference from baseUrl (3180 → production, else development) — source-checkout fallback
 *
 * Each selector is validated when it is reached: an unrecognized value throws
 * `EnvSelectorError` naming its source instead of falling through to a later
 * selector or to the build/port heuristic. Only an absent value falls through.
 *
 * Exported for unit tests. Do NOT call port inference first — that is the bug this
 * function exists to prevent (silent dev/prod DB file split based on whichever API
 * happens to be running). dist/ builds default to production because an end user who
 * installed Neotoma via npm should never silently hit the development DB.
 */
export function resolveLocalTransportEnv(baseUrl?: string): "production" | "development" {
  const env = runtimeEnv();
  const explicitEnv = toTransportEnv(parseEnvSelector(env.NEOTOMA_ENV, "NEOTOMA_ENV"));
  if (explicitEnv) return explicitEnv;

  const sessionEnv = toTransportEnv(
    parseEnvSelector(env.NEOTOMA_SESSION_ENV, "NEOTOMA_SESSION_ENV")
  );
  if (sessionEnv) return sessionEnv;

  const preferredEnv = toTransportEnv(
    parseEnvSelector(env.NEOTOMA_CLI_PREFERRED_ENV, "NEOTOMA_CLI_PREFERRED_ENV")
  );
  if (preferredEnv) return preferredEnv;

  const configPreferred = readPreferredEnvFromCliConfig();
  if (configPreferred) return configPreferred;

  // Step 5a: build-origin heuristic — dist/ = npm install = end-user install = prod default.
  // Source checkouts (__dirname contains "/src/shared") fall through to port inference.
  //
  // NEOTOMA_TEST_SIMULATE_DIST_BUILD is an internal test hook that allows unit tests to
  // exercise this branch without physically running from a dist/ directory. It MUST NOT
  // be set in production — doing so forces production mode regardless of actual build origin.
  if (__dirname.includes("/dist/") || runtimeEnv().NEOTOMA_TEST_SIMULATE_DIST_BUILD === "1")
    return "production";

  // Step 5b: port inference (source checkout only)
  const port = portFromBaseUrl(baseUrl);
  if (port === 3180) return "production";
  return "development";
}

/**
 * Checks whether the resolved env and baseUrl port disagree (e.g., env="development"
 * but baseUrl points to :3180). Emits a warning to stderr so silent mismatches between
 * the running API's DB file and the local transport's DB file are surfaced.
 */
function warnOnEnvBaseUrlMismatch(
  resolvedEnv: "production" | "development",
  baseUrl?: string
): void {
  const port = portFromBaseUrl(baseUrl);
  if (port == null) return;
  const portSuggestsProd = port === 3180;
  const portSuggestsDev = port === 3080;
  if (!portSuggestsProd && !portSuggestsDev) return;
  const envIsProd = resolvedEnv === "production";
  const mismatch = (portSuggestsProd && !envIsProd) || (portSuggestsDev && envIsProd);
  if (!mismatch) return;
  const apiDb = portSuggestsProd ? "neotoma.prod.db (production)" : "neotoma.db (development)";
  const localDb = envIsProd ? "neotoma.prod.db (production)" : "neotoma.db (development)";
  const fix = portSuggestsProd ? "--env prod (or `neotoma prod`)" : "--env dev (or `neotoma dev`)";
  process.stderr.write(
    `Warning: local transport env mismatch. Running API at :${port} serves ${apiDb}, ` +
      `but local transport will spawn with ${localDb}. Reads and writes may target different ` +
      `SQLite files. Use ${fix} to align, or set NEOTOMA_ENV explicitly.\n`
  );
}

/**
 * Client for the local API child the CLI starts on 127.0.0.1. The child is the
 * same API server as `neotoma api start`, so it verifies AAuth signatures on
 * every route. `fetch` is the caller's: `createApiClient` passes the fetch that
 * applies the CLI credential rule (`decideCliCredentials`), so a request to
 * the child is signed, carries the bearer, or is refused exactly as a request
 * to a remote API would be. The child is started once per process; the client
 * (token and fetch) is built per call, so one command's credentials never
 * carry into the next.
 */
export async function getLocalTransportClient(options: {
  token?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}): Promise<LocalTransportClient> {
  if (isEmbeddedMode()) {
    throw new Error(
      "The local transport is not available in embedded mode: it starts a separate local API process."
    );
  }
  // The caller's base URL names the target it meant to reach. Refuse it here,
  // at the sink, unless it is local: a remote or unparseable target must never
  // be served silently from local storage, whichever caller got here.
  const target = classifyBaseUrlTarget(options.baseUrl);
  if (target?.kind === "invalid") throw invalidTargetOnLocalTransportError();
  if (target?.kind === "remote") {
    throw remoteTargetOnLocalTransportError(LOCAL_TRANSPORT_CALLER_SOURCE);
  }
  const localBaseUrl = await startLocalTransport(options.baseUrl);
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  return createClient<paths>({
    baseUrl: localBaseUrl,
    headers,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
}

async function startLocalTransport(baseUrl: string | undefined): Promise<string> {
  const options = { baseUrl };
  if (!localClientPromise) {
    localClientPromise = (async () => {
      const env = resolveLocalTransportEnv(options.baseUrl);
      warnOnEnvBaseUrlMismatch(env, options.baseUrl);
      const projectRoot = resolveProjectRoot();
      const actionsPath = join(projectRoot, "dist", "actions.js");
      await access(actionsPath);

      const port = await new Promise<number>((resolve, reject) => {
        const probe = http.createServer();
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", () => {
          const addr = probe.address();
          if (!addr || typeof addr === "string") {
            probe.close();
            reject(new Error("Failed to allocate local transport port"));
            return;
          }
          const chosen = addr.port;
          probe.close((err) => (err ? reject(err) : resolve(chosen)));
        });
      });

      // Same session log path as CLI: one log per env so CLI and MCP append to the same file
      const sessionLogDir = join(projectRoot, "data", "logs");
      const sessionLogBasename = env === "production" ? "session.prod.log" : "session.log";
      const sessionLogPath = join(sessionLogDir, sessionLogBasename);
      await mkdir(sessionLogDir, { recursive: true });
      const logFd = await open(sessionLogPath, "a");
      const logStream = logFd.createWriteStream();
      const header =
        "\n--- neotoma session (started by MCP) " +
        env +
        " (" +
        new Date().toISOString() +
        ") ---\n";
      logStream.write(header);

      localApiChild = spawn(process.execPath, [actionsPath], {
        cwd: projectRoot,
        env: {
          // Standard mode only (getLocalTransportClient refuses in embedded mode); the local
          // API child needs the host's full environment. runtime-env-ok
          ...process.env,
          NEOTOMA_ENV: env,
          HTTP_PORT: String(port),
          NEOTOMA_HTTP_PORT: String(port),
          // The child is reached only at 127.0.0.1:<port>: bind there, and
          // verify AAuth signatures against that authority rather than a
          // public URL inherited from the environment.
          NEOTOMA_HTTP_HOST: "127.0.0.1",
          NEOTOMA_AAUTH_AUTHORITY: `127.0.0.1:${port}`,
        },
        stdio: ["ignore", logStream, logStream],
      });
      localApiChild.once("exit", () => {
        logStream.end();
      });

      const killChild = () => {
        if (localApiChild && !localApiChild.killed) localApiChild.kill("SIGTERM");
      };
      localTransportKillHandler = killChild;
      process.once("exit", killChild);
      process.once("SIGINT", killChild);
      process.once("SIGTERM", killChild);

      let healthy = false;
      const started = Date.now();
      while (Date.now() - started < 20000) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/health`, {
            signal: AbortSignal.timeout(1500),
          });
          if (res.ok) {
            healthy = true;
            break;
          }
        } catch {
          // Retry until timeout.
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (!healthy) {
        throw new Error("Local transport API failed to start");
      }

      return `http://127.0.0.1:${port}`;
    })();
  }

  return localClientPromise;
}

export async function shutdownLocalTransport(): Promise<void> {
  if (localTransportKillHandler) {
    process.removeListener("exit", localTransportKillHandler);
    process.removeListener("SIGINT", localTransportKillHandler);
    process.removeListener("SIGTERM", localTransportKillHandler);
    localTransportKillHandler = null;
  }

  const child = localApiChild;
  localApiChild = null;
  localClientPromise = null;
  if (!child || child.exitCode != null || child.killed) return;

  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    let settled = false;
    const timeoutId = setTimeout(() => {
      if (!child.killed && child.exitCode == null) child.kill("SIGKILL");
      finish();
    }, 2000);
    timeoutId.unref?.();
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      child.removeListener("exit", onExit);
      resolve();
    };
    const onExit = () => finish();
    child.once("exit", onExit);
  });
}
