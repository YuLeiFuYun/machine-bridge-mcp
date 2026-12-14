// @ts-check
import { isSuccessfulJobStatus, MCP_TASK_POLL_INTERVAL_MS, MCP_TASK_TTL_MS, statusMessageFor, taskStatusForJob } from "../../shared/mcp-task-contract.mjs";
import { isoInstantNanoseconds } from "../core/timing.mjs";
import { completeResult } from "../../shared/mcp-protocol.mjs";
import { projectMcpResult } from "../../shared/result-projection.mjs";

/** @param {Record<string, unknown>} job @param {string} taskId */
export function taskViewForJob(job, taskId) {
  if (typeof taskId !== "string" || taskId.length === 0) throw new Error("Task is missing its identifier");
  const status = taskStatusForJob(job);
  if (!status) throw new Error(`Task ${taskId} has an unknown execution state`);
  const createdAt = typeof job?.created_at === "string" ? job.created_at
    : typeof job?.createdAt === "string" ? job.createdAt : null;
  let latest = isoInstantNanoseconds(createdAt);
  if (latest === null) throw new Error(`Task ${taskId} is missing a valid creation timestamp`);
  // Old records can lack updated_at. Use recorded transitions, never the poll clock.
  const updatedAt = typeof job.updated_at === "string" ? job.updated_at : job.updatedAt;
  let lastUpdatedAt = createdAt;
  for (const stamp of [updatedAt, job.finished_at, job.started_at]) {
    const instant = isoInstantNanoseconds(stamp);
    if (instant !== null && instant > latest && typeof stamp === "string") {
      latest = instant;
      lastUpdatedAt = stamp;
    }
  }
  return {
    taskId,
    status,
    statusMessage: statusMessageFor(job, status),
    createdAt,
    lastUpdatedAt,
    ttlMs: MCP_TASK_TTL_MS,
    pollIntervalMs: MCP_TASK_POLL_INTERVAL_MS,
  };
}

/** @param {Record<string, unknown>} job @param {Record<string, unknown>} serverInfo */
export function taskToolResult(job, serverInfo) {
  const projection = projectMcpResult(job);
  /** @type {Record<string, unknown>} */
  const result = {
    content: [{ type: "text", text: projection.text }],
    isError: !isSuccessfulJobStatus(job),
  };
  if (projection.hasStructuredContent) result.structuredContent = structuredClone(projection.structuredContent);
  return completeResult(result, serverInfo);
}
