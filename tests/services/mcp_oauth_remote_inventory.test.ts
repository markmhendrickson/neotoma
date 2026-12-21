import { describe, expect, it, vi } from "vitest";

const remote = vi.hoisted(() => ({
  selects: [] as string[],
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
      select: (columns: string) => {
        remote.selects.push(columns);
        if (columns === "*") {
          return {
            eq: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: remote.revokeRow, error: null }) }),
            }),
          };
        }
        return {
          eq: () => ({
            single: async () => ({ data: { revoked_at: null }, error: null }),
            is: () => ({
              order: async () => ({
                data: [
                  {
                    connection_id: "ordinary-connection",
                    client_name: "ordinary",
                    created_at: "2026-01-01T00:00:00.000Z",
                    last_used_at: null,
                  },
                ],
                error: null,
              }),
            }),
          }),
        };
      },
    }),
  },
  getServiceRoleClient: vi.fn(),
}));

import {
  getConnectionStatus,
  listConnections,
  revokeConnection,
} from "../../src/services/mcp_oauth.js";

describe("remote OAuth inventory", () => {
  it("uses only remote-schema columns for ordinary status and list requests", async () => {
    expect(await getConnectionStatus("ordinary-connection")).toBe("active");
    expect(await listConnections("owner-id")).toEqual([
      {
        connectionId: "ordinary-connection",
        clientName: "ordinary",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastUsedAt: null,
      },
    ]);
    expect(remote.selects).toEqual([
      "revoked_at",
      "connection_id, client_name, created_at, last_used_at",
    ]);
    expect(remote.selects.join(",")).not.toMatch(
      /access_mode|allowed_entity_types|grant_expires_at|token_digest|grant_id/
    );
  });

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
