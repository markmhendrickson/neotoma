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
  withholdSecretFields,
} from "./secret_fields.js";

const CHUNK_SIZE = 500;
const ENTITY_ID = /\bent_[0-9a-f]{8,}\b/g;

/**
 * Stored values of the withheld fields, per entity that has any.
 *
 * `authenticatedUserId` is the caller's own user id, passed by reads that act for
 * one authenticated user: only that user's entities are looked at. A response
 * body that happens to name other records (a shared or guest read) passes none,
 * and each record's rows are then read under its own owner, so a name is still
 * checked against its record's own values and never against another tenant's.
 */
export async function loadWithheldValues(
  entityIds: readonly string[],
  authenticatedUserId?: string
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
      : // A name written with JSON escapes (\u00xx) never appears as plain text, so
        // rows holding any such escape are read too.
        query.or(
          [...SECRET_FIELD_NAMES, "u00"].map((name) => `${column}.ilike.%${name}%`).join(",")
        );
  const run = async (query: PromiseLike<{ data: unknown; error: unknown }>) => {
    const { data, error } = await query;
    if (error) {
      throw Object.assign(new Error("Failed to read stored fields for entity names"), {
        cause: error,
      });
    }
    return (data ?? []) as Array<Record<string, unknown>>;
  };

  const ids = [...new Set(entityIds)];
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE);
    // Stored rows are read under their owner's user id, so one tenant's rows
    // never stand in for another's.
    const owned = new Map<string, string[]>();
    const ownerQuery = db.from("entities").select("id, user_id").in("id", chunk);
    for (const row of await run(
      authenticatedUserId ? ownerQuery.eq("user_id", authenticatedUserId) : ownerQuery
    )) {
      if (typeof row.id !== "string") continue;
      // A row with no owner is read unscoped, as before, rather than skipped.
      const owner = typeof row.user_id === "string" && row.user_id ? row.user_id : "";
      owned.set(owner, [...(owned.get(owner) ?? []), row.id]);
    }
    for (const [owner, group] of owned) {
      // An entity with no recorded owner is read unscoped, as before.
      const scoped = <T extends { eq: (column: string, value: string) => T }>(query: T): T =>
        owner ? query.eq("user_id", owner) : query;
      const snapshots = scoped(
        db.from("entity_snapshots").select("entity_id, snapshot").in("entity_id", group)
      );
      for (const row of await run(narrowed(snapshots, "snapshot"))) {
        add(row.entity_id, row.snapshot);
      }
      const observations = scoped(
        db.from("observations").select("entity_id, fields").in("entity_id", group)
      );
      for (const row of await run(narrowed(observations, "fields"))) {
        add(row.entity_id, row.fields);
      }
      // Fragments are read the way the redactor reads them: a signing-secret key
      // holds a value, and any other key may hold JSON text that names one.
      const named = scoped(
        db
          .from("raw_fragments")
          .select("entity_id, fragment_key, fragment_value")
          .in("entity_id", group)
      ).in("fragment_key", [...SECRET_FIELD_NAMES]);
      for (const row of await run(named)) {
        add(row.entity_id, { field: row.fragment_key, value: row.fragment_value });
      }
      const others = scoped(
        db
          .from("raw_fragments")
          .select("entity_id, fragment_key, fragment_value")
          .in("entity_id", group)
      );
      for (const row of await run(narrowed(others, "fragment_value"))) {
        if (typeof row.fragment_key === "string" && SECRET_FIELD_NAMES.has(row.fragment_key))
          continue;
        add(row.entity_id, { [String(row.fragment_key)]: row.fragment_value });
      }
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
  // Each record's stored values apply to that record's names only, so a name
  // never depends on which other records share its response.
  const byEntity = await loadWithheldValues(ids);
  return withholdNamesHolding(body, new Set<string>(), byEntity);
}

/** Every value a record's withheld fields hold now or held before. */
export async function storedWithheldValues(
  entityId: string,
  snapshot?: unknown
): Promise<Set<string>> {
  const values = new Set<string>((await loadWithheldValues([entityId])).get(entityId) ?? []);
  collectWithheldValues(snapshot, values);
  return values;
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

/**
 * A snapshot ready to be shown or written: without the withheld fields, and
 * without any name, title or alias that contains a value those fields held in
 * this snapshot or in any earlier stored version of the entity.
 */
/**
 * The same view `withholdStoredSnapshot` returns, from values already loaded
 * (one batched lookup for many records, for a rebuild).
 */
export function withholdSnapshotHolding(
  snapshot: Record<string, unknown>,
  stored: ReadonlySet<string> | undefined
): { shown: Record<string, unknown>; values: Set<string> } {
  const values = new Set<string>(stored ?? []);
  collectWithheldValues(snapshot, values);
  return {
    shown: withholdNamesHolding(withholdSecretFields(snapshot, { entityData: true }), values),
    values,
  };
}

export async function withholdStoredSnapshot(
  entityId: string,
  snapshot: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const values = new Set<string>((await loadWithheldValues([entityId])).get(entityId) ?? []);
  collectWithheldValues(snapshot, values);
  return withholdNamesHolding(withholdSecretFields(snapshot, { entityData: true }), values);
}

/** A local database handle, as the CLI opens it. */
interface LocalReader {
  prepare: (sql: string) => { all: (...args: string[]) => Promise<unknown[]> };
}

/** Columns of a stored row that name an entity. */
const ROW_ENTITY_COLUMNS = [
  "id",
  "entity_id",
  "source_entity_id",
  "target_entity_id",
  "from_entity_id",
  "to_entity_id",
] as const;

/** A column as data: JSON objects and arrays arrive as text from a local file. */
function columnData(value: unknown): unknown {
  if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** True when a failed query says this very table does not exist in this database. */
function isMissingTable(error: unknown, table: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    new RegExp(`no such table:\\s*(?:main\\.)?"?${table}"?\\s*$`, "i").test(message) ||
    new RegExp(`relation "?${table}"? does not exist`, "i").test(message)
  );
}

/** Stored values of the withheld fields for `ids`, from a local database. */
async function loadLocalWithheldValues(
  local: LocalReader,
  ids: string[],
  into: Map<string, Set<string>>
): Promise<void> {
  const sources = [
    ["entity_snapshots", "entity_id, snapshot AS data"],
    ["observations", "entity_id, fields AS data"],
    ["raw_fragments", "entity_id, fragment_key, fragment_value AS data"],
  ] as const;
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(",");
    for (const [table, columns] of sources) {
      let found: unknown[];
      try {
        found = await local
          .prepare(`SELECT ${columns} FROM ${table} WHERE entity_id IN (${placeholders})`)
          .all(...chunk);
      } catch (error) {
        // A table this database does not have holds nothing to withhold. Any
        // other failure leaves the withheld values unknown, so the read refuses.
        if (isMissingTable(error, table)) continue;
        throw error;
      }
      for (const row of found as Array<{
        entity_id?: unknown;
        data?: unknown;
        fragment_key?: unknown;
      }>) {
        if (typeof row.entity_id !== "string") continue;
        const data = columnData(row.data);
        const set = into.get(row.entity_id) ?? new Set<string>();
        collectWithheldValues(
          row.fragment_key === undefined ? data : { field: row.fragment_key, value: data },
          set
        );
        if (set.size > 0) into.set(row.entity_id, set);
      }
    }
  }
}

/** Same as `withholdStoredSnapshot`, for a snapshot read from a local database file. */
export async function withholdLocalSnapshot(
  local: LocalReader,
  entityId: string,
  snapshot: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const values = collectWithheldValues(snapshot);
  const stored = new Map<string, Set<string>>();
  await loadLocalWithheldValues(local, [entityId], stored);
  for (const value of stored.get(entityId) ?? []) values.add(value);
  return withholdNamesHolding(withholdSecretFields(snapshot, { entityData: true }), values);
}

/**
 * Rows the CLI reads straight from a local database file, ready to be shown:
 * without the withheld fields, and with any name or alias that contains such a
 * field's value replaced or dropped. Columns that change keep their text form.
 */
export async function withholdLocalRows<T extends object>(
  local: LocalReader,
  rows: T[]
): Promise<T[]> {
  if (rows.length === 0) return rows;
  const parsed = rows.map(
    (row) =>
      Object.fromEntries(
        Object.entries(row).map(([column, value]) => [column, columnData(value)])
      ) as Record<string, unknown>
  );
  const ids = new Set<string>();
  for (const row of parsed) {
    for (const column of ROW_ENTITY_COLUMNS) {
      const id = row[column];
      if (typeof id === "string" && id) ids.add(id);
    }
  }
  const stored = new Map<string, Set<string>>();
  await loadLocalWithheldValues(local, [...ids], stored);
  // Each row is judged by its own values and those of the entities it names.
  const shown = parsed.map((row) => {
    const values = collectWithheldValues(row);
    for (const column of ROW_ENTITY_COLUMNS) {
      const id = row[column];
      if (typeof id !== "string") continue;
      for (const value of stored.get(id) ?? []) values.add(value);
    }
    return withholdNamesHolding(withholdSecretFields(row, { entityData: true }), values);
  });
  return rows.map((row, index) => {
    const before = parsed[index]!;
    const after = shown[index]!;
    if (after === before) return row;
    const original = row as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(after).map(([column, value]) => {
        if (value === before[column]) return [column, original[column]];
        const asText = typeof original[column] === "string" && typeof value !== "string";
        return [column, asText ? JSON.stringify(value) : value];
      })
    ) as T;
  });
}
