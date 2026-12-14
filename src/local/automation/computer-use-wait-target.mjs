import { BridgeError, errorCode } from "../core/errors.mjs";
import { createMonotonicDeadline } from "../core/timing.mjs";
import { applicationMatchesSelector, staleSnapshot } from "./computer-use-geometry.mjs";
import { inventory, locateComputerRef, normalizeComputerLocator, ownerMatches, sameLocatorHit, sameSurface, LOCATOR_BACKOFF_MS } from "./computer-use-locator.mjs";
import { computerActRemainingTimeoutSeconds, normalizeExpectation, publicPostObservationError } from "./computer-use-policies.mjs";
import { browserSnapshotIdentity } from "./computer-use-verification.mjs";
import { observationDiff } from "./computer-use-observation.mjs";

// One mutation followed by read-only observations. An existing match, a larger
// post-action search scope or an incomplete baseline cannot prove a transition.
export function normalizeActionExpectation(snapshot, action, target, args) {
  const { observation, privateState } = snapshot;
  const { surface } = observation;
  const raw = args.expect;
  if (!raw || !Object.hasOwn(raw, "locate")) return normalizeExpectation(surface, action, target, raw);
  const query = normalizeComputerLocator(raw.locate);
  if (!query || Array.isArray(raw) || Object.keys(raw).length !== 1 || Object.hasOwn(raw.locate, "wait_ms")
      || query.state === "disabled" || target?.kind !== "ref" || action === "drag" || action === "set_value"
      || normalizeExpectation(surface, action, target, undefined) || (args.wait_for && args.wait_for !== "none")) {
    throw new BridgeError("invalid_request", "expect.locate requires a single ref action, one actionable locator and no other conditions or intrinsic checks");
  }
  if (surface === "application") {
    const scope = privateState.application_inspection;
    if ((args.post_max_depth !== undefined && args.post_max_depth !== scope?.max_depth)
        || (args.include_menus !== undefined && args.include_menus !== scope?.include_menus)) {
      throw new BridgeError("invalid_request", "expect.locate must preserve the observed application depth and menu scope");
    }
    if (!ownerMatches(target, privateState)
        || observation.semantic.elements.filter((item) => applicationMatchesSelector(item, target.selector)).length !== 1) {
      throw staleSnapshot("the first action must be unambiguous and bound to the observed window");
    }
  }
  target.locate_anchor = true;
  const before = locateComputerRef(snapshot, query);
  if (before.status !== "not_found") {
    throw new BridgeError("conflict", "the next control must be absent from a complete initial observation", {
      details: { reason: "locate_baseline_" + before.status, side_effects_started: false },
    });
  }
  return { locate: { ...raw.locate } };
}

function captureOptions(snapshot, args, locate) {
  const { surface, target } = snapshot.observation;
  const scope = snapshot.privateState.application_inspection;
  const options = surface === "browser" ? {
    tab_id: target.tab_id, max_frames: 64, all_frames: true,
    max_elements: args.post_max_elements ?? 180, max_ax_nodes: args.post_max_ax_nodes ?? 180,
  } : {
    application: target.application, max_depth: scope.max_depth,
    max_elements: args.post_max_elements ?? 200, include_menus: scope.include_menus,
  };
  return { surface, ...options, include_values: false, locate };
}

function verdict(snapshot, target, current) {
  const browser = snapshot.observation.surface === "browser";
  const { observation, privateState } = current;
  if (!sameSurface(snapshot, current)) {
    return "locate_target_changed";
  }
  const result = observation.locate;
  if (result.status !== "unique") return "locate_" + result.status;
  const { entries } = inventory(current);
  const match = entries.find(({ element }) => element.ref === result.ref);
  if (!match || match.element.enabled !== true || match.element.visible !== true) return "locate_incomplete";
  if (browser) {
    if (match.frame.frame_id !== target.frame_id) return "locate_wrong_frame";
    if (!browserSnapshotIdentity(match.element)) return "locate_incomplete";
  } else {
    if (!ownerMatches(match.binding, privateState)) return "locate_target_changed";
    const selector = match.binding.selector;
    if (entries.filter(({ element }) => applicationMatchesSelector(element, selector)).length !== 1) return "locate_ambiguous";
  }
  return "locate_unique";
}

function errorReason(error) {
  switch (errorCode(error)) {
    case "cancelled": return "locate_cancelled";
    case "timeout": return "locate_timeout";
    case "conflict": return "locate_target_changed";
    default: return "locate_unavailable";
  }
}

export async function waitForNextTarget(ctx, {
  snapshot, target, args, expectation, dispatchStatus, postScreenshotPolicy, actionDeadline, verifyTimeoutSeconds,
}, context) {
  const verification = createMonotonicDeadline(verifyTimeoutSeconds * 1000, ctx.now);
  const remaining = () => Math.min(verification.remainingMs(), actionDeadline.remainingMs());
  // AX capture can make several RPCs. Each one must see both deadlines,
  // not a fresh budget or the original action deadline alone.
  const deadline = {
    // RPCs take integral seconds. Use elapsed whole milliseconds for RPC
    // admission so sub-ms setup cannot consume an entire one-second budget.
    // Keep the precise clock for expiry and never round up the action budget.
    remainingMs: () => Math.min(actionDeadline.remainingMs(), Math.ceil(verification.remainingMs())),
    elapsedMs: verification.elapsedMs,
    expired: () => remaining() <= 0,
  };
  let attempts = 0;
  const outcome = (reason, postCapture = null, observedDiff = null, postCaptureError = "") => {
    const matched = reason === "locate_unique";
    const inconclusive = !matched && reason !== "locate_not_found";
    const verificationProbe = {
      requested: true, matched, inconclusive, reason, attempts,
      waited_ms: Math.floor(deadline.elapsedMs()),
      post_checks: [{ condition: "locate", matched, inconclusive, evidence_source: snapshot.observation.surface === "browser" ? "browser_semantic" : "application_accessibility" }],
    };
    return { postCapture, observedDiff, postCaptureError, verificationProbe };
  };
  if (dispatchStatus !== "completed") return outcome("locate_dispatch_unknown");
  const options = captureOptions(snapshot, args, expectation.locate);
  const timeout = () => computerActRemainingTimeoutSeconds(deadline, verifyTimeoutSeconds);
  const observe = async (includeScreenshot) => {
    ctx.throwIfCancelled(context);
    const seconds = timeout();
    if (!seconds) throw new BridgeError("timeout", "next control wait expired");
    attempts++;
    const current = await ctx.capture({
      ...options, include_screenshot: includeScreenshot, timeout_seconds: seconds,
    }, context, deadline, false);
    ctx.throwIfCancelled(context);
    if (remaining() <= 0) throw new BridgeError("timeout", "next control wait expired");
    return current;
  };

  try {
    let current = await observe(false);
    let status = verdict(snapshot, target, current);
    for (const delay of LOCATOR_BACKOFF_MS) {
      if (status !== "locate_not_found" || remaining() < delay + 1000) break;
      for (let left = delay; left > 0; left -= 250) {
        await ctx.sleep(Math.min(250, left));
        ctx.throwIfCancelled(context);
        if (remaining() <= 0) return outcome("locate_timeout");
      }
      if (!timeout()) break;
      current = await observe(false);
      status = verdict(snapshot, target, current);
    }
    if (status !== "locate_unique") return outcome(status);
    // An explicit screenshot is captured once and re-verified. Never mix an
    // old semantic result with a newer image, or publish speculative probes.
    if (postScreenshotPolicy === "always") {
      const matched = current;
      current = await observe(true);
      status = verdict(snapshot, target, current);
      if (status !== "locate_unique") return outcome(status);
      if (!sameLocatorHit(matched, current)) return outcome("locate_target_changed");
    }
    const { observation, privateState } = current;
    const diff = observationDiff(snapshot.observation, observation, snapshot.privateState, privateState);
    ctx.throwIfCancelled(context);
    if (remaining() <= 0) return outcome("locate_timeout");
    privateState.delivered_refs = new Set([observation.locate.ref]);
    observation.snapshot_id = ctx.snapshots.add(observation, privateState);
    return outcome(status, current, diff);
  } catch (error) {
    return outcome(errorReason(error), null, null, publicPostObservationError(snapshot.observation.surface, error));
  }
}
