import { spawn } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { executionEnv } from "../process/shell-exec.mjs";
import { materializeJobInputs, prepareStepInputs } from "./runner-inputs.mjs";
import { recoverIsolatedWorktree, resetRecoveredInputs, setupIsolatedWorktree, withIsolatedWorktreePlan } from "./runner-worktree.mjs";
import { JobCancelledError, StepFailure, classifyError, classifyErrorReason, runCleanupSteps, runRecordedStep } from "./step-outcome.mjs";
import { assertSupportedManagedJobPlan } from "./plan-compatibility.mjs";
import { attachChildProcessSettlement, childExitedBeforeTimeout } from "../process/settlement.mjs";
import { terminateProcessTreeWithEscalation } from "../process/tree-facade.mjs";
import { removeOwnedJsonFileSync, replaceFileAtomicallySync } from "../core/exclusive-file.mjs";
import { createMonotonicDeadline } from "../core/timing.mjs";
import { currentProcessStartTimeMs, processState } from "../process/identity.mjs";
import { readBoundedRegularFileSync } from "../core/secure-file.mjs";
import { cleanupIsolatedWorktreeDir, managedJobCancellationRequested, MANAGED_JOB_ID } from "./directory.mjs";
import { clearManagedJobActiveChild, managedJobActiveChildFile, managedJobActiveChildRecoveryReady, publishManagedJobActiveChild, terminateManagedJobActiveChild } from "./execution.mjs";
import { assertManagedJobPlanIntegrity, createManagedJobResourceContext } from "./projection.mjs";
import { redactManagedJobOutput } from "./redaction.mjs";
import { dependencyFailureDetails, managedJobRunnerDependencyState, waitForManagedJobDependencyGate } from "./dependencies.mjs";
import { MacosIdleSleepAssertion } from "../core/idle-sleep-assertions.mjs";
import relayContract from "../../shared/relay-contract.json" with { type: "json" };
import { ACTIVE_JOB_STATES, isTerminalManagedJobStatus, managedJobMainOutcome, managedJobFinalStatus, commitManagedJobResult } from "./terminal-base.mjs";
import { sanitizeLogText } from "../core/log.mjs";
import { confirmRunnerClaim, exactManagedJobRunnerPid, exactManagedJobRunnerTime } from "./runner-claim.mjs";
import { ResourceCoordinator } from "../process/resource-admission.mjs";
import { acquireProcessResources, bindProcessResources, releaseProcessResources } from "../process/resource-process-admission.mjs";

const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_JOB_CAPTURE_BYTES = 256 * 1024;
const MAX_HOSTED_TRANSIENT_PROCESS_CAPTURE_BYTES = Number(relayContract.maximumHostedTransientProcessCaptureBytes);
const MAX_STATUS_BYTES = 256 * 1024;
const RECOVERY_LOCK_HANDOFF_WAIT_MS = 30_000;

const FATAL_IDENTITY_FIELDS = [
  "job_id", "name", "plan_sha256", "created_at", "approval", "owner_kind", "owner_account_id",
  "owner_account_version", "owner_client_id", "owner_family_id",
];

let jobDir = "", recover = false, recoveryLockToken = "", launchToken = "";
let planFile = "", statusFile = "", cancelFile = "", runtimeDir = "";
let runnerPidFile = "", activeChildFile = "", RUNNER_PROCESS_STARTED_AT = "";
let initial = null, runnerClaimConfirmed = false, jobIdleSleepAssertion = null;
let activeChild = null, activeChildCancellationAware = false, activeChildTermination = null;
let cancelRequested = false;

try {
  const options = parseArgs(process.argv.slice(2));
  const jobDirInput = typeof options.jobDir === "string" ? options.jobDir.trim() : "";
  if (!jobDirInput) throw new Error("--job-dir is required");
  jobDir = resolve(jobDirInput);
  if (!MANAGED_JOB_ID.test(basename(jobDir))) throw new Error("--job-dir must name a managed job directory");
  recover = options.recover === true;
  recoveryLockToken = typeof process.env.MBM_RECOVERY_LOCK_TOKEN === "string" ? process.env.MBM_RECOVERY_LOCK_TOKEN : "";
  launchToken = typeof process.env.MBM_RUNNER_LAUNCH_TOKEN === "string" ? process.env.MBM_RUNNER_LAUNCH_TOKEN : "";
  delete process.env.MBM_RECOVERY_LOCK_TOKEN;
  delete process.env.MBM_RUNNER_LAUNCH_TOKEN;
  planFile = join(jobDir, "plan.json");
  statusFile = join(jobDir, "status.json");
  cancelFile = join(jobDir, "cancel");
  runtimeDir = join(jobDir, "runtime");
  runnerPidFile = join(jobDir, "runner.pid");
  activeChildFile = managedJobActiveChildFile(jobDir);
  RUNNER_PROCESS_STARTED_AT = new Date(currentProcessStartTimeMs()).toISOString();
  const resourceCoordinator = new ResourceCoordinator();
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => requestCancellation());
  }
  initial = readJson(statusFile, MAX_STATUS_BYTES);
  assertLaunchState(initial);
  await confirmRunnerClaim({
    file: runnerPidFile, pid: process.pid, processStartedAt: RUNNER_PROCESS_STARTED_AT, launchToken,
  });
  if (initial.owner_kind === "account") {
    jobIdleSleepAssertion = new MacosIdleSleepAssertion({ logger: managedJobIdleSleepLogger() });
    jobIdleSleepAssertion.acquire();
  }
  let plan, syntaxError;
  try { plan = readJson(planFile, 1024 * 1024); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; syntaxError = error; }
  if (!syntaxError) assertSupportedManagedJobPlan(plan);
  if (recover) {
    await terminateManagedJobActiveChild(activeChildFile);
    await releaseRecoveryClaim();
  } else if (!managedJobActiveChildRecoveryReady(activeChildFile)) {
    throw new Error("managed job cannot start while prior active child ownership remains unsettled");
  }
  runnerClaimConfirmed = true;
  if (syntaxError) throw syntaxError;
  assertManagedJobPlanIntegrity(plan, initial);
  await main(plan, initial, resourceCoordinator);
} catch (error) {
  recordFatalRunnerError(error);
  process.exitCode = 1;
} finally {
  jobIdleSleepAssertion?.release();
}

async function releaseRecoveryClaim() {
  if (!/^[a-f0-9]{32}$/.test(recoveryLockToken)) throw new Error("recovery runner is missing its ownership token");
  const file = join(jobDir, "recovery.lock");
  const deadline = createMonotonicDeadline(RECOVERY_LOCK_HANDOFF_WAIT_MS);
  while (!deadline.expired()) {
    if (removeOwnedJsonFileSync(file, { pid: process.pid, token: recoveryLockToken })) return;
    await new Promise((resolvePromise) => { setTimeout(resolvePromise, 10); });
  }
  throw new Error("recovery runner could not verify ownership of the recovery lock");
}

async function main(plan, initial, resourceCoordinator) {
  const dependency = managedJobRunnerDependencyState(plan, initial, recover);
  const status = {
    ...initial,
    runner_pid: process.pid,
    runner_process_started_at: RUNNER_PROCESS_STARTED_AT,
    started_at: initial.started_at || new Date().toISOString(),
    updated_at: new Date().toISOString(),
    status: dependency.status,
    current_phase: dependency.currentPhase,
    current_step: null,
    dependency_total: dependency.total,
    dependency_pending_count: dependency.pending,
    cleanup_guarantee: "best-effort-finally-and-recovery",
  };
  writeJson(statusFile, status, MAX_STATUS_BYTES);

  const mainResults = [], cleanupResults = [];
  const captureLimitBytes = managedJobCaptureLimit(initial);
  const captureBudget = { remaining: captureLimitBytes };
  let mainError = null, cleanupError = null;
  let activePlan = plan, isolatedWorktreeDir = "", worktreePrepared = false, blocked = false;
  const resourceContext = createManagedJobResourceContext(() => materializeJobInputs(plan, runtimeDir));

  try {
    if (recover) {
      blocked = true;
      resetRecoveredInputs(runtimeDir, plan.isolated_worktree === true);
      if (plan.isolated_worktree === true) {
        isolatedWorktreeDir = join(runtimeDir, "worktree");
        const restored = recoverIsolatedWorktree(plan.workspace, isolatedWorktreeDir, runtimeDir, initial.worktree_identity);
        activePlan = withIsolatedWorktreePlan(plan, restored);
        worktreePrepared = true;
      }
      blocked = false;
      resourceContext.ensure();
    } else {
      await waitForManagedJobDependencyGate({
        jobRoot: dirname(jobDir),
        dependencyIds: dependency.dependencyIds,
        witnesses: Array.isArray(initial.dependency_witnesses) ? initial.dependency_witnesses : [],
        waiting: dependency.waiting,
        throwIfCancelled: () => { if (isCancellationRequested()) throw new JobCancelledError(); },
        updateStatus: (changes) => updateStatus(status, changes),
      });
      if (isCancellationRequested()) throw new JobCancelledError();
      if (plan.isolated_worktree === true) {
        isolatedWorktreeDir = join(runtimeDir, "worktree");
        const setup = setupIsolatedWorktree(plan.workspace, isolatedWorktreeDir, runtimeDir);
        activePlan = withIsolatedWorktreePlan(plan, setup.effectiveWorktreeWorkspace);
        status.worktree_identity = setup.identity;
        worktreePrepared = true;
      }
      resourceContext.ensure();
      for (let index = 0; index < activePlan.steps.length; index += 1) {
        if (isCancellationRequested()) throw new JobCancelledError();
        updateStatus(status, { status: "running", current_phase: "steps", current_step: index });
        const step = activePlan.steps[index];
        const outcome = await runRecordedStep({
          step, index, phase: "steps", results: mainResults,
          run: () => runStep(step, index, "steps", activePlan, resourceContext.value, true, captureBudget, status, resourceCoordinator),
        });
        blocked = outcome.block;
        if (outcome.error) throw outcome.error;
      }
    }
  } catch (error) {
    mainError = error;
  } finally {
    status.main_outcome = recover ? managedJobMainOutcome(initial)
      : mainError instanceof JobCancelledError ? "cancelled" : mainError ? "failed" : "succeeded";
    const phase = { status: "cleaning", current_phase: recover ? "recovery-cleanup" : "finally_steps" };
    try { updateStatus(status, { ...phase, current_step: null }); }
    catch (error) { cleanupError = new StepFailure("status_update_failed", error); }
    blocked ||= plan.isolated_worktree === true && !worktreePrepared;
    if (activePlan.finally_steps.length && !blocked && !resourceContext.attempted) {
      try { resourceContext.ensure(); }
      catch (error) { cleanupError ||= error; }
    }
    if (blocked && activePlan.finally_steps.length) cleanupError ||= new StepFailure("cleanup_blocked", null, { block: true });
    const failure = await runCleanupSteps(activePlan.finally_steps, cleanupResults, (step, index) => {
      updateStatus(status, { ...phase, current_step: index });
      // Missing redaction inputs cannot safely produce captured output. A step
      // requiring a missing input still fails individually before admission.
      const prepared = resourceContext.value.sourcePaths ? step : { ...step, capture_output: "discard" };
      return runStep(prepared, index, "finally_steps", activePlan, resourceContext.value, false, captureBudget, status, resourceCoordinator);
    }, blocked);
    cleanupError ||= failure;
    if (worktreePrepared) cleanupIsolatedWorktreeDir(isolatedWorktreeDir, plan.workspace, runtimeDir);
  }

  // A late marker is intent, not evidence that work was stopped.
  const cancelled = mainError instanceof JobCancelledError;
  const finalStatus = managedJobFinalStatus({ recover, cancelled, mainError, cleanupError });
  const mainErrorReason = classifyErrorReason(mainError);
  const cleanupErrorReason = classifyErrorReason(cleanupError);
  reportTerminalDiagnostics({ mainError, mainErrorReason, cleanupError, cancelled });

  const result = {
    job_id: status.job_id,
    name: plan.name,
    status: finalStatus,
    main_outcome: status.main_outcome,
    steps: mainResults,
    finally_steps: cleanupResults,
    error_class: classifyError(mainError),
    cleanup_error_class: classifyError(cleanupError),
    ...(mainErrorReason ? { error_reason: mainErrorReason } : {}),
    ...(cleanupErrorReason ? { cleanup_error_reason: cleanupErrorReason } : {}),
    ...(dependencyFailureDetails(mainError) ? { dependency_failure: dependencyFailureDetails(mainError) } : {}),
    capture_limit_bytes: captureLimitBytes,
    capture_remaining_bytes: captureBudget.remaining,
    finished_at: new Date().toISOString(),
  };
  reportTerminalPersistenceFailure(commitManagedJobResult(jobDir, status, result, writeJson));
}

function reportTerminalDiagnostics({ mainError, mainErrorReason, cleanupError, cancelled }) {
  if (mainError && !cancelled) {
    try { process.stderr.write(`managed job step failure: reason=${sanitizeLogText(mainErrorReason, 64)}\n`); }
    catch { /* Last-resort diagnostics must not replace the managed job's primary failure. */ }
  }
  if (cleanupError && classifyError(cleanupError) === "resource_error") {
    const stage = classifyErrorReason(cleanupError);
    try { process.stderr.write(`managed job cleanup infrastructure failure: stage=${sanitizeLogText(stage, 64)}\n`); }
    catch { /* Last-resort diagnostics must not replace the managed job's primary failure. */ }
  }
}

function managedJobCaptureLimit(status) {
  return status?.owner_kind === "account" && status?.retention_class === "transient_process"
    ? MAX_HOSTED_TRANSIENT_PROCESS_CAPTURE_BYTES
    : MAX_JOB_CAPTURE_BYTES;
}

function assertLaunchState(status) {
  if (!status || typeof status !== "object" || Array.isArray(status)) throw new Error("job status is unavailable or invalid");
  const expected = recover ? "interrupted" : "queued";
  if (status.status !== expected) throw new Error(`runner cannot start job in status: ${status.status}`);
  if (status.approval !== "mcp") throw new Error("runner cannot start a managed job without direct execution authority");
}

function recordFatalRunnerError(error) {
  try {
    process.stderr.write(`managed job runner fatal: error_class=${classifyError(error)}\n`);
  } catch { /* Last-resort diagnostics must not prevent terminal-state recovery. */ }
  if (!runnerClaimConfirmed) {
    reportFatalRecordSkipped("runner_claim_unconfirmed");
    return;
  }
  let status;
  try { status = readJson(statusFile, MAX_STATUS_BYTES); }
  catch (stateError) {
    reportFatalRecordSkipped(classifyError(stateError));
    return;
  }
  if (!fatalRunnerStatusIsCurrent(status, initial)) {
    reportFatalRecordSkipped("state_integrity");
    return;
  }
  const result = {
    job_id: status.job_id, name: status.name ?? "managed job",
    status: recover ? "recovery_failed" : "runner_failed", steps: [], finally_steps: [],
    error_class: classifyError(error), cleanup_error_class: recover ? classifyError(error) : null,
    finished_at: new Date().toISOString(),
  };
  cleanupIsolatedWorktreeDir(join(runtimeDir, "worktree"), "", runtimeDir);
  reportTerminalPersistenceFailure(commitManagedJobResult(jobDir, {
    ...status, runner_pid: process.pid, runner_process_started_at: RUNNER_PROCESS_STARTED_AT,
    cleanup_guarantee: "best-effort-finally-and-recovery",
  }, result, writeJson));
}

function fatalRunnerStatusIsCurrent(status, accepted) {
  if (!status || typeof status !== "object" || Array.isArray(status)
      || !accepted || typeof accepted !== "object" || Array.isArray(accepted)) return false;
  if (isTerminalManagedJobStatus(status.status) || !ACTIVE_JOB_STATES.has(status.status)) return false;
  if (status.job_id !== basename(jobDir) || FATAL_IDENTITY_FIELDS.some((field) => status[field] !== accepted[field])) return false;
  const runnerPid = status.runner_pid == null ? null : exactManagedJobRunnerPid(status.runner_pid);
  const acceptedPid = accepted.runner_pid == null ? null : exactManagedJobRunnerPid(accepted.runner_pid);
  if ((status.runner_pid != null && runnerPid === null) || (accepted.runner_pid != null && acceptedPid === null)) return false;
  if (runnerPid !== null && runnerPid !== process.pid && runnerPid !== acceptedPid) return false;
  const runnerStartedAt = status.runner_process_started_at == null
    ? null : exactManagedJobRunnerTime(status.runner_process_started_at);
  const acceptedStartedAt = accepted.runner_process_started_at == null
    ? null : exactManagedJobRunnerTime(accepted.runner_process_started_at);
  if ((status.runner_process_started_at != null && runnerStartedAt === null)
      || (accepted.runner_process_started_at != null && acceptedStartedAt === null)) return false;
  return runnerStartedAt === null || runnerStartedAt === RUNNER_PROCESS_STARTED_AT || runnerStartedAt === acceptedStartedAt;
}

function reportFatalRecordSkipped(reason) {
  try { process.stderr.write(`managed job fatal terminal record skipped: reason=${sanitizeLogText(reason, 64)}\n`); }
  catch { /* A closed diagnostic stream is irrelevant to the already-decided state transition. */ }
}

function reportTerminalPersistenceFailure(terminal) {
  if (terminal.statusPersisted && terminal.artifactsScrubbed && !terminal.statusErrorClass) return;
  const fields = [
    `status_persisted=${terminal.statusPersisted}`,
    `result_persisted=${terminal.resultPersisted}`,
    `artifacts_scrubbed=${terminal.artifactsScrubbed}`,
    `status_error=${terminal.statusErrorClass || "none"}`,
    `result_error=${terminal.resultErrorClass || "none"}`,
    `cleanup_error=${terminal.cleanupErrorClass || "none"}`,
  ];
  try { process.stderr.write(`managed job terminal persistence incomplete: ${fields.join(" ")}\n`); }
  catch { /* Persistence outcome is authoritative even if its fallback diagnostic cannot be written. */ }
}

function managedJobIdleSleepLogger() {
  return { event(_level, _name, fields) {
    try { process.stderr.write(`managed job idle-sleep assertion unavailable: error_class=${sanitizeLogText(fields?.error_class || "unknown", 64)}\n`); }
    catch { /* Auxiliary power diagnostics must not replace managed-job settlement. */ }
  } };
}

async function runStep(step, index, phase, plan, resourceContext, cancellationAware, captureBudget, status, resourceCoordinator) {
  const { argv, envOverrides, envResourceValues, input } = prepareStepInputs(step, plan, resourceContext, runtimeDir);
  const env = {
    ...executionEnv(plan.workspace, { fullEnv: plan.full_env === true, runtimeDir }),
    ...envOverrides,
    ...envResourceValues,
  };
  const started = performance.now();
  const raw = await spawnStep(argv, {
    cwd: step.cwd,
    env,
    input,
    timeoutMs: Number(step.timeout_seconds) * 1000,
    cancellationAware,
    captureOutput: step.capture_output !== "discard",
    captureBudget,
    resourceCoordinator,
    resourcePriority: plan?.execution_priority === "interactive" ? "interactive" : "background",
    workspace: plan.workspace,
    onAdmissionStart: () => updateStatus(status, {
      status: phase === "steps" ? "running" : "cleaning",
      current_phase: "resource_admission",
      current_step: index,
    }),
    onAdmissionComplete: () => updateStatus(status, {
      status: phase === "steps" ? "running" : "cleaning",
      current_phase: phase === "finally_steps" && recover ? "recovery-cleanup" : phase,
      current_step: index,
    }),
  });
  return {
    index,
    phase,
    name: step.name,
    command: basename(argv[0]),
    dispatch_state: raw.dispatchState, faults: raw.faults,
    code: raw.code,
    signal: raw.signal,
    timed_out: raw.timedOut,
    duration_ms: performance.now() - started,
    resource_admission_ms: raw.resourceAdmissionMs,
    stdout: step.capture_output === "discard" ? "" : redactManagedJobOutput(raw.stdout, resourceContext, runtimeDir, process.platform, raw.stdoutTruncated),
    stderr: step.capture_output === "discard" ? "" : redactManagedJobOutput(raw.stderr, resourceContext, runtimeDir, process.platform, raw.stderrTruncated),
    output_discarded: step.capture_output === "discard",
    stdout_truncated_bytes: step.capture_output === "discard" ? 0 : raw.stdoutTruncated,
    stderr_truncated_bytes: step.capture_output === "discard" ? 0 : raw.stderrTruncated,
    stdout_omitted_bytes: step.capture_output === "discard" ? raw.stdoutTruncated : 0,
    stderr_omitted_bytes: step.capture_output === "discard" ? raw.stderrTruncated : 0,
  };
}

async function spawnStep(argv, {
  cwd, env, input, timeoutMs, cancellationAware, captureOutput, captureBudget,
  resourceCoordinator,
  resourcePriority = "background",
  onAdmissionStart = null, onAdmissionComplete = null,
}) {
  if (cancellationAware && isCancellationRequested()) throw new JobCancelledError();
  const admissionStarted = performance.now();
  onAdmissionStart?.();
  let admitted;
  let resourceAdmissionMs = 0;
  try {
    admitted = await acquireProcessResources(resourceCoordinator, argv[0], argv.slice(1), env, {
      cwd, priority: resourcePriority, waitMs: relayContract.maximumManagedJobResourceAdmissionWaitMs,
      cancelCheck: () => { if (cancellationAware && isCancellationRequested()) throw new JobCancelledError(); },
    });
    onAdmissionComplete?.();
    resourceAdmissionMs = performance.now() - admissionStarted;
  } catch (error) {
    if (admitted?.lease) {
      try { await releaseProcessResources(admitted.lease); }
      catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "managed job admission status update and resource lease cleanup both failed");
      }
    }
    throw error;
  }
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      const launch = { command: admitted.command, args: admitted.args };
      // This synchronous marker read is the launch decision point. A cancellation visible here
      // prevents spawn; cancellation that becomes visible afterward is post-dispatch termination.
      if (cancellationAware && isCancellationRequested()) throw new JobCancelledError();
      child = spawn(launch.command, launch.args, {
        cwd, env: admitted.environment, detached: process.platform !== "win32", windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      void releaseProcessResources(admitted.lease).then(() => rejectPromise(error), (releaseError) =>
        rejectPromise(new AggregateError([error, releaseError], "managed job launch and lease cleanup failed")));
      return;
    }
    activeChild = child;
    activeChildCancellationAware = cancellationAware;
    let terminationSettlement = null;
    const terminateAndSettle = () => {
      if (terminationSettlement) return terminationSettlement;
      terminationSettlement = new Promise((resolveTermination) => {
        try {
          terminateProcessTreeWithEscalation(child, {
            onTerminationSettled: resolveTermination,
          });
        } catch {
          resolveTermination();
        }
      });
      return terminationSettlement;
    };
    let resourceBindError = null; let childError = null; let activeChildClaim = null;
    try {
      if (child.pid) activeChildClaim = publishManagedJobActiveChild(activeChildFile, child);
    } catch (error) {
      childError = new StepFailure("child_identity_unverified", error, { block: true });
      void terminateAndSettle();
    }
    const resourceBinding = !child.pid ? Promise.resolve() : bindProcessResources(admitted.lease, child).catch((error) => {
      resourceBindError = new StepFailure("lease_binding_failed", error, { resource: true });
      void terminateAndSettle();
    });
    let cancelledWhileRunning = false;
    activeChildTermination = () => {
      if (terminationSettlement || child.exitCode !== null || child.signalCode !== null) return;
      cancelledWhileRunning = true;
      void terminateAndSettle();
    };
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let stdoutTruncated = 0;
    let stderrTruncated = 0;
    let timedOut = false;
    let closed = false;
    const timer = setTimeout(() => {
      if (childExitedBeforeTimeout({ exitCode: child.exitCode, signalCode: child.signalCode, processState: processState(child.pid) })) {
        settlement.onExit(child.exitCode, child.signalCode);
        return;
      }
      timedOut = true;
      void terminateAndSettle();
    }, timeoutMs);
    timer.unref?.();
    const cancellationPoll = setInterval(() => {
      if (!cancellationAware || !isCancellationRequested()) return;
      requestCancellation();
    }, 250);
    cancellationPoll.unref?.();

    child.stdout.on("data", (chunk) => {
      if (!captureOutput) { stdoutTruncated += chunk.length; return; }
      const next = appendLimited(stdout, chunk, MAX_OUTPUT_BYTES, captureBudget);
      stdout = next.buffer;
      stdoutTruncated += next.truncated;
    });
    child.stderr.on("data", (chunk) => {
      if (!captureOutput) { stderrTruncated += chunk.length; return; }
      const next = appendLimited(stderr, chunk, MAX_OUTPUT_BYTES, captureBudget);
      stderr = next.buffer;
      stderrTruncated += next.truncated;
    });
    const settlement = attachChildProcessSettlement(child, {
      onSettle(code, signal) {
        finish((cleanupFaults) => {
          const dispatchState = !child.pid ? "not_started" : Number.isInteger(code) || signal ? "settled" : "dispatched_unknown";
          const faults = [resourceBindError, childError, cancelledWhileRunning ? new JobCancelledError() : null, ...cleanupFaults].filter(Boolean);
          if (dispatchState === "dispatched_unknown") faults.push(new StepFailure("child_outcome_unknown", null, { block: true }));
          if (dispatchState === "not_started" && !faults.length) faults.push(new StepFailure("launch_failed", null));
          resolvePromise({
            dispatchState, faults, code: Number.isInteger(code) ? code : null,
            signal: signal ? String(signal) : null,
            timedOut, resourceAdmissionMs, stdout, stderr, stdoutTruncated, stderrTruncated,
          });
        });
      },
    });
    child.on("error", (error) => { childError ||= error; });
    child.stdin.on("error", (error) => {
      childError ||= new StepFailure("stdin_delivery_failed", error, { code: "execution_failed" });
      void terminateAndSettle();
    });
    if (input && input.length) child.stdin.end(input);
    else child.stdin.end();

    function finish(callback) {
      if (closed) return;
      closed = true;
      settlement.cancel();
      clearTimeout(timer);
      clearInterval(cancellationPoll);
      activeChild = null;
      activeChildCancellationAware = false;
      activeChildTermination = null;
      const cleanupFaults = [];
      void resourceBinding
        .then(() => terminationSettlement || undefined)
        .then(() => releaseProcessResources(admitted.lease))
        .catch((error) => { cleanupFaults.push(new StepFailure("lease_release_failed", error, { resource: true })); })
        .then(() => { if (activeChildClaim) clearManagedJobActiveChild(activeChildFile, activeChildClaim); })
        .catch((error) => { cleanupFaults.push(new StepFailure("child_identity_unverified", error, { block: true })); })
        .then(() => callback(cleanupFaults));
    }
  });
}

function updateStatus(status, changes) {
  Object.assign(status, changes, { runner_pid: process.pid, runner_process_started_at: RUNNER_PROCESS_STARTED_AT, updated_at: new Date().toISOString() });
  writeJson(statusFile, status, MAX_STATUS_BYTES);
}

function requestCancellation() {
  cancelRequested = true;
  if (!activeChild || !activeChildCancellationAware) return;
  void activeChildTermination?.();
}

function isCancellationRequested() {
  return cancelRequested || managedJobCancellationRequested(cancelFile);
}

function appendLimited(current, chunk, limit, budget) {
  const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ""));
  const streamRemaining = Math.max(0, limit - current.length);
  const jobRemaining = Math.max(0, Number(budget?.remaining || 0));
  const acceptedLength = Math.min(input.length, streamRemaining, jobRemaining);
  const accepted = input.subarray(0, acceptedLength);
  if (budget) budget.remaining = Math.max(0, jobRemaining - acceptedLength);
  return {
    buffer: accepted.length ? (current.length ? Buffer.concat([current, accepted]) : Buffer.from(accepted)) : current,
    truncated: input.length - accepted.length,
  };
}

function writeJson(file, value, maxBytes) {
  const text = `${JSON.stringify(value, null, 2)}
`;
  if (Buffer.byteLength(text) > maxBytes) throw new Error(`job JSON exceeds ${maxBytes} bytes`);
  replaceFileAtomicallySync(file, text, { mode: 0o600 });
}

function readJson(file, maxBytes) {
  const bytes = readBoundedRegularFileSync(file, maxBytes, "managed job runner state", {
    verifyPathIdentity: true,
    rejectMultipleLinks: true,
  });
  return JSON.parse(readBoundedFileText(bytes));
}

function readBoundedFileText(bytes) {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function parseArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--recover") out.recover = true;
    else if (value === "--job-dir") out.jobDir = argv[++index];
    else throw new Error(`unknown runner option: ${value}`);
  }
  return out;
}
