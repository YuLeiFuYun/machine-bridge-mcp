import { MANAGED_JOB_MAIN_OUTCOMES, isMcpTaskJobId, taskStatusForJob } from "../../shared/mcp-task-contract.mjs";

const MAX_QUEUED_MESSAGES = 1024;
const MAX_RECEIPT_BYTES = 1024;
const JOB_TOOLS = new Set(["start_job", "stage_job", "read_job", "cancel_job"]);
const PROCESS_TOOLS = new Set(["run_process", "exec_command", "run_local_command", "start_process", "read_process", "write_process", "kill_process"]);

// Derive only from this call's public projection. Never reopen job state or
// salvage arbitrary fields from a tool payload when normal delivery fails.
function omittedToolResponse(message, tool, rpcError) {
  const result = message.result;
  const value = result.isError ? result.structuredContent?.error?.details : result.structuredContent;
  const data = { tool_outcome: result.isError ? "error" : "returned", retryable: false };
  if ([true, false, "unknown"].includes(value?.side_effects_started)) data.side_effects_started = value.side_effects_started;
  if (["unknown", "pending", "applied"].includes(value?.effect_settlement)) data.effect_settlement = value.effect_settlement;
  if (JOB_TOOLS.has(tool) && isMcpTaskJobId(value?.job_id)) {
    data.job_id = value.job_id;
    if (MANAGED_JOB_MAIN_OUTCOMES.has(value.main_outcome)) data.main_outcome = value.main_outcome;
    if (tool === "cancel_job" && ["requested", "cancelled", "too_late", "already_finished"].includes(value.cancellation_outcome)) {
      data.cancellation_outcome = value.cancellation_outcome;
    }
    if (value.status === "staged" || taskStatusForJob(value)) data.status = value.status;
    for (const key of ["accepted", "execution_started", "result_persisted", "cancellation_requested"]) {
      if (typeof value[key] === "boolean") data[key] = value[key];
    }
  }
  if (PROCESS_TOOLS.has(tool)) {
    for (const key of ["session_id", "output_session_id"]) {
      const id = value?.[key];
      if (typeof id === "string" && /^proc_[A-Za-z0-9_-]{32}$/.test(id)) data[key] = id;
    }
  }
  return rpcError(message.id, -31901, "Tool response omitted after execution. Inspect state; do not repeat the operation.", data);
}

export function createStdioOutput({
  inputStream, outputStream, maxQueuedBytes, reserveBytes, rpcError,
  writeTimeoutMs = 30_000, flushTimeoutMs = 5_000,
  onOverload = () => {}, onFailure = () => {},
}) {
  if (!inputStream || !outputStream || !Number.isSafeInteger(maxQueuedBytes) || maxQueuedBytes < 1
    || !Number.isSafeInteger(reserveBytes) || reserveBytes < 0 || !Number.isSafeInteger(maxQueuedBytes + reserveBytes)
    || ![writeTimeoutMs, flushTimeoutMs].every((ms) => Number.isSafeInteger(ms) && ms > 0 && ms <= 2_147_483_647)) {
    throw new TypeError("stdio writer requires streams, bounded timeouts and a positive integer queue limit");
  }
  let queuedBytes = 0;
  let count = 0;
  let overloaded = false;
  let outputFailed = false;
  let closed = false;
  let tail = Promise.resolve();
  const controller = new AbortController();
  const shutdown = () => {
    controller.abort();
    inputStream.destroy?.();
  };
  const handleFailure = (error) => {
    if (outputFailed || overloaded) return;
    outputFailed = true;
    try { onFailure(error); } catch { /* Diagnostics cannot prevent shutdown. */ }
    shutdown();
    outputStream.destroy?.();
  };
  const onClose = () => handleFailure(new Error("stdio output closed"));
  outputStream.on("error", handleFailure);
  outputStream.on("close", onClose);

  const enqueue = (line, bytes, scope, final) => {
    queuedBytes += bytes;
    count++;
    if (queuedBytes >= maxQueuedBytes * 0.75 || count >= MAX_QUEUED_MESSAGES / 2) inputStream.pause?.();
    // The scope belongs to one generation of a request ID. Crossing write()
    // is the last point where the transport can suppress a cancelled line.
    const operation = tail.then(async () => {
      if (controller.signal.aborted || scope?.cancelled) return false;
      if (final) scope?.release();
      await writeLineRespectingBackpressure(outputStream, line, controller.signal, writeTimeoutMs);
      return true;
    }).catch((error) => {
      handleFailure(error);
      return false;
    }).finally(() => {
      queuedBytes -= bytes;
      count--;
      if (final) scope?.release();
      if (!controller.signal.aborted && !closed && queuedBytes < maxQueuedBytes / 2 && count < MAX_QUEUED_MESSAGES / 2) {
        inputStream.resume?.();
      }
    });
    tail = operation;
    return operation;
  };

  const send = (message, { scope, tool } = {}) => {
    if (message == null || closed || controller.signal.aborted || scope?.cancelled) return Promise.resolve(false);
    const line = JSON.stringify(message) + "\n";
    const responseBytes = Buffer.byteLength(line);
    const final = Object.hasOwn(message, "id");
    if (count < MAX_QUEUED_MESSAGES && queuedBytes + responseBytes <= maxQueuedBytes) {
      return enqueue(line, responseBytes, scope, final);
    }
    const details = { queuedBytes, responseBytes, maxQueuedBytes };
    if (!final || message.id == null) {
      // No response is owed for a dropped progress notification.
      return Promise.resolve(false);
    }
    const receipt = tool && message.result
      ? omittedToolResponse(message, tool, rpcError)
      : rpcError(message.id, -31900, "Response exceeds the stdio output queue limit", details);
    const fallback = JSON.stringify(receipt) + "\n";
    const bytes = Buffer.byteLength(fallback);
    if (count >= MAX_QUEUED_MESSAGES || bytes > MAX_RECEIPT_BYTES || queuedBytes + bytes > maxQueuedBytes + reserveBytes) {
      // Never shorten an ID, emit partial JSON, or manufacture a generic error
      // in place of a receipt. A stream unable to carry even that is unusable.
      overloaded = true;
      shutdown();
    }
    try { onOverload(details); } catch { /* Diagnostics cannot change the decision. */ }
    return overloaded ? Promise.resolve(false) : enqueue(fallback, bytes, scope, true);
  };

  const waitForPendingWrites = async () => {
    closed = true;
    const timer = setTimeout(() => handleFailure(new Error("stdio final flush timed out")), flushTimeoutMs);
    try { await tail; }
    finally {
      clearTimeout(timer);
      outputStream.off("error", handleFailure);
      outputStream.off("close", onClose);
    }
  };
  return {
    send, waitForPendingWrites,
    get queuedBytes() { return queuedBytes; },
    get overloaded() { return overloaded; },
    get outputFailed() { return outputFailed; },
  };
}

function writeLineRespectingBackpressure(stream, line, signal, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    let callbackDone = false;
    let drainDone = false;
    let drainSeen = false;
    let settled = false;
    const onAbort = () => finishError(new Error("stdio output stopped"));
    const timer = setTimeout(() => finishError(new Error("stdio output did not drain")), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      stream.off("drain", onDrain);
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    const finishError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(error);
    };
    const maybeFinish = () => {
      if (settled || !callbackDone || !drainDone) return;
      settled = true;
      cleanup();
      resolvePromise();
    };
    const onDrain = () => {
      drainSeen = true;
      drainDone = true;
      maybeFinish();
    };
    const onError = (error) => finishError(error);
    const onClose = () => finishError(new Error("stdio output closed before the response was flushed"));
    stream.on("drain", onDrain);
    stream.once("error", onError);
    stream.once("close", onClose);
    try {
      const accepted = stream.write(line, (error) => {
        if (error) return finishError(error);
        callbackDone = true;
        maybeFinish();
      });
      if (accepted) {
        drainDone = true;
        stream.off("drain", onDrain);
      } else {
        drainDone = drainSeen;
      }
      maybeFinish();
    } catch (error) {
      finishError(error);
    }
  });
}
