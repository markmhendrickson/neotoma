/**
 * How a peer gets a new shared secret when the one returned at creation was not
 * kept: a correction on the peer_config record. Synthetic values only.
 */

import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app } from "../../src/actions.js";
import { deleteTestPeers } from "../helpers/delete_test_peers.js";
import { LOCAL_DEV_USER_ID } from "../../src/services/local_auth.js";
import {
  getPeerSecretForVerification,
  listPeersWithSecrets,
  removePeerForUser,
} from "../../src/services/sync/peer_ops.js";
import { signWebhookBody } from "../../src/services/subscriptions/webhook_delivery.js";
import { applyInboundSyncWebhook } from "../../src/services/sync/sync_webhook_inbound.js";

const USER_ID = LOCAL_DEV_USER_ID;
const unique = (prefix: string) => `${prefix}${randomBytes(12).toString("hex")}`;

describe("replacing a peer shared secret", () => {
  let api: Server;
  let apiBase: string;
  const peerId = unique("peer");
  const first = unique("zqxfirst");
  const second = unique("zqxsecond");
  let entityId: string;

  const peer = (shared_secret?: string) => ({
    peer_id: peerId,
    peer_name: "replacement peer",
    peer_url: "http://127.0.0.1:9",
    direction: "push",
    entity_types: ["note"],
    sync_scope: "all",
    auth_method: "shared_secret",
    conflict_strategy: "last_write_wins",
    ...(shared_secret ? { shared_secret } : {}),
  });

  async function post(route: string, body: unknown) {
    const res = await fetch(`${apiBase}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  }

  async function inboundError(secret: string): Promise<string> {
    const rawBody = JSON.stringify({
      sender_peer_id: peerId,
      sender_peer_url: "http://127.0.0.1:9",
      target_user_id: USER_ID,
      entity_id: unique("ent_"),
      entity_type: "note",
      source_observation_id: unique("obs_"),
    });
    try {
      await applyInboundSyncWebhook({
        rawBody,
        signatureHeader: signWebhookBody(secret, rawBody),
      });
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  beforeAll(async () => {
    api = createServer(app);
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    apiBase = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    const created = await post("/peers", peer(first));
    expect(created.status, created.text).toBe(201);
    entityId = (JSON.parse(created.text) as { entity_id: string }).entity_id;
  });

  afterAll(async () => {
    await deleteTestPeers([peerId]);
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });

  it("changes the value used to sign and verify, by correcting the peer record", async () => {
    expect(await inboundError(first)).not.toContain("SIGNATURE_INVALID");
    expect(await inboundError(second)).toContain("SIGNATURE_INVALID");

    const corrected = await post("/correct", {
      entity_id: entityId,
      entity_type: "peer_config",
      field: "shared_secret",
      value: second,
      idempotency_key: unique("replace-"),
    });
    expect(corrected.status, corrected.text).toBe(200);
    expect(corrected.text).not.toContain(second);

    // Outbound signing reads this list; inbound verification reads the lookup.
    const stored = (await listPeersWithSecrets(USER_ID)).find((p) => p.peer_id === peerId);
    expect(stored?.shared_secret).toBe(second);
    expect(await getPeerSecretForVerification(USER_ID, peerId)).toBe(second);
    expect(await inboundError(second)).not.toContain("SIGNATURE_INVALID");
    expect(await inboundError(first)).toContain("SIGNATURE_INVALID");
  });

  it("does not replace it by removing and adding the same peer_id again", async () => {
    await removePeerForUser({ userId: USER_ID, peer_id: peerId });
    for (const secret of [unique("zqxthird"), undefined]) {
      const again = await post("/peers", peer(secret));
      expect(again.status, again.text).toBeGreaterThanOrEqual(400);
      expect(again.text).toContain("ERR_IDEMPOTENCY_MISMATCH");
    }
  });
});
