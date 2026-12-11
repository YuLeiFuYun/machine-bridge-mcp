import {
  MAX_APPLICATION_POST_ELEMENTS,
  applicationElementSummary,
  nativeBoundedString,
  privateBrowserString,
  validSha256,
} from "./computer-use-diff.mjs";

export { buildContinuation, observationDiff } from "./computer-use-diff.mjs";
export { projectSetOfMarks, renderSetOfMarksSvg } from "./computer-use-marks.mjs";

export function extractBrowserPrivateBindings(captured) {
  const frames = Array.isArray(captured?.semantic?.frames) ? captured.semantic.frames : [];
  const semanticUrlCounts = browserSemanticUrlCounts(frames);
  const cdpFrameUrls = browserCdpFrameUrls(captured);
  const trustedBackends = browserTrustedBackends(captured, cdpFrameUrls);
  const bindings = new Map();
  for (const frame of frames) appendBrowserFrameBindings(bindings, frame, semanticUrlCounts, trustedBackends);
  return {
    browser_ref_bindings: bindings,
    browser_history_entry_key: privateBrowserString(captured?._machine_history_entry_key, 512),
  };
}

function browserSemanticUrlCounts(frames) {
  const semanticUrlCounts = new Map();
  for (const frame of frames) {
    const url = privateBrowserString(frame?.document?.url, 8192);
    if (url) semanticUrlCounts.set(url, (semanticUrlCounts.get(url) || 0) + 1);
  }
  return semanticUrlCounts;
}

function browserCdpFrameUrls(captured) {
  const cdpFrameUrls = new Map();
  for (const frame of Array.isArray(captured?.frame_tree) ? captured.frame_tree : []) {
    const frameId = privateBrowserString(frame?.id, 32768);
    const frameUrl = privateBrowserString(frame?.url, 8192);
    if (!frameId || !frameUrl) continue;
    if (cdpFrameUrls.has(frameId) && cdpFrameUrls.get(frameId) !== frameUrl) cdpFrameUrls.set(frameId, "");
    else cdpFrameUrls.set(frameId, frameUrl);
  }
  return cdpFrameUrls;
}

function browserTrustedBackends(captured, cdpFrameUrls) {
  const trustedBackends = new Map();
  for (const node of Array.isArray(captured?.accessibility?.nodes) ? captured.accessibility.nodes : []) {
    const ref = typeof node?.action_ref === "string" && node.action_ref && node.action_ref.length <= 100 && !node.action_ref.includes("\0")
      ? node.action_ref : "";
    const backendNodeId = node?.backend_dom_node_id;
    const frameUrl = cdpFrameUrls.get(privateBrowserString(node?.frame_id, 32768)) || "";
    if (node?.action_ref_confidence !== "high" || !ref || !frameUrl
        || !Number.isSafeInteger(backendNodeId) || backendNodeId <= 0) continue;
    const prior = trustedBackends.get(ref);
    if (prior && (prior.backendNodeId !== backendNodeId || prior.frameUrl !== frameUrl)) trustedBackends.set(ref, null);
    else if (!trustedBackends.has(ref)) trustedBackends.set(ref, { backendNodeId, frameUrl });
  }
  return trustedBackends;
}

function appendBrowserFrameBindings(bindings, frame, semanticUrlCounts, trustedBackends) {
  const extensionFrameId = frame?.frame_id;
  const extensionFrameEpoch = privateBrowserString(frame?.document?.epoch, 9000);
  const extensionFrameUrl = privateBrowserString(frame?.document?.url, 8192);
  if (!Number.isSafeInteger(extensionFrameId) || extensionFrameId < 0 || !extensionFrameEpoch || !extensionFrameUrl
      || semanticUrlCounts.get(extensionFrameUrl) !== 1) return;
  for (const element of Array.isArray(frame?.elements) ? frame.elements : []) {
    const ref = typeof element?.ref === "string" ? element.ref : "";
    const backendNodeId = element?._machine_backend_node_id;
    const trusted = trustedBackends.get(ref);
    if (!ref || ref.length > 100 || ref.includes("\0") || !Number.isSafeInteger(backendNodeId) || backendNodeId <= 0
        || trusted?.backendNodeId !== backendNodeId || trusted?.frameUrl !== extensionFrameUrl) continue;
    bindings.set(ref, {
      backend_node_id: backendNodeId,
      extension_frame_id: extensionFrameId,
      extension_frame_epoch: extensionFrameEpoch,
      extension_frame_url: extensionFrameUrl,
    });
  }
}

export function buildBrowserObservation(captured, args = {}) {
  const inspected = record(captured?.semantic);
  const accessibility = recordOrNull(captured?.accessibility);
  const capture = browserCaptureMetadata(captured, args);
  return {
    snapshot_id: "",
    surface: "browser",
    captured_at: new Date().toISOString(),
    document_epoch: privateBrowserString(captured?.document_epoch, 9000),
    target: {
      tab_id: browserObservationTabId(captured?.tab_id) ?? browserObservationTabId(inspected.tab_id),
      url: privateBrowserString(captured?.url, 32768) || privateBrowserString(inspected.url, 32768),
      title: privateBrowserText(captured?.title, 32768) || privateBrowserText(inspected.title, 32768),
    },
    capture,
    capabilities: browserCapabilities(captured, accessibility, capture),
    semantic: browserSemanticProjection(captured, inspected, accessibility),
  };
}

function privateBrowserText(value, maxLength) {
  return nativeBoundedString(value, maxLength, true) ?? "";
}

function browserObservationTabId(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function projectPostObservation(observation, detail) {
  if (detail === "full") return observation;
  const base = compactObservationBase(observation);
  if (observation.surface === "browser") return compactBrowserObservation(observation, base);
  return compactApplicationObservation(observation, base);
}

function browserCaptureMetadata(captured, args) {
  const source = record(captured?.capture);
  return {
    semantic: true,
    screenshot: args.include_screenshot !== false,
    atomic: source.atomic === true,
    navigation_coherent: source.navigation_coherent === true,
    frame_epochs_coherent: source.frame_epochs_coherent === true,
    coherence: privateBrowserString(source.coherence, 128) || "unknown",
    semantic_epoch: privateBrowserString(source.semantic_epoch, 9000),
    cdp_epoch: privateBrowserString(source.cdp_epoch, 9000),
    cdp: source.cdp === true,
    cdp_components: publicRecordOrNull(source.cdp_components),
    screenshot_source: privateBrowserString(source.screenshot_source, 64) || "none",
    screenshot_format: source.screenshot_format === "png" || source.screenshot_format === "jpeg" ? source.screenshot_format : "",
    screenshot_quality: validScreenshotQuality(source.screenshot_quality),
    screenshot_sha256: validSha256(source.screenshot_sha256),
    ...(privateBrowserText(source.fallback_reason, 500) ? { fallback_reason: privateBrowserText(source.fallback_reason, 500) } : {}),
    ...(privateBrowserText(source.screenshot_fallback_reason, 500) ? { screenshot_fallback_reason: privateBrowserText(source.screenshot_fallback_reason, 500) } : {}),
  };
}

function browserCapabilities(captured, accessibility, capture) {
  const fusedActionRefs = Array.isArray(accessibility?.nodes)
    ? accessibility.nodes.filter((node) => node?.action_ref_confidence === "high" && typeof node?.action_ref === "string").length
    : 0;
  return {
    snapshot_bound_refs: true,
    stable_backend_refs: true,
    screenshot: true,
    action_verification: true,
    chromium_accessibility_tree: Boolean(accessibility && accessibility.available !== false),
    fused_accessibility_action_refs: fusedActionRefs,
    cdp_surface_screenshot: capture.screenshot_source === "cdp_surface",
    document_epoch_preflight: Boolean(capture.semantic_epoch),
    snapshot_bound_visual_points: capture.screenshot_source === "cdp_surface"
      && capture.navigation_coherent === true
      && Boolean(capture.screenshot_sha256)
      && isPositiveViewport(captured?.viewport),
    visual_grounding: false,
  };
}

const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "switch", "combobox", "listbox",
  "option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "slider", "spinbutton", "treeitem",
]);

const INTERACTIVE_TAGS = new Set(["button", "a", "input", "select", "textarea", "option", "summary"]);

function countUnlabeledInteractiveElements(frames) {
  let count = 0;
  for (const frame of Array.isArray(frames) ? frames : []) {
    for (const element of Array.isArray(frame?.elements) ? frame.elements : []) {
      if (!element || typeof element !== "object" || element.visible === false) continue;
      const role = typeof element.role === "string" ? element.role.toLowerCase() : "";
      const tag = typeof element.tag === "string" ? element.tag.toLowerCase() : "";
      const inputType = typeof element.type === "string" ? element.type.toLowerCase() : "";
      if (tag === "input" && inputType === "hidden") continue;
      if (tag === "a" && role !== "link" && !element.href) continue;
      const interactive = element.interactive === true || INTERACTIVE_ROLES.has(role) || INTERACTIVE_TAGS.has(tag);
      if (!interactive) continue;
      const label = [element.name, element.label, element.placeholder, element.text, element.aria_label]
        .find((candidate) => typeof candidate === "string" && candidate.trim().length > 0);
      if (!label) count += 1;
    }
  }
  return count;
}

function browserSemanticProjection(captured, inspected, accessibility) {
  const frames = sanitizeBrowserFrames(inspected.frames);
  return {
    kind: accessibility?.available !== false && accessibility ? "browser-hybrid" : "browser-dom",
    frames,
    total_elements: nonNegativeSafeInteger(inspected.total_elements),
    unlabeled_interactive_count: countUnlabeledInteractiveElements(frames),
    max_elements: nonNegativeSafeInteger(inspected.max_elements),
    frames_truncated: inspected.frames_truncated === true,
    selection: publicRecordOrNull(inspected.selection),
    accessibility: sanitizeAccessibility(accessibility),
    viewport: publicRecordOrNull(captured?.viewport),
    frame_tree: Array.isArray(captured?.frame_tree) ? captured.frame_tree.map((frame) => publicRecord(frame)) : [],
  };
}

function sanitizeAccessibility(accessibility) {
  if (!accessibility) return null;
  const publicAccessibility = publicRecord(accessibility);
  delete publicAccessibility.nodes;
  return {
    ...publicAccessibility,
    nodes: (Array.isArray(accessibility.nodes) ? accessibility.nodes : [])
      .map((node) => publicRecord(node, new Set(["backend_dom_node_id", "backendDOMNodeId"]))),
  };
}

function sanitizeBrowserFrames(frames) {
  return (Array.isArray(frames) ? frames : []).map((frame) => {
    const publicFrame = publicRecord(frame);
    delete publicFrame.document;
    delete publicFrame.elements;
    return {
      ...publicFrame,
      document: publicRecord(frame?.document),
      elements: (Array.isArray(frame?.elements) ? frame.elements : [])
        .map((element) => publicRecord(element, new Set(["backend_dom_node_id", "backendDOMNodeId"]))),
    };
  });
}

function compactObservationBase(observation) {
  return {
    snapshot_id: observation.snapshot_id,
    surface: observation.surface,
    captured_at: observation.captured_at,
    target: observation.target,
    capture: observation.capture,
    capabilities: observation.capabilities,
  };
}

function compactBrowserObservation(observation, base) {
  const accessibility = observation.semantic?.accessibility;
  return {
    ...base,
    document_epoch: observation.document_epoch || "",
    semantic: {
      kind: observation.semantic?.kind || "",
      total_elements: nonNegativeSafeInteger(observation.semantic?.total_elements),
      unlabeled_interactive_count: nonNegativeSafeInteger(observation.semantic?.unlabeled_interactive_count),
      max_elements: nonNegativeSafeInteger(observation.semantic?.max_elements),
      frames_truncated: observation.semantic?.frames_truncated === true,
      selection: observation.semantic?.selection || null,
      viewport: observation.semantic?.viewport || null,
      accessibility: accessibility ? {
        available: accessibility.available !== false,
        returned_nodes: nonNegativeSafeInteger(accessibility.returned_nodes),
        observed_nodes: nonNegativeSafeInteger(accessibility.observed_nodes),
        ignored_nodes: nonNegativeSafeInteger(accessibility.ignored_nodes),
        truncated: accessibility.truncated === true,
        query_matched: typeof accessibility.query_matched === "boolean" ? accessibility.query_matched : null,
        query_match_count: optionalFiniteNumber(accessibility.query_match_count),
        query_search_exhaustive: typeof accessibility.query_search_exhaustive === "boolean" ? accessibility.query_search_exhaustive : null,
        top_query_score: optionalFiniteNumber(accessibility.top_query_score),
        failed_frame_count: nonNegativeSafeInteger(accessibility.failed_frame_count),
      } : null,
    },
  };
}

function compactApplicationObservation(observation, base) {
  const elements = Array.isArray(observation.semantic?.elements) ? observation.semantic.elements : [];
  const returned = elements.slice(0, MAX_APPLICATION_POST_ELEMENTS).map(applicationElementSummary);
  return {
    ...base,
    semantic: {
      kind: observation.semantic?.kind || "",
      element_count: elements.length,
      truncated: observation.semantic?.truncated === true,
      menus_included: observation.semantic?.menus_included === true,
      selection: observation.semantic?.selection || null,
      elements: returned,
      elements_truncated: elements.length > returned.length,
    },
  };
}

function validScreenshotQuality(value) {
  if (value === undefined || value === null) return null;
  return Number.isInteger(value) && value >= 1 && value <= 100 ? value : null;
}

function isPositiveViewport(value) {
  return Boolean(value
    && typeof value.width === "number" && Number.isFinite(value.width) && value.width > 0
    && typeof value.height === "number" && Number.isFinite(value.height) && value.height > 0
    && typeof value.scale === "number" && Number.isFinite(value.scale) && value.scale > 0);
}

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function publicRecord(value, excluded = null) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (key.startsWith("_machine_") || excluded?.has(key)) continue;
    output[key] = item;
  }
  return output;
}

function publicRecordOrNull(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? publicRecord(value) : null;
}

function nonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function optionalFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function recordOrNull(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
