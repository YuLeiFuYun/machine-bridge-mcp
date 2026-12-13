import { registerHooks } from "node:module";
import { join } from "node:path";
import { ResourceCoordinator } from "../managed-job-resource-admission-fixture.mjs";
import { writeManagedJobCancellation } from "../../../src/local/jobs/directory.mjs";
import { BridgeError } from "../../../src/local/core/errors.mjs";

const dir = process.argv[process.argv.indexOf("--job-dir") + 1];
const fault = process.env.MBM_FIXTURE_FAULT;
let calls = 0;
const acquire = ResourceCoordinator.prototype.acquire;
ResourceCoordinator.prototype.acquire = async function (...args) {
  const ordinal = calls++;
  if (fault === "admission" && ordinal === 1) {
    throw new BridgeError("unavailable", "private diagnostic fixture", { details: { reason: "resource_admission" } });
  }
  const lease = await acquire.apply(this, args);
  const release = lease.release.bind(lease);
  lease.release = async () => {
    const result = await release();
    if (fault === "late" && ordinal === 0) writeManagedJobCancellation(join(dir, "cancel"));
    if (fault === "release" && ordinal === 1) throw new Error("private diagnostic fixture");
    return result;
  };
  return lease;
};
if (fault === "status") {
  const runner = new URL("../../../src/local/jobs/runner.mjs", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "../core/exclusive-file.mjs" && context.parentURL === runner) {
        return { url: new URL("./status-fault.mjs", import.meta.url).href, shortCircuit: true };
      }
      return nextResolve(specifier);
    },
  });
}
