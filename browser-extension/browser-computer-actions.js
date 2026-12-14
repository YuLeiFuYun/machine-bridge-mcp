(() => {
  if (globalThis.__machineBridgeBrowserComputerActions) return;

  const {
    exactFiniteNumber, exactPositiveFiniteNumber, exactNormalizedCoordinate, exactPositiveInteger,
    exactNonNegativeInteger, exactBoundedInteger, exactImageFormat, exactOptionalSha256,
    requiredSnapshotAuthorityString, requiredSnapshotViewport, exactOptionalAuthorityString,
  } = globalThis.__machineBridgeBrowserOperationContract || {};
  if (typeof exactPositiveInteger !== "function") throw new Error("browser operation contract is unavailable");

  function create(input) {
    const deps = { ...input };
    return Object.freeze({
      pointAction: (params, state) => pointAction(deps, params, state),
      backendNodeAction: (params, state) => backendNodeAction(deps, params, state),
    });
  }

  async function pointAction(deps, params, state) {
    const tabId = exactPositiveInteger(params.tabId);
    if (tabId === null) throw new Error("visual snapshot tab id is required before dispatch");
    const expectedDocumentEpoch = requiredSnapshotAuthorityString(params.expectedDocumentEpoch, "visual snapshot document epoch", 9000);
    const expectedViewport = requiredSnapshotViewport(params.expectedViewport);
    const expectedScreenshotSha256 = exactOptionalSha256(params.expectedScreenshotSha256, "visual snapshot digest");
    if (!expectedScreenshotSha256) throw new Error("visual snapshot digest is required before dispatch");
    const visualSnapshot = {
      expectedScreenshotSha256,
      screenshotFormat: exactImageFormat(params.screenshotFormat, "visual snapshot format"),
      screenshotQuality: exactBoundedInteger(params.screenshotQuality, "visual snapshot quality", 90, 1, 100),
    };
    deps.throwIfCancelled(state);
    const tab = await deps.resolveTab(tabId);
    deps.assertPageTab(tab);
    const action = exactOptionalAuthorityString(params.action, 32);
    if (!["click", "double_click", "hover", "drag", "scroll"].includes(action)) throw new Error("visual point action must be click, double_click, hover, drag, or scroll");
    const scrollDeltas = action === "scroll" ? normalizeScrollDeltas(params) : null;
    const normalizedX = exactNormalizedCoordinate(params.normalizedX);
    const normalizedY = exactNormalizedCoordinate(params.normalizedY);
    if (normalizedX === null || normalizedY === null) {
      throw new Error("visual point must use normalized viewport coordinates from 0 (inclusive) to 1 (exclusive)");
    }
    const currentState = await deps.documentState({ tabId: tab.id });
    if (currentState.document_epoch !== expectedDocumentEpoch) {
      throw new Error("computer visual snapshot is stale because the document was replaced");
    }
    const viewport = currentState.viewport || {};
    const width = exactPositiveFiniteNumber(viewport.width);
    const height = exactPositiveFiniteNumber(viewport.height);
    const scale = exactPositiveFiniteNumber(viewport.scale);
    const offsetLeft = exactFiniteNumber(viewport.offset_left);
    const offsetTop = exactFiniteNumber(viewport.offset_top);
    if (width === null || height === null || scale === null || offsetLeft === null || offsetTop === null) {
      throw new Error("browser viewport dimensions are unavailable for visual point action");
    }
    if (Math.abs(scale - 1) > 0.001 || Math.abs(offsetLeft) > 0.5 || Math.abs(offsetTop) > 0.5) {
      throw new Error("visual point action is unavailable while the visual viewport is zoomed or offset");
    }
    if (expectedViewport && !sameViewport(expectedViewport, viewport)) {
      throw new Error("computer visual snapshot is stale because the viewport changed");
    }
    const point = { x: normalizedX * width, y: normalizedY * height };
    const [probe] = await deps.executePageAutomation({ tabId: tab.id, frameIds: [0] }, "pointProbe", point);
    let destinationPoint = null;
    let destinationProbe = null;
    if (action === "drag") {
      const destinationNormalizedX = exactNormalizedCoordinate(params.destinationNormalizedX);
      const destinationNormalizedY = exactNormalizedCoordinate(params.destinationNormalizedY);
      if (destinationNormalizedX === null || destinationNormalizedY === null) {
        throw new Error("visual drag destination must use normalized viewport coordinates from 0 (inclusive) to 1 (exclusive)");
      }
      destinationPoint = { x: destinationNormalizedX * width, y: destinationNormalizedY * height };
      [destinationProbe] = await deps.executePageAutomation({ tabId: tab.id, frameIds: [0] }, "pointProbe", destinationPoint);
    }
    deps.throwIfCancelled(state);
    try {
      const api = globalThis.__machineBridgeDevtoolsInput;
      if (!api?.perform) throw trustedUnavailableError();
      await api.perform(tab.id, action, {
        point,
        ...(destinationPoint ? { destinationPoint } : {}),
        ...(scrollDeltas || {}),
        ...(visualSnapshot || {}),
        beforeDispatch: () => deps.throwIfCancelledBeforeTrustedInput(state),
      }, async () => {
        for (const initial of destinationPoint ? [destinationProbe, probe] : [probe]) {
          const prior = initial?.result;
          const [read] = await deps.executePageAutomation({ tabId: tab.id, frameIds: [0] }, "pointProbe", prior?.point);
          const live = read?.result;
          if (!prior?.hit?.ref || live?.hit?.ref !== prior.hit.ref || live.hit.name !== prior.hit.name
              || live.epoch !== expectedDocumentEpoch || live.url !== currentState.document_url
              || !sameViewport(viewport, live.viewport)
              || ["offset_left", "offset_top", "scroll_x", "scroll_y", "device_pixel_ratio"].some((key) => viewport[key] !== live.viewport[key])) {
            throw new Error("visual_snapshot_changed_before_dispatch");
          }
        }
        deps.throwIfCancelledBeforeTrustedInput(state);
      });
    } catch (error) {
      if (error?.machineBridgeBeforeDispatchAbort === true) throw error;
      if (error?.safeToFallback === true) throw error;
      const detail = String(error?.message || error).replace(/\s+/g, " ").slice(0, 500);
      throw new Error(`trusted browser input may have been partially dispatched; the action outcome is unknown. Inspect the page before retrying. (${detail})`);
    }
    const current = await deps.postActionTabMetadata(tab.id);
    return {
      ok: true,
      input_mode: "trusted",
      trusted_input_fallback: false,
      ...current,
      point: { normalized_x: normalizedX, normalized_y: normalizedY, css_x: point.x, css_y: point.y },
      ...(scrollDeltas ? { scroll_delta: { delta_x: scrollDeltas.deltaX, delta_y: scrollDeltas.deltaY } } : {}),
      ...(destinationPoint ? { destination_point: {
        normalized_x: params.destinationNormalizedX, normalized_y: params.destinationNormalizedY,
        css_x: destinationPoint.x, css_y: destinationPoint.y,
      } } : {}),
      hit: probe?.result?.hit || null,
      ...(destinationPoint ? { destination_hit: destinationProbe?.result?.hit || null } : {}),
    };
  }

  async function backendNodeAction(deps, params, state) {
    const tabId = exactPositiveInteger(params.tabId);
    if (tabId === null) throw new Error("snapshot backend tab id is required before dispatch");
    const expectedDocumentEpoch = requiredSnapshotAuthorityString(params.expectedDocumentEpoch, "snapshot backend document epoch", 9000);
    deps.throwIfCancelled(state);
    const tab = await deps.resolveTab(tabId);
    deps.assertPageTab(tab);
    const action = exactOptionalAuthorityString(params.action, 32);
    const pointerActions = new Set(["click", "double_click", "hover", "drag", "scroll"]);
    const focusActions = new Set(["press", "type_text", "fill", "check", "uncheck", "submit"]);
    if (!pointerActions.has(action) && !focusActions.has(action)) {
      throw new Error("snapshot backend action must be click, double_click, hover, drag, scroll, press, type_text, fill, check, uncheck, or submit");
    }
    const backendNodeId = exactPositiveInteger(params.backendNodeId);
    if (backendNodeId === null) throw new Error("snapshot backend action requires a valid backend node");
    const destinationBackendNodeId = action === "drag" ? exactPositiveInteger(params.destinationBackendNodeId) : null;
    if (action === "drag" && destinationBackendNodeId === null) {
      throw new Error("snapshot backend drag requires a valid destination backend node");
    }
    const scrollDeltas = action === "scroll" ? normalizeScrollDeltas(params) : null;
    const currentState = await deps.documentState({ tabId: tab.id });
    if (currentState.document_epoch !== expectedDocumentEpoch) {
      throw new Error("snapshot_backend_target_changed_before_dispatch");
    }
    const source = {
      backendNodeId, extensionFrameId: params.extensionFrameId,
      expectedFrameDocumentEpoch: params.expectedFrameDocumentEpoch,
      expectedFrameUrl: params.expectedFrameUrl,
      extensionRef: params.extensionRef,
      expectedIdentity: params.expectedIdentity,
    };
    const destination = action === "drag" ? {
      backendNodeId: destinationBackendNodeId, extensionFrameId: params.destinationExtensionFrameId,
      expectedFrameDocumentEpoch: params.destinationExpectedFrameDocumentEpoch,
      expectedFrameUrl: params.destinationExpectedFrameUrl,
      extensionRef: params.destinationExtensionRef,
      expectedIdentity: params.destinationExpectedIdentity,
    } : null;
    await verifyBackendNodeTarget(deps, tab.id, currentState, source);
    if (destination) await verifyBackendNodeTarget(deps, tab.id, currentState, destination);
    const session = globalThis.__machineBridgeDevtoolsSession;
    const input = globalThis.__machineBridgeDevtoolsInput;
    if (!session?.run || !input?.performWithSend) throw new Error("snapshot_backend_trusted_input_unavailable_before_dispatch");
    let focusApplied = false;
    let scrollApplied = false;
    try {
      const result = await session.run(tab.id, async ({ send }) => {
        deps.throwIfCancelled(state);
        const perform = (name, details) => input.performWithSend(send, name, details, async () => {
          if (destination) await verifyRecipient(deps, tab.id, send, destination, action, details.destinationPoint);
          await verifyRecipient(deps, tab.id, send, source, action, details.point);
          deps.throwIfCancelled(state);
        });
        if (action === "check" || action === "uncheck") {
          const desired = action === "check";
          const checked = await backendNodeCheckedState(send, backendNodeId);
          deps.throwIfCancelled(state);
          if (checked === desired) {
            return { point: null, coordinateSource: "cdp_ax_state_noop", noInputRequired: true };
          }
        }
        if (focusActions.has(action)) {
          await focusBackendNode(send, backendNodeId);
          focusApplied = true;
          deps.throwIfCancelled(state);
          const focusResult = await performBackendFocusAction(deps, perform, send, action, params, backendNodeId, state);
          return { point: null, coordinateSource: "cdp_dom_focus", ...focusResult };
        }
        if (action === "drag") {
          const sourceGeometry = await backendNodeViewportGeometry(send, backendNodeId);
          deps.throwIfCancelled(state);
          const destinationGeometry = await backendNodeViewportGeometry(send, destinationBackendNodeId);
          deps.throwIfCancelled(state);
          if (!sourceGeometry.insideViewport || !destinationGeometry.insideViewport) {
            throw new Error("snapshot_backend_drag_geometry_unavailable_before_dispatch");
          }
          await perform("drag", {
            point: sourceGeometry.point,
            destinationPoint: destinationGeometry.point,
          });
          return {
            point: sourceGeometry.point,
            destinationPoint: destinationGeometry.point,
            coordinateSource: "cdp_content_quad",
          };
        }
        if (action === "scroll") {
          const geometry = await backendNodeViewportGeometry(send, backendNodeId);
          deps.throwIfCancelled(state);
          if (!geometry.insideViewport) throw new Error("snapshot_backend_scroll_geometry_unavailable_before_dispatch");
          await perform("scroll", {
            point: geometry.point,
            deltaX: scrollDeltas.deltaX,
            deltaY: scrollDeltas.deltaY,
          });
          return {
            point: geometry.point,
            scrollDelta: scrollDeltas,
            coordinateSource: "cdp_content_quad",
          };
        }
        let geometry = await backendNodeViewportGeometry(send, backendNodeId);
        deps.throwIfCancelled(state);
        if (!geometry.insideViewport) {
          await scrollBackendNodeIntoView(send, backendNodeId);
          scrollApplied = true;
          deps.throwIfCancelled(state);
          geometry = await backendNodeViewportGeometry(send, backendNodeId);
          if (!geometry.insideViewport) throw new Error("snapshot_backend_geometry_unavailable_before_dispatch");
        }
        const point = geometry.point;
        deps.throwIfCancelled(state);
        await perform(action, { point });
        return { point, coordinateSource: "cdp_content_quad" };
      }, { beforeAttach: () => deps.throwIfCancelledBeforeTrustedInput(state) });
      const current = await deps.postActionTabMetadata(tab.id);
      return {
        ok: true,
        input_mode: "trusted",
        trusted_input_fallback: false,
        coordinate_source: result.coordinateSource,
        cross_frame_trusted: exactNonNegativeInteger(params.extensionFrameId) > 0,
        ...current,
        no_input_required: result.noInputRequired === true,
        ...(result.point ? { point: result.point } : {}),
        ...(result.destinationPoint ? { destination_point: result.destinationPoint } : {}),
        ...(result.scrollDelta ? { scroll_delta: {
          delta_x: result.scrollDelta.deltaX, delta_y: result.scrollDelta.deltaY,
        } } : {}),
      };
    } catch (error) {
      if (error?.machineBridgeFocusOutcomeUnknown === true
          || error?.machineBridgeScrollOutcomeUnknown === true
          || focusApplied
          || scrollApplied) {
        const detail = String(error?.message || error).replace(/\s+/g, " ").slice(0, 500);
        throw new Error(`trusted browser input may have been partially dispatched; the action outcome is unknown. Inspect the page before retrying. (${detail})`);
      }
      if (error?.machineBridgeTrustedInput === true) {
        if (error.safeToFallback === true) throw new Error("snapshot_backend_trusted_input_unavailable_before_dispatch");
        const detail = String(error?.message || error).replace(/\s+/g, " ").slice(0, 500);
        throw new Error(`trusted browser input may have been partially dispatched; the action outcome is unknown. Inspect the page before retrying. (${detail})`);
      }
      throw error;
    }
  }

  async function verifyRecipient(deps, tabId, send, target, action, point) {
    const frame = exactNonNegativeInteger(target.extensionFrameId);
    const changed = () => new Error("snapshot_backend_target_changed_before_dispatch");
    if (frame === null || !target.extensionRef || !target.expectedIdentity || !target.expectedFrameDocumentEpoch) throw changed();
    try {
      const [execution] = await deps.executePageAutomation({ tabId, frameIds: [frame] }, "inputTarget", {
        ref: target.extensionRef, expectedIdentity: target.expectedIdentity,
        epoch: target.expectedFrameDocumentEpoch, url: target.expectedFrameUrl, action,
        point: frame === 0 ? point : null,
      });
      if (execution?.result !== true) throw changed();
      // Child-frame coordinates are not top-frame coordinates. In particular
      // an overlay in the parent document is invisible to a child hit test.
      if (frame !== 0 && point) {
        const hit = await send("DOM.getNodeForLocation", { x: Math.floor(point.x), y: Math.floor(point.y) });
        if (hit?.backendNodeId !== target.backendNodeId) throw changed();
      }
    } catch { throw changed(); }
  }

  async function verifyBackendNodeTarget(deps, tabId, currentState, target) {
    if (target.expectedFrameDocumentEpoch) {
      const extensionFrameId = exactNonNegativeInteger(target.extensionFrameId);
      let frameState = null;
      if (extensionFrameId === 0) {
        frameState = { epoch: currentState.document_epoch, url: currentState.document_url };
      } else if (Number.isInteger(extensionFrameId) && extensionFrameId > 0) {
        try {
          const [execution] = await deps.executePageAutomation({ tabId, frameIds: [extensionFrameId] }, "documentState", {});
          frameState = execution?.result || null;
        } catch { /* Missing frame state fails closed below as a stale snapshot target. */ }
      }
      if (!frameState
          || exactOptionalAuthorityString(frameState.epoch, 9000) !== exactOptionalAuthorityString(target.expectedFrameDocumentEpoch, 9000)
          || (target.expectedFrameUrl && exactOptionalAuthorityString(frameState.url, 8192) !== exactOptionalAuthorityString(target.expectedFrameUrl, 8192))) {
        throw new Error("snapshot_backend_target_changed_before_dispatch");
      }
    }
    if (target.extensionRef && target.expectedIdentity) {
      const extensionFrameId = exactNonNegativeInteger(target.extensionFrameId);
      let identityMatched = false;
      if (Number.isInteger(extensionFrameId) && extensionFrameId >= 0) {
        try {
          const [execution] = await deps.executePageAutomation({ tabId, frameIds: [extensionFrameId] }, "refIdentity", {
            ref: target.extensionRef,
            expectedIdentity: target.expectedIdentity,
          });
          identityMatched = execution?.result?.attached === true && execution?.result?.matched === true;
        } catch { /* Failed identity read leaves identityMatched=false and fails closed below. */ }
      }
      if (!identityMatched) throw new Error("snapshot_backend_target_changed_before_dispatch");
    }
  }

  async function scrollBackendNodeIntoView(send, backendNodeId) {
    try { await send("DOM.scrollIntoViewIfNeeded", { backendNodeId }); } catch (error) {
      if (backendTargetChanged(error)) throw new Error("snapshot_backend_target_changed_before_dispatch");
      const failure = new Error("snapshot_backend_scroll_outcome_unknown");
      Object.defineProperty(failure, "machineBridgeScrollOutcomeUnknown", { value: true });
      throw failure;
    }
  }

  async function focusBackendNode(send, backendNodeId) {
    try { await send("DOM.focus", { backendNodeId }); } catch (error) {
      if (backendTargetChanged(error)) throw new Error("snapshot_backend_target_changed_before_dispatch");
      const failure = new Error("snapshot_backend_focus_outcome_unknown");
      Object.defineProperty(failure, "machineBridgeFocusOutcomeUnknown", { value: true });
      throw failure;
    }
  }

  async function backendNodeViewportGeometry(send, backendNodeId) {
    let quads;
    try {
      quads = (await send("DOM.getContentQuads", { backendNodeId }))?.quads;
    } catch (error) {
      if (backendTargetChanged(error)) throw new Error("snapshot_backend_target_changed_before_dispatch");
      throw new Error("snapshot_backend_geometry_unavailable_before_dispatch");
    }
    const point = pointFromContentQuads(quads);
    if (!point) throw new Error("snapshot_backend_geometry_unavailable_before_dispatch");
    let metrics;
    try { metrics = await send("Page.getLayoutMetrics"); }
    catch { throw new Error("snapshot_backend_geometry_unavailable_before_dispatch"); }
    const insideViewport = pointInsideViewport(point, metrics);
    if (insideViewport === null) throw new Error("snapshot_backend_geometry_unavailable_before_dispatch");
    return { point, insideViewport };
  }

  async function performBackendFocusAction(deps, perform, send, action, params, backendNodeId, state) {
    if (action === "press") {
      await perform("press", { key: boundedBackendKey(params.key) || "Enter" });
      return {};
    }
    if (action === "check" || action === "uncheck") {
      const desired = action === "check";
      const checked = await backendNodeCheckedState(send, backendNodeId);
      deps.throwIfCancelled(state);
      if (checked === desired) return { noInputRequired: true };
      await perform("press", { key: "Space" });
      return { noInputRequired: false };
    }
    if (action === "submit") {
      await perform("press", { key: "Enter" });
      return {};
    }
    const text = boundedBackendText(params.value);
    if (action === "type_text") {
      await perform("type_text", { text });
      return {};
    }
    if (action === "fill") {
      await perform("fill_text", { text, selectAllKey: selectAllShortcut() });
      return {};
    }
    throw new Error("unsupported snapshot backend focus action");
  }

  async function backendNodeCheckedState(send, backendNodeId) {
    let nodes;
    try {
      nodes = (await send("Accessibility.getPartialAXTree", {
        backendNodeId,
        fetchRelatives: false,
      }))?.nodes;
    } catch (error) {
      if (backendTargetChanged(error)) throw new Error("snapshot_backend_target_changed_before_dispatch");
      throw new Error("snapshot_backend_checked_state_unavailable_before_dispatch");
    }
    const candidates = Array.isArray(nodes) ? nodes : [];
    const node = candidates.find((item) => Number.isSafeInteger(item?.backendDOMNodeId) && item.backendDOMNodeId === backendNodeId) || null;
    const property = Array.isArray(node?.properties)
      ? node.properties.find((item) => item?.name === "checked")
      : null;
    const value = property?.value?.value;
    if (value === true || value === 1 || value === "true") return true;
    if (value === false || value === 0 || value === "false") return false;
    throw new Error("snapshot_backend_checked_state_unavailable_before_dispatch");
  }

  function boundedBackendText(value) {
    if (typeof value !== "string") throw new Error("snapshot backend text action requires value");
    if (value.includes("\0") || value.length > 128 * 1024) throw new Error("snapshot backend text value exceeds the maximum length or contains a NUL byte");
    return value;
  }

  function boundedBackendKey(value) {
    if (value === undefined || value === "") return "";
    if (typeof value !== "string" || value.includes("\0") || value.length > 100) throw new Error("snapshot backend key is invalid");
    return value;
  }

  function selectAllShortcut() {
    const platform = String(globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || "").toLowerCase();
    return platform.includes("mac") ? "Meta+A" : "Control+A";
  }

  function pointFromContentQuads(quads) {
    let best = null;
    let bestArea = 0;
    for (const quad of Array.isArray(quads) ? quads : []) {
      if (!Array.isArray(quad) || quad.length !== 8 || !quad.every((value) => typeof value === "number" && Number.isFinite(value))) continue;
      const points = [];
      for (let index = 0; index < 8; index += 2) points.push({ x: quad[index], y: quad[index + 1] });
      let twiceArea = 0;
      for (let index = 0; index < points.length; index += 1) {
        const next = points[(index + 1) % points.length];
        twiceArea += points[index].x * next.y - next.x * points[index].y;
      }
      const area = Math.abs(twiceArea) / 2;
      if (area <= bestArea) continue;
      bestArea = area;
      best = {
        x: points.reduce((sum, point) => sum + point.x, 0) / points.length,
        y: points.reduce((sum, point) => sum + point.y, 0) / points.length,
      };
    }
    return bestArea > 0 ? best : null;
  }

  function pointInsideViewport(point, metrics) {
    const viewport = metrics?.cssVisualViewport || metrics?.visualViewport || {};
    const width = exactPositiveFiniteNumber(viewport.clientWidth ?? viewport.width);
    const height = exactPositiveFiniteNumber(viewport.clientHeight ?? viewport.height);
    if (width === null || height === null) return null;
    for (const [field, expected, tolerance] of [["scale", 1, 0.001], ["offsetX", 0, 0.5], ["offsetY", 0, 0.5]]) {
      if (viewport[field] !== undefined && (!Number.isFinite(viewport[field]) || Math.abs(viewport[field] - expected) > tolerance)) {
        throw new Error("snapshot_backend_target_changed_before_dispatch");
      }
    }
    return point.x >= 0 && point.y >= 0 && point.x < width && point.y < height;
  }

  function backendTargetChanged(error) {
    const message = String(error?.message || error || "").toLowerCase();
    return /(?:node|backend).*(?:not found|does not exist|detached)/.test(message)
      || /(?:not found|does not exist|detached|could not find|no such|no)\s+.*(?:node|backend)/.test(message)
      || /could not find.*(?:node|backend)/.test(message);
  }

  function normalizeScrollDeltas(params) {
    const deltaX = normalizeScrollDelta(params.deltaX, "deltaX");
    const deltaY = normalizeScrollDelta(params.deltaY, "deltaY");
    if (deltaX === 0 && deltaY === 0) throw new Error("scroll requires a non-zero delta");
    return { deltaX, deltaY };
  }

  function normalizeScrollDelta(value, label) {
    if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 10_000) {
      throw new Error(`${label} must be a finite number from -10000 to 10000`);
    }
    return Object.is(value, -0) ? 0 : value;
  }

  function sameViewport(expected, current) {
    for (const key of ["width", "height", "scale"]) {
      const left = expected?.[key];
      const right = current?.[key];
      if (typeof left !== "number" || typeof right !== "number"
          || !Number.isFinite(left) || !Number.isFinite(right) || Math.abs(left - right) > (key === "scale" ? 0.001 : 0.5)) return false;
    }
    return true;
  }

  function trustedUnavailableError() {
    const error = new Error("trusted input module is unavailable");
    Object.defineProperty(error, "safeToFallback", { value: true });
    return error;
  }



  Object.defineProperty(globalThis, "__machineBridgeBrowserComputerActions", {
    value: Object.freeze({ create }),
    configurable: false,
  });
})();
