// @ts-check
import { MCP_MISSING_REQUIRED_CLIENT_CAPABILITY, McpProtocolError, assertBoundedMcpJsonStructure } from "./mcp-protocol.mjs";

export const MCP_TASK_EXTENSION_ID = "io.modelcontextprotocol/tasks";
export const MCP_TASK_TTL_MS = 24 * 60 * 60 * 1000;
export const MCP_TASK_POLL_INTERVAL_MS = 2000;
export const MCP_TASK_JOB_ID_PATTERN = "^job_[A-Za-z0-9_-]{24,128}$";
const MCP_TASK_JOB_ID = new RegExp(MCP_TASK_JOB_ID_PATTERN);

export const MCP_TASK_ACTIVE_JOB_STATUSES = new Set(["queued", "running", "cleaning", "interrupted"]);
export const MCP_TASK_TERMINAL_JOB_STATUSES = new Set([
  "succeeded", "failed", "cancelled", "succeeded_cleanup_failed", "failed_cleanup_failed",
  "cancelled_cleanup_failed", "recovered", "recovery_failed", "runner_failed", "runner_launch_failed",
  "recovery_exhausted", "cancelled_before_start", "expired_before_start",
]);
export const MCP_TASK_SUCCESSFUL_JOB_STATUSES = new Set(["succeeded"]);
export const MANAGED_JOB_MAIN_OUTCOMES = new Set(["not_started", "unknown", "succeeded", "failed", "cancelled"]);
const CANCELLED_JOB_STATUSES = new Set(["cancelled", "cancelled_before_start", "cancelled_cleanup_failed", "expired_before_start"]);

/** @param {unknown} value @returns {value is string} */
export function isMcpTaskJobId(value) {
  return typeof value === "string" && MCP_TASK_JOB_ID.test(value);
}

const TASK_AUGMENTED_TOOLS = new Set(["exec_command", "run_process", "run_local_command", "start_job"]);

/** @param {unknown} clientCapabilities */
export function supportsMcpTasks(clientCapabilities) {
  if (!clientCapabilities || typeof clientCapabilities !== "object" || Array.isArray(clientCapabilities)) return false;
  const extensions = /** @type {Record<string, unknown>} */ (clientCapabilities).extensions;
  if (!extensions || typeof extensions !== "object" || Array.isArray(extensions)) return false;
  if (!Object.hasOwn(extensions, MCP_TASK_EXTENSION_ID)) return false;
  const capability = /** @type {Record<string, unknown>} */ (extensions)[MCP_TASK_EXTENSION_ID];
  return Boolean(capability) && typeof capability === "object" && !Array.isArray(capability);
}

/** @param {string} name */
export function isMcpTaskAugmentedTool(name) {
  return TASK_AUGMENTED_TOOLS.has(name);
}

/** @param {unknown} request @returns {Record<string, unknown>} */
export function taskClientCapabilities(request) {
  const params = asObject(asObject(request).params);
  const meta = asObject(params._meta);
  return asObject(meta["io.modelcontextprotocol/clientCapabilities"]);
}

/** @param {unknown} method @returns {method is "tasks/get" | "tasks/update" | "tasks/cancel"} */
export function isMcpTaskMethod(method) {
  return method === "tasks/get" || method === "tasks/update" || method === "tasks/cancel";
}

/** @param {unknown} request */
function requireTaskCapability(request) {
  if (!supportsMcpTasks(taskClientCapabilities(request))) {
    throw new McpProtocolError(MCP_MISSING_REQUIRED_CLIENT_CAPABILITY, "Missing required client capability", {
      requiredCapabilities: { extensions: { [MCP_TASK_EXTENSION_ID]: {} } },
    });
  }
}

/** @param {unknown} request @returns {string} */
export function validateMcpTaskRequest(request) {
  const { method, params: raw } = asObject(request);
  if (!isMcpTaskMethod(method)) throw new McpProtocolError(-32601, "Method not found");
  requireTaskCapability(request);
  const params = asObject(raw);
  if (!isMcpTaskJobId(params.taskId) || Object.hasOwn(params, "task_id") || Object.hasOwn(params, "input_responses")) {
    throw new McpProtocolError(-32602, "Invalid task parameters");
  }
  if (method === "tasks/update") {
    if (asObject(params.inputResponses) !== params.inputResponses) {
      throw new McpProtocolError(-32602, "tasks/update requires an inputResponses object");
    }
    // No outstanding input requests: validate the envelope, then ignore stale keys.
    assertBoundedMcpJsonStructure(params.inputResponses, "task input responses");
  }
  return params.taskId;
}

/** Validate after the core subscription filter; task notifications are optional.
 * @param {unknown} request */
export function validateMcpTaskSubscription(request) {
  const filter = asObject(asObject(asObject(request).params).notifications);
  if (!Object.hasOwn(filter, "taskIds")) return;
  requireTaskCapability(request);
  if (!Array.isArray(filter.taskIds) || filter.taskIds.length > 128 || !filter.taskIds.every(isMcpTaskJobId)) {
    throw new McpProtocolError(-32602, "Invalid task subscription filter");
  }
}

/** @param {unknown} value */
function exactStatus(value) {
  if (typeof value === "string") return value;
  const job = asObject(value);
  return Object.hasOwn(job, "status") && typeof job.status === "string" ? job.status : "";
}

/** @param {unknown} statusOrJob @returns {"working" | "completed" | "cancelled" | null} */
export function taskStatusForJob(statusOrJob) {
  const status = exactStatus(statusOrJob);
  if (CANCELLED_JOB_STATUSES.has(status)) return "cancelled";
  if (MCP_TASK_ACTIVE_JOB_STATUSES.has(status)) return "working";
  if (MCP_TASK_TERMINAL_JOB_STATUSES.has(status)) return "completed";
  return null;
}

/** @param {unknown} statusOrJob */
export function isSeedableTaskJobStatus(statusOrJob) {
  return taskStatusForJob(statusOrJob) === "working";
}

/** @param {unknown} statusOrJob */
export function isSuccessfulJobStatus(statusOrJob) {
  const { result_persisted: persisted, main_outcome: outcome } = asObject(statusOrJob);
  // A legacy public job may omit persistence evidence (or project it as null).
  return MCP_TASK_SUCCESSFUL_JOB_STATUSES.has(exactStatus(statusOrJob))
    && (persisted === true || persisted == null)
    && (outcome === undefined || outcome === "succeeded");
}

/** @param {unknown} job @param {"working" | "input_required" | "completed" | "failed" | "cancelled"} status */
export function statusMessageFor(job, status) {
  const record = asObject(job);
  if (status === "cancelled") return "Execution was cancelled.";
  if (status === "completed") {
    if (record.status === "recovered") return "Recovery cleanup finished; execution success is unconfirmed.";
    return isSuccessfulJobStatus(record) ? "Execution completed." : "Execution finished with an error result.";
  }
  const phase = typeof record.current_phase === "string" && record.current_phase ? record.current_phase : "execution";
  if (phase === "dependency_wait") return "Waiting for dependency jobs.";
  const step = Number.isSafeInteger(record.current_step) && Number(record.current_step) >= 0
    ? `, step ${Number(record.current_step) + 1}` : "";
  return `Running ${phase.replace(/[_-]+/g, " ")}${step}.`;
}

/** @param {unknown} value @returns {Record<string, unknown>} */
function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? /** @type {Record<string, unknown>} */ (value) : {};
}
