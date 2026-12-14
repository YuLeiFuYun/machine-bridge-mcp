import { BridgeError, errorCode } from "../core/errors.mjs";
import { createMonotonicDeadline } from "../core/timing.mjs";
import { clampInt, requiredString, requiredStringAllowEmpty } from "./computer-use-contracts.mjs";
import { browserObservationSemanticEpoch, normalizedWindowBounds } from "./computer-use-geometry.mjs";
import { rebindComputerRef } from "./computer-use-locator.mjs";
import { browserSnapshotIdentity } from "./computer-use-verification.mjs";
import { requiredComputerActRemainingTimeoutSeconds } from "./computer-use-policies.mjs";

// A form describes desired field states, not a sequence of arbitrary computer actions.
const FORM_KEYS = new Set(["surface", "snapshot_id", "action", "mode", "fields", "timeout_seconds", "verify_timeout_seconds"]);
const FIELD_KEYS = new Set(["ref", "action", "value"]);
const INPUT_TYPES = new Set(["", "text", "search", "email", "tel", "url"]);

function invalid(message) {
  throw new BridgeError("invalid_request", message);
}

function planFields(args) {
  if (Object.keys(args).some((key) => !FORM_KEYS.has(key))) invalid("unsupported computer form option");
  if (!Array.isArray(args.fields) || args.fields.length < 1 || args.fields.length > 6) invalid("computer form requires 1 to 6 fields");
  const textAction = args.surface === "browser" ? "fill" : "set_value";
  const refs = new Set();
  const fields = [];
  for (const field of args.fields) {
    if (!field || typeof field !== "object" || Array.isArray(field)
        || Object.keys(field).some((key) => !FIELD_KEYS.has(key))) invalid("invalid computer form field");
    const ref = requiredString(field.ref, "field.ref", 100);
    if (refs.has(ref)) invalid("computer form requires distinct field refs");
    refs.add(ref);
    const action = field.action;
    if (action === textAction) {
      fields.push({ action, ref, value: requiredStringAllowEmpty(field.value, "field.value", 4000) });
    } else if ((action === "check" || action === "uncheck") && !Object.hasOwn(field, "value")) {
      fields.push({ action, ref });
    } else invalid("unsupported computer form field action or value");
  }
  return fields;
}

function changed() {
  throw new BridgeError("conflict", "computer form target changed or cannot be verified; observe again", {
    details: { reason: "form_target_changed" },
  });
}

function browserGuard(observation, target, action) {
  const element = target.element;
  const frames = observation.semantic.frames;
  const top = frames.find((frame) => frame.frame_id === 0)?.document;
  const document = frames.find((frame) => frame.frame_id === target.frame_id)?.document;
  const epoch = browserObservationSemanticEpoch(observation);
  if (!epoch || top?.epoch !== epoch || observation.capture.navigation_coherent !== true
      || !document?.epoch || !URL.canParse(document.url) || !URL.canParse(observation.target.url)) changed();
  const tab = new URL(observation.target.url);
  if (!["https:", "http:"].includes(tab.protocol) || top.url !== observation.target.url) changed();
  const url = new URL(document.url);
  if (url.protocol !== tab.protocol || url.origin !== tab.origin) changed();
  if (element.visible !== true || element.disabled === true) changed();
  const input = element.tag === "input";
  if (action === "fill") {
    if (element.editable !== true || !(element.tag === "textarea" || (input && INPUT_TYPES.has(element.type)))) changed();
  } else if (!input || (element.type !== "checkbox" && !(action === "check" && element.type === "radio"))) changed();
  return {
    computer_form: true, expected_tab_url: top.url, expected_document_epoch: epoch,
    expected_frame_epoch: document.epoch, expected_frame_url: document.url,
  };
}

function applicationGuard(snapshot, target, action) {
  const windowId = snapshot.privateState.application_window_identity?.window_id;
  if (snapshot.privateState.application_inspection?.include_menus === true || !Number.isSafeInteger(windowId)
      || windowId < 1 || !normalizedWindowBounds(target.owner_window_bounds)
      || !normalizedWindowBounds(target.screen_box)) changed();
  const { role, subrole } = target.element;
  if (action === "set_value") {
    if ((role !== "AXTextField" && role !== "AXTextArea") || subrole === "AXSecureTextField") changed();
  } else if (role !== "AXCheckBox" && !(action === "check" && role === "AXRadioButton")) changed();
  return { computer_form: true, expected_window_id: windowId };
}

function bindField(ctx, first, snapshot, field) {
  const { observation, privateState } = snapshot;
  const ref = rebindComputerRef(first, snapshot, field.ref);
  if (!ref || (first === snapshot && ref !== field.ref)) changed();
  const target = ctx.resolveTarget(observation, privateState, observation.surface, field.action, { ref });
  const element = target.element;
  if (element.sensitive !== false || element.enabled !== true) changed();
  if (field.value === undefined && typeof element.checked !== "boolean") changed();
  target.form = observation.surface === "browser"
    ? browserGuard(observation, target, field.action) : applicationGuard(snapshot, target, field.action);
  return target;
}

function bindPlan(ctx, first, snapshot, fields) {
  const targets = fields.map((field) => bindField(ctx, first, snapshot, field));
  if (new Set(targets.map((item) => item.ref)).size !== fields.length) changed();
  if (targets.some((item) => item.frame_id !== targets[0].frame_id)) changed();
  const nodes = targets.map((target) => target.trusted_binding?.backend_node_id).filter(Number.isSafeInteger);
  if (new Set(nodes).size !== nodes.length) changed();
  return targets;
}

function fieldReceipt({ ref, action }, index) {
  return { index, ref, action, dispatch_status: "not_started", effect_status: "unknown" };
}

function receipt(plan, status, stopReason = "", postSnapshotId = null) {
  const { surface, mode, snapshotId, fields, steps } = plan;
  const complete = status === "completed";
  const started = steps.some((step) => step.dispatch_status !== "not_started");
  return {
    surface, action: "form", mode, snapshot_id: snapshotId, status,
    dispatch_status: complete ? "completed" : started ? "unknown" : "not_started",
    effect_status: complete ? "confirmed" : "unknown",
    field_count: fields.length,
    completed_count: steps.filter((step) => step.dispatch_status === "completed" && step.effect_status === "confirmed").length,
    steps, stop_reason: stopReason, post_snapshot_id: postSnapshotId,
    retry_guidance: { same_action_retry_allowed: false, next_step: status === "preview" ? "apply_form" : "computer_observe" },
  };
}

function requireTime(ctx, plan, context, limit = 60) {
  ctx.throwIfCancelled(context);
  return requiredComputerActRemainingTimeoutSeconds(plan.deadline, limit);
}

async function captureFields(ctx, plan, context, publish, timeoutSeconds) {
  const { surface, first, deadline } = plan;
  const target = first.observation.target;
  const inspection = first.privateState.application_inspection;
  const params = surface === "browser"
    ? { tab_id: target.tab_id, max_elements: 1000, max_frames: 64, max_ax_nodes: 180 }
    : { application: target.application, max_elements: 500, max_depth: inspection.max_depth, include_menus: inspection.include_menus };
  return ctx.capture({
    surface, ...params, timeout_seconds: timeoutSeconds, include_values: false, include_screenshot: false,
  }, context, deadline, publish);
}

function checkedEffect(target, field) {
  return target.element.checked === (field.action === "check") ? "confirmed" : "not_observed";
}

function stableResult(evidence) {
  if (evidence?.supported !== true || evidence.stable !== true || typeof evidence.matched !== "boolean") return "unknown";
  return evidence.matched ? "confirmed" : "not_observed";
}

async function verifyField(ctx, plan, context, field, target, post, result, verifyDeadline) {
  if (plan.surface === "browser" || field.action !== "set_value") {
    const effect = stableResult(result?.form_evidence);
    return effect !== "confirmed" || field.action === "fill" ? effect : checkedEffect(target, field);
  }
  const seconds = requireTime(ctx, plan, context, Math.max(1, Math.ceil(verifyDeadline.remainingMs() / 1000)));
  const probe = await ctx.verifyApplicationValueExpectation(post, target, field, result, context, seconds);
  if (!probe.available) return "unknown";
  return probe.matched ? "confirmed" : "not_observed";
}

// A later field can clear an earlier value or deselect a radio. Reuse the
// current post-state for toggles and do one bounded private final pass for text.
async function recheckPrior(ctx, plan, context, post, index, verifyDeadline) {
  // A re-render or timeout can interrupt the first binding. Pending items
  // must not inherit confirmation from an earlier snapshot on that path.
  const pending = [];
  for (let i = 0; i < index; i++) {
    if (plan.fields[i].value !== undefined && index !== plan.fields.length - 1) continue;
    plan.steps[i].effect_status = "unknown";
    pending.push(i);
  }
  for (const i of pending) {
    const field = plan.fields[i];
    const target = bindField(ctx, plan.first, post, field);
    if (verifyDeadline.expired() || plan.deadline.expired()) return "timeout";
    let effect;
    if (field.action === "fill") {
      const timeout = requireTime(ctx, plan, context, Math.max(1, Math.ceil(verifyDeadline.remainingMs() / 1000)));
      try {
        const result = await ctx.browser.verifyComputerFormField({
          ...target.form, tab_id: post.observation.target.tab_id,
          frame_id: target.frame_id, selector: { ref: target.ref }, expected_ref_identity: browserSnapshotIdentity(target.element),
          action: field.action, value: field.value, input_mode: "dom", timeout_seconds: timeout,
        }, context);
        effect = stableResult(result);
      } catch (error) {
        return formStopReason(error, "prior_effect_unknown");
      }
    } else if (field.action === "set_value") {
      effect = await verifyField(ctx, plan, context, field, target, post, null, verifyDeadline);
    } else effect = checkedEffect(target, field);
    ctx.throwIfCancelled(context);
    if (verifyDeadline.expired() || plan.deadline.expired()) return "timeout";
    plan.steps[i].effect_status = effect;
    if (effect !== "confirmed") return effect === "not_observed" ? "prior_effect_changed" : "prior_effect_unknown";
  }
  return "";
}

function formStopReason(error, fallback) {
  const code = errorCode(error);
  if (code === "cancelled" || code === "timeout") return code;
  if (code === "conflict") return "target_changed";
  return fallback;
}

async function applyField(ctx, plan, current, index, context) {
  const { fields, first, surface, deadline, verifySeconds } = plan;
  const field = fields[index];
  const target = bindPlan(ctx, first, current, fields)[index];
  ctx.authorizeTool("computer_act");
  requireTime(ctx, plan, context);
  await ctx.preflight(current.observation, current.privateState, surface, field.action, target, context, deadline);
  const args = surface === "browser" ? { input_mode: "dom", value: field.value } : { value: field.value };
  // claimAndDispatch claims synchronously. No other call can consume this generation
  // between the claim and handoff, and no field can inherit a previous claim.
  const handoff = ctx.claimAndDispatch({
    snapshot: current, surface, target, action: field.action, args, actionDeadline: deadline, actionTimeoutSeconds: 60,
  }, context);
  const step = fieldReceipt(field, index);
  step.dispatch_status = "unknown";
  plan.steps.push(step);
  let dispatch;
  try { dispatch = await handoff; }
  catch (error) {
    if (error instanceof BridgeError && error.details?.side_effects_started === false) step.dispatch_status = "not_started";
    return { stop: formStopReason(error, step.dispatch_status === "not_started" ? "dispatch_refused" : "dispatch_unknown") };
  }
  step.dispatch_status = dispatch.dispatchStatus;
  if (dispatch.dispatchStatus !== "completed") return { stop: "dispatch_unknown" };

  const verifyDeadline = createMonotonicDeadline(verifySeconds * 1000, ctx.now);
  const timeout = requireTime(ctx, plan, context, verifySeconds);
  let post;
  try { post = await captureFields(ctx, plan, context, true, timeout); }
  catch (error) { return { stop: formStopReason(error, "post_observation_unavailable") }; }
  const id = post.observation.snapshot_id;
  let retain = false;
  try {
    const next = ctx.snapshots.get(id);
    if (next.observation !== post.observation || next.privateState !== post.privateState) changed();
    const rebound = bindField(ctx, first, next, field);
    ctx.throwIfCancelled(context);
    if (verifyDeadline.expired() || deadline.expired()) return { stop: "timeout" };
    const effect = await verifyField(ctx, plan, context, field, rebound, post, dispatch.dispatchResult, verifyDeadline);
    ctx.throwIfCancelled(context);
    if (verifyDeadline.expired() || deadline.expired()) return { stop: "timeout" };
    step.effect_status = effect;
    if (effect !== "confirmed") return { stop: effect === "not_observed" ? "effect_not_observed" : "effect_unknown" };
    const stop = await recheckPrior(ctx, plan, context, post, index, verifyDeadline);
    if (stop) return { stop };
    if (ctx.snapshots.get(id) !== next) changed();
    retain = true;
    return { next };
  } finally {
    if (!retain) ctx.snapshots.discard(id);
  }
}

export async function runComputerForm(ctx, first, args, context) {
  const { surface, snapshot_id: snapshotId, mode = "preview" } = args;
  if (mode !== "preview" && mode !== "apply") invalid("computer form mode must be preview or apply");
  const fields = planFields(args);
  const verifySeconds = clampInt(args.verify_timeout_seconds, 5, 1, 60);
  const deadline = createMonotonicDeadline(clampInt(args.timeout_seconds, 30, 1, 60) * 1000, ctx.now);
  const plan = { surface, snapshotId, first, fields, mode, steps: [], deadline, verifySeconds };
  const backend = surface === "browser" ? ctx.browser : ctx.applications;
  bindPlan(ctx, first, first, fields);
  if (await backend?.supportsComputerForm?.() !== true
      || typeof backend[surface === "browser" ? "act" : "operateApplication"] !== "function"
      || (fields.some((field) => field.action === "set_value") && typeof backend.verifyApplicationValue !== "function")
      || (fields.slice(0, -1).some((field) => field.action === "fill") && typeof backend.verifyComputerFormField !== "function")) {
    throw new BridgeError("unavailable", "guarded form input is unavailable on this backend", { retryable: false });
  }
  let current = first;
  let complete = false;
  try {
    // All targets must still be available together before the first write.
    const live = await captureFields(ctx, plan, context, false, requireTime(ctx, plan, context));
    bindPlan(ctx, first, live, fields);
    requireTime(ctx, plan, context);
    if (ctx.snapshots.get(snapshotId) !== first) changed();
    if (mode === "preview") {
      plan.steps = fields.map(fieldReceipt);
      return receipt(plan, "preview");
    }
    for (let index = 0; index < fields.length; index += 1) {
      const outcome = await applyField(ctx, plan, current, index, context);
      if (outcome.stop) return receipt(plan, "stopped", outcome.stop);
      current = outcome.next;
    }
    complete = true;
    return receipt(plan, "completed", "", current.observation.snapshot_id);
  } catch (error) {
    return receipt(plan, "stopped", formStopReason(error, "preflight_failed"));
  } finally {
    if (!complete && current !== first) ctx.snapshots.discard(current.observation.snapshot_id);
  }
}
