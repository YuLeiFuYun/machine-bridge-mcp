import catalog from "../src/shared/tool-catalog.json" with { type: "json" };
import serverMetadata from "../src/shared/server-metadata.json" with { type: "json" };
import { accountRoleToolNames } from "../src/local/state/account-admin.mjs";
import { buildExecutionRouting } from "../src/local/runtime/call-registry.mjs";
import { policyProfile } from "../src/local/core/policy.mjs";

const shell = buildExecutionRouting("Use bash to inspect the repository, run tests, and debug the failing CLI", {
  policy: policyProfile("full"),
});
assert(shell.schema_version === 1 && shell.score_semantics.includes("not probabilities"),
  "routing output omitted its stable schema or relative-score semantics");
assert(shell.primary_route?.id === "shell", "direct shell was not retained as the primary route for explicit Bash work");
assert(shell.recommended_tools.includes("exec_command") && shell.recommended_tools.includes("run_process"),
  "shell route omitted the convenient Bash or direct-argv surfaces");
assert(shell.routes.some((route) => route.id === "workspace-edit"), "set-level routing omitted the supporting workspace tool set");
assert(shell.primary_route?.fallback_routes?.includes("process-session"), "shell route omitted its interactive-process fallback");
assert(shell.continuation.task_supervisor === false && shell.continuation.preferred_surface === null,
  "ordinary short Bash work was mislabeled as durable task-supervisor work");

const durable = buildExecutionRouting("Run a long background multi-step migration that must survive disconnects and always clean up", {
  policy: policyProfile("full"),
});
assert(durable.primary_route?.id === "managed-job", "durable multi-step work did not prefer the managed-job route");
assert(durable.routes.some((route) => route.id === "shell"), "durable routing incorrectly removed the shell escape hatch");
assert(durable.recommended_tools.includes("start_job") && durable.recommended_tools.includes("exec_command"),
  "durable routing did not expose both the safe primary route and shell alternative");

const interruptedMultiProject = buildExecutionRouting("继续处理 SyntheticAlpha、SyntheticBravo 及 SyntheticCedar 三个项目；刚才中断了，请恢复并完成剩余构建与验证", {
  policy: policyProfile("full"),
});
assert(interruptedMultiProject.primary_route?.id === "managed-job",
  "interrupted multi-project execution did not prefer durable managed-job ownership");
assert(interruptedMultiProject.recommended_tools.includes("start_job")
  && interruptedMultiProject.routes.some((route) => route.id === "shell"),
"interrupted multi-project routing did not recommend start_job while retaining direct shell as a fallback");
assert(interruptedMultiProject.recovery_guidance.some((item) => item.includes("same durable job") && item.includes("relay interruption")),
  "interrupted multi-project routing omitted same-job recovery guidance");

const explicitKeepWorking = buildExecutionRouting("改进 machine-bridge-mcp 流程，除非时间或上下文预算已经耗尽，否则不要停下", { policy: policyProfile("full") });
assert(explicitKeepWorking.primary_route?.id === "managed-job" && explicitKeepWorking.recommended_tools[0] === "start_job"
  && explicitKeepWorking.continuation.task_supervisor === true && explicitKeepWorking.continuation.preferred_surface === "start_job"
  && explicitKeepWorking.continuation.continuation_mode === "task_supervisor" && explicitKeepWorking.continuation.job_shape === "single_umbrella"
  && explicitKeepWorking.continuation.continue_same_response === true,
"explicit Chinese keep-working intent did not expose the deterministic task-supervisor continuation contract");
assert(explicitKeepWorking.continuation.stop_conditions.includes("actual_host_or_tool_boundary")
  && explicitKeepWorking.continuation.stop_conditions.includes("external_input_or_authorization_required")
  && explicitKeepWorking.continuation.stop_conditions.includes("explicit_user_checkpoint"),
"task-supervisor continuation omitted its bounded stop conditions");

const keepGoing = buildExecutionRouting("不要停，一直继续实现并验证剩余修改", { policy: policyProfile("full") });
assert(keepGoing.primary_route?.id === "managed-job" && keepGoing.continuation.task_supervisor === true && keepGoing.continuation.continue_same_response === true,
  "short Chinese keep-going wording did not request durable same-response task supervision");
const managedReleaseMatch = { name: "package.synthetic-release", score: 18, execution_mode: "managed_job", managed_job_timeout_seconds: 3600 };
const prereleaseRelease = buildExecutionRouting("Run the registered synthetic release command for the accepted candidate", {
  policy: policyProfile("full"), managedJobCommandMatch: managedReleaseMatch,
});
assert(prereleaseRelease.primary_route?.id === "managed-job" && prereleaseRelease.continuation.task_supervisor === true
  && prereleaseRelease.continuation.preferred_surface === "start_job" && prereleaseRelease.continuation.continue_same_response === true,
"long GitHub prerelease lifecycle did not route to a durable task supervisor");
const prereleasePublish = buildExecutionRouting("Execute the registered synthetic publication command after authorization", {
  policy: policyProfile("full"), managedJobCommandMatch: managedReleaseMatch,
});
assert(prereleasePublish.primary_route?.id === "managed-job" && prereleasePublish.continuation.task_supervisor === true
  && prereleasePublish.continuation.preferred_surface === "start_job" && prereleasePublish.continuation.continue_same_response === true,
"long npm prerelease publication lifecycle did not route to a durable task supervisor");
const liveContinuation = buildExecutionRouting("处理 SyntheticAlpha、SyntheticBravo 及 SyntheticCedar 项目时又出现了中断。继续完成剩余的非交互工作；除非遇到真实 host/tool 边界、需要外部输入或授权，否则不要停下。", { policy: policyProfile("full") });
assert(liveContinuation.primary_route?.id === "managed-job" && liveContinuation.continuation.task_supervisor === true
  && liveContinuation.continuation.preferred_surface === "start_job" && liveContinuation.continuation.continue_same_response === true
  && !liveContinuation.continuation.reasons.includes("interactive_process_excluded"),
"live non-interactive continuation wording did not retain durable task-supervisor ownership");
const interactiveKeepWorking = buildExecutionRouting("不要停，一直继续读取交互式 REPL 输出", { policy: policyProfile("full") });
assert(interactiveKeepWorking.primary_route?.id === "process-session" && interactiveKeepWorking.continuation.task_supervisor === false
  && interactiveKeepWorking.continuation.reasons.includes("interactive_process_excluded"),
"keep-working wording stole an explicitly interactive process away from the retained process-session route");
const directDiagnostics = buildExecutionRouting("直接检查 server_info 和 diagnose_runtime 的 relay 状态", { policy: policyProfile("full") });
assert(directDiagnostics.primary_route?.id === "diagnostics" && directDiagnostics.continuation.task_supervisor === false
  && directDiagnostics.primary_route.guidance.includes("Call structured diagnostics directly")
  && directDiagnostics.primary_route.guidance.includes("do not create a managed process job"),
"read-only runtime inspection was not kept on the direct structured diagnostics surface");

for (const text of [
  "只读审查中断原因，不运行任务，只给建议",
  "不要执行 synthetic:publish，只解释它",
  "The docs mention synthetic:publish; review the wording only",
  "Explain why the synthetic release command can take a long time; do not run it",
]) {
  const readOnly = buildExecutionRouting(text, { policy: policyProfile("full"), managedJobCommandMatch: managedReleaseMatch });
  assert(readOnly.continuation.task_supervisor === false && readOnly.continuation.reasons.includes("non_execution_intent"),
    `non-execution wording created a task supervisor: ${text}`);
}
const executeAndExplain = buildExecutionRouting("Run the synthetic release command and explain why it failed", {
  policy: policyProfile("full"), managedJobCommandMatch: managedReleaseMatch,
});
assert(executeAndExplain.continuation.task_supervisor === true
  && !executeAndExplain.continuation.reasons.includes("non_execution_intent"),
"explanatory follow-up wording incorrectly cancelled an explicit execution request");
const currentConversationTask = buildExecutionRouting("继续当前任务并运行剩余测试", { policy: policyProfile("full") });
assert(!currentConversationTask.continuation.reasons.includes("existing_managed_job_continuation"),
  "generic current-task wording was mistaken for continuation of an already accepted managed job");
const existingJobContinuation = buildExecutionRouting("持续读取现有任务直到完成", { policy: policyProfile("full") });
assert(existingJobContinuation.continuation.task_supervisor === false
  && existingJobContinuation.continuation.preferred_surface === "read_job"
  && existingJobContinuation.continuation.continue_same_response === true
  && existingJobContinuation.continuation.reasons.includes("existing_managed_job_continuation"),
"existing managed-job continuation was confused with interactive input or new task-supervisor creation");

const diagnoseInterruptedMultiProject = buildExecutionRouting("处理 SyntheticAlpha、SyntheticBravo 及 SyntheticCedar 项目时又出现了中断，查明原因", {
  policy: policyProfile("full"),
});
assert(diagnoseInterruptedMultiProject.routes.some((route) => route.id === "managed-job")
  && diagnoseInterruptedMultiProject.routes.some((route) => route.id === "diagnostics")
  && diagnoseInterruptedMultiProject.recommended_tools.includes("start_job"),
"diagnosing an observed multi-project interruption omitted the durable recovery route or diagnostics route");

const operatorDurable = buildExecutionRouting("Run a long background multi-step migration that must survive disconnects and always clean up", {
  policy: policyProfile("agent"),
  availableTools: accountRoleToolNames("operator"),
});
assert(operatorDurable.primary_route?.id !== "managed-job"
  && operatorDurable.routes.every((route) => route.id !== "managed-job" && !route.fallback_routes.includes("managed-job"))
  && !operatorDurable.recommended_tools.includes("start_job")
  && !operatorDurable.recommended_tools.includes("stage_job"),
"routing recommended an unsatisfiable managed-job creation path to a non-owner account");
assert(operatorDurable.effective_tool_count < operatorDurable.policy_effective_tool_count,
  "routing collapsed account-effective authority and the broader effective-policy tool count into one number");
const operatorExistingJob = buildExecutionRouting("Inspect and cancel my existing managed job", {
  policy: policyProfile("agent"),
  availableTools: accountRoleToolNames("operator"),
});
assert(operatorExistingJob.routes.every((route) => route.id !== "managed-job")
  && !new Set(operatorExistingJob.recommended_tools).has("read_job")
  && !new Set(operatorExistingJob.recommended_tools).has("cancel_job"),
"owner-only managed-job hardening did not exclude managed-job tools from operator routing");
const readCancelOnlyExistingJob = buildExecutionRouting("Inspect and cancel my existing managed job", {
  policy: policyProfile("full"),
  availableTools: ["server_info", "read_file", "list_jobs", "read_job", "cancel_job"],
});
assert(readCancelOnlyExistingJob.routes.some((route) => {
  const tools = new Set(route.tools);
  return route.id === "managed-job" && tools.has("read_job") && tools.has("cancel_job") && !tools.has("start_job");
}), "managed-job creation filtering removed legitimate existing-job control tools from the managed-job route");

const registered = buildExecutionRouting("Run the repository verification command", {
  policy: policyProfile("full"),
  commandRelevant: true,
});
assert(registered.primary_route?.id === "registered-command", "a relevant registered command did not outrank ad hoc execution");
assert(registered.recommended_tools.includes("run_local_command"), "registered-command routing omitted run_local_command");
const noisySeed = buildExecutionRouting("Run the repository verification command", {
  policy: policyProfile("full"),
  commandRelevant: true,
  seedTools: catalog.map((tool) => tool.name).reverse(),
});
assert(noisySeed.recommended_tools[0] === "run_local_command",
  "legacy recommendation seeds displaced the primary route from the bounded tool shortlist");

const application = buildExecutionRouting("Use Notes to update the document", {
  policy: policyProfile("full"),
  applicationMatches: [{ name: "Notes", score: 15 }],
});
assert(application.primary_route?.id === "application", "an exact installed-application match did not select structured application automation");
assert(application.routes.some((route) => route.id === "shell"), "application routing removed the general shell alternative");

const browserWorkspace = buildExecutionRouting("inspect browser form and edit source files", {
  policy: policyProfile("full"),
  browserAvailable: true,
});
assert(browserWorkspace.primary_route?.id === "browser" && browserWorkspace.routes.some((route) => route.id === "workspace-edit"),
  "mixed browser/workspace routing lost one of the task's primary execution surfaces");
assert(browserWorkspace.routes.some((route) => route.id === "shell"),
  "bounded route selection evicted the general shell alternative despite effective shell authority");

const reviewApplicationInventory = buildExecutionRouting("Find the installed Notes application", {
  policy: policyProfile("review"),
  availableTools: accountRoleToolNames("reviewer"),
  applicationMatches: [{ name: "Notes", score: 15 }],
});
assert(reviewApplicationInventory.primary_route?.id === "application-discovery"
  && reviewApplicationInventory.primary_route.tools.length === 1
  && reviewApplicationInventory.primary_route.tools[0] === "list_local_applications",
"read-only application inventory did not remain distinct from desktop automation");
assert(reviewApplicationInventory.routes.every((route) => route.id !== "application"),
  "reviewer application discovery exposed an unusable desktop-automation route");

const zeroSignalDiagnosticsFallback = buildExecutionRouting("", {
  policy: policyProfile("review"),
  availableTools: ["server_info"],
});
assert(zeroSignalDiagnosticsFallback.primary_route?.id === "diagnostics"
  && zeroSignalDiagnosticsFallback.primary_route.tools.length === 1
  && zeroSignalDiagnosticsFallback.primary_route.tools[0] === "server_info",
"zero-signal routing did not fall back from unavailable shell to available diagnostics");

const review = buildExecutionRouting("Use bash and the browser to modify files", {
  policy: policyProfile("review"),
  browserAvailable: false,
});
const reviewTools = new Set(review.recommended_tools);
assert(!reviewTools.has("exec_command") && !reviewTools.has("browser_action") && !reviewTools.has("write_file") && !reviewTools.has("git_commit"),
  "advisory routing recommended tools outside the effective review policy");
assert(review.routes.every((route) => route.tools.every((tool) => !["exec_command", "browser_action", "write_file", "git_commit"].includes(tool))),
  "route bundles leaked tools outside the effective policy");
const editorCommit = buildExecutionRouting("Commit the staged Git changes", {
  policy: policyProfile("edit"),
});
assert(!editorCommit.recommended_tools.includes("git_commit")
  && editorCommit.routes.every((route) => !route.tools.includes("git_commit")),
"edit-only policy exposed non-idempotent Git history mutation");
const operatorCommit = buildExecutionRouting("Commit the staged Git changes", {
  policy: policyProfile("agent"),
});
assert(operatorCommit.recommended_tools.includes("git_commit"),
  "direct-exec policy lost the bounded Git commit surface");

const commit = buildExecutionRouting("Commit the staged Git changes with a Conventional Commit message", {
  policy: policyProfile("full"),
});
const commitRoute = commit.routes.find((route) => route.id === "git-review");
assert(commitRoute?.tools.includes("git_commit") && commit.recommended_tools.includes("git_commit"),
  "Git commit intent did not expose the bounded structured commit surface");
assert(commitRoute.guidance.includes("prefer git_commit"), "Git route no longer prefers the narrow commit surface over generic process execution");

// An exact tool name is a deterministic selection, not a fuzzy task. Exposed
// tools are still bounded by both the effective policy and current inventory.
for (const { name } of catalog) {
  const query = buildExecutionRouting(' ' + name + ' ', { policy: policyProfile("full"), seedTools: ["git_status"] });
  assert(query.ranked_tools[0]?.tool === name && query.recommended_tools[0] === name,
    "explicit tool name did not take priority: " + name);
  assert(query.ranked_tools.length === 1 && query.selection_basis === "exact_name", "exact tool lookup entered fuzzy ranking");
}
const narrow = buildExecutionRouting("exec_command", {
  policy: policyProfile("review"), availableTools: ["read_file", "exec_command", "constructor", 1, ["write_file"]],
  seedTools: ["exec_command"],
});
assert(narrow.effective_tool_count === 1 && narrow.authority_source === "policy_and_inventory"
  && narrow.recommended_tools.every((name) => name === "read_file")
  && narrow.routes.every((route) => route.tools.every((name) => name === "read_file"))
  && narrow.selection_basis !== "exact_name",
"an out-of-policy or unrecognized tool escaped the effective routing ceiling");
assert(buildExecutionRouting("read_file", { availableTools: [] }).recommended_tools.length === 0,
  "empty current inventory was treated as unrestricted");
assert(buildExecutionRouting("read_file and search_text").selection_basis === "ranked"
  && shell.authority_source === "policy", "multi-tool intent or policy provenance was lost");

const regressionCases = [
  { task: "Inspect the Git diff and recent commit history", primary: "git-review" },
  { task: "Edit the source files and apply a precise patch", primary: "workspace-edit" },
  { task: "Start an interactive REPL and stream its output", primary: "process-session" },
  { task: "Check relay health, runtime status, and authorization", primary: "diagnostics" },
  { task: "Use a registered SSH private key without exposing the credential", primary: "protected-resource" },
  { task: "在浏览器中填写登录后的复杂表单", primary: "browser", options: { browserAvailable: true } },
  { task: "使用 bash 脚本排查构建失败", primary: "shell" },
  { task: "后台运行长时间多步骤任务，断线后继续并确保清理", primary: "managed-job" },
  { task: "启动交互式服务并持续读取实时日志", primary: "process-session" },
  { task: "检查 Git 分支、提交历史与代码差异", primary: "git-review" },
  { task: "修改源码文件并重构实现", primary: "workspace-edit" },
  { task: "诊断本地运行时与远程连接状态", primary: "diagnostics" },
];
for (const testCase of regressionCases) {
  const routed = buildExecutionRouting(testCase.task, {
    policy: policyProfile("full"),
    ...(testCase.options || {}),
  });
  assert(routed.primary_route?.id === testCase.primary,
    `routing regression for ${testCase.primary}: received ${routed.primary_route?.id || "none"}`);
}

const ambiguous = buildExecutionRouting("Inspect and debug the Git repository", {
  policy: policyProfile("full"),
});
assert(["low", "medium", "high"].includes(ambiguous.ambiguity.level), "routing ambiguity was not classified");
assert(ambiguous.ranked_tools.length <= 12 && ambiguous.recommended_tools.length <= 18,
  "routing output exceeded its bounded context budget");
assert(ambiguous.recovery_guidance.some((item) => item.includes("ambiguous mutation")),
  "routing result omitted failure-aware recovery guidance");
assert(ambiguous.recovery_guidance.some((item) => item.includes("same durable job") && item.includes("one managed job")),
  "routing result omitted durable compound-work recovery guidance");
assert(ambiguous.enforcement.startsWith("advisory_only") && ambiguous.enforcement.includes("effective authority")
  && !ambiguous.enforcement.includes("effective policy"),
"routing result did not state its account-attenuated non-enforcement boundary");

const routingMetadata = serverMetadata.instructions.find((item) => item.startsWith("Use resolve_task_capabilities only"));
assert(routingMetadata?.includes("execution_routing.continuation") && routingMetadata.includes("continuation_mode=task_supervisor")
  && routingMetadata.includes("Job Monitor") && routingMetadata.includes("actual host/tool boundary")
  && routingMetadata.includes("server_info, diagnose_runtime, read_file, search_text, or git_status directly"),
"hosted server metadata omitted the task-supervisor, no-premature-handoff, or direct-diagnostics contract");

const descriptions = new Map(catalog.map((tool) => [tool.name, tool.description]));
assert(descriptions.get("exec_command")?.includes("pipelines") && descriptions.get("exec_command")?.includes("general escape hatch"),
  "exec_command description lost the shell selection boundary");
assert(/PowerShell.*zsh.*bash.*sh/.test(descriptions.get("exec_command")),
  "exec_command omitted the platform-specific interpreter order");
assert(descriptions.get("run_process")?.includes("explicit executable plus argv") && descriptions.get("run_process")?.includes("no shell syntax"),
  "run_process description no longer distinguishes direct argv from Bash composition");
assert(descriptions.get("run_local_command")?.includes("repository already defines") && descriptions.get("run_local_command")?.includes("registered command"),
  "run_local_command description no longer distinguishes repeatable project commands");
assert(descriptions.get("browser_get_source")?.includes("raw serialized DOM HTML")
  && descriptions.get("browser_get_source")?.includes("hidden bootstrap, session, account, authentication")
  && descriptions.get("browser_get_source")?.includes("do not use it for routine semantic inspection")
  && descriptions.get("browser_inspect_page")?.includes("semantic/actionability snapshot"),
"browser source and semantic-inspection descriptions collided");
assert(descriptions.get("resolve_task_capabilities")?.includes("set-level execution routes")
  && descriptions.get("agent_context")?.includes("Use this when the caller needs the context itself"),
"task routing and context inventory descriptions no longer communicate distinct purposes");

console.log("execution routing test ok");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
