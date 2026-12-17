import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("agent instructions for the multipart source upload route", () => {
  const rule = readFileSync("docs/developer/mcp/instructions.md", "utf8")
    .split("\n")
    .find((line) => line.startsWith("Multipart source upload:"));

  it("separates a retained source from a combined store", () => {
    expect(rule).toContain("POST /sources/upload");
    expect(rule).toContain("creates no entity and no asset link");
    expect(rule).toContain("one `store` call with `file_content`");
  });
});
