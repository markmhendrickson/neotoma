/**
 * E2E: Neotoma Inspector SPA (served at `/inspector/` on the HTTP server).
 *
 * Requires a built Inspector (`npm run build:inspector` or `test:e2e:inspector`).
 * When `dist/inspector/index.html` is missing, all tests in this file are skipped.
 */

import { LOCAL_DEV_USER_ID } from "../../../src/services/local_auth.js";
import { expect, test } from "../../fixtures/servers.js";
import { isInspectorDistBuilt } from "../../utils/inspector_e2e.js";

test.skip(!isInspectorDistBuilt(), "Inspector SPA not built; run npm run build:inspector");

test.describe("Inspector entity detail", () => {
  test("shows a synthetic follow-up date change at 1280x720", async ({ page, inspectorSpaUrl }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.addInitScript(() => {
      for (const key of [
        "neotoma_inspector_auth_token_dev", "neotoma_inspector_auth_token_prod",
        "neotoma_inspector_api_url_dev", "neotoma_inspector_api_url_prod",
      ]) localStorage.removeItem(key);
    });

    await page.route("**/*", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.startsWith("/inspector/")) {
        await route.continue();
        return;
      }
      const response = pathname.endsWith("/entities/ent_follow_up_example")
        ? { entity_id: "ent_follow_up_example", entity_type: "follow_up",
            snapshot: { title: "Synthetic follow-up", follow_up_date: "2026-02-19" } }
        : pathname.endsWith("/entities/ent_follow_up_example/observations")
          ? { total: 2, limit: 100, offset: 0, observations: [
              { id: "obs_first", entity_id: "ent_follow_up_example", entity_type: "follow_up",
                observed_at: "2026-02-01T12:00:00Z", fields: { follow_up_date: "2026-02-12" }, source_id: "src_first" },
              { id: "obs_second", entity_id: "ent_follow_up_example", entity_type: "follow_up",
                observed_at: "2026-02-02T12:00:00Z", fields: { follow_up_date: "2026-02-19" }, source_id: "src_second" },
            ] }
          : pathname.endsWith("/entities/ent_follow_up_example/relationships")
            ? { relationships: [], total: 0 }
            : pathname.endsWith("/schemas/follow_up")
              ? { entity_type: "follow_up", schema_definition: { fields: {
                  title: { type: "string" }, follow_up_date: { type: "date" },
                } }, reducer_config: { merge_policies: { follow_up_date: { strategy: "last_write" } } } }
              : pathname.endsWith("/timeline")
                ? { events: [], total: 0, limit: 3, offset: 0 }
                : pathname.endsWith("/agents/grants")
                  ? { grants: [], total: 0 }
                  : pathname.endsWith("/sources/src_second") || pathname.endsWith("/sources/src_first")
                    ? { id: pathname.split("/").pop(), source_type: "synthetic" }
                    : null;
      if (response) await route.fulfill({ json: response });
      else await route.continue();
    });

    await page.goto(`${inspectorSpaUrl}entities/ent_follow_up_example`);
    const card = page.getByText("What changed", { exact: true }).locator("..").locator("..");
    await expect(card).toBeVisible();
    await expect(card.getByText("Follow up date", { exact: true })).toBeVisible();
    await expect(card.getByText("2026-02-19")).toBeVisible();
    await expect(card.getByText("2026-02-12")).toBeVisible();
    const screenshot = testInfo.outputPath("what-changed-follow-up-1280x720.png");
    await page.screenshot({ path: screenshot });
    await testInfo.attach("synthetic follow-up date 1280x720", { path: screenshot, contentType: "image/png" });
  });

  test("shows seeded note title and summary from snapshot", async ({
    page,
    bearerToken,
    neotomaHttpOrigin,
    inspectorSpaUrl,
  }) => {
    // Same-origin Inspector + local SQLite: omit Bearer so the API uses
    // `local_no_bearer` (dev user). Priming Ed25519 bearer would require
    // `user_id` on every Inspector GET, which the SPA does not send.
    await page.addInitScript(() => {
      for (const k of [
        "neotoma_inspector_auth_token_dev",
        "neotoma_inspector_auth_token_prod",
        "neotoma_inspector_api_url_dev",
        "neotoma_inspector_api_url_prod",
      ]) {
        try {
          localStorage.removeItem(k);
        } catch {
          /* ignore */
        }
      }
    });

    const title = `PWInspectorNote${Date.now()}`;
    const summary = "Playwright inspector E2E seed summary";

    const storeRes = await fetch(`${neotomaHttpOrigin}/store`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        user_id: LOCAL_DEV_USER_ID,
        entities: [
          {
            entity_type: "note",
            title,
            summary,
            data_source: "playwright_inspector_e2e",
          },
        ],
        idempotency_key: `pw-inspector-entity-${Date.now()}`,
      }),
    });

    const storeText = await storeRes.text();
    if (!storeRes.ok) {
      throw new Error(`POST /store failed: ${storeRes.status} ${storeText.slice(0, 800)}`);
    }
    const body = JSON.parse(storeText) as {
      structured?: { entities?: Array<{ entity_id: string }> };
      entities?: Array<{ entity_id: string }>;
    };
    const entityId =
      body.structured?.entities?.[0]?.entity_id ?? body.entities?.[0]?.entity_id;
    expect(entityId).toBeTruthy();

    await page.goto(`${inspectorSpaUrl}entities/${encodeURIComponent(entityId!)}`, {
      waitUntil: "domcontentloaded",
    });

    const heading = page.getByRole("heading", { level: 1, name: new RegExp(title) }).first();
    await expect(heading).toBeVisible({ timeout: 45_000 });
    await expect(heading).toContainText(title, { timeout: 15_000 });

    await expect(page.getByText(summary, { exact: false }).first()).toBeVisible({
      timeout: 15_000,
    });
  });
});
