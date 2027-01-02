import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "js-yaml";

type Spec = {
  components: {
    schemas: {
      ErrorEnvelope: {
        properties: { details: { properties?: { hint?: { type?: string } } } };
      };
    };
  };
};

describe("error envelope contract", () => {
  it("declares the hint a refusal can carry in details", () => {
    const spec = yaml.load(readFileSync(path.join(process.cwd(), "openapi.yaml"), "utf8")) as Spec;
    expect(spec.components.schemas.ErrorEnvelope.properties.details.properties?.hint?.type).toBe(
      "string"
    );
  });
});
