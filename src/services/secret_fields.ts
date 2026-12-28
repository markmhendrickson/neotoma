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

/** Text that reads as a JSON object or array: entity data may hold one under any key. */
const JSON_TEXT = /^\s*[[{"]/;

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

/**
 * Whether JSON text may name a secret field. A name written with JSON escapes
 * (`\u0077ebhook_secret`) does not contain the plain name, so any text that
 * carries a unicode escape has to be parsed before it can be ruled out.
 */
export function mayMentionSecretName(value: string): boolean {
  return mentionsSecretName(value) || value.includes("\\u");
}

/** Layers of JSON-in-JSON text that are read before the rest is withheld. */
const MAX_TEXT_LAYERS = 4;

/** What JSON text holds once its layers are read: a structure, plain text, or text that cannot be read. */
type JsonTextRead = { container: object } | { plain: true } | { unreadable: true };

/**
 * The one reading of JSON text that field removal, value collection and name
 * filtering all use. A JSON string that holds more JSON is read layer by layer
 * up to MAX_TEXT_LAYERS. With `gate` set, a layer that cannot name a signing
 * field is plain text; text that does not parse, or nests deeper than the
 * limit, is unreadable.
 */
function readJsonText(text: string, gate: boolean, layer = 0): JsonTextRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { unreadable: true };
  }
  if (typeof parsed === "string") {
    if (gate && !mayMentionSecretName(parsed)) return { plain: true };
    return layer >= MAX_TEXT_LAYERS ? { unreadable: true } : readJsonText(parsed, gate, layer + 1);
  }
  return parsed && typeof parsed === "object" ? { container: parsed } : { plain: true };
}

function isJsonContainer(text: string): unknown {
  const read = readJsonText(text, false);
  return "container" in read ? read.container : undefined;
}

/**
 * Joins the collected values of a record whose text may name a signing field
 * and cannot be read: no value can be taken from it, so every name that record
 * is judged against is withheld.
 */
export const UNREADABLE_TEXT = "\u0000unreadable-text";

/** Stands in for text that may name a signing field and cannot be inspected. */
const WITHHELD_TEXT = "[withheld]";

/**
 * JSON text with its signing fields left out. Text that is itself a JSON string
 * holding more JSON is read layer by layer. Text that may name a signing field
 * but cannot be read (it does not parse, or it nests deeper than the limit) is
 * withheld whole rather than passed through.
 */
export function withholdJsonText(text: string, inData: boolean): string {
  if (!mayMentionSecretName(text)) return text;
  const read = readJsonText(text, true);
  if ("unreadable" in read) return WITHHELD_TEXT;
  if ("plain" in read) return text;
  const cleaned = walk(read.container, inData);
  return cleaned === read.container ? text : JSON.stringify(cleaned);
}

function walkJsonString(text: string, inData: boolean): string {
  return withholdJsonText(text, inData);
}

/** Returns `value` itself when nothing had to be removed. */
function walk(value: unknown, inData: boolean): unknown {
  if (Array.isArray(value)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      const next =
        inData && typeof item === "string" && JSON_TEXT.test(item)
          ? walkJsonString(item, inData)
          : walk(item, inData);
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
        typeof child === "string" &&
        (JSON_STRING_KEYS.has(key) || (childInData && JSON_TEXT.test(child)))
          ? walkJsonString(child, childInData)
          : walk(child, childInData);
    }
    if (next !== child) entries ??= changeFrom(i);
    entries?.push([key, next]);
  }
  return entries ? Object.fromEntries(entries) : value;
}

// ---------------------------------------------------------------------------
// Names and aliases
//
// A stored canonical name or alias may contain the value of one of the same
// entity's withheld fields. Outputs carry a stand-in in its place.
// ---------------------------------------------------------------------------

/** Keys whose value is an entity name or a list of names. */
const NAME_KEY = /canonical_?name(_[ab])?$|entity_name(_[ab])?$|display_name$|^aliases$/i;

/** Keys that act as a display label for the record they sit in. */
const LABEL_KEY = /^(title|name)$/i;

/**
 * Values shorter than this must equal the whole name, or stand in it as whole
 * words, to count. A shorter one is too common to look for inside a word.
 */
const MIN_CONTAINED_LENGTH = 6;

/**
 * Shortest signing secret a caller may supply. Name matching cannot protect a
 * shorter value from sitting inside a longer name, so one is refused when it is
 * given. One source for the rule and the refusal, so they cannot drift.
 */
export const MIN_SECRET_LENGTH = MIN_CONTAINED_LENGTH;

/** Message for a supplied secret that is too short, or undefined when it is fine or not given. */
export function suppliedSecretError(value: string | undefined): string | undefined {
  const text = value?.trim();
  if (!text || text.length >= MIN_SECRET_LENGTH) return undefined;
  return `must be at least ${MIN_SECRET_LENGTH} characters; omit it to have one generated`;
}

/** Values shorter than this are only judged against the whole name. */
const MIN_WORD_LENGTH = 3;

function words(text: string): string[] {
  return foldForCompare(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** True when the words of `value` appear in `name` as a run of whole words. */
function standsAsWords(name: string, value: string): boolean {
  const have = words(name);
  const want = words(value);
  if (want.length === 0 || want.length > have.length) return false;
  for (let i = 0; i + want.length <= have.length; i++) {
    if (want.every((word, k) => have[i + k] === word)) return true;
  }
  return false;
}

/**
 * Fold text for comparison: Unicode compatibility forms, then full case
 * folding (upper then lower, so "ß" and "SS" meet), then compatibility again.
 */
export function foldForCompare(text: string): string {
  return text.normalize("NFKC").toUpperCase().toLowerCase().normalize("NFKC");
}

/** Compare as names are stored: case, spacing and punctuation do not count. */
function compact(text: string): string {
  return foldForCompare(text).replace(/[^\p{L}\p{N}]/gu, "");
}

/** True when `name` contains one of the `values`. */
export function nameHoldsValue(name: unknown, values: ReadonlySet<string>): boolean {
  if (typeof name !== "string" || values.size === 0) return false;
  if (values.has(UNREADABLE_TEXT)) return true;
  const haystack = compact(name);
  for (const value of values) {
    const needle = compact(value);
    if (!needle) continue;
    if (needle.length >= MIN_CONTAINED_LENGTH ? haystack.includes(needle) : haystack === needle) {
      return true;
    }
    if (needle.length >= MIN_WORD_LENGTH && standsAsWords(name, value)) return true;
  }
  return false;
}

function addStrings(value: unknown, into: Set<string>): void {
  if (typeof value === "string") {
    if (value.trim()) into.add(value);
  } else if (Array.isArray(value)) {
    for (const item of value) addStrings(item, into);
  }
}

/** Values from JSON text; text that may name a signing field but cannot be read marks the set. */
function collectFromText(text: string, into: Set<string>): void {
  const read = readJsonText(text, true);
  if ("unreadable" in read) into.add(UNREADABLE_TEXT);
  else if ("container" in read) collectWithheldValues(read.container, into);
}

/** Gather the string values of every withheld field found in `value`. */
export function collectWithheldValues(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectWithheldValues(item, into);
    return into;
  }
  if (!value || typeof value !== "object") return into;
  if (value instanceof Date || Buffer.isBuffer(value)) return into;
  const toJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJson === "function") return collectWithheldValues(toJson.call(value), into);
  const record = value as Record<string, unknown>;
  const row = isSecretRow(record);
  for (const [key, child] of Object.entries(record)) {
    if (SECRET_FIELD_NAMES.has(key) || (row && FIELD_VALUE_KEYS.has(key))) {
      addStrings(child, into);
    } else if (typeof child === "string" && (JSON_STRING_KEYS.has(key) || JSON_TEXT.test(child))) {
      if (mayMentionSecretName(child)) collectFromText(child, into);
    } else {
      collectWithheldValues(child, into);
    }
  }
  return into;
}

/** An entity id as a record carries it. */
const ENTITY_REF = /^ent_[0-9a-f]{8,}$/;

/** Withheld values per entity, for names that belong to one record. */
export type ValuesByEntity = ReadonlyMap<string, ReadonlySet<string>>;

const NO_VALUES: ReadonlySet<string> = new Set<string>();

function entityRef(value: unknown): string | undefined {
  return typeof value === "string" && ENTITY_REF.test(value) ? value : undefined;
}

/** The entity a record describes, from its own id fields. */
function ownEntityId(record: Record<string, unknown>): string | undefined {
  return entityRef(record.entity_id) ?? entityRef(record.id);
}

/** The entity a `source_` or `target_` key refers to, when the record names one. */
function referredEntityId(record: Record<string, unknown>, key: string): string | undefined {
  const prefix = /^(source|target)_/.exec(key)?.[0];
  return prefix ? entityRef(record[`${prefix}entity_id`]) : undefined;
}

/**
 * Gather the withheld values of `value` for each entity it describes. Values of
 * a field that sits outside any entity record are returned as `loose`.
 */
export function collectWithheldValuesByEntity(value: unknown): {
  byEntity: Map<string, Set<string>>;
  loose: Set<string>;
} {
  const byEntity = new Map<string, Set<string>>();
  const loose = new Set<string>();
  const visit = (node: unknown, underEntity: boolean): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, underEntity);
      return;
    }
    if (!node || typeof node !== "object") return;
    if (node instanceof Date || Buffer.isBuffer(node)) return;
    const toJson = (node as { toJSON?: unknown }).toJSON;
    if (typeof toJson === "function") {
      visit(toJson.call(node), underEntity);
      return;
    }
    const record = node as Record<string, unknown>;
    const id = ownEntityId(record);
    if (id) {
      const set = byEntity.get(id) ?? new Set<string>();
      collectWithheldValues(record, set);
      if (set.size > 0) byEntity.set(id, set);
    } else if (!underEntity) {
      const own = Object.fromEntries(
        Object.entries(record).filter(([, child]) => child === null || typeof child !== "object")
      );
      collectWithheldValues(own, loose);
    }
    for (const child of Object.values(record)) visit(child, underEntity || Boolean(id));
  };
  visit(value, false);
  return { byEntity, loose };
}

/** True when `value` carries an entity name anywhere. */
export function holdsNameFields(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsNameFields);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(
    ([key, child]) => NAME_KEY.test(key) || holdsNameFields(child)
  );
}

/** Neutral stand-in for a name, built from the entity type and a short id. */
export function standInName(entityType: unknown, entityId: unknown): string {
  const type = typeof entityType === "string" && entityType ? entityType : "record";
  const id = typeof entityId === "string" ? entityId.slice(-8) : "";
  return id ? `${type} ${id}` : type;
}

function standInFor(record: Record<string, unknown>, key: string): string {
  const prefix = /^(source|target)_/.exec(key)?.[0] ?? "";
  return standInName(
    record[`${prefix}entity_type`],
    record[`${prefix}entity_id`] ?? (prefix ? undefined : record.id)
  );
}

function scrubAliases(value: unknown, values: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) {
    const kept = value.filter((alias) => !nameHoldsValue(alias, values));
    return kept.length === value.length ? value : kept;
  }
  if (typeof value !== "string") return value;
  const parsed = isJsonContainer(value);
  if (!Array.isArray(parsed)) return nameHoldsValue(value, values) ? "[]" : value;
  const kept = scrubAliases(parsed, values);
  return kept === parsed ? value : JSON.stringify(kept);
}

/**
 * Replace every entity name, and drop every alias, that contains one of the
 * `values`. Returns `value` itself when nothing had to change.
 */
export function withholdNamesHolding<T>(
  value: T,
  values: ReadonlySet<string>,
  byEntity?: ValuesByEntity
): T {
  if (values.size === 0 && !(byEntity && byEntity.size > 0)) return value;
  const scrub = (node: unknown, inherited: ReadonlySet<string>): unknown => {
    // Entity data held as JSON text is read as the structure it encodes, the same way the
    // field walk reads it, so a name inside it is replaced too.
    if (typeof node === "string") {
      const lead = node.trimStart()[0];
      if (lead !== "{" && lead !== "[" && lead !== '"') return node;
      const parsed = isJsonContainer(node);
      if (parsed === undefined) return node;
      const cleaned = scrub(parsed, inherited);
      return cleaned === parsed ? node : JSON.stringify(cleaned);
    }
    if (Array.isArray(node)) {
      const out = node.map((item) => scrub(item, inherited));
      return out.some((item, i) => item !== node[i]) ? out : node;
    }
    if (!node || typeof node !== "object") return node;
    if (node instanceof Date || Buffer.isBuffer(node)) return node;
    const toJson = (node as { toJSON?: unknown }).toJSON;
    if (typeof toJson === "function") {
      const json = toJson.call(node) as unknown;
      const cleaned = scrub(json, inherited);
      return cleaned === json ? node : cleaned;
    }
    const record = node as Record<string, unknown>;
    let changed = false;
    const replaced = new Set<string>();
    // A record's own values apply to its own names, not to its neighbours'.
    const ownId = byEntity ? ownEntityId(record) : undefined;
    const here = ownId ? (byEntity!.get(ownId) ?? NO_VALUES) : inherited;
    const entries = Object.entries(record).map(([key, child]): [string, unknown] => {
      let next: unknown;
      const referred = byEntity ? referredEntityId(record, key) : undefined;
      const use = referred ? (byEntity!.get(referred) ?? NO_VALUES) : here;
      if (key === "aliases") next = scrubAliases(child, use);
      else if ((NAME_KEY.test(key) || LABEL_KEY.test(key)) && typeof child === "string") {
        next = child;
        if (nameHoldsValue(child, use)) {
          replaced.add(child);
          next = standInFor(record, key);
        }
      } else next = scrub(child, here);
      if (next !== child) changed = true;
      return [key, next];
    });
    if (!changed) return node;
    // Titles and labels that repeat a replaced name follow it.
    return Object.fromEntries(
      entries.map(([key, child]) => [
        key,
        typeof child === "string" && replaced.has(child) ? standInFor(record, key) : child,
      ])
    );
  };
  return scrub(value, values) as T;
}

/**
 * Text that holds entity data as JSON, with its signing fields and the names
 * that hold their values left out. Text that may name a signing field but cannot
 * be read is replaced by `unreadable`.
 */
export function withholdSecretFieldsInText(text: string, unreadable = WITHHELD_TEXT): string {
  if (!mayMentionSecretName(text)) return text;
  const read = readJsonText(text, true);
  if ("unreadable" in read) return unreadable;
  if ("plain" in read) return text;
  const cleaned = withholdSecretFields(read.container, { entityData: true });
  return cleaned === read.container ? text : JSON.stringify(cleaned);
}

/**
 * Return `value` without any secret field, at any depth, and without any entity
 * name or alias that contains such a field's value. The input is never mutated;
 * it is returned as-is when there is nothing to remove. Pass `entityData` when
 * `value` is itself a snapshot or other entity data.
 */
export function withholdSecretFields<T>(value: T, options: { entityData?: boolean } = {}): T {
  const cleaned = walk(value, options.entityData === true) as T;
  if (cleaned === value) return cleaned;
  const { byEntity, loose } = collectWithheldValuesByEntity(value);
  return withholdNamesHolding(cleaned, loose, byEntity);
}

/** Upload methods whose bytes are a file the caller supplied. */
const FILE_UPLOAD_METHODS: ReadonlySet<string> = new Set([
  "api_store_unstructured",
  "api_store_reference",
  "mcp_store_reference",
  "cli_upload_local",
]);

/**
 * True for a source recognized as a file a caller uploaded. Anything else,
 * including missing or unreadable provenance, is not one.
 */
export function isFileUploadSource(provenance: unknown): boolean {
  const record = typeof provenance === "string" ? isJsonContainer(provenance) : provenance;
  if (!record || typeof record !== "object") return false;
  const { upload_method: method } = record as { upload_method?: unknown };
  if (typeof method !== "string") return false;
  if (FILE_UPLOAD_METHODS.has(method)) return true;
  // MCP file uploads share a method name with stored records, which carry a
  // source priority.
  return method === "mcp_store" && !("source_priority" in record);
}

/**
 * Whether the content of a source holds a signing secret.
 * Content that cannot be read as JSON or JSON Lines counts as holding one when
 * it mentions a secret field name.
 */
export function structuredSourceHoldsSecrets(buffer: Buffer): boolean {
  const text = buffer.toString("utf-8").replace(/^\uFEFF/, "");
  // A name written with JSON escapes still has to be found.
  if (!mayMentionSecretName(text)) return false;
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
      // Unreadable and it may name a secret field (plainly or with escapes): treated as holding one.
      return true;
    }
  }
  // By name on every type, as reads are: the declared type may be spelled
  // differently from the type the record was stored under.
  return values.some((value) => walk(value, true) !== value);
}
