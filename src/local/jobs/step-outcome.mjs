import { BridgeError, errorCode } from "../core/errors.mjs";
import { ManagedJobDependencyError } from "./dependencies.mjs";

export class JobCancelledError extends BridgeError {
  constructor() {
    super("cancelled", "job cancellation requested", { retryable: false });
  }
}

// Only these producer-owned fields reach results. The cause stays private.
export class StepFailure extends BridgeError {
  constructor(reason, cause, { code = errorCode(cause), block = false, resource = false } = {}) {
    super(code, "managed job step failed", { cause, expose: false, retryable: false });
    this.reason = reason;
    this.blocksFollowing = block;
    this.resource = resource;
  }
}

export function classifyError(error) {
  if (!error) return null;
  if (error instanceof ManagedJobDependencyError) return error.errorClass;
  if (error instanceof StepFailure && error.resource) return "resource_error";
  if (error instanceof AggregateError) return classifyError(error.errors[0]) || "execution_failed";
  if (error instanceof BridgeError && error.details?.reason === "resource_admission") return "resource_error";
  return errorCode(error);
}

export function classifyErrorReason(error) {
  if (!error) return null;
  if (error instanceof ManagedJobDependencyError) return "dependency_failed";
  if (error instanceof StepFailure) return error.reason;
  if (error instanceof AggregateError) return classifyErrorReason(error.errors[0]);
  if (error instanceof BridgeError && error.details?.reason === "resource_admission") return "resource_admission";
  return classifyError(error);
}

function terminalStepFailure(result) {
  if (result.timed_out) return new StepFailure("step_timed_out", null, { code: "timeout" });
  if (result.code !== 0) return new StepFailure("step_nonzero_exit", null);
  return null;
}

function failureFields(error) {
  return { error_class: classifyError(error), error_reason: classifyErrorReason(error) };
}

// An outcome records the execution evidence independently from whether the
// plan permits a command failure. Never project raw Error objects or causes.
export async function runRecordedStep({ step, index, phase, results, run }) {
  let result;
  try { result = await run(); }
  catch (error) {
    results.push({ index, phase, name: step.name, code: null, dispatch_state: "not_started", ...failureFields(error) });
    return { error, block: unsafeToContinue(error) };
  }
  const { faults = [], ...evidence } = result;
  const exitFailure = evidence.dispatch_state === "settled" ? terminalStepFailure(evidence) : null;
  const primary = faults[0] || exitFailure;
  const errors = [...faults];
  if (exitFailure && primary !== exitFailure && !(primary instanceof JobCancelledError)) errors.push(exitFailure);
  results.push({
    ...evidence, ...(primary ? failureFields(primary) : {}),
    ...(errors.length > 1 ? { additional_errors: errors.slice(1).map(failureFields) } : {}),
    ...(exitFailure && !faults.length && step.allow_failure ? { failure_allowed: true } : {}),
  });
  return { error: faults[0] || (step.allow_failure ? null : exitFailure), block: faults.some(unsafeToContinue) };
}

function unsafeToContinue(error) {
  if (error instanceof AggregateError) return error.errors.some(unsafeToContinue);
  return error?.blocksFollowing === true || error?.code === "MBM_IDENTITY_CHANGED"
    || ["integrity_error", "path_boundary", "authorization_denied", "policy_denied"].includes(errorCode(error));
}

export async function runCleanupSteps(steps, results, run, blocked = false) {
  let firstError = null;
  for (const [index, step] of steps.entries()) {
    if (blocked) {
      results.push({ phase: "finally_steps", index, name: step.name, code: null, dispatch_state: "not_started",
        error_class: "integrity_error", error_reason: "cleanup_blocked" });
      continue;
    }
    const outcome = await runRecordedStep({ step, index, phase: "finally_steps", results, run: () => run(step, index) });
    firstError ||= outcome.error;
    blocked = outcome.block;
  }
  return firstError;
}
