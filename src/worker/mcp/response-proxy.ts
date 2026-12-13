import relayContract from "../../shared/relay-contract.json" with { type: "json" };
import { MCP_PROTOCOL_VERSION } from "../../shared/mcp-protocol.mjs";
import { randomToken } from "../oauth/state.ts";
import { NATIVE_MCP_PATH } from "../core/http.ts";
import { SSE_QUEUE, SSE_WINDOW_BYTES, windowChunk } from "./sse-frames.ts";
import { acceptsEventStream } from "./http-contract.ts";

const HEARTBEAT_MS = Number(relayContract.streamHeartbeatMs);

const HEARTBEAT = new TextEncoder().encode(": heartbeat\n\n");

export async function proxyMcpResponseStream(input: {
  request: Request;
  bridge: BridgeFetcher;
  ctx: StreamExecutionContext;
}): Promise<Response | null> {
  const version = input.request.headers.get("MCP-Protocol-Version")?.trim() ?? "";
  if (new URL(input.request.url).pathname !== NATIVE_MCP_PATH
    || version !== MCP_PROTOCOL_VERSION
    || input.request.method !== "POST"
    || !acceptsEventStream(input.request)) return null;

  const streamId = randomToken("stream");
  const upstreamController = new AbortController();
  let earlyAbortReason: unknown;
  const earlyAbort = () => {
    earlyAbortReason = input.request.signal.reason ?? "client request aborted";
    upstreamController.abort(earlyAbortReason);
  };
  input.request.signal.addEventListener("abort", earlyAbort, { once: true });
  if (input.request.signal.aborted) earlyAbort();

  let upstream: Response;
  try {
    upstream = await input.bridge.fetch(withProxyHeaders(
      input.request, "direct", streamId, upstreamController.signal,
    ));
  } catch (error) {
    input.request.signal.removeEventListener("abort", earlyAbort);
    if (earlyAbortReason !== undefined) input.ctx.waitUntil(cancelMcpResponseStream(input.bridge, input.request, streamId));
    throw error;
  }
  if (!upstream.body || !upstream.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) {
    input.request.signal.removeEventListener("abort", earlyAbort);
    if (earlyAbortReason !== undefined) input.ctx.waitUntil(cancelMcpResponseStream(input.bridge, input.request, streamId));
    return upstream;
  }

  const reader = upstream.body.getReader();
  let closed = false;
  let canEmitHeartbeat = true;
  let tail = 0;
  let pending: Uint8Array | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let publicTarget: ReadableStreamDefaultController<Uint8Array> | undefined;
  let cancellation: Promise<void> | undefined;
  const finish = () => {
    if (closed) return false;
    closed = true;
    if (heartbeat !== undefined) clearInterval(heartbeat);
    pending = undefined;
    input.request.signal.removeEventListener("abort", abort);
    return true;
  };
  const closePublic = () => {
    if (!publicTarget) return;
    try { publicTarget.close(); } catch { /* The public response already closed. */ }
  };
  const cancel = (reason: unknown, closeResponse = true): boolean => {
    if (!finish()) return false;
    upstreamController.abort(reason);
    cancellation = cancelMcpResponseStream(input.bridge, input.request, streamId, reader.cancel(reason))
      .finally(() => {
        releaseReaderQuietly(reader);
        if (closeResponse) closePublic();
      });
    input.ctx.waitUntil(cancellation);
    return true;
  };
  const abort = () => cancel(input.request.signal.reason ?? "client request aborted");
  input.request.signal.removeEventListener("abort", earlyAbort);
  input.request.signal.addEventListener("abort", abort, { once: true });
  if (earlyAbortReason !== undefined) cancel(earlyAbortReason);

  const body = new ReadableStream<Uint8Array>({
    start(target) {
      publicTarget = target;
      if (closed) {
        target.close();
        return;
      }
      heartbeat = setInterval(() => {
        if (closed || !canEmitHeartbeat || pending || target.desiredSize !== SSE_WINDOW_BYTES) return;
        try { target.enqueue(HEARTBEAT); }
        catch { cancel("public response stream closed"); }
      }, HEARTBEAT_MS);
      // Do not continue ticking behind a full public queue after upstream EOF.
      const stopHeartbeat = () => { if (heartbeat !== undefined) clearInterval(heartbeat); };
      void reader.closed.then(stopHeartbeat, stopHeartbeat);
    },
    async pull(target) {
      if (closed) return;
      try {
        if (!pending) {
          const chunk = await reader.read();
          if (closed) return;
          if (chunk.done) {
            releaseReaderQuietly(reader);
            if (finish()) target.close();
            return;
          }
          if (!(chunk.value instanceof Uint8Array)) throw new Error("Expected an SSE byte stream");
          pending = chunk.value;
        }
        const available = target.desiredSize ?? 0;
        if (available <= 0) return;
        const next = windowChunk(pending, available);
        pending = pending.byteLength > available ? pending.subarray(available) : undefined;
        if (!next.byteLength) return;
        // Include the preceding chunk's suffix for split LF or CRLF delimiters.
        for (let i = Math.max(0, next.length - 4); i < next.length; i++) tail = (tail << 8) | next[i]!;
        canEmitHeartbeat = (tail & 0xffff) === 0x0a0a || tail === 0x0d0a0d0a;
        target.enqueue(next);
      } catch (error) {
        if (cancel(error, false)) target.error(error);
      }
    },
    cancel(reason) { cancel(reason); return cancellation; },
  }, SSE_QUEUE);
  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: new Headers(upstream.headers),
  });
}

function releaseReaderQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try { reader.releaseLock(); } catch { /* The reader may already be released by cancellation cleanup. */ }
}
const CANCEL_CONTROL_TIMEOUT_MS = Number(relayContract.streamCancelTimeoutMs);

export async function cancelMcpResponseStream(
  bridge: BridgeFetcher, request: Request, streamId: string, closingReader?: Promise<void>,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  try {
    const control = new Request(request.url, { method: "POST" });
    // Reader cleanup and private delivery share one deadline. A stalled
    // upstream cancel must not pin the public response or its waitUntil.
    const pending = Promise.allSettled([
      closingReader,
      Promise.resolve().then(() => bridge.fetch(withProxyHeaders(control, "cancel", streamId, controller.signal))),
    ]);
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        controller.abort("private stream cancellation settlement timed out");
        resolve();
      }, CANCEL_CONTROL_TIMEOUT_MS);
    });
    await Promise.race([pending, deadline]);
  } catch {
    // The daemon call retains its bounded operation timeout if cancellation delivery fails.
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export const MCP_STREAM_PROXY_MODE_HEADER = "x-machine-bridge-internal-mcp-stream-mode";

export const MCP_STREAM_PROXY_ID_HEADER = "x-machine-bridge-internal-mcp-stream-id";

const STREAM_ID_PATTERN = /^stream_[A-Za-z0-9_-]{43}$/;

export type StreamProxyMode = "direct" | "cancel" | "";

export type BridgeFetcher = { fetch(request: Request): Promise<Response> };

export type StreamExecutionContext = { waitUntil(promise: Promise<unknown>): void };

export function sanitizeBridgeRequest(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete(MCP_STREAM_PROXY_MODE_HEADER);
  headers.delete(MCP_STREAM_PROXY_ID_HEADER);
  return new Request(request, { headers });
}

export function mcpStreamProxyMode(request: Pick<Request, "headers">): StreamProxyMode {
  const value = request.headers.get(MCP_STREAM_PROXY_MODE_HEADER)?.trim().toLowerCase() ?? "";
  return value === "direct" || value === "cancel" ? value : "";
}

export function mcpStreamProxyId(request: Pick<Request, "headers">): string {
  const value = request.headers.get(MCP_STREAM_PROXY_ID_HEADER)?.trim() ?? "";
  return STREAM_ID_PATTERN.test(value) ? value : "";
}

export function mcpStreamRequestKey(streamId: string): string | undefined {
  return STREAM_ID_PATTERN.test(streamId) ? `stream:${streamId}` : undefined;
}

export function withProxyHeaders(
  request: Request,
  mode: Exclude<StreamProxyMode, "">,
  streamId = "",
  signal?: AbortSignal,
): Request {
  const sanitized = sanitizeBridgeRequest(request);
  const headers = new Headers(sanitized.headers);
  headers.set(MCP_STREAM_PROXY_MODE_HEADER, mode);
  if (streamId) {
    if (!STREAM_ID_PATTERN.test(streamId)) throw new Error("invalid MCP internal stream id");
    headers.set(MCP_STREAM_PROXY_ID_HEADER, streamId);
  }
  return new Request(sanitized, {
    method: mode === "cancel" ? "POST" : sanitized.method,
    headers,
    signal: signal ?? sanitized.signal,
  });
}
