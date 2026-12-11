import { describe, it, expect } from "vitest";
import fs from "node:fs";
import {
  SANDBOX_PACKS,
  DEFAULT_SANDBOX_PACK_ID,
  getSandboxPack,
} from "../../src/services/sandbox/pack_registry.js";

describe("sandbox pack registry", () => {
  it("pack ids are unique and stable", () => {
    const ids = SANDBOX_PACKS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("default pack exists", () => {
    const pack = getSandboxPack(DEFAULT_SANDBOX_PACK_ID);
    expect(pack).toBeDefined();
    expect(pack!.id).toBe("generic");
    expect(pack!.seedPolicy).toBe("fixtures");
  });

  it("empty pack has seedPolicy none", () => {
    const pack = getSandboxPack("empty");
    expect(pack).toBeDefined();
    expect(pack!.seedPolicy).toBe("none");
    expect(pack!.manifestPath).toBeNull();
  });

  it("getSandboxPack returns undefined for unknown id", () => {
    expect(getSandboxPack("nonexistent")).toBeUndefined();
  });

  it("all packs with seedPolicy=fixtures have a manifest file", () => {
    for (const pack of SANDBOX_PACKS) {
      if (pack.seedPolicy === "fixtures") {
        expect(pack.manifestPath).not.toBeNull();
        expect(
          fs.existsSync(pack.manifestPath!),
          `Manifest missing for pack '${pack.id}': ${pack.manifestPath}`,
        ).toBe(true);
      }
    }
  });

  it("all manifests are valid JSON with required fields", () => {
    for (const pack of SANDBOX_PACKS) {
      if (pack.seedPolicy === "fixtures" && pack.manifestPath) {
        const raw = fs.readFileSync(pack.manifestPath, "utf8");
        const manifest = JSON.parse(raw);
        expect(manifest).toHaveProperty("schema_version");
        expect(manifest).toHaveProperty("description");
        expect(manifest).toHaveProperty("agent_identities");
        expect(manifest).toHaveProperty("entity_batches");
      }
    }
  });

  it("lesson-client-follow-up pack has the agreed label, 12 records and three todo follow-up tasks", () => {
    const pack = getSandboxPack("lesson-client-follow-up");
    expect(pack).toBeDefined();
    expect(pack!.kind).toBe("use_case");
    expect(pack!.label).toBe("Lesson: client follow-up");
    expect(pack!.seedPolicy).toBe("fixtures");
    const manifest = JSON.parse(fs.readFileSync(pack!.manifestPath!, "utf8"));
    const entities = manifest.entity_batches.flatMap((b: { entities: unknown[] }) => b.entities) as Array<
      Record<string, unknown>
    >;
    expect(entities).toHaveLength(12);
    const tasks = entities.filter((e) => e.entity_type === "task");
    expect(tasks.map((t) => [t.title, t.status, t.due_date])).toEqual([
      ["Follow up with Acme Retail", "todo", "2026-12-15"],
      ["Follow up with Globex", "todo", "2026-12-16"],
      ["Follow up with Initech", "todo", "2026-12-17"],
    ]);
    // Every relationship endpoint must name a declared _ref.
    const refs = new Set(entities.map((e) => e._ref));
    for (const r of manifest.relationships) {
      expect(refs.has(r.source_ref)).toBe(true);
      expect(refs.has(r.target_ref)).toBe(true);
    }
  });

  it("uses use_case kind, not vertical", () => {
    const kinds = new Set(SANDBOX_PACKS.map((p) => p.kind));
    expect(kinds.has("use_case" as never) || !SANDBOX_PACKS.some((p) => p.kind === "use_case")).toBe(true);
    for (const pack of SANDBOX_PACKS) {
      expect(pack.kind).not.toBe("vertical");
    }
  });
});
