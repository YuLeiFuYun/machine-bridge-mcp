import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureCoverageGeneration } from "../scripts/lib/verification.mjs";

test("coverage generation digest detects content, mode, and symlink changes", () => {
  const root = mkdtempSync(join(tmpdir(), "mbm-coverage-generation-"));
  try {
    mkdirSync(join(root, "src"));
    const source = join(root, "src", "module.mjs");
    writeFileSync(source, "export const value = 1;\n", { mode: 0o644 });
    const options = { roots: ["src"], files: [] };
    const baseline = captureCoverageGeneration(root, options);
    assert.equal(captureCoverageGeneration(root, options), baseline, "stable generation hash changed without filesystem drift");

    writeFileSync(source, "export const value = 2;\n", { mode: 0o644 });
    const contentChanged = captureCoverageGeneration(root, options);
    assert.notEqual(contentChanged, baseline, "content drift was absent from coverage generation identity");

    writeFileSync(source, "export const value = 1;\n", { mode: 0o644 });
    chmodSync(source, process.platform === "win32" ? 0o444 : 0o600);
    const modeChanged = captureCoverageGeneration(root, options);
    assert.notEqual(modeChanged, baseline, "POSIX mode drift was absent from coverage generation identity");

    chmodSync(source, 0o644);
    symlinkSync("module.mjs", join(root, "src", "alias.mjs"));
    assert.notEqual(captureCoverageGeneration(root, options), baseline, "symlink topology was absent from coverage generation identity");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("private V8 reuse needs every successful producer and an unchanged report for every fixture", async () => {
  const { createFullCoverageContext, loadFullCoverageContext, visitCoverageReports } = await import("../scripts/full-coverage.mjs");
  const { spawnSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "mbm-coverage-session-")));
  const selected = new Map([["first", ["one.mjs"]], ["second", ["two.mjs"]]]);
  const a = createFullCoverageContext(root, selected);
  const b = createFullCoverageContext(root, selected);
  const env = a.taskEnvironments.get("coverage:test");
  const path = env.MBM_CHECK_FULL_COVERAGE_CONTEXT;
  const child = () => spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { loadFullCoverageContext, visitCoverageReports } from "${new URL("../scripts/full-coverage.mjs", import.meta.url)}";
    const scopes = loadFullCoverageContext(process.cwd(), new Map(${JSON.stringify([...selected])}));
    visitCoverageReports(process.cwd(), scopes, () => {});
  `], { cwd: root, env: { ...process.env, ...env }, encoding: "utf8" });
  try {
    assert.equal(loadFullCoverageContext(root, selected, {}), null);
    assert.notEqual(env.NODE_V8_COVERAGE, b.taskEnvironments.get("coverage:test").NODE_V8_COVERAGE);
    assert.throws(() => b.onTaskSuccess("first"), /missing or excessive/);
    for (const [name, [file]] of [...selected].reverse()) {
      fs.writeFileSync(join(root, file), "export const value = 1;");
      const result = spawnSync(process.execPath, [file], {
        cwd: root, env: { ...process.env, ...a.taskEnvironments.get(name) },
      });
      assert.equal(result.status, 0);
      a.onTaskSuccess(name);
      if (name === "second") assert.equal(fs.existsSync(path), false);
    }
    assert.throws(() => loadFullCoverageContext(root, selected, env), /parent mismatch/);
    const ok = child();
    assert.equal(ok.status, 0, ok.stderr);
    const dir = a.taskEnvironments.get("first").NODE_V8_COVERAGE;
    assert.throws(() => visitCoverageReports(root, [{ directory: dir, files: ["two.mjs"] }], () => {}), /missing V8 execution/);
    const report = join(dir, fs.readdirSync(dir)[0]);
    fs.appendFileSync(report, " ");
    assert.match(child().stderr, /changed after task completion/);
    fs.unlinkSync(report);
    assert.match(child().stderr, /missing or excessive/);
    fs.writeFileSync(join(root, "package-lock.json"), "{}");
    assert.match(child().stderr, /generation mismatch/);
  } finally {
    a.dispose();
    b.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
  assert.equal(fs.existsSync(path), false);
});
