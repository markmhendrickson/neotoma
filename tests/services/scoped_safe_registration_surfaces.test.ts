/**
 * `scoped_safe` on schema registration, through both surfaces that expose
 * `register_schema`: the MCP tool handler and the CLI (`neotoma schemas
 * register`, which posts to the HTTP route). On each, a valid declaration is
 * stored and read back from the registry, and an invalid one is refused and
 * stores nothing.
 */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

import { runCli } from "../../src/cli/index.ts";
import { db } from "../../src/db.js";
import { NeotomaServer } from "../../src/server.js";
import { cleanupTestEntityType } from "../helpers/test_schema_helpers.js";

const owner = "00000000-0000-0000-0000-000000000000";
const port = process.env.NEOTOMA_SESSION_DEV_PORT ?? "18099";
const baseUrl = `http://127.0.0.1:${port}`;
const suffix = () => randomUUID().replace(/-/g, "").slice(0, 8);
const created: string[] = [];

function typeName(label: string): string {
  const name = `scoped_safe_${label}_${suffix()}`;
  created.push(name);
  return name;
}

async function storedFields(entityType: string): Promise<Record<string, any> | null> {
  const { data } = await db
    .from("schema_registry")
    .select("schema_definition")
    .eq("entity_type", entityType);
  const row = (data as Array<{ schema_definition: { fields: Record<string, any> } }> | null)?.[0];
  return row ? row.schema_definition.fields : null;
}

async function mcpRegister(entityType: string, fields: Record<string, unknown>) {
  const server = new NeotomaServer();
  (server as any).authenticatedUserId = owner;
  return (server as any).registerSchema({
    entity_type: entityType,
    schema_version: "1.0",
    schema_definition: { fields, identity_opt_out: "heuristic_canonical_name" },
    reducer_config: { merge_policies: {} },
    user_specific: true,
    activate: false,
  });
}

async function cliRegister(entityType: string, fields: Record<string, unknown>) {
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const prevExit = process.exitCode;
  try {
    await runCli([
      "node",
      "neotoma",
      "--json",
      "--api-only",
      "--base-url",
      baseUrl,
      "schemas",
      "register",
      entityType,
      "--fields",
      JSON.stringify(fields),
      "--user-specific",
      "--user-id",
      owner,
    ]);
    return { failed: process.exitCode !== undefined && process.exitCode !== prevExit };
  } catch {
    return { failed: true };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    process.exitCode = prevExit;
  }
}

afterAll(async () => {
  for (const entityType of created) await cleanupTestEntityType(entityType, owner);
});

describe("MCP register_schema with scoped_safe", () => {
  it("stores a valid declaration and reads it back", async () => {
    const entityType = typeName("mcp_ok");
    const result = await mcpRegister(entityType, {
      title: { type: "string", scoped_safe: true },
      tags: { type: "array", scoped_safe: false },
    });
    expect(JSON.parse(result.content[0].text).success).toBe(true);
    const fields = await storedFields(entityType);
    expect(fields?.title.scoped_safe).toBe(true);
    expect(fields?.tags.scoped_safe).toBe(false);
  });

  it.each([
    ["a non-boolean value", { title: { type: "string", scoped_safe: "yes" } }, "must be a boolean"],
    ["an array field", { tags: { type: "array", scoped_safe: true } }, "only on string, number"],
    [
      "an internal field name",
      { source_id: { type: "string", scoped_safe: true } },
      "reference or internal field",
    ],
  ])("refuses %s and stores nothing", async (_label, fields, message) => {
    const entityType = typeName("mcp_bad");
    await expect(mcpRegister(entityType, fields)).rejects.toThrow(message);
    expect(await storedFields(entityType)).toBeNull();
  });
});

describe("CLI schemas register with scoped_safe", () => {
  it("forwards a valid declaration and the registry holds it", async () => {
    const entityType = typeName("cli_ok");
    const outcome = await cliRegister(entityType, { title: { type: "string", scoped_safe: true } });
    expect(outcome.failed).toBe(false);
    const fields = await storedFields(entityType);
    expect(fields?.title.scoped_safe).toBe(true);
  });

  it.each([
    ["a non-boolean value", { title: { type: "string", scoped_safe: "yes" } }],
    ["an array field", { tags: { type: "array", scoped_safe: true } }],
    ["an internal field name", { source_id: { type: "string", scoped_safe: true } }],
  ])("is refused for %s and stores nothing", async (_label, fields) => {
    const entityType = typeName("cli_bad");
    const outcome = await cliRegister(entityType, fields);
    expect(outcome.failed).toBe(true);
    expect(await storedFields(entityType)).toBeNull();
  });
});
