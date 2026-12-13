import nodeAssert from "node:assert/strict";
import { mock } from "node:test";
import { SseFrames, SSE_WINDOW_BYTES } from "../src/worker/mcp/sse-frames.ts";
import { createStreamedToolResponse } from "../src/worker/mcp/response-stream.ts";
import { McpRequestCancellationRegistry } from "../src/worker/mcp/request-cancellation.ts";
import { MCP_PROTOCOL_VERSION } from "../src/shared/mcp-protocol.mjs";
import { jsonRpcResponseStream } from "../src/worker/mcp/response-stream.ts";
import relayContract from "../src/shared/relay-contract.json" with { type: "json" };
import { acceptsEventStream } from "../src/worker/mcp/http-contract.ts";
import { proxyMcpResponseStream } from "../src/worker/mcp/response-proxy.ts";
import {
  MCP_STREAM_PROXY_ID_HEADER,
  MCP_STREAM_PROXY_MODE_HEADER,
  mcpStreamRequestKey,
  mcpStreamProxyId,
  mcpStreamProxyMode,
  sanitizeBridgeRequest,
  withProxyHeaders,
} from "../src/worker/mcp/response-proxy.ts";

testSynchronousPull();
await testSlowReaderBudgets();
await testBoundedReaderSettlement();
await testBoundedBackingBuffers();
await testJsonRpcStreamSettlement();
await testJsonRpcStreamProgress();
await testProductionProgressEnvelope();
await testPublicReaderCancellation();
await testRequestSignalCancellation();
await testAlreadyAbortedRequest();
await testRequestAbortWaitsForPrivateSettlement();
await testRequestAbortBoundsStalledPrivateSettlement();
await testEarlyRequestAbort();
await testNonStreamPassthrough();
await testUpstreamCompletion();
await testUpstreamFailure();
await testCancellationDeliveryFailure();
await testEligibility();
await testHeartbeatFrameBoundarySafety();
await testSplitHeartbeatTicks();
testAcceptNegotiation();
testStreamProxyContractEdges();
console.log("MCP response proxy test ok");

// workerd can call pull() from enqueue(), before the enclosing start() returns.
function testSynchronousPull() {
  let frames;
  let pulling = false;
  const observed = [];
  frames = new SseFrames({
    desiredSize: SSE_WINDOW_BYTES,
    enqueue(chunk) {
      nodeAssert(frames, "first SSE frame emitted before the pull handler owned its queue");
      observed.push(JSON.parse(new TextDecoder().decode(chunk).split("data: ")[1]).phase);
      if (pulling) return;
      pulling = true;
      try { frames.drain(); } finally { pulling = false; }
    },
    close() { observed.push("closed"); },
  }, [{ phase: "ack" }, { phase: "initial" }]);
  frames.drain();
  frames.progress({ phase: "progress" });
  frames.finish({ phase: "terminal" });
  nodeAssert.deepEqual(observed, ["ack", "initial", "progress", "terminal", "closed"]);
}

async function testSlowReaderBudgets() {
  let pulls = 0;
  const frames = 96;
  const chunk = new TextEncoder().encode("data: " + "测".repeat(4096) + "\n\n");
  const response = await proxyMcpResponseStream({
    request: currentRequest(), ctx: { waitUntil() { throw new Error("normal completion was cancelled"); } },
    bridge: { async fetch() {
      return new Response(new ReadableStream({
        pull(controller) {
          pulls++;
          controller.enqueue(chunk);
          if (pulls === frames) controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    } },
  });
  await new Promise((resolve) => { setImmediate(resolve); });
  nodeAssert(pulls <= 8, "slow reader drained " + pulls + " frames from the upstream");
  nodeAssert.equal((await response.arrayBuffer()).byteLength, frames * chunk.length);

  const deferred = Promise.withResolvers();
  let progress;
  const rpc = jsonRpcResponseStream(deferred.promise, {
    onCancel() { throw new Error("unexpected cancellation"); }, onError: () => ({}),
    onProgress(emit) { progress = emit; },
  });
  for (let i = 1; i <= 300; i++) progress({ method: "notifications/progress", params: { progress: i, message: "x".repeat(4096) } });
  const terminal = "终".repeat(80000);
  deferred.resolve({ id: 1, result: { terminal } });
  const wire = await rpc.text();
  nodeAssert((wire.match(/notifications\/progress/g) ?? []).length < 20, "slow reader accumulated unbounded progress");
  nodeAssert(wire.endsWith(JSON.stringify({ id: 1, result: { terminal } }) + "\n\n"), "terminal data lost");
}

async function testBoundedReaderSettlement() {
  const controller = new AbortController();
  const retained = [];
  const requests = [];
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const response = await proxyMcpResponseStream({
      request: currentRequest(controller.signal),
      ctx: { waitUntil(promise) { retained.push(promise); } },
      bridge: { async fetch(request) {
        requests.push(request);
        if (mcpStreamProxyMode(request) === "cancel") return new Response(null, { status: 202 });
        return new Response(new ReadableStream({ cancel: () => new Promise(() => {}) }),
          { headers: { "content-type": "text/event-stream" } });
      } },
    });
    let closed = false;
    const done = response.body.getReader().read().then((event) => { closed = event.done; });
    controller.abort("reader cleanup is stalled");
    mock.timers.tick(Number(relayContract.streamCancelTimeoutMs));
    await new Promise((resolve) => { setImmediate(resolve); });
    nodeAssert(closed, "unsettled upstream reader held private cancellation open");
    await Promise.all([done, ...retained]);
    assertCancellationPair(requests, "stalled reader cancellation");
  } finally { mock.timers.reset(); }
}

async function testBoundedBackingBuffers() {
  const { SSE_WINDOW_BYTES } = await import("../src/worker/mcp/sse-frames.ts");
  const payload = "x".repeat(3 * SSE_WINDOW_BYTES + 1);
  const rpc = jsonRpcResponseStream(Promise.resolve({ result: payload }), {
    onCancel() { throw new Error("unexpected cancellation"); }, onError: () => ({}),
  });
  const streaming = await proxyMcpResponseStream({
    request: currentRequest(), ctx: { waitUntil() { throw new Error("unexpected cancellation"); } },
    bridge: { async fetch() {
      return new Response(new TextEncoder().encode(payload), { headers: { "content-type": "text/event-stream" } });
    } },
  });
  for (const response of [rpc, streaming]) {
    const reader = response.body.getReader();
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      nodeAssert(value.buffer.byteLength <= SSE_WINDOW_BYTES, "queued slice retained an entire oversized buffer");
      bytes += value.byteLength;
    }
    nodeAssert(bytes >= payload.length);
  }
}

async function testJsonRpcStreamSettlement() {
  const readWithDeadline = async (reader) => {
    let timer;
    try {
      return await Promise.race([reader.read(), new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("JSON-RPC stream settlement timed out")), 1000);
      })]);
    } finally { clearTimeout(timer); }
  };
  const cases = [
    [() => Promise.resolve({ result: true }), () => ({ error: { code: -32603 } }), { result: true }],
    [() => Promise.reject(new Error("private failure")), () => ({ error: { code: -32603, message: "internal error" } }), { error: { code: -32603, message: "internal error" } }],
    [() => Promise.resolve({ result: 1n }), () => ({}), null],
    [() => { const circular = {}; circular.self = circular; return Promise.resolve(circular); }, () => ({}), null],
    [() => Promise.reject(new Error("private failure")), () => { throw new Error("private projection failure"); }, null],
    [() => Promise.reject(new Error("private failure")), () => ({ error: 1n }), null],
  ];
  for (const [result, onError, expected] of cases) {
    let cancelled = 0;
    const response = jsonRpcResponseStream(result(), { onError, onCancel() { cancelled += 1; } });
    const reader = response.body.getReader();
    try {
      assert(new TextDecoder().decode((await readWithDeadline(reader)).value) === ": connected\n\n",
        "JSON-RPC stream lost its opening frame");
      if (expected === null) {
        await nodeAssert.rejects(readWithDeadline(reader), error => error.message === "JSON-RPC response stream failed",
          "serialization or error projection failure retained a stream or disclosed private error text");
      } else {
        assert(new TextDecoder().decode((await readWithDeadline(reader)).value) === "event: message\ndata: " + JSON.stringify(expected) + "\n\n",
          "JSON-RPC stream changed the result or projected error");
        assert((await readWithDeadline(reader)).done === true, "JSON-RPC response completion left its stream open");
      }
      assert(cancelled === 0, "settled JSON-RPC response replayed client cancellation");
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  let resolveResult, errorProjections = 0, cancellations = 0;
  const result = new Promise(resolve => { resolveResult = resolve; });
  const response = jsonRpcResponseStream(result, {
    onCancel() { cancellations += 1; },
    onError() { errorProjections += 1; return {}; },
  });
  const reader = response.body.getReader();
  try {
    await readWithDeadline(reader);
    await reader.cancel();
    resolveResult({ result: 1n });
    await Promise.resolve();
    assert(cancellations === 1 && errorProjections === 0, "client cancellation leaked late JSON-RPC result handling");
  } finally { reader.releaseLock(); }
}

async function testJsonRpcStreamProgress() {
  let emitProgress;
  const result = new Promise((resolve) => {
    setTimeout(() => resolve({ jsonrpc: "2.0", id: 1, result: { success: true } }), 20);
  });
  const response = jsonRpcResponseStream(result, {
    onError: () => ({}),
    onCancel: () => {},
    onProgress: (emit) => { emitProgress = emit; },
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  const readPromise = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      frames.push(decoder.decode(value));
    }
  })();
  emitProgress?.({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "tok-1", progress: 50 } });
  await readPromise;
  assert(frames.some((f) => /notifications\/progress/.test(f) && /"progress":50/.test(f)), "progress frame omitted");
  assert(frames.some((f) => /"success":true/.test(f)), "terminal result omitted");
}

async function testPublicReaderCancellation() {
  const fixture = proxyFixture();
  const response = await proxyMcpResponseStream(fixture.input);
  assert(response?.status === 200, "eligible MCP response was not proxied");
  const reader = response.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert(first === ": upstream\n\n", "proxied stream lost its first upstream frame");
  await reader.cancel("consumer closed response");
  await fixture.settle();
  assertCancellationPair(fixture.requests, "reader cancellation");
}

async function testProductionProgressEnvelope() {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    for (const token of ["synthetic-progress", 0, undefined]) {
      let finish;
      const pending = new Promise((resolve) => { finish = resolve; });
      const terminal = { jsonrpc: "2.0", id: 71, result: { resultType: "complete", content: [] } };
      const response = createStreamedToolResponse({
        request: new Request("https://example.invalid/mcp", { method: "POST" }),
        body: { jsonrpc: "2.0", id: 71, method: "tools/call", params: { name: "read_file", arguments: {} } },
        base: "https://example.invalid", authorized: {}, progressToken: token,
        cancellations: new McpRequestCancellationRegistry(),
        dispatch: async () => { await pending; return { message: terminal }; },
        recordError() { throw new Error("progress dispatch failed"); },
      });
      const wire = response.text();
      await Promise.resolve();
      mock.timers.tick(1000);
      mock.timers.tick(2000);
      finish();
      const frames = (await wire).split("\n\n").filter((frame) => frame.startsWith("event: message\n"))
        .map((frame) => JSON.parse(frame.split("\ndata: ")[1]));
      nodeAssert.deepEqual(frames.at(-1), terminal);
      nodeAssert.equal(frames.length, token === undefined ? 1 : 3);
      for (const frame of frames.slice(0, -1)) {
        nodeAssert.equal(frame.jsonrpc, "2.0");
        nodeAssert.equal(frame.method, "notifications/progress");
        nodeAssert.equal(frame.params.progressToken, token);
        nodeAssert.equal(Object.hasOwn(frame, "id"), false);
      }
      if (token !== undefined) nodeAssert(frames[1].params.progress > frames[0].params.progress);
      mock.timers.tick(30000);
    }
    const controller = new AbortController();
    let signal;
    let finish;
    const pending = new Promise((resolve) => { finish = resolve; });
    const response = createStreamedToolResponse({
      request: new Request("https://example.invalid/mcp", { method: "POST", signal: controller.signal }),
      body: { jsonrpc: "2.0", id: 72, method: "tools/call", params: { name: "read_file" } },
      base: "https://example.invalid", authorized: {}, progressToken: "cancelled-progress",
      cancellations: new McpRequestCancellationRegistry(),
      dispatch: async (value) => { signal = value; await pending; return { message: { jsonrpc: "2.0", id: 72, result: {} } }; },
      recordError() {},
    });
    const reader = response.body.getReader();
    await reader.read();
    await Promise.resolve();
    await reader.cancel();
    nodeAssert.equal(signal.aborted, true);
    finish();
    await Promise.resolve();
    mock.timers.tick(30000);
    nodeAssert.equal((await reader.read()).done, true);
  } finally { mock.timers.reset(); }
}

async function testRequestSignalCancellation() {
  const controller = new AbortController();
  const fixture = proxyFixture(controller.signal);
  const response = await proxyMcpResponseStream(fixture.input);
  assert(response?.body, "request-signal fixture did not create a response body");
  controller.abort("request aborted");
  await fixture.settle();
  assertCancellationPair(fixture.requests, "request abort");
  const reader = response.body.getReader();
  const first = await reader.read();
  const terminal = first.done ? first : await reader.read();
  assert(terminal.done === true, "request abort left the public response stream open after queued data drained");
}

async function testAlreadyAbortedRequest() {
  const controller = new AbortController();
  controller.abort("request was already aborted");
  const fixture = proxyFixture(controller.signal);
  const response = await proxyMcpResponseStream(fixture.input);
  assert(response?.body, "already-aborted request did not create its bounded terminal response body");
  const reader = response.body.getReader();
  assert((await reader.read()).done === true,
    "already-aborted request exposed upstream response data after cancellation ownership was known");
  await fixture.settle();
  assertCancellationPair(fixture.requests, "already-aborted request");
}

async function testRequestAbortWaitsForPrivateSettlement() {
  const controller = new AbortController();
  const requests = [];
  const retained = [];
  let releaseCancel;
  const cancelSettled = new Promise((resolve) => { releaseCancel = resolve; });
  const response = await proxyMcpResponseStream({
    request: currentRequest(controller.signal),
    bridge: {
      async fetch(request) {
        requests.push(request);
        if (mcpStreamProxyMode(request) === "cancel") { await cancelSettled; return new Response(null, { status: 202 }); }
        return new Response(new ReadableStream({
          start(target) { target.enqueue(new TextEncoder().encode(": upstream\n\n")); },
        }), { headers: { "content-type": "text/event-stream" } });
      },
    },
    ctx: { waitUntil(promise) { retained.push(Promise.resolve(promise)); } },
  });
  const reader = response.body.getReader();
  await reader.read();
  const terminal = reader.read();
  controller.abort("request aborted during subscription");
  assert(await Promise.race([
    terminal.then(() => "closed"),
    new Promise((resolve) => { setTimeout(() => resolve("waiting"), 20); }),
  ]) === "waiting", "request abort exposed public stream closure before private Durable Object cancellation settled");
  releaseCancel();
  assert((await terminal).done === true, "private cancellation settlement did not close the public response stream");
  await Promise.all(retained);
  assertCancellationPair(requests, "request abort settlement ordering");
}

async function testRequestAbortBoundsStalledPrivateSettlement() {
  const controller = new AbortController();
  const retained = [];
  let cancelSignal = null;
  const response = await proxyMcpResponseStream({
    request: currentRequest(controller.signal),
    bridge: {
      async fetch(request) {
        if (mcpStreamProxyMode(request) === "cancel") {
          cancelSignal = request.signal;
          return await new Promise(() => {});
        }
        return new Response(new ReadableStream({
          start(target) { target.enqueue(new TextEncoder().encode(": upstream\n\n")); },
        }), { headers: { "content-type": "text/event-stream" } });
      },
    },
    ctx: { waitUntil(promise) { retained.push(Promise.resolve(promise)); } },
  });
  const reader = response.body.getReader();
  await reader.read();
  const started = Date.now();
  const terminal = reader.read();
  controller.abort("request aborted while private cancellation is stalled");
  assert((await terminal).done === true,
    "stalled private cancellation kept the public response stream open indefinitely");
  const elapsed = Date.now() - started;
  assert(elapsed >= Number(relayContract.streamCancelTimeoutMs) - 100
    && elapsed < Number(relayContract.streamCancelTimeoutMs) + 1500,
  "stalled private cancellation did not settle at the configured bounded deadline");
  assert(cancelSignal?.aborted === true, "stalled private cancellation did not abort its internal control request");
  await Promise.all(retained);
}

async function testEarlyRequestAbort() {
  const controller = new AbortController();
  const requests = [];
  const retained = [];
  let directStarted;
  const started = new Promise((resolve) => { directStarted = resolve; });
  const bridge = {
    async fetch(request) {
      requests.push(request);
      if (mcpStreamProxyMode(request) === "cancel") return new Response(null, { status: 202 });
      directStarted();
      return await new Promise((resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(new Error(String(request.signal.reason))), { once: true });
      });
    },
  };
  const pending = proxyMcpResponseStream({
    request: currentRequest(controller.signal),
    bridge,
    ctx: { waitUntil(promise) { retained.push(Promise.resolve(promise)); } },
  });
  await started;
  controller.abort("early request abort");
  await expectReject(pending, "early request abort");
  await Promise.all(retained);
  assertCancellationPair(requests, "early request abort");
}

async function testNonStreamPassthrough() {
  const requests = [];
  const bridge = {
    async fetch(request) {
      requests.push(request);
      return new Response(null, { status: 204, headers: { "x-current": "passthrough" } });
    },
  };
  const response = await proxyMcpResponseStream({
    request: currentRequest(), bridge, ctx: { waitUntil() { throw new Error("passthrough scheduled cancellation"); } },
  });
  assert(response?.status === 204 && response.headers.get("x-current") === "passthrough",
    "non-stream upstream response was not returned unchanged");
  assert(requests.length === 1 && mcpStreamProxyMode(requests[0]) === "direct",
    "non-stream upstream response created a cancellation request");

  const jsonResponse = await proxyMcpResponseStream({
    request: currentRequest(),
    bridge: { async fetch() { return Response.json({ ok: true }, { status: 202 }); } },
    ctx: { waitUntil() { throw new Error("JSON passthrough scheduled cancellation"); } },
  });
  assert(jsonResponse?.status === 202 && (await jsonResponse.json()).ok === true,
    "non-SSE response body was not passed through");
}

async function testUpstreamCompletion() {
  const requests = [];
  const response = await proxyMcpResponseStream({
    request: currentRequest(),
    bridge: {
      async fetch(request) {
        requests.push(request);
        return new Response(new ReadableStream({
          start(target) {
            target.enqueue(new TextEncoder().encode("data: complete\n\n"));
            target.close();
          },
        }), { headers: { "content-type": "text/event-stream" } });
      },
    },
    ctx: { waitUntil() { throw new Error("completed upstream scheduled cancellation"); } },
  });
  const reader = response.body.getReader();
  assert(new TextDecoder().decode((await reader.read()).value) === "data: complete\n\n",
    "completed upstream lost its terminal frame");
  assert((await reader.read()).done === true, "completed upstream left the public stream open");
  assert(requests.length === 1, "normal upstream completion issued a cancellation request");
}

async function testUpstreamFailure() {
  const requests = [];
  const retained = [];
  let failUpstream;
  const response = await proxyMcpResponseStream({
    request: currentRequest(),
    bridge: {
      async fetch(request) {
        requests.push(request);
        if (mcpStreamProxyMode(request) === "cancel") return new Response(null, { status: 202 });
        return new Response(new ReadableStream({
          start(target) {
            target.enqueue(new TextEncoder().encode("data: before-error\n\n"));
            failUpstream = (error) => target.error(error);
          },
        }), { headers: { "content-type": "text/event-stream" } });
      },
    },
    ctx: { waitUntil(promise) { retained.push(Promise.resolve(promise)); } },
  });
  const reader = response.body.getReader();
  assert(new TextDecoder().decode((await reader.read()).value) === "data: before-error\n\n",
    "upstream failure fixture lost the frame before the failure");
  failUpstream(new Error("synthetic upstream failure"));
  await expectReject(reader.read(), "synthetic upstream failure");
  await Promise.all(retained);
  assertCancellationPair(requests, "upstream stream failure");
}

async function testCancellationDeliveryFailure() {
  const fixture = proxyFixture(undefined, { cancelFails: true });
  const response = await proxyMcpResponseStream(fixture.input);
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel("consumer closed while control path unavailable");
  await fixture.settle();
  assertCancellationPair(fixture.requests, "failed cancellation delivery");
}

async function testEligibility() {
  const bridge = { async fetch() { throw new Error("ineligible request reached bridge"); } };
  const ctx = { waitUntil() {} };
  const missingVersion = new Request("https://example.test/mcp", {
    method: "POST", headers: { accept: "text/event-stream" }, body: "{}",
  });
  assert(await proxyMcpResponseStream({ request: missingVersion, bridge, ctx }) === null,
    "request without the current protocol version entered stream proxying");
  const obsoleteProtocolRequest = new Request("https://example.test/mcp", {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
    body: "{}",
  });
  assert(await proxyMcpResponseStream({ request: obsoleteProtocolRequest, bridge, ctx }) === null,
    "obsolete protocol request entered the 2026 response stream proxy");
  const jsonOnly = currentRequest(undefined, "application/json");
  assert(await proxyMcpResponseStream({ request: jsonOnly, bridge, ctx }) === null,
    "JSON-only request entered stream proxying");
  const wrongMethod = new Request("https://example.test/mcp", {
    method: "GET",
    headers: { accept: "text/event-stream", "MCP-Protocol-Version": MCP_PROTOCOL_VERSION },
  });
  assert(await proxyMcpResponseStream({ request: wrongMethod, bridge, ctx }) === null,
    "non-POST request entered stream proxying");
}

function testAcceptNegotiation() {
  const accepts = (value) => acceptsEventStream({ headers: new Headers(value === undefined ? {} : { accept: value }) });
  assert(!accepts(undefined), "missing Accept unexpectedly selected SSE");
  assert(!accepts("application/json"), "JSON-only Accept unexpectedly selected SSE");
  assert(accepts("text/event-stream"), "plain SSE Accept was rejected");
  assert(accepts("application/json, TEXT/EVENT-STREAM; charset=utf-8"), "case-insensitive parameterized SSE Accept was rejected");
  assert(!accepts("text/event-stream; q=0"), "q=0 SSE Accept was treated as acceptable");
  assert(!accepts("text/event-stream; q=bogus"), "invalid SSE quality was treated as acceptable");
  assert(accepts("application/json; q=1, text/event-stream; q=0.1"), "positive SSE quality was rejected");
}

function testStreamProxyContractEdges() {
  const callerId = `stream_${"C".repeat(43)}`;
  const source = currentRequest(undefined);
  const sanitized = sanitizeBridgeRequest(source);
  assert(sanitized.headers.get(MCP_STREAM_PROXY_MODE_HEADER) === null
    && sanitized.headers.get(MCP_STREAM_PROXY_ID_HEADER) === null,
  "stream proxy sanitization retained caller-supplied internal control headers");

  assert(mcpStreamProxyMode({ headers: new Headers({ [MCP_STREAM_PROXY_MODE_HEADER]: " DIRECT " }) }) === "direct"
    && mcpStreamProxyMode({ headers: new Headers({ [MCP_STREAM_PROXY_MODE_HEADER]: "unexpected" }) }) === "",
  "stream proxy mode normalization accepted or rejected the wrong internal mode");
  assert(mcpStreamProxyId({ headers: new Headers({ [MCP_STREAM_PROXY_ID_HEADER]: callerId }) }) === callerId
    && mcpStreamProxyId({ headers: new Headers({ [MCP_STREAM_PROXY_ID_HEADER]: "stream_short" }) }) === "",
  "stream proxy id validation accepted or rejected the wrong capability shape");
  assert(mcpStreamRequestKey(callerId) === `stream:${callerId}` && mcpStreamRequestKey("stream_short") === undefined,
    "stream request-key projection lost its validated capability boundary");

  const directWithoutId = withProxyHeaders(currentRequest(undefined), "direct");
  assert(directWithoutId.method === "POST" && mcpStreamProxyMode(directWithoutId) === "direct"
    && mcpStreamProxyId(directWithoutId) === "",
  "direct proxy without a stream capability retained caller control state");
  const cancel = withProxyHeaders(currentRequest(undefined), "cancel", callerId);
  assert(cancel.method === "POST" && mcpStreamProxyMode(cancel) === "cancel" && mcpStreamProxyId(cancel) === callerId,
    "cancel proxy did not force the private POST control contract");
  let invalidIdRejected = false;
  try { withProxyHeaders(currentRequest(undefined), "direct", "stream_short"); }
  catch (error) { invalidIdRejected = String(error?.message || "").includes("invalid MCP internal stream id"); }
  assert(invalidIdRejected, "proxy headers accepted an invalid internal stream capability");
}

function proxyFixture(signal, options = {}) {
  const requests = [];
  const retained = [];
  const bridge = {
    async fetch(request) {
      requests.push(request);
      const mode = mcpStreamProxyMode(request);
      if (mode === "cancel") {
        if (options.cancelFails) throw new Error("synthetic cancellation transport failure");
        return new Response(null, { status: 202 });
      }
      assert(mode === "direct", `unexpected internal proxy mode: ${mode}`);
      const body = new ReadableStream({
        start(target) { target.enqueue(new TextEncoder().encode(": upstream\n\n")); },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
    },
  };
  const input = {
    request: currentRequest(signal),
    bridge,
    ctx: { waitUntil(promise) { retained.push(Promise.resolve(promise)); } },
  };
  return { input, requests, async settle() { await Promise.all(retained); await Promise.resolve(); } };
}

async function testHeartbeatFrameBoundarySafety() {
  const encoder = new TextEncoder();
  const response = await proxyMcpResponseStream({
    request: currentRequest(),
    bridge: {
      async fetch(request) {
        if (mcpStreamProxyMode(request) === "cancel") return new Response(null, { status: 202 });
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(": connected\n\n"));
            setTimeout(() => {
              controller.enqueue(encoder.encode('event: message\ndata: {"jsonrpc":"2.0",'));
            }, 10);
            setTimeout(() => {
              controller.enqueue(encoder.encode('"id":1,"result":{"ok":true}}\n\n'));
              controller.close();
            }, 30);
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      },
    },
    ctx: { waitUntil() {} },
  });

  assert(response !== null, "proxy did not accept event-stream request");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let fullOutput = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    fullOutput += decoder.decode(chunk.value);
  }
  assert(!/\{"jsonrpc":"2\.0",: heartbeat/.test(fullOutput), "heartbeat interleaved with an incomplete SSE message chunk");
  assert(/\{"jsonrpc":"2\.0","id":1,"result":\{"ok":true\}\}/.test(fullOutput), "reconstituted SSE message was corrupted");
}

async function testSplitHeartbeatTicks() {
  const encoder = new TextEncoder(), decoder = new TextDecoder();
  const tick = () => mock.timers.tick(Number(relayContract.streamHeartbeatMs));
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    let upstream;
    const response = await proxyMcpResponseStream({
      request: currentRequest(), ctx: { waitUntil() {} },
      bridge: { async fetch(request) {
        if (mcpStreamProxyMode(request) === "cancel") return new Response(null, { status: 202 });
        return new Response(new ReadableStream({ start(controller) { upstream = controller; } }),
          { headers: { "content-type": "text/event-stream" } });
      } },
    });
    const reader = response.body.getReader();
    for (const fragment of ["data: first", " rest\r\n\r", "\n"]) {
      const next = reader.read();
      if (fragment !== "data: first") tick();
      upstream.enqueue(encoder.encode(fragment));
      nodeAssert.equal(decoder.decode((await next).value), fragment, "heartbeat inserted inside a split SSE frame");
    }
    tick();
    tick();
    nodeAssert.equal(decoder.decode((await reader.read()).value), ": heartbeat\n\n");
    upstream.close();
    nodeAssert((await reader.read()).done, "queued redundant heartbeats for a slow client");
    tick();
  } finally { mock.timers.reset(); }
}

function currentRequest(signal, accept = "application/json, text/event-stream") {
  return new Request("https://example.test/mcp", {
    method: "POST",
    signal,
    headers: {
      accept,
      "content-type": "application/json",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
      Authorization: "Bearer public-secret",
      DPoP: "public-proof",
      [MCP_STREAM_PROXY_MODE_HEADER]: "cancel",
      [MCP_STREAM_PROXY_ID_HEADER]: `stream_${"S".repeat(43)}`,
    },
    body: "{}",
  });
}

function assertCancellationPair(requests, label) {
  assert(requests.length === 2, `${label} did not issue exactly one direct and one cancel request`);
  const [direct, cancel] = requests;
  assert(mcpStreamProxyMode(direct) === "direct", `${label} lost the direct internal mode`);
  assert(mcpStreamProxyMode(cancel) === "cancel", `${label} lost the cancel internal mode`);
  const streamId = mcpStreamProxyId(direct);
  assert(/^stream_[A-Za-z0-9_-]{43}$/.test(streamId), `${label} did not mint a bounded stream capability`);
  assert(streamId !== `stream_${"S".repeat(43)}`, `${label} trusted a caller-supplied internal stream capability`);
  assert(mcpStreamProxyId(cancel) === streamId, `${label} did not bind cancellation to the direct stream capability`);
  assert(direct.headers.get("authorization") === "Bearer public-secret", `${label} stripped authorization from the direct request`);
  assert(cancel.headers.get("authorization") === null && cancel.headers.get("dpop") === null,
    `${label} copied public credentials into the private cancellation control`);
}

async function expectReject(promise, text) {
  try { await promise; }
  catch (error) {
    if (String(error?.message || error).includes(text)) return;
    throw error;
  }
  throw new Error(`expected rejection containing: ${text}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
