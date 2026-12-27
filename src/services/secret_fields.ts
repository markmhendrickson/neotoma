/**
 * Signing secrets are shown once when created and are not returned by later
 * reads.
 *
 * The walk is applied by the shared response builders and the canonical
 * renderers. A read surface that writes raw bytes or text (`res.send`,
 * `res.write`, a hand-built MCP content block, a direct database read) is not
 * covered by them and has to call it itself.
 *
 * Matching is by field name only, on every entity type: the types listed in
 * `SECRET_FIELDS` say where the names come from. Stored values are never
 * changed, and internal code that needs a secret (for example delivery
 * signing) reads storage directly.
 */

/** Secret-bearing fields by entity type. */
export const SECRET_FIELDS: Readonly<Record<string, readonly string[]>> = {
  subscription: ["webhook_secret"],
  peer_config: ["shared_secret"],
};

/** Union of every secret field name. Matching is by name, at any depth. */
export const SECRET_FIELD_NAMES: ReadonlySet<string> = new Set(Object.values(SECRET_FIELDS).flat());

/** Keys whose subtree holds entity data. */
const ENTITY_DATA_KEYS: ReadonlySet<string> = new Set([
  "fields",
  "raw_fragments",
  "provenance",
  "observations",
  "properties",
  "entity_data",
]);

/**
 * Keys that hold type definitions. A field name there is part of the type, so
 * it stays listed. Ignored inside entity data.
 */
const SCHEMA_DEFINITION_KEYS: ReadonlySet<string> = new Set([
  "schema_definition",
  "reducer_config",
  "field_summary",
]);

function holdsEntityData(key: string): boolean {
  return ENTITY_DATA_KEYS.has(key) || /snapshot/i.test(key);
}

/** True when `field` (optionally `snapshot.`-prefixed or dotted) names a secret. */
export function isSecretFieldName(field: string): boolean {
  return field
    .toLowerCase()
    .split(".")
    .some((segment) => SECRET_FIELD_NAMES.has(segment));
}

/** What a caller can do instead, returned with the refusal. */
export const SECRET_FIELD_QUERY_HINT =
  "Query on another field, such as subscription_id or peer_id. The secret is returned only when the record is created.";

/** A secret field was named in a filter, sort or match. */
export class SecretFieldQueryError extends Error {
  readonly field: string;
  constructor(field: string) {
    super(
      `Field "${field}" is not filterable: signing secrets cannot be used to filter, sort or match.`
    );
    this.name = "SecretFieldQueryError";
    this.field = field;
  }
}

export function assertFilterableFields(fields: ReadonlyArray<string | null | undefined>): void {
  for (const field of fields) {
    if (field && isSecretFieldName(field)) throw new SecretFieldQueryError(field);
  }
}

/** Preconditions in a correction transaction compare against stored values. */
export function assertFilterablePreconditions(body: unknown): void {
  const entities = (body as { entities?: unknown } | null | undefined)?.entities;
  if (!Array.isArray(entities)) return;
  for (const entry of entities) {
    const expected = (entry as { expected_snapshot?: unknown } | null)?.expected_snapshot;
    if (expected && typeof expected === "object") assertFilterableFields(Object.keys(expected));
  }
}

/** Keys that name a field in a `{ <field key>: name, <value key>: v }` row. */
const FIELD_NAME_KEYS = ["field", "field_name", "fragment_key", "key"] as const;

/** Keys that carry the value in such a row. */
const FIELD_VALUE_KEYS: ReadonlySet<string> = new Set([
  "value",
  "new_value",
  "old_value",
  "previous_value",
  "observed_value",
  "fragment_value",
  "canonical_value",
  "base_value",
  "disk_value",
  "sample_values",
]);

/** Keys under which storage paths may hand back a JSON-encoded string. */
const JSON_STRING_KEYS: ReadonlySet<string> = new Set([
  "provenance",
  "fields",
  "value",
  "snapshot",
]);

/** True for a `{ field: <secret name>, value: ... }` style row. */
export function isSecretRow(record: Record<string, unknown>): boolean {
  return FIELD_NAME_KEYS.some((nameKey) => {
    const name = record[nameKey];
    return typeof name === "string" && SECRET_FIELD_NAMES.has(name);
  });
}

/** True for a key that carries the value in such a row. */
export function isSecretRowValueKey(key: string): boolean {
  return FIELD_VALUE_KEYS.has(key);
}

export function mentionsSecretName(value: string): boolean {
  for (const name of SECRET_FIELD_NAMES) {
    if (value.includes(name)) return true;
  }
  return false;
}

function isJsonContainer(text: string): unknown {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function walkJsonString(text: string, inData: boolean): string {
  if (!mentionsSecretName(text)) return text;
  const parsed = isJsonContainer(text);
  if (parsed === undefined) return text;
  const cleaned = walk(parsed, inData);
  return cleaned === parsed ? text : JSON.stringify(cleaned);
}

/** Returns `value` itself when nothing had to be removed. */
function walk(value: unknown, inData: boolean): unknown {
  if (Array.isArray(value)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const next = walk(value[i], inData);
      if (next !== value[i]) out ??= value.slice();
      if (out) out[i] = next;
    }
    return out ?? value;
  }
  if (!value || typeof value !== "object") return value;
  if (value instanceof Date || Buffer.isBuffer(value)) return value;
  const toJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJson === "function") {
    const json = toJson.call(value) as unknown;
    const cleaned = walk(json, inData);
    return cleaned === json ? value : cleaned;
  }

  const record = value as Record<string, unknown>;
  const namesSecretField = isSecretRow(record);

  const keys = Object.keys(record);
  let entries: Array<[string, unknown]> | undefined;
  const changeFrom = (index: number): Array<[string, unknown]> =>
    keys.slice(0, index).map((key): [string, unknown] => [key, record[key]]);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const child = record[key];
    if (SECRET_FIELD_NAMES.has(key) || (namesSecretField && FIELD_VALUE_KEYS.has(key))) {
      entries ??= changeFrom(i);
      continue;
    }
    let next = child;
    if (inData || !SCHEMA_DEFINITION_KEYS.has(key)) {
      const childInData = inData || holdsEntityData(key);
      next =
        typeof child === "string" && JSON_STRING_KEYS.has(key)
          ? walkJsonString(child, childInData)
          : walk(child, childInData);
    }
    if (next !== child) entries ??= changeFrom(i);
    entries?.push([key, next]);
  }
  return entries ? Object.fromEntries(entries) : value;
}

/**
 * Return `value` without any secret field, at any depth. The input is never
 * mutated; it is returned as-is when there is nothing to remove. Pass
 * `entityData` when `value` is itself a snapshot or other entity data.
 */
export function withholdSecretFields<T>(value: T, options: { entityData?: boolean } = {}): T {
  return walk(value, options.entityData === true) as T;
}

/**
 * True for a source the server serialized itself from a structured store, as
 * opposed to a file a caller uploaded.
 */
export function isStructuredStoreSource(provenance: unknown): boolean {
  const record = typeof provenance === "string" ? isJsonContainer(provenance) : provenance;
  if (!record || typeof record !== "object") return false;
  const { upload_method: method } = record as { upload_method?: unknown };
  if (method === "api_store") return true;
  // MCP file uploads share the method name but carry no source priority.
  return method === "mcp_store" && "source_priority" in record;
}

/**
 * Whether the content of a structured-store source holds a signing secret.
 * Content that cannot be read as JSON or JSON Lines counts as holding one when
 * it mentions a secret field name.
 */
export function structuredSourceHoldsSecrets(buffer: Buffer): boolean {
  const text = buffer.toString("utf-8").replace(/^\uFEFF/, "");
  // A name written with JSON escapes still has to be found.
  if (!mentionsSecretName(text) && !text.includes("\\u")) return false;
  let values: unknown[];
  try {
    const parsed = JSON.parse(text) as unknown;
    values = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    try {
      values = text
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as unknown);
    } catch {
      return mentionsSecretName(text);
    }
  }
  // By name on every type, as reads are: the declared type may be spelled
  // differently from the type the record was stored under.
  return values.some((value) => walk(value, true) !== value);
}
