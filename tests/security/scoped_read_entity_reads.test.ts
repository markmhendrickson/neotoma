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
import { handleScopedEntityRead } from "../../src/services/scoped_entity_reads.js";
import type { ScopedReadPrincipal } from "../../src/services/scoped_read_connection.js";

const API_PORT = 18497;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const savedRetrieve = process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE;
const savedReadsFlag = process.env.NEOTOMA_SCOPED_READS_ENABLED;
const savedIssueFlag = process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED;
const GENERIC_NOT_FOUND = {
  error_code: "RESOURCE_NOT_FOUND",
  message: "Not found or not available to this sign-in",
};

let httpServer: ReturnType<typeof createServer>;
let owner: string;
let token: string;
let rowId: string;
let ids: Record<
  | "allowed"
  | "excluded"
  | "mergedChain"
  | "mixed"
  | "mergedChild"
  | "absorbed"
  | "cleanTask"
  | "broken",
  string
>;

/** A synthetic id shaped like a stored entity id: `ent_` plus 24 hex. */
function entId(): string {
  return `ent_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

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

async function insertObservation(
  entityId: string,
  type: string,
  userId: string,
  fields: object
): Promise<void> {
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
  // Scoped reads are reachable only once their own setting is on.
  process.env.NEOTOMA_SCOPED_READS_ENABLED = "1";
  httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(API_PORT, "127.0.0.1", resolve));
});

afterAll(async () => {
  if (savedRetrieve === undefined) delete process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE;
  else process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE = savedRetrieve;
  if (savedReadsFlag === undefined) delete process.env.NEOTOMA_SCOPED_READS_ENABLED;
  else process.env.NEOTOMA_SCOPED_READS_ENABLED = savedReadsFlag;
  if (savedIssueFlag === undefined) delete process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED;
  else process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED = savedIssueFlag;
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(async () => {
  const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
  owner = `owner-${suffix}`;
  token = `synthetic-scoped-${suffix}-${randomUUID()}`;
  rowId = `r${suffix}`;
  process.env.NEOTOMA_SCOPED_READS_ENABLED = "1";
  delete process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED;
  ids = {
    allowed: entId(),
    excluded: entId(),
    mergedChain: entId(),
    mixed: entId(),
    mergedChild: entId(),
    absorbed: entId(),
    cleanTask: entId(),
    broken: entId(),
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
  // Allowed task whose stored values carry a source id, a reference to the
  // excluded record, an undeclared field and a free-form object.
  const taskValues = {
    title: `epsilon task ${suffix}`,
    status: "open",
    description: `blocked by ${ids.excluded}`,
    source_id: "src_synthetic_value",
    project_id: ids.excluded,
    undeclared_extra: "undeclared synthetic",
    free_form: { nested: ids.excluded },
  };
  await insertEntity(ids.cleanTask, "task", `epsilon task ${suffix}`, owner, null, taskValues);
  await insertObservation(ids.cleanTask, "task", owner, taskValues);
  // Undecidable chain: merged into an entity that does not exist.
  await insertEntity(ids.broken, "issue", `zeta issue ${suffix}`, owner, entId());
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
      expect(body.total).toBe(2);
      expect(body.entities).toHaveLength(1);
      const all = (await (await get("/entities")).json()) as {
        entities: Array<{ entity_id: string }>;
      };
      expect(all.entities.map((e) => e.entity_id).sort()).toEqual(
        [ids.allowed, ids.cleanTask].sort()
      );
      expect(JSON.stringify(all)).not.toContain("secret");
      expect(JSON.stringify(all)).not.toContain("src_synthetic");
    }
  );

  it("refuses scoped reads exactly as before until the separate read setting is on", async () => {
    // Issuing on does not admit reads: only NEOTOMA_SCOPED_READS_ENABLED=1 does.
    process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED = "1";
    for (const value of [undefined, "0", "true", "yes", ""]) {
      if (value === undefined) delete process.env.NEOTOMA_SCOPED_READS_ENABLED;
      else process.env.NEOTOMA_SCOPED_READS_ENABLED = value;
      const label = `reads=${String(value)}`;
      await expectRefused(await get("/entities"), `list, ${label}`);
      await expectRefused(await get(`/entities/${ids.allowed}`), `named, ${label}`);
      await expectRefused(await post("/entities/query", {}), `query, ${label}`);
      await expectRefused(await get(`/entities/${entId()}`), `missing, ${label}`);
    }
    // Reads on, issuing off: reads answer.
    delete process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED;
    process.env.NEOTOMA_SCOPED_READS_ENABLED = "1";
    expect((await get("/entities")).status).toBe(200);
    expect((await get(`/entities/${ids.allowed}`)).status).toBe(200);
  });

  it("answers an excluded, unregistered or mixed type filter with one generic not-found", async () => {
    const typed = await get("/entities?entity_type=issue");
    expect(typed.status).toBe(200);
    expect(((await typed.json()) as { total: number }).total).toBe(1);
    const replies = [
      await get("/entities?entity_type=secret_note"),
      await get("/entities?entity_type=never_registered_type"),
      await post("/entities/query", { entity_types: ["issue", "secret_note"] }),
      await post("/entities/query", { entity_type: "never_registered_type" }),
      await get("/observations?entity_type=secret_note"),
      await post("/observations/query", { entity_types: ["issue", "secret_note"] }),
    ];
    const texts = [];
    for (const reply of replies) {
      expect(reply.status).toBe(404);
      texts.push(await reply.text());
    }
    for (const text of texts) {
      expect(JSON.parse(text)).toEqual(GENERIC_NOT_FOUND);
      expect(text).toBe(texts[0]);
      expect(text).not.toContain("secret_note");
      expect(text).not.toContain("never_registered");
    }
    const query = await post("/entities/query", { entity_types: ["issue", "task"] });
    expect(query.status).toBe(200);
    expect(((await query.json()) as { total: number }).total).toBe(2);
  });

  it("refuses unclassified query parameters instead of ignoring them", async () => {
    await expectRefused(
      await post("/entities/query", { entity_type: "issue", include_snapshots: true }),
      "unclassified"
    );
  });

  it("refuses a non-object POST body as a validation error", async () => {
    for (const path of ["/entities/query", "/get_entity_snapshot", "/list_observations"]) {
      const reply = await post(path, [{ entity_id: ids.allowed }]);
      expect(reply.status, path).toBe(400);
      expect(((await reply.json()) as { error_code?: string }).error_code, path).toBe(
        "VALIDATION_ERROR"
      );
    }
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
  });

  it("answers missing, excluded, mixed-chain and undecidable named lookups identically on every call shape", async () => {
    const missing = entId();
    const cases: Record<string, string> = {
      missing,
      excluded: ids.excluded,
      mergedChain: ids.mergedChain,
      mixed: ids.mixed,
      undecidable: ids.broken,
    };
    const shapes: Array<[string, (id: string) => Promise<Response>]> = [
      ["entity", (id) => get(`/entities/${id}`)],
      ["observations", (id) => get(`/entities/${id}/observations`)],
      ["markdown", (id) => get(`/entities/${id}/markdown`)],
      ["html", (id) => get(`/entities/${id}/html`)],
      ["snapshot", (id) => post("/get_entity_snapshot", { entity_id: id })],
      ["provenance", (id) => post("/get_field_provenance", { entity_id: id, field: "title" })],
      ["identifier", (id) => post("/retrieve_entity_by_identifier", { identifier: id })],
      ["list_observations", (id) => post("/list_observations", { entity_id: id })],
      ["observations query", (id) => post("/observations/query", { entity_id: id })],
    ];
    for (const [shape, call] of shapes) {
      const texts: string[] = [];
      for (const [label, id] of Object.entries(cases)) {
        const reply = await call(id);
        expect(reply.status, `${shape}/${label}`).toBe(404);
        const text = await reply.text();
        expect(JSON.parse(text), `${shape}/${label}`).toEqual(GENERIC_NOT_FOUND);
        expect(text, `${shape}/${label}`).not.toContain(id);
        expect(text, `${shape}/${label}`).not.toContain("secret");
        texts.push(text);
      }
      expect(new Set(texts).size, shape).toBe(1);
    }
    // In scope: html and field provenance stay refused; the rest read.
    await expectRefused(await get(`/entities/${ids.allowed}/html`), "allowed html");
    await expectRefused(
      await post("/get_field_provenance", { entity_id: ids.allowed, field: "title" }),
      "allowed provenance"
    );
  });

  it("treats another owner's entity as missing", async () => {
    const foreign = entId();
    await insertEntity(foreign, "issue", "foreign issue", `other-${rowId}`);
    const reply = await get(`/entities/${foreign}`);
    expect(reply.status).toBe(404);
    expect(await reply.json()).toEqual(GENERIC_NOT_FOUND);
    const list = (await (await get("/entities")).json()) as {
      entities: Array<{ entity_id: string }>;
    };
    expect(list.entities.map((e) => e.entity_id)).not.toContain(foreign);
  });

  it("returns a named entity's chain observations for the graph owner only", async () => {
    // Another owner's observation row carrying an allowed chain member's id.
    await insertObservation(ids.absorbed, "issue", `other-${rowId}`, { title: "foreign obs" });
    const response = await get(`/entities/${ids.allowed}/observations`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      observations: Array<{ entity_id: string; entity_type: string }>;
      total: number;
    };
    expect(body.total).toBe(2);
    expect(body.observations).toHaveLength(2);
    expect(new Set(body.observations.map((o) => o.entity_id))).toEqual(
      new Set([ids.allowed, ids.absorbed])
    );
    expect(JSON.stringify(body)).not.toContain("foreign obs");
    expect(JSON.stringify(body)).not.toContain("src_synthetic");
    const named = await post("/list_observations", { entity_id: ids.allowed });
    expect(((await named.json()) as { total: number }).total).toBe(2);
    const untyped = await get("/observations");
    expect(JSON.stringify(await untyped.json())).not.toContain("foreign obs");
  });

  it("filters each observation by its own recorded type before count and pagination", async () => {
    // An allowed task merged into the allowed issue: its observation belongs
    // to the issue's chain but is recorded as a task.
    const mergedTask = entId();
    await insertEntity(mergedTask, "task", `merged task ${rowId}`, owner, ids.allowed);
    await insertObservation(mergedTask, "task", owner, { title: "merged task obs" });
    const query = await post("/observations/query", { entity_type: "issue" });
    expect(query.status).toBe(200);
    const queried = (await query.json()) as {
      observations: Array<{ entity_type: string }>;
      total: number;
    };
    expect(queried.observations.map((o) => o.entity_type)).toEqual(["issue", "issue"]);
    expect(queried.total).toBe(2);
    const named = await post("/list_observations", {
      entity_id: ids.allowed,
      entity_type: "issue",
    });
    expect(named.status).toBe(200);
    const namedBody = (await named.json()) as {
      observations: Array<{ entity_type: string }>;
      total: number;
    };
    expect(namedBody.total).toBe(2);
    expect(namedBody.observations.every((o) => o.entity_type === "issue")).toBe(true);
    // Without a type filter the whole allowed chain is returned.
    const whole = await post("/observations/query", { entity_id: ids.allowed });
    expect(((await whole.json()) as { total: number }).total).toBe(3);
    // A task filter on the issue root returns the merged task observation by
    // its own type, on both call shapes.
    for (const path of ["/observations/query", "/list_observations"]) {
      const taskOnly = await post(path, { entity_id: ids.allowed, entity_type: "task" });
      expect(taskOnly.status, path).toBe(200);
      const taskBody = (await taskOnly.json()) as {
        observations: Array<{ entity_type: string; entity_id: string }>;
        total: number;
      };
      expect(taskBody.total, path).toBe(1);
      expect(
        taskBody.observations.map((o) => o.entity_type),
        path
      ).toEqual(["task"]);
      expect(taskBody.observations[0].entity_id, path).toBe(mergedTask);
    }
    // An untyped-root task query also counts the merged task observation.
    const allTasks = (await (
      await post("/observations/query", { entity_type: "task" })
    ).json()) as { observations: Array<{ entity_id: string }>; total: number };
    expect(allTasks.observations.map((o) => o.entity_id)).toContain(mergedTask);
    expect(allTasks.total).toBe(2);
  });

  it("projects values: no source id, excluded reference, undeclared or object field in any body", async () => {
    const bodies: Array<[string, string]> = [];
    const read = async (label: string, reply: Promise<Response>) => {
      const response = await reply;
      expect(response.status, label).toBe(200);
      bodies.push([label, await response.text()]);
    };
    await read("entity", get(`/entities/${ids.cleanTask}`));
    await read("list", get("/entities"));
    await read("query", post("/entities/query", { entity_type: "task" }));
    await read("snapshot", post("/get_entity_snapshot", { entity_id: ids.cleanTask }));
    await read("markdown", get(`/entities/${ids.cleanTask}/markdown`));
    await read("chain observations", get(`/entities/${ids.cleanTask}/observations`));
    await read("observations", get("/observations"));
    await read("observations query", post("/observations/query", { entity_type: "task" }));
    await read("identifier", post("/retrieve_entity_by_identifier", { identifier: ids.cleanTask }));
    for (const [label, text] of bodies) {
      expect(text, label).not.toContain("src_synthetic");
      expect(text, label).not.toContain(ids.excluded);
      expect(text, label).not.toContain("undeclared");
      expect(text, label).not.toContain("source_id");
      expect(text, label).not.toContain("project_id");
      expect(text, label).not.toContain("nested");
    }
    // This grant carries no safe-field set, so no stored field value is
    // exposed: identity metadata only.
    const entity = JSON.parse(bodies[0][1]) as Record<string, unknown>;
    expect(entity.snapshot).toEqual({});
    expect(entity.entity_id).toBe(ids.cleanTask);
    expect(entity.entity_type).toBe("task");
    for (const [label, text] of bodies) {
      expect(text, label).not.toContain("blocked by");
      expect(text, label).not.toContain('"status":"open"');
    }
    expect(bodies[4][1]).toContain(ids.cleanTask);
  });

  it("fails an observation read with corrupted fields closed, without echoing them", async () => {
    const db = await getDb();
    const corrupt = '{"title": "corrupt-synthetic-marker", broken';
    await db
      .prepare("UPDATE observations SET fields = ? WHERE entity_id = ? AND user_id = ?")
      .run(corrupt, ids.allowed, owner);
    for (const reply of [
      await get(`/entities/${ids.allowed}/observations`),
      await post("/list_observations", { entity_id: ids.allowed }),
      await post("/observations/query", { entity_type: "issue" }),
      await get("/observations"),
    ]) {
      expect(reply.status).toBe(403);
      const text = await reply.text();
      expect(JSON.parse(text).error_code).toBe("AUTH_SCOPED_READ_NOT_PERMITTED");
      expect(text).not.toContain("corrupt-synthetic-marker");
      expect(text).not.toContain("broken");
    }
  });

  it("fails a read whose stored snapshot is unreadable instead of returning it empty", async () => {
    const db = await getDb();
    await db
      .prepare("UPDATE entity_snapshots SET snapshot = ? WHERE entity_id = ?")
      .run("not json", ids.allowed);
    const reply = await get(`/entities/${ids.allowed}`);
    expect(reply.status).not.toBe(200);
    expect(await reply.text()).not.toContain('"snapshot"');
    expect((await post("/get_entity_snapshot", { entity_id: ids.allowed })).status).not.toBe(200);
  });

  it("resolves identifiers inside the allowlist only", async () => {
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
    // Field-value lookups are not supported for a scoped sign-in: an email
    // answers no match, and the reply says what was searched.
    const email = await post("/retrieve_entity_by_identifier", {
      identifier: "someone@example.test",
    });
    expect(email.status).toBe(200);
    expect(await email.json()).toEqual({
      entities: [],
      total: 0,
      match_mode: "none",
      scoped_match_fields: ["entity_id", "canonical_name"],
    });
    await expectRefused(
      await post("/retrieve_entity_by_identifier", { identifier: "x", by: "email" }),
      "by field"
    );
    const typed = await post("/retrieve_entity_by_identifier", {
      identifier: "x",
      entity_type: "secret_note",
    });
    expect(typed.status).toBe(404);
    expect(await typed.json()).toEqual(GENERIC_NOT_FOUND);
  });

  it("lists observations by recorded type", async () => {
    const untyped = await get("/observations");
    expect(untyped.status).toBe(200);
    const body = (await untyped.json()) as {
      observations: Array<{ entity_type: string; entity_id: string }>;
      total: number;
    };
    expect(body.total).toBe(3);
    expect(body.observations.every((o) => ["issue", "task"].includes(o.entity_type))).toBe(true);
    expect(JSON.stringify(body)).not.toContain("secret");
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

describe("scoped read sign-in: issuance-time safe-field sets and identifier replacement", () => {
  function principal(scopedSafeFields?: Record<string, string[]>): ScopedReadPrincipal {
    return {
      mode: "read_only_types",
      allowedEntityTypes: ["issue", "task"],
      expiresAt: new Date(Date.now() + DAY_MS).toISOString(),
      graphOwner: owner,
      grantId: `grant_${rowId}`,
      revoked: false,
      ...(scopedSafeFields ? { scopedSafeFields } : {}),
    };
  }

  async function readAll(
    p: ScopedReadPrincipal,
    entityId: string
  ): Promise<Array<[string, string]>> {
    const calls: Array<[string, string, string, unknown]> = [
      ["entity", "GET", `/entities/${entityId}`, undefined],
      ["list", "GET", "/entities", undefined],
      ["query", "POST", "/entities/query", { entity_type: "task" }],
      ["snapshot", "POST", "/get_entity_snapshot", { entity_id: entityId }],
      ["identifier", "POST", "/retrieve_entity_by_identifier", { identifier: entityId }],
      ["markdown", "GET", `/entities/${entityId}/markdown`, undefined],
      ["html", "GET", `/entities/${entityId}/html`, undefined],
      ["chain observations", "GET", `/entities/${entityId}/observations`, undefined],
      ["list_observations", "POST", "/list_observations", { entity_id: entityId }],
      ["observations query", "POST", "/observations/query", { entity_type: "task" }],
      ["observations", "GET", "/observations", undefined],
    ];
    const out: Array<[string, string]> = [];
    for (const [label, method, path, body] of calls) {
      const reply = await handleScopedEntityRead(p, { method, path, query: {}, body });
      out.push([label, typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body)]);
      if (label !== "html") expect(reply.status, label).toBe(200);
    }
    return out;
  }

  it("exposes only fields named in the grant's set; a declared field outside it never appears", async () => {
    const id = entId();
    const values = {
      title: "kappa synthetic title",
      status: "status-outside-safe-set",
      description: "kappa synthetic description",
    };
    await insertEntity(id, "task", `kappa task ${rowId}`, owner, null, values);
    await insertObservation(id, "task", owner, values);

    const narrowed = await readAll(principal({ task: ["title", "description"] }), id);
    for (const [label, text] of narrowed) {
      expect(text, label).not.toContain("status-outside-safe-set");
    }
    const entity = JSON.parse(narrowed[0][1]) as { snapshot: Record<string, unknown> };
    expect(entity.snapshot).toEqual({
      description: "kappa synthetic description",
      title: "kappa synthetic title",
    });
    expect(narrowed.find(([l]) => l === "markdown")![1]).toContain("kappa synthetic title");
    expect(narrowed.find(([l]) => l === "list_observations")![1]).toContain(
      "kappa synthetic description"
    );

    // A set for another type only, and no set at all, expose no task fields.
    for (const p of [principal({ issue: ["title", "status"] }), principal()]) {
      for (const [label, text] of await readAll(p, id)) {
        expect(text, label).not.toContain("kappa synthetic");
        expect(text, label).not.toContain("status-outside-safe-set");
      }
    }
  });

  it("refuses a malformed safe-field set instead of widening it", async () => {
    const bad = {
      ...principal(),
      scopedSafeFields: { task: "title" } as unknown as Record<string, string[]>,
    };
    const reply = await handleScopedEntityRead(bad, {
      method: "GET",
      path: `/entities/${ids.cleanTask}`,
      query: {},
      body: undefined,
    });
    expect(reply.status).toBe(403);
    expect(JSON.stringify(reply.body)).not.toContain("epsilon");
  });

  it("replaces scoped connection ids and grant ids in every form on every response path", async () => {
    const hex = randomUUID().replace(/-/g, "");
    const forms = [
      `scoped_${hex}`,
      `SCOPED_${hex.toUpperCase()}`,
      `scoped_refresh_${hex}${hex}`,
      `grant_${hex}`,
      `Grant_${hex.toUpperCase()}`,
      `grant_${rowId}`,
      randomUUID(),
    ];
    const id = entId();
    const text = forms.map((form) => `see x_${form}.`).join(" ");
    await insertEntity(id, "task", `lambda ${forms[0]} ${forms[3]} ${rowId}`, owner, null, {
      title: text,
    });
    await insertObservation(id, "task", owner, { title: text });
    const bodies = await readAll(principal({ task: ["title"] }), id);
    for (const [label, body] of bodies) {
      for (const form of forms) {
        expect(body, `${label}: ${form}`).not.toContain(form);
        expect(body.toLowerCase(), `${label}: ${form}`).not.toContain(hex);
      }
    }
    const entity = JSON.parse(bodies[0][1]) as {
      canonical_name: string;
      snapshot: { title: string };
    };
    expect(entity.canonical_name).toContain("[id withheld]");
    expect(entity.snapshot.title).toContain("see x_[id withheld].");
    expect(bodies.find(([l]) => l === "chain observations")![1]).toContain("[id withheld]");
  });
});
