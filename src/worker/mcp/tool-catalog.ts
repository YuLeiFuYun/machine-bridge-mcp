import toolCatalog from "../../shared/tool-catalog.json" with { type: "json" };
import serverMetadata from "../../shared/server-metadata.json" with { type: "json" };
import { compileToolArgumentValidators } from "../../shared/tool-argument-validation.mjs";
import { tagToolSchemaGeneration } from "../../shared/mcp-protocol.mjs";
import { toolParameterHeaderNames } from "./http-contract.ts";
import { isConfigurableForegroundTool, isRemoteDurableProcessTool, REMOTE_DURABLE_PROCESS_DEFAULT_TIMEOUT_SECONDS, REMOTE_DURABLE_PROCESS_MAXIMUM_TIMEOUT_SECONDS, remoteForegroundDefaultSeconds, remoteForegroundMaximumSeconds } from "../core/tool-timeout.ts";
import relayContract from "../../shared/relay-contract.json" with { type: "json" };
import { attachManagedJobMonitorMetadata, managedJobMonitorClaimToolDefinition, managedJobMonitorReadToolDefinition, managedJobMonitorRenderToolDefinition } from "./job-monitor.ts";

export type WorkerToolDefinition = Record<string, unknown> & { name: string; description: string; availability?: string };

type JsonSchema = Record<string, unknown> & { properties: Record<string, Record<string, unknown>>; required?: string[] };

type BrowserTargetToolDefinition = Record<string, unknown> & { name: string; description: string };

type BrowserTargetJsonSchema = Record<string, unknown> & {
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  allOf?: Record<string, unknown>[];
};

export const EXPLICIT_TAB_TOOLS = new Set([
  "browser_get_source",
  "browser_inspect_page",
  "browser_wait",
  "browser_action",
  "browser_fill_form",
  "browser_screenshot",
  "browser_upload_files",
  "browser_network_log",
]);

function applyHostedBrowserTargetContract(definition: BrowserTargetToolDefinition, schema: BrowserTargetJsonSchema): void {
  if (EXPLICIT_TAB_TOOLS.has(definition.name)) {
    schema.required = [...new Set([...(schema.required ?? []), "tab_id"])];
    definition.description = `${definition.description} Hosted calls require an explicit tab_id from browser_list_tabs, never the active tab by default.`;
    return;
  }
  if (definition.name === "computer_observe") {
    schema.allOf = [...(schema.allOf ?? []), {
      if: { properties: { surface: { const: "browser" } }, required: ["surface"] },
      then: { required: ["tab_id"] },
    }];
    definition.description = `${definition.description} Hosted browser observations require an explicit tab_id; the returned snapshot then binds later computer_act operations to that observed browser target.`;
  }
}

type ResultBudgetToolDefinition = { name: string; description?: unknown };

type ToolSchema = { properties: Record<string, Record<string, unknown>> };

type HostedResultContract = {
  maximumHostedReadFileResultBytes: number;
  maximumHostedProcessReadBytes: number;
};

const DURABLE_PROCESS_HELPERS = new Set(["exec_command", "run_process", "run_local_command"]);

function applyHostedResultBudgetContract(definition: ResultBudgetToolDefinition, schema: ToolSchema, contract: HostedResultContract) {
  if (definition.name === "read_file") {
    boundBytes(schema.properties.max_bytes, contract.maximumHostedReadFileResultBytes);
    definition.description = `${String(definition.description)} Hosted calls cap the complete serialized read_file result at ${contract.maximumHostedReadFileResultBytes} bytes. Omit end_line to permit automatic whole-line pagination; a paged result returns complete=false and next_start_line. An explicit range or individual line that cannot fit returns limit_exceeded. Local/stdio read capacity is unchanged.`;
  }
  if (definition.name === "read_process") {
    boundBytes(schema.properties.max_bytes, contract.maximumHostedProcessReadBytes);
    definition.description = `${String(definition.description)} Hosted max_bytes defaults to and is capped at ${contract.maximumHostedProcessReadBytes} bytes per read; local/stdio read capacity is unchanged.`;
  }
  if (DURABLE_PROCESS_HELPERS.has(definition.name)) {
    definition.description = `${String(definition.description)} If complete large stdout/stderr is required, redirect it to a file and consume it through bounded read_file pages rather than returning one large terminal payload.`;
  }
}

function boundBytes(property: Record<string, unknown> | undefined, maximum: number) {
  if (!property) return;
  property.maximum = maximum;
  property.default = maximum;
}

type ManagedJobToolDefinition = Record<string, unknown> & { name: string; description: string };

type ManagedJobJsonSchema = Record<string, unknown> & {
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  allOf?: Record<string, unknown>[];
};

type RelayContract = {
  defaultManagedJobReadWaitMs: number;
  maximumManagedJobReadWaitMs: number;
  managedJobReadNonterminalProgressMinimumMs: number;
};

const READ_KEY_SCHEMA = { type: "string", pattern: "^mcp_jr_[A-Za-z0-9_-]{43}$" };

const CONTROL_KEY_SCHEMA = { type: "string", pattern: "^mcp_jc_[A-Za-z0-9_-]{43}$" };

const MONITOR_ID_SCHEMA = { type: "string", pattern: "^mcp_jm_[a-f0-9]{32}$" };

const DEPENDENCY_RECOVERY_SCHEMA = {
  type: "object",
  maxProperties: 16,
  additionalProperties: READ_KEY_SCHEMA,
};

function applyHostedManagedJobToolContract(
  definition: ManagedJobToolDefinition,
  schema: ManagedJobJsonSchema,
  relay: RelayContract,
  continuationRule: string,
  options: { includeJobMonitor?: boolean } = {},
): boolean {
  const includeJobMonitor = options.includeJobMonitor !== false;
  if (definition.name === "stage_job" || definition.name === "start_job") {
    schema.properties.dependency_recovery = DEPENDENCY_RECOVERY_SCHEMA;
    schema.allOf = [...(schema.allOf ?? []), {
      if: { properties: { depends_on: { minItems: 1 } }, required: ["depends_on"] },
      then: { required: ["dependency_recovery"] },
    }];
    if (definition.name === "start_job") {
      schema.required = [...new Set([...(schema.required ?? []), "idempotency_key"])];
      const monitorGuidance = includeJobMonitor
        ? " On MCP Apps, ui_monitor_candidate=true offers a status view, not task ownership. If work still needs the result, keep reading. For deliberate handoff, call render_job_monitor once with the issued ui_monitor_id, job_id and recovery_key, then read_job with that same ID. Only a current claim changes status_polling_mode=ui_monitor, and only a declared task_supervisor can recommend task handoff."
        : "";
      definition.description = `${definition.description} Hosted calls require an idempotency_key known before dispatch. Accepted hosted jobs return principal-bound recovery_key and control_key capabilities; use recovery_key for read_job and dependency references, and control_key for cancel_job. Dependency references require dependency_recovery entries for every depends_on job.${monitorGuidance} ${continuationRule}`;
    } else {
      definition.description = `${definition.description} Hosted staged jobs return principal-bound recovery_key and control_key capabilities. Dependency references require dependency_recovery entries for every depends_on job. Local CLI/stdio administration remains the global inventory surface.`;
    }
    return true;
  }
  if (definition.name === "list_jobs") {
    definition.description = `${definition.description} Hosted listing returns aggregate retained/capacity/activity state only and deliberately omits job handles, names and recent_process_recovery. Use read_job with recovery_key; do not repeat list_jobs to wait.`;
    return true;
  }
  if (definition.name === "read_job") {
    schema.properties.recovery_key = READ_KEY_SCHEMA;
    if (includeJobMonitor) schema.properties.ui_monitor_id = MONITOR_ID_SCHEMA;
    schema.required = [...new Set([...(schema.required ?? []), "recovery_key"])];
    const wait = schema.properties.wait_ms;
    if (wait === undefined) throw new Error("hosted read_job schema is missing the wait_ms property");
    wait.maximum = relay.maximumManagedJobReadWaitMs;
    wait.default = relay.defaultManagedJobReadWaitMs;
    const monitorReadGuidance = includeJobMonitor
      ? " If already rendered, pass the issued ui_monitor_id. Only a verified current claim transfers polling. Ordinary jobs keep host_turn_handoff_recommended=false; only an active task_supervisor can recommend handoff."
      : "";
    definition.description = `${definition.description} Hosted reads require the principal-bound recovery_key returned when the job was accepted; a job_id alone is not remote read authority. Hosted active reads use a server-side long-poll by default: wait up to ${relay.defaultManagedJobReadWaitMs / 1000} seconds, with a public wait_ms maximum of ${relay.maximumManagedJobReadWaitMs / 1000} seconds. Nonterminal progress is coalesced for at least ${relay.managedJobReadNonterminalProgressMinimumMs / 1000} seconds. A caller may read an active job again in the same assistant response when terminal state or further progress is required; do not busy-loop.${monitorReadGuidance} ${continuationRule}`;
    return true;
  }
  if (definition.name === "cancel_job") {
    schema.properties.control_key = CONTROL_KEY_SCHEMA;
    schema.required = [...new Set([...(schema.required ?? []), "control_key"])];
    definition.description = `${definition.description} Hosted cancellation requires the principal-bound control_key returned when the job was accepted; a job_id or recovery_key alone is not cancellation authority.`;
    return true;
  }
  return false;
}

const allTools = toolCatalog as WorkerToolDefinition[];
const readOutput = structuredClone(allTools.find((tool) => tool.name === "read_job")!.outputSchema) as JsonSchema;

// The immediate hosted result and its asynchronous task completion are both
// durable envelopes. Reuse the canonical read_job fields for settled snapshots.
function declareHostedSettlement(definition: WorkerToolDefinition, includeJobMonitor: boolean) {
  const schema = definition.outputSchema as JsonSchema;
  const bool = { type: "boolean" };
  const str = { type: "string" };
  const integer = { type: "integer" };
  if (definition.name === "stage_job") {
    Object.assign(schema.properties, { recovery_key: READ_KEY_SCHEMA, control_key: CONTROL_KEY_SCHEMA, recovery: { type: "object" } });
    return;
  }
  const progressFields = {
    tool_schema_generation: integer, status_polling_mode: str, host_turn_handoff_recommended: bool,
    same_response_followup_supported: bool, managed_job_detached_from_mcp_response: bool,
    host_turn_deadline_observable: bool, host_terminal_receipt_observable: bool,
    managed_job_read_wait_ms: integer, managed_job_read_wait_timed_out: bool,
    managed_job_read_nonterminal_progress_minimum_ms: integer,
  };
  if (definition.name === "read_job") {
    Object.assign(schema.properties, progressFields, { continuation_mode: str });
    if (includeJobMonitor) Object.assign(schema.properties, {
      follow_up_read_required: bool, ui_follow_up_read_required: bool, ui_monitor_claimed: bool,
    });
    return;
  }
  schema.properties = {
    ...readOutput.properties, ...schema.properties, ...progressFields,
    execution_mode: str, source_tool: str, continuation_mode: str, main_outcome: str,
    result: { type: "object" }, follow_up_read_required: bool,
    initial_settlement_terminal: bool, initial_settlement_unavailable: bool,
    idempotency_key_accepted: bool, idempotency_replay: bool, progress: { type: "object" },
    recovery_key: READ_KEY_SCHEMA, control_key: CONTROL_KEY_SCHEMA,
  };
  if (includeJobMonitor && definition.name === "start_job") Object.assign(schema.properties, {
    ui_monitor_candidate: bool, ui_monitor_id: MONITOR_ID_SCHEMA, ui_monitor_claim_required: bool,
    completion_delivery: str, ui_monitor_render_tool: str,
  });
}

export const workerToolSchemaGeneration = Number(serverMetadata.toolSchemaGeneration);

const HOSTED_CONTINUATION_RULE = "Do not infer or preempt a host/tool deadline from elapsed wall-clock time. Follow the same handle while calls are accepted and the result is needed. Pause only at an observed boundary, required input/approval or requested checkpoint; never repeat an uncertain effect.";

export const serverInfoTool = schemaTaggedTool(workerServerInfoTool(publicTool(allTools.find((tool) => tool.name === "server_info")!)));

export const jobMonitorRenderTool = schemaTaggedTool(managedJobMonitorRenderToolDefinition() as WorkerToolDefinition);

export const jobMonitorClaimTool = schemaTaggedTool(managedJobMonitorClaimToolDefinition() as WorkerToolDefinition);

export const jobMonitorReadTool = schemaTaggedTool(managedJobMonitorReadToolDefinition() as WorkerToolDefinition);

const rawWorkspaceTools = allTools.filter((tool) => tool.name !== "server_info");

export const workspaceTools = Object.freeze(rawWorkspaceTools.map((tool) => schemaTaggedTool(remotePublicTool(tool, true))));

export const workspaceToolsPlain = Object.freeze(rawWorkspaceTools.map((tool, index) =>
  tool.name === "start_job" || tool.name === "read_job"
    ? schemaTaggedTool(remotePublicTool(tool, false))
    : workspaceTools[index]!));

const publicTools = [serverInfoTool, jobMonitorRenderTool, jobMonitorClaimTool, jobMonitorReadTool, ...workspaceTools];

const plainPublicTools = [serverInfoTool, ...workspaceToolsPlain];

const workerToolArguments = compileToolArgumentValidators(publicTools);

const workerPlainToolArguments = compileToolArgumentValidators(plainPublicTools);

export const workerToolParameterHeaders = toolParameterHeaderNames(publicTools);

export function validateWorkerToolArguments(name: unknown, value: unknown, includeJobMonitor = true) {
  return (includeJobMonitor ? workerToolArguments : workerPlainToolArguments).validate(name, value);
}

function remotePublicTool(tool: WorkerToolDefinition, includeJobMonitor = true): WorkerToolDefinition {
  const definition = publicTool(tool);
  const schema = definition.inputSchema as JsonSchema;
  if (includeJobMonitor) attachManagedJobMonitorMetadata(definition);
  if (definition.name === "start_process") {
    definition.description = `${String(definition.description)} For hosted use, reserve process sessions for interactive stdin or incremental-output work. Prefer run_process for non-interactive work. Bounded same-response read_process follow-up is allowed when the current task needs more output or terminal state; do not busy-loop, and respect the remote blocking-poll cooldown. ${HOSTED_CONTINUATION_RULE}`;
  }
  if (definition.name === "read_process") {
    const wait = schemaProperty(schema, "wait_ms");
    wait.maximum = relayContract.maximumProcessReadWaitMs;
    wait.default = relayContract.maximumProcessReadWaitMs;
    definition.description = `${definition.description} Hosted paced follow-up: wait_ms defaults to ${relayContract.maximumProcessReadWaitMs} ms (maximum); 0 requests an immediate checkpoint. Repeated would-block reads stay in the same MCP call until output/exit or the ${relayContract.remoteProcessBlockingPollCooldownMs / 1000}-second cooldown boundary. In the same assistant response respect next_blocking_poll_after_ms; you must not busy-loop. Prefer run_process/read_job for durable work. ${HOSTED_CONTINUATION_RULE}`;
  }
  applyHostedManagedJobToolContract(definition, schema, relayContract, HOSTED_CONTINUATION_RULE, { includeJobMonitor });
  applyHostedBrowserTargetContract(definition, schema);
  applyHostedResultBudgetContract(definition, schema, relayContract);
  if (["stage_job", "start_job", "read_job"].includes(definition.name) || isRemoteDurableProcessTool(definition.name)) {
    declareHostedSettlement(definition, includeJobMonitor);
  }
  if (isRemoteDurableProcessTool(definition.name)) {
    const timeout = schemaProperty(schema, "timeout_seconds");
    timeout.maximum = REMOTE_DURABLE_PROCESS_MAXIMUM_TIMEOUT_SECONDS;
    timeout.default = REMOTE_DURABLE_PROCESS_DEFAULT_TIMEOUT_SECONDS;
    schema.required = [...new Set([...schema.required!, "idempotency_key"])];
    const outputSchema = definition.outputSchema as JsonSchema | undefined;
    if (outputSchema && typeof outputSchema === "object") {
      outputSchema.required = ["accepted", "job_id", "name", "status", "execution_mode", "source_tool", "recovery", "cleanup"];
    }
    definition.description = `${definition.description} Choose idempotency_key before dispatch. Retry ambiguous acceptance only with identical arguments and key. Remote calls commit a one-step durable job. Allow up to ${relayContract.maximumManagedJobResourceAdmissionWaitMs / 60_000} minutes pre-spawn (current_phase=resource_admission); timeout_seconds limits subsequent execution. Initial settlement waits up to ${relayContract.durableProcessInitialSettlementWaitMs} ms. Preserve job_id, recovery_key and control_key. If follow_up_read_required=true, use bounded same-response read_job follow-up with recovery_key; otherwise inspect the terminal result. ${HOSTED_CONTINUATION_RULE}`;
    return definition;
  }
  if (!isConfigurableForegroundTool(definition.name)) return definition;

  const timeout = schemaProperty(schema, "timeout_seconds");
  const maximumSeconds = remoteForegroundMaximumSeconds(definition.name);
  timeout.maximum = maximumSeconds;
  timeout.default = remoteForegroundDefaultSeconds(definition.name);
  definition.description = `${String(definition.description)} Remote foreground execution is limited to ${maximumSeconds} seconds. Keep foreground interactions request-bounded and split longer browser/application workflows into independently terminal calls. For process-based long work, prefer run_process/start_job; use start_process only when interactive stdin or incremental process output is actually required.`;
  return definition;
}

function publicTool(tool: WorkerToolDefinition): WorkerToolDefinition {
  const { availability: _availability, ...definition } = tool;
  return structuredClone(definition) as WorkerToolDefinition;
}

function workerServerInfoTool(tool: WorkerToolDefinition): WorkerToolDefinition {
  const outputSchema = tool.outputSchema as JsonSchema | undefined;
  if (outputSchema && typeof outputSchema === "object") {
    outputSchema.required = ["name", "version", "authorization", "daemon", "worker", "tool_delivery"];
  }
  return tool;
}

function schemaProperty(schema: JsonSchema, name: string): Record<string, unknown> { const property = schema.properties[name]; if (property === undefined) throw new Error(`hosted tool schema is missing the ${name} property`); return property; }

function schemaTaggedTool(tool: WorkerToolDefinition): WorkerToolDefinition {
  const tagged = tagToolSchemaGeneration(tool, workerToolSchemaGeneration) as WorkerToolDefinition;
  freezeSchema(tagged);
  return tagged;
}

function freezeSchema(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freezeSchema(child);
  Object.freeze(value);
}
