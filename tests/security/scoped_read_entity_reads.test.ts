/**
 * Read-only scoped sign-in, unit 5: entity, observation and search reads are
 * limited to the grant's allowed record types. Decisions use the resolved
 * record type (merged chains and contributing observations included), never a
 * caller-supplied type. Drives the real Express app over HTTP with synthetic
 * rows only.
 */

import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { app } from "../../src/actions.js";
import { getDb } from "../../src/repositories/db/connection.js";

const API_PORT = 18497;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const savedRetrieve = process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE;

let httpServer: ReturnType<typeof createServer>;
let owner: string;
let token: string;
let rowId: string;
let ids: Record<
  "allowed" | "excluded" | "mergedChain" | "mixed" | "mergedChild" | "absorbed",
  string
>;

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function insertGrant(overrides: Record<string, unknown> = {}): Promise<void> {
  const db = await getDb();
  const expiresAt = new Date(Date.now() + 5 * DAY_MS).toISOString();
  const row: Record<string, unknown> = {
    id: rowId,
    user_id: owner,
    connection_id: `conn-${rowId}`,
    refresh_token: `refresh_placeholder_${rowId}`,
    access_token: null,
    access_token_expires_at: expiresAt,
    created_at: new Date().toISOString(),
    revoked_at: null,
    access_mode: "read_only_types",
    allowed_entity_types: '["issue","task"]',
    grant_expires_at: expiresAt,
    token_digest: digest(token),
    grant_id: `grant_${rowId}`,
    ...overrides,
  };
  const keys = Object.keys(row);
  await db
    .prepare(
      `INSERT INTO mcp_oauth_connections (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`
    )
    .run(...keys.map((key) => row[key]));
}

async function insertEntity(
  id: string,
  type: string,
  name: string,
  userId: string,
  mergedTo: string | null = null,
  snapshot: Record<string, unknown> = { title: name }
): Promise<void> {
  const db = await getDb();
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO entities (id, entity_type, canonical_name, user_id, created_at, updated_at, merged_to_entity_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, type, name, userId, now, now, mergedTo);
  await db
    .prepare(
      `INSERT INTO entity_snapshots (entity_id, entity_type, schema_version, canonical_name, snapshot, computed_at, observation_count, user_id)
       VALUES (?, ?, '1.0', ?, ?, ?, 1, ?)`
    )
    .run(id, type, name, JSON.stringify(snapshot), now, userId);
}

async function insertObservation(entityId: string, type: string, userId: string, fields: object) {
  const db = await getDb();
  await db
    .prepare(
      `INSERT INTO observations (id, entity_id, entity_type, schema_version, observed_at, fields, user_id, source_id)
       VALUES (?, ?, ?, '1.0', ?, ?, ?, ?)`
    )
    .run(
      `obs_${randomUUID()}`,
      entityId,
      type,
      new Date().toISOString(),
      JSON.stringify(fields),
      userId,
      "src_synthetic"
    );
}

function auth(): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function get(path: string): Promise<Response> {
  return fetch(`${API_BASE}${path}`, { headers: auth() });
}

function post(path: string, body: unknown): Promise<Response> {
  return fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function expectRefused(response: Response, label: string): Promise<void> {
  expect(response.status, label).toBe(403);
  expect(((await response.json()) as { error_code?: string }).error_code, label).toBe(
    "AUTH_SCOPED_READ_NOT_PERMITTED"
  );
}

beforeAll(async () => {
  httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(API_PORT, "127.0.0.1", resolve));
});

afterAll(async () => {
  if (savedRetrieve === undefined) delete process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE;
  else process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE = savedRetrieve;
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(async () => {
  const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
  owner = `owner-${suffix}`;
  token = `synthetic-scoped-${suffix}-${randomUUID()}`;
  rowId = `r${suffix}`;
  ids = {
    allowed: `ent_allowed_${suffix}`,
    excluded: `ent_excluded_${suffix}`,
    mergedChain: `ent_chain_${suffix}`,
    mixed: `ent_mixed_${suffix}`,
    mergedChild: `ent_child_${suffix}`,
    absorbed: `ent_absorbed_${suffix}`,
  };
  // Allowed issue, with an allowed issue merged into it.
  await insertEntity(ids.allowed, "issue", `alpha issue ${suffix}`, owner);
  await insertObservation(ids.allowed, "issue", owner, { title: "alpha" });
  await insertEntity(ids.absorbed, "issue", `alpha dup ${suffix}`, owner, ids.allowed);
  await insertObservation(ids.absorbed, "issue", owner, { title: "alpha dup" });
  // Excluded type.
  await insertEntity(ids.excluded, "secret_note", `beta note ${suffix}`, owner);
  await insertObservation(ids.excluded, "secret_note", owner, { body: "synthetic secret" });
  // Allowed task whose merge chain absorbed an excluded-type entity.
  await insertEntity(ids.mergedChain, "task", `gamma task ${suffix}`, owner);
  await insertObservation(ids.mergedChain, "task", owner, { title: "gamma" });
  await insertEntity(
    ids.mergedChild,
    "secret_note",
    `gamma note ${suffix}`,
    owner,
    ids.mergedChain
  );
  await insertObservation(ids.mergedChild, "secret_note", owner, { body: "merged secret" });
  // Allowed issue carrying an observation recorded under an excluded type.
  await insertEntity(ids.mixed, "issue", `delta issue ${suffix}`, owner);
  await insertObservation(ids.mixed, "secret_note", owner, { body: "mixed secret" });
  await insertGrant();
});

describe("scoped read sign-in: entity reads limited to allowed types", () => {
  it.each(["off", "audit", "enforce"])(
    "lists only in-scope records, filtered before count and pagination (agent-retrieve=%s)",
    async (mode) => {
      process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE = mode;
      const response = await get("/entities?limit=1&offset=0");
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        entities: Array<{ entity_id: string; entity_type: string }>;
        total: number;
      };
      expect(body.total).toBe(1);
      expect(body.entities.map((e) => e.entity_id)).toEqual([ids.allowed]);
      expect(JSON.stringify(body)).not.toContain("secret");
      expect(JSON.stringify(body)).not.toContain("src_synthetic");
    }
  );

  it("allows a requested allowed type and refuses an excluded or mixed type request", async () => {
    const typed = await get("/entities?entity_type=issue");
    expect(typed.status).toBe(200);
    expect(((await typed.json()) as { total: number }).total).toBe(1);
    await expectRefused(await get("/entities?entity_type=secret_note"), "excluded");
    await expectRefused(
      await post("/entities/query", { entity_types: ["issue", "secret_note"] }),
      "mixed"
    );
    const query = await post("/entities/query", { entity_types: ["issue", "task"] });
    expect(query.status).toBe(200);
    expect(((await query.json()) as { total: number }).total).toBe(1);
  });

  it("refuses unclassified query parameters instead of ignoring them", async () => {
    await expectRefused(
      await post("/entities/query", { entity_type: "issue", include_snapshots: true }),
      "unclassified"
    );
  });

  it("searches canonical names inside the allowlist only", async () => {
    const hit = await post("/entities/query", { search: "alpha" });
    expect(((await hit.json()) as { total: number }).total).toBe(1);
    const miss = await post("/entities/query", { search: "beta" });
    expect(miss.status).toBe(200);
    expect(((await miss.json()) as { total: number }).total).toBe(0);
  });

  it("decides a named record from its resolved type and merge chain", async () => {
    const allowed = await get(`/entities/${ids.allowed}`);
    expect(allowed.status).toBe(200);
    expect(((await allowed.json()) as { entity_type: string }).entity_type).toBe("issue");
    const viaMerge = await get(`/entities/${ids.absorbed}`);
    expect(viaMerge.status).toBe(200);
    expect(((await viaMerge.json()) as { entity_id: string }).entity_id).toBe(ids.allowed);
    await expectRefused(await get(`/entities/${ids.excluded}`), "excluded");
    await expectRefused(await get(`/entities/${ids.mergedChain}`), "merged chain");
    await expectRefused(await get(`/entities/${ids.mixed}`), "mixed observations");
    expect((await get(`/entities/ent_missing_${rowId}`)).status).toBe(404);
  });

  it("treats another owner's entity as missing", async () => {
    const foreign = `ent_foreign_${rowId}`;
    await insertEntity(foreign, "issue", "foreign issue", `other-${rowId}`);
    expect((await get(`/entities/${foreign}`)).status).toBe(404);
    const list = (await (await get("/entities")).json()) as {
      entities: Array<{ entity_id: string }>;
    };
    expect(list.entities.map((e) => e.entity_id)).not.toContain(foreign);
  });

  it("returns a named entity's chain observations and refuses an excluded one", async () => {
    const response = await get(`/entities/${ids.allowed}/observations`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      observations: Array<{ entity_id: string; entity_type: string }>;
      total: number;
    };
    expect(body.total).toBe(2);
    expect(new Set(body.observations.map((o) => o.entity_id))).toEqual(
      new Set([ids.allowed, ids.absorbed])
    );
    expect(JSON.stringify(body)).not.toContain("src_synthetic");
    await expectRefused(await get(`/entities/${ids.excluded}/observations`), "excluded");
  });

  it("renders markdown only for an in-scope record and refuses rendered html", async () => {
    const markdown = await get(`/entities/${ids.allowed}/markdown`);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toContain("text/markdown");
    expect(await markdown.text()).toContain("alpha");
    await expectRefused(await get(`/entities/${ids.excluded}/markdown`), "excluded markdown");
    await expectRefused(await get(`/entities/${ids.mergedChain}/markdown`), "chain markdown");
    await expectRefused(await get(`/entities/${ids.allowed}/html`), "html");
  });

  it("serves get_entity_snapshot by resolved type and ignores no caller type", async () => {
    const allowed = await post("/get_entity_snapshot", { entity_id: ids.allowed });
    expect(allowed.status).toBe(200);
    expect(((await allowed.json()) as { snapshot: { title: string } }).snapshot.title).toContain(
      "alpha"
    );
    await expectRefused(
      await post("/get_entity_snapshot", { entity_id: ids.excluded }),
      "excluded"
    );
    await expectRefused(
      await post("/get_entity_snapshot", { entity_id: ids.excluded, entity_type: "issue" }),
      "caller-supplied type"
    );
  });

  it("refuses field provenance for a scoped sign-in", async () => {
    await expectRefused(
      await post("/get_field_provenance", { entity_id: ids.allowed, field: "title" }),
      "provenance"
    );
  });

  it("resolves identifiers inside the allowlist and refuses a named excluded record", async () => {
    const byName = await post("/retrieve_entity_by_identifier", {
      identifier: `alpha issue ${rowId.slice(1)}`,
    });
    expect(byName.status).toBe(200);
    expect(
      ((await byName.json()) as { entities: Array<{ entity_id: string }> }).entities.map(
        (e) => e.entity_id
      )
    ).toEqual([ids.allowed]);
    const excludedName = await post("/retrieve_entity_by_identifier", {
      identifier: `beta note ${rowId.slice(1)}`,
    });
    expect(((await excludedName.json()) as { total: number }).total).toBe(0);
    await expectRefused(
      await post("/retrieve_entity_by_identifier", { identifier: ids.excluded }),
      "excluded id"
    );
    await expectRefused(
      await post("/retrieve_entity_by_identifier", { identifier: "x", entity_type: "secret_note" }),
      "excluded type"
    );
  });

  it("lists observations by recorded type and refuses an excluded named entity", async () => {
    const untyped = await get("/observations");
    expect(untyped.status).toBe(200);
    const body = (await untyped.json()) as {
      observations: Array<{ entity_type: string; entity_id: string }>;
      total: number;
    };
    expect(body.total).toBe(2);
    expect(body.observations.every((o) => o.entity_type === "issue")).toBe(true);
    const named = await post("/list_observations", { entity_id: ids.allowed });
    expect(named.status).toBe(200);
    expect(((await named.json()) as { total: number }).total).toBe(2);
    await expectRefused(await post("/list_observations", { entity_id: ids.excluded }), "excluded");
    await expectRefused(
      await post("/observations/query", { entity_id: ids.mixed }),
      "mixed observations"
    );
  });

  it("still refuses writes and unclassified routes with the scoped credential", async () => {
    process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE = "off";
    await expectRefused(
      await post("/store", { entities: [{ entity_type: "issue", title: "synthetic" }] }),
      "store"
    );
    await expectRefused(await get("/sources"), "sources");
    await expectRefused(await get("/me"), "identity");
  });

  it("refuses a revoked grant on entity reads", async () => {
    const db = await getDb();
    await db
      .prepare("UPDATE mcp_oauth_connections SET revoked_at = ? WHERE id = ?")
      .run(new Date().toISOString(), rowId);
    expect((await get("/entities")).status).toBe(401);
  });
});
