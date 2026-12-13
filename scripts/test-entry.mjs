#!/usr/bin/env node

// Source checkouts run the fast preflight. The published package
// intentionally does not ship tests/ or the verification runner, so it runs a
// self-contained runtime smoke instead of failing with MODULE_NOT_FOUND.
//
// The installed-package smoke must exercise the real stdio boundary: discovery,
// tool enumeration, and one tool call. A bare `--version` exit would let a
// package with a broken runtime, missing catalog, or unusable protocol layer
// report a passing `npm test`.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const root = fileURLToPath(new URL("../", import.meta.url));
const runChecks = fileURLToPath(new URL("./run-checks.mjs", import.meta.url));

if (existsSync(runChecks)) {
  const result = spawnSync(process.execPath, [runChecks, "fast"], {
    cwd: root,
    env: process.env,
    stdio: "inherit",
  });
  process.exit(result.status ?? 1);
}

const PROTOCOL_VERSION = "2026-07-28";
const REQUEST_TIMEOUT_MS = 60_000;
const binary = fileURLToPath(new URL("../bin/machine-mcp.mjs", import.meta.url));
const marker = `installed-package-smoke-${process.pid}-${Date.now()}`;

function requestMeta() {
  return {
    "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "machine-bridge-installed-smoke", version: "1" },
  };
}

async function waitForClose(closed, timeoutMs) {
  let timer;
  try {
    return await Promise.race([closed, new Promise((resolve) => {
      timer = setTimeout(() => resolve({ code: "timeout" }), timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const tempRoot = await mkdtemp(join(tmpdir(), "mbm-installed-smoke-"));
  const workspace = join(tempRoot, "workspace");
  const stateDir = join(tempRoot, "state");
  let child;
  let childClosed;
  let primaryError;
  let toolCount;

  try {
    await mkdir(workspace, { mode: 0o700 });
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(join(workspace, "smoke.txt"), marker + "\n", { encoding: "utf8", mode: 0o600 });
    child = spawn(process.execPath, [
      binary, "stdio", "--workspace", workspace, "--state-dir", stateDir,
    ], { cwd: workspace, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    childClosed = new Promise((resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    toolCount = await checkStdio(child, childClosed);
  } catch (error) {
    primaryError = error;
  }

  try {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      // Signal delivery is not settlement; on Windows the cwd can remain locked.
      if ((await waitForClose(childClosed, 5_000)).code === "timeout") {
        child.unref();
        throw new Error("stdio child close was not observed; temporary files were retained");
      }
    }
    await rm(tempRoot, { recursive: true, force: true });
  } catch (error) {
    if (primaryError) {
      throw new AggregateError([primaryError, error], primaryError.message + "; cleanup failed: " + error.message);
    }
    throw error;
  }
  if (primaryError) throw primaryError;
  console.log("installed package smoke passed: " + toolCount + " tools, discovery, and read_file round-trip");
}

async function checkStdio(child, childClosed) {
  let stderr = "";
  let channelError;
  const pending = new Map();
  const failChannel = (error) => {
    channelError ??= error;
    for (const waiter of pending.values()) waiter.reject(channelError);
  };
  child.on("error", failChannel);
  child.stdin.on("error", failChannel);
  child.stdout.on("error", failChannel);
  child.stderr.on("error", failChannel);
  void childClosed.then(() => {
    if (pending.size) failChannel(new Error("stdio server closed before the response"));
  });

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("error", failChannel);
  lines.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      failChannel(new Error("installed package emitted non-JSON stdout during the stdio smoke"));
      return;
    }
    pending.get(message?.id)?.resolve(message);
  });
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-16 * 1024);
  });

  try {
    const call = async (id, method, params) => {
      if (channelError) throw channelError;
      let timer;
      try {
        return await new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error("installed package did not answer " + method + " within " + REQUEST_TIMEOUT_MS + "ms"));
          }, REQUEST_TIMEOUT_MS);
          pending.set(id, { resolve, reject });
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });
      } finally {
        clearTimeout(timer);
        pending.delete(id);
      }
    };

    const discovered = await call(1, "server/discover", { _meta: requestMeta() });
    if (discovered.error) throw new Error(`server/discover failed: ${JSON.stringify(discovered.error)}`);
    if (discovered.result?.resultType !== "complete") {
      throw new Error("server/discover did not return a complete result");
    }
    const serverInfo = discovered.result?._meta?.["io.modelcontextprotocol/serverInfo"];
    if (serverInfo?.name !== "machine-bridge-mcp") {
      throw new Error(`server/discover returned unexpected serverInfo: ${JSON.stringify(serverInfo)}`);
    }

    const listed = await call(2, "tools/list", { _meta: requestMeta() });
    if (listed.error) throw new Error(`tools/list failed: ${JSON.stringify(listed.error)}`);
    const tools = listed.result?.tools;
    if (!Array.isArray(tools) || !tools.some((tool) => tool?.name === "read_file")) {
      throw new Error("tools/list did not expose read_file");
    }

    const read = await call(3, "tools/call", {
      _meta: requestMeta(),
      name: "read_file",
      arguments: { path: "smoke.txt", start_line: 1, end_line: 1 },
    });
    if (read.error) throw new Error(`tools/call read_file failed: ${JSON.stringify(read.error)}`);
    if (read.result?.isError !== false || read.result?.resultType !== "complete") {
      throw new Error(`tools/call read_file did not succeed: ${JSON.stringify(read.result).slice(0, 500)}`);
    }
    if (read.result?.structuredContent?.content !== `${marker}\n`) {
      throw new Error(`tools/call read_file returned unexpected content: ${JSON.stringify(read.result?.structuredContent).slice(0, 500)}`);
    }

    child.stdin.end();
    const closed = await waitForClose(childClosed, 10_000);
    if (closed.code !== 0) {
      throw new Error("installed package stdio server exited with " + JSON.stringify(closed)
        + (stderr ? "; stderr: " + stderr.trim() : ""));
    }
    if (channelError) throw channelError;
    return tools.length;
  } finally {
    lines.close();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

main().catch((error) => {
  console.error(`installed package smoke failed: ${error?.message || String(error)}`);
  process.exitCode = 1;
});
