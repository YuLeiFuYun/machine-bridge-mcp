import { pipeline } from "node:stream/promises";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { fileURLToPath } from "node:url";

// The fixture groups own different workspaces but set process-wide environment
// variables. Run each group in its own Node process, with only two in flight.
const files = ["settlement-scenarios.mjs", "policy-suite.mjs", "execution-suite.mjs"]
  .map((file) => fileURLToPath(new URL("./fixtures/managed-jobs/" + file, import.meta.url)));
const events = run({ files, isolation: "process", concurrency: 2 });
events.on("test:fail", () => { process.exitCode = 1; });
await pipeline(events, new spec(), process.stdout, { end: false });
