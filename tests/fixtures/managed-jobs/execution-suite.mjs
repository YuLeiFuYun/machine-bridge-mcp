import { runManagedJobExecutionScenarios } from "./execution-scenarios.mjs";

const started = performance.now();
try { await runManagedJobExecutionScenarios(); }
finally { console.log("managed jobs execution duration_ms=" + Math.round(performance.now() - started)); }
