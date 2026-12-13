import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { isStrictChildPath } from "../../shared/path-containment.mjs";
import { ensureOwnerOnlyDirectorySync, readBoundedRegularFileWithInfoSync } from "../core/secure-file.mjs";
import { removePathSync } from "../core/exclusive-file.mjs";
import { inspectGitWorktreeRoot, safeReadDir, sanitizedGitEnv, worktreeGitBaseArgs } from "./directory.mjs";
import { StepFailure } from "./step-outcome.mjs";

// Called by the new owner only after prior child settlement and recovery
// lock handoff. Never remove the new runner.pid or a preserved worktree.
export function resetRecoveredInputs(runtimeDir, preserveWorktree) {
  let info;
  try { info = lstatSync(runtimeDir); }
  catch (error) { if (error?.code === "ENOENT") return; throw error; }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new StepFailure("runtime_identity_changed", null, { block: true });
  if (!preserveWorktree) return removePathSync(runtimeDir, { recursive: true, force: true });
  for (const entry of safeReadDir(runtimeDir)) {
    if (entry.name !== "worktree") removePathSync(join(runtimeDir, entry.name), { recursive: true, force: true });
  }
}

function worktreeIdentity(worktreeDir, relToRepoRoot) {
  const { buffer, identity: info } = readBoundedRegularFileWithInfoSync(join(worktreeDir, ".git"), 16 * 1024,
    "managed job worktree marker", { verifyPathIdentity: true, rejectMultipleLinks: true });
  const hash = createHash("sha256").update(buffer).digest("hex");
  return { relative_workspace: relToRepoRoot, marker: [info.dev, info.ino, info.ctimeNs, hash].join(":") };
}

export function recoverIsolatedWorktree(workspace, worktreeDir, runtimeDir, expected) {
  let info;
  try { info = lstatSync(worktreeDir); }
  catch (error) {
    if (error?.code === "ENOENT") throw new StepFailure("worktree_missing", error, { block: true });
    throw new StepFailure("worktree_probe_failed", error, { block: true });
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new StepFailure("worktree_identity_changed", null, { block: true });
  try {
    const { relToRepoRoot, gitCommand, repoRoot } = inspectGitWorktreeRoot(workspace, { runtimeDir });
    const current = worktreeIdentity(worktreeDir, relToRepoRoot);
    if (expected !== undefined && (expected?.relative_workspace !== relToRepoRoot || expected?.marker !== current.marker)) {
      throw new StepFailure("worktree_identity_changed", null, { block: true });
    }
    // Legacy V1 has no fingerprint: only an independently registered Git
    // worktree for this repo, with the original nested workspace, qualifies.
    const registered = execFileSync(gitCommand, [...worktreeGitBaseArgs(), "worktree", "list", "--porcelain", "-z"], {
      cwd: repoRoot, env: sanitizedGitEnv(), encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
    });
    const canonical = realpathSync.native(worktreeDir);
    const effective = join(canonical, relToRepoRoot);
    const matched = registered.split("\0").some((entry) => entry.startsWith("worktree ") && resolve(entry.slice(9)) === canonical);
    if (!matched || realpathSync.native(effective) !== effective) {
      throw new StepFailure("worktree_identity_changed", null, { block: true });
    }
    return effective;
  } catch (error) {
    if (error instanceof StepFailure) throw error;
    throw new StepFailure("worktree_probe_failed", error, { block: true });
  }
}

export function setupIsolatedWorktree(workspace, worktreeDir, runtimeDir) {
  const { gitCommand, repoRoot, relToRepoRoot } = inspectGitWorktreeRoot(workspace, { runtimeDir, verifyHead: true });
  ensureOwnerOnlyDirectorySync(dirname(worktreeDir));
  execFileSync(gitCommand, [...worktreeGitBaseArgs(), "worktree", "add", "--detach", worktreeDir, "HEAD"], {
    cwd: repoRoot, env: sanitizedGitEnv(), encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    identity: worktreeIdentity(worktreeDir, relToRepoRoot),
    effectiveWorktreeWorkspace: relToRepoRoot ? join(worktreeDir, relToRepoRoot) : worktreeDir,
  };
}

function remapStepCwd(stepCwd, workspace, worktreeDir) {
  if (resolve(stepCwd) === resolve(workspace)) return worktreeDir;
  if (isStrictChildPath(workspace, stepCwd)) {
    return join(worktreeDir, relative(workspace, stepCwd));
  }
  return stepCwd;
}

export function withIsolatedWorktreePlan(plan, effectiveWorktreeWorkspace, originalWorkspace = plan.workspace) {
  const remap = (steps) => steps.map((step) => ({
    ...step,
    cwd: remapStepCwd(step.cwd, originalWorkspace, effectiveWorktreeWorkspace),
  }));
  return {
    ...plan,
    workspace: effectiveWorktreeWorkspace,
    steps: remap(plan.steps),
    finally_steps: remap(plan.finally_steps),
  };
}
