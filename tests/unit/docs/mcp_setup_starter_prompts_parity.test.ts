/**
 * Parity between the MCP client setup guides and docs/developer/mcp_starter_prompts.md.
 *
 * Every client guide named mcp_*_setup.md (under docs/ or packages/claude-code-plugin/)
 * must end its setup with the after-connect section: the heading, a copy-paste fence
 * holding the starter prompt, and a link to the starter prompts doc. The starter
 * prompts doc must still carry each prompt kind it names, each with its own fence.
 *
 * No network access and no build step: this reads files from the working tree.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const GUIDE_ROOTS = ["docs", "packages/claude-code-plugin"];
const GUIDE_NAME = /^mcp_.+_setup\.md$/;
const AFTER_CONNECT_HEADING = "## After you connect: starter prompts";
const STARTER_PROMPTS_DOC = "docs/developer/mcp_starter_prompts.md";

/** The four prompt kinds the starter prompts doc names, as its section headings. */
const PROMPT_KIND_HEADINGS = [
  "## Lookup",
  "## Relationship",
  "## Save something new",
  "## Keep it in scope",
];

/** The same four kinds as the copy-paste starter prompt asks the agent for them. */
const PROMPT_KIND_PHRASES = [
  "one lookup",
  "one relationship question",
  "one thing to save",
  "one scoped summary",
];

/**
 * The empty-instance fallback: the starter prompt must tell the agent to leave out
 * conversation bookkeeping, so a newly connected instance still counts as empty.
 */
const EMPTY_FALLBACK_PHRASES = [
  "conversation bookkeeping",
  "conversation_message",
  "agent_message",
];

function findGuides(dir: string): string[] {
  const abs = path.join(REPO_ROOT, dir);
  const found: string[] = [];
  for (const name of readdirSync(abs).sort()) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const rel = path.join(dir, name);
    if (statSync(path.join(REPO_ROOT, rel)).isDirectory()) {
      found.push(...findGuides(rel));
    } else if (GUIDE_NAME.test(name)) {
      found.push(rel);
    }
  }
  return found;
}

/**
 * Returns the body of the `##` section that starts with `heading`, up to the next
 * `## ` heading, or null when the heading line is absent. Fenced lines are skipped
 * when looking for the next heading.
 */
export function sectionBody(markdown: string, heading: string): string | null {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start === -1) return null;
  const body: string[] = [];
  let inFence = false;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("```")) inFence = !inFence;
    if (!inFence && line.startsWith("## ")) break;
    body.push(line);
  }
  return body.join("\n");
}

/** Contents of every non-empty fenced block in `body`. */
export function fencedBlocks(body: string): string[] {
  const blocks: string[] = [];
  const re = /^```[^\n]*\n([\s\S]*?)^```/gm;
  for (const match of body.matchAll(re)) {
    if (match[1].trim().length > 0) blocks.push(match[1]);
  }
  return blocks;
}

/** Problems with one guide's after-connect section; empty when it conforms. */
export function guideProblems(markdown: string): string[] {
  const body = sectionBody(markdown, AFTER_CONNECT_HEADING);
  if (body === null) return [`missing heading "${AFTER_CONNECT_HEADING}"`];
  const problems: string[] = [];
  const blocks = fencedBlocks(body);
  if (blocks.length === 0) problems.push("no copy-paste fence under the after-connect heading");
  for (const phrase of PROMPT_KIND_PHRASES) {
    if (!blocks.some((block) => block.includes(phrase))) {
      problems.push(`starter prompt fence does not ask for "${phrase}"`);
    }
  }
  for (const phrase of EMPTY_FALLBACK_PHRASES) {
    if (!blocks.some((block) => block.includes(phrase))) {
      problems.push(`starter prompt fence does not exclude "${phrase}" from the empty check`);
    }
  }
  if (!body.includes("mcp_starter_prompts.md")) {
    problems.push("after-connect section does not link mcp_starter_prompts.md");
  }
  return problems;
}

const guides = [...new Set(GUIDE_ROOTS.flatMap(findGuides))];

describe("MCP setup guides: after-connect starter prompts", () => {
  it("finds the known client guides", () => {
    // A glob that silently matches nothing would pass every per-guide check.
    expect(guides).toContain("docs/developer/mcp_cursor_setup.md");
    expect(guides).toContain("docs/developer/mcp_claude_code_setup.md");
    expect(guides.length).toBeGreaterThanOrEqual(9);
  });

  it.each(guides)("%s has the after-connect heading and a copy-paste fence", (guide) => {
    const markdown = readFileSync(path.join(REPO_ROOT, guide), "utf8");
    expect(guideProblems(markdown)).toEqual([]);
  });

  it("fails a guide whose after-connect heading is removed", () => {
    const markdown = readFileSync(
      path.join(REPO_ROOT, "docs/developer/mcp_cursor_setup.md"),
      "utf8"
    );
    expect(guideProblems(markdown)).toEqual([]);
    const withoutHeading = markdown.replace(AFTER_CONNECT_HEADING, "## Next steps");
    expect(withoutHeading).not.toBe(markdown);
    expect(guideProblems(withoutHeading)).toEqual([`missing heading "${AFTER_CONNECT_HEADING}"`]);
  });

  it("fails a guide whose after-connect section has no fence", () => {
    const markdown = `${AFTER_CONNECT_HEADING}\n\nSee [prompts](mcp_starter_prompts.md).\n\n## Next\n\n\`\`\`\none lookup\n\`\`\`\n`;
    expect(guideProblems(markdown)).toContain(
      "no copy-paste fence under the after-connect heading"
    );
  });

  it("fails a guide whose starter prompt drops the bookkeeping exclusion", () => {
    const markdown = readFileSync(
      path.join(REPO_ROOT, "docs/developer/mcp_cursor_setup.md"),
      "utf8"
    );
    const withoutFallback = markdown.replaceAll("conversation bookkeeping", "chat history");
    expect(withoutFallback).not.toBe(markdown);
    expect(guideProblems(withoutFallback)).toEqual([
      'starter prompt fence does not exclude "conversation bookkeeping" from the empty check',
    ]);
  });
});

describe("MCP starter prompts doc: prompt kinds", () => {
  const markdown = readFileSync(path.join(REPO_ROOT, STARTER_PROMPTS_DOC), "utf8");

  it("names the four prompt kinds in its intro", () => {
    expect(markdown).toContain(
      "looking something up, following a relationship, saving something new, and keeping a summary in scope"
    );
  });

  it.each(PROMPT_KIND_HEADINGS)("has the %s prompt with a copy-paste fence", (heading) => {
    const body = sectionBody(markdown, heading);
    expect(body, `missing heading "${heading}"`).not.toBeNull();
    expect(fencedBlocks(body ?? "").length).toBeGreaterThan(0);
  });

  it("its own-data starter prompt asks for every kind", () => {
    const body = sectionBody(markdown, "## Start here: prompts from your own data");
    const blocks = fencedBlocks(body ?? "");
    for (const phrase of [...PROMPT_KIND_PHRASES, ...EMPTY_FALLBACK_PHRASES]) {
      expect(
        blocks.some((block) => block.includes(phrase)),
        phrase
      ).toBe(true);
    }
  });

  it("says graph exploration makes no domain-data write but the conversation is still persisted", () => {
    expect(markdown).not.toContain("It stores nothing.");
    expect(markdown).toContain("makes no domain-data write");
    expect(markdown).toContain("The agent still persists the conversation as usual.");
  });
});
