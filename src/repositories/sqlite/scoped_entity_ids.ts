/**
 * SQL for "entity ids the retrieve scope allows", used to narrow list reads
 * before they are counted and paged (see docs/subsystems/auth.md, "Agent
 * grants: retrieve scope"). Pure: no imports, no statement runs here.
 *
 * An entity id qualifies when:
 *   - the entity is not merged away and its type is one of `types`; or
 *   - the entity is merged away, its merge chain reaches an entity with no
 *     merge link within `maxDepth` hops (no cycle, no missing hop), and every
 *     entity on the chain, the id's own row included, has a type in `types`.
 * An empty-string merge link counts as no link (a fixed point), as it does in
 * `resolveAttachmentTarget`. An id with no entity row, an entity of another
 * user, or an entity whose type is NULL does not qualify (fail closed). The
 * chain rule mirrors `resolveAttachmentTarget`, the resolution the entity
 * readers use: at most `maxDepth` entities are walked, so a terminal entity
 * must be reached within `maxDepth - 1` merge links.
 *
 * The result is a parenthesised subquery with its bind values, in placeholder
 * order, for use as `column IN <sql>`.
 */
export function scopedEntityIdsSubquery(
  userId: string,
  types: string[],
  maxDepth: number
): { sql: string; values: unknown[] } {
  if (types.length === 0) return { sql: "(SELECT NULL WHERE 1 = 0)", values: [] };
  const typeList = types.map(() => "?").join(", ");
  const sql = `(
    SELECT a.id FROM entities a
    WHERE a.user_id = ? AND IFNULL(a.merged_to_entity_id, '') = '' AND a.entity_type IN (${typeList})
    UNION
    SELECT walked.origin FROM (
      WITH RECURSIVE walk(origin, nxt, depth, ok) AS (
        SELECT m.id, m.merged_to_entity_id, 0,
               CASE WHEN m.entity_type IN (${typeList}) THEN 1 ELSE 0 END
        FROM entities m
        WHERE m.user_id = ? AND IFNULL(m.merged_to_entity_id, '') <> ''
        UNION ALL
        SELECT w.origin, NULLIF(n.merged_to_entity_id, ''), w.depth + 1,
               CASE WHEN w.ok = 1 AND n.entity_type IN (${typeList}) THEN 1 ELSE 0 END
        FROM walk w
        JOIN entities n ON n.id = w.nxt AND n.user_id = ?
        WHERE w.depth < ?
      )
      SELECT origin, nxt, ok FROM walk
    ) walked
    GROUP BY walked.origin
    HAVING MIN(walked.ok) = 1 AND SUM(CASE WHEN walked.nxt IS NULL THEN 1 ELSE 0 END) = 1
  )`;
  return {
    sql,
    values: [userId, ...types, ...types, userId, ...types, userId, Math.max(0, maxDepth - 1)],
  };
}
