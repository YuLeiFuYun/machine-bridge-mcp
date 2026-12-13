import { join } from "node:path";
import { BridgeError } from "../core/errors.mjs";
import { readBoundedRegularFileSync } from "../core/secure-file.mjs";

export const MANAGED_JOB_PLAN_VERSION = 1;

/** A matching digest proves identity, not that this runtime understands the plan. */
export function assertSupportedManagedJobPlan(plan) {
  if (plan?.version !== MANAGED_JOB_PLAN_VERSION) {
    throw new BridgeError("conflict", "managed job plan version is unsupported; retain state and use a compatible runtime", {
      retryable: false, details: { reason: "unsupported_plan_version" },
    });
  }
}

// Existing terminal records normally have no plan. A damaged non-JSON residue
// remains eligible for scrubbing only behind independently verified terminal
// evidence. An unreadable file or an unknown plan version is never residue.
export function checkRetainedPlanVersion(dir, { terminal = false } = {}) {
  let bytes;
  try {
    bytes = readBoundedRegularFileSync(join(dir, "plan.json"), 1024 * 1024, "managed job plan", {
      verifyPathIdentity: true, rejectMultipleLinks: true,
    });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  let plan;
  try { plan = JSON.parse(text); }
  catch (error) {
    if (terminal && error instanceof SyntaxError) return;
    throw error;
  }
  assertSupportedManagedJobPlan(plan);
}
