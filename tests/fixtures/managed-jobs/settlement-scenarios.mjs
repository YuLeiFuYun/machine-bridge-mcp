import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createManagedJobTestManager, runnerResourceHook, waitForJob, waitForManagedJobFixtureFileText } from "./common.mjs";
import { managedJobDependencySucceeded } from "../../../src/local/jobs/dependencies.mjs";
import { isTerminalManagedJobResult } from "../../../src/local/jobs/terminal-base.mjs";
import { validatePlan } from "../../../src/local/jobs/plan.mjs";
import { publicStatus, managedJobPlanSha256, assertManagedJobPlanIntegrity } from "../../../src/local/jobs/projection.mjs";
import { taskViewForJob } from "../../../src/local/transport/stdio-task-projection.mjs";
import { relaunchInterruptedManagedJob } from "../../../src/local/jobs/retention.mjs";

const faultHook = new URL("./runner-fault-hook.mjs", import.meta.url).href;
function fixture(t, fault = "") {
  const workspace = mkdtempSync(join(tmpdir(), "mbm-job-outcome-"));
  const jobRoot = join(workspace, "jobs");
  const manager = createManagedJobTestManager({
    workspace, jobRoot, policy: { allowWrite: true, execMode: "direct", minimalEnv: true },
    runnerSpawnProcess: (command, args, options) => spawn(command, ["--import", runnerResourceHook, "--import", faultHook, ...args], {
      ...options,
      env: { ...options.env, AGENT_RESOURCE_COORDINATOR_ROOT: join(workspace, "admission"), MBM_FIXTURE_FAULT: fault },
    }),
  });
  t.after(() => {
    manager.stopRunnerExitRecovery();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return { workspace, jobRoot, manager };
}
const print = (value) => ({ argv: [process.execPath, "-e", "process.stdout.write(process.argv[1])", value] });
async function settle(manager, plan) {
  const { job_id } = manager.start(plan);
  return waitForJob(manager, job_id, new Set(["failed", "failed_cleanup_failed", "succeeded", "succeeded_cleanup_failed", "cancelled", "runner_failed"]), 45_000);
}

for (const remaining of [false, true]) test("cancellation during release retains exit evidence, remaining=" + remaining, async (t) => {
  const { manager } = fixture(t, "late");
  const done = await settle(manager, { steps: [print("first"), ...(remaining ? [print("must not run")] : [])], finally_steps: [print("cleanup")] });
  assert.deepEqual(done.result.steps.map((s) => s.stdout), ["first"]);
  assert.equal(done.status, remaining ? "cancelled" : "succeeded");
  assert.equal(done.result.steps[0].dispatch_state, "settled");
  assert.equal(done.result.finally_steps[0].stdout, "cleanup");
});

test("cancellation during cleanup cannot replace the main result", async (t) => {
  const { manager, workspace } = fixture(t);
  const ready = join(workspace, "ready");
  const release = join(workspace, "release");
  const { job_id } = manager.start({ steps: [print("done")], finally_steps: [{
    argv: [process.execPath, "-e", "const fs=require('node:fs'); fs.writeFileSync(process.argv[1],'ready'); const t=setInterval(()=>{if(fs.existsSync(process.argv[2]))clearInterval(t)},25)", ready, release],
    timeout_seconds: 30,
  }] });
  await waitForManagedJobFixtureFileText(manager, job_id, ready, 20_000);
  let ack;
  try { ack = manager.cancel({ job_id }); }
  finally { writeFileSync(release, "release"); }
  const done = await waitForJob(manager, job_id);
  assert.equal(done.status, "succeeded");
  assert.equal(done.main_outcome, "succeeded");
  assert.equal(ack.cancellation_outcome, "too_late");
  assert.equal(ack.cancellation_requested, false);
  assert.equal(manager.cancel({ job_id }).cancellation_outcome, "already_finished");
});

for (const fault of ["admission", "resource", "launch", "release", "status"]) test("finally: " + fault + " failure preserves settled steps", async (t) => {
  const { manager, workspace } = fixture(t, fault);
  const cwd = join(workspace, "gone");
  if (fault === "launch") mkdirSync(cwd);
  const first = fault === "resource" ? print("{{temp:missing}}")
    : fault === "launch" ? { ...print("no cwd"), cwd } : print("attempt");
  // Release/status faults still run the first cleanup command. Have the next
  // real command record both its output and its own failure instead of adding
  // a fourth process. The pre-launch faults also verify a later successful step.
  const firstMayRun = fault === "release" || fault === "status";
  const independentFailure = { argv: [process.execPath, "-e", "process.stdout.write('independent failure'); process.exitCode=24"] };
  const done = await settle(manager, {
    steps: [{ argv: [process.execPath, "-e", "if(process.argv[1]) require('node:fs').rmdirSync(process.argv[1]); process.exitCode=23", ...(fault === "launch" ? [cwd] : [])] }],
    finally_steps: [first, independentFailure, ...(firstMayRun ? [] : [print("independent")])],
  });
  assert.equal(done.result.steps[0]?.code, 23);
  assert.equal(done.status, "failed_cleanup_failed");
  assert.equal(done.result.finally_steps[1].stdout, "independent failure");
  if (!firstMayRun) assert.equal(done.result.finally_steps[2].stdout, "independent");
  assert.equal(done.result.finally_steps[1].code, 24);
  assert.equal(done.result.finally_steps[1].error_reason, "step_nonzero_exit");
  assert.equal(done.result.error_reason, "step_nonzero_exit");
  assert.ok(done.result.cleanup_error_class);
  assert.doesNotMatch(JSON.stringify(done), /private diagnostic fixture/u);
  if (fault === "release") assert.equal(done.result.finally_steps[0].code, 0);
  if (fault === "launch") assert.equal(done.result.finally_steps[0].dispatch_state, "not_started");
  if (fault !== "status") assert.ok(done.result.finally_steps[0].error_class);
});

test("interrupted relaunch cannot remove old runtime before old child settlement", (t) => {
  const { manager, jobRoot } = fixture(t);
  const { job_id } = manager.stage({ steps: [print("unused")] });
  const dir = join(jobRoot, job_id);
  const statusFile = join(dir, "status.json");
  const status = { ...JSON.parse(readFileSync(statusFile)), approval: "mcp", status: "running" };
  const old = join(dir, "runtime", "files");
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "witness"), "old");
  writeFileSync(join(dir, "active-child.json"), JSON.stringify({ schema_version: 99 }));
  const stop = new Error("fixture stopped before candidate launch");
  assert.throws(() => relaunchInterruptedManagedJob({
    dir, statusFile, status, recoveryToken: "a".repeat(32), runnerSpawnProcess() { throw stop; },
  }), (error) => error === stop);
  assert.ok(existsSync(join(old, "witness")));
});

test("unsupported, hash-matching plan cannot be cancelled away", (t) => {
  const { manager, jobRoot } = fixture(t);
  const { job_id } = manager.stage({ steps: [print("unused")] });
  const dir = join(jobRoot, job_id);
  const plan = { ...JSON.parse(readFileSync(join(dir, "plan.json"))), version: 999 };
  const status = { ...JSON.parse(readFileSync(join(dir, "status.json"))), plan_sha256: managedJobPlanSha256(plan) };
  writeFileSync(join(dir, "plan.json"), JSON.stringify(plan));
  writeFileSync(join(dir, "status.json"), JSON.stringify(status));
  assert.throws(() => manager.cancel({ job_id }), (error) => error.details?.reason === "unsupported_plan_version");
  assert.ok(existsSync(join(dir, "plan.json")));
});

test("a failed nested worktree probe never selects the root directory for cleanup", async (t) => {
  const { manager, jobRoot, workspace } = fixture(t);
  const marker = join(workspace, "wrong-directory");
  const { job_id } = manager.stage({ steps: [print("do not replay")], finally_steps: [{
    argv: [process.execPath, "-e", "require('node:fs').writeFileSync(process.argv[1],process.cwd())", marker],
  }] });
  const dir = join(jobRoot, job_id);
  const plan = { ...JSON.parse(readFileSync(join(dir, "plan.json"))), isolated_worktree: true };
  const status = { ...JSON.parse(readFileSync(join(dir, "status.json"))),
    status: "running", approval: "mcp", plan_sha256: managedJobPlanSha256(plan), updated_at: new Date(0).toISOString(),
  };
  mkdirSync(join(dir, "runtime", "worktree"), { recursive: true });
  writeFileSync(join(dir, "plan.json"), JSON.stringify(plan));
  writeFileSync(join(dir, "status.json"), JSON.stringify(status));
  const done = await waitForJob(manager, job_id, new Set(["recovered", "recovery_failed"]), 30_000);
  assert.ok(!existsSync(marker));
  assert.equal(done.status, "recovery_failed");
});

test("V1 writer stays byte-compatible; schema version and plan hash are independent", () => {
  // Both the preceding checkout and this baseline emitted the same V1 shape.
  const frozen = validatePlan({ name: "v1", steps: [{ name: "work", argv: ["node", "--version"] }] },
    { workspace: "/fixture", fullEnv: false, resources: {} });
  assert.equal(managedJobPlanSha256(frozen), "ff57054c29ec92098e672d2f67a6f0f1761928c30f6d355d9925d5579e305b35");
  for (const version of [undefined, null, false, "1", [1], {}, 999]) {
    const plan = { ...frozen, version };
    assert.throws(() => assertManagedJobPlanIntegrity(plan, { plan_sha256: managedJobPlanSha256(plan) }),
      (error) => error.code === "conflict" && error.details?.reason === "unsupported_plan_version");
  }
});

for (const state of ["staged", "queued", "running", "succeeded"]) test("replacement reads V1 and retains unknown plans: " + state, async (t) => {
  const { manager, jobRoot, workspace } = fixture(t);
  const stamp = new Date(Date.now() - 120_000).toISOString();
  const marker = join(workspace, "cleanup");
  const emit = { argv: [process.execPath, "-e", "require('node:fs').appendFileSync(process.argv[1],process.argv[2])", marker] };
  for (const version of [1, 999]) {
    const { job_id } = manager.stage({ steps: [print("fixture")] });
    const dir = join(jobRoot, job_id);
    const step = (suffix) => ({
      name: "v1", argv: [...emit.argv, suffix], cwd: workspace, env: {}, env_resources: {},
      stdin: null, stdin_resource: null, timeout_seconds: 30, allow_failure: false, capture_output: "discard",
    });
    const plan = { version, name: "v1", workspace, full_env: false, resources: {}, temporary_files: [], steps: [step("main")], finally_steps: [step("cleanup")] };
    const status = { ...JSON.parse(readFileSync(join(dir, "status.json"))), name: "v1", status: state,
      approval: state === "staged" ? "review-only" : "mcp", updated_at: stamp,
      current_phase: state === "queued" ? "dependency_wait" : null,
      plan_sha256: managedJobPlanSha256(plan),
    };
    if (state === "staged" && version !== 1) status.created_at = new Date(0).toISOString();
    if (state === "succeeded") {
      status.finished_at = stamp;
      writeFileSync(join(dir, "result.json"), JSON.stringify({ job_id, status: state, steps: [], finally_steps: [], finished_at: stamp }));
    }
    const bytes = JSON.stringify(plan);
    writeFileSync(join(dir, "plan.json"), bytes);
    writeFileSync(join(dir, "status.json"), JSON.stringify(status));
    const replacement = createManagedJobTestManager({
      workspace, jobRoot, policy: manager.policy, logger: { warn() {}, error() {} },
      runnerSpawnProcess: manager.runnerSpawnProcess,
    });
    t.after(() => replacement.stopRunnerExitRecovery());
    if (version === 1) {
      if (state === "staged") {
        assert.equal(replacement.inspectLocal({ job_id }).review_plan.version, 1);
        assert.equal(replacement.cancel({ job_id }).cancellation_outcome, "cancelled");
      } else {
        const done = await waitForJob(replacement, job_id, null, 30_000);
        assert.equal(done.status, state === "running" ? "recovered" : "succeeded");
        assert.equal(done.main_outcome, state === "running" ? "unknown" : "succeeded");
      }
      if (state === "running" || state === "queued") {
        assert.equal(readFileSync(marker, "utf8"), state === "queued" ? "maincleanup" : "cleanup");
        rmSync(marker);
      }
    } else {
      assert.throws(() => replacement.inspectLocal({ job_id }), (error) => error.details?.reason === "unsupported_plan_version");
      assert.equal(readFileSync(join(dir, "plan.json"), "utf8"), bytes);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, "status.json"))), status);
      assert.ok(!existsSync(join(dir, "runner.pid")) && !existsSync(marker));
    }
  }
});

test("allow_failure records command failures, not missing inputs or unsafe identity", async (t) => {
  const { manager } = fixture(t);
  const allowed = { argv: [process.execPath, "-e", "process.exitCode=7"], allow_failure: true };
  const done = await settle(manager, {
    steps: [allowed], finally_steps: [allowed, { ...print("{{temp:constructor}}"), allow_failure: true }, print("after")],
  });
  assert.equal(done.status, "succeeded_cleanup_failed");
  assert.equal(done.result.steps[0].failure_allowed, true);
  assert.equal(done.result.finally_steps[0].failure_allowed, true);
  assert.equal(done.result.finally_steps[1].dispatch_state, "not_started");
  assert.equal(done.result.finally_steps[2].stdout, "after");
});

test("legacy completion is readable but contradictory outcomes never release dependencies", () => {
  const record = { job_id: "fixture", status: "succeeded", finished_at: new Date(0).toISOString(), steps: [], finally_steps: [] };
  assert.ok(isTerminalManagedJobResult(record));
  assert.ok(managedJobDependencySucceeded(publicStatus(record)));
  for (const change of [{ status: "recovered" }, { main_outcome: "unknown" }, { result_persisted: false }, { result_persisted: "true" }]) {
    assert.equal(managedJobDependencySucceeded(publicStatus({ ...record, ...change })), false);
  }
  assert.equal(isTerminalManagedJobResult({ ...record, main_outcome: "failed" }), false);
  assert.equal(isTerminalManagedJobResult({ ...record, main_outcome: "succeeded" }, "fixture", { main_outcome: "failed" }), false);
});

test("task times preserve nanosecond transitions and ignore malformed fallback dates", () => {
  const taskId = "job_" + "t".repeat(24);
  const created_at = "2026-01-01T00:00:00Z";
  const record = { job_id: taskId, status: "running", created_at };
  const task = (fields) => taskViewForJob(publicStatus({ ...record, ...fields }), taskId);
  for (const invalid of ["2027", "2026-02-30T00:00:00Z", "2026-04-01T12:00:01", "2026-01-01T12:00:00.1234567890Z"]) {
    assert.equal(task({ started_at: invalid, finished_at: invalid, updated_at: invalid }).lastUpdatedAt, created_at);
    assert.throws(() => task({ created_at: invalid }), /valid creation timestamp/);
    assert.equal(publicStatus({ ...record, updated_at: invalid }).updated_at, undefined);
  }
  const started_at = "2026-01-01T08:00:00.000000001+08:00";
  const finished_at = "2026-01-01T00:00:00.000000002Z";
  const updated_at = "2025-12-31T19:00:00.000000003-05:00";
  assert.equal(task({ started_at }).lastUpdatedAt, started_at);
  assert.equal(task({ status: "failed", started_at, finished_at, updated_at: started_at }).lastUpdatedAt, finished_at);
  assert.equal(task({ status: "cancelled", started_at, finished_at, updated_at }).lastUpdatedAt, updated_at);
});
