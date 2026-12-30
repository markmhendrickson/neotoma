import { db } from "../../src/db.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";

/**
 * Delete the peer_config rows a test created. Removing a peer only deactivates
 * it, and deactivated rows still count toward the per-user peer limit, so a
 * reused test data directory would otherwise fill up.
 */
export async function deleteTestPeers(peerIds: string[]): Promise<void> {
  const { data } = await db
    .from("entity_snapshots")
    .select("entity_id, snapshot")
    .eq("user_id", LOCAL_DEV_USER_ID)
    .eq("entity_type", "peer_config");
  const rows = (data ?? []) as Array<{ entity_id: string; snapshot: { peer_id?: string } }>;
  for (const row of rows) {
    if (!peerIds.includes(row.snapshot?.peer_id ?? "")) continue;
    for (const [table, column] of [
      ["entity_snapshots", "entity_id"],
      ["observations", "entity_id"],
      ["entities", "id"],
    ] as const) {
      await db.from(table).delete().eq(column, row.entity_id);
    }
  }
}
