/**
 * The audit log of the agent-grant retrieve scope: what a line holds, how
 * repeats fold, and that memory stays bounded.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RETRIEVE_SCOPE_AUDIT_MAX_KEYS,
  RETRIEVE_SCOPE_AUDIT_WINDOW_MS,
  flushRetrieveScopeAudit,
  getRetrieveScopeAuditCounters,
  recordRetrieveScopeAudit,
  resetRetrieveScopeAudit,
  runInRetrieveAuditOperation,
  retrieveAuditRunIdFromHeaders,
  sanitizeRetrieveAuditRunId,
  type RetrieveAuditEvent,
} from "../../src/services/retrieve_scope_audit.js";
import { logger } from "../../src/utils/logger.js";

const event = (over: Partial<RetrieveAuditEvent> = {}): RetrieveAuditEvent => ({
  agentLabel: "agent-a",
  operation: "op_a",
  outcome: "would_refuse",
  requestedTypes: ["contact"],
  allowedTypes: ["task"],
  allowsAll: false,
  ...over,
});

describe("retrieve scope audit log", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  const lines = (): Array<Record<string, unknown>> =>
    warn.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    resetRetrieveScopeAudit();
  });
  afterEach(() => {
    resetRetrieveScopeAudit();
    warn.mockRestore();
    vi.useRealTimers();
  });

  it("writes one structured line with only names, counts and a null run id", () => {
    recordRetrieveScopeAudit(event({ requestedTypes: [], allowedTypes: ["note", "task"] }));
    expect(lines()).toEqual([
      {
        event: "retrieve_scope_audit",
        agent_label: "agent-a",
        operation: "op_a",
        tool: null,
        outcome: "would_refuse",
        entity_types: ["*"],
        allowed_types: ["note", "task"],
        allowed_count: 2,
        count: 1,
        run_id: null,
      },
    ]);
  });

  it("writes the MCP tool name when given, or taken from the ambient scope", () => {
    recordRetrieveScopeAudit(event({ operation: null, tool: "retrieve_entities" }));
    runInRetrieveAuditOperation({ tool: "get_entity_type_counts", operation: "getStats" }, () =>
      recordRetrieveScopeAudit(event({ operation: null }))
    );
    expect(lines().map((l) => [l.operation, l.tool])).toEqual([
      [null, "retrieve_entities"],
      ["getStats", "get_entity_type_counts"],
    ]);
  });

  it("sanitizes a run id: letters, digits, dash, underscore, dot, at most 64", () => {
    for (const ok of ["run-1", "a.b_c-D9", "x".repeat(64), "7"]) {
      expect(sanitizeRetrieveAuditRunId(ok), ok).toBe(ok);
    }
    const bad: unknown[] = [
      "has space",
      "tab\there",
      "new\nline",
      "nul" + String.fromCharCode(0) + "byte",
      "esc" + String.fromCharCode(27) + "[0m",
      "semi;colon",
      "slash/run",
      "caf\u00e9",
      "x".repeat(65),
      "",
      null,
      undefined,
      42,
      {},
    ];
    for (const value of bad) {
      expect(sanitizeRetrieveAuditRunId(value), String(value)).toBeNull();
    }
    recordRetrieveScopeAudit(event({ runId: "run-42" }));
    recordRetrieveScopeAudit(event({ runId: "bad value\n", operation: "op_b" }));
    expect(lines().map((l) => l.run_id)).toEqual(["run-42", null]);
  });

  it("reads the run id from the x-neotoma-run-id header only, through the sanitiser", () => {
    expect(retrieveAuditRunIdFromHeaders({ "x-neotoma-run-id": "run-1" })).toBe("run-1");
    const bad: Array<Record<string, string | string[] | undefined> | undefined> = [
      undefined,
      {},
      { "x-neotoma-run-id": "" },
      { "x-neotoma-run-id": "x".repeat(65) },
      { "x-neotoma-run-id": "has space" },
      { "x-neotoma-run-id": ["a", "b"] },
      { "x-other": "run-1" },
      { "x-request-id": "run-1" },
    ];
    for (const headers of bad) {
      expect(retrieveAuditRunIdFromHeaders(headers), JSON.stringify(headers)).toBeNull();
    }
  });

  it("renders a grant that covers every type as * with no count", () => {
    recordRetrieveScopeAudit(event({ allowsAll: true, allowedTypes: [] }));
    expect(lines()[0]).toMatchObject({ allowed_types: ["*"], allowed_count: null });
  });

  it("uses the ambient operation label, else null, and an explicit one first", () => {
    recordRetrieveScopeAudit(event({ operation: null }));
    runInRetrieveAuditOperation({ operation: "ambient_op" }, () =>
      recordRetrieveScopeAudit(event({ operation: null }))
    );
    runInRetrieveAuditOperation({ operation: "ambient_op" }, () =>
      recordRetrieveScopeAudit(event({ operation: "explicit_op" }))
    );
    expect(lines().map((l) => l.operation)).toEqual([null, "ambient_op", "explicit_op"]);
  });

  it("caps type names at 50 and clips long names and labels", () => {
    const many = Array.from({ length: 80 }, (_, i) => `type_${String(i).padStart(3, "0")}`);
    recordRetrieveScopeAudit(
      event({ requestedTypes: [], allowedTypes: many, agentLabel: "a".repeat(500) })
    );
    recordRetrieveScopeAudit(event({ requestedTypes: ["x".repeat(500)] }));
    const [first, second] = lines();
    expect((first.allowed_types as string[]).length).toBe(50);
    expect(first.allowed_count).toBe(80);
    expect((first.agent_label as string).length).toBe(128);
    expect(((second.entity_types as string[])[0] as string).length).toBe(64);
  });

  it("logs the first occurrence at once and folds repeats into one counted line", () => {
    for (let i = 0; i < 5; i++) recordRetrieveScopeAudit(event());
    expect(lines()).toHaveLength(1);
    expect(getRetrieveScopeAuditCounters()).toEqual([
      expect.objectContaining({ operation: "op_a", total: 5, pending: 4 }),
    ]);
    vi.advanceTimersByTime(RETRIEVE_SCOPE_AUDIT_WINDOW_MS);
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toMatchObject({ count: 4 });
    expect(getRetrieveScopeAuditCounters()[0]).toMatchObject({ total: 5, pending: 0 });
    // Nothing more is written for an idle key.
    vi.advanceTimersByTime(10 * RETRIEVE_SCOPE_AUDIT_WINDOW_MS);
    expect(lines()).toHaveLength(2);
  });

  it("starts a new window on the next occurrence after the old one ended", () => {
    recordRetrieveScopeAudit(event());
    recordRetrieveScopeAudit(event());
    vi.advanceTimersByTime(RETRIEVE_SCOPE_AUDIT_WINDOW_MS + 1);
    recordRetrieveScopeAudit(event());
    const written = lines();
    expect(written.map((l) => l.count)).toEqual([1, 1, 1]);
  });

  it("keeps separate keys per agent, operation, outcome and type set", () => {
    recordRetrieveScopeAudit(event());
    recordRetrieveScopeAudit(event({ agentLabel: "agent-b" }));
    recordRetrieveScopeAudit(event({ operation: "op_b" }));
    recordRetrieveScopeAudit(event({ outcome: "would_narrow" }));
    recordRetrieveScopeAudit(event({ requestedTypes: ["contact", "task"] }));
    recordRetrieveScopeAudit(event({ requestedTypes: ["note"] }));
    expect(lines()).toHaveLength(6);
  });

  it("writes a decision once per request scope however often it is consulted", () => {
    runInRetrieveAuditOperation({ operation: "op_a" }, () => {
      for (let i = 0; i < 4; i++) recordRetrieveScopeAudit(event({ operation: null }));
    });
    expect(lines()).toHaveLength(1);
    expect(getRetrieveScopeAuditCounters()[0]).toMatchObject({ total: 1, pending: 0 });
    runInRetrieveAuditOperation({ operation: "op_a" }, () =>
      recordRetrieveScopeAudit(event({ operation: null }))
    );
    expect(getRetrieveScopeAuditCounters()[0]).toMatchObject({ total: 2, pending: 1 });
  });

  it("flush writes pending counts immediately", () => {
    recordRetrieveScopeAudit(event());
    recordRetrieveScopeAudit(event());
    flushRetrieveScopeAudit();
    expect(lines()[1]).toMatchObject({ count: 1 });
    expect(getRetrieveScopeAuditCounters()[0]).toMatchObject({ total: 2, pending: 0 });
  });

  it("bounds memory: oldest keys are evicted (with their pending count written)", () => {
    for (let i = 0; i < RETRIEVE_SCOPE_AUDIT_MAX_KEYS; i++) {
      recordRetrieveScopeAudit(event({ operation: `op_${i}` }));
    }
    recordRetrieveScopeAudit(event({ operation: "op_0" })); // pending repeat on the oldest
    expect(getRetrieveScopeAuditCounters()).toHaveLength(RETRIEVE_SCOPE_AUDIT_MAX_KEYS);
    warn.mockClear();
    recordRetrieveScopeAudit(event({ operation: "overflow" }));
    const counters = getRetrieveScopeAuditCounters();
    expect(counters).toHaveLength(RETRIEVE_SCOPE_AUDIT_MAX_KEYS);
    expect(counters.some((c) => c.operation === "op_0")).toBe(false);
    expect(counters.some((c) => c.operation === "overflow")).toBe(true);
    const written = lines();
    expect(written[0]).toMatchObject({ operation: "op_0", count: 1 });
    expect(written[1]).toMatchObject({ operation: "overflow" });
  });

  describe("never fails the caller or the process", () => {
    let consoleError: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    });
    afterEach(() => {
      consoleError.mockRestore();
    });
    const broken = () =>
      warn.mockImplementation(() => {
        throw new Error("sink unavailable");
      });

    it("drops the line when the log sink throws on the first write", () => {
      broken();
      expect(() => recordRetrieveScopeAudit(event())).not.toThrow();
      expect(() => recordRetrieveScopeAudit(event())).not.toThrow();
      expect(() => flushRetrieveScopeAudit()).not.toThrow();
    });

    it("does not throw from the window-close timer when the sink throws", () => {
      recordRetrieveScopeAudit(event());
      recordRetrieveScopeAudit(event()); // pending repeat, written when the window closes
      broken();
      expect(() => vi.advanceTimersByTime(RETRIEVE_SCOPE_AUDIT_WINDOW_MS + 1)).not.toThrow();
    });

    it("does not throw from the eviction path when the sink throws", () => {
      for (let i = 0; i < RETRIEVE_SCOPE_AUDIT_MAX_KEYS; i++) {
        recordRetrieveScopeAudit(event({ operation: `op_${i}` }));
      }
      recordRetrieveScopeAudit(event({ operation: "op_0" })); // pending on the oldest
      broken();
      expect(() => recordRetrieveScopeAudit(event({ operation: "overflow" }))).not.toThrow();
      expect(getRetrieveScopeAuditCounters()).toHaveLength(RETRIEVE_SCOPE_AUDIT_MAX_KEYS);
    });

    it("does not throw from flush when the sink throws", () => {
      recordRetrieveScopeAudit(event());
      recordRetrieveScopeAudit(event());
      broken();
      expect(() => flushRetrieveScopeAudit()).not.toThrow();
    });

    it("keeps working once the sink recovers", () => {
      broken();
      recordRetrieveScopeAudit(event({ operation: "first" }));
      warn.mockImplementation(() => undefined);
      warn.mockClear();
      recordRetrieveScopeAudit(event({ operation: "second" }));
      expect(lines().map((l) => l.operation)).toEqual(["second"]);
    });

    it("writes a neutral error line at most once per window", () => {
      broken();
      recordRetrieveScopeAudit(event({ operation: "a" }));
      recordRetrieveScopeAudit(event({ operation: "b" }));
      expect(consoleError).toHaveBeenCalledTimes(1);
      const written = String(consoleError.mock.calls[0][0]);
      expect(JSON.parse(written)).toEqual({
        event: "retrieve_scope_audit_error",
        reason: "write_failed",
      });
      expect(written).not.toContain("sink unavailable");
    });

    it("does not throw even when the error fallback itself throws", () => {
      broken();
      consoleError.mockImplementation(() => {
        throw new Error("no console");
      });
      expect(() => recordRetrieveScopeAudit(event())).not.toThrow();
    });
  });
});
