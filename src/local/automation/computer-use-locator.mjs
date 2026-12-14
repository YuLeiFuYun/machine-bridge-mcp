import { BridgeError } from "../core/errors.mjs";
import { clampInt, optionalBoolean, requiredString } from "./computer-use-contracts.mjs";
import { applicationMatchesSelector, browserObservationSemanticEpoch, browserSnapshotIdentityMatches, applicationOwnerWindowContinues, applicationWindowChanged, staleSnapshot } from "./computer-use-geometry.mjs";
import { applicationTargetStateContinues, computerObserveDeadlineError, completeBrowserFrameCoverage, requiredComputerObserveRemainingTimeoutSeconds } from "./computer-use-policies.mjs";
import { applicationProcessChanged, browserSnapshotIdentity } from "./computer-use-verification.mjs";

const MAX_CANDIDATES = 8;
export const LOCATOR_BACKOFF_MS = [100, 200, 400, 700, 1000, 1500, 2000, 3000, 3000, 3100];
const LOCATOR_FIELDS = new Set(["role", "name", "state", "wait_ms"]);
const STATES = new Set(["visible", "enabled", "disabled", "editable", "focused", "checked", "unchecked", "selected", "expanded", "collapsed"]);
const AX_ROLES = new Map([
  ["axtextfield", "textbox"], ["axtextarea", "textbox"], ["axsearchfield", "searchbox"],
  ["axradiobutton", "radio"], ["axpopupbutton", "combobox"],
]);

function normalized(text) {
  return typeof text === "string" && text.length <= 4000 && !text.includes("\0")
    ? text.trim().replace(/\s+/gu, " ").normalize("NFC").toLowerCase() : "";
}

function roleOf(role) {
  const key = normalized(role);
  return AX_ROLES.get(key) ?? key.replace(/^ax(?=[a-z])/, "");
}

export function normalizeComputerLocator(value) {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).some((key) => !LOCATOR_FIELDS.has(key))) {
    throw new BridgeError("invalid_request", "locate requires only role, name, state and wait_ms");
  }
  const role = value.role === undefined ? "" : roleOf(requiredString(value.role, "locate.role", 80));
  const name = value.name === undefined ? "" : normalized(requiredString(value.name, "locate.name", 500));
  if ((!role && !name) || (value.role !== undefined && !role) || (value.name !== undefined && !name)) {
    throw new BridgeError("invalid_request", "locate requires a non-empty role or name");
  }
  if (value.state !== undefined && !STATES.has(value.state)) throw new BridgeError("invalid_request", "locate.state is unsupported");
  return { role, name, state: value.state, wait_ms: clampInt(value.wait_ms, 0, 0, 15000) };
}

function stateMatch(element, state) {
  if (!state) return true;
  const field = state === "disabled" ? "enabled" : state === "unchecked" ? "checked" : state === "collapsed" ? "expanded" : state;
  const value = field === "selected" && typeof element.selected !== "boolean" ? element.selected_state : element[field];
  return typeof value === "boolean" ? value === (field === state) : null;
}

function validRef(ref) {
  return typeof ref === "string" && ref.length > 0 && ref.length <= 100 && !ref.includes("\0");
}

export function sameSurface(first, next) {
  const a = first.observation;
  const b = next.observation;
  if (a.surface !== b.surface) return false;
  if (a.surface === "browser") {
    const epoch = browserObservationSemanticEpoch(a);
    return Boolean(epoch && a.target.url && Number.isSafeInteger(a.target.tab_id))
      && a.capture.navigation_coherent === true && b.capture.navigation_coherent === true
      && epoch === browserObservationSemanticEpoch(b) && a.target.tab_id === b.target.tab_id && a.target.url === b.target.url
      && a.document_epoch === b.document_epoch
      && first.privateState.browser_history_entry_key === next.privateState.browser_history_entry_key
      && sameFrames(a.semantic.frames, b.semantic.frames);
  }
  const left = first.privateState;
  const right = next.privateState;
  return a.surface === "application" && a.target.application === b.target.application && a.target.process_name === b.target.process_name
    && applicationProcessChanged(left, right) === false
    && Boolean(left.application_window_identity) && !applicationWindowChanged(left, right);
}

export function sameFrames(left, right) {
  const frames = new Map(left.map((frame) => [frame.frame_id, frame.document]));
  return left.length === right.length && right.every((frame) => {
    const doc = frames.get(frame.frame_id);
    return doc?.epoch && doc.url && doc.epoch === frame.document?.epoch && doc.url === frame.document?.url;
  });
}

export function inventory({ observation, privateState }) {
  const { semantic, surface } = observation;
  if (surface === "application") {
    return {
      complete: semantic.truncated === false && semantic.selection?.query_search_exhaustive !== false,
      entries: semantic.elements.map((element) => ({ element, binding: privateState.application_ref_bindings.get(element.ref) })),
    };
  }
  const frames = semantic.frames;
  const scope = privateState.browser_scope;
  if (!scope || frames.length > scope.max_frames || frames.reduce((count, frame) => count + frame.elements.length, 0) > scope.max_elements) {
    return { complete: false, entries: [] };
  }
  return {
    complete: scope.all_frames === true && frames.length > 0
      && frames.every((frame) => completeBrowserFrameCoverage(semantic, frame) && frame.document?.epoch && frame.document.url),
    entries: frames.flatMap((frame) => frame.elements.map((element) => ({
      frame, element, binding: privateState.browser_ref_bindings.get(element.ref),
    }))),
  };
}

export function ownerMatches(binding, state) {
  const bounds = state.application_window_identity?.bounds;
  return Boolean(bounds && applicationOwnerWindowContinues(bounds, binding?.owner_window_bounds));
}

// Evidence is counted over the entire bounded observation, never the top-N display list.
// Substring matches aid discovery only; neither their rank nor their ref authorizes input.
export function locateComputerRef(capture, query) {
  const { entries, complete } = inventory(capture);
  const browser = capture.observation.surface === "browser";
  const counts = new Map();
  for (const { element } of entries) counts.set(element.ref, (counts.get(element.ref) ?? 0) + 1);
  let exhaustive = complete && sameSurface(capture, capture);
  let matches = 0;
  const candidates = [];
  for (const { element, binding, frame } of entries) {
    const role = roleOf(element.role || element.tag);
    if (query.role && role !== query.role) continue;
    const name = [element.name, element.label, element.title, element.placeholder, element.description, element.text]
      .find((field) => normalized(field)) ?? "";
    const key = normalized(name);
    if (query.name && !key.includes(query.name)) continue;
    const exact = !query.name || key === query.name;
    const state = stateMatch(element, query.state);
    if (exact && state === null) exhaustive = false;
    if (state === false) continue;
    const match = exact && state === true;
    const refKnown = validRef(element.ref) && counts.get(element.ref) === 1
      && (browser || ownerMatches(binding, capture.privateState));
    if (match && !refKnown) exhaustive = false;
    if (match) matches++;
    const reasons = [];
    if (query.role) reasons.push("role_exact");
    if (query.name) reasons.push(exact ? "name_exact" : key.startsWith(query.name) ? "name_prefix" : "name_contains");
    if (query.state) reasons.push(state ? "state_match" : "state_unknown");
    if (!refKnown) reasons.push("identity_unavailable");
    const priority = (match ? 12 : exact ? 8 : key.startsWith(query.name) ? 4 : 0)
      + (element.visible === true ? 2 : 0) + (element.enabled === true ? 1 : 0);
    candidates.push({
      priority, ref: match && refKnown ? element.ref : null, reasons, role: role.slice(0, 80), name: name.slice(0, 160),
      ...(frame ? { frame_id: frame.frame_id } : {}),
    });
  }
  candidates.sort((a, b) => b.priority - a.priority);
  const status = matches > 1 ? "ambiguous" : !exhaustive ? "incomplete" : matches === 1 ? "unique" : "not_found";
  return {
    status, complete: exhaustive, match_count: matches, ref: status === "unique" ? candidates[0].ref : null,
    candidates: candidates.slice(0, MAX_CANDIDATES), candidates_truncated: candidates.length > MAX_CANDIDATES,
  };
}

function singleRef(entries, ref) {
  const matches = entries.filter(({ element }) => element.ref === ref);
  return matches.length === 1 ? matches[0] : null;
}

// A final image cannot silently switch a verified continuation to another
// equal-looking control while retaining the first sample's confidence.
export function sameLocatorHit(first, next) {
  const before = singleRef(inventory(first).entries, first.observation.locate.ref);
  const after = singleRef(inventory(next).entries, next.observation.locate.ref);
  if (!before || !after || !sameSurface(first, next)) return false;
  const a = before.element;
  const b = after.element;
  if (before.frame) {
    const id = before.binding?.backend_node_id;
    const currentId = after.binding?.backend_node_id;
    return a.ref === b.ref && before.frame.frame_id === after.frame?.frame_id
      && !(id && currentId && id !== currentId)
      && browserSnapshotIdentityMatches(browserSnapshotIdentity(a), b)
      && browserSnapshotIdentityMatches(browserSnapshotIdentity(b), a);
  }
  return Boolean(before.binding?.selector.identifier)
    && before.binding.selector.identifier === after.binding?.selector.identifier
    && ["role", "subrole", "sensitive", "name", "title"].every((key) => a[key] === b[key]);
}

function sameBrowserField(before, after) {
  const a = before.element;
  const b = after.element;
  if (!validRef(b.ref) || a.editable !== b.editable || before.frame.frame_id !== after.frame.frame_id
      || before.frame.document.epoch !== after.frame.document.epoch
      || before.frame.document.url !== after.frame.document.url || a.visible !== true || b.visible !== true
      || a.enabled !== true || b.enabled !== true || typeof a.sensitive !== "boolean" || !roleOf(a.role || a.tag)) return false;
  const id = before.binding?.backend_node_id;
  const nextId = after.binding?.backend_node_id;
  if (id !== undefined && nextId !== undefined && id !== nextId) return false;
  if (a.ref !== b.ref && !(Number.isSafeInteger(id) && id > 0 && nextId === id)) return false;
  return browserSnapshotIdentityMatches(browserSnapshotIdentity(a), b) && browserSnapshotIdentityMatches(browserSnapshotIdentity(b), a);
}

// No lookup by label, ordinal, rank or coordinates. An AX occurrence can change after
// reordering, so require a unique native identifier within the same selected window.
export function rebindComputerRef(first, next, ref) {
  if (!validRef(ref) || !sameSurface(first, next)) return null;
  const before = inventory(first);
  const after = inventory(next);
  if (!before.complete || !after.complete) return null;
  const source = singleRef(before.entries, ref);
  if (!source) return null;
  if (first.observation.surface === "browser") {
    const matches = after.entries.filter((entry) => sameBrowserField(source, entry));
    return matches.length === 1 && singleRef(after.entries, matches[0].element.ref) ? matches[0].element.ref : null;
  }
  const selector = source.binding?.selector;
  const original = source.element;
  if (!normalized(selector?.identifier) || original.identifier !== selector.identifier || !normalized(original.role)
      || typeof original.sensitive !== "boolean" || !ownerMatches(source.binding, first.privateState)) return null;
  const matching = (entry) => applicationMatchesSelector(entry.element, selector);
  if (before.entries.filter(matching).length !== 1) return null;
  const matches = after.entries.filter(matching);
  if (matches.length !== 1) return null;
  const current = matches[0];
  return current.binding?.selector?.identifier === original.identifier && ownerMatches(current.binding, next.privateState)
    && current.element.editable !== false && applicationTargetStateContinues("set_value", source, current.element) ? current.element.ref : null;
}

export async function captureLocated(ctx, args, context, query, deadline, capture) {
  const started = deadline.elapsedMs();
  const includeImage = optionalBoolean(args.include_screenshot, "include_screenshot", true);
  const includeValues = optionalBoolean(args.include_values, "include_values", false);
  const probe = query.wait_ms > 0 && (includeImage || includeValues || args.include_marks || args.set_of_marks);
  const request = { ...args, focus_query: args.focus_query === undefined ? (query.name || query.role).slice(0, 1000) : args.focus_query };
  const lean = probe ? { ...request, include_screenshot: false, include_values: false, include_marks: false, set_of_marks: false } : request;
  let first;
  let attempts = 0;
  let current;
  let result;
  async function observe(options) {
    ctx.throwIfCancelled(context);
    const timeout = requiredComputerObserveRemainingTimeoutSeconds(deadline, args.timeout_seconds ?? 30);
    current = await capture({ ...options, timeout_seconds: timeout });
    ctx.throwIfCancelled(context);
    if (deadline.expired()) throw computerObserveDeadlineError();
    attempts++;
    if (!first) {
      first = current;
      if (args.surface === "browser") request.tab_id = lean.tab_id = first.observation.target.tab_id;
    } else if (!sameSurface(first, current)) {
      throw staleSnapshot("target changed while waiting for a control");
    }
    result = locateComputerRef(current, query);
  }
  await observe(lean);
  for (const step of LOCATOR_BACKOFF_MS) {
    if (result.status !== "not_found") break;
    const remaining = query.wait_ms - (deadline.elapsedMs() - started);
    const delay = Math.min(step, remaining, deadline.remainingMs() - (probe ? 2000 : 1000));
    if (delay <= 0) break;
    for (let left = delay; left > 0; left -= 250) {
      await ctx.sleep(Math.min(250, left));
      ctx.throwIfCancelled(context);
      if (deadline.expired()) throw computerObserveDeadlineError();
    }
    await observe(lean);
  }
  // Only the final, re-verified capture is returned. Never attach a screenshot to earlier DOM/AX evidence.
  if (probe && sameSurface(first, first)) await observe(request);
  current.observation.locate = { ...result, attempts, waited_ms: Math.floor(deadline.elapsedMs() - started) };
  return current;
}
