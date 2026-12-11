// @ts-check
import { performance } from "node:perf_hooks";
import serverMetadata from "../../shared/server-metadata.json" with { type: "json" };
import { projectMcpResult } from "../../shared/result-projection.mjs";
import { completeResult } from "../../shared/mcp-protocol.mjs";

const DURATION_BUCKETS_MS = Object.freeze([100, 1000, 10_000, 30_000, 60_000]);

const MAX_TOOLS = 128;

const MAX_ERROR_CODES = 64;

const MAX_TOOL_METRICS = 32;

const DEFAULT_COST_CALL_THRESHOLD = 200;

const DEFAULT_COST_BYTE_THRESHOLD = 8 * 1024 * 1024;

const COST_WINDOW_MS = 60 * 60 * 1000;

const NON_WORK_ERROR_CODES = new Set(["policy_denied", "authorization_denied", "invalid_request"]);

/**
 * @typedef {{
 *   started: number,
 *   completed: number,
 *   failed: number,
 *   active: number,
 *   slow: number,
 *   total_duration_ms: number,
 *   max_duration_ms: number,
 *   last_duration_ms: number,
 *   total_result_bytes: number,
 *   max_result_bytes: number,
 *   duration_buckets: Record<string, number>,
 * }} ToolMetric
 */

export class RuntimeObservability {
  /** @param {{ now?: () => number, costCallThreshold?: unknown, costByteThreshold?: unknown }} [options] */
  constructor(options = {}) {
    this.now = typeof options.now === "function" ? options.now : Date.now;
    this.windowNow = typeof options.now === "function" ? options.now : () => performance.now();
    this.startedAt = this.now();
    this.windowStartedAt = this.windowNow();
    this.windowCalls = 0;
    this.windowResultBytes = 0;
    this.costCallThreshold = positiveThreshold(options.costCallThreshold, DEFAULT_COST_CALL_THRESHOLD);
    this.costByteThreshold = positiveThreshold(options.costByteThreshold, DEFAULT_COST_BYTE_THRESHOLD);
    this.calls = { started: 0, completed: 0, failed: 0, cancelled: 0, timed_out: 0, slow: 0 };
    this.totalResultBytes = 0;
    this.taintAdvisories = 0;
    /** @type {Map<string, number>} */
    this.taintAdvisoriesByTool = new Map();
    /** @type {Map<string, ToolMetric>} */
    this.byTool = new Map();
    /** @type {Map<string, number>} */
    this.errors = new Map();
  }

  rotateCostWindowIfExpired() {
    const current = this.windowNow();
    if (current - this.windowStartedAt >= COST_WINDOW_MS || current < this.windowStartedAt) {
      this.windowStartedAt = current;
      this.windowCalls = 0;
      this.windowResultBytes = 0;
    }
  }

  /** @param {unknown} tool */
  start(tool) {
    this.calls.started += 1;
    const metric = this.toolMetric(tool);
    metric.started += 1;
    metric.active += 1;
  }

  /** @param {{ tool?: unknown } | null} [meta] */
  recordTaintAdvisory(meta = null) {
    this.taintAdvisories += 1;
    const tool = typeof meta?.tool === "string" && meta.tool ? meta.tool.slice(0, 128) : "";
    if (!tool) return;
    if (!this.taintAdvisoriesByTool.has(tool) && this.taintAdvisoriesByTool.size >= MAX_TOOLS) return;
    this.taintAdvisoriesByTool.set(tool, (this.taintAdvisoriesByTool.get(tool) || 0) + 1);
  }

  /** @param {unknown} tool @param {{ status?: string, durationMs?: unknown, errorCode?: string, slow?: boolean, resultBytes?: unknown }} [meta] */
  finish(tool, { status, durationMs, errorCode = "", slow = false, resultBytes = 0 } = {}) {
    this.rotateCostWindowIfExpired();
    const metric = this.toolMetric(tool);
    metric.active = Math.max(0, metric.active - 1);
    metric.last_duration_ms = boundedDuration(durationMs);
    metric.max_duration_ms = Math.max(metric.max_duration_ms, metric.last_duration_ms);
    metric.total_duration_ms += metric.last_duration_ms;
    metric.duration_buckets[bucketName(metric.last_duration_ms)] += 1;
    const bytes = boundedDuration(resultBytes);
    metric.total_result_bytes += bytes;
    metric.max_result_bytes = Math.max(metric.max_result_bytes, bytes);
    this.totalResultBytes += bytes;
    if (status === "completed") {
      this.calls.completed += 1;
      metric.completed += 1;
      this.windowCalls += 1;
      this.windowResultBytes += bytes;
    } else {
      this.calls.failed += 1;
      metric.failed += 1;
      if (status === "cancelled") this.calls.cancelled += 1;
      if (status === "timeout") this.calls.timed_out += 1;
      if (errorCode) this.incrementError(errorCode);
      if (!NON_WORK_ERROR_CODES.has(errorCode)) {
        this.windowCalls += 1;
        this.windowResultBytes += bytes;
      }
    }
    if (slow) { this.calls.slow += 1; metric.slow += 1; }
  }

  snapshot() {
    this.rotateCostWindowIfExpired();
    const toolMetrics = [...this.byTool.entries()]
      .map(([name, metric]) => {
        const calls = metric.completed + metric.failed;
        return {
          tool: name,
          calls,
          errors: metric.failed,
          total_ms: metric.total_duration_ms,
          avg_ms: calls > 0 ? Math.round(metric.total_duration_ms / calls) : 0,
          max_result_bytes: metric.max_result_bytes,
        };
      })
      .sort((left, right) => right.total_ms - left.total_ms || right.calls - left.calls || left.tool.localeCompare(right.tool))
      .slice(0, MAX_TOOL_METRICS);
    const callsExceeded = this.windowCalls >= this.costCallThreshold;
    const bytesExceeded = this.windowResultBytes >= this.costByteThreshold;
    const costWarning = callsExceeded || bytesExceeded
      ? {
        active: true,
        reason: callsExceeded && bytesExceeded ? "call_and_byte_budget" : callsExceeded ? "call_count_budget" : "result_byte_budget",
        calls: this.windowCalls,
        total_result_bytes: this.windowResultBytes,
        window_ms: COST_WINDOW_MS,
      }
      : null;
    return {
      uptime_ms: Math.max(0, this.now() - this.startedAt),
      calls: { ...this.calls },
      active: [...this.byTool.values()].reduce((sum, metric) => sum + metric.active, 0),
      total_result_bytes: this.totalResultBytes,
      taint_advisories: this.taintAdvisories,
      errors: Object.fromEntries([...this.errors.entries()].sort(([a], [b]) => a.localeCompare(b))),
      tools: Object.fromEntries([...this.byTool.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, metric]) => /** @type {[string, ToolMetric]} */ ([name, {
        ...metric,
        duration_buckets: { ...metric.duration_buckets },
      }]))),
      tool_metrics: toolMetrics,
      cost_warning: costWarning,
    };
  }

  /** @param {unknown} tool @returns {ToolMetric} */
  toolMetric(tool) {
    let name = String(tool || "unknown").slice(0, 128) || "unknown";
    if (!this.byTool.has(name) && this.byTool.size >= MAX_TOOLS - (this.byTool.has("<other>") ? 0 : 1)) name = "<other>";
    let metric = this.byTool.get(name);
    if (!metric) {
      metric = {
        started: 0, completed: 0, failed: 0, active: 0, slow: 0,
        total_duration_ms: 0, max_duration_ms: 0, last_duration_ms: 0,
        total_result_bytes: 0, max_result_bytes: 0,
        duration_buckets: Object.fromEntries([
          ...DURATION_BUCKETS_MS.map((value) => /** @type {[string, number]} */ ([`le_${value}`, 0])),
          /** @type {[string, number]} */ (["gt_60000", 0]),
        ]),
      };
      this.byTool.set(name, metric);
    }
    return metric;
  }

  /** @param {unknown} code */
  incrementError(code) {
    let key = String(code || "execution_failed").slice(0, 64);
    if (!this.errors.has(key) && this.errors.size >= MAX_ERROR_CODES - (this.errors.has("<other>") ? 0 : 1)) key = "<other>";
    this.errors.set(key, (this.errors.get(key) || 0) + 1);
  }
}

/** @param {unknown} value @param {number} fallback @returns {number} */
function positiveThreshold(value, fallback) {
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 1 ? num : fallback;
}

/** @param {number} durationMs @returns {string} */
function bucketName(durationMs) {
  for (const threshold of DURATION_BUCKETS_MS) if (durationMs <= threshold) return `le_${threshold}`;
  return "gt_60000";
}

/** @param {unknown} value @returns {number} */
function boundedDuration(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.min(Math.floor(number), Number.MAX_SAFE_INTEGER) : 0;
}
export {
  POLICY_PROFILES,
  PolicyGate,
  allToolNames,
  assertCanonicalFullPolicy,
  isCanonicalFullPolicy,
  normalizePolicy,
  policyProfile,
  toolsForPolicy,
} from "../core/policy.mjs";

export const SERVER_NAME = String(serverMetadata.name);

export const TOOL_SCHEMA_GENERATION = Number(serverMetadata.toolSchemaGeneration);

export const MCP_PROTOCOL_VERSION = String(serverMetadata.protocolVersion);

export const MCP_SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(serverMetadata.supportedProtocolVersions.map((value) => String(value)));

export const MCP_INSTRUCTIONS = Object.freeze(serverMetadata.instructions.map((value) => String(value))).join("\n");

/** @param {unknown} value @param {boolean} [isError] @param {Record<string, unknown>} [serverInfo] */
export function toolResult(value, isError = false, serverInfo) {
  const special = specialMcpResult(value);
  if (special) return completeResult({ ...special, isError }, serverInfo);
  const projection = projectMcpResult(value);
  /** @type {Record<string, unknown>} */
  const result = { content: [{ type: "text", text: projection.text }], isError };
  if (projection.hasStructuredContent) result.structuredContent = structuredClone(projection.structuredContent);
  return completeResult(result, serverInfo);
}

/** @param {unknown} id @param {unknown} result */
export function rpcResult(id, result) {
  if (id === undefined) return null;
  return { jsonrpc: "2.0", id, result };
}

/** @param {unknown} id @param {number} code @param {string} message @param {unknown} [data] */
export function rpcError(id, code, message, data) {
  /** @type {{ code: number, message: string, data?: unknown }} */
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error };
}

/** @param {unknown} value @returns {Record<string, unknown> | null} */
function specialMcpResult(value) {
  const special = value && typeof value === "object" && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value).$mcp
    : null;
  if (!special || typeof special !== "object" || Array.isArray(special)) return null;
  const record = /** @type {Record<string, unknown>} */ (special);
  if (!Array.isArray(record.content)) return null;
  /** @type {Record<string, unknown>} */
  const result = { content: structuredClone(record.content) };
  if (Object.prototype.hasOwnProperty.call(record, "structuredContent")) {
    result.structuredContent = structuredClone(record.structuredContent);
  }
  return result;
}
