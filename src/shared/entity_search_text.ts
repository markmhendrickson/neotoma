/**
 * Lexical search haystack for one entity: canonical_name + snapshot + raw
 * fragment text, normalized with `normalizeSearchText`.
 *
 * Shared by lexical search (`entity_handlers.ts`) and the snapshot writers that
 * store the same text in `entity_snapshots.search_text`, so the stored value and
 * the value search would build can never drift apart. A NULL `search_text`
 * means "build it the old way"; see `refreshEntitySearchText` in
 * `src/repositories/sqlite/local_db_adapter.ts` for the write-time fill.
 */
import { db } from "../db.js";
import {
  SECRET_FIELD_NAMES,
  collectWithheldValues,
  mayMentionSecretName,
  nameHoldsValue,
  withholdSecretFields,
} from "../services/secret_fields.js";
import { normalizeSearchText } from "./search_normalization.js";

function stringifyAll(snapshot: unknown): string {
  if (typeof snapshot === "string") {
    return snapshot;
  }
  if (snapshot == null) {
    return "";
  }
  try {
    return JSON.stringify(snapshot);
  } catch {
    return "";
  }
}

/** Snapshot text for matching and storing: secret fields are left out. */
export function stringifySnapshot(snapshot: unknown): string {
  const text = stringifyAll(snapshot);
  if (!mayMentionSecretName(text)) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  const cleaned = withholdSecretFields(parsed, { entityData: true });
  return cleaned === parsed ? text : JSON.stringify(cleaned);
}

/**
 * `canonicalName` for matching: empty when it contains the value of a withheld
 * field found in `data`.
 */
export function searchableName(canonicalName: string, data: unknown): string {
  return nameHoldsValue(canonicalName, collectWithheldValues(data)) ? "" : canonicalName;
}

/** Canonical lexical haystack: canonical_name + snapshot + optional raw_fragments text. */
export function buildEntityLexicalSearchText(
  canonicalName: string,
  snapshot: unknown,
  rawFragmentText?: string
): string {
  return buildEntityLexicalSearchTextFromNormalized(
    normalizeSearchText(searchableName(canonicalName, snapshot)),
    normalizeSearchText(stringifySnapshot(snapshot)),
    rawFragmentText
  );
}

/**
 * The text rows written before secret fields were left out may hold. Only for
 * validating a stored value; never for matching or writing.
 */
export function buildUnfilteredEntityLexicalSearchText(
  canonicalName: string,
  snapshot: unknown,
  rows: Array<{ fragment_key: string; fragment_value: unknown }>
): string {
  const fragmentText = rows
    .map((row) =>
      `${row.fragment_key} ${
        row.fragment_value != null && typeof row.fragment_value !== "object"
          ? String(row.fragment_value)
          : stringifyAll(row.fragment_value)
      }`.trim()
    )
    .filter(Boolean)
    .join(" ");
  return buildEntityLexicalSearchTextFromNormalized(
    normalizeSearchText(canonicalName),
    normalizeSearchText(stringifyAll(snapshot)),
    fragmentText
  );
}

/**
 * Variant of `buildEntityLexicalSearchText` that takes canonical_name and
 * snapshot text already normalized, so callers that also score against those
 * parts stringify and clean each snapshot once.
 */
export function buildEntityLexicalSearchTextFromNormalized(
  normalizedCanonical: string,
  normalizedSnapshot: string,
  rawFragmentText?: string
): string {
  const normalizedFragments = normalizeSearchText(rawFragmentText ?? "");
  return `${normalizedCanonical} ${normalizedSnapshot} ${normalizedFragments}`.trim();
}

/** JSON text kept as a string: its secret fields are left out, as for an object. */
function withholdJsonText(text: string): string {
  const lead = text.trimStart()[0];
  if (lead !== "{" && lead !== "[") return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (!parsed || typeof parsed !== "object") return text;
  const cleaned = withholdSecretFields(parsed, { entityData: true });
  return cleaned === parsed ? text : JSON.stringify(cleaned);
}

/**
 * Text form of a raw_fragments value for the lexical haystack. The db adapter
 * parses JSON columns, so object and array values arrive as objects; serialise
 * them so their content is searchable rather than "[object Object]".
 */
function rawFragmentValueText(value: unknown): string {
  if (value == null) {
    return "";
  }
  if (typeof value === "string") {
    return withholdJsonText(value);
  }
  if (typeof value === "object") {
    return stringifySnapshot(value);
  }
  return String(value);
}

/** One fragment's contribution to the haystack ("" when it adds nothing). */
export function rawFragmentPieceText(fragmentKey: string, fragmentValue: unknown): string {
  if (SECRET_FIELD_NAMES.has(fragmentKey)) return "";
  return `${fragmentKey} ${rawFragmentValueText(fragmentValue)}`.trim();
}

/** Join fragment pieces in row order, skipping empty ones. */
export function joinRawFragmentPieces(
  rows: Array<{ fragment_key: string; fragment_value: unknown }>
): string | undefined {
  let text: string | undefined;
  for (const row of rows) {
    const piece = rawFragmentPieceText(row.fragment_key, row.fragment_value);
    if (!piece) continue;
    text = text ? `${text} ${piece}` : piece;
  }
  return text;
}

export async function loadRawFragmentTextByEntityId(
  entityIds: string[]
): Promise<Map<string, string>> {
  const fragmentTextByEntityId = new Map<string, string>();
  if (entityIds.length === 0) {
    return fragmentTextByEntityId;
  }

  const chunkSize = 500;
  for (let i = 0; i < entityIds.length; i += chunkSize) {
    const chunk = entityIds.slice(i, i + chunkSize);
    const { data, error } = await db
      .from("raw_fragments")
      .select("entity_id, fragment_key, fragment_value")
      .in("entity_id", chunk);

    if (error) {
      throw new Error(`Failed lexical raw_fragments query: ${error.message}`);
    }

    for (const row of (data ?? []) as Array<{
      entity_id: string | null;
      fragment_key: string;
      fragment_value: unknown;
    }>) {
      if (!row.entity_id) {
        continue;
      }
      const piece = rawFragmentPieceText(row.fragment_key, row.fragment_value);
      if (!piece) {
        continue;
      }
      const existing = fragmentTextByEntityId.get(row.entity_id);
      fragmentTextByEntityId.set(row.entity_id, existing ? `${existing} ${piece}` : piece);
    }
  }

  return fragmentTextByEntityId;
}
