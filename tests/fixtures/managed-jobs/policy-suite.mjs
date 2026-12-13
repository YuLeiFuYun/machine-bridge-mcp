import { runManagedJobPolicyScenarios } from "./policy-scenarios.mjs";

const started = performance.now();
try { await runManagedJobPolicyScenarios(); }
finally { console.log("managed jobs policy duration_ms=" + Math.round(performance.now() - started)); }
