import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { PolicyGate, policyProfile } from "../src/local/core/policy.mjs";
import { taskToolResult } from "../src/local/transport/stdio-task-projection.mjs";
import * as stdio from "../src/local/cli/stdio.mjs";

const nextTurn = () => new Promise((resolve) => { setImmediate(resolve); });
const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const response = (id, structuredContent, isError = false) => ({
  id, jsonrpc: "2.0", result: { resultType: "complete", isError, content: [], structuredContent },
});

export async function testStdioPressure() {
  const lines = [];
  const writer = stdio.createBoundedStdioWriter({
    inputStream: new PassThrough(), maxQueuedBytes: 512, reserveBytes: 512,
    outputStream: new Writable({ write(chunk, _, cb) { lines.push(String(chunk)); cb(); } }),
  });
  const jobId = "job_" + "a".repeat(64);
  const session = "proc_" + "s".repeat(32);
  const privateValue = "private sentinel".repeat(200);
  await writer.send(response(10, { accepted: true, job_id: jobId, status: "running",
    recovery_key: privateValue, control_key: privateValue, name: privateValue }), { tool: "start_job" });
  await writer.send(response(11, { error: { message: privateValue, details: {
    effect_settlement: "unknown", side_effects_started: "unknown", output_session_id: session, job_id: jobId,
  } } }, true), { tool: "run_process" });
  await writer.send(response(12, { error: { message: privateValue, details: {
    effect_settlement: "applied", side_effects_started: true, job_id: jobId,
  } } }, true), { tool: "browser_action" });
  await writer.send(response(13, { accepted: true, job_id: privateValue, status: privateValue }), { tool: "start_job" });
  await writer.send(response(14, { job_id: jobId, status: "cleaning", name: privateValue,
    main_outcome: "succeeded", cancellation_outcome: "too_late", cancellation_requested: false }), { tool: "cancel_job" });
  await writer.waitForPendingWrites();
  assert.equal(lines.length, 5);
  const [job, processError, applied, invalid, late] = lines.map((line) => {
    assert(Buffer.byteLength(line) <= 512);
    assert.doesNotMatch(line, /sentinel/);
    const { error } = JSON.parse(line);
    assert.equal(error.code, -31901, "ordinary queue error hid the tool's settlement");
    assert.equal(error.data.retryable, false);
    assert.match(error.message, /do not repeat/i);
    return error.data;
  });
  assert.equal(late.main_outcome, "succeeded");
  assert.equal(late.cancellation_outcome, "too_late");
  assert.equal(late.cancellation_requested, false);
  assert.equal(job.job_id, jobId);
  assert.equal(job.status, "running");
  assert.equal(job.accepted, true);
  assert.equal(job.tool_outcome, "returned");
  assert.equal(processError.tool_outcome, "error");
  assert.equal(processError.effect_settlement, "unknown");
  assert.equal(processError.output_session_id, session);
  assert.equal(processError.job_id, undefined);
  assert.equal(applied.effect_settlement, "applied");
  assert.equal(applied.job_id, undefined);
  assert.equal(invalid.job_id, undefined);
  assert.equal(invalid.status, undefined);
  for (const mode of ["error", "close", "no-drain", "no-callback"]) {
    const inputStream = new PassThrough();
    const out = new Writable({ highWaterMark: 1, write() {} });
    if (mode === "no-drain") out.write = (_, callback) => { callback(); return false; };
    let failed = 0;
    const blocking = stdio.createBoundedStdioWriter({
      inputStream, outputStream: out, flushTimeoutMs: 20, writeTimeoutMs: 200,
      onFailure() { failed++; },
    });
    const writes = [blocking.send(response(20, {})), blocking.send(response(21, {}))];
    await nextTurn();
    if (mode === "error") out.emit("error", new Error("synthetic"));
    if (mode === "close") out.emit("close");
    const watchdog = AbortSignal.timeout(1000);
    await Promise.race([blocking.waitForPendingWrites(), new Promise((_, reject) => {
      watchdog.addEventListener("abort", () => reject(new Error("stdio final flush did not settle")), { once: true });
    })]);
    await Promise.all(writes);
    assert(inputStream.destroyed && blocking.outputFailed && failed === 1 && blocking.queuedBytes === 0);
    for (const event of ["drain", "close", "error"]) assert.equal(out.listenerCount(event), 0, "writer listener retained: " + event);
  }
}

export async function testStdioDelivery() {
  const input = new PassThrough();
  const records = [];
  const calls = [];
  const cancelled = [];
  let stopped = 0;
  const runtime = {
    policyGate: new PolicyGate(policyProfile("full")),
    executeTool(name, args, { callId }) {
      const call = { ...Promise.withResolvers(), name, args, callId };
      calls.push(call);
      return call.promise;
    },
    cancelCall(callId) { cancelled.push(callId); },
    async stop() { stopped++; },
  };
  let release;
  const out = new Writable({ highWaterMark: 1, write(chunk, _, cb) {
    records.push(JSON.parse(String(chunk)));
    if (!release) release = cb;
    else cb();
  } });
  const done = stdio.serveStdio({ runtime, inputStream: input, outputStream: out });
  const request = (id, method, params = {}) => input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: { _meta: meta, ...params } }) + "\n");
  const call = (id) => request(id, "tools/call", { name: "server_info", _meta: { ...meta, progressToken: "progress-" + id } });
  const cancel = (requestId, extra = {}) => input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId }, ...extra }) + "\n");
  request(0, "server/discover");
  await nextTurn();
  assert.equal(records[0].id, 0);
  cancel(0); // The line has already crossed stream.write.
  call(1);
  call("1");
  request(2, "resources/read", { uri: "diff://workspace/unstaged" });
  await nextTurn();
  cancel("unknown");
  cancel(1, { id: 70 });
  cancel(1, { params: { requestId: 1, reason: 42 } });
  cancel(1.5);
  assert.deepEqual(cancelled, [], "malformed or stale cancellation stopped an unrelated request");
  await new Promise((resolve) => { setTimeout(resolve, 1100); }); // queue real progress behind the blocked first line
  cancel(1);
  cancel(2);
  call(1); // ID reuse while the old operation still has to settle
  await nextTurn();
  assert.equal(calls.length, 4);
  assert.deepEqual(cancelled, [calls[0].callId, calls[2].callId]);
  calls[0].reject(new Error("late error"));
  calls[1].resolve({ marker: "string id" });
  calls[2].resolve({ marker: "hidden diff" });
  calls[3].resolve({ marker: "new generation" });
  await nextTurn();
  call(3);
  await nextTurn();
  calls[4].resolve({ marker: "committed" });
  await nextTurn();
  cancel(3); // committed locally, still queued
  assert.equal(cancelled.length, 2, "cancellation rewound a settled runtime call");
  release();
  await nextTurn();
  input.end();
  await done;
  assert.equal(stopped, 1);
  assert.equal(records.filter((item) => item.id === 1).length, 1);
  assert.equal(records.find((item) => item.id === 1).result.structuredContent.marker, "new generation");
  assert.equal(records.find((item) => item.id === "1").result.structuredContent.marker, "string id");
  assert(!records.some((item) => item.id === 2 || item.id === 3));
  assert.equal(records.filter((item) => item.method === "notifications/progress").length, 1);
  assert.equal(taskToolResult({ status: "recovered" }, {}).isError, true);
  assert.equal(taskToolResult({ status: "succeeded", result_persisted: false }, {}).isError, true);

  for (const mode of ["eof", "input-error", "output-close"]) {
    const source = new PassThrough();
    const sink = new Writable({ highWaterMark: 1, write() {} });
    const completion = stdio.serveStdio({ runtime, logger: {}, inputStream: source, outputStream: sink, flushTimeoutMs: 20 });
    source.write(JSON.stringify({ jsonrpc: "2.0", method: "server/discover", params: { _meta: meta }, id: 1 }) + "\n");
    await nextTurn();
    if (mode === "input-error") source.destroy(new Error("input failure"));
    else if (mode === "output-close") sink.destroy();
    else source.end();
    if (mode === "input-error") await assert.rejects(completion, /input failure/);
    else await completion;
    assert.equal(sink.listenerCount("drain") + sink.listenerCount("error") + source.listenerCount("data"), 0);
  }
  assert.equal(stopped, 4);
  const source = new PassThrough();
  const output = new PassThrough();
  const abandoned = stdio.serveStdio({ runtime, logger: {}, inputStream: source, outputStream: output, flushTimeoutMs: 25 });
  source.end(JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { _meta: meta, name: "server_info" }, id: 9 }) + "\n");
  let guard;
  try {
    const ended = await Promise.race([abandoned.then(() => true), new Promise((resolve) => { guard = setTimeout(() => resolve(false), 500); })]);
    assert(ended && stopped === 5, "a non-cooperative call prevented runtime cleanup on EOF");
    calls.at(-1).resolve({ marker: "late result" });
    await nextTurn();
    assert.equal(output.readableLength, 0);
  } finally { clearTimeout(guard); }
}
