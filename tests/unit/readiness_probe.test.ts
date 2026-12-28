import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_READY_DB_TIMEOUT_MS,
  buildReadyResponse,
  composeReadyResponse,
  buildStorageReadyResponse,
  probeReadiness,
  resolveReadyTimeoutMs,
  type ReadinessDbClient,
} from "../../src/services/readiness.js";

/**
 * The point of `/ready` is that it fails when the database cannot serve a read.
 * `/health` returns 200 in that state, which is how a total read outage went
 * unnoticed on 2026-08-31 (neotoma#2279, ateles#577, ateles#635).
 *
 * So the assertions that matter here are the negative ones: a hung read, an
 * erroring read, and a rejecting client must each produce `ok: false`. A test
 * that only covered the happy path would pass just as well against the
 * endpoint this one replaces.
 */

/** A db client whose read resolves, rejects, or hangs, on command. */
function dbReturning(behavior: () => Promise<{ error?: { message?: string } | null }>) {
  const calls: Array<{ table: string; columns: string; limit: number }> = [];
  const client: ReadinessDbClient = {
    from: (table: string) => ({
      select: (columns: string) => ({
        limit: (count: number) => {
          calls.push({ table, columns, limit: count });
          return behavior();
        },
      }),
    }),
  };
  return { client, calls };
}

describe("probeReadiness", () => {
  it("reports ready when the database returns a row", async () => {
    const { client, calls } = dbReturning(async () => ({ error: null }));

    const result = await probeReadiness(client);

    expect(result.ok).toBe(true);
    expect(result.checks.database).toBe("ok");
    expect(result.error).toBeUndefined();
    // The probe must be cheap enough to run every 30s forever: one indexed
    // column, one row, from a table migrations guarantee exists.
    expect(calls).toEqual([{ table: "sources", columns: "id", limit: 1 }]);
  });

  it("reports NOT ready when the read returns an error", async () => {
    const { client } = dbReturning(async () => ({ error: { message: "database is locked" } }));

    const result = await probeReadiness(client);

    expect(result.ok).toBe(false);
    expect(result.checks.database).toBe("failed");
    expect(result.error).toContain("database is locked");
  });

  it("reports NOT ready when the read hangs past the timeout", async () => {
    // This is the actual outage shape: the process is alive and answering
    // HTTP, and the query never comes back. A liveness check passes here.
    const { client } = dbReturning(() => new Promise(() => {}));

    const result = await probeReadiness(client, { timeoutMs: 20 });

    expect(result.ok).toBe(false);
    expect(result.checks.database).toBe("failed");
    expect(result.error).toMatch(/exceeded 20ms/);
  });

  it("does not leave an unhandled rejection when the timeout wins", async () => {
    // A readiness check that can crash the process on a slow database would be
    // a cause of outages rather than a detector of them.
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);

    try {
      const { client } = dbReturning(
        () =>
          new Promise((_resolve, reject) => {
            setTimeout(() => reject(new Error("late failure")), 30);
          })
      );

      const result = await probeReadiness(client, { timeoutMs: 5 });
      expect(result.ok).toBe(false);

      // Give the losing promise time to settle after the race resolved.
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(rejections).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("reports NOT ready when the client itself throws", async () => {
    const { client } = dbReturning(async () => {
      throw new Error("SQLITE_CANTOPEN: unable to open database file");
    });

    const result = await probeReadiness(client);

    expect(result.ok).toBe(false);
    expect(result.error).toContain("SQLITE_CANTOPEN");
  });

  it("records latency on success and on failure alike", async () => {
    // Degradation is progressive (16s -> 90s -> timeout). A boolean-only probe
    // turns that ramp into a cliff that arrives with no warning.
    let clock = 1_000;
    const { client } = dbReturning(async () => {
      clock += 250;
      return { error: null };
    });

    const healthy = await probeReadiness(client, { now: () => clock });
    expect(healthy.latency_ms).toBe(250);

    const { client: failing } = dbReturning(async () => ({ error: { message: "boom" } }));
    const failed = await probeReadiness(failing, { now: () => 42 });
    expect(failed.latency_ms).toBe(0);
    expect(failed.ok).toBe(false);
  });

  it("returns only the fixed read failure code in the public body", () => {
    const response = buildReadyResponse(
      { ok: false, checks: { database: "failed" }, latency_ms: 2, error: "private/path/value" },
      { status: "ok" },
      false
    );
    expect(response.body.error).toBe("read_failed");
    expect(JSON.stringify(response.body)).not.toContain("private/path/value");
    expect(response.body.checks).toEqual({ database: "failed", storage_write: "ok" });
  });
});

type ResponseSchema = {
  additionalProperties: boolean;
  required: string[];
  properties: Record<
    string,
    {
      enum?: string[];
      $ref?: string;
      properties?: Record<string, { enum?: string[] }>;
      required?: string[];
      additionalProperties?: boolean;
    }
  >;
};

function assertClosedResponse(body: object, schema: ResponseSchema): void {
  const response = body as Record<string, unknown>;
  expect(schema.additionalProperties).toBe(false);
  expect(Object.keys(response).every((key) => key in schema.properties)).toBe(true);
  for (const key of schema.required) expect(response).toHaveProperty(key);
  const checks = response.checks as Record<string, string>;
  const checksSchema = schema.properties.checks;
  expect(checksSchema.additionalProperties).toBe(false);
  expect(Object.keys(checks).every((key) => key in (checksSchema.properties ?? {}))).toBe(true);
  for (const key of checksSchema.required ?? []) expect(checks).toHaveProperty(key);
  for (const [key, value] of Object.entries(checks)) {
    expect(checksSchema.properties?.[key].enum).toContain(value);
  }
}

describe("readiness OpenAPI response contract", () => {
  it("uses the fixed failure code for empty, non-Error, and path-bearing failures", async () => {
    const document = load(readFileSync("openapi.yaml", "utf8")) as {
      components: { schemas: Record<string, ResponseSchema> };
    };
    for (const [failure, privateText] of [
      [new Error(""), ""],
      ["", ""],
      [new Error("private/path/value"), "private/path/value"],
    ] as const) {
      const { client } = dbReturning(async () => {
        throw failure;
      });
      const read = await probeReadiness(client);
      const response = buildReadyResponse(read, { status: "ok" }, false);
      expect(response.status).toBe(503);
      expect(response.body.error).toBe("read_failed");
      if (privateText) expect(JSON.stringify(response.body)).not.toContain(privateText);
      assertClosedResponse(response.body, document.components.schemas.ReadinessResult);
    }

    const { client } = dbReturning(async () => ({ error: null }));
    const healthy = buildReadyResponse(await probeReadiness(client), { status: "ok" }, false);
    expect(healthy.status).toBe(200);
    expect(healthy.body).not.toHaveProperty("error");
    assertClosedResponse(healthy.body, document.components.schemas.ReadinessResult);
  });

  it("declares every emitted field and requires the fields present in every response", () => {
    const document = load(readFileSync("openapi.yaml", "utf8")) as {
      components: { schemas: Record<string, ResponseSchema> };
    };
    const schemas = document.components.schemas;
    const ready = schemas.ReadinessResult;
    const storage = schemas.StorageReadinessResult;
    const readyBodies = [
      buildReadyResponse(
        { ok: true, checks: { database: "ok" }, latency_ms: 1 },
        { status: "ok" },
        false
      ).body,
      buildReadyResponse(
        { ok: false, checks: { database: "failed" }, latency_ms: 2, error: "private detail" },
        { status: "failed", reason: "write_failed" },
        false
      ).body,
    ];
    const storageBodies = [
      buildStorageReadyResponse({ status: "ok" }).body,
      buildStorageReadyResponse({ status: "failed", reason: "write_failed" }).body,
    ];
    for (const body of readyBodies) assertClosedResponse(body, ready);
    for (const body of storageBodies) assertClosedResponse(body, storage);
    expect(ready.properties.error.enum).toEqual(["read_failed"]);
    expect(schemas.StorageWriteReason).toMatchObject({
      enum: [
        "below_free_space_floor",
        "free_space_check_failed",
        "write_failed",
        "write_timeout",
        "disabled",
      ],
    });
    expect(readyBodies[1].error).toBe("read_failed");
  });
});

describe("composeReadyResponse", () => {
  it("keeps a storage result that settled before a failed read", async () => {
    const response = await composeReadyResponse(
      Promise.resolve({ ok: false, checks: { database: "failed" as const }, latency_ms: 2 }),
      Promise.resolve({ status: "failed" as const, reason: "write_failed" as const }),
      true
    );
    expect(response.status).toBe(503);
    expect(response.body.checks.storage_write).toBe("failed");
    expect(response.body.storage_write_reason).toBe("write_failed");
  });

  it("returns at the read deadline while storage remains pending", async () => {
    vi.useFakeTimers();
    try {
      const { client } = dbReturning(() => new Promise(() => undefined));
      const read = probeReadiness(client, { timeoutMs: 1_000, now: () => Date.now() });
      let storageSettled = false;
      const storage = new Promise<{ status: "ok" }>(() => undefined).then((result) => {
        storageSettled = true;
        return result;
      });
      const response = composeReadyResponse(read, storage, true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await response).toMatchObject({
        status: 503,
        body: { error: "read_failed", checks: { database: "failed", storage_write: "skipped" } },
      });
      expect((await response).body).not.toHaveProperty("storage_write_reason");
      expect(storageSettled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for storage when the read succeeds", async () => {
    vi.useFakeTimers();
    try {
      const read = Promise.resolve({
        ok: true,
        checks: { database: "ok" as const },
        latency_ms: 1,
      });
      const storage = new Promise<{ status: "ok" }>((resolve) => {
        setTimeout(() => resolve({ status: "ok" }), 5_000);
      });
      let settled = false;
      const response = composeReadyResponse(read, storage, true).then((value) => {
        settled = true;
        return value;
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(4_000);
      expect((await response).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("resolveReadyTimeoutMs", () => {
  it("defaults below the Fly check timeout so a hang returns 503 rather than nothing", () => {
    // fly.toml declares timeout = '30s'. The probe must lose first, so the
    // check reads an explicit "not ready" instead of a silence that looks
    // identical to a network fault.
    expect(resolveReadyTimeoutMs({} as NodeJS.ProcessEnv)).toBe(DEFAULT_READY_DB_TIMEOUT_MS);
    expect(DEFAULT_READY_DB_TIMEOUT_MS).toBeLessThan(30_000);
  });

  it("honours an explicit override", () => {
    expect(
      resolveReadyTimeoutMs({ NEOTOMA_READY_DB_TIMEOUT_MS: "5000" } as NodeJS.ProcessEnv)
    ).toBe(5_000);
  });

  it("floors a too-small override rather than flapping against a healthy server", () => {
    expect(resolveReadyTimeoutMs({ NEOTOMA_READY_DB_TIMEOUT_MS: "10" } as NodeJS.ProcessEnv)).toBe(
      1_000
    );
  });

  it("ignores garbage and negatives", () => {
    for (const value of ["", "abc", "-1", "0"]) {
      expect(
        resolveReadyTimeoutMs({ NEOTOMA_READY_DB_TIMEOUT_MS: value } as NodeJS.ProcessEnv)
      ).toBe(DEFAULT_READY_DB_TIMEOUT_MS);
    }
  });
});
