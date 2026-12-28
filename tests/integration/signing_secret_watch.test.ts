/**
 * The CLI watch streams carry stored rows without the withheld fields, and with
 * stand-ins for names that contain their values. Synthetic values only.
 */

import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { Command } from "commander";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../../src/actions.js";
import { runCli, startSessionWatch, watchLabelSnapshot } from "../../src/cli/index.js";
import { db } from "../../src/db.js";
import { getEntityDisplayName } from "../../src/shared/entity_display_name.js";

const RUN = randomBytes(6).toString("hex");
const unique = (prefix: string) => `${prefix}${randomBytes(12).toString("hex")}`;
const TYPE = `test_watched_record_${RUN}`;
const LABEL = unique("plainlabel");

/** Summary lines are shortened, so look for the start of a value. */
const start = (value: string) => value.slice(0, 12);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("watch streams", () => {
  let api: Server;
  let apiBase: string;

  beforeAll(async () => {
    api = createServer(app);
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    apiBase = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });

  async function store(secret: string): Promise<string> {
    const res = await fetch(`${apiBase}/store`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        entities: [{ entity_type: TYPE, name: unique("watched"), webhook_secret: secret }],
        idempotency_key: unique("watched-"),
      }),
    });
    expect(res.status).toBe(200);
    const stored = (await res.json()) as { entities: Array<{ entity_id: string }> };
    return stored.entities[0]!.entity_id;
  }

  /** Give a stored record the name an earlier release could store, as a new row. */
  async function rename(id: string, secret: string): Promise<void> {
    const { error } = await db
      .from("entities")
      .update({
        canonical_name: `${secret} ${LABEL}`,
        aliases: [`former ${secret}`, `${LABEL} plain alias`],
        created_at: new Date(Date.now() + 1000).toISOString(),
      })
      .eq("id", id);
    expect(error).toBeNull();
  }

  /** Run `neotoma watch` with `flags` while `during` writes; return its output. */
  async function watch(flags: string[], during: () => Promise<void>): Promise<string> {
    let output = "";
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      output += String(chunk);
      return true;
    });
    const intervals = vi.spyOn(globalThis, "setInterval");
    const signals = ["SIGINT", "SIGTERM"] as const;
    const listeners = signals.map((signal) => process.listeners(signal));
    try {
      await runCli([
        "node",
        "neotoma",
        "--base-url",
        apiBase,
        "--no-log-file",
        "watch",
        "dev",
        "--interval",
        "100",
        ...flags,
      ]);
      await during();
      await pause(800);
    } finally {
      for (const result of intervals.mock.results) clearInterval(result.value as NodeJS.Timeout);
      signals.forEach((signal, index) => {
        for (const listener of process.listeners(signal)) {
          if (!listeners[index]!.includes(listener)) process.removeListener(signal, listener);
        }
      });
      intervals.mockRestore();
      stdout.mockRestore();
    }
    return output;
  }

  it("omits the fields from streamed rows and replaces names holding them", async () => {
    const secret = unique("zqxstreamed");
    let id = "";
    // `--json` after `watch` is read by the program-level option, so set the
    // command's own option here to reach its one-object-per-line output.
    const original = Command.prototype.opts;
    const opts = vi.spyOn(Command.prototype, "opts").mockImplementation(function (this: Command) {
      const values = original.call(this) as Record<string, unknown>;
      return this.name() === "watch" ? { ...values, json: true } : values;
    } as typeof original);
    let output = "";
    try {
      output = await watch([], async () => {
        id = await store(secret);
        await pause(400);
        await rename(id, secret);
      });
    } finally {
      opts.mockRestore();
    }
    const events = output
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as { table: string; payload: Record<string, unknown> });
    const tables = new Set(events.map((event) => event.table));
    for (const table of ["entities", "observations", "entity_snapshots"]) {
      expect(tables).toContain(table);
    }
    expect(output.toLowerCase()).not.toContain(start(secret));
    expect(output).toContain(`${TYPE} ${id.slice(-8)}`);
    expect(output).toContain(`${LABEL} plain alias`);
  });

  it("does the same for the one-line-per-change output", async () => {
    const secret = unique("zqxhuman");
    let id = "";
    const output = await watch(["--human"], async () => {
      id = await store(secret);
      await pause(400);
      await rename(id, secret);
    });
    expect(output).toContain(`${TYPE} ${id.slice(-8)}`);
    expect(output.toLowerCase()).not.toContain(start(secret));
  });

  it("does the same for the recent events shown first", async () => {
    const secret = unique("zqxrecent");
    const id = await store(secret);
    await rename(id, secret);
    const output = await watch([], async () => {});
    expect(output).toContain(id);
    expect(output.toLowerCase()).not.toContain(start(secret));
  });

  it("builds a recent-event label from the withheld view of the snapshot", async () => {
    const secret = unique("zqxlabel");
    const id = await store(secret);
    // A reader with nothing stored: the value is found in the snapshot itself.
    const noStoredRows = { prepare: () => ({ all: async () => [] }) };
    const snapshot = { title: `${secret} ${LABEL}`, webhook_secret: secret };
    const shown = await watchLabelSnapshot(noStoredRows, id, snapshot);
    const label = getEntityDisplayName({
      entity_type: TYPE,
      canonical_name: `${TYPE} ${id.slice(-8)}`,
      snapshot: shown,
    });
    expect(label.toLowerCase()).not.toContain(start(secret));
    expect(JSON.stringify(shown).toLowerCase()).not.toContain(start(secret));
    // Text and non-object rows carry no snapshot object to build a label from.
    expect(await watchLabelSnapshot(noStoredRows, id, "{}")).toBeUndefined();
    expect(await watchLabelSnapshot(noStoredRows, id, null)).toBeUndefined();
  });

  it("does the same for the interactive session stream", async () => {
    const secret = unique("zqxsession");
    const events: unknown[] = [];
    const priorPort = process.env.NEOTOMA_SESSION_DEV_PORT;
    process.env.NEOTOMA_SESSION_DEV_PORT = String((api.address() as AddressInfo).port);
    let stop = () => {};
    try {
      stop = await startSessionWatch(path.resolve("."), (event) => events.push(event), "dev");
      const id = await store(secret);
      await rename(id, secret);
      await pause(1500);
      const text = JSON.stringify(events);
      expect(text).toContain(id);
      expect(text.toLowerCase()).not.toContain(start(secret));
    } finally {
      stop();
      if (priorPort === undefined) delete process.env.NEOTOMA_SESSION_DEV_PORT;
      else process.env.NEOTOMA_SESSION_DEV_PORT = priorPort;
    }
  });
});
