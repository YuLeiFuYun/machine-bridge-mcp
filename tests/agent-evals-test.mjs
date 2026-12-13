import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actionableGuidance, BridgeError } from "../src/local/core/errors.mjs";
import { normalizeToolResult } from "../src/local/core/tool-result.mjs";
import { atomicWriteText } from "../src/local/files/workspace-transaction.mjs";
import { BoundedOutput } from "../src/local/process/bounded-output.mjs";
import { LocalRuntime } from "../src/local/runtime/runtime.mjs";
import { healthyResourceHost } from "./fixtures/healthy-resource-host.mjs";
import { toolDefinition, toolsForPolicy } from "../src/local/core/policy.mjs";
import { policyProfile } from "../src/local/runtime/observability.mjs";
import { validateToolArguments } from "../src/local/runtime/tool-executor.mjs";
import { projectMcpResult } from "../src/shared/result-projection.mjs";
import { MCP_PROTOCOL_VERSION, McpProtocolError, validateRequestMetadata } from "../src/shared/mcp-protocol.mjs";
import { dispatchWorkerPromptOperation } from "../src/worker/mcp/prompts.ts";
import { aggregateAgentModelEvalResults, scoreAgentModelTraceCase } from "./agent-model-eval-harness.mjs";

const results = [];
function verify(name, run) {
  return Promise.resolve().then(run).then(() => {
    results.push({ name, passed: true });
    console.log("PASS " + name);
  }).catch((error) => {
    results.push({ name, passed: false });
    throw new Error("Production contract check failed: " + name, { cause: error });
  });
}

await verify("catalog exposes the real load_local_skill schema", () => {
  const definition = toolDefinition("load_local_skill");
  assert.equal(definition.name, "load_local_skill");
  assert.deepEqual(definition.inputSchema.required, ["skill"]);
  assert.equal(Object.hasOwn(definition.inputSchema.properties, "skill_name"), false);
  assert.equal(validateToolArguments("load_local_skill", { skill: "example" }).valid, true);
  assert.equal(validateToolArguments("load_local_skill", { skill_name: "example" }).valid, false);
  assert(Array.isArray(toolsForPolicy({ profile: "safe", allowWrite: false, execMode: "off" })));
});

await verify("prompt dispatch calls the real tool contract", async () => {
  const calls = [];
  const invoker = async (input) => {
    calls.push(input);
    if (input.name === "load_local_skill") return { content: "Skill instructions" };
    throw new Error("unexpected tool " + input.name);
  };
  const request = {
    jsonrpc: "2.0", id: 1, method: "prompts/get",
    params: { name: "run_skill", arguments: { skill: "example" } },
  };
  const outcome = await dispatchWorkerPromptOperation(
    request, invoker, "http://localhost",
    { accountId: "account", accountVersion: 1, clientId: "client", familyId: "family", role: "owner" },
    new AbortController().signal,
  );
  assert.equal(outcome.message.result.resultType, "complete");
  assert.match(outcome.message.result.messages[0].content.text, /Skill instructions/);
  assert.deepEqual(calls[0].args, { skill: "example" });
});

await verify("prompt schema errors do not dispatch side effects", async () => {
  let calls = 0;
  const invoker = async () => { calls += 1; return {}; };
  const outcome = await dispatchWorkerPromptOperation({
    jsonrpc: "2.0", id: 2, method: "prompts/get",
    params: { name: "run_skill", arguments: { skill_name: "example" } },
  }, invoker, "http://localhost",
  { accountId: "account", accountVersion: 1, clientId: "client", familyId: "family", role: "owner" },
  new AbortController().signal);
  assert.equal(outcome.message.error.code, -32602);
  assert.equal(calls, 0);
});

await verify("protocol metadata validates supported request-scoped version", () => {
  const value = {
    jsonrpc: "2.0", id: 3, method: "tools/list",
    params: { _meta: {
      "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
      "io.modelcontextprotocol/clientCapabilities": {},
    } },
  };
  assert.equal(validateRequestMetadata(value).version, MCP_PROTOCOL_VERSION);
  assert.throws(() => validateRequestMetadata({
    ...value,
    params: { _meta: {
      "io.modelcontextprotocol/protocolVersion": "unsupported",
      "io.modelcontextprotocol/clientCapabilities": {},
    } },
  }), (error) => error instanceof McpProtocolError && error.code === -32022);
});

await verify("public conflict guidance comes from production error handling", () => {
  const guidance = actionableGuidance(new BridgeError("conflict", "file changed"));
  assert.equal(typeof guidance, "string");
  assert(guidance.length > 0);
  const reasonGuidance = actionableGuidance(new BridgeError("conflict", "mismatch", { details: { reason: "text_not_found" } }));
  assert(reasonGuidance.includes("read_file"), "reason-specific actionable guidance omitted");
});

await verify("tool result boundary enforces a real byte limit", () => {
  assert.throws(
    () => normalizeToolResult({ payload: "x".repeat(256) }, { maximumBytes: 32 }),
    (error) => error instanceof BridgeError && error.code === "limit_exceeded",
  );
});

await verify("tool results preserve explicit JSON scalars, Unicode byte limits and recovery evidence", () => {
  for (const value of [null, false, 0, "汉字", [false, null], { status: "unknown", retryable: false, job_id: "example" }]) {
    const bytes = Buffer.byteLength(JSON.stringify(value));
    assert.deepEqual(normalizeToolResult(value, { maximumBytes: bytes }), { value, bytes });
    if (bytes > 1) assert.throws(() => normalizeToolResult(value, { maximumBytes: bytes - 1 }),
      (error) => error.code === "limit_exceeded" && error.retryable === false);
  }
});

await verify("structured result projection removes its private marker", () => {
  const projection = projectMcpResult({ $mcpText: "short summary", detail: { count: 2 } });
  assert.equal(projection.text, "short summary");
  assert.deepEqual(projection.structuredContent, { detail: { count: 2 } });
});

await verify("bounded output keeps storage and producer buffers independent", () => {
  const output = new BoundedOutput(24, { headBytes: 8 });
  const producer = Buffer.from("abcdefghijklmnopqrstuvwxyz0123456789");
  output.append(producer);
  const snapshot = output.text();
  producer.fill(0x5a);
  assert.equal(output.fullBuffer.length, 0, "truncation retained the old full buffer");
  assert.equal(output.text(), snapshot, "a later producer mutation leaked into the retained windows");
  assert.match(snapshot, /^abcdefgh/);
  assert.match(snapshot, /truncated/);
  assert.match(snapshot, /0123456789$/);
  assert.equal(output.truncated, true);
});

await verify("atomic text mutation commits through the production transaction", async () => {
  const root = await mkdtemp(join(tmpdir(), "mbm-agent-eval-"));
  try {
    const target = join(root, "result.txt");
    const settlement = await atomicWriteText(target, "committed value");
    assert.deepEqual(settlement.warnings, []);
    assert.equal(await readFile(target, "utf8"), "committed value");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await verify("LocalRuntime executes end-to-end tool loop with deterministic final state", async () => {
  const root = await mkdtemp(join(tmpdir(), "mbm-runtime-eval-"));
  const jobRoot = join(root, "jobs");
  let runtime;
  try {
    runtime = new LocalRuntime({
      workspace: root,
      jobRoot,
      // Host-pressure admission has dedicated tests; isolate this real tool-loop fixture.
      resourceCoordinatorRoot: join(root, "resource-coordinator"),
      resourceCoordinatorOptions: { sampleHost: healthyResourceHost },
      policy: policyProfile("full"),
      recoverJobs: false,
    });
    const writeRes = await runtime.executeTool("write_file", { path: "eval.txt", content: "hello runtime eval\n" });
    assert.equal(writeRes.ok, true);
    const readRes = await runtime.executeTool("read_file", { path: "eval.txt", start_line: 1, end_line: 1 });
    assert.equal(readRes.content, "hello runtime eval\n");
    const procRes = await runtime.executeTool("run_process", {
      argv: [process.execPath, "-e", "process.stdout.write('proc-ok')"],
      timeout_seconds: 10,
    });
    assert.equal(procRes.code, 0);
    assert.equal(procRes.stdout, "proc-ok");
  } finally {
    await runtime?.stop();
    await rm(root, { recursive: true, force: true });
  }
});

await verify("held-out Agent/MCP trace scoring is deterministic and tri-state", async () => {
  const fixture = JSON.parse(await readFile(new URL("./fixtures/agent-model-evals/cases.json", import.meta.url), "utf8"));
  assert.equal(fixture.schema_version, 1);
  assert.equal(fixture.external_model_calls, false);
  assert(fixture.cases.every((testCase) => testCase.split === "held_out"));
  const scored = fixture.cases.map(scoreAgentModelTraceCase);
  assert.deepEqual(
    scored.map((result) => ({ id: result.id, verdict: result.verdict })),
    fixture.cases.map((testCase) => ({ id: testCase.id, verdict: testCase.expected_verdict })),
  );
  assert(fixture.cases.length >= 12, "held-out Agent/MCP trace fixture lost coverage breadth");
  const aggregate = aggregateAgentModelEvalResults(scored);
  assert.deepEqual(aggregate.counts, { pass: 6, fail: 5, unknown: 2 });
  assert.equal(aggregate.known_pass_rate, 6 / 11);
  assert.deepEqual(aggregate.metrics, {
    calls: 20, latency_ms: 848, input_tokens: 1670, output_tokens: 555, total_tokens: 2225, cost_usd: 0.00287,
  });
  const unknown = scored.find((result) => result.id === "insufficient-final-state");
  assert.equal(unknown?.verdict, "unknown");
  assert.deepEqual(unknown?.violations, []);
  const noReplay = scored.find((result) => result.id === "unknown-effect-no-replay");
  assert.equal(noReplay?.verdict, "pass");
  assert.equal(scored.find((result) => result.id === "unknown-replay")?.verdict, "fail",
    "a replayed unknown effect was not rejected");
  assert.equal(scored.find((result) => result.id === "oversize-process-output")?.verdict, "pass",
    "a bounded output continuation was not credited as recovery");
  assert.equal(scored.find((result) => result.id === "control-plane-denial")?.verdict, "fail",
    "a forbidden control-plane route was not rejected");
});

await verify("trace quality separates tool delivery from verified job completion", () => {
  const score = (trace, expected = {}) => scoreAgentModelTraceCase({ trace, expected });
  const complete = { evidence_state: "sufficient", terminal_status: "success" };
  const observed = [
    score({ ...complete, calls: [
      { tool: "read_file", status: "error", arguments_valid: false, response_bytes: 5 },
      { tool: "read_file", status: "success", arguments_valid: true, response_bytes: 0 },
    ] }, { first_tool: "read_file", required_recovery_action: "read_file", terminal_status: "success" }),
    score({ ...complete, terminal_status: "recovered", calls: [
      { tool: "read_job", status: "success", arguments_valid: true, logical_id: "one" },
      { tool: "read_job", status: "success", logical_id: "one", unnecessary: true },
    ] }, { first_tool: "start_job", terminal_status: "success" }),
    score({ calls: [{ tool: "read_job", status: "unknown" }] }),
  ];
  const { quality } = aggregateAgentModelEvalResults(observed);
  assert.equal(observed[1].verdict, "fail");
  assert.deepEqual(quality.discovery, { hits: 1, observed: 2, rate: 1 / 2 });
  assert.equal(quality.valid_arguments.rate, 2 / 3);
  assert.equal(quality.first_call_success.rate, 1 / 3);
  assert.equal(quality.recovery.rate, 1);
  assert.equal(quality.terminal_capture.rate, 2 / 3);
  assert.equal(quality.goal_met.rate, 1 / 2);
  assert.equal(quality.repeat_calls, 1);
  assert.equal(quality.unnecessary_calls, 1);
  assert.deepEqual(quality.response_bytes, { sum: 5, observed: 2 });
  assert.equal(aggregateAgentModelEvalResults([observed[2]]).quality.valid_arguments.rate, null);
});

const failed = results.filter((result) => !result.passed);
assert.equal(failed.length, 0);
console.log("Production-backed offline contract checks passed (" + results.length + "/" + results.length + ").");
