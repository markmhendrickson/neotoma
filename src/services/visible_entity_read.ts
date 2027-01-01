import { db } from "../db.js";
import { resolveAttachmentTarget } from "./attachment_resolution.js";
import { isEntityHiddenNow } from "./current_state_reads.js";
import { isEntityDeleted } from "./deletion.js";

/**
 * A named read requires the owned root, and its merge target, to be visible. A merge chain the
 * resolver cannot follow (a cycle or an over-deep chain) has no trustworthy target, so the read is
 * refused as not found. A root the user does not own or that does not exist is not visible.
 *
 * A read as of an earlier time (`asOf`) shows what was visible at that time, as it always has, so it
 * is not refused for being hidden now; it still requires the root to exist and be owned, so a
 * missing or foreign id answers not found the same way. An unresolved merge chain is never
 * visible, including for historical reads.
 */
export async function isVisibleEntityForRead(
  entityId: string,
  userId: string,
  options: { asOf?: boolean } = {}
): Promise<boolean> {
  if (options.asOf) {
    const resolved = await resolveAttachmentTarget(entityId, userId);
    if (resolved.truncated) return false;
    const { data: root, error } = await db
      .from("entities")
      .select("id")
      .eq("id", entityId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw error;
    return Boolean(root);
  }
  const resolved = await resolveAttachmentTarget(entityId, userId);
  if (resolved.truncated) return false;
  const ids = [entityId, resolved.resolvedEntityId];
  for (const id of new Set(ids)) {
    const { data: entity, error } = await db
      .from("entities")
      .select("id, user_id, entity_type")
      .eq("id", id)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw error;
    if (!entity) return false;
    const hidden = await isEntityHiddenNow({
      id: entity.id,
      user_id: entity.user_id,
      entity_type: entity.entity_type,
    });
    if (hidden === undefined ? await isEntityDeleted(id, userId) : hidden) return false;
  }
  return true;
}
