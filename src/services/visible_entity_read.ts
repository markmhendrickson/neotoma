import { db } from "../db.js";
import { getEntityWithProvenance } from "./entity_queries.js";

/** Use the current snapshot reader's ownership and lifecycle decision for other reads. */
export async function isVisibleEntityForRead(entityId: string, userId: string): Promise<boolean> {
  return (await getEntityWithProvenance(entityId, false, userId)) !== null;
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
