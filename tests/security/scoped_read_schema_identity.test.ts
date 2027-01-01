/**
 * Read-only scoped sign-in, unit 7: schema lists, schema reads and identity
 * reads for the scoped principal, plus refusal of instance, peer, policy,
 * stats and relationship-type views. Drives the real Express app over HTTP
 * with synthetic rows only; a direct handler call covers the safe-field
 * projection, which HTTP grants cannot carry yet.
 */

import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "../../src/actions.js";
import { getDb } from "../../src/repositories/db/connection.js";
import { schemaRegistry } from "../../src/services/schema_registry.js";
import { handleScopedMetaRead } from "../../src/services/scoped_meta_reads.js";
import type { ScopedReadPrincipal } from "../../src/services/scoped_read_connection.js";
import { markScopedSafe } from "../helpers/scoped_safe_schema.js";

const API_PORT = 18512;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const ALLOWED = ["contact", "task"];
const EXCLUDED = "transaction";
const savedRetrieve = process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE;
const savedReadsFlag = process.env.NEOTOMA_SCOPED_READS_ENABLED;

let httpServer: ReturnType<typeof createServer>;
let owner: string;
let token: string;
let rowId: string;
let expiresAt: string;

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function insertGrant(overrides: Record<string, unknown> = {}): Promise<void> {
  const db = await getDb();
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
    allowed_entity_types: JSON.stringify(ALLOWED),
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

function codeOf(body: { error?: { error_code?: string }; error_code?: string }) {
  return body.error?.error_code ?? body.error_code;
}

async function expectRefused(response: Response, label: string): Promise<void> {
  expect(response.status, label).toBe(403);
  const text = await response.text();
  expect(codeOf(JSON.parse(text)), label).toBe("AUTH_SCOPED_READ_NOT_PERMITTED");
  expect(text, label).not.toContain(EXCLUDED);
  expect(text, label).not.toContain(owner);
}

beforeAll(async () => {
  process.env.NEOTOMA_SCOPED_READS_ENABLED = "1";
  httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(API_PORT, "127.0.0.1", resolve));
});

afterAll(async () => {
  if (savedRetrieve === undefined) delete process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE;
  else process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE = savedRetrieve;
  if (savedReadsFlag === undefined) delete process.env.NEOTOMA_SCOPED_READS_ENABLED;
  else process.env.NEOTOMA_SCOPED_READS_ENABLED = savedReadsFlag;
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(async () => {
  const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
  owner = `owner-${suffix}`;
  token = `synthetic-scoped-${suffix}-${randomUUID()}`;
  rowId = `r${suffix}`;
  expiresAt = new Date(Date.now() + 5 * DAY_MS).toISOString();
  process.env.NEOTOMA_SCOPED_READS_ENABLED = "1";
  await insertGrant();
});

describe("scoped read sign-in: schema reads limited to allowed types", () => {
  it.each(["off", "audit", "enforce"])(
    "lists only allowed types with a filtered total (agent-retrieve=%s)",
    async (mode) => {
      process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE = mode;
      const response = await get("/schemas");
      expect(response.status).toBe(200);
      const text = await response.text();
      const body = JSON.parse(text) as {
        schemas: Array<{ entity_type: string; fields: Record<string, unknown> }>;
        total: number;
      };
      expect(body.schemas.map((s) => s.entity_type)).toEqual(ALLOWED);
      expect(body.total).toBe(ALLOWED.length);
      expect(text).not.toContain(EXCLUDED);
      expect(text).not.toContain("description");
      expect(text).not.toContain("reference_fields");
      expect(text).not.toContain("registry_coverage");
      // An HTTP grant carries no safe-field set yet, so no field is exposed.
      for (const schema of body.schemas) expect(schema.fields).toEqual({});
    }
  );

  it("paginates after filtering to the allowlist", async () => {
    const body = (await (await get("/schemas?limit=1&offset=1")).json()) as {
      schemas: Array<{ entity_type: string }>;
      total: number;
    };
    expect(body.total).toBe(2);
    expect(body.schemas.map((s) => s.entity_type)).toEqual(["task"]);
  });

  it("returns one allowed schema and the identical not-found for excluded and unregistered types", async () => {
    const allowed = await get("/schemas/task");
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ entity_type: "task", fields: {} });

    const excluded = await get(`/schemas/${EXCLUDED}`);
    const unregistered = await get("/schemas/zz_synthetic_unregistered_type");
    expect(excluded.status).toBe(404);
    expect(unregistered.status).toBe(404);
    const excludedText = await excluded.text();
    expect(excludedText).toBe(await unregistered.text());
    expect(excludedText).not.toContain(EXCLUDED);

    const filtered = await get(`/schemas?entity_type=${EXCLUDED}`);
    expect(filtered.status).toBe(404);
    expect(await filtered.text()).toBe(excludedText);
  });

  it("answers an empty list, not not-found, when a keyword matches nothing for an allowed type", async () => {
    const response = await get("/schemas?entity_type=task&keyword=no-match-anywhere");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { schemas: unknown[]; total: number };
    expect(body.schemas).toEqual([]);
    expect(body.total).toBe(0);
    // A keyword on an excluded type is still the identical not-found.
    const excluded = await get(`/schemas?entity_type=${EXCLUDED}&keyword=x`);
    expect(excluded.status).toBe(404);
  });

  it("exposes a field only while the live schema still classes it scoped_safe on a plain scalar", async () => {
    const principal: ScopedReadPrincipal = {
      mode: "read_only_types",
      allowedEntityTypes: ALLOWED,
      expiresAt,
      graphOwner: owner,
      grantId: `grant_${rowId}`,
      revoked: false,
      scopedSafeFields: { task: ["safe_text", "later_unsafe", "unclassified", "safe_list"] },
    };
    const original = schemaRegistry.loadActiveSchema.bind(schemaRegistry);
    const spy = vi
      .spyOn(schemaRegistry, "loadActiveSchema")
      .mockImplementation(async (type: string, userId?: string) => {
        if (type !== "task") return original(type, userId);
        return {
          schema_definition: {
            fields: {
              safe_text: { type: "string", scoped_safe: true },
              later_unsafe: { type: "string", scoped_safe: false },
              unclassified: { type: "string" },
              safe_list: { type: "array", scoped_safe: true },
            },
          },
        } as never;
      });
    try {
      const reply = await handleScopedMetaRead(principal, {
        method: "GET",
        path: "/schemas/task",
        query: {},
        body: undefined,
      });
      expect(reply.status).toBe(200);
      // Granted at issuance, but the live schema no longer calls the field safe
      // (or never did, or it is an array): each is dropped.
      expect(reply.body).toEqual({
        entity_type: "task",
        fields: { safe_text: { type: "string" } },
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses when the schema load throws, on the list and the named read, without leaking", async () => {
    const spy = vi.spyOn(schemaRegistry, "loadActiveSchema").mockRejectedValue(new Error("boom"));
    try {
      await expectRefused(await get("/schemas"), "list load throw");
      await expectRefused(await get("/schemas/task"), "named load throw");
    } finally {
      spy.mockRestore();
    }
  });

  it("omits an allowed but unregistered type from the list and answers a named read with not-found", async () => {
    const principal: ScopedReadPrincipal = {
      mode: "read_only_types",
      allowedEntityTypes: [...ALLOWED, "zz_synthetic_unregistered_type"],
      expiresAt,
      graphOwner: owner,
      grantId: `grant_${rowId}`,
      revoked: false,
    };
    const list = await handleScopedMetaRead(principal, {
      method: "GET",
      path: "/schemas",
      query: {},
      body: undefined,
    });
    expect(list.status).toBe(200);
    const body = list.body as { schemas: Array<{ entity_type: string }>; total: number };
    expect(body.schemas.map((x) => x.entity_type)).toEqual(ALLOWED);
    expect(body.total).toBe(ALLOWED.length);
    const named = await handleScopedMetaRead(principal, {
      method: "GET",
      path: "/schemas/zz_synthetic_unregistered_type",
      query: {},
      body: undefined,
    });
    expect(named.status).toBe(404);
  });

  it("matches a keyword case-insensitively on allowed type names only, never on field names", async () => {
    const upper = await get("/schemas?keyword=TASK");
    expect(upper.status).toBe(200);
    const upperBody = (await upper.json()) as {
      schemas: Array<{ entity_type: string }>;
      total: number;
    };
    expect(upperBody.schemas.map((x) => x.entity_type)).toEqual(["task"]);
    expect(upperBody.total).toBe(1);
    // "title" is a task field name, not a type name: no match.
    const fieldOnly = await get("/schemas?keyword=title");
    expect(fieldOnly.status).toBe(200);
    const fieldBody = (await fieldOnly.json()) as { schemas: unknown[]; total: number };
    expect(fieldBody.schemas).toEqual([]);
    expect(fieldBody.total).toBe(0);
  });

  it("answers an unregistered type in the list filter with the exact body of an excluded one", async () => {
    const excluded = await get(`/schemas?entity_type=${EXCLUDED}`);
    const unregistered = await get("/schemas?entity_type=zz_synthetic_unregistered_type");
    expect(excluded.status).toBe(404);
    expect(unregistered.status).toBe(404);
    expect(await unregistered.text()).toBe(await excluded.text());
  });

  it("accepts every documented scoped call shape and refuses the parameters the contract marks unavailable", async () => {
    for (const path of [
      "/schemas",
      "/schemas?limit=1&offset=0",
      "/schemas?keyword=task",
      "/schemas?entity_type=task",
      "/schemas?entity_type=task&keyword=task&limit=5&offset=0",
      "/schemas/task",
    ]) {
      const response = await get(path);
      expect(response.status, path).toBe(200);
    }
    // `user_id` and `summary` are published as unavailable to a scoped sign-in.
    for (const path of ["/schemas?summary=true", "/schemas?user_id=x", "/schemas/task?user_id=x"]) {
      await expectRefused(await get(path), path);
    }
  });

  it("refuses a parameter it has not classified, such as user_id", async () => {
    await expectRefused(await get(`/schemas?user_id=${owner}`), "user_id");
    await expectRefused(await get("/schemas/task?user_id=x"), "named user_id");
  });

  it("refuses schema writes for a scoped credential", async () => {
    await expectRefused(
      await post("/register_schema", { entity_type: "task", schema_definition: { fields: {} } }),
      "register"
    );
    await expectRefused(
      await post("/update_schema_incremental", { entity_type: "task", fields_to_add: [] }),
      "incremental"
    );
  });

  it("projects only granted, declared, non-reference fields with their types", async () => {
    const principal: ScopedReadPrincipal = {
      mode: "read_only_types",
      allowedEntityTypes: ALLOWED,
      expiresAt,
      graphOwner: owner,
      grantId: `grant_${rowId}`,
      revoked: false,
      scopedSafeFields: {
        task: ["title", "status", "project_id", "not_declared"],
        [EXCLUDED]: ["amount"],
      },
    };
    const restore = markScopedSafe({ task: ["title", "status", "project_id", "not_declared"] });
    try {
      const reply = await handleScopedMetaRead(principal, {
        method: "GET",
        path: "/schemas/task",
        query: {},
        body: undefined,
      });
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        entity_type: "task",
        fields: { status: { type: "string" }, title: { type: "string" } },
      });
    } finally {
      restore();
    }
    // A malformed safe-field set refuses instead of widening.
    const bad = await handleScopedMetaRead(
      { ...principal, scopedSafeFields: { task: "title" } as unknown as Record<string, string[]> },
      { method: "GET", path: "/schemas", query: {}, body: undefined }
    );
    expect(bad.status).toBe(403);
    // An absent set is the restrictive branch: no field name is exposed for any type.
    for (const scopedSafeFields of [undefined, null, {}]) {
      const none = await handleScopedMetaRead(
        {
          ...principal,
          scopedSafeFields: scopedSafeFields as unknown as Record<string, string[]> | undefined,
        },
        { method: "GET", path: "/schemas/task", query: {}, body: undefined }
      );
      expect(none.status).toBe(200);
      expect(none.body).toEqual({ entity_type: "task", fields: {} });
    }
  });
});

describe("scoped read sign-in: identity reads", () => {
  it("returns only access mode, allowed types and expiry on /me, /session and get_authenticated_user", async () => {
    const expected = {
      access_mode: "read_only_types",
      allowed_entity_types: ALLOWED,
      grant_expires_at: expiresAt,
    };
    for (const [label, response] of [
      ["/me", await get("/me")],
      ["/session", await get("/session")],
      ["get_authenticated_user", await post("/get_authenticated_user", {})],
    ] as const) {
      expect(response.status, label).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text), label).toEqual(expected);
      expect(text, label).not.toContain(owner);
      expect(text, label).not.toContain(token);
      expect(text, label).not.toContain(rowId);
    }
  });

  it("fails closed when the scope row is unusable", async () => {
    const db = await getDb();
    await db
      .prepare("UPDATE mcp_oauth_connections SET allowed_entity_types = ? WHERE id = ?")
      .run("not-json", rowId);
    const response = await get("/me");
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(owner);
  });

  it("refuses identity reads exactly as before until the scoped read setting is on", async () => {
    process.env.NEOTOMA_SCOPED_READS_ENABLED = "0";
    await expectRefused(await get("/me"), "/me off");
    await expectRefused(await get("/schemas"), "/schemas off");
  });
});

describe("scoped read sign-in: instance and operator views stay refused", () => {
  it.each(["off", "audit"])(
    "refuses instance policy, access policies, peers, stats and relationship types (agent-retrieve=%s)",
    async (mode) => {
      process.env.NEOTOMA_ENFORCE_AGENT_RETRIEVE = mode;
      await expectRefused(await get("/instance-policy"), "instance-policy");
      await expectRefused(await get("/access_policies"), "access_policies");
      await expectRefused(await get("/peers"), "peers");
      await expectRefused(await get("/peers/peer_synthetic"), "peer");
      await expectRefused(await get("/stats"), "stats");
      await expectRefused(await post("/list_relationship_types", {}), "list_relationship_types");
      await expectRefused(await get("/mcp/oauth/connections"), "connections");
    }
  );
});
