/**
 * The observation list and the relationship list of one entity are for the
 * owner and for an admitted agent. A guest link (a token as `access_token` or
 * Bearer) serves the current view only, so under every type-level access mode
 * a guest is refused on those two routes, whether the entity is live, deleted
 * or merged, and whether or not the token names it. The owner's lists, with
 * related-entity expansion, are unchanged.
 *
 * Drives the real request path over a live server.
 */
import { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { app } from "../../src/actions.js";
import { db } from "../../src/db.js";
import { softDeleteEntity } from "../../src/services/deletion.js";
import { mergeEntities } from "../../src/services/entity_merge.js";
import {
  GUEST_TOKEN_SCOPE_CODE,
  generateGuestAccessToken,
  hashGuestAccessToken,
} from "../../src/services/guest_access_token.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { recomputeSnapshot } from "../../src/services/snapshot_computation.js";

const POLICIES = ["closed", "read_only", "submit_only", "submitter_scoped", "open"] as const;

const OWNER = LOCAL_DEV_USER_ID;
const PAGE_POLICY_ENV = "NEOTOMA_ACCESS_POLICY_RENDERED_PAGE";
const CONTACT_POLICY_ENV = "NEOTOMA_ACCESS_POLICY_CONTACT";

let baseUrl: string;
let server: ReturnType<typeof app.listen>;
const entityIds: string[] = [];
const tokenEntityIds: string[] = [];
const relationshipKeys: string[] = [];

type EntityType = "rendered_page" | "contact" | "issue";

const ID_PREFIX: Record<EntityType, string> = {
  rendered_page: "ent_rp",
  contact: "ent_ct",
  issue: "ent_is",
};

const ENTITY_FIELDS: Record<EntityType, (marker: string) => Record<string, unknown>> = {
  rendered_page: (marker) => ({ title: `${marker}-TITLE`, html_body: `<p>${marker}-BODY</p>` }),
  contact: (marker) => ({ name: `${marker}-TITLE`, notes: `${marker}-BODY` }),
  issue: (marker) => ({ title: `${marker}-TITLE`, body: `${marker}-BODY` }),
};

const POLICY_ENV: Record<EntityType, string> = {
  rendered_page: "NEOTOMA_ACCESS_POLICY_RENDERED_PAGE",
  contact: "NEOTOMA_ACCESS_POLICY_CONTACT",
  issue: "NEOTOMA_ACCESS_POLICY_ISSUE",
};

async function createEntity(entityType: EntityType, marker: string): Promise<string> {
  const prefix = ID_PREFIX[entityType];
  const id = `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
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
    fields: ENTITY_FIELDS[entityType](marker),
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

async function mint(ids: string[]): Promise<string> {
  const token = await generateGuestAccessToken({ entityIds: ids, userId: OWNER });
  tokenEntityIds.push(`guest_token_${hashGuestAccessToken(token).slice(0, 16)}`);
  return token;
}

/** A remote request (not the local owner), optionally carrying a guest token. */
async function guestGet(path: string, token: string): Promise<{ status: number; body: string }> {
  const sep = path.includes("?") ? "&" : "?";
  const response = await fetch(`${baseUrl}${path}${sep}access_token=${token}`, {
    headers: { "x-forwarded-for": "203.0.113.9" },
  });
  return { status: response.status, body: await response.text() };
}

/** A loopback request with no credentials resolves to the local owner. */
async function ownerGet(path: string): Promise<{ status: number; body: string }> {
  const response = await fetch(`${baseUrl}${path}`);
  return { status: response.status, body: await response.text() };
}

type RelationshipsBody = {
  outgoing: Array<Record<string, unknown>>;
  incoming: Array<Record<string, unknown>>;
  relationships: Array<Record<string, unknown>>;
  related_entities?: Record<string, Record<string, unknown>>;
};

beforeAll(() => {
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const env of Object.values(POLICY_ENV)) delete process.env[env];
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

const LIST_ROUTES = (id: string): string[] => [
  `/entities/${id}/observations`,
  `/entities/${id}/relationships`,
  `/entities/${id}/relationships?expand_entities=true`,
];

describe.each(POLICIES)("entity lists for a guest and for the owner under policy %s", (policy) => {
  /** A covered page A, linked to a contact (outgoing) and to page B (incoming). */
  async function fixture(tag: string) {
    const a = await createEntity("rendered_page", `A-${tag}-${policy}`);
    const b = await createEntity("rendered_page", `B-${tag}-${policy}`);
    const c = await createEntity("contact", `C-${tag}-${policy}`);
    await link(a, c);
    await link(b, a);
    return { a, b, c };
  }

  it("a guest holding a token that covers the linked entities too is still refused the lists", async () => {
    process.env[PAGE_POLICY_ENV] = policy;
    process.env[CONTACT_POLICY_ENV] = "open";
    const ids = await fixture("covered");
    const token = await mint([ids.a, ids.b, ids.c]);
    for (const path of LIST_ROUTES(ids.a)) {
      const res = await guestGet(path, token);
      expect(res.status, `${policy} ${path}`).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({ error_code: GUEST_TOKEN_SCOPE_CODE });
      expect(res.body).not.toContain(`B-covered-${policy}`);
      expect(res.body).not.toContain(`C-covered-${policy}`);
      expect(res.body).not.toContain(ids.b);
      expect(res.body).not.toContain(ids.c);
    }
  });

  it("the owner still gets full expansion", async () => {
    process.env[PAGE_POLICY_ENV] = policy;
    process.env[CONTACT_POLICY_ENV] = policy;
    const ids = await fixture("owner");
    const res = await ownerGet(`/entities/${ids.a}/relationships?expand_entities=true`);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as RelationshipsBody;
    expect(body.related_entities?.[ids.b]).toMatchObject({
      entity_type: "rendered_page",
      canonical_name: expect.stringContaining(`B-owner-${policy}`),
    });
    expect(body.related_entities?.[ids.c]).toMatchObject({
      entity_type: "contact",
      canonical_name: expect.stringContaining(`C-owner-${policy}`),
    });
    expect(res.body).toContain(`B-owner-${policy}-BODY`);
    expect(body.outgoing[0]).toMatchObject({
      target_entity_name: expect.stringContaining(`C-owner-${policy}`),
    });
    expect(body.incoming[0]).toMatchObject({
      source_entity_name: expect.stringContaining(`B-owner-${policy}`),
    });
  });

  it("a deleted entity the token covers answers 404 on the current-view routes and 403 on the lists", async () => {
    process.env[PAGE_POLICY_ENV] = policy;
    process.env[CONTACT_POLICY_ENV] = policy;
    const a = await createEntity("rendered_page", `DEL-A-${policy}`);
    const token = await mint([a]);
    const deleted = await softDeleteEntity(a, "rendered_page", OWNER);
    expect(deleted.success, JSON.stringify(deleted)).toBe(true);
    for (const path of [`/entities/${a}`, `/entities/${a}/html`]) {
      const res = await guestGet(path, token);
      expect(res.status, `${policy} ${path}`).toBe(404);
      expect(res.body).not.toContain(`DEL-A-${policy}`);
      expect(JSON.parse(res.body)).toMatchObject({ error_code: "RESOURCE_NOT_FOUND" });
    }
    for (const path of LIST_ROUTES(a)) {
      const res = await guestGet(path, token);
      expect(res.status, `${policy} ${path}`).toBe(403);
      expect(res.body).not.toContain(`DEL-A-${policy}`);
      expect(JSON.parse(res.body)).toMatchObject({ error_code: GUEST_TOKEN_SCOPE_CODE });
    }
  });

  it("a deleted entity the token does not cover gets the same 403 as a live one", async () => {
    process.env[PAGE_POLICY_ENV] = policy;
    process.env[CONTACT_POLICY_ENV] = policy;
    const a = await createEntity("rendered_page", `KEEP-A-${policy}`);
    const b = await createEntity("rendered_page", `DEL-B-${policy}`);
    const token = await mint([a]);
    const deleted = await softDeleteEntity(b, "rendered_page", OWNER);
    expect(deleted.success, JSON.stringify(deleted)).toBe(true);
    for (const path of LIST_ROUTES(b)) {
      const res = await guestGet(path, token);
      expect(res.status, `${policy} ${path}`).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({ error_code: GUEST_TOKEN_SCOPE_CODE });
    }
  });
});

describe("the owner's expansion is not bounded", () => {
  it("expands every related entity", async () => {
    process.env[PAGE_POLICY_ENV] = "open";
    const related = 60;
    const a = await createEntity("rendered_page", "OCAP-A");
    for (let i = 0; i < related; i++) {
      await link(a, await createEntity("rendered_page", `OCAP-R${i}`));
    }
    const res = await ownerGet(`/entities/${a}/relationships?expand_entities=true`);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as RelationshipsBody;
    const entries = Object.values(body.related_entities ?? {});
    expect(entries).toHaveLength(related);
    expect(entries.every((entry) => entry.entity_type === "rendered_page")).toBe(true);
  });
});

/** Every route a guest link could be pointed at for one entity. */
function entityRoutes(id: string): string[] {
  return [`/entities/${id}`, `/entities/${id}/html`, ...LIST_ROUTES(id)];
}

const MERGE_FIXTURES: ReadonlyArray<{ name: string; from: EntityType; to: EntityType }> = [
  { name: "a page merged into a page", from: "rendered_page", to: "rendered_page" },
  { name: "an issue merged into a page", from: "issue", to: "rendered_page" },
  { name: "a page merged into a contact", from: "rendered_page", to: "contact" },
  { name: "an issue merged into a contact", from: "issue", to: "contact" },
];

describe.each(POLICIES)("a merged entity on every guest route under policy %s", (policy) => {
  /**
   * A page A links to M; M is merged into T. A token-only caller holds a token
   * naming A and M, and also T when `targetAdmitted`, so the merge target is
   * itself readable to the caller: following the merge would serve content.
   */
  async function mergedFixture(
    fixture: { from: EntityType; to: EntityType },
    tag: string,
    targetAdmitted: boolean
  ) {
    process.env[POLICY_ENV.rendered_page] = policy;
    process.env[POLICY_ENV[fixture.from]] = policy;
    if (fixture.to !== "rendered_page") {
      process.env[POLICY_ENV[fixture.to]] = targetAdmitted ? "open" : "closed";
    }
    const a = await createEntity("rendered_page", `${tag}-A-${policy}`);
    const m = await createEntity(fixture.from, `${tag}-M-${policy}`);
    const t = await createEntity(fixture.to, `${tag}-T-${policy}`);
    const token = await mint(targetAdmitted ? [a, m, t] : [a, m]);
    expect((await guestGet(`/entities/${m}`, token)).status, "readable before the merge").toBe(200);
    await mergeEntities({ fromEntityId: m, toEntityId: t, userId: OWNER, mergedBy: "test" });
    await link(a, m);
    expect((await guestGet(`/entities/${t}`, token)).status, "merge target read").toBe(
      targetAdmitted ? 200 : 403
    );
    return { a, m, t, token };
  }

  describe.each(MERGE_FIXTURES)("$name", (fixture) => {
    it.each([false, true])(
      "a merged entity the token names answers 404 on the current-view routes and 403 on the lists (merge target admitted: %s)",
      async (targetAdmitted) => {
        const tag = `MRG${targetAdmitted ? "Y" : "N"}-${fixture.from}-${fixture.to}`;
        const { a, m, token } = await mergedFixture(fixture, tag, targetAdmitted);
        for (const path of entityRoutes(m)) {
          const res = await guestGet(path, token);
          const isList = LIST_ROUTES(m).includes(path);
          expect(res.status, `${policy} ${path}`).toBe(isList ? 403 : 404);
          expect(JSON.parse(res.body)).toMatchObject({
            error_code: isList ? GUEST_TOKEN_SCOPE_CODE : "RESOURCE_NOT_FOUND",
          });
          expect(res.body).not.toContain(`${tag}-M-${policy}`);
          expect(res.body).not.toContain(`${tag}-T-${policy}`);
        }

        const rel = await guestGet(`/entities/${a}/relationships?expand_entities=true`, token);
        expect(rel.status).toBe(403);
        expect(rel.body).not.toContain(`${tag}-M-${policy}`);
        expect(rel.body).not.toContain(`${tag}-T-${policy}`);
      }
    );

    it("a merged entity the token does not name gets the same 403 as a live one on every route", async () => {
      const tag = `MRGU-${fixture.from}-${fixture.to}`;
      const { m } = await mergedFixture(fixture, tag, false);
      const seed = await createEntity("rendered_page", `${tag}-SEED-${policy}`);
      const other = await mint([seed]);
      for (const path of entityRoutes(m)) {
        const res = await guestGet(path, other);
        expect(res.status, `${policy} ${path}`).toBe(403);
        expect(JSON.parse(res.body)).toMatchObject({ error_code: GUEST_TOKEN_SCOPE_CODE });
        expect(res.body).not.toContain(`${tag}-M-${policy}`);
        expect(res.body).not.toContain(`${tag}-T-${policy}`);
      }
    });
  });
});
