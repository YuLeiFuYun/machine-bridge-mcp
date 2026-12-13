// @ts-check
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertSemanticBoundary,
  findSemanticCalls,
  getSemanticExports,
  getSemanticImports,
  hasSemanticImport,
  measureSemanticComplexity,
} from "./semantic-analyzer.mjs";
import { toolNamesForPolicy, policyProfile } from "../../src/local/core/policy.mjs";
import { AccountAccessGate } from "../../src/local/state/account-admin.mjs";
import { CODE_MODE_SDK_RESOURCE_URI, readHelpResource } from "../../src/shared/help-resources.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));

// 1. Verify semantic import extraction vs mechanical text search
const sampleCode = `
// import "./comment-fake.mjs";
const stringOnly = "import './string-fake.mjs'";
import { BridgeError, errorCode } from "./errors.mjs";
import defaultHelper from "./helper.mjs";
import * as shared from "../shared/protocol.mjs";
export { reExported } from "./re-export.mjs";

/*
  import "./block-comment-fake.mjs";
*/
export function doWork() {
  const ts = performance.now();
  // Date.now();
  return ts;
}
`;

const imports = getSemanticImports(sampleCode, "sample.mjs");
const specifiers = imports.map((i) => i.specifier);
assert.deepEqual(specifiers, ["./errors.mjs", "./helper.mjs", "../shared/protocol.mjs", "./re-export.mjs"]);
assert(!specifiers.includes("./comment-fake.mjs"), "semantic analyzer captured comment as import");
assert(!specifiers.includes("./string-fake.mjs"), "semantic analyzer captured string literal as import");
assert(!specifiers.includes("./block-comment-fake.mjs"), "semantic analyzer captured block comment as import");

assert(hasSemanticImport(sampleCode, "./errors.mjs", { requiredSymbols: ["BridgeError"] }));
assert(!hasSemanticImport(sampleCode, "./errors.mjs", { requiredSymbols: ["NonExistent"] }));
assert(!hasSemanticImport(sampleCode, "./comment-fake.mjs"));

// 2. Verify semantic call expression detection vs comment/string false positives
const perfCalls = findSemanticCalls(sampleCode, { memberObject: "performance", memberProperty: "now" });
assert.equal(perfCalls.length, 1, "did not find real performance.now() call");
assert.equal(perfCalls[0].line, 13, "call line mismatch");

const dateCalls = findSemanticCalls(sampleCode, { memberObject: "Date", memberProperty: "now" });
assert.equal(dateCalls.length, 0, "commented-out Date.now() was falsely detected as a call expression");

assert.deepEqual(findSemanticCalls("update(file, item.hunks, LIMIT, shared);", { callee: "update" })[0].argumentNames,
  ["file", "item.hunks", "LIMIT", "shared"]);
assert.deepEqual(findSemanticCalls('update("file", item[key], 42, make());', { callee: "update" })[0].argumentNames,
  [null, null, null, null]);

// 3. Verify semantic exports
const exports = getSemanticExports(sampleCode, "sample.mjs");
const exportNames = exports.map((e) => e.name);
assert(exportNames.includes("doWork"), "did not capture doWork export");
assert(exportNames.includes("reExported"), "did not capture reExported export");

// 4. Verify semantic complexity: comments vs real code lines
const complexity = measureSemanticComplexity(sampleCode, "sample.mjs");
assert(complexity.totalLines >= 16);
assert(complexity.codeLines < complexity.totalLines, "codeLines should exclude blank and comment-only lines");
assert(complexity.commentLines >= 4, "commentLines count mismatch");
assert(complexity.statementCount >= 4, "statementCount mismatch");

// 5. Verify assertSemanticBoundary
assert.doesNotThrow(() => {
  assertSemanticBoundary(sampleCode, {
    maxCodeLines: 50,
    requiredImports: ["./errors.mjs"],
    forbiddenImports: ["./forbidden.mjs"],
    forbiddenCalls: [{ memberObject: "Date", memberProperty: "now" }],
  }, "sample");
});

assert.throws(() => {
  assertSemanticBoundary(sampleCode, {
    forbiddenImports: ["./errors.mjs"],
  }, "sample");
}, /contains forbidden semantic import/);

assert.throws(() => {
  assertSemanticBoundary(sampleCode, {
    forbiddenCalls: [{ memberObject: "performance", memberProperty: "now" }],
  }, "sample");
}, /calls forbidden operation: performance\.now/);

// 6. Test on real production codebase files
const errorsMjsSource = readFileSync(join(root, "src", "local", "core", "errors.mjs"), "utf8");
const errorsExports = getSemanticExports(errorsMjsSource, "errors.mjs");
assert(errorsExports.some((e) => e.name === "BridgeError" && e.kind === "class"));
assert(errorsExports.some((e) => e.name === "actionableGuidance" && e.kind === "function"));
assert(errorsExports.some((e) => e.name === "publicError" && e.kind === "function"));

const resultSource = readFileSync(join(root, "src", "local", "core", "tool-result.mjs"), "utf8");
const resultExports = getSemanticExports(resultSource, "tool-result.mjs");
for (const symbol of ["MAX_TOOL_RESULT_BYTES", "normalizeToolResult"]) {
  assert(resultExports.some(({ name }) => name === symbol));
  assert(!errorsExports.some(({ name }) => name === symbol));
}
assert(hasSemanticImport(resultSource, "./errors.mjs", { requiredSymbols: ["BridgeError"] }));
const executor = readFileSync(join(root, "src", "local", "runtime", "tool-executor.mjs"), "utf8");
assert(hasSemanticImport(executor, "../core/tool-result.mjs", { requiredSymbols: ["normalizeToolResult"] }));
assert.equal(findSemanticCalls(executor, { callee: "normalizeToolResult" }).length, 1);

const computerUseSource = readFileSync(join(root, "src", "local", "automation", "computer-use.mjs"), "utf8");
assert(hasSemanticImport(computerUseSource, "./computer-use-policies.mjs"));
assert(hasSemanticImport(computerUseSource, "./computer-use-contracts.mjs"));

// 7. Verify modern modular architecture boundaries via AST
const workspacePathsSource = readFileSync(join(root, "src", "local", "files", "workspace-paths.mjs"), "utf8");
const workspacePathsExports = getSemanticExports(workspacePathsSource, "workspace-paths.mjs");
for (const expected of ["expandHome", "resolveWorkspace", "defaultFirstRunWorkspace", "ensureWorkspaceDirectory", "defaultStateRoot", "assertStateRootSeparatedFromWorkspace"]) {
  assert(workspacePathsExports.some((e) => e.name === expected), `workspace-paths.mjs missing expected semantic export: ${expected}`);
}

const stdioSource = readFileSync(join(root, "src", "local", "cli", "stdio.mjs"), "utf8");
assert(hasSemanticImport(stdioSource, "../shared/help-resources.mjs", { requiredSymbols: ["HELP_RESOURCES", "readHelpResource"] }),
  "stdio.mjs does not semantically import help resources");
assert(hasSemanticImport(stdioSource, "../shared/mcp-task-contract.mjs", { requiredSymbols: ["MCP_TASK_EXTENSION_ID", "isMcpTaskMethod", "validateMcpTaskRequest", "validateMcpTaskSubscription"] }),
  "stdio.mjs does not semantically import MCP task contracts");

const helpResourcesSource = readFileSync(join(root, "src", "shared", "help-resources.mjs"), "utf8");
const helpResourcesExports = getSemanticExports(helpResourcesSource, "help-resources.mjs");
assert(helpResourcesExports.some((e) => e.name === "HELP_RESOURCES"), "help-resources.mjs missing HELP_RESOURCES export");
assert(helpResourcesExports.some((e) => e.name === "readHelpResource"), "help-resources.mjs missing readHelpResource export");

// 8. Contract anchor: delegated process sandbox must remain policy-unreachable
// The delegated process sandbox is reached only through shell-family tools when executed
// by non-owner principals. Guarding all shell tools under owner-only authority and verifying
// zero reachable intersection ensures the sandbox remains strictly unreachable.
const securityContract = JSON.parse(readFileSync(join(root, "src", "shared", "tool-security-contract.json"), "utf8"));
const accessContract = JSON.parse(readFileSync(join(root, "src", "shared", "access-contract.json"), "utf8"));
const ownerOnly = new Set(accessContract.ownerOnlyTools);
const shellFamily = new Set(Object.entries(securityContract.tools)
  .filter(([, spec]) => spec.family === "shell").map(([name]) => name));

assert.ok(Array.from(shellFamily).every((tool) => ownerOnly.has(tool)),
  "all shell family tools must remain in ownerOnlyTools");

const accountAccessGate = new AccountAccessGate();
for (const [role, spec] of Object.entries(accessContract.roles)) {
  if (role === accessContract.ownerRole) continue;
  const reachable = toolNamesForPolicy(policyProfile(spec.profile, "explicit"))
    .filter((name) => !ownerOnly.has(name));
  const reachableShell = reachable.filter((name) => shellFamily.has(name));
  assert.equal(reachableShell.length, 0,
    `role ${role} can reach shell tool(s) [${reachableShell.join(", ")}]; delegated sandbox becomes policy-reachable`);
  const gateNames = new Set(accountAccessGate.names(role));
  for (const shellTool of shellFamily) {
    assert.equal(gateNames.has(shellTool), false, `AccountAccessGate exposed shell tool ${shellTool} to ${role}`);
    assert.throws(() => accountAccessGate.assert(role, shellTool), /reserved for the owner account|denied/i);
  }
  const relayAuthority = accountAccessGate.authority({
    account_id: "acct_0123456789abcdefghij",
    account_version: 1,
    client_id: `mcp_client_${"a".repeat(43)}`,
    family_id: `mcp_family_${"b".repeat(43)}`,
    role,
  }, policyProfile("full", "explicit"), "relay");
  assert.equal(relayAuthority.effectivePolicy.execMode, "off",
    `AccountAccessGate left execMode active for non-owner role ${role}`);
}

// 9. Contract anchor: Code Mode SDK resource must project valid TypeScript declarations
const sdkDeclarations = readHelpResource(CODE_MODE_SDK_RESOURCE_URI);
assert.ok(sdkDeclarations.startsWith("declare namespace mbm {"), "SDK d.ts must start with namespace mbm declaration");
assert.ok(sdkDeclarations.length > 5000, "SDK d.ts must contain generated tool declarations");

// 10. Contract anchor: role capability matrix and explicit progression
// Enforce explicit progression across roles and track delta tools between roles.
const roleProgression = ["reviewer", "editor", "operator", "owner"];
const roleTools = {};
for (const role of roleProgression) {
  const profileName = accessContract.roles[role].profile;
  const tools = toolNamesForPolicy(policyProfile(profileName, "explicit"))
    .filter((name) => role === accessContract.ownerRole || !ownerOnly.has(name));
  roleTools[role] = new Set(tools);
}
for (let index = 1; index < roleProgression.length; index += 1) {
  const previous = roleProgression[index - 1];
  const next = roleProgression[index];
  const missing = [...roleTools[previous]].filter((tool) => !roleTools[next].has(tool));
  assert.deepEqual(missing, [], `${next} must retain all ${previous} tools`);
  assert.ok(roleTools[next].size > roleTools[previous].size, `${next} must add tools beyond ${previous}`);
}
const operatorAdditions = [...roleTools.operator].filter((t) => !roleTools.editor.has(t));
assert.deepEqual(operatorAdditions, ["git_commit"], "operator role must explicitly add only git_commit over editor");

console.log("semantic architecture test ok");
