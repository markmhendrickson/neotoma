/**
 * `GET /site-pages/<route-slug>` mount.
 *
 * Serves the public marketing-site page content the Inspector renders in-app
 * (for example the footer FAQ link → Inspector `/faq` → this route). The
 * response shape matches `SitePagePayload` in `inspector/src/lib/site_page.ts`.
 *
 * Source: `docs/site/pages/<locale>/<slug>.md` under the docs tree selected by
 * `resolveDocsSources` (same tree the `/docs` route serves).
 *
 * Security:
 *   - Public read-only route; no auth, no user data. Registered as a
 *     runtime-only unauthenticated route in
 *     `scripts/security/protected_routes_manifest.json`.
 *   - Slug allowlist is lowercase kebab segments separated by `/`; anything
 *     else (including `..`, `\`, `%00`, dots, extensions) is rejected with 400.
 *   - Locale allowlist is a two-letter lowercase code; anything else is 400.
 *   - The resolved path must stay strictly under `docs/site/pages/`.
 *
 * Determinism: output is a pure function of the file contents.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type express from "express";
import { parseFlatYaml, splitFrontmatter } from "../docs/doc_frontmatter.js";
import { resolveDocsSources } from "../docs/docs_root.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/;
const LOCALE_RE = /^[a-z]{2}$/;
const DEFAULT_LOCALE = "en";

export interface SitePageFrontmatter {
  path: string;
  locale: string;
  page_title: string;
  shell?: "detail" | "bare";
  description?: string | null;
}

export interface SitePageHeading {
  level: number;
  text: string;
  id: string;
}

export interface SitePagePayload {
  path: string;
  locale: string;
  frontmatter: SitePageFrontmatter;
  body: string;
  headings: SitePageHeading[];
}

export type SitePageLookup =
  | { ok: true; page: SitePagePayload }
  | { ok: false; error: "invalid_slug" | "invalid_locale" | "not_found" };

export interface SitePagesRoutesOptions {
  repoRoot?: string;
  /** Override the bundled docs fallback dir (used in tests). */
  bundledDocsRoot?: string;
}

function resolveRepoRoot(): string {
  // `src/services/site_pages/` and `dist/services/site_pages/` → repo root.
  return path.resolve(__dirname, "..", "..", "..");
}

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

/** Extract `#`..`######` headings outside fenced code blocks. */
export function extractSitePageHeadings(body: string): SitePageHeading[] {
  const headings: SitePageHeading[] = [];
  let inFence = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    let text = m[2];
    let id: string | null = null;
    const explicit = /\s*\{#([A-Za-z0-9_-]+)\}$/.exec(text);
    if (explicit) {
      id = explicit[1];
      text = text.slice(0, explicit.index).trimEnd();
    }
    headings.push({ level: m[1].length, text, id: id ?? slugifyHeading(text) });
  }
  return headings;
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

export function lookupSitePage(
  rawSlug: string,
  rawLocale: unknown,
  opts: { pagesRoot: string }
): SitePageLookup {
  const slug = rawSlug.replace(/^\/+/, "");
  if (!SLUG_RE.test(slug)) return { ok: false, error: "invalid_slug" };

  const locale = rawLocale === undefined ? DEFAULT_LOCALE : rawLocale;
  if (typeof locale !== "string" || !LOCALE_RE.test(locale)) {
    return { ok: false, error: "invalid_locale" };
  }

  const pagesRoot = path.resolve(opts.pagesRoot);
  const abs = path.resolve(pagesRoot, locale, `${slug}.md`);
  // Defense-in-depth: the allowlists above already exclude traversal.
  if (!abs.startsWith(pagesRoot + path.sep)) return { ok: false, error: "invalid_slug" };

  let source: string;
  try {
    if (!fs.statSync(abs).isFile()) return { ok: false, error: "not_found" };
    // The check above is lexical; a symlink inside the tree could still point
    // outside it. Compare real paths so only files physically under the pages
    // root are served.
    const realRoot = fs.realpathSync(pagesRoot);
    const realFile = fs.realpathSync(abs);
    if (!realFile.startsWith(realRoot + path.sep)) return { ok: false, error: "not_found" };
    source = fs.readFileSync(realFile, "utf-8");
  } catch {
    return { ok: false, error: "not_found" };
  }

  const { yaml, body } = splitFrontmatter(source);
  const raw = (yaml ? parseFlatYaml(yaml) : {}) as Record<string, unknown>;
  const pagePath = asString(raw.path) ?? `/${slug}`;
  const shell = raw.shell === "detail" || raw.shell === "bare" ? raw.shell : undefined;
  const frontmatter: SitePageFrontmatter = {
    path: pagePath,
    locale,
    page_title: asString(raw.page_title) ?? asString(raw.title) ?? slug,
    ...(shell ? { shell } : {}),
    description: asString(raw.description),
  };

  return {
    ok: true,
    page: {
      path: pagePath,
      locale,
      frontmatter,
      body,
      headings: extractSitePageHeadings(body),
    },
  };
}

export function mountSitePagesRoutes(
  app: express.Express,
  opts: SitePagesRoutesOptions = {}
): void {
  const repoRoot = opts.repoRoot ?? resolveRepoRoot();
  const { docsRoot } = resolveDocsSources(repoRoot, opts.bundledDocsRoot);
  const pagesRoot = path.join(docsRoot, "site", "pages");

  app.get("/site-pages/*", (req, res) => {
    const rawSlug = (req.params as Record<string, string>)[0] ?? "";
    const result = lookupSitePage(rawSlug, req.query.locale, { pagesRoot });
    res.set("Cache-Control", "public, max-age=60");
    if (result.ok) {
      res.status(200).json(result.page);
      return;
    }
    if (result.error === "not_found") {
      res.status(404).json({ error: "site_page_not_found" });
      return;
    }
    res.status(400).json({
      error:
        result.error === "invalid_locale" ? "invalid_site_page_locale" : "invalid_site_page_slug",
    });
  });
}
