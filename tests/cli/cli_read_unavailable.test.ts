import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

type CliModule = {
  runCli: (argv: string[]) => Promise<void>;
};

const unavailableBody = {
  error_code: "READ_UNAVAILABLE",
  message: "The read could not be completed; the answer is unknown. Retry shortly.",
  details: { retry_after_seconds: 3 },
};

async function withTempHome<T>(callback: () => Promise<T>): Promise<T> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "neotoma-cli-read-unavailable-"));
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = tempDir;
  process.env.USERPROFILE = tempDir;
  try {
    const configDir = path.join(tempDir, ".config", "neotoma");
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      path.join(configDir, "config.json"),
      JSON.stringify({
        base_url: "http://localhost:9999",
        access_token: "token-test",
        expires_at: "2099-01-01T00:00:00Z",
      })
    );
    return await callback();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  }
}

async function loadCli(): Promise<CliModule> {
  vi.resetModules();
  return (await import("../../src/cli/index.ts")) as CliModule;
}

describe("CLI reads that the server could not complete", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    process.exitCode = undefined;
  });

  it.each([
    ["entities list", ["entities", "list", "--json"]],
    ["entities get", ["entities", "get", "ent_probe", "--json"]],
  ])(
    "%s reports READ_UNAVAILABLE as an error, never as an empty or missing result",
    async (_name, args) => {
      await withTempHome(async () => {
        vi.stubGlobal(
          "fetch",
          vi.fn(
            async () =>
              new Response(JSON.stringify(unavailableBody), {
                status: 503,
                headers: { "Content-Type": "application/json", "Retry-After": "3" },
              })
          )
        );
        const out: string[] = [];
        const err: string[] = [];
        vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
          out.push(String(chunk));
          return true;
        });
        vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
          err.push(String(chunk));
          return true;
        });
        vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
          err.push(parts.map(String).join(" "));
        });
        vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
          out.push(parts.map(String).join(" "));
        });
        const exit = vi.spyOn(process, "exit").mockImplementation((() => {
          throw new Error("process.exit called");
        }) as never);

        const { runCli } = await loadCli();
        let failed = false;
        try {
          await runCli(["node", "cli", ...args]);
        } catch (e) {
          failed = true;
          err.push(String((e as Error)?.message));
        }

        const combined = `${out.join("")}\n${err.join("")}`;
        expect(failed || process.exitCode === 1 || exit.mock.calls.length > 0).toBe(true);
        expect(combined).toContain("READ_UNAVAILABLE");
        expect(combined).not.toMatch(/"entities"\s*:\s*\[\s*\]/);
        expect(combined).not.toMatch(/not found/i);
      });
    }
  );
});
