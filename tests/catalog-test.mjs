import strictAssert from "node:assert/strict";
import { serverInfoTool, jobMonitorRenderTool, jobMonitorClaimTool, jobMonitorReadTool, workspaceTools } from "../src/worker/mcp/tool-catalog.ts";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolCatalogDigest, assertToolSchemaContract, readToolSchemaBaselines } from "../scripts/lib/release.mjs";
import { workerCatalogForRole } from "../src/worker/mcp/tool-authority.ts";
import { CODE_MODE_SDK_RESOURCE_URI, readHelpResource } from "../src/shared/help-resources.mjs";
import { CORE_CORNERSTONE_TOOL_NAMES, PROGRESSIVE_TOOL_GROUPS } from "../src/shared/tool-groups.mjs";
import { MAX_TOOL_SELECTION_TEXT_CHARACTERS, toolSelectionText } from "../src/local/runtime/call-registry.mjs";
import toolSecurityContract from "../src/shared/tool-security-contract.json" with { type: "json" };
import { readFile, mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { allToolNames, MCP_INSTRUCTIONS, toolResult, policyProfile, toolsForPolicy } from "../src/local/runtime/observability.mjs";
import { runtimeToolHandlerNames } from "../src/local/runtime/runtime.mjs";
import { operationMayHaveSideEffects } from "../src/local/core/operation-risk.mjs";
import { tagToolSchemaGeneration } from "../src/shared/mcp-protocol.mjs";

const catalog = JSON.parse(await readFile(new URL("../src/shared/tool-catalog.json", import.meta.url), "utf8"));
const metadata = JSON.parse(await readFile(new URL("../src/shared/server-metadata.json", import.meta.url), "utf8"));
// Budget the final, tagged projections; raw JSON alone misses Worker augmentation.
const hostedTools = [serverInfoTool, jobMonitorRenderTool, jobMonitorClaimTool, jobMonitorReadTool, ...workspaceTools];
const finalLocalTools = toolsForPolicy(policyProfile("full")).map((tool) => tagToolSchemaGeneration(tool, Number(metadata.toolSchemaGeneration)));
assert(Buffer.byteLength(JSON.stringify(finalLocalTools)) <= 106_000, "final local catalog exceeded its byte budget");
assert(Buffer.byteLength(JSON.stringify(hostedTools)) <= 133_000, "final hosted catalog exceeded its byte budget");
assert(hostedTools.reduce((sum, tool) => sum + tool.description.length, 0) <= 41_000,
  "final hosted descriptions exceeded their character budget");
assert(hostedTools.every((tool) => tool.description.length <= 2_400), "one hosted description exceeded its character budget");
const appOnly = hostedTools.filter((tool) => {
  const visibility = tool._meta?.ui?.visibility;
  return Array.isArray(visibility) && new Set(visibility).has("app") && !new Set(visibility).has("model");
});
strictAssert.deepEqual(appOnly.map((tool) => tool.name).sort(), ["claim_job_monitor", "read_job_monitor"],
  "app-only job-monitor visibility drifted");
// Compare the published signatures, not just their source definitions. Reading
// a narrower role after owner must not reuse either the tool list or the SDK.
for (const role of ["owner", "operator", "editor", "reviewer"]) {
  for (const native of [true, false]) {
    const view = workerCatalogForRole(role, native);
    const signatures = new Map(Array.from(readHelpResource(CODE_MODE_SDK_RESOURCE_URI, view.tools)
      .matchAll(/^  function (\w+)\(.*?\): Promise<(.+)>;$/gm), (match) => [match[1], match[2]]));
    strictAssert.deepEqual([...signatures.keys()], view.names);
    if (role !== "owner") {
      strictAssert.equal(signatures.has("start_job"), false);
      continue;
    }
    for (const tool of ["exec_command", "run_process", "run_local_command", "start_job", "stage_job"]) {
      strictAssert.match(signatures.get(tool), /\brecovery_key\?: string/);
      strictAssert.match(signatures.get(tool), /\bcontrol_key\?: string/);
    }
    const read = signatures.get("read_job");
    strictAssert.match(read, /\bmain_outcome: string/);
    strictAssert.match(read, /\bresult\?: Record<string, unknown>/);
    strictAssert.doesNotMatch(read, /\b(?:control_key|recovery_key)\b/);
    strictAssert.equal(/\bui_monitor_claimed\?: boolean/.test(read), native);
    strictAssert.match(signatures.get("cancel_job"), /\bcancellation_outcome: string/);
  }
}
const outputContract = JSON.parse(await readFile(new URL("./fixtures/tool-output-contract.json", import.meta.url), "utf8"));
const JSON_SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const taggedTool = tagToolSchemaGeneration({ description: "Example tool." }, 49);
assert(taggedTool.description === "Example tool. Tool schema generation 49.", "tool schema generation marker is missing or malformed");
assert(tagToolSchemaGeneration(taggedTool, 49) === taggedTool, "tool schema generation tagging is not idempotent");
const observedProperties = catalog.find(tool => tool.name === "computer_observe").outputSchema.properties;
strictAssert.equal(observedProperties.set_of_marks.type, "array");
strictAssert.equal(observedProperties.set_of_marks_svg.type, "string");
strictAssert.equal(observedProperties.set_of_marks_omitted_reason.type, "string");
const activationSchema = catalog.find((tool) => tool.name === "resolve_task_capabilities").inputSchema.properties.activate_tool_groups.items;
assert(JSON.stringify([...activationSchema.enum].sort()) === JSON.stringify(Object.keys(PROGRESSIVE_TOOL_GROUPS).sort()), "legacy activation syntax no longer matches group metadata");
assert(CORE_CORNERSTONE_TOOL_NAMES.has("resolve_task_capabilities"), "tool resolver is missing from the core metadata");
const groupedNames = new Set([...CORE_CORNERSTONE_TOOL_NAMES, ...Object.values(PROGRESSIVE_TOOL_GROUPS).flat()]);
const policyContract = JSON.parse(await readFile(new URL("../src/shared/policy-contract.json", import.meta.url), "utf8"));
assert(policyContract.defaultProfile === "full", "default policy profile is an explicit full-authority product contract and must not be narrowed incidentally");
assert(metadata.name === "machine-bridge-mcp", "shared server name is invalid");
assert(metadata.protocolVersion === "2026-07-28", "shared primary protocol version is invalid");
assert(JSON.stringify(metadata.supportedProtocolVersions) === JSON.stringify(["2026-07-28"]), "supported protocol inventory is not current-only");
assert(!Object.hasOwn(metadata, "remoteHttpInitializationCompatibilityVersions"),
  "shared metadata must not advertise removed remote initialization compatibility");
assert(!Object.hasOwn(metadata, "modernProtocolVersions") && !Object.hasOwn(metadata, "legacyProtocolVersions"), "shared metadata retained protocol-era compatibility inventories");
assert(Array.isArray(metadata.instructions) && metadata.instructions.length >= 4, "shared server instructions are missing");
assert(metadata.instructions.some((line) => line.includes("never use a hosted GitHub connector or ChatGPT GitHub plugin") && line.includes("stop rather than substitute")), "shared instructions omitted the fail-closed local GitHub control-plane rule");
assert(metadata.instructions.some((line) => line.includes("Straightforward file, Git, and shell work") && line.includes("instead of adding a resolver call")), "shared instructions still require an unnecessary capability-resolution round trip for direct work");
assert(metadata.instructions.some((line) => line.includes("child exit code") && line.includes("forced-command refusal") && line.includes("downstream target evidence")), "shared instructions do not distinguish a spawned nested-command refusal from Machine Bridge policy denial");
assert(MCP_INSTRUCTIONS === metadata.instructions.join("\n"), "runtime MCP instructions differ from shared metadata");
assert(metadata.instructions.some((line) => [
  "If continue_same_response=true and the terminal result is still needed",
  "continue bounded read_job follow-up while calls are accepted",
].every((fragment) => line.includes(fragment))),
"shared instructions omitted bounded same-response continuation while the result is needed");
assert(metadata.instructions.some((line) => [
  "do not split that work into one-step calls merely because a host deadline is assumed",
  "Stop or hand off only at an actual host/tool boundary",
  "external input or authorization is required",
  "user explicitly requested a checkpoint",
].every((fragment) => line.includes(fragment))),
"shared instructions replaced observed continuation boundaries with an assumed deadline");
// Shared instructions affect every session, even when discovery returns a narrow role.
const instructionCharacters = MCP_INSTRUCTIONS.length;
assert(instructionCharacters <= 5_000,
  `shared server instructions grew to ${instructionCharacters} characters; the per-session budget is 5,000`);
const workerSource = await readFile(new URL("../src/worker/index.ts", import.meta.url), "utf8");
const workerCatalogSource = await readFile(new URL("../src/worker/mcp/tool-catalog.ts", import.meta.url), "utf8");
const workerMcpConfigSource = await readFile(new URL("../src/worker/room/server-info.ts", import.meta.url), "utf8");
const workerMetadataSource = await readFile(new URL("../src/worker/room/entry.ts", import.meta.url), "utf8");
assert(workerSource.includes('./room/server-info.ts'), "Worker entrypoint bypasses the MCP configuration boundary");
assert(workerMcpConfigSource.includes('../shared/server-metadata.json')
  && workerMetadataSource.includes('../shared/server-metadata.json'),
"Worker MCP and discovery metadata do not derive from shared server metadata");
assert(!workerSource.includes("const MCP_INSTRUCTIONS = ["), "Worker retains a second hand-maintained instruction catalog");
assert(!workerSource.includes('const MCP_PROTOCOL_VERSION = "'), "Worker retains a second hand-maintained protocol version");

const names = catalog.map((tool) => tool.name);
const unique = new Set(names);
assert(names.length === unique.size, "tool catalog contains duplicate names");
const securityNames = Object.keys(toolSecurityContract.tools || {});
assert(JSON.stringify([...securityNames].sort()) === JSON.stringify([...names].sort()), "static tool security contract must have exact catalog parity");
const descriptionCharacters = catalog.reduce((sum, tool) => sum + tool.description.length, 0);
const longestDescription = Math.max(...catalog.map((tool) => tool.description.length));
assert(descriptionCharacters <= 24_000, `tool descriptions grew to ${descriptionCharacters} characters; reduce prose or deliberately re-baseline the 24,000-character budget`);
assert(longestDescription <= 1_500, `one tool description grew to ${longestDescription} characters; the per-tool budget is 1,500`);
assert(names[0] === "server_info", "server_info must remain the first catalog tool");
assert(JSON.stringify(names) === JSON.stringify(allToolNames()), "runtime tool inventory differs from catalog");
assert(JSON.stringify([...runtimeToolHandlerNames()].sort()) === JSON.stringify([...names].sort()), "local runtime handler inventory differs from catalog");
assert(operationMayHaveSideEffects("__future_unreviewed_tool") === true,
  "unknown future tools must fail closed as side-effecting at the audit boundary");
const computerActionSchema = catalog.find((tool) => tool.name === "computer_act")?.inputSchema;
assert(computerActionSchema?.properties?.post_screenshot?.default === "auto"
  && !Object.hasOwn(computerActionSchema.properties, "include_post_screenshot")
  && Number.isSafeInteger(metadata.toolSchemaGeneration) && metadata.toolSchemaGeneration > 0,
"computer_act exposes retired screenshot compatibility or an outdated schema generation");

const DURABLE_PROCESS_TOOLS = new Set(["run_process", "run_local_command", "exec_command"]);
const VALID_AVAILABILITIES = new Set(["always", "write", "direct-exec", "write+direct-exec", "shell-exec", "full"]);
for (const tool of catalog) {
  assert(typeof tool.name === "string" && /^[a-z][a-z0-9_]*$/.test(tool.name), `invalid tool name: ${tool.name}`);
  assert(typeof tool.title === "string" && tool.title.length > 0, `${tool.name} is missing title`);
  assert(typeof tool.description === "string" && tool.description.length > 20, `${tool.name} has an insufficient description`);
  const staticSecurity = toolSecurityContract.tools?.[tool.name];
  assert(staticSecurity && ["read-only", "side-effecting"].includes(staticSecurity.effect), `${tool.name} is missing static security effect classification`);
  assert(typeof staticSecurity.family === "string" && staticSecurity.family.length > 0, `${tool.name} is missing static security family classification`);
  const selectionText = toolSelectionText(tool);
  assert(selectionText.length > 0 && selectionText.length <= MAX_TOOL_SELECTION_TEXT_CHARACTERS, `${tool.name} selection text is unbounded`);
  assert(selectionText === toolSelectionText({ ...tool, description: tool.description + " injected-routing-only-token" }), `${tool.name} deterministic ranking still depends on operational description prose`);
  if (DURABLE_PROCESS_TOOLS.has(tool.name)) {
    assert(Array.isArray(tool.inputSchema?.required), `${tool.name} durable schema must declare its required fields statically`);
  }
  assert(VALID_AVAILABILITIES.has(tool.availability), `${tool.name} has invalid availability`);
  assert(tool.inputSchema?.type === "object", `${tool.name} inputSchema must be an object`);
  assert(tool.inputSchema?.additionalProperties === false, `${tool.name} inputSchema must reject unknown fields`);
  assert(tool.outputSchema?.type === "object", `${tool.name} outputSchema must be an object`);
  assert(tool.outputSchema?.properties && typeof tool.outputSchema.properties === "object", `${tool.name} outputSchema must declare properties`);
  const observed = outputContract.tools?.[tool.name];
  assert(observed, `${tool.name} has no entry in the observed output contract`);
  for (const field of Object.keys(tool.outputSchema.properties)) {
    assert(Object.hasOwn(observed.properties, field),
      `${tool.name} outputSchema declares "${field}", which no real invocation returned`);
  }
  const requiredOutput = tool.outputSchema.required;
  assert(requiredOutput === undefined
    || (Array.isArray(requiredOutput) && requiredOutput.every((field) => Object.hasOwn(tool.outputSchema.properties, field))),
  `${tool.name} outputSchema requires a field it does not declare`);
  const conditionalSet = new Set(observed.conditional || []);
  const injectedSet = new Set(observed.stdio_injected || []);
  const expectedRequired = (observed.required || []).filter((field) => Object.hasOwn(observed.properties, field)
    && !conditionalSet.has(field)
    && !injectedSet.has(field));
  assert(JSON.stringify(requiredOutput || []) === JSON.stringify(expectedRequired),
    `${tool.name} outputSchema required fields drifted from the observed contract`);
  for (const field of requiredOutput || []) {
    assert(!conditionalSet.has(field),
      `${tool.name} outputSchema marks conditional field "${field}" as required`);
  }
  for (const [field, schema] of Object.entries(tool.outputSchema.properties)) {
    assert(schema && typeof schema === "object" && !Array.isArray(schema), `${tool.name} outputSchema field "${field}" is not an object schema`);
    if (schema.type === undefined) {
      assert(Object.keys(schema).length === 0, `${tool.name} outputSchema field "${field}" has no JSON type and no unconstrained marker`);
      continue;
    }
    assert(JSON_SCHEMA_TYPES.has(schema.type), `${tool.name} outputSchema field "${field}" has no JSON type`);
    assert(schema.type !== "null", `${tool.name} outputSchema field "${field}" froze a single null observation`);
  }
  for (const field of observed.stdio_injected || []) {
    assert(!Object.hasOwn(tool.outputSchema.properties, field),
      `${tool.name} outputSchema advertises transport-injected field "${field}" as a tool output`);
  }
  for (const field of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
    assert(typeof tool.annotations?.[field] === "boolean", `${tool.name} annotation ${field} is missing`);
  }
  assert(tool.annotations.readOnlyHint === !operationMayHaveSideEffects(tool.name),
    `${tool.name} read-only annotation drifted from the local side-effect security classification`);
}

const review = new Set(toolsForPolicy({ profile: "review", allowWrite: false, execMode: "off" }).map((tool) => tool.name));
const edit = new Set(toolsForPolicy({ profile: "edit", allowWrite: true, execMode: "off" }).map((tool) => tool.name));
const agent = new Set(toolsForPolicy({ profile: "agent", allowWrite: true, execMode: "direct" }).map((tool) => tool.name));
const full = new Set(toolsForPolicy({ profile: "full", origin: "explicit", revision: 5, allowWrite: true, execMode: "shell", unrestrictedPaths: true, minimalEnv: false, exposeAbsolutePaths: true }).map((tool) => tool.name));

assert(review.has("read_file") && review.has("list_jobs") && review.has("read_job") && review.has("list_local_resources") && !review.has("write_file") && !review.has("run_process"), "review profile inventory is invalid");
assert(edit.has("apply_patch") && !edit.has("run_process"), "edit profile inventory is invalid");
assert(agent.has("run_process") && agent.has("start_job") && !agent.has("exec_command") && !agent.has("generate_ssh_key_resource"), "agent profile inventory is invalid");
assert(review.has("list_local_applications") && edit.has("list_local_applications") && agent.has("list_local_applications"),
  "read-only application discovery did not remain available across policy profiles");
for (const fullOnly of ["open_local_application", "inspect_local_application", "operate_local_application", "browser_status", "browser_manage_tabs", "browser_wait", "browser_action", "browser_fill_form", "browser_upload_files"]) {
  assert(!review.has(fullOnly) && !edit.has(fullOnly) && !agent.has(fullOnly), `${fullOnly} escaped full-only policy`);
}
assert(full.has("run_process") && full.has("exec_command") && full.has("generate_ssh_key_resource"), "full profile inventory is invalid");
assert(full.has("browser_action") && full.has("browser_manage_tabs") && full.has("browser_wait") && full.has("operate_local_application"), "full profile omitted local automation tools");
assert(full.size === catalog.length, "full profile must expose the complete catalog");
for (const processToolName of ["run_local_command", "run_process", "exec_command"]) {
  const processTool = catalog.find((tool) => tool.name === processToolName);
  const timeout = processTool?.inputSchema?.properties?.timeout_seconds;
  assert(timeout?.maximum === 60 && timeout?.default === 60,
    `${processToolName} widened the owner-local foreground schema instead of leaving durability to the remote Worker projection`);
  assert(processTool?.inputSchema?.properties?.idempotency_key?.type === "string",
    `${processToolName} omitted the explicit durable acceptance idempotency key`);
}

const result = toolResult({ ok: true, nested: { value: 1 } });
assert(result.isError === false, "successful tool result was marked as an error");
assert(result.structuredContent?.nested?.value === 1, "structuredContent was not preserved");
assert(JSON.parse(result.content[0].text).nested.value === 1, "text and structured tool content diverged");
for (const value of [[1, 2], "text", 7, false, null]) {
  const projected = toolResult(value);
  assert(Object.hasOwn(projected, "structuredContent"), `structuredContent presence was lost for ${JSON.stringify(value)}`);
  assert(JSON.stringify(projected.structuredContent) === JSON.stringify(value), `structuredContent value was lost for ${JSON.stringify(value)}`);
}
for (const value of [["array"], "text", 0, false, null]) {
  const projected = toolResult({ $mcp: { content: [{ type: "text", text: "ok" }], structuredContent: value } });
  assert(Object.hasOwn(projected, "structuredContent"), `special structuredContent presence was lost for ${JSON.stringify(value)}`);
  assert(JSON.stringify(projected.structuredContent) === JSON.stringify(value), `special structuredContent value was lost for ${JSON.stringify(value)}`);
}

assert(workerSource.includes('./mcp/tool-catalog'), "Worker entrypoint does not use the catalog boundary");
assert(workerCatalogSource.includes('../../shared/tool-catalog.json'), "Worker catalog boundary does not import the shared tool catalog");
assert(!workerCatalogSource.includes('const workspaceTools = ['), "Worker contains a second hand-maintained tool catalog");


{
  const fixture = await mkdtemp(join(tmpdir(), "mbm-schema-history-"));
  const environment = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete environment[key];
  const hooks = join(fixture, "hooks");
  const git = (argv) => execFileSync("git", [
    "-c", "core.hooksPath=" + hooks, "-c", "commit.gpgSign=false",
    "-c", "user.name=Catalog Test", "-c", "user.email=catalog-test@example.invalid", ...argv,
  ], { cwd: fixture, env: environment, stdio: "pipe" });
  const oldCatalog = [{ name: "read_file" }];
  const newCatalog = [...oldCatalog, { name: "write_file" }];
  const oldMetadata = { toolSchemaGeneration: 1, toolCatalogSha256: toolCatalogDigest(oldCatalog) };
  const unchangedGeneration = { toolSchemaGeneration: 1, toolCatalogSha256: toolCatalogDigest(newCatalog) };
  const advanced = { ...unchangedGeneration, toolSchemaGeneration: 2 };
  const baseline = [{ ref: "baseline", metadata: oldMetadata, catalog: oldCatalog }];
  assertToolSchemaContract(oldMetadata, oldCatalog, baseline);
  assertToolSchemaContract(advanced, newCatalog, baseline);
  strictAssert.throws(() => assertToolSchemaContract(unchangedGeneration, newCatalog, baseline), /strictly newer/);
  strictAssert.throws(() => assertToolSchemaContract(oldMetadata, oldCatalog, [{ ref: "newer", metadata: advanced, catalog: oldCatalog }]), /must not decrease/);
  strictAssert.throws(() => assertToolSchemaContract({ ...advanced, toolCatalogSha256: "invalid" }, newCatalog, baseline), /fingerprint/);
  strictAssert.throws(() => assertToolSchemaContract(advanced, newCatalog, []), /baseline is required/);
  try {
    await mkdir(join(fixture, "src", "shared"), { recursive: true });
    await mkdir(hooks);
    const storeContract = async (value, tools) => {
      await writeFile(join(fixture, "src", "shared", "server-metadata.json"), JSON.stringify(value));
      await writeFile(join(fixture, "src", "shared", "tool-catalog.json"), JSON.stringify(tools));
    };
    git(["init", "-q"]);
    await storeContract(oldMetadata, oldCatalog);
    git(["add", "."]); git(["commit", "-qm", "baseline"]); git(["tag", "v3.0.0-beta.206"]);
    await storeContract(unchangedGeneration, newCatalog);
    git(["add", "."]); git(["commit", "-qm", "committed catalog change"]); git(["tag", "v3.0.0-beta.207"]);
    const baselines = readToolSchemaBaselines(fixture, "3.0.0-beta.207");
    assert(baselines.some((value) => value.ref === "v3.0.0-beta.206"), "candidate tag obscured the previous release");
    strictAssert.throws(() => assertToolSchemaContract(unchangedGeneration, newCatalog, baselines), /strictly newer/,
      "a committed catalog change reused the released generation");
    await storeContract(advanced, newCatalog);
    assertToolSchemaContract(advanced, newCatalog, readToolSchemaBaselines(fixture, "3.0.0-beta.207"));
    git(["tag", "-d", "v3.0.0-beta.206"]);
    strictAssert.throws(() => readToolSchemaBaselines(fixture, "3.0.0-beta.207"), /complete release tags/);
  } finally { await rm(fixture, { recursive: true, force: true }); }
}

// The catalog's readOnlyHint and the security contract's effect describe the same fact. If
// they disagree, a client can be told a tool is safe to run without approval while the
// runtime classifies it as side-effecting (or the reverse).
for (const tool of catalog) {
  const effect = toolSecurityContract.tools?.[tool.name]?.effect;
  strictAssert.ok(effect === "read-only" || effect === "side-effecting",
    `tool ${tool.name} has no security-contract effect`);
  strictAssert.equal(tool.annotations?.readOnlyHint === true, effect === "read-only",
    `tool ${tool.name} disagrees about read-only semantics between the catalog and the security contract`);
  strictAssert.ok(!(effect === "read-only" && tool.annotations?.destructiveHint === true),
    `read-only tool ${tool.name} claims destructive side effects`);
}

// Groups remain selection metadata, not a second discovery mode.
strictAssert.deepEqual(groupedNames, unique, "unknown tool in core or group metadata");

// The delegated-process sandbox can only be reached by a non-owner account that can start a
// process. Today every such tool is owner-only, so the sandbox is policy-unreachable; this
// guard fails if an entry is removed from `ownerOnlyTools` without re-verifying that path.
const accessContract = JSON.parse(await readFile(new URL("../src/shared/access-contract.json", import.meta.url), "utf8"));
const ownerOnlyTools = new Set(accessContract.ownerOnlyTools || []);
for (const name of ["exec_command", "run_process", "run_local_command", "start_process", "write_process", "kill_process", "stage_job", "start_job"]) {
  strictAssert.ok(ownerOnlyTools.has(name),
    `process-capable tool ${name} is no longer owner-only; the delegated-process sandbox is unreachable by policy and must be re-verified before granting it to another role`);
}

console.log("shared tool catalog test ok");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
