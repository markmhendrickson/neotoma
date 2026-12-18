import { createHash } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { LocaleProvider } from "../../frontend/src/i18n/LocaleContext";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import sharp from "sharp";
import { load as loadYaml } from "js-yaml";
import { describe, expect, it } from "vitest";
import postcss from "postcss";
import { SiteSnippet } from "../../frontend/src/components/SiteSnippet";
import {
  EVALUATE_SUBPAGE_EN,
  EVALUATE_SUBPAGE_ES,
} from "../../frontend/src/i18n/locales/evaluate_subpage_strings";
import { resolveSeoMetadata } from "../../frontend/src/site/seo_metadata";
import { LIVE_ROUTES } from "../../frontend/src/site/route_retirement";
import { DOCS_VIEWER_MANIFEST } from "../../frontend/src/site/docs_viewer_manifest";
import { neotomaServerEntries } from "../../src/cli/mcp_config_scan";
import { OLD_LEDE, UNMEASURED_INSTALL_TIME } from "../../scripts/docs_viewer/claim_patterns";
import { RecordPlate } from "../../frontend/src/components/onepager/onepager_plate";
import { NeotomaOnePager } from "../../frontend/src/components/onepager/NeotomaOnePager";
import { SOURCE_EXAMPLES } from "../../frontend/src/components/onepager/source_examples";
import {
  DEEPER_MATERIAL,
  PIPELINE,
  connectionCommands,
} from "../../frontend/src/components/onepager/onepager_copy";
import { neotomaDocUrl } from "../../frontend/src/site/neotoma_repo";
import { ProductBenefitPills } from "../../frontend/src/components/onepager/ProductBenefitPills";
import {
  OCTOBER_RENDERS,
  RECORD_RENDERS,
} from "../../frontend/src/components/onepager/october_renders";
import {
  CONNECTIONS,
  CONNECTIONS_SETUP,
  setupCommandFor,
} from "../../src/shared/harness_connections";

/**
 * Guards for the neotoma.io developer one-pager (home route).
 *
 * The copy makes only claims that were verified against the build (see the pull request that
 * added the page). These tests fail when copy drifts into a claim the build cannot support, or
 * back to a retired category frame. Revert-check: add "hosted Neotoma" to onepager_copy.ts and
 * the forbidden-claims test goes red.
 */
const root = join(__dirname, "..", "..");
const dir = join(root, "frontend", "src", "components", "onepager");
const files = [
  "NeotomaOnePager.tsx",
  "onepager_copy.ts",
  "onepager_figures.tsx",
  "InterfaceExplorer.tsx",
  "InspectorPreview.tsx",
  "VisionGallery.tsx",
  "PaperScene.tsx",
  "PaperSceneDrawing.tsx",
  "ToolInstall.tsx",
].map((f) => readFileSync(join(dir, f), "utf-8"));
// Doc comments list what is deliberately not claimed; only shipped copy is checked.
const all = [...files, readFileSync(join(dir, "onepager_plate.tsx"), "utf-8")]
  .join("\n")
  .replace(/\/\*[\s\S]*?\*\//g, "");

describe("neotoma.io one-pager copy", () => {
  it("makes every product pill a direct topic link", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(LocaleProvider, null, createElement(ProductBenefitPills))));
    for (const href of ["/license/", "/local-first/", "/mcp/", "/rest-api/", "/cli/"])
      expect(html).toContain(`href="${href}"`);
    expect(html).not.toContain("<button");
  });
  it("renders the oriented invoice journey in the static page", () => {
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(LocaleProvider, null, createElement(NeotomaOnePager)))
    );
    expect(html).toContain('href="#plan-content"');
    expect(html).toContain('aria-label="Site"');
    expect(html).toContain("Invoice INV-2041 arrives as a PDF due October 22nd");
    expect(html).toContain("date_due");
    expect(html).toContain("October 29th, 2026");
    expect(html).toContain("October 22nd, 2026");
    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain("neotoma setup --tool claude-code");
    expect(html).toContain('href="/current-snapshot/"');
  });
  it("gives interfaces its own numbered home section in both languages", () => {
    for (const [route, marks] of [
      ["/", ["03 · Interfaces", "04 · Connect", "05 · Advanced", "06 · EVALUATE"]],
      ["/es/", ["03 · Interfaces", "04 · Conectar", "05 · Avanzado", "06 · Evaluar"]],
    ] as const) {
      const html = renderToStaticMarkup(
        createElement(MemoryRouter, { initialEntries: [route] }, createElement(LocaleProvider, null, createElement(NeotomaOnePager)))
      );
      const page = new JSDOM(html).window.document;
      const sections = ["how-it-works", "interfaces", "connect", "vision", "evaluate"];
      const homeSections = [...page.querySelectorAll("main.plan-home > section.plan-sheet[id]")]
        .map((section) => section.id)
        .filter((id) => sections.includes(id));
      expect(homeSections).toEqual(sections);
      expect(page.querySelector("#interfaces > header > h2#interface-title")).not.toBeNull();
      expect(page.querySelector("#interfaces > #inspect")).not.toBeNull();
      for (const [index, id] of sections.slice(1).entries()) {
        expect(page.querySelector(`#${id} > header > .plan-label`)?.textContent).toBe(marks[index]);
      }
    }
  });
  it("keeps a floating prose copy control and an unobscured code copy control", () => {
    for (const props of [{}, { chrome: false }, { prose: true }, { prose: true, copyInBody: true }]) {
      const html = renderToStaticMarkup(createElement(SiteSnippet, {
        text: "Example",
        title: "Example snippet",
        copyFeedbackId: "snippet-position-test",
        ...props,
      }));
      const snippet = new JSDOM(html).window.document.querySelector(".site-snippet");
      expect(snippet?.querySelectorAll("prose" in props ? ".site-snippet-prose-flow > .site-snippet-copy" : ":scope > .site-snippet-copy")).toHaveLength(1);
    }
  });

  it("describes the two repaired concept scenes exactly", () => {
    expect(OCTOBER_RENDERS.source.alt).toContain(
      "one marked passage connected by blue lines to three smaller paper source slips"
    );
    expect(OCTOBER_RENDERS.snapshot.alt).toMatch(
      /current record sheet.*highlighted field.*selected passage.*evidence sheet/
    );
  });
  it("uses no em dashes", () => {
    expect(all.includes("—")).toBe(false);
    expect(all.includes("&mdash;")).toBe(false);
  });

  it("states the current category and the lead contrast", () => {
    expect(all).toContain("A record, not recall");
    expect(all).not.toContain("A record, not recall.");
    expect(all).toContain("system of record</span> for AI agents.");
  });

  it("does not make claims the build cannot support", () => {
    const forbidden: [RegExp, string][] = [
      [/hosted neotoma/i, "hosted Neotoma for sale"],
      [/export(ed|s)? (with|including) (full )?history/i, "export with history"],
      [/unified platform/i, "unified platform"],
      [/multi-operator/i, "multi-operator authority"],
      [/corrections? always win/i, "corrections always win"],
      [/append-only/i, "database-enforced append-only"],
      [
        /(whole|entire|every entity|all entities)[^.]{0,60}(as[- ]of|point[- ]in[- ]time)/i,
        "as-of read across the whole record",
      ],
      [
        /no (point[- ]in[- ]time|as[- ]of)|(cannot|can't|not) (read|query) (a )?past state/i,
        "denies the per-entity as-of read",
      ],
      [/follows? a changed objective/i, "Ateles follows a changed objective"],
    ];
    for (const [re, label] of forbidden) {
      expect(re.test(all), `forbidden claim present: ${label}`).toBe(false);
    }
  });

  it("does not return to retired category frames", () => {
    for (const re of [/state layer/i, /memory layer/i, /agents forget/i, /makes them remember/i]) {
      expect(re.test(all), `retired frame present: ${re}`).toBe(false);
    }
  });

  it("keeps the install page one click away at exactly /install", () => {
    expect(files[0]).toContain('to="/install"');
  });

  it("is the home route for English and Spanish", () => {
    for (const locale of ["en", "es"]) {
      const mdx = readFileSync(join(root, "docs", "site", "pages", locale, "home.mdx"), "utf-8");
      expect(mdx).toContain("NeotomaOnePager");
    }
  });

  it("has no old app header and links to the bounded comparison", () => {
    const page = files[0];
    expect(page).not.toContain("SiteTailpiece");
    expect(page).not.toContain("SiteHeaderNav");
    const internal = [...page.matchAll(/to="(\/[^"]*)"/g)].map((m) => m[1]);
    expect(
      internal.every((r) => r === "/install" || r === "/compare"),
      `internal links: ${internal.join(" ")}`
    ).toBe(true);
    const copy = files[1];
    for (const needle of [
      "docs/",
      "docs/topics/architecture/README.md",
      "docs/integrations/matrix.md",
      "/releases",
      "npmjs.com/package/neotoma",
      "/issues",
      "/discussions",
    ]) {
      expect(copy, `deeper material is missing ${needle}`).toContain(needle);
    }
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(LocaleProvider, null, createElement(NeotomaOnePager)))
    );
    expect(html).not.toContain('href="/docs/"');
    expect(html).not.toContain('href="/readme/"');
    for (const route of [
      "/cli/",
      "/mcp/",
      "/rest-api/",
      "/integrations/",
      "/architecture/",
      "/vocabulary/",
    ]) {
      expect(html).toContain(`href="${route}"`);
    }
  });

  it("takes each homepage concept and primary reference to its focused local topic", () => {
    expect(PIPELINE.map((step) => neotomaDocUrl(step.doc))).toEqual([
      "/provenance/",
      "/observations/",
      "/record-model/",
      "/schemas/",
      "/current-snapshot/",
    ]);
    const links = DEEPER_MATERIAL.flatMap((group) => group.links);
    expect(links.some((link) => link.label === "README")).toBe(false);
    for (const [label, href] of [
      ["Architecture", "/architecture/"],
      ["REST API", "/rest-api/"],
      ["MCP server", "/mcp/"],
      ["CLI", "/cli/"],
      ["Vocabulary", "/vocabulary/"],
      ["MIT license", "/license/"],
    ]) {
      expect(links.find((link) => link.label === label)?.href).toBe(href);
    }
    expect(links.find((link) => link.label === "Source code")?.href).toBe(
      "https://github.com/markmhendrickson/neotoma"
    );
    const home = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(LocaleProvider, null, createElement(NeotomaOnePager)))
    );
    const footer = home.slice(home.indexOf('<footer class="plan-site-footer"'));
    for (const [label, href] of [
      ["REST API", "/rest-api/"],
      ["CLI", "/cli/"],
      ["Vocabulary", "/vocabulary/"],
    ]) {
      expect(footer).toContain(`<a href="${href}">${label}</a>`);
    }
  });
});

describe("connection guide contract", () => {
  it("gives every chooser entry one canonical install topic and a readable guide", () => {
    const topics = DOCS_VIEWER_MANIFEST.filter((entry) => entry.parentId === "install");
    expect(topics).toHaveLength(CONNECTIONS.length + 1);
    expect(new Set(topics.map((topic) => topic.slug)).size).toBe(CONNECTIONS.length + 1);
    expect(topics.find((topic) => topic.slug === "install/system-changes")?.status).toBe("included");
    for (const connection of CONNECTIONS) {
      const topic = topics.find((entry) => entry.source === connection.guide);
      expect(topic?.status, connection.id).toBe("included");
      expect(topic?.slug).toBe(`install/${connection.id}`);
      const guide = readFileSync(join(root, connection.guide), "utf-8");
      expect(guide).toContain("## Sources");
      if (connection.id === "claude-desktop") {
        expect(guide).toContain("## Connect in Claude Desktop");
        expect(guide).toContain("## Local alternative for an existing Neotoma installation");
        expect(guide).toContain("[human installation guide](https://neotoma.io/install/)");
      } else {
        expect(guide).toContain("## Verify and recover");
        expect(guide).toContain("../../topics/install/system-changes.md");
        expect(guide.indexOf("../../topics/install/system-changes.md")).toBeLessThan(
          guide.indexOf("## Configure")
        );
        const before = guide.split("## Before connecting\n\n")[1]?.split("\n\n## Configure")[0] ?? "";
        const firstInlineCommand = before.indexOf("`");
        if (firstInlineCommand >= 0) {
          expect(before.indexOf("../../topics/install/system-changes.md"), connection.id)
            .toBeLessThan(firstInlineCommand);
        }
      }
      expect(guide).not.toContain("## Agent Instructions");
      expect(guide).not.toContain("Configure Neotoma for #");
      if (connection.id !== "claude-desktop") {
        expect(guide).toContain("[human connection index](https://neotoma.io/install/)");
      }
      expect(connection.guideRoute).toBe(`/${topic?.slug}/`);
      expect(connection.verification.length).toBeGreaterThan(20);
    }
  });

  it("offers commands only for real setup targets and preserves manual fallbacks", () => {
    expect(CONNECTIONS_SETUP.map((connection) => connection.id)).toEqual([
      "claude-code",
      "cursor",
      "codex",
      "claude-desktop",
    ]);
    for (const id of ["windsurf", "continue", "vscode"]) {
      const guide = readFileSync(join(root, `docs/guides/connections/${id}.md`), "utf-8");
      expect(guide).toContain("Cursor config");
      expect(CONNECTIONS.find((connection) => connection.id === id)?.kind).toBe("manual");
    }
    expect(
      readFileSync(join(root, "docs/guides/connections/claude-desktop.md"), "utf-8")
    ).toContain("--install-scope user");
    const desktopGuide = readFileSync(join(root, "docs/guides/connections/claude-desktop.md"), "utf-8");
    const inAppSteps = desktopGuide.split("## Connect in Claude Desktop")[1]?.split("## Local alternative")[0];
    expect(inAppSteps).toContain("get_authenticated_user");
    expect(inAppSteps).toContain("another new chat");
    expect(inAppSteps).not.toMatch(/open a terminal|neotoma setup|claude mcp list|restart the app/i);
    const spanishDesktopGuide = readFileSync(
      join(root, "docs/guides/connections/es/claude-desktop.md"),
      "utf-8"
    );
    expect(spanishDesktopGuide).toContain("## Conectar desde Claude Desktop");
    expect(spanishDesktopGuide).toContain("## Alternativa local");
    expect(spanishDesktopGuide).toContain(
      "[guía de instalación para personas](https://neotoma.io/es/install/)"
    );
    expect(connectionCommands(CONNECTIONS.find((connection) => connection.id === "claude-desktop")!))
      .toContain("custom Web connector");
    expect(CONNECTIONS.find((connection) => connection.id === "openclaw")?.kind).toBe("plugin");
    expect(setupCommandFor("openclaw")).toBeUndefined();
    expect(setupCommandFor("claude-desktop")).toBe(
      "neotoma setup --tool claude-desktop --install-scope user"
    );
    expect(setupCommandFor("windsurf")).toBeUndefined();
  });

  it("keeps every manual guide's stdio launch shape aligned with the config writer", () => {
    const sourceEntry = neotomaServerEntries(root).neotoma;
    expect(
      "command" in sourceEntry &&
        sourceEntry.command.endsWith("/scripts/run_neotoma_mcp_stdio_prod.sh")
    ).toBe(true);
    for (const connection of CONNECTIONS) {
      const guide = readFileSync(join(root, connection.guide), "utf-8");
      // Reject the nonexistent CLI launch in any code sample across the guide collection.
      for (const fence of [...guide.matchAll(/```(?:json|yaml|bash)\n([^]*?)```/g)]) {
        expect(fence[1], connection.guide).not.toMatch(
          /neotoma\s+mcp\s+stdio|"command"\s*:\s*"neotoma"[^]*?"args"\s*:\s*\["mcp",\s*"stdio"\]|command:\s*neotoma\s*\n\s*args:\s*\n\s*-\s*mcp\s*\n\s*-\s*stdio/
        );
      }
    }
    const expected = {
      command: "/absolute/path/to/node",
      args: ["/absolute/npm/root/neotoma/dist/index.js"],
      env: { NEOTOMA_ACTIONS_DISABLE_AUTOSTART: "1", NEOTOMA_ENV: "production" },
    };
    const continueGuide = readFileSync(join(root, "docs/guides/connections/continue.md"), "utf-8");
    const continueYaml = /```yaml\n([^]*?)```/.exec(continueGuide)?.[1];
    const continueConfig = loadYaml(continueYaml ?? "") as {
      mcpServers: Record<string, unknown>[];
    };
    expect(continueConfig.mcpServers[0]).toMatchObject({ name: "Neotoma", ...expected });
    for (const id of ["windsurf", "vscode"]) {
      const guide = readFileSync(join(root, `docs/guides/connections/${id}.md`), "utf-8");
      const config = JSON.parse(/```json\n([^]*?)```/.exec(guide)?.[1] ?? "{}");
      const entry = id === "vscode" ? config.servers.neotoma : config.mcpServers.neotoma;
      expect(entry).toMatchObject(expected);
      if (id === "vscode") expect(entry.type).toBe("stdio");
    }
  });

  it("keeps all sixteen routes and connection modes anchored to the shared contract", () => {
    expect(CONNECTIONS).toHaveLength(16);
    for (const id of ["antigravity", "grok-bot"]) {
      expect(CONNECTIONS.find((connection) => connection.id === id)?.kind).toBe("manual");
      const guide = readFileSync(join(root, `docs/guides/connections/es/${id}.md`), "utf-8");
      for (const heading of ["## Antes de conectar", "## Configurar", "## Verificar y recuperar", "## Fuentes"])
        expect(guide, id).toContain(heading);
      expect(guide).toContain("../../../topics/es/install/system-changes.md");
      expect(guide).toContain("https://neotoma.io/es/install/");
    }
    for (const connection of CONNECTIONS) {
      expect(connection.guideRoute).toBe(`/install/${connection.id}/`);
      expect(connection.transport.length).toBeGreaterThan(12);
      expect(connection.prerequisites.length).toBeGreaterThan(12);
      expect(connection.verification.length).toBeGreaterThan(12);
      expect(connection.caveat.length).toBeGreaterThan(12);
      expect(connection.evidence.releasePin).toMatch(/^[a-f0-9]{40}$/);
      expect(connection.evidence.mainPin).toMatch(/^[a-f0-9]{40}$/);
      expect(connection.evidence.vendorUrl).toMatch(/^https:\/\//);
      expect(connection.evidence.checkedOn).toBe(
        connection.id === "claude-desktop"
          ? "2026-12-17"
          : ["antigravity", "grok-bot"].includes(connection.id)
            ? "2026-10-29"
            : "2026-10-24"
      );
      if (connection.kind === "setup") {
        expect(connection.command).toBe(setupCommandFor(connection.id));
        expect(connection.command).not.toContain("--yes");
      } else {
        expect(setupCommandFor(connection.id)).toBeUndefined();
      }
    }
  });

  it("states Grok Bot's account-wide connection boundary in both guides", () => {
    const en = readFileSync(join(root, "docs/guides/connections/grok-bot.md"), "utf-8");
    const es = readFileSync(join(root, "docs/guides/connections/es/grok-bot.md"), "utf-8");
    expect(en).toContain("command-line credentials");
    expect(en).toContain("available to your other Bots too");
    expect(en).toContain("do not assume a URL-based connection is private to one Bot");
    expect(es).toContain("credenciales de línea de comandos");
    expect(es).toContain("disponible para tus otros Bots");
    expect(es).toContain("no supongas que una conexión por URL es privada de un solo Bot");
  });
});

describe("accepted Neotoma logo", () => {
  const brand = join(root, "frontend", "public", "brand");
  it("keeps the accepted source files byte for byte (sha256 from PROVENANCE.json)", () => {
    const prov = JSON.parse(readFileSync(join(brand, "PROVENANCE.json"), "utf-8"));
    for (const [file, info] of Object.entries(prov.files) as [string, { sha256?: string }][]) {
      if (!info.sha256) continue;
      const digest = createHash("sha256")
        .update(readFileSync(join(brand, file)))
        .digest("hex");
      expect(digest, file).toBe(info.sha256);
    }
  });

  it("derives the drafting variant from the accepted geometry without changing any path", async () => {
    // @ts-expect-error plain ESM script
    const { buildOutputs, parseLockup, verifySource } =
      await import("../../scripts/derive_neotoma_logo_drafting.mjs");
    const source = readFileSync(join(brand, "n2-nav-light.svg"), "utf-8");
    const out = buildOutputs(source);
    expect(readFileSync(join(brand, "neotoma-lockup-drafting.svg"), "utf-8")).toBe(out.staticSvg);
    const generated = readFileSync(join(dir, "neotoma_logo_drafting.generated.ts"), "utf-8");
    expect(generated).toBe(out.ts);
    const src = parseLockup(source);
    const derived = parseLockup(out.staticSvg);
    const flat = (l: typeof src) =>
      l.groups.flatMap(
        (g: { transform: string; paths: { transform: string | null; d: string }[] }) =>
          g.paths.map((p) => [g.transform, p.transform, p.d])
      );
    expect(flat(derived)).toEqual(flat(src));
    expect(flat(src).length).toBeGreaterThan(5);
    // The parser must see every <path> element: one it skips would be skipped on both sides above.
    const rawCount = (source.match(/<path\b/g) ?? []).length;
    expect(flat(src).length).toBe(rawCount);
    expect(flat(derived).length).toBe((out.staticSvg.match(/<path\b/g) ?? []).length);
    // The script refuses a source that is not the accepted file.
    const prov = JSON.parse(readFileSync(join(brand, "PROVENANCE.json"), "utf-8"));
    expect(() => verifySource(readFileSync(join(brand, "n2-nav-light.svg")), prov)).not.toThrow();
    expect(() => verifySource(Buffer.from(source.replace("#172b39", "#172b3a")), prov)).toThrow(
      /refusing to derive/
    );
    expect(() => buildOutputs(source.replace("</svg>", '<path d="M0 0L1 1"/></svg>'))).toThrow(
      /partial logo/
    );
    // Paint: ink fill under a union-outline filter. No per-path stroke (it draws overlaps between shapes).
    expect(out.staticSvg).not.toMatch(/stroke/);
  });

  it("does not use retired marks (old N-on-gradient favicon, retired wordmark) in the page or favicon", () => {
    const favicon = readFileSync(join(root, "frontend", "public", "favicon.svg"), "utf-8");
    expect(favicon).toBe(readFileSync(join(brand, "neotoma-icon-32.svg"), "utf-8"));
    expect(all).not.toContain("neotoma-wordmark.svg");
  });
});

describe("October visual variant", () => {
  it("keeps every bundled October asset byte for byte as recorded in provenance", () => {
    const brand = join(root, "frontend", "public", "brand", "october");
    const provenance = JSON.parse(readFileSync(join(brand, "PROVENANCE.json"), "utf-8")) as {
      files: Record<string, { source: string; source_sha256: string; bundled_sha256: string }>;
    };
    const bundledFiles = readdirSync(brand, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name !== "PROVENANCE.json")
      .map((entry) => entry.name)
      .sort();
    expect(Object.keys(provenance.files).sort()).toEqual(bundledFiles);
    for (const file of bundledFiles) {
      const info = provenance.files[file];
      expect(info.source, file).not.toBe("");
      expect(info.source_sha256, file).toMatch(/^[a-f0-9]{64}$/);
      expect(info.bundled_sha256, file).toMatch(/^[a-f0-9]{64}$/);
      const digest = createHash("sha256")
        .update(readFileSync(join(brand, file)))
        .digest("hex");
      expect(digest, file).toBe(info.bundled_sha256);
    }
  });

  it("uses the accepted gem lockup and maps each local render to a developer explanation", async () => {
    const page = files[0];
    const brand = join(root, "frontend", "public", "brand", "october");
    const provenance = JSON.parse(readFileSync(join(brand, "PROVENANCE.json"), "utf-8"));
    const renders = Object.values(OCTOBER_RENDERS).filter((render) => render !== null);
    expect(RECORD_RENDERS).toHaveLength(5);
    expect(
      Object.fromEntries(
        Object.entries(OCTOBER_RENDERS).map(([slot, render]) => [slot, render.src])
      )
    ).toEqual({
      hero: "/brand/october/N-hero.webp",
      before: "/brand/october/N-before.webp",
      after: "/brand/october/N-after.webp",
      source: "/brand/october/N-capture.webp",
      observation: "/brand/october/N-observation.webp",
      entity: "/brand/october/N-entity.webp",
      reducer: "/brand/october/N-reducer.webp",
      snapshot: "/brand/october/N-basis.webp",
      invoiceExample: "/brand/october/N-invoice-example.webp",
      localService: "/brand/october/N-tools.webp",
    });
    for (const render of renders) {
      const name = render.src.split("/").at(-1)!.replace(".webp", "");
      expect(render.alt, name).not.toBe("");
      const info = provenance.files[`${name}.webp`];
      expect(info.source_sha256, name).toMatch(/^[a-f0-9]{64}$/);
      if (
        ["N-observation", "N-entity", "N-reducer", "N-invoice-example", "N-tools"].includes(name)
      ) {
        expect(info.source, name).toMatch(/^new\/.+\.png$/);
        expect(info.generator, name).toBe("Codex built-in image generation");
        expect(info.generated_on, name).toBe("2026-10-22");
        expect(info.style_references, name).toEqual(["N-hero", "N-capture", "N-basis"]);
        expect(info.brief.meaning, name).not.toBe("");
        expect(info.brief.scene, name).not.toBe("");
      }
      const image = await sharp(join(brand, `${name}.webp`)).metadata();
      expect(image.format, name).toBe("webp");
      expect([image.width, image.height], name).toEqual([render.width, render.height]);
    }
    // Authored SVG counterparts are present in the server HTML without a raster fetch.
    expect(page).toContain('<PaperScene scene="hero"');
    const home = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(LocaleProvider, null, createElement(NeotomaOnePager)))
    );
    expect((home.match(/data-paper-scene=/g) ?? []).length).toBe(17);
    expect(home).not.toMatch(/<img[^>]+brand\/october/);
    const cards = page.slice(
      page.indexOf('className="plan-contrast"'),
      page.indexOf('className="plan-table-wrap"')
    );
    expect(cards).not.toContain("RECALL_VS_RECORD.map");
    expect(page.slice(page.indexOf('className="plan-table-wrap"'))).toContain(
      "RECALL_VS_RECORD.map"
    );
    expect(page).toContain("<SiteFooter />");
    expect(page).not.toContain("<TitleBlock");
    expect(page).not.toContain("<ServicePlan");
    expect(page).not.toMatch(/N-(cloud|managed)/i);
    const css = readFileSync(join(dir, "onepager.css"), "utf-8");
    expect(css).toMatch(/\.plan-sheet::before \{\s*display: none;/);
    expect(css).toMatch(/\.plan-hero-copy \{[^}]*align-items: center;/);
    expect(css).toMatch(/\.plan-section-cut img \{[^}]*aspect-ratio: 3\/2;/);
  });
});

describe("review fixes (install path, accessibility, wording)", () => {
  const read = (rel: string) => readFileSync(join(root, rel), "utf-8");
  const copy = files[1];
  const page = files[0];
  const install = read("frontend/src/components/install/install_page_body.tsx");

  it("makes the install block one pasteable command set with no placeholder on a command line", () => {
    expect(copy).toContain('INSTALL_COMMANDS = installCommands("claude-code")');
    expect(copy).toContain("setupCommandFor(tool)");
    expect(copy).not.toContain("neotoma setup --tool ${tool} --yes");
    expect(read("frontend/src/components/onepager/ToolInstall.tsx")).toContain("value={host.id}");
    expect(connectionCommands(CONNECTIONS_SETUP[0])).toBe(
      "npm install -g neotoma@0.33.0\nneotoma init\nneotoma setup --tool claude-code"
    );
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(LocaleProvider, null, createElement(NeotomaOnePager)))
    );
    expect(html).toContain('class="plan-tool-install"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain("npm install -g neotoma@0.33.0");
    expect(html).toContain("Step 1 · Install Neotoma for Claude Code");
    expect(html).toContain("Step 2 · Start your first workflow");
    expect(html.indexOf("Step 1 · Install Neotoma for Claude Code")).toBeLessThan(
      html.indexOf("Step 2 · Start your first workflow")
    );
    expect(html.indexOf("Step 2 · Start your first workflow")).toBeLessThan(
      html.indexOf("Learn more about using Neotoma with Claude Code")
    );
  });

  it("/install discloses effects before the shared selected-host flow", () => {
    expect(install).toContain("/install/system-changes/");
    expect(install.indexOf("/install/system-changes/")).toBeLessThan(install.indexOf("<ToolInstall showPermissionsPreflight />"));
    expect(install).not.toContain("INSTALL_COMMANDS");
    expect(install).not.toContain("agentInstallPrompt");
    expect(install).not.toContain("startWithEvaluation");
    expect(install).not.toMatch(/to=\{lp\("\/evaluate"\)\}/);
  });

  it("keeps the legacy integration cards out of the live install copy", () => {
    const strings = read("frontend/src/i18n/locales/install_page_strings.ts");
    expect(strings).not.toContain("INTEGRATION_CARDS_EN");
    expect(install).not.toContain("integrationCards");
    expect(install).toContain("<ToolInstall showPermissionsPreflight />");
  });

  it("leads with the category, lets the document scroll, and names the logo for assistive tech", () => {
    expect(page).toContain('<span className="plan-hero-phrase">system of record</span>');
    expect(page).toContain(
      "Give agents operational truth they can read, update, and maintain as they work."
    );
    expect(page).not.toContain("h-screen");
    expect(page).not.toContain("overflow-y-auto");
    const logos = readFileSync(join(dir, "AnimatedLockup.tsx"), "utf-8");
    expect(logos).toMatch(/role="img"\s+aria-label="Neotoma"/);
  });

  it("puts the companion project in the categorized footer", () => {
    expect(copy).toContain(
      '{ label: "Ateles", href: "https://github.com/markmhendrickson/ateles" }'
    );
    expect(page).not.toContain("coordinates work and action under explicit authority");
  });
});

describe("logo size rule and union outline", () => {
  const read = (rel: string) => readFileSync(join(root, rel), "utf-8");
  const logos = read("frontend/src/components/onepager/NeotomaLogos.tsx");
  const onepager = read("frontend/src/components/onepager/NeotomaOnePager.tsx");
  const chrome = read("frontend/src/components/onepager/SiteChrome.tsx");
  const installPage = read("frontend/src/components/subpages/InstallPage.tsx");
  const brand = join(root, "frontend", "public", "brand");

  it("outlines the union of the shapes with an SVG filter, in the component and the static file", () => {
    const staticSvg = readFileSync(join(brand, "neotoma-lockup-drafting.svg"), "utf-8");
    const filterSource = readFileSync(join(dir, "neotoma_logo_drafting.generated.ts"), "utf-8");
    for (const markup of [staticSvg, filterSource]) {
      expect(markup).toMatch(/feMorphology/);
      expect(markup).toMatch(/"?operator"?(=|: )"dilate"/);
      expect(markup).toMatch(/"?operator"?(=|: )"out"/);
      expect(markup).toMatch(/feMerge/);
    }
    expect(readFileSync(join(brand, "neotoma-lockup-drafting.svg"), "utf-8")).toContain(
      'filter="url(#neotoma-drafting-edge)"'
    );
    // One filter per instance: ids come from useId, not a constant.
    expect(logos).toContain("useId()");
    expect(logos).not.toMatch(/id="neotoma-/);
    // The outline follows the theme through currentColor, and the paths carry no per-path stroke.
    expect(readFileSync(join(dir, "logo_filter.ts"), "utf-8")).toContain('ink: "currentColor"');
    expect(logos).not.toMatch(/stroke(Width)?=/);
  });

  it("uses the accepted animated lockup in the masthead and solid lockup elsewhere", () => {
    expect(onepager).toContain("<SiteHeader home brand={<AnimatedLockup />} />");
    expect(onepager).toContain("<SiteFooter />");
    expect(chrome).toContain("{brand ?? <SolidLockup />}");
    expect(chrome).toContain("<SolidLockup />");

    const home = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(LocaleProvider, null, createElement(NeotomaOnePager)))
    );
    const masthead = home.slice(home.indexOf('class="plan-masthead"'), home.indexOf("</nav>"));
    expect(masthead).toContain('class="selected-site-logo neotoma plan-animated-lockup"');
    expect(masthead).toContain('role="img" aria-label="Neotoma"');
    expect(masthead).toContain('data-brand-entrance="neotoma"');
    expect(masthead).not.toContain("plan-solid-logo");
    const footer = home.slice(home.indexOf('class="plan-site-footer"'), home.indexOf("</footer>"));
    expect(footer).toMatch(/class="plan-solid-logo(?:\s|\")/);
    expect(footer).toContain('aria-label="Neotoma"');

    const animated = read("frontend/src/components/onepager/AnimatedLockup.tsx");
    expect(animated).toContain("n2-nav-light.svg?raw");
    expect(animated).toContain("observeViewportMotion");
    expect(animated).toContain("playLogo");
    expect(installPage).toContain("<SiteHeader />");
    expect(installPage).toContain("<SiteFooter />");
    expect(onepager + installPage).not.toContain("<DraftingLogo");
  });

  it("keeps the drafting logo small, in title blocks only, and only where its hairline renders cleanly", async () => {
    // Size: about 160 px wide, never above 170; no 280 px floor.
    // @ts-expect-error plain ESM script
    const script = await import("../../scripts/derive_neotoma_logo_drafting.mjs");
    expect(script.DRAFTING_WIDTH).toBe(160);
    expect(script.MAX_DRAFTING_WIDTH).toBeLessThanOrEqual(170);
    expect(read("scripts/derive_neotoma_logo_drafting.mjs")).not.toMatch(/280/);
    expect(logos).not.toMatch(/280/);
    expect(logos).toContain("Math.min(width, NEOTOMA_LOGO_EDGE.maxWidth)");
    // Hairline: about 0.5 CSS px, tint 6 to 8 percent.
    expect(script.EDGE_CSS_PX).toBeGreaterThanOrEqual(0.45);
    expect(script.EDGE_CSS_PX).toBeLessThanOrEqual(0.6);
    expect(script.TINT_OPACITY).toBeGreaterThanOrEqual(0.06);
    expect(script.TINT_OPACITY).toBeLessThanOrEqual(0.08);
    // The component scales the outline radius with the render width.
    expect(logos).toContain("NEOTOMA_LOGO_EDGE.edgePx");
    // The only DraftingLogo use is the title block, at the standard width; it has no height prop.
    const uses = [...logos.matchAll(/<DraftingLogo\s([^/>]*)\/>/g)].map((m) => m[1]);
    expect(uses.length).toBe(1);
    expect(uses[0]).toContain("width={NEOTOMA_LOGO_EDGE.width}");
    expect(logos).not.toMatch(/DraftingLogo\(\{\s*height/);
    // Chromium rounds the filter radius to whole device pixels, so on 1x displays (and phones) the
    // title block shows the solid lockup; the drafting variant needs 2x and a wide viewport.
    const css = read("frontend/src/components/onepager/onepager.css");
    expect(css).toMatch(/\.plan-tb-draft \{\s*display: none;/);
    expect(css).toMatch(
      /@media \(min-width: 861px\) and \(min-resolution: 2dppx\) \{\s*\.plan-tb-draft \{\s*display: block;/
    );
    // Text cells set the title block height: the logo cell has no vertical padding.
    expect(css).toMatch(/\.plan-titleblock \.plan-tb-logo \{[^}]*padding: 0 14px;/);
  });
});

describe("drafting filter has one description", () => {
  const read = (rel: string) => readFileSync(join(root, rel), "utf-8");
  /** Reduce filter markup to its structure: tag, attributes (minus id, radius and flood-color values), order. */
  const structure = (markup: string) => {
    const filter = /<filter\b[\s\S]*?<\/filter>/.exec(markup)?.[0] ?? "";
    return [...filter.matchAll(/<(filter|fe\w+)((?:\s+[\w:-]+="[^"]*")*)\s*\/?>/g)].map((m) => {
      const attrs = [...m[2].matchAll(/([\w:-]+)="([^"]*)"/g)]
        .filter(([, name]) => name !== "id")
        .map(([, name, value]) =>
          name === "radius" || name === "flood-color" ? name : `${name}=${value}`
        )
        .sort();
      return `${m[1]} ${attrs.join(" ")}`;
    });
  };

  it("renders the same filter structure in the React component and the static SVG", async () => {
    // @ts-expect-error plain ESM script
    const script = await import("../../scripts/derive_neotoma_logo_drafting.mjs");
    const { logoFilter } = await import("../../frontend/src/components/onepager/logo_filter");
    const react = renderToStaticMarkup(
      createElement("svg", null, logoFilter("x", 0.947, script.TINT_OPACITY))
    );
    const stat = read("frontend/public/brand/neotoma-lockup-drafting.svg");
    const a = structure(react);
    const b = structure(stat);
    expect(a.length).toBeGreaterThan(8);
    expect(a).toEqual(b);
    // Values that must agree too: operator sequence and tint.
    expect(react).toContain(`flood-opacity="${script.TINT_OPACITY}"`);
    expect(stat).toContain(`flood-opacity="${script.TINT_OPACITY}"`);
  });

  it("does not hard-code filter primitives in the component", () => {
    const logos = read("frontend/src/components/onepager/NeotomaLogos.tsx");
    expect(logos).toContain("logoFilter(");
    expect(logos).not.toMatch(/<feMorphology|<feComposite|<feFlood|<feMerge/);
    expect(read("frontend/src/components/onepager/logo_filter.ts")).not.toMatch(
      /feMorphology|feComposite/
    );
  });
});

describe("/install polish", () => {
  const read = (rel: string) => readFileSync(join(root, rel), "utf-8");
  const css = read("frontend/src/components/onepager/onepager.css");
  const install = read("frontend/src/components/install/install_page_body.tsx");

  it("uses one shared selected-host command snippet", () => {
    expect(install).toContain("<ToolInstall showPermissionsPreflight />");
    expect(install).not.toContain("<CodeBlock");
    expect(css).toContain(".plan-tool-install");
  });

  it("gives the label chip a visible dot and the code blocks the editorial palette in both themes", () => {
    expect(css).toMatch(
      /span\.rounded-full\[class\*="emerald"\] \{\s*background-color: var\(--rust\) !important;/
    );
    expect(css).toMatch(
      /\.plan-install-sheet \.code-block-palette \{[^}]*background: var\(--paper\) !important;/
    );
    expect(css).toMatch(
      /\.plan-install-sheet \.code-block-palette,[\s\S]*?background-color: var\(--band\) !important;/
    );
  });

  it("has no stale 280 px drafting-logo comment", () => {
    expect(css).not.toMatch(/280 px/);
  });

  describe("claims fixes (re-check at the shipping commit)", () => {
    const readSrc = (rel: string) => readFileSync(join(root, rel), "utf-8");
    const page2 = files[0];
    const copy2 = files[1];

    it("lede states the approved promise without claiming independent verification", () => {
      const lede = /plan-lede">([\s\S]*?)<\/p>/.exec(page2)![1].replace(/\s+/g, " ");
      expect(lede).toContain(
        "Give agents operational truth they can read, update, and maintain as they work."
      );
      expect(lede).not.toMatch(/corrected/i);
      expect(page2).not.toContain(
        "A current field comes from recorded observations and a field rule"
      );
      expect(PIPELINE.find((part) => part.name === "Current values")?.text).toMatch(
        /automatically.*later due date.*PDF still supplies the amount/
      );
    });

    it("shows the later email as a source-bearing update without a reusable fixed ID", () => {
      for (const example of [SOURCE_EXAMPLES.cli.en, SOURCE_EXAMPLES.rest.en]) {
        expect(example).toContain("INVOICE_ID='REPLACE_WITH_RETURNED_ENTITY_ID'");
        expect(example).toContain('"target_id": sys.argv[1]');
        expect(example).not.toMatch(/ent_[a-f0-9]{24}/);
      }
      expect(SOURCE_EXAMPLES.cli.en).toContain("--file-path due-date-email.txt");
      expect(SOURCE_EXAMPLES.rest.en).toContain("later-email.eml email.extracted.json");
    });

    it("keeps source bytes and distinct write keys in the v0.26.0 examples", () => {
      const explorer = readSrc("frontend/src/components/onepager/InterfaceExplorer.tsx");
      expect(explorer).toContain("SOURCE_EXAMPLES.cli");
      expect(explorer).toContain("SOURCE_EXAMPLES.rest");
      expect(SOURCE_EXAMPLES.cli.en).toContain("--file-path invoice.pdf");
      expect(SOURCE_EXAMPLES.cli.en).toContain("--file-path due-date-email.txt");
      expect(SOURCE_EXAMPLES.cli.en).toContain("demo-inv2041-pdf-write-v1");
      expect(SOURCE_EXAMPLES.cli.en).toContain("demo-inv2041-email-write-v1");
      expect(SOURCE_EXAMPLES.builder.en).toContain('"file_content": base64.b64encode(raw)');
      expect(SOURCE_EXAMPLES.builder.en).toContain('"file_idempotency_key": hashlib.sha256(raw)');
      expect(SOURCE_EXAMPLES.rest.en).toContain("invoice.pdf invoice.extracted.json");
      expect(SOURCE_EXAMPLES.rest.en).toContain("later-email.eml email.extracted.json");
      for (const mode of ["cli", "rest"] as const) {
        for (const locale of ["en", "es"] as const) {
          expect(SOURCE_EXAMPLES[mode][locale]).toContain("umask 077");
        }
      }
      expect(SOURCE_EXAMPLES.note.en).toContain("source-checked for Neotoma 0.26.0, not an installed-host test");
      const conversation = readSrc("frontend/src/components/onepager/McpConversation.tsx");
      expect(conversation).toContain("save the supplied invoice as a source with its fields");
      expect(conversation).toContain("save the retrieved email as a source");
    });

    it("keeps the released reset limits on the linked system-effects reader in both languages", () => {
      const en = readSrc("docs/topics/install/system-changes.md");
      const es = readSrc("docs/topics/es/install/system-changes.md");
      expect(en).toContain("project .mcp.json entries can remain when reset runs outside a Neotoma repository");
      expect(en).toContain("Can remain when reset runs outside a Neotoma repository; remove manually");
      expect(es).toContain("las de .mcp.json del proyecto pueden quedar");
      expect(es).toContain("Pueden quedar si reset se ejecuta fuera de un repositorio de Neotoma");
    });

    it("marks the interface calls illustrative and keeps IDs variable", () => {
      expect(page2).not.toContain("published npm package (0.25.0) and on main");
      const explorer = readSrc("frontend/src/components/onepager/InterfaceExplorer.tsx");
      const html = renderToStaticMarkup(
        createElement(MemoryRouter, null, createElement(LocaleProvider, null, createElement(NeotomaOnePager)))
      );
      expect(html).toContain("Example conversation; no commands or requests run.");
      expect(html).toContain("Set INVOICE_ID to that returned ID, not the invoice number.");
      for (const name of ["CLI", "REST API"])
        expect(html).toContain(`aria-label="${name} illustrative invoice calls"`);
      expect(explorer).not.toContain("The snippets are illustrative calls, never run by this page");
    });

    it("sheet 02 R1 does not say each fact is linked unqualified", () => {
      expect(copy2).toContain("Each stored fact as an observation linked to its source.");
    });

    it("keeps the Ateles line to what the companion project says of itself", () => {
      expect(page2).not.toContain("Neotoma answers what was true");
      expect(page2).not.toContain("Ateles answers");
    });

    it("lists no interactive command in the pasted install block", () => {
      expect(copy2).not.toContain("neotoma mcp config");
      const html = renderToStaticMarkup(
        createElement(MemoryRouter, null, createElement(LocaleProvider, null, createElement(NeotomaOnePager)))
      );
      expect(html).toContain(
        'href="/install/claude-code/">Learn more about using Neotoma with Claude Code</a>'
      );
      expect(connectionCommands(CONNECTIONS_SETUP[0])).not.toMatch(/<[^>]+>|--yes|mcp config/);
    });

    it("never says no telemetry without the npm update-check qualification", () => {
      const sources = [
        "frontend/src/components/onepager/NeotomaOnePager.tsx",
        "frontend/src/components/onepager/onepager_copy.ts",
        "frontend/src/components/install/install_page_body.tsx",
        "frontend/src/i18n/locales/install_page_strings.ts",
        "frontend/src/i18n/locales/static_packs.ts",
        "frontend/src/i18n/locales/home_body_en.ts",
        "frontend/src/site/seo_metadata.ts",
        "frontend/src/site/faq_items_en.ts",
        "frontend/src/site/site_data.ts",
        "inspector/src/lib/faq_preview.ts",
      ];
      let seen = 0;
      for (const rel of sources) {
        const text = readSrc(rel);
        // The localized install packs (subpage_packs.ts) are deliberately absent: those routes are redirect stubs.
        for (const m of text.matchAll(/no (?:remote |opt-out )?telemetry|phone-home/gi)) {
          seen++;
          const after = text.slice(m.index!, m.index! + 600);
          expect(/npm registry|npm update checks/i.test(after), `${rel}: ${m[0]}`).toBe(true);
          expect(/NO_UPDATE_NOTIFIER=1/.test(after), `${rel}: ${m[0]}`).toBe(true);
          expect(
            /when a session starts/i.test(after),
            `${rel}: ${m[0]} names only part of the update checks`
          ).toBe(true);
          expect(
            /connection metadata/i.test(after),
            `${rel}: ${m[0]} omits what the registry sees`
          ).toBe(true);
        }
      }
      expect(seen).toBeGreaterThanOrEqual(4);
      const en = readSrc("docs/topics/install/system-changes.md");
      for (const fragment of [
        "checks the npm registry for a newer version about once a day",
        "The stdio MCP server checks when a session starts and about every six hours afterward",
        "the CLI flag does not",
        "registry also sees ordinary connection metadata",
      ]) {
        expect(en, fragment).toContain(fragment);
      }
    });

    it("offers MCP instead of the unpublished OpenCode plugin", () => {
      expect(CONNECTIONS.find((connection) => connection.id === "opencode")).toMatchObject({
        host: "OpenCode",
        kind: "manual",
      });
    });

    it("install page: no unevidenced reversibility, 5-minute, or telemetry-absolute claims", () => {
      const en = readSrc("docs/topics/install/system-changes.md");
      expect(en.length).toBeGreaterThan(500);
      expect(en).not.toContain("5-minute integration");
      expect(en).not.toContain("phone-home");
      expect(en).not.toContain("reconstruct a timeline");
      expect(en).not.toContain("activate Neotoma with your data");
      expect(en).toContain("NO_UPDATE_NOTIFIER=1");
      expect(en).toContain("only when run from inside a Neotoma repository");
      const body = readSrc("frontend/src/components/install/install_page_body.tsx");
      expect(body).not.toContain("fullyReversible");
      const data = readSrc("frontend/src/site/site_data.ts");
      expect(data).not.toContain("activate Neotoma with my data");
    });
  });
});

describe("sheet 01 plate (FIG. A-1)", () => {
  const read = (rel: string) => readFileSync(join(root, rel), "utf-8");
  const brand = join(root, "frontend", "public", "brand");
  type FileInfo = { sha256: string; bytes: number; width: number; height: number };
  const prov = JSON.parse(readFileSync(join(brand, "PROVENANCE.json"), "utf-8")).plate as {
    identity: string;
    derived_from_hero: boolean;
    hero: { sha256: string };
    generation: {
      outputs: Record<string, { sha256: string }>;
      credits: { exploration_total: number };
    };
    preparation: { frames: Record<string, { sha256: string; width: number; height: number }> };
    layout: { wide_sha256: string; narrow_sha256: string };
    files: Record<string, FileInfo>;
    superseded: string;
  };
  const html = renderToStaticMarkup(RecordPlate());
  const attr = (tag: string, name: string) =>
    new RegExp(`\\s${name}="([^"]*)"`, "i").exec(tag)?.[1];
  const img = /<img\b[^>]*>/.exec(html)![0];
  const base = "plate/neotoma-plate-a1-r2-";
  const FILES = ["narrow.jpg", "narrow.webp", "wide.jpg", "wide.webp"].map((f) => base + f);
  const copyConst = (name: string) =>
    new RegExp(`${name} =\\s*"([^"]*)"`).exec(files[1])?.[1] ?? "";
  const legendItems = () => {
    const legend = /FIGURE_LEGEND[^=]*= \[([\s\S]*?)\n\];/.exec(files[1])![1];
    return [...legend.matchAll(/^ {2}"(.*)",$/gm)].map((m) => m[1]);
  };
  const noteLines = () => {
    const note = /PLATE_NOTE[^=]*= \[([\s\S]*?)\n\];/.exec(files[1])![1];
    return [...note.matchAll(/^ {2}"(.*)",$/gm)].map((m) => m[1]);
  };

  it("keeps the committed plate files byte for byte (sha256, size and dimensions from PROVENANCE.json)", async () => {
    expect(Object.keys(prov.files).sort()).toEqual(FILES);
    for (const [file, info] of Object.entries(prov.files)) {
      const bytes = readFileSync(join(brand, file));
      expect(createHash("sha256").update(bytes).digest("hex"), file).toBe(info.sha256);
      expect(bytes.length, `${file} bytes`).toBe(info.bytes);
      const meta = await sharp(bytes).metadata();
      expect(meta.format, file).toBe(file.endsWith(".webp") ? "webp" : "jpeg");
      expect([meta.width, meta.height], `${file} dimensions`).toEqual([info.width, info.height]);
    }
  });

  it("ships image data only: no metadata, text, animation chunks or trailing bytes in any plate file", () => {
    for (const file of FILES) {
      const b = readFileSync(join(brand, file));
      if (file.endsWith(".webp")) {
        expect(b.toString("latin1", 0, 4), file).toBe("RIFF");
        expect(b.toString("latin1", 8, 12), file).toBe("WEBP");
        expect(b.readUInt32LE(4) + 8, `${file}: RIFF size covers the whole file`).toBe(b.length);
        const chunks: string[] = [];
        for (let i = 12; i < b.length; ) {
          const size = b.readUInt32LE(i + 4);
          chunks.push(b.toString("latin1", i, i + 4));
          i += 8 + size + (size & 1);
          expect(i, `${file}: chunk runs past the end`).toBeLessThanOrEqual(b.length);
        }
        // A single lossy or lossless bitstream; no VP8X, EXIF, XMP, ICCP, ANIM or ANMF.
        expect(chunks, file).toHaveLength(1);
        expect(["VP8 ", "VP8L"], file).toContain(chunks[0]);
      } else {
        expect([b[0], b[1]], `${file}: SOI`).toEqual([0xff, 0xd8]);
        expect([b[b.length - 2], b[b.length - 1]], `${file}: ends at EOI`).toEqual([0xff, 0xd9]);
        const markers: number[] = [];
        let sos = -1;
        for (let i = 2; i < b.length; ) {
          expect(b[i], `${file}: marker`).toBe(0xff);
          const m = b[i + 1];
          markers.push(m);
          if (m === 0xda) {
            sos = i; // entropy-coded data follows
            break;
          }
          i += 2 + b.readUInt16BE(i + 2);
        }
        expect(sos, `${file}: SOS`).toBeGreaterThan(0);
        // No APPn (EXIF, XMP, ICC, Photoshop) and no comment segments.
        expect(
          markers.filter((m) => (m >= 0xe0 && m <= 0xef) || m === 0xfe),
          file
        ).toEqual([]);
        // EOI appears once, at the very end: nothing is appended after the image.
        expect(b.indexOf(Buffer.from([0xff, 0xd9]), sos), file).toBe(b.length - 2);
      }
    }
  });

  it("records the plate as a generated illustration derived from the accepted hero, and the script refuses any other frame", async () => {
    // @ts-expect-error plain ESM script
    const script = await import("../../scripts/derive_neotoma_plate.mjs");
    expect(prov.derived_from_hero).toBe(true);
    expect(prov.identity).toMatch(/generated illustration/);
    expect(prov.superseded).toMatch(/superseded before merge and never shipped/);
    expect(prov.hero.sha256).toBe(script.ACCEPTED_HERO_SHA256);
    for (const out of Object.values(prov.generation.outputs))
      expect(out.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(prov.generation.credits.exploration_total).toBe(86);
    expect(script.FRAMES.wide.sha256).toBe(prov.preparation.frames.wide.sha256);
    expect(script.FRAMES.narrow.sha256).toBe(prov.preparation.frames.narrow.sha256);
    expect(() => script.verifyFrame("wide", Buffer.from("not the prepared frame"))).toThrow(
      /refusing to derive/
    );
  });

  it("pins each frame's size and object boxes to the hash the images were registered against", async () => {
    // @ts-expect-error plain ESM script
    const script = await import("../../scripts/derive_neotoma_plate.mjs");
    const { PLATE_WIDE_LAYOUT, PLATE_NARROW_LAYOUT } =
      await import("../../frontend/src/components/onepager/plate_layout");
    const hash = (f: typeof PLATE_WIDE_LAYOUT) =>
      createHash("sha256")
        .update(JSON.stringify({ width: f.width, height: f.height, objects: f.objects }))
        .digest("hex");
    expect(hash(PLATE_WIDE_LAYOUT)).toBe(prov.layout.wide_sha256);
    expect(hash(PLATE_NARROW_LAYOUT)).toBe(prov.layout.narrow_sha256);
    for (const [layout, frame] of [
      [PLATE_WIDE_LAYOUT, script.FRAMES.wide],
      [PLATE_NARROW_LAYOUT, script.FRAMES.narrow],
    ] as const) {
      expect([layout.width, layout.height]).toEqual([frame.width, frame.height]);
      for (const ext of ["webp", "jpg"]) {
        const info = prov.files[`plate/${frame.out}.${ext}`];
        expect([layout.width, layout.height]).toEqual([info.width, info.height]);
      }
    }
  });

  it("lands every callout on what it touches: connector and leader ends at object edges, keys on their lines", async () => {
    const { PLATE_WIDE_LAYOUT, PLATE_NARROW_LAYOUT } =
      await import("../../frontend/src/components/onepager/plate_layout");
    type Box = { x: number; y: number; w: number; h: number };
    // Distance from a point to a box's outline (0 on the edge).
    const toEdge = ([px, py]: readonly [number, number], b: Box) => {
      const dx = Math.max(b.x - px, 0, px - (b.x + b.w));
      const dy = Math.max(b.y - py, 0, py - (b.y + b.h));
      const outside = Math.hypot(dx, dy);
      if (outside > 0) return outside;
      return Math.min(px - b.x, b.x + b.w - px, py - b.y, b.y + b.h - py);
    };
    const toPolyline = (
      [px, py]: readonly [number, number],
      pts: readonly (readonly [number, number])[]
    ) => {
      let best = Infinity;
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1];
        const [bx, by] = pts[i];
        const L2 = (bx - ax) ** 2 + (by - ay) ** 2;
        const t = L2
          ? Math.max(0, Math.min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / L2))
          : 0;
        best = Math.min(best, Math.hypot(px - (ax + t * (bx - ax)), py - (ay + t * (by - ay))));
      }
      return best;
    };
    for (const f of [PLATE_WIDE_LAYOUT, PLATE_NARROW_LAYOUT]) {
      const u = f.width / f.displayWidth;
      const box = (t: string) => (t === "cloud" ? f.cloud : f.objects[t as keyof typeof f.objects]);
      const check = (label: string, p: readonly [number, number], t: string | null) => {
        if (t === null) return;
        // A printed connector stops 12 units short of the paper (its end bar or arrow tip).
        expect(toEdge(p, box(t)), `${label} touching ${t}`).toBeLessThanOrEqual(14);
      };
      f.connectors.forEach((c, i) => {
        check(`${f.width} connector ${i} start`, c.points[0], c.touches[0]);
        check(`${f.width} connector ${i} end`, c.points[c.points.length - 1], c.touches[1]);
      });
      f.leaders.forEach((l, i) => {
        check(`${f.width} leader ${i} start`, l.points[0], l.touches[0]);
        check(`${f.width} leader ${i} end`, l.points[l.points.length - 1], l.touches[1]);
      });
      // Key 2's leader starts in the punched slot, inside the rule card.
      expect(f.leaders[0].points[0]).toEqual(f.ruleTarget);
      expect(toEdge(f.ruleTarget, f.objects.rule)).toBeGreaterThan(0);
      const r = 11 * u;
      for (const k of f.keys) {
        const [kind, i] = k.on;
        const line =
          kind === "dim"
            ? [f.dims[i].from, f.dims[i].to]
            : kind === "leader"
              ? f.leaders[i].points
              : f.connectors[i].points;
        expect(
          toPolyline(k.at, line),
          `${f.width} key ${k.n} sits on its line`
        ).toBeLessThanOrEqual(r + 1);
      }
    }
  });

  it("gives the image a short text alternative that says it is a generated illustration and does not repeat the legend", () => {
    const alt = attr(img, "alt")!;
    expect(alt.length, "alt text length").toBeGreaterThan(150);
    expect(alt.length, "alt text length").toBeLessThanOrEqual(280);
    expect(alt).toMatch(/synthetic example/i);
    expect(alt).toMatch(/generated illustration/);
    expect(alt).not.toMatch(/photograph/i);
    expect(alt).toMatch(/explained in the legend below/);
    // The legend is HTML right below and is read in full; the alternative does not restate it.
    for (const item of legendItems()) expect(alt, item).not.toContain(item.slice(0, 30));
    expect(alt).not.toMatch(/October|last write|revision cloud|MCP|client/i);
  });

  it("serves WebP with a JPEG fallback for each frame, the phone frame at 860 px and below, never lazy", () => {
    const sources = [...html.matchAll(/<source\b[^>]*>/g)].map((m) => m[0]);
    expect(
      sources.map((t) => [attr(t, "media") ?? null, attr(t, "type"), attr(t, "srcset")])
    ).toEqual([
      ["(max-width: 860px)", "image/webp", `/brand/${base}narrow.webp`],
      ["(max-width: 860px)", "image/jpeg", `/brand/${base}narrow.jpg`],
      [null, "image/webp", `/brand/${base}wide.webp`],
    ]);
    for (const tag of sources) {
      const info = prov.files[attr(tag, "srcset")!.replace("/brand/", "")];
      expect(Number(attr(tag, "width"))).toBe(info.width);
      expect(Number(attr(tag, "height"))).toBe(info.height);
    }
    expect(attr(img, "src")).toBe(`/brand/${base}wide.jpg`);
    const wide = prov.files[`${base}wide.jpg`];
    expect(Number(attr(img, "width"))).toBe(wide.width);
    expect(Number(attr(img, "height"))).toBe(wide.height);
    expect(img).not.toMatch(/loading="lazy"/);
    expect(img).toMatch(/fetchpriority="high"/);
  });

  it("pins the responsive plate CSS: phone frame, phone callouts on, desktop callouts off at 860 px", () => {
    const css = read("frontend/src/components/onepager/onepager.css");
    const blocks: string[] = [];
    for (const m of css.matchAll(/@media \(max-width: 860px\) \{/g)) {
      let depth = 0;
      let i = m.index! + m[0].length - 1;
      const start = i;
      for (; i < css.length; i++) {
        if (css[i] === "{") depth++;
        if (css[i] === "}" && --depth === 0) break;
      }
      blocks.push(css.slice(start, i));
    }
    const plateBlock = blocks.find((b) => b.includes(".plan-plate-overlay-narrow")) ?? "";
    expect(plateBlock).toMatch(/\.plan-plate \{[^}]*aspect-ratio: 800 \/ 1200;/);
    expect(plateBlock).toMatch(/\.plan-plate-overlay-narrow \{\s*display: block;\s*\}/);
    expect(plateBlock).toMatch(/\.plan-plate-overlay-wide \{\s*display: none;\s*\}/);
    // Outside the media query the phone callouts are hidden.
    expect(css).toMatch(/\n\.plan-plate-overlay-narrow \{\s*display: none;\s*\}/);
    // The plate box zeroes line-height; the image restores it so the alt text is not clipped.
    expect(/\.plan-plate-img \{[^}]*\}/.exec(css)![0]).toMatch(/line-height: 1\.4;/);
  });

  it("keeps both files light (each at most 60 KB)", () => {
    for (const file of FILES) expect(prov.files[file].bytes, file).toBeLessThanOrEqual(60 * 1024);
  });

  it("puts no words on the paper objects: the overlay text is only keys, labels and the note", () => {
    const text = [...html.matchAll(/<text\b[^>]*>(.*?)<\/text>/g)].map((m) =>
      m[1]
        .replace(/<[^>]+>/g, "")
        .replace(/&#x27;|&amp;/g, "")
        .trim()
    );
    const allowed = [/^[1-5]$/, /^FIG\. A-1/, /^SYNTHETIC EXAMPLE$/, /^NOTE$/, /^[A-Z0-9 .,]+$/];
    for (const t of text) {
      expect(
        allowed.some((re) => re.test(t)),
        `unexpected overlay text: ${t}`
      ).toBe(true);
    }
    // Six keys per frame (1 to 4 once, 5 at the write and at the read), two frames.
    expect(text.filter((t) => /^[1-5]$/.test(t)).length).toBe(12);
    expect(text.filter((t) => t === "5").length).toBe(4);
    expect(text.join(" ")).toContain("KEYS 1 TO 5 MATCH THE LEGEND.");
    // No invoice data (dates, amounts) is drawn on the plate; the legend carries it.
    expect(text.join(" ")).not.toMatch(/OCT|3,?200|3,?250/);
    expect(html.match(/aria-hidden="true"/g)?.length).toBe(2);
  });

  it("draws write and read direction only in the callout layer, with key 5 at each", async () => {
    const { PLATE_WIDE_LAYOUT, PLATE_NARROW_LAYOUT } =
      await import("../../frontend/src/components/onepager/plate_layout");
    for (const f of [PLATE_WIDE_LAYOUT, PLATE_NARROW_LAYOUT]) {
      // Two writes (source to observation) and one read (out of the record card).
      const arrows = f.connectors.filter((c) => c.arrow);
      expect(arrows.map((c) => c.touches)).toEqual([
        ["pdf", "obs1"],
        ["email", "obs2"],
        ["snap", null],
      ]);
      expect(f.keys.filter((k) => k.n === 5).length).toBe(2);
      expect(new Set(f.keys.map((k) => k.n))).toEqual(new Set([1, 2, 3, 4, 5]));
      // Every key and arrow tip sits inside its frame with room to spare, and no two keys overlap.
      const r = 11 * (f.width / f.displayWidth);
      const margin = 10 * (f.width / f.displayWidth); // 10 CSS px
      for (const k of f.keys) {
        expect(k.at[0] - r, `key ${k.n}`).toBeGreaterThanOrEqual(0);
        expect(k.at[0] + r, `key ${k.n}`).toBeLessThanOrEqual(f.width);
        expect(k.at[1] - r, `key ${k.n}`).toBeGreaterThanOrEqual(0);
        expect(k.at[1] + r, `key ${k.n}`).toBeLessThanOrEqual(f.height);
      }
      for (const c of arrows) {
        const [x, y] = c.points[c.points.length - 1];
        expect(Math.min(x, f.width - x, y, f.height - y), "arrow tip room").toBeGreaterThanOrEqual(
          margin
        );
      }
      for (let i = 0; i < f.keys.length; i++) {
        for (let j = i + 1; j < f.keys.length; j++) {
          const d = Math.hypot(
            f.keys[i].at[0] - f.keys[j].at[0],
            f.keys[i].at[1] - f.keys[j].at[1]
          );
          expect(d, `keys ${f.keys[i].n} and ${f.keys[j].n}`).toBeGreaterThan(2 * r);
        }
      }
      // The note type stays readable at the size the frame is drawn at, and fits its box
      // (monospace advance taken as 0.6 em; at least 4 CSS px to spare). The phone frame puts
      // one note entry per line, the desktop frame joins them on one line.
      expect(f.note.size).toBeGreaterThanOrEqual(11);
      const u = f.width / f.displayWidth;
      const lines = f.width === 800 ? noteLines() : [noteLines().join(" ")];
      const inset = f.width === 800 ? 6 : 12;
      for (const line of lines) {
        const need = (f.note.cell + inset + line.length * 0.6 * f.note.size + 4) * u;
        expect(need, `note line fits: ${line}`).toBeLessThanOrEqual(f.note.x1 - f.note.x0);
      }
    }
  });

  it("keeps the plate's own paper ground in dark mode: framed, never inverted or tinted", () => {
    const css = read("frontend/src/components/onepager/onepager.css");
    const rule = (sel: string) =>
      new RegExp(`${sel.replace(/[.]/g, "\\.")} \\{[^}]*\\}`).exec(css)?.[0] ?? "";
    expect(rule(".dark .plan-plate")).toMatch(/border-color: rgba\(236, 229, 212/);
    for (const sel of [".plan-plate", ".plan-plate-img", ".dark .plan-plate"]) {
      expect(rule(sel), sel).not.toMatch(/filter|invert|mix-blend|opacity/);
    }
    expect(css).not.toMatch(/\.dark[^{]*\.plan-plate-img/);
    // The image is a generated illustration; the CSS does not call it a photograph.
    expect(css).not.toMatch(/photograph/i);
  });

  it("keeps the invoice example and the MCP-only, self-reported attribution limit", () => {
    const page = files[0];
    expect(page).not.toContain("<RecordPlate />");
    expect(page).toContain("FIGURE_LEGEND.map");
    expect(page).toContain('<PaperScene scene="hero"');
    expect(read("frontend/src/components/onepager/october_renders.ts")).toContain(
      'render("N-hero"'
    );
    expect(page).not.toContain("RecordPlan");
    expect(files[2]).not.toContain("RecordPlan");
    expect(page).toContain("FIGURE_LEGEND.map");
    const items = legendItems();
    expect(items.length).toBe(5);
    expect(items[0]).toBe(
      "Two sources say different things about one invoice: the PDF says due October 22nd, a later email says October 29th."
    );
    expect(items[3]).toBe(
      "The amount still comes from the first observation. Both observations stay on record."
    );
    expect(items[2]).toBe(
      "The due date now reads October 29th. The changed field points to the later observation."
    );
    expect(items[4]).toBe(
      "Agents write each source in as an observation, and read the current snapshot back out. Writes made through the MCP server also record the client name the client reports."
    );
    // Every piece of plate text: attribution only for MCP writes, only as the client's own report.
    const plateText = [items[4], copyConst("PLATE_ALT"), ...noteLines()];
    expect(plateText.every((t) => t.length > 0)).toBe(true);
    for (const t of plateText) {
      expect(t, t).not.toMatch(/(every|all|each) writes?[^.]*(record|attribut)/i);
      expect(t, t).not.toMatch(/(REST|CLI)[^.]*(record|attribut)/i);
      expect(t, t).not.toMatch(/(verified|authenticated|proven) (client|identity|author)/i);
      if (/client/i.test(t)) expect(t, t).toContain("the client name the client reports");
    }
    expect(page).not.toContain("{PLATE_CAPTION}");
    expect(page).toContain("A later supplied email changes the");
    expect(page).not.toContain("A later email changes this invoice’s due date");
  });
});

describe("/install code blocks (round 3)", () => {
  const read = (rel: string) => readFileSync(join(root, rel), "utf-8");
  const css = read("frontend/src/components/onepager/onepager.css");
  const body = read("frontend/src/components/install/install_page_body.tsx");

  it("gives every pre on the install sheet the drawing palette, not the global teal gradient", () => {
    expect(css).toMatch(
      /\.plan-install-sheet pre \{[^}]*background: var\(--paper\) !important;[^}]*background-image: none !important;[^}]*border-color: var\(--line\) !important;/
    );
  });

  it("uses the same wrapped, labelled snippet for permissions", () => {
    expect(read("frontend/src/components/onepager/ToolInstall.tsx")).toContain("<PermissionsPreflight harness={preflightHost} />");
    const pf = read("frontend/src/components/PermissionsPreflight.tsx");
    expect(pf).toContain("<SiteSnippet");
    expect(pf).toContain('"Permissions pre-flight snippet"');
    expect(css).toMatch(/white-space: pre-wrap !important/);
    expect(css).toMatch(/overflow-wrap: anywhere !important/);
  });

  it("keeps the wrapped install source labelled, focusable and selectable", () => {
    expect(body).toContain("<ToolInstall showPermissionsPreflight />");
    expect(read("frontend/src/components/onepager/ToolInstall.tsx")).toContain('"Connection instructions for"');
    const block = read("frontend/src/components/InstallCodeBlock.tsx");
    const shared = read("frontend/src/components/SiteSnippet.tsx");
    const sharedCss = read("frontend/src/components/site_snippet.css");
    expect(block).toContain("label={scrollLabel}");
    expect(shared).toContain("tabIndex={0}");
    expect(shared).toContain('role="region"');
    const rendered = renderToStaticMarkup(
      createElement(SiteSnippet, {
        text: "neotoma status --json",
        title: "CLI",
        label: "Invoice commands",
        copyFeedbackId: "reading-test",
      })
    );
    expect(rendered).toContain('tabindex="0" role="region" aria-label="Invoice commands"');
    expect(rendered).toContain("neotoma status --json");
    expect(sharedCss).toMatch(/white-space: pre-wrap/);
    expect(sharedCss).toMatch(/overflow-wrap: anywhere/);
  });
});

/**
 * The held /evaluate page: /install sends agents there, so its headline (title, description) and the
 * first screen (lede plus the "What Neotoma does for you" section) carry the current category and no
 * retired frame or omitted claim. The rest of the page is held for its owner and is not checked here.
 * Revert-check: put "replayable" or "deterministic state layer" back into introP1 or the /evaluate
 * metadata and these go red; scripts/validate_site_export.ts repeats the check on the built HTML.
 */
describe("/evaluate headline and first screen", () => {
  const meta = resolveSeoMetadata("/evaluate");
  const en = EVALUATE_SUBPAGE_EN;
  const firstScreen = (e: typeof en) => [
    e.introP1,
    e.introP2BeforeLink,
    e.whatNeotomaP1,
    e.whatNeotomaP2,
  ];
  const retired: [RegExp, string][] = [
    [/deterministic state|state layer|memory layer/i, "retired category noun"],
    [/replay/i, "replay"],
    [/pick up where|retomen donde/i, "pick up where they left off"],
    [
      /corrections? (always|will always) wins?|correction sticks everywhere/i,
      "corrections always win",
    ],
    [/append-only/i, "database-enforced append-only"],
    [/export(s|ed)? (with|including) (full )?history/i, "export with history"],
  ];

  it("names the category and the lede line in the title, description and lede", () => {
    expect(meta.title).toContain("system of record for AI agents");
    expect(meta.description).toContain("A record, not recall.");
    expect(
      en.introP1.startsWith("A record, not recall. Neotoma is the system of record for AI agents.")
    ).toBe(true);
    expect(EVALUATE_SUBPAGE_ES.introP1).toContain("sistema de registro para agentes de IA");
  });

  it("carries no retired phrase or omitted claim in the headline or first screen, in either locale", () => {
    const texts = [
      meta.title,
      meta.description,
      ...firstScreen(en),
      ...firstScreen(EVALUATE_SUBPAGE_ES),
    ];
    for (const [re, label] of retired) {
      for (const text of texts) {
        expect(re.test(text), `${label}: ${text.slice(0, 80)}`).toBe(false);
      }
    }
  });
});

/**
 * No "developer preview" label on any public page (operator ruling 2026-10-20). The label lived in the
 * header badge of the old app shell (which every held page uses), in the dictionaries, and in the FAQ
 * answer "Is this production-ready?". Revert-check: put the dictionary key, the badge or the phrase
 * back and these go red; scripts/validate_site_export.ts repeats the check on the built pages.
 */
describe("no developer-preview label", () => {
  const read = (...p: string[]) => readFileSync(join(root, ...p), "utf-8");
  it("is gone from the header shell, the dictionaries and the FAQ copy", () => {
    const sources = {
      "SiteHeaderNav.tsx": read("frontend", "src", "components", "SiteHeaderNav.tsx"),
      "dictionaries.ts": read("frontend", "src", "i18n", "dictionaries.ts"),
      "home_body_en.ts": read("frontend", "src", "i18n", "locales", "home_body_en.ts"),
      "home_body_es.ts": read("frontend", "src", "i18n", "locales", "home_body_es.ts"),
      "faq_preview.ts": read("inspector", "src", "lib", "faq_preview.ts"),
    };
    for (const [name, text] of Object.entries(sources)) {
      expect(text, name).not.toMatch(
        /developer preview|developerPreview|vista previa para desarrolladores/i
      );
    }
  });
  it("is absent from the JSON-LD and metadata of the live routes", () => {
    for (const route of LIVE_ROUTES) {
      const meta = resolveSeoMetadata(route);
      const all = JSON.stringify([meta.title, meta.description, meta.jsonLd]);
      expect(all, route).not.toMatch(/developer preview/i);
    }
  });
});

/**
 * "5 minutes" is an unmeasured install-time claim; /install says "a few minutes". The CTA, FAQ and
 * metadata strings that still carried it are pinned here. Revert-check: put "Install in 5 minutes"
 * back into home_body_en.ts, or "5 minutes" into the Cursor metadata, and this goes red;
 * scripts/validate_site_export.ts repeats the check on the built pages.
 */
describe("no unmeasured install-time claim", () => {
  const read = (...p: string[]) => readFileSync(join(root, ...p), "utf-8");
  const claim = UNMEASURED_INSTALL_TIME;
  /** Packs store non-Latin text as \u escapes; compare the decoded text. */
  const decode = (t: string) =>
    t.replace(/\\u([0-9a-f]{4})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
  it("is gone from the install CTAs, install descriptions, FAQ answers and integration metadata", () => {
    const sources: Record<string, string> = {
      "home_body_en.ts": read("frontend", "src", "i18n", "locales", "home_body_en.ts"),
      "home_body_es.ts": read("frontend", "src", "i18n", "locales", "home_body_es.ts"),
      "static_packs.ts": read("frontend", "src", "i18n", "locales", "static_packs.ts"),
      "install_page_strings.ts": read(
        "frontend",
        "src",
        "i18n",
        "locales",
        "install_page_strings.ts"
      ),
      "subpage_packs.ts": read("frontend", "src", "i18n", "locales", "subpage_packs.ts"),
      "IcpDetailPage.tsx": read("frontend", "src", "components", "subpages", "IcpDetailPage.tsx"),
      "faq_items_en.ts": read("frontend", "src", "site", "faq_items_en.ts"),
      "faq_items_es.ts": read("frontend", "src", "site", "faq_items_es.ts"),
      "faq.md": read("docs", "site", "pages", "en", "faq.md"),
      "seo_metadata.ts": read("frontend", "src", "site", "seo_metadata.ts"),
    };
    for (const [name, text] of Object.entries(sources)) {
      expect(decode(text), name).not.toMatch(claim);
    }
  });
  it("the pattern covers the words every shipped locale used", () => {
    for (const phrase of [
      "Install in 5 minutes",
      "5-minute install",
      "Instalar en 5 minutos",
      "Instal·lar en 5 minuts",
      "Installer en 5 minutes",
      "In 5 Minuten installieren",
      "Instal dalam 5 menit",
      "5 分钟安装",
      "5 मिनट में इंस्टॉल करें",
      "التثبيت في 5 دقائق",
      "Установить за 5 минут",
      "5 منٹ میں انسٹال کریں",
    ]) {
      expect(claim.test(phrase), phrase).toBe(true);
    }
    expect(claim.test("Install in a few minutes")).toBe(false);
  });
});

/**
 * The overstated lede ("Without one, an agent recalls only what it was last told", llms.txt variant
 * "recall holds what it was last told") must not come back on the one-pager, in the /evaluate lede (EN and
 * ES), or in the title, description or JSON-LD of / and /evaluate. Revert-check: restore the old sentence
 * into the /evaluate English lede, the Spanish pack, or a meta description and this goes red;
 * scripts/validate_site_export.ts repeats the check on the built pages.
 */
describe("old lede guard", () => {
  const sameLede = (text: string) => OLD_LEDE.filter((p) => p.re.test(text)).map((p) => p.name);
  it("matches the old sentences in both languages", () => {
    expect(sameLede("Without one, an agent recalls only what it was last told.")).toContain(
      "live-old-lede-en"
    );
    expect(sameLede("An agent's recall holds what it was last told.")).toContain(
      "live-old-lede-en"
    );
    expect(sameLede("Sin uno, un agente solo recuerda lo último que se le dijo.")).toContain(
      "live-old-lede-es"
    );
    expect(sameLede("Without one, an agent works from whatever it happens to recall")).toEqual([]);
    expect(sameLede("An agent recalls only what its context retained.")).toEqual([]);
    expect(sameLede("An agent recalls only the last message.")).toContain("live-old-lede-en");
  });
  it("is absent from the one-pager, the /evaluate lede strings and the route metadata", () => {
    const en = EVALUATE_SUBPAGE_EN;
    const es = EVALUATE_SUBPAGE_ES;
    const texts: Record<string, string> = {
      "one-pager source": all,
      "/evaluate EN strings": JSON.stringify(en),
      "/evaluate ES strings": JSON.stringify(es),
    };
    for (const route of ["/", "/install", "/evaluate"]) {
      const meta = resolveSeoMetadata(route);
      texts[`${route} metadata`] = JSON.stringify([
        meta.title,
        meta.description,
        meta.ogImageAlt,
        meta.jsonLd,
      ]);
    }
    for (const [name, text] of Object.entries(texts)) {
      expect(sameLede(text), name).toEqual([]);
    }
    expect(en.introP1).toContain("works from whatever it happens to recall");
    expect(es.introP1).toContain("trabaja con lo que le toque recordar");
  });
});

describe("code example readability in the selected theme", () => {
  const pageCss = readFileSync(join(dir, "onepager.css"), "utf8");
  const snippetCss = readFileSync(join(root, "frontend/src/components/site_snippet.css"), "utf8");
  const sheets = [postcss.parse(pageCss), postcss.parse(snippetCss)];
  const contrast = (a: string, b: string) => {
    const luminance = (hex: string) => {
      const rgb = hex
        .replace("#", "")
        .match(/../g)!
        .map((part) => parseInt(part, 16) / 255)
        .map((channel) =>
          channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
        );
      return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    };
    const [x, y] = [luminance(a), luminance(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };

  it("keeps tokens readable for all OS and selected-theme combinations", () => {
    for (const sheet of sheets) {
      sheet.walkAtRules("media", (media) => {
        if (/prefers-color-scheme/.test(media.params))
          expect(media.toString()).not.toMatch(
            /snippet-(?:string|variable)|site-snippet-code\s+\.token/
          );
      });
    }
    for (const os of ["light", "dark"])
      for (const selected of ["light", "dark"]) {
        const vars: Record<string, string> = {};
        const tokens: Record<string, string> = {};
        for (const sheet of sheets)
          sheet.walkRules((rule) => {
            if (rule.parent?.type === "atrule") return;
            const selectors = rule.selectors;
            if (
              selectors.some((selector) =>
                [
                  ".plan",
                  ".site-snippet",
                  ...(selected === "dark" ? [".dark .plan", ".dark .site-snippet"] : []),
                ].includes(selector)
              )
            )
              rule.walkDecls((decl) => {
                if (decl.prop.startsWith("--")) vars[decl.prop] = decl.value;
              });
            for (const kind of [
              "comment",
              "string",
              "function",
              "keyword",
              "variable",
              "parameter",
            ])
              if (selectors.includes(`.site-snippet-code .token.${kind}`))
                rule.walkDecls("color", (decl) => {
                  tokens[kind] = decl.value;
                });
          });
        const resolve = (value: string): string => {
          let current = value;
          for (let i = 0; i < 12; i++) {
            const variable = /^var\((--[\w-]+)(?:,\s*(.*))?\)$/.exec(current);
            if (!variable) return current;
            current = vars[variable[1]] ?? variable[2];
          }
          throw new Error(`Unresolved color ${value}`);
        };
        const background = resolve("var(--snippet-band)");
        expect(background).toBe(selected === "dark" ? "#303333" : "#f1ece2");
        for (const [kind, color] of Object.entries(tokens)) {
          expect(color, kind).toMatch(/^var\(--snippet-/);
          expect(
            contrast(resolve(color), background),
            `${os} OS / ${selected} selected / ${kind}`
          ).toBeGreaterThanOrEqual(4.5);
        }
        expect(Object.keys(tokens)).toHaveLength(6);
      }
  });
});


describe("observation paper print fit", () => {
  it("keeps the identity key and differing due-date ink inside each opaque observation paper face", async () => {
    const svg = new JSDOM(readFileSync(join(root, "frontend/public/brand/october/essay/entity-identity.svg"), "utf8"), {contentType: "image/svg+xml"}).window.document.documentElement;
    for (const image of svg.querySelectorAll('defs image[href]')) {
      const bytes = readFileSync(join(root, 'frontend/public/brand/october/essay', image.getAttribute('href')!));
      // librsvg's image decoder is not required to support WebP; PNG keeps decoded alpha exact in this probe.
      const decoded = await sharp(bytes).png().toBuffer();
      image.setAttribute('href', `data:image/png;base64,${decoded.toString('base64')}`);
    }
    const defs = svg.querySelector('defs')!.outerHTML;
    const renderAlpha = async (body: string) => (await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600" viewBox="0 0 900 600">${defs}${body}</svg>`)).ensureAlpha().raw().toBuffer()).filter((_, index) => index % 4 === 3);
    for (const carrier of svg.querySelectorAll('[data-paper-role^="identity-slip-"]')) {
      const paper = await renderAlpha(carrier.querySelector('svg[data-paper-raster="slip"]')!.outerHTML);
      const ink = await renderAlpha(carrier.querySelector('g[mask]')!.outerHTML);
      expect(paper.some((alpha) => alpha >= 200)).toBe(true);
      let printed = 0, outside = 0;
      for (let index = 0; index < ink.length; index++) if (ink[index] > 32) {
        printed++; if (paper[index] < 200) outside++;
      }
      expect(printed).toBeGreaterThan(0);
      expect(outside, `${carrier.getAttribute('data-paper-role')}: ink outside the opaque physical face`).toBe(0);
    }
  });

});
