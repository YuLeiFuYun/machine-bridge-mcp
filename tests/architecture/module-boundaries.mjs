import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { moduleSpecifiers } from "./source-module-graph.mjs";
import { findSemanticCalls, getSemanticExports, getSemanticImports, hasSemanticImport, parseAst } from "./semantic-analyzer.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const localRoot = join(root, "src", "local");
const modules = collectLocalModules(localRoot);
function collectLocalModules(directory, prefix = "") {
  const results = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) results.push(...collectLocalModules(full, rel));
    else if (entry.isFile() && entry.name.endsWith(".mjs")) results.push(rel);
  }
  return results.sort();
}
const graph = new Map();

function resolveLocalModulePath(name) {
  const direct = join(localRoot, name);
  if (existsSync(direct)) return direct;
  const queue = [localRoot];
  while (queue.length) {
    const dir = queue.shift();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const candidate = join(dir, entry.name);
      if (entry.isDirectory()) queue.push(candidate);
      else if (entry.isFile() && entry.name === name) return candidate;
    }
  }
  return direct;
}

// Resolve a real declaration, never an empty substring when its neighbor moves.
function moduleFunctions(source, filename) {
  const declarations = new Map();
  for (const item of parseAst(source, filename).program.body) {
    const node = item.declaration ?? item;
    if (node.type === "FunctionDeclaration") declarations.set(node.id.name, node);
    if (node.type === "ClassDeclaration") {
      for (const method of node.body.body) {
        if (method.type === "ClassMethod") declarations.set(`${node.id.name}.${method.key.name}`, method);
      }
    }
  }
  return (name, requiredCall) => {
    const node = declarations.get(name);
    if (!node) throw new Error(`${filename} lost ${name}`);
    if (requiredCall && !findSemanticCalls(node.body, { callee: requiredCall }).length) {
      throw new Error(`${filename}:${name} no longer invokes ${requiredCall}`);
    }
    return source.slice(node.start, node.end);
  };
}

const missingEdge = moduleFunctions("function cleanup() { /* commit() */ }", "changed.mjs");
assert.throws(() => missingEdge("missing"), /lost missing/);
assert.throws(() => missingEdge("cleanup", "commit"), /no longer invokes commit/);

function readLocalModule(name) {
  return readFileSync(resolveLocalModulePath(name), "utf8");
}

for (const name of modules) {
  const file = join(localRoot, name);
  const source = readFileSync(file, "utf8");
  if (source.includes("LocalDaemon") || source.includes('"./daemon.mjs"') || source.includes("'./daemon.mjs'")) {
    throw new Error(`obsolete daemon/runtime naming returned in ${relative(root, file)}`);
  }
  const dependencies = [];
  for (const specifier of moduleSpecifiers(source, file).filter((value) => value.startsWith("."))) {
    const target = resolve(dirname(file), specifier);
    const modulePath = extname(target) ? target : `${target}.mjs`;
    if (!existsSync(modulePath)) throw new Error(`missing relative module ${specifier} imported by ${relative(root, file)}`);
    const relToLocal = relative(localRoot, modulePath);
    if (!relToLocal.startsWith("..") && modulePath.endsWith(".mjs")) dependencies.push(modulePath);
  }
  graph.set(file, dependencies);
}

// Default-strict domain boundary classification: only the explicit adapter modules and
// explicit orchestration/composition consumers may import adapters. Every other module in
// src/local is automatically enforced as a domain boundary module that cannot import any
// adapter, eliminating centralized merge-conflict lists for parallel domain development.
const adapterModules = new Set([
  "cli/cli-activate.mjs",
  "cli/cli.mjs",
  "cli/stdio.mjs",
  "core/idle-sleep-assertions.mjs",
  "deploy/hardened-npm.mjs",
  "deploy/service-handoff.mjs",
  "deploy/service-platforms.mjs",
  "deploy/service.mjs",
  "deploy/windows-service-convergence.mjs",
  "deploy/worker-deployment.mjs",
  "deploy/wrangler-toolchain.mjs",
  "runtime/runtime-relay.mjs",
  "transport/daemon-process.mjs",
  "transport/network-proxy.mjs",
  "transport/relay-connection.mjs",
]);
const adapterConsumers = new Set([
  "cli/cli-account.mjs",
  "cli/cli-admin.mjs",
  "cli/workspace-profile-migration.mjs",
  "deploy/cf-project.mjs",
  "deploy/service-runtime.mjs",
  "deploy/cloudflare-cli.mjs",
  "jobs/runner.mjs",
  "runtime/runtime-diagnostics.mjs",
  "runtime/runtime.mjs",
  "state/state.mjs",
  "transport/daemon-http-relay-protocol.mjs",
  "transport/resilient-relay.mjs",
]);
for (const [category, names] of [["adapter", adapterModules], ["adapter-consumer", adapterConsumers]]) {
  for (const name of names) {
    if (!modules.includes(name)) throw new Error(`local module classification references missing ${category} module ${name}`);
  }
}
for (const name of adapterModules) {
  if (adapterConsumers.has(name)) throw new Error(`local module ${name} is classified as both adapter and adapter-consumer`);
}
for (const name of modules) {
  if (adapterModules.has(name) || adapterConsumers.has(name)) continue;
  const file = join(localRoot, name);
  for (const dependency of graph.get(file) || []) {
    const dependencyName = relative(localRoot, dependency).replaceAll("\\", "/");
    if (adapterModules.has(dependencyName)) {
      throw new Error(`${name} crosses the domain/adapter boundary by importing ${dependencyName}`);
    }
  }
}

// Strict full-domain acyclic DAG for all 12 src/local domains.
const localDomainAllowed = new Map([
  ["core", new Set(["core"])],
  ["files", new Set(["files", "core"])],
  ["agent", new Set(["agent", "core", "files"])],
  ["process", new Set(["process", "core", "files"])],
  ["git", new Set(["git", "core", "process"])],
  ["state", new Set(["state", "core", "files", "process"])],
  ["automation", new Set(["automation", "core", "state"])],
  ["jobs", new Set(["jobs", "core", "process", "state"])],
  ["transport", new Set(["transport", "core", "process", "state"])],
  ["deploy", new Set(["deploy", "core", "process", "state", "transport"])],
  ["runtime", new Set(["runtime", "agent", "automation", "core", "files", "git", "jobs", "process", "state", "transport"])],
  ["cli", new Set(["cli", "automation", "core", "deploy", "jobs", "process", "runtime", "state", "transport"])],
]);
for (const [file, deps] of graph) {
  const fromRel = relative(localRoot, file).replaceAll("\\", "/");
  const fromDomain = fromRel.split("/")[0];
  const allowed = localDomainAllowed.get(fromDomain);
  if (!allowed) throw new Error(`local domain ${fromDomain} has no explicit DAG entry in localDomainAllowed`);
  for (const dependency of deps) {
    const toRel = relative(localRoot, dependency).replaceAll("\\", "/");
    const toDomain = toRel.split("/")[0];
    if (!allowed.has(toDomain)) {
      throw new Error(`local domain module ${fromRel} violates ${fromDomain}/ DAG boundary by importing ${toRel}`);
    }
  }
}

// Strict full-domain acyclic DAG for all 5 src/worker domains.
const workerDomainAllowed = new Map([
  ["core", new Set(["core"])],
  ["oauth", new Set(["oauth", "core"])],
  ["daemon", new Set(["daemon", "core", "oauth"])],
  ["mcp", new Set(["mcp", "core", "oauth"])],
  ["room", new Set(["room", "core", "daemon", "mcp", "oauth"])],
]);
const workerRootDir = join(root, "src", "worker");
for (const workerFile of collectExecutableFiles(workerRootDir).filter((entry) => entry.endsWith(".ts"))) {
  const fromWorkerRel = relative(workerRootDir, workerFile).replaceAll("\\", "/");
  if (!fromWorkerRel.includes("/")) continue;
  const fromWorkerDomain = fromWorkerRel.split("/")[0];
  const allowedWorker = workerDomainAllowed.get(fromWorkerDomain);
  if (!allowedWorker) throw new Error(`worker domain ${fromWorkerDomain} has no explicit DAG entry in workerDomainAllowed`);
  const workerSource = readFileSync(workerFile, "utf8");
  for (const specifier of moduleSpecifiers(workerSource, workerFile).filter((value) => value.startsWith("."))) {
    const resolvedWorker = resolve(dirname(workerFile), specifier);
    const toWorkerRel = relative(workerRootDir, resolvedWorker).replaceAll("\\", "/");
    if (toWorkerRel.startsWith("..")) continue;
    if (toWorkerRel === "index.ts") {
      throw new Error(`worker submodule ${fromWorkerRel} may not import root entrypoint index.ts`);
    }
    const toWorkerDomain = toWorkerRel.split("/")[0];
    if (!allowedWorker.has(toWorkerDomain)) {
      throw new Error(`worker domain module ${fromWorkerRel} violates ${fromWorkerDomain}/ DAG boundary by importing ${toWorkerRel}`);
    }
  }
}

for (const name of ["process/tree-snapshot.mjs", "process/identity.mjs", "process/resource-host.mjs", "state/macos-trust-broker.mjs"]) {
  const source = readFileSync(join(localRoot, name), "utf8");
  const timeoutCount = (source.match(/\btimeout:/g) || []).length;
  const hardKillCount = (source.match(/killSignal:\s*["']SIGKILL["']/g) || []).length;
  if (timeoutCount !== hardKillCount) {
    throw new Error(`${name} has a bounded synchronous runtime probe without a hard timeout signal`);
  }
}

// Responsibility budgets replace the former 351-entry hand-tuned per-file table. What
// actually needs guarding is total size and oversized outliers, not p95/p99 quantiles
// (which penalize consolidating micro-files into cohesive domain modules):
//   - total source lines may not grow without a deliberate budget bump,
//   - the number of large files may not increase (splitting is free, accreting is not),
//   - one absolute ceiling stops a single file from absorbing everyone else's headroom.
// 3.0.0-beta.224 review: raised totalLines 65500 -> 66000 for P0-P3 security, OAuth/DPoP, DO channel, taint/authority, transport, and native/extension hardening.
// 3.0.0-beta.226: 66000 -> 66500 for per-step dispatch/recovery evidence, bounded stdio/SSE
// delivery and shared patch work accounting. Keep all module/outlier limits (see source-budget.json).
// 3.0.0-beta.229: 68313 measured lines for the staged form/locator and offline provider usage.
// Keep 45 lines of headroom; no change to largest-file or outlier allowances.
// 3.0.0-beta.230: 69183 measured effective lines; bounded GUI observations and
// analytical UI account for the reviewed delta. No individual ceiling changed.
// 3.0.0-beta.231: 70370 effective lines. Contextual browser evidence and usage analytics
// account for this reviewed aggregate change. All individual limits remain fixed.
// 3.0.0-beta.232: 70603 measured lines for usage evidence and Computer Use continuity.
// Shared file windows reduce two orchestration modules; keep per-file and outlier limits.
// 3.0.0-beta.233: 70645 measured effective lines. Shared terminal verification,
// browser pairing and coherent reports leave per-file and outlier limits unchanged.
const lineBudget = Object.freeze({
  totalLines: 70_662,
  largestFile: 1_850,
  over600Files: 15,
  over1000Files: 2,
});

// Only a module whose split is itself a contract asserted elsewhere keeps a fixed ceiling.
const structuralPins = Object.freeze({
  "src/local/jobs/transient-recovery-capacity.mjs": 180,
  "src/worker/index.ts": 640,
});

function sourceFilesUnder(directory) {
  const found = [];
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    const name = `${directory}/${entry.name}`;
    if (entry.isDirectory()) found.push(...sourceFilesUnder(name));
    else if (/\.(?:mjs|cjs|ts|js)$/u.test(entry.name)) found.push(name);
  }
  return found;
}

function effectiveCodeLineCount(source) {
  return source
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*\/|\*(?:\s|$))/.test(line))
    .length;
}

const sourceLineCounts = ["src/local", "src/worker", "src/shared", "browser-extension"]
  .flatMap(sourceFilesUnder)
  .sort()
  .map((name) => ({ name, lines: effectiveCodeLineCount(readFileSync(join(root, name), "utf8")) }))
  .sort((left, right) => left.lines - right.lines);
const totalSourceLines = sourceLineCounts.reduce((sum, entry) => sum + entry.lines, 0);
const longestSourceFile = sourceLineCounts.at(-1);
const budgetViolations = [
  totalSourceLines > lineBudget.totalLines
    && `total source lines ${totalSourceLines} > ${lineBudget.totalLines}`,
  longestSourceFile.lines > lineBudget.largestFile
    && `${longestSourceFile.name} is ${longestSourceFile.lines} lines > ${lineBudget.largestFile}`,
  sourceLineCounts.filter((entry) => entry.lines > 600).length > lineBudget.over600Files
    && `${sourceLineCounts.filter((entry) => entry.lines > 600).length} files exceed 600 lines > ${lineBudget.over600Files}`,
  sourceLineCounts.filter((entry) => entry.lines > 1_000).length > lineBudget.over1000Files
    && `${sourceLineCounts.filter((entry) => entry.lines > 1_000).length} files exceed 1000 lines > ${lineBudget.over1000Files}`,
].filter(Boolean);
if (budgetViolations.length) {
  throw new Error(`source distribution exceeded its responsibility budget (${budgetViolations.join("; ")}); split a module rather than raising the budget, and raise it only in a reviewed change`);
}
for (const [name, maximum] of Object.entries(structuralPins)) {
  const lines = readFileSync(join(root, name), "utf8").split(/\r?\n/).length;
  if (lines > maximum) throw new Error(`${name} exceeds its pinned responsibility boundary (${lines} > ${maximum} lines)`);
}

for (const file of [
  ...modules.map((name) => join(localRoot, name)),
  join(root, "browser-extension", "browser-computer-actions.js"),
  join(root, "browser-extension", "browser-computer-observation.js"),
  join(root, "browser-extension", "browser-operations.js"),
  join(root, "browser-extension", "page-automation.js"),
  join(root, "browser-extension", "page-row.js"),
]) {
  const source = readFileSync(file, "utf8");
  if (/deadline\s*=\s*Date\.now\(\)/.test(source) || /while\s*\([^)]*Date\.now\(\)/.test(source)) {
    throw new Error(`duration wait uses wall time in ${relative(root, file)}`);
  }
}

for (const name of ["automation/app-automation.mjs", "automation/browser-bridge.mjs", "jobs/manager.mjs", "process/process-sessions.mjs"]) {
  const source = readFileSync(join(localRoot, name), "utf8");
  if (/\bassert(?:Full|Enabled)\s*\(/.test(source) || /disabled by daemon policy|requires the canonical full profile/.test(source)) {
    throw new Error(`${name} reimplements tool authorization instead of using PolicyGate`);
  }
  if (!source.includes("authorizeTool")) throw new Error(`${name} lost the shared authorization gate`);
}

const computerUseSource = readLocalModule("automation/computer-use.mjs");
const computerUseDeadlineSource = readLocalModule("automation/computer-use-policies.mjs");
const computerUseDispatchSettlementSource = readLocalModule("automation/computer-use-contracts.mjs");
const computerUseSnapshotStoreSource = readLocalModule("automation/computer-use-contracts.mjs");
const appAutomationDurationSource = readLocalModule("automation/app-automation.mjs");
if (!computerUseSource.includes('from "./computer-use-contracts.mjs"')
    || !computerUseSource.includes('from "./computer-use-policies.mjs"')
    || !computerUseSource.includes('from "../core/timing.mjs"')
    || !computerUseSource.includes("now = () => performance.now()")
    || computerUseSource.includes("now = () => Date.now()")
    || !computerUseSnapshotStoreSource.includes("performance.now()")) {
  throw new Error("Computer Use snapshot/verification duration state lost its monotonic clock boundary");
}
if (computerUseDeadlineSource.includes("COMPUTER_USE_SETTLEMENT_RESERVE_MS")
    || !computerUseDeadlineSource.includes("Math.floor(remainingMs / 1000)")
    || computerUseDeadlineSource.includes("Math.ceil(remainingMs / 1000)")
    || !computerUseDeadlineSource.includes('reason: "computer_action_deadline_exhausted"')
    || !computerUseDeadlineSource.includes('reason: "computer_observe_deadline_exhausted"')) {
  throw new Error("Computer Use deadline budgeting escaped its dedicated monotonic-budget boundary");
}
if (!computerUseSource.includes('from "./computer-use-contracts.mjs"')
    || !computerUseDispatchSettlementSource.includes("UNKNOWN_MUTATION_ERROR_PREFIXES")
    || !computerUseDispatchSettlementSource.includes("settleComputerUseDispatch")
    || computerUseSource.includes("UNKNOWN_MUTATION_ERROR_PREFIXES")) {
  throw new Error("Computer Use ambiguous mutation settlement escaped its dedicated boundary");
}
if (!appAutomationDurationSource.includes("expires_at: this.now() + VALUE_VERIFICATION_TTL_MS")
    || !appAutomationDurationSource.includes("const now = this.now()")
    || appAutomationDurationSource.includes("Date.now()")) {
  throw new Error("application exact-value retention or discovery duration state regained wall-clock timing");
}

const workerRootSource = readFileSync(join(root, "src", "worker", "index.ts"), "utf8");
const workerToolAuthoritySource = readFileSync(join(root, "src", "worker", "mcp", "tool-authority.ts"), "utf8");
for (const required of ["workerToolsForRole", "workerAuthorityContext", "accountRoleToolNames", "accountAuthoritySnapshot", "describeDaemonCeiling"]) {
  if (!workerToolAuthoritySource.includes(required)) throw new Error(`Worker tool/authority projection lost its dedicated boundary: ${required}`);
}
if (!workerRootSource.includes('from "./mcp/tool-authority.ts"')
    || workerRootSource.includes("private allTools(") || workerRootSource.includes("private effectiveToolNames(")) {
  throw new Error("Worker composition root regained role/tool authority projection logic");
}

const resourceAdmissionSource = readFileSync(join(localRoot, "process", "resource-admission.mjs"), "utf8");
for (const required of ["createResourceWaiter", "selectedResourceWaiter", "process_group_isolated", "normalizeResourceRequest", "ResourceAdmissionError"]) {
  if (!resourceAdmissionSource.includes(required)) throw new Error(`resource admission lost durable/fair ownership contract: ${required}`);
}
for (const required of ["sampleProcessStartTimesAsync", "cachedResourceProcessSnapshotSamplerAsync", "pruneAndReadLeases(processStarts)", "pruneAndReadWaiters(processStarts)", 'recoverResourceDirectoryStaging(this.leasesDir, entries, "lease", processStarts)', 'recoverResourceDirectoryStaging(this.waitersDir, entries, "wait", processStarts)']) {
  if (!resourceAdmissionSource.includes(required)) throw new Error(`resource coordinator lost lock-external async process-identity sampling: ${required}`);
}
if (!resourceAdmissionSource.includes('from "./resource-waiters.mjs"') || resourceAdmissionSource.includes("timer.unref")) {
  throw new Error("resource admission wait liveness regressed to an unreferenced timer");
}
if (!resourceAdmissionSource.includes("withResourceTransactionLock") || resourceAdmissionSource.includes("withOwnerStateLock")) {
  throw new Error("resource admission lost the resource-specific transaction-lock boundary required for rolling activation");
}
for (const required of ["PROCESS_OWNERSHIP_LOCK_WAIT_MS = 30_000", "Math.min(PROCESS_OWNERSHIP_LOCK_WAIT_MS, Math.max(500, waitMs - (performance.now() - started)))", "}, PROCESS_OWNERSHIP_LOCK_WAIT_MS);"]) {
  if (!resourceAdmissionSource.includes(required)) throw new Error(`resource coordinator lost operation-bounded transaction-lock waiting: ${required}`);
}
const resourceTransactionLockSource = readFileSync(join(localRoot, "process", "resource-waiters.mjs"), "utf8");
for (const required of ["createExclusiveFileSync(lockPath", "removeOwnedJsonFileSync(lockPath", "retryTransientMultipleLinksSync", "validFileOwner", "inspectProcessInstanceAsync", "unsupported legacy directory format"]) {
  if (!resourceTransactionLockSource.includes(required)) throw new Error(`resource transaction lock lost current owner-state semantics: ${required}`);
}
for (const forbidden of ["OWNER_NAME", "validDirectoryOwner", "removeDirectoryGeneration", "recoverResourceTransactionOwnerStaging", "restoreQuarantine", "renameSync", "rmdirSync"]) {
  if (resourceTransactionLockSource.includes(forbidden)) throw new Error(`resource transaction lock retained expired beta.104 directory compatibility: ${forbidden}`);
}
const resourceStagingRecoverySource = readFileSync(join(localRoot, "process", "resource-waiters.mjs"), "utf8");
const resourceStagingRecoveryBody = /export function recoverResourceDirectoryStaging[\s\S]*?(?=\nexport )/.exec(resourceStagingRecoverySource)?.[0] || "";
for (const required of ["STAGING", "recoverResourceDirectoryStaging", "stagingPublisherMayBeCurrent", "processStartTimeFromSnapshot"]) {
  if (!resourceStagingRecoverySource.includes(required)) throw new Error(`resource lease/waiter staging recovery regressed: ${required}`);
}
for (const forbidden of ["OWNER_STAGING", "recoverResourceTransactionOwnerStaging", "stagingPublisherMayBeCurrentAsync", "inspectProcessInstanceAsync", "owner-publication state", "recoverLegacyWorkflowBundleLeaseStaging", "LEGACY_WORKFLOW_BUNDLE_LEASE_STAGING"]) {
  if (resourceStagingRecoveryBody.includes(forbidden)) throw new Error(`resource staging recovery retained expired transaction-owner compatibility: ${forbidden}`);
}
const resourceWaitSource = readFileSync(join(localRoot, "process", "resource-waiters.mjs"), "utf8");
for (const required of ["setTimeout", "removeEventListener", "signal?.aborted", "resourceRetryDelayMs", "resourceChangeSignal", "signalResourceChange", "waitForResourceChange", "WeakMap", "2 ** step"]) {
  if (!resourceWaitSource.includes(required)) throw new Error(`resource wait lost liveness/cancellation cleanup: ${required}`);
}
if (!resourceAdmissionSource.includes("retryAttempt") || !resourceAdmissionSource.includes("resourceRetryDelayMs")
    || !resourceAdmissionSource.includes("waitForResourceChange") || !resourceAdmissionSource.includes("signalResourceChange(this)")
    || !resourceAdmissionSource.includes("if (removeResourceWaiter(this.waitersDir, waiter)) signalResourceChange(this)")
    || !resourceAdmissionSource.includes("if (pruned) signalResourceChange(this)") || !resourceAdmissionSource.includes("waiters.length < entries.length")) {
  throw new Error("resource admission regained fixed-cadence polling or lost same-daemon capacity/fairness wakeups");
}
for (const required of ["fitElasticRequestToPressure", "normalizeResourceRequest(effectiveRequest)", "decision.reservation ?", "result.lease.request", "wait_${waiter.waiter_id}"]) {
  if (!resourceAdmissionSource.includes(required)) throw new Error(`resource admission lost in-queue elastic fan-out fitting: ${required}`);
}
const resourcePolicySource = readFileSync(join(localRoot, "process", "resource-admission-policy.mjs"), "utf8");
for (const required of ["aggregateResourceLeases", "resourceRequestIncrement", "reservation: declared", "cpu_overcommit", "io_overcommit", "memory_overcommit", "cpuPressure", "ioPressure", "memoryPressure", "disk_reserve_floor", "project_resource_busy"]) {
  if (!resourcePolicySource.includes(required)) throw new Error(`resource admission lost work-conserving multi-resource policy: ${required}`);
}
const resourcePressureSource = readFileSync(join(localRoot, "process", "resource-leases.mjs"), "utf8");
for (const required of ["resourcePressureState", "psi_memory_full", "psi_io_full", "load_backlog", 'platform !== "darwin"', "heavy_root_count", "IO_PRESSURE_FRESH_MS = 5_000", "freshIoPressureSignals"]) {
  if (!resourcePressureSource.includes(required)) throw new Error(`resource pressure classification lost current host-signal policy: ${required}`);
}
if (resourcePressureSource.includes('mark(2, "disk_iops_critical")')
    || resourcePressureSource.includes('mark(2, "disk_throughput_critical")')) {
  throw new Error("raw macOS I/O throughput regained a false hard-red pressure classification");
}
const resourceDiskHeadroomSource = readFileSync(join(localRoot, "process", "resource-metrics.mjs"), "utf8");
for (const required of ["resourceDiskHardFloorBytes", "resourceDiskSoftFloorBytes", "Math.min(50 * GIB", "Math.min(80 * GIB"]) {
  if (!resourceDiskHeadroomSource.includes(required)) throw new Error(`resource disk headroom lost bounded proportional floors: ${required}`);
}
const resourceAccountingSource = readFileSync(join(localRoot, "process", "resource-leases.mjs"), "utf8");
for (const required of ["resourceLeaseAccountingContext", "resourceRequestIncrement", "ancestorLeaseIds", "Math.max(own[key], childSum[key])"]) {
  if (!resourceAccountingSource.includes(required)) throw new Error(`resource lease accounting lost nested-envelope behavior: ${required}`);
}
const resourceCpuWindowSource = readFileSync(join(localRoot, "process", "resource-host-window.mjs"), "utf8");
for (const required of ["unobservedResourceCpu", "leaseObservedBySample", "bound_at", 'owner?.kind !== "process"']) {
  if (!resourceCpuWindowSource.includes(required)) throw new Error(`resource CPU window lost sample-aligned startup protection: ${required}`);
}
const resourceCoordinatorAccountingSource = readFileSync(join(localRoot, "process", "resource-leases.mjs"), "utf8");
for (const required of ["resourceCoordinatorEvaluator", "resourceLeaseAccountingContext", "candidate?.owner?.pid"]) {
  if (!resourceCoordinatorAccountingSource.includes(required)) throw new Error(`resource coordinator accounting lost requester ancestry: ${required}`);
}
const resourceAncestrySource = readFileSync(join(localRoot, "process", "resource-host.mjs"), "utf8");
for (const required of ["pid=,ppid=", "ParentProcessId", "sampleResourceProcessParentsAsync", "runResourceProbeAsync"]) {
  if (!resourceAncestrySource.includes(required)) throw new Error(`resource process ancestry lost bounded async cross-platform sampling: ${required}`);
}
const resourceAncestrySlice = /export async function sampleResourceProcessParentsAsync[\s\S]*?\n\}/.exec(resourceAncestrySource)?.[0] || "";
if (resourceAncestrySlice.includes("spawnSync") || resourceAncestrySlice.includes("cachedResourceProcessParentSampler")) {
  throw new Error("resource process ancestry regained blocking transport or cache responsibility");
}
const resourceAncestryCacheSource = readFileSync(join(localRoot, "process", "resource-host.mjs"), "utf8");
for (const required of ["cachedResourceProcessParentSamplerAsync", "DEFAULT_CACHE_MS = 1_000", "inFlight"]) {
  if (!resourceAncestryCacheSource.includes(required)) throw new Error(`resource process ancestry cache lost bounded/in-flight behavior: ${required}`);
}
for (const required of ["cachedResourceProcessParentSamplerAsync", "sampleResourceProcessParentsAsync", "resourceCoordinatorEvaluator", "resourceRequestForProject"]) {
  if (!resourceAdmissionSource.includes(required)) throw new Error(`resource admission lost hierarchy-aware async coordination: ${required}`);
}
const resourceProjectKeySource = readFileSync(join(localRoot, "process", "resource-command-profile.mjs"), "utf8");
for (const required of ["agent-resource-contention-v1", "resourceProjectContentionKey", "resourceProjectIdentityHash", "resourceProjectHash", "realpathSync", "ENOENT", "ENOTDIR", "canonicalResourceProjectPath", "normalizeResourceProjectIdentity", "extendedUnc"]) {
  if (!resourceProjectKeySource.includes(required)) throw new Error(`resource project key lost canonical cross-language identity: ${required}`);
}
const resourceProfileSource = readFileSync(join(localRoot, "process", "resource-command-profile.mjs"), "utf8");
for (const required of ['resource_class: resourceClass', '"adaptive", 0.5', 'plan?.invalid', '"build-validation", "light"', "swiftJobPlan", "shellTokens.length === 1", "xcodeResourcePlan", "xcodeIsLightCommand", "xcodeNonBuildResourcePlan", "CARGO_BUILD_JOBS", "MBM_CHECK_CONCURRENCY", "resourceCommandEffectiveCwd", "directInterpreterHeavyScript", "packageManagerTokensHeavy", "markElasticCompilerJobs", "markPreservedCompilerJobs"]) {
  if (!resourceProfileSource.includes(required)) throw new Error(`resource command classification lost bounded/adaptive behavior: ${required}`);
}
if (!/function heavyScriptName\b/.test(resourceProfileSource) || !/function shellSegments\b/.test(resourceProfileSource) || !/function heavyShellScript\b/.test(resourceProfileSource)) {
  throw new Error("resource command profile lost script parsing/classification functions");
}
const resourceScriptSource = readFileSync(join(localRoot, "process", "resource-command-profile.mjs"), "utf8");
for (const required of ["heavyScriptName", "directInterpreterHeavyScript", "packageManagerTokensHeavy", "heavyPackageScriptName", "coverage", "smoke"]) {
  if (!resourceScriptSource.includes(required)) throw new Error(`resource script classification lost actual-entrypoint behavior: ${required}`);
}
const resourceShellSource = readFileSync(join(localRoot, "process", "resource-command-profile.mjs"), "utf8");
for (const required of ["heavyShellScript", "shellSegments", "commandTokens", "pythonModuleTokens", "commandString", "heavyPackageScriptName"]) {
  if (!resourceShellSource.includes(required)) throw new Error(`resource shell analysis lost bounded command-shape behavior: ${required}`);
}
for (const forbidden of ["isLightCommand", "LIGHT_COMMANDS", "LIGHT_GIT_COMMANDS"]) {
  if (resourceShellSource.includes(forbidden)) throw new Error(`arbitrary shell regained a blanket light-resource bypass: ${forbidden}`);
}
const resourceLightCommandSource = readFileSync(join(localRoot, "process", "resource-light-command.mjs"), "utf8");
for (const required of ["TRUSTED_LIGHT_EXECUTABLES", "isTrustedLightExecutable", '"/bin/ps"', '"/usr/bin/uptime"']) {
  if (!resourceLightCommandSource.includes(required)) throw new Error(`trusted light executable boundary lost identity rule: ${required}`);
}
if (!/function heavyScriptName\b/.test(resourceScriptSource)) throw new Error("resource script classification lost heavyScriptName");
const resourceConcurrencySource = readFileSync(join(localRoot, "process", "resource-command-profile.mjs"), "utf8");
for (const required of ["DEFAULT_COMPILER_JOBS = 3", "cargoJobPlan", "genericBuildJobPlan", "cmakeBuildJobPlan", "goJobPlan", "gradleJobPlan", "makeCommandJobPlan", "makeFlagsJobPlan", "mavenJobPlan", "ninjaCommandJobPlan", "ninjaJobserverPlan", "verificationFanoutPlan", "hasConfiguredValue(value)", "unboundedPlan", "MBM_CHECK_CONCURRENCY"]) {
  if (!resourceConcurrencySource.includes(required)) throw new Error(`resource command concurrency lost explicit/default fan-out accounting: ${required}`);
}
const resourceCargoConcurrencySource = readFileSync(join(localRoot, "process", "resource-build-concurrency.mjs"), "utf8");
for (const required of ["CARGO_BUILD_JOBS", "availableParallelism", 'text === "default"', "cores + parsed", "cargoDeclaredJobPlan", 'current === "--"', "preserve"]) {
  if (!resourceCargoConcurrencySource.includes(required)) throw new Error(`Cargo concurrency lost relative/default explicit-job accounting: ${required}`);
}
const resourceCmakeConcurrencySource = readFileSync(join(localRoot, "process", "resource-build-concurrency.mjs"), "utf8");
for (const required of ["cmakeBuildJobPlan", "CMAKE_BUILD_PARALLEL_LEVEL", "CMAKE_INT_MAX", '"--parallel"', '"--preset"', "cmakeIsFlag", "cmakeInvalidPlan", "cmakeUnboundedPlan", "preserve"]) {
  if (!resourceCmakeConcurrencySource.includes(required)) throw new Error(`CMake concurrency lost last-wins/preset/native fail-closed accounting: ${required}`);
}
const resourceMakeConcurrencySource = readFileSync(join(localRoot, "process", "resource-build-concurrency.mjs"), "utf8");
for (const required of ["GNUMAKEFLAGS", "MAKEFLAGS", "makeCommandJobPlan", "makeFlagsJobPlan", "--jobserver-auth=", "compactPlan", "preserve"]) {
  if (!resourceMakeConcurrencySource.includes(required)) throw new Error(`GNU make concurrency lost argv/environment option accounting: ${required}`);
}
const resourceGradleConcurrencySource = readFileSync(join(localRoot, "process", "resource-lang-concurrency.mjs"), "utf8");
for (const required of ["gradleJobPlan", "JAVA_OPTS", "GRADLE_OPTS", "org.gradle.workers.max", '"--max-workers"', '"--system-prop"', "splitJvmOptions", "GRADLE_INT_MAX", "gradleInvalidPlan", "gradleUnboundedPlan", "preserve"]) {
  if (!resourceGradleConcurrencySource.includes(required)) throw new Error(`Gradle concurrency lost CLI/system-property precedence or validation accounting: ${required}`);
}
const resourceNinjaCommandSource = readFileSync(join(localRoot, "process", "resource-build-concurrency.mjs"), "utf8");
for (const required of ["ninjaCommandJobPlan", "NINJA_INT_MAX", 'value === "-j"', 'startsWith("-j")', '"--jobs"', "ninjaCmdInvalidPlan", "ninjaCmdUnboundedPlan"]) {
  if (!resourceNinjaCommandSource.includes(required)) throw new Error(`Ninja direct concurrency lost getopt last-wins/validation accounting: ${required}`);
}
const resourceNinjaConcurrencySource = readFileSync(join(localRoot, "process", "resource-build-concurrency.mjs"), "utf8");
for (const required of ["ninjaJobserverPlan", "MAKEFLAGS", "--jobserver-auth=", "--jobserver-fds=", 'platform === "win32"', 'value.startsWith("fifo:")', 'args[0].includes("n")', "descriptorPair", "cooperativePlan", "unbounded: true", "preserve: true"]) {
  if (!resourceNinjaConcurrencySource.includes(required)) throw new Error(`Ninja concurrency lost GNU jobserver preservation: ${required}`);
}
const resourceGoConcurrencySource = readFileSync(join(localRoot, "process", "resource-lang-concurrency.mjs"), "utf8");
for (const required of ["goJobPlan", "GOFLAGS", "directGoPlan", "splitGoFlags", "^--?p=", '"-args"', '"--args"', "ambiguous", "fatal", "goInvalidPlan", "goUnboundedPlan", "preserve"]) {
  if (!resourceGoConcurrencySource.includes(required)) throw new Error(`Go concurrency lost direct/GOFLAGS precedence or invalid-fast-path accounting: ${required}`);
}
const resourceSwiftConcurrencySource = readFileSync(join(localRoot, "process", "resource-build-concurrency.mjs"), "utf8");
for (const required of ["swiftJobPlan", "SWIFT_UINT32_MAX", '"-j", "--jobs"', "parsed === 0", "swiftInvalidPlan", "swiftUnboundedPlan"]) {
  if (!resourceSwiftConcurrencySource.includes(required)) throw new Error(`SwiftPM concurrency lost scalar last-wins/llbuild-zero accounting: ${required}`);
}
const resourceXcodeConcurrencySource = readFileSync(join(localRoot, "process", "resource-build-concurrency.mjs"), "utf8");
for (const required of ["xcodeBuildJobPlan", "xcodeHasIndependentTestFanout", "xcodeResourcePlan", 'value === "-jobs"', 'startsWith("-jobs=")', "seen > 1", "parsed < 1", "xcodeInvalidPlan", "xcodeUnboundedPlan"]) {
  if (!resourceXcodeConcurrencySource.includes(required)) throw new Error(`Xcode concurrency lost single-jobs validation or independent-test-fanout accounting: ${required}`);
}
const resourceXcodeCommandSource = readFileSync(join(localRoot, "process", "resource-xcode.mjs"), "utf8");
for (const required of ["xcodeIsLightCommand", '"-help"', '"-usage"', '"-showsdks"']) {
  if (!resourceXcodeCommandSource.includes(required)) throw new Error(`Xcode light command classification lost query safety: ${required}`);
}
const resourceXcodeNonBuildSource = readFileSync(join(localRoot, "process", "resource-xcode.mjs"), "utf8");
for (const required of ["xcodeNonBuildResourcePlan", '"-resolvePackageDependencies"', '"-exportArchive"', '"-downloadPlatform"', '"-deleteComponent"', '"-showBuildSettings"', '"xcode-maintenance"', '"xcode-artifact"', '"xcode-package-resolution"', '"xcode-query"']) {
  if (!resourceXcodeNonBuildSource.includes(required)) throw new Error(`Xcode non-build resource classification lost workload-specific accounting: ${required}`);
}
const resourceMavenConcurrencySource = readFileSync(join(localRoot, "process", "resource-lang-concurrency.mjs"), "utf8");
for (const required of ["mavenJobPlan", "mavenCoreMultiplierPlan", "MAVEN_ARGS", "availableParallelism", "Math.trunc", 'endsWith("C")', "preserve"]) {
  if (!resourceMavenConcurrencySource.includes(required)) throw new Error(`Maven concurrency lost exact CLI/environment thread accounting: ${required}`);
}
const resourcePytestConcurrencySource = readFileSync(join(localRoot, "process", "resource-lang-concurrency.mjs"), "utf8");
for (const required of ["pytestWorkerPlan", 'requested === "0"', '"auto", "logical"', '"--maxprocesses"', "pytestUnboundedPlan"]) {
  if (!resourcePytestConcurrencySource.includes(required)) throw new Error(`pytest worker concurrency lost bounded auto/logical accounting: ${required}`);
}
const resourceElasticSource = readFileSync(join(localRoot, "process", "resource-leases.mjs"), "utf8");
for (const required of ["Symbol(", "markElasticCompilerJobs", "memory_floor_mb", "cpu_overcommit", "elasticMemoryJobLimit", "markPreservedCompilerJobs", "preservesCompilerJobs", "fitElasticRequestToPressure", "cpu_busy_cores", "unobserved_reserved_cpu"]) {
  if (!resourceElasticSource.includes(required)) throw new Error(`elastic resource request lost in-memory headroom fitting: ${required}`);
}
const resourceElasticMemorySource = readFileSync(join(localRoot, "process", "resource-metrics.mjs"), "utf8");
for (const required of ["elasticMemoryJobLimit", "elasticMemoryMb", "memory_overcommit", "used?.memory_mb"]) {
  if (!resourceElasticMemorySource.includes(required)) throw new Error(`elastic resource memory fitting lost declared fan-out budget behavior: ${required}`);
}
const resourceWaitersSource = readFileSync(join(localRoot, "process", "resource-waiters.mjs"), "utf8");
if (!resourceWaitersSource.includes("resource waiter changed during stale pruning")) throw new Error("resource waiter stale pruning lost fail-closed ownership revalidation");
if (!resourceWaitersSource.includes("processStartTimeFromSnapshot") || !resourceWaitersSource.includes("getProcessStartTime")) {
  throw new Error("resource waiter pruning regained an implicit synchronous process-start probe");
}
const resourceLeaseLivenessSource = readFileSync(join(localRoot, "process", "resource-leases.mjs"), "utf8");
for (const required of ["resourceLeaseOwnerStatus", "resourceLeaseIsStale", "processStartTimeFromSnapshot", "pid_reused", "resourceProcessGroupAlive"]) {
  if (!resourceLeaseLivenessSource.includes(required)) throw new Error(`resource lease liveness lost fail-closed generation evidence: ${required}`);
}
if (["elasticCompilerJobs", "preserveCompilerJobs"].some((marker) => resourceAdmissionSource.includes(marker)
    || resourceWaitersSource.includes(marker))) {
  throw new Error("elastic compiler marker leaked into persisted resource coordinator request schema");
}
const resourceHostSource = readFileSync(join(localRoot, "process", "resource-host.mjs"), "utf8");
for (const required of ["sampleResourceHostAsync", "sampleDarwinHostAsync", "CPU_BUSY_SAMPLE_MS = 50", "options.previous", "cpuBusyWindow", "cpuTimeTotals", "sampleLinuxHost"]) {
  if (!resourceHostSource.includes(required)) throw new Error(`resource host snapshot lost async orchestration: ${required}`);
}
const resourceHostSnapshotSlice = /export async function sampleResourceHostAsync[\s\S]*?\n\}/.exec(resourceHostSource)?.[0] || "";
if (resourceHostSnapshotSlice.includes('"ps"') || resourceHostSnapshotSlice.includes("spawnSync") || resourceHostSnapshotSlice.includes("execFile") || resourceHostSnapshotSlice.includes("function sampleLinux") || resourceHostSnapshotSlice.includes("function sampleDarwin")) {
  throw new Error("resource host snapshot regained blocking transport or platform parsing responsibility");
}
const resourceDarwinHostSource = readFileSync(join(localRoot, "process", "resource-host.mjs"), "utf8");
for (const required of ["sampleDarwinHostAsync", "Promise.all", "memory_pressure", "vm_stat", "iostat", "pmset"]) {
  if (!resourceDarwinHostSource.includes(required)) throw new Error(`Darwin resource host sampling lost parallel pressure probes: ${required}`);
}
const resourceProbeSource = readFileSync(join(localRoot, "process", "resource-host.mjs"), "utf8");
for (const required of ["runResourceProbeAsync", "execFile", 'killSignal: "SIGKILL"']) {
  if (!resourceProbeSource.includes(required)) throw new Error(`resource probe transport lost bounded async execution: ${required}`);
}
if (resourceProbeSource.includes("runResourceProbeSync") || resourceProbeSource.includes("spawnSync")) {
  throw new Error("resource probe transport regained a blocking child-process path");
}
const resourceStagingRecoverySlice = /export function recoverResourceDirectoryStaging[\s\S]*?(?=\nexport )/.exec(resourceStagingRecoverySource)?.[0] || "";
if (!resourceTransactionLockSource.includes("await inspectProcessInstanceAsync")
    || !resourceStagingRecoverySource.includes("processStartTimeFromSnapshot")
    || resourceStagingRecoverySlice.includes("inspectProcessInstanceAsync")) {
  throw new Error("current resource ownership recovery lost its async/file-snapshot process identity boundaries");
}
if (!resourceTransactionLockSource.includes("retryTransientMultipleLinksSync")
    || resourceTransactionLockSource.includes('error?.code !== "MBM_MULTIPLE_HARD_LINKS"')) {
  throw new Error("resource transaction lock stopped using the shared fixed four-attempt multiple-link publication retry");
}
const managedJobsTestSource = readFileSync(join(root, "tests", "managed-jobs-test.mjs"), "utf8")
  + (existsSync(join(root, "tests", "fixtures", "managed-jobs", "policy-scenarios.mjs"))
    ? readFileSync(join(root, "tests", "fixtures", "managed-jobs", "policy-scenarios.mjs"), "utf8")
    : "")
  + (existsSync(join(root, "tests", "fixtures", "managed-jobs", "execution-scenarios.mjs"))
    ? readFileSync(join(root, "tests", "fixtures", "managed-jobs", "execution-scenarios.mjs"), "utf8")
    : "")
  + (existsSync(join(root, "tests", "fixtures", "managed-jobs", "common.mjs"))
    ? readFileSync(join(root, "tests", "fixtures", "managed-jobs", "common.mjs"), "utf8")
    : "");
const runnerExitRecoveryWaitMatch = managedJobsTestSource.match(/RUNNER_EXIT_RECOVERY_TEST_WAIT_MS\s*=\s*([0-9_]+)/);
const runnerExitRecoveryWaitMs = Number(String(runnerExitRecoveryWaitMatch?.[1] || "0").replaceAll("_", ""));
if (runnerExitRecoveryWaitMs < 90_000
    || !managedJobsTestSource.includes("Date.now() + RUNNER_EXIT_RECOVERY_TEST_WAIT_MS")) {
  throw new Error("managed-job autonomous runner-exit recovery fixture no longer covers the complete bounded retry schedule");
}
const resourceHostCacheSource = readFileSync(join(localRoot, "process", "resource-host.mjs"), "utf8");
for (const required of ["HOST_SAMPLE_FRESH_MS = 500", "HOST_CPU_PREVIOUS_MAX_AGE_MS = 2_000", "HOST_IO_SAMPLE_FRESH_MS = 5_000", "HOST_IO_HINT_MAX_AGE_MS = HOST_IO_SAMPLE_FRESH_MS", "cached?.sample_scope === scope", "previous: cpuPrevious", "withCachedIo(quick, scopedCached)", "io_sampled_at_ms"]) {
  if (!resourceHostCacheSource.includes(required)) throw new Error(`resource host cache lost global-CPU/scoped-I/O freshness split: ${required}`);
}
if (!resourceAdmissionSource.includes("hostSamplesInFlight") || !resourceAdmissionSource.includes("resourceProjectHash(cwd)") || !resourceAdmissionSource.includes("resourceHostNeedsFreshIo")) {
  throw new Error("resource admission lost in-process single-flight host sampling");
}
if (!resourceAdmissionSource.includes("sampleResourceHostAsync") || resourceAdmissionSource.includes("sampleResourceHost(")) {
  throw new Error("resource admission live path regained blocking host sampling");
}
if ((resourceAdmissionSource.match(/readdirSync\(this\.leasesDir\)\.some/g) || []).length < 2) {
  throw new Error("resource admission regained unconditional process-ancestry sampling on an empty lease set");
}
const resourceLinuxHostSource = readFileSync(join(localRoot, "process", "resource-host.mjs"), "utf8");
for (const required of ["/proc/meminfo", "/proc/pressure/cpu", "/proc/pressure/memory", "/proc/pressure/io", "MemAvailable", "avg10"]) {
  if (!resourceLinuxHostSource.includes(required)) throw new Error(`Linux resource host sampling lost kernel pressure signal: ${required}`);
}
const resourceBuildRootSource = readFileSync(join(localRoot, "process", "resource-command-profile.mjs"), "utf8");
for (const required of [
  "AgentBuilds.noindex", ".metadata_never_index", "CARGO_TARGET_DIR", "--scratch-path", "-derivedDataPath",
  "applyCompilerConcurrency", "--parallel", "--max-workers", '"-T"', '"-p"',
]) {
  if (!resourceBuildRootSource.includes(required)) throw new Error(`shared build root lost compiler-cache isolation: ${required}`);
}
const resourcePrioritySource = readFileSync(join(localRoot, "process", "resource-metrics.mjs"), "utf8");
for (const required of ["BACKGROUND_NICE_INCREMENT = 5", "UNBOUNDED_NICE_INCREMENT = 2", 'request?.priority === "background"', 'request?.unbounded === true', 'request?.heavy !== true']) {
  if (!resourcePrioritySource.includes(required)) throw new Error(`resource process priority lost work-conserving background behavior: ${required}`);
}
const resourceProcessAdmissionSource = readFileSync(join(localRoot, "process", "resource-process-admission.mjs"), "utf8");
if (!resourceProcessAdmissionSource.includes("applyResourceProcessPriority")) throw new Error("resource process admission lost centralized background priority injection");
if (!resourceProcessAdmissionSource.includes("{ ...request, ...lease.request }") || resourceProcessAdmissionSource.includes("fitElastic")) {
  throw new Error("resource process admission lost coordinator-selected values or process-local compiler metadata after durable lease normalization");
}
for (const [name, required] of [["process/execution.mjs", "acquireProcessResources"], ["process/process-sessions.mjs", "acquireProcessResources"], ["jobs/runner.mjs", "acquireProcessResources"]]) {
  if (!readFileSync(join(localRoot, name), "utf8").includes(required)) throw new Error(`${name} bypasses shared machine resource admission`);
}
for (const name of ["process/execution.mjs", "process/tracker.mjs", "jobs/runner.mjs", "process/shell-exec.mjs"]) {
  const source = readFileSync(join(localRoot, name), "utf8");
  const sessionSpec = name.startsWith("process/") ? 'from "./process-sessions.mjs"' : 'from "../process/process-sessions.mjs"';
  const treeSpec = name.startsWith("process/") ? 'from "./tree-facade.mjs"' : 'from "../process/tree-facade.mjs"';
  if (source.includes(sessionSpec)) {
    throw new Error(`${name} couples generic process supervision to the interactive-session adapter`);
  }
  if (!source.includes(treeSpec)) {
    throw new Error(`${name} bypasses the shared process-tree supervisor`);
  }
}
const processSessionSource = readFileSync(join(localRoot, "process", "process-sessions.mjs"), "utf8");
if (!processSessionSource.includes('from "./execution.mjs"') || !processSessionSource.includes('from "./tree-facade.mjs"')) {
  throw new Error("process sessions regained argv validation or process-tree supervision responsibilities");
}
const executionLimitSource = readFileSync(join(localRoot, "process", "execution-limits.mjs"), "utf8");
for (const required of ['cpu_quota: \"not-enforced\"', 'memory_quota: \"not-enforced\"', 'network_isolation: \"not-enforced\"']) {
  if (!executionLimitSource.includes(required)) throw new Error(`execution guardrails misrepresent an unenforced OS boundary: ${required}`);
}

const filesystemIdentitySource = readFileSync(join(localRoot, "core", "filesystem-identity.mjs"), "utf8");
for (const required of ["filesystemIdentity", "sameFilesystemIdentity", "exactFilesystemInteger", "filesystemGeneration", "ctimeNs", "cannot be represented losslessly"]) {
  if (!filesystemIdentitySource.includes(required)) throw new Error(`filesystem identity boundary lost lossless comparison behavior: ${required}`);
}
for (const name of ["core/secure-file.mjs", "core/exclusive-file.mjs", "state/worker-secret-file.mjs", "jobs/directory.mjs", "state/state-locks.mjs", "state/state-storage.mjs", "runtime/security-audit-store.mjs", "state/ssh-key.mjs"]) {
  const source = readFileSync(join(localRoot, name), "utf8");
  if (!source.includes("filesystem-identity.mjs")) throw new Error(`${name} bypasses the shared lossless filesystem identity boundary`);
  if (/Number\([^\n)]*\.(?:dev|ino)\)|(?:dev|ino):\s*Number\(/.test(source)) {
    throw new Error(`${name} converts filesystem identity through Number and may lose Windows precision`);
  }
}
for (const name of ["core/secure-file.mjs", "core/exclusive-file.mjs", "state/worker-secret-file.mjs", "jobs/directory.mjs", "state/state-locks.mjs", "state/state-storage.mjs", "runtime/security-audit-store.mjs"]) {
  const source = readFileSync(join(localRoot, name), "utf8");
  if (!source.includes("bigint: true")) throw new Error(`${name} lost a BigInt filesystem identity observation`);
}
const processLockStateSource = `${readFileSync(join(localRoot, "state", "state.mjs"), "utf8")}\n${readFileSync(join(localRoot, "state", "state-storage.mjs"), "utf8")}\n${readFileSync(join(localRoot, "state", "state-locks.mjs"), "utf8")}`;
for (const required of [
  'readBoundedRegularFileWithInfoSync(filePath, MAX_STATE_JSON_BYTES, "state JSON"',
  'verifyPathIdentity: true, rejectMultipleLinks: true',
  'readBoundedRegularFileWithInfoSync(markerPath, MAX_MARKER_BYTES, "state recovery marker"',
  '"state marker", { verifyPathIdentity: true, rejectMultipleLinks: true }',
  'label, { verifyPathIdentity: true, rejectMultipleLinks: true }',
]) {
  if (!processLockStateSource.includes(required)) throw new Error(`state persistence/destructive evidence lost secure read options: ${required}`);
}
if (!processLockStateSource.includes("preserveFileSnapshotSync(filePath, backupPath, opened.buffer, opened.identity")
    || processLockStateSource.includes("replaceFileSync(filePath, backupPath)")) {
  throw new Error("corrupt state backup regained path-only rename instead of exact snapshot preservation");
}
for (const required of ["readRecoveryMarker(recoveryPath", "recoverySnapshot.identity", "unlinkRegularFileIfIdentitySync(recoveryPath", "opened.identity"]) {
  if (!processLockStateSource.includes(required)) throw new Error(`state recovery marker lost identity-bound removal: ${required}`);
}
if (processLockStateSource.includes("unlinkSync(recoveryPath)")) throw new Error("state recovery marker regained path-only unlink");
for (const required of ["retryProcessLockIdentityReadSync", "readBoundedRegularFileWithInfoSync(lockPath", "verifyPathIdentity: true", "rejectMultipleLinks: true", "opened.identity", "opened.identityInfo", "process lock link count"]) {
  if (!processLockStateSource.includes(required)) throw new Error(`process lock reader lost single-descriptor snapshot identity: ${required}`);
}
const projectMetadataSource = readFileSync(join(localRoot, "files", "project-metadata.mjs"), "utf8");
for (const required of ["filesystem-identity.mjs", "sameFilesystemIdentity", "bigint: true"]) {
  if (!projectMetadataSource.includes(required)) throw new Error(`project metadata lost lossless path/descriptor identity verification: ${required}`);
}
if (/pathInfo\.(?:dev|ino)\s*[!=]==?\s*current\.(?:dev|ino)/.test(projectMetadataSource)) {
  throw new Error("project metadata regained Number-backed filesystem identity comparison");
}
const operationRiskSource = readFileSync(join(localRoot, "core", "operation-risk.mjs"), "utf8");
const operationTargetRedaction = /function redactTarget[\s\S]*?\n}/.exec(operationRiskSource)?.[0] || "";
if (!operationTargetRedaction.includes("Object.create(null)")) {
  throw new Error("operation-risk audit target redaction regained an Object.prototype-backed dynamic-key map");
}
const localLogSource = readFileSync(join(localRoot, "core", "log.mjs"), "utf8");
const workerObservabilitySource = readFileSync(join(root, "src", "worker", "core", "observability.ts"), "utf8");
const workerEdgeLogSource = readFileSync(join(root, "src", "worker", "core", "observability.ts"), "utf8");
for (const [name, source] of [["local log", localLogSource], ["Worker observability", workerObservabilitySource], ["Worker edge log", workerEdgeLogSource]]) {
  if (!source.includes("Object.create(null)")) throw new Error(`${name} structured fields regained an Object.prototype-backed dynamic-key map`);
}
const stateBoundary = `${readFileSync(join(localRoot, "state", "state.mjs"), "utf8")}\n${readFileSync(join(localRoot, "state", "state-storage.mjs"), "utf8")}\n${readFileSync(join(localRoot, "state", "state-locks.mjs"), "utf8")}`;
const serviceBoundary = readFileSync(join(localRoot, "deploy", "service.mjs"), "utf8");
const systemdRemovalBoundary = readFileSync(join(localRoot, "deploy", "service-contracts.mjs"), "utf8");
for (const required of ["definitionPresent", "disableCode", "service_active_or_transitioning", "disable_failed", "already_absent"]) {
  if (!systemdRemovalBoundary.includes(required)) throw new Error(`systemd removal decision lost structural provider evidence: ${required}`);
}
const uninstallLaunchdBoundary = /async function uninstallLaunchd[\s\S]*?async function uninstallSystemd/.exec(serviceBoundary)?.[0] || "";
if (/not loaded|not found|does not exist|could not find|no such process/i.test(uninstallLaunchdBoundary)) {
  throw new Error("launchd definition removal regained stderr-text-based success classification");
}
const uninstallSystemdBoundary = /async function uninstallSystemd[\s\S]*?export async function stopSystemdService/.exec(serviceBoundary)?.[0] || "";
if (!serviceBoundary.includes('from "./service-contracts.mjs"')
    || /not loaded|not found|does not exist/i.test(uninstallSystemdBoundary)
    || serviceBoundary.includes("export function normalizeServiceCommandResult")) {
  throw new Error("systemd removal regained stderr-text authorization or the dead service-result adapter");
}
const systemdInactiveBoundary = /function systemdStatusIsInactive[\s\S]*?function systemdStatusRequiresRestore/.exec(serviceBoundary)?.[0] || "";
if (systemdInactiveBoundary.includes("status?.installed === false ||")) {
  throw new Error("missing systemd definition again implies inactive provider state without an activity check");
}
const logSchemaReadBoundary = /function readLogSchema[\s\S]*?function readLogTail/.exec(serviceBoundary)?.[0] || "";
for (const required of ["verifyPathIdentity: true", "rejectMultipleLinks: true"]) {
  if (!logSchemaReadBoundary.includes(required)) throw new Error(`autostart log schema lost destructive-evidence read hardening: ${required}`);
}
const stateInventoryBoundary = readFileSync(join(localRoot, "cli", "state-inventory.mjs"), "utf8");
for (const required of ['readBoundedRegularFileSync(path, MAX_STATE_BYTES, "state inventory"', "verifyPathIdentity: true", "rejectMultipleLinks: true", "inspectPathIfPresentSync", "state profile directory must be a real directory", "state profile directory contains an unexpected entry", "managed-job root must be a real directory"]) {
  if (!stateInventoryBoundary.includes(required)) throw new Error(`state inventory lost destructive-evidence read hardening: ${required}`);
}
if (stateInventoryBoundary.includes("existsSync(")) throw new Error("destructive state inventory again treats inspection failure as absence");
for (const forbidden of ["if (existsSync(statePath))", "const recoveryPending = existsSync(recoveryPath)", "if (existsSync(recoveryPath))", "if (!existsSync(file)) return;", "while (!existsSync(existing))"]) {
  if (stateBoundary.includes(forbidden)) throw new Error(`state persistence again treats inspection failure as absence: ${forbidden}`);
}
const combinedStateSource = stateBoundary + (existsSync(join(localRoot, "files", "workspace-paths.mjs")) ? readFileSync(join(localRoot, "files", "workspace-paths.mjs"), "utf8") : "");
for (const required of ['inspectPathIfPresentSync(statePath, "workspace state")', 'inspectPathIfPresentSync(recoveryPath, "state recovery marker")', 'while (!inspectPathIfPresentSync(existing, "path identity"))', 'readProcessLockSnapshot(file)']) {
  if (!combinedStateSource.includes(required)) throw new Error(`state persistence lost fail-closed presence inspection: ${required}`);
}
const packageIdentitySource = readFileSync(join(localRoot, "core", "timing.mjs"), "utf8");
for (const required of ["server-metadata.json", "package.json", "fileURLToPath", "export const packageRoot", "export const packageName", "export const packageVersion", "export const appName"]) {
  if (!packageIdentitySource.includes(required)) throw new Error(`package identity boundary lost static package metadata ownership: ${required}`);
}
if (!stateBoundary.includes('from "../core/timing.mjs"')
    || /export const (?:packageRoot|appName)/.test(stateBoundary)
    || stateBoundary.includes("fileURLToPath(import.meta.url)")) {
  throw new Error("state module regained static package identity ownership");
}
for (const name of ["automation/browser-extension-protocol.mjs", "deploy/cloudflare-cli.mjs", "transport/network-proxy.mjs", "automation/browser-commands.mjs"]) {
  const source = readFileSync(join(localRoot, name), "utf8");
  if (source.includes('from "../state/state.mjs"')) throw new Error(`${name} regained an unnecessary state dependency for static package identity`);
  if (!source.includes('from "../core/timing.mjs"')) throw new Error(`${name} lost the shared static package identity boundary`);
}
for (const name of ["cli/cli.mjs", "cli/cli-account.mjs", "cli/stdio.mjs"]) {
  const source = readFileSync(join(localRoot, name), "utf8");
  if (source.includes('readFileSync(resolve(packageRoot, "package.json")') || source.includes('new URL("../../package.json", import.meta.url)')) {
    throw new Error(`${name} regained duplicate root package identity parsing`);
  }
  if (!source.includes('from "../core/timing.mjs"')) throw new Error(`${name} lost the shared static package identity boundary`);
}
const macosTrustBrokerSource = readFileSync(join(localRoot, "state", "macos-trust-broker.mjs"), "utf8");
if (!macosTrustBrokerSource.includes('from "../core/timing.mjs"') || macosTrustBrokerSource.includes("fileURLToPath(import.meta.url)")) {
  throw new Error("macOS trust broker regained a duplicate package-root implementation");
}
const secureFileBoundary = readFileSync(join(localRoot, "core", "secure-file.mjs"), "utf8");
for (const required of ["sameFilesystemIdentity(identity, filesystemIdentity(pathIdentityInfo, label))", 'code: "MBM_IDENTITY_CHANGED"']) {
  if (!secureFileBoundary.includes(required)) throw new Error(`secure file identity comparison/retry classification regressed: ${required}`);
}
for (const required of ["export function ownerOnlyFile", "export function ensureOwnerOnlyDir", "export function chmodRegularFileIfIdentitySync", "export function retryTransientMultipleLinksSync", 'code: "MBM_MULTIPLE_HARD_LINKS"']) {
  if (!secureFileBoundary.includes(required)) throw new Error(`secure-file lost owner-only permission boundary: ${required}`);
}
for (const required of ["sameFilesystemIdentity(expectedIdentity, identity)", "setDescriptorMode(fd, mode)"]) {
  if (!secureFileBoundary.includes(required)) throw new Error(`secure-file identity-bound chmod contract regressed: ${required}`);
}
if (existsSync(join(localRoot, "state-locations.mjs"))) {
  throw new Error("unused divergent state-locations module returned; extract live state path semantics only with real importers and parity tests");
}
for (const obsolete of ["export function ownerOnlyFile", "export function ensureOwnerOnlyDir", "export function previewSecret"]) {
  if (stateBoundary.includes(obsolete)) throw new Error(`state module regained generic/dead helper: ${obsolete}`);
}
for (const name of ["jobs/runner-claim.mjs", "jobs/directory.mjs", "jobs/runner-lifecycle.mjs"]) {
  const source = readFileSync(join(localRoot, name), "utf8");
  if (source.includes('from "../state/state.mjs"')) throw new Error(`${name} regained an unnecessary state dependency`);
}

const resourceOperationsSource = readFileSync(join(localRoot, "runtime", "resource-operations.mjs"), "utf8");
for (const required of ["const lockState = loadStateFn", "await acquireLockFn(lockState", "const state = loadStateFn"]) {
  if (!resourceOperationsSource.includes(required)) throw new Error(`SSH resource registration lost lock-then-fresh-state authority: ${required}`);
}
if (!(resourceOperationsSource.indexOf("await acquireLockFn(lockState") < resourceOperationsSource.indexOf("const state = loadStateFn"))) {
  throw new Error("SSH resource registration reloads authority before acquiring the startup lock");
}
const cliSourceForStateAuthority = readFileSync(join(localRoot, "cli", "cli.mjs"), "utf8");
for (const [operation, marker] of [["start", 'state = loadState(workspace, { stateDir: args.stateDir });'], ["rotate-secrets", 'state = loadState(workspace, { stateDir: args.stateDir });']]) {
  const lockMarker = operation === "start" ? 'operation: "start"' : 'operation: "rotate-secrets"';
  const lockAt = cliSourceForStateAuthority.indexOf(lockMarker);
  const reloadAt = cliSourceForStateAuthority.indexOf(marker, lockAt);
  if (lockAt < 0 || reloadAt < 0 || reloadAt < lockAt) throw new Error(`${operation} lost post-lock state refresh`);
}
const activateCliSource = readFileSync(join(localRoot, "cli", "cli-activate.mjs"), "utf8");
for (const required of ["const lock = await acquireStartupLockWithWait", "state = loadState(workspace", "lock.release();"]) {
  if (!activateCliSource.includes(required)) throw new Error(`activation lost lock-scoped state refresh/cleanup: ${required}`);
}

const serviceDefinitionSource = readFileSync(join(localRoot, "deploy", "service-support.mjs"), "utf8");
for (const required of ["verifyPathIdentity: true", "rejectMultipleLinks: true", "unlinkRegularFileIfIdentitySync", "if (!expectedIdentity)"]) {
  if (!serviceDefinitionSource.includes(required)) throw new Error(`service-definition snapshot/removal boundary regressed: ${required}`);
}
const sshKeySource = readFileSync(join(localRoot, "state", "ssh-key.mjs"), "utf8");
for (const required of ["GENERATED_KEY_IDENTITIES", "chmodRegularFileIfIdentitySync", "installedLinkIdentity(opened.fd, source, target)", "removeGeneratedSshKeyPair", "replacement was preserved"]) {
  if (!sshKeySource.includes(required)) throw new Error(`SSH key ownership transaction boundary regressed: ${required}`);
}
const keyInspectionAt = sshKeySource.indexOf("inspectSshKeyPair(request.privateKeyPath");
const keyModeChangeAt = sshKeySource.indexOf("secureKeyModes(request.privateKeyPath");
if (keyInspectionAt < 0 || keyModeChangeAt < 0 || keyInspectionAt > keyModeChangeAt) {
  throw new Error("existing SSH key permissions are changed before key-pair validation");
}

for (const required of ["export async function installAutostartBestEffort", 'operation: "runtime-start-autostart"', "serviceLock?.release?.()", "await install("]) {
  if (!cliSourceForStateAuthority.includes(required)) throw new Error(`automatic autostart install lost machine-service serialization: ${required}`);
}

const managedJobPlanSource = readFileSync(join(localRoot, "jobs", "plan.mjs"), "utf8");
if (managedJobPlanSource.includes("Object.entries(resources).slice(0, MAX_RESOURCES)") || !managedJobPlanSource.includes("local resource registry limit exceeded")) {
  throw new Error("managed-job resource registry regained silent truncation instead of rejecting corrupt over-limit state");
}
const managedJobStorageSource = readFileSync(join(localRoot, "jobs", "directory.mjs"), "utf8");
for (const required of ["MANAGED_STATE_READ_ATTEMPTS = 4", 'error?.code === "MBM_IDENTITY_CHANGED"', 'return "identity_changed"']) {
  if (!managedJobStorageSource.includes(required)) throw new Error(`managed-job state bounded identity retry regressed: ${required}`);
}

const mutationCoordinatorSource = readFileSync(join(localRoot, "core", "filesystem-identity.mjs"), "utf8");
for (const required of ["this.queues = new Map()", "fileMutationPathKey", "const reservations = keys.map", "await Promise.all(reservations.map", "return await callback()"]){
  if (!mutationCoordinatorSource.includes(required)) throw new Error(`file mutation coordinator lost reservation or settlement boundary: ${required}`);
}
const reservationAt = mutationCoordinatorSource.indexOf("this.queues.set(key, tail)");
const mutationWaitAt = mutationCoordinatorSource.indexOf("await Promise.all(reservations.map");
if (reservationAt < 0 || mutationWaitAt < 0 || reservationAt > mutationWaitAt) {
  throw new Error("file mutation coordinator waits before registering every requested path");
}
if (mutationCoordinatorSource.includes("Promise.race") || mutationCoordinatorSource.includes('addEventListener("abort"')) {
  throw new Error("file mutation coordinator can release a path before an in-flight mutation callback settles");
}
const browserBridgeSource = readFileSync(join(localRoot, "automation", "browser-bridge.mjs"), "utf8");
for (const required of ["verifyBrokerServerProof(this.runtimeToken", "const authenticated = true", "proxy.authenticated", "refusing a second broker owner"]) {
  if (!browserBridgeSource.includes(required)) throw new Error(`browser broker lost authenticated-peer split-brain protection: ${required}`);
}
const brokerProofCheck = browserBridgeSource.indexOf("verifyBrokerServerProof(this.runtimeToken");
const brokerSocketOpen = browserBridgeSource.indexOf("new WebSocket(url, [protocol]");
if (brokerProofCheck < 0 || brokerSocketOpen < 0 || brokerProofCheck > brokerSocketOpen) {
  throw new Error("runtime broker exposes its WebSocket proof before authenticating the candidate loopback owner");
}
const authenticatedPeerAt = browserBridgeSource.indexOf("if (proxy.authenticated)");
const portExhaustionAt = browserBridgeSource.indexOf("if (offset === MAX_PORT_ATTEMPTS - 1)");
if (authenticatedPeerAt < 0 || portExhaustionAt < 0 || authenticatedPeerAt > portExhaustionAt) {
  throw new Error("browser broker can skip past an authenticated-but-unready peer and create a second owner");
}
for (const removed of ["pairing.migrationPending", "previous browser broker occupies the migrated pairing port"]) {
  if (browserBridgeSource.includes(removed)) throw new Error(`retired browser pairing migration surface returned: ${removed}`);
}
const browserBrokerAuthSource = readFileSync(join(localRoot, "automation", "browser-broker.mjs"), "utf8");
for (const required of ["createMonotonicDeadline", "createBrokerInitProof", "machine-bridge-browser-${role}-init-v2", "pending.delete(key)", "machine-bridge-browser-${role}-${direction}-v2", "BROKER_AUTH_REQUEST_HEADER"]) {
  if (!browserBrokerAuthSource.includes(required)) throw new Error(`browser broker authentication boundary regressed: ${required}`);
}
const brokerInitProofIndex = browserBrokerAuthSource.indexOf("createBrokerInitProof(token, role, clientChallenge)");
const brokerPendingIndex = browserBrokerAuthSource.indexOf("pending.set(clientChallenge");
if (brokerInitProofIndex < 0 || brokerPendingIndex < 0 || brokerInitProofIndex > brokerPendingIndex) {
  throw new Error("browser broker allocates normal auth pending state before proving client credential possession");
}
for (const required of ["pending.get(clientChallenge)", "serverNonce: existing.serverNonce", "pending.delete(parsed.clientChallenge)"]) {
  if (!browserBrokerAuthSource.includes(required)) throw new Error(`browser broker normal-auth replay lost client-challenge idempotence: ${required}`);
}
const browserPairingLaunchSource = readFileSync(join(localRoot, "automation", "browser-pairing.mjs"), "utf8");
for (const required of ["createBrowserPairingGrant(extensionToken, targetPort)", 'server.listen(0, "127.0.0.1")', 'host.toLowerCase() !== `127.0.0.1:${listenerPort}`', "response.end(html, () => close())", "setTimeout(close, ttl)", "broker_port"]) {
  if (!browserPairingLaunchSource.includes(required)) throw new Error(`browser ephemeral pairing launch lost bounded one-shot listener behavior: ${required}`);
}
const pairingListenIndex = browserPairingLaunchSource.indexOf('server.listen(0, "127.0.0.1")');
const pairingUrlIndex = browserPairingLaunchSource.indexOf('return { url:');
if (pairingListenIndex < 0 || pairingUrlIndex < 0 || pairingListenIndex > pairingUrlIndex) throw new Error("browser ephemeral pairing launch lost bind-before-open ordering");
const browserPairingGrantSource = readFileSync(join(localRoot, "automation", "browser-broker.mjs"), "utf8");
for (const required of ["createBrowserPairingGrant", "createPairingBootstrapRegistry", "machine-bridge-browser-pair-v2", "machine-bridge-browser-pair-init-v2", "machine-bridge-browser-pair-${direction}-v2", "pending.get(grant.id)", "serverNonce: existing.serverNonce", "used.set(grant.id", "pending.delete(grant.id)"]) {
  if (!browserPairingGrantSource.includes(required)) throw new Error(`browser pairing bootstrap boundary regressed: ${required}`);
}
const initProofIndex = browserPairingGrantSource.indexOf("bootstrapInitProof(grant.secret");
const pairingPendingIndex = browserPairingGrantSource.indexOf("pending.set(grant.id");
if (initProofIndex < 0 || pairingPendingIndex < 0 || initProofIndex > pairingPendingIndex) {
  throw new Error("browser pairing bootstrap allocates pending state before proving fragment-secret possession");
}
const finalProofIndex = browserPairingGrantSource.indexOf('safeEqual(expected, clientProof)');
const pairingConsumeIndex = browserPairingGrantSource.indexOf("pending.delete(grant.id)");
if (finalProofIndex < 0 || pairingConsumeIndex < 0 || finalProofIndex > pairingConsumeIndex) {
  throw new Error("browser pairing bootstrap consumes pending state before validating the final client proof");
}
const browserBrokerAuthHttpSource = readFileSync(join(localRoot, "automation", "browser-broker.mjs"), "utf8");
for (const required of ["createPairingBootstrapRegistry", "x-machine-bridge-extension-token", "hasAuthMarker(request)", 'auth.issue(url.searchParams.get("challenge"), url.searchParams.get("init"))', "pairingAuth.consume("]) {
  if (!browserBrokerAuthHttpSource.includes(required)) throw new Error(`browser broker HTTP authentication boundary regressed: ${required}`);
}
const browserBrokerServerSource = readFileSync(join(localRoot, "automation", "browser-broker.mjs"), "utf8");
for (const required of ["createBrowserBrokerAuthHttpHandler", "extensionAuth.consume(protocol)", "runtimeAuth.consume(protocol)"]) {
  if (!browserBrokerServerSource.includes(required)) throw new Error(`browser broker server authentication boundary regressed: ${required}`);
}
for (const legacy of ['`mbm.${extensionToken}`', '`mbm-runtime.${runtimeToken}`']) {
  if (browserBrokerServerSource.includes(legacy)) throw new Error(`browser broker regained a long-lived WebSocket bearer protocol: ${legacy}`);
}
const extensionBrokerAuthSource = readFileSync(join(root, "browser-extension", "broker-auth.js"), "utf8");
for (const required of ["BROKER_AUTH_REQUEST_HEADER", "BROKER_AUTH_REQUEST_VALUE", "machine-bridge-browser-extension-init-v2", "machine-bridge-browser-extension-server-v2", "machine-bridge-browser-extension-client-v2"]) {
  if (!extensionBrokerAuthSource.includes(required)) throw new Error(`browser extension authentication helper regressed: ${required}`);
}
const extensionPairingBootstrapSource = readFileSync(join(root, "browser-extension", "pairing-bootstrap.js"), "utf8");
for (const required of ["machine-bridge-browser-pair-init-v2", "machine-bridge-browser-pair-server-v2", "machine-bridge-browser-pair-client-v2", "x-machine-bridge-extension-token", "bootstrapPairing"]) {
  if (!extensionPairingBootstrapSource.includes(required)) throw new Error(`browser extension pairing bootstrap regressed: ${required}`);
}
const extensionServiceWorkerSource = readFileSync(join(root, "browser-extension", "service-worker.js"), "utf8");
for (const required of ["pairFromBootstrap", "browserPairingBootstrap", "machine_bridge_pairing_material"]) {
  if (!extensionServiceWorkerSource.includes(required)) throw new Error(`browser extension pairing authorization regressed: ${required}`);
}

const workspaceFileSource = readFileSync(join(localRoot, "files", "workspace-file-service.mjs"), "utf8");
const directoryMetadataSource = readFileSync(join(localRoot, "core", "filesystem-identity.mjs"), "utf8");
const workspaceSearchSource = readFileSync(join(localRoot, "files", "workspace-search.mjs"), "utf8");
const workspaceSearchServiceSource = readFileSync(join(localRoot, "files", "workspace-search.mjs"), "utf8");
const workspaceTransactionSource = readFileSync(join(localRoot, "files", "workspace-transaction.mjs"), "utf8");
const workspaceTransactionHelpersSource = readFileSync(join(localRoot, "files", "workspace-transaction.mjs"), "utf8");
if (!workspaceFileSource.includes("directoryEntriesWithMetadata(full")
    || workspaceFileSource.includes("await pathEntryIfExists(entryPath)")) {
  throw new Error("workspace list_dir lost bounded metadata fan-out or regained serial per-entry metadata reads");
}
for (const required of ["DIRECTORY_METADATA_BATCH_SIZE = 16", "Promise.allSettled", "throwIfCancelled(context)", "if (result.status === \"rejected\") throw result.reason"]) {
  if (!directoryMetadataSource.includes(required)) throw new Error(`directory metadata fan-out lost bounded ordering/error semantics: ${required}`);
}
for (const required of ["SEARCH_FILE_BATCH_SIZE = 16", "Promise.allSettled", "scheduledFiles >= maximumFiles", "matches.length >= maximumMatches", "if (result.status === \"rejected\") throw result.reason"]) {
  if (!workspaceSearchSource.includes(required)) throw new Error(`workspace search fan-out lost bounded ordering/error semantics: ${required}`);
}
if (!workspaceFileSource.includes("searchWorkspaceText({") || workspaceFileSource.includes("visitedFiles += 1")) {
  throw new Error("workspace search lost bounded file fan-out or regained serial visited-file orchestration");
}
for (const reason of ["read_limit", "unsupported_path_type", "multiple_hard_links"]) {
  if (!workspaceSearchServiceSource.includes(`reason === "${reason}"`)) throw new Error(`search_text lost typed skippable-file classification: ${reason}`);
}
const searchSkipBoundary = /function isSkippableSearchFileError[\s\S]*?\n}/.exec(workspaceSearchServiceSource)?.[0] || "";
for (const obsolete of ["search file exceeds maximum size", "search file is not a regular file", "refusing to read search file with multiple hard links"]) {
  if (searchSkipBoundary.includes(obsolete)) throw new Error(`search_text regained message-coupled skip classification: ${obsolete}`);
}
if (!workspaceTransactionHelpersSource.includes("async function writeFlushedText")
    || !workspaceTransactionHelpersSource.includes("await handle.sync()")
    || !workspaceTransactionHelpersSource.includes("staged file write failed and cleanup was incomplete")
    || (workspaceTransactionSource.match(/await writeFlushedText\(/g) || []).length !== 2) {
  throw new Error("workspace transaction boundary no longer flushes whole-file and patch staging files before commit");
}
if (!workspaceTransactionHelpersSource.includes("patch transaction may have partially modified files because recovery was incomplete; inspect affected paths before retrying")
    || !workspaceTransactionSource.includes("patch transaction failed and staging cleanup was incomplete")
    || !workspaceTransactionHelpersSource.includes('details: { reason: "patch_recovery_incomplete" }')
    || !workspaceTransactionSource.includes("Patch committed, but ${cleanupFailures.length} internal transaction artifact(s) could not be removed")
    || !workspaceTransactionSource.includes("file mutation failed and staging cleanup was incomplete")
    || !workspaceTransactionHelpersSource.includes("new AggregateError([primary, ...recoveryFailures]")
    || !workspaceTransactionHelpersSource.includes("new AggregateError([primary, ...cleanupFailures]")
    || !workspaceTransactionSource.includes("publishFileLinkWithIdentity(stage.temp, operation.target, createTarget, record)")
    || !workspaceTransactionSource.includes("reason: \"target_appeared\"")
    || !workspaceTransactionSource.includes("fileMutationPathKey(full, platform)")) {
  throw new Error("workspace transaction lost no-overwrite targets, shared path identity, or causal cleanup reporting");
}
for (const forbidden of ["writeFlushedText", ".mbm-backup-", "createTarget(stage.temp"]) {
  if (workspaceFileSource.includes(forbidden)) throw new Error(`workspace file service regained transaction mechanics: ${forbidden}`);
}
const patchUpdateCalls = findSemanticCalls(workspaceFileSource, { callee: "applyUpdateHunks" });
if (patchUpdateCalls.length !== 1 || patchUpdateCalls[0].argumentNames.join(",") !== "original,operation.hunks,MAX_WRITE_BYTES,budget"
    || findSemanticCalls(workspaceFileSource, { callee: "patchWorkBudget" }).length !== 1) {
  throw new Error("patch updates must share the envelope budget and the workspace write limit");
}
const projectOverviewProjectionSource = readFileSync(join(root, "src", "shared", "project-overview-projection.mjs"), "utf8");
for (const required of ["projectOverviewDetail", "detail !== \"summary\"", "effectiveToolCount", "daemonToolCount", "compactCapabilityRouting", "compactTopLevel", "compactAuthorization"]) {
  if (!projectOverviewProjectionSource.includes(required)) throw new Error(`project overview compact projection lost its post-authority output boundary: ${required}`);
}
for (const forbidden of ["account_id:", "task_fingerprint:", "refresh_fingerprint:"]) {
  if (projectOverviewProjectionSource.includes(forbidden)) throw new Error(`project overview compact projection regained private cold-path field: ${forbidden}`);
}
const executionRoutingSource = readFileSync(join(localRoot, "runtime", "call-registry.mjs"), "utf8");
if (executionRoutingSource.includes("toolsForPolicy")) {
  throw new Error("execution routing deep-copies the complete tool schema catalog instead of reading bounded metadata");
}
for (const required of ["toolNamesForPolicy", "toolDefinition", "advisory_only", "general_escape_hatch_available", "schema_version: 1"]) {
  if (!executionRoutingSource.includes(required)) throw new Error(`execution routing lost a policy or contract boundary: ${required}`);
}
const runtimeBoundarySource = readFileSync(join(localRoot, "runtime", "runtime.mjs"), "utf8");
if (runtimeBoundarySource.includes("mutationQueue") || runtimeBoundarySource.includes("withMutationLock")) throw new Error("LocalRuntime regained global file-mutation serialization");
for (const forbidden of [
  "spawn(", "parsePatchEnvelope", "applyUpdateHunks", "workspaceShellCommand(",
  "function applicationMatchScore", "request_reached_local_runtime", "policy_contract:",
  'from "../automation/app-automation.mjs"', 'from "../automation/app-macos-jxa.mjs"', 'from "../automation/macos-background-input.mjs"',
]) {
  if (runtimeBoundarySource.includes(forbidden)) throw new Error(`LocalRuntime regained low-level responsibility: ${forbidden}`);
}
const runtimeApplicationAutomationBoundary = readFileSync(join(localRoot, "runtime", "runtime-diagnostics.mjs"), "utf8");
for (const required of ["AppAutomationManager", "applicationBackgroundInputConfiguration", "projectApplicationCapabilities", "createRuntimeAppAutomationManager"]) {
  if (!runtimeApplicationAutomationBoundary.includes(required)) throw new Error(`runtime application-automation composition lost its dedicated boundary: ${required}`);
}
if (!runtimeBoundarySource.includes("createRuntimeAppAutomationManager")) {
  throw new Error("LocalRuntime stopped delegating application-automation composition to its dedicated boundary");
}
const relayRecoveryAdmissionBoundary = (existsSync(join(localRoot, "transport", "relay-recovery.mjs"))
  ? readFileSync(join(localRoot, "transport", "relay-recovery.mjs"), "utf8") + "\n"
  : "") + (existsSync(join(localRoot, "relay-recovery-admission.mjs")) ? readFileSync(join(localRoot, "relay-recovery-admission.mjs"), "utf8") : "");
for (const required of [
  "toolCallAdmission", "RELAY_RECOVERY_CAPACITY", "relayRecoveryCapacityInput",
  "side_effects_started: false", 'capacity_scope: "relay_result_recovery"',
]) {
  if (!relayRecoveryAdmissionBoundary.includes(required)) throw new Error(`relay result-recovery admission lost shared bounded-capacity semantics: ${required}`);
}
const relayRecoveryCapacityBoundary = existsSync(join(localRoot, "relay-recovery-capacity.mjs"))
  ? readFileSync(join(localRoot, "relay-recovery-capacity.mjs"), "utf8")
  : "";
const relayRecoveryDomainBoundary = existsSync(join(localRoot, "transport", "relay-recovery.mjs"))
  ? readFileSync(join(localRoot, "transport", "relay-recovery.mjs"), "utf8")
  : "";
const relayCapacityCombined = relayRecoveryCapacityBoundary + "\n" + relayRecoveryDomainBoundary;
for (const required of [
  "toolCallCapacityConfig", "MAX_CONCURRENT_TOOL_CALLS", "RESERVED_CONTROL_TOOL_CALLS", "CONTROL_PLANE_TOOL_NAMES",
  "RETAINED_RESULT_TOOL", "relayRecoveryCapacityInput",
]) {
  if (!relayCapacityCombined.includes(required)) throw new Error(`relay result-recovery capacity policy lost shared bounded-capacity semantics: ${required}`);
}
const relayRecoveryDiagnosticsBoundary = existsSync(join(localRoot, "relay-recovery-diagnostics.mjs"))
  ? readFileSync(join(localRoot, "relay-recovery-diagnostics.mjs"), "utf8")
  : "";
const relayDiagnosticsCombined = relayRecoveryDiagnosticsBoundary + "\n" + relayRecoveryDomainBoundary;
for (const required of [
  "relayRecoveryCapacitySnapshot", "relayRecoveryRuntimeSnapshot", "unsafe_call_tombstones", "global_redelivery_disabled",
  "retained_results", "active_ownership", "redeliverySafetySnapshot()",
]) {
  if (!relayDiagnosticsCombined.includes(required)) throw new Error(`relay result-recovery diagnostics lost bounded aggregate projection: ${required}`);
}
const relayCallRecoveryBoundary = readFileSync(join(localRoot, "transport", "relay-recovery.mjs"), "utf8");
if (relayCallRecoveryBoundary.includes("this.pendingResults")) {
  throw new Error("relay result-recovery orchestration re-exposed mutable retained-result storage");
}
for (const required of [
  "RelayResultRetention", "this.resultRetention.pruneExpired()", "retainForDelivery(callId, response)", "retainedResultCount()",
]) {
  if (!relayCallRecoveryBoundary.includes(required)) throw new Error(`relay result-recovery orchestration lost bounded result-retention ownership: ${required}`);
}
const relayResultRetentionBoundary = readFileSync(join(localRoot, "transport", "relay-diagnostics.mjs"), "utf8");
for (const required of [
  "MAX_CONCURRENT_TOOL_CALLS", "relayContract.maximumRelayToolTimeoutMs", "performance.now()",
  "MAX_RETAINED_RESULTS_WITH_EMERGENCY_SLOT", "#entries.size >= maximum", "retainForDelivery(callId, response)",
  "relay.tool_result.retention_capacity", "emergency_slot_used: true", "relay.tool_results.ack_expired", "acknowledgement_retention_ms",
  "onOwnershipLost", "discardAll()",
]) {
  if (!relayResultRetentionBoundary.includes(required)) throw new Error(`relay completed-result retention lost bounded acknowledgement lifetime/capacity: ${required}`);
}
const relayRedeliverySafetyBoundary = existsSync(join(localRoot, "relay-redelivery-safety.mjs"))
  ? readFileSync(join(localRoot, "relay-redelivery-safety.mjs"), "utf8")
  : "";
const relayRedeliveryCombined = relayRedeliverySafetyBoundary + "\n" + relayRecoveryDomainBoundary;
for (const required of [
  "MAX_UNSAFE_CALL_TOMBSTONES", "#unsafeCallIds", "#globalRedeliveryDisabled", "canProveMissing(callId)",
  "observeResumedCallIds(callIds)", "markUnsafe(callId)", "relay.tool_result.unsafe_tombstone_capacity",
]) {
  if (!relayRedeliveryCombined.includes(required)) throw new Error(`relay redelivery safety lost bounded per-call non-delivery proof: ${required}`);
}
for (const required of [
  "this.activeRelayCalls = new Map()", "activeCallIds: () => this.activeRelayCalls.keys()",
  "relayRecoveryCapacityRejection", "this.relayCallRecovery.retainedResultCount()",
  "this.activeRelayCalls.set(envelope.id, envelope.tool)", "sendForSession?.(recoveryRejection",
  "runtimeControlPlaneSnapshot(this)",
]) {
  if (!runtimeBoundarySource.includes(required)) throw new Error(`LocalRuntime lost bounded relay result-recovery ownership admission: ${required}`);
}
const runtimeDiagnosticStateBoundary = readFileSync(join(localRoot, "runtime", "runtime-diagnostics.mjs"), "utf8");
if (!runtimeDiagnosticStateBoundary.includes("relayRecoveryRuntimeSnapshot(runtime.activeRelayCalls.values(), runtime.relayCallRecovery)")
    || !runtimeDiagnosticStateBoundary.includes("relay_result_recovery: state.relayResultRecovery ?? null")) {
  throw new Error("runtime diagnostics lost aggregate relay result-recovery ownership projection");
}
const authorityRevocationBoundary = /async applyAuthorityRevocation\(revocation\)[\s\S]*?\n  runProcess\(/.exec(runtimeBoundarySource)?.[0] || "";
for (const required of ["async applyAuthorityRevocation", "try { calls =", "sessionRevocation = Promise.resolve(this.processSessionManager.revokeAuthority", "try { jobs =", "sessions = await sessionRevocation", "failures.length", "retained revocation must be retried"]) {
  if (!authorityRevocationBoundary.includes(required)) throw new Error(`authority revocation lost all-category fail-closed application: ${required}`);
}
const processTrackerBoundary = readFileSync(join(localRoot, "process", "tracker.mjs"), "utf8");
for (const required of ["async drain(", "this.drainSignal = signal", "this.active.size || this.terminationTimers.size", 'this.drainSignal === "SIGKILL"', "graceMs: 0", "if (this.drainSignal) this.requestDrainTermination(child)", "process shutdown did not settle before the runtime teardown deadline"]) {
  if (!processTrackerBoundary.includes(required)) throw new Error(`process tracker lost runtime drain ownership semantics: ${required}`);
}
const toolExecutorBoundary = readFileSync(join(localRoot, "runtime", "tool-executor.mjs"), "utf8");
if ((toolExecutorBoundary.match(/callRegistry\.throwIfCancelled/g) || []).length !== 1) {
  throw new Error("tool executor must check cancellation before handler execution without retroactively vetoing a settled handler result");
}
if (!toolExecutorBoundary.includes("Handler return is the local settlement point")) {
  throw new Error("tool executor lost the explicit late-cancellation settlement contract");
}
const managedJobStorageBoundary = readFileSync(join(localRoot, "jobs", "directory.mjs"), "utf8");
const managedJobActivityBoundary = readFileSync(join(localRoot, "jobs", "listing.mjs"), "utf8");
if (!hasSemanticImport(managedJobActivityBoundary, "./terminal-base.mjs", { requiredSymbols: ["isTerminalManagedJobStatus"] })) {
  throw new Error("managed-job recent activity regained a duplicate terminal-state classifier");
}
const managedJobJsonReadBoundary = /export function readJson[\s\S]*?export function readRequiredJson/.exec(managedJobStorageBoundary)?.[0] || "";
for (const required of ["managed job state", "verifyPathIdentity: true", "rejectMultipleLinks: true"]) {
  if (!managedJobJsonReadBoundary.includes(required)) throw new Error(`managed-job state read lost secure identity/hard-link boundary: ${required}`);
}
const managedJobGenericReadBoundary = moduleFunctions(managedJobStorageBoundary, "directory.mjs")("readBoundedFile");
if (managedJobGenericReadBoundary.includes("rejectMultipleLinks") || managedJobGenericReadBoundary.includes("verifyPathIdentity")) {
  throw new Error("generic managed-job external-file read inherited internal ownership-state restrictions");
}
const runtimeResourceBoundary = readFileSync(join(localRoot, "runtime", "runtime-services.mjs"), "utf8");
for (const required of ["includeContent: true", "buffer: inspected.content", "path: inspected.path"]) {
  if (!runtimeResourceBoundary.includes(required)) throw new Error(`runtime resource injection lost check/use single-snapshot behavior: ${required}`);
}
if (runtimeResourceBoundary.includes("readBoundedRegularFileSync")) throw new Error("runtime resource injection regained a second post-inspection file read");
const managedJobPlanBoundary = readFileSync(join(localRoot, "jobs", "plan.mjs"), "utf8");
for (const required of ["includeContent = false", '"resource file", { verifyPathIdentity: true }']) {
  if (!managedJobPlanBoundary.includes(required)) throw new Error(`resource inspection lost validated-byte snapshot behavior: ${required}`);
}
const managedJobsBoundary = readFileSync(join(localRoot, "jobs", "manager.mjs"), "utf8");
const runtimeToolHandlersBoundary = readFileSync(join(localRoot, "runtime", "runtime-services.mjs"), "utf8");
const managedJobReadWaitBoundary = readFileSync(join(localRoot, "jobs", "projection.mjs"), "utf8");
const managedJobReadPolicyBoundary = readFileSync(join(localRoot, "jobs", "projection.mjs"), "utf8");
if (managedJobsBoundary.includes("managed-job-read-wait") || !runtimeToolHandlersBoundary.includes("waitForManagedJobRead")
    || !runtimeToolHandlersBoundary.includes("managedJobManager.readProgress")) {
  throw new Error("hosted managed-job pacing leaked into the synchronous persistence manager or disappeared from the MCP handler boundary");
}
if (!managedJobsBoundary.includes("readProgress(args = {}, context = {})") || !managedJobsBoundary.includes("return publicStatus(status)")) {
  throw new Error("managed-job long-poll lost its lightweight status-only progress probe");
}
for (const required of ["managedJobReadPollIntervalMs", "managedJobReadReconcileIntervalMs", "readProgress", "createMonotonicDeadline", "throwIfCancelled"]) {
  if (!managedJobReadWaitBoundary.includes(required)) throw new Error(`managed-job read wait lost bounded server-side long-poll behavior: ${required}`);
}
for (const required of ["defaultManagedJobReadWaitMs", "maximumManagedJobReadWaitMs", "managedJobReadNonterminalProgressMinimumMs", "managed_job_read_wait_timed_out", "managed_job_read_nonterminal_progress_minimum_ms", 'origin === "relay" ? null : value?.current_step']) {
  if (!managedJobReadPolicyBoundary.includes(required)) throw new Error(`managed-job read policy lost hosted pacing semantics: ${required}`);
}
const readDeadlineIndex = managedJobReadWaitBoundary.indexOf("const deadline = createMonotonicDeadline(waitMs, now)");
const initialReadIndex = managedJobReadWaitBoundary.indexOf("let current = await readCurrent()", readDeadlineIndex);
if (readDeadlineIndex < 0 || initialReadIndex <= readDeadlineIndex
    || managedJobReadWaitBoundary.includes("const finalElapsedMs")
    || managedJobReadWaitBoundary.includes("lastReconcileElapsedMs < finalElapsedMs")) {
  throw new Error("managed-job hosted wait no longer bounds initial reconciliation or regained a heavy post-deadline reconcile");
}
const managedJobRetentionBoundary = readFileSync(join(localRoot, "jobs", "retention.mjs"), "utf8");
const managedJobTerminalMaintenanceBoundary = readFileSync(join(localRoot, "jobs", "capacity.mjs"), "utf8");
const managerFunction = moduleFunctions(managedJobsBoundary, "manager.mjs");
const retentionFunction = moduleFunctions(managedJobRetentionBoundary, "retention.mjs");
const terminalFunction = moduleFunctions(readLocalModule("jobs/terminal-base.mjs"), "terminal-base.mjs");
const externalPlanBoundary = managerFunction("loadManagedJobPlan", "readBoundedFile");
if (externalPlanBoundary.includes("lstatSync(")) throw new Error("external job-plan load regained a redundant pre-open path stat");
for (const section of [
  managerFunction("ManagedJobManager.cancel", "cancelManagedJob"),
  managerFunction("cancelManagedJob", "recordManagerTerminal"),
  managerFunction("startManagerRunner", "recordManagerTerminal"),
  managerFunction("markRecoveryExhausted", "recordManagerTerminal"),
  moduleFunctions(managedJobTerminalMaintenanceBoundary, "capacity.mjs")("scrubTerminalJobArtifacts", "assertTerminalJobEvidence"),
  retentionFunction("expireIfCurrent", "recordManagerTerminal"),
  retentionFunction("recordManagerTerminal", "commitManagedJobResult"),
  terminalFunction("commitManagedJobResult", "persistManagedJobTerminal"),
  terminalFunction("persistManagedJobTerminal", "scrubManagedJobArtifacts"),
  terminalFunction("scrubManagedJobArtifacts", "removeFile"),
]) {
  if (section.includes("recovery.lock") || section.includes("transition.lock")) {
    throw new Error("managed-job terminal artifact cleanup regained bare deletion authority over an active/reclaimable job lock");
  }
}
const jobRunnerBoundary = readFileSync(join(localRoot, "jobs", "runner.mjs"), "utf8");
const runnerJsonBoundary = moduleFunctions(jobRunnerBoundary, "runner.mjs")("readJson", "readBoundedRegularFileSync");
for (const required of ["managed job runner state", "verifyPathIdentity: true", "rejectMultipleLinks: true"]) {
  if (!runnerJsonBoundary.includes(required)) throw new Error(`managed-job runner JSON read lost secure state-file boundary: ${required}`);
}
if (runnerJsonBoundary.includes('readBoundedFile(file, maxBytes)')) throw new Error("managed-job runner JSON state fell back to the generic resource-read path");
const managedJobDirectoryBoundary = readFileSync(join(localRoot, "jobs", "directory.mjs"), "utf8");
for (const required of ["openSync", "fstatSync", "O_NOFOLLOW", "O_DIRECTORY", "a.dev === b.dev && a.ino === b.ino"]) {
  if (!managedJobDirectoryBoundary.includes(required)) throw new Error(`managed-job directory lost descriptor-pinned object identity: ${required}`);
}
const pinnedDirectorySlice = /export function withPinnedManagedJobDirectory[\s\S]*?(?=\nexport )/.exec(managedJobDirectoryBoundary)?.[0] || "";
if (pinnedDirectorySlice.includes("sameFilesystemIdentity")) {
  throw new Error("managed-job directory regained change-time comparison even though child mutations legitimately change directory ctime");
}
const managedJobLockSnapshotBoundary = readFileSync(join(localRoot, "jobs", "directory.mjs"), "utf8");
for (const required of ["readBoundedRegularFileWithInfoSync", "verifyPathIdentity: true", "rejectMultipleLinks: true", "opened.identityInfo", "managed-job lock link count"]) {
  if (!managedJobLockSnapshotBoundary.includes(required)) throw new Error(`managed-job lock lost descriptor-coherent snapshot identity: ${required}`);
}
const serviceOwnerBoundary = readFileSync(join(localRoot, "deploy", "service-owner.mjs"), "utf8");
for (const required of ["removeOwnedJsonFileSync(file, { transactionId, status: \"pending\" }", "readBoundedRegularFileWithInfoSync", "rejectMultipleLinks: true", "unlinkRegularFileIfIdentitySync"]) {
  const normalized = required.replace(/\\"/g, '"');
  if (!serviceOwnerBoundary.includes(normalized)) throw new Error(`service-owner cleanup lost identity/token checked removal: ${normalized}`);
}
const secureRemovalBoundary = readFileSync(join(localRoot, "core", "secure-file.mjs"), "utf8");
for (const required of ["export function unlinkRegularFileIfIdentitySync", 'lstatSync(file, { bigint: true })', "current.nlink !== 1n", "sameFilesystemIdentity(expectedIdentity", "unlinkSync(file)"]) {
  if (!secureRemovalBoundary.includes(required)) throw new Error(`secure-file identity-checked unlink boundary regressed: ${required}`);
}
const ownerStateLockBoundary = readFileSync(join(localRoot, "state", "state-locks.mjs"), "utf8");
for (const required of ["createMonotonicDeadline", "inspectProcessInstance", "removeOwnedJsonFileSync", "new AggregateError([callbackError, releaseError]", "verifyPathIdentity: true", "rejectMultipleLinks: true", "retryTransientMultipleLinksSync"]) {
  if (!ownerStateLockBoundary.includes(required)) throw new Error(`owner-state lock lost bounded ownership or causal cleanup semantics: ${required}`);
}
for (const [name, markers] of [
  ["state/state-locks.mjs", ["retryTransientMultipleLinksSync((residueIdentity) => readBoundedRegularFileWithInfoSync(lockPath", "allowedMultipleLinkIdentity: residueIdentity"]],
  ["jobs/directory.mjs", ["retryTransientMultipleLinksSync((residueIdentity) => readBoundedRegularFileWithInfoSync(file", "allowedMultipleLinkIdentity: residueIdentity"]],
  ["automation/browser-pairing.mjs", ["readExclusivePublicationFileSync", "ownerPrivate: true"]],
  ["jobs/runner-claim.mjs", ["verifyPathIdentity: true", "rejectMultipleLinks: true", "retryTransientMultipleLinksSync"]],
]) {
  const source = readFileSync(join(localRoot, name), "utf8");
  for (const marker of markers) if (!source.includes(marker)) throw new Error(`${name} lost bounded exclusive-publication contention handling: ${marker}`);
}
const exclusivePublicationRecoveryBoundary = readFileSync(join(localRoot, "core", "exclusive-file.mjs"), "utf8");
for (const required of ["verifyExclusiveFilePublicationResidueSync", "openRegularFileSync(target", "stagingPattern", "matchingAliases !== 1", "openedAlias.info.nlink", "settled.nlink !== 2n", "sameFilesystemIdentity(openedTarget.identity, settledIdentity)"]) {
  if (!exclusivePublicationRecoveryBoundary.includes(required)) throw new Error(`exclusive publication residue verification lost exact internal-alias/descriptor proof: ${required}`);
}
const residueVerifierSlice = /export function verifyExclusiveFilePublicationResidueSync[\s\S]*?\n\}/.exec(exclusivePublicationRecoveryBoundary)?.[0] || "";
if (residueVerifierSlice.includes("unlinkSync") || residueVerifierSlice.includes("rmSync")) {
  throw new Error("exclusive publication residue verifier regained destructive pathname cleanup");
}

const fileSnapshotPreservationBoundary = readFileSync(join(localRoot, "core", "exclusive-file.mjs"), "utf8");
for (const required of ["options.create || createExclusiveFileSync", "options.unlinkSource || unlinkRegularFileIfIdentitySync", "options.unlinkBackup || unlinkSync", "new AggregateError([primaryError, cleanupError]"]) {
  if (!fileSnapshotPreservationBoundary.includes(required)) throw new Error(`file snapshot preservation lost commit/identity/cleanup causality: ${required}`);
}
const exclusiveFileBoundary = readFileSync(join(localRoot, "core", "exclusive-file.mjs"), "utf8");
for (const required of ["new AggregateError([primaryError, ...cleanupErrors]", "Object.defineProperties(result", "cleanupArtifact", "ownsTemporary", "readBoundedRegularFileWithInfoSync", "opened.identityInfo", "rejectMultipleLinks: true", "allowedMultipleLinkIdentity", "current.nlink === 2n", "sameFilesystemIdentity(allowedMultipleLinkIdentity, currentIdentity)", "ownedJsonSnapshot(target, maxBytes, allowedMultipleLinkIdentity)"]) {
  if (!exclusiveFileBoundary.includes(required)) throw new Error(`exclusive-file boundary lost atomic cleanup causality or verified-residue canonical removal: ${required}`);
}
if (exclusiveFileBoundary.includes("cleanupTargetOnFailure")) {
  throw new Error("exclusive-file boundary regained unsafe deletion of an unowned target after failed exclusive link");
}
const workerSecretBoundary = readFileSync(join(localRoot, "state", "worker-secret-file.mjs"), "utf8");
for (const required of ["creation.cleanupArtifact", "retryExclusiveStagingCleanup", "temporary Worker secrets staging cleanup failed"]) {
  if (!workerSecretBoundary.includes(required)) throw new Error(`Worker secret lifecycle stopped consuming exclusive-file cleanup evidence: ${required}`);
}
if (workerSecretBoundary.includes("options.lstatSync || lstatSync") || (workerSecretBoundary.match(/losslessLstat\(/g) || []).length < 3) {
  throw new Error("Worker secret lifecycle regained Number-backed cleanup identity observations");
}
const localPolicySource = readFileSync(join(localRoot, "core", "policy.mjs"), "utf8");
const workerPolicySource = readFileSync(join(root, "src", "worker", "core", "policy.ts"), "utf8");
if (!localPolicySource.includes('policy-contract.json') || !workerPolicySource.includes('policy-contract.json')) {
  throw new Error("local and Worker policy enforcement do not share the generated policy contract");
}
const workerIndexBoundary = readFileSync(join(root, "src", "worker", "index.ts"), "utf8");
const daemonWebSocketControllerBoundary = readFileSync(join(root, "src", "worker", "daemon", "websocket-controller.ts"), "utf8");
const workerEntryBoundary = readFileSync(join(root, "src", "worker", "room", "entry.ts"), "utf8");
const workerHttpBoundary = readFileSync(join(root, "src", "worker", "core", "http.ts"), "utf8");
for (const removedHeader of ["mcp-session-id", "last-event-id"]) {
  if (workerHttpBoundary.includes(`\"${removedHeader}\"`)) {
    throw new Error(`Worker CORS allowlist regained removed MCP header: ${removedHeader}`);
  }
}
const workerOAuthControllerBoundary = readFileSync(join(root, "src", "worker", "oauth", "controller.ts"), "utf8");
const workerOAuthStoreValidationBoundary = readFileSync(join(root, "src", "worker", "oauth", "store-validation.ts"), "utf8");
const workerOAuthRecordContractBoundary = readFileSync(join(root, "src", "worker", "oauth", "contracts.ts"), "utf8");
const workerAccountAdminBoundary = readFileSync(join(root, "src", "worker", "oauth", "account-admin.ts"), "utf8");
if (workerAccountAdminBoundary.includes("clone().arrayBuffer()") || !workerAccountAdminBoundary.includes("readBoundedBytes(request, BODY_LIMIT_BYTES)")) {
  throw new Error("account-admin authorization regained an unbounded cloned-body read");
}
if (!workerAccountAdminBoundary.includes("rebuildBoundedAdminRequest")) throw new Error("account-admin authorization no longer reuses its exact bounded body for operation parsing");
for (const required of ["ACCOUNT_ID_PATTERN", "CLIENT_ID_PATTERN", "AUTHORIZATION_CODE_PATTERN", "TOKEN_HASH_PATTERN", "REFRESH_FAMILY_ID_PATTERN", "JWK_THUMBPRINT_PATTERN", "AUTHORIZATION_IDENTITY_PATTERN"]) {
  if (!workerOAuthRecordContractBoundary.includes(required)) throw new Error(`OAuth persisted-ID contract lost canonical pattern: ${required}`);
}
for (const source of [workerOAuthStoreValidationBoundary, readFileSync(join(root, "src", "worker", "oauth", "client-admin.ts"), "utf8"), readFileSync(join(root, "src", "worker", "oauth", "dpop.ts"), "utf8")]) {
  if (!source.includes('./contracts.ts')) throw new Error("OAuth persisted-ID consumer regained a private duplicate pattern");
}
if (!workerOAuthControllerBoundary.includes('./store-validation.ts')
    || !workerOAuthStoreValidationBoundary.includes("entriesMatch(value.accounts")
    || !workerOAuthStoreValidationBoundary.includes("entriesMatch(value.clients")
    || !workerOAuthStoreValidationBoundary.includes("entriesMatch(value.codes")
    || !workerOAuthStoreValidationBoundary.includes("entriesMatch(value.tokens")
    || !workerOAuthStoreValidationBoundary.includes("entriesMatch(value.auth_failures")) {
  throw new Error("OAuth current-state loading lost deep persisted-record validation");
}
const workerOAuthPageBoundary = readFileSync(join(root, "src", "worker", "oauth", "authorization-page.ts"), "utf8");
for (const duplicate of [
  "function validateAuthorizationRequest", "function readBoundedText", "class HttpError",
  "new Map<string, PendingCall>", "private async oauthStore", "private async withOAuthLock",
  "AUTHORIZATION_FIELDS",
]) {
  if (workerIndexBoundary.includes(duplicate)) throw new Error(`Worker index regained extracted responsibility: ${duplicate}`);
}
const workerCompositionBoundary = `${workerIndexBoundary}\n${daemonWebSocketControllerBoundary}`;
for (const module of [
  "daemon/pending-calls", "core/policy", "core/errors", "core/http", "oauth/state", "oauth/controller",
  "core/observability", "mcp/access", "mcp/controller", "mcp/response-proxy", "room/server-info",
  "room/entry", "core/tool-timeout", "daemon/liveness", "daemon/registry", "daemon/channel",
  "daemon/http-controller", "daemon/ready-messages", "daemon/websocket-controller",
]) {
  if (!workerCompositionBoundary.includes(`./${module}`)) throw new Error(`Worker composition lost boundary module: ${module}`);
}
for (const required of ["respondWithoutDurableObject", "admitGlobalStatefulRequest", "admitStatefulRequest", "../core/observability.ts", "../mcp/response-proxy.ts"]) {
  if (!workerEntryBoundary.includes(required)) throw new Error(`outer Worker entry lost boundary module: ${required}`);
}
const daemonHttpControllerBoundary = readFileSync(join(root, "src", "worker", "daemon", "http-controller.ts"), "utf8");
for (const required of [
  "verifyDaemonHttpRelayRequest", "daemon_http_sequence_gap", "daemon_http_ready_before_control_ack",
  'message.payload.type === "https_ready"', "channel.verifyReady()", 'relayResponse("probing"',
]) {
  if (!daemonHttpControllerBoundary.includes(required)) throw new Error(`HTTPS relay lost verified-ready/exactly-once boundary: ${required}`);
}
const daemonHttpAuthBoundary = readFileSync(join(root, "src", "worker", "daemon", "http-controller.ts"), "utf8");
for (const required of ["DAEMON_HTTP_RELAY_TTL_SECONDS", "X-Bridge-Body-SHA256", "consumeBoundedNonce", "verifyP256Signature"]) {
  if (!daemonHttpAuthBoundary.includes(required)) throw new Error(`HTTPS relay lost signed body/replay protection: ${required}`);
}
const relayContractBoundary = JSON.parse(readFileSync(join(root, "src", "shared", "relay-contract.json"), "utf8"));
if (relayContractBoundary.newCallReconnectGraceMs !== 15_000
    || relayContractBoundary.httpFallbackRequestTimeoutMs >= relayContractBoundary.newCallReconnectGraceMs
    || Math.ceil(60_000 / relayContractBoundary.httpFallbackMinimumRequestIntervalMs) >= 120) {
  throw new Error("HTTPS relay fallback recovery/rate-limit contract drifted");
}
const brokerLivenessBoundary = readFileSync(join(root, "browser-extension", "broker-liveness.js"), "utf8");
for (const required of ["PONG_TIMEOUT_MS", 'type: "ping"', "pingSequence", "browser broker pong timed out"]) {
  if (!brokerLivenessBoundary.includes(required)) throw new Error(`browser broker liveness guard lost boundary: ${required}`);
}
const mcpResponseProxyBoundary = readFileSync(join(root, "src", "worker", "mcp", "response-proxy.ts"), "utf8");
for (const required of ["proxyMcpResponseStream", '"direct"', "waitUntil", "cancelMcpResponseStream"]) {
  if (!mcpResponseProxyBoundary.includes(required)) throw new Error(`current MCP response proxy lost request-scoped stream/cancellation ownership: ${required}`);
}
const mcpResponseCancelBoundary = readFileSync(join(root, "src", "worker", "mcp", "response-proxy.ts"), "utf8");
for (const required of ['"cancel"', "CANCEL_CONTROL_TIMEOUT_MS", "AbortController", "withProxyHeaders"]) {
  if (!mcpResponseCancelBoundary.includes(required)) throw new Error(`private MCP response cancellation lost bounded control ownership: ${required}`);
}
const mcpStreamProxyContractBoundary = readFileSync(join(root, "src", "worker", "mcp", "response-proxy.ts"), "utf8");
for (const forbidden of ["prepare", "subscribe", "retry", "descriptor", "last-event-id", "Mcp-Session-Id"]) {
  if (mcpStreamProxyContractBoundary.toLowerCase().includes(forbidden.toLowerCase())) {
    throw new Error(`current MCP proxy contract regained removed compatibility state: ${forbidden}`);
  }
}
for (const required of [
  "sanitizeBridgeRequest", "MCP_STREAM_PROXY_MODE_HEADER", "MCP_STREAM_PROXY_ID_HEADER",
  "mcpStreamProxyId", "mcpStreamRequestKey", "STREAM_ID_PATTERN", "withProxyHeaders",
]) {
  if (!mcpStreamProxyContractBoundary.includes(required)) throw new Error(`MCP stream proxy contract lost boundary hardening: ${required}`);
}
const mcpControllerBoundary = readFileSync(join(root, "src", "worker", "mcp", "controller.ts"), "utf8");
for (const required of ["class McpController", "server/discover", "tools/list", "tools/call", "dispatchManagedJobMonitorResource", "subscriptions/listen", "createStreamedToolResponse", "McpRequestCancellationRegistry", "handleStateless2025Request", "handleCancelledNotification"]) {
  if (!mcpControllerBoundary.includes(required)) throw new Error(`current MCP controller lost request-scoped responsibility: ${required}`);
}
if (existsSync(join(root, "src", "worker", "mcp-gemini.ts"))) {
  throw new Error("duplicate mcp-gemini adapter module returned beside unified McpController");
}
const mcpStreamedToolResponseBoundary = readFileSync(join(root, "src", "worker", "mcp", "response-stream.ts"), "utf8");
for (const required of ["jsonRpcResponseStream", "cancellations.open", "cancellation.signal", "cancellation.release", "client response stream closed"]) {
  if (!mcpStreamedToolResponseBoundary.includes(required)) throw new Error(`streamed MCP tool-response lifecycle lost cancellation/settlement responsibility: ${required}`);
}
for (const forbidden of ["mcp-subscriptions", "subscriptionResponse(", "subscriptions/acknowledged"]) {
  if (mcpControllerBoundary.includes(forbidden)) throw new Error(`current MCP controller regained unused change-subscription machinery: ${forbidden}`);
}
for (const forbidden of ["Mcp-Session-Id", "Last-Event-ID", "resumption", "legacy", "modern"]) {
  if (mcpControllerBoundary.includes(forbidden)) throw new Error(`current MCP controller regained removed protocol-era state: ${forbidden}`);
}
const removedInitializationCompatibility = join(root, "src", "worker", "mcp-initialization-compat.ts");
if (existsSync(removedInitializationCompatibility)) throw new Error("removed MCP initialization compatibility module still exists");
for (const forbidden of ["initializationCompatibilityResponse", "MCP_LEGACY_SERVER_CAPABILITIES", "MCP_INITIALIZATION_COMPATIBILITY_VERSIONS"]) {
  if (workerIndexBoundary.includes(forbidden)) throw new Error(`Worker entrypoint retained removed initialization compatibility: ${forbidden}`);
}
const removedProtocolBoundary = readFileSync(join(root, "src", "worker", "mcp", "http-contract.ts"), "utf8");
for (const required of ["initialize", "Mcp-Session-Id", "MCP_REMOVED_PROTOCOL_MESSAGE", "supportedVersions"]) {
  if (!removedProtocolBoundary.includes(required)) throw new Error(`removed-protocol rejection boundary lost current fail-closed guard: ${required}`);
}
const authorizedRequestSource = readFileSync(join(root, "src", "worker", "mcp", "http-request.ts"), "utf8");
if (!hasSemanticImport(workerIndexBoundary, "./mcp/http-request.ts", { requiredSymbols: ["handleAuthorizedMcpRequest"] })) {
  throw new Error("Worker no longer delegates to the authorized MCP handler");
}
const handleMcpBoundary = moduleFunctions(workerIndexBoundary, "index.ts")("BridgeRoom.handleMcp", "handleAuthorizedMcpRequest")
  + moduleFunctions(authorizedRequestSource, "http-request.ts")("handleAuthorizedMcpRequest", "controller.handleRequest");
const removedReplayGuard = `request.headers.has("Last-Event-ID")`;
for (const required of [removedReplayGuard, "MCP_REMOVED_PROTOCOL_MESSAGE", "supported: [...MCP_PROTOCOL_VERSIONS]", "This endpoint has no session or replay support"]) {
  if (!handleMcpBoundary.includes(required)) throw new Error(`MCP replay-marker rejection boundary lost current fail-closed guard: ${required}`);
}
const mcpMethodIndex = handleMcpBoundary.indexOf('request.method !== "POST"');
const mcpAccessIndex = handleMcpBoundary.indexOf("authorizeMcpRequest(");
const mcpDelegateIndex = handleMcpBoundary.indexOf("handleAuthorizedMcpRequest(");
const mcpParseIndex = handleMcpBoundary.indexOf("parseJsonRequest");
const removedReplayIndex = handleMcpBoundary.lastIndexOf(removedReplayGuard);
const mcpValidateIndex = handleMcpBoundary.indexOf("validateHttpRequest");
const mcpDispatchIndex = handleMcpBoundary.lastIndexOf("controller.handleRequest");
if (mcpMethodIndex < 0 || mcpAccessIndex <= mcpMethodIndex || mcpDelegateIndex <= mcpAccessIndex || mcpParseIndex <= mcpDelegateIndex || removedReplayIndex <= mcpParseIndex
    || mcpValidateIndex <= removedReplayIndex || mcpDispatchIndex <= mcpValidateIndex) {
  throw new Error("removed Last-Event-ID must fail only after bounded POST parsing and before current validation/dispatch");
}
if ((handleMcpBoundary.match(/Last-Event-ID/g) || []).length < 1
    || handleMcpBoundary.includes(`request.method === "GET" || ${removedReplayGuard}`)) {
  throw new Error("MCP replay-marker rejection regained an early GET/session compatibility branch");
}
for (const forbidden of ["streamJsonRpcResponse(", "resumeJsonRpcResponse(", ".resumption", "durableCalls"]) {
  if (workerIndexBoundary.includes(forbidden)) throw new Error(`BridgeRoom regained removed MCP delivery state: ${forbidden}`);
}
if (!workerIndexBoundary.includes("this.invalidateDaemonSocket(socket, message, closeReason, errorCode, false)")) {
  throw new Error("runtime alarm invalidation regained recursive alarm scheduling");
}
const daemonCleanupBoundary = /cleanupDaemonSocket[\s\S]*?async invalidateDaemonSocket/.exec(daemonWebSocketControllerBoundary)?.[0] || "";
if (!daemonCleanupBoundary.includes("beginCleanup") || daemonCleanupBoundary.includes("scheduleRuntimeAlarm")) {
  throw new Error("daemon socket cleanup must remain idempotent and scheduling-free");
}
const daemonDetachBoundary = /private async detachDaemonSocketCalls[\s\S]*?private reclaimStaleDaemonSockets/.exec(workerIndexBoundary)?.[0] || "";
if (!daemonDetachBoundary.includes("this.pending.rejectSocket(socket, (record) => dispatchedDaemonDisconnectError(message, record.recovery))")) {
  throw new Error("identity-damaged daemon socket cleanup regained retryable settlement for already-dispatched calls");
}
const daemonWebSocketErrorBoundary = /async webSocketError[\s\S]*?\n  cleanupDaemonSocket\(/.exec(daemonWebSocketControllerBoundary)?.[0] || "";
const daemonErrorCleanupAt = daemonWebSocketErrorBoundary.indexOf("const cleanup = this.cleanupDaemonSocket");
const daemonErrorLogAt = daemonWebSocketErrorBoundary.indexOf("daemon.websocket.error");
if (daemonErrorCleanupAt < 0 || daemonErrorLogAt < 0 || daemonErrorCleanupAt > daemonErrorLogAt) {
  throw new Error("daemon WebSocket error logging occurs before cleanup ownership is claimed");
}
const daemonWebSocketCloseBoundary = /async webSocketClose[\s\S]*?async webSocketError/.exec(daemonWebSocketControllerBoundary)?.[0] || "";
if (!daemonWebSocketCloseBoundary.includes('daemon.websocket.closed')
    || !daemonWebSocketCloseBoundary.includes("was_clean")
    || !daemonWebSocketCloseBoundary.includes("close_code")
    || daemonWebSocketCloseBoundary.includes("close_reason")
    || daemonWebSocketCloseBoundary.includes("String(_reason")) {
  throw new Error("daemon WebSocket close diagnostics lost bounded code/clean metadata or started logging close reasons");
}
const daemonHeartbeatBoundary = /if \(body\.type === "heartbeat"[\s\S]*?if \(socketAttachment\.role === "probing"\)/.exec(daemonWebSocketControllerBoundary)?.[0] || "";
if (!/trySendWebSocket[\s\S]*scheduleAlarm/.test(daemonHeartbeatBoundary)) {
  throw new Error("daemon heartbeat acknowledgement is delayed behind alarm scheduling");
}
const daemonTouchBoundary = /private touchDaemonSocket[\s\S]*?return Boolean/.exec(daemonWebSocketControllerBoundary)?.[0] || "";
if (daemonTouchBoundary.includes("scheduleAlarm")) {
  throw new Error("daemon activity touch regained implicit alarm scheduling");
}
const daemonResultBoundary = /this\.options\.handleReadyMessage\(\{[\s\S]*?async webSocketClose/.exec(daemonWebSocketControllerBoundary)?.[0] || "";
if ((daemonResultBoundary.match(/scheduleAlarm/g) || []).length !== 1) {
  throw new Error("daemon terminal result must coalesce liveness and pending-call alarm scheduling");
}
const eventExpiryBoundary = /private async expireOverdueCalls[\s\S]*?private async scheduleRuntimeAlarm/.exec(workerIndexBoundary)?.[0] || "";
if (!eventExpiryBoundary.includes("this.pending.expireDue()") || eventExpiryBoundary.includes("durable")) {
  throw new Error("event-entry expiry must remain transient-request-only");
}
const runtimeAlarmBoundary = readFileSync(join(root, "src", "worker", "room", "runtime-alarm.ts"), "utf8");
for (const forbidden of ["durableCalls", "mcp-pending-call-store", "resumption"]) {
  if (runtimeAlarmBoundary.includes(forbidden)) throw new Error(`runtime alarm regained removed MCP durable state: ${forbidden}`);
}
const dpopBoundary = readFileSync(join(root, "src", "worker", "oauth", "dpop.ts"), "utf8");
for (const forbidden of ["consumeDpopProofForInternalRetry", "DPOP_RETRY_BINDINGS_KEY", "MAX_DPOP_INTERNAL_RETRY_USES"]) {
  if (dpopBoundary.includes(forbidden)) throw new Error(`DPoP regained removed internal compatibility retry state: ${forbidden}`);
}
const rateLimitKeyBoundary = readFileSync(join(root, "src", "worker", "room", "entry.ts"), "utf8");
for (const required of ["SHA-256", "authorization", "cf-connecting-ip", "globalStatefulRateLimitKey", "statefulRouteClass"]) {
  if (!rateLimitKeyBoundary.includes(required)) throw new Error(`stateful rate-limit identity lost isolation or privacy: ${required}`);
}
for (const source of [workerIndexBoundary, workerEntryBoundary]) {
  if (!source.includes("statefulRouteClass") || source.includes("path: url.pathname") || source.includes("path: new URL(request.url).pathname")) {
    throw new Error("Worker unexpected-error logging regained raw request paths instead of bounded route classes");
  }
}

const hostedToolSource = readFileSync(join(root, "src", "worker", "room", "hosted-tool.ts"), "utf8");
const hostedCall = moduleFunctions(hostedToolSource, "hosted-tool.ts")("callHostedTool", "projectProjectOverview");
if (!hasSemanticImport(workerIndexBoundary, "./room/hosted-tool.ts", { requiredSymbols: ["callHostedTool"] })
    || findSemanticCalls(workerIndexBoundary, { callee: "callHostedTool" }).length !== 1) {
  throw new Error("Worker bypassed its hosted tool boundary");
}
const serverInfoBoundary = readFileSync(join(root, "src", "worker", "room", "server-info.ts"), "utf8");
for (const required of [
  'projectOverviewDetail(args)', 'hostedManagedJobDaemonArguments(name, name === "project_overview" ? {} : args',
  'projectProjectOverview(decorateProjectOverview', '), overviewDetail)',
]) {
  if (!hostedCall.includes(required)) throw new Error(`remote project_overview lost post-authority compact projection boundary: ${required}`);
}
for (const required of [
  "buildServerInfoResult", "buildServerInfoSummary", "compactPending", "compactDaemon", 'detail === "summary"',
  "pre_dispatch_waiters", "capacity_active", "capacity_active_ordinary", "capacity_active_reserved",
]) {
  if (!serverInfoBoundary.includes(required)) throw new Error(`Worker server_info lost compact/full projection boundary: ${required}`);
}
if (workerIndexBoundary.includes("function buildServerInfoSummary")) {
  throw new Error("Worker server_info projection returned to the composition root");
}
const localInfoProjectionBoundary = readFileSync(join(localRoot, "runtime", "runtime-projections.mjs"), "utf8");
for (const required of ["projectRuntimeInfo", 'detail !== "summary"', "compactProcesses", "compactCapacity"]) {
  if (!localInfoProjectionBoundary.includes(required)) throw new Error(`local server_info lost compact/full projection boundary: ${required}`);
}
const pendingCallsBoundary = readFileSync(join(root, "src", "worker", "daemon", "pending-calls.ts"), "utf8");
for (const required of [
  "register(input", "detachSocket", "rebindInstance", "resultOwnership",
  "assertPendingCallRegistration", "pendingCallTimeoutMaximumMs", "readJobCallsForAccount",
]) {
  if (!pendingCallsBoundary.includes(required)) throw new Error(`pending-call registry lost bounded JSON-call semantics: ${required}`);
}
const pendingRegistrationBoundary = readFileSync(join(root, "src", "worker", "daemon", "pending-calls.ts"), "utf8");
for (const required of [
  "pendingCallTimeoutMaximumMs", "maximumOrdinaryRelayToolTimeoutMs", "maximumRelayToolTimeoutMs",
  "MAX_PENDING_READ_JOB_CALLS_PER_ACCOUNT", "pendingReadJobCallsForAccount", "toolCallAdmission",
]) {
  if (!pendingRegistrationBoundary.includes(required)) throw new Error(`pending-call registration policy lost tool-specific timeout or per-account fairness: ${required}`);
}
const pendingCapacityBoundary = readFileSync(join(root, "src", "worker", "daemon", "pending-calls.ts"), "utf8");
for (const required of [
  "pendingCapacityProjection", "pre_dispatch_waiters", "capacity_active_ordinary", "capacity_active_reserved",
  "MAX_PENDING_READ_JOB_CALLS_PER_ACCOUNT = 8", "pendingReadJobCallsForAccount", 'record.tool === "read_job"',
]) {
  if (!pendingCapacityBoundary.includes(required)) throw new Error(`pending-call capacity projection lost pre-dispatch accounting: ${required}`);
}
if (existsSync(join(root, "src", "worker", "pending-admission.ts"))
    || /PendingAdmissionGate|pendingAdmission\.run/.test(workerIndexBoundary)) {
  throw new Error("redundant asynchronous pending-admission queue returned to the synchronous register/send critical section");
}
const admissionIndex = workerIndexBoundary.indexOf("assertWorkerPendingCallAdmission(this.pending.snapshot(), name)");
const registrationIndex = workerIndexBoundary.indexOf("result = this.pending.register({", admissionIndex);
const sendIndex = workerIndexBoundary.indexOf("sent = trySendDaemonChannel(socket, {", registrationIndex);
if (admissionIndex < 0 || registrationIndex <= admissionIndex || sendIndex <= registrationIndex
    || /\bawait\b/.test(workerIndexBoundary.slice(admissionIndex, sendIndex))) {
  throw new Error("Worker pending capacity -> registration -> daemon-send critical section regained an asynchronous interleaving point");
}
for (const forbidden of ["registerEvent", "settlement.kind", 'kind: "event"']) {
  if (pendingCallsBoundary.includes(forbidden)) throw new Error(`obsolete event settlement returned to the transient pending registry: ${forbidden}`);
}

for (const forbidden of [
  "mcp-resumption", "durable-stream", "mcp-legacy", "mcp-modern",
]) {
  if (workerIndexBoundary.includes(forbidden)) throw new Error(`Worker composition root regained removed MCP compatibility state: ${forbidden}`);
}
if (/headers\.set\([^)]*Mcp-Session-Id/i.test(workerIndexBoundary)) {
  throw new Error("Worker composition root started emitting Mcp-Session-Id headers");
}

const daemonStatusBoundary = readFileSync(join(root, "src", "worker", "daemon", "registry.ts"), "utf8");
for (const required of ["daemonStatusSnapshot", "readyDaemonChannels", "readyAttachment", "DAEMON_READY_TIMEOUT_MS", "DAEMON_LIVENESS_TIMEOUT_MS"]) {
  if (!daemonStatusBoundary.includes(required)) throw new Error(`daemon status projection lost bounded readiness/liveness state: ${required}`);
}
if (workerIndexBoundary.includes("connected: sockets.length > 0")) {
  throw new Error("Worker composition root regained daemon status projection logic");
}
const daemonSocketBoundary = readFileSync(join(root, "src", "worker", "daemon", "sockets.ts"), "utf8");
for (const required of ["class DaemonSocketRegistry", "beginProbe", "promote", "readySockets", "probingSockets"]) {
  if (!daemonSocketBoundary.includes(required)) throw new Error(`daemon socket registry lost lifecycle responsibility: ${required}`);
}
const daemonReadyWaiterBoundary = readFileSync(join(root, "src", "worker", "daemon", "ready-waiters.ts"), "utf8");
for (const required of [
  "relayContract.newCallReconnectGraceMs", "waitForReadyDaemon", "notifyReadyDaemon", "readyDaemonWaiterSnapshot", "AbortSignal",
  "PendingCapacitySnapshot", "assertWorkerPendingCallAdmission", "assertReadyWaiterReadJobCapacity",
  "readyWaiterAuthorityFields", "activeReadJobCallsForAccount", "authorization_denied", "hadWaiters",
  "setTimeout(() => finish(undefined, unavailableError(graceMs)), graceMs)",
]) {
  if (!daemonReadyWaiterBoundary.includes(required)) throw new Error(`daemon reconnect admission lost shared-capacity new-call recovery: ${required}`);
}
const daemonReadyWaiterPolicyBoundary = readFileSync(join(root, "src", "worker", "daemon", "ready-waiters.ts"), "utf8");
for (const required of [
  "MAX_PENDING_READ_JOB_CALLS_PER_ACCOUNT", 'tool !== "read_job"', "pendingReadJobCallsForAccount",
  "recordMatchesAuthorityRevocation", "owner_account_version", "owner_client_id", "owner_family_id",
]) {
  if (!daemonReadyWaiterPolicyBoundary.includes(required)) throw new Error(`daemon reconnect waiter policy lost account fairness/revocation identity: ${required}`);
}
const daemonReadyWaiterStateBoundary = readFileSync(join(root, "src", "worker", "daemon", "ready-waiters.ts"), "utf8");
for (const required of ["cancelReadyDaemonAuthority", "readyWaiterMatchesRevocation", "waiter.revoke()", "releaseReadyWaiter"]) {
  if (!daemonReadyWaiterStateBoundary.includes(required)) throw new Error(`daemon reconnect waiter state lost revocation/cleanup ownership: ${required}`);
}
if (daemonReadyWaiterBoundary.includes("DEFAULT_GRACE_MS = 10_000")) {
  throw new Error("daemon reconnect admission regained the obsolete private ten-second recovery default");
}
const daemonRecoveryBudgetBoundary = readFileSync(join(root, "src", "worker", "daemon", "ready-waiters.ts"), "utf8");
for (const required of ["daemonToolTimeoutBudgetAfterDelay", "workerSettlementOverheadMs", "side_effects_started: false"]) {
  if (!daemonRecoveryBudgetBoundary.includes(required)) throw new Error(`daemon recovery budget lost hosted-deadline accounting: ${required}`);
}
const daemonReadyDispatchBoundary = readFileSync(join(root, "src", "worker", "daemon", "ready-waiters.ts"), "utf8");
for (const required of ["immediateReadyDaemonForDispatch", "readyDaemonWaiterSnapshot(registry).active > 0", "readyDaemonForDispatch", "recoveryDelayMs: 0", "waitForReadyDaemon", "performance.now()"]) {
  if (!daemonReadyDispatchBoundary.includes(required)) throw new Error(`daemon ready dispatch lost zero-cost ready-path accounting: ${required}`);
}
for (const required of [
  "NEW_CALL_RECONNECT_GRACE_MS",
  "readyDaemonForDispatch(this.daemonRegistry",
  "Math.min(NEW_CALL_RECONNECT_GRACE_MS, timeoutBudget.executionTimeoutMs)",
  "pending: this.pending.snapshot()",
  "tool: name",
  "activeReadJobCallsForAccount: this.pending.readJobCallsForAccount(authorized.accountId)",
  "accountVersion: authorized.accountVersion",
  "daemonToolTimeoutBudgetAfterDelay",
  "cancelReadyDaemonAuthority(this.daemonRegistry, revocation)",
  "pendingCapacityProjection(this.pending.snapshot(), readyDaemonWaiterSnapshot(this.daemonRegistry))",
  "notifyReadyDaemon(",
]) {
  if (!workerCompositionBoundary.includes(required)) throw new Error(`Worker composition lost shared-capacity deadline-bounded daemon recovery: ${required}`);
}
const readyAckSend = daemonWebSocketControllerBoundary.indexOf('ws.send(JSON.stringify({ type: "ready_ack"');
const readyWaiterNotify = daemonWebSocketControllerBoundary.indexOf("notifyReadyDaemon(this.options.registry)");
const readinessAlarmBeforeNotify = daemonWebSocketControllerBoundary.lastIndexOf("await this.options.scheduleAlarm()", readyWaiterNotify);
if (readyAckSend < 0 || readyWaiterNotify < readyAckSend || readinessAlarmBeforeNotify < readyAckSend) {
  throw new Error("new daemon calls may be released before verified handover cleanup/alarm settlement reaches its final no-await point");
}
const httpReadyNotify = daemonHttpControllerBoundary.indexOf("notifyReadyDaemon(input.registry)");
const httpReadyAlarm = daemonHttpControllerBoundary.lastIndexOf("await input.scheduleAlarm()", httpReadyNotify);
if (httpReadyNotify < 0 || httpReadyAlarm < 0 || httpReadyNotify < httpReadyAlarm) {
  throw new Error("HTTPS fallback releases ready-daemon waiters before its final asynchronous readiness settlement");
}
for (const forbidden of ["serializeAttachment({ role: \"candidate\"", "serializeAttachment({ role: \"probing\"", "serializeAttachment({ role: \"daemon\""]) {
  if (workerIndexBoundary.includes(forbidden)) throw new Error(`Worker index regained daemon socket state mutation: ${forbidden}`);
}

for (const required of ["private async oauthStore", "private async withOAuthLock", "verifyAccessToken", "./authorization-page.ts"]) {
  if (!workerOAuthControllerBoundary.includes(required)) throw new Error(`OAuth controller lost state-machine responsibility: ${required}`);
}
for (const forbidden of ["AUTHORIZATION_FIELDS", "<form method=\"post\" action=\"/oauth/authorize\">"]) {
  if (workerOAuthControllerBoundary.includes(forbidden)) throw new Error(`OAuth controller regained authorization-page rendering: ${forbidden}`);
}
for (const required of ["AUTHORIZATION_FIELDS", "authorizationPage", "authorizationRedirectPage"]) {
  if (!workerOAuthPageBoundary.includes(required)) throw new Error(`OAuth authorization page lost rendering/security responsibility: ${required}`);
}
if (workerOAuthPageBoundary.includes("redirectOrigin")) {
  throw new Error("OAuth authorization page regained form-action redirectOrigin exception");
}

function collectExecutableFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const candidate = join(directory, entry.name);
    if (entry.isDirectory()) return collectExecutableFiles(candidate);
    return /\.(?:mjs|js|ts|mts)$/u.test(entry.name) ? [candidate] : [];
  });
}

const importedBindingsByTarget = new Map();
const namespaceImportedTargets = new Set();
const exportedNamesByFile = new Map();
const wildcardExportTargets = new Set();
for (const directory of ["src/local", "src/shared"]) {
  const folder = join(root, directory);
  for (const file of collectExecutableFiles(folder).filter((entry) => entry.endsWith(".mjs")).sort()) {
    const source = readFileSync(file, "utf8");
    const exports = new Set();
    for (const exported of getSemanticExports(source, file)) {
      exports.add(exported.isDefault ? "default" : exported.name);
    }
    exportedNamesByFile.set(file, exports);
    if (/^\s*export\s+\*\s+from\b/m.test(source)) wildcardExportTargets.add(file);
  }
}

for (const directory of ["src", "bin", "scripts", "tests", ".github"]) {
  for (const file of collectExecutableFiles(join(root, directory))) {
    const source = readFileSync(file, "utf8");
    for (const entry of getSemanticImports(source, file)) {
      if (!entry.specifier.startsWith(".")) continue;
      const resolved = resolve(dirname(file), entry.specifier);
      const target = extname(resolved) ? resolved : `${resolved}.mjs`;
      if (entry.namespaceBinding) namespaceImportedTargets.add(target);
      const targetExports = exportedNamesByFile.get(target);
      if (targetExports && !wildcardExportTargets.has(target) && !entry.isTypeOnly) {
        if (entry.defaultBinding && !targetExports.has("default")) {
          throw new Error(`missing default export in ${relative(root, target)} imported by ${relative(root, file)}:${entry.line}`);
        }
        for (const binding of entry.bindings) {
          if (binding.isType) continue;
          if (!targetExports.has(binding.imported)) {
            throw new Error(`missing named export '${binding.imported}' in ${relative(root, target)} imported by ${relative(root, file)}:${entry.line}`);
          }
        }
      }
      let bindings = importedBindingsByTarget.get(target);
      if (!bindings) {
        bindings = new Set();
        importedBindingsByTarget.set(target, bindings);
      }
      if (entry.defaultBinding) bindings.add("default");
      for (const binding of entry.bindings) bindings.add(binding.imported);
    }
    for (const match of source.matchAll(/import\s*\(\s*["'](\.[^"']+)["']\s*\)/g)) {
      const resolved = resolve(dirname(file), match[1]);
      namespaceImportedTargets.add(extname(resolved) ? resolved : `${resolved}.mjs`);
    }
  }
}

for (const directory of ["src/local", "src/shared"]) {
  const folder = join(root, directory);
  for (const file of collectExecutableFiles(folder).filter((entry) => entry.endsWith(".mjs")).sort()) {
    if (namespaceImportedTargets.has(file)) continue;
    const usedBindings = importedBindingsByTarget.get(file) || new Set();
    const source = readFileSync(file, "utf8");
    for (const exported of getSemanticExports(source, file)) {
      if (exported.kind === "unknown") continue;
      const key = exported.isDefault ? "default" : exported.name;
      const occurrences = (source.match(new RegExp(`\\b${key}\\b`, "g")) || []).length;
      if (!usedBindings.has(key) && occurrences <= 1) {
        throw new Error(`unreferenced dead export ${key} in ${relative(root, file)}:${exported.line}`);
      }
    }
  }
}

console.log(`architecture module boundaries ok (${modules.length} local modules)`);
