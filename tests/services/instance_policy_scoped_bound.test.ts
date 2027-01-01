/**
 * The scoped read grant expiry bound is read from a stored instance policy row. An absent bound
 * means the 30-day default; a stored value that is not a whole number from 1 to 90, including a
 * stored null, is invalid and refuses issuance rather than defaulting. Drives the real lookup and
 * the real issuance path against a fake stored row; no network is used.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => ({
  snapshot: {} as Record<string, unknown>,
  count: 1,
}));

vi.mock("../../src/db.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db.js")>();
  const rows = (table: string) => {
    if (table === "entity_snapshots") {
      return Array.from({ length: stored.count }, (_, i) => ({
        entity_id: `ent_policy_${i}`,
        snapshot: stored.snapshot,
      }));
    }
    return [];
  };
  return {
    ...actual,
    db: {
      from: (table: string) => {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
            Promise.resolve({ data: rows(table), error: null }).then(resolve, reject),
        };
        return chain;
      },
    },
  };
});

import { getInstancePolicyResult } from "../../src/services/instance_policy.js";
import { issueScopedReadGrant } from "../../src/services/mcp_oauth.js";

const OWNER = "00000000-0000-4000-8000-000000000002";

beforeEach(() => {
  stored.snapshot = { enforcement: "advisory" };
  stored.count = 1;
});

describe("stored scoped grant expiry bound", () => {
  it("reads an absent bound as absent and a valid bound as itself", async () => {
    const absent = await getInstancePolicyResult({ requireUnambiguous: true });
    expect(absent.policy?.scoped_read_grant_max_duration_days).toBeUndefined();
    for (const value of [1, 30, 60, 90]) {
      stored.snapshot = { scoped_read_grant_max_duration_days: value };
      const result = await getInstancePolicyResult({ requireUnambiguous: true });
      expect(result.policy?.scoped_read_grant_max_duration_days).toBe(value);
    }
  });

  it("reads every stored value that is not a whole number from 1 to 90 as invalid, including null", async () => {
    for (const value of [null, 0, -1, 91, 365, 1.5, "30", true, [], {}]) {
      stored.snapshot = { scoped_read_grant_max_duration_days: value };
      const result = await getInstancePolicyResult({ requireUnambiguous: true });
      expect(result.lookup_failed, JSON.stringify(value)).toBe(false);
      expect(result.policy?.scoped_read_grant_max_duration_days, JSON.stringify(value)).toBeNull();
    }
  });

  it("refuses issuance for a stored invalid bound, including null, and issues nothing", async () => {
    for (const value of [null, 0, 91, "30"]) {
      stored.snapshot = { scoped_read_grant_max_duration_days: value };
      await expect(issueScopedReadGrant(OWNER, ["issue"]), JSON.stringify(value)).rejects.toThrow(
        /duration bound is invalid/
      );
    }
  });

  it("refuses issuance when more than one live policy exists", async () => {
    stored.count = 2;
    stored.snapshot = { scoped_read_grant_max_duration_days: 30 };
    await expect(issueScopedReadGrant(OWNER, ["issue"])).rejects.toThrow(
      /Instance policy could not be read/
    );
  });
});
