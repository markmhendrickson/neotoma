import { describe, expect, it } from "vitest";

import { validateSearchText } from "../../src/maintenance/entity_lifecycle_migration.js";
import {
  renderEntityMarkdown,
  renderProfileEntity,
  renderRelationshipMarkdown,
} from "../../src/services/canonical_markdown.js";
import { getEntitySearchableText } from "../../src/embeddings.js";
import {
  MIN_SECRET_LENGTH,
  isFileUploadSource,
  nameHoldsValue,
  suppliedSecretError,
  structuredSourceHoldsSecrets,
  withholdSecretFields,
} from "../../src/services/secret_fields.js";
import {
  stringifySnapshot,
  rawFragmentPieceText,
  buildEntityLexicalSearchText,
  buildUnfilteredEntityLexicalSearchText,
  joinRawFragmentPieces,
} from "../../src/shared/entity_search_text.js";
import { normalizeSearchText } from "../../src/shared/search_normalization.js";

const SENTINEL = "sentinel-signing-value-unit";

describe("withholdSecretFields", () => {
  it("removes the field at any depth, in JSON strings and in field rows", () => {
    const input = {
      snapshot: { webhook_secret: SENTINEL, keep: 1 },
      observations: [{ fields: JSON.stringify({ webhook_secret: SENTINEL, keep: 2 }) }],
      rows: [
        { field: "webhook_secret", value: SENTINEL },
        { field_name: "webhook_secret", new_value: SENTINEL, observed_value: SENTINEL },
        { fragment_key: "webhook_secret", fragment_value: SENTINEL },
      ],
    };
    const output = JSON.stringify(withholdSecretFields(input));
    expect(output).not.toContain(SENTINEL);
    expect(output).toContain('"keep":1');
    expect(input.snapshot.webhook_secret).toBe(SENTINEL);
  });

  it("finds a field name written with JSON escapes inside a JSON string", () => {
    const escaped = `{"\\u0077ebhook_secret":"${SENTINEL}","note":"kept"}`;
    const row = { fields: escaped, title: `${SENTINEL} heading` };
    const cleaned = JSON.stringify(withholdSecretFields(row, { entityData: true }));
    expect(cleaned).not.toContain(SENTINEL);
    expect(cleaned).toContain("kept");
    // The same string in the text used for search and for embeddings.
    const snapshot = { fields: escaped };
    expect(buildEntityLexicalSearchText("plain name", snapshot)).not.toContain(SENTINEL);
    expect(getEntitySearchableText("test_record", "plain name", snapshot)).not.toContain(SENTINEL);
    expect(structuredSourceHoldsSecrets(Buffer.from(JSON.stringify({ fields: escaped })))).toBe(
      true
    );
  });

  it("replaces a title or name that repeats the value and keeps unrelated ones", () => {
    const input = {
      entity_type: "subscription",
      id: "ent_0123456789abcdef",
      snapshot: {
        title: `Hook ${SENTINEL}`,
        name: `name ${SENTINEL}`,
        webhook_secret: SENTINEL,
      },
      other: { title: "An unrelated title", name: "An unrelated name" },
    };
    const output = withholdSecretFields(input, { entityData: true });
    expect(JSON.stringify(output)).not.toContain(SENTINEL);
    expect(JSON.stringify(output)).toContain("An unrelated title");
    expect(JSON.stringify(output)).toContain("An unrelated name");
    expect(JSON.stringify(input)).toContain(SENTINEL);
  });

  it("returns the same object when there is nothing to remove", () => {
    const input = {
      webhook_secret_rotated_at: "2026-01-01",
      webhook_secrets_count: 2,
      note: "mentions webhook_secret",
      value: '{ "spaced":   "json", "about": "webhook_secret" }',
      nested: [{ field: "title", value: "x" }, new Date(0)],
    };
    const before = JSON.stringify(input);
    expect(withholdSecretFields(input)).toBe(input);
    expect(JSON.stringify(withholdSecretFields(input))).toBe(before);
  });

  it("recognizes only plain file uploads", () => {
    for (const provenance of [
      { upload_method: "mcp_store" },
      { upload_method: "mcp_store_reference" },
      { upload_method: "api_store_unstructured" },
      { upload_method: "api_store_reference" },
      '{"upload_method":"cli_upload_local"}',
    ]) {
      expect(isFileUploadSource(provenance)).toBe(true);
    }
    for (const provenance of [
      { upload_method: "api_store" },
      { upload_method: "mcp_store", source_priority: 100 },
      { upload_method: "peer_sync" },
      { upload_method: 1 },
      "{not json",
      "",
      {},
      null,
      undefined,
    ]) {
      expect(isFileUploadSource(provenance)).toBe(false);
    }
  });

  it("replaces names and drops aliases that contain a withheld value", () => {
    const id = "ent_0123456789abcdef";
    const input = {
      entity_id: id,
      entity_type: "note",
      canonical_name: `Acme ${SENTINEL.toUpperCase()}`,
      title: `Acme ${SENTINEL.toUpperCase()}`,
      aliases: [`old ${SENTINEL.replace(/-/g, " ")}`, "plain"],
      snapshot: { webhook_secret: SENTINEL },
    };
    const output = withholdSecretFields(input);
    expect(output.canonical_name).toBe("note 89abcdef");
    expect(output.title).toBe("note 89abcdef");
    expect(output.aliases).toEqual(["plain"]);
    expect(input.canonical_name).toContain("Acme");
    // Entity data held as JSON text is read as the structure it encodes.
    const held = withholdSecretFields(
      {
        entity_id: id,
        entity_type: "note",
        snapshot: {
          webhook_secret: SENTINEL,
          payload: JSON.stringify({ canonical_name: `Acme ${SENTINEL}`, note: "kept" }),
        },
      },
      { entityData: false }
    );
    const payload = JSON.parse(held.snapshot.payload as string) as Record<string, string>;
    expect(payload.canonical_name.toLowerCase()).not.toContain(SENTINEL);
    expect(payload.note).toBe("kept");
    expect(nameHoldsValue("abc", new Set(["a"]))).toBe(false);
    // A short value shows up in a name as a whole word, not inside another word.
    expect(nameHoldsValue("Acme tok42 account", new Set(["tok42"]))).toBe(true);
    expect(nameHoldsValue("Acme Tok-42 account", new Set(["tok 42"]))).toBe(true);
    expect(nameHoldsValue("Acme tok421 account", new Set(["tok42"]))).toBe(false);
    expect(nameHoldsValue("Acme a account", new Set(["a"]))).toBe(false);
    // Canonically equivalent spellings count as the same value.
    expect(nameHoldsValue("Acme cafe\u0301 tokenx", new Set(["caf\u00e9 tokenx"]))).toBe(true);
    expect(nameHoldsValue("Acme \uff54\uff4f\uff4b42 account", new Set(["tok42"]))).toBe(true);
    // Full case folding: a spelling that only differs by a case mapping still matches.
    expect(nameHoldsValue("Acme STRASSE-tok99 account", new Set(["stra\u00dfe-tok99"]))).toBe(true);
    expect(nameHoldsValue("Acme stra\u00dfe-tok99 account", new Set(["STRASSE-TOK99"]))).toBe(true);
  });

  it("finds a secret in structured content, including content it cannot parse", () => {
    const record = { entity_type: "subscription", webhook_secret: SENTINEL };
    const holds = (text: string) => structuredSourceHoldsSecrets(Buffer.from(text, "utf-8"));
    expect(holds(JSON.stringify([record]))).toBe(true);
    expect(holds("\uFEFF" + JSON.stringify([record]))).toBe(true);
    expect(holds(`{"title":"x"}\n${JSON.stringify(record)}\n`)).toBe(true);
    expect(holds(JSON.stringify([record]).slice(0, -3))).toBe(true);
    expect(holds(JSON.stringify([record]).replace("webhook_", "webhook\\u005f"))).toBe(true);
    // Cut short so it no longer parses, with the name written using escapes.
    expect(holds(JSON.stringify([record]).replace("webhook_", "webhook\\u005f").slice(0, -3))).toBe(
      true
    );
    expect(holds(JSON.stringify([{ webhook_secret: SENTINEL }]))).toBe(true);
    expect(holds(JSON.stringify([{ entity_type: "Peer Config", shared_secret: SENTINEL }]))).toBe(
      true
    );
    // The declared type does not matter, whatever its spelling.
    for (const entity_type of [
      "note",
      "subscriptions",
      "Subscriptions",
      "peer_configs",
      "PeerConfig",
      "peerConfig",
      "webhook_subscription",
      "peer",
    ]) {
      expect(holds(JSON.stringify([{ entity_type, shared_secret: SENTINEL }])), entity_type).toBe(
        true
      );
    }
    expect(holds(JSON.stringify([{ entity_type: "subscription", title: "x" }]))).toBe(false);
    expect(holds("[ not json")).toBe(false);
    // Readable content is judged by its field names, not by a mention.
    const mention = JSON.stringify({ entity_type: "note", text: "about shared_secret" });
    expect(holds("\uFEFF" + mention)).toBe(false);
    expect(holds(`${mention}\n${mention}\n`)).toBe(false);
  });

  it("covers sample values, serialisable objects and search text", () => {
    const sample = [{ field_name: "webhook_secret", sample_values: [SENTINEL] }];
    expect(JSON.stringify(withholdSecretFields(sample))).not.toContain(SENTINEL);

    const serialisable = { row: { toJSON: () => ({ webhook_secret: SENTINEL, keep: 1 }) } };
    const out = JSON.stringify(withholdSecretFields(serialisable));
    expect(out).toContain('"keep":1');
    expect(out).not.toContain(SENTINEL);

    const embedded = getEntitySearchableText("subscription", "sample", {
      webhook_url: "https://example.com/hook",
      webhook_secret: SENTINEL,
    });
    expect(embedded).toContain("example.com");
    expect(embedded).not.toContain(SENTINEL);

    const text = buildEntityLexicalSearchText(
      "sample",
      { webhook_secret: SENTINEL, title: "kept" },
      joinRawFragmentPieces([
        { fragment_key: "shared_secret", fragment_value: SENTINEL },
        { fragment_key: "nested", fragment_value: { shared_secret: SENTINEL, a: "shown" } },
      ])
    );
    expect(text).toContain("kept");
    expect(text).toContain("shown");
    // Search text is normalised, so compare against the normalised value.
    expect(text).not.toContain(normalizeSearchText(SENTINEL));
  });

  it("applies in the relationship renderer", () => {
    const markdown = renderRelationshipMarkdown({
      relationship_key: "REFERS_TO:ent_a:ent_b",
      relationship_type: "REFERS_TO",
      source_entity_id: "ent_a",
      target_entity_id: "ent_b",
      snapshot: { webhook_secret: SENTINEL, note: "kept" },
    });
    expect(markdown).toContain("kept");
    expect(markdown).not.toContain(SENTINEL);
  });

  it("accepts search text written before and after the field was left out", async () => {
    const snapshot = { webhook_secret: SENTINEL, title: "kept" };
    const rows = [{ fragment_key: "shared_secret", fragment_value: SENTINEL }];
    const tx = {
      prepare: (sql: string) => ({
        get: async () => ({ canonical_name: "sample" }),
        all: async () => (sql.includes("raw_fragments") ? rows : []),
      }),
    } as never;
    const check = (search_text: string) =>
      validateSearchText(tx, {
        entity_id: "ent_x",
        snapshot: JSON.stringify(snapshot),
        search_text,
      });

    const current = buildEntityLexicalSearchText("sample", snapshot, joinRawFragmentPieces(rows));
    const earlier = buildUnfilteredEntityLexicalSearchText("sample", snapshot, rows);
    expect(current).not.toContain(normalizeSearchText(SENTINEL));
    expect(earlier).toContain(normalizeSearchText(SENTINEL));
    await expect(check(current)).resolves.toBeUndefined();
    await expect(check(earlier)).resolves.toBeUndefined();
    await expect(check("something else")).rejects.toThrow();
  });

  it("leaves field names in type definitions, but not inside entity data", () => {
    const definitions = {
      schema_definition: { fields: { webhook_secret: { type: "string" } } },
      reducer_config: { merge_policies: { webhook_secret: { strategy: "last_write" } } },
      field_summary: { webhook_secret: { type: "string" } },
    };
    expect(withholdSecretFields(definitions)).toBe(definitions);
    const data = { snapshot: { schema_definition: { webhook_secret: SENTINEL } } };
    expect(JSON.stringify(withholdSecretFields(data))).not.toContain(SENTINEL);
  });

  it("applies in the markdown renderers", () => {
    const snapshot = { webhook_secret: SENTINEL, webhook_url: "https://example.com/hook" };
    const entity = renderEntityMarkdown(
      { entity_id: "ent_x", entity_type: "subscription", schema_version: "1.0", snapshot },
      []
    );
    const profile = renderProfileEntity(
      snapshot,
      { entity_id: "ent_x", entity_type: "subscription", schema_version: "1.0" },
      { render_mode: "frontmatter_content", frontmatter_fields: ["webhook_secret"] } as never
    );
    expect(entity).toContain("webhook_url");
    expect(entity).not.toContain(SENTINEL);
    expect(profile).not.toContain(SENTINEL);
  });
});

describe("JSON text held under any key of entity data", () => {
  const encoded = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ webhook_secret: SENTINEL, note: "kept", ...extra });

  it("is read as the structure it encodes, whatever the key", () => {
    const input = {
      entity_id: "ent_0123456789abcdef",
      entity_type: "note",
      snapshot: {
        payload: encoded(),
        blob: encoded(),
        list: [encoded(), "plain"],
        nested: { anything: encoded() },
      },
    };
    const output = withholdSecretFields(input);
    const text = JSON.stringify(output);
    expect(text).not.toContain(SENTINEL);
    expect(text).toContain("kept");
    expect(JSON.parse(output.snapshot.blob as string)).toEqual({ note: "kept" });
    expect(output.snapshot.list[1]).toBe("plain");
  });

  it("is left out of the text matched in a search", () => {
    const fragment = rawFragmentPieceText("details", encoded());
    expect(fragment).not.toContain(SENTINEL);
    expect(fragment).toContain("kept");
    const haystack = buildEntityLexicalSearchText("Hook", { payload: encoded() });
    expect(haystack).not.toContain(SENTINEL);
  });
});

describe("JSON text that cannot be read", () => {
  const layered = (n: number) => {
    let text = JSON.stringify({ webhook_secret: SENTINEL, note: "kept" });
    for (let i = 0; i < n; i++) text = JSON.stringify(text);
    return text;
  };

  it("is read through layers of JSON held as a string", () => {
    const output = withholdSecretFields({
      entity_id: "ent_0123456789abcdef",
      snapshot: { payload: layered(1), deeper: layered(2) },
    });
    const text = JSON.stringify(output);
    expect(text).not.toContain(SENTINEL);
    expect(text).toContain("kept");
  });

  it("is withheld whole when it names a signing field and does not parse", () => {
    const broken = `{"webhook_secret": "${SENTINEL}", "note": `;
    const output = withholdSecretFields({
      entity_id: "ent_0123456789abcdef",
      snapshot: { payload: broken, value: broken },
    });
    expect(JSON.stringify(output)).not.toContain(SENTINEL);
    expect(rawFragmentPieceText("details", broken)).not.toContain(SENTINEL);
    expect(rawFragmentPieceText("details", layered(2))).not.toContain(SENTINEL);
  });

  it("is withheld whole when it nests deeper than the limit", () => {
    const output = withholdSecretFields({
      entity_id: "ent_0123456789abcdef",
      snapshot: { payload: layered(8) },
    });
    expect(JSON.stringify(output)).not.toContain(SENTINEL);
  });

  it("leaves ordinary text and unrelated JSON alone", () => {
    const output = withholdSecretFields({
      entity_id: "ent_0123456789abcdef",
      snapshot: { payload: '"just a quoted note"', other: '{"a":1}', plain: "hello" },
    });
    expect(output.snapshot.payload).toBe('"just a quoted note"');
    expect(output.snapshot.other).toBe('{"a":1}');
  });
});

describe("names and search text beside unreadable JSON text", () => {
  const broken = `{"webhook_secret": "${SENTINEL}", "note": `;
  const deep = (() => {
    let text = JSON.stringify({ webhook_secret: SENTINEL });
    for (let i = 0; i < 8; i++) text = JSON.stringify(text);
    return text;
  })();

  it.each([
    ["unparseable text", broken],
    ["over-deep text", deep],
  ])("replaces a name that holds the value when the record has %s", (_label, text) => {
    const output = withholdSecretFields({
      entity_id: "ent_0123456789abcdef",
      entity_type: "note",
      canonical_name: `Hook ${SENTINEL}`,
      aliases: [`alias ${SENTINEL}`],
      snapshot: { payload: text },
    });
    const out = JSON.stringify(output);
    expect(out).not.toContain(SENTINEL);
  });

  it("leaves names alone when the text is readable and does not hold them", () => {
    const output = withholdSecretFields({
      entity_id: "ent_0123456789abcdef",
      entity_type: "note",
      canonical_name: "Plain name",
      snapshot: { payload: JSON.stringify({ webhook_secret: SENTINEL, note: "kept" }) },
    });
    expect((output as { canonical_name: string }).canonical_name).toBe("Plain name");
  });

  it("keeps unreadable snapshot text out of the search text", () => {
    expect(stringifySnapshot(broken)).not.toContain(SENTINEL);
    expect(buildEntityLexicalSearchText("Hook", broken)).not.toContain(SENTINEL);
    let layered = JSON.stringify({ webhook_secret: SENTINEL, note: "kept" });
    layered = JSON.stringify(JSON.stringify(layered));
    expect(stringifySnapshot(layered)).not.toContain(SENTINEL);
  });
});

describe("one traversal for fields, values and names", () => {
  const layers = (value: unknown, n: number) => {
    let text = JSON.stringify(value);
    for (let i = 0; i < n; i++) text = JSON.stringify(text);
    return text;
  };

  it.each([0, 1, 2, 3, 4, 5, 6])("agrees at %i layers of nesting", (n) => {
    const nested = layers(
      { canonical_name: `Hook ${SENTINEL}`, webhook_secret: SENTINEL, note: "kept" },
      n
    );
    const output = withholdSecretFields({
      entity_id: "ent_0123456789abcdef",
      entity_type: "note",
      snapshot: { payload: nested },
    });
    expect(JSON.stringify(output)).not.toContain(SENTINEL);
    expect(rawFragmentPieceText("details", nested)).not.toContain(SENTINEL);
    expect(stringifySnapshot(nested)).not.toContain(SENTINEL);
  });

  it("replaces a name found only inside nested text", () => {
    const nested = layers({ canonical_name: `Hook ${SENTINEL}`, webhook_secret: SENTINEL }, 2);
    const output = withholdSecretFields({
      entity_id: "ent_0123456789abcdef",
      entity_type: "note",
      snapshot: { payload: nested },
    });
    expect(JSON.stringify(output)).not.toContain(SENTINEL);
  });
});

describe("supplied secrets and name matching share one length rule", () => {
  it("refuses a supplied secret shorter than the matching rule protects", () => {
    expect(suppliedSecretError("x".repeat(MIN_SECRET_LENGTH - 1))).toMatch(/at least/);
    expect(suppliedSecretError("x".repeat(MIN_SECRET_LENGTH))).toBeUndefined();
    expect(suppliedSecretError(undefined)).toBeUndefined();
    expect(suppliedSecretError("   ")).toBeUndefined();
  });

  it("protects every secret length it accepts when it sits inside a longer name", () => {
    const value = "q".repeat(MIN_SECRET_LENGTH).replace(/q/g, (_c, i) => "abcdefghij"[i % 10]!);
    expect(nameHoldsValue(`Team${value}north`, new Set([value]))).toBe(true);
  });
});
