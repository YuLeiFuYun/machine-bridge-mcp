import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { PassThrough, Writable } from "node:stream";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { loadState } from "../src/local/state/state.mjs";
import { ManagedJobManager } from "../src/local/jobs/manager.mjs";
import { ResourceCoordinator } from "../src/local/process/resource-admission.mjs";
import { resourceProjectHash } from "../src/local/process/resource-command-profile.mjs";
import { captureProcessTreeOwnership } from "../src/local/process/tree-snapshot.mjs";
import { readBoundedRegularFileWithInfoSync } from "../src/local/core/secure-file.mjs";
import { testStdioPressure, testStdioDelivery } from "./stdio-delivery-cases.mjs";
import { createBoundedStdioWriter } from "../src/local/cli/stdio.mjs";
import serverMetadata from "../src/shared/server-metadata.json" with { type: "json" };

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const MANAGED_JOB_SETTLEMENT_WAIT_MS = 5 * 60_000;
const PROCESS_TOOL_RESPONSE_WAIT_MS = 20_000;
const TOOL_SCHEMA_GENERATION = Number(serverMetadata.toolSchemaGeneration);
await testStdioPressure();
await testStdioDelivery();
const temp = await mkdtemp(join(tmpdir(), "mbm-stdio-test-"));
const workspace = join(temp, "workspace");
const stateDir = join(temp, "state");
const home = join(temp, "home");
const inheritedResourceCoordinatorRoot = join(temp, "inherited-resource-coordinator");
const resourceCoordinatorRoot = join(temp, "resource-coordinator");
const inheritedEnvironment = { ...process.env, AGENT_RESOURCE_COORDINATOR_ROOT: inheritedResourceCoordinatorRoot };
const childEnvironment = {
  ...inheritedEnvironment,
  HOME: home,
  USERPROFILE: home,
  MBM_STDIO_FULL_ENV_TEST: "visible-through-full-env",
  AGENT_RESOURCE_COORDINATOR_ROOT: resourceCoordinatorRoot,
};
assert(childEnvironment.AGENT_RESOURCE_COORDINATOR_ROOT === resourceCoordinatorRoot
    && childEnvironment.AGENT_RESOURCE_COORDINATOR_ROOT !== inheritedResourceCoordinatorRoot,
  "stdio integration child inherited the parent resource coordinator root");
await mkdir(workspace, { recursive: true });
await mkdir(join(home, ".config", "machine-bridge-mcp"), { recursive: true });
await writeFile(join(home, "MODEL.md"), "stdio global model instructions\n", "utf8");
await writeFile(join(home, ".config", "machine-bridge-mcp", "agent.json"), JSON.stringify({ version: 1, model_instructions_file: "MODEL.md" }, null, 2), "utf8");
await writeFile(join(workspace, "package-lock.json"), "{}\n", "utf8");
await writeFile(join(workspace, "package.json"), JSON.stringify({
  packageManager: "npm@12.1.0",
  scripts: { check: "node private-script-body.mjs" },
}, null, 2), "utf8");
await writeFile(join(workspace, "sample.txt"), "one\ntwo\nthree\n", "utf8");
await writeFile(join(workspace, "pixel.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=", "base64"));
await writeFile(join(temp, "passwords.txt"), "stdio-sensitive-name-visible", "utf8");
const canonicalWorkspace = await realpath(workspace);
const testResourceCoordinator = new ResourceCoordinator({ root: resourceCoordinatorRoot });
testResourceCoordinator.ensureRoot();
const resourceSampleScope = resourceProjectHash(canonicalWorkspace);
const refreshResourceHostSample = () => {
  const sampledAt = Date.now();
  testResourceCoordinator.writeJson(testResourceCoordinator.hostSampleFile, {
    sampled_at_ms: sampledAt,
    sample_scope: resourceSampleScope,
    cpu_cores: 8,
    total_memory_mb: 16 * 1024,
    cpu_busy_cores: 0,
    load1: 0,
    memory_free_percent: 80,
    pageouts_total: 0,
    swapouts_total: 0,
    pageouts_per_s: 0,
    swapouts_per_s: 0,
    disk_mb_per_s: 0,
    disk_iops: 0,
    io_sampled: true,
    io_sampled_at_ms: sampledAt,
    disk_free_bytes: 125 * 1024 ** 3,
    disk_total_bytes: 460 * 1024 ** 3,
    thermal_warning: false,
  });
};
refreshResourceHostSample();
const resourceHostSampleTimer = setInterval(refreshResourceHostSample, 200);
resourceHostSampleTimer.unref?.();

const slowInput = new PassThrough();
const writtenLines = [];
const slowOutput = new Writable({
  highWaterMark: 1,
  write(chunk, _encoding, callback) { writtenLines.push(String(chunk)); setTimeout(callback, 2); },
});
let outputOverload = null;
const boundedWriter = createBoundedStdioWriter({
  inputStream: slowInput,
  outputStream: slowOutput,
  maxQueuedBytes: 4096,
  reserveBytes: 512,
  onOverload: (details) => { outputOverload = details; },
});
void boundedWriter.send({ jsonrpc: "2.0", id: 1, result: { padding: "x".repeat(3000) } });
void boundedWriter.send({ jsonrpc: "2.0", id: 2, result: { padding: "x".repeat(3000) } });
assert(boundedWriter.queuedBytes <= 4096, "stdio response queue exceeded its hard byte bound");
assert(!slowInput.destroyed && !boundedWriter.overloaded,
  "stdio writer tore down the transport instead of reporting one oversized response");
await boundedWriter.waitForPendingWrites();
const rejectedResponse = writtenLines.find((line) => line.includes('"id":2'));
assert(JSON.parse(rejectedResponse || "{}").error?.code === -31900,
  "stdio writer did not report the response that exceeded the output queue limit");
assert(outputOverload?.queuedBytes + outputOverload?.responseBytes > 4096 && outputOverload?.queuedBytes <= 4096,
  "stdio writer overload diagnostics lost the bounded queue accounting");
await new Promise((resolvePromise, rejectPromise) => {
  slowOutput.end((error) => {
    if (error) rejectPromise(error);
    else resolvePromise();
  });
});

const errorInput = new PassThrough();
const errorLines = [];
const errorOutput = new Writable({
  highWaterMark: 1,
  write(chunk, _encoding, callback) { errorLines.push(String(chunk)); setTimeout(callback, 2); },
});
const errorWriter = createBoundedStdioWriter({
  inputStream: errorInput,
  outputStream: errorOutput,
  maxQueuedBytes: 512,
  reserveBytes: 256,
});
void errorWriter.send({ jsonrpc: "2.0", id: 5, result: { padding: "x".repeat(400) } });
void errorWriter.send({ jsonrpc: "2.0", id: 6, error: { code: -32603, message: "x".repeat(1024) } });
assert(!errorWriter.overloaded && !errorInput.destroyed,
  "stdio writer dropped an oversized error response even though a bounded rejection could fit");
await errorWriter.waitForPendingWrites();
const rejectedErrorResponse = errorLines.find((line) => line.includes('"id":6'));
assert(JSON.parse(rejectedErrorResponse || "{}").error?.code === -31900,
  "stdio writer did not replace an oversized error response with a bounded JSON-RPC rejection");
await new Promise((resolvePromise, rejectPromise) => {
  errorOutput.end((error) => {
    if (error) rejectPromise(error);
    else resolvePromise();
  });
});

const saturatedInput = new PassThrough();
const saturatedOutput = new Writable({ highWaterMark: 1, write(_chunk, _encoding, callback) { setTimeout(callback, 2); } });
const saturatedWriter = createBoundedStdioWriter({
  inputStream: saturatedInput,
  outputStream: saturatedOutput,
  maxQueuedBytes: 512,
  reserveBytes: 0,
});
void saturatedWriter.send({ jsonrpc: "2.0", id: 3, result: { padding: "x".repeat(400) } });
void saturatedWriter.send({ jsonrpc: "2.0", id: 4, result: { padding: "x".repeat(4000) } });
assert(saturatedWriter.overloaded && saturatedInput.destroyed,
  "stdio writer kept a transport alive after even the rejection could not be queued");
await saturatedWriter.waitForPendingWrites();
await new Promise((resolvePromise, rejectPromise) => {
  saturatedOutput.end((error) => {
    if (error) rejectPromise(error);
    else resolvePromise();
  });
});

const failedInput = new PassThrough();
const failedOutput = new Writable({
  highWaterMark: 1,
  write(_chunk, _encoding, callback) { callback(new Error("injected stdio output failure")); },
});
let writerFailureCount = 0;
const failedWriter = createBoundedStdioWriter({
  inputStream: failedInput,
  outputStream: failedOutput,
  maxQueuedBytes: 1024,
  onFailure: () => { writerFailureCount += 1; },
});
void failedWriter.send({ jsonrpc: "2.0", id: 8, result: { ok: true } });
await failedWriter.waitForPendingWrites();
assert(failedWriter.outputFailed && failedInput.destroyed && writerFailureCount === 1,
  "stdio output failure did not latch failure state and stop further input");

// Unread stdout overload must not deadlock waitForPendingWrites().
const unreadInput = new PassThrough();
const unreadOutput = new Writable({ highWaterMark: 1, write() {} });
const unreadWriter = createBoundedStdioWriter({
  inputStream: unreadInput,
  outputStream: unreadOutput,
  maxQueuedBytes: 512,
  reserveBytes: 0,
});
void unreadWriter.send({ jsonrpc: "2.0", id: 9, result: { padding: "x".repeat(400) } });
void unreadWriter.send({ jsonrpc: "2.0", id: 10, result: { padding: "x".repeat(4000) } });
assert(unreadWriter.overloaded && unreadInput.destroyed);
const waitResult = await Promise.race([
  unreadWriter.waitForPendingWrites().then(() => "drained"),
  new Promise((resolvePromise) => { setTimeout(() => resolvePromise("timed_out"), 500); }),
]);
assert(waitResult === "drained", "overloaded unread stdout writer deadlocked waitForPendingWrites");

// Synchronous stream.write callback returning false must still wait for drain.
const backpressureInput = new PassThrough();
const backpressureOutput = new Writable({ highWaterMark: 1, write() {} });
backpressureOutput.write = (_chunk, callback) => { callback(null); return false; };
const backpressureWriter = createBoundedStdioWriter({
  inputStream: backpressureInput,
  outputStream: backpressureOutput,
  maxQueuedBytes: 1024,
});
let backpressureSettled = false;
const backpressureWrite = backpressureWriter.send({ jsonrpc: "2.0", id: 11, result: { ok: true } })
  .then(() => { backpressureSettled = true; });
await new Promise((resolvePromise) => { setImmediate(resolvePromise); });
assert(backpressureSettled === false, "synchronous write callback bypassed backpressure drain wait");
backpressureOutput.emit("drain");
await backpressureWrite;
assert(backpressureSettled === true, "drain event did not settle backpressured stdio write");

const currentMeta = Object.freeze({
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "stdio-current-test", version: "1" },
});

const child = spawn(process.execPath, [
  join(root, "bin", "machine-mcp.mjs"),
  "stdio",
  "--workspace", workspace,
  "--state-dir", stateDir,
], {
  cwd: root,
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
  env: childEnvironment,
});

let stderr = "";
child.stderr.on("data", (chunk) => { stderr = appendBounded(stderr, chunk); });
const responses = [];
const waiters = [];
const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
rl.on("line", (line) => {
  let value;
  try { value = JSON.parse(line); } catch (error) {
    fail(`stdio emitted non-JSON stdout: ${line}\n${error.message}`);
  }
  responses.push(value);
  flushWaiters();
});

try {
  const modernMeta = currentMeta;
  send({ jsonrpc: "2.0", id: 900, method: "server/discover", params: { _meta: modernMeta } });
  const discovered = await responseFor(900, 20_000);
  assert(discovered.result?.resultType === "complete", "modern stdio discovery omitted resultType");
  assert(JSON.stringify(discovered.result?.supportedVersions) === JSON.stringify(["2026-07-28"]), "modern stdio discovery advertised a legacy retry version");
  assert(discovered.result?.cacheScope === "public" && discovered.result?.ttlMs >= 0, "modern stdio discovery omitted cache policy");
  assert(discovered.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.name === "machine-bridge-mcp", "modern stdio discovery omitted server identity");

  send({ jsonrpc: "2.0", id: 901, method: "tools/list", params: { _meta: modernMeta } });
  const modernTools = await responseFor(901);
  assert(modernTools.result?.resultType === "complete", "modern stdio tools/list omitted resultType");
  assert(modernTools.result?.cacheScope === "private" && Array.isArray(modernTools.result?.tools), "modern stdio tools/list omitted private cache semantics");
  assert(modernTools.result.tools.every((tool) => /Tool schema generation \d+\./.test(String(tool.description || ""))),
    "stdio tools/list omitted the host-visible schema-generation marker");

  send({ jsonrpc: "2.0", id: 902, method: "subscriptions/listen", params: {
    _meta: modernMeta,
    notifications: { toolsListChanged: true },
  } });
  const subscriptionCompleted = await responseFor(902);
  assert(subscriptionCompleted.result?.resultType === "complete",
    "modern stdio did not gracefully complete an empty accepted subscription");
  assert(subscriptionCompleted.result?._meta?.["io.modelcontextprotocol/subscriptionId"] === 902,
    "modern stdio subscription completion omitted the subscription id");
  const acknowledgementIndex = responses.findIndex((message) => (
    message.method === "notifications/subscriptions/acknowledged"
      && message.params?._meta?.["io.modelcontextprotocol/subscriptionId"] === 902
  ));
  assert(acknowledgementIndex >= 0, "modern stdio subscription omitted the acknowledgement notification");
  const [acknowledgement] = responses.splice(acknowledgementIndex, 1);
  assert(Object.keys(acknowledgement.params?.notifications ?? {}).length === 0,
    "modern stdio acknowledged a notification capability the server does not advertise");
  send({ jsonrpc: "2.0", id: 909, method: "subscriptions/listen", params: { _meta: modernMeta } });
  const invalidSubscription = await responseFor(909);
  assert(invalidSubscription.error?.code === -32602, "modern stdio accepted a subscription without notifications");

  send({ jsonrpc: "2.0", id: 903, method: "tools/call", params: {
    _meta: modernMeta,
    name: "read_file",
    arguments: { path: "sample.txt", start_line: 1, end_line: 1 },
  } });
  const modernRead = await responseFor(903);
  assert(modernRead.result?.resultType === "complete" && modernRead.result?.isError === false, "modern stdio tool call failed");
  assert(modernRead.result?.structuredContent?.content === "one\n", "modern stdio tool call returned the wrong result");

  send({ jsonrpc: "2.0", id: 906, method: "tools/call", params: {
    _meta: modernMeta,
    name: "read_file",
    arguments: { path: "sample.txt", unexpected: "must-not-run" },
  } });
  const invalidModernArguments = await responseFor(906);
  assert(invalidModernArguments.result?.isError === true
    && invalidModernArguments.result?.structuredContent?.error?.details?.side_effects_started === false
    && invalidModernArguments.result?.structuredContent?.error?.details?.validation_issues?.[0]?.instancePath === "/unexpected",
  "stdio tool argument validation did not return actionable tool feedback");
  for (const [index, args] of [null, [], "invalid-arguments"].entries()) {
    send({ jsonrpc: "2.0", id: 920 + index, method: "tools/call", params: { _meta: modernMeta, name: "read_file", arguments: args } });
    assert((await responseFor(920 + index)).error?.code === -32602, "stdio accepted a malformed tools/call argument container");
  }
  for (const [index, name] of ["git_status", "git_diff", "git_log", "git_show"].entries()) {
    send({ jsonrpc: "2.0", id: 930 + index, method: "tools/call", params: { _meta: modernMeta, name, arguments: {} } });
    const nonRepository = await responseFor(930 + index);
    assert(nonRepository.result?.isError === true
      && nonRepository.result?.structuredContent?.error?.code === "execution_failed"
      && nonRepository.result?.structuredContent?.error?.details?.side_effects_started === false,
    "stdio returned a non-repository Git failure as a successful result with missing required fields");
  }
  send({ jsonrpc: "2.0", id: 907, method: "tools/call", params: {
    _meta: modernMeta,
    name: "missing_tool",
    arguments: {},
  } });
  const unknownModernTool = await responseFor(907);
  assert(unknownModernTool.error?.code === -32602, "modern stdio unknown tool was not a protocol error");

  send({ jsonrpc: "2.0", id: 908, method: "initialize", params: { _meta: modernMeta } });
  const modernInitialize = await responseFor(908);
  assert(modernInitialize.error?.code === -32601, "modern stdio initialize entered the legacy adapter");

  send({ jsonrpc: "2.0", id: 904, method: "ping", params: { _meta: modernMeta } });
  const removedPing = await responseFor(904);
  assert(removedPing.error?.code === -32601, "modern stdio retained removed ping semantics");

  send({ jsonrpc: "2.0", id: 905, method: "tools/list", params: { _meta: {
    "io.modelcontextprotocol/protocolVersion": "1900-01-01",
    "io.modelcontextprotocol/clientCapabilities": {},
  } } });
  const unsupportedModern = await responseFor(905);
  assert(unsupportedModern.error?.code === -32022
    && unsupportedModern.error?.data?.supported?.[0] === "2026-07-28",
  "modern stdio unsupported-version error is invalid");

  sendRaw({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "stdio-removed-test", version: "1" } } });
  const removedInitialize = await responseFor(1);
  assert(removedInitialize.error?.code === -32601
    && removedInitialize.error?.message?.includes("upgrade the client")
    && JSON.stringify(removedInitialize.error?.data?.supported) === JSON.stringify(["2026-07-28"]),
  "stdio removed protocol did not return bounded current-version upgrade guidance");
  sendRaw({ jsonrpc: "2.0", id: 198, method: "tools/list", params: {} });
  const missingMetadata = await responseFor(198);
  assert(missingMetadata.error?.code === -32602 && missingMetadata.error?.message?.includes("protocolVersion"),
    "stdio accepted a current request without per-request protocol metadata");

  const notificationMarker = join(workspace, "notification-must-not-write.txt");
  send({ jsonrpc: "2.0", method: "tools/call", params: { name: "write_file", arguments: { path: notificationMarker, content: "must-not-run" } } });
  const rejectedNotification = await responseFor(null);
  assert(rejectedNotification.error?.code === -32600, "stdio accepted tools/call without a request id");
  await new Promise((resolvePromise) => { setTimeout(resolvePromise, 150); });
  let notificationExecuted = false;
  try { await stat(notificationMarker); notificationExecuted = true; } catch {}
  assert(!notificationExecuted, "stdio silently executed a tools/call notification");

  for (const field of ["path", "content"]) {
    const rejectedPath = "invalid-utf8-" + field + "-must-not-write.txt";
    const message = { jsonrpc: "2.0", id: 910, method: "tools/call", params: {
      _meta: currentMeta, name: "write_file",
      arguments: { path: field === "path" ? "beforeMARKERafter" : rejectedPath,
        content: field === "content" ? "beforeMARKERafter" : "must-not-run" },
    } };
    const encoded = Buffer.from(JSON.stringify(message) + "\n");
    const marker = encoded.indexOf("MARKER");
    child.stdin.write(Buffer.concat([encoded.subarray(0, marker), Buffer.from([0xff]), encoded.subarray(marker + 6)]));
    const invalidUtf8 = await responseFor(null);
    assert(invalidUtf8.error?.code === -32700, "stdio accepted malformed UTF-8 before JSON-RPC dispatch");
    const alteredPath = field === "path" ? "before\uFFFDafter" : rejectedPath;
    assert(!await stat(join(workspace, alteredPath)).then(() => true, error => {
      if (error.code === "ENOENT") return false; throw error;
    }), "stdio executed an input whose invalid bytes were replaced");
  }
  const unicodeMessage = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 912, method: "tools/call", params: {
    _meta: currentMeta, name: "write_file", arguments: { path: "unicode-roundtrip.txt", content: "中文🙂" },
  } }) + "\n");
  const unicodeBoundary = unicodeMessage.indexOf(Buffer.from("中文🙂")) + 1;
  child.stdin.write(unicodeMessage.subarray(0, unicodeBoundary));
  child.stdin.write(unicodeMessage.subarray(unicodeBoundary));
  assert((await responseFor(912)).result?.isError === false
    && await readFile(join(workspace, "unicode-roundtrip.txt"), "utf8") === "中文🙂",
  "stdio rejected a valid UTF-8 character split across chunks after a parse failure");

  child.stdin.write(`${"x".repeat(8 * 1024 * 1024 + 1024)}\n`);
  const oversizedLine = await responseFor(null, 15_000);
  assert(oversizedLine.error?.code === -32600 && oversizedLine.error?.message.includes("maximum size"), "stdio did not reject an oversized line incrementally");
  send({ jsonrpc: "2.0", id: 199, method: "server/discover" });
  const discoverAfterOversize = await responseFor(199);
  assert(JSON.stringify(discoverAfterOversize.result?.supportedVersions) === JSON.stringify(["2026-07-28"]), "stdio did not recover after discarding an oversized line");

  send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const listed = await responseFor(2);
  const tools = new Map(listed.result.tools.map((tool) => [tool.name, tool]));
  for (const required of ["server_info", "session_bootstrap", "resolve_task_capabilities", "agent_context", "list_local_skills", "list_local_commands", "list_local_applications", "browser_status", "pair_browser_extension", "browser_manage_tabs", "browser_wait", "browser_get_source", "browser_fill_form", "browser_upload_files", "read_file", "view_image", "write_file", "edit_file", "apply_patch", "diagnose_runtime", "list_local_resources", "generate_ssh_key_resource", "stage_job", "start_job", "list_jobs", "read_job", "cancel_job", "run_process", "start_process", "read_process", "write_process", "kill_process", "exec_command", "git_log", "git_show"]) {
    assert(tools.has(required), `stdio default full profile omitted ${required}`);
  }
  assert(tools.get("write_file")?.annotations?.destructiveHint === true, "tool annotations missing");
  assert(tools.get("read_job")?.inputSchema?.properties?.wait_ms?.default === 0
    && tools.get("read_job")?.inputSchema?.properties?.wait_ms?.maximum === 40_000,
  "stdio read_job lost its local immediate-default / bounded optional-wait contract");
  for (const jobTool of ["stage_job", "start_job"]) {
    const schema = tools.get(jobTool)?.inputSchema;
    assert(schema?.properties?.steps?.items?.properties?.timeout_seconds?.maximum === 21_600
      && schema?.properties?.finally_steps?.items?.properties?.timeout_seconds?.maximum === 21_600,
    `${jobTool} no longer permits one continuous managed-job step beyond 100 minutes`);
  }

  send({ jsonrpc: "2.0", id: 201, method: "tools/call", params: { name: "session_bootstrap", arguments: { path: "." } } });
  const bootstrap = await responseFor(201);
  assert(bootstrap.result?.structuredContent?.builtin_instructions?.source === "machine-bridge://defaults/working-agreements", "session_bootstrap omitted built-in instruction metadata");
  assert(bootstrap.result?.structuredContent?.automatic_project_context?.source === "machine-bridge://project-context/current", "session_bootstrap omitted automatic project-context metadata");
  assert(bootstrap.result?.structuredContent?.instructions?.includes("stdio global model instructions"), "session_bootstrap omitted global model instructions");
  send({ jsonrpc: "2.0", id: 202, method: "tools/call", params: { name: "resolve_task_capabilities", arguments: { path: ".", task: "inspect browser form and edit source files" } } });
  const capabilities = await responseFor(202);
  assert(capabilities.result?.structuredContent?.recommended_tools?.includes("browser_fill_form"), "task capability resolver omitted browser form tools");
  assert(capabilities.result?.structuredContent?.execution_routing?.routes?.some((route) => route.id === "browser")
    && capabilities.result?.structuredContent?.execution_routing?.routes?.some((route) => route.id === "shell"),
  "task capability resolver did not return set-level browser routing with a direct-shell alternative");
  assert(capabilities.result?.structuredContent?.execution_routing?.enforcement?.startsWith("advisory_only"),
    "task capability routing did not expose its non-enforcement boundary");
  assert(capabilities.result?.structuredContent?.refresh?.strategy === "rescan-on-every-call", "task capability resolver did not advertise live refresh semantics");

  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_file", arguments: { path: "sample.txt", start_line: 2, end_line: 2 } } });
  const read = await responseFor(3);
  assert(read.result?.isError === false, "read_file returned an error");
  assert(read.result?.structuredContent?.path === join(canonicalWorkspace, "sample.txt"), "read_file did not use the default full profile's canonical absolute path output");
  assert(read.result?.structuredContent?.content === "two\n", "read_file line slice was incorrect");

  send({ jsonrpc: "2.0", id: 30, method: "tools/call", params: { name: "read_file", arguments: { path: join(temp, "passwords.txt") } } });
  const sensitiveNamedRead = await responseFor(30);
  assert(sensitiveNamedRead.result?.isError === false && sensitiveNamedRead.result?.structuredContent?.content.includes("stdio-sensitive-name-visible"), "default full profile blocked a sensitive-looking filename outside the workspace");

  send({ jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "view_image", arguments: { path: "pixel.png" } } });
  const image = await responseFor(31);
  assert(image.result?.content?.[0]?.type === "image", "view_image did not return native MCP image content");
  assert(image.result?.content?.[0]?.mimeType === "image/png", "view_image returned the wrong MIME type");
  assert(image.result?.structuredContent?.path === join(canonicalWorkspace, "pixel.png"), "view_image did not use the default full profile's canonical absolute path output");
  assert(!JSON.stringify(image.result).includes("$mcp"), "internal rich-result envelope leaked to the client");

  send({ jsonrpc: "2.0", id: 32, method: "tools/call", params: { name: "write_file", arguments: { path: "sample.txt", content: "must-not-overwrite", create_only: true } } });
  const createConflict = await responseFor(32);
  const createConflictError = createConflict.result?.structuredContent?.error;
  assert(createConflict.result?.isError === true
    && createConflictError?.code === "conflict"
    && createConflictError?.retryable === false
    && createConflictError?.details?.reason === "already_exists"
    && typeof createConflictError?.actionable_remedy === "string"
    && !JSON.stringify(createConflictError).includes(canonicalWorkspace),
  "write_file create-only conflict lost its stable private error contract");
  assert(await readFile(join(workspace, "sample.txt"), "utf8") === "one\ntwo\nthree\n", "create-only conflict overwrote the existing file");

  send({ jsonrpc: "2.0", id: 33, method: "tools/call", params: { name: "edit_file", arguments: { path: "sample.txt", old_text: "missing-text", new_text: "replacement" } } });
  const missingEditText = await responseFor(33);
  const missingEditError = missingEditText.result?.structuredContent?.error;
  assert(missingEditText.result?.isError === true
    && missingEditError?.code === "not_found"
    && missingEditError?.details?.reason === "text_not_found",
  "edit_file missing text lost its stable error contract");

  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "edit_file", arguments: { path: "sample.txt", old_text: "two", new_text: "TWO" } } });
  const edited = await responseFor(4);
  assert(edited.result?.structuredContent?.replacements === 1, "edit_file failed");

  send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "apply_patch", arguments: { patch: "*** Begin Patch\n*** Update File: sample.txt\n@@\n one\n-TWO\n+second\n three\n*** Add File: added.txt\n+added\n*** End Patch" } } });
  const patched = await responseFor(5);
  assert(patched.result?.isError === false, `apply_patch failed: ${JSON.stringify(patched.result?.structuredContent || patched)}`);
  assert(patched.result?.structuredContent?.files?.every((file) => Object.values(file).every((value) => value !== undefined)),
    "apply_patch returned undefined fields outside the JSON result contract");
  assert((await readFile(join(workspace, "sample.txt"), "utf8")).includes("second"), "apply_patch did not update file");
  assert(await readFile(join(workspace, "added.txt"), "utf8") === "added\n", "apply_patch did not add file");

  send({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "run_process", arguments: { argv: [process.execPath, "-e", "process.stdout.write('direct-ok')"], timeout_seconds: 5 } } });
  const processResult = await responseFor(6, PROCESS_TOOL_RESPONSE_WAIT_MS);
  assert(processResult.result?.structuredContent?.stdout === "direct-ok", "run_process failed");

  send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "run_process", arguments: { argv: [process.execPath, "-e", "process.stdout.write('L'.repeat(100000) + 'STDIO-LARGE-END')"], timeout_seconds: 5 } } });
  const largeProcess = await responseFor(7, PROCESS_TOOL_RESPONSE_WAIT_MS);
  const largeProcessId = largeProcess.result?.structuredContent?.output_session_id;
  assert(typeof largeProcessId === "string" && largeProcess.result.structuredContent.stdout_truncated_bytes > 0, "stdio large process did not return a continuation session");
  assert(Buffer.byteLength(largeProcess.result?.content?.[0]?.text || "") < 512, "stdio large process duplicated output into MCP text");
  send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "read_process", arguments: { session_id: largeProcessId, stdout_offset: 0, stderr_offset: 0, max_bytes: 262144 } } });
  const largePage = await responseFor(8);
  assert(largePage.result?.structuredContent?.stdout?.data.endsWith("STDIO-LARGE-END"), "stdio process continuation lost the retained output tail");

  send({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "run_process", arguments: { argv: [process.execPath, "-e", "process.stderr.write('F'.repeat(100000) + 'STDIO-FAIL-END'); process.exitCode = 7"], timeout_seconds: 5 } } });
  const failedProcess = await responseFor(9, PROCESS_TOOL_RESPONSE_WAIT_MS);
  const failedDetails = failedProcess.result?.structuredContent?.error?.details?.process;
  assert(failedProcess.result?.isError === true && typeof failedDetails?.output_session_id === "string", "stdio process failure lost typed continuation details");
  assert(Buffer.byteLength(failedProcess.result.structuredContent.error.message) < 2300, "stdio process failure returned unbounded stderr in its message");
  send({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "read_process", arguments: { session_id: failedDetails.output_session_id, stdout_offset: 0, stderr_offset: 0, max_bytes: 262144 } } });
  const failedPage = await responseFor(10);
  assert(failedPage.result?.structuredContent?.stderr?.data.endsWith("STDIO-FAIL-END"), "stdio failure continuation lost the retained stderr tail");

  // Regression: two maximum-size tool results must both reach the client. The reader is
  // paused long enough for both responses to sit in the output queue together, which is
  // the case where a queue sized like a single result silently dropped the second one.
  const largeText = "Z".repeat(4 * 1024 * 1024);
  await writeFile(join(workspace, "large-result.txt"), largeText, "utf8");
  child.stdout.pause();
  for (const id of [720, 721]) {
    send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "read_file", arguments: {
      path: "large-result.txt", max_bytes: 5 * 1024 * 1024,
    } } });
  }
  await new Promise((resolvePromise) => { setTimeout(resolvePromise, 1000); });
  child.stdout.resume();
  const [firstLarge, secondLarge] = await Promise.all([responseFor(720, 30_000), responseFor(721, 30_000)]);
  for (const [label, response] of [["first", firstLarge], ["second", secondLarge]]) {
    assert(response.result?.isError === false && response.result?.structuredContent?.content?.length === largeText.length,
      `stdio ${label} concurrent maximum-size tool result was dropped or truncated: ${JSON.stringify(response.error || response.result?.structuredContent?.error || null)}`);
  }

  send({ jsonrpc: "2.0", id: 600, method: "tools/call", params: { name: "run_process", arguments: { argv: [process.execPath, "-e", "process.stdout.write(process.env.MBM_STDIO_FULL_ENV_TEST || 'missing')"], timeout_seconds: 5 } } });
  const fullEnvResult = await responseFor(600, PROCESS_TOOL_RESPONSE_WAIT_MS);
  assert(fullEnvResult.result?.structuredContent?.stdout === "visible-through-full-env", "default full profile did not inherit the parent environment");

  send({ jsonrpc: "2.0", id: 60, method: "tools/call", params: { name: "server_info", arguments: {} } });
  const serverInfo = await responseFor(60);
  const defaultPolicy = serverInfo.result?.structuredContent?.policy;
  assert(defaultPolicy?.profile === "full" && defaultPolicy?.origin === "default", "stdio did not use full as the default profile");
  assert(defaultPolicy?.execMode === "shell" && defaultPolicy?.unrestrictedPaths === true && defaultPolicy?.minimalEnv === false && defaultPolicy?.exposeAbsolutePaths === true, "stdio default full profile is not maximum permission");
  assert(serverInfo.result?.structuredContent?.enforcement?.sensitive_filename_filter === false, "server_info did not disclose the absence of a sensitive-filename filter");
  assert(serverInfo.result?.structuredContent?.enforcement?.host_policy_is_independent === true, "server_info did not disclose the independent host-policy boundary");
  assert(serverInfo.result?.structuredContent?.tool_delivery?.host_exposed_tools_known_to_server === false, "server_info incorrectly claimed visibility into host-exposed tools");
  assert(serverInfo.result?.structuredContent?.tool_delivery?.host_may_expose_subset === true, "server_info did not disclose host-side tool filtering");
  assert(serverInfo.result?.structuredContent?.tool_delivery?.tool_schema_generation === TOOL_SCHEMA_GENERATION
    && serverInfo.result?.structuredContent?.tool_delivery?.discovery_ttl_ms === 0
    && serverInfo.result?.structuredContent?.tool_delivery?.tool_list_ttl_ms === 0
    && serverInfo.result?.structuredContent?.tool_delivery?.host_turn_deadline_observable === false
    && serverInfo.result?.structuredContent?.tool_delivery?.managed_jobs_detached_from_mcp_response === true,
  "stdio server_info lost schema freshness or external-host/durable-job boundary evidence");
  send({ jsonrpc: "2.0", id: 6000, method: "tools/call", params: { name: "server_info", arguments: { detail: "summary" } } });
  const compactServerInfo = await responseFor(6000);
  const compactInfo = compactServerInfo.result?.structuredContent;
  assert(compactInfo?.detail === "summary" && compactInfo?.policy?.profile === "full"
    && compactInfo?.runtime?.lifecycle && compactInfo?.tool_delivery?.daemon_advertised_tool_count === serverInfo.result?.structuredContent?.tool_delivery?.daemon_advertised_tool_count
    && compactInfo?.tool_delivery?.tool_schema_generation === TOOL_SCHEMA_GENERATION
    && compactInfo?.tool_delivery?.host_turn_deadline_observable === false,
  "stdio compact server_info omitted core health or policy state");
  assert(!("tools" in compactInfo) && !("observability" in compactInfo) && !("security_audit" in compactInfo) && !("trust" in compactInfo)
    && JSON.stringify(compactInfo).length < JSON.stringify(serverInfo.result.structuredContent).length * 0.6,
  "stdio compact server_info retained cold-path diagnostics or failed to compact materially");

  send({ jsonrpc: "2.0", id: 602, method: "tools/call", params: { name: "diagnose_runtime", arguments: {} } });
  const diagnostics = await responseFor(602, 10_000);
  assert(diagnostics.result?.structuredContent?.request_reached_local_runtime === true, "runtime diagnostic did not prove daemon reachability");
  assert(diagnostics.result?.structuredContent?.runtime?.processes?.active_processes >= 0
    && diagnostics.result?.structuredContent?.runtime?.execution_guardrails?.tool_calls?.reserved_control_capacity === 2
    && typeof diagnostics.result?.structuredContent?.runtime?.security_audit?.worker_ready === "boolean"
    && diagnostics.result?.structuredContent?.observability?.in_flight_calls?.reserved_capacity === 2,
  "runtime diagnostic omitted wired control-plane state");
  assert(diagnostics.result?.structuredContent?.checks?.some((check) => check.layer === "local-process-spawn" && check.ok), "runtime diagnostic did not validate local process spawning");
  send({ jsonrpc: "2.0", id: 603, method: "tools/call", params: { name: "list_local_resources", arguments: {} } });
  const localResources = await responseFor(603);
  assert(localResources.result?.structuredContent?.count === 0 && localResources.result?.structuredContent?.paths_exposed === false, "empty local resource registry was not reported safely");

  const generatedKeyPath = join(temp, "stdio-operator-key");
  send({ jsonrpc: "2.0", id: 604, method: "tools/call", params: { name: "generate_ssh_key_resource", arguments: { name: "stdio-key", path: generatedKeyPath, comment: "stdio-integration" } } });
  const generatedKey = await responseFor(604, 30_000);
  const generatedContent = generatedKey.result?.structuredContent;
  assert(generatedKey.result?.isError === false && generatedContent?.registered === true && generatedContent?.private_key_content_exposed === false, "generate_ssh_key_resource failed or exposed private content");
  assert(generatedContent?.paths_exposed === false && !("private_key_path" in generatedContent) && !JSON.stringify(generatedKey.result).includes(generatedKeyPath), "generate_ssh_key_resource exposed local paths by default");
  const privateSnapshot = readBoundedRegularFileWithInfoSync(generatedKeyPath, 1024 * 1024, "generated SSH private key");
  const publicSnapshot = readBoundedRegularFileWithInfoSync(`${generatedKeyPath}.pub`, 64 * 1024, "generated SSH public key");
  assert(privateSnapshot.info.isFile() && publicSnapshot.info.isFile(), "generate_ssh_key_resource did not create a key pair");
  if (process.platform !== "win32") assert((privateSnapshot.info.mode & 0o777) === 0o600, "generated MCP private key mode is not 0600");
  const privateBytes = privateSnapshot.buffer;
  assert(!JSON.stringify(generatedKey.result).includes(privateBytes.toString("base64")), "generate_ssh_key_resource returned encoded private key bytes");
  send({ jsonrpc: "2.0", id: 605, method: "tools/call", params: { name: "list_local_resources", arguments: {} } });
  const resourcesAfterGeneration = await responseFor(605);
  assert(resourcesAfterGeneration.result?.structuredContent?.resources?.some((resource) => resource.name === "stdio-key" && resource.available), "generated SSH resource was not immediately visible");

  send({ jsonrpc: "2.0", id: 606, method: "tools/call", params: { name: "generate_ssh_key_resource", arguments: { name: "stdio-key", path: generatedKeyPath, comment: "stdio-integration", expose_paths: true } } });
  const generatedWithPaths = await responseFor(606, 30_000);
  const generatedWithPathsContent = generatedWithPaths.result?.structuredContent;
  assert(generatedWithPathsContent?.paths_exposed === true && generatedWithPathsContent?.private_key_path === generatedKeyPath && generatedWithPathsContent?.public_key_path === `${generatedKeyPath}.pub`, "generate_ssh_key_resource did not honor explicit expose_paths");

  send({ jsonrpc: "2.0", id: 601, method: "tools/call", params: { name: "exec_command", arguments: { command: "printf shell-ok", timeout_seconds: 5 } } });
  const shellResult = await responseFor(601, PROCESS_TOOL_RESPONSE_WAIT_MS);
  const shellError = shellResult.result?.structuredContent?.error;
  assert(shellResult.result?.structuredContent?.stdout === "shell-ok",
    `default full profile shell execution failed: code=${shellError?.code || "none"} reason=${shellError?.details?.reason || "none"}`);

  const sessionScript = "process.stdin.setEncoding('utf8'); console.log('ready'); process.stdin.on('data', d => { console.log('echo:' + d.trim()); if (d.includes('quit')) process.exit(0); });";
  send({ jsonrpc: "2.0", id: 61, method: "tools/call", params: { name: "start_process", arguments: { argv: [process.execPath, "-e", sessionScript] } } });
  const startedSession = await responseFor(61, PROCESS_TOOL_RESPONSE_WAIT_MS);
  const sessionId = startedSession.result?.structuredContent?.session_id;
  assert(typeof sessionId === "string", "start_process did not return a session id");
  send({ jsonrpc: "2.0", id: 62, method: "tools/call", params: { name: "read_process", arguments: { session_id: sessionId, wait_ms: 5000 } } });
  const initialSessionOutput = await responseFor(62, 10_000);
  assert(initialSessionOutput.result?.structuredContent?.stdout?.data.includes("ready"), "read_process did not return initial output");
  const stdoutOffset = initialSessionOutput.result.structuredContent.stdout.next_offset;
  const stderrOffset = initialSessionOutput.result.structuredContent.stderr.next_offset;
  send({ jsonrpc: "2.0", id: 63, method: "tools/call", params: { name: "write_process", arguments: { session_id: sessionId, data: "hello\n" } } });
  const wroteSession = await responseFor(63);
  assert(wroteSession.result?.structuredContent?.bytes_written === 6, "write_process reported the wrong byte count");
  send({ jsonrpc: "2.0", id: 64, method: "tools/call", params: { name: "read_process", arguments: { session_id: sessionId, stdout_offset: stdoutOffset, stderr_offset: stderrOffset, wait_ms: 5000 } } });
  const echoedSession = await responseFor(64, 10_000);
  assert(echoedSession.result?.structuredContent?.stdout?.data.includes("echo:hello"), "process session did not preserve interactive stdin/stdout");
  send({ jsonrpc: "2.0", id: 65, method: "tools/call", params: { name: "write_process", arguments: { session_id: sessionId, data: "quit\n", close_stdin: true } } });
  await responseFor(65);
  send({ jsonrpc: "2.0", id: 66, method: "tools/call", params: { name: "read_process", arguments: { session_id: sessionId, stdout_offset: echoedSession.result.structuredContent.stdout.next_offset, wait_ms: 5000, wait_for_exit: true } } });
  const exitedSession = await responseFor(66, 10_000);
  assert(exitedSession.result?.structuredContent?.running === false, "process session did not record exit state");
  send({ jsonrpc: "2.0", id: 67, method: "tools/call", params: { name: "kill_process", arguments: { session_id: sessionId, force: true } } });
  const killedExitedSession = await responseFor(67);
  assert(killedExitedSession.result?.structuredContent?.termination_requested === false, "kill_process was not idempotent for an exited session");

  let processTreeOwnershipObservable = process.platform === "win32";
  if (!processTreeOwnershipObservable) {
    try {
      const ownership = await captureProcessTreeOwnership(child, { processSnapshotTimeoutMs: 1000 });
      processTreeOwnershipObservable = ownership.members.some((member) => member.pid === child.pid && Number.isFinite(member.startedAt));
    } catch { processTreeOwnershipObservable = false; }
  }
  if (processTreeOwnershipObservable) {
    const resistantScript = "process.on('SIGTERM',()=>{}); console.log('resistant-ready'); setInterval(()=>{},1000);";
    send({ jsonrpc: "2.0", id: 68, method: "tools/call", params: { name: "start_process", arguments: { argv: [process.execPath, "-e", resistantScript] } } });
    const resistantSession = await responseFor(68, PROCESS_TOOL_RESPONSE_WAIT_MS);
    const resistantSessionId = resistantSession.result?.structuredContent?.session_id;
    assert(typeof resistantSessionId === "string", "resistant process session did not start");
    send({ jsonrpc: "2.0", id: 69, method: "tools/call", params: { name: "read_process", arguments: { session_id: resistantSessionId, wait_ms: 5000 } } });
    const resistantReady = await responseFor(69, 10_000);
    assert(resistantReady.result?.structuredContent?.stdout?.data.includes("resistant-ready"), "resistant process session was not ready before termination");
    send({ jsonrpc: "2.0", id: 70, method: "tools/call", params: { name: "kill_process", arguments: { session_id: resistantSessionId } } });
    const resistantKill = await responseFor(70);
    assert(resistantKill.result?.structuredContent?.termination_requested === true
      && resistantKill.result?.structuredContent?.force_after_ms === 2000,
    "graceful process-session termination did not advertise forced escalation");
    send({ jsonrpc: "2.0", id: 71, method: "tools/call", params: { name: "read_process", arguments: { session_id: resistantSessionId, wait_ms: 5000, wait_for_exit: true } } });
    const resistantExited = await responseFor(71, 10_000);
    assert(resistantExited.result?.structuredContent?.running === false, "resistant process session survived forced tree termination");
  }

  send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "run_process", arguments: { argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"], timeout_seconds: 60 } } });
  await new Promise((resolvePromise) => { setTimeout(resolvePromise, 100); });
  send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7, reason: "test" } });
  for (const badId of [0.25, null, false]) {
    send({ jsonrpc: "2.0", id: badId, method: "server/discover", params: {} });
    assert((await responseFor(null)).error?.code === -32600, "stdio accepted a non-string, non-integer ID");
  }

  send({ jsonrpc: "2.0", id: 8, method: "server/discover", params: {} });
  const discoveryAfterCancellation = await responseFor(8);
  assert(JSON.stringify(discoveryAfterCancellation.result?.supportedVersions) === JSON.stringify(["2026-07-28"]), "stdio server did not remain responsive after cancellation");

  const stagedMarker = join(workspace, "staged-job-must-not-run.txt");
  send({ jsonrpc: "2.0", id: 690, method: "tools/call", params: { name: "stage_job", arguments: {
    name: "stdio review-only staged draft",
    steps: [{ argv: [process.execPath, "-e", "require('node:fs').writeFileSync(process.argv[1],'unexpected')", stagedMarker], timeout_seconds: 10 }],
  } } });
  const stagedAccepted = await responseFor(690);
  const stagedJobId = stagedAccepted.result?.structuredContent?.job_id;
  assert(stagedAccepted.result?.structuredContent?.status === "staged" && stagedAccepted.result?.structuredContent?.execution_started === false, "stage_job did not remain non-executing");
  await new Promise((resolvePromise) => { setTimeout(resolvePromise, 300); });
  try { await readFile(stagedMarker); throw new Error("review-only staged job executed"); } catch (error) {
    if (!String(error?.message || error).includes("ENOENT")) throw error;
  }
  send({ jsonrpc: "2.0", id: 691, method: "tools/call", params: { name: "read_job", arguments: { job_id: stagedJobId } } });
  const stagedRead = await responseFor(691);
  assert(stagedRead.result?.structuredContent?.status === "staged", "read_job did not report staged status");
  const taskMeta = {
    ...currentMeta,
    "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } },
  };
  const requestTask = async (id, method, params, _meta = taskMeta) => {
    send({ jsonrpc: "2.0", id, method, params: { ...params, _meta } });
    return responseFor(id);
  };
  for (const method of ["tasks/get", "tasks/cancel", "tasks/update"]) {
    const staged = await requestTask(6911, method, { taskId: stagedJobId, inputResponses: {} });
    assert(staged.error?.code === -32602, "staged plans must not be exposed or cancelled as running tasks");
  }
  send({ jsonrpc: "2.0", id: 692, method: "tools/call", params: { name: "cancel_job", arguments: { job_id: stagedJobId } } });
  const stagedCancelled = await responseFor(692);
  assert(stagedCancelled.result?.structuredContent?.status === "cancelled_before_start" && stagedCancelled.result?.structuredContent?.execution_started === false, "cancel_job did not cancel the staged plan without execution");

  for (const method of ["tasks/list", "tasks/result"]) {
    for (const capability of [currentMeta, taskMeta]) {
      const reply = await requestTask(693, method, { taskId: stagedJobId }, capability);
      assert(reply.error?.code === -32601, "stdio still exposes a retired method: " + method);
    }
  }
  for (const method of ["tasks/get", "tasks/cancel", "tasks/update", "subscriptions/listen"]) {
    const response = await requestTask(694, method, { notifications: { taskIds: [stagedJobId] } }, currentMeta);
    assert(response.error?.code === -32021 && response.error.data?.requiredCapabilities?.extensions?.["io.modelcontextprotocol/tasks"],
      "missing task capability was not reported: " + method);
  }
  for (const [method, params] of [
    ["tasks/get", { task_id: stagedJobId }], ["tasks/get", { taskId: [stagedJobId] }],
    ["tasks/update", { taskId: stagedJobId }], ["tasks/update", { taskId: stagedJobId, input_responses: {} }],
    ["tasks/update", { taskId: stagedJobId, inputResponses: [] }],
    ["subscriptions/listen", { notifications: { taskIds: ["invalid"] } }],
    ...["tasks/get", "tasks/cancel", "tasks/update"].map((method) => [method, { taskId: "job_" + "f".repeat(32), inputResponses: {} }]),
  ]) {
    const reply = await requestTask(6941, method, params);
    assert(reply.error?.code === -32602, method + " did not reject an invalid or absent task");
  }
  for (const method of ["tasks/update", "tasks/cancel"]) {
    const ack = await requestTask(6942, method, { taskId: stagedJobId,
      ...(method === "tasks/update" ? { inputResponses: { obsolete: { response: "ignored" } } } : {}) });
    assert(ack.result?.resultType === "complete" && Object.keys(ack.result).every((key) => ["resultType", "_meta"].includes(key)),
      method + " did not return an empty acknowledgement");
  }
  const cancelledTask = await requestTask(6943, "tasks/get", { taskId: stagedJobId });
  assert(cancelledTask.result?.status === "cancelled" && !("result" in cancelledTask.result),
    "tasks/get must obtain cancellation from the retained job");
  const cancelledRecord = stagedCancelled.result.structuredContent;
  assert(cancelledTask.result.createdAt === cancelledRecord.created_at
    && cancelledTask.result.lastUpdatedAt === cancelledRecord.updated_at
    && Date.parse(cancelledTask.result.lastUpdatedAt) >= Date.parse(cancelledRecord.finished_at),
    "tasks/get did not preserve the recorded update of a real cancelled job");
  assert(!responses.some((item) => item.id === 7), "cancelled tool returned a late response");

  await writeFile(join(workspace, "AGENTS.md"), "Project prompt sentinel: preserve semantic indentation.\n", "utf8");
  await writeFile(join(workspace, "review.txt"), "baseline\n", "utf8");
  for (const argv of [["init", "--quiet"], ["add", "review.txt"]]) {
    const git = spawnSync("git", argv, { cwd: workspace, encoding: "utf8", env: { ...childEnvironment, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" } });
    assert(git.status === 0, "could not prepare real Git diff fixture");
  }
  await writeFile(join(workspace, "review.txt"), "baseline\nreview-diff-sentinel\n", "utf8");
  send({ jsonrpc: "2.0", id: 695, method: "prompts/list", params: {} });
  const promptsListed = await responseFor(695);
  assert(Array.isArray(promptsListed.result?.prompts) && promptsListed.result?.prompts.some((p) => p.name === "agent_instructions"), "prompts/list did not return prompts");

  send({ jsonrpc: "2.0", id: 696, method: "prompts/get", params: { name: "agent_instructions" } });
  const promptGet = await responseFor(696);
  assert(Array.isArray(promptGet.result?.messages), "prompts/get did not return messages array");
  assert(promptGet.result.messages[0].content.text.includes("Project prompt sentinel"), "agent_instructions discarded real project guidance");
  for (const [id, method, params] of [
    [6961, "prompts/get", { name: "code_review" }],
    [6962, "resources/read", { uri: "diff://workspace/unstaged" }],
  ]) {
    send({ jsonrpc: "2.0", id, method, params });
    const response = await responseFor(id);
    const text = response.result?.messages?.[0]?.content?.text || response.result?.contents?.[0]?.text || "";
    assert(text.includes("+review-diff-sentinel"), "prompt/resource discarded actual Git stdout");
  }

  send({ jsonrpc: "2.0", id: 697, method: "resources/list", params: {} });
  const resourcesListed = await responseFor(697);
  assert(Array.isArray(resourcesListed.result?.resources) && resourcesListed.result?.resources.some((r) => r.uri === "diag://runtime/status"), "resources/list did not return resources");
  assert(resourcesListed.result?.resources.some((r) => r.uri === "machine-bridge://help/managed-jobs"), "resources/list omitted help resources");

  send({ jsonrpc: "2.0", id: 698, method: "resources/read", params: { uri: "diag://runtime/status" } });
  const resourceRead = await responseFor(698, 20_000);
  assert(resourceRead.result?.contents?.[0]?.mimeType === "application/json", "resources/read did not return resource contents");

  send({ jsonrpc: "2.0", id: 699, method: "resources/read", params: { uri: "machine-bridge://help/managed-jobs" } });
  const helpRead = await responseFor(699);
  assert(helpRead.result?.contents?.[0]?.mimeType === "text/markdown" && helpRead.result?.contents?.[0]?.text?.length > 100, "resources/read did not return help resource contents");

  send({ jsonrpc: "2.0", id: 6991, method: "resources/read", params: { uri: "unsupported://resource" } });
  const unsupportedRead = await responseFor(6991);
  assert(unsupportedRead.error?.code === -32602 && unsupportedRead.result === undefined,
    `resources/read returned a success envelope for an unsupported URI: ${JSON.stringify(unsupportedRead)}`);

  send({ jsonrpc: "2.0", id: 6992, method: "resources/templates/list", params: {} });
  const templateList = await responseFor(6992);
  for (const record of [promptsListed, resourcesListed, resourceRead, helpRead, templateList]) {
    assert(record.result?.resultType === "complete" && record.result.cacheScope === "private" && record.result.ttlMs === 0,
      "stdio cache policy is missing from a complete result");
  }
  send({ jsonrpc: "2.0", id: 6993, method: "resources/read", params: { uri: "machine-bridge://sdk/tools.d.ts" } });
  assertSdkMatches((await responseFor(6993)).result, modernTools.result.tools, true);

  const detachedMarker = join(workspace, "detached-job-marker.txt");
  const detachedCleanup = join(workspace, "detached-job-cleanup.txt");
  const detachedScript = "setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'detached-complete'),500)";
  send({ jsonrpc: "2.0", id: 700, method: "tools/call", params: { name: "start_job", arguments: {
    name: "survive stdio disconnect",
    steps: [{ argv: [process.execPath, "-e", detachedScript, detachedMarker], timeout_seconds: 10 }],
    finally_steps: [{ argv: [process.execPath, "-e", "require('node:fs').writeFileSync(process.argv[1],'cleanup-complete')", detachedCleanup], timeout_seconds: 10 }],
  } } });
  const detachedAccepted = await responseFor(700);
  const detachedJobId = detachedAccepted.result?.structuredContent?.job_id;
  assert(detachedAccepted.result?.structuredContent?.continues_without_mcp_connection === true && typeof detachedJobId === "string", "managed job was not accepted as connection-independent");

  child.stdin.end();
  const exit = await waitForExit(child, 10_000);
  assert(exit.code === 0, `stdio server exited with ${exit.code}: ${stderr}`);
  assert(!stderr.includes("tool call completed"), "default stdio logging emitted per-call success noise");
  assert(!stderr.includes("tool call failed"), "default stdio logging emitted per-call failure noise");
  await waitForFile(detachedMarker, MANAGED_JOB_SETTLEMENT_WAIT_MS);
  await waitForFile(detachedCleanup, MANAGED_JOB_SETTLEMENT_WAIT_MS);
  assert(await readFile(detachedMarker, "utf8") === "detached-complete", "managed job did not survive stdio disconnect");
  assert(await readFile(detachedCleanup, "utf8") === "cleanup-complete", "managed job finally step did not survive stdio disconnect");
  const state = loadState(canonicalWorkspace, { stateDir });
  const jobRoot = await realpath(join(state.paths.profileDir, "jobs"));
  const resultFile = join(jobRoot, detachedJobId, "result.json");
  try {
    await waitForFile(resultFile, MANAGED_JOB_SETTLEMENT_WAIT_MS);
  } catch (error) {
    const manager = new ManagedJobManager({
      jobRoot,
      workspace: canonicalWorkspace,
      policy: state.policy,
      resources: state.resources,
      resourceStatePath: state.paths.statePath,
    });
    const diagnostic = manager.read({ job_id: detachedJobId });
    const jobDir = join(jobRoot, detachedJobId);
    const files = {};
    for (const name of ["status.json", "result.json", "runner.out.log", "runner.err.log", "runner.pid"]) {
      try { files[name] = await readFile(join(jobDir, name), "utf8"); } catch {}
    }
    throw new Error(`${error.message}; managed_job=${JSON.stringify(diagnostic)}; files=${JSON.stringify(files)}`);
  }
  const detachedResult = JSON.parse(await readFile(resultFile, "utf8"));
  assert(["succeeded", "recovered"].includes(detachedResult.status), `detached managed job ended as ${detachedResult.status}`);

  const envChild = spawn(process.execPath, [
    join(root, "bin", "machine-mcp.mjs"),
    "stdio",
    "--workspace", workspace,
    "--state-dir", stateDir,
  ], {
    cwd: root,
    env: { ...childEnvironment, AGENT_RESOURCE_COORDINATOR_ROOT: resourceCoordinatorRoot, MBM_MCP_COMPAT: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let envStderr = "";
  envChild.stderr.on("data", (chunk) => { envStderr = appendBounded(envStderr, chunk); });
  try {
    const envRl = readline.createInterface({ input: envChild.stdout, crlfDelay: Infinity });
    const envResponses = [];
    envRl.on("line", (line) => {
      try { envResponses.push(JSON.parse(line)); } catch { /* best-effort parse */ }
    });
    envChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 101, method: "initialize", params: { protocolVersion: "2024-11-05" } }) + "\n");
    envChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 102, method: "tools/list", params: {} }) + "\n");
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && envResponses.length < 2) {
      await new Promise((resolveTimeout) => { setTimeout(resolveTimeout, 50); });
    }
    const initializeResponse = envResponses.find((response) => response.id === 101);
    const missingMetadataResponse = envResponses.find((response) => response.id === 102);
    assert(initializeResponse?.error?.code === -32601,
      `MBM_MCP_COMPAT unexpectedly enabled initialize compatibility: ${JSON.stringify(initializeResponse)} stderr=${envStderr}`);
    assert(missingMetadataResponse?.error?.code === -32602
        && (missingMetadataResponse.error.message.includes("Missing required request metadata")
          || missingMetadataResponse.error.message.includes("Unsupported protocol version")),
      `MBM_MCP_COMPAT unexpectedly supplied missing request metadata: ${JSON.stringify(missingMetadataResponse)} stderr=${envStderr}`);
    envRl.close();
    envChild.stdin.end();
    await waitForExit(envChild, 5000);
  } finally {
    if (envChild.exitCode === null) envChild.kill("SIGKILL");
  }

  {
    let eofStderr = "";
    const eofChild = spawn(process.execPath, [
      join(root, "bin", "machine-mcp.mjs"),
      "stdio",
      "--workspace", workspace,
      "--state-dir", stateDir,
    ], {
      cwd: workspace,
      env: { ...childEnvironment, AGENT_RESOURCE_COORDINATOR_ROOT: resourceCoordinatorRoot },
      stdio: ["pipe", "pipe", "pipe"],
    });
    eofChild.stderr.on("data", (chunk) => { eofStderr += chunk; });
    const eofStarted = join(workspace, "stdio-eof-started.txt");
    const eofLateEffect = join(workspace, "stdio-eof-late-effect.txt");
    const eofScript = 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], "started"); setTimeout(() => fs.writeFileSync(process.argv[2], "late"), 1500);';
    eofChild.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 90, method: "tools/call",
      params: { name: "run_process", arguments: { argv: [process.execPath, "-e", eofScript, eofStarted, eofLateEffect], timeout_seconds: 30 }, _meta: currentMeta },
    }) + "\n");
    await waitForFile(eofStarted, 10_000);
    eofChild.stdin.end();
    await waitForExit(eofChild, 10_000);
    await new Promise((resolvePromise) => { setTimeout(resolvePromise, 2000); });
    let eofLateEffectExists = true;
    try { await readFile(eofLateEffect); } catch { eofLateEffectExists = false; }
    assert(!eofLateEffectExists, `stdio EOF did not cancel an already-running tool process; stderr=${eofStderr}`);
  }

  {
    const rejected = spawnSync(process.execPath, [join(root, "bin", "machine-mcp.mjs"), "stdio", "--progressive"], {
      cwd: root, env: childEnvironment, encoding: "utf8", timeout: 5000,
    });
    assert(rejected.status !== 0 && /host-side tool discovery/.test(rejected.stderr),
      "legacy progressive flag was not rejected with migration guidance");
    let catalogStderr = "";
    const catalogChild = spawn(process.execPath, [join(root, "bin", "machine-mcp.mjs"), "stdio",
      "--workspace", workspace, "--state-dir", stateDir, "--profile", "review", "--all-tools"], {
      cwd: root, env: { ...childEnvironment, MBM_PROGRESSIVE_TOOLS: "1" }, stdio: ["pipe", "pipe", "pipe"],
    });
    catalogChild.stderr.on("data", (chunk) => { catalogStderr = appendBounded(catalogStderr, chunk); });
    const catalogRl = readline.createInterface({ input: catalogChild.stdout, crlfDelay: Infinity });
    const messages = [];
    catalogRl.on("line", (line) => { try { messages.push(JSON.parse(line)); } catch {} });
    const request = async (id, method, params = {}) => {
      catalogChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: modernMeta } }) + "\n");
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && !messages.some((m) => m.id === id && (m.result || m.error))) {
        await new Promise((resolvePromise) => { setTimeout(resolvePromise, 25); });
      }
      const response = messages.find((m) => m.id === id && (m.result || m.error));
      assert(response, `stable-catalog request ${id} did not settle: ${catalogStderr}`);
      return response;
    };
    try {
      const before = await request(201, "tools/list");
      assert(before.result.tools.length > 9 && before.result.tools.some((t) => t.name === "list_files"),
        "stable catalog withheld tools until a resolver call");
      const sdk = await request(205, "resources/read", { uri: "machine-bridge://sdk/tools.d.ts" });
      assertSdkMatches(sdk.result, before.result.tools, false);
      const unavailable = await request(206, "tools/call", { name: "exec_command", arguments: {} });
      assert(unavailable.error?.code === -32602, "unavailable tool was not rejected before validation");
      const discovery = await request(200, "server/discover");
      assert(discovery.result.capabilities.tools.listChanged === false, "static catalog advertised per-session changes");
      const subscription = await request(2001, "subscriptions/listen", { notifications: { toolsListChanged: true } });
      assert(subscription.result.resultType === "complete", "unsupported subscription retained session state");
      const listing = await request(202, "tools/call", { name: "list_files", arguments: { path: workspace } });
      assert(!listing.error && !listing.result.isError, "non-core tool required prior resolver activation");
      const resolved = await request(203, "tools/call", { name: "resolve_task_capabilities",
        arguments: { task: "review git changes", activate_tool_groups: ["git"] } });
      assert(!resolved.error && !resolved.result.isError, "advisory capability resolver failed");
      const after = await request(204, "tools/list");
      assert(JSON.stringify(before.result.tools) === JSON.stringify(after.result.tools),
        "tools/list changed as a side effect of a resolver request");
      assert(!messages.some((m) => m.method === "notifications/tools/list_changed"), "static catalog emitted a session update");
      catalogChild.stdin.end();
      await waitForExit(catalogChild, 5000);
    } finally {
      catalogRl.close();
      if (catalogChild.exitCode === null) catalogChild.kill("SIGKILL");
    }
  }

  console.log("stdio MCP integration test ok");
} finally {
  clearInterval(resourceHostSampleTimer);
  if (child.exitCode === null) child.kill("SIGKILL");
  rl.close();
  await rm(temp, { recursive: true, force: true }).catch(() => {});
}

function assertSdkMatches(result, tools, isFull) {
  const source = result?.contents?.[0]?.text || "";
  const names = [...source.matchAll(/\bfunction\s+(\w+)\(/g)].map((match) => match[1]);
  const projected = new Set(names);
  assert(projected.size === names.length && projected.has("exec_command") === isFull && projected.has("server_info")
    && JSON.stringify(names.sort()) === JSON.stringify(tools.map((tool) => tool.name).sort()),
  "visible SDK and policy catalog differ");
  assert(result.ttlMs === 0 && result.cacheScope === "private", "SDK cache shared across authorities");
}

function send(value) {
  if (value && typeof value === "object" && typeof value.method === "string") {
    if (value.params === undefined) {
      sendRaw({ ...value, params: { _meta: currentMeta } });
      return;
    }
    if (value.params && typeof value.params === "object" && !Array.isArray(value.params) && !Object.hasOwn(value.params, "_meta")) {
      sendRaw({ ...value, params: { ...value.params, _meta: currentMeta } });
      return;
    }
  }
  sendRaw(value);
}

function sendRaw(value) {
  child.stdin.write(`${JSON.stringify(value)}\n`);
}

function responseFor(id, timeoutMs = 5_000) {
  const existingIndex = responses.findIndex((item) => item.id === id);
  if (existingIndex >= 0) return Promise.resolve(responses.splice(existingIndex, 1)[0]);
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
      rejectPromise(new Error(`timed out waiting for JSON-RPC id ${id}; pid=${child.pid}; exit=${child.exitCode}; signal=${child.signalCode}; stderr=${stderr}`));
    }, timeoutMs);
    const waiter = { id, resolve(value) { clearTimeout(timer); resolvePromise(value); } };
    waiters.push(waiter);
  });
}

function flushWaiters() {
  for (const waiter of [...waiters]) {
    const responseIndex = responses.findIndex((item) => item.id === waiter.id);
    if (responseIndex < 0) continue;
    const [value] = responses.splice(responseIndex, 1);
    waiters.splice(waiters.indexOf(waiter), 1);
    waiter.resolve(value);
  }
}

function waitForExit(processChild, timeoutMs) {
  if (processChild.exitCode !== null) return Promise.resolve({ code: processChild.exitCode, signal: processChild.signalCode });
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`stdio child did not exit; stderr=${stderr}`)), timeoutMs);
    processChild.once("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal });
    });
  });
}

async function waitForFile(path, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { await readFile(path); return; } catch {}
    await new Promise((resolvePromise) => { setTimeout(resolvePromise, 50); });
  }
  throw new Error(`timed out waiting for file: ${path}`);
}

function appendBounded(current, chunk) {
  const next = current + String(chunk);
  return next.length > 64_000 ? next.slice(-64_000) : next;
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function fail(message) {
  throw new Error(message);
}
