/**
 * Integration tests for the Inspector SPA mount installed by
 * `src/services/inspector_mount.ts`.
 *
 * Each test wires a minimal Express app through `installInspectorMount` with
 * controlled env vars and (where needed) a fixture `dist/inspector/index.html`.
 */

import { AddressInfo } from "node:net";
import { request as httpRequest } from "node:http";
import { mkdirSync, rmSync, writeFileSync, existsSync, utimesSync, symlinkSync } from "node:fs";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import {
  installInspectorMount,
  installInspectorRootStaticAssets,
  installInspectorSpaShellEarly,
  resolveInspectorLandingUrl,
  resolveInspectorMount,
  resolveBundledInspectorDir,
  injectInspectorApiBaseMeta,
  injectInspectorRobotsMeta,
  appendInspectorLiveReloadScript,
  computeInspectorBuildOutputStamp,
  isInspectorViteAssetUrlPath,
  normalizeInspectorUrlPathname,
} from "../../src/services/inspector_mount.js";

type Server = ReturnType<express.Application["listen"]>;

const FIXTURE_HTML = `<!DOCTYPE html><html><head><title>Inspector</title></head><body>OK</body></html>`;

function noopLogger() {
  return { info: () => {}, warn: () => {} };
}

function rawGet(base: string, pathname: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const req = httpRequest({ hostname: url.hostname, port: url.port, path: pathname, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end();
  });
}

const HTML_SPELLINGS = [
  "/index.html", "/index%2ehtml", "/INDEX.HTML", "/index.html/",
  "//index.html", "/./index.html", "/assets/../index.html",
];

function cleanEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.NEOTOMA_INSPECTOR_DISABLE;
  delete env.NEOTOMA_PUBLIC_INSPECTOR_URL;
  delete env.NEOTOMA_INSPECTOR_STATIC_DIR;
  delete env.NEOTOMA_INSPECTOR_BASE_PATH;
  delete env.NEOTOMA_INSPECTOR_BUNDLED_DISABLE;
  delete env.NEOTOMA_INSPECTOR_LIVE_BUILD;
  delete env.NEOTOMA_SANDBOX_MODE;
  delete env.NEOTOMA_ALLOW_SEARCH_INDEXING;
  return { ...env, ...overrides } as NodeJS.ProcessEnv;
}

// ---------------------------------------------------------------------------
// Unit-level: resolveInspectorMount
// ---------------------------------------------------------------------------

describe("isInspectorViteAssetUrlPath", () => {
  it("matches hashed chunk URLs under /assets/", () => {
    expect(isInspectorViteAssetUrlPath("/inspector", "/inspector/assets/index-abc.js")).toBe(
      true,
    );
    expect(isInspectorViteAssetUrlPath("/inspector", "/inspector/assets/foo.css")).toBe(true);
  });

  it("does not match SPA routes or bare /inspector", () => {
    expect(isInspectorViteAssetUrlPath("/inspector", "/inspector/access-policies")).toBe(false);
    expect(isInspectorViteAssetUrlPath("/inspector", "/inspector/entities/1")).toBe(false);
    expect(isInspectorViteAssetUrlPath("/inspector", "/inspector")).toBe(false);
  });

  it("respects custom base path", () => {
    expect(isInspectorViteAssetUrlPath("/ui", "/ui/assets/chunk.js")).toBe(true);
    expect(isInspectorViteAssetUrlPath("/ui", "/inspector/assets/chunk.js")).toBe(false);
  });

  it("ignores query strings", () => {
    expect(isInspectorViteAssetUrlPath("/inspector", "/inspector/assets/x.js?v=1")).toBe(true);
  });

  it("treats duplicate slashes like a single slash", () => {
    expect(normalizeInspectorUrlPathname("/inspector//assets/x.js")).toBe("/inspector/assets/x.js");
    expect(isInspectorViteAssetUrlPath("/inspector", "/inspector//assets/x.js")).toBe(true);
  });
});

describe("resolveInspectorMount", () => {
  it("returns disabled when NEOTOMA_INSPECTOR_DISABLE=1", () => {
    const cfg = resolveInspectorMount(
      cleanEnv({ NEOTOMA_INSPECTOR_DISABLE: "1" }),
    );
    expect(cfg.kind).toBe("disabled");
  });

  it("returns external when NEOTOMA_PUBLIC_INSPECTOR_URL is set", () => {
    const cfg = resolveInspectorMount(
      cleanEnv({ NEOTOMA_PUBLIC_INSPECTOR_URL: "https://example.test/inspector" }),
    );
    expect(cfg.kind).toBe("external");
    expect(cfg.externalUrl).toBe("https://example.test/inspector");
  });

  it("DISABLE takes precedence over PUBLIC_INSPECTOR_URL", () => {
    const cfg = resolveInspectorMount(
      cleanEnv({
        NEOTOMA_INSPECTOR_DISABLE: "1",
        NEOTOMA_PUBLIC_INSPECTOR_URL: "https://example.test",
      }),
    );
    expect(cfg.kind).toBe("disabled");
  });

  it("returns local when NEOTOMA_INSPECTOR_STATIC_DIR is set", () => {
    const cfg = resolveInspectorMount(
      cleanEnv({ NEOTOMA_INSPECTOR_STATIC_DIR: "/tmp/fake-inspector" }),
    );
    expect(cfg.kind).toBe("local");
    expect(cfg.staticDir).toBe("/tmp/fake-inspector");
  });

  it("respects NEOTOMA_INSPECTOR_BASE_PATH", () => {
    const cfg = resolveInspectorMount(
      cleanEnv({
        NEOTOMA_INSPECTOR_STATIC_DIR: "/tmp/fake-inspector",
        NEOTOMA_INSPECTOR_BASE_PATH: "/ui",
      }),
    );
    expect(cfg.basePath).toBe("/ui");
  });

  it("returns disabled when NEOTOMA_INSPECTOR_BUNDLED_DISABLE=1 and no static dir", () => {
    const cfg = resolveInspectorMount(
      cleanEnv({ NEOTOMA_INSPECTOR_BUNDLED_DISABLE: "1" }),
    );
    expect(cfg.kind).toBe("disabled");
  });

  it("defaults basePath to /inspector", () => {
    const cfg = resolveInspectorMount(cleanEnv());
    expect(cfg.basePath).toBe("/inspector");
  });
});

// ---------------------------------------------------------------------------
// Unit-level: injectInspectorApiBaseMeta
// ---------------------------------------------------------------------------

describe("appendInspectorLiveReloadScript", () => {
  it("injects poll script before </head>", () => {
    const out = appendInspectorLiveReloadScript(FIXTURE_HTML, "/inspector/__live/build_stamp");
    expect(out).toContain("/inspector/__live/build_stamp");
    expect(out).toContain("location.reload");
  });
});

describe("computeInspectorBuildOutputStamp", () => {
  it("reflects newer asset mtime under assets/ when index.html unchanged", () => {
    const dir = path.join(process.cwd(), "tmp", "inspector-stamp-fn-" + Date.now());
    try {
      mkdirSync(path.join(dir, "assets"), { recursive: true });
      writeFileSync(path.join(dir, "index.html"), FIXTURE_HTML);
      writeFileSync(path.join(dir, "assets", "lazy.js"), "// v1");
      const before = computeInspectorBuildOutputStamp(dir);
      expect(before).toBeGreaterThan(0);
      const future = new Date(Date.now() + 120_000);
      utimesSync(path.join(dir, "assets", "lazy.js"), future, future);
      const after = computeInspectorBuildOutputStamp(dir);
      expect(after).toBeGreaterThan(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("injectInspectorApiBaseMeta", () => {
  it("injects meta tag before </head>", () => {
    const result = injectInspectorApiBaseMeta(FIXTURE_HTML, "http://localhost:3180");
    expect(result).toContain('<meta name="neotoma-api-base" content="http://localhost:3180">');
    expect(result.indexOf("neotoma-api-base")).toBeLessThan(result.indexOf("</head>"));
  });

  it("returns unchanged HTML when </head> is missing", () => {
    const noHead = "<html><body>hi</body></html>";
    expect(injectInspectorApiBaseMeta(noHead, "http://x")).toBe(noHead);
  });
});

describe("injectInspectorRobotsMeta", () => {
  it("marks private Inspector HTML and leaves sandbox HTML indexable", () => {
    expect(injectInspectorRobotsMeta(FIXTURE_HTML, {})).toContain(
      '<meta name="robots" content="noindex, nofollow">',
    );
    expect(injectInspectorRobotsMeta(FIXTURE_HTML, { NEOTOMA_SANDBOX_MODE: "1" })).toBe(
      FIXTURE_HTML,
    );
    expect(injectInspectorRobotsMeta(FIXTURE_HTML, { NEOTOMA_ALLOW_SEARCH_INDEXING: "yes" })).toBe(FIXTURE_HTML);
    expect(injectInspectorRobotsMeta(FIXTURE_HTML, { NEOTOMA_ALLOW_SEARCH_INDEXING: "unknown" })).toContain(
      '<meta name="robots" content="noindex, nofollow">',
    );
  });
});

// ---------------------------------------------------------------------------
// Unit-level: resolveInspectorLandingUrl
// ---------------------------------------------------------------------------

describe("resolveInspectorLandingUrl", () => {
  it("returns null when disabled", () => {
    expect(
      resolveInspectorLandingUrl(
        "http://localhost:3180",
        cleanEnv({ NEOTOMA_INSPECTOR_DISABLE: "1" }),
      ),
    ).toBeNull();
  });

  it("returns external URL when PUBLIC_INSPECTOR_URL is set", () => {
    expect(
      resolveInspectorLandingUrl(
        "http://localhost:3180",
        cleanEnv({ NEOTOMA_PUBLIC_INSPECTOR_URL: "https://ext.test/i" }),
      ),
    ).toBe("https://ext.test/i");
  });

  it("returns same-origin path when a static dir is set", () => {
    expect(
      resolveInspectorLandingUrl(
        "http://localhost:3180",
        cleanEnv({ NEOTOMA_INSPECTOR_STATIC_DIR: "/tmp/fake" }),
      ),
    ).toBe("http://localhost:3180/inspector");
  });

  it("returns null when bundled disabled and no static dir", () => {
    expect(
      resolveInspectorLandingUrl(
        "http://localhost:3180",
        cleanEnv({ NEOTOMA_INSPECTOR_BUNDLED_DISABLE: "1" }),
      ),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Integration: installInspectorMount with a temp fixture
// ---------------------------------------------------------------------------

describe("installInspectorMount — integration", () => {
  let server: Server | undefined;
  let tmpDir: string | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    if (tmpDir && existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  function listenApp(app: express.Application): Promise<string> {
    return new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const port = (server!.address() as AddressInfo).port;
        resolve(`http://127.0.0.1:${port}`);
      });
    });
  }

  it("serves SPA and injects meta tag for STATIC_DIR", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);

    const app = express();
    installInspectorMount(
      app,
      cleanEnv({ NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir }),
      noopLogger(),
    );

    const base = await listenApp(app);
    const res = await fetch(`${base}/inspector`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("neotoma-api-base");
    expect(body).toContain("127.0.0.1");
    expect(body).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("injects crawler directives into direct legacy index.html", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-index-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);
    const app = express();
    installInspectorMount(app, cleanEnv({ NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir }), noopLogger());
    const base = await listenApp(app);
    const res = await fetch(`${base}/inspector/index.html`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await res.text()).toContain('<meta name="robots" content="noindex, nofollow">');
  });

  for (const liveBuild of [false, true]) {
    it(`intercepts every Inspector HTML spelling in legacy ${liveBuild ? "live" : "static"} mode`, async () => {
      tmpDir = path.join(process.cwd(), "tmp", `inspector-html-spellings-${liveBuild}-${Date.now()}`);
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);
      writeFileSync(path.join(tmpDir, "other.html"), "<html><body>RAW OTHER</body></html>");
      const app = express();
      installInspectorMount(app, cleanEnv({
        NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir,
        NEOTOMA_INSPECTOR_LIVE_BUILD: liveBuild ? "1" : undefined,
      }), noopLogger());
      const base = await listenApp(app);
      for (const spelling of HTML_SPELLINGS) {
        const res = await rawGet(base, `/inspector${spelling}`);
        expect(res.status, spelling).toBe(200);
        expect(res.body, spelling).toContain('<meta name="robots" content="noindex, nofollow">');
        expect(res.body, spelling).toContain('name="neotoma-api-base"');
      }
      for (const spelling of ["/other.html", "/OTHER.HTML", "/other%2ehtml", "/%ZZ", "/../index.html", "/%2e%2e/index.html"]) {
        const res = await rawGet(base, `/inspector${spelling}`);
        expect([400, 404], spelling).toContain(res.status);
        expect(res.body, spelling).not.toContain("RAW OTHER");
        expect(res.body, spelling).not.toContain(FIXTURE_HTML);
      }
    });
  }

  it("refuses an index symlink that resolves outside the Inspector directory", async () => {
    tmpDir = path.join(process.cwd(), "tmp", `inspector-symlink-${Date.now()}`);
    const inspectorDir = path.join(tmpDir, "inspector");
    mkdirSync(inspectorDir, { recursive: true });
    const outside = path.join(tmpDir, "outside.html");
    writeFileSync(outside, FIXTURE_HTML);
    symlinkSync(outside, path.join(inspectorDir, "index.html"));
    const app = express();
    installInspectorMount(app, cleanEnv({ NEOTOMA_INSPECTOR_STATIC_DIR: inspectorDir }), noopLogger());
    const base = await listenApp(app);
    const res = await rawGet(base, "/inspector/index.html");
    expect(res.status).toBe(404);
    expect(res.body).not.toContain(FIXTURE_HTML);
  });

  it("injects crawler directives into legacy deep links", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-deep-robots-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);
    const app = express();
    installInspectorMount(app, cleanEnv({ NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir }), noopLogger());
    const base = await listenApp(app);
    const res = await fetch(`${base}/inspector/entities/123`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await res.text()).toContain('<meta name="robots" content="noindex, nofollow">');
  });

  it("keeps the public sandbox SPA indexable", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-sandbox-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);
    const app = express();
    installInspectorMount(
      app,
      cleanEnv({ NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir, NEOTOMA_SANDBOX_MODE: "1" }),
      noopLogger(),
    );
    const base = await listenApp(app);
    const res = await fetch(`${base}/inspector/`);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain('name="robots"');
    expect(res.headers.get("x-robots-tag")).toBeNull();
  });

  it("keeps opted-in private Inspector HTML indexable", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-indexing-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);
    const app = express();
    installInspectorMount(app, cleanEnv({
      NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir,
      NEOTOMA_ALLOW_SEARCH_INDEXING: "true",
    }), noopLogger());
    const base = await listenApp(app);
    for (const pathname of ["/inspector/index.html", "/inspector/entities/123"]) {
      const res = await fetch(base + pathname);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-robots-tag")).toBeNull();
      expect(await res.text()).not.toContain('name="robots"');
    }
  });

  it("redirects GET /inspector (no trailing slash) to /inspector/", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-slash-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);

    const app = express();
    installInspectorMount(
      app,
      cleanEnv({ NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir }),
      noopLogger(),
    );

    const base = await listenApp(app);
    const res = await fetch(`${base}/inspector`, { redirect: "manual" });
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/inspector/");
  });

  it("preserves query string when redirecting /inspector → /inspector/", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-q-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);

    const app = express();
    installInspectorMount(
      app,
      cleanEnv({ NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir }),
      noopLogger(),
    );

    const base = await listenApp(app);
    const res = await fetch(`${base}/inspector?handoff=1`, { redirect: "manual" });
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/inspector/?handoff=1");
  });

  it("serves deep-linked SPA routes", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-deep-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);

    const app = express();
    installInspectorMount(
      app,
      cleanEnv({ NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir }),
      noopLogger(),
    );

    const base = await listenApp(app);
    const res = await fetch(`${base}/inspector/entities/123`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("<title>Inspector</title>");
  });

  it("returns 404 text for missing /inspector/assets/* (never SPA HTML)", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-asset404-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);

    const app = express();
    installInspectorMount(
      app,
      cleanEnv({ NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir }),
      noopLogger(),
    );

    const base = await listenApp(app);
    const res = await fetch(`${base}/inspector/assets/missing-chunk-xyz.js`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toMatch(/text\/plain/);
    expect(await res.text()).toBe("Not found");
  });

  it("returns 404 text for missing /inspector//assets/* (double slash, never SPA HTML)", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-asset404-dslash-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);

    const app = express();
    installInspectorMount(
      app,
      cleanEnv({ NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir }),
      noopLogger(),
    );

    const base = await listenApp(app);
    const res = await fetch(`${base}/inspector//assets/missing-chunk-xyz.js`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toMatch(/text\/plain/);
    expect(await res.text()).toBe("Not found");
  });

  it("does not mount when DISABLE=1", async () => {
    const app = express();
    installInspectorMount(
      app,
      cleanEnv({ NEOTOMA_INSPECTOR_DISABLE: "1" }),
      noopLogger(),
    );

    const base = await listenApp(app);
    const res = await fetch(`${base}/inspector`);
    expect(res.status).toBe(404);
  });

  it("does not mount when PUBLIC_INSPECTOR_URL is set (external)", async () => {
    const app = express();
    installInspectorMount(
      app,
      cleanEnv({ NEOTOMA_PUBLIC_INSPECTOR_URL: "https://external.test" }),
      noopLogger(),
    );

    const base = await listenApp(app);
    const res = await fetch(`${base}/inspector`);
    expect(res.status).toBe(404);
  });

  it("respects custom base path", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-path-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);

    const app = express();
    installInspectorMount(
      app,
      cleanEnv({
        NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir,
        NEOTOMA_INSPECTOR_BASE_PATH: "/ui",
      }),
      noopLogger(),
    );

    const base = await listenApp(app);
    const atUi = await fetch(`${base}/ui`);
    expect(atUi.status).toBe(200);

    const atInspector = await fetch(`${base}/inspector`);
    expect(atInspector.status).toBe(404);
  });

  it("does not mount when BUNDLED_DISABLE=1 and no static dir", async () => {
    const app = express();
    installInspectorMount(
      app,
      cleanEnv({ NEOTOMA_INSPECTOR_BUNDLED_DISABLE: "1" }),
      noopLogger(),
    );

    const base = await listenApp(app);
    const res = await fetch(`${base}/inspector`);
    expect(res.status).toBe(404);
  });

  it("/app returns 404 (no legacy alias)", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-noapp-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);

    const app = express();
    installInspectorMount(
      app,
      cleanEnv({ NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir }),
      noopLogger(),
    );

    const base = await listenApp(app);
    const res = await fetch(`${base}/app`);
    expect(res.status).toBe(404);
  });

  it("exposes build stamp JSON when NEOTOMA_INSPECTOR_LIVE_BUILD=1", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-stamp-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);

    const app = express();
    installInspectorMount(
      app,
      cleanEnv({
        NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir,
        NEOTOMA_INSPECTOR_LIVE_BUILD: "1",
      }),
      noopLogger(),
    );

    const base = await listenApp(app);
    const res = await fetch(`${base}/inspector/__live/build_stamp`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { stamp?: number };
    expect(typeof body.stamp).toBe("number");
  });

  it("re-reads index.html on each request when NEOTOMA_INSPECTOR_LIVE_BUILD=1", async () => {
    tmpDir = path.join(process.cwd(), "tmp", "inspector-test-live-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(path.join(tmpDir, "index.html"), FIXTURE_HTML);

    const app = express();
    installInspectorMount(
      app,
      cleanEnv({
        NEOTOMA_INSPECTOR_STATIC_DIR: tmpDir,
        NEOTOMA_INSPECTOR_LIVE_BUILD: "1",
      }),
      noopLogger(),
    );

    const base = await listenApp(app);
    const first = await fetch(`${base}/inspector`);
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("<title>Inspector</title>");

    const updated = `<!DOCTYPE html><html><head><title>Inspector v2</title></head><body>v2</body></html>`;
    writeFileSync(path.join(tmpDir, "index.html"), updated);

    const second = await fetch(`${base}/inspector`);
    expect(second.status).toBe(200);
    expect(await second.text()).toContain("<title>Inspector v2</title>");
  });
});

describe("root Inspector static HTML", () => {
  it("intercepts every root-mounted HTML spelling", async () => {
    const fixtureDir = path.join(process.cwd(), "dist", "inspector");
    const fixturePath = path.join(fixtureDir, "index.html");
    const createdFixture = !existsSync(fixturePath);
    if (createdFixture) {
      mkdirSync(fixtureDir, { recursive: true });
      writeFileSync(fixturePath, FIXTURE_HTML);
    }
    const otherPath = path.join(fixtureDir, "round2-other.html");
    writeFileSync(otherPath, "<html><body>RAW OTHER</body></html>");
    const app = express();
    installInspectorRootStaticAssets(app, cleanEnv(), noopLogger());
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      for (const spelling of HTML_SPELLINGS) {
        const res = await rawGet(base, spelling);
        expect(res.status, spelling).toBe(200);
        expect(res.body, spelling).toContain('<meta name="robots" content="noindex, nofollow">');
        expect(res.body, spelling).toContain('name="neotoma-api-base"');
      }
      for (const spelling of ["/round2-other.html", "/ROUND2-OTHER.HTML", "/%ZZ", "/../index.html"]) {
        const res = await rawGet(base, spelling);
        expect([400, 404], spelling).toContain(res.status);
        expect(res.body, spelling).not.toContain("RAW OTHER");
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(otherPath);
      if (createdFixture) rmSync(fixturePath);
    }
  });
  it("injects crawler directives into direct index.html and deep links", async () => {
    const fixtureDir = path.join(process.cwd(), "dist", "inspector");
    const fixturePath = path.join(fixtureDir, "index.html");
    const createdFixture = !existsSync(fixturePath);
    if (createdFixture) {
      mkdirSync(fixtureDir, { recursive: true });
      writeFileSync(fixturePath, FIXTURE_HTML);
    }
    const app = express();
    const env = cleanEnv();
    installInspectorRootStaticAssets(app, env, noopLogger());
    installInspectorSpaShellEarly(app, env, noopLogger());
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      for (const pathname of ["/index.html", "/entities/123"]) {
        const res = await fetch(base + pathname, pathname === "/index.html" ? undefined : { headers: { Accept: "text/html" } });
        expect(res.status).toBe(200);
        expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
        expect(await res.text()).toContain('<meta name="robots" content="noindex, nofollow">');
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (createdFixture) rmSync(fixturePath);
    }
  });
});
