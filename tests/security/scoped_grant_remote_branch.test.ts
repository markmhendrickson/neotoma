/**
 * Read-only scoped sign-in, issue and revoke on the remote (non-local) storage branch: failed
 * inserts, updates and read-backs are reported as failures, an unknown or already revoked grant is
 * told apart from a storage error, and no credential is returned unless the stored row reads back.
 * The remote client is a fake; no network is used.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  inserted: null as Record<string, unknown> | null,
  updated: null as Record<string, unknown> | null,
  insertError: null as unknown,
  updateError: null as unknown,
  updateData: [] as Array<Record<string, unknown>>,
  lookupRows: [] as Array<Record<string, unknown>>,
  readBackWrong: false,
  statusRow: null as Record<string, unknown> | null,
  statusError: null as unknown,
}));

vi.mock("../../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/config.js")>();
  return { ...actual, config: { ...actual.config, storageBackend: "supabase" } };
});

vi.mock("../../src/services/instance_policy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/instance_policy.js")>();
  return {
    ...actual,
    getInstancePolicyResult: async () => ({ policy: null, lookup_failed: false, entity_id: null }),
  };
});

vi.mock("../../src/db.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db.js")>();
  const chain = (op: "insert" | "update" | "select", payload?: Record<string, unknown>) => {
    const state = { single: false, maybe: false, selected: false };
    const result = () => {
      if (op === "insert") {
        fake.inserted = payload ?? null;
        return { error: fake.insertError };
      }
      if (op === "update") {
        fake.updated = payload ?? null;
        return { data: fake.updateData, error: fake.updateError };
      }
      if (state.maybe) return { data: fake.statusRow, error: fake.statusError };
      if (state.single) {
        if (fake.updated)
          return {
            data: {
              revoked_at: fake.readBackWrong ? "not-the-written-value" : fake.updated.revoked_at,
            },
            error: null,
          };
        const row = fake.inserted ? { ...fake.inserted } : null;
        if (row && fake.readBackWrong) row.token_digest = "not-the-stored-digest";
        return { data: row, error: null };
      }
      return { data: fake.lookupRows, error: null };
    };
    const c: Record<string, unknown> = {
      eq: () => c,
      is: () => c,
      select: () => {
        state.selected = true;
        return c;
      },
      single: () => {
        state.single = true;
        return c;
      },
      maybeSingle: () => {
        state.maybe = true;
        return c;
      },
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(result()).then(resolve, reject),
    };
    return c;
  };
  return {
    ...actual,
    db: {
      from: (table: string) =>
        table === "entity_snapshots"
          ? chain("select")
          : {
              insert: (row: Record<string, unknown>) => chain("insert", row),
              update: (values: Record<string, unknown>) => chain("update", values),
              select: () => chain("select"),
            },
    },
  };
});

import {
  getScopedGrantStatus,
  issueScopedReadGrant,
  revokeScopedReadGrant,
} from "../../src/services/mcp_oauth.js";
import {
  ScopedGrantAlreadyRevokedError,
  ScopedGrantNotFoundError,
} from "../../src/services/scoped_read_connection.js";
import { schemaRegistry } from "../../src/services/schema_registry.js";

const GRANT = `grant_${"c".repeat(32)}`;
const OWNER = "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
  fake.inserted = null;
  fake.updated = null;
  fake.insertError = null;
  fake.updateError = null;
  fake.updateData = [];
  fake.lookupRows = [];
  fake.readBackWrong = false;
  fake.statusRow = null;
  fake.statusError = null;
  vi.spyOn(schemaRegistry, "loadActiveSchema").mockResolvedValue({} as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("scoped grant issue and revoke on the remote storage branch", () => {
  it("returns the credential once only after the stored row reads back", async () => {
    const issued = await issueScopedReadGrant(OWNER, ["issue"]);
    expect(issued.credential.length).toBeGreaterThan(40);
    expect(JSON.stringify(fake.inserted)).not.toContain(issued.credential);
    expect(fake.inserted?.access_token).toBeNull();
  });

  it("reports a failed insert and a mismatched read-back as failures with no credential", async () => {
    fake.insertError = new Error("insert failed");
    await expect(issueScopedReadGrant(OWNER, ["issue"])).rejects.toThrow("insert failed");
    fake.insertError = null;
    fake.readBackWrong = true;
    await expect(issueScopedReadGrant(OWNER, ["issue"])).rejects.toThrow(/read-back failed/);
  });

  it("revokes and reads the revocation back", async () => {
    fake.updateData = [{ grant_id: GRANT }];
    await expect(revokeScopedReadGrant(GRANT, OWNER)).resolves.toBeUndefined();
    expect(fake.updated?.revoked_at).toBeTruthy();
  });

  it("tells a storage error from an unknown grant and from an already revoked grant", async () => {
    fake.updateError = new Error("update failed");
    await expect(revokeScopedReadGrant(GRANT, OWNER)).rejects.toThrow("update failed");
    fake.updateError = null;
    fake.updateData = [];
    fake.lookupRows = [];
    await expect(revokeScopedReadGrant(GRANT, OWNER)).rejects.toBeInstanceOf(
      ScopedGrantNotFoundError
    );
    fake.lookupRows = [{ grant_id: GRANT }];
    await expect(revokeScopedReadGrant(GRANT, OWNER)).rejects.toBeInstanceOf(
      ScopedGrantAlreadyRevokedError
    );
  });

  it("reports a revocation whose read-back does not match as a failure, never as completion", async () => {
    fake.updateData = [{ grant_id: GRANT }];
    fake.readBackWrong = true;
    await expect(revokeScopedReadGrant(GRANT, OWNER)).rejects.toThrow(/revoke read-back failed/);
  });

  it("reports a failed status read as an error, never as expired, and a confirmed missing row as expired", async () => {
    fake.statusError = new Error("status read failed");
    await expect(getScopedGrantStatus(GRANT)).rejects.toThrow("status read failed");
    fake.statusError = null;
    fake.statusRow = null;
    await expect(getScopedGrantStatus(GRANT)).resolves.toBe("expired");
  });
});
