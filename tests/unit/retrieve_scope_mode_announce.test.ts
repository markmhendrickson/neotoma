/**
 * The startup log line that names the retrieve-scope mode.
 */

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { announceAgentRetrieveMode } from "../../src/services/agent_capabilities.js";
import { logger } from "../../src/utils/logger.js";

const SETTING = "NEOTOMA_ENFORCE_AGENT_RETRIEVE";

describe("announceAgentRetrieveMode", () => {
  const previous = process.env[SETTING];
  afterEach(() => {
    if (previous === undefined) delete process.env[SETTING];
    else process.env[SETTING] = previous;
    vi.restoreAllMocks();
  });

  function announce(value: string | undefined): { returned: string; lines: string[] } {
    if (value === undefined) delete process.env[SETTING];
    else process.env[SETTING] = value;
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const returned = announceAgentRetrieveMode();
    const lines = info.mock.calls.map((c) => String(c[0]));
    info.mockRestore();
    warn.mockRestore();
    return { returned, lines };
  }

  it("logs exactly one line naming the mode, with no other detail", () => {
    for (const [value, mode] of [
      ["1", "enforce"],
      ["audit", "audit"],
    ] as const) {
      const { returned, lines } = announce(value);
      expect(returned).toBe(mode);
      expect(lines).toEqual([JSON.stringify({ event: "retrieve_scope_mode", mode })]);
    }
  });

  it("reports off for unset and for any value other than 1 or audit", () => {
    for (const value of [undefined, "", "0", "true", "yes", "on", "enforce", "AUDIT", " audit"]) {
      const { returned, lines } = announce(value);
      expect(returned, String(value)).toBe("off");
      expect(lines, String(value)).toEqual([
        JSON.stringify({ event: "retrieve_scope_mode", mode: "off" }),
      ]);
    }
  });

  it("warns once, without echoing the value, for a set but unrecognised value", () => {
    for (const value of ["AUDIT", "true", "0", "yes", "enforce", " audit", "zq9-marker-value"]) {
      process.env[SETTING] = value;
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
      announceAgentRetrieveMode();
      const warned = warn.mock.calls.map((c) => String(c[0]));
      const infos = info.mock.calls.map((c) => String(c[0]));
      warn.mockRestore();
      info.mockRestore();
      expect(infos, value).toEqual([JSON.stringify({ event: "retrieve_scope_mode", mode: "off" })]);
      expect(warned, value).toHaveLength(1);
      const parsed = JSON.parse(warned[0]);
      expect(parsed.event).toBe("retrieve_scope_setting_unrecognised");
      expect(parsed.message).toMatch(/not recognised and is treated as off/);
      expect(Object.keys(parsed).sort()).toEqual(["event", "message", "mode"]);
      expect(warned[0]).not.toContain("zq9-marker-value");
    }
  });

  it("does not warn for unset, empty, 1 or audit", () => {
    for (const value of [undefined, "", "1", "audit"]) {
      if (value === undefined) delete process.env[SETTING];
      else process.env[SETTING] = value;
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      vi.spyOn(logger, "info").mockImplementation(() => undefined);
      announceAgentRetrieveMode();
      expect(warn.mock.calls, String(value)).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it("is called when the HTTP server starts", () => {
    const source = readFileSync("src/actions.ts", "utf8");
    const start = source.indexOf("export async function startHTTPServer()");
    expect(start).toBeGreaterThan(0);
    expect(source.slice(start, start + 3000)).toContain("announceAgentRetrieveMode()");
  });
});
