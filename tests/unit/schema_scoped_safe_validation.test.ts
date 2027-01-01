/**
 * Schema registration validates the `scoped_safe` classification: a boolean,
 * and `true` only on a plain, non-reference, non-internal scalar.
 */
import { describe, expect, it } from "vitest";

import { schemaRegistry } from "../../src/services/schema_registry.js";

function definition(fields: Record<string, Record<string, unknown>>, extra = {}) {
  return { fields, identity_opt_out: "heuristic_canonical_name", ...extra };
}

function validate(def: unknown, mode?: "register" | "load"): void {
  (
    schemaRegistry as unknown as { validateSchemaDefinition: (d: unknown, m?: string) => void }
  ).validateSchemaDefinition(def, mode);
}

describe("scoped_safe schema declaration", () => {
  it("accepts true on string, number, boolean and date, and false or absent anywhere", () => {
    expect(() =>
      validate(
        definition({
          a: { type: "string", scoped_safe: true },
          b: { type: "number", scoped_safe: true },
          c: { type: "boolean", scoped_safe: true },
          d: { type: "date", scoped_safe: true },
          e: { type: "array", scoped_safe: false },
          f: { type: "object" },
        })
      )
    ).not.toThrow();
  });

  it.each([
    ["a non-boolean value", { type: "string", scoped_safe: "yes" }, "must be a boolean"],
    ["an array", { type: "array", scoped_safe: true }, "only on string, number, boolean or date"],
    ["an object", { type: "object", scoped_safe: true }, "only on string, number, boolean or date"],
  ])("rejects scoped_safe on %s", (_label, field, message) => {
    expect(() => validate(definition({ x: field }))).toThrow(message);
  });

  it.each(["source_id", "agent_name", "file_ids", "_hidden", "provenance"])(
    "rejects scoped_safe true on the internal field name %s",
    (name) => {
      expect(() => validate(definition({ [name]: { type: "string", scoped_safe: true } }))).toThrow(
        "reference or internal field"
      );
    }
  );

  it("rejects scoped_safe true on a declared reference field", () => {
    expect(() =>
      validate(
        definition(
          { owner: { type: "string", scoped_safe: true } },
          { reference_fields: [{ field: "owner", target_entity_type: "contact" }] }
        )
      )
    ).toThrow("reference or internal field");
  });

  it("does not reject an already stored definition on load", () => {
    expect(() =>
      validate(definition({ x: { type: "array", scoped_safe: true } }), "load")
    ).not.toThrow();
  });
});
