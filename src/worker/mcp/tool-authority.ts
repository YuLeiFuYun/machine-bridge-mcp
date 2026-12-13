import { ACCOUNT_ROLES, accountRoleAllowsTool, accountRoleToolNames, type AccountRole, type AuthorizedToken, accountAuthoritySnapshot, describeDaemonCeiling } from "../oauth/authority.ts";
import { jobMonitorClaimTool, jobMonitorReadTool, jobMonitorRenderTool, serverInfoTool, workspaceTools, workspaceToolsPlain, type WorkerToolDefinition } from "./tool-catalog.ts";

function buildRoleCatalog(role: AccountRole, includeJobMonitor: boolean) {
  const sourceTools = includeJobMonitor ? workspaceTools : workspaceToolsPlain;
  const advertised = accountRoleToolNames(role, sourceTools.map((tool) => tool.name));
  const localTools = sourceTools.filter((tool) => advertised.has(tool.name));
  const monitorTools = includeJobMonitor && accountRoleAllowsTool(role, "start_job")
    ? [jobMonitorRenderTool, jobMonitorClaimTool, jobMonitorReadTool]
    : [];
  const tools = Object.freeze([serverInfoTool, ...monitorTools, ...localTools]);
  const index = new Map(tools.map((tool) => [tool.name, tool]));
  return Object.freeze({
    tools, names: Object.freeze([...index.keys()]),
    get: (name: string) => index.get(name),
    has: (name: string) => index.has(name),
  });
}

// The finite package/role projection is static. No token, daemon authority,
// mutable policy snapshot, request value or execution result belongs here.
const catalogs = new Map(ACCOUNT_ROLES.map((key) => {
  const role = key as AccountRole;
  return [role, { native: buildRoleCatalog(role, true), gemini: buildRoleCatalog(role, false) }];
}));

export function workerCatalogForRole(role: AccountRole, includeJobMonitor = true) {
  const catalog = catalogs.get(role);
  if (!catalog) throw new Error("Unknown account role");
  return includeJobMonitor ? catalog.native : catalog.gemini;
}

// Standalone catalog consumers may rearrange and label their local copy.
// Request handling uses the immutable index directly, without these copies.
export function workerToolsForRole(role: AccountRole, includeJobMonitor = true): WorkerToolDefinition[] {
  return workerCatalogForRole(role, includeJobMonitor).tools.map((tool) => ({ ...tool }));
}

export function workerAuthorityContext(input: {
  authorized: AuthorizedToken;
  daemonStatus: Record<string, unknown>;
  daemonTools: Iterable<string>;
  includeJobMonitor?: boolean;
}) {
  const includeJobMonitor = input.includeJobMonitor ?? true;
  const daemon = describeDaemonCeiling(input.daemonStatus);
  const advertisedTools = [...workerCatalogForRole(input.authorized.role, includeJobMonitor).names];
  const workerOnlyTools = includeJobMonitor && accountRoleAllowsTool(input.authorized.role, "start_job")
    ? [jobMonitorRenderTool.name, jobMonitorClaimTool.name, jobMonitorReadTool.name]
    : [];
  const effectiveTools = [...new Set(["server_info", ...workerOnlyTools, ...accountRoleToolNames(input.authorized.role, input.daemonTools)])];
  const authorization = accountAuthoritySnapshot({
    accountId: input.authorized.accountId,
    accountVersion: input.authorized.accountVersion,
    role: input.authorized.role,
    daemonPolicy: daemon.policy,
    effectiveTools,
  });
  return { daemon, effectiveTools, advertisedTools, authorization };
}
