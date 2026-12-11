(() => {
  if (globalThis.__machineBridgeBrowserComputerObservation) return;

  const {
    exactNonNegativeInteger, exactBoolean, exactBoundedInteger, exactImageFormat,
    exactOptionalText, exactOptionalAuthorityString,
  } = globalThis.__machineBridgeBrowserOperationContract || {};
  if (typeof exactBoundedInteger !== "function") throw new Error("browser operation contract is unavailable");

  function create(input) {
    const deps = { ...input };
    return Object.freeze({
      observeComputer: (params, state) => observeComputer(deps, params, state),
      boundedDocumentSource,
    });
  }

  async function observeComputer(deps, params, state) {
    const normalized = normalizeComputerObservationParams(deps, params);
    let last = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      deps.throwIfCancelled(state);
      last = await captureComputerAttempt(deps, normalized, state);
      if (last.capture.navigation_coherent === true) return last;
    }
    throw new Error("page changed during computer observation; observe again");
  }

  function normalizeComputerObservationParams(deps, params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("computer observation parameters are invalid");
    return {
      tabId: params.tabId,
      allFrames: exactBoolean(params.allFrames, "computer observation allFrames", true),
      maxElements: exactBoundedInteger(params.maxElements, "computer observation maxElements", 300, 1, 1000),
      maxAxNodes: exactBoundedInteger(params.maxAxNodes, "computer observation maxAxNodes", 600, 1, 2000),
      maxFrames: exactBoundedInteger(params.maxFrames, "computer observation maxFrames", 32, 1, deps.MAX_ACCESSIBLE_FRAMES),
      axDepth: exactBoundedInteger(params.axDepth, "computer observation axDepth", 12, 1, 16),
      includeValues: exactBoolean(params.includeValues, "computer observation includeValues", false),
      includeScreenshot: exactBoolean(params.includeScreenshot, "computer observation includeScreenshot", true),
      format: exactImageFormat(params.format, "computer observation format"),
      quality: exactBoundedInteger(params.quality, "computer observation quality", 90, 1, 100),
      focusQuery: exactOptionalText(params.focusQuery, "computer observation focusQuery", 1000),
    };
  }

  async function captureComputerAttempt(deps, params, state) {
    const tab = await deps.resolveTab(params.tabId);
    deps.assertPageTab(tab);
    const inspected = await deps.inspectPage({
      tabId: tab.id,
      allFrames: params.allFrames,
      maxElements: params.maxElements,
      includeValues: params.includeValues === true,
      focusQuery: params.focusQuery || "",
      includePrivateHistory: true,
    }, state);
    const topFrame = inspected.frames.find((frame) => frame.frame_id === 0) || inspected.frames[0] || null;
    const semanticEpoch = exactOptionalAuthorityString(topFrame?.document?.epoch, 9000);
    const { cdp, fallbackReason } = await captureCdpObservation(deps, tab.id, params, state);
    const { fallbackScreenshot, screenshotFallbackReason } = await captureFallbackScreenshot(deps, tab, params, cdp, state);

    deps.throwIfCancelled(state);
    const postFrameStates = await browserFrameDocumentStates(deps, tab.id, inspected.frames).catch(() => new Map());
    deps.throwIfCancelled(state);
    let current;
    try { current = await chrome.tabs.get(tab.id); }
    catch { throw new Error("browser tab became unavailable during computer observation"); }
    deps.throwIfCancelled(state);

    const { semanticFramesCoherent, navigationCoherent, postState } = evaluateObservationCoherence(
      inspected.frames, postFrameStates, cdp, current, semanticEpoch,
    );
    if (cdp?.accessibility?.nodes) fuseAccessibilityRefs(inspected.frames, cdp);
    const screenshotResult = formatScreenshotResult(cdp, fallbackScreenshot);
    return {
      tab_id: current.id,
      title: current.title || "",
      url: current.url || "",
      semantic: inspected,
      accessibility: cdp?.accessibility || null,
      viewport: cdp?.viewport || null,
      frame_tree: cdp?.frame_tree || [],
      document_epoch: exactOptionalAuthorityString(cdp?.document_epoch, 9000) || semanticEpoch,
      _machine_history_entry_key: exactOptionalAuthorityString(postState?._machine_history_entry_key, 512),
      capture: {
        atomic: false,
        navigation_coherent: navigationCoherent,
        frame_epochs_coherent: semanticFramesCoherent,
        semantic_epoch: semanticEpoch,
        cdp_epoch: exactOptionalAuthorityString(cdp?.document_epoch, 9000),
        cdp: Boolean(cdp),
        cdp_components: cdp?.components || null,
        screenshot_source: screenshotResult?.source || "none",
        screenshot_format: screenshotResult?.mime_type === "image/jpeg" ? "jpeg" : screenshotResult ? "png" : "",
        screenshot_quality: params.format === "jpeg" ? params.quality : null,
        coherence: observationCoherenceMode(cdp, fallbackScreenshot),
        ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
        ...(screenshotFallbackReason ? { screenshot_fallback_reason: screenshotFallbackReason } : {}),
      },
      screenshot: screenshotResult,
    };
  }

  async function captureCdpObservation(deps, tabId, params, state) {
    try {
      const api = globalThis.__machineBridgeDevtoolsObservation;
      if (!api?.capture) throw new Error("CDP observation module unavailable");
      const cdp = await api.capture(tabId, {
        maxNodes: params.maxAxNodes,
        maxFrames: params.maxFrames,
        depth: params.axDepth,
        includeValues: params.includeValues === true,
        includeScreenshot: params.includeScreenshot,
        format: params.format,
        quality: params.quality,
        focusQuery: params.focusQuery || "",
      }, state);
      return { cdp, fallbackReason: "" };
    } catch (error) {
      if (deps.requestCancelled(error)) throw error;
      return { cdp: null, fallbackReason: "cdp_observation_unavailable" };
    }
  }

  async function captureFallbackScreenshot(deps, tab, params, cdp, state) {
    if (!params.includeScreenshot || cdp?.screenshot?.data) {
      return { fallbackScreenshot: null, screenshotFallbackReason: "" };
    }
    const [activeTab] = await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => []);
    if (activeTab?.id !== tab.id) {
      return {
        fallbackScreenshot: null,
        screenshotFallbackReason: activeTab?.id
          ? "visible_tab_fallback_skipped_inactive_target"
          : "visible_tab_fallback_skipped_active_tab_unknown",
      };
    }
    try {
      const fallbackScreenshot = await deps.screenshot({
        tabId: tab.id,
        format: params.format,
        quality: params.quality,
        allowTabSwitch: false,
      }, state);
      return { fallbackScreenshot, screenshotFallbackReason: "" };
    } catch (error) {
      if (deps.requestCancelled(error)) throw error;
      return { fallbackScreenshot: null, screenshotFallbackReason: "visible_tab_fallback_unavailable" };
    }
  }

  function evaluateObservationCoherence(frames, postFrameStates, cdp, current, semanticEpoch) {
    const postState = postFrameStates.get(0) || null;
    const semanticFramesCoherent = browserSemanticFramesCoherent(frames, postFrameStates);
    const semanticCoherent = Boolean(semanticEpoch && semanticFramesCoherent);
    const cdpRootUrl = exactOptionalAuthorityString(cdp?.frame_tree?.[0]?.url, 32768);
    const postUrl = exactOptionalAuthorityString(postState?.url, 32768);
    const currentUrl = exactOptionalAuthorityString(current?.url, 32768);
    const cdpCoherent = !cdp || (cdp.navigation_coherent === true && (!cdpRootUrl || (postUrl && cdpRootUrl === postUrl)));
    const navigationCoherent = Boolean(semanticCoherent && cdpCoherent && currentUrl && postUrl && currentUrl === postUrl);
    return { semanticFramesCoherent, navigationCoherent, postState };
  }

  function formatScreenshotResult(cdp, fallbackScreenshot) {
    if (typeof cdp?.screenshot?.data === "string" && cdp.screenshot.data) {
      return {
        mime_type: cdp.screenshot.mime_type,
        data: `data:${cdp.screenshot.mime_type};base64,${cdp.screenshot.data}`,
        source: "cdp_surface",
      };
    }
    if (typeof fallbackScreenshot?.data === "string" && fallbackScreenshot.data) {
      return {
        mime_type: fallbackScreenshot.data.startsWith("data:image/jpeg") ? "image/jpeg" : "image/png",
        data: fallbackScreenshot.data,
        source: "capture_visible_tab_fallback",
      };
    }
    return null;
  }

  function observationCoherenceMode(cdp, fallbackScreenshot) {
    if (cdp) return "single_cdp_session_plus_stable_extension_document_epoch";
    if (fallbackScreenshot?.data) return "stable_extension_document_epoch_with_visible_tab_screenshot_fallback";
    return "stable_extension_document_epoch_without_screenshot";
  }

  async function browserFrameDocumentStates(deps, tabId, frames) {
    const frameIds = [...new Set((Array.isArray(frames) ? frames : [])
      .map((frame) => exactNonNegativeInteger(frame?.frame_id))
      .filter((frameId) => frameId !== null))].slice(0, deps.MAX_ACCESSIBLE_FRAMES);
    if (!frameIds.length) return new Map();
    const executions = await deps.executePageAutomation({ tabId, frameIds }, "documentState", {});
    const states = new Map();
    for (const execution of executions || []) {
      if (!Number.isInteger(execution?.frameId)) continue;
      const state = execution?.result;
      if (!state || typeof state !== "object") continue;
      states.set(execution.frameId, state);
    }
    return states;
  }

  function browserSemanticFramesCoherent(frames, postStates) {
    const observed = Array.isArray(frames) ? frames : [];
    if (!observed.length || !(postStates instanceof Map)) return false;
    return observed.every((frame) => {
      const frameId = exactNonNegativeInteger(frame?.frame_id);
      const before = frame?.document || {};
      const after = frameId === null ? null : postStates.get(frameId);
      const epoch = exactOptionalAuthorityString(before.epoch, 9000);
      const url = exactOptionalAuthorityString(before.url, 8192);
      const historyEntryKey = exactOptionalAuthorityString(before._machine_history_entry_key, 512);
      return frameId !== null
        && Boolean(epoch)
        && Boolean(after)
        && exactOptionalAuthorityString(after.epoch, 9000) === epoch
        && exactOptionalAuthorityString(after.url, 8192) === url
        && exactOptionalAuthorityString(after._machine_history_entry_key, 512) === historyEntryKey;
    });
  }

  function fuseAccessibilityRefs(frames, cdp) {
    const cdpFrameUrls = new Map();
    for (const frame of Array.isArray(cdp.frame_tree) ? cdp.frame_tree : []) {
      const frameId = exactOptionalAuthorityString(frame?.id, 32768);
      const frameUrl = exactOptionalAuthorityString(frame?.url, 8192);
      if (frameId && frameUrl) cdpFrameUrls.set(frameId, frameUrl);
    }
    const frameCandidates = new Map();
    for (const frame of frames || []) {
      const url = exactOptionalAuthorityString(frame?.document?.url, 8192);
      if (!url) continue;
      const list = frameCandidates.get(url) || [];
      list.push(frame);
      frameCandidates.set(url, list);
    }
    const usedRefs = new Set();
    for (const node of cdp.accessibility?.nodes || []) {
      if (!Number.isSafeInteger(node?.backend_dom_node_id) || node.backend_dom_node_id <= 0) continue;
      const nodeFrameId = exactOptionalAuthorityString(node.frame_id, 32768);
      if (!nodeFrameId) continue;
      const frameUrl = cdpFrameUrls.get(nodeFrameId) || "";
      const matchingFrames = frameCandidates.get(frameUrl) || [];
      if (matchingFrames.length !== 1) continue;
      const candidates = [];
      for (const element of Array.isArray(matchingFrames[0].elements) ? matchingFrames[0].elements : []) {
        if (typeof element?.ref !== "string" || !element.ref || element.ref.length > 100 || usedRefs.has(element.ref)) continue;
        const evidence = accessibilityMatchEvidence(node, element);
        if (evidence.score > 0) candidates.push({ element, ...evidence });
      }
      candidates.sort((left, right) => right.score - left.score);
      if (!candidates.length || candidates[0].score < 100) continue;
      if (candidates[1] && candidates[0].score - candidates[1].score < 15) continue;
      node.action_ref = candidates[0].element.ref;
      const confidence = candidates[0].score >= 180 && candidates[0].executable === true ? "high" : "medium";
      node.action_ref_confidence = confidence;
      if (confidence === "high" && Number.isSafeInteger(node.backend_dom_node_id) && node.backend_dom_node_id > 0) {
        candidates[0].element._machine_backend_node_id = node.backend_dom_node_id;
      }
      usedRefs.add(candidates[0].element.ref);
    }
  }

  function accessibilityMatchEvidence(node, element) {
    let score = 0;
    const roleA = normalizedIdentity(node.role);
    const roleB = normalizedIdentity(element.role);
    const nameA = normalizedIdentity(node.name);
    const nameB = normalizedIdentity(element.name) || normalizedIdentity(element.label) || normalizedIdentity(element.placeholder);
    const roleExact = Boolean(roleA && roleB && roleA === roleB);
    const roleConflict = Boolean(roleA && roleB && roleA !== roleB);
    const nameExact = Boolean(nameA && nameB && nameA === nameB);
    const nameConflict = Boolean(nameA && nameB && nameA !== nameB);
    if (roleExact) score += 50;
    else if (roleConflict) score -= 30;
    if (nameExact) score += 60;
    else if (nameConflict) score -= 40;
    const geometry = boundingSimilarity(node.bounding_box, element.bounding_box);
    score += geometry.score;
    if (node.clickable === true && element.visible === true && element.enabled === true) score += 15;
    return {
      score,
      executable: geometry.strong === true
        && !roleConflict
        && !nameConflict
        && (roleExact || nameExact),
    };
  }

  function boundingSimilarity(left, right) {
    if (!left || typeof left !== "object" || Array.isArray(left)
        || !right || typeof right !== "object" || Array.isArray(right)) return { score: 0, strong: false };
    const values = [left.x, left.y, left.width, left.height, right.x, right.y, right.width, right.height];
    if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) return { score: 0, strong: false };
    const [ax1, ay1, aw, ah, bx1, by1, bw, bh] = values;
    if (aw <= 0 || ah <= 0 || bw <= 0 || bh <= 0) {
      return { score: 0, strong: false };
    }
    const ax2 = ax1 + aw; const ay2 = ay1 + ah; const bx2 = bx1 + bw; const by2 = by1 + bh;
    const intersection = Math.max(0, Math.min(ax2, bx2) - Math.max(ax1, bx1)) * Math.max(0, Math.min(ay2, by2) - Math.max(ay1, by1));
    const union = aw * ah + bw * bh - intersection;
    const iou = union > 0 ? intersection / union : 0;
    if (iou >= 0.9) return { score: 120, strong: true };
    if (iou >= 0.7) return { score: 100, strong: true };
    if (iou >= 0.5) return { score: 75, strong: false };
    const acx = ax1 + aw / 2; const acy = ay1 + ah / 2; const bcx = bx1 + bw / 2; const bcy = by1 + bh / 2;
    const distance = Math.hypot(acx - bcx, acy - bcy);
    if (distance <= 2) return { score: 55, strong: false };
    if (distance <= 5) return { score: 35, strong: false };
    return { score: 0, strong: false };
  }

  function normalizedIdentity(value) {
    if (typeof value !== "string" || value.length > 4000 || value.includes("\0")) return "";
    return value.trim().replace(/\s+/g, " ").toLowerCase();
  }


  function boundedDocumentSource(limit) {
    const maxBytes = Number.isSafeInteger(limit) && limit > 0 ? limit : 1;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const chunks = [];
    const VOID_ELEMENTS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
    const MAX_NODES = 100000;
    const MAX_ATTRIBUTES = 256;
    const MAX_ATTRIBUTE_CHARS = 4096;
    const MAX_TEXT_CHARS = 32768;
    let returnedBytes = 0;
    let budgetExhausted = false;
    let safetyTruncated = false;
    let visitedNodes = 0;
    let openShadowRoots = 0;

    const append = (raw) => {
      if (budgetExhausted) return false;
      let text = String(raw || "");
      const remaining = maxBytes - returnedBytes;
      if (remaining <= 0) { budgetExhausted = true; return false; }
      const maxChars = Math.max(1024, remaining);
      if (text.length > maxChars) { text = text.slice(0, maxChars); safetyTruncated = true; }
      const bytes = encoder.encode(text);
      if (bytes.byteLength <= remaining) {
        chunks.push(text);
        returnedBytes += bytes.byteLength;
        return true;
      }
      let end = remaining;
      let prefix = "";
      while (end > 0) {
        try { prefix = decoder.decode(bytes.slice(0, end)); break; }
        catch { end -= 1; }
      }
      if (prefix) chunks.push(prefix);
      returnedBytes += end;
      budgetExhausted = true;
      return false;
    };
    const bounded = (value, maxChars) => {
      const text = String(value || "");
      if (text.length > maxChars) safetyTruncated = true;
      return text.slice(0, maxChars);
    };
    const escapeText = (value) => bounded(value, MAX_TEXT_CHARS).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const escapeAttribute = (value) => bounded(value, MAX_ATTRIBUTE_CHARS).replaceAll("&", "&amp;").replaceAll('"', "&quot;");
    const pushNodeList = (stack, list) => {
      const items = list || [];
      for (let index = (Number(items.length) || 0) - 1; index >= 0; index -= 1) {
        stack.push({ node: items[index] || items.item?.(index) });
      }
    };
    const serializeElementNode = (node, stack) => {
      const tag = bounded(node.tagName || "div", 100).toLowerCase();
      if (!append(`<${tag}`)) return;
      const attributes = node.attributes || [];
      const attributeCount = Math.min(Number(attributes.length) || 0, MAX_ATTRIBUTES);
      for (let attributeIndex = 0; attributeIndex < attributeCount; attributeIndex += 1) {
        const attribute = attributes[attributeIndex] || attributes.item?.(attributeIndex);
        if (attribute && !append(` ${bounded(attribute.name, 200)}="${escapeAttribute(attribute.value)}"`)) return;
      }
      if ((Number(attributes.length) || 0) > MAX_ATTRIBUTES) safetyTruncated = true;
      if (!append(">") || VOID_ELEMENTS.has(tag)) return;
      stack.push({ close: `</${tag}>` });
      const shadowChildren = node.shadowRoot?.childNodes || [];
      if ((Number(shadowChildren.length) || 0) > 0) {
        openShadowRoots += 1;
        stack.push({ raw: "</template>" });
        pushNodeList(stack, shadowChildren);
        stack.push({ raw: '<template data-machine-bridge-shadow-root="open">' });
      }
      pushNodeList(stack, node.content?.childNodes || node.childNodes);
    };
    const processStackItem = (item, stack) => {
      if (item.raw) { append(item.raw); return; }
      if (item.close) { append(item.close); return; }
      const node = item.node;
      if (!node || node.nodeType === 10) return;
      visitedNodes += 1;
      if (node.nodeType === 1) { serializeElementNode(node, stack); return; }
      if (node.nodeType === 3) {
        const parentTag = String(node.parentElement?.tagName || "").toLowerCase();
        append(parentTag === "script" || parentTag === "style" ? bounded(node.data, MAX_TEXT_CHARS) : escapeText(node.data));
        return;
      }
      if (node.nodeType === 8) append(`<!--${bounded(node.data, MAX_TEXT_CHARS).replaceAll("--", "- -")}-->`);
    };

    if (document.doctype) append(`<!DOCTYPE ${bounded(document.doctype.name || "html", 100)}>\n`);
    const stack = [...document.childNodes].reverse().map((node) => ({ node }));
    while (stack.length && !budgetExhausted) {
      if (visitedNodes >= MAX_NODES) { safetyTruncated = true; break; }
      processStackItem(stack.pop(), stack);
    }
    if (safetyTruncated && !budgetExhausted) append("<!-- machine-bridge source truncated by safety limit -->");
    return {
      source: chunks.join(""),
      bytes: returnedBytes,
      returned_bytes: returnedBytes,
      truncated: budgetExhausted || safetyTruncated || stack.length > 0,
      visited_nodes: visitedNodes,
      node_limit: MAX_NODES,
      open_shadow_roots: openShadowRoots,
      url: String(location.href || "").slice(0, 8192),
    };
  }

  Object.defineProperty(globalThis, "__machineBridgeBrowserComputerObservation", {
    value: Object.freeze({ create }),
    configurable: false,
  });
})();
