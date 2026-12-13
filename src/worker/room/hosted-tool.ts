import { projectOverviewDetail, projectProjectOverview } from "../../shared/project-overview-projection.mjs";
import { GEMINI_MCP_PATH, NATIVE_MCP_PATH, type McpResourcePath, workerErrorClass } from "../core/http.ts";
import { WorkerToolError } from "../core/errors.ts";
import { daemonToolTimeoutBudget } from "../core/tool-timeout.ts";
import { accountRoleAllowsTool, type AuthorizedToken, decorateProjectOverview } from "../oauth/authority.ts";
import { asObject } from "../mcp/jsonrpc.ts";
import { validateWorkerToolArguments } from "../mcp/tool-catalog.ts";
import { claimManagedJobMonitor, hasManagedJobMonitorClaimIfAvailable, type ManagedJobMonitorClaimStore, JOB_MONITOR_CLAIM_TOOL, JOB_MONITOR_READ_TOOL, JOB_MONITOR_RENDER_TOOL, managedJobMonitorReadDaemonArguments, projectManagedJobMonitorStatus, renderManagedJobMonitor } from "../mcp/job-monitor.ts";
import { hostedManagedJobDaemonArguments, projectHostedManagedJobResult } from "./managed-job-hosted.ts";

type HostedToolServices = Readonly<{
  jobMonitorClaims: ManagedJobMonitorClaimStore;
  identityKey: () => string;
  callDaemonTool: (name: string, args: Record<string, unknown>, authorized: AuthorizedToken, requestKey?: string, signal?: AbortSignal) => Promise<unknown>;
  serverInfoResult: (base: string, authorized: AuthorizedToken, args: Record<string, unknown>, path: McpResourcePath, includeJobMonitor: boolean) => Promise<unknown>;
  monitorFailure: (operation: string, errorClass: string) => void;
}>;

function assertWorkerToolArguments(name: string, args: unknown, includeJobMonitor = true): void {
  const validation = validateWorkerToolArguments(name, args, includeJobMonitor);
  if (!validation.known) throw new WorkerToolError("not_found", "unknown tool");
  if (!validation.valid) {
    try { daemonToolTimeoutBudget(name, asObject(args)); }
    catch (error) { if (error instanceof WorkerToolError) throw error; }
    throw new WorkerToolError(
      "invalid_request",
      "tool arguments do not match the input schema",
      false,
      { tool: name, validation_issues: [...validation.issues] },
    );
  }
}

export async function callHostedTool(services: HostedToolServices, input: {
  name: string; args: Record<string, unknown>; base: string; authorized: AuthorizedToken;
  requestKey?: string; signal: AbortSignal; clientCapabilities?: Record<string, unknown>;
  mcpPath?: McpResourcePath; includeJobMonitor?: boolean;
}): Promise<unknown> {
  const { name, args, base, authorized, requestKey, signal, clientCapabilities,
    mcpPath = NATIVE_MCP_PATH, includeJobMonitor = mcpPath !== GEMINI_MCP_PATH } = input;
  assertWorkerToolArguments(name, args, includeJobMonitor);
  const monitorFailure = (operation: string, error: unknown) => services.monitorFailure(operation, workerErrorClass(error));
  if (name === "server_info") return services.serverInfoResult(base, authorized, args, mcpPath, includeJobMonitor);
  if (!includeJobMonitor && (name === JOB_MONITOR_RENDER_TOOL || name === JOB_MONITOR_CLAIM_TOOL || name === JOB_MONITOR_READ_TOOL)) {
    throw new WorkerToolError("not_found", "unknown tool");
  }
  if ((name === JOB_MONITOR_RENDER_TOOL || name === JOB_MONITOR_CLAIM_TOOL || name === JOB_MONITOR_READ_TOOL) && !accountRoleAllowsTool(authorized.role, "start_job")) throw new WorkerToolError("authorization_denied", "managed-job monitor is not allowed for this account role");
  if (name === JOB_MONITOR_RENDER_TOOL) return renderManagedJobMonitor(services.jobMonitorClaims, args, authorized, services.identityKey());
  if (name === JOB_MONITOR_CLAIM_TOOL) return claimManagedJobMonitor(services.jobMonitorClaims, args, authorized, services.identityKey());
  if (name === JOB_MONITOR_READ_TOOL) return projectManagedJobMonitorStatus(await services.callDaemonTool("read_job", await managedJobMonitorReadDaemonArguments(services.jobMonitorClaims, args, authorized, services.identityKey()), authorized, requestKey, signal), args.job_id);
  if (!accountRoleAllowsTool(authorized.role, name)) throw new WorkerToolError("authorization_denied", "tool is not allowed for this account role");
  const overviewDetail = name === "project_overview" ? projectOverviewDetail(args) : "full";
  const daemonArgs = await hostedManagedJobDaemonArguments(name, name === "project_overview" ? {} : args,
    authorized, services.identityKey());
  const result = await services.callDaemonTool(name, daemonArgs, authorized, requestKey, signal);
  if (name === "project_overview") {
    return projectProjectOverview(decorateProjectOverview(result, { accountId: authorized.accountId,
      accountVersion: authorized.accountVersion, role: authorized.role }, { includeJobMonitor }), overviewDetail);
  }
  const monitorJobId = name === "read_job" ? args.job_id : asObject(result).job_id;
  const uiMonitorClaimed = includeJobMonitor
    ? await hasManagedJobMonitorClaimIfAvailable(services.jobMonitorClaims, monitorJobId, args.ui_monitor_id, authorized, monitorFailure)
    : false;
  return projectHostedManagedJobResult(name, result, authorized, services.identityKey(), {
    clientCapabilities,
    ...(includeJobMonitor ? { uiMonitorStore: services.jobMonitorClaims } : {}),
    uiMonitorClaimed,
    onMonitorCoordinationFailure: monitorFailure,
  });
}
