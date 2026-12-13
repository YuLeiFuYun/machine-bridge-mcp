import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readBoundedRegularFileSync } from "../src/local/core/secure-file.mjs";
import { COVERAGE_FIXTURE_TESTS, directNodeTestFiles } from "./check-runner.mjs";
import { captureCoverageGeneration } from "./lib/verification.mjs";

const FULL_COVERAGE_CONTEXT_ENV = "MBM_CHECK_FULL_COVERAGE_CONTEXT";
const CONTEXT_FILE = ".mbm-full-coverage-context.json";
const SECURE = { verifyPathIdentity: true, rejectMultipleLinks: true };

export function coverageTasksForPlan(tasks, scripts) {
  const gate = tasks.indexOf("coverage:test");
  if (gate < 0) throw new Error("full verification plan has no coverage:test gate");
  const needed = new Set(COVERAGE_FIXTURE_TESTS);
  const selected = new Map();
  for (const task of tasks.slice(0, gate)) {
    const files = directNodeTestFiles(task, scripts).filter((file) => needed.delete(file));
    if (files.length) selected.set(task, files);
  }
  if (needed.size) throw new Error(`coverage fixtures missing before gate: ${[...needed].join(", ")}`);
  return selected;
}

export function withoutFullCoverageEnvironment(environment) {
  const clean = { ...environment };
  for (const key of Object.keys(clean)) {
    if (["NODE_V8_COVERAGE", FULL_COVERAGE_CONTEXT_ENV, "MBM_ALLOW_AGENT_WORKFLOW_SKIP"].includes(key.toUpperCase())) delete clean[key];
  }
  return clean;
}

// A fresh private directory per invocation, and per producer. Do not infer a
// successful task or a fixture's execution from a different task's report.
export function createFullCoverageContext(root, selected) {
  const generation = captureCoverageGeneration(root);
  const directory = mkdtempSync(join(tmpdir(), "machine-bridge-full-coverage-"));
  const context = join(directory, CONTEXT_FILE);
  const taskEnvironments = new Map();
  const completed = new Map();
  const dispose = () => rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  try {
    for (const task of selected.keys()) {
      const scope = join(directory, String(taskEnvironments.size));
      mkdirSync(scope, { mode: 0o700 });
      taskEnvironments.set(task, { NODE_V8_COVERAGE: scope });
    }
    taskEnvironments.set("coverage:test", { NODE_V8_COVERAGE: directory, [FULL_COVERAGE_CONTEXT_ENV]: context });
    return { taskEnvironments, dispose, onTaskSuccess(task) {
      if (!selected.has(task)) return;
      if (completed.has(task)) throw new Error("duplicate coverage completion");
      completed.set(task, inspectReports(taskEnvironments.get(task).NODE_V8_COVERAGE));
      if (completed.size !== selected.size) return;
      // Written only after every producer has settled successfully, in plan
      // order even when the actual completion order differs.
      const completed_tasks = [...selected.keys()].map((name) => [name, completed.get(name)]);
      writeFileSync(context, JSON.stringify({
        schema_version: 2, producer_pid: process.pid, generation, completed_tasks,
      }), { mode: 0o600, flag: "wx" });
    } };
  } catch (error) {
    dispose();
    throw error;
  }
}

function privateDirectory(path) {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() || (process.platform !== "win32" && (info.mode & 0o077))) {
    throw new Error("coverage evidence must use a private directory");
  }
}

function inspectReports(directory, visit) {
  privateDirectory(directory);
  const files = readdirSync(directory).sort();
  if (!files.length || files.length > 16_384) throw new Error("missing or excessive V8 reports");
  const digest = createHash("sha256");
  for (const filename of files) {
    if (!/^coverage-\d+-\d+-\d+\.json$/.test(filename)) throw new Error("unexpected V8 report name");
    const bytes = readBoundedRegularFileSync(join(directory, filename), 64 * 1024 * 1024, "V8 report", SECURE);
    digest.update(filename).update("\0").update(createHash("sha256").update(bytes).digest());
    if (visit) {
      const report = JSON.parse(bytes.toString("utf8"));
      if (!Array.isArray(report?.result)) throw new Error("invalid V8 report");
      for (const script of report.result) visit(script);
    }
  }
  return digest.digest("hex");
}

export function loadFullCoverageContext(root, selected, env = process.env) {
  const path = env[FULL_COVERAGE_CONTEXT_ENV];
  if (!path) return null;
  const directory = resolve(env.NODE_V8_COVERAGE || "");
  if (path !== join(directory, CONTEXT_FILE)) throw new Error("coverage context directory mismatch");
  privateDirectory(directory);
  if (process.platform !== "win32" && (lstatSync(path).mode & 0o077)) throw new Error("coverage context is not private");
  const record = JSON.parse(readBoundedRegularFileSync(path, 64 * 1024, "coverage context", SECURE));
  if (record?.schema_version !== 2 || record.producer_pid !== process.ppid) throw new Error("coverage context parent mismatch");
  if (record.generation !== captureCoverageGeneration(root)) throw new Error("coverage context generation mismatch");
  if (!Array.isArray(record.completed_tasks) || record.completed_tasks.length !== selected.size) {
    throw new Error("incomplete coverage tasks");
  }
  return [...selected].map(([task, files], i) => {
    const evidence = record.completed_tasks[i];
    if (!Array.isArray(evidence) || evidence.length !== 2 || evidence[0] !== task
        || typeof evidence[1] !== "string" || !/^[a-f0-9]{64}$/.test(evidence[1])) throw new Error("invalid coverage task evidence");
    return { directory: join(directory, String(i)), files, digest: evidence[1] };
  });
}

export function visitCoverageReports(root, scopes, visit) {
  for (const { directory, files, digest } of scopes) {
    const missing = new Set(files.map((file) => resolve(root, file)));
    const actual = inspectReports(directory, (script) => {
      if (!String(script.url).startsWith("file://")) return;
      const absolute = fileURLToPath(script.url);
      if (script.functions?.some((fn) => fn.ranges?.[0]?.count > 0)) missing.delete(absolute);
      visit(script, absolute);
    });
    if (digest && digest !== actual) throw new Error("coverage reports changed after task completion");
    if (missing.size) throw new Error(`missing V8 execution evidence for ${missing.size} fixture(s)`);
  }
}
