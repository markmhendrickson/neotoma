/**
 * Canonical Markdown Mirror Subsystem
 *
 * Filesystem mirror covering the first-class Neotoma data objects:
 *   - entities (one .md per entity)
 *   - relationships (one .md per canonical key)
 *   - sources (one .md per source metadata)
 *   - timeline events (one consolidated .md per day)
 *   - schemas (one .md per entity_type)
 *
 * SQLite remains the sole source of truth. The mirror is a derived,
 * read-only artifact regenerated on write:
 *   - Writes go through `mirrorEntity`, `mirrorRelationship`, etc. which are
 *     guarded by the `mirror.enabled` config and the per-kind `mirror.kinds`
 *     list. Disabled → no-ops.
 *   - Deletes are handled via `removeMirrorEntity`, `removeMirrorRelationship`,
 *     `removeMirrorSource` (sources never bring the raw blob out of SQLite).
 *   - `rebuildMirror(options)` reads from SQLite and regenerates targeted
 *     scope from scratch. `--clean` removes stale files within scope.
 *
 * Determinism:
 *   - Content-hash no-op: if rendered output matches current file content,
 *     the write is skipped. Avoids mtime/git churn.
 *   - Slugs derive from canonical_name with a short id-hash suffix on collision.
 *   - Index pages are regenerated from the DB, not from cumulative state,
 *     so re-runs are stable.
 *
 * CLI surface lives in `src/cli/commands/mirror.ts`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { db } from "../db.js";
import { config } from "../config.js";
import type { NeotomaApiClient } from "../shared/api_client.js";
import { schemaRegistry } from "./schema_registry.js";
import {
  MirrorManifestSession,
  emptySafetyReport,
  relWithin,
  sha256,
  type MirrorSafetyReport,
} from "./mirror_manifest.js";
import { getEntityDisplayName } from "../shared/entity_display_name.js";
import { getRecordDisplaySummary } from "../shared/record_display_summary.js";
import { foldForCompare, withholdSecretFields } from "./secret_fields.js";
import {
  shownEntityName,
  storedWithheldValues,
  withholdStoredNames,
  withholdSnapshotHolding,
  withholdStoredSnapshot,
} from "./secret_names.js";
import {
  renderEntityMarkdown,
  renderRelationshipMarkdown,
  renderSourceMarkdown,
  renderTimelineDayMarkdown,
  renderSchemaMarkdown,
  renderIndexMarkdown,
  renderProfileEntity,
  type RenderEntityInput,
  type RenderRelationshipInput,
  type RenderSourceInput,
  type RenderTimelineEventInput,
  type RenderSchemaInput,
} from "./canonical_markdown.js";
import { isEmbeddedMode, runtimeEnv, userStateDir } from "../config_embedded.js";

// ============================================================================
// Config
// ============================================================================

export type MirrorKind = "entities" | "relationships" | "sources" | "timeline" | "schemas";

export const ALL_MIRROR_KINDS: MirrorKind[] = [
  "entities",
  "relationships",
  "sources",
  "timeline",
  "schemas",
];

/**
 * A mirror profile describes a selective, filtered output path for a specific
 * entity_type. Only entities whose snapshot fields satisfy `filter` are written
 * to `output_path`. This prevents personal or cross-project entities from
 * leaking into a git-tracked directory.
 *
 * Safety rule: `allow_git_commit` must be explicitly set to `true` whenever
 * `output_path` is inside a git repository. The rebuild path warns (or errors
 * under `--strict`) when this flag is absent for a git-tracked path.
 */
export interface MirrorProfile {
  /** Unique identifier for this profile, e.g. "neotoma-plans". */
  id: string;
  /** Entity type to match, e.g. "plan". */
  entity_type: string;
  /**
   * Snapshot field equality filter. All entries must match.
   * String value: exact equality. Array value: entity field must equal one of the values.
   * e.g. { repository_name: "neotoma" }
   */
  filter: Record<string, string | string[]>;
  /**
   * Absolute or repo-relative output directory.
   * Files are written as `<output_path>/<slug>.md`.
   */
  output_path: string;
  /**
   * Fields to omit from the rendered markdown. Useful for stripping internal
   * or verbose fields (e.g. "repository_root", "user_id").
   */
  exclude_fields?: string[];
  /**
   * If set, only these snapshot fields are rendered. Mutually exclusive with
   * `exclude_fields`; if both are set, `include_fields` takes precedence.
   */
  include_fields?: string[];
  /**
   * Filename template. Defaults to `{slug}.md`.
   * Supported tokens: {slug}, {entity_id}, {canonical_name}.
   */
  filename_template?: string;
  /**
   * Whether to generate an `index.md` in `output_path` listing all matched
   * entities. Defaults to `true`.
   */
  index_enabled?: boolean;
  /**
   * Explicit opt-in required when `output_path` is inside a git repository.
   * The rebuild warns (or errors with `--strict`) when this is absent and the
   * path is git-tracked.
   */
  allow_git_commit?: boolean;
  /**
   * Controls how the entity is rendered to disk.
   * - "entity" (default): full Neotoma entity markdown via renderEntityMarkdown
   * - "frontmatter_content": YAML frontmatter (selected fields) + markdown body
   * - "content_only": bare markdown body from a single snapshot field
   */
  render_mode?: "entity" | "frontmatter_content" | "content_only";
  /**
   * For render_mode "frontmatter_content": which snapshot fields to include in
   * the YAML frontmatter block. If omitted, all scalar snapshot fields are used.
   */
  frontmatter_fields?: string[];
  /**
   * For render_mode "frontmatter_content" and "content_only": which snapshot
   * field to use as the markdown body. Defaults to "content".
   */
  content_field?: string;
  /**
   * Opt-in to disk-to-entity write-back via `neotoma mirror push`.
   * Default: false (one-way Neotoma→disk mirror).
   *
   * When true, `neotoma mirror push <profile>` parses edited on-disk files
   * back into their editable snapshot fields and calls `POST /correct` for
   * each changed field (3-way diff: base, on-disk, canonical).
   * Use `--check` / `--dry-run` to preview without applying.
   *
   * Safety constraints:
   *   - Managed regions (frontmatter system fields, DO NOT EDIT header) are
   *     never round-tripped back.
   *   - Both-sides-changed produces a conflict error instead of overwriting.
   *   - Never deletes canonical data.
   */
  allow_disk_writeback?: boolean;
}

export interface MirrorConfig {
  enabled: boolean;
  /** Absolute filesystem path. Defaults to `<dataDir>/mirror`. */
  path: string;
  kinds: MirrorKind[];
  /** Phase 3: optional git history. */
  git_enabled: boolean;
  memory_export: {
    enabled: boolean;
    path: string;
    limit_lines: number;
  };
  /**
   * Optional list of selective output profiles. Each profile writes a filtered
   * subset of entities of a given type to a dedicated directory, independent of
   * the main mirror path. Profiles are processed in addition to (not instead of)
   * the regular mirror when `kinds` includes "entities".
   */
  profiles?: MirrorProfile[];
}

/**
 * Directory of the user-level config file, or null when there is none to use. Standard
 * mode needs a `HOME`/`USERPROFILE` value (no home variable: no config), as before;
 * embedded mode uses the explicit data directory.
 */
function mirrorConfigDir(): string | null {
  if (isEmbeddedMode()) return userStateDir();
  // home-read-ok: standard mode only (embedded mode returned above)
  const home = runtimeEnv().HOME || runtimeEnv().USERPROFILE;
  if (!home) return null;
  return path.join(home, ".config", "neotoma");
}

function readUserConfig(): Record<string, unknown> | null {
  const configDir = mirrorConfigDir();
  if (!configDir) return null;
  const configPath = path.join(configDir, "config.json");
  try {
    const raw = fsSync.readFileSync(configPath, "utf8");
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function writeUserConfig(patch: Record<string, unknown>): void {
  const dir = mirrorConfigDir();
  if (!dir) return;
  const configPath = path.join(dir, "config.json");
  fsSync.mkdirSync(dir, { recursive: true });
  let current: Record<string, unknown> = {};
  try {
    current = JSON.parse(fsSync.readFileSync(configPath, "utf8")) as Record<string, unknown>;
  } catch {
    current = {};
  }
  const merged = { ...current, ...patch };
  fsSync.writeFileSync(configPath, JSON.stringify(merged, null, 2) + "\n", "utf8");
}

/**
 * Effective mirror config. Priority (low → high):
 *   1. Defaults (disabled, dataDir/mirror, all kinds).
 *   2. `~/.config/neotoma/config.json` → `mirror` key.
 *   3. Environment variables:
 *      - `NEOTOMA_MIRROR_ENABLED=true`
 *      - `NEOTOMA_MIRROR_PATH=/path/to/mirror`
 *      - `NEOTOMA_MIRROR_KINDS=entities,relationships`
 *      - `NEOTOMA_MIRROR_GIT_ENABLED=true`
 *      - `NEOTOMA_MIRROR_MEMORY_EXPORT_ENABLED=true`
 *      - `NEOTOMA_MIRROR_MEMORY_EXPORT_PATH=MEMORY.md`
 *      - `NEOTOMA_MIRROR_MEMORY_EXPORT_LIMIT_LINES=200`
 */
export function getMirrorConfig(): MirrorConfig {
  const defaults: MirrorConfig = {
    enabled: false,
    path: path.join(config.dataDir, "mirror"),
    kinds: [...ALL_MIRROR_KINDS],
    git_enabled: false,
    memory_export: {
      enabled: false,
      path: "MEMORY.md",
      limit_lines: 200,
    },
    profiles: [
      {
        id: "neotoma-plans",
        entity_type: "plan",
        filter: {},
        output_path: "docs/plans",
        exclude_fields: ["user_id", "repository_root"],
        filename_template: "{title}.md",
        index_enabled: true,
        allow_git_commit: true,
        render_mode: "frontmatter_content",
        content_field: "body",
        // Compact metadata in frontmatter; content fields (overview, scope, etc.) render as ## sections in the body
        frontmatter_fields: [
          "title",
          "status",
          "priority",
          "phase",
          "target_release",
          "repository",
          "file_path",
          "tags",
          "todos_completed",
          "todos_pending",
        ],
      },
    ],
  };

  const user = readUserConfig()?.mirror as Partial<MirrorConfig> | undefined;
  const merged: MirrorConfig = {
    enabled: user?.enabled ?? defaults.enabled,
    path: user?.path ?? defaults.path,
    kinds: user?.kinds ?? defaults.kinds,
    git_enabled: user?.git_enabled ?? defaults.git_enabled,
    memory_export: {
      enabled: user?.memory_export?.enabled ?? defaults.memory_export.enabled,
      path: user?.memory_export?.path ?? defaults.memory_export.path,
      limit_lines: user?.memory_export?.limit_lines ?? defaults.memory_export.limit_lines,
    },
    profiles: user?.profiles ?? defaults.profiles,
  };

  const env = runtimeEnv();
  if (env.NEOTOMA_MIRROR_ENABLED !== undefined) {
    merged.enabled = env.NEOTOMA_MIRROR_ENABLED.toLowerCase() === "true";
  }
  if (env.NEOTOMA_MIRROR_PATH) merged.path = env.NEOTOMA_MIRROR_PATH;
  if (env.NEOTOMA_MIRROR_KINDS) {
    merged.kinds = env.NEOTOMA_MIRROR_KINDS.split(",")
      .map((s) => s.trim() as MirrorKind)
      .filter((k) => ALL_MIRROR_KINDS.includes(k));
  }
  if (env.NEOTOMA_MIRROR_GIT_ENABLED !== undefined) {
    merged.git_enabled = env.NEOTOMA_MIRROR_GIT_ENABLED.toLowerCase() === "true";
  }
  if (env.NEOTOMA_MIRROR_MEMORY_EXPORT_ENABLED !== undefined) {
    merged.memory_export.enabled =
      env.NEOTOMA_MIRROR_MEMORY_EXPORT_ENABLED.toLowerCase() === "true";
  }
  if (env.NEOTOMA_MIRROR_MEMORY_EXPORT_PATH) {
    merged.memory_export.path = env.NEOTOMA_MIRROR_MEMORY_EXPORT_PATH;
  }
  if (env.NEOTOMA_MIRROR_MEMORY_EXPORT_LIMIT_LINES) {
    const n = parseInt(env.NEOTOMA_MIRROR_MEMORY_EXPORT_LIMIT_LINES, 10);
    if (Number.isFinite(n) && n > 0) merged.memory_export.limit_lines = n;
  }

  return merged;
}

export function setMirrorConfig(patch: Partial<MirrorConfig>): MirrorConfig {
  const current = getMirrorConfig();
  const next: MirrorConfig = {
    ...current,
    ...patch,
    memory_export: {
      ...current.memory_export,
      ...(patch.memory_export ?? {}),
    },
    // Preserve existing profiles unless explicitly overridden.
    profiles: patch.profiles !== undefined ? patch.profiles : current.profiles,
  };
  writeUserConfig({ mirror: next });
  return next;
}

function kindEnabled(kind: MirrorKind, cfg: MirrorConfig = getMirrorConfig()): boolean {
  return cfg.enabled && cfg.kinds.includes(kind);
}

// ============================================================================
// Profile helpers
// ============================================================================

/**
 * Returns true if the entity's snapshot satisfies every entry in `profile.filter`.
 * A filter value of string means exact equality; an array means "one of".
 */
export function profileMatchesEntity(
  profile: MirrorProfile,
  entityType: string,
  snapshot: Record<string, unknown>
): boolean {
  if (profile.entity_type !== entityType) return false;
  for (const [field, expected] of Object.entries(profile.filter)) {
    const actual = snapshot[field];
    if (Array.isArray(expected)) {
      if (!expected.includes(actual as string)) return false;
    } else {
      if (actual !== expected) return false;
    }
  }
  return true;
}

/**
 * Resolve the output file path for an entity under a profile.
 * Supports filename_template tokens: {slug}, {entity_id}, {canonical_name}.
 */
export function profileEntityFilePath(
  profile: MirrorProfile,
  entityId: string,
  canonicalName: string | null | undefined,
  snapshot?: Record<string, unknown>
): string {
  // Truncate the slug to keep filenames within OS PATH_MAX limits.
  const rawSlug = entitySlug(entityId, canonicalName);
  const slug = rawSlug.length > 100 ? rawSlug.slice(0, 100) : rawSlug;
  const template = profile.filename_template ?? "{slug}.md";
  // Replace well-known tokens first, then any remaining {field} tokens from the snapshot.
  let filename = template
    .replace("{slug}", slug)
    .replace("{entity_id}", entityId)
    .replace("{canonical_name}", slugify(canonicalName ?? ""));
  if (snapshot) {
    filename = filename.replace(/\{(\w+)\}/g, (_match, field: string) => {
      const value = snapshot[field];
      if (value != null) {
        // Truncate long field values to keep filenames within OS limits.
        return slugify(String(value)).slice(0, 80);
      }
      // When the snapshot field is absent, fall back to the entity slug so that
      // entities without the templated field still get a unique, stable filename.
      return slug;
    });
  }
  // Ensure the filename ends with .md.
  if (!filename.endsWith(".md")) {
    filename = `${filename}.md`;
  }
  return path.join(profile.output_path, filename);
}

/**
 * Applies include_fields / exclude_fields from a profile to a snapshot copy.
 * Returns a new snapshot object with only the desired fields.
 */
export function applyProfileFieldFilter(
  profile: MirrorProfile,
  snapshot: Record<string, unknown>
): Record<string, unknown> {
  if (profile.include_fields && profile.include_fields.length > 0) {
    const filtered: Record<string, unknown> = {};
    for (const field of profile.include_fields) {
      if (field in snapshot) filtered[field] = snapshot[field];
    }
    return filtered;
  }
  if (profile.exclude_fields && profile.exclude_fields.length > 0) {
    const filtered = { ...snapshot };
    for (const field of profile.exclude_fields) {
      delete filtered[field];
    }
    return filtered;
  }
  return snapshot;
}

/**
 * Checks whether a given output_path appears to be inside a git repository.
 * Uses a simple heuristic: walk parent dirs looking for a `.git` entry.
 * Returns the git root if found, null otherwise.
 */
export function detectGitRoot(outputPath: string): string | null {
  let dir = path.isAbsolute(outputPath) ? outputPath : path.resolve(outputPath);
  // Walk up to filesystem root.
  for (let i = 0; i < 64; i++) {
    const gitDir = path.join(dir, ".git");
    try {
      const stat = fsSync.statSync(gitDir);
      if (stat.isDirectory() || stat.isFile()) return dir;
    } catch {
      // Not found at this level.
    }
    const parent = path.dirname(dir);
    if (parent === dir) break; // Reached root.
    dir = parent;
  }
  return null;
}

/**
 * Validates a profile's git safety constraint. Returns a warning string when
 * the profile's output_path is inside a git repo but allow_git_commit is not
 * set to true. Returns null when the profile is safe.
 */
export function checkProfileGitSafety(profile: MirrorProfile): string | null {
  const gitRoot = detectGitRoot(profile.output_path);
  if (gitRoot && !profile.allow_git_commit) {
    return (
      `Profile "${profile.id}" writes to "${profile.output_path}" which is inside ` +
      `a git repository at "${gitRoot}". Set allow_git_commit: true on the profile ` +
      `to acknowledge that these files may be committed.`
    );
  }
  return null;
}

// ============================================================================
// Filesystem helpers
// ============================================================================

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

/**
 * Ownership-manifest session for the current rebuild. Outside a rebuild, each
 * write or removal opens a one-shot session over the configured root that
 * contains the path, so incremental writes are recorded too.
 */
const manifestSessionStore = new AsyncLocalStorage<MirrorManifestSession>();

function deepestConfiguredRoot(filePath: string, config?: MirrorConfig): string | null {
  const cfg = config ?? getMirrorConfig();
  let best: string | null = null;
  let bestDepth = Infinity;
  for (const root of [cfg.path, ...(cfg.profiles ?? []).map((p) => p.output_path)]) {
    // Compared under any spelling of the folder (real path, device and inode).
    const rel = relWithin(root, filePath);
    if (!rel) continue;
    const depth = rel.split("/").length;
    if (depth < bestDepth) {
      best = path.resolve(root);
      bestDepth = depth;
    }
  }
  return best;
}

async function withManifestFor<T>(
  filePath: string,
  fn: (session: MirrorManifestSession | null) => Promise<T>,
  config?: MirrorConfig
): Promise<T> {
  const active = manifestSessionStore.getStore();
  if (active) return fn(active);
  const root = deepestConfiguredRoot(filePath, config);
  if (!root) return fn(null);
  const session = new MirrorManifestSession();
  await session.addRoot(root);
  const result = await fn(session);
  // saveAll never throws; a manifest that could not be read or saved is
  // reported once and the write or removal itself stands.
  await session.saveAll();
  reportManifestNoticesOnce(session.report.notices);
  return result;
}

const reportedManifestNotices = new Set<string>();

function reportManifestNoticesOnce(notices: string[]): void {
  for (const notice of notices) {
    if (reportedManifestNotices.has(notice)) continue;
    reportedManifestNotices.add(notice);
    process.stderr.write(`[mirror] ${notice}\n`);
  }
}

async function writeFileIfChanged(
  filePath: string,
  content: string,
  owner?: string
): Promise<"written" | "unchanged"> {
  return withManifestFor(filePath, async (session) => {
    const root = session?.rootFor(filePath);
    if (root) return root.write(filePath, content, owner);
    await ensureDir(path.dirname(filePath));
    try {
      const existing = await fs.readFile(filePath, "utf8");
      if (existing === content) return "unchanged";
    } catch {
      // Not present — fall through to write.
    }
    await fs.writeFile(filePath, content, "utf8");
    return "written";
  });
}

/**
 * Remove a file the mirror generated for this record. It goes only when the
 * ownership manifest lists it, it was written for this record (the manifest
 * says so, or the file's own header names it) and it still has the content the
 * mirror wrote. A legacy file with neither, or one the user changed, stays, with a notice that
 * names no path (a path can carry a withheld value).
 */
async function removeIfUnchanged(
  filePath: string,
  entityId: string,
  config?: MirrorConfig
): Promise<"removed" | "absent" | "kept"> {
  return withManifestFor(
    filePath,
    async (session) => {
      let text: string;
      try {
        text = await fs.readFile(filePath, "utf8");
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        if (e.code === "ENOENT") {
          session?.rootFor(filePath)?.forget(filePath);
          return "absent" as const;
        }
        process.stderr.write(
          "[mirror] an earlier generated file could not be read and was left in place; " +
            "check the mirror folder.\n"
        );
        return "kept" as const;
      }
      const root = session?.rootFor(filePath);
      const rel = root?.rel(filePath);
      const recorded = root && rel ? root.files.get(rel) : undefined;
      const owner = root && rel ? root.owners.get(rel) : undefined;
      const declared = declaredEntityId(text);
      const unchanged = recorded !== undefined && sha256(text) === recorded;
      const mine = splitOwner(owner).id === entityId || declared === entityId;
      if (
        !root ||
        !unchanged ||
        !mine ||
        (owner !== undefined && splitOwner(owner).id !== entityId) ||
        (declared !== undefined && declared !== entityId)
      ) {
        process.stderr.write(
          "[mirror] an earlier generated file was left in place: the mirror has no record " +
            "that it wrote it unchanged for this record.\n"
        );
        return "kept" as const;
      }
      await fs.unlink(filePath);
      root.forget(filePath);
      return "removed" as const;
    },
    config
  );
}

async function removeIfPresent(filePath: string): Promise<"removed" | "absent"> {
  return withManifestFor(filePath, async (session) => {
    let result: "removed" | "absent";
    try {
      await fs.unlink(filePath);
      result = "removed";
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "ENOENT") throw err;
      result = "absent";
    }
    session?.rootFor(filePath)?.forget(filePath);
    return result;
  });
}

// Deterministic slug: slug-case canonical_name; short-hash disambiguator on collision.
function slugify(input: string): string {
  const s = input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || "untitled";
}

function shortHash(input: string): string {
  return createHash("sha1").update(input).digest("hex").slice(0, 8);
}

/** Deterministic, URL-safe slug for an entity: `<canonical-slug>-<id-hash>`. */
export function entitySlug(entityId: string, canonicalName: string | null | undefined): string {
  const base = slugify(canonicalName ?? "");
  const suffix = shortHash(entityId);
  return base ? `${base}-${suffix}` : suffix;
}

/** Deterministic, filesystem-safe slug for a relationship key. */
export function relationshipSlug(
  relationshipKey: string,
  sourceId: string,
  targetId: string,
  relationshipType: string
): string {
  const normalized = `${relationshipType}__${slugify(sourceId)}__${slugify(targetId)}`;
  const suffix = shortHash(relationshipKey);
  return `${normalized}-${suffix}`;
}

// ============================================================================
// Paths
// ============================================================================

export function mirrorPaths(cfg: MirrorConfig = getMirrorConfig()): {
  root: string;
  entities: string;
  relationships: string;
  sources: string;
  timeline: string;
  schemas: string;
  topIndex: string;
} {
  const root = cfg.path;
  return {
    root,
    entities: path.join(root, "entities"),
    relationships: path.join(root, "relationships"),
    sources: path.join(root, "sources"),
    timeline: path.join(root, "timeline"),
    schemas: path.join(root, "schemas"),
    topIndex: path.join(root, "index.md"),
  };
}

function entityFilePath(
  entityType: string,
  entityId: string,
  canonicalName: string | null | undefined,
  cfg: MirrorConfig = getMirrorConfig()
): string {
  const p = mirrorPaths(cfg);
  return path.join(p.entities, slugify(entityType), `${entitySlug(entityId, canonicalName)}.md`);
}

function relationshipFilePath(
  relationshipKey: string,
  relationshipType: string,
  sourceEntityId: string,
  targetEntityId: string,
  cfg: MirrorConfig = getMirrorConfig()
): string {
  const p = mirrorPaths(cfg);
  return path.join(
    p.relationships,
    slugify(relationshipType),
    `${relationshipSlug(relationshipKey, sourceEntityId, targetEntityId, relationshipType)}.md`
  );
}

function sourceFilePath(sourceId: string, cfg: MirrorConfig = getMirrorConfig()): string {
  const p = mirrorPaths(cfg);
  return path.join(p.sources, `${sourceId}.md`);
}

function timelineFilePath(date: string, cfg: MirrorConfig = getMirrorConfig()): string {
  const p = mirrorPaths(cfg);
  const year = date.slice(0, 4) || "unknown";
  return path.join(p.timeline, year, `${date}.md`);
}

function schemaFilePath(entityType: string, cfg: MirrorConfig = getMirrorConfig()): string {
  const p = mirrorPaths(cfg);
  return path.join(p.schemas, `${slugify(entityType)}.md`);
}

// ============================================================================
// Entity hooks
// ============================================================================

export interface MirrorEntityRow {
  entity_id: string;
  entity_type: string;
  schema_version: string;
  snapshot: Record<string, unknown>;
  computed_at?: string | null;
  observation_count?: number | null;
  last_observation_at?: string | null;
  provenance?: Record<string, string> | null;
  canonical_name?: string | null;
  user_id?: string | null;
}

/** Shorter values must equal a whole file name to count. */
const MIN_SQUASHED_MATCH = 6;

/** The record and (for a profile file) the profile a manifest owner entry names. */
function splitOwner(owner: string | undefined): { id?: string; slot?: string } {
  if (!owner) return {};
  const at = owner.indexOf("#");
  return at < 0 ? { id: owner } : { id: owner.slice(0, at), slot: owner.slice(at + 1) };
}

/** The record id a generated file declares in its header, when it has one. */
function declaredEntityId(text: string): string | undefined {
  return /^entity_id: (ent_[0-9a-f]{8,})\s*$/m.exec(text.slice(0, 4000))?.[1];
}

/**
 * Remove files the mirror generated for this record earlier and has since
 * replaced or renamed. A file qualifies only when the ownership manifest lists
 * it, its content is still exactly what the mirror wrote (a file the user
 * edited or added stays), and it belongs to this record: its folder and id
 * suffix, its path or its recorded id say so, or its path carries one of the
 * record's own withheld values. A file that names a different record stays.
 */
async function removeEarlierOwnedFiles(
  anchorPath: string,
  keepPath: string,
  entityId: string,
  values: ReadonlySet<string>,
  config?: MirrorConfig,
  earlierPaths: readonly string[] = [],
  /** The profile this file belongs to; two profiles may share one folder. */
  slot?: string,
  /** Manifest entries to consider, when a rebuild has already indexed them by record. */
  candidates?: readonly string[]
): Promise<number> {
  // Compared as names are stored and as file names are made: case, spacing and
  // punctuation do not count, so a slugged or re-cased form still matches.
  const squash = (text: string): string => foldForCompare(text).replace(/[^\p{L}\p{N}]/gu, "");
  const raw = [...values].map((value) => foldForCompare(value)).filter(Boolean);
  const squashed = [...values].map(squash).filter(Boolean);
  const idSuffix = shortHash(entityId);
  const holdsValue = (text: string, whole: boolean): boolean => {
    const folded = foldForCompare(text);
    if (raw.some((needle) => folded.includes(needle))) return true;
    const flat = squash(text);
    return squashed.some((needle) =>
      needle.length >= MIN_SQUASHED_MATCH ? flat.includes(needle) : whole && flat === needle
    );
  };
  const real = async (file: string): Promise<string> => fs.realpath(file).catch(() => file);
  const earlierReal = new Set(await Promise.all(earlierPaths.map(real)));
  if (values.size === 0 && earlierReal.size === 0) return 0;
  return await withManifestFor(
    anchorPath,
    async (session) => {
      const root = session?.rootFor(anchorPath);
      if (!root) return 0;
      if (root.loadState === "invalid" || root.loadState === "unreadable") {
        // Without the ownership record nothing can be proved: report it, remove nothing.
        process.stderr.write(
          "[mirror] earlier generated files for this record could not be checked because the " +
            "ownership record could not be read; any earlier file may remain.\n"
        );
        return 1;
      }
      // Earlier files that may still carry a withheld value and were left in place.
      let incomplete = 0;
      const removedReal = new Set<string>();
      const entries: Array<[string, string]> = candidates
        ? candidates.flatMap((rel) => {
            const hash = root.files.get(rel);
            return hash === undefined ? [] : [[rel, hash] as [string, string]];
          })
        : [...root.files.entries()];
      for (const [rel, recordedHash] of entries) {
        const candidate = path.join(root.root, rel);
        if (candidate === keepPath) continue;
        // The mirror recorded which record it wrote the file for: another
        // record's file is never ours.
        const owner = root.owners.get(rel);
        const ownedBy = splitOwner(owner);
        if (ownedBy.id !== undefined && ownedBy.id !== entityId) continue;
        // Another profile's file for this record, in a folder both share.
        if (slot !== undefined && ownedBy.slot !== undefined && ownedBy.slot !== slot) continue;
        // The record's own canonical file and a profile's file are separate outputs:
        // cleanup for one never removes the other.
        if (slot !== undefined && owner !== undefined && ownedBy.slot === undefined) continue;
        if (slot === undefined && ownedBy.slot !== undefined) continue;
        const base = path.basename(rel);
        const exact = earlierReal.has(await real(candidate));
        const suffixed =
          path.dirname(candidate) === path.dirname(keepPath) &&
          (base === `${idSuffix}.md` || base.endsWith(`-${idSuffix}.md`));
        const named = holdsValue(rel, false) || holdsValue(base.replace(/\.md$/i, ""), true);
        // Files written before owners were recorded are only ours on a clear
        // sign: the exact path an earlier version built, this record's id
        // suffix, or a header that declares this record's id.
        let text: string;
        try {
          text = await fs.readFile(candidate, "utf8");
        } catch {
          // Unreadable: nothing says it is clear of a withheld value, whatever its name.
          if (exact || named || ownedBy.id === entityId) incomplete++;
          continue;
        }
        // A file that declares another record's id belongs to that record.
        const declared = declaredEntityId(text);
        if (declared !== undefined && declared !== entityId) continue;
        const proven = ownedBy.id === entityId || suffixed || declared === entityId;
        if (!proven) {
          if (named || exact || holdsValue(text, false)) incomplete++;
          continue;
        }
        // Only a file the mirror wrote and the user has not changed.
        if (sha256(text) !== recordedHash) {
          if (named || exact || holdsValue(text, false)) incomplete++;
          continue;
        }
        // Owned is not the same as stale: it goes when its name or content
        // holds a withheld value, when an earlier version built its path, or when
        // it sits beside the file this write keeps (a rename leftover).
        const beside =
          path.dirname(candidate) === path.dirname(keepPath) &&
          (slot === undefined || owner === undefined || ownedBy.slot === slot);
        if (!exact && !named && !beside && !holdsValue(text, false)) continue;
        try {
          await fs.unlink(candidate);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        root.forget(candidate);
        removedReal.add(await real(candidate));
      }
      // An earlier path the manifest does not list at all: a file the mirror did not write.
      for (const earlier of earlierReal) {
        if (removedReal.has(earlier)) continue;
        const listed = [...root.files.keys()].some((rel) => path.join(root.root, rel) === earlier);
        if (listed) continue;
        if (
          await fs.lstat(earlier).then(
            () => true,
            () => false
          )
        )
          incomplete++;
      }
      if (incomplete > 0) {
        process.stderr.write(
          `[mirror] ${incomplete} earlier generated file(s) may still carry a withheld value and ` +
            `were left in place (unreadable, edited, or not recorded for this record); check the ` +
            `mirror folder.\n`
        );
      }
      return incomplete;
    },
    config
  );
}

/**
 * Thrown by `mirrorEntity` after it has written everything it could, when an
 * earlier generated file for the record may still be on disk because it could
 * not be checked or was left in place. The message names no path and no value.
 */
/**
 * Raised when the stored records a mirror pass needs cannot be read. Output written earlier
 * (an index or an entity file) may still stand, so the pass is reported as failed instead of
 * returning as though it finished. The message names no record, path or value.
 */
export class MirrorReadFailedError extends Error {
  constructor(what: string) {
    super(`[mirror] the stored ${what} could not be read; earlier output may still be in place.`);
    this.name = "MirrorReadFailedError";
  }
}

export class MirrorCleanupIncompleteError extends Error {
  readonly leftInPlace: number;
  constructor(leftInPlace: number) {
    super(
      `Mirror cleanup incomplete: ${leftInPlace} earlier generated file(s) for this record could not be ` +
        `checked or were left in place.`
    );
    this.name = "MirrorCleanupIncompleteError";
    this.leftInPlace = leftInPlace;
  }
}

export async function mirrorEntity(entity: MirrorEntityRow, cfg?: MirrorConfig): Promise<void> {
  const c = cfg ?? getMirrorConfig();
  if (!kindEnabled("entities", c)) return;

  const canonicalName = await shownEntityName(
    entity.entity_id,
    entity.entity_type,
    entity.canonical_name ??
      (typeof entity.snapshot?.canonical_name === "string"
        ? (entity.snapshot.canonical_name as string)
        : entity.entity_id),
    entity.snapshot
  );

  // One view of the snapshot, withheld against every stored version, for all output.
  const shownSnapshot = await withholdStoredSnapshot(entity.entity_id, entity.snapshot ?? {});
  const heldValues = await storedWithheldValues(entity.entity_id, entity.snapshot);

  const filePath = entityFilePath(entity.entity_type, entity.entity_id, canonicalName, c);

  // Best-effort: load schema to get stable field order.
  let schemaFieldOrder: string[] = [];
  try {
    const schema = await schemaRegistry.loadActiveSchema(
      entity.entity_type,
      entity.user_id ?? undefined
    );
    if (schema) {
      schemaFieldOrder = Object.keys(schema.schema_definition?.fields ?? {});
    }
  } catch {
    // Ignore — ordering falls back to alphabetical.
  }

  const input: RenderEntityInput = {
    entity_id: entity.entity_id,
    entity_type: entity.entity_type,
    schema_version: entity.schema_version,
    snapshot: shownSnapshot,
    computed_at: entity.computed_at ?? null,
    observation_count: entity.observation_count ?? null,
    last_observation_at: entity.last_observation_at ?? null,
    provenance: entity.provenance ?? undefined,
  };

  const rendered = renderEntityMarkdown(input, schemaFieldOrder, {
    includeProvenance: true,
  });
  await writeFileIfChanged(filePath, rendered, entity.entity_id);
  let leftInPlace = await removeEarlierOwnedFiles(
    filePath,
    filePath,
    entity.entity_id,
    heldValues,
    c
  );

  await regenerateEntityTypeIndex(entity.entity_type, c);
  await regenerateEntitiesRootIndex(c);
  await regenerateTopIndex(c);

  // Write to any matching profiles.
  if (c.profiles && c.profiles.length > 0) {
    for (const profile of c.profiles) {
      if (!profileMatchesEntity(profile, entity.entity_type, entity.snapshot ?? {})) continue;
      const warn = checkProfileGitSafety(profile);
      if (warn) {
        process.stderr.write(`[mirror profile warning] ${warn}\n`);
      }
      // Withhold against the complete record first: a profile that drops the
      // field itself must not leave a name or title that repeats its value.
      const filteredSnapshot = applyProfileFieldFilter(profile, shownSnapshot);
      const renderMode = profile.render_mode ?? "entity";
      let profileRendered: string;
      if (renderMode === "frontmatter_content" || renderMode === "content_only") {
        profileRendered = renderProfileEntity(
          filteredSnapshot,
          {
            entity_id: entity.entity_id,
            entity_type: entity.entity_type,
            schema_version: entity.schema_version,
            computed_at: entity.computed_at ?? null,
            last_observation_at: entity.last_observation_at ?? null,
            observation_count: entity.observation_count ?? null,
          },
          {
            render_mode: renderMode,
            frontmatter_fields: profile.frontmatter_fields,
            content_field: profile.content_field,
          }
        );
      } else {
        const profileInput: RenderEntityInput = {
          ...input,
          snapshot: filteredSnapshot,
        };
        profileRendered = renderEntityMarkdown(profileInput, schemaFieldOrder, {
          includeProvenance: false,
          content_field: profile.content_field,
        });
      }
      // Filename tokens come from the snapshot, so build the path from the same
      // withheld view the rendered file uses, never the raw snapshot.
      const profilePath = profileEntityFilePath(
        profile,
        entity.entity_id,
        canonicalName,
        shownSnapshot
      );
      await writeFileIfChanged(profilePath, profileRendered, `${entity.entity_id}#${profile.id}`);
      // An earlier version named this file from the raw snapshot. That file is
      // removed only when the ownership manifest lists it and it is unedited.
      const earlierPath = profileEntityFilePath(
        profile,
        entity.entity_id,
        canonicalName,
        entity.snapshot ?? {}
      );
      leftInPlace += await removeEarlierOwnedFiles(
        profilePath,
        profilePath,
        entity.entity_id,
        heldValues,
        c,
        earlierPath === profilePath ? [] : [earlierPath],
        profile.id
      );
      if (profile.index_enabled !== false) {
        await regenerateProfileIndex(profile, c);
      }
    }
  }
  // Everything that could be written has been; the caller still learns that an
  // earlier file may remain, instead of seeing a clean return.
  if (leftInPlace > 0) throw new MirrorCleanupIncompleteError(leftInPlace);
}

export async function removeMirrorEntity(
  entityType: string,
  entityId: string,
  canonicalName: string | null | undefined,
  cfg?: MirrorConfig,
  entitySnapshot?: Record<string, unknown>
): Promise<void> {
  const c = cfg ?? getMirrorConfig();
  if (!kindEnabled("entities", c)) return;
  const shownName = canonicalName
    ? await shownEntityName(entityId, entityType, canonicalName, entitySnapshot)
    : canonicalName;
  // Every path goes only when the mirror recorded it for this record and it is
  // unchanged. A path built from the stored name, when that differs, is an
  // earlier version's.
  if (shownName !== canonicalName) {
    await removeIfUnchanged(entityFilePath(entityType, entityId, canonicalName, c), entityId, c);
  }
  await removeIfUnchanged(entityFilePath(entityType, entityId, shownName, c), entityId, c);
  await regenerateEntityTypeIndex(entityType, c);
  await regenerateEntitiesRootIndex(c);
  await regenerateTopIndex(c);

  // Remove from any matching profiles.
  if (c.profiles && c.profiles.length > 0 && entitySnapshot) {
    for (const profile of c.profiles) {
      if (!profileMatchesEntity(profile, entityType, entitySnapshot)) continue;
      const shownSnapshot = withholdSecretFields(entitySnapshot, { entityData: true });
      const current = profileEntityFilePath(profile, entityId, shownName, shownSnapshot);
      await removeIfUnchanged(current, entityId, c);
      // Paths an earlier version built from the stored name or the raw snapshot
      // go only when the mirror wrote them for this record and they are unchanged.
      for (const name of new Set([canonicalName, shownName])) {
        for (const snapshot of [shownSnapshot, entitySnapshot]) {
          const earlier = profileEntityFilePath(profile, entityId, name, snapshot);
          if (earlier !== current) await removeIfUnchanged(earlier, entityId, c);
        }
      }
      if (profile.index_enabled !== false) {
        await regenerateProfileIndex(profile, c);
      }
    }
  }
}

async function regenerateEntityTypeIndex(entityType: string, cfg: MirrorConfig): Promise<void> {
  const p = mirrorPaths(cfg);
  const dir = path.join(p.entities, slugify(entityType));
  const indexPath = path.join(dir, "index.md");

  const { data, error } = await db
    .from("entity_snapshots")
    .select("*")
    .eq("entity_type", entityType);
  if (error) throw new MirrorReadFailedError("records for an index");

  const shownRows = await withholdStoredNames(
    ((data ?? []) as Array<Record<string, unknown>>).map((row) => {
      const snapshot = (row.snapshot as Record<string, unknown>) ?? {};
      return {
        entity_id: row.entity_id as string,
        entity_type: entityType,
        canonical_name:
          (snapshot.canonical_name as string | undefined) ?? (row.entity_id as string),
        snapshot,
      };
    })
  );
  const built = await Promise.all(
    shownRows.map(async (row) => {
      const snapshot = await withholdStoredSnapshot(row.entity_id as string, row.snapshot);
      const canonicalName = row.canonical_name;
      const slug = entitySlug(row.entity_id as string, canonicalName);
      const label = getEntityDisplayName({
        entity_type: entityType,
        canonical_name: canonicalName,
        snapshot,
      });
      const summary = getRecordDisplaySummary("entities", {
        entity_type: entityType,
        canonical_name: canonicalName,
      });
      return { label, href: `${slug}.md`, summary };
    })
  );
  const entries = built.sort((a: { label: string }, b: { label: string }) =>
    a.label < b.label ? -1 : a.label > b.label ? 1 : 0
  );

  const rendered = renderIndexMarkdown(`Entities — ${entityType}`, entries);
  await writeFileIfChanged(indexPath, rendered);
}

async function regenerateEntitiesRootIndex(cfg: MirrorConfig): Promise<void> {
  const p = mirrorPaths(cfg);
  const indexPath = path.join(p.entities, "index.md");
  const { data, error } = await db.from("entity_snapshots").select("entity_type");
  if (error) return;
  const counts = new Map<string, number>();
  for (const row of data ?? []) {
    const t = (row as { entity_type?: string }).entity_type;
    if (!t) continue;
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  const entries = [...counts.entries()]
    .map(([type, count]) => ({
      label: type,
      href: `${slugify(type)}/index.md`,
      summary: `${count} entit${count === 1 ? "y" : "ies"}`,
    }))
    .sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  const rendered = renderIndexMarkdown("Entities", entries);
  await writeFileIfChanged(indexPath, rendered);
}

/**
 * Regenerates index.md in a profile's output_path, listing all entities in
 * that directory (by scanning the DB for matching entities rather than scanning
 * the filesystem, to stay deterministic).
 */
async function regenerateProfileIndex(profile: MirrorProfile, _cfg: MirrorConfig): Promise<void> {
  const indexPath = path.join(profile.output_path, "index.md");

  const query = db.from("entity_snapshots").select("*").eq("entity_type", profile.entity_type);
  const { data, error } = await query;
  if (error) throw new MirrorReadFailedError("records for a profile index");

  const entries: Array<{ label: string; href: string; summary: string }> = [];
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const snapshot = (row.snapshot as Record<string, unknown>) ?? {};
    if (!profileMatchesEntity(profile, profile.entity_type, snapshot)) continue;
    const canonicalName = await shownEntityName(
      row.entity_id as string,
      profile.entity_type,
      (snapshot.canonical_name as string | undefined) ?? (row.entity_id as string),
      snapshot
    );
    const slug = entitySlug(row.entity_id as string, canonicalName);
    const label = getEntityDisplayName({
      entity_type: profile.entity_type,
      canonical_name: canonicalName,
      snapshot: await withholdStoredSnapshot(row.entity_id as string, snapshot),
    });
    const template = profile.filename_template ?? "{slug}.md";
    const href = template
      .replace("{slug}", slug)
      .replace("{entity_id}", row.entity_id as string)
      .replace("{canonical_name}", slugify(canonicalName));
    entries.push({ label, href, summary: "" });
  }
  entries.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));

  const rendered = renderIndexMarkdown(`${profile.entity_type} — ${profile.id}`, entries);
  await writeFileIfChanged(indexPath, rendered);
}

// ============================================================================
// Relationship hooks
// ============================================================================

export interface MirrorRelationshipRow {
  relationship_key: string;
  relationship_type: string;
  source_entity_id: string;
  target_entity_id: string;
  schema_version?: string;
  snapshot: Record<string, unknown>;
  computed_at?: string | null;
  observation_count?: number | null;
  last_observation_at?: string | null;
  provenance?: Record<string, string> | null;
}

export async function mirrorRelationship(
  rel: MirrorRelationshipRow,
  cfg?: MirrorConfig
): Promise<void> {
  const c = cfg ?? getMirrorConfig();
  if (!kindEnabled("relationships", c)) return;

  const filePath = relationshipFilePath(
    rel.relationship_key,
    rel.relationship_type,
    rel.source_entity_id,
    rel.target_entity_id,
    c
  );

  const input: RenderRelationshipInput = {
    relationship_key: rel.relationship_key,
    relationship_type: rel.relationship_type,
    source_entity_id: rel.source_entity_id,
    target_entity_id: rel.target_entity_id,
    schema_version: rel.schema_version,
    snapshot: rel.snapshot ?? {},
    computed_at: rel.computed_at ?? null,
    observation_count: rel.observation_count ?? null,
    last_observation_at: rel.last_observation_at ?? null,
    provenance: rel.provenance ?? undefined,
  };

  const rendered = renderRelationshipMarkdown(input, {
    includeProvenance: true,
    resolveEntityDisplay: await buildEntityDisplayResolver([
      rel.source_entity_id,
      rel.target_entity_id,
    ]),
  });
  await writeFileIfChanged(filePath, rendered);

  await regenerateRelationshipTypeIndex(rel.relationship_type, c);
  await regenerateRelationshipsRootIndex(c);
  await regenerateTopIndex(c);
}

export async function removeMirrorRelationship(
  relationshipKey: string,
  relationshipType: string,
  sourceEntityId: string,
  targetEntityId: string,
  cfg?: MirrorConfig
): Promise<void> {
  const c = cfg ?? getMirrorConfig();
  if (!kindEnabled("relationships", c)) return;
  await removeIfPresent(
    relationshipFilePath(relationshipKey, relationshipType, sourceEntityId, targetEntityId, c)
  );
  await regenerateRelationshipTypeIndex(relationshipType, c);
  await regenerateRelationshipsRootIndex(c);
  await regenerateTopIndex(c);
}

async function buildEntityDisplayResolver(
  entityIds: string[]
): Promise<
  (entityId: string) => import("../shared/entity_display_name.js").EntityDisplayInput | null
> {
  const ids = [...new Set(entityIds)].filter(Boolean);
  if (ids.length === 0) return () => null;
  const { data } = await db
    .from("entity_snapshots")
    .select("entity_id, entity_type, snapshot")
    .in("entity_id", ids);
  const map = new Map<string, { entity_type: string; snapshot: Record<string, unknown> }>();
  for (const row of await withholdStoredNames((data ?? []) as Array<Record<string, unknown>>)) {
    const r = row as { entity_id: string; entity_type: string; snapshot: Record<string, unknown> };
    map.set(r.entity_id, { entity_type: r.entity_type, snapshot: r.snapshot ?? {} });
  }
  return (entityId: string) => {
    const hit = map.get(entityId);
    if (!hit) return null;
    return {
      entity_type: hit.entity_type,
      canonical_name: (hit.snapshot?.canonical_name as string | undefined) ?? entityId,
      snapshot: withholdSecretFields(hit.snapshot, { entityData: true }),
    };
  };
}

async function regenerateRelationshipTypeIndex(
  relationshipType: string,
  cfg: MirrorConfig
): Promise<void> {
  const p = mirrorPaths(cfg);
  const dir = path.join(p.relationships, slugify(relationshipType));
  const indexPath = path.join(dir, "index.md");
  const { data, error } = await db
    .from("relationship_snapshots")
    .select("relationship_key, relationship_type, source_entity_id, target_entity_id")
    .eq("relationship_type", relationshipType);
  if (error) return;
  const entries = (data ?? [])
    .map((row: Record<string, unknown>) => {
      const key = row.relationship_key as string;
      const slug = relationshipSlug(
        key,
        row.source_entity_id as string,
        row.target_entity_id as string,
        relationshipType
      );
      const label = `${row.source_entity_id} → ${row.target_entity_id}`;
      return { label, href: `${slug}.md` };
    })
    .sort((a: { label: string }, b: { label: string }) =>
      a.label < b.label ? -1 : a.label > b.label ? 1 : 0
    );
  const rendered = renderIndexMarkdown(`Relationships — ${relationshipType}`, entries);
  await writeFileIfChanged(indexPath, rendered);
}

async function regenerateRelationshipsRootIndex(cfg: MirrorConfig): Promise<void> {
  const p = mirrorPaths(cfg);
  const indexPath = path.join(p.relationships, "index.md");
  const { data, error } = await db.from("relationship_snapshots").select("relationship_type");
  if (error) return;
  const counts = new Map<string, number>();
  for (const row of data ?? []) {
    const t = (row as { relationship_type?: string }).relationship_type;
    if (!t) continue;
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  const entries = [...counts.entries()]
    .map(([type, count]) => ({
      label: type,
      href: `${slugify(type)}/index.md`,
      summary: `${count} relationship${count === 1 ? "" : "s"}`,
    }))
    .sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  const rendered = renderIndexMarkdown("Relationships", entries);
  await writeFileIfChanged(indexPath, rendered);
}

// ============================================================================
// Source hooks
// ============================================================================

export interface MirrorSourceRow {
  id: string;
  content_hash: string;
  mime_type: string;
  file_name?: string | null;
  original_filename?: string | null;
  byte_size?: number | null;
  source_type: string;
  source_agent_id?: string | null;
  source_metadata?: Record<string, unknown> | null;
  created_at?: string | null;
  storage_status?: string | null;
}

export async function mirrorSource(source: MirrorSourceRow, cfg?: MirrorConfig): Promise<void> {
  const c = cfg ?? getMirrorConfig();
  if (!kindEnabled("sources", c)) return;
  const input: RenderSourceInput = {
    id: source.id,
    content_hash: source.content_hash,
    mime_type: source.mime_type,
    file_name: source.file_name ?? null,
    original_filename: source.original_filename ?? null,
    byte_size: source.byte_size ?? null,
    source_type: source.source_type,
    source_agent_id: source.source_agent_id ?? null,
    source_metadata: source.source_metadata ?? null,
    created_at: source.created_at ?? null,
    storage_status: source.storage_status ?? null,
  };
  const rendered = renderSourceMarkdown(input, { apiBase: config.apiBase });
  await writeFileIfChanged(sourceFilePath(source.id, c), rendered);
  await regenerateSourcesIndex(c);
  await regenerateTopIndex(c);
}

export async function removeMirrorSource(sourceId: string, cfg?: MirrorConfig): Promise<void> {
  const c = cfg ?? getMirrorConfig();
  if (!kindEnabled("sources", c)) return;
  await removeIfPresent(sourceFilePath(sourceId, c));
  await regenerateSourcesIndex(c);
  await regenerateTopIndex(c);
}

async function regenerateSourcesIndex(cfg: MirrorConfig): Promise<void> {
  const p = mirrorPaths(cfg);
  const indexPath = path.join(p.sources, "index.md");
  const { data, error } = await db
    .from("sources")
    .select("id, mime_type, file_name, original_filename, created_at");
  if (error) return;
  const entries = (data ?? [])
    .map((row: Record<string, unknown>) => {
      const id = row.id as string;
      const label =
        getRecordDisplaySummary("sources", {
          original_filename: row.original_filename,
          file_name: row.file_name,
          mime_type: row.mime_type,
        }) || id;
      return { label: `${label} (${id.slice(0, 8)}…)`, href: `${id}.md` };
    })
    .sort((a: { label: string }, b: { label: string }) =>
      a.label < b.label ? -1 : a.label > b.label ? 1 : 0
    );
  const rendered = renderIndexMarkdown("Sources", entries);
  await writeFileIfChanged(indexPath, rendered);
}

// ============================================================================
// Timeline hooks
// ============================================================================

export async function mirrorTimelineDay(date: string, cfg?: MirrorConfig): Promise<void> {
  const c = cfg ?? getMirrorConfig();
  if (!kindEnabled("timeline", c)) return;

  // Fetch all events for this date.
  const start = `${date}T00:00:00.000Z`;
  const next = nextDay(date);
  const end = `${next}T00:00:00.000Z`;
  const { data, error } = await db
    .from("timeline_events")
    .select("*")
    .gte("event_timestamp", start)
    .lt("event_timestamp", end);
  if (error) return;
  const events: RenderTimelineEventInput[] = (data ?? []).map((row: Record<string, unknown>) => ({
    id: row.id as string,
    event_type: row.event_type as string,
    event_timestamp: row.event_timestamp as string,
    source_id: (row.source_id as string | undefined) ?? null,
    source_field: (row.source_field as string | undefined) ?? null,
    entity_ids: Array.isArray(row.entity_ids) ? (row.entity_ids as string[]) : null,
    metadata: (row.metadata as Record<string, unknown> | undefined) ?? null,
  }));

  const filePath = timelineFilePath(date, c);
  if (events.length === 0) {
    await removeIfPresent(filePath);
  } else {
    const rendered = renderTimelineDayMarkdown(date, events);
    await writeFileIfChanged(filePath, rendered);
  }
  await regenerateTimelineIndex(c);
  await regenerateTopIndex(c);
}

function nextDay(date: string): string {
  // date is YYYY-MM-DD
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

async function regenerateTimelineIndex(cfg: MirrorConfig): Promise<void> {
  const p = mirrorPaths(cfg);
  const indexPath = path.join(p.timeline, "index.md");
  const { data, error } = await db.from("timeline_events").select("event_timestamp");
  if (error) return;
  const days = new Map<string, number>();
  for (const row of data ?? []) {
    const ts = (row as { event_timestamp?: string }).event_timestamp;
    if (!ts) continue;
    const date = ts.slice(0, 10);
    days.set(date, (days.get(date) ?? 0) + 1);
  }
  const entries = [...days.entries()]
    .map(([date, count]) => ({
      label: date,
      href: `${date.slice(0, 4)}/${date}.md`,
      summary: `${count} event${count === 1 ? "" : "s"}`,
    }))
    .sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  const rendered = renderIndexMarkdown("Timeline", entries);
  await writeFileIfChanged(indexPath, rendered);
}

// ============================================================================
// Schema hooks
// ============================================================================

export interface MirrorSchemaRow {
  entity_type: string;
  schema_version: string;
  schema_definition: {
    fields: Record<string, import("./canonical_markdown.js").RenderSchemaFieldDef>;
  };
  active?: boolean;
  created_at?: string;
  metadata?: { label?: string; description?: string; category?: string };
}

export async function mirrorSchema(schema: MirrorSchemaRow, cfg?: MirrorConfig): Promise<void> {
  const c = cfg ?? getMirrorConfig();
  if (!kindEnabled("schemas", c)) return;
  const input: RenderSchemaInput = {
    entity_type: schema.entity_type,
    schema_version: schema.schema_version,
    schema_definition: schema.schema_definition,
    active: schema.active,
    created_at: schema.created_at,
    metadata: schema.metadata,
  };
  const rendered = renderSchemaMarkdown(input);
  await writeFileIfChanged(schemaFilePath(schema.entity_type, c), rendered);
  await regenerateSchemasIndex(c);
  await regenerateTopIndex(c);
}

export async function removeMirrorSchema(entityType: string, cfg?: MirrorConfig): Promise<void> {
  const c = cfg ?? getMirrorConfig();
  if (!kindEnabled("schemas", c)) return;
  await removeIfPresent(schemaFilePath(entityType, c));
  await regenerateSchemasIndex(c);
  await regenerateTopIndex(c);
}

async function regenerateSchemasIndex(cfg: MirrorConfig): Promise<void> {
  const p = mirrorPaths(cfg);
  const indexPath = path.join(p.schemas, "index.md");
  const { data, error } = await db
    .from("schema_registry")
    .select("entity_type, schema_version, active, metadata")
    .eq("active", true);
  if (error) return;
  const entries = (data ?? [])
    .map((row: Record<string, unknown>) => {
      const et = row.entity_type as string;
      const metadata = row.metadata as { label?: string; description?: string } | undefined;
      const label = metadata?.label ?? et;
      return {
        label,
        href: `${slugify(et)}.md`,
        summary: metadata?.description,
      };
    })
    .sort((a: { label: string }, b: { label: string }) =>
      a.label < b.label ? -1 : a.label > b.label ? 1 : 0
    );
  const rendered = renderIndexMarkdown("Schemas", entries);
  await writeFileIfChanged(indexPath, rendered);
}

// ============================================================================
// Top-level index
// ============================================================================

async function regenerateTopIndex(cfg: MirrorConfig): Promise<void> {
  const p = mirrorPaths(cfg);
  const entries = cfg.kinds.map((kind) => ({
    label: kind,
    href: `${kind}/index.md`,
  }));
  const rendered = renderIndexMarkdown("Neotoma mirror", entries);
  await writeFileIfChanged(p.topIndex, rendered);
}

// ============================================================================
// Rebuild
// ============================================================================

export interface RebuildOptions {
  kind?: MirrorKind | "all";
  entityType?: string;
  entityId?: string;
  clean?: boolean;
  /** If set, only rebuild the profile with this id (skips regular entity mirror). */
  profileId?: string;
  /** When true, emit an error (throw) instead of a warning for git-safety violations. */
  strict?: boolean;
  /**
   * When provided, profile rebuilds fetch entity snapshots from the HTTP API
   * rather than from local SQLite. Required when entity data lives on a remote
   * server rather than the local database.
   */
  apiClient?: NeotomaApiClient;
}

export interface RebuildReport {
  kinds: MirrorKind[];
  counts: Record<MirrorKind, { written: number; unchanged: number; removed: number }>;
  profiles: Record<string, { written: number; unchanged: number; removed: number }>;
  /**
   * `--clean` outcome under the ownership manifest (issue #2939): files
   * removed, generated files kept because they were edited, removals refused
   * (symbolic links, invalid manifest), and Markdown files left in place
   * because the manifest does not record them.
   */
  safety: MirrorSafetyReport;
}

function emptyReport(): RebuildReport {
  const counts = {} as RebuildReport["counts"];
  for (const k of ALL_MIRROR_KINDS) {
    counts[k] = { written: 0, unchanged: 0, removed: 0 };
  }
  return { kinds: [], counts, profiles: {}, safety: emptySafetyReport() };
}

export async function rebuildMirror(options: RebuildOptions = {}): Promise<RebuildReport> {
  const cfg = getMirrorConfig();
  const report = emptyReport();

  await ensureDir(cfg.path);

  const session = new MirrorManifestSession(report.safety);
  await session.addRoot(cfg.path);
  for (const profile of cfg.profiles ?? []) await session.addRoot(profile.output_path);
  try {
    return await manifestSessionStore.run(session, () =>
      rebuildMirrorInSession(cfg, options, report, session)
    );
  } finally {
    // saveAll reports a failed save in report.safety.notices and never
    // throws, so it cannot replace an error raised by the rebuild itself.
    await session.saveAll();
  }
}

async function rebuildMirrorInSession(
  cfg: MirrorConfig,
  options: RebuildOptions,
  report: RebuildReport,
  session: MirrorManifestSession
): Promise<RebuildReport> {
  const kinds: MirrorKind[] =
    !options.kind || options.kind === "all"
      ? cfg.kinds
      : cfg.kinds.includes(options.kind as MirrorKind)
        ? [options.kind as MirrorKind]
        : [];
  report.kinds = kinds;

  // If a profileId is targeted, only rebuild that profile and skip the regular mirror.
  if (options.profileId) {
    const profile = (cfg.profiles ?? []).find((p) => p.id === options.profileId);
    if (profile) {
      await rebuildProfile(cfg, profile, options, report);
    }
    return report;
  }

  if (kinds.includes("entities")) {
    await rebuildEntities(cfg, options, report);
  }
  if (kinds.includes("relationships")) {
    await rebuildRelationships(cfg, options, report);
  }
  if (kinds.includes("sources")) {
    await rebuildSources(cfg, options, report);
  }
  if (kinds.includes("timeline")) {
    await rebuildTimeline(cfg, options, report);
  }
  if (kinds.includes("schemas")) {
    await rebuildSchemas(cfg, options, report);
  }

  // Also rebuild all profiles when doing a full or entities rebuild.
  if (!options.kind || options.kind === "all" || options.kind === "entities") {
    if (cfg.profiles && cfg.profiles.length > 0) {
      for (const profile of cfg.profiles) {
        await rebuildProfile(cfg, profile, options, report);
      }
    }
  }

  await regenerateTopIndex(cfg);
  // Save manifests before the git step so a batch commit includes them.
  await session.saveAll();

  // Phase 3: if git is enabled, ensure a repo exists and land either the
  // initial commit (first rebuild) or a deterministic batch commit covering
  // this rebuild pass. Import lazily to avoid loading simple-git when git is
  // disabled.
  if (cfg.git_enabled) {
    try {
      const { initMirrorRepo, ensureInitialCommit, commitMirrorBatch } =
        await import("./canonical_mirror_git.js");
      await initMirrorRepo(cfg);
      const initRes = await ensureInitialCommit(cfg);
      if (!initRes.committed) {
        // Repo already had a HEAD; record this rebuild as a batch commit.
        await commitMirrorBatch(
          {
            trigger: "rebuild",
            kinds,
          },
          cfg
        );
      }
    } catch {
      // Git failures must not break the mirror; the mirror is still a valid
      // filesystem artifact without git.
    }
  }

  // Phase 5: optional MEMORY.md auto-regeneration. Runs only when the mirror
  // is itself enabled and `memory_export.enabled` is set, so a user who opts
  // into the mirror can also opt into a single-file export without having to
  // remember to run `neotoma memory-export` manually. Failures are swallowed
  // for the same reason as git: the mirror is still a valid artifact.
  if (cfg.enabled && cfg.memory_export.enabled) {
    try {
      const { exportMemory } = await import("./memory_export.js");
      await exportMemory({
        path: cfg.memory_export.path,
        limit_lines: cfg.memory_export.limit_lines,
        order: "recency",
      });
    } catch {
      // Intentionally swallow.
    }
  }

  return report;
}

/**
 * Detect an authentication failure in an openapi-fetch error body. Matches the
 * canonical error envelope (`{ error: { code: "AUTH_REQUIRED" } }`), a bare
 * `{ code: "AUTH_REQUIRED" }`, or an HTTP 401 status surfaced on the body.
 */
export function isAuthError(apiError: unknown): boolean {
  if (!apiError || typeof apiError !== "object") return false;
  const obj = apiError as Record<string, unknown>;
  const codeFrom = (v: unknown): string | undefined => {
    if (v && typeof v === "object") {
      const c = (v as Record<string, unknown>).code;
      return typeof c === "string" ? c : undefined;
    }
    return undefined;
  };
  const code = codeFrom(obj) ?? codeFrom(obj.error);
  if (code === "AUTH_REQUIRED" || code === "ERR_UNAUTHENTICATED") return true;
  if (obj.status === 401 || obj.statusCode === 401) return true;
  return false;
}

/**
 * Rebuild a single profile: query all entities of the profile's type, filter
 * by the profile's filter, render with field exclusion, and write to output_path.
 * Emits git-safety warnings (or throws when opts.strict is set).
 */
async function rebuildProfile(
  cfg: MirrorConfig,
  profile: MirrorProfile,
  opts: RebuildOptions,
  report: RebuildReport
): Promise<void> {
  // Git safety check.
  const warn = checkProfileGitSafety(profile);
  if (warn) {
    if (opts.strict) {
      throw new Error(`[mirror profile error] ${warn}`);
    }
    process.stderr.write(`[mirror profile warning] ${warn}\n`);
  }

  if (!report.profiles[profile.id]) {
    report.profiles[profile.id] = { written: 0, unchanged: 0, removed: 0 };
  }
  const profileReport = report.profiles[profile.id];

  // Fetch entity rows — prefer the HTTP API when a client is provided so that
  // profiles work against remote servers, not only local SQLite.
  type EntityRow = Record<string, unknown>;
  let rows: EntityRow[] = [];
  if (opts.apiClient) {
    type EntitiesResp = { entities?: Array<Record<string, unknown>>; total?: number };
    const apiClientCast = opts.apiClient as unknown as {
      POST: (
        path: "/entities/query",
        args: { body: Record<string, unknown> }
      ) => Promise<{ data?: EntitiesResp; error?: unknown }>;
    };
    const { data: apiData, error: apiError } = await apiClientCast.POST("/entities/query", {
      body: {
        entity_type: profile.entity_type,
        limit: 1000,
        include_snapshots: true,
        ...(opts.entityId ? { entity_id: opts.entityId } : {}),
      },
    });
    if (apiError) {
      // Auth failures must surface as a non-zero exit, not a silent 0-file
      // success. The CLI catches thrown errors and sets process.exitCode = 1.
      if (isAuthError(apiError)) {
        throw new Error(
          `AUTH_REQUIRED: mirror rebuild for profile ${profile.id} requires authentication. ` +
            `Provide a bearer token (run \`neotoma auth login\` or set the API token) and retry.`
        );
      }
      process.stderr.write(
        `[mirror profile] API fetch failed for profile ${profile.id}: ${JSON.stringify(apiError)}\n`
      );
      throw new MirrorReadFailedError("records for a profile");
    }
    rows = (apiData?.entities ?? []) as EntityRow[];
  } else {
    let query = db.from("entity_snapshots").select("*").eq("entity_type", profile.entity_type);
    if (opts.entityId) query = query.eq("entity_id", opts.entityId);
    const { data, error } = await query;
    if (error) throw new MirrorReadFailedError("records for a profile");
    rows = (data ?? []) as EntityRow[];
  }

  const writtenPaths = new Set<string>();
  let leftInPlace = 0;

  for (const row of rows) {
    const snapshot = (row.snapshot as Record<string, unknown>) ?? {};
    if (!profileMatchesEntity(profile, profile.entity_type, snapshot)) continue;

    const entityId = row.entity_id as string;

    let schemaFieldOrder: string[] = [];
    let schemaCanonicalNameFields: import("./schema_registry.js").CanonicalNameRule[] | undefined;
    try {
      const schema = await schemaRegistry.loadActiveSchema(
        profile.entity_type,
        (row.user_id as string | undefined) ?? undefined
      );
      if (schema) {
        schemaFieldOrder = Object.keys(schema.schema_definition?.fields ?? {});
        schemaCanonicalNameFields = schema.schema_definition?.canonical_name_fields;
      }
    } catch {
      /* ignore */
    }

    // Derive canonical name from snapshot fields declared in the schema, then
    // fall back to the stored column, then entity_id.
    let canonicalName: string =
      (snapshot.canonical_name as string | undefined) ??
      (row.canonical_name as string | undefined) ??
      entityId;
    if (
      (!snapshot.canonical_name || !(row.canonical_name as string | undefined)) &&
      schemaCanonicalNameFields &&
      schemaCanonicalNameFields.length > 0
    ) {
      for (const rule of schemaCanonicalNameFields) {
        if (typeof rule === "string") {
          const val = snapshot[rule];
          if (typeof val === "string" && val.trim().length > 0) {
            canonicalName = val.trim();
            break;
          }
        } else if (typeof rule === "object" && "composite" in rule) {
          const parts = rule.composite
            .map((f) => snapshot[f])
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
          if (parts.length === rule.composite.length) {
            canonicalName = parts.join("|");
            break;
          }
        }
      }
    }

    // Withhold against the complete record before the profile drops fields.
    const shownSnapshot = await withholdStoredSnapshot(entityId, snapshot);
    const filteredSnapshot = applyProfileFieldFilter(profile, shownSnapshot);
    const renderMode = profile.render_mode ?? "entity";
    let rendered: string;
    if (renderMode === "frontmatter_content" || renderMode === "content_only") {
      rendered = renderProfileEntity(
        filteredSnapshot,
        {
          entity_id: entityId,
          entity_type: profile.entity_type,
          schema_version: (row.schema_version as string) ?? "1.0",
          computed_at: (row.computed_at as string | undefined) ?? null,
          last_observation_at: (row.last_observation_at as string | undefined) ?? null,
          observation_count: (row.observation_count as number | undefined) ?? null,
        },
        {
          render_mode: renderMode,
          frontmatter_fields: profile.frontmatter_fields,
          content_field: profile.content_field,
        }
      );
    } else {
      rendered = renderEntityMarkdown(
        {
          entity_id: entityId,
          entity_type: profile.entity_type,
          schema_version: (row.schema_version as string) ?? "1.0",
          snapshot: filteredSnapshot,
          computed_at: (row.computed_at as string | undefined) ?? null,
          observation_count: (row.observation_count as number | undefined) ?? null,
          last_observation_at: (row.last_observation_at as string | undefined) ?? null,
          provenance: undefined,
        },
        schemaFieldOrder,
        { includeProvenance: false, content_field: profile.content_field }
      );
    }

    const targetPath = profileEntityFilePath(
      profile,
      entityId,
      await shownEntityName(entityId, profile.entity_type, canonicalName, snapshot),
      shownSnapshot
    );
    writtenPaths.add(targetPath);
    const result = await writeFileIfChanged(targetPath, rendered, `${entityId}#${profile.id}`);
    profileReport[result === "written" ? "written" : "unchanged"]++;
    leftInPlace += await removeEarlierOwnedFiles(
      targetPath,
      targetPath,
      entityId,
      await storedWithheldValues(entityId, snapshot),
      cfg,
      [],
      profile.id
    );
  }

  if (opts.clean) {
    const removed = await cleanStale(profile.output_path, writtenPaths, new Set(["index.md"]));
    profileReport.removed += removed;
  }

  if (profile.index_enabled !== false) {
    await regenerateProfileIndex(profile, cfg);
  }
  // Everything else is written; the caller still hears that earlier output was left in place.
  if (leftInPlace > 0) throw new MirrorCleanupIncompleteError(leftInPlace);
}

/**
 * Manifest entries by the record they were written for, plus entries with no
 * recorded owner (which any record's cleanup must still weigh). Built once for
 * a rebuild so each record looks at its own entries, not every entry.
 */
function indexManifestByRecord(root: { files: Map<string, string>; owners: Map<string, string> }): {
  byRecord: Map<string, string[]>;
  ownerless: Array<{ rel: string; folded: string }>;
} {
  const byRecord = new Map<string, string[]>();
  const ownerless: Array<{ rel: string; folded: string }> = [];
  for (const rel of root.files.keys()) {
    const id = splitOwner(root.owners.get(rel)).id;
    if (id === undefined) {
      ownerless.push({ rel, folded: foldForCompare(rel) });
      continue;
    }
    const list = byRecord.get(id);
    if (list) list.push(rel);
    else byRecord.set(id, [rel]);
  }
  return { byRecord, ownerless };
}

/**
 * The entries one record's cleanup needs to weigh in a rebuild: those written
 * for it, and entries with no recorded owner only when their name carries this
 * record's id suffix or one of its withheld values. Other entries cannot be
 * this record's, and reading each of them per record would cost a read per
 * pair of records.
 */
function candidatesFor(
  entityId: string,
  values: ReadonlySet<string>,
  index: ReturnType<typeof indexManifestByRecord>
): string[] {
  const suffix = shortHash(entityId);
  const folded = [...values].map((value) => foldForCompare(value)).filter(Boolean);
  const out = [...(index.byRecord.get(entityId) ?? [])];
  for (const { rel, folded: name } of index.ownerless) {
    if (rel.includes(suffix) || folded.some((needle) => name.includes(needle))) out.push(rel);
  }
  return out;
}

async function rebuildEntities(
  cfg: MirrorConfig,
  opts: RebuildOptions,
  report: RebuildReport
): Promise<void> {
  const p = mirrorPaths(cfg);

  let query = db.from("entity_snapshots").select("*");
  if (opts.entityType) query = query.eq("entity_type", opts.entityType);
  if (opts.entityId) query = query.eq("entity_id", opts.entityId);
  const { data, error } = await query;
  if (error) throw new MirrorReadFailedError("records");

  const writtenPaths = new Set<string>();
  let leftInPlace = 0;
  const rebuildRoot = manifestSessionStore.getStore()?.rootFor(path.join(cfg.path, "x"));
  const manifestIndex = rebuildRoot ? indexManifestByRecord(rebuildRoot) : undefined;
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const entity: MirrorEntityRow = {
      entity_id: row.entity_id as string,
      entity_type: row.entity_type as string,
      schema_version: row.schema_version as string,
      snapshot: (row.snapshot as Record<string, unknown>) ?? {},
      computed_at: (row.computed_at as string | undefined) ?? null,
      observation_count: (row.observation_count as number | undefined) ?? null,
      last_observation_at: (row.last_observation_at as string | undefined) ?? null,
      provenance: (row.provenance as Record<string, string> | undefined) ?? null,
      canonical_name:
        ((row.snapshot as Record<string, unknown> | undefined)?.canonical_name as
          | string
          | undefined) ?? null,
      user_id: (row.user_id as string | undefined) ?? null,
    };
    const targetPath = entityFilePath(
      entity.entity_type,
      entity.entity_id,
      entity.canonical_name &&
        (await shownEntityName(
          entity.entity_id,
          entity.entity_type,
          entity.canonical_name,
          entity.snapshot
        )),
      cfg
    );
    writtenPaths.add(targetPath);
    // The same view of the record as an incremental write: withheld against every stored version.
    const heldValues = await storedWithheldValues(entity.entity_id, entity.snapshot);
    const { shown: shownSnapshot } = withholdSnapshotHolding(entity.snapshot, heldValues);
    // Use direct render path (avoid per-call index regeneration).
    let schemaFieldOrder: string[] = [];
    try {
      const schema = await schemaRegistry.loadActiveSchema(
        entity.entity_type,
        entity.user_id ?? undefined
      );
      if (schema) {
        schemaFieldOrder = Object.keys(schema.schema_definition?.fields ?? {});
      }
    } catch {
      /* ignore */
    }
    const rendered = renderEntityMarkdown(
      {
        entity_id: entity.entity_id,
        entity_type: entity.entity_type,
        schema_version: entity.schema_version,
        snapshot: shownSnapshot,
        computed_at: entity.computed_at,
        observation_count: entity.observation_count,
        last_observation_at: entity.last_observation_at,
        provenance: entity.provenance ?? undefined,
      },
      schemaFieldOrder,
      { includeProvenance: true }
    );
    const result = await writeFileIfChanged(targetPath, rendered, entity.entity_id);
    report.counts.entities[result === "written" ? "written" : "unchanged"]++;
    leftInPlace += await removeEarlierOwnedFiles(
      targetPath,
      targetPath,
      entity.entity_id,
      heldValues,
      cfg,
      [],
      undefined,
      manifestIndex ? candidatesFor(entity.entity_id, heldValues, manifestIndex) : undefined
    );
  }

  if (opts.clean) {
    const removed = await cleanStale(
      opts.entityType ? path.join(p.entities, slugify(opts.entityType)) : p.entities,
      writtenPaths,
      /* preserveNames */ new Set(["index.md"])
    );
    report.counts.entities.removed += removed;
  }

  // Regenerate indexes once per affected type and root.
  const touchedTypes = new Set<string>();
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    touchedTypes.add(row.entity_type as string);
  }
  for (const t of touchedTypes) await regenerateEntityTypeIndex(t, cfg);
  await regenerateEntitiesRootIndex(cfg);
  if (leftInPlace > 0) throw new MirrorCleanupIncompleteError(leftInPlace);
}

async function rebuildRelationships(
  cfg: MirrorConfig,
  opts: RebuildOptions,
  report: RebuildReport
): Promise<void> {
  const p = mirrorPaths(cfg);

  const query = db.from("relationship_snapshots").select("*");
  if (opts.entityId) {
    // We can't filter in one query; fetch then filter in memory for correctness.
  }
  const { data, error } = await query;
  if (error) return;
  const filtered = (data ?? []).filter((row: Record<string, unknown>) => {
    const r = row as Record<string, unknown>;
    if (
      opts.entityId &&
      r.source_entity_id !== opts.entityId &&
      r.target_entity_id !== opts.entityId
    ) {
      return false;
    }
    return true;
  });

  const writtenPaths = new Set<string>();
  const touchedTypes = new Set<string>();
  for (const row of filtered as Array<Record<string, unknown>>) {
    const relRow: MirrorRelationshipRow = {
      relationship_key: row.relationship_key as string,
      relationship_type: row.relationship_type as string,
      source_entity_id: row.source_entity_id as string,
      target_entity_id: row.target_entity_id as string,
      schema_version: row.schema_version as string | undefined,
      snapshot: (row.snapshot as Record<string, unknown>) ?? {},
      computed_at: (row.computed_at as string | undefined) ?? null,
      observation_count: (row.observation_count as number | undefined) ?? null,
      last_observation_at: (row.last_observation_at as string | undefined) ?? null,
      provenance: (row.provenance as Record<string, string> | undefined) ?? null,
    };
    const targetPath = relationshipFilePath(
      relRow.relationship_key,
      relRow.relationship_type,
      relRow.source_entity_id,
      relRow.target_entity_id,
      cfg
    );
    writtenPaths.add(targetPath);
    touchedTypes.add(relRow.relationship_type);
    const rendered = renderRelationshipMarkdown(
      {
        relationship_key: relRow.relationship_key,
        relationship_type: relRow.relationship_type,
        source_entity_id: relRow.source_entity_id,
        target_entity_id: relRow.target_entity_id,
        schema_version: relRow.schema_version,
        snapshot: relRow.snapshot,
        computed_at: relRow.computed_at,
        observation_count: relRow.observation_count,
        last_observation_at: relRow.last_observation_at,
        provenance: relRow.provenance ?? undefined,
      },
      {
        includeProvenance: true,
        resolveEntityDisplay: await buildEntityDisplayResolver([
          relRow.source_entity_id,
          relRow.target_entity_id,
        ]),
      }
    );
    const result = await writeFileIfChanged(targetPath, rendered);
    report.counts.relationships[result === "written" ? "written" : "unchanged"]++;
  }

  if (opts.clean) {
    const removed = await cleanStale(p.relationships, writtenPaths, new Set(["index.md"]));
    report.counts.relationships.removed += removed;
  }
  for (const t of touchedTypes) await regenerateRelationshipTypeIndex(t, cfg);
  await regenerateRelationshipsRootIndex(cfg);
}

async function rebuildSources(
  cfg: MirrorConfig,
  opts: RebuildOptions,
  report: RebuildReport
): Promise<void> {
  const p = mirrorPaths(cfg);
  const { data, error } = await db.from("sources").select("*");
  if (error) return;
  const writtenPaths = new Set<string>();
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const source: MirrorSourceRow = {
      id: row.id as string,
      content_hash: (row.content_hash as string) ?? "",
      mime_type: (row.mime_type as string) ?? "application/octet-stream",
      file_name: (row.file_name as string | undefined) ?? null,
      original_filename: (row.original_filename as string | undefined) ?? null,
      byte_size:
        (row.file_size as number | undefined) ?? (row.byte_size as number | undefined) ?? null,
      source_type: (row.source_type as string) ?? "unknown",
      source_agent_id: (row.source_agent_id as string | undefined) ?? null,
      source_metadata: (row.provenance as Record<string, unknown> | undefined) ?? null,
      created_at: (row.created_at as string | undefined) ?? null,
      storage_status: (row.storage_status as string | undefined) ?? null,
    };
    const targetPath = sourceFilePath(source.id, cfg);
    writtenPaths.add(targetPath);
    const rendered = renderSourceMarkdown(
      {
        id: source.id,
        content_hash: source.content_hash,
        mime_type: source.mime_type,
        file_name: source.file_name,
        original_filename: source.original_filename,
        byte_size: source.byte_size,
        source_type: source.source_type,
        source_agent_id: source.source_agent_id,
        source_metadata: source.source_metadata,
        created_at: source.created_at,
        storage_status: source.storage_status,
      },
      { apiBase: config.apiBase }
    );
    const result = await writeFileIfChanged(targetPath, rendered);
    report.counts.sources[result === "written" ? "written" : "unchanged"]++;
  }
  if (opts.clean) {
    const removed = await cleanStale(p.sources, writtenPaths, new Set(["index.md"]));
    report.counts.sources.removed += removed;
  }
  await regenerateSourcesIndex(cfg);
}

async function rebuildTimeline(
  cfg: MirrorConfig,
  opts: RebuildOptions,
  report: RebuildReport
): Promise<void> {
  const p = mirrorPaths(cfg);
  const { data, error } = await db.from("timeline_events").select("*");
  if (error) return;
  const byDay = new Map<string, RenderTimelineEventInput[]>();
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const ts = (row.event_timestamp as string) ?? "";
    const date = ts.slice(0, 10);
    if (!date) continue;
    const evt: RenderTimelineEventInput = {
      id: row.id as string,
      event_type: (row.event_type as string) ?? "event",
      event_timestamp: ts,
      source_id: (row.source_id as string | undefined) ?? null,
      source_field: (row.source_field as string | undefined) ?? null,
      entity_ids: Array.isArray(row.entity_ids) ? (row.entity_ids as string[]) : null,
      metadata: (row.metadata as Record<string, unknown> | undefined) ?? null,
    };
    const list = byDay.get(date) ?? [];
    list.push(evt);
    byDay.set(date, list);
  }
  const writtenPaths = new Set<string>();
  for (const [date, events] of byDay.entries()) {
    const target = timelineFilePath(date, cfg);
    writtenPaths.add(target);
    const rendered = renderTimelineDayMarkdown(date, events);
    const result = await writeFileIfChanged(target, rendered);
    report.counts.timeline[result === "written" ? "written" : "unchanged"]++;
  }
  if (opts.clean) {
    const removed = await cleanStale(p.timeline, writtenPaths, new Set(["index.md"]));
    report.counts.timeline.removed += removed;
  }
  await regenerateTimelineIndex(cfg);
}

async function rebuildSchemas(
  cfg: MirrorConfig,
  opts: RebuildOptions,
  report: RebuildReport
): Promise<void> {
  const p = mirrorPaths(cfg);
  let query = db.from("schema_registry").select("*").eq("active", true);
  if (opts.entityType) query = query.eq("entity_type", opts.entityType);
  const { data, error } = await query;
  if (error) return;
  const writtenPaths = new Set<string>();
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const schema: MirrorSchemaRow = {
      entity_type: row.entity_type as string,
      schema_version: (row.schema_version as string) ?? "1.0",
      schema_definition: (row.schema_definition as MirrorSchemaRow["schema_definition"]) ?? {
        fields: {},
      },
      active: row.active as boolean | undefined,
      created_at: row.created_at as string | undefined,
      metadata: row.metadata as MirrorSchemaRow["metadata"],
    };
    const target = schemaFilePath(schema.entity_type, cfg);
    writtenPaths.add(target);
    const rendered = renderSchemaMarkdown({
      entity_type: schema.entity_type,
      schema_version: schema.schema_version,
      schema_definition: schema.schema_definition,
      active: schema.active,
      created_at: schema.created_at,
      metadata: schema.metadata,
    });
    const result = await writeFileIfChanged(target, rendered);
    report.counts.schemas[result === "written" ? "written" : "unchanged"]++;
  }
  if (opts.clean) {
    const removed = await cleanStale(p.schemas, writtenPaths, new Set(["index.md"]));
    report.counts.schemas.removed += removed;
  }
  await regenerateSchemasIndex(cfg);
}

/**
 * `--clean` for one scope directory: remove only mirror output files the
 * ownership manifest records, that no scope of this run generated (the
 * session keeps a run-wide set), whose content still matches the
 * recorded hash, and with no symbolic link in the path; then remove only
 * mirror-created folders left empty. Returns count removed.
 */
async function cleanStale(
  dir: string,
  keep: Set<string>,
  preserveNames: Set<string>
): Promise<number> {
  const session = manifestSessionStore.getStore();
  if (!session) return 0;
  const root = session.rootFor(dir);
  if (!root) return 0;
  return root.clean(dir, keep, preserveNames, session.report);
}

// ============================================================================
// Status
// ============================================================================

export interface MirrorStatus {
  enabled: boolean;
  path: string;
  kinds: MirrorKind[];
  git_enabled: boolean;
  counts: Record<MirrorKind, number>;
}

export async function getMirrorStatus(cfg?: MirrorConfig): Promise<MirrorStatus> {
  const c = cfg ?? getMirrorConfig();
  const counts = {} as Record<MirrorKind, number>;
  const p = mirrorPaths(c);
  for (const kind of ALL_MIRROR_KINDS) {
    counts[kind] = await countMarkdownFiles((p as Record<string, string>)[kind]);
  }
  return {
    enabled: c.enabled,
    path: c.path,
    kinds: c.kinds,
    git_enabled: c.git_enabled,
    counts,
  };
}

async function countMarkdownFiles(dir: string): Promise<number> {
  let count = 0;
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += await countMarkdownFiles(full);
    else if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "index.md") count++;
  }
  return count;
}
