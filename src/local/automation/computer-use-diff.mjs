import { createHash } from "node:crypto";
import { applicationOwnerWindowContinues, applicationWindowChanged } from "./computer-use-geometry.mjs";
import { applicationProcessChanged } from "./computer-use-verification.mjs";
import { applicationControlIdentityContinues, browserSemanticContent, comparableSemanticCoverage } from "./computer-use-policies.mjs";

const MAX_DELTA_ENTRIES = 24;

export const MAX_APPLICATION_POST_ELEMENTS = 24;

const BROWSER_IDENTITY_FIELDS = Object.freeze([
  "tag", "type", "role", "name", "id", "field_name", "label", "placeholder", "href", "sensitive", "in_shadow_dom",
]);

const BROWSER_COMPARABLE_FIELDS = Object.freeze([
  ...BROWSER_IDENTITY_FIELDS, "visible", "enabled", "editable", "checked", "selected", "focused", "bounding_box",
]);

const APPLICATION_COMPARABLE_FIELDS = Object.freeze([
  "role", "subrole", "name", "title", "description", "identifier", "enabled", "focused", "checked", "selected", "expanded", "visible", "sensitive", "bounding_box", "_machine_owner_window_bounds",
]);

export function observationDiff(before, after, beforePrivateState = null, afterPrivateState = null) {
  const semanticDelta = before.surface === "browser"
    ? browserSemanticDelta(before, after, beforePrivateState?.browser_selection_omitted)
    : applicationSemanticDelta(before, after, beforePrivateState, afterPrivateState);
  const processChanged = before.surface === "application"
    ? applicationProcessChanged(beforePrivateState, afterPrivateState)
    : null;
  const documentChanged = before.surface === "browser" && browserDocumentEpochChanged(before, after) === true;
  const includeAccessibility = hasAccessibilitySemantics(before) && hasAccessibilitySemantics(after);
  const semanticChanged = processChanged === true || documentChanged || semanticDelta.changed_count > 0
    ? true
    : beforePrivateState?.browser_selection_omitted || !comparableSemanticCoverage(before, after, beforePrivateState, afterPrivateState) ? null
      : before.surface === "browser"
        ? semanticFingerprint(before, includeAccessibility) !== semanticFingerprint(after, includeAccessibility)
        : semanticDelta.added_count > 0 || semanticDelta.removed_count > 0;
  return {
    target_changed: JSON.stringify(before.target) !== JSON.stringify(after.target) || processChanged === true || applicationWindowChanged(beforePrivateState, afterPrivateState),
    process_changed: processChanged,
    url_changed: before.surface === "browser" ? boundedStringChanged(before.target?.url, after.target?.url, 32768, false) : null,
    title_changed: before.surface === "browser" ? boundedStringChanged(before.target?.title, after.target?.title, 32768, true) : null,
    document_epoch_changed: before.surface === "browser" ? browserDocumentEpochChanged(before, after) : null,
    frame_epoch_changed: before.surface === "browser" ? browserFrameEpochsChanged(before, after) : null,
    history_entry_changed: before.surface === "browser" ? browserHistoryEntryChanged(beforePrivateState, afterPrivateState) : null,
    screenshot_changed: screenshotChange(before, after),
    semantic_changed: semanticChanged,
    semantic_delta: semanticDelta,
  };
}

export function buildContinuation(before, after, target, diff, beforePrivateState = null, afterPrivateState = null) {
  if (!after) {
    return {
      available: false,
      snapshot_id: null,
      reobserve_recommended: true,
      reason: "post_observation_unavailable",
    };
  }
  if (after.surface === "application") {
    const refs = (after.semantic?.elements || []).slice(0, MAX_APPLICATION_POST_ELEMENTS)
      .map((element) => typeof element?.ref === "string" ? element.ref : "").filter(Boolean);
    const targetMapping = mapApplicationTargetToPostSnapshot(before, after, target, beforePrivateState, afterPrivateState);
    const salientRefs = targetMapping.mapped_post_target_ref && refs.includes(targetMapping.mapped_post_target_ref)
      ? [targetMapping.mapped_post_target_ref, ...refs.filter((ref) => ref !== targetMapping.mapped_post_target_ref)]
      : refs;
    return {
      available: true,
      snapshot_id: after.snapshot_id,
      surface: "application",
      previous_refs_reusable: false,
      previous_target_ref: targetMapping.previous_target_ref,
      target_identity_continues: targetMapping.target_identity_continues,
      mapped_post_target_ref: targetMapping.mapped_post_target_ref,
      use_post_snapshot_ref: Boolean(targetMapping.mapped_post_target_ref),
      target_identity_reason: targetMapping.reason,
      post_snapshot_refs_available: refs.length > 0,
      salient_post_refs: salientRefs.slice(0, 12),
      reobserve_recommended: targetMapping.reason === "owner_window_changed",
      reason: targetMapping.reason === "owner_window_changed" ? targetMapping.reason : targetMapping.mapped_post_target_ref
        ? "application_target_identity_mapped_to_post_snapshot"
        : "application_refs_are_snapshot_scoped_use_post_observation_refs",
    };
  }
  const delta = diff?.semantic_delta || emptyDelta();
  const sameEpoch = diff?.document_epoch_changed === false;
  const targetRef = target?.kind === "ref" && typeof target.ref === "string" ? target.ref : "";
  const removedRefs = semanticRefs(delta.removed);
  const addedRefs = semanticRefs(delta.added);
  const changedRefs = semanticRefs(delta.changed.map((entry) => entry?.after));
  const frameEpochChanged = diff?.frame_epoch_changed;
  const targetFrameEpochSame = targetRef ? browserTargetFrameEpochSame(before, after, target) : null;
  const postTarget = targetRef ? browserElementAt(after, target.frame_id, targetRef) : null;
  const targetIdentityContinues = targetRef && targetFrameEpochSame === true && postTarget
    ? browserElementIdentityMatches(target.element, postTarget)
    : targetRef ? false : null;
  const targetReusable = Boolean(
    targetRef
    && sameEpoch
    && targetFrameEpochSame === true
    && targetIdentityContinues === true
    && !removedRefs.includes(targetRef),
  );
  const needsObserve = !sameEpoch || delta.truncated === true;
  return {
    available: true,
    snapshot_id: after.snapshot_id,
    surface: "browser",
    document_epoch_same: sameEpoch,
    frame_epoch_changed: typeof frameEpochChanged === "boolean" ? frameEpochChanged : null,
    stable_ref_namespace: sameEpoch && frameEpochChanged === false,
    previous_target_ref: targetRef || null,
    previous_target_ref_reusable: targetReusable,
    target_frame_epoch_same: targetFrameEpochSame,
    target_identity_continues: targetIdentityContinues,
    added_refs: addedRefs,
    changed_refs: changedRefs,
    removed_refs: removedRefs,
    delta_truncated: delta.truncated === true,
    reobserve_recommended: needsObserve,
    reason: !sameEpoch
      ? "document_epoch_changed"
      : delta.truncated === true
        ? "semantic_delta_truncated"
        : targetRef && targetFrameEpochSame !== true
          ? "target_frame_epoch_changed"
          : targetRef && targetIdentityContinues !== true
            ? "target_semantic_identity_changed"
        : "post_snapshot_ready",
  };
}

function mapApplicationTargetToPostSnapshot(before, after, target, beforePrivateState, afterPrivateState) {
  const identity = applicationTargetIdentity(target, beforePrivateState);
  if (!identity) {
    return { previous_target_ref: null, target_identity_continues: null, mapped_post_target_ref: null, reason: "no_semantic_target" };
  }
  const processContinuity = applicationProcessContinuity(before, after, beforePrivateState, afterPrivateState);
  if (processContinuity !== "same") {
    return {
      previous_target_ref: identity.ref,
      target_identity_continues: false,
      mapped_post_target_ref: null,
      reason: processContinuity === "unknown" ? "application_process_identity_unavailable" : "application_process_changed",
    };
  }
  if (applicationWindowChanged(beforePrivateState, afterPrivateState)) {
    return { previous_target_ref: identity.ref, target_identity_continues: false, mapped_post_target_ref: null, reason: "owner_window_changed" };
  }
  const bindings = afterPrivateState?.application_ref_bindings;
  if (!bindings?.entries) {
    return { previous_target_ref: identity.ref, target_identity_continues: false, mapped_post_target_ref: null, reason: "post_identity_bindings_unavailable" };
  }
  const selectorKey = JSON.stringify(identity.selector || {});
  for (const [ref, binding] of bindings.entries()) {
    if (binding?.occurrence !== identity.occurrence || JSON.stringify(binding?.selector || {}) !== selectorKey) continue;
    if (!applicationOwnerWindowContinues(identity.owner_window_bounds, boundedBox(binding?.owner_window_bounds))) {
      return { previous_target_ref: identity.ref, target_identity_continues: false, mapped_post_target_ref: null, reason: "owner_window_changed" };
    }
    const current = after.semantic?.elements?.find((element) => element.ref === ref);
    if (!applicationControlIdentityContinues(identity.element, current)) {
      return { previous_target_ref: identity.ref, target_identity_continues: false, mapped_post_target_ref: null, reason: "target_semantic_identity_changed" };
    }
    return {
      previous_target_ref: identity.ref,
      target_identity_continues: true,
      mapped_post_target_ref: typeof ref === "string" ? ref : null,
      reason: "selector_occurrence_and_owner_window_match",
    };
  }
  return { previous_target_ref: identity.ref, target_identity_continues: false, mapped_post_target_ref: null, reason: "target_identity_missing_from_post_snapshot" };
}

function applicationTargetIdentity(target, privateState) {
  const semantic = target?.kind === "ref" ? target : target?.kind === "point" ? target.semantic_delivery : null;
  if (!semantic) return null;
  const ref = typeof semantic.ref === "string" && semantic.ref ? semantic.ref : null;
  const privateBinding = ref ? privateState?.application_ref_bindings?.get?.(ref) || null : null;
  const selector = semantic.selector || privateBinding?.selector || null;
  const occurrence = Number.isInteger(semantic.occurrence) ? semantic.occurrence : privateBinding?.occurrence;
  if (!selector || !Number.isInteger(occurrence)) return null;
  return {
    ref,
    element: semantic.element,
    selector,
    occurrence,
    owner_window_bounds: boundedBox(semantic.owner_window_bounds || privateBinding?.owner_window_bounds),
  };
}

function applicationProcessContinuity(before, after, beforePrivateState, afterPrivateState) {
  const beforeApplication = nativeBoundedString(before?.target?.application, 300, false);
  const afterApplication = nativeBoundedString(after?.target?.application, 300, false);
  if (!beforeApplication || !afterApplication) return "unknown";
  if (beforeApplication !== afterApplication) return "changed";
  const left = nativeBoundedString(before?.target?.process_name, 1000, true);
  const right = nativeBoundedString(after?.target?.process_name, 1000, true);
  if (left === null || right === null) return "unknown";
  if (left && right && left !== right) return "changed";
  const changed = applicationProcessChanged(beforePrivateState, afterPrivateState);
  return changed === null ? "unknown" : changed ? "changed" : "same";
}

function browserHistoryEntryChanged(beforePrivateState, afterPrivateState) {
  const beforeKey = privateBrowserString(beforePrivateState?.browser_history_entry_key, 512);
  const afterKey = privateBrowserString(afterPrivateState?.browser_history_entry_key, 512);
  if (!beforeKey || !afterKey) return null;
  return beforeKey !== afterKey;
}

export function nativeBoundedString(value, maxLength, allowEmpty) {
  if (typeof value !== "string" || value.length > maxLength || value.includes("\0") || (!allowEmpty && !value)) return null;
  return value;
}

export function privateBrowserString(value, maxLength) {
  return nativeBoundedString(value, maxLength, false) || "";
}

function boundedStringChanged(left, right, maxLength, allowEmpty) {
  const a = nativeBoundedString(left, maxLength, allowEmpty);
  const b = nativeBoundedString(right, maxLength, allowEmpty);
  return a === null || b === null ? null : a !== b;
}

function browserObservationEpoch(observation) {
  return privateBrowserString(observation?.capture?.semantic_epoch, 9000)
    || privateBrowserString(observation?.document_epoch, 9000);
}

function browserDocumentEpochChanged(before, after) {
  const left = browserObservationEpoch(before);
  const right = browserObservationEpoch(after);
  return left && right ? left !== right : null;
}

function browserSemanticDelta(before, after, selectionOmitted) {
  return mapSemanticDelta(
    browserElementMap(before),
    browserElementMap(after),
    browserElementSummary,
    selectionOmitted ? BROWSER_COMPARABLE_FIELDS.filter((field) => field !== "selected") : BROWSER_COMPARABLE_FIELDS,
  );
}

function browserElementMap(observation) {
  const map = new Map();
  const topEpoch = browserObservationEpoch(observation);
  if (!topEpoch) return map;
  for (const frame of observation.semantic?.frames || []) {
    if (!Number.isSafeInteger(frame?.frame_id) || frame.frame_id < 0) continue;
    const frameEpoch = privateBrowserString(frame?.document?.epoch, 9000) || topEpoch;
    const frameUrl = privateBrowserString(frame?.document?.url, 32768);
    if (!frameEpoch || !frameUrl) continue;
    for (const element of frame?.elements || []) {
      if (typeof element?.ref !== "string" || !element.ref) continue;
      map.set(`${topEpoch}|${frame.frame_id}|${frameEpoch}|${frameUrl}|${element.ref}`, { ...element, frame_id: frame.frame_id });
    }
  }
  return map;
}

function browserFrameEpochsChanged(before, after) {
  if (before.semantic?.frames_truncated === true || after.semantic?.frames_truncated === true) return null;
  const left = browserFrameEpochMap(before);
  const right = browserFrameEpochMap(after);
  if (!left || !right) return null;
  if (left.size !== right.size) return true;
  for (const [frameId, identity] of left) if (right.get(frameId) !== identity) return true;
  return false;
}

function browserFrameEpochMap(observation) {
  const map = new Map();
  for (const frame of observation.semantic?.frames || []) {
    if (!Number.isSafeInteger(frame?.frame_id) || frame.frame_id < 0) return null;
    const epoch = privateBrowserString(frame?.document?.epoch, 9000);
    const url = privateBrowserString(frame?.document?.url, 32768);
    if (!epoch || !url) return null;
    map.set(frame.frame_id, `${epoch}\u0000${url}`);
  }
  return map.size ? map : null;
}

function browserTargetFrameEpochSame(before, after, target) {
  if (!Number.isSafeInteger(target?.frame_id) || target.frame_id < 0) return false;
  const beforeFrame = (before.semantic?.frames || []).find((frame) => frame?.frame_id === target.frame_id);
  const afterFrame = (after.semantic?.frames || []).find((frame) => frame?.frame_id === target.frame_id);
  if (!beforeFrame || !afterFrame) return false;
  const beforeEpoch = privateBrowserString(beforeFrame.document?.epoch, 9000);
  const afterEpoch = privateBrowserString(afterFrame.document?.epoch, 9000);
  const beforeUrl = privateBrowserString(beforeFrame.document?.url, 32768);
  const afterUrl = privateBrowserString(afterFrame.document?.url, 32768);
  return Boolean(beforeEpoch && afterEpoch && beforeUrl && afterUrl)
    && beforeEpoch === afterEpoch
    && beforeUrl === afterUrl;
}

function browserElementAt(observation, frameId, ref) {
  // computer_act accepts a ref, not (frame, ref), so a sibling collision is not reusable.
  let match = null;
  for (const frame of observation.semantic?.frames || []) {
    for (const element of frame?.elements || []) {
      if (element?.ref !== ref) continue;
      if (match || frame.frame_id !== frameId) return null;
      match = element;
    }
  }
  return match;
}

function browserElementIdentityMatches(before, after) {
  if (!before || !after) return false;
  return BROWSER_IDENTITY_FIELDS.every((field) => !Object.hasOwn(before, field) || equivalentField(before[field], after[field], field));
}

function applicationSemanticDelta(before, after, beforePrivateState, afterPrivateState) {
  const geometryComparable = before.capture?.window_coherent === true && after.capture?.window_coherent === true;
  const fields = geometryComparable
    ? APPLICATION_COMPARABLE_FIELDS
    : APPLICATION_COMPARABLE_FIELDS.filter((field) => field !== "bounding_box");
  return mapSemanticDelta(
    applicationElementMap(before, beforePrivateState),
    applicationElementMap(after, afterPrivateState),
    applicationElementSummary,
    fields,
  );
}

function applicationElementMap(observation, privateState = null) {
  const map = new Map();
  const bindings = privateState?.application_ref_bindings;
  const fallbackOccurrences = new Map();
  for (const element of observation.semantic?.elements || []) {
    const binding = bindings?.get?.(element?.ref);
    let key = "";
    if (binding?.selector && Number.isInteger(binding.occurrence)) {
      key = `${JSON.stringify(binding.selector)}#${binding.occurrence}`;
    } else {
      const identity = JSON.stringify([
        element.identifier || "", element.role || "", element.subrole || "", element.name || "",
        element.title || "", element.description || "",
      ]);
      const occurrence = fallbackOccurrences.get(identity) || 0;
      fallbackOccurrences.set(identity, occurrence + 1);
      key = `${identity}#${occurrence}`;
    }
    map.set(key, {
      ...element,
      _machine_owner_window_bounds: binding?.owner_window_bounds || null,
    });
  }
  return map;
}

export function mapSemanticDelta(beforeMap, afterMap, summarize, comparableFields, limit = MAX_DELTA_ENTRIES) {
  const added = [];
  const removed = [];
  const changed = [];
  let addedCount = 0;
  let removedCount = 0;
  let changedCount = 0;
  for (const [key, value] of afterMap) {
    if (!beforeMap.has(key)) {
      addedCount += 1;
      if (added.length < limit) added.push(summarize(value));
      continue;
    }
    const previous = beforeMap.get(key);
    const fields = comparableFields
      .filter((field) => !equivalentField(previous?.[field], value?.[field], field))
      .map(publicChangedField);
    if (!fields.length) continue;
    changedCount += 1;
    if (changed.length < limit) changed.push({
      before: summarize(previous),
      after: summarize(value),
      changed_fields: fields,
    });
  }
  for (const [key, value] of beforeMap) {
    if (afterMap.has(key)) continue;
    removedCount += 1;
    if (removed.length < limit) removed.push(summarize(value));
  }
  return {
    before_count: beforeMap.size,
    after_count: afterMap.size,
    added_count: addedCount,
    removed_count: removedCount,
    changed_count: changedCount,
    added,
    removed,
    changed,
    truncated: addedCount > added.length || removedCount > removed.length || changedCount > changed.length,
  };
}

function browserElementSummary(element) {
  return {
    ref: typeof element?.ref === "string" ? element.ref : "",
    frame_id: Number.isInteger(element?.frame_id) ? element.frame_id : null,
    role: boundedText(element?.role, 200),
    name: boundedText(element?.name || element?.label || element?.placeholder, 500),
    visible: typeof element?.visible === "boolean" ? element.visible : null,
    enabled: element?.enabled === true,
    editable: element?.editable === true,
    checked: element?.checked === true,
    focused: element?.focused === true,
    sensitive: element?.sensitive === true,
    bounding_box: boundedBox(element?.bounding_box),
  };
}

export function applicationElementSummary(element) {
  return {
    ref: typeof element?.ref === "string" ? element.ref : "",
    role: boundedText(element?.role, 200),
    subrole: boundedText(element?.subrole, 200),
    name: boundedText(element?.name || element?.title || element?.description, 500),
    identifier: boundedText(element?.identifier, 500),
    enabled: element?.enabled === true,
    focused: element?.focused === true,
    checked: typeof element?.checked === "boolean" ? element.checked : null,
    selected: typeof element?.selected === "boolean" ? element.selected : null,
    expanded: typeof element?.expanded === "boolean" ? element.expanded : null,
    visible: typeof element?.visible === "boolean" ? element.visible : null,
    sensitive: element?.sensitive === true,
    bounding_box: boundedBox(element?.bounding_box),
  };
}

function equivalentField(left, right, field) {
  if (field === "visible" && (typeof left !== "boolean" || typeof right !== "boolean")) return true;
  if (field !== "bounding_box" && field !== "_machine_owner_window_bounds") return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
  if (!left && !right) return true;
  if (!left || !right) return false;
  const tolerance = field === "_machine_owner_window_bounds" ? 1 : 2;
  return ["x", "y", "width", "height"].every((key) => nearNumber(left[key], right[key], tolerance));
}

function publicChangedField(field) {
  return field === "_machine_owner_window_bounds" ? "owner_window" : field;
}

function semanticRefs(values) {
  const refs = [];
  for (const value of values || []) {
    const ref = typeof value?.ref === "string" ? value.ref : "";
    if (ref && !refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

function emptyDelta() {
  return { added: [], removed: [], changed: [], truncated: false };
}

function screenshotChange(before, after) {
  const left = validSha256(before.capture?.screenshot_sha256);
  const right = validSha256(after.capture?.screenshot_sha256);
  return left && right ? left !== right : null;
}

export function validSha256(value) {
  if (typeof value !== "string") return "";
  const digest = value.toLowerCase();
  return /^[a-f0-9]{64}$/.test(digest) ? digest : "";
}

function semanticFingerprint(observation, includeAccessibility) {
  return createHash("sha256").update(JSON.stringify(browserSemanticContent(observation, includeAccessibility))).digest("hex");
}

export function boundedBox(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out = {};
  for (const key of ["x", "y", "width", "height"]) {
    const number = value[key];
    if (typeof number !== "number" || !Number.isFinite(number)) return null;
    out[key] = Math.round(number * 100) / 100;
  }
  return out;
}

export function boundedText(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function nearNumber(left, right, tolerance) {
  return typeof left === "number" && Number.isFinite(left) && typeof right === "number" && Number.isFinite(right) && Math.abs(left - right) <= tolerance;
}

function hasAccessibilitySemantics(observation) {
  return Boolean(observation.semantic?.accessibility && observation.semantic.accessibility.available !== false);
}
