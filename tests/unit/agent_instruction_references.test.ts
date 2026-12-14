/**
 * Every repository path that AGENTS.md or foundation-config.yaml points an agent at
 * must exist in the working tree.
 *
 * Both files once sent agents to docs/context/index_rules.mdc and
 * docs/foundation/agent_instructions_rules.mdc after those files were deleted, so an
 * agent following the loading order read nothing. This test fails on any such
 * dangling reference.
 *
 * No network access and no build step: this reads files from the working tree.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import yaml from "js-yaml";
import { describe, expect, it } from "vitest";

import { gitSync } from "../helpers/git_env";

const REPO_ROOT = path.resolve(__dirname, "../..");

const PATH_EXTENSIONS = /\.(md|mdc|yaml|yml|json|ts|tsx|js|mjs|cjs|sh|py|toml)$/;

/** A repo-relative path token: no spaces, globs, placeholders, URLs, or leading slash. */
const PATH_TOKEN = /^\.?[A-Za-z0-9_][\w.-]*(\/[\w.-]+)*\/?$/;

/** Backticked tokens in AGENTS.md that contain a slash but are not repository paths. */
const AGENTS_MD_NON_PATHS: Record<string, string> = {
  "owner/repo": "example of a qualified repository name in the verification discipline section",
};

/**
 * foundation-config.yaml values that name paths created at runtime or by the
 * operator, keyed by the dotted YAML key that holds them. Every other path-like
 * value in the file must exist.
 */
const CONFIG_RUNTIME_PATHS: Record<string, string> = {
  "conventions.shell.scripts": "a file naming pattern, not a path",
  "testing.test_file_suffix": "a file name suffix, not a path",
  "security.pre_commit_audit.protected_paths.1": "data/ is the local data directory; gitignored",
  "security.credential_management.secrets_manager.storage_path":
    "encrypted secrets store; created locally when the secrets manager is enabled",
  "security.credential_management.secrets_manager.key_path":
    "secrets key; created locally when the secrets manager is enabled",
  "tooling.secrets.storage_path": "encrypted secrets store; created locally when enabled",
  "tooling.secrets.key_path": "secrets key; created locally when enabled",
  "tooling.error_reporting.output_directory": "error report output directory; created at runtime",
};

function looksLikePath(token: string): boolean {
  if (!PATH_TOKEN.test(token)) return false;
  return token.includes("/") || PATH_EXTENSIONS.test(token);
}

function trackedBasenames(): Set<string> {
  const files = gitSync(["ls-files"], { cwd: REPO_ROOT })
    .split("\n")
    .filter(Boolean);
  return new Set(files.map((file) => path.basename(file)));
}

/**
 * Collects path references from Markdown: backticked tokens, Markdown link targets,
 * and bare slash-containing file paths in prose and HTML comments.
 */
export function collectMarkdownPathReferences(markdown: string): string[] {
  const text = markdown.replace(/\\`/g, "`");
  const refs = new Set<string>();

  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    const token = match[1].trim();
    if (looksLikePath(token)) refs.add(token);
  }
  for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1].split("#")[0];
    if (target && !/^[a-z]+:/i.test(target) && looksLikePath(target)) refs.add(target);
  }
  for (const match of text.matchAll(/(?:^|[\s(])((?:\.?[\w-]+\/)+[\w.-]+)(?=[\s),;]|$)/gm)) {
    const token = match[1].replace(/[.,;]+$/, "");
    if (PATH_EXTENSIONS.test(token) && looksLikePath(token)) refs.add(token);
  }
  return [...refs].sort();
}

/** Returns the references that do not resolve to a file or directory in the repository. */
export function findMissingReferences(
  refs: string[],
  allowed: Record<string, string>,
  basenames: Set<string>
): string[] {
  return refs.filter((ref) => {
    if (ref in allowed) return false;
    if (existsSync(path.join(REPO_ROOT, ref))) return false;
    // A bare filename (for example `philosophy.md` under a "from docs/foundation/" list)
    // is resolved against every tracked file's basename.
    if (!ref.includes("/") && basenames.has(ref)) return false;
    return true;
  });
}

/** Collects every string value in a parsed YAML document with its dotted key path. */
export function collectConfigPathValues(
  node: unknown,
  keyPath = ""
): { key: string; value: string }[] {
  if (typeof node === "string") {
    return looksLikePath(node) ? [{ key: keyPath, value: node }] : [];
  }
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => collectConfigPathValues(item, `${keyPath}.${index}`));
  }
  if (node && typeof node === "object") {
    return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
      collectConfigPathValues(value, keyPath ? `${keyPath}.${key}` : key)
    );
  }
  return [];
}

describe("agent instruction file references", () => {
  const basenames = trackedBasenames();

  it("AGENTS.md references only paths that exist", () => {
    const refs = collectMarkdownPathReferences(
      readFileSync(path.join(REPO_ROOT, "AGENTS.md"), "utf8")
    );
    // Guard against a collector that silently finds nothing.
    expect(refs).toContain("install.md");
    expect(refs).toContain("docs/architecture/change_guardrails_rules.mdc");

    expect(findMissingReferences(refs, AGENTS_MD_NON_PATHS, basenames)).toEqual([]);
  });

  it(".claude/CLAUDE.md references only paths that exist", () => {
    const refs = collectMarkdownPathReferences(
      readFileSync(path.join(REPO_ROOT, ".claude/CLAUDE.md"), "utf8")
    );
    expect(refs).toContain("install.md");
    expect(refs).toContain("docs/README.md");

    expect(findMissingReferences(refs, AGENTS_MD_NON_PATHS, basenames)).toEqual([]);
  });

  it("docs/NEOTOMA_MANIFEST.md, which AGENTS.md names as mandatory, references only paths that exist", () => {
    const refs = collectMarkdownPathReferences(
      readFileSync(path.join(REPO_ROOT, "docs/NEOTOMA_MANIFEST.md"), "utf8")
    );
    expect(refs).toContain("docs/foundation/core_identity.md");

    expect(findMissingReferences(refs, {}, basenames)).toEqual([]);
  });

  it("foundation-config.yaml references only paths that exist", () => {
    const config = yaml.load(readFileSync(path.join(REPO_ROOT, "foundation-config.yaml"), "utf8"));
    const values = collectConfigPathValues(config);
    expect(values.map((entry) => entry.key)).toContain("agent_instructions.location");

    const missing = values.filter(
      ({ key, value }) => !(key in CONFIG_RUNTIME_PATHS) && !existsSync(path.join(REPO_ROOT, value))
    );
    expect(missing).toEqual([]);
  });

  it("every runtime-path allowance still names a path-like value in foundation-config.yaml", () => {
    const config = yaml.load(readFileSync(path.join(REPO_ROOT, "foundation-config.yaml"), "utf8"));
    const keys = new Set(collectConfigPathValues(config).map((entry) => entry.key));
    expect(Object.keys(CONFIG_RUNTIME_PATHS).filter((key) => !keys.has(key))).toEqual([]);
  });

  it("flags a dangling reference and accepts an existing one", () => {
    const refs = collectMarkdownPathReferences(
      [
        "<!-- Generated from docs/context/index_rules.mdc -->",
        "Read `docs/foundation/agent_instructions_rules.mdc` and `install.md`.",
        "- `agent_instructions_rules.mdc` — bare name",
        "See [arch](docs/architecture/architecture.md) and `owner/repo` and `/store`.",
      ].join("\n")
    );
    expect(findMissingReferences(refs, AGENTS_MD_NON_PATHS, basenames)).toEqual([
      "agent_instructions_rules.mdc",
      "docs/context/index_rules.mdc",
      "docs/foundation/agent_instructions_rules.mdc",
    ]);
  });
});
