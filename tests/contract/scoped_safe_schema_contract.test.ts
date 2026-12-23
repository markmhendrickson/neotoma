/**
 * Contract test: the `scoped_safe` field classification is published in the
 * OpenAPI schema surfaces (the entity schema's field definition and the
 * `register_schema` request, which the MCP tool schema is built from) and
 * registration enforces the rule the contract states.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

import { getOpenApiInputSchemaOrThrow } from "../../src/shared/openapi_schema.js";
import { schemaRegistry } from "../../src/services/schema_registry.js";

type Json = Record<string, any>;
const openapi = YAML.parse(
  readFileSync(path.resolve(__dirname, "../../openapi.yaml"), "utf8")
) as Json;

function validate(def: unknown): void {
  (
    schemaRegistry as unknown as { validateSchemaDefinition: (d: unknown, m?: string) => void }
  ).validateSchemaDefinition(def, "register");
}

describe("scoped_safe is a published, typed schema declaration", () => {
  it("is an optional boolean in the entity schema's field definition", () => {
    const field =
      openapi.components.schemas.EntitySchema.properties.schema_definition.properties.fields
        .additionalProperties.properties.scoped_safe;
    expect(field.type).toBe("boolean");
    expect(field.description).toContain("grant's issuance-time safe-field set");
  });

  it("is an optional boolean in the register_schema request and its MCP input schema", () => {
    const fromYaml =
      openapi.paths["/register_schema"].post.requestBody.content["application/json"].schema
        .properties.schema_definition.properties.fields.additionalProperties.properties.scoped_safe;
    expect(fromYaml.type).toBe("boolean");
    const mcp = getOpenApiInputSchemaOrThrow("register_schema") as Json;
    const viaTool =
      mcp.properties.schema_definition.properties.fields.additionalProperties.properties;
    expect(viaTool.scoped_safe.type).toBe("boolean");
    expect(mcp.required).not.toContain("scoped_safe");
  });

  it("registration accepts what the contract allows and rejects what it forbids", () => {
    const base = { identity_opt_out: "heuristic_canonical_name" };
    expect(() =>
      validate({ ...base, fields: { title: { type: "string", scoped_safe: true } } })
    ).not.toThrow();
    expect(() =>
      validate({ ...base, fields: { tags: { type: "array", scoped_safe: true } } })
    ).toThrow("only on string, number, boolean or date");
    expect(() =>
      validate({ ...base, fields: { title: { type: "string", scoped_safe: "yes" } } })
    ).toThrow("must be a boolean");
  });
});
