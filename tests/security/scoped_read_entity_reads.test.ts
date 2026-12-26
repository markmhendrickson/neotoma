/**
 * Read-only scoped sign-in, unit 5: entity, observation and search reads are
 * limited to the grant's allowed record types. Decisions use the resolved
 * record type (merged chains and contributing observations included), never a
 * caller-supplied type. Drives the real Express app over HTTP with synthetic
 * rows only.
 */

import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { app } from "../../src/actions.js";
import { getDb } from "../../src/repositories/db/connection.js";
import { handleScopedEntityRead } from "../../src/services/scoped_entity_reads.js";
import type { ScopedReadPrincipal } from "../../src/services/scoped_read_connection.js";
import { markScopedSafe } from "../helpers/scoped_safe_schema.js";

const API_PORT = 18497;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const savedRetrieve = process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE;
const savedReadsFlag = process.env.NEOTOMA_SCOPED_READS_ENABLED;
const savedIssueFlag = process.env.NEOTOMA_SCOPED_GRANT_ISSUE_ENABLED;
const GENERIC_NOT_FOUND = {
  error: {
    error_code: "RESOURCE_NOT_FOUND",
    message: "Not found or not available to this sign-in",
  },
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

/** Error code from either the wrapped envelope or the request gate's flat one. */
function codeOf(body: {
  error?: { error_code?: string };
  error_code?: string;
}): string | undefined {
  return body.error?.error_code ?? body.error_code;
}

async function expectRefused(response: Response, label: string): Promise<void> {
  expect(response.status, label).toBe(403);
  expect(codeOf(await response.json()), label).toBe("AUTH_SCOPED_READ_NOT_PERMITTED");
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
  const allowedKey = (): string => `REFERS_TO:${ids.allowed}:${ids.cleanTask}`;

  async function seedEdgesAndEvents(): Promise<void> {
    const db = await getDb();
    const now = new Date().toISOString();
    for (const [id, who] of [
      [`${rowId}-src`, owner],
      [`${rowId}-foreign-src`, `other-${rowId}`],
    ] as const) {
      await db
        .prepare(`INSERT INTO sources (id, user_id, created_at) VALUES (?, ?, ?)`)
        .run(id, who, now);
    }
    const edgeRows = [
      ["allowed", ids.allowed, ids.cleanTask, true],
      ["excluded", ids.allowed, ids.excluded, true],
      ["mixed", ids.allowed, ids.mixed, true],
      // No contributing observation at all: cannot be decided, so omitted.
      ["undecidable", ids.cleanTask, ids.allowed, false],
    ] as const;
    for (const [label, source, target, withObservation] of edgeRows) {
      const key = label === "allowed" ? `REFERS_TO:${source}:${target}` : `${rowId}-${label}`;
      await db
        .prepare(
          `INSERT INTO relationship_snapshots
        (relationship_key, relationship_type, source_entity_id, target_entity_id,
          schema_version, snapshot, user_id, is_live)
        VALUES (?, 'REFERS_TO', ?, ?, '1', '{}', ?, 1)`
        )
        .run(key, source, target, owner);
      if (withObservation) {
        await db
          .prepare(
            `INSERT INTO relationship_observations
          (id, relationship_key, relationship_type, source_entity_id, target_entity_id,
            source_id, observed_at, created_at, user_id)
          VALUES (?, ?, 'REFERS_TO', ?, ?, 'private-source', ?, ?, ?)`
          )
          .run(`robs-${key}`, key, source, target, now, now, owner);
      }
    }
    for (const [label, entity, source] of [
      ["allowed", ids.allowed, `${rowId}-src`],
      ["excluded", ids.excluded, `${rowId}-src`],
      ["mixed", ids.mixed, `${rowId}-src`],
      ["foreign", ids.allowed, `${rowId}-foreign-src`],
      ["nosource", ids.allowed, "src-that-does-not-exist"],
    ] as const) {
      await db
        .prepare(
          `INSERT INTO timeline_events
        (id, event_type, event_timestamp, entity_id, user_id, source_id)
        VALUES (?, 'synthetic', '2031-01-01T00:00:00Z', ?, ?, ?)`
        )
        .run(`${rowId}-event-${label}`, entity, owner, source);
    }
  }

  async function sameAsMissing(paths: string[], missing: string, label: string): Promise<void> {
    const reference = await get(missing);
    const referenceText = await reference.text();
    expect(reference.status, label).toBe(404);
    for (const path of paths) {
      const response = await get(path);
      const text = await response.text();
      expect(response.status, `${label} ${path}`).toBe(404);
      expect(text, `${label} ${path}`).toBe(referenceText);
      expect(text).not.toContain(rowId);
      expect(text).not.toContain("private-source");
    }
  }

  it("traversal honours hops, relationship types and entity inclusion without an excluded neighbour", async () => {
    await seedEdgesAndEvents();
    const db = await getDb();
    const now = new Date().toISOString();
    const third = entId();
    await insertEntity(third, "issue", `third issue ${rowId}`, owner);
    await insertObservation(third, "issue", owner, { title: "third" });
    const edge = async (type: string, source: string, target: string): Promise<string> => {
      const key = `${type}:${source}:${target}`;
      await db
        .prepare(
          `INSERT INTO relationship_snapshots
        (relationship_key, relationship_type, source_entity_id, target_entity_id,
          schema_version, snapshot, user_id, is_live)
        VALUES (?, ?, ?, ?, '1', '{}', ?, 1)`
        )
        .run(key, type, source, target, owner);
      await db
        .prepare(
          `INSERT INTO relationship_observations
          (id, relationship_key, relationship_type, source_entity_id, target_entity_id,
            source_id, observed_at, created_at, user_id)
          VALUES (?, ?, ?, ?, ?, 'private-source', ?, ?, ?)`
        )
        .run(`robs-${key}`, key, type, source, target, now, now, owner);
      return key;
    };
    const second = await edge("BLOCKS", ids.cleanTask, third);
    await edge("BLOCKS", ids.cleanTask, ids.excluded);
    const walk = async (input: Record<string, unknown>) => {
      const response = await post("/retrieve_related_entities", {
        entity_id: ids.allowed,
        ...input,
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        relationships: Array<{ relationship_key: string }>;
        entities: Array<{ entity_id: string }>;
      };
      expect(JSON.stringify(body)).not.toContain(ids.excluded);
      return {
        keys: body.relationships.map((r) => r.relationship_key).sort(),
        entities: body.entities.map((e) => e.entity_id).sort(),
      };
    };
    expect(await walk({})).toEqual({ keys: [allowedKey()], entities: [ids.cleanTask] });
    expect(await walk({ max_hops: 2 })).toEqual({
      keys: [allowedKey(), second].sort(),
      entities: [ids.cleanTask, third].sort(),
    });
    expect(await walk({ max_hops: 2, relationship_types: ["REFERS_TO"] })).toEqual({
      keys: [allowedKey()],
      entities: [ids.cleanTask],
    });
    expect(await walk({ max_hops: 2, relationship_types: ["BLOCKS"] })).toEqual({
      keys: [],
      entities: [],
    });
    expect(await walk({ max_hops: 2, include_entities: false })).toEqual({
      keys: [allowedKey(), second].sort(),
      entities: [],
    });
    expect(await walk({ max_hops: 2, direction: "inbound" })).toEqual({
      keys: [],
      entities: [],
    });
  });

  it("filters relationship edges and timeline events before totals and paging", async () => {
    await seedEdgesAndEvents();
    const relationships = await get("/relationships?limit=1");
    expect(relationships.status).toBe(200);
    const edges = (await relationships.json()) as {
      total: number;
      relationships: Array<{ relationship_key: string }>;
    };
    expect(edges.total).toBe(1);
    // The listed key is the stored key and reads back by name.
    expect(edges.relationships[0].relationship_key).toBe(allowedKey());
    expect((await get(`/relationships/${edges.relationships[0].relationship_key}`)).status).toBe(
      200
    );
    await expectRefused(await get(`/relationships?entity_id=${ids.allowed}`), "undeclared filter");
    await expectRefused(await get("/relationships?direction=incoming"), "undeclared filter");
    expect(edges.relationships.map((edge) => edge.relationship_key)).toEqual([allowedKey()]);
    // Only the event whose source this owner holds, on an allowed entity.
    const timeline = await get("/timeline?limit=1");
    expect(timeline.status).toBe(200);
    const events = (await timeline.json()) as { total: number; events: Array<{ id: string }> };
    expect(events.total).toBe(1);
    expect(events.events.map((event) => event.id)).toEqual([`${rowId}-event-allowed`]);
    expect(JSON.stringify(edges) + JSON.stringify(events)).not.toContain("private-source");
    expect((await get(`/relationships/${allowedKey()}`)).status).toBe(200);
    expect((await get(`/timeline/${rowId}-event-allowed`)).status).toBe(200);
    // Missing, excluded, mixed, undecidable and unowned-source named reads
    // answer byte-for-byte alike.
    await sameAsMissing(
      ["excluded", "mixed", "undecidable"].map((label) => `/relationships/${rowId}-${label}`),
      `/relationships/${rowId}-does-not-exist`,
      "relationship"
    );
    await sameAsMissing(
      ["excluded", "mixed", "foreign", "nosource"].map(
        (label) => `/timeline/${rowId}-event-${label}`
      ),
      `/timeline/${rowId}-event-does-not-exist`,
      "timeline"
    );
    // Snapshot keeps its documented wrapper and returns no observation rows.
    const allowedSnapshot = await post("/relationships/snapshot", {
      relationship_type: "REFERS_TO",
      source_entity_id: ids.allowed,
      target_entity_id: ids.cleanTask,
    });
    expect(allowedSnapshot.status).toBe(200);
    const wrapped = (await allowedSnapshot.json()) as {
      snapshot: { relationship_key: string };
      observations: unknown[];
    };
    expect(wrapped.snapshot.relationship_key).toBe(allowedKey());
    expect(wrapped.observations).toEqual([]);
    expect(JSON.stringify(wrapped)).not.toContain("private-source");
    for (const target of [ids.excluded, ids.mixed]) {
      expect(
        (
          await post("/relationships/snapshot", {
            relationship_type: "REFERS_TO",
            source_entity_id: ids.allowed,
            target_entity_id: target,
          })
        ).status
      ).toBe(404);
    }
    expect(
      (
        await post("/relationships/snapshot", {
          relationship_type: "REFERS_TO",
          source_entity_id: ids.cleanTask,
          target_entity_id: ids.allowed,
        })
      ).status
    ).toBe(404);
    // The per-entity route keeps its documented outgoing/incoming arrays.
    const perEntity = await get(`/entities/${ids.allowed}/relationships`);
    expect(perEntity.status).toBe(200);
    const perBody = (await perEntity.json()) as {
      outgoing: Array<{ relationship_key: string }>;
      incoming: unknown[];
      relationships: unknown[];
      related_entities?: unknown;
    };
    expect(perBody.outgoing.map((edge) => edge.relationship_key)).toEqual([allowedKey()]);
    expect(perBody.incoming).toEqual([]);
    expect(perBody.related_entities).toBeUndefined();
    const expanded = await get(`/entities/${ids.allowed}/relationships?expand_entities=true`);
    expect(expanded.status).toBe(200);
    const expandedBody = (await expanded.json()) as {
      outgoing: Array<{ source_entity_type: string; target_entity_type: string }>;
      related_entities: Record<string, { entity_type: string }>;
    };
    expect(Object.keys(expandedBody.related_entities).sort()).toEqual(
      [ids.allowed, ids.cleanTask].sort()
    );
    expect(expandedBody.outgoing[0].source_entity_type).toBe("issue");
    expect(expandedBody.outgoing[0].target_entity_type).toBe("task");
    expect(JSON.stringify(expandedBody)).not.toContain(ids.excluded);
    expect((await get(`/entities/${ids.allowed}/relationships?expand_entities=maybe`)).status).toBe(
      400
    );
    // The list route keeps its documented contract.
    expect((await post("/list_relationships", {})).status).toBe(400);
    const listed = (await (
      await post("/list_relationships", { limit: 1, entity_id: ids.allowed })
    ).json()) as {
      total_count: number;
      total: number;
      relationships: Array<{ relationship_key: string }>;
    };
    expect(listed.total_count).toBe(1);
    expect(listed.total).toBe(1);
    expect(listed.relationships.map((edge) => edge.relationship_key)).toEqual([allowedKey()]);
    const incoming = (await (
      await post("/list_relationships", { entity_id: ids.allowed, direction: "incoming" })
    ).json()) as { total_count: number };
    expect(incoming.total_count).toBe(0);
    const outgoing = (await (
      await post("/list_relationships", { entity_id: ids.allowed, direction: "outgoing" })
    ).json()) as { total_count: number };
    expect(outgoing.total_count).toBe(1);
    expect(
      (await post("/list_relationships", { entity_id: ids.allowed, direction: "sideways" })).status
    ).toBe(400);
    const related = await post("/retrieve_related_entities", {
      entity_id: ids.allowed,
      include_entities: true,
    });
    expect(related.status).toBe(200);
    const relatedBody = (await related.json()) as {
      relationships: Array<{ relationship_key: string }>;
      entities: Array<{ entity_id: string }>;
    };
    expect(relatedBody.relationships.map((edge) => edge.relationship_key)).toEqual([allowedKey()]);
    expect(relatedBody.entities.map((entity) => entity.entity_id)).toEqual([ids.cleanTask]);
    expect((await post("/retrieve_related_entities", { entity_id: ids.excluded })).status).toBe(
      404
    );
    await expectRefused(
      await post("/retrieve_related_entities", { entity_id: ids.allowed, at: "2031-01-01" }),
      "as-of traversal"
    );
    await expectRefused(await get("/timeline?order_by=event_type"), "unsafe timeline sort");
    await expectRefused(await post("/list_relationships", { at: "2031-01-01" }), "as-of edge read");
    await expectRefused(await post("/create_relationship", {}), "write attempt");
  });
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

  it("answers the scoped read service's own refusals and validation errors in the wrapped envelope", async () => {
    const refusals = [
      await get(`/entities/${ids.allowed}/html`),
      await get(`/entities/${ids.allowed}/markdown`),
      await post("/get_field_provenance", { entity_id: ids.allowed, field: "title" }),
      await post("/entities/query", { entity_type: "issue", include_snapshots: true }),
    ];
    for (const reply of refusals) {
      expect(reply.status).toBe(403);
      const body = (await reply.json()) as Record<string, unknown> & {
        error: { error_code: string; message: string; timestamp: string };
      };
      expect(Object.keys(body)).toEqual(["error"]);
      expect(body.error.error_code).toBe("AUTH_SCOPED_READ_NOT_PERMITTED");
      expect(typeof body.error.message).toBe("string");
      expect(Number.isNaN(Date.parse(body.error.timestamp))).toBe(false);
    }
    const invalid = await post("/entities/query", [{ nope: true }]);
    expect(invalid.status).toBe(400);
    const invalidBody = (await invalid.json()) as { error: { error_code: string } };
    expect(invalidBody.error.error_code).toBe("VALIDATION_ERROR");
  });

  it("refuses a non-object POST body as a validation error", async () => {
    for (const path of ["/entities/query", "/get_entity_snapshot", "/list_observations"]) {
      const reply = await post(path, [{ entity_id: ids.allowed }]);
      expect(reply.status, path).toBe(400);
      expect(
        ((await reply.json()) as { error?: { error_code?: string } }).error?.error_code,
        path
      ).toBe("VALIDATION_ERROR");
    }
  });

  it("reports a search no grant field allows as unsupported, never as a plain miss", async () => {
    // This grant carries no safe-field set, so no canonical name is searchable
    // and nothing is evaluated: the same answer whatever the stored names are.
    for (const term of ["alpha", "beta", "zzz-no-such-name"]) {
      const reply = await post("/entities/query", { search: term });
      expect(reply.status).toBe(200);
      const body = (await reply.json()) as {
        total: number;
        entities: unknown[];
        search: { supported: boolean; searched_types: string[]; unsearched_types: string[] };
      };
      expect(body.total, term).toBe(0);
      expect(body.entities, term).toEqual([]);
      expect(body.search, term).toEqual({
        matched_fields: [],
        searched_types: [],
        unsearched_types: ["issue", "task"],
        supported: false,
      });
    }
    const viaGet = await get("/entities?search=alpha");
    expect(((await viaGet.json()) as { search: { supported: boolean } }).search.supported).toBe(
      false
    );
    // Without a search term there is no report.
    const plain = (await (await get("/entities")).json()) as { search?: unknown };
    expect(plain.search).toBeUndefined();
  });

  it("hides canonical names and orders lists by creation time, not by hidden names", async () => {
    const db = await getDb();
    await db
      .prepare("UPDATE entities SET created_at = ? WHERE id = ?")
      .run("2020-01-01T00:00:00.000Z", ids.allowed);
    await db
      .prepare("UPDATE entities SET created_at = ? WHERE id = ?")
      .run("2021-01-01T00:00:00.000Z", ids.cleanTask);
    const list = (await (await get("/entities")).json()) as {
      entities: Array<{ entity_id: string; canonical_name: string | null }>;
    };
    // `alpha issue` sorts before `epsilon task` by name; creation time puts the
    // newer record first, so a hidden name cannot be inferred from the order.
    expect(list.entities.map((e) => e.entity_id)).toEqual([ids.cleanTask, ids.allowed]);
    expect(list.entities.every((e) => e.canonical_name === null)).toBe(true);
    const entity = (await (await get(`/entities/${ids.allowed}`)).json()) as {
      canonical_name: string | null;
    };
    expect(entity.canonical_name).toBeNull();
    expect(JSON.stringify(list)).not.toContain("alpha issue");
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
    // In scope: html, markdown and field provenance stay refused; the rest read.
    await expectRefused(await get(`/entities/${ids.allowed}/html`), "allowed html");
    await expectRefused(await get(`/entities/${ids.allowed}/markdown`), "allowed markdown");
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

  it("ignores another owner's excluded-type observation on an owner's allowed record", async () => {
    const before = (await (await get("/entities")).json()) as { total: number };
    // Another owner's row, recorded under an excluded type, naming this owner's
    // allowed entity (and one inside its merge chain).
    await insertObservation(ids.allowed, "secret_note", `other-${rowId}`, {
      body: "foreign secret",
    });
    await insertObservation(ids.absorbed, "secret_note", `other-${rowId}`, {
      body: "foreign secret",
    });
    const named = await get(`/entities/${ids.allowed}`);
    expect(named.status).toBe(200);
    expect(((await named.json()) as { entity_id: string }).entity_id).toBe(ids.allowed);
    const after = (await (await get("/entities")).json()) as {
      total: number;
      entities: Array<{ entity_id: string }>;
    };
    expect(after.total).toBe(before.total);
    expect(after.entities.map((e) => e.entity_id)).toContain(ids.allowed);
    const chain = (await (await get(`/entities/${ids.allowed}/observations`)).json()) as {
      total: number;
    };
    expect(chain.total).toBe(2);
    expect((await post("/get_entity_snapshot", { entity_id: ids.allowed })).status).toBe(200);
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
    expect(bodies[0][1]).toContain(ids.cleanTask);
    await expectRefused(await get(`/entities/${ids.cleanTask}/markdown`), "markdown");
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
      expect(codeOf(JSON.parse(text))).toBe("AUTH_SCOPED_READ_NOT_PERMITTED");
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
    // This grant exposes no canonical names, so a name is not a lookup key: the
    // reply says only entity ids were matched, which is not the same as no match.
    const byName = await post("/retrieve_entity_by_identifier", {
      identifier: `alpha issue ${rowId.slice(1)}`,
    });
    expect(byName.status).toBe(200);
    expect(await byName.json()).toEqual({
      entities: [],
      total: 0,
      match_mode: "none",
      scoped_match_fields: ["entity_id"],
      scoped_name_match_types: [],
    });
    const byId = await post("/retrieve_entity_by_identifier", { identifier: ids.allowed });
    expect(byId.status).toBe(200);
    expect(
      ((await byId.json()) as { entities: Array<{ entity_id: string }> }).entities.map(
        (e) => e.entity_id
      )
    ).toEqual([ids.allowed]);
    const excludedId = await post("/retrieve_entity_by_identifier", { identifier: ids.excluded });
    expect(excludedId.status).toBe(404);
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
      scoped_match_fields: ["entity_id"],
      scoped_name_match_types: [],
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
    // Identity reads are answered from the scoped principal since unit 7;
    // operator views stay refused.
    await expectRefused(await get("/instance-policy"), "instance policy");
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
  // No shipped schema carries the reviewed live classification yet; the grant's
  // own safe-field set is the narrowing under test, so mark every declared field.
  let restoreSchemas: () => void = () => {};
  beforeEach(() => {
    restoreSchemas = markScopedSafe({ issue: "*", task: "*", project: "*" });
  });
  afterEach(() => restoreSchemas());

  function principal(
    scopedSafeFields?: Record<string, string[]>,
    types: string[] = ["issue", "task"]
  ): ScopedReadPrincipal {
    return {
      mode: "read_only_types",
      allowedEntityTypes: types,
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
      if (label === "html" || label === "markdown") expect(reply.status, label).toBe(403);
      else expect(reply.status, label).toBe(200);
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

  it("hides a granted field the live schema does not class safe, on every entity and observation path", async () => {
    const id = entId();
    const values = { title: "nu synthetic title", status: "status-live-unsafe-value" };
    await insertEntity(id, "task", `nu task ${rowId}`, owner, null, values);
    await insertObservation(id, "task", owner, values);

    const restore = markScopedSafe({ task: ["title"] });
    try {
      const bodies = await readAll(principal({ task: ["title", "status"] }), id);
      for (const [label, text] of bodies) {
        expect(text, label).not.toContain("status-live-unsafe-value");
      }
      const entity = JSON.parse(bodies[0][1]) as { snapshot: Record<string, unknown> };
      expect(entity.snapshot).toEqual({ title: "nu synthetic title" });
      expect(bodies.find(([l]) => l === "list_observations")![1]).toContain("nu synthetic title");
    } finally {
      restore();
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

  it("replaces identifier-shaped text wherever it sits, with the fixed placeholder, on every response path", async () => {
    const hex = randomUUID().replace(/-/g, "");
    const hex64 = hex + hex;
    const embeddedEntity = entId();
    const uuid = randomUUID();
    const forms = [
      `scoped_${hex}`,
      `SCOPED_${hex.toUpperCase()}`,
      `scoped_refresh_${hex}${hex}`,
      `grant_${hex}`,
      `Grant_${hex.toUpperCase()}`,
      `grant_${rowId}`,
      `scn_${hex64}`,
      `grt_${hex64}`,
      uuid,
    ];
    const text =
      forms.map((form) => `see x_${form}.`).join(" ") +
      ` run${embeddedEntity}tail ${embeddedEntity}9 ab${uuid}cd ${uuid}0`;
    const id = entId();
    await insertEntity(
      id,
      "project",
      `lambda ${forms[0]} ${forms[3]} ${rowId} ${embeddedEntity}z`,
      owner,
      null,
      {
        name: text,
      }
    );
    await insertObservation(id, "project", owner, { name: text });
    const p = principal({ project: ["name", "canonical_name"] }, ["issue", "task", "project"]);
    const bodies = await readAll(p, id);
    for (const [label, body] of bodies) {
      for (const form of [...forms, embeddedEntity]) {
        expect(body, `${label}: ${form}`).not.toContain(form);
        expect(body.toLowerCase(), `${label}: ${form}`).not.toContain(hex);
      }
      expect(body, label).not.toContain(embeddedEntity.slice(4));
    }
    const entity = JSON.parse(bodies[0][1]) as {
      canonical_name: string;
      snapshot: { name: string };
    };
    expect(entity.canonical_name).toContain("[identifier]");
    expect(entity.canonical_name).toContain("[identifier]z");
    expect(entity.snapshot.name).toContain("see x_[identifier].");
    expect(entity.snapshot.name).toContain("run[identifier]tail");
    expect(entity.snapshot.name).toContain("[identifier]9");
    expect(entity.snapshot.name).toContain("ab[identifier]cd");
    expect(entity.snapshot.name).toContain("[identifier]0");
    expect(bodies.find(([l]) => l === "chain observations")![1]).toContain("[identifier]");
    expect(JSON.stringify(bodies)).not.toContain("[id withheld]");
  });

  it("returns, searches and matches a canonical name only when the grant and its identity fields allow it", async () => {
    const db = await getDb();
    const name = `Omicron ${rowId}`;
    const a = entId();
    const b = entId();
    await insertEntity(a, "project", name, owner, null, { name });
    await insertEntity(b, "project", name, owner, null, { name });
    await db
      .prepare("UPDATE entities SET created_at = ? WHERE id = ?")
      .run("2022-01-01T00:00:00.000Z", a);
    await db
      .prepare("UPDATE entities SET created_at = ? WHERE id = ?")
      .run("2023-01-01T00:00:00.000Z", b);
    const types = ["issue", "task", "project"];
    const call = (p: ScopedReadPrincipal, method: string, path: string, body?: unknown) =>
      handleScopedEntityRead(p, { method, path, query: {}, body });

    // Granted, and the identity rule's only field (`name`) is exposed too.
    const open = principal({ project: ["name", "canonical_name"] }, types);
    const listed = await call(open, "POST", "/entities/query", {
      entity_type: "project",
      search: "omicron",
    });
    const listedBody = listed.body as {
      total: number;
      entities: Array<{ entity_id: string; canonical_name: string }>;
      search: { supported: boolean; searched_types: string[] };
    };
    expect(listedBody.total).toBe(2);
    expect(listedBody.entities.map((e) => e.entity_id)).toEqual([b, a]);
    expect(listedBody.entities[0].canonical_name).toBe(name);
    expect(listedBody.search.supported).toBe(true);
    expect(listedBody.search.searched_types).toEqual(["project"]);
    // A genuine miss on a supported search is a plain empty result.
    const miss = (
      await call(open, "POST", "/entities/query", {
        entity_type: "project",
        search: "zzz-no-such-name",
      })
    ).body as { total: number; search: { supported: boolean } };
    expect(miss.total).toBe(0);
    expect(miss.search.supported).toBe(true);

    // The total counts every match before the limit.
    const lookup = (
      await call(open, "POST", "/retrieve_entity_by_identifier", {
        identifier: name,
        entity_type: "project",
        limit: 1,
      })
    ).body as {
      entities: unknown[];
      total: number;
      scoped_match_fields: string[];
      scoped_name_match_types: string[];
    };
    expect(lookup.entities).toHaveLength(1);
    expect(lookup.total).toBe(2);
    expect(lookup.scoped_match_fields).toEqual(["entity_id", "canonical_name"]);
    expect(lookup.scoped_name_match_types).toEqual(["project"]);

    // Not granted, granted without the identity field, no grant at all, and a
    // type whose identity rule uses a hidden field: no name, no search, no match.
    const hidden: Array<[string, ScopedReadPrincipal, string]> = [
      ["no grant", principal(undefined, types), "project"],
      ["fields without canonical_name", principal({ project: ["name"] }, types), "project"],
      [
        "canonical_name without its field",
        principal({ project: ["canonical_name"] }, types),
        "project",
      ],
      [
        "identity rule uses a reference field",
        principal({ task: ["title", "canonical_name"] }, types),
        "task",
      ],
    ];
    for (const [label, p, type] of hidden) {
      const reply = (
        await call(p, "POST", "/entities/query", { entity_type: type, search: "omicron" })
      ).body as { total: number; search: { supported: boolean } };
      expect(reply.total, label).toBe(0);
      expect(reply.search.supported, label).toBe(false);
      const entity = (await call(p, "GET", `/entities/${a}`)).body as {
        canonical_name: string | null;
      };
      expect(entity.canonical_name, label).toBeNull();
      const byName = (
        await call(p, "POST", "/retrieve_entity_by_identifier", {
          identifier: name,
          entity_type: type,
        })
      ).body as { total: number; scoped_match_fields: string[] };
      expect(byName.total, label).toBe(0);
      expect(byName.scoped_match_fields, label).toEqual(["entity_id"]);
    }
  });

  it("matches names and lookups on the text the response shows, never on text it hides", async () => {
    const hidden = entId();
    const hiddenHex = hidden.slice(4);
    const id = entId();
    const name = `Sigma ${hidden} ${rowId}`;
    await insertEntity(id, "project", name, owner, null, { name });
    const open = principal({ project: ["name", "canonical_name"] }, ["issue", "task", "project"]);
    const call = (method: string, path: string, body?: unknown) =>
      handleScopedEntityRead(open, { method, path, query: {}, body });
    const search = async (term: string) =>
      (await call("POST", "/entities/query", { entity_type: "project", search: term })).body as {
        total: number;
        entities: Array<{ entity_id: string; canonical_name: string }>;
      };

    // The response shows `Sigma [identifier] <row>`; that is what matches.
    const shown = await search("sigma [identifier]");
    expect(shown.total).toBe(1);
    expect(shown.entities[0].canonical_name).toBe(`Sigma [identifier] ${rowId}`);
    expect((await search(`sigma [identifier] ${rowId}`)).total).toBe(1);
    // Hidden text, in whole or in part, matches nothing and changes no count.
    for (const term of [hidden, hidden.toUpperCase(), hiddenHex, hiddenHex.slice(0, 8), "ent_"]) {
      const result = await search(term);
      expect(result.total, term).toBe(0);
      expect(result.entities, term).toEqual([]);
    }
    expect(JSON.stringify(await search("sigma"))).not.toContain(hiddenHex);

    // The same rule applies to the exact-name lookup.
    const lookup = async (identifier: string) =>
      (
        await call("POST", "/retrieve_entity_by_identifier", {
          identifier,
          entity_type: "project",
        })
      ).body as { total: number; entities: Array<{ canonical_name: string }> };
    expect((await lookup(name)).total).toBe(0);
    const byShown = await lookup(`Sigma [identifier] ${rowId}`);
    expect(byShown.total).toBe(1);
    expect(byShown.entities[0].canonical_name).toBe(`Sigma [identifier] ${rowId}`);
  });
});
