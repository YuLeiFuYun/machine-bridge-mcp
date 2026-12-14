import { BridgeError } from "../core/errors.mjs";
import { createMonotonicDeadline } from "../core/timing.mjs";
import { clampInt, requiredString, requiredTargetRef } from "./computer-use-contracts.mjs";
import { privateBrowserHistoryEntryKey } from "./computer-use-geometry.mjs";
import { LOCATOR_BACKOFF_MS, normalizeComputerLocator } from "./computer-use-locator.mjs";
import {
  browserObservationArgs, computerObserveDeadlineError, completeBrowserFrameCoverage, requiredComputerObserveRemainingTimeoutSeconds, validateBrowserObservationForSnapshot,
} from "./computer-use-policies.mjs";
import { browserSnapshotIdentity } from "./computer-use-verification.mjs";

const ACTION_KEYS = new Set(["surface", "snapshot_id", "action", "input_mode", "target", "timeout_seconds", "post_screenshot"]);
const MEDIA = ["include_screenshot", "include_values", "include_marks", "set_of_marks"];
const ROW_REFS = ["table_ref", "row_ref", "header_ref"];

function invalid(message) {
  throw new BridgeError("invalid_request", message);
}

function unavailable() {
  throw new BridgeError("unavailable", "Verified row lookup requires a compatible browser extension and complete row evidence. Observe again.", {
    retryable: false, details: { reason: "row_evidence_unavailable", side_effects_started: false },
  });
}

function changed() {
  throw new BridgeError("conflict", "Row or document identity changed before dispatch. Observe again.", {
    retryable: false, details: { reason: "row_target_changed", side_effects_started: false },
  });
}

function canonical(value) {
  return value.trim().replace(/\s+/gu, " ").normalize("NFC").toLowerCase();
}

function parseQuery(args) {
  if (args.surface !== "browser" || args.view === "changes" || args.focus_query !== undefined || args.all_frames === false
      || MEDIA.some((key) => args[key] !== undefined && args[key] !== false)) {
    invalid("within_row requires a browser full or compact semantic observation without media, values or other filters");
  }
  const { within_row: title, ...input } = args.locate;
  const within_row = canonical(requiredString(title, "locate.within_row", 160));
  const { role, name, state, wait_ms } = normalizeComputerLocator(input);
  if (!within_row || within_row.length > 160 || (role && canonical(input.role) !== "button")
      || (state && state !== "enabled" && state !== "visible")) {
    invalid("within_row requires an exact row heading and supports only visible, enabled buttons");
  }
  return { locator: { within_row, ...(role ? { role } : {}), ...(name ? { name } : {}), ...(state ? { state } : {}) }, wait_ms };
}

function validRef(value) {
  return typeof value === "string" && value.length <= 100 && value.trim().length > 0 && !value.includes("\0");
}

function validateMatch(proof, elements, locator) {
  const { ref, frame_id, guard } = proof;
  const [element] = elements;
  if (frame_id !== 0 || proof.match_count !== 1 || elements.length !== 1 || !validRef(ref)
      || !guard || Array.isArray(guard) || typeof guard !== "object" || element.ref !== ref
      || element.tag !== "button" || element.role !== "button" || element.sensitive !== false
      || element.visible !== true || element.enabled !== true || element.disabled === true
      || typeof element.name !== "string" || element.name.length > 500 || element.name.includes("\0")
      || (locator.name && canonical(element.name) !== locator.name)) unavailable();

  const refs = ROW_REFS.map((key) => guard[key]);
  if (!refs.every(validRef) || new Set([ref, ...refs]).size !== 4
      || Object.keys(guard).length !== ROW_REFS.length + Object.keys(locator).length
      || Object.keys(locator).some((key) => guard[key] !== locator[key])) unavailable();
  // Never hold the producer's mutable records across the observe/act boundary.
  const identity = browserSnapshotIdentity(element);
  if (!identity || Buffer.byteLength(JSON.stringify(identity)) > 8192) unavailable();
  return { ref, guard: { ...guard }, identity };
}

// The broker startup is shared. A single caller can abandon its wait, but
// cancelling this read must never stop the broker for other observations.
async function prepareRowPeer(ctx, context, deadline) {
  if (typeof ctx.browser?.ensureStarted !== "function") return;
  ctx.authorizeTool("computer_observe");
  const { signal } = context;
  const stop = Promise.withResolvers();
  const abort = () => stop.reject(new BridgeError("cancelled", "Row observation cancelled"));
  if (signal?.aborted) throw new BridgeError("cancelled", "Row observation cancelled");
  const timer = setTimeout(() => stop.reject(computerObserveDeadlineError()), deadline.remainingMs());
  signal?.addEventListener("abort", abort, { once: true });
  try { await Promise.race([ctx.browser.ensureStarted(context), stop.promise]); }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function rowRecovery(proof, locator, exhaustive) {
  if (proof.status === "ambiguous") return "disambiguate_row_or_control";
  if (proof.status !== "incomplete") return undefined;
  if (proof.recovery === "wait_until_enabled" && locator.state === "enabled" && proof.match_count === 0 && exhaustive) {
    return "wait_until_enabled";
  }
  return ["scroll_then_observe", "reveal_control", "inspect_table_structure"].includes(proof.recovery)
    ? proof.recovery : "inspect_page";
}

async function observeRow(ctx, locator, request, context, deadline) {
  ctx.throwIfCancelled(context);
  await prepareRowPeer(ctx, context, deadline);
  ctx.throwIfCancelled(context);
  if (await ctx.browser?.supportsComputerRow?.() !== true || typeof ctx.browser.clickComputerRow !== "function") unavailable();
  ctx.throwIfCancelled(context);
  const captured = await ctx.browser.observeComputer({
    ...request, row_locator: { ...locator },
    timeout_seconds: requiredComputerObserveRemainingTimeoutSeconds(deadline, request.timeout_seconds),
  }, context);
  ctx.throwIfCancelled(context);
  if (deadline.expired()) throw computerObserveDeadlineError();
  validateBrowserObservationForSnapshot(captured);
  const { semantic, tab_id, url, _machine_row: proof } = captured;
  const frame = semantic?.frames?.[0];
  const epoch = captured.capture?.semantic_epoch;
  if (request.tab_id !== undefined && request.tab_id !== tab_id) changed();
  if (!proof || !["unique", "ambiguous", "incomplete", "not_found"].includes(proof.status)
      || !Number.isSafeInteger(proof.match_count) || proof.match_count < 0
      || captured.capture?.navigation_coherent !== true || !epoch || !url || semantic?.selection?.row_scoped !== true
      || semantic.frames?.length !== 1 || frame.frame_id !== 0 || semantic.frames_truncated !== false
      || frame.truncated !== false || frame.document?.epoch !== epoch || frame.document.url !== url
      || (semantic.tab_id !== undefined && semantic.tab_id !== tab_id) || (semantic.url !== undefined && semantic.url !== url)) unavailable();
  const row = {
    tab_id, epoch, url, document_epoch: captured.document_epoch,
    history: privateBrowserHistoryEntryKey(captured._machine_history_entry_key),
    status: proof.status, count: proof.match_count, locator,
  };
  const exhaustive = completeBrowserFrameCoverage(semantic, frame);
  if (proof.status !== "unique") {
    if (frame.elements.length || proof.ref || proof.guard || (proof.status === "not_found" && proof.match_count !== 0)) unavailable();
    if (!exhaustive) row.status = "incomplete";
    row.recovery = rowRecovery(proof, locator, exhaustive);
    return row;
  }
  if (!exhaustive) unavailable();
  return { ...row, ...validateMatch(proof, frame.elements, locator) };
}

function sameDocument(before, after) {
  return ["tab_id", "epoch", "url", "document_epoch", "history"].every((key) => before[key] === after[key]);
}

function sameRecord(a, b) {
  return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((key) => a[key] === b[key]);
}

// A row result is not a page inventory. Do not serialize table/header refs,
// headings, sibling controls, navigation metadata, auxiliary trees or images.
function projectRow(row, compact, attempts, waited) {
  const complete = row.status !== "incomplete";
  const ref = row.ref ?? null;
  const controls = ref ? [{ ref, role: "button", name: row.identity.name, visible: true, enabled: true }] : [];
  const locate = {
    status: row.status, scope: "row", ref, complete, match_count: row.count, attempts, waited_ms: waited,
    candidates: ref ? [{ ref, frame_id: 0, reasons: ["row_exact", "control_exact"] }] : [],
    candidates_truncated: row.count > controls.length,
    next_step: ref ? "click_dom" : "computer_observe", ...(row.recovery ? { recovery: row.recovery } : {}),
  };
  const base = {
    surface: "browser", snapshot_id: "", captured_at: new Date().toISOString(), target: { tab_id: row.tab_id }, locate,
  };
  if (compact) return {
    ...base, view: "compact", controls: controls.map((control) => ({ ...control, frame_id: 0 })),
    coverage: { scope: "browser_row", complete, observed: row.count, omitted: Math.max(0, row.count - controls.length) },
  };
  return {
    ...base, view: "full", capture: { semantic: true, screenshot: false },
    capabilities: { snapshot_bound_refs: Boolean(ref), snapshot_bound_visual_points: false },
    semantic: {
      selection: { row_scoped: true }, frames: [{ frame_id: 0, truncated: !complete, elements: controls }],
    },
  };
}

export async function captureWithinRow(ctx, args, context, operationDeadline, publish) {
  const { locator, wait_ms } = parseQuery(args);
  const request = browserObservationArgs({ ...args, include_values: false, include_screenshot: false });
  const deadline = operationDeadline || createMonotonicDeadline(request.timeout_seconds * 1000, ctx.now);
  const first = await observeRow(ctx, locator, request, context, deadline);
  let row = first;
  let attempts = 1;
  for (const step of LOCATOR_BACKOFF_MS) {
    if (row.status !== "not_found" && row.recovery !== "wait_until_enabled") break;
    const delay = Math.min(step, wait_ms - deadline.elapsedMs(), deadline.remainingMs() - 1000);
    if (delay <= 0) break;
    for (let left = delay; left > 0; left -= 250) {
      await ctx.sleep(Math.min(250, left));
      ctx.throwIfCancelled(context);
      if (deadline.expired()) throw computerObserveDeadlineError();
    }
    row = await observeRow(ctx, locator, { ...request, tab_id: first.tab_id }, context, deadline);
    if (!sameDocument(first, row)) changed();
    attempts++;
  }
  const observation = projectRow(row, args.view === "compact", attempts, Math.floor(deadline.elapsedMs()));
  const privateState = { row, delivered_refs: new Set(row.ref ? [row.ref] : []) };
  ctx.throwIfCancelled(context);
  if (deadline.expired()) throw computerObserveDeadlineError();
  if (publish) observation.snapshot_id = ctx.snapshots.add(observation, privateState);
  return { observation, privateState, imageContent: [] };
}

export async function actWithinRow(ctx, snapshot, args, context) {
  const { row } = snapshot.privateState;
  if (args.action !== "click" || args.input_mode !== "dom" || Object.keys(args).some((key) => !ACTION_KEYS.has(key))
      || (args.post_screenshot !== undefined && args.post_screenshot !== "never")) {
    invalid("Row targets accept only a single explicit DOM click. Observe again for other actions.");
  }
  const ref = requiredTargetRef(args.target);
  if (!row.ref || row.ref !== ref || !snapshot.privateState.delivered_refs.has(ref)) changed();
  const seconds = clampInt(args.timeout_seconds, 30, 1, 60);
  const deadline = createMonotonicDeadline(seconds * 1000, ctx.now);
  const current = await observeRow(ctx, row.locator, browserObservationArgs({
    tab_id: row.tab_id, timeout_seconds: seconds, include_values: false, include_screenshot: false,
  }), context, deadline);
  if (current.ref !== ref || !sameDocument(row, current) || !sameRecord(row.guard, current.guard)
      || !sameRecord(row.identity, current.identity)) changed();

  // The renderer checks the binding once more at handoff. Only the current
  // generation can be claimed, even if two independent read-only probes won.
  const handoff = ctx.claimAndDispatch({
    snapshot, surface: "browser", action: "click", target: { kind: "ref", ref, frame_id: 0, element: row.identity },
    args: { input_mode: "dom" }, actionDeadline: deadline, actionTimeoutSeconds: seconds,
  }, context);
  let status = "unknown";
  try {
    const { dispatchStatus, dispatchResult } = await handoff;
    if (dispatchStatus === "completed" && dispatchResult.row_verified === true && dispatchResult.input_mode === "dom") status = "completed";
  } catch (error) {
    if (error instanceof BridgeError && error.details?.side_effects_started === false) changed();
    // An interruption after handoff cannot prove non-execution. Never repeat input.
  }
  const recovery = status === "completed"
    ? "Row click dispatched. Observe again to verify the intended effect; do not replay the click."
    : "The row click may have been dispatched. Observe again before deciding what to do; do not replay the click.";
  return {
    surface: "browser", action: "click", snapshot_id: snapshot.observation.snapshot_id,
    dispatch_status: status, effect_status: "unknown", post_snapshot_id: null,
    verification: { requested: false, matched: false, reason: "row_click_only" },
    retry_guidance: { same_action_retry_allowed: false, next_step: "computer_observe", message: recovery },
    recovery,
  };
}
