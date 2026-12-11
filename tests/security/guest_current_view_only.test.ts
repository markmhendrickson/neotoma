/**
 * A guest link serves the current view of its record only.
 *
 * GET /entities/:id and GET /entities/:id/html keep serving a guest token that
 * names the entity (where the type's mode allows). The per-entity observation
 * list and relationship list are for the owner and for an admitted agent, so a
 * guest principal (token as `access_token`, token as Bearer) is refused there
 * under every type-level access mode. Issue-thread guest routes (status,
 * add_message) are separate routes and keep their own rules.
 *
 * Drives the real request path over a live server. Fixtures are made-up data.
 */
import { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { app } from "../../src/actions.js";
import { db } from "../../src/db.js";
import {
  GUEST_TOKEN_INVALID_CODE,
  GUEST_TOKEN_SCOPE_CODE,
  generateGuestAccessToken,
  hashGuestAccessToken,
} from "../../src/services/guest_access_token.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import { recomputeSnapshot } from "../../src/services/snapshot_computation.js";

const POLICIES = ["closed", "read_only", "submit_only", "submitter_scoped", "open"] as const;

const OWNER = LOCAL_DEV_USER_ID;
const PAGE_POLICY_ENV = "NEOTOMA_ACCESS_POLICY_RENDERED_PAGE";
const ISSUE_POLICY_ENV = "NEOTOMA_ACCESS_POLICY_ISSUE";

let baseUrl: string;
let server: ReturnType<typeof app.listen>;
const entityIds: string[] = [];
const tokenEntityIds: string[] = [];
const relationshipKeys: string[] = [];

/** Entity with an earlier observation and a later one that replaces its fields. */
async function createRecord(
  entityType: "rendered_page" | "issue",
  earlierMarker: string,
  currentMarker: string
): Promise<string> {
  const id = `ent_cv_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const earlier = new Date(Date.now() - 60_000).toISOString();
  const now = new Date().toISOString();
  await db.from("entities").insert({
    id,
    entity_type: entityType,
    canonical_name: `${entityType}-${id}`,
    user_id: OWNER,
    created_at: earlier,
    updated_at: now,
  });
  const fieldsFor = (marker: string) =>
    entityType === "rendered_page"
      ? { title: marker, html_body: `<p>${marker}</p>` }
      : { title: marker, body: marker };
  await db.from("observations").insert({
    id: randomUUID(),
    entity_id: id,
    entity_type: entityType,
    user_id: OWNER,
    fields: fieldsFor(earlierMarker),
    observed_at: earlier,
    source_priority: 0,
  });
  await db.from("observations").insert({
    id: randomUUID(),
    entity_id: id,
    entity_type: entityType,
    user_id: OWNER,
    fields: fieldsFor(currentMarker),
    observed_at: now,
    source_priority: 100,
  });
  await recomputeSnapshot(id, OWNER);
  entityIds.push(id);
  return id;
}

async function linkRecords(sourceId: string, targetId: string, marker: string): Promise<void> {
  const key = `REFERS_TO:${sourceId}:${targetId}`;
  const now = new Date().toISOString();
  await db.from("relationship_snapshots").insert({
    relationship_key: key,
    relationship_type: "REFERS_TO",
    source_entity_id: sourceId,
    target_entity_id: targetId,
    schema_version: "1.0",
    snapshot: JSON.stringify({ note: marker }),
    computed_at: now,
    observation_count: 1,
    last_observation_at: now,
    provenance: {},
    user_id: OWNER,
  });
  relationshipKeys.push(key);
}

async function mint(entityId: string): Promise<string> {
  const token = await generateGuestAccessToken({ entityIds: [entityId], userId: OWNER });
  tokenEntityIds.push(`guest_token_${hashGuestAccessToken(token).slice(0, 16)}`);
  return token;
}

type Result = { status: number; body: string };

/** A non-loopback request: without a credential it is not the local owner. */
async function guestGet(path: string, token: string, via: "query" | "bearer"): Promise<Result> {
  const sep = path.includes("?") ? "&" : "?";
  const url =
    via === "query" ? `${baseUrl}${path}${sep}access_token=${token}` : `${baseUrl}${path}`;
  const headers: Record<string, string> = { "x-forwarded-for": "203.0.113.9" };
  if (via === "bearer") headers.authorization = `Bearer ${token}`;
  const response = await fetch(url, { headers });
  return { status: response.status, body: await response.text() };
}

/** A loopback request with no credential resolves to the local owner. */
async function ownerGet(path: string): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`);
  return { status: response.status, body: await response.text() };
}

async function post(path: string, payload: unknown): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.text() };
}

beforeAll(async () => {
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  delete process.env[PAGE_POLICY_ENV];
  delete process.env[ISSUE_POLICY_ENV];
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const key of relationshipKeys) {
    await db.from("relationship_snapshots").delete().eq("relationship_key", key);
  }
  for (const id of [...tokenEntityIds, ...entityIds]) {
    await db.from("observations").delete().eq("entity_id", id);
    await db.from("entity_snapshots").delete().eq("entity_id", id);
    await db.from("entities").delete().eq("id", id);
  }
});

describe.each(POLICIES)("current view only for a guest link, page policy %s", (policy) => {
  const setPolicy = () => {
    process.env[PAGE_POLICY_ENV] = policy;
  };

  it("the current view is served through the link", async () => {
    setPolicy();
    const page = await createRecord("rendered_page", `EARLIER-${policy}`, `CURRENT-${policy}`);
    for (const via of ["query", "bearer"] as const) {
      const detail = await guestGet(`/entities/${page}`, await mint(page), via);
      expect(detail.status, `${policy} ${via} detail ${detail.body}`).toBe(200);
      expect(detail.body).toContain(`CURRENT-${policy}`);
      const html = await guestGet(`/entities/${page}/html`, await mint(page), via);
      expect(html.status, `${policy} ${via} html`).toBe(200);
      expect(html.body).toContain(`CURRENT-${policy}`);
    }
  });

  it("the observation list is not served through the link", async () => {
    setPolicy();
    const page = await createRecord("rendered_page", `EARLIER-OBS-${policy}`, `CURRENT-${policy}`);
    for (const via of ["query", "bearer"] as const) {
      const res = await guestGet(`/entities/${page}/observations`, await mint(page), via);
      expect(res.status, `${policy} ${via} ${res.body}`).toBe(403);
      expect(JSON.parse(res.body).error_code).toBe(GUEST_TOKEN_SCOPE_CODE);
      expect(res.body).not.toContain("EARLIER-OBS");
      expect(res.body).not.toContain("CURRENT");
    }
  });

  it("the relationship list is not served through the link", async () => {
    setPolicy();
    const page = await createRecord("rendered_page", `EARLIER-${policy}`, `CURRENT-${policy}`);
    const other = await createRecord("rendered_page", "OTHER-EARLIER", `OTHER-CURRENT-${policy}`);
    await linkRecords(page, other, `EDGE-NOTE-${policy}`);
    for (const via of ["query", "bearer"] as const) {
      for (const path of [
        `/entities/${page}/relationships`,
        `/entities/${page}/relationships?expand_entities=true`,
      ]) {
        const res = await guestGet(path, await mint(page), via);
        expect(res.status, `${policy} ${via} ${path} ${res.body}`).toBe(403);
        expect(JSON.parse(res.body).error_code).toBe(GUEST_TOKEN_SCOPE_CODE);
        expect(res.body).not.toContain("EDGE-NOTE");
        expect(res.body).not.toContain(other);
        expect(res.body).not.toContain("OTHER-CURRENT");
      }
    }
  });

  it("an invalid link is still answered as an invalid link on those routes", async () => {
    setPolicy();
    const page = await createRecord("rendered_page", "E", `CURRENT-${policy}`);
    for (const route of ["observations", "relationships"]) {
      const res = await guestGet(`/entities/${page}/${route}`, randomUUID(), "query");
      expect(res.status, `${policy} ${route}`).toBe(401);
      expect(JSON.parse(res.body).error_code).toBe(GUEST_TOKEN_INVALID_CODE);
    }
  });

  it("the owner reads both lists", async () => {
    setPolicy();
    const page = await createRecord("rendered_page", `EARLIER-OWN-${policy}`, `CURRENT-${policy}`);
    const other = await createRecord("rendered_page", "OWN-OTHER", "OWN-OTHER-CURRENT");
    await linkRecords(page, other, `EDGE-OWN-${policy}`);
    const observations = await ownerGet(`/entities/${page}/observations`);
    expect(observations.status, observations.body).toBe(200);
    expect(observations.body).toContain(`EARLIER-OWN-${policy}`);
    expect(observations.body).toContain(`CURRENT-${policy}`);
    const relationships = await ownerGet(`/entities/${page}/relationships`);
    expect(relationships.status, relationships.body).toBe(200);
    expect(relationships.body).toContain(other);
  });
});

describe.each(POLICIES)("issue-thread routes keep their own rules, issue policy %s", (policy) => {
  const readsAllowed = policy === "read_only" || policy === "submitter_scoped" || policy === "open";

  it("status and the current view work through the submitter's link; the entity lists need the owner", async () => {
    process.env[ISSUE_POLICY_ENV] = policy;
    try {
      const marker = `ISSUE-CURRENT-${policy}`;
      const issue = await createRecord("issue", `ISSUE-EARLIER-${policy}`, marker);
      const token = await mint(issue);

      const status = await post("/issues/status", { entity_id: issue, guest_access_token: token });
      if (readsAllowed) {
        expect(status.status, status.body).toBe(200);
        expect(JSON.parse(status.body)).toMatchObject({ title: marker });
        const detail = await guestGet(`/entities/${issue}`, token, "query");
        expect(detail.status, detail.body).toBe(200);
        expect(detail.body).toContain(marker);
      } else {
        expect(status.status).toBe(403);
      }

      for (const route of ["observations", "relationships"]) {
        const res = await guestGet(`/entities/${issue}/${route}`, token, "query");
        expect(res.status, `${policy} ${route}`).toBe(403);
        expect(res.body).not.toContain("ISSUE-EARLIER");
      }
    } finally {
      delete process.env[ISSUE_POLICY_ENV];
    }
  });
});
