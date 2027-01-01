import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Contract tests over the repo-owned Fly deploy configuration.
 *
 * Motivated by neotoma#2279: a deploy run from a stale checkout reapplied that
 * checkout's `[[vm]]` block over the operator's production machine, taking it
 * from performance/8GB to shared-cpu-1x/1GB and dropping its health check —
 * from slow to unreachable for ~30 minutes, with `flyctl status` still
 * reporting `started` and `flyctl machine restart` printing "No health checks
 * found."
 *
 * Two things follow, and both are asserted here rather than left to review:
 *
 *   1. No Fly config may declare a guest small enough to OOM Node on boot.
 *      `flyctl deploy` overwrites the running guest without merging and
 *      without warning when it shrinks one.
 *   2. Every config must carry a check, and that check must exercise a real
 *      read. `/health` reads package.json off disk and answers 200 during a
 *      total database outage, so a check pointed at it reports success while
 *      producing nothing.
 *
 * The assertions are about parsed VALUES, not TOML syntax validity — a file
 * that parses cleanly and declares the wrong machine is exactly the bug.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * The readiness path that performs a real bounded database read
 * (`GET /ready` in src/actions.ts). Checks must point here.
 */
const READINESS_PATH = "/ready";

/** Liveness-only. Returns 200 with the database wedged; never a check target. */
const LIVENESS_ONLY_PATH = "/health";

/**
 * Node's default old-space ceiling is ~2GB. A machine with less RAM than that
 * puts the V8 limit above available memory, so the process is killed rather
 * than GC'd under load (neotoma#2094).
 */
const MIN_MEMORY_MB = 2048;

/**
 * Production instances were measured answering in 13-24s while serving
 * correctly under load on 2026-09-01. A check timeout below this marks a
 * working server dead; with `min_machines_running = 1` that removes the only
 * machine from rotation, turning slowness into an outage.
 */
const MIN_CHECK_TIMEOUT_SECONDS = 25;

/**
 * Fly silently clamps a *service* check's grace period to one minute:
 *
 *   WARN Service HTTP check has a grace period greater than 1 minute (2m0s);
 *        this will be lowered to 1 minute
 *
 * `flyctl config validate` prints that as a warning and still exits 0, so a
 * larger value parses, deploys, and reads as authoritative while never taking
 * effect. Declaring one states a boot budget the platform does not grant.
 *
 * This is an upper bound deliberately, paired with the lower bound below. The
 * lower bound alone is what let `120s` sit in all three configs unnoticed: it
 * was satisfied, so nothing failed, and the file kept asserting a number that
 * was discarded at deploy time.
 */
const MAX_SERVICE_CHECK_GRACE_SECONDS = 60;

type TomlValue = string | number | boolean;
type TomlTable = { [key: string]: TomlValue | TomlTable | TomlTable[] };

/**
 * Minimal TOML reader covering the subset Fly configs use: top-level key/value
 * pairs, `[table]`, `[table.sub]`, `[[array_of_tables]]`, comments, and
 * single/double-quoted strings, integers and booleans.
 *
 * Deliberately dependency-free. Adding a TOML parser to the production
 * dependency tree to ship one config test is a worse trade than sixty lines
 * that only have to understand files this repo owns.
 */
function parseSimpleToml(source: string): TomlTable {
  const root: TomlTable = {};
  let current: TomlTable = root;

  const descend = (segments: string[], asArrayElement: boolean): TomlTable => {
    let node: TomlTable = root;
    for (let i = 0; i < segments.length; i += 1) {
      const key = segments[i];
      const isLast = i === segments.length - 1;

      if (isLast && asArrayElement) {
        const existing = node[key];
        const bucket = Array.isArray(existing) ? (existing as TomlTable[]) : [];
        const created: TomlTable = {};
        bucket.push(created);
        node[key] = bucket;
        return created;
      }

      let child = node[key];
      if (Array.isArray(child)) {
        child = (child as TomlTable[])[child.length - 1];
      }
      if (typeof child !== "object" || child === null) {
        child = {} as TomlTable;
        node[key] = child as TomlTable;
      }
      node = child as TomlTable;
    }
    return node;
  };

  const parseScalar = (raw: string): TomlValue => {
    const value = raw.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      return value.slice(1, -1);
    }
    if (value === "true") return true;
    if (value === "false") return false;
    if (/^-?\d+$/.test(value)) return Number.parseInt(value, 10);
    return value;
  };

  for (const rawLine of source.split("\n")) {
    const line = rawLine.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;

    const arrayTable = /^\[\[(.+)\]\]$/.exec(line);
    if (arrayTable) {
      current = descend(
        arrayTable[1].split(".").map((s) => s.trim()),
        true
      );
      continue;
    }

    const table = /^\[(.+)\]$/.exec(line);
    if (table) {
      current = descend(
        table[1].split(".").map((s) => s.trim()),
        false
      );
      continue;
    }

    const eq = line.indexOf("=");
    if (eq === -1) continue;
    current[line.slice(0, eq).trim()] = parseScalar(line.slice(eq + 1));
  }

  return root;
}

function readFlyConfig(fileName: string): TomlTable {
  return parseSimpleToml(fs.readFileSync(path.join(REPO_ROOT, fileName), "utf-8"));
}

/** Every `fly*.toml` at the repo root, so a new one cannot slip past unasserted. */
function listFlyConfigs(): string[] {
  return fs
    .readdirSync(REPO_ROOT)
    .filter((name) => /^fly.*\.toml$/.test(name))
    .sort();
}

/** `'2gb'` / `'512mb'` / `4096` → megabytes. */
function memoryToMb(raw: TomlValue): number {
  if (typeof raw === "number") return raw;
  const text = String(raw).trim().toLowerCase();
  const amount = Number.parseFloat(text);
  if (Number.isNaN(amount)) return Number.NaN;
  return text.endsWith("gb") ? amount * 1024 : amount;
}

/** `'30s'` / `'2m'` → seconds. */
function durationToSeconds(raw: TomlValue): number {
  const text = String(raw).trim().toLowerCase();
  const amount = Number.parseFloat(text);
  if (Number.isNaN(amount)) return Number.NaN;
  if (text.endsWith("ms")) return amount / 1000;
  if (text.endsWith("m")) return amount * 60;
  if (text.endsWith("h")) return amount * 3600;
  return amount;
}

function httpServiceOf(config: TomlTable): TomlTable {
  return (config.http_service as TomlTable) ?? {};
}

function checksOf(config: TomlTable): TomlTable[] {
  return (httpServiceOf(config).checks as TomlTable[]) ?? [];
}

function vmsOf(config: TomlTable): TomlTable[] {
  return (config.vm as TomlTable[]) ?? [];
}

function restartsOf(config: TomlTable): TomlTable[] {
  return (config.restart as TomlTable[]) ?? [];
}

/**
 * Every `[[restart]]` block that does not declare `always`, described for the
 * failure message. Checks EVERY block, not only the first: a process-specific
 * second block with a weaker policy governs its own machines just as much.
 * A config with no block at all is reported too.
 */
function restartPolicyViolations(config: TomlTable): string[] {
  const blocks = restartsOf(config);
  if (blocks.length === 0) return ["no [[restart]] block"];
  return blocks.flatMap((block, index) =>
    block.policy === "always"
      ? []
      : [`[[restart]] #${index + 1} declares policy ${JSON.stringify(block.policy ?? null)}`]
  );
}

describe("fly_deploy_config.all_configs", () => {
  const configs = listFlyConfigs();

  it("finds the Fly configs this suite is meant to cover", () => {
    // A bare directory read means a newly added fly*.toml is automatically
    // subject to every assertion below, rather than silently uncovered.
    expect(configs).toContain("fly.toml");
    expect(configs.length).toBeGreaterThanOrEqual(2);
  });

  it.each(listFlyConfigs())("%s declares a guest large enough for Node's heap", (fileName) => {
    const vms = vmsOf(readFlyConfig(fileName));
    expect(vms.length, `${fileName} must declare [[vm]] explicitly`).toBeGreaterThan(0);

    for (const vm of vms) {
      expect(
        memoryToMb(vm.memory),
        `${fileName} declares ${String(vm.memory)}; a deploy reapplies this over the running ` +
          `machine and Node's ~2GB heap ceiling would sit above available RAM`
      ).toBeGreaterThanOrEqual(MIN_MEMORY_MB);
    }
  });

  it.each(listFlyConfigs())("%s defines at least one health check", (fileName) => {
    // "No health checks found" is what `flyctl machine restart` printed
    // throughout the 2026-09-01 outage. An empty check set means Fly cannot
    // tell a serving machine from a wedged one.
    expect(
      checksOf(readFlyConfig(fileName)).length,
      `${fileName} declares no health check`
    ).toBeGreaterThan(0);
  });

  it.each(listFlyConfigs())("%s checks a real read, not process liveness", (fileName) => {
    for (const check of checksOf(readFlyConfig(fileName))) {
      expect(
        check.path,
        `${fileName} checks ${LIVENESS_ONLY_PATH}, which answers 200 with the database ` +
          `wedged — it would report health through a total read outage`
      ).not.toBe(LIVENESS_ONLY_PATH);
      expect(check.path).toBe(READINESS_PATH);
      expect(check.method).toBe("GET");
    }
  });

  it.each(listFlyConfigs())("%s tolerates a slow-but-alive server", (fileName) => {
    for (const check of checksOf(readFlyConfig(fileName))) {
      expect(
        durationToSeconds(check.timeout),
        `${fileName} would flap against a loaded instance answering in 13-24s`
      ).toBeGreaterThanOrEqual(MIN_CHECK_TIMEOUT_SECONDS);

      // A grace period shorter than boot marks a starting machine unhealthy
      // while migrations run before the server listens. Measured cold boot to
      // first passing check on the largest operator instance (2 CPU / 8GB,
      // 20GB volume) was 17.7s on 2026-09-01, so 60s carries roughly 3x
      // headroom over the real number.
      expect(durationToSeconds(check.grace_period)).toBeGreaterThanOrEqual(60);

      // ...and no more than the platform actually honours, so the file cannot
      // claim a budget Fly discards. See MAX_SERVICE_CHECK_GRACE_SECONDS.
      expect(
        durationToSeconds(check.grace_period),
        `${fileName} declares a grace period Fly clamps to ` +
          `${MAX_SERVICE_CHECK_GRACE_SECONDS}s; the declared value is never what runs`
      ).toBeLessThanOrEqual(MAX_SERVICE_CHECK_GRACE_SECONDS);

      expect(durationToSeconds(check.interval)).toBeGreaterThan(0);
    }
  });

  it.each(listFlyConfigs())("%s routes to the port the server listens on", (fileName) => {
    const config = readFlyConfig(fileName);
    const env = (config.env as TomlTable) ?? {};
    expect(httpServiceOf(config).internal_port).toBe(3180);
    expect(env.NEOTOMA_HTTP_PORT).toBe("3180");
  });

  it.each(listFlyConfigs())("%s restarts after a clean exit in every restart block", (fileName) => {
    expect(
      restartPolicyViolations(readFlyConfig(fileName)),
      `${fileName}: every [[restart]] block must declare policy = 'always'`
    ).toEqual([]);
  });

  it("flags a second, process-specific restart block that declares a weaker policy", () => {
    const config = parseSimpleToml(
      "[[restart]]\n  policy = 'always'\n  processes = ['app']\n" +
        "[[restart]]\n  policy = 'on-failure'\n  processes = ['worker']\n"
    );
    // The first block alone would have passed the old first-block-only check.
    expect(restartsOf(config)[0]?.policy).toBe("always");
    expect(restartPolicyViolations(config)).toEqual([
      '[[restart]] #2 declares policy "on-failure"',
    ]);
  });

  it("flags a config with no restart block at all", () => {
    expect(restartPolicyViolations(parseSimpleToml("[[vm]]\n  memory = '2gb'\n"))).toEqual([
      "no [[restart]] block",
    ]);
  });
});

describe("fly_deploy_config.shared_default", () => {
  const config = readFlyConfig("fly.toml");

  it("names no app, so a bare deploy fails instead of mis-targeting one", () => {
    // Restored by #2013 and asserted here so it cannot regress: with an `app`
    // key, `flyctl deploy` in this repo silently succeeds against whichever
    // app the file happens to name.
    expect(config.app).toBeUndefined();
  });

  it("keeps one machine warm rather than scaling to zero", () => {
    const httpService = httpServiceOf(config);
    // MCP-over-HTTP sessions live in process memory, so a stop invalidates
    // every live session and clients cannot self-recover (neotoma#2100).
    expect(httpService.min_machines_running).toBe(1);
    expect(httpService.auto_stop_machines).toBe("off");
  });
});

describe("fly_config_drift.restart_policy", () => {
  const VM_TOML = "[[vm]]\nmemory = '2gb'\ncpus = 1\ncpu_kind = 'shared'\n";

  // Runs the drift script against a stub flyctl and a stub jq that prints
  // `rows` as the machine projection, one tab-separated row per machine.
  function runDrift(
    configToml: string,
    rows: string[],
    failRead = false
  ): ReturnType<typeof spawnSync> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fly-drift-"));
    try {
      const config = path.join(dir, "fly.toml");
      fs.writeFileSync(config, configToml);
      const rowsFile = path.join(dir, "rows.tsv");
      fs.writeFileSync(rowsFile, rows.map((row) => `${row}\n`).join(""));
      const flyctl = path.join(dir, "flyctl");
      fs.writeFileSync(flyctl, "#!/bin/sh\nprintf '[{}]\\n'\n", { mode: 0o755 });
      const jq = path.join(dir, "jq");
      fs.writeFileSync(
        jq,
        `#!/bin/sh\ncase "$1" in\n  length) echo ${rows.length} ;;\n  -r) if [ "$MOCK_JQ_FAIL" = 1 ]; then exit 1; fi; cat "${rowsFile}" ;;\nesac\n`,
        { mode: 0o755 }
      );
      return spawnSync(
        "bash",
        [
          path.join(REPO_ROOT, "scripts/check_fly_config_drift.sh"),
          "--app",
          "example",
          "-c",
          config,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH ?? ""}`,
            MOCK_JQ_FAIL: failRead ? "1" : "0",
          },
        }
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // One projected machine row as the script's jq program emits it: values are
  // JSON-encoded, so a null policy is `null` and a false one is `false`. A
  // policy that is ABSENT (no key at all) is the bare token `absent`.
  function machineRow(
    policyJson: string,
    group = "null",
    id = "machine-1",
    configType = "object"
  ): string {
    return `${id}\t${configType}\t2048\t1\t"shared"\t0\t${policyJson}\t${group}`;
  }

  function runWithPolicy(
    declared: string | null,
    running: string,
    failRead = false
  ): ReturnType<typeof spawnSync> {
    const restart = declared === null ? "" : `[[restart]]\npolicy = '${declared}'\n`;
    return runDrift(`${VM_TOML}${restart}`, [machineRow(JSON.stringify(running))], failRead);
  }

  it("detects a running restart policy weaker than declared", () => {
    const result = runWithPolicy("always", "on-failure");
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/DRIFT:.*restart policy/);
  });

  it("detects a config that would weaken the running restart policy", () => {
    const result = runWithPolicy("on-failure", "always");
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/DRIFT:.*restart policy/);
  });

  it("accepts matching restart policies", () => {
    expect(runWithPolicy("always", "always").status).toBe(0);
  });

  it("fails closed when the config omits restart policy", () => {
    expect(runWithPolicy(null, "always").status).toBe(2);
  });

  it("fails closed when the live policy is unreadable", () => {
    expect(runWithPolicy("always", "unknown").status).toBe(2);
  });

  it("fails closed when the machine details read fails", () => {
    expect(runWithPolicy("always", "always", true).status).toBe(2);
  });

  it.each(["null", "false", '""'])(
    "fails closed when the live restart policy is %s",
    (policyJson) => {
      const result = runDrift(`${VM_TOML}[[restart]]\npolicy = 'always'\n`, [
        machineRow(policyJson),
      ]);
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/unreadable restart policy on machine machine-1/);
      expect(result.stderr).not.toMatch(/DRIFT/);
    }
  );

  it("fails closed when a declared on-failure policy meets a machine whose policy is null", () => {
    // A policy that is present but null is malformed, not absent: it must not
    // be defaulted to on-failure and read as a match.
    const result = runDrift(`${VM_TOML}[[restart]]\npolicy = 'on-failure'\n`, [machineRow("null")]);
    expect(result.status).toBe(2);
    expect(result.stdout).not.toMatch(/^OK:/m);
  });

  // neotoma#2288: a machine that records no restart policy runs Fly's
  // documented default, on-failure. Absent is compared as that default;
  // present-but-malformed stays unknown.
  it("treats an absent live restart policy as Fly's default on-failure and reports drift against always", () => {
    const result = runDrift(`${VM_TOML}[[restart]]\npolicy = 'always'\n`, [machineRow("absent")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(
      /DRIFT: running restart policy on-failure \(absent, Fly default\) is WEAKER than always/
    );
  });

  it("treats an absent live restart policy as a match for a declared on-failure", () => {
    const result = runDrift(`${VM_TOML}[[restart]]\npolicy = 'on-failure'\n`, [
      machineRow("absent"),
    ]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/restart=on-failure \(absent, Fly default\)/);
  });

  it.each(["null", "false", '""', "7", '{"policy":"always"}', '"sometimes"', "invalid"])(
    "keeps a present-but-malformed live policy (%s) unknown, unlike an absent one",
    (policyJson) => {
      const toml = `${VM_TOML}[[restart]]\npolicy = 'on-failure'\n`;
      const malformed = runDrift(toml, [machineRow(policyJson)]);
      expect(malformed.status).toBe(2);
      expect(malformed.stderr).toMatch(/unreadable restart policy on machine machine-1/);
      expect(runDrift(toml, [machineRow("absent")]).status).toBe(0);
    }
  );

  it("documents absent policy = Fly default on-failure in --help and the deployment doc", () => {
    const help = spawnSync(
      "bash",
      [path.join(REPO_ROOT, "scripts/check_fly_config_drift.sh"), "--help"],
      {
        encoding: "utf8",
      }
    );
    expect(help.status).toBe(0);
    expect(help.stdout).toMatch(/NO restart policy runs Fly's documented\s+default `on-failure`/);
    expect(help.stdout).toMatch(/run on every PR\.\s*$/);
    const doc = fs.readFileSync(
      path.join(REPO_ROOT, "docs/infrastructure/client_instance_deployment.md"),
      "utf8"
    );
    expect(doc).toMatch(/no restart policy at all runs Fly's documented default `on-failure`/);
  });

  it("projects an absent policy as `absent` and a null policy as `null`", () => {
    // The stub jq above bypasses the script's projection, so pin the
    // projection text that makes the distinction.
    const script = fs.readFileSync(
      path.join(REPO_ROOT, "scripts/check_fly_config_drift.sh"),
      "utf8"
    );
    expect(script).toContain('elif (has("restart") | not) then "absent"');
    expect(script).toContain('elif (.restart | has("policy") | not) then "absent"');
    expect(script).toContain('elif (.restart | type) != "object" then "invalid"');
    expect(script).toContain("else (.restart.policy | tojson) end");
  });

  it.each(["null", "string"])("fails closed when a machine's config is %s", (configType) => {
    const result = runDrift(`${VM_TOML}[[restart]]\npolicy = 'always'\n`, [
      machineRow('"always"', "null", "machine-1", configType),
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/machine machine-1 has no readable config/);
  });

  it("fails closed when one of several machines lacks its config", () => {
    const rows = [machineRow('"always"', "null", "m-1"), machineRow("null", "null", "m-2", "null")];
    expect(runDrift(`${VM_TOML}[[restart]]\npolicy = 'always'\n`, rows).status).toBe(2);
  });

  it("ignores a commented-out policy line inside the restart block", () => {
    const toml = `${VM_TOML}[[restart]]\n  # policy = 'no'\n  policy = 'always'\n`;
    expect(runDrift(toml, [machineRow('"always"')]).status).toBe(0);
    const weaker = runDrift(toml, [machineRow('"no"')]);
    expect(weaker.status).toBe(1);
    expect(weaker.stderr).toMatch(/DRIFT:.*restart policy no is WEAKER than always/);
  });

  it("ignores a commented-out restart block", () => {
    const toml = `${VM_TOML}# [[restart]]\n#   policy = 'no'\n`;
    expect(runDrift(toml, [machineRow('"always"')]).status).toBe(2);
  });

  const TWO_GROUPS = `${VM_TOML}[[restart]]\n  policy = 'always'\n  processes = ['app']\n[[restart]]\n  policy = 'on-failure'\n  processes = ["worker"]\n`;

  it("compares each restart block against the machines of its own process group", () => {
    const rows = [
      machineRow('"always"', '"app"', "m-app"),
      machineRow('"on-failure"', '"worker"', "m-worker"),
    ];
    expect(runDrift(TWO_GROUPS, rows).status).toBe(0);
  });

  it("detects drift in the second process group, not only the first block", () => {
    const rows = [
      machineRow('"always"', '"app"', "m-app"),
      machineRow('"always"', '"worker"', "m-worker"),
    ];
    const result = runDrift(TWO_GROUPS, rows);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(
      /DRIFT: deploying .* would WEAKEN restart policy always -> on-failure/
    );
  });

  it("fails closed when a machine's process group has no restart block", () => {
    const rows = [
      machineRow('"always"', '"app"', "m-app"),
      machineRow('"on-failure"', '"cron"', "m-cron"),
    ];
    const result = runDrift(TWO_GROUPS, rows);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/no \[\[restart\]\] block .* maps to machine m-cron/);
  });

  it("fails closed when a restart block maps to no running machine", () => {
    expect(runDrift(TWO_GROUPS, [machineRow('"always"', '"app"', "m-app")]).status).toBe(2);
  });

  it("fails closed when several restart blocks exist and one names no processes", () => {
    const toml = `${VM_TOML}[[restart]]\n  policy = 'always'\n[[restart]]\n  policy = 'on-failure'\n  processes = ['worker']\n`;
    const result = runDrift(toml, [
      machineRow('"always"', '"app"'),
      machineRow('"on-failure"', '"worker"', "m-2"),
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/cannot map it to machines/);
  });

  it("fails closed when scoped restart blocks meet a machine with no process group", () => {
    expect(runDrift(TWO_GROUPS, [machineRow('"always"', "null")]).status).toBe(2);
  });
});

describe("fly_deploy_config.regression_2279", () => {
  // The exact shape that was deployed over production on 2026-09-01.
  const DEPLOYED_DOWNGRADE = `
app = 'neotoma-sandbox'

[http_service]
  internal_port = 3180
  auto_stop_machines = 'stop'
  min_machines_running = 0

[[vm]]
  memory = '1gb'
  cpu_kind = 'shared'
  cpus = 1
`;

  const parsed = parseSimpleToml(DEPLOYED_DOWNGRADE);

  it("would be rejected on every count the contract checks", () => {
    // Asserted individually so a partial regression is still caught rather
    // than passing because some other clause happens to fail first.
    expect(memoryToMb(vmsOf(parsed)[0].memory)).toBeLessThan(MIN_MEMORY_MB);
    expect(checksOf(parsed)).toHaveLength(0);
    expect(httpServiceOf(parsed).min_machines_running).toBe(0);
    expect(httpServiceOf(parsed).auto_stop_machines).toBe("stop");
    expect(parsed.app).toBeDefined();
  });

  it("no longer describes any config in the repo", () => {
    for (const fileName of listFlyConfigs()) {
      const config = readFlyConfig(fileName);
      expect(memoryToMb(vmsOf(config)[0].memory)).toBeGreaterThanOrEqual(MIN_MEMORY_MB);
      expect(checksOf(config).length).toBeGreaterThan(0);
    }
  });

  it("keeps the operator config on the performance CPU class", () => {
    // The CPU half of the downgrade is the quieter one, and so the easier to
    // reintroduce. An undersized heap announces itself with an OOM abort and a
    // restart; `performance` -> `shared` on a datastore under query load just
    // makes every read slower, which reads as "the database is degraded"
    // rather than "the last deploy shrank the machine".
    //
    // Pinned to the verified running state of the largest operator instance
    // (performance / 2 CPU / 8GB, read from the live machine 2026-09-01), with
    // the memory raised to 16GB on 2026-11-18 by operator decision.
    const vm = vmsOf(readFlyConfig("fly.operator.toml"))[0];
    expect(vm.cpu_kind).toBe("performance");
    expect(vm.cpus).toBe(2);
    expect(memoryToMb(vm.memory)).toBe(16384);
  });
});
