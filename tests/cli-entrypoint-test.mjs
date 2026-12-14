import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { readLoopbackJson } from "../src/local/transport/network-proxy.mjs";
import { workspaceDaemonOwnsPlatformAutostart } from "../src/local/transport/daemon-process.mjs";
import { parseArgs } from "../src/local/cli/cli-activate.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const entry = resolve(root, "bin", "machine-mcp.mjs");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));

for (const args of [["--compat"], ["--compat=true"], ["--compat=false"]]) {
  let rejected = false;
  try { parseArgs(args); } catch (error) { rejected = String(error).includes("Unknown option: --compat"); }
  assert(rejected, `removed compatibility option was still accepted: ${args.join(" ")}`);
}

await testDirectLoopbackHealth();
await testLoopbackHealthDeadline();

assert(
  workspaceDaemonOwnsPlatformAutostart({ alive: true, verified_service_daemon: true, mode: "service" }),
  "verified workspace service daemon was not eligible for platform takeover",
);
for (const status of [
  { alive: false, verified_service_daemon: true, mode: "service" },
  { alive: true, verified_service_daemon: false, mode: "service" },
  { alive: true, verified_service_daemon: true, mode: "foreground" },
  { alive: true, verified_service_daemon: true, mode: "invalid" },
]) {
  assert(!workspaceDaemonOwnsPlatformAutostart(status), "unrelated daemon state could stop machine-level autostart");
}

const version = run(["version"]);
assert(version.status === 0, `version command failed: ${version.stderr}`);
assert(version.stdout.trim() === `${pkg.name} ${pkg.version}`, "version command returned stale package metadata");

const versionFlag = run(["--version"]);
assert(versionFlag.status === 0 && versionFlag.stdout.trim() === `${pkg.name} ${pkg.version}`, "--version did not use default-command normalization");

const help = run(["help"]);
assert(help.status === 0, `help command failed: ${help.stderr}`);
assert(/^Usage:$/m.test(help.stdout) && /--log-format text\|json\b/.test(help.stdout)
  && /^  activate\s+Deploy\/update Worker/m.test(help.stdout) && /^  idle-sleep show\|set MODE\b/m.test(help.stdout)
  && /^  workspace migrate OLD NEW\b/m.test(help.stdout), "help output omitted current CLI options");
assert(help.stdout.includes("newly generated account passwords are included once"), "help output incorrectly claims JSON can never contain a generated password");

const stateRoot = mkdtempSync(join(tmpdir(), "mbm-cli-entrypoint-state-"));
const workspaceRoot = mkdtempSync(join(tmpdir(), "mbm-cli-entrypoint-workspace-"));
try {
  const debugSecret = `ghp_${"A".repeat(36)}`;
  const missingDebugWorkspace = join(homedir(), `.mbm-debug-${debugSecret}-${process.pid}-missing`);
  for (const debugMode of ["", "1"]) {
    const failure = run(["workspace", "set", missingDebugWorkspace, "--state-dir", stateRoot], { MBM_DEBUG: debugMode });
    assert(failure.status !== 0, "CLI redaction fixture unexpectedly resolved a missing workspace");
    assert(!failure.stderr.includes(homedir()), "top-level exception leaked the local home path");
    assert(!failure.stderr.includes(debugSecret), "top-level exception leaked a credential-shaped value");
    assert(failure.stderr.includes("<home>") && failure.stderr.includes("<redacted-access-token>"),
      "default/debug top-level exception did not use the shared log redaction boundary");
  }

  const initial = run(["workspace", "show", "--state-dir", stateRoot]);
  assert(initial.status === 0, `workspace show failed: ${initial.stderr}`);
  assert(initial.stdout.includes("No workspace selected yet"), "workspace show returned an unexpected initial state");

  const selected = run(["workspace", "set", workspaceRoot, "--state-dir", stateRoot]);
  assert(selected.status === 0 && selected.stdout.includes("Selected workspace:"), `workspace set failed: ${selected.stderr}`);
  const persistedConfig = JSON.parse(readFileSync(join(stateRoot, "config.json"), "utf8"));
  const persistedWorkspace = String(persistedConfig.selectedWorkspace || "");
  assert(
    normalizePathText(persistedWorkspace) === normalizePathText(realpathSync.native ? realpathSync.native(workspaceRoot) : realpathSync(workspaceRoot)),
    "workspace selection config did not contain the canonical workspace",
  );
  const remembered = run(["workspace", "show", "--state-dir", stateRoot]);
  assert(
    remembered.status === 0 && normalizePathText(remembered.stdout.trim()) === normalizePathText(persistedWorkspace),
    "workspace show did not return the persisted selection",
  );

  const initialIdleSleep = run(["idle-sleep", "show", "--state-dir", stateRoot]);
  assert(initialIdleSleep.status === 0 && initialIdleSleep.stdout.trim() === "activity",
    `idle-sleep show did not preserve the default activity mode: ${initialIdleSleep.stderr}`);
  const continuousIdleSleep = run(["idle-sleep", "set", "continuous", "--state-dir", stateRoot]);
  assert(continuousIdleSleep.status === 0 && continuousIdleSleep.stdout.includes("continuous"),
    `idle-sleep set continuous failed: ${continuousIdleSleep.stderr}`);
  const persistedIdleSleep = run(["idle-sleep", "show", "--state-dir", stateRoot]);
  assert(persistedIdleSleep.status === 0 && persistedIdleSleep.stdout.trim() === "continuous",
    "idle-sleep mode was not persisted across CLI processes");
  const invalidIdleSleep = run(["idle-sleep", "set", "forever-awake", "--state-dir", stateRoot]);
  assert(invalidIdleSleep.status !== 0 && invalidIdleSleep.stderr.includes("idle-sleep mode must be one of"),
    "idle-sleep CLI accepted an unknown power policy");
  const afterInvalidIdleSleep = run(["idle-sleep", "show", "--state-dir", stateRoot]);
  assert(afterInvalidIdleSleep.status === 0 && afterInvalidIdleSleep.stdout.trim() === "continuous",
    "invalid idle-sleep mode corrupted the previously persisted setting");

  const status = run(["status", "--workspace", workspaceRoot, "--state-dir", stateRoot]);
  assert(status.status === 0, `status command failed without a Worker: ${status.stderr}`);
  const statusPayload = JSON.parse(status.stdout);
  assert(statusPayload.workerHealth.error === "no worker url", "status did not report the missing Worker deterministically");

  const activateWithoutDeployment = run(["activate", "--workspace", workspaceRoot, "--state-dir", stateRoot, "--json"]);
  assert(activateWithoutDeployment.status !== 0 && activateWithoutDeployment.stderr.includes("requires an existing deployment"), "activate did not fail closed before first deployment");

  const clientConfig = run(["client-config", "codex", "--workspace", workspaceRoot, "--state-dir", stateRoot]);
  assert(clientConfig.status === 0 && clientConfig.stdout.includes("[mcp_servers.machine_bridge]"), `client-config failed: ${clientConfig.stderr}`);

  const tomlArgs = (source) => JSON.parse(source.match(/^args = (\[.*\])$/m)?.[1] ?? "null");
  const codexArgs = tomlArgs(clientConfig.stdout);
  assert(codexArgs.at(-2) === "--state-dir" && codexArgs.at(-1) === stateRoot, "Codex configuration lost the explicit state directory");
  const withSpaces = join(stateRoot, "state with spaces");
  for (const state of [withSpaces, relative(root, withSpaces), null]) {
    const generated = run(["client-config", "--workspace", workspaceRoot, "--profile", "review", "--json",
      ...(state ? ["--state-dir", state, "--all-tools"] : [])]);
    assert(generated.status === 0, "CLI failed to generate JSON client configuration");
    const config = JSON.parse(generated.stdout);
    const expected = [entry, "stdio", "--workspace", persistedWorkspace, "--profile", "review",
      ...(state ? ["--state-dir", resolve(state), "--all-tools"] : [])];
    for (const client of ["generic", "claude", "cursor"]) {
      assert(JSON.stringify(config[client].mcpServers["machine-bridge"].args) === JSON.stringify(expected),
        "client config did not preserve state-dir as a single absolute argument or changed the default");
    }
    assert(JSON.stringify(tomlArgs(config.codex_toml)) === JSON.stringify(expected), "TOML and JSON arguments disagree");
  }
  const invalidList = run(["job", "list", "extra", "--workspace", workspaceRoot, "--state-dir", stateRoot]);
  assert(invalidList.status !== 0 && invalidList.stderr.includes("too many positional"), "job list silently accepted stray arguments");

  const removedApprovalCommand = run(["approval", "list", "--workspace", workspaceRoot, "--state-dir", stateRoot]);
  assert(removedApprovalCommand.status === 2 && removedApprovalCommand.stderr.includes("Unknown command"),
    "obsolete approval/lease CLI remained user-accessible");

  const missingMigrationDestination = run(["workspace", "migrate", workspaceRoot, "--state-dir", stateRoot]);
  assert(missingMigrationDestination.status !== 0 && missingMigrationDestination.stderr.includes("requires OLD and NEW"),
    "workspace migrate accepted an incomplete source/destination pair");
  const excessiveMigrationArgs = run(["workspace", "migrate", workspaceRoot, workspaceRoot, workspaceRoot, "--state-dir", stateRoot]);
  assert(excessiveMigrationArgs.status !== 0 && excessiveMigrationArgs.stderr.includes("too many positional arguments"),
    "workspace migrate positional validation accepted an ambiguous extra path");

  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
  const logged = spawnSync(process.execPath, [entry, "stdio", "--workspace", workspaceRoot, "--state-dir", stateRoot,
    "--profile", "review", "--log-format", "json", "--log-level", "debug"], {
    cwd: root, encoding: "utf8", timeout: 15_000,
    input: JSON.stringify({ jsonrpc: "2.0", id: 800, method: "tools/call", params: {
      name: "server_info", arguments: { detail: "summary" }, _meta: { ...meta, "test/private": "server-private-sentinel" },
    } }) + "\n",
  });
  assert(logged.status === 0 && JSON.parse(logged.stdout).id === 800, "stdio JSON log mode contaminated stdout");
  assert(logged.stderr.trim() && !logged.stderr.includes("server-private-sentinel")
    && logged.stderr.trim().split("\n").every((line) => JSON.parse(line).component === "stdio"),
  "stdio did not keep JSON logs private on stderr");

  const reset = run(["workspace", "reset", "--state-dir", stateRoot]);
  assert(reset.status === 0 && reset.stdout.includes("selection reset"), `workspace reset failed: ${reset.stderr}`);
  const afterReset = run(["workspace", "show", "--state-dir", stateRoot]);
  assert(afterReset.stdout.includes("No workspace selected yet"), "workspace reset did not clear the selection");

  const unknown = run(["not-a-command"]);
  assert(unknown.status === 2 && unknown.stderr.includes("Unknown command"), "unknown command did not return the documented usage error");
  const privateUnknown = `ghp_${"U".repeat(36)}`;
  const privateUnknownResult = run([`${privateUnknown}\u001b[31m${homedir()}`]);
  assert(privateUnknownResult.status === 2 && privateUnknownResult.stderr.includes("Unknown command")
    && !privateUnknownResult.stderr.includes(privateUnknown) && !privateUnknownResult.stderr.includes(homedir())
    && !privateUnknownResult.stderr.includes("\u001b"),
  "unknown CLI command reflected private or control-character input to stderr");
  for (const inherited of ["constructor", "__proto__", "hasOwnProperty", "toString", "valueOf"]) {
    const topLevel = run([inherited]);
    assert(topLevel.status === 2 && topLevel.stderr.includes("Unknown command"), `prototype-shaped command ${inherited} bypassed command validation`);
    const resourceAction = run(["resource", inherited]);
    assert(resourceAction.status !== 0 && resourceAction.stderr.includes("Unknown resource action"),
      `prototype-shaped resource action ${inherited} bypassed action validation: ${describeRun(resourceAction)}`);
    const browserAction = run(["browser", inherited]);
    assert(browserAction.status !== 0 && browserAction.stderr.includes("Unknown browser action"),
      `prototype-shaped browser action ${inherited} bypassed action validation: ${describeRun(browserAction)}`);
    const serviceAction = run(["service", inherited]);
    assert(serviceAction.status !== 0 && serviceAction.stderr.includes("Unknown service action"),
      `prototype-shaped service action ${inherited} bypassed action validation: ${describeRun(serviceAction)}`);
  }
} finally {
  rmSync(stateRoot, { recursive: true, force: true });
  rmSync(workspaceRoot, { recursive: true, force: true });
}
// Help must describe every registered command, including service aliases. Option
// validation and dispatch are separate registries with an explicit parity check.
const loadedUsageViews = [];
const traceUsageViews = registerHooks({
  load(url, context, nextLoad) {
    if (/\/src\/local\/cli\/usage-[^/]+\.mjs$/u.test(url)) loadedUsageViews.push(url);
    return nextLoad(url, context);
  },
});
const { CLI_COMMAND_NAMES } = await import("../src/local/cli/cli.mjs").finally(() => traceUsageViews.deregister());
assert(loadedUsageViews.length === 0, "ordinary CLI startup loaded model usage report views");
const usageInput = mkdtempSync(join(tmpdir(), "mbm-cli-entrypoint-usage-"));
try {
  const input = join(usageInput, "response.json");
  writeFileSync(input, JSON.stringify({ object: "response", created_at: 1789300800, model: "gpt-5-mini",
    usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 } }));
  const usage = run(["usage", "--input", input, "--strict", "--json"]);
  assert(usage.status === 0 && JSON.parse(usage.stdout).totals.total_tokens === 10, "lazy usage handler did not report the synthetic input");
} finally {
  rmSync(usageInput, { recursive: true, force: true });
}
const { CLI_OPTION_COMMANDS } = await import("../src/local/cli/cli-activate.mjs");
assert(JSON.stringify([...CLI_COMMAND_NAMES].sort()) === JSON.stringify([...CLI_OPTION_COMMANDS].sort()),
  "CLI handlers and option registry disagree");
const listed = new Set(help.stdout.split("Commands:\n")[1].split("\n\n")[0].split("\n")
  .map((line) => line.match(/^  ([a-z-]+)\b/)?.[1]).filter(Boolean));
assert([...CLI_COMMAND_NAMES].every((name) => listed.has(name)), "help omitted a registered command");
const helpOptions = new Set(help.stdout.match(/--[a-z-]+/g));
assert(!helpOptions.has("--progressive") && helpOptions.has("--all-tools"), "help promoted a retired discovery option");
const listedActions = new Set(Array.from(help.stdout.matchAll(/^  ((?:job|resource) [a-z-]+)\b/gm), (m) => m[1]));
for (const action of ["job list", "job read", "job inspect", "job submit", "job cancel",
  "resource list", "resource add", "resource remove", "resource check", "resource generate-ssh-key"]) {
  assert(listedActions.has(action), "help omitted " + action);
}
console.log("CLI entrypoint test ok");


async function testDirectLoopbackHealth() {
  const calls = [];
  const request = (options, onResponse) => {
    calls.push(options);
    const client = new EventEmitter();
    client.setTimeout = (timeoutMs, onTimeout) => { client.timeoutMs = timeoutMs; client.onTimeout = onTimeout; return client; };
    client.destroy = (error) => { if (error) queueMicrotask(() => client.emit("error", error)); };
    client.end = () => {
      const response = new PassThrough();
      response.statusCode = 200;
      onResponse(response);
      response.end(JSON.stringify({ ok: true, broker: "machine-bridge-browser" }));
    };
    return client;
  };
  const port = 39393;
  const health = await readLoopbackJson(`http://127.0.0.1:${port}/healthz`, { request, timeoutMs: 1234 });
  assert(health?.ok === true && health?.broker === "machine-bridge-browser", "loopback browser health did not parse injected JSON response");
  assert(calls.length === 1, "loopback health did not issue exactly one canonical request");
  const options = calls[0];
  assert(options.protocol === "http:" && options.hostname === "127.0.0.1" && options.port === port
    && options.path === "/healthz" && options.method === "GET",
  "loopback health lost its canonical request target");
  assert(options.agent === false && options.headers?.accept === "application/json" && options.headers?.connection === "close",
    "loopback health request stopped bypassing ambient proxy/keepalive state");
  const beforeRejected = calls.length;
  assert(await readLoopbackJson(`http://localhost:${port}/healthz`, { request }) === null,
    "loopback health accepted a non-canonical hostname");
  assert(calls.length === beforeRejected, "non-canonical loopback target reached the request transport");
}

function normalizePathText(value) {
  return String(value).split("\\").join("/").toLowerCase();
}

function run(args, envOverrides = {}) {
  return spawnSync(process.execPath, [entry, ...args], {
    cwd: root,
    env: { ...process.env, ...envOverrides },
    encoding: "utf8",
    windowsHide: true,
  });
}

function describeRun(result) {
  return JSON.stringify({
    status: result.status,
    signal: result.signal,
    error: result.error ? String(result.error?.message || result.error) : null,
    stdout: String(result.stdout || "").slice(-1024),
    stderr: String(result.stderr || "").slice(-1024),
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function testLoopbackHealthDeadline() {
  let mode = "trickle"; let settleClosed;
  const server = createServer((_request, response) => {
    const onClosed = settleClosed;
    if (mode === "ok") { response.end(JSON.stringify({ ok: true })); return; }
    response.writeHead(mode === "status-error" ? 500 : 200, { "content-type": "application/json" });
    response.write("{");
    const interval = setInterval(() => response.write(" "), 10);
    const endTimer = setTimeout(() => response.end("}"), 400);
    response.on("error", () => {});
    response.once("close", () => { clearInterval(interval); clearTimeout(endTimer); onClosed?.(); });
  });
  await new Promise((resolvePromise) => { server.listen(0, "127.0.0.1", resolvePromise); });
  try {
    const port = server.address().port; const target = `http://127.0.0.1:${port}/healthz`;
    let closed = new Promise((resolvePromise) => { settleClosed = resolvePromise; });
    assert(await readLoopbackJson(target, { timeoutMs: 80 }) === null,
      "continuous trickle data bypassed the complete health-request deadline");
    await requireClosed(closed);
    mode = "ok"; settleClosed = null;
    assert((await readLoopbackJson(target))?.ok === true, "health deadline broke ordinary complete JSON responses");
    mode = "status-error";
    closed = new Promise((resolvePromise) => { settleClosed = resolvePromise; });
    assert(await readLoopbackJson(target) === null, "health request accepted a non-success HTTP response");
    await requireClosed(closed);
  } finally {
    server.closeAllConnections();
    await new Promise((resolvePromise) => { server.close(resolvePromise); });
  }
}
async function requireClosed(closed) {
  let timer;
  try {
    const observed = await Promise.race([
      closed.then(() => true),
      new Promise((resolvePromise) => { timer = setTimeout(() => resolvePromise(false), 1_000); }),
    ]);
    assert(observed, "health failure retained its rejected or timed-out socket");
  } finally { clearTimeout(timer); }
}
