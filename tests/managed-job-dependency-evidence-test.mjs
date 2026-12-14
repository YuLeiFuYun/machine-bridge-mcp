import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForManagedJobDependencies } from "../src/local/jobs/dependencies.mjs";
import { resolveManagedJobDependencies } from "../src/local/jobs/execution.mjs";
import { readJson } from "../src/local/jobs/directory.mjs";

const root = mkdtempSync(join(tmpdir(), "mbm-dependency-evidence-"));
const jobId = `job_${"a".repeat(24)}`;
const dir = join(root, jobId);
const statusFile = join(dir, "status.json");
const resultFile = join(dir, "result.json");
const witness = { job_id: jobId, plan_sha256: "b".repeat(64), created_at: "2026-01-01T00:00:00.000Z" };
const running = { ...witness, status: "running" };
const terminal = {
  job_id: jobId, status: "succeeded", finished_at: "2026-01-01T00:00:01.000Z",
  main_outcome: "succeeded", steps: [], finally_steps: [],
};

const write = (file, value) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });

async function inspect(overrides = {}) {
  let waited = 0;
  try {
    const outcome = await waitForManagedJobDependencies({
      jobRoot: root, dependencyIds: [jobId], witnesses: [witness], now: () => waited,
      sleep: async (ms) => {
        waited += ms;
        // Do not hide an unexpected grace period behind a fourteen-day fake deadline.
        assert.ok(waited < 50_000, "invalid evidence was treated as pending execution");
      },
      ...overrides,
    });
    return { waited, completed: outcome.completed };
  } catch (error) {
    if (!error.errorClass) throw error;
    return { waited, failure: error.errorClass, cause: error.details.cause_class };
  }
}

const unavailable = (cause) => ({ waited: 0, failure: "dependency_unavailable", cause });
const invalid = { waited: 0, failure: "dependency_state_invalid", cause: undefined };

try {
  mkdirSync(dir, { mode: 0o700 });
  assert.equal(readJson(statusFile, 1024), null);
  assert.deepEqual(await inspect(), unavailable("not_found"), "missing mandatory status is not transient");
  write(statusFile, running);
  assert.equal(readJson(resultFile, 1024), null, "a running job need not have a result yet");
  for (const bytes of [Buffer.from([0xff]), "{", "null", "false", "0", '""', "[]"]) {
    writeFileSync(resultFile, bytes, { mode: 0o600 });
    assert.deepEqual(await inspect(), unavailable("integrity_error"), "corrupt evidence must bypass the read grace");
    assert.throws(() => readJson(resultFile, 1024), { code: "integrity_error" });
  }
  write(resultFile, { ...terminal, job_id: `job_${"z".repeat(24)}` });
  assert.deepEqual(await inspect(), unavailable("integrity_error"), "cross-job result");
  write(resultFile, terminal);
  write(statusFile, { ...running, status: "cleaning", main_outcome: "failed" });
  assert.deepEqual(await inspect(), unavailable("integrity_error"), "contradictory main outcomes");
  for (const status of ["staged", "invalid", ["running"]]) {
    write(statusFile, { ...running, status });
    assert.deepEqual(await inspect(), invalid, "a result must not mask non-executable status");
  }
  write(statusFile, running);
  assert.deepEqual(await inspect(), { waited: 0, completed: 1 });
  assert.deepEqual(JSON.parse(readFileSync(statusFile, "utf8")), running, "projection must not rewrite status");
  // Admission and the runner must make the same decision, even if the upstream
  // runner is still alive and the manager has deferred maintenance.
  const admit = () => resolveManagedJobDependencies({
    jobRoot: root, dependencyIds: [jobId], currentJobId: "job_" + "c".repeat(24),
    context: {}, reconcileStatus() {},
  });
  const committed = { ...witness, status: "succeeded", finished_at: terminal.finished_at, result_persisted: true };
  write(statusFile, committed);
  assert.deepEqual(admit(), { pending: 0, witnesses: [witness] });
  assert.deepEqual(await inspect(), { waited: 0, completed: 1 });
  for (const changed of [
    null, { ...terminal, finished_at: "2026-01-01T00:00:02.000Z" },
    { ...terminal, status: "failed", main_outcome: "failed" }, { ...terminal, main_outcome: "unknown" },
  ]) {
    if (changed === null) rmSync(resultFile);
    else write(resultFile, changed);
    assert.deepEqual(await inspect(), unavailable("integrity_error"), "a committed success requires its own matching result");
    assert.throws(admit, { code: "integrity_error" });
  }
  // Preserve coherent old results, but never infer success against explicit contrary evidence.
  const { main_outcome: _outcome, ...legacy } = terminal;
  write(resultFile, legacy);
  assert.deepEqual(await inspect(), { waited: 0, completed: 1 });
  write(statusFile, { ...running, status: "cleaning", main_outcome: "failed" });
  assert.deepEqual(await inspect(), unavailable("integrity_error"));
  write(statusFile, running);
  assert.equal(admit().pending, 0, "result-first completion at admission needs no new wait");
  write(resultFile, { ...terminal, status: "failed", main_outcome: "failed" });
  assert.throws(admit, { code: "conflict" }, "result-first failure is already terminal at admission");
  assert.deepEqual(await inspect(), { waited: 0, failure: "dependency_failed", cause: undefined });
  assert.deepEqual(JSON.parse(readFileSync(statusFile, "utf8")), running, "admission never rewrites the upstream");
  for (const incomplete of [{ job_id: jobId }, { ...witness, plan_sha256: "" },
    { ...witness, plan_sha256: [witness.plan_sha256] }, { ...witness, created_at: "2027" }]) {
    write(statusFile, { ...incomplete, status: "succeeded", finished_at: terminal.finished_at });
    write(resultFile, terminal);
    assert.deepEqual(await inspect({ witnesses: [incomplete] }), invalid, "matching omissions cannot prove dependency identity");
    assert.throws(admit, { code: "integrity_error" });
  }
  let attempts = 0;
  assert.deepEqual(await inspect({ readStatus() {
    if (++attempts === 1) throw Object.assign(new Error("changed"), { code: "MBM_IDENTITY_CHANGED" });
    return { ...running, status: "succeeded", result_persisted: true };
  } }), { waited: 1000, completed: 1 }, "transient replacement must still recover");
  console.log("managed job dependency evidence test ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
