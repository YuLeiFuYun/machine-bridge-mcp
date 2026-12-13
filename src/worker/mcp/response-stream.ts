import { eventStreamResponse, SSE_QUEUE, SseFrames } from "./sse-frames.ts";
import type { ProgressNotification } from "../../shared/mcp-protocol.mjs";
import type { AuthorizedToken } from "../oauth/authority.ts";
import { rpcError, asObject, type JsonRpcRequest } from "./jsonrpc.ts";
import type { McpRequestCancellationRegistry } from "./request-cancellation.ts";
import { createProgressReporter } from "../../shared/progress-reporter.mjs";
import { progressNotification } from "../../shared/mcp-protocol.mjs";
import { isMcpTaskAugmentedTool, supportsMcpTasks, taskClientCapabilities } from "../../shared/mcp-task-contract.mjs";

export function jsonRpcResponseStream(
  result: Promise<Record<string, unknown>>,
  options: {
    signal?: AbortSignal;
    onCancel: () => void;
    onError: (error: unknown) => Record<string, unknown>;
    onProgress?: (emit: (event: ProgressNotification) => void) => void;
  },
): Response {
  let writable = true;
  let frames: SseFrames;
  const abort = () => {
    writable = false;
    frames.stop(true);
  };
  const detach = () => options.signal?.removeEventListener("abort", abort);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      frames = new SseFrames(controller);
      if (options.signal?.aborted) abort();
      else {
        options.signal?.addEventListener("abort", abort, { once: true });
        controller.enqueue(new TextEncoder().encode(": connected\n\n"));
      }
      const finish = (message: () => Record<string, unknown>) => {
        if (!writable) return;
        writable = false;
        detach();
        try { frames.finish(message()); }
        catch { controller.error(new Error("JSON-RPC response stream failed")); }
      };
      if (options.onProgress && writable) {
        try {
          options.onProgress((event) => {
            if (!writable) return;
            try { frames.progress(event); }
            catch { /* A malformed progress message must not terminate the tool response. */ }
          });
        } catch { /* Progress subscription ignored. */ }
      }
      void result.then(
        (message) => finish(() => message),
        (error) => finish(() => options.onError(error)),
      );
    },
    pull(controller) {
      try { frames.drain(); }
      catch { controller.error(new Error("JSON-RPC response stream failed")); }
    },
    cancel() {
      detach();
      frames.stop(false);
      if (!writable) return;
      writable = false;
      options.onCancel();
    },
  }, SSE_QUEUE);
  return eventStreamResponse(body);
}

export function createStreamedToolResponse(input: Readonly<{
  request: Request;
  body: JsonRpcRequest;
  base: string;
  authorized: AuthorizedToken;
  requestKey?: string;
  progressToken?: unknown;
  cancellations: McpRequestCancellationRegistry;
  dispatch: (signal: AbortSignal, requestKey?: string, progressToken?: unknown) => Promise<{ message: Record<string, unknown> }>;
  recordError: (code: string) => void;
}>): Response {
  return streamedMcpToolResponse({
    request: input.request,
    requestKey: input.requestKey,
    cancellations: input.cancellations,
    dispatch: async (signal, onProgress) => {
      const params = asObject(input.body.params);
      const toolName = typeof params.name === "string" ? params.name : "tool call";
      const taskCapable = supportsMcpTasks(taskClientCapabilities(input.body)) && isMcpTaskAugmentedTool(toolName);
      const progressToken = typeof input.progressToken === "string" || typeof input.progressToken === "number"
        ? input.progressToken : undefined;
      const stopProgress = !taskCapable && progressToken !== undefined && onProgress
        ? createProgressReporter({ progressToken, label: toolName, emit: (params) => onProgress(progressNotification(params)) })
        : () => {};
      if (signal.aborted) stopProgress();
      else signal.addEventListener("abort", stopProgress, { once: true });
      try {
        return (await input.dispatch(signal, input.requestKey, input.progressToken)).message;
      } finally {
        signal.removeEventListener("abort", stopProgress);
        stopProgress();
      }
    },
    onError: () => {
      input.recordError("mcp_stream_dispatch_failed");
      return rpcError(input.body.id, -32603, "Internal error");
    },
  });
}
export function streamedMcpToolResponse(input: Readonly<{
  request: Request;
  requestKey?: string;
  cancellations: McpRequestCancellationRegistry;
  dispatch: (signal: AbortSignal, onProgress?: (msg: ProgressNotification) => void) => Promise<Record<string, unknown>>;
  onError: () => Record<string, unknown>;
}>): Response {
  const cancellation = input.cancellations.open(input.requestKey, input.request.signal);
  let progressEmitter: ((msg: ProgressNotification) => void) | undefined;
  const result = Promise.resolve()
    .then(() => input.dispatch(cancellation.signal, (msg) => progressEmitter?.(msg)))
    .finally(cancellation.release);
  return jsonRpcResponseStream(result, {
    signal: cancellation.signal,
    onCancel: () => cancellation.cancel("client response stream closed"),
    onError: input.onError,
    onProgress: (emit) => { progressEmitter = emit; },
  });
}
