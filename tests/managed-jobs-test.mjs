import { runManagedJobPolicyScenarios } from "./fixtures/managed-jobs/policy-scenarios.mjs";
import { runManagedJobExecutionScenarios } from "./fixtures/managed-jobs/execution-scenarios.mjs";

for (const [phase, run] of [["policy", runManagedJobPolicyScenarios], ["execution", runManagedJobExecutionScenarios]]) {
  const started = performance.now();
  try { await run(); }
  finally { console.log("managed jobs " + phase + " duration_ms=" + Math.round(performance.now() - started)); }
}
await import("./fixtures/managed-jobs/settlement-scenarios.mjs");

console.log("managed jobs/resources integration test ok");
