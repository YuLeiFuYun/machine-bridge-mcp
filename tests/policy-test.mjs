import assert from "node:assert/strict";
import test from "node:test";
import contract from "../src/shared/policy-contract.json" with { type: "json" };
import { resolvePolicy } from "../src/local/cli/cli-admin.mjs";
import {
  DEFAULT_POLICY_REVISION,
  PolicyGate,
  assertToolAllowed,
  expandToolGroupNames,
  intersectPolicies,
  matchingProfile,
  normalizePolicy,
  policyAllowsAvailability,
  policyProfile,
  toolNamesForPolicy,
} from "../src/local/core/policy.mjs";
import { BridgeError } from "../src/local/core/errors.mjs";

test("policy contract, profile normalization, intersection, and PolicyGate enforce exact capabilities", () => {
  assert.equal(DEFAULT_POLICY_REVISION, contract.revision, "policy revision drifted from shared contract");
  for (const inherited of ["constructor", "__proto__", "hasOwnProperty", "toString", "valueOf"]) {
    assert.throws(
      () => policyProfile(inherited),
      (error) => error instanceof BridgeError && error.code === "invalid_request",
    );
    assert.throws(() => resolvePolicy({ profile: inherited }, {}), /--profile must be one of/);
  }
  const repairedUnknown = normalizePolicy({
    profile: "constructor", origin: "custom", revision: contract.revision,
    allowWrite: true, execMode: "direct", unrestrictedPaths: false, minimalEnv: true, exposeAbsolutePaths: false,
  });
  assert(repairedUnknown.profile === "custom" && repairedUnknown.allowWrite && repairedUnknown.execMode === "direct", "unknown persisted profile was not repaired to an explicit custom policy");

  for (const name of Object.keys(contract.profiles)) {
    const policy = policyProfile(name);
    assert(policy.profile === name, `${name} profile identity drifted`);
    assert(Object.isFrozen(policy), `${name} normalized policy is mutable`);
    assert(matchingProfile(policy) === name, `${name} profile is not recognized by capability matching`);
  }
  assert(matchingProfile({ allowWrite: true, execMode: "direct", unrestrictedPaths: true, minimalEnv: false, exposeAbsolutePaths: true }) === "custom",
    "an unnamed capability combination was reported as a canonical profile");
  assert(intersectPolicies(policyProfile("full"), policyProfile("full"), { origin: "effective" }).profile === "full");
  assert(intersectPolicies(policyProfile("full"), policyProfile("agent"), { origin: "effective" }).profile === "agent");
  assert(intersectPolicies(policyProfile("full"), policyProfile("edit"), { origin: "effective" }).profile === "edit");
  assert(intersectPolicies(policyProfile("full"), policyProfile("review"), { origin: "effective" }).profile === "review");

  const cliPolicy = resolvePolicy({}, {});
  const policyUpdatedAt = "2026-07-13T00:00:00.000Z";
  cliPolicy.updatedAt = policyUpdatedAt;
  assert(cliPolicy.updatedAt === policyUpdatedAt, "CLI policy state rejected persistence metadata");
  assert(Object.isSealed(cliPolicy), "CLI policy state accepts undeclared fields");
  assert(!Object.isFrozen(cliPolicy), "CLI policy state rejected its writable metadata field");
  assert(Reflect.set(cliPolicy, "profile", "review") === false, "CLI policy capability field remained writable");
  assert(cliPolicy.profile === contract.defaultProfile, "CLI policy capability was mutated");
  assert(Object.isFrozen(normalizePolicy(cliPolicy)), "canonical policy normalization lost immutability");

  const review = policyProfile("review");
  const edit = policyProfile("edit");
  const agent = policyProfile("agent");
  const full = policyProfile("full");
  assert(policyAllowsAvailability(review, "always"), "review lost read-only availability");
  assert(!policyAllowsAvailability(review, "write"), "review gained write availability");
  assert(policyAllowsAvailability(edit, "write"), "edit lost write availability");
  assert(!policyAllowsAvailability(edit, "direct-exec"), "edit gained direct execution");
  assert(policyAllowsAvailability(agent, "write+direct-exec"), "agent lost managed-job start capability");
  assert(!policyAllowsAvailability(normalizePolicy({ profile: "custom", allowWrite: false, execMode: "direct" }), "write+direct-exec"), "custom direct-exec without write can start persistent jobs");
  assert(policyAllowsAvailability(full, "full"), "canonical full lost full availability");

  const reviewNames = new Set(toolNamesForPolicy(review));
  assert(reviewNames.has("list_jobs") && reviewNames.has("read_job") && reviewNames.has("list_local_resources"), "read-only job/resource introspection is not available to review");
  assert(!reviewNames.has("start_job") && !reviewNames.has("cancel_job"), "review gained managed-job mutations");
  const agentNames = new Set(toolNamesForPolicy(agent));
  assert(agentNames.has("start_job"), "agent cannot start a job despite write and direct-exec capabilities");

  const gate = new PolicyGate(review);
  assert(gate.allows("read_file") && !gate.allows("write_file"), "PolicyGate inventory is inconsistent");
  assert.throws(() => gate.assert("write_file"), (error) => error instanceof BridgeError && error.code === "policy_denied");
  assert.throws(() => assertToolAllowed(review, "does_not_exist"), (error) => error instanceof BridgeError && error.code === "not_found");
});

test("progressive tool-group projection narrows policy inventory without exceeding policy ceiling", () => {
  assert.equal(expandToolGroupNames(null), null);
  assert.equal(expandToolGroupNames([]), null);

  const browserWithCore = expandToolGroupNames(["browser"]);
  assert(browserWithCore instanceof Set);
  assert(browserWithCore.has("read_file"), "core cornerstone tool missing when includeCore defaults to true");
  assert(browserWithCore.has("browser_inspect_page"), "requested browser group tool missing");
  assert(!browserWithCore.has("git_commit"), "unrequested git group tool leaked into browser projection");

  const gitOnly = expandToolGroupNames(["git"], { includeCore: false });
  assert(gitOnly instanceof Set);
  assert(gitOnly.has("git_diff") && !gitOnly.has("read_file"), "includeCore: false failed to exclude core tools");

  const coreExplicit = expandToolGroupNames(["core"], { includeCore: false });
  assert(coreExplicit instanceof Set && coreExplicit.has("server_info") && coreExplicit.has("read_file"));

  const full = policyProfile("full");
  const review = policyProfile("review");
  const fullGitOnly = new Set(toolNamesForPolicy(full, { toolGroups: ["git"], includeCore: false }));
  assert(fullGitOnly.has("git_diff") && fullGitOnly.has("git_commit") && !fullGitOnly.has("exec_command"));

  const reviewGitOnly = new Set(toolNamesForPolicy(review, { toolGroups: ["git"], includeCore: false }));
  assert(reviewGitOnly.has("git_diff") && !reviewGitOnly.has("git_commit"), "toolGroups exceeded active policy ceiling");

  const fullGate = new PolicyGate(full);
  const projectedDefs = fullGate.definitions({ toolGroups: ["git"], includeCore: false });
  const projectedNames = fullGate.names({ toolGroups: ["git"], includeCore: false });
  assert.deepEqual(projectedDefs.map((tool) => tool.name), projectedNames);
  assert.equal(projectedDefs.every((tool) => !("availability" in tool)), true);
});
