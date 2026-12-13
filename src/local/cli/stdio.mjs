import { diffPromptText, resolveSharedPromptOperation } from "../../shared/prompt-projection.mjs";
import { randomBytes } from "node:crypto";
import { LocalRuntime } from "../runtime/runtime.mjs";
import { packageVersion } from "../core/timing.mjs";
import { validateToolArguments } from "../runtime/tool-executor.mjs";
import { classifyOperationalError, createLogger } from "../core/log.mjs";
import { publicError } from "../core/errors.mjs";
import { MAX_TOOL_RESULT_BYTES } from "../core/tool-result.mjs";
import { MCP_INSTRUCTIONS, SERVER_NAME, TOOL_SCHEMA_GENERATION, rpcError, rpcResult, toolResult } from "../runtime/observability.mjs";
import { MCP_PROTOCOL_VERSIONS, MCP_REMOVED_PROTOCOL_MESSAGE, McpProtocolError, cacheableResult, completeResult, discoverResult, emptySubscriptionAcknowledgement, progressNotification, serverImplementation, subscriptionCompleteResult, tagToolSchemaGeneration, toolArgumentValidationError, validateRequestMetadata, validateSubscriptionRequest } from "../../shared/mcp-protocol.mjs";
import { createProgressReporter } from "../../shared/progress-reporter.mjs";
import { MCP_TASK_EXTENSION_ID, isMcpTaskMethod, taskStatusForJob, validateMcpTaskRequest, validateMcpTaskSubscription } from "../../shared/mcp-task-contract.mjs";
import { taskToolResult, taskViewForJob } from "../transport/stdio-task-projection.mjs";
import { createStdioOutput } from "../transport/stdio-output.mjs";
import { CODE_MODE_SDK_RESOURCE_URI, HELP_RESOURCES, helpResourceMimeType, readHelpResource } from "../../shared/help-resources.mjs";

const MAX_LINE_BYTES = 8 * 1024 * 1024;

const MAX_PENDING_TOOL_CALLS = 32;

// One tool result may legally reach MAX_TOOL_RESULT_BYTES, so the queue must never be
// sized like a single result: two maximum-size results must be able to wait for a slow
// client at the same time. The reserve keeps room for the rejection error of a response
// that did not fit, which is what lets the transport stay alive instead of being torn down.
const MAX_STDIO_OUTPUT_QUEUE_BYTES = MAX_TOOL_RESULT_BYTES * 2 + 4 * 1024 * 1024;

const MAX_STDIO_OUTPUT_RESERVE_BYTES = 64 * 1024;

const MCP_SERVER_INFO = Object.freeze(serverImplementation({
  name: SERVER_NAME, title: "Machine Bridge MCP", version: packageVersion,
  description: "Workspace-scoped local coding tools over MCP stdio or authenticated remote relay.",
}));

const MCP_SERVER_CAPABILITIES = Object.freeze({
  tools: Object.freeze({ listChanged: false }),
  prompts: Object.freeze({ listChanged: false }),
  resources: Object.freeze({}),
  extensions: Object.freeze({
    [MCP_TASK_EXTENSION_ID]: Object.freeze({}),
  }),
});

const MCP_DISCOVERY_TTL_MS = 0;

const MCP_LIMIT_EXCEEDED = -31900;

export async function runStdioServer({
  workspace, policy, logLevel = "info", logFormat = "text", jobRoot = "", resources = {}, resourceStatePath = "", browserStateRoot = "",
  serviceControlRoot = "", verboseErrors = process.env.MBM_VERBOSE_ERRORS === "1",
  progressiveTools = process.env.MBM_PROGRESSIVE_TOOLS === "1",
}) {
  if (progressiveTools) {
    throw new Error("--progressive / MBM_PROGRESSIVE_TOOLS is unsupported by MCP 2026-07-28; use host-side tool discovery or --all-tools");
  }
  const logger = createLogger({ component: "stdio", level: logLevel, format: logFormat, stderrOnly: true, color: false });
  const runtime = new LocalRuntime({ workspace, policy, logger, jobRoot, resources, resourceStatePath, browserStateRoot, serviceControlRoot });
  return serveStdio({
    runtime, logger, inputStream: process.stdin, outputStream: process.stdout, verboseErrors,
    onFailure() { process.exitCode = 1; },
  });
}

export function createBoundedStdioWriter(options) {
  return createStdioOutput({
    maxQueuedBytes: MAX_STDIO_OUTPUT_QUEUE_BYTES, reserveBytes: MAX_STDIO_OUTPUT_RESERVE_BYTES, ...options, rpcError,
  });
}

// Request delivery and runtime execution have independent lifetimes. Map
// membership lasts until withdrawal or write(), not just handler settlement.
export async function serveStdio({ runtime, logger = console, inputStream, outputStream, verboseErrors = false,
  flushTimeoutMs = 5_000, onFailure = () => {} }) {
  const requests = new Map();
  const tools = new Set();
  const auxiliary = new Set();
  const handlers = new Set();
  const writer = createBoundedStdioWriter({
    inputStream, outputStream, flushTimeoutMs,
    onOverload(details) {
      if (writer.overloaded) onFailure();
      logger.warn?.("stdio output queue limit exceeded", details);
    },
    onFailure(error) {
      onFailure();
      logger.warn?.("stdio output write failed", { error_class: classifyOperationalError(error) });
    },
  });
  try {
    await consumeBoundedJsonLines(inputStream, {
      maxLineBytes: MAX_LINE_BYTES,
      onOversize() { writer.send(rpcError(null, -32600, "JSON-RPC message exceeds maximum size")); },
      onLine(line) {
        if (writer.overloaded || writer.outputFailed) return;
        const message = parseJsonRpcLine(line, writer.send);
        if (!message) return;
        if (message.method === "notifications/cancelled") {
          cancelRequest(message);
          return;
        }
        if (!Object.hasOwn(message, "id") && typeof message.method === "string" && message.method.startsWith("notifications/")) return;
        if (!isJsonRpcId(message.id) || typeof message.method !== "string") {
          writer.send(rpcError(message.id ?? null, -32600, "Invalid MCP request"));
          return;
        }
        if (requests.has(message.id)) {
          writer.send(rpcError(message.id, -32600, "Duplicate in-flight JSON-RPC request id"));
          return;
        }
        const scope = deliveryScope(requests, message.id);
        const send = (reply, tool) => writer.send(reply, { scope, tool });
        const handler = dispatch(message, send, scope).catch((error) => {
          if (error instanceof McpProtocolError) send(rpcError(message.id, error.code, error.message, error.data));
          else {
            logger.error?.("stdio request handler failed", { error_class: classifyOperationalError(error) });
            send(rpcError(message.id, -32603, "Internal error"));
          }
        }).finally(() => handlers.delete(handler));
        handlers.add(handler);
      },
    });
  } finally {
    try {
      for (const active of [tools, auxiliary]) {
        for (const scope of active) {
          scope.stopProgress?.();
          if (!scope.cancelled) runtime.cancelCall(scope.callId, "stdio input closed");
        }
      }
      if (handlers.size) {
        let timer;
        try {
          await Promise.race([Promise.allSettled(handlers), new Promise((resolve) => {
            timer = setTimeout(resolve, flushTimeoutMs);
          })]);
        } finally { clearTimeout(timer); }
        // Runtime shutdown owns any non-cooperative call. Do not reopen the
        // output channel if its local result settles after the drain boundary.
        for (const scope of [...tools, ...auxiliary]) scope.cancelled = true;
      }
    } finally {
      try { await writer.waitForPendingWrites(); }
      finally { requests.clear(); await runtime.stop(); }
    }
  }

  function cancelRequest(message) {
    const { requestId, reason } = asObject(message.params);
    if (Object.hasOwn(message, "id") || !isJsonRpcId(requestId) || (reason !== undefined && typeof reason !== "string")) return;
    const scope = requests.get(requestId);
    if (!scope) return;
    scope.cancelled = true;
    scope.release();
    scope.stopProgress?.();
    if (tools.has(scope) || auxiliary.has(scope)) runtime.cancelCall(scope.callId, "MCP cancellation notification");
  }

  async function dispatch(message, send, scope) {
    const { method, id } = message;
    if (method === "initialize") {
      send(rpcError(id, -32601, MCP_REMOVED_PROTOCOL_MESSAGE, { supported: [...MCP_PROTOCOL_VERSIONS] }));
      return;
    }
    const metadata = validateRequestMetadata(message, MCP_PROTOCOL_VERSIONS);
    if (method === "server/discover") {
      send(rpcResult(id, discoverResult({
        supportedVersions: MCP_PROTOCOL_VERSIONS, capabilities: MCP_SERVER_CAPABILITIES,
        instructions: MCP_INSTRUCTIONS, ttlMs: MCP_DISCOVERY_TTL_MS, serverInfo: MCP_SERVER_INFO,
      })));
      return;
    }
    if (method === "tools/list") {
      send(rpcResult(id, privateResult({ tools: visibleTools(runtime) })));
      return;
    }
    if (method === "subscriptions/listen") {
      validateSubscriptionRequest(message);
      validateMcpTaskSubscription(message);
      send(emptySubscriptionAcknowledgement(id));
      send(rpcResult(id, subscriptionCompleteResult(id, MCP_SERVER_INFO)));
      return;
    }
    const pending = method === "tools/call" ? tools : auxiliary;
    if (pending.size >= MAX_PENDING_TOOL_CALLS) {
      send(rpcError(id, MCP_LIMIT_EXCEEDED, "Too many concurrent requests"));
      return;
    }
    scope.callId = `stdio_${randomBytes(16).toString("hex")}`;
    pending.add(scope);
    try {
      if (method === "tools/call") {
        await handleStdioToolCall({ message, progressToken: metadata.progressToken, scope, runtime, send, verboseErrors });
      } else if (method === "prompts/list" || method === "prompts/get") {
        await executePromptOperation(runtime, method, message, send, verboseErrors, scope.callId);
      } else if (isMcpTaskMethod(method)) {
        await executeTaskOperation(runtime, method, id, validateMcpTaskRequest(message), send, scope);
      } else if (method === "resources/list" || method === "resources/templates/list" || method === "resources/read") {
        await executeResourceOperation(runtime, method, message, send, verboseErrors, scope.callId);
      } else {
        send(rpcError(id, -32601, "Method not found"));
      }
    } finally { pending.delete(scope); }
  }
}

function deliveryScope(requests, id) {
  const scope = {
    cancelled: false,
    release() { if (requests.get(id) === scope) requests.delete(id); },
  };
  requests.set(id, scope);
  return scope;
}

function visibleTools(runtime) {
  return runtime.policyGate.definitions().map((tool) => tagToolSchemaGeneration(tool, TOOL_SCHEMA_GENERATION));
}

function privateResult(fields) {
  return cacheableResult(fields, { ttlMs: 0, cacheScope: "private", serverInfo: MCP_SERVER_INFO });
}

async function handleStdioToolCall({ message, progressToken, scope, runtime, send, verboseErrors }) {
  const params = asObject(message.params);
  const name = typeof params.name === "string" ? params.name : "";
  if (!name) {
    send(rpcError(message.id, -32602, "tools/call requires a tool name"));
    return;
  }
  if (!runtime.policyGate.allows(name)) {
    send(rpcError(message.id, -32602, "Unknown or unavailable tool"));
    return;
  }
  const rawArgs = params.arguments === undefined ? {} : params.arguments;
  const validation = validateToolArguments(name, rawArgs);
  if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    send(rpcError(message.id, -32602, "tools/call arguments must be an object", {
      side_effects_started: false, validation_issues: validation.issues,
    }));
    return;
  }
  if (!validation.known || !validation.valid) {
    send(!validation.known ? rpcError(message.id, -32602, "Unknown tool")
      : rpcResult(message.id, toolResult(toolArgumentValidationError(validation.issues), true, MCP_SERVER_INFO)));
    return;
  }
  let reporting = false;
  scope.stopProgress = createProgressReporter({
    progressToken, label: name,
    emit(params) {
      if (reporting || scope.cancelled) return;
      reporting = true;
      void send(progressNotification(params)).finally(() => { reporting = false; });
    },
  });
  try {
    const result = await runtime.executeTool(name, rawArgs, { callId: scope.callId, origin: "stdio" });
    if (!scope.cancelled) send(rpcResult(message.id, toolResult(result, false, MCP_SERVER_INFO)), name);
  } catch (error) {
    if (scope.cancelled) return;
    const errorObject = publicError(error, { verbose: verboseErrors });
    send(rpcResult(message.id, toolResult({ error: errorObject }, true, MCP_SERVER_INFO)), name);
  } finally {
    scope.stopProgress();
    scope.stopProgress = null;
  }
}

async function executePromptOperation(runtime, method, message, send, verboseErrors, callId) {
  try {
    const resolved = await resolveSharedPromptOperation(
      method,
      message.params,
      (name, args) => runtime.executeTool(name, args, { callId, origin: "stdio" }),
    );
    if (!resolved.ok) {
      send(rpcError(message.id, resolved.code, resolved.message));
      return;
    }
    send(rpcResult(message.id, method === "prompts/list" ? privateResult(resolved.value) : completeResult(resolved.value, MCP_SERVER_INFO)));
  } catch (error) {
    send(rpcError(message.id, -32603, "Prompt operation failed", publicError(error, { verbose: verboseErrors })));
  }
}

async function executeResourceOperation(runtime, method, message, send, verboseErrors, callId) {
  const params = asObject(message.params);
  try {
    if (method === "resources/list") {
      const resources = [
        {
          uri: "diff://workspace/unstaged",
          name: "Unstaged Git Diff",
          description: "Current unstaged working directory git diff",
          mimeType: "text/x-diff",
        },
        {
          uri: "diff://workspace/staged",
          name: "Staged Git Diff",
          description: "Current staged git index diff",
          mimeType: "text/x-diff",
        },
        {
          uri: "diag://runtime/status",
          name: "Runtime Diagnostics",
          description: "Machine Bridge local runtime and host status snapshot",
          mimeType: "application/json",
        },
        ...HELP_RESOURCES,
      ];
      send(rpcResult(message.id, privateResult({ resources })));
      return;
    }
    if (method === "resources/templates/list") {
      const resourceTemplates = [
        {
          uriTemplate: "diff://workspace/{mode}",
          name: "Workspace Git Diff",
          description: "Workspace git diff for mode 'staged' or 'unstaged'",
          mimeType: "text/x-diff",
        },
      ];
      send(rpcResult(message.id, privateResult({ resourceTemplates })));
      return;
    }
    if (method === "resources/read") {
      const uri = String(params.uri || "");
      if (!uri) {
        send(rpcError(message.id, -32602, "resources/read requires a uri"));
        return;
      }
      const helpText = readHelpResource(uri, uri === CODE_MODE_SDK_RESOURCE_URI ? visibleTools(runtime) : null);
      if (helpText !== null) {
        send(rpcResult(message.id, privateResult({
          contents: [{ uri, mimeType: helpResourceMimeType(uri), text: helpText }],
        })));
        return;
      }
      if (uri === "diff://workspace/staged" || uri === "diff://workspace/unstaged") {
        const staged = uri === "diff://workspace/staged";
        const result = await runtime.executeTool("git_diff", { staged }, { callId, origin: "stdio" });
        const text = diffPromptText(result);
        send(rpcResult(message.id, privateResult({
          contents: [{ uri, mimeType: "text/x-diff", text }],
        })));
        return;
      }
      if (uri === "diag://runtime/status") {
        const result = await runtime.executeTool("diagnose_runtime", {}, { callId, origin: "stdio" });
        send(rpcResult(message.id, privateResult({
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(result, null, 2) }],
        })));
        return;
      }
      send(rpcError(message.id, -32602, `Unsupported resource URI: ${uri.slice(0, 128)}`));
      return;
    }
  } catch (error) {
    send(rpcError(message.id, -32603, "Resource read failed", publicError(error, { verbose: verboseErrors })));
  }
}

async function executeTaskOperation(runtime, method, id, taskId, send, scope) {
  const context = { origin: "stdio" };
  const unavailable = () => send(rpcError(id, -32602, "Invalid or unavailable task"));
  try {
    // ManagedJobManager independently enforces current tool and job ownership.
    const job = await runtime.managedJobManager.read({ job_id: taskId, wait_ms: 0 }, context);
    if (scope.cancelled) return;
    if (!taskStatusForJob(job)) return unavailable();
    if (method === "tasks/get") {
      const view = taskViewForJob(job, taskId);
      send(rpcResult(id, completeResult(view.status === "completed"
        ? { ...view, result: taskToolResult(job, MCP_SERVER_INFO) }
        : view, MCP_SERVER_INFO)));
      return;
    }
    if (method === "tasks/cancel") await runtime.managedJobManager.cancel({ job_id: taskId }, context);
    // No outstanding input keys. An ack never claims a cancellation took effect.
    send(rpcResult(id, completeResult({}, MCP_SERVER_INFO)));
  } catch (error) {
    if (["not_found", "policy_denied", "permission_denied"].includes(error?.code ?? error?.data?.code)) return unavailable();
    send(rpcError(id, -32603, "Task operation failed"));
  }
}

function parseJsonRpcLine(line, send) {
  let message;
  try { message = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(line)); } catch {
    send(rpcError(null, -32700, "Parse error"));
    return null;
  }
  if (!isJsonRpcMessage(message)) {
    send(rpcError(null, -32600, "Invalid JSON-RPC message"));
    return null;
  }
  return message;
}

function consumeBoundedJsonLines(stream, { maxLineBytes, onLine, onOversize }) {
  return new Promise((resolvePromise, rejectPromise) => {
    let chunks = [];
    let bytes = 0;
    let discarding = false;
    let settled = false;

    const resetLine = () => { chunks = []; bytes = 0; };
    const emitLine = () => {
      let line = bytes ? Buffer.concat(chunks, bytes) : Buffer.alloc(0);
      if (line.length && line[line.length - 1] === 13) line = line.subarray(0, line.length - 1);
      resetLine();
      onLine(line);
    };
    const onData = (input) => {
      const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
      let offset = 0;
      while (offset < buffer.length) {
        const newline = buffer.indexOf(10, offset);
        const end = newline === -1 ? buffer.length : newline;
        const segment = buffer.subarray(offset, end);
        if (discarding) {
          if (newline !== -1) discarding = false;
        } else if (bytes + segment.length > maxLineBytes) {
          resetLine();
          onOversize();
          if (newline === -1) discarding = true;
        } else {
          if (segment.length) chunks.push(segment);
          bytes += segment.length;
          if (newline !== -1) emitLine();
        }
        offset = newline === -1 ? buffer.length : newline + 1;
      }
    };
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("close", onEnd);
      stream.off("error", onError);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!discarding && bytes > 0) emitLine();
      resolvePromise();
    };
    const onError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(error);
    };
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("close", onEnd);
    stream.once("error", onError);
  });
}

function isJsonRpcMessage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (value.jsonrpc !== "2.0") return false;
  if ("id" in value && !isJsonRpcId(value.id)) return false;
  return true;
}

function isJsonRpcId(value) {
  return typeof value === "string" || Number.isSafeInteger(value);
}

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
