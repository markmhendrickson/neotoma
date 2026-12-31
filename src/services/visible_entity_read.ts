import { db } from "../db.js";
import { resolveAttachmentTarget } from "./attachment_resolution.js";
import { isEntityHiddenNow } from "./current_state_reads.js";
import { isEntityDeleted } from "./deletion.js";

/** A named read requires both the owned root and its merge target to be visible. */
export async function isVisibleEntityForRead(entityId: string, userId: string): Promise<boolean> {
  const resolved = await resolveAttachmentTarget(entityId, userId);
  if (resolved.truncated) return false;
  for (const id of new Set([entityId, resolved.resolvedEntityId])) {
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
