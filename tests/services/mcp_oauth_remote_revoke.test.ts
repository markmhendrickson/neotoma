import { describe, expect, it, vi } from "vitest";

const remote = vi.hoisted(() => ({
  revokeRow: null as Record<string, unknown> | null,
  updates: 0,
}));

vi.mock("../../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/config.js")>();
  return { ...actual, config: { ...actual.config, storageBackend: "remote" } };
});

vi.mock("../../src/db.js", () => ({
  db: {
    from: () => ({
      update: () => ({
        eq: () => ({
          eq: async () => {
            remote.updates++;
            return { error: null };
          },
        }),
      }),
      select: () => ({
        eq: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: remote.revokeRow, error: null }) }),
        }),
      }),
    }),
  },
  getServiceRoleClient: vi.fn(),
}));

import { revokeConnection } from "../../src/services/mcp_oauth.js";

describe("remote OAuth scoped revocation", () => {
  it("refuses remote connection-id revocation for scoped rows", async () => {
    remote.revokeRow = { access_mode: "read_only_types" };
    remote.updates = 0;
    await expect(revokeConnection("scoped-connection", "owner-id")).rejects.toMatchObject({
      code: "AUTH_SCOPED_READ_NOT_PERMITTED",
    });
    expect(remote.updates).toBe(0);

    remote.revokeRow = { access_mode: null };
    await revokeConnection("ordinary-connection", "owner-id");
    expect(remote.updates).toBe(1);
  });
});
