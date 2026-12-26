/**
 * Integration tests for the `GET /site-pages/<slug>` handler.
 *
 * Mounts `mountSitePagesRoutes` against a minimal Express instance and the
 * real repo `docs/site/pages/` tree, so a passing test proves the Inspector
 * FAQ page (`inspector/src/lib/site_page.ts` → `/site-pages/faq`) resolves.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import os from "node:os";
import { lookupSitePage, mountSitePagesRoutes } from "../../src/services/site_pages/index.js";
import { FAQ_SITE_PATH } from "../../inspector/src/lib/site_page.js";

type Server = ReturnType<express.Application["listen"]>;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  mountSitePagesRoutes(app, { repoRoot });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function fetchPath(p: string): Promise<{ status: number; body: string; json: unknown }> {
  const res = await fetch(baseUrl + p, { headers: { Accept: "application/json" } });
  const body = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(body);
  } catch {
    json = null;
  }
  return { status: res.status, body, json };
}

interface Payload {
  path: string;
  locale: string;
  frontmatter: { path: string; locale: string; page_title: string; shell?: string };
  body: string;
  headings: Array<{ level: number; text: string; id: string }>;
}

describe("GET /site-pages/<slug>", () => {
  it("serves the FAQ page in English with the Inspector payload shape", async () => {
    const r = await fetchPath("/site-pages/faq?format=json&locale=en");
    expect(r.status).toBe(200);
    const page = r.json as Payload;
    expect(page.path).toBe("/faq");
    expect(page.locale).toBe("en");
    expect(page.frontmatter).toMatchObject({
      path: "/faq",
      locale: "en",
      page_title: "FAQ",
      shell: "detail",
    });
    // Body is the markdown after the frontmatter block, not the raw file.
    expect(page.body.startsWith("---")).toBe(false);
    expect(page.body).toContain("# Frequently asked questions");
    const source = fs.readFileSync(path.join(repoRoot, "docs/site/pages/en/faq.md"), "utf-8");
    expect(source.endsWith(page.body)).toBe(true);
    expect(page.headings).toContainEqual({
      level: 2,
      text: "What is a deterministic state layer for AI agents?",
      id: "what-is-a-deterministic-state-layer-for-ai-agents",
    });
  });

  it("serves the page the Inspector /faq route requests (FAQ_SITE_PATH)", async () => {
    // Mirrors fetchSitePage(): strip the leading slash, request JSON.
    const slug = FAQ_SITE_PATH.replace(/^\//, "");
    const r = await fetchPath(`/site-pages/${slug}?format=json&locale=en`);
    expect(r.status).toBe(200);
    expect((r.json as Payload).path).toBe(FAQ_SITE_PATH);
  });

  it("defaults to English when no locale is passed", async () => {
    const r = await fetchPath("/site-pages/faq?format=json");
    expect(r.status).toBe(200);
    expect((r.json as Payload).locale).toBe("en");
  });

  it("serves the FAQ page in Spanish", async () => {
    const r = await fetchPath("/site-pages/faq?format=json&locale=es");
    expect(r.status).toBe(200);
    const page = r.json as Payload;
    expect(page.locale).toBe("es");
    expect(page.frontmatter.locale).toBe("es");
    expect(page.frontmatter.page_title).toBe("Preguntas frecuentes");
    const source = fs.readFileSync(path.join(repoRoot, "docs/site/pages/es/faq.md"), "utf-8");
    expect(source.endsWith(page.body)).toBe(true);
    const en = (await fetchPath("/site-pages/faq?format=json&locale=en")).json as Payload;
    expect(page.body).not.toBe(en.body);
  });

  it("returns 404 for an unknown slug", async () => {
    const r = await fetchPath("/site-pages/does-not-exist?format=json&locale=en");
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ error: "site_page_not_found" });
  });

  it("returns 404 for a known slug in a locale without that page", async () => {
    // `api` exists in en but has no es translation.
    expect(fs.existsSync(path.join(repoRoot, "docs/site/pages/en/api.md"))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, "docs/site/pages/es/api.md"))).toBe(false);
    const r = await fetchPath("/site-pages/api?format=json&locale=es");
    expect(r.status).toBe(404);
  });

  it("rejects path-traversal-shaped slugs without reading outside the pages tree", async () => {
    for (const p of [
      "/site-pages/..%2F..%2F..%2Fpackage?format=json",
      "/site-pages/..%2Fen%2Ffaq?format=json",
      "/site-pages/%2E%2E%2Fsite_doc_manifest?format=json",
      "/site-pages/faq%00?format=json",
      "/site-pages/foo%5Cbar?format=json",
      "/site-pages/faq.md?format=json",
      "/site-pages/FAQ?format=json",
      "/site-pages/faq/?format=json",
    ]) {
      const r = await fetchPath(p);
      expect(r.status, p).toBe(400);
      expect(r.json, p).toEqual({ error: "invalid_site_page_slug" });
    }
  });

  it("rejects traversal-shaped locales", async () => {
    for (const locale of ["..%2F..", "en%2F..", "english", "EN"]) {
      const r = await fetchPath(`/site-pages/faq?format=json&locale=${locale}`);
      expect(r.status, locale).toBe(400);
      expect(r.json, locale).toEqual({ error: "invalid_site_page_locale" });
    }
  });

  it("serves nested slugs", async () => {
    const r = await fetchPath("/site-pages/primitives/entities?format=json&locale=en");
    expect(r.status).toBe(200);
  });
});

describe("lookupSitePage symlink containment", () => {
  it("serves a real file under the root but not a symlink that points outside it", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "site-pages-"));
    try {
      const root = path.join(tmp, "pages");
      fs.mkdirSync(path.join(root, "en"), { recursive: true });
      fs.writeFileSync(path.join(root, "en", "ok.md"), "---\npage_title: Ok\n---\n# Ok\n");
      const outside = path.join(tmp, "outside.md");
      fs.writeFileSync(outside, "---\npage_title: Secret\n---\nsecret\n");
      fs.symlinkSync(outside, path.join(root, "en", "escape.md"));

      const ok = lookupSitePage("ok", "en", { pagesRoot: root });
      expect(ok.ok).toBe(true);

      const escaped = lookupSitePage("escape", "en", { pagesRoot: root });
      expect(escaped).toEqual({ ok: false, error: "not_found" });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
