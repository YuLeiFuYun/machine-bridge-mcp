import { MANAGED_JOB_MAIN_OUTCOMES, isSuccessfulJobStatus, taskStatusForJob } from "../../shared/mcp-task-contract.mjs";
import { asObject, textToolResult } from "./jsonrpc.ts";
import type { McpTaskRecord } from "./task-store.ts";

type RecordValue = Record<string, unknown>;

// read_job returns the public job snapshot, not the original tool's terminal
// envelope. Keep only public execution fields. In particular do not serialize
// a control/read capability, a request, or an MCP projection override.
const JOB_FIELDS = [
  "job_id", "name", "status", "main_outcome", "created_at", "started_at", "finished_at", "approval",
  "plan_sha256", "dependency_total", "dependency_pending_count", "continuation_mode", "result_persisted",
  "error_class", "cleanup_error_class", "terminal_record_error_class", "artifact_cleanup_pending",
  "artifact_cleanup_error_class", "cleanup_guarantee", "recovery_attempts", "recovery_history_complete",
];
const RESULT_FIELDS = [
  "job_id", "name", "status", "main_outcome", "error_class", "error_reason", "cleanup_error_class",
  "cleanup_error_reason", "capture_limit_bytes", "capture_remaining_bytes", "finished_at",
];
const DEPENDENCY_FIELDS = [
  "error_class", "cause_class", "dependency_count", "dependency_job_id", "dependency_status", "dependency_error_class",
];
const STEP_FIELDS = [
  "index", "phase", "name", "command", "code", "signal", "timed_out", "duration_ms", "resource_admission_ms",
  "stdout", "stderr", "output_discarded", "stdout_truncated_bytes", "stderr_truncated_bytes",
  "stdout_omitted_bytes", "stderr_omitted_bytes", "dispatch_state", "error_class", "error_reason",
];

function selectScalars(value: RecordValue, fields: readonly string[]) {
  const selected: RecordValue = {};
  for (const key of fields) {
    const field = value[key];
    if (Object.hasOwn(value, key) && (field === null || ["string", "number", "boolean"].includes(typeof field))) selected[key] = field;
  }
  return selected;
}

function projectStep(value: unknown) {
  if (asObject(value) !== value) throw new Error("Invalid managed task step");
  const step = asObject(value);
  const output = selectScalars(step, STEP_FIELDS);
  if (step.failure_allowed === true) output.failure_allowed = true;
  if (Array.isArray(step.additional_errors)) {
    output.additional_errors = step.additional_errors.map((fault) => selectScalars(asObject(fault), ["error_class", "error_reason"]));
  }
  return output;
}

function executionResult(job: RecordValue) {
  if (job.result_persisted === false && job.result == null) return {};
  const result = asObject(job.result);
  if (job.result_persisted === false || result.job_id !== job.job_id || result.status !== job.status
    || (result.main_outcome !== undefined && result.main_outcome !== job.main_outcome)
    || typeof result.finished_at !== "string" || !Number.isFinite(Date.parse(result.finished_at))
    || !Array.isArray(result.steps) || !Array.isArray(result.finally_steps)) {
    throw new Error("Inconsistent managed task result");
  }
  return { result: {
    ...selectScalars(result, RESULT_FIELDS),
    ...(result.dependency_failure == null ? {} : {
      dependency_failure: selectScalars(asObject(result.dependency_failure), DEPENDENCY_FIELDS),
    }),
    steps: result.steps.map(projectStep),
    finally_steps: result.finally_steps.map(projectStep),
  } };
}

export function projectTaskSnapshot(task: McpTaskRecord, value: unknown, serverInfo: RecordValue) {
  const job = asObject(value);
  const status = taskStatusForJob(job);
  if (!status || job.job_id !== task.taskId
    || (job.result_persisted != null && typeof job.result_persisted !== "boolean")
    || (job.main_outcome !== undefined && (typeof job.main_outcome !== "string" || !MANAGED_JOB_MAIN_OUTCOMES.has(job.main_outcome)))) {
    throw new Error("Invalid managed task state");
  }
  if (status === "working") return { status, job };
  const execution = executionResult(job);
  if (status === "cancelled") return { status, job };
  const output = {
    ...selectScalars(job, JOB_FIELDS), ...execution,
    ...(Array.isArray(job.recovery_history)
      ? { recovery_history: job.recovery_history.map((entry) => selectScalars(asObject(entry), ["attempt", "at", "reason"])) }
      : {}),
  };
  if (task.source_tool) {
    if (typeof job.name !== "string" || typeof job.approval !== "string" || typeof job.plan_sha256 !== "string"
      || !Number.isSafeInteger(job.dependency_total) || !Number.isSafeInteger(job.dependency_pending_count)) {
      throw new Error("Invalid managed task metadata");
    }
    Object.assign(output, {
      accepted: true, detached: true, continues_without_mcp_connection: true,
      source_tool: task.source_tool, execution_mode: "durable_job", follow_up_read_required: false,
      recovery: { method: "tasks/get", taskId: task.taskId },
      cleanup: { ...selectScalars(job, ["cleanup_guarantee", "cleanup_error_class", "artifact_cleanup_pending"]) },
    });
  }
  return { status, job, result: textToolResult(output, !isSuccessfulJobStatus(job), serverInfo) };
}
