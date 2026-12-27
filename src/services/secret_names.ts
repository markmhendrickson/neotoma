/**
 * Names and aliases against stored values. An output that lists entities by name
 * does not always carry their fields, so the values are read from storage.
 */
import { db } from "../db.js";
import { getDataKey } from "../repositories/sqlite/local_db_adapter.js";
import {
  SECRET_FIELD_NAMES,
  collectWithheldValues,
  holdsNameFields,
  nameHoldsValue,
  withholdNamesHolding,
} from "./secret_fields.js";

const CHUNK_SIZE = 500;
const ENTITY_ID = /\bent_[0-9a-f]{8,}\b/g;

/** Stored values of the withheld fields, per entity that has any. */
export async function loadWithheldValues(
  entityIds: readonly string[]
): Promise<Map<string, Set<string>>> {
  const found = new Map<string, Set<string>>();
  const add = (entityId: unknown, data: unknown): void => {
    if (typeof entityId !== "string") return;
    const values = collectWithheldValues(data, found.get(entityId) ?? new Set<string>());
    if (values.size > 0) found.set(entityId, values);
  };
  // Encrypted columns cannot be narrowed in the query.
  const narrowed = <T extends { or: (conditions: string) => T }>(query: T, column: string): T =>
    getDataKey()
      ? query
      : query.or([...SECRET_FIELD_NAMES].map((name) => `${column}.ilike.%${name}%`).join(","));
  const run = async (query: PromiseLike<{ data: unknown; error: unknown }>) => {
    const { data, error } = await query;
    if (error) throw new Error("Failed to read stored fields for entity names");
    return (data ?? []) as Array<Record<string, unknown>>;
  };

  const ids = [...new Set(entityIds)];
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE);
    const snapshots = db
      .from("entity_snapshots")
      .select("entity_id, snapshot")
      .in("entity_id", chunk);
    for (const row of await run(narrowed(snapshots, "snapshot"))) {
      add(row.entity_id, row.snapshot);
    }
    const observations = db.from("observations").select("entity_id, fields").in("entity_id", chunk);
    for (const row of await run(narrowed(observations, "fields"))) {
      add(row.entity_id, row.fields);
    }
    const fragments = db
      .from("raw_fragments")
      .select("entity_id, fragment_key, fragment_value")
      .in("entity_id", chunk)
      .in("fragment_key", [...SECRET_FIELD_NAMES]);
    for (const row of await run(fragments)) {
      add(row.entity_id, { field: row.fragment_key, value: row.fragment_value });
    }
  }
  return found;
}

/**
 * Return `body` with every entity name and alias that contains a stored withheld
 * value replaced or dropped. `body` itself is returned when nothing changes.
 */
export async function withholdStoredNames<T>(body: T): Promise<T> {
  if (!holdsNameFields(body)) return body;
  const ids = JSON.stringify(body, (_key, value) =>
    typeof value === "bigint" ? Number(value) : value
  ).match(ENTITY_ID);
  if (!ids) return body;
  const values = new Set<string>();
  for (const set of (await loadWithheldValues(ids)).values()) {
    for (const value of set) values.add(value);
  }
  return withholdNamesHolding(body, values);
}

/** One entity's name as it may be shown or written to a file name. */
export async function shownEntityName(
  entityId: string,
  entityType: string,
  canonicalName: string,
  snapshot?: unknown
): Promise<string> {
  const values = (await loadWithheldValues([entityId])).get(entityId) ?? new Set<string>();
  collectWithheldValues(snapshot, values);
  if (!nameHoldsValue(canonicalName, values)) return canonicalName;
  return withholdNamesHolding(
    { entity_id: entityId, entity_type: entityType, canonical_name: canonicalName },
    values
  ).canonical_name;
}

/** A local database handle, as the CLI opens it. */
interface LocalReader {
  prepare: (sql: string) => { all: (...args: string[]) => Promise<unknown[]> };
}

/**
 * {@link withholdStoredNames} for rows the CLI reads straight from a local
 * database file. Rows name their entity in `id`.
 */
export async function withholdLocalNames<T extends object>(
  local: LocalReader,
  rows: T[]
): Promise<T[]> {
  const ids = rows.map((row) => String((row as { id?: unknown }).id ?? "")).filter(Boolean);
  const values = new Set<string>();
  const sources = [
    ["entity_snapshots", "snapshot"],
    ["observations", "fields"],
  ] as const;
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(",");
    for (const [table, column] of sources) {
      let found: unknown[];
      try {
        found = await local
          .prepare(`SELECT ${column} AS data FROM ${table} WHERE entity_id IN (${placeholders})`)
          .all(...chunk);
      } catch {
        continue; // Table may not exist in this database.
      }
      for (const row of found as Array<{ data?: unknown }>) {
        // Columns may arrive as JSON text.
        collectWithheldValues({ fields: row.data }, values);
      }
    }
  }
  return withholdNamesHolding(rows, values);
}
