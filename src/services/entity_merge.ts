/**
 * Entity Merge Service (Domain Layer)
 *
 * Handles entity merge operations: validation, observation rewriting,
 * merge tracking, and snapshot cleanup. Extracted from actions.ts and
 * server.ts to enforce layer boundaries.
 *
 * Transaction strategy
 * --------------------
 * The full mutation sequence — observation rewrite, relationship repoint +
 * dedup/self-loop deletes, entity merged-mark, entity_merges audit insert,
 * entity_snapshots delete, and relationship_snapshots delete — is executed
 * inside a single async `db.transaction()` call on the shared driver. The
 * driver serializes transactions and holds unrelated statements out of the
 * open transaction window (see repositories/db/driver.ts), so the sequence
 * commits or rolls back as a unit on every backend: a partial failure leaves
 * the source entity still alive and queryable rather than orphaning edges.
 *
 * The pre-mutation validation reads (entity existence + merged status) run
 * *outside* the transaction so we can throw typed errors before entering
 * the write path. Because SQLite serialises all writers, there is no TOCTOU
 * gap on a single-process server; on multi-process deployments the
 * transaction still ensures the write side is atomic.
 */

import crypto from "crypto";
import { getDb } from "../repositories/db/connection.js";
import { db } from "../db.js";
import { emitEntityLifecycle, emitEntitySnapshotChange } from "../events/substrate_store_emit.js";
import type { DbConnection } from "../repositories/db/driver.js";
import {
  recomputeEntitySnapshot,
  recomputeRelationshipSnapshot,
} from "../repositories/sqlite/local_db_adapter.js";

export interface MergeEntitiesParams {
  fromEntityId: string;
  toEntityId: string;
  userId: string;
  mergeReason?: string;
  mergedBy: string;
}

export interface MergeResult {
  merge_id: string;
  observations_moved: number;
  relationships_repointed: number;
  merged_at: string;
}

type StoredRow = Record<string, string | number | null>;

interface MergeInverse {
  observation_ids: string[];
  relationship_rows: StoredRow[];
  repointed_ids: string[];
  deleted_ids: string[];
  entity_snapshots: StoredRow[];
  relationship_snapshots: StoredRow[];
}

const inverseTables = new Set([
  "relationship_observations",
  "entity_snapshots",
  "relationship_snapshots",
]);

async function restoreRow(tx: DbConnection, table: string, row: StoredRow): Promise<void> {
  if (!inverseTables.has(table)) throw new Error("Invalid inverse table");
  const columns = Object.keys(row).sort();
  if (columns.length === 0 || columns.some((column) => !/^[a-z_]+$/.test(column))) {
    throw new MergeNotReversibleError("Merge inverse row is malformed");
  }
  try {
    await tx
      .prepare(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`
      )
      .run(...columns.map((column) => row[column]));
  } catch {
    throw new MergeNotReversibleError("Merge inverse row conflicts with current state");
  }
}

function parseInverse(
  value: string | null,
  userId: string,
  fromEntityId: string,
  observationsRewritten: number
): MergeInverse {
  if (!value) throw new MergeNotReversibleError("Merge has no recorded inverse");
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new MergeNotReversibleError("Merge inverse is malformed");
  }
  const inverse = parsed as Partial<MergeInverse> | null;
  if (
    !inverse ||
    !Array.isArray(inverse.observation_ids) ||
    !Array.isArray(inverse.relationship_rows) ||
    !Array.isArray(inverse.repointed_ids) ||
    !Array.isArray(inverse.deleted_ids) ||
    !Array.isArray(inverse.entity_snapshots) ||
    !Array.isArray(inverse.relationship_snapshots) ||
    inverse.observation_ids.length !== observationsRewritten ||
    !inverse.observation_ids.every((id) => typeof id === "string") ||
    !inverse.repointed_ids.every((id) => typeof id === "string") ||
    !inverse.deleted_ids.every((id) => typeof id === "string") ||
    ![
      ...inverse.relationship_rows,
      ...inverse.entity_snapshots,
      ...inverse.relationship_snapshots,
    ].every(
      (row) =>
        row &&
        typeof row === "object" &&
        row.user_id === userId &&
        Object.keys(row).every((column) => /^[a-z_]+$/.test(column))
    ) ||
    !inverse.relationship_rows.every(
      (row) =>
        typeof row.id === "string" &&
        (row.source_entity_id === fromEntityId || row.target_entity_id === fromEntityId)
    ) ||
    new Set(inverse.observation_ids).size !== inverse.observation_ids.length ||
    new Set(inverse.relationship_rows.map((row) => row.id)).size !==
      inverse.relationship_rows.length ||
    new Set([...inverse.repointed_ids, ...inverse.deleted_ids]).size !==
      inverse.relationship_rows.length ||
    !inverse.relationship_rows.every(
      (row) =>
        inverse.repointed_ids!.includes(row.id as string) ||
        inverse.deleted_ids!.includes(row.id as string)
    )
  ) {
    throw new MergeNotReversibleError("Merge inverse is malformed");
  }
  return inverse as MergeInverse;
}

export async function mergeEntities(params: MergeEntitiesParams): Promise<MergeResult> {
  const { fromEntityId, toEntityId, userId, mergeReason, mergedBy } = params;

  // --- Pre-mutation validation (outside transaction — throws typed errors) ---

  const { data: fromEntity } = await db
    .from("entities")
    .select("id, merged_to_entity_id, entity_type")
    .eq("id", fromEntityId)
    .eq("user_id", userId)
    .single();

  const { data: toEntity } = await db
    .from("entities")
    .select("id, merged_to_entity_id, entity_type")
    .eq("id", toEntityId)
    .eq("user_id", userId)
    .single();

  if (!fromEntity || !toEntity) {
    throw new EntityNotFoundError("Entity not found");
  }

  if (fromEntity.merged_to_entity_id) {
    throw new EntityAlreadyMergedError("Source entity already merged");
  }

  if (toEntity.merged_to_entity_id) {
    throw new EntityAlreadyMergedError("Target entity already merged");
  }

  // A key thumbprint may be pinned by agent_grants under one owner only.
  // Merging moves the source's observations (and any match_thumbprint they
  // carry) onto the target, so both sides must hold only pins no other
  // owner holds.
  if (fromEntity.entity_type === "agent_grant" || toEntity.entity_type === "agent_grant") {
    const { assertGrantEntityPinsUnique } = await import("./agent_grants.js");
    await assertGrantEntityPinsUnique(userId, fromEntityId);
    await assertGrantEntityPinsUnique(userId, toEntityId);
  }

  // --- Atomic mutation sequence ---

  const sqliteDb = await getDb();
  const merged_at = new Date().toISOString();
  const merge_id = crypto.randomUUID();

  const result = await sqliteDb.transaction(
    async (tx): Promise<{ observations_moved: number; relationships_repointed: number }> => {
      // Capture the complete preimage in the same transaction as the rewrite.
      const observationRows = (await tx
        .prepare("SELECT id FROM observations WHERE entity_id = ? AND user_id = ? ORDER BY id")
        .all(fromEntityId, userId)) as Array<{ id: string }>;
      const entitySnapshots = (await tx
        .prepare("SELECT * FROM entity_snapshots WHERE entity_id = ? AND user_id = ?")
        .all(fromEntityId, userId)) as StoredRow[];
      const relationshipSnapshots = (await tx
        .prepare(
          `SELECT * FROM relationship_snapshots WHERE user_id = ?
         AND (source_entity_id = ? OR target_entity_id = ?) ORDER BY relationship_key`
        )
        .all(userId, fromEntityId, fromEntityId)) as StoredRow[];
      // 1. Rewrite observation entity_id (observations table)
      const obsResult = await tx
        .prepare(
          `UPDATE observations
           SET entity_id = ?
           WHERE entity_id = ? AND user_id = ?`
        )
        .run(toEntityId, fromEntityId, userId);
      const observations_moved = obsResult.changes ?? 0;
      if (observations_moved !== observationRows.length) {
        throw new Error("Merge observation rewrite did not match captured inverse");
      }

      // 2. Fetch relationship_observations rows that reference fromEntityId
      type RelRow = {
        id: string;
        relationship_key: string;
        relationship_type: string;
        source_entity_id: string;
        target_entity_id: string;
        canonical_hash: string | null;
      } & StoredRow;
      const fromRows = (await tx
        .prepare(
          `SELECT *
           FROM relationship_observations
           WHERE user_id = ?
             AND (source_entity_id = ? OR target_entity_id = ?)
           ORDER BY id`
        )
        .all(userId, fromEntityId, fromEntityId)) as RelRow[];

      // 3. Build dedup set from rows already owned by the survivor.
      // Collapse by relationship_key (type:source:target) — the unique edge
      // identity. The metadata-derived canonical_hash is intentionally excluded
      // so that duplicate edges differing only in observation metadata still
      // collapse to a single edge on the survivor after a merge.
      type SurvivorRow = { relationship_key: string };
      const survivorRows = (await tx
        .prepare(
          `SELECT relationship_key
           FROM relationship_observations
           WHERE user_id = ?
             AND (source_entity_id = ? OR target_entity_id = ?)`
        )
        .all(userId, toEntityId, toEntityId)) as SurvivorRow[];

      const survivorKeys = new Set<string>(survivorRows.map((r) => r.relationship_key));

      const idsToDelete: string[] = [];
      const repointed: Array<{
        id: string;
        newRelationshipKey: string;
        newSourceEntityId: string;
        newTargetEntityId: string;
      }> = [];

      for (const row of fromRows) {
        const newSourceEntityId =
          row.source_entity_id === fromEntityId ? toEntityId : row.source_entity_id;
        const newTargetEntityId =
          row.target_entity_id === fromEntityId ? toEntityId : row.target_entity_id;

        // Drop self-loops produced by the repoint
        if (newSourceEntityId === newTargetEntityId) {
          idsToDelete.push(row.id);
          continue;
        }

        const newRelationshipKey = `${row.relationship_type}:${newSourceEntityId}:${newTargetEntityId}`;
        const dedupKey = newRelationshipKey;

        // Drop duplicates already present on the survivor
        if (survivorKeys.has(dedupKey)) {
          idsToDelete.push(row.id);
          continue;
        }

        survivorKeys.add(dedupKey);
        repointed.push({ id: row.id, newRelationshipKey, newSourceEntityId, newTargetEntityId });
      }

      const inverse: MergeInverse = {
        observation_ids: observationRows.map((row) => row.id),
        relationship_rows: fromRows,
        repointed_ids: repointed.map((row) => row.id),
        deleted_ids: idsToDelete,
        entity_snapshots: entitySnapshots,
        relationship_snapshots: relationshipSnapshots,
      };

      // 4. Delete self-loops and duplicates
      if (idsToDelete.length > 0) {
        const placeholders = idsToDelete.map(() => "?").join(",");
        await tx
          .prepare(
            `DELETE FROM relationship_observations
             WHERE id IN (${placeholders}) AND user_id = ?`
          )
          .run(...idsToDelete, userId);
      }

      // 5. Repoint surviving relationship_observations rows
      const updateRelStmt = tx.prepare(
        `UPDATE relationship_observations
         SET source_entity_id = ?,
             target_entity_id = ?,
             relationship_key  = ?
         WHERE id = ? AND user_id = ?`
      );
      for (const { id, newRelationshipKey, newSourceEntityId, newTargetEntityId } of repointed) {
        await updateRelStmt.run(
          newSourceEntityId,
          newTargetEntityId,
          newRelationshipKey,
          id,
          userId
        );
      }

      // 6. Clean up stale relationship_snapshots for fromEntityId
      await tx
        .prepare(
          `DELETE FROM relationship_snapshots
           WHERE user_id = ?
             AND (source_entity_id = ? OR target_entity_id = ?)`
        )
        .run(userId, fromEntityId, fromEntityId);

      // 7. Mark source entity as merged (LAST mutation — ensures entity stays
      //    alive/queryable on any earlier failure so edges are never orphaned)
      await tx
        .prepare(
          `UPDATE entities
           SET merged_to_entity_id = ?,
               merged_at           = ?
           WHERE id = ? AND user_id = ?`
        )
        .run(toEntityId, merged_at, fromEntityId, userId);

      // 8. Audit record
      await tx
        .prepare(
          `INSERT INTO entity_merges
             (id, user_id, from_entity_id, to_entity_id, reason, merged_by, observations_rewritten, created_at, inverse_payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          merge_id,
          userId,
          fromEntityId,
          toEntityId,
          mergeReason ?? null,
          mergedBy,
          observations_moved,
          merged_at,
          JSON.stringify(inverse)
        );

      // 9. Delete entity_snapshots for the merged-away entity
      await tx
        .prepare(
          `DELETE FROM entity_snapshots
           WHERE entity_id = ? AND user_id = ?`
        )
        .run(fromEntityId, userId);

      return { observations_moved, relationships_repointed: repointed.length };
    }
  );

  // --- Post-mutation side effects (events — outside transaction intentionally) ---

  const fromType = (fromEntity as { entity_type: string }).entity_type;
  const toType = (toEntity as { entity_type: string }).entity_type;
  emitEntityLifecycle({
    user_id: userId,
    entity_id: fromEntityId,
    entity_type: fromType,
    event_type: "entity.merged",
    timestamp: merged_at,
  });
  emitEntitySnapshotChange({
    user_id: userId,
    entity_id: toEntityId,
    entity_type: toType,
    event_type: "entity.updated",
    timestamp: merged_at,
  });

  return { ...result, merge_id, merged_at };
}

export class MergeNotReversibleError extends Error {}

/** Restore exactly the rows captured by one merge, refusing legacy or stale records. */
export async function reverseEntityMerge(params: {
  mergeId: string;
  userId: string;
}): Promise<void> {
  const { mergeId, userId } = params;
  const sqliteDb = await getDb();
  const reversed = await sqliteDb.transaction(async (tx) => {
    const merge = (await tx
      .prepare("SELECT * FROM entity_merges WHERE id = ? AND user_id = ?")
      .get(mergeId, userId)) as
      | {
          from_entity_id: string;
          to_entity_id: string;
          inverse_payload: string | null;
          reversed_at: string | null;
          observations_rewritten: number;
        }
      | undefined;
    if (!merge) throw new MergeNotReversibleError("Merge not found");
    if (merge.reversed_at) throw new MergeNotReversibleError("Merge already reversed");
    const inverse = parseInverse(
      merge.inverse_payload,
      userId,
      merge.from_entity_id,
      merge.observations_rewritten
    );
    const source = (await tx
      .prepare("SELECT merged_to_entity_id, entity_type FROM entities WHERE id = ? AND user_id = ?")
      .get(merge.from_entity_id, userId)) as
      | { merged_to_entity_id: string | null; entity_type: string }
      | undefined;
    if (!source || source.merged_to_entity_id !== merge.to_entity_id) {
      throw new MergeNotReversibleError("Merge state has changed");
    }
    const laterMerge = await tx
      .prepare(
        "SELECT id FROM entity_merges WHERE from_entity_id = ? AND user_id = ? AND reversed_at IS NULL LIMIT 1"
      )
      .get(merge.to_entity_id, userId);
    if (laterMerge) throw new MergeNotReversibleError("Merge target was subsequently merged");
    const target = (await tx
      .prepare("SELECT entity_type FROM entities WHERE id = ? AND user_id = ?")
      .get(merge.to_entity_id, userId)) as { entity_type: string } | undefined;
    if (!target) throw new MergeNotReversibleError("Merge target is missing");

    for (const id of inverse.observation_ids) {
      const changed = await tx
        .prepare(
          "UPDATE observations SET entity_id = ? WHERE id = ? AND entity_id = ? AND user_id = ?"
        )
        .run(merge.from_entity_id, id, merge.to_entity_id, userId);
      if (changed.changes !== 1) throw new MergeNotReversibleError("Moved observation changed");
    }
    const touchedRelationshipKeys = new Set<string>();
    for (const id of inverse.repointed_ids) {
      const original = inverse.relationship_rows.find((row) => row.id === id)!;
      const expectedSource =
        original.source_entity_id === merge.from_entity_id
          ? merge.to_entity_id
          : original.source_entity_id;
      const expectedTarget =
        original.target_entity_id === merge.from_entity_id
          ? merge.to_entity_id
          : original.target_entity_id;
      const current = (await tx
        .prepare(
          "SELECT * FROM relationship_observations WHERE id = ? AND user_id = ?"
        )
        .get(id, userId)) as StoredRow | undefined;
      const expected = {
        ...original,
        source_entity_id: expectedSource,
        target_entity_id: expectedTarget,
        relationship_key: `${original.relationship_type}:${expectedSource}:${expectedTarget}`,
      };
      if (
        !current ||
        Object.keys(current).length !== Object.keys(expected).length ||
        Object.entries(expected).some(([column, value]) => current[column] !== value)
      ) {
        throw new MergeNotReversibleError("Repointed relationship changed");
      }
      touchedRelationshipKeys.add(current.relationship_key as string);
      const changed = await tx
        .prepare("DELETE FROM relationship_observations WHERE id = ? AND user_id = ?")
        .run(id, userId);
      if (changed.changes !== 1) {
        throw new MergeNotReversibleError("Repointed relationship changed");
      }
    }
    for (const id of inverse.deleted_ids) {
      const existing = await tx
        .prepare("SELECT id FROM relationship_observations WHERE id = ? AND user_id = ?")
        .get(id, userId);
      if (existing) throw new MergeNotReversibleError("Deleted relationship id was reused");
    }
    for (const row of inverse.relationship_rows) {
      await restoreRow(tx, "relationship_observations", row);
      touchedRelationshipKeys.add(row.relationship_key as string);
    }
    const restored = await tx
      .prepare(
        `UPDATE entities SET merged_to_entity_id = NULL, merged_at = NULL
       WHERE id = ? AND user_id = ? AND merged_to_entity_id = ?`
      )
      .run(merge.from_entity_id, userId, merge.to_entity_id);
    if (restored.changes !== 1) throw new MergeNotReversibleError("Merge state has changed");
    // The captured snapshot rows predate any writes made after the merge.
    // Rebuild every affected projection from its current observations instead.
    await recomputeEntitySnapshot(sqliteDb, merge.to_entity_id);
    await recomputeEntitySnapshot(sqliteDb, merge.from_entity_id);
    for (const key of [...touchedRelationshipKeys].sort()) {
      await recomputeRelationshipSnapshot(sqliteDb, key);
    }
    const reversedAt = new Date().toISOString();
    const auditChange = await tx
      .prepare(
        "UPDATE entity_merges SET reversed_at = ? WHERE id = ? AND user_id = ? AND reversed_at IS NULL"
      )
      .run(reversedAt, mergeId, userId);
    if (auditChange.changes !== 1) {
      throw new MergeNotReversibleError("Merge reversal was not recorded");
    }
    return {
      sourceId: merge.from_entity_id,
      targetId: merge.to_entity_id,
      sourceType: source.entity_type,
      targetType: target.entity_type,
      reversedAt,
    };
  });
  emitEntityLifecycle({
    user_id: userId,
    entity_id: reversed.sourceId,
    entity_type: reversed.sourceType,
    event_type: "entity.restored",
    timestamp: reversed.reversedAt,
  });
  emitEntitySnapshotChange({
    user_id: userId,
    entity_id: reversed.targetId,
    entity_type: reversed.targetType,
    event_type: "entity.updated",
    timestamp: reversed.reversedAt,
  });
}

export class EntityNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EntityNotFoundError";
  }
}

export class EntityAlreadyMergedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EntityAlreadyMergedError";
  }
}
