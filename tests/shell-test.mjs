import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cloudflareCommand, wranglerCommand } from "../src/local/deploy/cloudflare-cli.mjs";
import { executionEnv, runExecutable } from "../src/local/process/shell-exec.mjs";

const root = await mkdtemp(join(tmpdir(), "mbm-wrangler-command-"));
try {
  const script = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  await mkdir(join(root, "node_modules", "wrangler", "bin"), { recursive: true });
  await writeFile(script, "process.exit(0);\n", "utf8");
  const node = resolve(root, "synthetic-node");
  const command = wranglerCommand({ packageRoot: root, node });
  if (command.cmd !== node) throw new Error("Wrangler command did not use the explicit Node executable");
  const canonicalScript = realpathSync(script);
  if (JSON.stringify(command.argsPrefix) !== JSON.stringify([canonicalScript])) {
    throw new Error(`Wrangler command did not use the canonical package JavaScript entrypoint: ${JSON.stringify(command)}`);
  }
  if (command.cmd.endsWith(".cmd") || command.argsPrefix.some((value) => value.endsWith(".cmd"))) {
    throw new Error("Wrangler command regressed to a Windows command-shell shim");
  }
  const cfScript = join(root, "node_modules", "cf", "bin", "cf");
  await mkdir(join(root, "node_modules", "cf", "bin"), { recursive: true });
  await writeFile(cfScript, "process.exit(0);\n", "utf8");
  const cf = cloudflareCommand({ packageRoot: root, node });
  if (cf.cmd !== node || cf.argsPrefix[0] !== realpathSync(cfScript)) throw new Error("cf did not use its canonical Node entrypoint");
  const previousPassEnv = process.env.MBM_PASS_ENV;
  const previousPrivateValue = process.env.MBM_SHELL_TEST_PRIVATE;
  try {
    process.env.MBM_PASS_ENV = "true";
    process.env.MBM_SHELL_TEST_PRIVATE = "must-not-be-inherited";
    const minimal = executionEnv(root, { runtimeDir: root });
    if (minimal.MBM_SHELL_TEST_PRIVATE !== undefined) {
      throw new Error("minimal execution environment was widened by an ambient process override");
    }
    if (minimal.HOME !== join(root, "home") || minimal.MBM_WORKSPACE !== root) {
      throw new Error("minimal execution environment lost its private runtime identity");
    }
    const full = executionEnv(root, { fullEnv: true, runtimeDir: root });
    if (full.MBM_SHELL_TEST_PRIVATE !== "must-not-be-inherited") {
      throw new Error("explicit full execution environment no longer inherits the parent environment");
    }
  } finally {
    if (previousPassEnv === undefined) delete process.env.MBM_PASS_ENV;
    else process.env.MBM_PASS_ENV = previousPassEnv;
    if (previousPrivateValue === undefined) delete process.env.MBM_SHELL_TEST_PRIVATE;
    else process.env.MBM_SHELL_TEST_PRIVATE = previousPrivateValue;
  }
  const deniedSpawn = await runExecutable("synthetic-command", [], {
    capture: true,
    allowFailure: true,
    spawnProcess() {
      throw Object.assign(new Error("synthetic spawn denied"), { code: "EPERM" });
    },
  });
  if (deniedSpawn.code !== 127 || deniedSpawn.timed_out || deniedSpawn.termination_settled !== true
      || !deniedSpawn.stderr.includes("synthetic spawn denied")) {
    throw new Error("allowFailure did not convert a synchronous spawn denial into a bounded command result");
  }

  // runExecutable uses attachChildProcessSettlement and clears escalation timers on close.
  const settledResult = await runExecutable("synthetic-command", [], {
    capture: true,
    spawnProcess() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      queueMicrotask(() => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      return child;
    },
  });
  if (settledResult.code !== 0 || settledResult.timed_out !== false || settledResult.termination_settled !== true) {
    throw new Error("runExecutable settlement failed on fake child process");
  }
  const timedOutResult = await runExecutable(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
    capture: true,
    allowFailure: true,
    timeoutMs: 25,
  });
  if (timedOutResult.code !== 124 || timedOutResult.timed_out !== true) {
    throw new Error("runExecutable did not settle timeout cleanly on child close");
  }
  if (process.platform !== "win32") {
    const target = join(root, "real-wrangler.js");
    await writeFile(target, "process.exit(0);\n", "utf8");
    await rm(script);
    await symlink(target, script);
    expectThrow(() => wranglerCommand({ packageRoot: root, node }), "real regular file");
    await rm(cfScript);
    await symlink(target, cfScript);
    expectThrow(() => cloudflareCommand({ packageRoot: root, node }), "real regular file");
  }
  console.log("Wrangler executable boundary test ok");
} finally {
  await rm(root, { recursive: true, force: true });
}

function expectThrow(callback, expected) {
  try { callback(); } catch (error) {
    if (String(error?.message || error).includes(expected)) return;
    throw error;
  }
  throw new Error(`expected throw containing: ${expected}`);
}
