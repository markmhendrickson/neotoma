/**
 * Test helper for scoped read sign-in: stand in for the reviewed, per-type
 * `scoped_safe` classification that no shipped schema carries yet.
 *
 * `markScopedSafe(spec)` makes the live schema of each type in `spec` mark
 * exactly the listed fields `scoped_safe: true`; every other declared field of
 * that type stays unclassified (unsafe). Pass `"*"` to mark every declared
 * field, which leaves the grant's own safe-field set as the only narrowing.
 * Call the returned function to restore the real registry.
 */
import { vi } from "vitest";

import { ENTITY_SCHEMAS } from "../../src/services/schema_definitions.js";
import { schemaRegistry } from "../../src/services/schema_registry.js";

export type SafeSpec = Record<string, string[] | "*">;

export function markScopedSafe(spec: SafeSpec): () => void {
  // A second call replaces an earlier mark rather than stacking on it.
  if (vi.isMockFunction(schemaRegistry.loadActiveSchema)) {
    (schemaRegistry.loadActiveSchema as unknown as { mockRestore: () => void }).mockRestore();
  }
  const original = schemaRegistry.loadActiveSchema.bind(schemaRegistry);
  const spy = vi
    .spyOn(schemaRegistry, "loadActiveSchema")
    .mockImplementation(async (type: string, userId?: string) => {
      const real = await original(type, userId);
      const wanted = spec[type];
      if (!wanted) return real;
      const base =
        (real as { schema_definition?: unknown } | null)?.schema_definition ??
        ENTITY_SCHEMAS[type]?.schema_definition;
      if (!base) return real;
      const definition = base as { fields?: Record<string, Record<string, unknown>> };
      const fields: Record<string, Record<string, unknown>> = {};
      for (const [name, field] of Object.entries(definition.fields ?? {})) {
        const { scoped_safe: _dropped, ...unclassified } = field;
        fields[name] =
          wanted === "*" || wanted.includes(name) ? { ...field, scoped_safe: true } : unclassified;
      }
      return { ...(real ?? {}), schema_definition: { ...definition, fields } } as never;
    });
  return () => spy.mockRestore();
}
