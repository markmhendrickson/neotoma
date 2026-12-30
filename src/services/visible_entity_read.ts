import { getEntityWithProvenance } from "./entity_queries.js";

/** Use the current snapshot reader's ownership and lifecycle decision for other reads. */
export async function isVisibleEntityForRead(entityId: string, userId: string): Promise<boolean> {
  return (await getEntityWithProvenance(entityId, false, userId)) !== null;
}
