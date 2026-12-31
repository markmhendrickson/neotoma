import { db } from "../db.js";
import { resolveAttachmentTarget } from "./attachment_resolution.js";
import { isEntityHiddenNow } from "./current_state_reads.js";
import { isEntityDeleted } from "./deletion.js";
import { getDeletedEntityIds } from "./entity_queries.js";

/** Read an ordered query without relying on the database's maximum response size. */
export async function readAllRowsInBatches<T = any>(query: any): Promise<T[]> {
  const batchSize = 400;
  const rows: T[] = [];
  for (let offset = 0; ; offset += batchSize) {
    const { data, error } = await query.range(offset, offset + batchSize - 1);
    if (error) throw error;
    const batch = (data || []) as T[];
    rows.push(...batch);
    if (batch.length < batchSize) return rows;
  }
}

/** Remove rows whose endpoints are currently hidden, including before lifecycle cutover. */
export async function filterVisibleRelationshipRows<
  T extends { source_entity_id: string; target_entity_id: string },
>(rows: readonly T[], userId: string): Promise<T[]> {
  const ids = [
    ...new Set(rows.flatMap((row) => [row.source_entity_id, row.target_entity_id])),
  ].sort();
  const hidden = await hiddenIds(ids, userId);
  return rows.filter(
    (row) => !hidden.has(row.source_entity_id) && !hidden.has(row.target_entity_id)
  );
}

export async function filterVisibleObservationRows<
  T extends { entity_id: string; entity_lifecycle_kind?: string | null },
>(rows: readonly T[], userId: string, includeDeletedLifecycle = false): Promise<T[]> {
  const ids = [...new Set(rows.map((row) => row.entity_id))].sort();
  const hidden = await hiddenIds(ids, userId);
  return rows.filter(
    (row) =>
      !hidden.has(row.entity_id) ||
      (includeDeletedLifecycle &&
        (row.entity_lifecycle_kind === "delete" || row.entity_lifecycle_kind === "restore"))
  );
}

async function hiddenIds(ids: string[], userId: string): Promise<Set<string>> {
  const hidden = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += 400) {
    const chunk = await getDeletedEntityIds(
      ids.slice(offset, offset + 400).map((id) => ({ id })),
      userId
    );
    for (const id of chunk) hidden.add(id);
  }
  return hidden;
}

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
