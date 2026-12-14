// @ts-check
import { cleanupIsolatedWorktreeDir, MANAGED_JOB_ID, retiredManagedJobDirectories, safeReadDir, atomicWriteJson, resourceErrorClass } from "./directory.mjs";
import { rmSync } from "node:fs";
import { checkRetainedPlanVersion } from "./plan-compatibility.mjs";
import { join } from "node:path";
import { scrubManagedJobArtifacts } from "./terminal-base.mjs";
import { assertTerminalJobEvidence } from "./terminal-evidence.mjs";
import { managedJobActiveChildFile, managedJobActiveChildRecoveryReady } from "./execution.mjs";

export { assertTerminalJobEvidence, readStableTerminalStatus, sameTerminalJobStatus, terminalEvidenceSignature, terminalEvidenceFileIdentity } from "./terminal-evidence.mjs";

export const MAX_JOBS = 512;

export const MAX_LISTED_JOBS = 50;

/** @param {string} jobRoot */
export function managedJobCapacitySnapshot(jobRoot) {
  const retired = retiredManagedJobDirectories(jobRoot);
  const reservedJobs = safeReadDir(jobRoot).filter((entry) => MANAGED_JOB_ID.test(entry.name));
  return {
    retained_state: reservedJobs.length + retired.length,
    job_state_unreadable: reservedJobs.filter((entry) => !entry.isDirectory()).length,
    retired_state: retired.length,
    retired_unreadable: retired.filter((entry) => !entry.reclaimable).length,
  };
}

/** @typedef {import("./terminal-evidence.mjs").TerminalJobStatusRecord} TerminalJobStatusRecord */
/** @param {string} dir @param {TerminalJobStatusRecord} status @param {{removeArtifact?: (file: string) => void}} [options] */
export function scrubTerminalJobArtifacts(dir, status, options = {}) {
  assertTerminalJobEvidence(dir, status);
  checkRetainedPlanVersion(dir, { terminal: true });
  const activeChildReady = managedJobActiveChildRecoveryReady(managedJobActiveChildFile(dir));
  /** @type {(file: string) => void} */
  const removeArtifact = options.removeArtifact || ((file) => rmSync(file, { recursive: true, force: true }));
  if (activeChildReady) cleanupIsolatedWorktreeDir(join(dir, "runtime", "worktree"), "", join(dir, "runtime"));
  const cleanup = activeChildReady ? scrubManagedJobArtifacts([
    join(dir, "runtime"), join(dir, "plan.json"), join(dir, "runner.pid"), join(dir, "cancel"),
  ], removeArtifact, terminalCleanupErrorClass) : { scrubbed: false, errorClass: "active_child_unsettled", failureCount: 1 };
  const pending = !cleanup.scrubbed;
  if (status.artifact_cleanup_pending !== pending
      || (status.artifact_cleanup_error_class || null) !== cleanup.errorClass) {
    status.artifact_cleanup_pending = pending;
    status.artifact_cleanup_error_class = cleanup.errorClass;
    status.updated_at = new Date().toISOString();
    atomicWriteJson(join(dir, "status.json"), status, 256 * 1024);
  }
  return cleanup;
}

/** @param {unknown} error @returns {"not_found" | "permission_denied" | "persistence_failed" | "storage_limit"} */
function terminalCleanupErrorClass(error) {
  const category = resourceErrorClass(error);
  if (category === "not_found" || category === "permission_denied") return category;
  if (category === "size_limit") return "storage_limit";
  return "persistence_failed";
}
