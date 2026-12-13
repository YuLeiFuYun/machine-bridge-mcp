import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join, win32 as winPath } from "node:path";
import { fileURLToPath } from "node:url";
import { runExecutable } from "../src/local/process/shell-exec.mjs";
import { currentProcessStartTimeMs, sampleProcessStartTimesAsync } from "../src/local/process/identity.mjs";
import { acquireDaemonLockWithTakeover, inspectWorkspaceDaemon, stopWorkspaceServiceDaemon, workspaceDaemonOwnsPlatformAutostart } from "../src/local/transport/daemon-process.mjs";
import { acquireRuntimeStartServiceLock, assertNoActiveJobsForUninstall, cleanupRuntimeStartFailure, installAutostartBestEffort, isIdempotentDaemonOnlyStart, runtimeStartRequiresMachineServiceLock, isSupportedNodeVersion, isSupportedNpmVersion, npmVersionCommand, parseArgs, resolvePolicy, validateCommandOptions, validateLoggingOptions, validatePositionals, workerHealthUserReason } from "../src/local/cli/cli.mjs";
import { findSemanticCalls, getSemanticImports, parseAst } from "./architecture/semantic-analyzer.mjs";
import { runtimeSelfTest } from "./runtime-self-test.mjs";
import { runFixtureChild, stopFixtureChild, waitForFixtureExit, waitForFixtureReady } from "./fixtures/child-fixture.mjs";
import { classifyOperationalError, formatFields, sanitizeLogText } from "../src/local/core/log.mjs";
import { ManagedJobManager } from "../src/local/jobs/manager.mjs";
import { ResourceCoordinator } from "../src/local/process/resource-admission.mjs";
import { resourceCommandProfile } from "../src/local/process/resource-command-profile.mjs";
import { isTerminalManagedJobStatus } from "../src/local/jobs/terminal-base.mjs";
import { knownProfileStates, knownWorkerNames } from "../src/local/cli/state-inventory.mjs";
import { daemonArgs, launchdPlist, launchdServiceTarget, serviceEnvironmentPath, stableNodeExecutable, systemdQuote, systemdUnit, trimAutostartLogs } from "../src/local/deploy/service.mjs";
import { allToolNames, assertCanonicalFullPolicy, MCP_PROTOCOL_VERSION, toolsForPolicy } from "../src/local/runtime/observability.mjs";
import { acquireDaemonLock, acquireStartupLock, defaultFirstRunWorkspace, ensureWorkerSecrets, ensureWorkspaceDirectory, loadGlobalConfig, loadState, redactState, removeStateRoot, resolveWorkspace, saveState, selectedWorkspace, setSelectedWorkspace, validateStateRootForRemoval } from "../src/local/state/state.mjs";

const CLI_FIXTURE_TIMEOUT_MS = 60_000;
const MANAGED_JOB_CLI_FIXTURE_TIMEOUT_MS = 120_000;
const UNINSTRUMENTED_JOB_CLI_ENV = Object.freeze({
  ...process.env,
  ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: "" } : {}),
});
const RESOURCE_CLI_SELF_TEST_TIMEOUT_MS = 10 * 60_000;
const DAEMON_FIXTURE_TIMEOUT_MS = 30_000;
const MANAGED_JOB_SUCCESS_TIMEOUT_SECONDS = 60;
const MANAGED_JOB_MARKER_SCRIPT = "if (process.env.NODE_V8_COVERAGE) process.exit(9); require('node:fs').writeFileSync(process.argv[1], process.argv[2])";
const SHELL_TREE_TIMEOUT_MS = 10_000;
const SHELL_TREE_READY_MS = 8_000;
const SHELL_TREE_EXIT_WAIT_MS = 10_000;
let daemonFixtureArgv = [];

await runSelfTestPhase("runtime", runtimeSelfTest);
await runSelfTestPhase("state", stateSelfTest);
await runSelfTestPhase("fixture lifecycle", fixtureLifecycleSelfTest);
await runSelfTestPhase("daemon takeover", daemonTakeoverSelfTest);
await runSelfTestPhase("active daemon policy mutation", activeDaemonPolicyMutationSelfTest);
await runSelfTestPhase("client config default", clientConfigDefaultSelfTest);
await runSelfTestPhase("resource CLI", resourceCliSelfTest);
await runSelfTestPhase("CLI", cliSelfTest);
await runSelfTestPhase("logging", logSelfTest);
await runSelfTestPhase("service", serviceSelfTest);
await runSelfTestPhase("CI bootstrap", ciBootstrapSelfTest);
await runSelfTestPhase("shell", shellSelfTest);
await runSelfTestPhase("Worker source", workerSourceSelfTest);
console.log("local daemon/state/cli/log/service/worker self-test ok");

async function runSelfTestPhase(name, callback) {
  console.log(`local self-test phase started: ${name}`);
  try {
    await callback();
    console.log(`local self-test phase completed: ${name}`);
  } catch (error) {
    throw new Error(`local self-test phase failed (${name}): ${String(error?.message || error)}`, { cause: error });
  }
}

async function waitForSelfTestJob(manager, jobId, deadline, label) {
  let lastState = null;
  while (Date.now() < deadline) {
    const value = manager.read({ job_id: jobId });
    lastState = { status: value.status, current_phase: value.current_phase,
      current_step: value.current_step, error_class: value.error_class };
    if (isTerminalManagedJobStatus(value.status) && value.artifact_cleanup_pending !== true) return value;
    await new Promise((resolvePromise) => { setTimeout(resolvePromise, 25); });
  }
  let admission = null;
  if (lastState?.current_phase === "resource_admission") {
    try {
      const { host, pressure, active_leases, waiters } = await new ResourceCoordinator().snapshot({ cwd: manager.workspace });
      admission = { host, pressure, active_leases, waiters };
    } catch {
      admission = { diagnostic_unavailable: true };
    }
  }
  throw new Error(`${label} did not settle within the shared resource CLI self-test budget; state=${JSON.stringify(lastState)}; admission=${JSON.stringify(admission)}`);
}

// Managed-job steps run in a detached runner that always builds the production resource
// coordinator, so an adaptive step waits on shared-host pressure for up to thirty minutes while
// this phase owns ten minutes. Keep V8 coverage out of those children, but only override it
// when the harness itself was instrumented: a present-but-empty NODE_V8_COVERAGE still
// disqualifies the documented exact-runtime `node --version` light classification, and hosted
// platform runs must keep that probe off the admission clock.
function uninstrumentedJobStepEnv() {
  return process.env.NODE_V8_COVERAGE ? { env: { NODE_V8_COVERAGE: "" } } : {};
}

// Fail fast with the actual classification instead of letting shared-host pressure masquerade
// as a settlement timeout. An instrumented harness keeps the neutralizer, so its probe is
// adaptive by design and only the hosted platform path is bound to the light classification.
function assertManagedJobProbeIsLight(argv, environment = process.env) {
  const stepEnvironment = { ...environment, ...uninstrumentedJobStepEnv().env };
  if (Object.hasOwn(stepEnvironment, "NODE_V8_COVERAGE")) return;
  const request = resourceCommandProfile(argv[0], argv.slice(1), { priority: "background", environment: stepEnvironment });
  if (request.heavy) {
    throw new Error(`managed-job self-test probe lost its documented light classification (${request.family}); shared-host pressure would become the resource CLI phase clock`);
  }
}

function remainingSelfTestBudget(deadline, label, maximum) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(`${label} exceeded the shared resource CLI self-test budget`);
  return Math.max(1, Math.min(maximum, remaining));
}

async function stateSelfTest() {
  const defaultWorkspaceHome = await mkdtemp(join(tmpdir(), "mbm-default-workspace-home-"));
  try {
    const windowsDefault = defaultFirstRunWorkspace({ platform: "win32", home: defaultWorkspaceHome, cwd: join(defaultWorkspaceHome, "ignored-cwd") });
    if (windowsDefault !== join(defaultWorkspaceHome, "MachineBridge")) throw new Error("Windows first-run workspace did not use the dedicated home directory");
    const created = ensureWorkspaceDirectory(windowsDefault);
    if (created !== await realpath(windowsDefault)) throw new Error("Windows first-run workspace was not created and canonicalized");
    const posixCwd = join(defaultWorkspaceHome, "posix-cwd");
    await mkdir(posixCwd);
    if (defaultFirstRunWorkspace({ platform: "linux", home: defaultWorkspaceHome, cwd: posixCwd }) !== posixCwd) {
      throw new Error("non-Windows first-run workspace no longer preserves the current-directory default");
    }
  } finally {
    await rm(defaultWorkspaceHome, { recursive: true, force: true });
  }

  const unsafeCombinedRoot = await mkdtemp(join(tmpdir(), "mbm-state-workspace-collision-"));
  try {
    expectThrow(() => loadState(unsafeCombinedRoot, { stateDir: unsafeCombinedRoot }), "must be separate");
    if ((await readdir(unsafeCombinedRoot)).length !== 0) throw new Error("unsafe state/workspace collision created state before rejection");
  } finally {
    await rm(unsafeCombinedRoot, { recursive: true, force: true });
  }
  const nestedWorkspace = await mkdtemp(join(tmpdir(), "mbm-state-nested-workspace-"));
  try {
    const nestedState = join(nestedWorkspace, ".machine-state");
    expectThrow(() => loadState(nestedWorkspace, { stateDir: nestedState }), "must be separate");
    if (await existsForSelfTest(nestedState)) throw new Error("state directory was created inside the workspace before rejection");
  } finally {
    await rm(nestedWorkspace, { recursive: true, force: true });
  }
  const containingStateRoot = await mkdtemp(join(tmpdir(), "mbm-state-containing-root-"));
  try {
    const containedWorkspace = join(containingStateRoot, "workspace");
    await mkdir(containedWorkspace, { recursive: true });
    expectThrow(() => loadState(containedWorkspace, { stateDir: containingStateRoot }), "must be separate");
  } finally {
    await rm(containingStateRoot, { recursive: true, force: true });
  }
  const legacyWorkerState = {
    worker: {
      name: "mbm-legacy-test",
      accountAdminSecret: "account_admin_legacy_test_value_123456789",
      daemonSecret: "daemon_secret_legacy_test_value_123456789",
      oauthTokenVersion: "token_version_legacy_test_value_123456789",
    },
  };
  const legacyTokenVersion = legacyWorkerState.worker.oauthTokenVersion;
  ensureWorkerSecrets(legacyWorkerState);
  if (!legacyWorkerState.worker.deviceIdentity || legacyWorkerState.worker.daemonSecret !== undefined || legacyWorkerState.worker.accountAdminSecret !== undefined) {
    throw new Error("legacy daemon bearer state was not migrated to a device identity");
  }
  if (legacyWorkerState.worker.oauthTokenVersion === legacyTokenVersion) {
    throw new Error("device enrollment did not revoke pre-2.0 OAuth credentials");
  }
  const enrolledIdentityId = legacyWorkerState.worker.deviceIdentity.keyId;
  const enrolledTokenVersion = legacyWorkerState.worker.oauthTokenVersion;
  ensureWorkerSecrets(legacyWorkerState);
  if (legacyWorkerState.worker.deviceIdentity.keyId !== enrolledIdentityId || legacyWorkerState.worker.oauthTokenVersion !== enrolledTokenVersion) {
    throw new Error("stable device identity was rotated during an ordinary state load");
  }

  const stateRoot = await mkdtemp(join(tmpdir(), "mbm-state-test-"));
  const workspace = await mkdtemp(join(tmpdir(), "mbm-state-workspace-"));
  try {
    const canonicalWorkspace = resolveWorkspace(workspace);
    setSelectedWorkspace(workspace, stateRoot);
    if (selectedWorkspace(stateRoot) !== canonicalWorkspace) throw new Error("selected workspace was not persisted canonically");
    const state = loadState(workspace, { stateDir: stateRoot });
    if (state.schemaVersion !== 6) throw new Error("unexpected state schema version");
    ensureWorkerSecrets(state, { rotateSecrets: true });
    state.oversized = "x".repeat(2 * 1024 * 1024 + 1);
    expectThrow(() => saveState(state), "state JSON exceeds");
    delete state.oversized;
    const lock = acquireDaemonLock(state);
    if (!lock.acquired) throw new Error("first daemon lock acquisition failed");
    try {
      const duplicate = acquireDaemonLock(state);
      if (duplicate.acquired) throw new Error("duplicate daemon lock acquisition should fail");
      if (duplicate.owner?.pid !== process.pid) throw new Error("duplicate daemon lock owner was not reported");
    } finally {
      lock.release();
    }
    const relock = acquireDaemonLock(state);
    if (!relock.acquired) throw new Error("daemon lock was not released");
    relock.release();

    const startup = acquireStartupLock(state);
    if (!startup.acquired) throw new Error("startup lock acquisition failed");
    const duplicateStartup = acquireStartupLock(state);
    if (duplicateStartup.acquired) throw new Error("duplicate startup lock acquisition should fail");
    startup.release();
    const startupAgain = acquireStartupLock(state);
    if (!startupAgain.acquired) throw new Error("startup lock was not released");
    startupAgain.release();

    const redacted = redactState(state);
    if (redacted.worker.deviceIdentity?.privateJwk || redacted.worker.deviceIdentity?.publicJwk) throw new Error("redacted state exposed device JWK material");
    if (redacted.worker.oauthTokenVersion !== "<redacted>") throw new Error("oauthTokenVersion was not fully redacted");
    state.resources = { "private-key": { kind: "file", path: join(workspace, "private-key"), size: 10, mode: "0600" } };
    const resourceRedacted = redactState(state);
    if (resourceRedacted.resources["private-key"].path !== "<local-resource-path>") throw new Error("redacted state exposed a local resource path");

    state.policy = resolvePolicy({ profile: "full" }, {});
    saveState(state);
    const profileEntries = await readdir(state.paths.profileDir);
    if (profileEntries.some(name => name.endsWith(".tmp"))) throw new Error("atomic state write left a temporary file");
    const policyPersisted = loadState(workspace, { stateDir: stateRoot });
    if (policyPersisted.policy.profile !== "full" || policyPersisted.policy.origin !== "explicit" || policyPersisted.policy.revision !== 5) {
      throw new Error("current policy origin/revision was not persisted");
    }

    const validStateBeforeCorruption = await readFile(state.paths.statePath);
    const backupsBefore = (await readdir(state.paths.profileDir)).filter(name => name.startsWith("state.json.corrupt-"));
    await writeFile(state.paths.statePath, "{not-json", "utf8");
    expectThrow(() => loadState(workspace, { stateDir: stateRoot }), "workspace state recovery is required");
    const recoveryMarker = join(state.paths.profileDir, "state.json.recovery-required");
    if (!await existsForSelfTest(recoveryMarker)) throw new Error("corrupt workspace state did not create a persistent recovery marker");
    const recoveryMarkerValue = JSON.parse(await readFile(recoveryMarker, "utf8"));
    await writeFile(recoveryMarker, `${JSON.stringify({ ...recoveryMarkerValue, detectedAt: [recoveryMarkerValue.detectedAt] }, null, 2)}\n`, { mode: 0o600 });
    expectThrow(() => loadState(workspace, { stateDir: stateRoot }), "state recovery marker is invalid");
    await writeFile(recoveryMarker, `${JSON.stringify(recoveryMarkerValue, null, 2)}\n`, { mode: 0o600 });
    const backups = (await readdir(state.paths.profileDir)).filter(name => name.startsWith("state.json.corrupt-"));
    if (backups.length !== backupsBefore.length + 1) throw new Error("corrupt state recovery did not create exactly one new backup");
    const newestBackup = backups.find(name => !backupsBefore.includes(name));
    if (!newestBackup || await readFile(join(state.paths.profileDir, newestBackup), "utf8") !== "{not-json") {
      throw new Error("corrupt state backup did not preserve the original bytes");
    }
    expectThrow(() => loadState(workspace, { stateDir: stateRoot }), "workspace state recovery is required");
    const backupsAfterRetry = (await readdir(state.paths.profileDir)).filter(name => name.startsWith("state.json.corrupt-"));
    if (backupsAfterRetry.length !== backups.length) throw new Error("recovery-required retry created another corrupt backup");
    expectThrow(() => saveState({
      schemaVersion: state.schemaVersion, workspace: state.workspace, paths: state.paths, worker: {},
    }), "workspace state envelope");
    if (!await existsForSelfTest(recoveryMarker)) throw new Error("incomplete saveState input cleared the recovery-required marker");
    if (await existsForSelfTest(state.paths.statePath)) throw new Error("incomplete saveState input recreated state.json during recovery");
    await writeFile(state.paths.statePath, validStateBeforeCorruption, { mode: 0o600 });
    const restored = loadState(workspace, { stateDir: stateRoot });
    if (restored.policy.profile !== "full" || restored.worker.deviceIdentity?.keyId !== policyPersisted.worker.deviceIdentity?.keyId) {
      throw new Error("restored workspace state did not preserve policy or device identity");
    }
    if (await existsForSelfTest(recoveryMarker)) throw new Error("valid restored workspace state did not clear the recovery marker");
    await writeFile(join(stateRoot, "config.json"), "{invalid-config", { mode: 0o600 });
    const recoveredConfig = loadGlobalConfig(stateRoot);
    if (recoveredConfig.schemaVersion !== 1) throw new Error("corrupt global config did not recover to the current schema");
    const configBackups = (await readdir(stateRoot)).filter(name => /^config\.json\.corrupt-/.test(name));
    if (configBackups.length !== 1) throw new Error("corrupt global config did not create one bounded backup");


    const corruptWorkerRoot = await mkdtemp(join(tmpdir(), "mbm-worker-name-corrupt-"));
    const corruptWorkerWorkspace = await mkdtemp(join(tmpdir(), "mbm-worker-name-workspace-"));
    try {
      const corruptWorkerState = loadState(corruptWorkerWorkspace, { stateDir: corruptWorkerRoot });
      await writeFile(corruptWorkerState.paths.statePath, "not-json\n", { mode: 0o600 });
      await writeFile(join(corruptWorkerState.paths.profileDir, "daemon.lock"), `${JSON.stringify({
        pid: process.pid,
        token: "a".repeat(32),
        purpose: "daemon",
        workspace: corruptWorkerWorkspace,
        startedAt: new Date().toISOString(),
        processStartedAt: new Date(currentProcessStartTimeMs()).toISOString(),
        entryScript: "machine-mcp",
      })}\n`, { mode: 0o600 });
      const profileStates = knownProfileStates(corruptWorkerRoot);
      if (profileStates.length !== 1 || profileStates[0].workspace.path !== await realpath(corruptWorkerWorkspace)) {
        throw new Error("daemon-lock workspace recovery did not produce a non-mutating uninstall state");
      }
      if (await readFile(corruptWorkerState.paths.statePath, "utf8") !== "not-json\n") {
        throw new Error("profile discovery mutated corrupt state before Worker-name inspection");
      }
      expectThrow(() => knownWorkerNames(corruptWorkerRoot), "cannot determine deployed Worker");
      if (!await existsForSelfTest(corruptWorkerState.paths.statePath)) throw new Error("worker-name discovery removed unreadable state");
    } finally {
      await rm(corruptWorkerRoot, { recursive: true, force: true });
      await rm(corruptWorkerWorkspace, { recursive: true, force: true });
    }

    const readFailureRoot = await mkdtemp(join(tmpdir(), "mbm-state-read-failure-"));
    const readFailureWorkspace = await mkdtemp(join(tmpdir(), "mbm-state-read-workspace-"));
    try {
      const readFailureState = loadState(readFailureWorkspace, { stateDir: readFailureRoot });
      await writeFile(readFailureState.paths.statePath, "x".repeat(2 * 1024 * 1024 + 1), { mode: 0o600 });
      expectThrow(() => loadState(readFailureWorkspace, { stateDir: readFailureRoot }), "exceeds");
      const oversizedEntries = await readdir(readFailureState.paths.profileDir);
      if (oversizedEntries.some((name) => name.startsWith("state.json.corrupt-"))) throw new Error("oversized state was incorrectly classified as corrupt JSON");
      await writeFile(readFailureState.paths.statePath, Buffer.from([0xc3, 0x28]), { mode: 0o600 });
      expectThrow(() => loadState(readFailureWorkspace, { stateDir: readFailureRoot }), "not valid UTF-8");
      const encodingEntries = await readdir(readFailureState.paths.profileDir);
      if (encodingEntries.some((name) => name.startsWith("state.json.corrupt-"))) throw new Error("invalid UTF-8 state was incorrectly classified as corrupt JSON");
      if (process.platform !== "win32") {
        const outside = join(readFailureRoot, "outside-state.json");
        await writeFile(outside, "{}\n", { mode: 0o600 });
        await rm(readFailureState.paths.statePath, { force: true });
        await symlink(outside, readFailureState.paths.statePath);
        expectThrow(() => loadState(readFailureWorkspace, { stateDir: readFailureRoot }), "must not be a symbolic link");
        if (await readFile(outside, "utf8") !== "{}\n") throw new Error("state symlink read failure modified the target");
      }
    } finally {
      await rm(readFailureRoot, { recursive: true, force: true });
      await rm(readFailureWorkspace, { recursive: true, force: true });
    }
    const removalReadFailureRoot = await mkdtemp(join(tmpdir(), "mbm-removal-read-failure-"));
    const removalReadFailureWorkspace = await mkdtemp(join(tmpdir(), "mbm-removal-read-workspace-"));
    try {
      loadState(removalReadFailureWorkspace, { stateDir: removalReadFailureRoot });
      await writeFile(join(removalReadFailureRoot, "config.json"), "x".repeat(2 * 1024 * 1024 + 1), { mode: 0o600 });
      expectThrow(() => validateStateRootForRemoval(removalReadFailureRoot), "could not be verified before state removal");
      if (!(await stat(join(removalReadFailureRoot, ".machine-bridge-mcp-state"))).isFile()) {
        throw new Error("failed state-root validation modified the state root");
      }
    } finally {
      await rm(removalReadFailureRoot, { recursive: true, force: true });
      await rm(removalReadFailureWorkspace, { recursive: true, force: true });
    }

    await writeFile(join(stateRoot, "browser-bridge.json"), `${JSON.stringify({ token: "synthetic-browser-token-1234567890123456", port: 39393 })}\n`, { mode: 0o600 });
    await writeFile(join(stateRoot, "service-environment.json"), `${JSON.stringify({ schemaVersion: 1, environment: {} })}\n`, { mode: 0o600 });
    await writeFile(join(stateRoot, "service-launcher.cmd"), "@echo off\r\nexit /b 0\r\n", { mode: 0o600 });
    await mkdir(join(stateRoot, "toolchains"), { recursive: true });
    await mkdir(join(stateRoot, "release-channels", "runtimes"), { recursive: true });
    const syntheticWinRoot = "D:\\machine-bridge-state";
    const syntheticWinNativeRoot = "\\\\?\\D:\\machine-bridge-state";
    const syntheticWinNativeEntry = `${syntheticWinNativeRoot}\\release-channels\\runtimes\\v3.0.0-test\\bin\\machine-mcp.mjs`;
    if (!winPath.isAbsolute(winPath.relative(syntheticWinRoot, syntheticWinNativeEntry))) {
      throw new Error("Windows state-root fixture no longer demonstrates mixed realpath namespace containment failure");
    }
    if (winPath.isAbsolute(winPath.relative(syntheticWinNativeRoot, syntheticWinNativeEntry))) {
      throw new Error("Windows state-root fixture did not preserve same-namespace containment evidence");
    }
    const previousEntryScript = process.argv[1];
    try {
      process.argv[1] = join(stateRoot, "release-channels", "runtimes", "v3.0.0-test", "bin", "machine-mcp.mjs");
      expectThrow(() => validateStateRootForRemoval(stateRoot), "currently executing Machine Bridge CLI");
    } finally { process.argv[1] = previousEntryScript; }
    const safeRemoval = validateStateRootForRemoval(stateRoot);
    if (!safeRemoval.exists || safeRemoval.root !== state.paths.stateRoot) throw new Error("safe state root validation failed after corrupt config recovery");

    const obsoleteMarkerRoot = await mkdtemp(join(tmpdir(), "mbm-obsolete-marker-"));
    try {
      await writeFile(join(obsoleteMarkerRoot, ".machine-bridge-mcp-state"), `${JSON.stringify({ app: "machine-bridge-mcp", schema: 1 })}\n`, { mode: 0o600 });
      expectThrow(() => loadState(workspace, { stateDir: obsoleteMarkerRoot }), "schema is obsolete; preserve the state root");
    } finally {
      await rm(obsoleteMarkerRoot, { recursive: true, force: true });
    }

    const obsoleteProfileRoot = await mkdtemp(join(tmpdir(), "mbm-obsolete-profile-"));
    const obsoleteProfileWorkspace = await mkdtemp(join(tmpdir(), "mbm-obsolete-profile-workspace-"));
    try {
      const obsoleteState = loadState(obsoleteProfileWorkspace, { stateDir: obsoleteProfileRoot });
      await writeFile(obsoleteState.paths.statePath, `${JSON.stringify({
        schemaVersion: 5,
        workspace: obsoleteState.workspace,
        worker: {},
        policy: {},
        resources: {},
      }, null, 2)}\n`, { mode: 0o600 });
      expectThrow(() => loadState(obsoleteProfileWorkspace, { stateDir: obsoleteProfileRoot }), "schema is obsolete; preserve the state root");
    } finally {
      await rm(obsoleteProfileRoot, { recursive: true, force: true });
      await rm(obsoleteProfileWorkspace, { recursive: true, force: true });
    }

    const lookalike = await mkdtemp(join(tmpdir(), "mbm-lookalike-state-"));
    try {
      await import("node:fs/promises").then(({ mkdir }) => mkdir(join(lookalike, "profiles")));
      expectThrow(() => loadState(workspace, { stateDir: lookalike }), "must be empty");
    } finally {
      await rm(lookalike, { recursive: true, force: true }).catch(() => {});
    }

    const unrelated = await mkdtemp(join(tmpdir(), "mbm-unrelated-test-"));
    try {
      await writeFile(join(unrelated, "keep.txt"), "do not delete", "utf8");
      expectThrow(() => validateStateRootForRemoval(unrelated), "unrelated entries");
      if (!(await stat(join(unrelated, "keep.txt"))).isFile()) throw new Error("unsafe state root validation modified unrelated data");
    } finally {
      await rm(unrelated, { recursive: true, force: true }).catch(() => {});
    }
    if (process.platform !== "win32") {
      const marker = join(stateRoot, ".machine-bridge-mcp-state");
      const markerAlias = join(workspace, "state-marker.alias");
      try {
        await import("node:fs/promises").then(({ link }) => link(marker, markerAlias));
        expectThrow(() => validateStateRootForRemoval(stateRoot), "multiple hard links");
        if (!await existsForSelfTest(marker) || !await existsForSelfTest(markerAlias)) {
          throw new Error("state-root marker hard-link rejection modified deletion evidence");
        }
      } finally { await rm(markerAlias, { force: true }); }
    }
  } finally {
    try { removeStateRoot(stateRoot); } catch { await rm(stateRoot, { recursive: true, force: true }).catch(() => {}); }
    await rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
}


async function daemonTakeoverSelfTest() {
  const stateRoot = await mkdtemp(join(tmpdir(), "mbm-takeover-state-"));
  const workspace = await mkdtemp(join(tmpdir(), "mbm-takeover-workspace-"));
  const fixture = join(workspace, "daemon-fixture.mjs");
  const stateModuleUrl = new URL("../src/local/state/state.mjs", import.meta.url).href;
  await writeFile(fixture, `import { acquireDaemonLock, loadState } from ${JSON.stringify(stateModuleUrl)};
const args = process.argv.slice(2);
if (process.env.NODE_V8_COVERAGE) { process.stderr.write("daemon fixture inherited NODE_V8_COVERAGE"); process.exit(8); }
const value = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : ""; };
const workspace = value("--workspace") || process.env.MBM_FIXTURE_WORKSPACE;
const stateRoot = value("--state-dir") || process.env.MBM_FIXTURE_STATE_ROOT;
const metadata = { mode: args.includes("--foreground-lock") ? "foreground" : "service", version: "0.18.0" };
const state = loadState(workspace, { stateDir: stateRoot });
const lock = acquireDaemonLock(state, metadata);
if (!lock.acquired) process.exit(3);
process.on("SIGTERM", () => {
  if (args.includes("--ignore-term")) return;
  lock.release();
  process.exit(0);
});
process.on("exit", () => lock.release());
process.stdout.write("ready\\n");
setInterval(() => {}, 2 ** 31 - 1);
`, "utf8");

  const daemonFixtureSource = await readFile(fixture, "utf8");
  const sigtermHandlerIndex = daemonFixtureSource.indexOf('process.on("SIGTERM"');
  const exitHandlerIndex = daemonFixtureSource.indexOf('process.on("exit"');
  const readyPublishIndex = daemonFixtureSource.indexOf('process.stdout.write("ready\\n")');
  if (sigtermHandlerIndex < 0 || exitHandlerIndex < 0 || readyPublishIndex < 0
      || sigtermHandlerIndex >= readyPublishIndex || exitHandlerIndex >= readyPublishIndex) {
    throw new Error("daemon fixture readiness must be published only after SIGTERM/exit handlers are installed");
  }

  let child = null;
  try {
    const state = loadState(workspace, { stateDir: stateRoot });
    const daemonIdentityOptions = {
      processArgv: () => daemonFixtureArgv,
      inspectProcess(owner) {
        const pid = Number(owner?.pid);
        const alive = Boolean(child && pid === child.pid && isProcessAlive(pid));
        return { current: alive, alive, reason: alive ? "current_process" : "not_running" };
      },
    };
    child = await startDaemonFixture(fixture, workspace, stateRoot, ["--daemon-only"]);
    const serviceDaemon = inspectWorkspaceDaemon(state, daemonIdentityOptions);
    if (!serviceDaemon.alive || !serviceDaemon.verified_service_daemon || serviceDaemon.mode !== "service") {
      throw new Error("service daemon was not identified from current lock metadata");
    }
    const exactRuntimeDaemon = inspectWorkspaceDaemon(state, {
      ...daemonIdentityOptions,
      expectedVersion: "0.18.0",
      expectedEntryScript: fixture,
      expectedNodeExecutable: process.execPath,
      expectedNodeVersion: process.versions.node,
    });
    if (!exactRuntimeDaemon.verified_service_daemon) {
      throw new Error("service daemon rejected its exact version, entrypoint, or Node executable identity");
    }
    const wrongNodeDaemon = inspectWorkspaceDaemon(state, { ...daemonIdentityOptions, expectedNodeExecutable: fixture });
    if (wrongNodeDaemon.verified_service_daemon || wrongNodeDaemon.identity_reason !== "node_executable_mismatch") {
      throw new Error("service daemon accepted a mismatched Node executable identity");
    }
    const wrongNodeVersionDaemon = inspectWorkspaceDaemon(state, { ...daemonIdentityOptions, expectedNodeVersion: `${process.versions.node}-mismatch` });
    if (wrongNodeVersionDaemon.verified_service_daemon || wrongNodeVersionDaemon.identity_reason !== "node_version_mismatch") {
      throw new Error("service daemon accepted a mismatched Node runtime version");
    }
    const wrongVersionDaemon = inspectWorkspaceDaemon(state, { ...daemonIdentityOptions, expectedVersion: "0.18.1" });
    if (wrongVersionDaemon.verified_service_daemon || wrongVersionDaemon.identity_reason !== "version_mismatch") {
      throw new Error("service daemon accepted a mismatched expected version");
    }
    const wrongEntryDaemon = inspectWorkspaceDaemon(state, { ...daemonIdentityOptions, expectedEntryScript: process.execPath });
    if (wrongEntryDaemon.verified_service_daemon || wrongEntryDaemon.identity_reason !== "entrypoint_mismatch") {
      throw new Error("service daemon accepted a mismatched expected entrypoint");
    }
    if (!workspaceDaemonOwnsPlatformAutostart(serviceDaemon)) {
      throw new Error("verified workspace service daemon was not authorized for platform autostart takeover");
    }
    if (workspaceDaemonOwnsPlatformAutostart({ alive: true, verified_service_daemon: true, mode: "foreground" })
      || workspaceDaemonOwnsPlatformAutostart({ alive: true, verified_service_daemon: false, mode: "service" })
      || workspaceDaemonOwnsPlatformAutostart({ alive: false, verified_service_daemon: true, mode: "service" })) {
      throw new Error("unrelated or unverified daemon state was authorized to stop machine autostart");
    }

    const immediate = await acquireDaemonLockWithTakeover(state, {
      takeOverServiceOwner: false,
      ownerMetadata: { mode: "foreground", version: "0.11.1" },
      identityOptions: daemonIdentityOptions,
    });
    if (immediate.acquired) throw new Error("non-takeover lock attempt replaced a live service daemon");

    const messages = [];
    const foregroundLock = await acquireDaemonLockWithTakeover(state, {
      takeOverServiceOwner: true,
      timeoutMs: DAEMON_FIXTURE_TIMEOUT_MS,
      pollMs: 10,
      ownerMetadata: { mode: "foreground", version: "0.11.1" },
      logger: { info(message) { messages.push(message); }, warn(message) { messages.push(message); } },
      identityOptions: daemonIdentityOptions,
    });
    await waitForChildExit(child);
    child = null;
    if (!foregroundLock.acquired) throw new Error("foreground takeover did not acquire the service daemon lock");
    if (!messages.some((message) => message.includes("stopping detached background daemon"))
      || !messages.some((message) => message.includes("foreground startup is taking over"))) {
      throw new Error("foreground takeover did not report orphan termination and successful takeover");
    }
    if (messages.some((message) => /\bpid\s+\d+\b/i.test(message))) {
      throw new Error("default daemon takeover log exposed a process identifier");
    }
    const duplicate = acquireDaemonLock(state);
    if (duplicate.acquired || duplicate.owner?.mode !== "foreground" || duplicate.owner?.version !== "0.11.1") {
      throw new Error("foreground takeover lock metadata was not persisted");
    }
    foregroundLock.release();

    child = await startDaemonFixture(fixture, workspace, stateRoot, ["--daemon-only"], { implicitIdentity: true });
    const implicitService = inspectWorkspaceDaemon(state, daemonIdentityOptions);
    if (!implicitService.alive || !implicitService.verified_service_daemon || implicitService.identity_reason !== "implicit_service_command") {
      throw new Error("implicit daemon-only recovery process could not be verified for safe takeover");
    }
    if (!workspaceDaemonOwnsPlatformAutostart(implicitService)) {
      throw new Error("verified implicit workspace service was not authorized for platform takeover");
    }
    const implicitStop = await stopWorkspaceServiceDaemon(state, {
      timeoutMs: DAEMON_FIXTURE_TIMEOUT_MS,
      pollMs: 10,
      identityOptions: daemonIdentityOptions,
    });
    if (!implicitStop.ok || implicitStop.reason !== "stopped" || !implicitStop.verified_service_daemon) {
      throw new Error("implicit daemon-only recovery process could not be stopped safely");
    }
    await waitForChildExit(child);
    child = null;

    child = await startDaemonFixture(fixture, workspace, stateRoot, ["--daemon-only", "--workspace", workspace], { implicitIdentity: true });
    const partialIdentity = inspectWorkspaceDaemon(state, daemonIdentityOptions);
    if (!partialIdentity.alive || partialIdentity.verified_service_daemon || partialIdentity.identity_reason !== "command_mismatch") {
      throw new Error("daemon with only one explicit identity argument was accepted for takeover");
    }
    if (workspaceDaemonOwnsPlatformAutostart(partialIdentity)) {
      throw new Error("partially identified daemon was allowed to stop machine autostart");
    }
    child.kill("SIGTERM");
    await waitForChildExit(child);
    child = null;

    child = await startDaemonFixture(fixture, workspace, stateRoot, ["--foreground-lock"]);
    const foreground = inspectWorkspaceDaemon(state, daemonIdentityOptions);
    if (!foreground.alive || foreground.verified_service_daemon || foreground.identity_reason !== "foreground_daemon") {
      throw new Error("foreground daemon was misclassified as a service daemon");
    }
    const protectedLock = await acquireDaemonLockWithTakeover(state, {
      takeOverServiceOwner: true,
      timeoutMs: 100,
      pollMs: 5,
      ownerMetadata: { mode: "foreground", version: "0.11.1" },
      identityOptions: daemonIdentityOptions,
    });
    if (protectedLock.acquired || !isProcessAlive(child.pid)) throw new Error("foreground daemon was terminated during service takeover");
    child.kill("SIGTERM");
    await waitForChildExit(child);
    child = null;

    child = await startDaemonFixture(fixture, workspace, stateRoot, ["--daemon-only", "--ignore-term"]);
    const stopMessages = [];
    const stopResult = await stopWorkspaceServiceDaemon(state, {
      timeoutMs: DAEMON_FIXTURE_TIMEOUT_MS,
      forceAfterMs: 20,
      pollMs: 5,
      logger: { info(message) { stopMessages.push(message); }, warn(message) { stopMessages.push(message); } },
      identityOptions: daemonIdentityOptions,
    });
    if (!stopResult.ok || stopResult.reason !== "stopped" || !stopResult.verified_service_daemon || isProcessAlive(child.pid)) {
      throw new Error("verified unresponsive service daemon was not forcibly reclaimed after identity revalidation");
    }
    if (process.platform !== "win32" && (!stopResult.forced || !stopMessages.some((message) => message.includes("ignored graceful termination") && message.includes("forcing")))) {
      throw new Error("POSIX forced daemon reclamation was not reported or recorded");
    }
    await waitForChildExit(child);
    child = null;
    const stale = acquireDaemonLock(state, { mode: "foreground", version: "0.11.1" });
    if (!stale.acquired) throw new Error("dead service daemon lock was not reclaimable");
    stale.release();
  } finally {
    if (child && isProcessAlive(child.pid)) child.kill("SIGKILL");
    if (child) await waitForChildExit(child).catch(() => {});
    await rm(stateRoot, { recursive: true, force: true }).catch(() => {});
    await rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
}

async function fixtureLifecycleSelfTest() {
  const spawnFixture = (script) => spawn(process.execPath, ["-e", script], {
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    env: { ...process.env, NODE_V8_COVERAGE: "" },
  });
  const readyChild = spawnFixture('process.stdout.write("rea");setTimeout(()=>process.stdout.write("dy\\n"),25);setInterval(()=>{},1000)');
  try {
    await waitForFixtureReady(readyChild);
    if (readyChild.stdout.listenerCount("data") || readyChild.listenerCount("error") || readyChild.listenerCount("exit")) {
      throw new Error("ready fixture retained readiness listeners");
    }
  } finally { await stopFixtureChild(readyChild); }
  for (const [script, timeoutMs, expected] of [
    ['process.stdout.write("notready\\n");setInterval(()=>{},1000)', 100, "did not become ready"],
    ["process.exit(7)", 10_000, "exited before readiness (7)"],
  ]) {
    const child = spawnFixture(script);
    try {
      let failure;
      try { await waitForFixtureReady(child, { timeoutMs }); } catch (error) { failure = error; }
      if (!failure?.message.includes(expected)) throw new Error("fixture readiness accepted invalid or missing evidence");
      if (child.exitCode === null && child.signalCode === null) throw new Error("failed readiness retained its owned child");
      if (child.stdout.listenerCount("data") || child.listenerCount("error") || child.listenerCount("exit")) {
        throw new Error("failed fixture retained readiness or cleanup listeners");
      }
    } finally { await stopFixtureChild(child, 10_000, "SIGKILL"); }
  }
  const capturedChild = spawnFixture('process.stdout.write(Buffer.from([0xe4]));process.stdout.write(Buffer.from([0xb8,0xad]));process.stderr.write("owned-stderr");');
  const captured = await runFixtureChild(capturedChild);
  if (captured.code !== 0 || captured.stdout !== "中" || captured.stderr !== "owned-stderr") {
    throw new Error("fixture completion did not drain both output streams");
  }
  const alreadyClosed = await runFixtureChild(capturedChild, { timeoutMs: 100 });
  if (alreadyClosed.code !== 0) throw new Error("late fixture wait lost the observed exit");
  for (const fault of [new Error("owned preparation fault"), null]) {
    const child = spawnFixture("setInterval(()=>{},1000)");
    let caught = false;
    try { await runFixtureChild(child, { prepare: () => { throw fault; } }); }
    catch (error) { caught = error === fault; }
    if (!caught || child.exitCode === null && child.signalCode === null) {
      throw new Error("fixture preparation failure lost its cause or owned cleanup");
    }
  }
  for (const [script, expected, timeoutMs, prepare] of [
    ["setInterval(()=>{},1000)", "execution budget", 100],
    ['process.stdout.write("x".repeat(100000));setInterval(()=>{},1000)', "output budget", 10_000],
    ["setInterval(()=>{},1000)", "execution budget", 100, () => new Promise(() => {})],
    ["process.exit(0)", "execution budget", 100, () => new Promise(() => {})],
  ]) {
    const child = spawnFixture(script);
    let failure;
    try { await runFixtureChild(child, { timeoutMs, maxOutputBytes: 4096, prepare }); }
    catch (error) { failure = error; }
    if (!failure?.message.includes(expected) || child.exitCode === null && child.signalCode === null) {
      throw new Error("fixture execution exceeded a bound without owned cleanup");
    }
    if (child.stdout.listenerCount("data") || child.stderr.listenerCount("data")
        || child.listenerCount("error") || child.listenerCount("exit") || child.listenerCount("close")) {
      throw new Error("fixture completion retained listeners");
    }
  }
  const missingRoot = await mkdtemp(join(tmpdir(), "mbm-fixture-missing-"));
  try {
    const missingChild = spawn(join(missingRoot, "absent-executable"), [], { stdio: ["ignore", "pipe", "pipe"] });
    let spawnFailure;
    try { await waitForFixtureReady(missingChild); } catch (error) { spawnFailure = error; }
    if (spawnFailure?.code !== "ENOENT") throw new Error("fixture readiness replaced the original spawn failure");
    const missingRun = spawn(join(missingRoot, "absent-executable"), [], { stdio: ["ignore", "pipe", "pipe"] });
    let runFailure;
    try { await runFixtureChild(missingRun); } catch (error) { runFailure = error; }
    if (runFailure?.code !== "ENOENT") throw new Error("fixture completion replaced the original spawn failure");
  } finally { await rm(missingRoot, { recursive: true, force: true }); }
  if (process.platform !== "win32") {
    const ignoringChild = spawnFixture('process.on("SIGTERM",()=>{});process.stdout.write("ready\\n");setInterval(()=>{},1000)');
    try {
      await waitForFixtureReady(ignoringChild);
      await stopFixtureChild(ignoringChild, 100);
      if (ignoringChild.signalCode !== "SIGKILL") throw new Error("fixture cleanup did not force an unresponsive owned child");
    } finally { await stopFixtureChild(ignoringChild, 10_000, "SIGKILL"); }
  }
}

async function startDaemonFixture(fixture, workspace, stateRoot, extraArgs = [], options = {}) {
  const fixtureEnv = { ...process.env };
  // The fixture models daemon ownership, not coverage. Inheriting V8 coverage
  // delays process teardown and makes the lock-handoff assertion platform-timing dependent.
  fixtureEnv.NODE_V8_COVERAGE = "";
  if (options.implicitIdentity) {
    fixtureEnv.MBM_FIXTURE_WORKSPACE = workspace;
    fixtureEnv.MBM_FIXTURE_STATE_ROOT = stateRoot;
  }
  const childArgs = [
    fixture,
    "start",
    ...extraArgs,
    ...(options.implicitIdentity ? [] : ["--workspace", workspace, "--state-dir", stateRoot]),
  ];
  daemonFixtureArgv = [process.execPath, ...childArgs];
  const child = spawn(process.execPath, childArgs, {
    cwd: workspace,
    env: fixtureEnv,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  await waitForFixtureReady(child, { timeoutMs: DAEMON_FIXTURE_TIMEOUT_MS, label: "daemon" });
  return child;
}

function waitForChildExit(child, timeoutMs = DAEMON_FIXTURE_TIMEOUT_MS) {
  return waitForFixtureExit(child, timeoutMs);
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function activeDaemonPolicyMutationSelfTest() {
  const stateRoot = await mkdtemp(join(tmpdir(), "mbm-policy-lock-test-"));
  const workspaceRaw = await mkdtemp(join(tmpdir(), "mbm-policy-lock-workspace-"));
  const workspace = await realpath(workspaceRaw);
  try {
    const state = loadState(workspace, { stateDir: stateRoot });
    state.policy = resolvePolicy({ profile: "review" }, {});
    ensureWorkerSecrets(state, { rotateSecrets: true });
    saveState(state);
    const daemonLock = acquireDaemonLock(state);
    if (!daemonLock.acquired) throw new Error("policy mutation test could not acquire daemon lock");
    try {
      const entry = fileURLToPath(new URL("../bin/machine-mcp.mjs", import.meta.url));
      const idempotentServiceStart = spawnSync(process.execPath, [
        entry,
        "start",
        "--daemon-only",
        "--workspace", workspace,
        "--state-dir", stateRoot,
        "--log-level", "warn",
      ], {
        cwd: workspace,
        encoding: "utf8",
        timeout: CLI_FIXTURE_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
      if (idempotentServiceStart.error) throw idempotentServiceStart.error;
      if (idempotentServiceStart.status !== 0 || idempotentServiceStart.stdout !== "" || idempotentServiceStart.stderr !== "") {
        throw new Error(`idempotent daemon-only lock conflict was noisy or unsuccessful: ${idempotentServiceStart.stderr || idempotentServiceStart.stdout}`);
      }

      const child = spawnSync(process.execPath, [
        entry,
        "start",
        "--daemon-only",
        "--workspace", workspace,
        "--state-dir", stateRoot,
        "--profile", "full",
        "--json",
      ], {
        cwd: workspace,
        encoding: "utf8",
        timeout: CLI_FIXTURE_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
      if (child.error) throw child.error;
      if (child.status !== 0) throw new Error(`locked start failed unexpectedly: ${child.stderr || child.stdout}`);
      const output = JSON.parse(child.stdout.trim());
      if (output.requested_changes_applied !== false || !String(output.notice || "").includes("not applied")) {
        throw new Error("locked JSON start did not report that policy changes were rejected");
      }
      if (Object.prototype.hasOwnProperty.call(output.mcp || {}, "connection_password") || child.stdout.includes("account_admin_")) {
        throw new Error("JSON start exposed account administration credentials");
      }
      const unchanged = loadState(workspace, { stateDir: stateRoot });
      if (unchanged.policy.profile !== "review" || unchanged.policy.allowWrite || unchanged.policy.execMode !== "off") {
        throw new Error("active daemon lock allowed persisted policy mutation");
      }
    } finally {
      daemonLock.release();
    }
  } finally {
    await rm(stateRoot, { recursive: true, force: true }).catch(() => {});
    await rm(workspaceRaw, { recursive: true, force: true }).catch(() => {});
  }
}

async function clientConfigDefaultSelfTest() {
  const stateRoot = await mkdtemp(join(tmpdir(), "mbm-client-config-test-"));
  const workspaceRaw = await mkdtemp(join(tmpdir(), "mbm-client-config-workspace-"));
  const workspace = await realpath(workspaceRaw);
  try {
    const entry = fileURLToPath(new URL("../bin/machine-mcp.mjs", import.meta.url));
    const child = spawnSync(process.execPath, [
      entry,
      "client-config",
      "--client", "all",
      "--workspace", workspace,
      "--state-dir", stateRoot,
      "--json",
    ], {
      cwd: workspace,
      encoding: "utf8",
      timeout: CLI_FIXTURE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (child.error) throw child.error;
    if (child.status !== 0) throw new Error(`client-config failed: ${child.stderr || child.stdout}`);
    const output = JSON.parse(child.stdout.trim());
    if (output.profile !== "full") throw new Error("client-config did not default to full profile");
    const args = output.claude?.mcpServers?.["machine-bridge"]?.args || [];
    const profileIndex = args.indexOf("--profile");
    if (profileIndex < 0 || args[profileIndex + 1] !== "full") throw new Error("generated client config did not persist full profile");
  } finally {
    await rm(stateRoot, { recursive: true, force: true }).catch(() => {});
    await rm(workspaceRaw, { recursive: true, force: true }).catch(() => {});
  }
}

async function resourceCliSelfTest() {
  const stateRoot = await mkdtemp(join(tmpdir(), "mbm-resource-cli-state-"));
  const workspaceRaw = await mkdtemp(join(tmpdir(), "mbm-resource-cli-workspace-"));
  const resourceCoordinatorRoot = await mkdtemp(join(tmpdir(), "mbm-resource-cli-coordinator-"));
  const buildRoot = await mkdtemp(join(tmpdir(), "mbm-resource-cli-build-"));
  const workspace = await realpath(workspaceRaw);
  const previousResourceRoot = process.env.AGENT_RESOURCE_COORDINATOR_ROOT;
  const previousBuildRoot = process.env.AGENT_BUILD_ROOT;
  process.env.AGENT_RESOURCE_COORDINATOR_ROOT = resourceCoordinatorRoot;
  process.env.AGENT_BUILD_ROOT = buildRoot;
  const resourceCliEnv = { ...UNINSTRUMENTED_JOB_CLI_ENV,
    AGENT_RESOURCE_COORDINATOR_ROOT: process.env.AGENT_RESOURCE_COORDINATOR_ROOT, AGENT_BUILD_ROOT: process.env.AGENT_BUILD_ROOT };
  const resourceFile = join(workspace, "credential-file.txt");
  await writeFile(resourceFile, "local-value-not-returned", { mode: 0o600 });
  if (process.platform !== "win32") await chmod(resourceFile, 0o600);
  const entry = fileURLToPath(new URL("../bin/machine-mcp.mjs", import.meta.url));
  const phaseDeadline = Date.now() + RESOURCE_CLI_SELF_TEST_TIMEOUT_MS;
  try {
    const added = spawnSync(process.execPath, [entry, "resource", "add", "test-key", resourceFile, "--workspace", workspace, "--state-dir", stateRoot, "--json"], {
      encoding: "utf8", timeout: CLI_FIXTURE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (added.error) throw added.error;
    if (added.status !== 0) throw new Error(`resource add failed: ${added.stderr || added.stdout}`);
    const addedJson = JSON.parse(added.stdout);
    if (addedJson.contents_exposed !== false || addedJson.paths_exposed !== false || "path" in addedJson || "pathAliases" in addedJson || added.stdout.includes(resourceFile) || added.stdout.includes("local-value-not-returned")) {
      throw new Error("resource add exposed file contents or local path by default");
    }

    const status = spawnSync(process.execPath, [entry, "status", "--workspace", workspace, "--state-dir", stateRoot], {
      encoding: "utf8", timeout: CLI_FIXTURE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (status.error) throw status.error;
    if (status.status !== 0) throw new Error(`status after resource add failed: ${status.stderr || status.stdout}`);
    if (status.stdout.includes(resourceFile) || status.stdout.includes("pathAliases")) {
      throw new Error("status exposed a resource path alias");
    }

    const generatedKeyPath = join(workspace, "generated-operator-key");
    const generated = spawnSync(process.execPath, [entry, "resource", "generate-ssh-key", "generated-key", generatedKeyPath, "--workspace", workspace, "--state-dir", stateRoot, "--json"], {
      encoding: "utf8", timeout: CLI_FIXTURE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (generated.error) throw generated.error;
    if (generated.status !== 0) throw new Error(`SSH key resource generation failed: ${generated.stderr || generated.stdout}`);
    const generatedJson = JSON.parse(generated.stdout);
    if (!generatedJson.created || !generatedJson.registered || generatedJson.private_key_content_exposed !== false || !generatedJson.fingerprint || generatedJson.paths_exposed !== false || "private_key_path" in generatedJson || generated.stdout.includes(generatedKeyPath)) {
      throw new Error("SSH key generation result is incomplete or exposed private content/path by default");
    }
    if (!(await stat(generatedKeyPath)).isFile() || !(await stat(`${generatedKeyPath}.pub`)).isFile()) throw new Error("SSH key pair was not created");
    if (process.platform !== "win32" && ((await stat(generatedKeyPath)).mode & 0o777) !== 0o600) throw new Error("generated private key mode is not 0600");
    const generatedAgain = spawnSync(process.execPath, [entry, "resource", "generate-ssh-key", "generated-key", generatedKeyPath, "--workspace", workspace, "--state-dir", stateRoot, "--json"], {
      encoding: "utf8", timeout: CLI_FIXTURE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (generatedAgain.status !== 0 || JSON.parse(generatedAgain.stdout).created !== false) throw new Error("SSH key resource generation is not idempotent");

    const state = loadState(workspace, { stateDir: stateRoot });
    if (state.resources["test-key"]?.path !== resourceFile) throw new Error("resource add did not persist the canonical path");
    const manager = new ManagedJobManager({
      jobRoot: join(state.paths.profileDir, "jobs"),
      workspace,
      policy: { allowWrite: true, execMode: "direct", minimalEnv: false, unrestrictedPaths: true },
      resourceStatePath: state.paths.statePath,
    });
    if (manager.listResources().count !== 2) throw new Error("daemon-style resource reload did not read updated state");

    const listed = spawnSync(process.execPath, [entry, "resource", "list", "--workspace", workspace, "--state-dir", stateRoot, "--json"], {
      encoding: "utf8", timeout: CLI_FIXTURE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (listed.status !== 0) throw new Error(`resource list failed: ${listed.stderr || listed.stdout}`);
    const listedJson = JSON.parse(listed.stdout);
    if (!listedJson.resources?.["test-key"] || !listedJson.resources?.["generated-key"] || listedJson.paths_exposed !== false || listedJson.workspace !== "<local-workspace>" || "path" in listedJson.resources["test-key"] || listed.stdout.includes(resourceFile) || listed.stdout.includes(generatedKeyPath) || listed.stdout.includes("local-value-not-returned")) {
      throw new Error("resource list omitted an alias or exposed contents/paths by default");
    }
    const listedWithPaths = spawnSync(process.execPath, [entry, "resource", "list", "--show-paths", "--workspace", workspace, "--state-dir", stateRoot, "--json"], {
      encoding: "utf8", timeout: CLI_FIXTURE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const listedWithPathsJson = JSON.parse(listedWithPaths.stdout);
    if (listedWithPaths.status !== 0 || listedWithPathsJson.paths_exposed !== true || listedWithPathsJson.resources?.["test-key"]?.path !== resourceFile) {
      throw new Error("resource list did not honor explicit --show-paths");
    }

    const checked = spawnSync(process.execPath, [entry, "resource", "check", "test-key", "--workspace", workspace, "--state-dir", stateRoot, "--json"], {
      encoding: "utf8", timeout: CLI_FIXTURE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const checkedJson = JSON.parse(checked.stdout);
    if (checked.status !== 0 || checkedJson.contents_exposed !== false || checkedJson.paths_exposed !== false || "path" in checkedJson || checked.stdout.includes(resourceFile)) {
      throw new Error("resource check failed or exposed contents/path by default");
    }

    const jobs = spawnSync(process.execPath, [entry, "job", "list", "--workspace", workspace, "--state-dir", stateRoot, "--json"], {
      encoding: "utf8", timeout: MANAGED_JOB_CLI_FIXTURE_TIMEOUT_MS,
      env: resourceCliEnv,
      killSignal: "SIGKILL",
    });
    if (jobs.status !== 0 || !Array.isArray(JSON.parse(jobs.stdout).jobs)) throw new Error("local job list fallback failed");

    const approvedMarker = join(workspace, "approved-by-cli.txt");
    const stagedForCli = manager.stage({
      name: "CLI approval",
      steps: [{ argv: [process.execPath, "-e", MANAGED_JOB_MARKER_SCRIPT, approvedMarker, "cli-approved"], ...uninstrumentedJobStepEnv(), env_resources: { MBM_REVIEW_ONLY: "test-key" }, timeout_seconds: MANAGED_JOB_SUCCESS_TIMEOUT_SECONDS }],
    });
    const inspectedPlan = spawnSync(process.execPath, [entry, "job", "inspect", stagedForCli.job_id, "--workspace", workspace, "--state-dir", stateRoot, "--json"], {
      encoding: "utf8", timeout: MANAGED_JOB_CLI_FIXTURE_TIMEOUT_MS,
      env: resourceCliEnv,
      killSignal: "SIGKILL",
    });
    if (inspectedPlan.status !== 0) {
      throw new Error(`local job inspect failed: ${spawnSyncDiagnostics(inspectedPlan)}`);
    }
    const inspectionJson = JSON.parse(inspectedPlan.stdout);
    const reviewedResource = inspectionJson.review_plan?.resources?.["test-key"];
    if (!inspectionJson.review_plan || !reviewedResource || "path" in reviewedResource || "sha256" in reviewedResource || JSON.stringify(inspectionJson).includes(resourceFile)) {
      throw new Error("local plan inspection omitted the plan or exposed a resource source path/hash");
    }
    const removedApproval = spawnSync(process.execPath, [entry, "job", "approve", stagedForCli.job_id, "--workspace", workspace, "--state-dir", stateRoot, "--json", "--yes"], {
      encoding: "utf8", timeout: MANAGED_JOB_CLI_FIXTURE_TIMEOUT_MS,
      env: resourceCliEnv,
      killSignal: "SIGKILL",
    });
    if (removedApproval.status === 0 || !String(removedApproval.stderr).includes("Unknown job action")) {
      throw new Error(`removed terminal job approval remained usable: ${removedApproval.stderr || removedApproval.stdout}`);
    }
    if (await existsForSelfTest(approvedMarker)) throw new Error("rejected terminal job approval executed a staged plan");
    const cancelledReviewedPlan = manager.cancel({ job_id: stagedForCli.job_id });
    if (cancelledReviewedPlan.status !== "cancelled_before_start") {
      throw new Error("reviewed staged plan did not cancel without execution");
    }

    assertManagedJobProbeIsLight([process.execPath, "--version"]);
    const trustedStarted = manager.start({
      name: "Trusted direct start",
      steps: [{ argv: [process.execPath, "--version"], ...uninstrumentedJobStepEnv(), env_resources: { MBM_REVIEW_ONLY: "test-key" }, timeout_seconds: MANAGED_JOB_SUCCESS_TIMEOUT_SECONDS }],
    });
    if (trustedStarted.status !== "queued") throw new Error("trusted direct managed-job start was not queued");
    const trustedResult = await waitForSelfTestJob(manager, trustedStarted.job_id, phaseDeadline, "trusted direct managed-job start");
    if (trustedResult.status !== "succeeded" || trustedResult.result?.steps?.[0]?.code !== 0) {
      throw new Error("trusted direct managed-job start did not execute the deterministic runtime probe");
    }

    const planFile = join(workspace, "managed-plan.json");
    await writeFile(planFile, JSON.stringify({
      name: "local CLI fallback",
      steps: [{ argv: [process.execPath, "--version"], ...uninstrumentedJobStepEnv(), timeout_seconds: MANAGED_JOB_SUCCESS_TIMEOUT_SECONDS }],
    }), "utf8");
    if (process.platform !== "win32") {
      const linkedPlan = join(workspace, "linked-plan.json");
      await symlink(planFile, linkedPlan);
      const linked = spawnSync(process.execPath, [entry, "job", "submit", linkedPlan, "--workspace", workspace, "--state-dir", stateRoot, "--json"], {
        encoding: "utf8", timeout: MANAGED_JOB_CLI_FIXTURE_TIMEOUT_MS,
      env: resourceCliEnv,
        killSignal: "SIGKILL",
      });
      if (linked.status === 0 || !String(linked.stderr).includes("must not be a symbolic link")) {
        throw new Error("local job submit accepted a symbolic-link plan file");
      }
    }
    assertManagedJobProbeIsLight([process.execPath, "--version"], resourceCliEnv);
    const submitted = spawnSync(process.execPath, [entry, "job", "submit", planFile, "--workspace", workspace, "--state-dir", stateRoot, "--json"], {
      encoding: "utf8", timeout: MANAGED_JOB_CLI_FIXTURE_TIMEOUT_MS,
      env: resourceCliEnv,
      killSignal: "SIGKILL",
    });
    if (submitted.status !== 0) throw new Error(`local job submit failed: ${submitted.stderr || submitted.stdout}`);
    const submittedId = JSON.parse(submitted.stdout).job_id;
    const submittedResult = await waitForSelfTestJob(manager, submittedId, phaseDeadline, "local CLI fallback job");
    const read = spawnSync(process.execPath, [entry, "job", "read", submittedId, "--workspace", workspace, "--state-dir", stateRoot, "--json"], {
      encoding: "utf8",
      timeout: remainingSelfTestBudget(phaseDeadline, "local CLI job read", MANAGED_JOB_CLI_FIXTURE_TIMEOUT_MS),
      env: resourceCliEnv,
      killSignal: "SIGKILL",
    });
    if (read.error) throw read.error;
    if (read.status !== 0) throw new Error(`local job read failed: ${read.stderr || read.stdout}`);
    const submittedRead = JSON.parse(read.stdout);
    if (submittedResult.status !== "succeeded" || submittedResult.result?.steps?.[0]?.code !== 0
        || submittedRead.status !== "succeeded" || submittedRead.result?.steps?.[0]?.code !== 0) {
      const currentState = loadState(workspace, { stateDir: stateRoot });
      const jobDir = join(currentState.paths.profileDir, "jobs", submittedId);
      const diagnostics = {};
      for (const name of ["status.json", "result.json", "runner.out.log", "runner.err.log"]) {
        try { diagnostics[name] = await readFile(join(jobDir, name), "utf8"); } catch {}
      }
      throw new Error(`local CLI fallback job did not complete: ${submittedRead.status}; diagnostics=${JSON.stringify(diagnostics)}`);
    }

    const uninstallBlocker = manager.stage({
      name: "block uninstall while managed state requires inspection",
      steps: [{ argv: [process.execPath, "--version"], timeout_seconds: 60 }],
    });
    const uninstallBlockerDir = join(manager.jobRoot, uninstallBlocker.job_id);
    const uninstallBlockerStatusPath = join(uninstallBlockerDir, "status.json");
    const uninstallBlockerStatus = JSON.parse(await readFile(uninstallBlockerStatusPath, "utf8"));
    await writeFile(uninstallBlockerStatusPath, `${JSON.stringify({
      ...uninstallBlockerStatus,
      status: "queued",
      approval: "mcp",
      cleanup_guarantee: "best-effort-finally-and-recovery",
      updated_at: new Date().toISOString(),
    }, null, 2)}\n`, { mode: 0o600 });
    const retiredSource = join(manager.jobRoot, `job_${"Y".repeat(24)}`);
    await mkdir(retiredSource, { mode: 0o700 });
    const retiredInfo = await stat(retiredSource, { bigint: true });
    const retiredPath = join(manager.jobRoot, `retired_job_${"Q".repeat(24)}_d${retiredInfo.dev}_i${retiredInfo.ino}`);
    await rename(retiredSource, retiredPath);
    let uninstallBlockedText = "";
    try { assertNoActiveJobsForUninstall(stateRoot); }
    catch (error) { uninstallBlockedText = String(error?.message || error); }
    if (!uninstallBlockedText.includes("refusing to uninstall while managed-job state")
        || !uninstallBlockedText.includes("inspect with machine-mcp job list/read")) {
      throw new Error(`uninstall preflight did not refuse an active managed job: ${uninstallBlockedText}`);
    }
    if (await existsForSelfTest(retiredPath)) throw new Error("uninstall preflight did not reclaim an exact retired managed-job generation before inventory");
    await rm(uninstallBlockerDir, { recursive: true, force: true });

    const corruptRetiredPath = join(manager.jobRoot, `retired_job_${"Z".repeat(24)}_d0_i0`);
    await mkdir(corruptRetiredPath, { mode: 0o700 });
    let corruptRetiredText = "";
    try { assertNoActiveJobsForUninstall(stateRoot); }
    catch (error) { corruptRetiredText = String(error?.message || error); }
    if (!corruptRetiredText.includes("retired-managed-job:unreadable")
        || !corruptRetiredText.includes("owner-only state root")
        || corruptRetiredText.includes("_d0_i0")) {
      throw new Error(`uninstall preflight did not retain a privacy-bounded inconsistent retired managed-job generation: ${corruptRetiredText}`);
    }
    if (!(await existsForSelfTest(corruptRetiredPath))) throw new Error("uninstall preflight removed an inconsistent retired managed-job generation");
    await rm(corruptRetiredPath, { recursive: true, force: true });

    const removed = spawnSync(process.execPath, [entry, "resource", "remove", "test-key", "--workspace", workspace, "--state-dir", stateRoot, "--json"], {
      encoding: "utf8", timeout: CLI_FIXTURE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (removed.status !== 0 || JSON.parse(removed.stdout).removed !== true) throw new Error("resource remove failed");
    const resourcesAfterRemoval = manager.listResources();
    if (resourcesAfterRemoval.count !== 1 || resourcesAfterRemoval.resources[0]?.name !== "generated-key") {
      throw new Error("resource removal affected the wrong alias or was not visible without restart");
    }
  } finally {
    if (previousResourceRoot === undefined) delete process.env.AGENT_RESOURCE_COORDINATOR_ROOT;
    else process.env.AGENT_RESOURCE_COORDINATOR_ROOT = previousResourceRoot;
    if (previousBuildRoot === undefined) delete process.env.AGENT_BUILD_ROOT;
    else process.env.AGENT_BUILD_ROOT = previousBuildRoot;
    await rm(stateRoot, { recursive: true, force: true }).catch(() => {});
    await rm(workspaceRaw, { recursive: true, force: true }).catch(() => {});
    await rm(resourceCoordinatorRoot, { recursive: true, force: true }).catch(() => {});
    await rm(buildRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function cliSelfTest() {
  if (runtimeStartRequiresMachineServiceLock({ daemonOnly: true })) {
    throw new Error("daemon-only service child would self-block on the machine-service transaction lock");
  }
  if (!runtimeStartRequiresMachineServiceLock({ daemonOnly: false })
      || !runtimeStartRequiresMachineServiceLock({})) {
    throw new Error("foreground runtime takeover lost machine-service serialization");
  }
  let runtimeLockCalls = 0;
  const skippedRuntimeLock = await acquireRuntimeStartServiceLock(
    { daemonOnly: true },
    async () => { runtimeLockCalls += 1; throw new Error("daemon-only lock acquirer must not run"); },
  );
  if (skippedRuntimeLock !== null || runtimeLockCalls !== 0) {
    throw new Error("daemon-only runtime start did not skip the machine-service lock");
  }
  const acquiredRuntimeLock = await acquireRuntimeStartServiceLock(
    { daemonOnly: false },
    async (options) => {
      runtimeLockCalls += 1;
      if (options.operation !== "runtime-start") throw new Error("runtime start lock operation label drifted");
      return { acquired: true, release() {} };
    },
    {},
  );
  if (!acquiredRuntimeLock?.acquired || runtimeLockCalls !== 1) {
    throw new Error("foreground runtime start did not acquire the machine-service lock exactly once");
  }
  await expectReject(
    acquireRuntimeStartServiceLock({}, async () => ({ acquired: false, release() {} })),
    "could not be acquired for runtime start",
  );
  await expectReject(acquireRuntimeStartServiceLock({}, null), "requires a machine-service lock acquirer");
  const autostartEvents = [];
  await installAutostartBestEffort({
    workspace: "/synthetic-workspace", stateRoot: "/synthetic-state", entryScript: "/synthetic-entry.mjs",
    logger: {
      info(message) { autostartEvents.push(`info:${message}`); },
      warn(message) { autostartEvents.push(`warn:${message}`); },
    },
  }, {
    acquireServiceLock: async (options) => {
      autostartEvents.push(`lock:${options.operation}`);
      return { acquired: true, release() { autostartEvents.push("lock:release"); } };
    },
    installAutostart: async () => { autostartEvents.push("install"); return { ok: true, provider: "test" }; },
    structuredLogger: () => ({}),
  });
  if (autostartEvents.join("|") !== "lock:runtime-start-autostart|install|info:Autostart installed for future logins|lock:release") {
    throw new Error(`automatic autostart install lost machine-service lock ordering: ${autostartEvents.join("|")}`);
  }
  let blockedAutostartInstalls = 0;
  const blockedAutostartWarnings = [];
  await installAutostartBestEffort({
    workspace: "/synthetic-workspace", stateRoot: "/synthetic-state", entryScript: "/synthetic-entry.mjs",
    logger: { info() {}, warn(message) { blockedAutostartWarnings.push(message); } },
  }, {
    acquireServiceLock: async () => ({ acquired: false, release() { throw new Error("unacquired lock must not release"); } }),
    installAutostart: async () => { blockedAutostartInstalls += 1; return { ok: true }; },
    structuredLogger: () => ({}),
  });
  if (blockedAutostartInstalls !== 0 || blockedAutostartWarnings.at(-1) !== "Autostart installation skipped") {
    throw new Error("automatic autostart installation mutated the provider without the machine-service lock");
  }
  const primary = new Error("runtime failed");
  if (await cleanupRuntimeStartFailure(primary, { async stop() {} }, { release() {} }) !== primary) {
    throw new Error("successful runtime cleanup replaced the primary startup error");
  }
  const stopFailure = new Error("runtime stop failed");
  for (const stop of [
    () => { throw stopFailure; },
    async () => { await Promise.resolve(); throw stopFailure; },
  ]) {
    let released = false;
    const failure = await cleanupRuntimeStartFailure(primary, { stop }, { release() { released = true; } });
    if (!(failure instanceof AggregateError) || failure.errors?.length !== 2
        || failure.errors[0] !== primary || failure.errors[1] !== stopFailure || released) {
      throw new Error("failed runtime shutdown lost its error or released daemon ownership");
    }
  }
  const lockFailure = new Error("daemon lock release failed");
  const cleanupFailure = await cleanupRuntimeStartFailure(
    primary, { async stop() {} }, { release() { throw lockFailure; } },
  );
  if (!(cleanupFailure instanceof AggregateError) || cleanupFailure.errors?.length !== 2
      || cleanupFailure.errors[0] !== primary || cleanupFailure.errors[1] !== lockFailure) {
    throw new Error("runtime startup cleanup did not preserve the primary and lock cleanup errors");
  }
  let finishStop;
  let ownershipReleased = false;
  const stopping = new Promise((resolve) => { finishStop = resolve; });
  const pendingCleanup = cleanupRuntimeStartFailure(primary,
    { stop: () => stopping }, { release() { ownershipReleased = true; } });
  await Promise.resolve();
  if (ownershipReleased) throw new Error("startup failure released ownership before asynchronous shutdown settled");
  finishStop();
  if (await pendingCleanup !== primary || !ownershipReleased) throw new Error("settled startup cleanup did not release ownership");
  const parsed = parseArgs(["--no-write", "/tmp/example", "--unrestricted-paths=false", "--worker-name", "mbm-test"]);
  if (parsed.noWrite !== true || parsed._[0] !== "/tmp/example") throw new Error("boolean option consumed positional workspace");
  if (parsed.unrestrictedPaths !== false || parsed.workerName !== "mbm-test") throw new Error("CLI option parsing failed");
  expectThrow(() => parseArgs(["--unknown-option"]), "Unknown option");
  expectThrow(() => parseArgs(["--api"]), "Unknown option");
  expectThrow(() => parseArgs(["--workspace"]), "requires a value");
  expectThrow(() => parseArgs(["--quiet", "--quiet"]), "Duplicate option");
  expectThrow(() => parseArgs(["--quiet=maybe"]), "expects true or false");
  expectThrow(() => validatePositionals("start", { _: ["one", "two"] }), "at most one positional");
  expectThrow(() => validatePositionals("start", { _: ["one"], workspace: "two" }), "both positionally");
  expectThrow(() => validatePositionals("uninstall", { _: ["unexpected"] }), "does not accept positional");
  expectThrow(() => validateCommandOptions("uninstall", { _: [], workspace: "/tmp/project" }), "not valid for uninstall");
  expectThrow(() => validateCommandOptions("doctor", { _: [], fullEnv: true }), "not valid for doctor");
  validateCommandOptions("full-test", { _: [], workspace: "/tmp/project", json: true });
  validateCommandOptions("start", { _: [], unrestrictedPaths: true, noExec: true, logLevel: "warn" });
  validateCommandOptions("activate", { _: [], unrestrictedPaths: true, noExec: true, json: true });
  validateLoggingOptions({ logLevel: "warn" });
  expectThrow(() => validateLoggingOptions({ logLevel: "trace" }), "log level must be");
  expectThrow(() => validateLoggingOptions({ quiet: true, verbose: true }), "cannot be used together");
  expectThrow(() => validateLoggingOptions({ logLevel: "warn", verbose: true }), "cannot be combined");
  validateCommandOptions("stdio", { _: [], profile: "agent", execMode: "direct" });
  validateCommandOptions("client-config", { _: [], client: "cursor", profile: "review" });
  validateCommandOptions("resource", { _: ["add", "key", "/tmp/key"], allowInsecurePermissions: true, showPaths: true, json: true });
  validateCommandOptions("job", { _: ["read", "job_abcdefghijklmnopqrstuvwxyz"], json: true });
  expectThrow(() => validateCommandOptions("rotate-secrets", { _: [], workerName: "mbm-test" }), "not valid for rotate-secrets");
  validatePositionals("workspace", { _: ["set", "/tmp/project"] });
  validatePositionals("service", { _: ["install", "/tmp/project"] });
  validatePositionals("stdio", { _: ["/tmp/project"] });
  validatePositionals("client-config", { _: ["codex"] });
  validatePositionals("resource", { _: ["add", "test-key", "/tmp/key"] });
  validatePositionals("resource", { _: ["generate-ssh-key", "test-key", "/tmp/key"] });
  validatePositionals("account", { _: ["clients"] });
  validatePositionals("account", { _: ["revoke-client", `mcp_client_${"a".repeat(43)}`] });
  validatePositionals("full-test", { _: ["/tmp/project"] });
  validatePositionals("job", { _: ["read", "job_abcdefghijklmnopqrstuvwxyz"] });
  validatePositionals("job", { _: ["submit", "/tmp/plan.json"] });
  validatePositionals("job", { _: ["approve", "job_abcdefghijklmnopqrstuvwxyz"] });
  validatePositionals("job", { _: ["inspect", "job_abcdefghijklmnopqrstuvwxyz"] });
  expectThrow(() => validatePositionals("resource", { _: ["add", "name", "path", "extra"] }), "too many positional");

  if (isSupportedNodeVersion("25.9.0") || !isSupportedNodeVersion("26.0.0") || !isSupportedNodeVersion("v27.1.0") || isSupportedNodeVersion("invalid") || isSupportedNodeVersion("")) {
    throw new Error("Node runtime baseline predicate is incorrect");
  }
  if (isSupportedNpmVersion("11.9.9") || !isSupportedNpmVersion("12.0.0") || !isSupportedNpmVersion("v13.1.0") || isSupportedNpmVersion("invalid") || isSupportedNpmVersion("")) {
    throw new Error("npm runtime baseline predicate is incorrect");
  }
  if (!isIdempotentDaemonOnlyStart({ daemonOnly: true })
      || isIdempotentDaemonOnlyStart({ daemonOnly: false })
      || isIdempotentDaemonOnlyStart({ daemonOnly: true, forceWorker: true })
      || isIdempotentDaemonOnlyStart({ daemonOnly: true, workerName: "mbm-test" })) {
    throw new Error("daemon-only idempotency predicate is incorrect");
  }
  for (const flag of ["noWrite", "noExec", "fullEnv", "unrestrictedPaths", "absolutePaths", "forceWorker", "rotateSecrets"]) {
    const explicit = parseArgs(["--daemon-only", `--${flag.replace(/[A-Z]/g, (character) => "-" + character.toLowerCase())}=false`]);
    if (isIdempotentDaemonOnlyStart(explicit)) throw new Error("explicit false override was silently reported as an idempotent daemon-only no-op");
  }
  const windowsNpm = npmVersionCommand("win32", "C:\\Windows\\System32\\cmd.exe");
  const windowsDefaultNpm = npmVersionCommand("win32", "");
  const posixNpm = npmVersionCommand("linux");
  if (windowsNpm.file !== "C:\\Windows\\System32\\cmd.exe" || windowsNpm.args.join("|") !== "/d|/s|/c|npm --version"
      || windowsDefaultNpm.file !== "cmd.exe" || windowsDefaultNpm.args.join("|") !== "/d|/s|/c|npm --version"
      || posixNpm.file !== "npm" || posixNpm.args.join("|") !== "--version") {
    throw new Error("npm version command is not cross-platform safe");
  }
  if (workerHealthUserReason("version_mismatch:0.1.0!=0.2.0") !== "deployed version does not match the local package" || workerHealthUserReason("network_error") !== "network request failed") {
    throw new Error("Worker health user-facing reason mapping is incorrect");
  }

  const defaultPolicy = resolvePolicy({}, {});
  if (
    defaultPolicy.profile !== "full" ||
    !defaultPolicy.allowWrite ||
    defaultPolicy.execMode !== "shell" ||
    !defaultPolicy.unrestrictedPaths ||
    defaultPolicy.minimalEnv ||
    !defaultPolicy.exposeAbsolutePaths ||
    defaultPolicy.origin !== "default"
  ) {
    throw new Error("new-workspace default policy is not maximum-permission full mode");
  }
  assertCanonicalFullPolicy(defaultPolicy);
  if (toolsForPolicy(defaultPolicy).length !== allToolNames().length) throw new Error("canonical full policy does not expose every tool");
  const review = resolvePolicy({ profile: "review" }, {});
  expectThrow(() => resolvePolicy({}, {
    profile: "full", origin: "explicit", revision: 4, allowWrite: true, execMode: "shell",
    unrestrictedPaths: true, minimalEnv: false, exposeAbsolutePaths: true,
  }), "schema is obsolete");
  expectThrow(() => resolvePolicy({}, {
    profile: "review", allowWrite: false, execMode: "off",
    unrestrictedPaths: false, minimalEnv: true, exposeAbsolutePaths: false,
  }), "schema is obsolete");
  const persistedReview = resolvePolicy({}, {
    profile: "review", origin: "explicit", revision: 5, allowWrite: false, execMode: "off",
    unrestrictedPaths: false, minimalEnv: true, exposeAbsolutePaths: false,
  });
  if (persistedReview.profile !== "review" || persistedReview.origin !== "explicit" || persistedReview.allowWrite) {
    throw new Error("current explicit policy was not preserved");
  }
  const agent = resolvePolicy({ profile: "agent" }, {});
  if (!agent.allowWrite || agent.execMode !== "direct") throw new Error("agent profile is incorrect");
  const restrictedAgent = resolvePolicy({ profile: "agent", noExec: true, absolutePaths: true }, {});
  if (restrictedAgent.profile !== "custom" || restrictedAgent.execMode !== "off" || restrictedAgent.exposeAbsolutePaths !== true) throw new Error("policy overrides are incorrect");
  expectThrow(() => resolvePolicy({ profile: "unsafe" }, {}), "--profile must be one of");
  expectThrow(() => resolvePolicy({ execMode: "maybe" }, {}), "--exec-mode must be");

  const defaultNames = new Set(toolsForPolicy(defaultPolicy).map((tool) => tool.name));
  if (!defaultNames.has("write_file") || !defaultNames.has("run_process") || !defaultNames.has("exec_command") || !defaultNames.has("stage_job") || !defaultNames.has("start_job") || !defaultNames.has("diagnose_runtime")) throw new Error("default full profile omits maximum tool capabilities");
  const reviewNames = new Set(toolsForPolicy(review).map((tool) => tool.name));
  if (reviewNames.has("write_file") || reviewNames.has("run_process") || reviewNames.has("exec_command")) throw new Error("review profile exposes mutation tools");
  const agentNames = new Set(toolsForPolicy(agent).map((tool) => tool.name));
  if (!agentNames.has("apply_patch") || !agentNames.has("run_process") || !agentNames.has("start_job") || agentNames.has("exec_command")) throw new Error("agent profile tool inventory is incorrect");
  if (MCP_PROTOCOL_VERSION !== "2026-07-28") throw new Error("primary MCP protocol version drifted");
}

function logSelfTest() {
  const syntheticAccessToken = ["mcp", "at", "A".repeat(43)].join("_");
  const syntheticAccountPassword = ["account", "password", "P".repeat(43)].join("_");
  const rendered = formatFields({
    token: syntheticAccessToken,
    nested: { password: "secret", message: `${syntheticAccountPassword}\nforged` },
    authorization: "Bearer abcdefghijklmnopqrstuvwxyz",
  });
  if (rendered.includes(syntheticAccessToken) || rendered.includes(syntheticAccountPassword) || rendered.includes("Bearer abcdef")) {
    throw new Error("structured log secret redaction failed");
  }
  if (rendered.includes("\nforged")) throw new Error("structured log newline injection was not escaped");
  if (sanitizeLogText("ok\n[error] forged").includes("\n[error]")) throw new Error("log message newline injection was not escaped");
  if (sanitizeLogText("x".repeat(10_000)).length > 2048) throw new Error("log message length was not bounded");
  const privateHome = process.env.HOME || process.env.USERPROFILE || "/home/test-user";
  const privateFields = formatFields({ workspace: `${privateHome}/private-workspace`, cwd: `${privateHome}/private-workspace/subdir`, ordinary: "visible" });
  if (privateFields.includes(privateHome) || !privateFields.includes("<local-path>") || !privateFields.includes("visible")) {
    throw new Error("structured log local-path redaction failed");
  }
  const prototypeFields = formatFields(JSON.parse('{"__proto__":{"token":"must-not-leak","ordinary":"visible"},"constructor":"ordinary-constructor"}'));
  if (!prototypeFields.includes('"__proto__"') || !prototypeFields.includes('"token":"<redacted>"')
      || prototypeFields.includes("must-not-leak") || !prototypeFields.includes("ordinary-constructor")) {
    throw new Error("structured log prototype-shaped fields were not preserved as sanitized ordinary data");
  }
  const syntheticAwsKey = `AK${"IA"}${"A".repeat(16)}`;
  const syntheticNpmToken = ["npm", "A".repeat(36)].join("_");
  const syntheticSlackToken = ["xoxb", "1234567890", "ABCDEFGHIJK"].join("-");
  const syntheticGoogleKey = ["AI", "za", "A".repeat(35)].join("");
  const syntheticJwt = ["eyJ" + "A".repeat(12), "B".repeat(12), "C".repeat(12)].join(".");
  const syntheticCredentialUrl = ["https://operator", "private-value@host.example/path"].join(":");
  if (classifyOperationalError(new Error("Unexpected server response: 401")) !== "execution_failed") {
    throw new Error("untyped operational errors were classified from message text");
  }
  const sensitiveText = sanitizeLogText(`contact person@example.com at ${privateHome}/project ${syntheticAwsKey} ${syntheticNpmToken} ${syntheticSlackToken} ${syntheticGoogleKey} ${syntheticJwt} ${syntheticCredentialUrl} abc\u202Etxt`);
  for (const secret of ["person@example.com", privateHome, syntheticAwsKey, syntheticNpmToken, syntheticSlackToken, syntheticGoogleKey, syntheticJwt, syntheticCredentialUrl, "\u202E"]) {
    if (sensitiveText.includes(secret)) throw new Error("free-form log privacy redaction failed");
  }
  const hostileFields = {};
  Object.defineProperty(hostileFields, "broken", { enumerable: true, get() { throw new Error("getter failed"); } });
  if (!formatFields(hostileFields).includes("fields_unavailable")) throw new Error("logging failed closed on hostile structured fields");
  const unprintable = { toString() { throw new Error("toString failed"); } };
  if (sanitizeLogText(unprintable) !== "<unprintable>") throw new Error("logging failed on an unprintable message");
  const oversizedFields = formatFields(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`field_${i}`, "x".repeat(20_000)])));
  if (oversizedFields.length > 4500 || !oversizedFields.includes("fields_truncated")) throw new Error("structured log fields were not bounded");
}

async function serviceSelfTest() {
  if (launchdServiceTarget(501) !== "gui/501/dev.machine-bridge-mcp.daemon") {
    throw new Error("launchd service target did not use the loaded label form");
  }
  expectThrow(() => launchdServiceTarget("invalid"), "numeric user id");
  const stateRoot = await mkdtemp(join(tmpdir(), "mbm-service-test-"));
  try {
    const logs = join(stateRoot, "logs");
    await writeFile(join(stateRoot, "placeholder"), "", "utf8");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(logs, { recursive: true }));
    const file = join(logs, "daemon.err.log");
    await writeFile(join(logs, ".log-schema"), "4\n", "utf8");
    await writeFile(file, `${"discarded-line\n".repeat(300)}kept-unicode-日志\nlast-line\n`, "utf8");
    trimAutostartLogs(stateRoot, { maxBytes: 2048, keepBytes: 1024 });
    const trimmed = await readFile(file, "utf8");
    if ((await stat(file)).size > 1024 || trimmed.startsWith("�") || !trimmed.endsWith("last-line\n")) {
      throw new Error("autostart log tail trimming was not line/UTF-8 safe");
    }
    if (process.platform !== "win32") {
      const outsideTarget = join(stateRoot, "outside-log-target");
      const linkedLog = join(logs, "daemon.out.log");
      await writeFile(outsideTarget, "must-remain-unchanged", "utf8");
      await rm(linkedLog, { force: true });
      try {
        await symlink(outsideTarget, linkedLog);
        expectThrow(() => trimAutostartLogs(stateRoot, { maxBytes: 1024, keepBytes: 1024 }), "symbolic link");
        if (await readFile(outsideTarget, "utf8") !== "must-remain-unchanged") {
          throw new Error("autostart log trimming followed a symbolic link");
        }
        await rm(linkedLog, { force: true });
        await import("node:fs/promises").then(({ link }) => link(outsideTarget, linkedLog));
        expectThrow(() => trimAutostartLogs(stateRoot, { maxBytes: 1024, keepBytes: 1024 }), "multiple hard links");
        if (await readFile(outsideTarget, "utf8") !== "must-remain-unchanged") {
          throw new Error("autostart log trimming modified a multiple-link inode");
        }
      } catch (error) {
        if (error?.code !== "EPERM" && error?.code !== "EACCES") throw error;
      }
    }
    const obsoleteLogRoot = await mkdtemp(join(tmpdir(), "mbm-obsolete-log-schema-"));
    try {
      const obsoleteLogs = join(obsoleteLogRoot, "logs");
      await mkdir(obsoleteLogs, { recursive: true });
      const currentLog = join(obsoleteLogs, "daemon.err.log");
      await writeFile(join(obsoleteLogs, ".log-schema"), "1\n", "utf8");
      await writeFile(currentLog, "obsolete-format-line\n", "utf8");
      trimAutostartLogs(obsoleteLogRoot, { maxBytes: 2048, keepBytes: 1024 });
      if (await readFile(currentLog, "utf8") !== "") throw new Error("obsolete active log was not cleared");
      if ((await readFile(join(obsoleteLogs, ".log-schema"), "utf8")).trim() !== "4") {
        throw new Error("current autostart log schema marker was not written");
      }
      await writeFile(currentLog, "current-format-line\n", "utf8");
      trimAutostartLogs(obsoleteLogRoot, { maxBytes: 2048, keepBytes: 1024 });
      if (await readFile(currentLog, "utf8") !== "current-format-line\n") {
        throw new Error("current-format log was reset unexpectedly");
      }

      const preservedOut = join(obsoleteLogs, "daemon.out.log");
      const preservedErr = join(obsoleteLogs, "daemon.err.log");
      await writeFile(preservedOut, "retain-out-evidence\n", "utf8");
      await writeFile(preservedErr, "retain-err-evidence\n", "utf8");
      await writeFile(join(obsoleteLogs, ".log-schema"), "x".repeat(65), "utf8");
      expectThrow(() => trimAutostartLogs(obsoleteLogRoot, { maxBytes: 2048, keepBytes: 1024 }), "file exceeds 64 bytes");
      if (await readFile(preservedOut, "utf8") !== "retain-out-evidence\n"
        || await readFile(preservedErr, "utf8") !== "retain-err-evidence\n") {
        throw new Error("unreadable/oversized log schema caused daemon evidence to be truncated");
      }
      if ((await readFile(join(obsoleteLogs, ".log-schema"), "utf8")).length !== 65) {
        throw new Error("failed log-schema read rewrote the marker before diagnosis");
      }
      if (process.platform !== "win32") {
        const schemaFile = join(obsoleteLogs, ".log-schema");
        const schemaAlias = join(obsoleteLogs, ".log-schema.alias");
        await writeFile(schemaFile, "4\n", "utf8");
        await writeFile(preservedOut, "retain-hardlink-out\n", "utf8");
        await writeFile(preservedErr, "retain-hardlink-err\n", "utf8");
        try {
          await import("node:fs/promises").then(({ link }) => link(schemaFile, schemaAlias));
          expectThrow(() => trimAutostartLogs(obsoleteLogRoot, { maxBytes: 2048, keepBytes: 1024 }), "multiple hard links");
          if (await readFile(preservedOut, "utf8") !== "retain-hardlink-out\n"
              || await readFile(preservedErr, "utf8") !== "retain-hardlink-err\n") {
            throw new Error("multiply-linked log schema caused daemon evidence to be truncated");
          }
        } finally { await rm(schemaAlias, { force: true }); }
      }
    } finally {
      await rm(obsoleteLogRoot, { recursive: true, force: true });
    }

    const nodeBin = join(stateRoot, "node-bin");
    await mkdir(nodeBin, { recursive: true });
    const nodeTarget = join(nodeBin, process.platform === "win32" ? "node-target.exe" : "node-target");
    const nodeAlias = join(nodeBin, process.platform === "win32" ? "node.exe" : "node");
    await writeFile(nodeTarget, "node-fixture", "utf8");
    if (process.platform !== "win32") {
      await chmod(nodeTarget, 0o755);
      await symlink(nodeTarget, nodeAlias);
      if (stableNodeExecutable({ execPath: nodeTarget, pathEnv: nodeBin }) !== nodeAlias) {
        throw new Error("autostart did not prefer a stable PATH alias for the active Node binary");
      }
    } else if (stableNodeExecutable({ execPath: nodeTarget, pathEnv: nodeBin }) !== nodeTarget) {
      throw new Error("autostart Node fallback changed the active Windows executable");
    }

    const customBin = join(stateRoot, "custom-bin");
    const entryScript = join(stateRoot, "package", "bin", "machine-mcp.mjs");
    const servicePath = serviceEnvironmentPath({
      node: process.platform === "win32" ? nodeTarget : nodeAlias,
      entryScript,
      pathEnv: [nodeBin, "relative-bin", customBin, nodeBin].join(delimiter),
    });
    const servicePathEntries = servicePath.split(delimiter);
    if (!servicePathEntries.includes(nodeBin) || !servicePathEntries.includes(customBin) || servicePathEntries.includes("relative-bin")) {
      throw new Error("autostart service PATH did not retain absolute command directories or reject relative entries");
    }
    if (servicePathEntries.filter((entry) => entry === nodeBin).length !== 1) throw new Error("autostart service PATH retained duplicates");

    const currentRuntimeBin = join(stateRoot, "release-channels", "runtimes", "v3.0.0-beta.6-current", "lib", "node_modules", "machine-bridge-mcp", "bin");
    const staleRuntimeBin = join(stateRoot, "release-channels", "runtimes", "v3.0.0-beta.5-stale", "lib", "node_modules", "machine-bridge-mcp", "bin");
    const npmInjectedProjectBin = join(stateRoot, "project", "node_modules", ".bin");
    const npmLifecycleMarker = join(stateRoot, "npm", "node_modules", "@npmcli", "run-script", "lib", "node-gyp-bin");
    const retainedUserBin = join(stateRoot, "user-bin");
    const lifecyclePath = serviceEnvironmentPath({
      node: process.platform === "win32" ? nodeTarget : nodeAlias,
      entryScript: join(currentRuntimeBin, "machine-mcp.mjs"),
      pathEnv: [
        join(stateRoot, "outer-project", "node_modules", ".bin"),
        join(stateRoot, "outer-npm", "node_modules", "@npmcli", "run-script", "lib", "node-gyp-bin"),
        npmInjectedProjectBin,
        npmLifecycleMarker,
        staleRuntimeBin,
        retainedUserBin,
      ].join(delimiter),
    }).split(delimiter);
    if (!lifecyclePath.includes(currentRuntimeBin) || !lifecyclePath.includes(nodeBin) || !lifecyclePath.includes(retainedUserBin)) {
      throw new Error("autostart service PATH lost the current runtime, Node, or inherited user tools");
    }
    if (lifecyclePath.includes(npmInjectedProjectBin) || lifecyclePath.includes(npmLifecycleMarker) || lifecyclePath.includes(staleRuntimeBin)) {
      throw new Error("autostart service PATH retained npm lifecycle injection or an inactive candidate runtime");
    }
    const intentionalProjectBin = join(stateRoot, "intentional", "node_modules", ".bin");
    const ordinaryPath = serviceEnvironmentPath({
      node: process.platform === "win32" ? nodeTarget : nodeAlias,
      entryScript,
      pathEnv: [intentionalProjectBin, retainedUserBin].join(delimiter),
    }).split(delimiter);
    if (!ordinaryPath.includes(intentionalProjectBin)) {
      throw new Error("autostart service PATH removed an ordinary user-supplied node_modules bin without an npm lifecycle marker");
    }
    const syntheticWindowsPath = serviceEnvironmentPath({
      platform: "win32",
      delimiter: ";",
      node: String.raw`C:\Program Files\nodejs\node.exe`,
      entryScript: String.raw`C:\Users\operator\state\release-channels\runtimes\v3.0.0-beta.6-current\lib\node_modules\machine-bridge-mcp\bin\machine-mcp.mjs`,
      pathEnv: [
        String.raw`C:\outer-repo\node_modules\.bin`,
        String.raw`C:\outer-npm\node_modules\@npmcli\run-script\lib\node-gyp-bin`,
        String.raw`C:\repo\node_modules\.bin`,
        String.raw`C:\npm\node_modules\@npmcli\run-script\lib\node-gyp-bin`,
        String.raw`C:\Users\operator\state\release-channels\runtimes\v3.0.0-beta.5-stale\lib\node_modules\machine-bridge-mcp\bin`,
        String.raw`C:\Users\operator\bin`,
      ].join(";"),
    }).toLowerCase();
    if (!syntheticWindowsPath.includes("v3.0.0-beta.6-current") || !syntheticWindowsPath.includes(String.raw`c:\users\operator\bin`)) {
      throw new Error("synthetic Windows service PATH lost the current runtime or inherited user bin");
    }
    if (syntheticWindowsPath.includes("v3.0.0-beta.5-stale") || syntheticWindowsPath.includes("node-gyp-bin")
        || syntheticWindowsPath.includes(String.raw`c:\repo\node_modules\.bin`)) {
      throw new Error("synthetic Windows service PATH retained npm lifecycle injection or an inactive candidate runtime");
    }
    const plist = launchdPlist({ args: [nodeAlias, entryScript], pathEnv: servicePath, stdout: "/tmp/out", stderr: "/tmp/err", home: "/home/user" });
    if (!plist.includes("<key>EnvironmentVariables</key>") || !plist.includes(`<key>PATH</key><string>${servicePath}</string>`) || !plist.includes("<key>HOME</key><string>/home/user</string>")) {
      throw new Error("launchd definition omitted the explicit service PATH or HOME");
    }
    const unit = systemdUnit({ node: nodeAlias, entryScript, workspace: "/workspace", stateRoot: "/state", pathEnv: servicePath, stdout: "/tmp/out", stderr: "/tmp/err" });
    if (!unit.includes(`Environment=${systemdQuote(`PATH=${servicePath}`)}`)) throw new Error("systemd definition omitted the explicit service PATH");

    const quoted = systemdQuote("path with space/%value'\n");
    if (!quoted.startsWith('"') || !quoted.includes("%%") || !quoted.includes("\\n")) throw new Error("systemd argument quoting failed");
    const args = daemonArgs({ entryScript: "/package/bin/machine-mcp.mjs", workspace: "/workspace", stateRoot: "/state" });
    if (args.some((value) => ["--profile", "--exec-mode", "--no-write", "--full-env", "--unrestricted-paths", "--absolute-paths"].includes(value))) {
      throw new Error("autostart duplicated policy outside owner-only state");
    }
    const logLevelIndex = args.indexOf("--log-level");
    if (logLevelIndex < 0 || args[logLevelIndex + 1] !== "warn" || args.includes("--quiet")) {
      throw new Error("autostart did not retain warning/error logs without normal chatter");
    }
  } finally {
    await rm(stateRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function ciBootstrapSelfTest() {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const lines = workflow.split("\n");
  const setupNodePattern = /^\s*-\s+uses:\s+actions\/setup-node@([0-9a-f]{40})\s+#\s+v7\.\d+\.\d+\s*$/;
  const setupIndexes = lines.flatMap((line, index) => setupNodePattern.test(line) ? [index] : []);
  if (setupIndexes.length < 2) throw new Error("CI must use immutable setup-node v7 in every npm execution job");
  for (const index of setupIndexes) {
    const setupWindow = lines.slice(index, index + 6).join("\n");
    if (!setupWindow.includes("package-manager-cache: false")) {
      throw new Error("setup-node automatic package-manager cache must stay disabled until npm 12 is installed");
    }
  }
  const pinnedBootstrapCount = lines.filter((line) => line.includes("node scripts/prepare-pinned-npm.mjs")).length;
  const versionCheckCount = lines.filter((line) => line.trim() === "- run: npm --version").length;
  if (pinnedBootstrapCount !== setupIndexes.length || versionCheckCount !== setupIndexes.length || workflow.includes("npm install --global npm@")) {
    throw new Error("every CI npm execution job must prepare and verify integrity-pinned npm 12 without a mutable global install");
  }
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const checkPlan = await readFile(new URL("../scripts/check-plan.mjs", import.meta.url), "utf8");
  if (packageJson.scripts?.["ci-bootstrap:test"] !== "node tests/ci-bootstrap-test.mjs"
      || !checkPlan.includes('"ci-bootstrap:test"')) {
    throw new Error("fresh-checkout npm bootstrap regression is missing from the fast gate");
  }
  const bootstrap = await readFile(new URL("../scripts/prepare-pinned-npm.mjs", import.meta.url), "utf8");
  const hardenedNpm = await readFile(new URL("../src/local/deploy/hardened-npm.mjs", import.meta.url), "utf8");
  const hardenedNpmDownload = await readFile(new URL("../src/local/deploy/hardened-npm.mjs", import.meta.url), "utf8");
  if (!bootstrap.includes("prepareHardenedNpm")
      || !hardenedNpm.includes("npm-12.0.2.tgz") || !hardenedNpm.includes("sha512-uIXokLlBj6FpNUTQX1PmT5pz7BlIN9Ql")
      || !hardenedNpm.includes("undici-6.28.0.tgz")
      || !hardenedNpm.includes("HARDENED_NPM_BRACE_EXPANSION_ARTIFACT") || !hardenedNpm.includes("brace-expansion-5.0.12.tgz")
      || !hardenedNpmDownload.includes("proxyAgentForHttp") || !hardenedNpmDownload.includes("status !== 200")
      || !hardenedNpmDownload.includes("downloadHardenedNpmArtifact")) {
    throw new Error("CI npm bootstrap lost its hardened exact tarballs, bounded proxy-aware download, SHA-512 integrity, or redirect rejection");
  }
  if (workflow.includes("> sbom.json") || !workflow.includes('> "$RUNNER_TEMP/sbom.json"')) {
    throw new Error("CI SBOM output must stay outside the repository publication surface");
  }
  const { FULL_CHECK_TASKS } = await import("../scripts/check-plan.mjs");
  const { verifyCiJobs } = await import("../.github/scripts/workflow-policy-contract.mjs");
  verifyCiJobs(workflow);
  if (FULL_CHECK_TASKS.filter((task) => task === "install:test").length !== 1) {
    throw new Error("Ubuntu full must exercise the documented global installation exactly once");
  }
  const installSmoke = await readFile(new URL("./install-smoke-test.mjs", import.meta.url), "utf8");
  for (const required of ["process.env.npm_execpath", "packOfflineProductionClosure", '"--offline"', '"--global"', "assertInstalledDefaultStartup", "ensureWorkerDeployment", "startup-probe-worker-deployment"]) {
    if (!installSmoke.includes(required)) throw new Error(`global install smoke lost its hermetic install/startup proof: ${required}`);
  }
  const packageTest = await readFile(new URL("./package-test.mjs", import.meta.url), "utf8");
  if (!packageTest.includes("process.env.npm_execpath") || packageTest.includes('spawnSync(npm')) {
    throw new Error("package manifest test must execute the npm CLI through Node for Windows portability");
  }
}

async function shellSelfTest() {
  const result = await runExecutable(process.execPath, ["-e", "process.stdout.write('x'.repeat(4096)); process.stderr.write('y'.repeat(4096));"], {
    capture: true,
    maxOutputBytes: 1024,
  });
  if (result.code !== 0 || !result.stdout.includes("[truncated") || !result.stderr.includes("[truncated")) {
    throw new Error("bounded shell capture failed");
  }
  const timedOut = await runExecutable(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    capture: true,
    allowFailure: true,
    timeoutMs: 50,
  });
  if (timedOut.code !== 124 || !timedOut.stderr.includes("timed out")) throw new Error("shell timeout handling failed");

  const processTreeOwnershipObservable = process.platform === "win32" || Boolean(await sampleProcessStartTimesAsync());
  if (processTreeOwnershipObservable) {
    const treeRoot = await mkdtemp(join(tmpdir(), "mbm-shell-tree-test-"));
    try {
      const childPidFile = join(treeRoot, "child.pid");
      const treeScript = `const { spawn } = require('node:child_process'); const { writeFileSync } = require('node:fs'); const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); setInterval(() => {}, 1000)"], { stdio: 'ignore' }); writeFileSync(process.argv[1], String(child.pid)); setInterval(() => {}, 1000);`;
      const treeExecution = runExecutable(process.execPath, ["-e", treeScript, childPidFile], {
        capture: true,
        allowFailure: true,
        timeoutMs: SHELL_TREE_TIMEOUT_MS,
      });
      let treeResult;
      let descendantPid;
      try {
        descendantPid = await waitForPidFile(childPidFile, SHELL_TREE_READY_MS);
        treeResult = await treeExecution;
      } catch (error) {
        await treeExecution.catch(() => {});
        throw error;
      }
      if (treeResult.code !== 124) throw new Error("shell process-tree timeout did not report timeout");
      const exited = await waitForPidExit(descendantPid, SHELL_TREE_EXIT_WAIT_MS);
      if (!exited) throw new Error("shell timeout left a descendant process running");
    } finally {
      await rm(treeRoot, { recursive: true, force: true });
    }
  }
}

// Require live value imports and actual calls, not names in comments or unrelated modules.
function assertWorkerProtocolWiring(modules) {
  const ast = (name) => parseAst(modules[name], name);
  const entry = ast("index.ts");
  const http = ast("mcp/http-request.ts");
  const controller = ast("mcp/controller.ts");
  function callLines(tree, specifier, name) {
    const binding = getSemanticImports(tree).find((item) => item.kind === "import" && item.specifier === specifier)
      ?.bindings.find((item) => !item.isType && item.imported === name);
    const calls = binding && findSemanticCalls(tree, { callee: binding.local });
    if (!calls?.length) throw new Error(`Worker lost runtime boundary: ${specifier} / ${name}`);
    return calls.map((call) => call.line);
  }

  callLines(entry, "./core/websocket-protocol.ts", "closeWebSocketQuietly");
  callLines(entry, "./room/hosted-tool.ts", "callHostedTool");
  const [authorize] = callLines(entry, "./mcp/access.ts", "authorizeMcpRequest");
  const [delegate] = callLines(entry, "./mcp/http-request.ts", "handleAuthorizedMcpRequest");
  const [parse] = callLines(http, "../core/http.ts", "parseJsonRequest");
  const [response] = callLines(http, "./jsonrpc.ts", "isJsonRpcResponse");
  const [request] = callLines(http, "./jsonrpc.ts", "isJsonRpcRequest");
  const [validate] = callLines(http, "./http-contract.ts", "validateHttpRequest");
  const dispatch = findSemanticCalls(http, { callee: "controller.handleRequest" }).map((call) => call.line).sort((a, b) => a - b);
  if (!(authorize < delegate && parse < response && response < request && dispatch.length === 2
      && request < dispatch[0] && dispatch[0] < validate && validate < dispatch[1])) {
    throw new Error("Worker must authorize before delegation and validate JSON-RPC before Gemini/native protocol dispatch");
  }
  callLines(controller, "./jsonrpc.ts", "isMcpRequestId");
  callLines(controller, "./tool-call-dispatch.ts", "dispatchWorkerToolCall");

  // A rejected route must still reach BridgeRoom's HttpError catch. Token exchange
  // runs inside the awaited authority-mutation wrapper, not directly in the handler.
  const room = entry.program.body.find((node) => node.declaration?.id?.name === "BridgeRoom")?.declaration;
  const handler = room?.body.body.find((node) => node.key?.name === "handleRequest");
  const guarded = handler?.body.body.find((node) => node.type === "TryStatement" && node.handler)?.block;
  if (!guarded) throw new Error("Worker HTTP request error boundary is missing");
  const awaited = new Set();
  const pending = [guarded];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === "BlockStatement") pending.push(...node.body);
    if (node.type === "IfStatement") {
      pending.push(node.consequent);
      if (node.alternate) pending.push(node.alternate);
    }
    if (node.type !== "ReturnStatement" || node.argument?.type !== "AwaitExpression") continue;
    const outer = node.argument.argument;
    const call = outer.callee?.property?.name === "afterAuthorityMutation" ? outer.arguments[0] : outer;
    if (call?.type === "CallExpression") awaited.add(call.loc.start.line);
  }
  for (const name of ["registerClient", "authorizeGet", "authorizeSubmit", "exchangeToken",
    "acceptDaemonWebSocket", "acceptDaemonHttp", "handleMcp"]) {
    const calls = findSemanticCalls(guarded, { memberProperty: name });
    if (!calls.length || calls.some((call) => !awaited.has(call.line))) throw new Error(`Worker route must be awaited inside try: ${name}`);
  }
}

async function workerSourceSelfTest() {
  const modules = Object.fromEntries(await Promise.all([
    "index.ts",
    "mcp/http-request.ts",
    "mcp/tool-call-dispatch.ts",
    "mcp/tool-catalog.ts",
    "room/hosted-tool.ts",
    "daemon/pending-calls.ts",
    "core/policy.ts",
    "core/errors.ts",
    "core/http.ts",
    "oauth/state.ts",
    "oauth/oauth-tokens.ts",
    "oauth/token-issuance.ts",
    "oauth/controller.ts",
    "oauth/authorization-page.ts",
    "oauth/authority-revocations.ts",
    "core/observability.ts",
    "core/tool-timeout.ts",
    "daemon/liveness.ts",
    "daemon/websocket-controller.ts",
    "daemon/sockets.ts",
    "daemon/channel.ts",
    "room/runtime-alarm.ts",
    "mcp/jsonrpc.ts",
    "mcp/http-contract.ts",
    "mcp/controller.ts",
    "mcp/response-stream.ts",
    "mcp/response-proxy.ts",
    "room/server-info.ts",
    "core/websocket-protocol.ts",
  ].map(async (name) => [name, await readFile(new URL(`../src/worker/${name}`, import.meta.url), "utf8")])));
  assertWorkerProtocolWiring(modules);
  const combinedSource = Object.values(modules).join("\n");
  if (combinedSource.includes("storage.put(writes)")) {
    throw new Error("Worker OAuth/authority persistence returned to the deployment-incompatible bulk-write path");
  }
  for (const required of [
    "MAX_PENDING_CALLS",
    "MAX_DAEMON_MESSAGE_BYTES",
    "withOAuthLock",
    "blockConcurrencyWhile",
    "AUTH_FAILURE_LIMIT",
    "OAUTH_BODY_LIMIT_BYTES",
    "PendingCallRegistry",
    "isJsonRpcId(candidate.id)",
    "isMcpRequestId(candidate.id)",
    "pruneRecordByExpiry(oauthStore.tokens, MAX_ACCESS_TOKENS)",
    "pruneRecordByExpiry(refreshStore.tokens, MAX_REFRESH_TOKENS)",
    "OAuth store persistence failed",
    "oauth-refresh-consumed:",
    "OAuth refresh consumed-token shard capacity exceeded",
    "protected writes cannot replace the authority revocation queue",
    "A valid PKCE S256 challenge is required.",
    "hmac-sha256:",
    "DAEMON_HELLO_TIMEOUT_MS",
    "DAEMON_LIVENESS_TIMEOUT_MS",
    "DAEMON_READY_TIMEOUT_MS",
    "lastSeenAt",
    "daemon_liveness_timeout",
    "reclaimStaleDaemonSockets",
    "async alarm()",
    "storage.setAlarm",
    "connection_id",
    "detachSocket",
    "rebindInstance",
    "clientRequestKey",
    "Object.create(null)",
    'role: "candidate"',
    'role: "probing"',
    'role: "daemon"',
    'role: "expired"',
    "relay_probe_result",
    "daemon_hello_timeout",
    "daemon_ready_timeout",
    "replaced by verified daemon",
    "MCP_PROTOCOL_VERSIONS",
    "MCP_REMOVED_PROTOCOL_MESSAGE",
    "structuredContent",
    "../shared/tool-catalog.json",
  ]) {
    if (!combinedSource.includes(required)) throw new Error(`Worker hardening guard missing: ${required}`);
  }
  for (const removed of [
    "/api/mcp/sampling",
    "/api/daemon/status",
    "sampling/createMessage",
    'request.headers.get("User-Agent")',
  ]) {
    if (combinedSource.includes(removed)) throw new Error(`obsolete or public-sensitive Worker route remains: ${removed}`);
  }
}

async function waitForPidFile(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pid = Number((await readFile(file, "utf8")).trim());
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await new Promise((resolvePromise) => { setTimeout(resolvePromise, 25); });
  }
  throw new Error("shell process-tree fixture did not publish a valid descendant PID before its timeout");
}

async function waitForPidExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch (error) { if (error?.code === "ESRCH") return true; }
    await new Promise((resolvePromise) => { setTimeout(resolvePromise, 25); });
  }
  try { process.kill(pid, 0); return false; } catch { return true; }
}

function spawnSyncDiagnostics(result) {
  return JSON.stringify({
    status: result.status ?? null,
    signal: result.signal ?? null,
    error: result.error ? { name: result.error.name, code: result.error.code ?? null, message: result.error.message } : null,
    stdout: String(result.stdout || "").slice(0, 2048),
    stderr: String(result.stderr || "").slice(0, 2048),
  });
}

async function existsForSelfTest(file) {
  try { await stat(file); return true; } catch { return false; }
}

async function expectReject(promise, pattern) {
  try {
    await promise;
  } catch (error) {
    const message = String(error?.message || error);
    if (pattern instanceof RegExp ? pattern.test(message) : message.includes(String(pattern))) return;
    throw error;
  }
  throw new Error(`expected rejection containing: ${pattern}`);
}

function expectThrow(callback, pattern) {
  try {
    callback();
  } catch (error) {
    const message = String(error?.message || error);
    if (pattern instanceof RegExp ? pattern.test(message) : message.includes(String(pattern))) return;
    throw error;
  }
  throw new Error(`expected throw containing: ${pattern}`);
}
