/** Opt-in real-server experiment for concurrent, cancelled snapshot reads. */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..", "..");
const scratch = mkdtempSync(path.join(tmpdir(), "neotoma-read-repro-"));
const seedScript = path.join(root, "node_modules", `.neotoma-read-repro-${process.pid}.mjs`);
const portFile = path.join(scratch, "port");
const timeoutMs = 300;
const rounds = 4;
let server: ChildProcess | undefined;

afterAll(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise<void>((resolve) => server!.once("exit", () => resolve()));
    server.kill("SIGTERM");
    await exited;
  }
  rmSync(seedScript, { force: true });
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
});

async function waitForPort(child: ChildProcess): Promise<number> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    if (existsSync(portFile)) return Number(readFileSync(portFile, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not start; exit=${child.exitCode} signal=${child.signalCode}`);
}

function seedDatabase(env: NodeJS.ProcessEnv): void {
  const connection = path.join(root, "dist/repositories/db/connection.js");
  writeFileSync(
    seedScript,
    `import { getDb } from ${JSON.stringify(connection)};
const db = await getDb();
const user = '00000000-0000-0000-0000-000000000000';
const stamp = '2026-01-01T00:00:00.000Z';
await db.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<3000) " +
  "INSERT INTO entities(id, entity_type, canonical_name, user_id, created_at) " +
  "SELECT 'ent_read_repro_' || printf('%04d', i), 'read_repro', 'synthetic ' || i, ?, ? FROM n").run(user, stamp);
await db.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<3000) " +
  "INSERT INTO observations(id, entity_id, entity_type, schema_version, observed_at, source_priority, fields, user_id) " +
  "SELECT 'obs_read_repro_' || printf('%04d', i), 'ent_read_repro_' || printf('%04d', i), " +
  "'read_repro', '1.0', ?, 100, '{}', ? FROM n").run(stamp, user);
await db.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<3000) " +
  "INSERT INTO entity_snapshots(entity_id, entity_type, schema_version, canonical_name, snapshot, " +
  "computed_at, observation_count, last_observation_at, provenance, user_id) " +
  "SELECT 'ent_read_repro_' || printf('%04d', i), 'read_repro', '1.0', 'synthetic ' || i, " +
  "json_object('text', replace(hex(zeroblob(2048)), '00', 'x')), ?, 1, ?, '{}', ? FROM n").run(stamp, stamp, user);
await db.close();
`
  );
  execFileSync(process.execPath, [seedScript], { cwd: root, env, timeout: 30_000 });
}

const runExperiment = process.env.NEOTOMA_RUN_ABANDONED_READ_REPRO === "1";
describe.skipIf(!runExperiment)("real server abandoned-read reproduction", () => {
  it("records exit, rejection diagnostics, and post-load health", async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "test",
      NEOTOMA_ENV: "development",
      NEOTOMA_REQUIRE_AUTH: "0",
      NEOTOMA_DATA_DIR: scratch,
      NEOTOMA_DB_BACKEND: "libsql",
      NEOTOMA_DB_STATEMENT_TIMEOUT_MS: String(timeoutMs),
      NEOTOMA_HTTP_PORT: "0",
      NEOTOMA_HTTP_HOST: "127.0.0.1",
      NEOTOMA_SESSION_PORT_FILE: portFile,
    };
    delete env.NEOTOMA_DB_READER_WORKERS; // exercise the production default (2)
    delete env.NEOTOMA_DB_URL;
    delete env.NODE_OPTIONS;
    seedDatabase(env);

    let output = "";
    server = spawn(process.execPath, [path.join(root, "dist/actions.js")], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout?.on("data", (chunk) => (output += String(chunk)));
    server.stderr?.on("data", (chunk) => (output += String(chunk)));
    const port = await waitForPort(server);
    const base = `http://127.0.0.1:${port}`;
    expect((await fetch(`${base}/health`)).status).toBe(200);
    const baseline = await fetch(`${base}/entities?entity_type=read_repro&limit=1&include_snapshots=true`);
    expect(baseline.status).toBe(200);
    const baselineBody = await baseline.json() as { entities?: unknown[] };
    expect(baselineBody.entities).toHaveLength(1);

    const results: Array<{
      round: number;
      exitCode: number | null;
      health: number | null;
      statuses: Array<number | null>;
      reclaimed: number;
      timeoutReclaims: number;
      unhandled: string[];
      rejectionFrames: string[];
    }> = [];
    for (let round = 0; round < rounds; round++) {
      const requests = Array.from({ length: 6 }, async (_, index) => {
        const controller = new AbortController();
        const offset = (index % 3) * 500;
        const url = `${base}/entities?entity_type=read_repro&limit=500&offset=${offset}&include_snapshots=true`;
        const request = fetch(url, { signal: controller.signal }).then(async (response) => {
          await response.arrayBuffer();
          return response.status;
        }).catch(() => null);
        if (index % 2 === 0) setTimeout(() => controller.abort(), 20);
        return request;
      });
      const statuses = await Promise.all(requests);
      await new Promise((resolve) => setTimeout(resolve, timeoutMs + 100));
      const health = server.exitCode === null
        ? await fetch(`${base}/health`).then((response) => response.status).catch(() => null)
        : null;
      const unhandled = output.split("\n").filter((line) => /unhandled.*(?:rejection|WorkerDbAbortError)/i.test(line));
      const logLines = output.split("\n");
      const rejectionAt = logLines.findIndex((line) => line.includes("unhandled rejection (not contained)"));
      const rejectionFrames = rejectionAt < 0
        ? []
        : logLines.slice(rejectionAt + 1).filter((line) => /^\s+at /.test(line)).slice(0, 5);
      const reclaimed = output.split("\n").filter((line) => line.includes("DB reclaimed")).length;
      const timeoutReclaims = output.split("\n").filter((line) =>
        line.includes("DB reclaimed") && /statement exceeded|timed out|timeout|exceeded.*budget/i.test(line)
      ).length;
      results.push({ round: round + 1, exitCode: server.exitCode, health, statuses, reclaimed, timeoutReclaims, unhandled, rejectionFrames });
      if (server.exitCode !== null) break;
    }
    console.log("ABANDONED_READ_REPRO " + JSON.stringify({ timeoutMs, readerWorkers: 2, results }));
    expect(results).toHaveLength(rounds);
    expect(results.at(-1)?.reclaimed).toBeGreaterThan(0);
    expect(results.at(-1)?.timeoutReclaims).toBeGreaterThan(0);
    expect(results.every((result) => result.exitCode === null && result.health === 200)).toBe(true);
  }, 120_000);
});
