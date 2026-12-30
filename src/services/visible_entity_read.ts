import { db } from "../db.js";
import { resolveAttachmentTarget } from "./attachment_resolution.js";
import { isEntityHiddenNow } from "./current_state_reads.js";
import { isEntityDeleted } from "./deletion.js";

/** Check the resolved entity's lifecycle without following merge links recursively. */
export async function isVisibleEntityForRead(entityId: string, userId: string): Promise<boolean> {
  const resolved = await resolveAttachmentTarget(entityId, userId);
  const id = resolved.truncated ? entityId : resolved.resolvedEntityId;
  const { data: entity, error } = await db
    .from("entities")
    .select("id, user_id, entity_type")
    .eq("id", id)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Failed to look up entity: ${error.message}`);
  if (!entity) return false;
  const hidden = await isEntityHiddenNow({
    id: entity.id as string,
    user_id: entity.user_id as string,
    entity_type: entity.entity_type as string,
  });
  return !(hidden === undefined ? await isEntityDeleted(id, userId) : hidden);
}

/** Preserve empty scoped graph reads for absent or foreign roots while hiding owned deletions. */
export async function isHiddenOwnedEntityForRead(
  entityId: string,
  userId: string
): Promise<boolean> {
  const { data, error } = await db
    .from("entities")
    .select("id")
    .eq("id", entityId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Failed to look up entity: ${error.message}`);
  return Boolean(data) && !(await isVisibleEntityForRead(entityId, userId));
}
