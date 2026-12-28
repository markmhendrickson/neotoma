import { createServer, type Server } from "node:http";
import { describe, expect, it, vi } from "vitest";

import { app } from "../../src/actions.js";
import { db } from "../../src/db.js";
import { resolveReadyTimeoutMs } from "../../src/services/readiness.js";

async function withHttpServer<T>(callback: (baseUrl: string) => Promise<T>): Promise<T> {
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind");
  try {
    return await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

describe("GET /ready during a database read outage", () => {
  it("returns 503 within the read deadline while /health stays live on the same app", async () => {
    const previousTimeout = process.env.NEOTOMA_READY_DB_TIMEOUT_MS;
    process.env.NEOTOMA_READY_DB_TIMEOUT_MS = "1000";
    const timeoutMs = resolveReadyTimeoutMs();
    const originalFrom = db.from.bind(db);
    const read = vi.spyOn(db, "from").mockImplementation((table) =>
      table === "sources"
        ? ({ select: () => ({ limit: () => new Promise(() => undefined) }) } as unknown as ReturnType<
            typeof db.from
          >)
        : originalFrom(table)
    );

    try {
      await withHttpServer(async (baseUrl) => {
        const startedAt = performance.now();
        const ready = await fetch(`${baseUrl}/ready`);
        const elapsedMs = performance.now() - startedAt;
        expect(ready.status).toBe(503);
        expect(await ready.json()).toMatchObject({ ok: false, checks: { database: "failed" } });
        expect(elapsedMs).toBeLessThan(timeoutMs + 800);

        const health = await fetch(`${baseUrl}/health`);
        expect(health.status).toBe(200);
        expect(await health.json()).toMatchObject({ ok: true });
      });
    } finally {
      read.mockRestore();
      if (previousTimeout === undefined) delete process.env.NEOTOMA_READY_DB_TIMEOUT_MS;
      else process.env.NEOTOMA_READY_DB_TIMEOUT_MS = previousTimeout;
    }
  });
});
