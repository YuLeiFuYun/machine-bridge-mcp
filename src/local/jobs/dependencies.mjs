// @ts-check
import { join } from "node:path";
import { isSuccessfulJobStatus } from "../../shared/mcp-task-contract.mjs";
import { BridgeError } from "../core/errors.mjs";
import { assertTerminalJobEvidence } from "./terminal-evidence.mjs";
import { createMonotonicDeadline, isoInstantNanoseconds } from "../core/timing.mjs";
import { resolveManagedJobDirectory, readJson, readRequiredJson, resourceErrorClass } from "./directory.mjs";
import { ACTIVE_JOB_STATES, isTerminalManagedJobResult, isTerminalManagedJobStatus, terminalStatusFromResult } from "./terminal-base.mjs";

export const MAX_MANAGED_JOB_DEPENDENCIES = 16;

/** @param {unknown} value @param {number} [fallback] @param {number} [maximum] @returns {number} */
export function managedJobDependencyCount(value, fallback = 0, maximum = MAX_MANAGED_JOB_DEPENDENCIES) {
  const number = Number(value);
  if (!Number.isInteger(number)) return clampCount(fallback, maximum);
  return clampCount(number, maximum);
}

/** @param {unknown} value @returns {string} */
export function managedJobDependencyLabel(value) {
  return String(value || "unknown").toLowerCase().replace(/[^a-z0-9._-]/g, "_").slice(0, 80) || "unknown";
}

/** @param {unknown} value @param {unknown} maximum @returns {number} */
function clampCount(value, maximum) {
  const upper = Math.max(0, Math.min(MAX_MANAGED_JOB_DEPENDENCIES, Math.floor(Number(maximum) || 0)));
  return Math.max(0, Math.min(upper, Math.floor(Number(value) || 0)));
}
const DEPENDENCY_POLL_INTERVAL_MS = 1000;

const MAX_DEPENDENCY_WAIT_MS = 14 * 24 * 60 * 60 * 1000;

export const DEPENDENCY_STATE_READ_RECOVERY_GRACE_MS = 45_000;

const RETRYABLE_DEPENDENCY_READ_ERROR_CLASSES = new Set(["identity_changed", "permission_denied", "resource_unavailable"]);

/** @typedef {{job_id: string, plan_sha256: string, created_at: string}} DependencyWitness */
/** @typedef {{job_id?: string, plan_sha256?: string, created_at?: string, status?: string, error_class?: string | null, result_persisted?: boolean, [key: string]: unknown}} DependencyStatus */
/** @typedef {{total: number, pending: number, completed: number}} DependencyProgress */
/** @typedef {{jobRoot: string, dependencyIds?: string[], witnesses?: DependencyWitness[], throwIfCancelled?: () => void, onProgress?: (progress: DependencyProgress) => void, readStatus?: (jobId: string) => DependencyStatus | Promise<DependencyStatus>, sleep?: (ms: number) => Promise<unknown>, now?: () => number}} WaitDependenciesOptions */

export class ManagedJobDependencyError extends Error {
  /** @param {string} errorClass @param {string} message @param {Record<string, unknown>} [details] */
  constructor(errorClass, message, details = {}) {
    super(message);
    this.name = "ManagedJobDependencyError";
    this.errorClass = errorClass;
    this.details = details;
  }
}

/** @param {{depends_on?: string[]} | null | undefined} plan @param {{dependency_pending_count?: unknown} | null | undefined} initial @param {boolean} recover */
export function managedJobRunnerDependencyState(plan, initial, recover) {
  const dependencyIds = Array.isArray(plan?.depends_on) ? plan.depends_on : [];
  const waiting = recover !== true && dependencyIds.length > 0;
  const initialPending = managedJobDependencyCount(initial?.dependency_pending_count, dependencyIds.length, dependencyIds.length);
  return {
    dependencyIds,
    waiting,
    status: recover ? "cleaning" : waiting ? "queued" : "running",
    currentPhase: recover ? "recovery-cleanup" : waiting ? "dependency_wait" : "steps",
    total: dependencyIds.length,
    pending: waiting ? initialPending : 0,
  };
}

/** @param {WaitDependenciesOptions} options */
export async function waitForManagedJobDependencies({
  jobRoot,
  dependencyIds = [],
  witnesses = [],
  throwIfCancelled = () => {},
  onProgress = () => {},
  readStatus = (jobId) => readManagedJobDependencyStatus(jobRoot, jobId),
  sleep = defaultSleep,
  now = undefined,
}) {
  if (!dependencyIds.length) return { total: 0, pending: 0, completed: 0 };
  /** @type {Map<string, DependencyWitness>} */
  const witnessById = new Map();
  for (const witness of witnesses) {
    const jobId = witness?.job_id;
    if (typeof jobId !== "string" || !jobId || witnessById.has(jobId) || !hasDependencyIdentity(witness)) {
      throw new ManagedJobDependencyError("dependency_state_invalid", "managed job dependency witness set is invalid");
    }
    witnessById.set(jobId, witness);
  }
  if (witnessById.size !== dependencyIds.length || dependencyIds.some((jobId) => !witnessById.has(jobId))) {
    throw new ManagedJobDependencyError("dependency_state_invalid", "managed job dependency witness set does not match the plan");
  }

  const deadline = createMonotonicDeadline(MAX_DEPENDENCY_WAIT_MS, now);
  const unavailableSinceById = new Map();
  let previousPending = -1;
  while (!deadline.expired()) {
    throwIfCancelled();
    let pending = 0;
    for (const jobId of dependencyIds) {
      const witness = witnessById.get(jobId);
      let status;
      try {
        status = await readStatus(jobId);
      } catch (error) {
        const errorClass = resourceErrorClass(error);
        const elapsedMs = deadline.elapsedMs();
        const unavailableSinceMs = unavailableSinceById.get(jobId) ?? elapsedMs;
        if (RETRYABLE_DEPENDENCY_READ_ERROR_CLASSES.has(errorClass)
          && elapsedMs - unavailableSinceMs < DEPENDENCY_STATE_READ_RECOVERY_GRACE_MS) {
          unavailableSinceById.set(jobId, unavailableSinceMs);
          pending += 1;
          continue;
        }
        throw new ManagedJobDependencyError("dependency_unavailable", "managed job dependency state is no longer available", {
          dependency_job_id: jobId,
          cause_class: managedJobDependencyLabel(errorClass),
        });
      }
      unavailableSinceById.delete(jobId);
      assertDependencyWitness(status, witness, jobId);
      if (managedJobDependencySucceeded(status)) continue;
      if (isTerminalManagedJobStatus(status?.status)) {
        throw new ManagedJobDependencyError("dependency_failed", "managed job dependency finished unsuccessfully", {
          dependency_job_id: jobId,
          dependency_status: status.status,
          dependency_error_class: status.error_class == null ? null : managedJobDependencyLabel(status.error_class),
        });
      }
      if (status?.status === "staged" || typeof status?.status !== "string" || !ACTIVE_JOB_STATES.has(status.status)) {
        throw new ManagedJobDependencyError("dependency_state_invalid", "managed job dependency entered a non-executable state", {
          dependency_job_id: jobId,
          dependency_status: status?.status == null ? null : managedJobDependencyLabel(status.status),
        });
      }
      pending += 1;
    }
    const progress = { total: dependencyIds.length, pending, completed: dependencyIds.length - pending };
    if (pending !== previousPending) {
      onProgress(progress);
      previousPending = pending;
    }
    if (pending === 0) return progress;
    await sleep(Math.min(DEPENDENCY_POLL_INTERVAL_MS, Math.max(1, deadline.remainingMs())));
  }
  throw new ManagedJobDependencyError("dependency_timeout", "managed job dependency wait exceeded the bounded recovery window", {
    dependency_count: dependencyIds.length,
  });
}

/** @param {{jobRoot: string, dependencyIds: string[], witnesses: DependencyWitness[], waiting?: boolean, throwIfCancelled: () => void, updateStatus: (status: Record<string, unknown>) => void}} options */
export async function waitForManagedJobDependencyGate({
  jobRoot, dependencyIds, witnesses, waiting = true, throwIfCancelled, updateStatus,
}) {
  if (!waiting) return;
  await waitForManagedJobDependencies({
    jobRoot,
    dependencyIds,
    witnesses,
    throwIfCancelled,
    onProgress: ({ pending }) => updateStatus({
      status: "queued",
      current_phase: "dependency_wait",
      current_step: null,
      dependency_pending_count: pending,
    }),
  });
  updateStatus({
    status: "running",
    current_phase: "steps",
    current_step: null,
    dependency_pending_count: 0,
  });
}

/** @param {unknown} error */
export function dependencyFailureDetails(error) {
  if (!(error instanceof ManagedJobDependencyError)) return null;
  return {
    error_class: error.errorClass,
    ...error.details,
  };
}

/** @param {string} jobRoot @param {string} jobId @returns {DependencyStatus} */
export function readManagedJobDependencyStatus(jobRoot, jobId) {
  const dir = resolveManagedJobDirectory(jobRoot, jobId);
  const status = readRequiredJson(join(dir, "status.json"), 256 * 1024, "dependency job status");
  if (status.job_id !== jobId) return status;
  return projectManagedJobDependencyStatus(dir, status);
}

/** @param {string} dir @param {DependencyStatus} status @returns {DependencyStatus} */
export function projectManagedJobDependencyStatus(dir, status) {
  if (!hasDependencyIdentity(status)) {
    throw new BridgeError("integrity_error", "managed job dependency identity is incomplete");
  }
  if (managedJobDependencySucceeded(status)) {
    assertTerminalJobEvidence(dir, status);
    return status;
  }
  // Only active records have a result-first publication window. A stray result
  // must not turn a draft or an invalid state into an executable dependency.
  if (typeof status.status !== "string" || !ACTIVE_JOB_STATES.has(status.status)) return status;
  const result = readJson(join(dir, "result.json"), 4 * 1024 * 1024, "dependency job result");
  if (result === null) return status;
  if (!isTerminalManagedJobResult(result, status.job_id, status)) {
    throw new BridgeError("integrity_error", "managed job dependency terminal result is invalid");
  }
  return terminalStatusFromResult(status, result, { resultPersisted: true, updatedAt: result.finished_at });
}

/** @param {DependencyStatus | DependencyWitness} value */
function hasDependencyIdentity(value) {
  return typeof value.plan_sha256 === "string" && /^[a-f0-9]{64}$/.test(value.plan_sha256)
    && isoInstantNanoseconds(value.created_at) !== null;
}

/** @param {DependencyStatus | null | undefined} status @param {DependencyWitness | undefined} witness @param {string} jobId */
function assertDependencyWitness(status, witness, jobId) {
  if (!status || status.job_id !== jobId
    || status.plan_sha256 !== witness?.plan_sha256
    || status.created_at !== witness?.created_at) {
    throw new ManagedJobDependencyError("dependency_changed", "managed job dependency identity changed after acceptance", {
      dependency_job_id: jobId,
    });
  }
}

/** @param {DependencyStatus | null | undefined} status */
export function managedJobDependencySucceeded(status) {
  return isSuccessfulJobStatus(status);
}

/** @param {number} ms */
function defaultSleep(ms) {
  return new Promise((resolvePromise) => { setTimeout(resolvePromise, ms); });
}
