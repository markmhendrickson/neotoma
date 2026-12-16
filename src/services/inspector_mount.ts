/**
 * Centralized Inspector SPA mount resolver and installer.
 *
 * Single source of truth for "where is the Inspector for this server":
 *   DISABLE > PUBLIC_INSPECTOR_URL > STATIC_DIR > bundled fallback
 *
 * Used by actions.ts (Express mount) and root_landing (landing-page link).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type express from "express";
import type { RequestHandler, Response } from "express";
import expressStatic from "express";
import {
  injectInspectorSkin,
  resolveInspectorSkin,
  type ResolvedInspectorSkin,
} from "./inspector_skin.js";
import { runtimeEnv } from "../config_embedded.js";
import { isSearchIndexingAllowed, privateInstanceRobotsMiddleware } from "./sandbox_mode.js";

const DEFAULT_BASE_PATH = "/inspector";

export interface InspectorMountConfig {
  kind: "disabled" | "external" | "local";
  basePath: string;
  /** Absolute URL for external Inspector; undefined for local/disabled. */
  externalUrl?: string;
  /** Filesystem directory to serve; undefined for external/disabled. */
  staticDir?: string;
}

/**
 * Resolve the package root by walking up from this file's directory until we
 * find a directory containing package.json. Works for source checkouts,
 * npm-installed packages, and Docker.
 */
function resolvePackageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i++) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dir;
}

/**
 * Resolve the bundled Inspector dist directory. Returns null when the
 * bundled dist is not present (e.g. submodule not built, or SKIP_INSPECTOR_BUILD).
 */
export function resolveBundledInspectorDir(): string | null {
  const root = resolvePackageRoot();
  const distDir = path.join(root, "dist", "inspector");
  if (fs.existsSync(path.join(distDir, "index.html"))) return distDir;

  // Source-checkout fallback: inspector/dist when the submodule is built.
  const submoduleDistDir = path.join(root, "inspector", "dist");
  if (fs.existsSync(path.join(submoduleDistDir, "index.html"))) return submoduleDistDir;

  return null;
}

/**
 * Determine the Inspector configuration from environment variables.
 *
 * Precedence: DISABLE > PUBLIC_INSPECTOR_URL > STATIC_DIR > bundled fallback.
 */
export function resolveInspectorMount(env: NodeJS.ProcessEnv = runtimeEnv()): InspectorMountConfig {
  const basePath = (
    (env.NEOTOMA_INSPECTOR_BASE_PATH || DEFAULT_BASE_PATH).trim() || DEFAULT_BASE_PATH
  ).replace(/\/$/, "");
  const normalizedBase = basePath.startsWith("/") ? basePath : `/${basePath}`;

  if (env.NEOTOMA_INSPECTOR_DISABLE === "1") {
    return { kind: "disabled", basePath: normalizedBase };
  }

  const publicUrl = (env.NEOTOMA_PUBLIC_INSPECTOR_URL || "").trim();
  if (publicUrl) {
    return { kind: "external", basePath: normalizedBase, externalUrl: publicUrl };
  }

  const staticDir = (env.NEOTOMA_INSPECTOR_STATIC_DIR || "").trim();
  if (staticDir) {
    return { kind: "local", basePath: normalizedBase, staticDir };
  }

  if (env.NEOTOMA_INSPECTOR_BUNDLED_DISABLE === "1") {
    return { kind: "disabled", basePath: normalizedBase };
  }

  const bundledDir = resolveBundledInspectorDir();
  if (bundledDir) {
    return { kind: "local", basePath: normalizedBase, staticDir: bundledDir };
  }

  return { kind: "disabled", basePath: normalizedBase };
}

/**
 * Inject `<meta name="neotoma-api-base" content="<origin>">` into the
 * Inspector's index.html so the SPA discovers the API origin at runtime.
 */
export function injectInspectorApiBaseMeta(html: string, origin: string): string {
  const metaTag = `<meta name="neotoma-api-base" content="${origin}">`;
  const headIdx = html.indexOf("</head>");
  if (headIdx === -1) return html;
  return html.slice(0, headIdx) + metaTag + "\n" + html.slice(headIdx);
}

export function injectInspectorRobotsMeta(
  html: string,
  env: NodeJS.ProcessEnv = runtimeEnv()
): string {
  if (isSearchIndexingAllowed(env)) return html;
  const headIdx = html.indexOf("</head>");
  if (headIdx === -1) return html;
  const metaTag = '<meta name="robots" content="noindex, nofollow">';
  return html.slice(0, headIdx) + metaTag + "\n" + html.slice(headIdx);
}

/** `stampPath` must be the absolute path (e.g. `/inspector/__live/build_stamp`). */
export function appendInspectorLiveReloadScript(html: string, stampPath: string): string {
  const headIdx = html.indexOf("</head>");
  if (headIdx === -1) return html;
  const stampUrl = stampPath.replace(/\/{2,}/g, "/");
  const script = `<script>(function(){var u=${JSON.stringify(stampUrl)};var l=null;function c(){fetch(u,{cache:"no-store",credentials:"same-origin"}).then(function(r){return r.json()}).then(function(j){var s=String(j.stamp||"");if(l!==null&&s&&s!==l)location.reload();l=s;}).catch(function(){})}setInterval(c,2000);c();})();</script>`;
  return html.slice(0, headIdx) + script + "\n" + html.slice(headIdx);
}

/**
 * Read the Inspector's index.html from the given directory.
 */
export function readInspectorIndexHtml(dir: string): string | null {
  const indexPath = path.join(dir, "index.html");
  try {
    return fs.readFileSync(indexPath, "utf-8");
  } catch {
    return null;
  }
}

/** Serve direct index.html requests through the same shell injection as SPA routes. */
function sendInspectorIndexHtml(
  req: express.Request,
  res: express.Response,
  dir: string,
  env: NodeJS.ProcessEnv,
  skin: ResolvedInspectorSkin | null,
  buildStampPath?: string
): boolean {
  const shell = readInspectorIndexHtml(dir);
  if (!shell) return false;
  const origin = `${req.protocol}://${req.get("host") || "localhost"}`;
  let html = injectInspectorRobotsMeta(
    injectInspectorSkin(injectInspectorApiBaseMeta(shell, origin), skin),
    env
  );
  if (buildStampPath) html = appendInspectorLiveReloadScript(html, buildStampPath);
  if (!isSearchIndexingAllowed(env)) res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.set("Cache-Control", "no-store");
  res.type("text/html; charset=utf-8").send(html);
  return true;
}

/** Intercept HTML before any Inspector static handler can send its raw bytes. */
function guardInspectorStaticHtml(
  resolveDir: () => string,
  env: NodeJS.ProcessEnv,
  skin: ResolvedInspectorSkin | null,
  buildStampPath?: string
): express.RequestHandler {
  return (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    let decoded: string;
    try {
      decoded = decodeURIComponent(req.url.split("?")[0] ?? "");
    } catch {
      res.sendStatus(400);
      return;
    }
    if (decoded.includes("\0")) {
      res.sendStatus(400);
      return;
    }
    // Reject traversal before collapsing dot segments. The static root is never
    // allowed to become a parent of the configured Inspector directory.
    const segments = decoded.replace(/\\/g, "/").split("/");
    let depth = 0;
    for (const segment of segments) {
      if (segment === "..") depth--;
      else if (segment && segment !== ".") depth++;
      if (depth < 0) {
        res.sendStatus(404);
        return;
      }
    }
    const normalized = path.posix.normalize(`/${segments.join("/")}`).replace(/\/+$/, "") || "/";
    if (!normalized.toLowerCase().endsWith(".html")) return next();
    if (normalized.toLowerCase() !== "/index.html") {
      res.sendStatus(404);
      return;
    }
    const dir = resolveDir();
    try {
      const root = fs.realpathSync(dir);
      const shell = fs.realpathSync(path.join(dir, "index.html"));
      const relative = path.relative(root, shell);
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        res.sendStatus(404);
        return;
      }
    } catch {
      res.sendStatus(404);
      return;
    }
    if (!sendInspectorIndexHtml(req, res, dir, env, skin, buildStampPath)) {
      res.sendStatus(404);
    }
  };
}

/**
 * Fingerprint for `vite build --watch` output used by live-reload polling.
 *
 * Using only `index.html` mtime misses lazy-route / code-split rebuilds:
 * those updates often touch only `assets/*.js` while the HTML shell stays
 * byte-identical, so the stamp must consider built assets too.
 */
/**
 * Normalize the pathname used for Inspector routing checks (SPA vs Vite assets).
 * Collapses duplicate slashes and strips query/hash fragments; decodes
 * percent-escapes so `/inspector//assets/x` and encoded variants still match.
 */
export function normalizeInspectorUrlPathname(pathname: string): string {
  let p = pathname.split("?")[0]?.split("#")[0] ?? pathname;
  try {
    p = decodeURIComponent(p);
  } catch {
    /* keep undecoded fragment */
  }
  return p.replace(/\/{2,}/g, "/");
}

/**
 * True when the URL is a Vite-emitted static file under the Inspector mount
 * (`/inspector/assets/...` by default). The SPA shell handler must not respond
 * with index.html for these paths: missing chunks would be served as
 * text/html and break strict MIME checks (blank shell + console errors).
 */
export function isInspectorViteAssetUrlPath(basePath: string, pathname: string): boolean {
  const path = normalizeInspectorUrlPathname(pathname);
  const normalizedBase = normalizeInspectorUrlPathname(basePath.replace(/\/$/, "") || "");
  return path.startsWith(`${normalizedBase}/assets/`);
}

export function computeInspectorBuildOutputStamp(staticDir: string): number {
  let max = 0;
  const indexPath = path.join(staticDir, "index.html");
  try {
    max = Math.max(max, fs.statSync(indexPath).mtimeMs);
  } catch {
    return 0;
  }
  const assetsDir = path.join(staticDir, "assets");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(assetsDir, { withFileTypes: true });
  } catch {
    return max;
  }
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const fp = path.join(assetsDir, ent.name);
    try {
      const st = fs.statSync(fp);
      if (st.mtimeMs > max) max = st.mtimeMs;
    } catch {
      /* skip race / deleted between readdir and stat */
    }
  }
  return max;
}

/**
 * Install the Inspector SPA mount on an Express app.
 *
 * Registered before auth middleware so the SPA shell and assets are reachable
 * without a bearer token — the API calls the Inspector makes still flow
 * through the normal auth stack.
 */
function isInspectorLiveBuildEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.NEOTOMA_INSPECTOR_LIVE_BUILD === "1";
}

function resolveLiveInspectorStaticDir(currentDir: string): string {
  const root = resolvePackageRoot();
  const sourceFallbackDir = path.join(root, "inspector", "dist");
  const primaryBundledDir = path.join(root, "dist", "inspector");
  if (
    path.resolve(currentDir) === path.resolve(sourceFallbackDir) &&
    fs.existsSync(path.join(primaryBundledDir, "index.html"))
  ) {
    return primaryBundledDir;
  }
  return currentDir;
}

export function installInspectorMount(
  app: express.Application,
  env: NodeJS.ProcessEnv = runtimeEnv(),
  logger: { info: (msg: string) => void; warn: (msg: string) => void }
): void {
  const cfg = resolveInspectorMount(env);
  const inspectorLiveBuild = isInspectorLiveBuildEnabled(env);

  if (cfg.kind === "disabled") {
    logger.info("[Inspector] Disabled or no built SPA found; /inspector will not be served.");
    return;
  }

  if (cfg.kind === "external") {
    logger.info(`[Inspector] External Inspector configured at ${cfg.externalUrl}; no local mount.`);
    return;
  }

  const { basePath } = cfg;
  let { staticDir } = cfg;
  if (!staticDir) return;

  const activeSkin: ResolvedInspectorSkin | null = resolveInspectorSkin(env);
  app.use(privateInstanceRobotsMiddleware(env));
  if (activeSkin) {
    logger.info(`[Inspector] Skin active: ${activeSkin.name} (from ${activeSkin.source_path})`);
  }

  // NOTE: This legacy `/inspector/*` mount is retained only as an asset/shell
  // surface for back-compat. The SPA is now served at `/` via content
  // negotiation: `installInspectorRootStaticAssets` serves `/assets/*`, and
  // `installInspectorSpaShellEarly` serves the shell to browsers
  // (Accept: text/html) on SPA client routes (`/sources`, `/entities/:id`, …)
  // BEFORE the data routes return JSON. The API route namespace overlap is
  // resolved by Accept-based dispatch, not by a path prefix — no `/api/*`
  // migration is required. Callers preferring a hard cutover replace this
  // mount with `installInspectorLegacyRedirect` (308 `/inspector → /`).
  if (inspectorLiveBuild) {
    staticDir = resolveLiveInspectorStaticDir(staticDir);
  }

  try {
    const rawHtml = readInspectorIndexHtml(staticDir);
    if (!rawHtml) {
      logger.warn(`[Inspector] index.html not found in ${staticDir}; skipping mount.`);
      return;
    }

    // Align with Vite non-root base: `/inspector` → `/inspector/` so asset URLs resolve.
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      if (req.path !== basePath) return next();
      const suffix = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
      res.redirect(308, suffix ? `${basePath}/${suffix}` : `${basePath}/`);
    });

    // Live-build mode re-reads index.html on every SPA request and injects a
    // stamp poller. Without it, we still re-read index.html on each SPA shell
    // request so `vite build --watch` (new hashed assets) is visible after a
    // hard refresh; caching the shell in memory would serve stale script hrefs
    // until the API restarts (broken chunks → HTML MIME errors).

    const buildStampPath = `${basePath}/__live/build_stamp`.replace(/\/{2,}/g, "/");

    app.use(
      basePath,
      guardInspectorStaticHtml(
        () => (inspectorLiveBuild ? resolveLiveInspectorStaticDir(staticDir) : staticDir),
        env,
        activeSkin,
        inspectorLiveBuild ? buildStampPath : undefined
      )
    );

    app.get(`${basePath}/index.html`, (req, res, next) => {
      const activeDir = inspectorLiveBuild ? resolveLiveInspectorStaticDir(staticDir) : staticDir;
      if (
        !sendInspectorIndexHtml(
          req,
          res,
          activeDir,
          env,
          activeSkin,
          inspectorLiveBuild ? buildStampPath : undefined
        )
      )
        next();
    });

    if (inspectorLiveBuild) {
      app.get(buildStampPath, (_req, res) => {
        const activeStaticDir = inspectorLiveBuild
          ? resolveLiveInspectorStaticDir(staticDir)
          : staticDir;
        const stamp = computeInspectorBuildOutputStamp(activeStaticDir);
        if (!stamp) {
          res.status(404).type("application/json").json({ error: "no_index" });
          return;
        }
        res.set("Cache-Control", "no-store");
        res.type("application/json");
        res.json({ stamp, dir: activeStaticDir });
      });

      app.use(
        basePath,
        (req: express.Request, res: express.Response, next: express.NextFunction) => {
          if (req.method !== "GET" && req.method !== "HEAD") return next();
          if (req.path === "/" || req.path === "" || req.path.startsWith("/__live")) {
            return next();
          }

          const activeStaticDir = resolveLiveInspectorStaticDir(staticDir);
          let requested: string;
          try {
            requested = decodeURIComponent(req.path.replace(/^\/+/, ""));
          } catch {
            res.sendStatus(400);
            return;
          }
          const candidate = path.resolve(activeStaticDir, requested);
          const relative = path.relative(activeStaticDir, candidate);
          if (relative.startsWith("..") || path.isAbsolute(relative)) return next();

          try {
            if (!fs.statSync(candidate).isFile()) return next();
          } catch {
            return next();
          }

          res.set("Cache-Control", "no-store");
          res.sendFile(candidate);
        }
      );
    }

    const staticOptions = {
      index: false,
      fallthrough: true,
      maxAge: inspectorLiveBuild ? 0 : "1h",
      setHeaders: inspectorLiveBuild
        ? (res: Response) => {
            res.setHeader("Cache-Control", "no-store");
          }
        : undefined,
    };

    if (inspectorLiveBuild) {
      const staticHandlerByDir = new Map<string, RequestHandler>();
      app.use(
        basePath,
        (req: express.Request, res: express.Response, next: express.NextFunction) => {
          const active = resolveLiveInspectorStaticDir(staticDir);
          let handler = staticHandlerByDir.get(active);
          if (!handler) {
            handler = expressStatic.static(active, staticOptions);
            staticHandlerByDir.set(active, handler);
          }
          handler(req, res, next);
        }
      );
    } else {
      app.use(basePath, expressStatic.static(staticDir, staticOptions));
    }

    app.get(
      [basePath, `${basePath}/*`],
      (req: express.Request, res: express.Response, next: express.NextFunction) => {
        if (req.method !== "GET") return next();
        const pathnameForChecks = normalizeInspectorUrlPathname(
          (req.originalUrl || req.url || "").split("?")[0]?.split("#")[0] || req.path || ""
        );
        if (pathnameForChecks.startsWith(`${basePath.replace(/\/$/, "")}/__live`)) {
          return next();
        }

        if (isInspectorViteAssetUrlPath(basePath, pathnameForChecks)) {
          res.status(404).type("text/plain; charset=utf-8").send("Not found");
          return;
        }

        const proto = req.protocol;
        const host = req.get("host") || "localhost";
        const origin = `${proto}://${host}`;

        if (inspectorLiveBuild) {
          const activeStaticDir = resolveLiveInspectorStaticDir(staticDir);
          const latest = readInspectorIndexHtml(activeStaticDir);
          if (!latest) return next();
          const html = appendInspectorLiveReloadScript(
            injectInspectorRobotsMeta(
              injectInspectorSkin(injectInspectorApiBaseMeta(latest, origin), activeSkin),
              env
            ),
            buildStampPath
          );
          res.set("Content-Type", "text/html; charset=utf-8");
          res.set("Cache-Control", "no-store");
          res.send(html);
          return;
        }

        const latestShell = readInspectorIndexHtml(staticDir);
        if (!latestShell) return next();
        const html = injectInspectorRobotsMeta(
          injectInspectorSkin(injectInspectorApiBaseMeta(latestShell, origin), activeSkin),
          env
        );

        res.set("Content-Type", "text/html; charset=utf-8");
        res.set("Cache-Control", "no-store");
        res.send(html);
      }
    );

    logger.info(
      `[Inspector] Serving SPA from ${staticDir} at ${basePath}${
        inspectorLiveBuild
          ? " (live rebuild: no HTML/asset cache; auto-reload when build output changes)"
          : ""
      }`
    );
  } catch (err) {
    logger.warn(`[Inspector] Failed to mount SPA: ${(err as Error).message}`);
  }
}

/**
 * Install Inspector static assets at the SERVER ROOT so the unified `/`
 * surface can resolve asset URLs (e.g. `/assets/index-abc.js`) and the
 * favicon. Registered BEFORE API routes so static-asset paths take
 * precedence; `express.static` with `index: false` + `fallthrough: true`
 * means non-matching paths fall through to the API.
 *
 * This is additive: the legacy `/inspector/*` mount (installInspectorMount)
 * continues to work. Together with the SPA fallback (installInspectorSpaFallback)
 * and a 308 redirect from `/inspector` → `/`, this delivers content-
 * negotiation unification (plan ent_1f176dbbe9a39e6bbad27f1f).
 */
export function installInspectorRootStaticAssets(
  app: express.Application,
  env: NodeJS.ProcessEnv = runtimeEnv(),
  logger: { info: (msg: string) => void; warn: (msg: string) => void }
): void {
  const bundledDir = resolveBundledInspectorDir();
  if (!bundledDir) {
    logger.info("[Inspector] No bundled SPA found; root-level static asset mount skipped.");
    return;
  }
  const inspectorLiveBuild = isInspectorLiveBuildEnabled(env);
  try {
    const activeSkin = resolveInspectorSkin(env);
    app.use(
      guardInspectorStaticHtml(
        () => (inspectorLiveBuild ? resolveLiveInspectorStaticDir(bundledDir) : bundledDir),
        env,
        activeSkin
      )
    );
    app.get("/index.html", (req, res, next) => {
      const activeDir = inspectorLiveBuild ? resolveLiveInspectorStaticDir(bundledDir) : bundledDir;
      if (!sendInspectorIndexHtml(req, res, activeDir, env, activeSkin)) next();
    });
    app.use(
      expressStatic.static(bundledDir, {
        index: false,
        fallthrough: true,
        maxAge: inspectorLiveBuild ? 0 : "1h",
        setHeaders: inspectorLiveBuild
          ? (res: Response) => {
              res.setHeader("Cache-Control", "no-store");
            }
          : undefined,
      })
    );
    logger.info(
      `[Inspector] Static assets mounted at / (from ${bundledDir}, falls through on miss).`
    );
  } catch (err) {
    logger.warn(`[Inspector] Failed to mount root-level static assets: ${(err as Error).message}`);
  }
}

/**
 * Install a 308 (permanent) redirect from `/inspector` and `/inspector/`
 * to `/` so legacy links continue to work. Deep paths like
 * `/inspector/entities/foo` are also redirected, preserving query and hash.
 *
 * Invoked from `src/actions.ts` in place of `installInspectorMount` to retire
 * the `/inspector` prefix: the SPA is served at `/` via content negotiation,
 * and legacy `/inspector/*` links 308-redirect to their unprefixed form.
 */
export function installInspectorLegacyRedirect(
  app: express.Application,
  logger: { info: (msg: string) => void; warn: (msg: string) => void }
): void {
  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const p = req.path;
    if (p !== "/inspector" && !p.startsWith("/inspector/")) return next();
    // Preserve query string and hash; trim the /inspector prefix.
    const stripped = p === "/inspector" ? "/" : p.slice("/inspector".length);
    const qsIdx = req.originalUrl.indexOf("?");
    const qs = qsIdx >= 0 ? req.originalUrl.slice(qsIdx) : "";
    res.redirect(308, `${stripped}${qs}`);
  });
  logger.info("[Inspector] Legacy /inspector → / redirect installed (308).");
}

/**
 * API-only prefixes: paths under these MUST NOT serve the Inspector SPA shell
 * via the content-negotiation fallback. These are JSON-only (or have their
 * own HTML surfaces, e.g. OAuth flows).
 *
 * Add to this list ONLY when a route is genuinely API-only and has no
 * corresponding Inspector page.
 */
const API_ONLY_PREFIXES: readonly string[] = [
  "/.well-known/",
  "/api/",
  "/openapi",
  // Exact spec routes: `isApiOnlyPath` matches a prefix only at a path-segment
  // boundary (`=== prefix` or `prefix + "/"`), so the bare `/openapi` entry
  // above does NOT cover the `.yaml` suffixes. List them explicitly — the
  // early SPA-shell handler runs BEFORE these routes, so without these a
  // browser GET to /openapi.yaml would be shadowed by the SPA shell.
  "/openapi.yaml",
  "/openapi_actions.yaml",
  "/robots.txt",
  "/favicon.ico",
  "/server-info",
  "/me",
  "/health",
  "/version",
  "/mcp/", // OAuth + MCP HTTP endpoints serve their own HTML or JSON
  "/oauth/",
  "/auth/",
  "/sandbox/session", // Session lifecycle endpoints, not browseable
  "/sync/",
  "/admin/",
];

/**
 * Returns true when the path is reserved for API-only handlers (no Inspector
 * SPA fallback). Trailing-slash safe.
 */
export function isApiOnlyPath(pathname: string): boolean {
  const normalized = normalizeInspectorUrlPathname(pathname);
  // Exception: the Inspector SPA owns `/oauth/callback` — it is a *client-side*
  // route (see inspector/src/pages/oauth_callback.tsx) that reads the `?code`
  // returned by the OAuth authorize flow and exchanges it for a token in the
  // browser. It must serve the SPA shell, NOT fall through to an API handler
  // (which would answer "Missing Bearer token"). The server's own OAuth
  // callbacks live under `/mcp/oauth/*` (still API-only via the `/mcp/` prefix),
  // so exempting this one bare path does not expose any server route.
  if (normalized === "/oauth/callback") return false;
  for (const prefix of API_ONLY_PREFIXES) {
    if (prefix.endsWith("/")) {
      if (normalized === prefix.slice(0, -1) || normalized.startsWith(prefix)) return true;
    } else {
      if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return true;
    }
  }
  return false;
}

/**
 * Entity rendered-page surfaces: `GET /entities/:id/html` and
 * `GET /entities/:id/markdown` serve a server-rendered published page (the
 * HTML variant supports `?access_token=` guest reads) directly to browsers
 * with `Accept: text/html`. These are NOT Inspector SPA client routes, so the
 * content-negotiation SPA-shell handler MUST exclude them — otherwise a
 * browser navigating to a published page would get the blank SPA shell
 * instead of the rendered page. Suffix-matched (not prefix), so it cannot be
 * expressed via {@link API_ONLY_PREFIXES}.
 */
export function isEntityRenderedSurfacePath(pathname: string): boolean {
  const normalized = normalizeInspectorUrlPathname(pathname);
  return /^\/entities\/[^/]+\/(html|markdown)$/.test(normalized);
}

/**
 * Parse an Accept header to decide whether the client prefers HTML.
 *
 * Returns true when:
 *   - The header contains a text/html media type with quality >= the highest
 *     other quality (default 1.0 when q is absent).
 *
 * Returns false when:
 *   - No Accept header (treated as JSON for back-compat with curl, agent
 *     fetches, and existing API clients that omit Accept).
 *   - Accept is wildcard-only (treated as JSON: agents and curl default).
 *   - Accept prefers application/json or text/markdown.
 *
 * The asymmetric default (wildcard → JSON, not HTML) preserves the agent
 * contract. Browsers explicitly send `text/html` in their Accept list (e.g.
 * Chrome's default starts with `text/html,application/xhtml+xml,...`), so
 * they get HTML; fetch/curl/agents get JSON.
 */
export function acceptPrefersHtml(accept: string | undefined): boolean {
  if (!accept || !accept.trim()) return false;
  const types = accept
    .split(",")
    .map((part) => {
      const [mediaTypeRaw, ...params] = part.split(";").map((s) => s.trim());
      const mediaType = (mediaTypeRaw ?? "").toLowerCase();
      let q = 1.0;
      for (const p of params) {
        const m = /^q=([0-9.]+)$/.exec(p);
        if (m) q = parseFloat(m[1] ?? "1");
      }
      return { mediaType, q };
    })
    .filter((t) => t.mediaType.length > 0);
  if (!types.length) return false;
  let htmlQ = -1;
  let bestNonHtmlQ = -1;
  for (const t of types) {
    if (t.mediaType === "text/html" || t.mediaType === "application/xhtml+xml") {
      if (t.q > htmlQ) htmlQ = t.q;
    } else if (t.mediaType === "*/*") {
      // */* alone does NOT prefer HTML; agent contract.
      continue;
    } else if (t.mediaType.startsWith("text/")) {
      // Other text/* types (markdown, plain, csv) are not HTML.
      if (t.q > bestNonHtmlQ) bestNonHtmlQ = t.q;
    } else {
      if (t.q > bestNonHtmlQ) bestNonHtmlQ = t.q;
    }
  }
  if (htmlQ < 0) return false;
  return htmlQ >= bestNonHtmlQ;
}

/**
 * Install the SPA fallback for content-negotiation unification.
 *
 * Registered LAST (after all API routes). For an unmatched GET request:
 *   - If Accept indicates HTML AND the path is not API-only, serve the
 *     Inspector shell. The SPA's client router resolves the path (real
 *     route → page; unknown → in-app 404).
 *   - Otherwise fall through to Express's default 404 handler.
 *
 * Mutations (POST/PATCH/DELETE) are never dispatched to HTML.
 *
 * The `Vary: Accept` header is set on every HTML response so caches do not
 * cross-contaminate JSON and HTML clients.
 */
/**
 * Build the content-negotiation SPA-shell middleware shared by the early
 * mount (registered before the data routes so browser navigations to SPA
 * client routes like `/sources` get the shell instead of JSON) and the late
 * fallback (catches genuinely-unmatched paths). A request is served the shell
 * only when ALL hold: GET/HEAD, Accept prefers HTML (q-aware), the path is not
 * API-only, and the path is not an entity rendered-page surface.
 */
function makeInspectorSpaShellMiddleware(
  bundledDir: string,
  skin: ResolvedInspectorSkin | null = null,
  env: NodeJS.ProcessEnv = runtimeEnv()
): express.RequestHandler {
  return (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (!acceptPrefersHtml(req.headers.accept)) return next();
    if (isApiOnlyPath(req.path)) return next();
    if (isEntityRenderedSurfacePath(req.path)) return next();
    const shell = readInspectorIndexHtml(bundledDir);
    if (!shell) return next();
    const proto = req.protocol;
    const host = req.get("host") || "localhost";
    const origin = `${proto}://${host}`;
    const html = injectInspectorRobotsMeta(
      injectInspectorSkin(injectInspectorApiBaseMeta(shell, origin), skin),
      env
    );
    if (!isSearchIndexingAllowed(env)) res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("Vary", "Accept");
    res.setHeader("Cache-Control", "no-store");
    res.type("text/html; charset=utf-8").send(html);
  };
}

/**
 * Install the SPA-shell content-negotiation handler EARLY — before the global
 * auth gate and the data routes (`/sources`, `/entities/:id`, `/schemas`, …)
 * in `src/actions.ts`. Those routes return JSON unconditionally and 401
 * unauthenticated browsers, so without this early handler a browser navigating
 * to a SPA client route would never reach the late fallback. Browsers
 * (Accept: text/html) get the shell here; API/agent/curl clients (json,
 * wildcard, or absent Accept) fall through to the real data route and get JSON.
 *
 * MUST be registered AFTER `GET /` (so the hosted_sandbox funnel HTML still
 * wins), `mountDocsRoutes`, and the `/me` / `/server-info` routes, and BEFORE
 * the auth gate. Reuses the same handler as the late fallback.
 */
export function installInspectorSpaShellEarly(
  app: express.Application,
  env: NodeJS.ProcessEnv = runtimeEnv(),
  logger: { info: (msg: string) => void; warn: (msg: string) => void }
): void {
  const bundledDir = resolveBundledInspectorDir();
  if (!bundledDir) {
    logger.info("[Inspector] No bundled SPA found; early SPA-shell handler NOT installed.");
    return;
  }
  const activeSkin = resolveInspectorSkin(env);
  app.use(makeInspectorSpaShellMiddleware(bundledDir, activeSkin, env));
  logger.info(
    "[Inspector] Early SPA-shell handler installed (browser HTML requests to SPA client routes serve shell before data routes)."
  );
}

export function installInspectorSpaFallback(
  app: express.Application,
  env: NodeJS.ProcessEnv = runtimeEnv(),
  logger: { info: (msg: string) => void; warn: (msg: string) => void }
): void {
  const bundledDir = resolveBundledInspectorDir();
  if (!bundledDir) {
    logger.info(
      "[Inspector] No bundled SPA found; SPA fallback NOT installed. Browser requests to API routes fall through to default Express handlers."
    );
    return;
  }
  const activeSkin = resolveInspectorSkin(env);
  app.use(makeInspectorSpaShellMiddleware(bundledDir, activeSkin, env));
  logger.info(`[Inspector] SPA fallback installed (HTML requests to non-API paths serve shell).`);
}

/**
 * Resolve the Inspector URL for the root landing page.
 *
 * Returns null when the Inspector is disabled or unavailable; an absolute
 * external URL when PUBLIC_INSPECTOR_URL is set; or a same-origin path
 * when a local mount is active.
 */
export function resolveInspectorLandingUrl(
  base: string,
  env: NodeJS.ProcessEnv = runtimeEnv()
): string | null {
  const cfg = resolveInspectorMount(env);
  if (cfg.kind === "disabled") return null;
  if (cfg.kind === "external") return cfg.externalUrl ?? null;
  return `${base}${cfg.basePath}`;
}
