import { BridgeError } from "../core/errors.mjs";
import { requiredSnapshotId } from "./computer-use-contracts.mjs";
import { staleSnapshot } from "./computer-use-geometry.mjs";
import { inventory, ownerMatches, sameSurface } from "./computer-use-locator.mjs";
import { applicationControlIdentityContinues } from "./computer-use-policies.mjs";
import { browserSnapshotIdentity } from "./computer-use-verification.mjs";
import { mapSemanticDelta } from "./computer-use-diff.mjs";

const MAX_CONTROLS = 128;
const MAX_BYTES = 32 * 1024;
const STATE = ["visible", "enabled", "editable", "focused", "checked", "selected", "expanded", "sensitive"];
const FIELDS = ["role", "name", ...STATE];

const PRIVATE_VIEW_LIMIT = 7 * 1024 * 1024;
const EVIDENCE = [
  "ref", "tag", "type", "role", "subrole", "name", "id", "identifier", "field_name", "label", "title",
  "description", "placeholder", "href", "in_shadow_dom", "text", "disabled", "bounding_box", "selected_state", ...STATE,
];
const DOCUMENT = [
  "epoch", "url", "title", "language", "ready_state", "forms", "open_shadow_roots", "scan_truncated", "focus_query_search_exhaustive",
];

function pick(record, fields) {
  const result = {};
  for (const key of fields) if (Object.hasOwn(record, key)) result[key] = record[key];
  return result;
}

function retainControl(control) {
  const retained = pick(control, EVIDENCE);
  // A browser select exposes its raw value under 'selected', not a state bit.
  if (typeof retained.selected !== "boolean") delete retained.selected;
  return retained;
}

// Retain every control, frame and private binding, not images, values or a duplicate AX
// tree. Fail closed on an oversized identity set; never silently shrink its search space.
export function retainObservationEvidence({ observation, privateState }) {
  const { semantic } = observation;
  delete observation.locate;
  if (semantic.selection) semantic.selection = pick(semantic.selection, [
    "max_elements", "query_search_exhaustive", "candidate_truncated", "query_match_count", "scanned_elements",
    "returned_elements", "frames_scanned", "probed_elements", "window_size", "window_ownership_required",
  ]);
  if (observation.surface === "browser") {
    privateState.browser_selection_omitted = semantic.frames.some((frame) => frame.elements.some((row) =>
      typeof row.selected === "string"));
    semantic.frames = semantic.frames.map((frame) => ({
      frame_id: frame.frame_id, truncated: frame.truncated,
      document: pick(frame.document, DOCUMENT), elements: frame.elements.map(retainControl),
    }));
    semantic.accessibility = null;
    semantic.frame_tree = [];
    semantic.viewport = null;
    delete observation.capture.cdp_components;
  } else {
    semantic.elements = semantic.elements.map(retainControl);
  }
  const binding = privateState.browser_ref_bindings ?? privateState.application_ref_bindings;
  const bytes = Buffer.byteLength(JSON.stringify([observation, privateState, [...binding], [...privateState.delivered_refs]]));
  if (bytes > PRIVATE_VIEW_LIMIT) {
    throw new BridgeError("limit_exceeded", "computer snapshot evidence is too large; narrow the observation");
  }
}

function invalid(message) {
  throw new BridgeError("invalid_request", message);
}

// Pin the requested surface before doing any I/O. A read never claims its baseline.
export function prepareObservationView(store, args) {
  const view = args.view === undefined ? "full" : args.view;
  if (!["full", "compact", "changes"].includes(view)) invalid("view must be full, compact or changes");
  if (view !== "changes" && args.since_snapshot_id !== undefined) invalid("since_snapshot_id requires view=changes");
  if (view === "full") return { args, baseline: null };
  for (const flag of ["include_screenshot", "include_marks", "set_of_marks", "include_values"]) {
    if (args[flag] !== undefined && args[flag] !== false) invalid(flag + " requires view=full");
  }
  const options = { ...args, include_screenshot: false, include_values: false };
  if (view === "compact") return { args: options, baseline: null };
  if (args.locate !== undefined) invalid("locate requires view=compact or full");
  const baseline = store.get(requiredSnapshotId(args.since_snapshot_id));
  if (baseline.privateState.row) throw staleSnapshot("a row lookup cannot serve as a page history baseline");
  const { surface, target } = baseline.observation;
  if (surface !== args.surface || (surface === "browser"
    ? args.tab_id !== undefined && target.tab_id !== args.tab_id : target.application !== args.application)) {
    throw staleSnapshot("observation baseline belongs to a different target");
  }
  if (surface === "browser") options.tab_id = target.tab_id;
  return { args: options, baseline };
}

function text(value, max) {
  if (typeof value !== "string") return "";
  const clean = value.slice(0, max + 1).replace(/\s+/gu, " ").trim();
  return clean.length > max || value.length > max
    ? clean.slice(0, max - 1).toWellFormed() + "…" : clean.toWellFormed();
}

function describe({ element, frame }) {
  const role = element.role || element.tag;
  const name = element.sensitive === true ? "" : [element.name, element.label, element.title, element.placeholder, element.description]
    .find((item) => typeof item === "string" && item.trim()) || "";
  const fields = { role, name };
  for (const key of STATE) {
    const value = key === "selected" && typeof element.selected !== "boolean" ? element.selected_state : element[key];
    if (typeof value === "boolean") fields[key] = value;
  }
  return { ...fields, ref: element.ref, ...(frame ? { frame_id: frame.frame_id } : {}) };
}

function shortControl({ role, name, ...rest }, changes = []) {
  // Do not repeat default-off flags on every row. Explicit transitions to false matter.
  for (const key of ["focused", "editable", "sensitive"]) {
    if (rest[key] === false && !changes.includes(key)) delete rest[key];
  }
  return { ...rest, role: text(role, 80), name: text(name, 96) };
}

function validBrowserControl(element) {
  try { return Boolean(browserSnapshotIdentity(element)); }
  catch { return false; }
}

function indexControls(capture) {
  const { observation, privateState } = capture;
  const { entries, complete } = inventory(capture);
  const browser = observation.surface === "browser";
  const observed = browser ? observation.semantic.frames.reduce((n, frame) => n + frame.elements.length, 0) : entries.length;
  const ids = new Map();
  const refCounts = new Map();
  for (const { element } of entries) {
    refCounts.set(element.ref, (refCounts.get(element.ref) || 0) + 1);
  }
  const controls = [];
  const evidence = new Map();
  const coherent = sameSurface(capture, capture);
  for (const entry of entries) {
    const { element, frame, binding } = entry;
    const { ref } = element;
    const fields = describe(entry);
    if (!coherent || typeof fields.role !== "string" || !fields.role.trim()
        || typeof ref !== "string" || !ref.trim() || ref.length > 100 || ref.includes("\0") || refCounts.get(ref) !== 1
        || !(browser ? frame.document?.url && frame.document.epoch && validBrowserControl(element)
          : ownerMatches(binding, privateState))) continue;
    controls.push(fields);
    const id = browser ? ref : binding.selector.identifier;
    if (typeof id !== "string" || !id.trim() || (!browser && id !== element.identifier)) continue;
    const key = browser ? id : id.trim().replace(/\s+/gu, " ").toLowerCase();
    if (evidence.has(key)) {
      ids.delete(key);
      continue;
    }
    evidence.set(key, entry);
    ids.set(key, fields);
  }
  return { controls, ids, evidence, observed, complete: complete && coherent && controls.length === entries.length };
}

function sameScope(first, next) {
  const left = first.privateState;
  const right = next.privateState;
  if (first.observation.surface === "browser") {
    return ["max_elements", "max_frames", "all_frames"].every((key) => left.browser_scope[key] === right.browser_scope[key]);
  }
  const a = first.observation.semantic;
  const b = next.observation.semantic;
  return a.menus_included === b.menus_included && a.selection.max_elements === b.selection.max_elements
    && ["max_depth", "include_menus"].every((key) => left.application_inspection[key] === right.application_inspection[key]);
}

function sameControl(before, after) {
  if (!before.frame) {
    return before.element.identifier === after.element.identifier && applicationControlIdentityContinues(before.element, after.element);
  }
  const left = before.binding?.backend_node_id;
  const right = after.binding?.backend_node_id;
  return before.frame.frame_id === after.frame.frame_id && !(left && right && left !== right);
}

function compare(first, next, current) {
  if (!sameSurface(first, next)) {
    throw staleSnapshot("cannot compare across documents, frames or windows");
  }
  const previous = indexControls(first);
  let complete = previous.complete && current.complete && sameScope(first, next)
    && previous.ids.size === previous.observed && current.ids.size === current.observed;
  // A changed ref backend, AX identity collision or ambiguous owner is not a deletion.
  for (const key of current.ids.keys()) {
    if (previous.ids.has(key) && !sameControl(previous.evidence.get(key), current.evidence.get(key))) {
      current.ids.delete(key);
      previous.ids.delete(key);
      complete = false;
    }
  }
  const delta = mapSemanticDelta(previous.ids, current.ids, (entry) => entry, FIELDS, current.observed + previous.observed);
  const controls = delta.changed.map(({ after, changed_fields }) => ({ ...shortControl(after, changed_fields), change: "changed", changed_fields }));
  if (complete) {
    for (const added of delta.added) controls.push({ ...shortControl(added), change: "added" });
  }
  const changes = {
    since_snapshot_id: first.observation.snapshot_id, complete,
    added_count: complete ? delta.added_count : null,
    removed_count: complete ? delta.removed_count : null,
    changed_count: complete || delta.changed_count ? delta.changed_count : null,
    removed: [],
  };
  return {
    controls, changes, total: delta.changed_count + (complete ? delta.added_count + delta.removed_count : 0),
    removed: complete ? delta.removed.map(({ role, name, frame_id }) => ({
      role: text(role, 80), name: text(name, 96), ...(frame_id !== undefined ? { frame_id } : {}),
    })) : [],
  };
}

function priority(control, locate) {
  if (control.ref === locate?.ref) return 10;
  if (locate?.candidates.some((entry) => entry.ref === control.ref)) return 9;
  if (control.focused) return 8;
  return (control.visible === false ? 0 : 4) + (control.enabled ? 2 : 0) + (control.editable ? 1 : 0);
}

// Reuse the verdict over all source candidates. Never recalculate uniqueness on a display slice.
function projectLocator(locate, delivered) {
  const candidates = locate.candidates.filter(({ ref }) => delivered.has(ref))
    .map(({ ref, reasons }) => ({ ref, reasons }));
  const lost = Boolean(locate.ref && !delivered.has(locate.ref));
  return {
    ...locate, candidates, candidates_truncated: locate.candidates_truncated || candidates.length !== locate.candidates.length,
    ...(lost ? { complete: false, ref: null, status: "incomplete" } : {}),
  };
}

export function projectObservationView(capture, baseline) {
  const { observation, privateState } = capture;
  const { surface, target, captured_at, locate } = observation;
  const source = indexControls(capture);
  const difference = baseline ? compare(baseline, capture, source) : null;
  const controls = difference?.controls ?? source.controls;
  const complete = difference?.changes.complete ?? source.complete;
  const output = {
    view: baseline ? "changes" : "compact", snapshot_id: "", surface, captured_at,
    target: surface === "browser" ? { tab_id: target.tab_id } : { application: target.application, frontmost: target.frontmost },
    controls: [],
    coverage: { scope: surface === "browser" ? "browser_dom" : "application_ax", complete, observed: source.observed, omitted: 0 },
    ...(difference ? { changes: difference.changes } : {}),
  };
  const refs = new Set();
  const locator = locate ? projectLocator(locate, new Set(locate.candidates.map(({ ref }) => ref).filter(Boolean))) : null;
  // Charge serialized bytes (including JSON escapes) and reserve room for the id, counters and guidance.
  let remaining = MAX_BYTES - 512 - Buffer.byteLength(JSON.stringify(output)) - Buffer.byteLength(JSON.stringify(locator));
  function append(list, control) {
    const bytes = Buffer.byteLength(JSON.stringify(control)) + 1;
    if (bytes > remaining || output.controls.length + (output.changes?.removed.length ?? 0) >= MAX_CONTROLS) return false;
    list.push(control);
    remaining -= bytes;
    return true;
  }
  controls.sort((a, b) => priority(b, locate) - priority(a, locate));
  for (const control of controls) {
    if (append(output.controls, difference ? control : shortControl(control))) refs.add(control.ref);
  }
  if (locate) {
    output.locate = projectLocator(locate, refs);
    if (!source.complete && ["not_found", "unique"].includes(locate.status)) {
      Object.assign(output.locate, { complete: false, ref: null, status: "incomplete" });
    }
  }
  if (difference) {
    for (const old of difference.removed) append(output.changes.removed, old);
  }
  const shown = output.controls.length + (output.changes?.removed.length ?? 0);
  output.coverage.omitted = (difference?.total ?? source.observed) - shown;
  if (!complete || output.coverage.omitted > 0) {
    output.coverage.complete = false;
    if (output.changes) output.changes.complete = false;
    output.reobserve = "Use view=compact with locate or view=full for more context. Only listed controls have current refs.";
  }
  privateState.delivered_refs = refs;
  return output;
}
