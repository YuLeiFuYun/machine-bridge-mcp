import { McpProtocolError, completeResult } from "../../shared/mcp-protocol.mjs";
import type { AuthorizedToken } from "../oauth/authority.ts";
import { publicWorkerToolError, WorkerToolError } from "../core/errors.ts";
import { rpcError, rpcResult, type JsonRpcRequest } from "./jsonrpc.ts";
import { projectTaskSnapshot } from "./task-projection.ts";
import { McpTaskStore } from "./task-store.ts";
import { isMcpTaskJobId, supportsMcpTasks, isMcpTaskMethod, validateMcpTaskRequest, isMcpTaskAugmentedTool, isSeedableTaskJobStatus, isSuccessfulJobStatus, MCP_TASK_POLL_INTERVAL_MS, statusMessageFor, taskStatusForJob } from "../../shared/mcp-task-contract.mjs";
import type { AuthorityRevocation } from "../../shared/authority-revocation.mjs";
import { issueManagedJobCapability } from "./managed-job-contract.ts";
import type { McpTaskRecord } from "./task-store.ts";

export type TaskToolInvoker = (input: {
  name: string;
  args: Record<string, unknown>;
  base: string;
  authorized: AuthorizedToken;
  signal: AbortSignal;
  requestKey?: string;
}) => Promise<unknown>;

export async function dispatchWorkerTaskOperation(
  request: JsonRpcRequest,
  invoker: TaskToolInvoker,
  base: string,
  authorized: AuthorizedToken,
  signal: AbortSignal,
  store: McpTaskStore | undefined,
  resolveCredentials: TaskCredentialResolver | undefined,
  serverInfo: Record<string, unknown>,
  requestKey?: string,
): Promise<{ status: number; message: Record<string, unknown> } | null> {
  const method = request.method;
  if (!isMcpTaskMethod(method)) return null;
  let taskId: string;
  try { taskId = validateMcpTaskRequest(request); }
  catch (error) {
    if (!(error instanceof McpProtocolError)) throw error;
    return { status: error.code === -32602 ? 200 : 400, message: rpcError(request.id, error.code, error.message, error.data) };
  }
  if (!store || !resolveCredentials) {
    return { status: 200, message: rpcError(request.id, -32603, "Task service is unavailable") };
  }

  try {
    const task = await store.get(taskId, authorized);
    if (!task) return { status: 200, message: rpcError(request.id, -32602, "Task not found or not authorized") };
    const respond = (fields: Record<string, unknown>) => ({
      status: 200, message: rpcResult(request.id, completeResult(fields, serverInfo))!,
    });
    const terminal = task.status === "completed" || task.status === "failed"
      || (task.status === "cancelled" && task.projection_version !== undefined);
    if (method === "tasks/update" || (method === "tasks/cancel" && terminal)) return respond({});
    if (task.status === "failed") return respond(failedTask(task));
    if (terminal && task.status === "cancelled") return respond(taskView(task));
    if (task.status === "completed") {
      const cached = await store.getResult(taskId, authorized);
      if (cached) return respond(completedTask(task, cached));
    }
    const credentials = await resolveCredentials(taskId, authorized);
    if (method === "tasks/cancel") {
      // A cooperative ack cannot outrank read_job, even when it arrives last.
      await invoker({ name: "cancel_job", args: { job_id: taskId, control_key: credentials.control_key }, base, authorized, signal, requestKey });
      return respond({});
    }
    const poll = async () => projectTaskSnapshot(task, await invoker({
      name: "read_job", args: { job_id: taskId, recovery_key: credentials.recovery_key }, base, authorized, signal, requestKey,
    }), serverInfo);
    const snapshot = await poll();
    const updated = await store.updateStatus(taskId, authorized, snapshot.status, statusMessageFor(snapshot.job, snapshot.status), snapshot.result);
    if (!updated) return { status: 200, message: rpcError(request.id, -32602, "Task not found or not authorized") };
    if (updated.status === "failed") return respond(failedTask(updated));
    if (updated.status !== "completed") return respond(taskView(updated));
    const cached = await store.getResult(taskId, authorized);
    if (cached) return respond(completedTask(updated, cached));
    // A concurrent terminal poll may have won while this poll was still working.
    const result = snapshot.result ?? (await poll()).result;
    if (!result || !(await store.get(taskId, authorized))) throw new Error("Task result unavailable");
    return respond(completedTask(updated, result));
  } catch (error) {
    if (method === "tasks/get" && error instanceof WorkerToolError && error.code === "not_found") {
      const message = "Managed-job result is unavailable; the task result could not be recovered.";
      try {
        const updated = await store.updateStatus(taskId, authorized, "failed", message);
        if (updated?.status === "failed") {
          return { status: 200, message: rpcResult(request.id, completeResult({
            ...taskView(updated), error: { code: -32603, message: updated.statusMessage },
          }, serverInfo))! };
        }
      } catch {
        // Preserve the original operation error if terminal task-state persistence also fails.
      }
    }
    if (error instanceof WorkerToolError && error.code === "not_found") {
      return { status: 200, message: rpcError(request.id, -32602, "Task not found or not authorized") };
    }
    return { status: 200, message: rpcError(request.id, -32603, "Task operation failed", publicWorkerToolError(error)) };
  }
}

function failedTask(task: McpTaskRecord) {
  return { ...taskView(task), error: { code: -32603, message: task.statusMessage } };
}

function completedTask(task: McpTaskRecord, result: Record<string, unknown>) {
  // Earlier rows had no tool provenance and could mark recovery cleanup successful.
  const job = taskObject(result.structuredContent);
  if (!task.source_tool && taskStatusForJob(job) === "completed") {
    return { ...taskView(task), statusMessage: statusMessageFor(job, "completed"),
      result: { ...result, isError: !isSuccessfulJobStatus(job) } };
  }
  return { ...taskView(task), result };
}

const RECOVERY_KEY = /^mcp_jr_[A-Za-z0-9_-]{43}$/;

const CONTROL_KEY = /^mcp_jc_[A-Za-z0-9_-]{43}$/;

export type TaskCredentials = Readonly<{ recovery_key: string; control_key: string }>;

export type TaskCredentialResolver = (taskId: string, authorized: AuthorizedToken) => Promise<TaskCredentials>;

export async function createWorkerTaskSeed(input: {
  name: string;
  result: unknown;
  authorized: AuthorizedToken;
  clientCapabilities: unknown;
  store: McpTaskStore;
  resolveCredentials: TaskCredentialResolver;
  now?: number;
}): Promise<Record<string, unknown> | null> {
  if (!supportsMcpTasks(input.clientCapabilities) || !isMcpTaskAugmentedTool(input.name)) return null;
  const result = taskObject(input.result);
  const taskId = isMcpTaskJobId(result.job_id) ? result.job_id : "";
  if (!taskId || result.accepted !== true || !isSeedableTaskJobStatus(result.status)
    || (result.source_tool !== undefined && result.source_tool !== input.name)
    || typeof result.recovery_key !== "string" || !RECOVERY_KEY.test(result.recovery_key)
    || typeof result.control_key !== "string" || !CONTROL_KEY.test(result.control_key)) return null;
  const credentials = await input.resolveCredentials(taskId, input.authorized);
  if (credentials.recovery_key !== result.recovery_key || credentials.control_key !== result.control_key) return null;
  const record = await input.store.create(taskId, input.authorized, input.now, input.name);
  return record ? taskView(record) : null;
}
type Storage = Pick<DurableObjectStorage, "get" | "put" | "delete" | "transaction">;

export class McpTaskService {
  readonly store: McpTaskStore;
  readonly resolveCredentials: TaskCredentialResolver;
  private readonly identityKey: () => string;

  constructor(storage: Storage, identityKey: () => string) {
    this.store = new McpTaskStore(storage);
    this.identityKey = identityKey;
    this.resolveCredentials = async (taskId, authorized) => {
      const keyMaterial = this.identityKey();
      const [recovery_key, control_key] = await Promise.all([
        issueManagedJobCapability(keyMaterial, authorized, taskId, "read"),
        issueManagedJobCapability(keyMaterial, authorized, taskId, "control"),
      ]);
      return { recovery_key, control_key };
    };
  }

  async cancelAuthority(revocation: AuthorityRevocation, onFailure: (error: unknown) => void): Promise<number> {
    try { return await this.store.cancelAuthority(revocation); }
    catch (error) {
      try { onFailure(error); } catch { /* telemetry cannot block authority cleanup */ }
      return 0;
    }
  }
}
export { isSuccessfulJobStatus, statusMessageFor, taskStatusForJob };

export function taskView(task: McpTaskRecord): Record<string, unknown> {
  return {
    taskId: task.taskId,
    status: task.status,
    statusMessage: task.statusMessage,
    createdAt: task.createdAt,
    lastUpdatedAt: task.lastUpdatedAt,
    ttlMs: Math.max(0, task.expiresAt - Date.parse(task.createdAt)),
    pollIntervalMs: MCP_TASK_POLL_INTERVAL_MS,
  };
}

export function taskObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
