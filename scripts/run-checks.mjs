import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { FAST_CHECK_TASKS, SERIAL_FAST_CHECK_TASKS, checkTasks } from "./check-plan.mjs";
import { runVerificationPlan } from "./check-runner.mjs";
import { coverageTasksForPlan, createFullCoverageContext, withoutFullCoverageEnvironment } from "./full-coverage.mjs";
import {
  assertHostCapabilities,
  rerunVerificationUnderIdleSleepGuard,
  runWithStableGeneration,
} from "./lib/verification.mjs";
import { releaseDiagnostic } from "./release-diagnostic.mjs";
import { readBundleTaskTimeouts } from "./lib/release.mjs";
import {
  captureVerificationRunGeneration,
  captureVerifiedSourceGeneration,
  clearFullVerificationReceipt,
  writeFullVerificationReceipt,
} from "./verification-state.mjs";

const guardedExitCode = await rerunVerificationUnderIdleSleepGuard();
if (guardedExitCode !== null) process.exit(guardedExitCode);

const mode = process.argv[2] || "full";
const root = fileURLToPath(new URL("../", import.meta.url));
const serialFastTasks = new Set(SERIAL_FAST_CHECK_TASKS);
const parallelFastTasks = new Set(FAST_CHECK_TASKS.filter((task) => !serialFastTasks.has(task)));
let tasks;
let fullCoverage = null;
try {
  tasks = checkTasks(mode);
  const verificationEnvironment = mode === "full" ? withoutFullCoverageEnvironment(process.env) : process.env;
  if (mode === "full") clearFullVerificationReceipt(root);
  const source = captureVerifiedSourceGeneration(root);
  const runGeneration = captureVerificationRunGeneration(root, source);
  const packageScripts = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts || {};
  // The built-in timeouts are fallbacks only for tasks not declared in the workflow bundle.
  const bundleTimeouts = readBundleTaskTimeouts(root, packageScripts);
  assertHostCapabilities(tasks, { env: verificationEnvironment });
  if (mode === "full") fullCoverage = createFullCoverageContext(root, coverageTasksForPlan(tasks, packageScripts));
  const verification = await runWithStableGeneration({
    label: `${mode} verification inputs`,
    captureGeneration: () => captureVerificationRunGeneration(root),
    initialGeneration: runGeneration,
    run: () => runVerificationPlan({
      mode,
      tasks,
      npmCli: process.env.npm_execpath,
      env: verificationEnvironment,
      verbose: process.env.MBM_CHECK_VERBOSE === "1",
      concurrency: checkConcurrency(process.env.MBM_CHECK_CONCURRENCY),
      parallelTaskNames: parallelFastTasks,
      packageScripts,
      taskEnvironments: fullCoverage?.taskEnvironments,
      onTaskSuccess: fullCoverage?.onTaskSuccess,
      taskTimeouts: bundleTimeouts,
    }),
  });
  if (mode === "full") {
    // A failed producer cleanup is not a successful full run.
    const coverage = fullCoverage;
    fullCoverage = null;
    coverage.dispose();
    writeFullVerificationReceipt(root, source, { runGeneration, ...verification });
  }
} catch (error) {
  if (error?.message && !String(error.message).startsWith("verification task failed:")) {
    console.error(releaseDiagnostic(error.message, 1200));
  }
  process.exitCode = Number(error?.exitCode) || 1;
} finally {
  fullCoverage?.dispose();
}

function checkConcurrency(value) {
  if (value !== undefined && value !== "") {
    const configured = Number(value);
    if (!Number.isSafeInteger(configured) || configured < 1 || configured > 16) {
      throw new Error("MBM_CHECK_CONCURRENCY must be an integer from 1 to 16");
    }
    return configured;
  }
  return Math.max(1, Math.min(4, availableParallelism()));
}
