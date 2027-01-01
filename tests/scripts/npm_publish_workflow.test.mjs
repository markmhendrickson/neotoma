import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

// The release workflow cannot run in a pull request, so its authentication
// branches are tested here: the real `run` scripts of the publish steps are
// executed with a fake `npm` that records each call and the token it saw.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const workflow = yaml.load(
  fs.readFileSync(path.join(root, ".github/workflows/npm-publish.yml"), "utf8")
);
const steps = workflow.jobs.publish.steps;
const stepById = (id) => {
  const step = steps.find((s) => s.id === id);
  assert.ok(step, `workflow has no step with id ${id}`);
  return step;
};
const stepByName = (name) => {
  const step = steps.find((s) => s.name === name);
  assert.ok(step, `workflow has no step named ${name}`);
  return step;
};

const oidcStep = stepById("oidc");
const tokenStep = stepById("token");
const publishedStep = stepById("published");
const summaryStep = stepByName("Record which authentication path published");

/**
 * Run a step's script the way GitHub runs it (`bash -e`), with a fake npm first on PATH.
 * `env` supplies the values of any `${{ }}` expressions; literal env values come from the step.
 * `npmExit` is the exit code of the fake `npm publish`; `registryHasVersion` makes `npm view` succeed.
 */
function runStep(
  step,
  { env = {}, npmExit = 0, registryHasVersion = false, npmVersion = "11.6.0" } = {}
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "npm-workflow-test-"));
  const log = path.join(dir, "npm.log");
  const summary = path.join(dir, "summary.md");
  const output = path.join(dir, "output.txt");
  fs.writeFileSync(summary, "");
  fs.writeFileSync(output, "");
  const fakeNpm = path.join(dir, "npm");
  fs.writeFileSync(
    fakeNpm,
    `#!/bin/bash
echo "$1|token=\${NODE_AUTH_TOKEN-<unset>}|$*" >> "${log}"
if [ "$1" = "--version" ]; then
  echo "${npmVersion}"
  exit 0
fi
if [ "$1" = "view" ]; then
  if [ "${registryHasVersion ? "1" : "0"}" = "1" ]; then exit 0; else exit 1; fi
fi
exit ${npmExit}
`,
    { mode: 0o755 }
  );
  const script = path.join(dir, "step.sh");
  fs.writeFileSync(script, step.run);
  const literal = Object.fromEntries(
    Object.entries(step.env ?? {}).filter(([, v]) => typeof v === "string" && !v.includes("${{"))
  );
  const result = spawnSync("bash", ["-e", script], {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      HOME: dir,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_OUTPUT: output,
      ...literal,
      ...env,
    },
  });
  const calls = fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
    : [];
  return {
    status: result.status,
    stderr: result.stderr,
    calls,
    publishCalls: calls.filter((c) => c.startsWith("publish|")),
    summary: fs.readFileSync(summary, "utf8"),
    output: fs.readFileSync(output, "utf8"),
  };
}

test("trusted publishing attempt publishes once with an empty token and cannot fail the run alone", () => {
  assert.equal(oidcStep["continue-on-error"], true);
  assert.equal(oidcStep.env.NODE_AUTH_TOKEN, "");
  const r = runStep(oidcStep);
  assert.equal(r.status, 0);
  assert.equal(r.publishCalls.length, 1);
  assert.match(r.publishCalls[0], /^publish\|token=\|publish --provenance --access public$/);
});

test("token bridge publishes once with the token", () => {
  const r = runStep(tokenStep, { env: { NODE_AUTH_TOKEN: "synthetic-token-value" } });
  assert.equal(r.status, 0);
  assert.equal(r.publishCalls.length, 1);
  assert.match(r.publishCalls[0], /^publish\|token=synthetic-token-value\|/);
});

test("token bridge fails without a token and makes no publish call", () => {
  const r = runStep(tokenStep, { env: { NODE_AUTH_TOKEN: "" } });
  assert.notEqual(r.status, 0);
  assert.equal(r.publishCalls.length, 0);
  assert.match(r.stderr, /no NPM_TOKEN secret/);
});

test("token bridge runs only after a failed trusted publishing attempt", () => {
  assert.match(tokenStep.if, /steps\.oidc\.outcome == 'failure'/);
});

test("an already-published version skips every publishing step", () => {
  const check = runStep(publishedStep, { env: { TAG: "9.9.9" }, registryHasVersion: true });
  assert.equal(check.status, 0);
  assert.match(check.output, /already=true/);
  for (const step of [oidcStep, tokenStep, summaryStep]) {
    assert.match(step.if, /steps\.published\.outputs\.already == 'false'/);
  }
  const fresh = runStep(publishedStep, { env: { TAG: "9.9.9" }, registryHasVersion: false });
  assert.match(fresh.output, /already=false/);
});

test("the summary step runs after a failed attempt, so a failure is always reported", () => {
  assert.match(summaryStep.if, /^always\(\)/);
});

const summaryRun = (oidc, token) =>
  runStep(summaryStep, { env: { OIDC_OUTCOME: oidc, TOKEN_OUTCOME: token } });

test("summary reports trusted publishing success", () => {
  const r = summaryRun("success", "skipped");
  assert.equal(r.status, 0);
  assert.match(r.summary, /trusted publishing \(OIDC\)/);
});

test("summary reports the token bridge when trusted publishing failed", () => {
  const r = summaryRun("failure", "success");
  assert.equal(r.status, 0);
  assert.match(r.summary, /NPM_TOKEN bridge/);
});

test("summary fails the run and writes the failure when neither path published", () => {
  for (const [oidc, token] of [
    ["failure", "failure"],
    ["failure", "skipped"],
    ["", ""],
  ]) {
    const r = summaryRun(oidc, token);
    assert.notEqual(r.status, 0, `oidc=${oidc} token=${token}`);
    assert.match(r.summary, /FAIL: neither trusted publishing nor the token published/);
  }
});

const guardStep = stepByName("Ensure npm supports trusted publishing");

test("the npm version guard accepts 11.5.1 and newer", () => {
  for (const version of ["11.5.1", "11.5.2", "11.6.0", "12.0.0", "11.5.1-pre.0"]) {
    const r = runStep(guardStep, { npmVersion: version });
    assert.equal(r.status, 0, `${version}: ${r.stderr}`);
    assert.equal(r.publishCalls.length, 0);
  }
});

test("the npm version guard fails older or malformed versions before any publish", () => {
  for (const version of [
    "11.5.0",
    "11.4.9",
    "10.9.2",
    "10.9.0",
    "",
    "not-a-version",
    "11.5",
    "v11.5.1",
  ]) {
    const r = runStep(guardStep, { npmVersion: version });
    assert.notEqual(r.status, 0, `version=${JSON.stringify(version)} must fail`);
    assert.match(r.stderr, /npm too old for trusted publishing|unreadable npm version/);
    assert.equal(r.publishCalls.length, 0);
  }
});

test("the release job builds on Node 22 and upgrades npm before publishing", () => {
  const node = steps.find((s) => s.uses?.startsWith("actions/setup-node"));
  assert.equal(String(node.with["node-version"]), "22");
  assert.ok(
    steps.indexOf(stepByName("Ensure npm supports trusted publishing")) < steps.indexOf(oidcStep)
  );
});
