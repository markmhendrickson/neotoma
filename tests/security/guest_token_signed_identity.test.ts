/**
 * A caller with a signed agent identity is judged by that identity's own
 * access policy. A guest token presented alongside it covers only the entities
 * it names; it is never the grant for another entity.
 */
import { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../src/services/request_context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/request_context.js")>();
  return {
    ...actual,
    getCurrentAgentIdentity: () => ({ thumbprint: "signed-identity-test-thumbprint" }),
  };
});

import { app } from "../../src/actions.js";
import { db } from "../../src/db.js";
import { mergeEntities } from "../../src/services/entity_merge.js";
import {
  generateGuestAccessToken,
  hashGuestAccessToken,
} from "../../src/services/guest_access_token.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { recomputeSnapshot } from "../../src/services/snapshot_computation.js";

const OWNER = LOCAL_DEV_USER_ID;
const POLICY_ENV = "NEOTOMA_ACCESS_POLICY_RENDERED_PAGE";
let server: ReturnType<typeof app.listen>;
let baseUrl: string;
const entityIds: string[] = [];
const tokenEntityIds: string[] = [];
const relationshipKeys: string[] = [];

const CONTACT_POLICY_ENV = "NEOTOMA_ACCESS_POLICY_CONTACT";
const ISSUE_POLICY_ENV = "NEOTOMA_ACCESS_POLICY_ISSUE";

type EntityType = "rendered_page" | "contact" | "issue";

const TYPE_POLICY_ENV: Record<EntityType, string> = {
  rendered_page: POLICY_ENV,
  contact: CONTACT_POLICY_ENV,
  issue: ISSUE_POLICY_ENV,
};

async function createEntity(entityType: EntityType, marker: string): Promise<string> {
  const id = `ent_sx_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const now = new Date().toISOString();
  await db.from("entities").insert({
    id,
    entity_type: entityType,
    canonical_name: `${marker}-NAME`,
    user_id: OWNER,
    created_at: now,
    updated_at: now,
  });
  await db.from("observations").insert({
    entity_id: id,
    entity_type: entityType,
    user_id: OWNER,
    fields: { title: marker, name: marker, html_body: `<p>${marker}</p>`, body: marker },
    observed_at: now,
    source_priority: 0,
  });
  await recomputeSnapshot(id, OWNER);
  entityIds.push(id);
  return id;
}

async function createPage(marker: string): Promise<string> {
  const id = `ent_rp_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const now = new Date().toISOString();
  await db.from("entities").insert({
    id,
    entity_type: "rendered_page",
    canonical_name: `${marker}-${id}`,
    user_id: OWNER,
    created_at: now,
    updated_at: now,
  });
  await db.from("observations").insert({
    entity_id: id,
    entity_type: "rendered_page",
    user_id: OWNER,
    fields: { title: marker, html_body: `<p>${marker}</p>` },
    observed_at: now,
    source_priority: 0,
  });
  await recomputeSnapshot(id, OWNER);
  entityIds.push(id);
  return id;
}

async function link(sourceId: string, targetId: string): Promise<void> {
  const relationshipKey = `REFERS_TO:${sourceId}:${targetId}`;
  await db.from("relationship_snapshots").insert({
    relationship_key: relationshipKey,
    relationship_type: "REFERS_TO",
    source_entity_id: sourceId,
    target_entity_id: targetId,
    schema_version: "1",
    snapshot: JSON.stringify({}),
    user_id: OWNER,
  });
  relationshipKeys.push(relationshipKey);
}

async function get(path: string, token?: string): Promise<{ status: number; body: string }> {
  const sep = path.includes("?") ? "&" : "?";
  const response = await fetch(`${baseUrl}${path}${token ? `${sep}access_token=${token}` : ""}`, {
    headers: { "x-forwarded-for": "203.0.113.9" },
  });
  return { status: response.status, body: await response.text() };
}

beforeAll(() => {
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  delete process.env[POLICY_ENV];
  delete process.env[CONTACT_POLICY_ENV];
  delete process.env[ISSUE_POLICY_ENV];
  for (const key of relationshipKeys) {
    await db.from("relationship_snapshots").delete().eq("relationship_key", key);
  }
  for (const id of tokenEntityIds) {
    await db.from("observations").delete().eq("entity_id", id);
    await db.from("entities").delete().eq("id", id);
  }
  for (const id of entityIds) {
    await db.from("observations").delete().eq("entity_id", id);
    await db.from("entity_snapshots").delete().eq("entity_id", id);
    await db.from("entities").delete().eq("id", id);
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe.each(["closed", "submit_only", "submitter_scoped"] as const)(
  "signed identity with a guest token under policy %s",
  (policy) => {
    it("a token for one page gives no access to another page", async () => {
      process.env[POLICY_ENV] = policy;
      const a = await createPage(`SIG-A-${policy}`);
      const b = await createPage(`SIG-B-${policy}`);
      const token = await generateGuestAccessToken({ entityIds: [a], userId: OWNER });
      tokenEntityIds.push(`guest_token_${hashGuestAccessToken(token).slice(0, 16)}`);

      const own = await get(`/entities/${a}/html`, token);
      expect(own.status).toBe(200);
      for (const path of [`/entities/${b}/html`, `/entities/${b}`, `/entities/${b}/observations`]) {
        const res = await get(path, token);
        expect(res.status, `${policy} ${path}`).toBe(403);
        expect(res.body).not.toContain(`SIG-B-${policy}`);
      }
    });
  }
);

describe.each(["closed", "read_only", "submit_only", "submitter_scoped", "open"] as const)(
  "signed identity reading the relationship list under policy %s",
  (policy) => {
    for (const withToken of [true, false]) {
      it(`${withToken ? "with" : "without"} a guest token: the list is refused and links reveal nothing`, async () => {
        process.env[POLICY_ENV] = policy;
        process.env[CONTACT_POLICY_ENV] = "open";
        const a = await createEntity("rendered_page", `SIGL-A-${policy}`);
        const b = await createEntity("rendered_page", `SIGL-B-${policy}`);
        const c = await createEntity("contact", `SIGL-C-${policy}`);
        await link(a, b);
        await link(a, c);
        let token: string | undefined;
        if (withToken) {
          token = await generateGuestAccessToken({ entityIds: [a], userId: OWNER });
          tokenEntityIds.push(`guest_token_${hashGuestAccessToken(token).slice(0, 16)}`);
        }

        for (const path of [
          `/entities/${a}/relationships`,
          `/entities/${a}/relationships?expand_entities=true`,
        ]) {
          const res = await get(path, token);
          expect(res.status, `${policy} ${path}`).toBe(403);
          expect(res.body).not.toContain(`SIGL-B-${policy}`);
          expect(res.body).not.toContain(`SIGL-C-${policy}`);
          expect(res.body).not.toContain(b);
          expect(res.body).not.toContain(c);
        }
      });
    }
  }
);

/**
 * Merge fixtures: R (of type `from`) is merged into T (of type `to`). R's type
 * policy is the policy under test; T's policy is `targetPolicy`, or the policy
 * under test when T is a page. Some fixtures admit the caller to T, so a merge
 * redirect would serve T's content.
 */
const MERGE_FIXTURES: ReadonlyArray<{
  name: string;
  from: EntityType;
  to: EntityType;
  targetPolicy?: "closed" | "open";
}> = [
  {
    name: "a page into a closed contact",
    from: "rendered_page",
    to: "contact",
    targetPolicy: "closed",
  },
  {
    name: "a page into an open contact",
    from: "rendered_page",
    to: "contact",
    targetPolicy: "open",
  },
  { name: "an issue into a page", from: "issue", to: "rendered_page" },
  { name: "an issue into an open contact", from: "issue", to: "contact", targetPolicy: "open" },
];

describe.each(["closed", "read_only", "submit_only", "submitter_scoped", "open"] as const)(
  "signed identity and a merged entity under policy %s",
  (policy) => {
    const pageReadable = policy === "read_only" || policy === "open";

    /** A links to R; R is merged into T. */
    async function mergedFixture(
      fixture: (typeof MERGE_FIXTURES)[number],
      tag: string,
      token?: string
    ) {
      process.env[POLICY_ENV] = policy;
      process.env[TYPE_POLICY_ENV[fixture.from]] = policy;
      if (fixture.to !== "rendered_page") {
        process.env[TYPE_POLICY_ENV[fixture.to]] = fixture.targetPolicy ?? "closed";
      }
      const a = await createEntity("rendered_page", `${tag}-A-${policy}`);
      const r = await createEntity(fixture.from, `${tag}-R-${policy}`);
      const t = await createEntity(fixture.to, `${tag}-T-${policy}`);
      const before = await get(`/entities/${r}`, token);
      expect(before.status, "source read before the merge").toBe(pageReadable ? 200 : 403);
      await mergeEntities({ fromEntityId: r, toEntityId: t, userId: OWNER, mergedBy: "test" });
      await link(a, r);
      const targetReadable =
        fixture.to === "rendered_page" ? pageReadable : fixture.targetPolicy === "open";
      expect((await get(`/entities/${t}`, token)).status, "merge target read").toBe(
        targetReadable ? 200 : 403
      );
      return { a, r, t };
    }

    async function expectNoTargetContent(
      ids: { a: string; r: string; t: string },
      tag: string,
      token?: string
    ): Promise<void> {
      const marker = `${tag}-T-${policy}`;
      // The current view answers an absent merged entity; the lists are refused.
      for (const [path, status] of [
        [`/entities/${ids.r}`, pageReadable ? 404 : 403],
        [`/entities/${ids.r}/html`, pageReadable ? 404 : 403],
        [`/entities/${ids.r}/observations`, 403],
        [`/entities/${ids.r}/relationships`, 403],
        [`/entities/${ids.r}/relationships?expand_entities=true`, 403],
        [`/entities/${ids.a}/relationships?expand_entities=true`, 403],
      ] as const) {
        const res = await get(path, token);
        expect(res.body, path).not.toContain(marker);
        expect(res.body, path).not.toContain(`${tag}-R-${policy}`);
        expect(res.status, `${policy} ${path}`).toBe(status);
      }
    }

    describe.each(MERGE_FIXTURES)("$name", (fixture) => {
      const slug = `${fixture.from}-${fixture.to}-${fixture.targetPolicy ?? "same"}`;

      it("without a token: a merged entity is answered as absent on every route, never as its merge target", async () => {
        const tag = `MNT-${slug}`;
        const ids = await mergedFixture(fixture, tag);
        await expectNoTargetContent(ids, tag);
      });

      it("with a token that does not name it: a merged entity is answered as absent on every route, never as its merge target", async () => {
        const tag = `MTK-${slug}`;
        const seed = await createEntity("rendered_page", `${tag}-SEED-${policy}`);
        const token = await generateGuestAccessToken({ entityIds: [seed], userId: OWNER });
        tokenEntityIds.push(`guest_token_${hashGuestAccessToken(token).slice(0, 16)}`);
        const ids = await mergedFixture(fixture, tag, token);
        await expectNoTargetContent(ids, tag, token);
      });
    });
  }
);
