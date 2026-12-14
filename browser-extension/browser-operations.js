(() => {
  if (globalThis.__machineBridgeBrowserOperations) return;

  const MAX_ACCESSIBLE_FRAMES = 64;
  const PAGE_AUTOMATION_VERSION = 7;
  const rendererRequests = new Map();
  const MAX_RENDERER_REQUESTS = 64;
  const {
    exactNonNegativeInteger, exactBoolean, exactBoundedInteger, exactImageFormat,
    exactOptionalText, exactOptionalAuthorityString, methodMayMutate, responsePayload,
  } = globalThis.__machineBridgeBrowserOperationContract || {};
  if (typeof responsePayload !== "function") throw new Error("browser operation contract is unavailable");

  async function dispatch(method, params, state) {
    if (method === "list_tabs") return listTabs(params);
    if (method === "manage_tabs") return manageTabs(params, state);
    if (method === "wait") return browserWait(params, state);
    if (method === "get_source") return getSource(params, state);
    if (method === "inspect_page") return inspectPage(params, state);
    if (method === "observe_computer") return observeComputer(params, state);
    if (method === "observe_computer_row") return observeComputerRow(params, state);
    if (method === "computer_row_click") return clickComputerRow(params, state);
    if (method === "document_state") return documentState(params);
    if (method === "point_action") return pointAction(params, state);
    if (method === "backend_node_action") return backendNodeAction(params, state);
    if (method === "computer_form_field") return computerFormField(params, state);
    if (method === "verify_computer_form_field") return computerFormField(params, state, true);
    if (method === "action") return browserAction(params, state);
    if (method === "fill_form") return fillForm(params, state);
    if (method === "upload_files") return uploadFiles(params, state);
    if (method === "screenshot") return screenshot(params, state);
    if (method === "network_log") return globalThis.__machineBridgeDevtoolsObservation.networkLog(params, state);
    throw new Error(`unknown browser method: ${method}`);
  }
  
  async function listTabs(params) {
    const query = params.currentWindow ? { currentWindow: true } : {};
    const tabs = await chrome.tabs.query(query);
    return {
      tabs: tabs
        .filter((tab) => params.includePinned !== false || !tab.pinned)
        .map((tab) => ({
          id: tab.id,
          window_id: tab.windowId,
          active: tab.active,
          pinned: tab.pinned,
          audible: tab.audible,
          discarded: tab.discarded,
          status: tab.status,
          title: tab.title || "",
          url: tab.url || "",
        })),
    };
  }
  
  
  async function manageTabs(params, state) {
    const action = exactOptionalText(params?.action, "browser tab action", 32);
    if (!["new", "activate", "close"].includes(action)) throw new Error("unsupported browser tab action");
    let newTabUrl = "";
    let newTabActive = true;
    if (action === "new") {
      newTabUrl = exactOptionalText(params.url, "browser tab url", 32768);
      if (newTabUrl && !/^(https?|file):/i.test(newTabUrl)) throw new Error("browser tab url is invalid before dispatch");
      newTabActive = exactBoolean(params.active, "browser tab active", true);
    } else if (!Number.isSafeInteger(params.tabId) || params.tabId < 1) {
      throw new Error("browser tab id is invalid");
    }
    throwIfCancelled(state);
    if (action === "new") {
      const tab = await invokeBrowserMutation(
        () => chrome.tabs.create({ url: newTabUrl || "about:blank", active: newTabActive }),
        "during create", "browser tab mutation",
      );
      return { action: "new", ...publicTab(tab) };
    }
    if (action === "activate") state.activationPhase = "before_activation";
    const tab = await chrome.tabs.get(params.tabId);
    throwIfCancelled(state);
    if (action === "activate") {
      state.activationPhase = "activation_attempted";
      const activated = await invokeBrowserMutation(() => chrome.tabs.update(tab.id, { active: true }), "during activate_tab", "browser tab mutation");
      state.activationPhase = "activated";
      throwIfCancelled(state);
      if (!Number.isInteger(activated?.windowId) || activated.windowId < 1) {
        throw new Error("browser tab activation completed but its current window is unavailable before focus; inspect tabs before retrying");
      }
      let focusTarget;
      try { focusTarget = await chrome.tabs.get(tab.id); }
      catch { throw new Error("browser tab activation completed but the target tab could not be verified before focus; inspect tabs before retrying"); }
      throwIfCancelled(state);
      if (!Number.isInteger(focusTarget?.windowId) || focusTarget.windowId < 1) {
        throw new Error("browser tab activation completed but its current window is unavailable before focus; inspect tabs before retrying");
      }
      if (focusTarget.active !== true) {
        throw new Error("browser tab activation completed but the target tab was no longer active before focus; inspect tabs before retrying");
      }
      const focusWindowId = focusTarget.windowId;
      state.activationPhase = "focus_attempted";
      await invokeBrowserMutation(() => chrome.windows.update(focusWindowId, { focused: true }), "during focus_window", "browser tab mutation");
      state.activationPhase = "focused";
      let settled;
      try { settled = await chrome.tabs.get(tab.id); }
      catch { throw new Error("browser tab activation and window focus completed but the target tab could not be verified; inspect tabs before retrying"); }
      if (settled?.windowId !== focusWindowId) {
        throw new Error("browser tab activation and window focus completed but the target tab moved windows; inspect tabs before retrying");
      }
      if (settled.active !== true) {
        throw new Error("browser tab activation and window focus completed but the target tab was no longer active; inspect tabs before retrying");
      }
      return { action: "activate", ...publicTab(settled) };
    }
    const result = { action: "close", closed: true, ...publicTab(tab) };
    await invokeBrowserMutation(() => chrome.tabs.remove(tab.id), "during close", "browser tab mutation");
    return result;
  }

  function normalizeBrowserWaitParams(params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("browser wait parameters are invalid");
    const timeoutMs = exactBoundedInteger(params.timeoutMs, "browser wait timeoutMs", 30000, 1, 120000);
    let frameId = params.frameId;
    if (frameId === undefined || frameId === null) frameId = null;
    else if (!Number.isSafeInteger(frameId) || frameId < 0) throw new Error("browser wait frame id is invalid");
    const selector = params.selector === undefined || params.selector === null ? null : params.selector;
    const waitState = exactOptionalText(params.state, "browser wait state", 32);
    if (waitState && !["attached", "detached", "visible", "hidden", "enabled", "editable", "checked", "unchecked"].includes(waitState)) {
      throw new Error("browser wait state is invalid");
    }
    if (waitState && !selector) throw new Error("browser wait state requires selector");
    const text = exactOptionalText(params.text, "browser wait text", 4000);
    const urlContains = exactOptionalText(params.urlContains, "browser wait urlContains", 32768);
    const loadState = exactOptionalText(params.loadState, "browser wait loadState", 32);
    if (loadState && !["domcontentloaded", "complete"].includes(loadState)) throw new Error("browser wait loadState is invalid");
    if (!selector && !text && !urlContains && !loadState) throw new Error("browser wait requires a condition");
    return { tabId: params.tabId, frameId, selector, state: waitState, text, urlContains, loadState, timeoutMs };
  }

  function pageWaitPayload(params) {
    return { selector: params.selector, state: params.state, text: params.text, loadState: params.loadState };
  }

  async function browserWait(params, state) {
    params = normalizeBrowserWaitParams(params);
    const tab = await resolveTab(params.tabId);
    const timeoutMs = params.timeoutMs;
    const startedAt = performance.now();
    let last = null;
    while (performance.now() - startedAt <= timeoutMs) {
      throwIfCancelled(state);
      const current = await chrome.tabs.get(tab.id);
      const currentUrl = exactOptionalAuthorityString(current?.url, 32768);
      const urlMatched = !params.urlContains || currentUrl.includes(params.urlContains);
      const needsPage = Boolean(params.selector || params.text || params.loadState);
      let page = { matched: true, ready_state: current.status || "" };
      if (needsPage) {
        try {
          assertPageTab(current);
          const [execution] = await executePageAutomation(scriptTarget(current.id, params.frameId, false), "checkWait", pageWaitPayload(params));
          page = execution?.result || { matched: false };
        } catch (error) {
          const message = String(error?.message || error).replace(/\s+/g, " ").slice(0, 500);
          if (message.includes("invalid CSS selector") || message.includes("selector matched")) throw new Error(message);
          page = { matched: false, error: message };
        }
      }
      last = { url_matched: urlMatched, ...page };
      if (urlMatched && page.matched === true) {
        return { ok: true, tab_id: current.id, title: current.title || "", url: current.url || "", condition: last };
      }
      await new Promise((resolve) => { setTimeout(resolve, 200); });
    }
    throw new Error(`browser wait timed out; last condition: ${JSON.stringify(last || {})}`);
  }
  function scriptTarget(tabId, frameId, allFrames) {
    if (!Number.isSafeInteger(tabId) || tabId < 1) throw new Error("browser script target tab is invalid");
    if (frameId !== undefined && frameId !== null) {
      if (!Number.isSafeInteger(frameId) || frameId < 0) throw new Error("browser script target frame is invalid");
      return { tabId, frameIds: [frameId] };
    }
    if (allFrames === true) return { tabId, allFrames: true };
    if (allFrames !== undefined && allFrames !== false) throw new Error("browser script allFrames flag is invalid");
    return { tabId };
  }
  
  async function resolveTab(tabId) {
    if (tabId !== undefined && tabId !== null) {
      if (!Number.isSafeInteger(tabId) || tabId < 1) throw new Error("browser tab id is invalid");
      return chrome.tabs.get(tabId);
    }
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error("no active browser tab");
    return tab;
  }
  
  async function getSource(params, state) {
    const maxBytes = exactBoundedInteger(params.maxBytes, "browser source maxBytes", 1024 * 1024, 1, 4 * 1024 * 1024);
    const allFrames = exactBoolean(params.allFrames, "browser source allFrames", false);
    const tab = await resolveTab(params.tabId);
    assertPageTab(tab);
    const selection = await discoverPageFrames(tab.id, params.frameId, allFrames);
    let remainingBytes = maxBytes;
    const frames = [];
    for (let index = 0; index < selection.frames.length && remainingBytes > 0; index += 1) {
      throwIfCancelled(state);
      const remainingFrames = selection.frames.length - index;
      const frameBudget = Math.max(1, Math.floor(remainingBytes / remainingFrames));
      const [execution] = await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [selection.frames[index].frameId] },
        func: boundedDocumentSource,
        args: [frameBudget],
      });
      const result = execution?.result || { source: "", bytes: 0, returned_bytes: 0, truncated: true, url: selection.frames[index].url };
      const rawReturnedBytes = result.returned_bytes ?? result.bytes;
      const returnedBytes = Number.isSafeInteger(rawReturnedBytes) && rawReturnedBytes >= 0
        ? Math.min(frameBudget, rawReturnedBytes)
        : frameBudget;
      remainingBytes -= returnedBytes;
      frames.push({ frame_id: execution?.frameId ?? selection.frames[index].frameId, ...result, returned_bytes: returnedBytes, bytes: returnedBytes });
    }
    return {
      tab_id: tab.id,
      title: tab.title || "",
      url: tab.url || "",
      frames,
      returned_bytes: maxBytes - remainingBytes,
      max_bytes: maxBytes,
      frames_truncated: selection.truncated || frames.length < selection.frames.length,
    };
  }
  
  async function inspectPage(params, state) {
    const maxElements = exactBoundedInteger(params.maxElements, "browser inspection maxElements", 300, 1, 1000);
    const allFrames = exactBoolean(params.allFrames, "browser inspection allFrames", true);
    const includeValues = exactBoolean(params.includeValues, "browser inspection includeValues", false);
    const includePrivateHistory = exactBoolean(params.includePrivateHistory, "browser inspection includePrivateHistory", false);
    const focusQueryInput = exactOptionalText(params.focusQuery, "browser inspection focusQuery", 1000);
    const tab = await resolveTab(params.tabId);
    assertPageTab(tab);
    const selection = await discoverPageFrames(tab.id, params.frameId, allFrames, MAX_ACCESSIBLE_FRAMES);
    const frameCount = Math.max(1, selection.frames.length);
    const probeBudget = Math.max(1, Math.min(maxElements, Math.ceil((maxElements * 2) / frameCount)));
    const probedFrames = [];
    const candidates = [];
    for (let frameIndex = 0; frameIndex < selection.frames.length; frameIndex += 1) {
      throwIfCancelled(state);
      const frame = selection.frames[frameIndex];
      const [execution] = await executePageAutomation(
        { tabId: tab.id, frameIds: [frame.frameId] },
        "inspect",
        {
          maxElements: probeBudget,
          includeValues,
          focusQuery: focusQueryInput,
          includePrivateHistory,
        },
      );
      const result = execution?.result || { elements: [], truncated: true };
      const actualFrameId = execution?.frameId ?? frame.frameId;
      const elements = Array.isArray(result.elements) ? result.elements : [];
      probedFrames.push({ frame_id: actualFrameId, ...result, elements: [] });
      for (let elementIndex = 0; elementIndex < elements.length; elementIndex += 1) {
        const element = elements[elementIndex];
        candidates.push({
          frameIndex,
          frameId: actualFrameId,
          element,
          elementIndex,
          score: typeof element?.salience_score === "number" && Number.isFinite(element.salience_score) ? element.salience_score : 0,
          topFrame: actualFrameId === 0,
        });
      }
    }
    candidates.sort((left, right) =>
      right.score - left.score
      || (right.topFrame ? 1 : 0) - (left.topFrame ? 1 : 0)
      || left.frameId - right.frameId
      || left.elementIndex - right.elementIndex);
    const selected = candidates.slice(0, maxElements);
    for (const candidate of selected) probedFrames[candidate.frameIndex].elements.push(candidate.element);
    const probeTruncated = probedFrames.some((frame) => frame.truncated === true);
    const focusQuery = focusQueryInput.trim().replace(/\s+/g, " ").toLowerCase();
    const queryMatchCount = focusQuery
      ? probedFrames.reduce((sum, frame) => {
          const count = exactNonNegativeInteger(frame.document?.focus_query_match_count);
          return sum + (count ?? 0);
        }, 0)
      : null;
    const querySearchExhaustive = focusQuery
      ? selection.truncated !== true && probedFrames.every((frame) => frame.document?.focus_query_search_exhaustive === true)
      : null;
    return {
      tab_id: tab.id,
      title: tab.title || "",
      url: tab.url || "",
      frames: probedFrames,
      total_elements: selected.length,
      max_elements: maxElements,
      frames_truncated: selection.truncated,
      selection: {
        strategy: "global_salience",
        frames_scanned: probedFrames.length,
        probed_elements: candidates.length,
        per_frame_probe_budget: probeBudget,
        candidate_truncated: probeTruncated || candidates.length > selected.length,
        focus_query: focusQuery,
        query_matched: focusQuery ? queryMatchCount > 0 : null,
        query_match_count: queryMatchCount,
        query_search_exhaustive: querySearchExhaustive,
      },
    };
  }

  async function documentState(params) {
    const tab = await resolveTab(params.tabId);
    assertPageTab(tab);
    const [execution] = await executePageAutomation({ tabId: tab.id, frameIds: [0] }, "documentState", {});
    const state = execution?.result || {};
    return {
      tab_id: tab.id,
      title: tab.title || "",
      url: tab.url || "",
      document_epoch: exactOptionalAuthorityString(state.epoch, 9000),
      document_url: exactOptionalAuthorityString(state.url, 8192),
      _machine_history_entry_key: exactOptionalAuthorityString(state._machine_history_entry_key, 512),
      ready_state: String(state.ready_state || ""),
      viewport: state.viewport && typeof state.viewport === "object" ? state.viewport : null,
    };
  }

  const { pointAction, backendNodeAction } = (() => {
    const mod = globalThis.__machineBridgeBrowserComputerActions;
    if (!mod || typeof mod.create !== "function") throw new Error("browser computer actions module is unavailable");
    return mod.create({
      resolveTab, assertPageTab, documentState, executePageAutomation,
      postActionTabMetadata, throwIfCancelled, throwIfCancelledBeforeTrustedInput,
    });
  })();

  const { observeComputer, boundedDocumentSource } = (() => {
    const mod = globalThis.__machineBridgeBrowserComputerObservation;
    if (!mod || typeof mod.create !== "function") throw new Error("browser computer observation module is unavailable");
    return mod.create({
      MAX_ACCESSIBLE_FRAMES, resolveTab, assertPageTab, inspectPage,
      screenshot, executePageAutomation, requestCancelled, throwIfCancelled,
    });
  })();

  async function discoverPageFrames(tabId, frameId, allFrames, resultBudget = MAX_ACCESSIBLE_FRAMES) {
    if (Number.isInteger(frameId)) return { frames: [{ frameId, url: "" }], truncated: false };
    if (!allFrames) return { frames: [{ frameId: 0, url: "" }], truncated: false };
    const executions = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => ({ url: String(location.href || "").slice(0, 8192) }),
    });
    const ordered = executions
      .filter((item) => Number.isInteger(item.frameId))
      .map((item) => ({ frameId: item.frameId, url: item.result?.url || "" }))
      .sort((left, right) => (left.frameId === 0 ? -1 : right.frameId === 0 ? 1 : left.frameId - right.frameId));
    const limit = Number.isSafeInteger(resultBudget) && resultBudget > 0
      ? Math.min(MAX_ACCESSIBLE_FRAMES, resultBudget)
      : 1;
    return { frames: ordered.slice(0, limit), truncated: ordered.length > limit };
  }
  
  async function assertExpectedNavigationTab(tabId, expectedTabUrl) {
    const expected = exactOptionalAuthorityString(expectedTabUrl, 32768);
    if (!expected) return;
    let current;
    try { current = await chrome.tabs.get(tabId); }
    catch { throw new Error("snapshot browser tab could not be verified before navigation dispatch; observe again"); }
    if (exactOptionalAuthorityString(current?.url, 32768) !== expected) {
      throw new Error("snapshot browser tab changed before navigation dispatch; observe again");
    }
  }

  async function assertExpectedHistoryDocument(tabId, expectedTabUrl, expectedDocumentEpoch, expectedHistoryEntryKey) {
    const expectedDocument = exactOptionalAuthorityString(expectedDocumentEpoch, 9000);
    const expectedHistoryEntry = exactOptionalAuthorityString(expectedHistoryEntryKey, 512);
    if (!expectedDocument && !expectedHistoryEntry) {
      await assertExpectedNavigationTab(tabId, expectedTabUrl);
      return;
    }
    let current;
    try { current = await documentState({ tabId }); }
    catch { throw new Error("snapshot history document could not be verified before dispatch; observe again"); }
    const expectedUrl = exactOptionalAuthorityString(expectedTabUrl, 32768);
    if (expectedUrl && (exactOptionalAuthorityString(current?.url, 32768) !== expectedUrl
        || exactOptionalAuthorityString(current?.document_url, 8192) !== expectedUrl)) {
      throw new Error("snapshot browser tab changed before navigation dispatch; observe again");
    }
    if (expectedDocument && exactOptionalAuthorityString(current?.document_epoch, 9000) !== expectedDocument) {
      throw new Error("snapshot history document changed before dispatch; observe again");
    }
    if (expectedHistoryEntry) {
      const currentHistoryEntry = exactOptionalAuthorityString(current?._machine_history_entry_key, 512);
      if (!currentHistoryEntry) throw new Error("snapshot history entry could not be verified before dispatch; observe again");
      if (currentHistoryEntry !== expectedHistoryEntry) throw new Error("snapshot history entry changed before dispatch; observe again");
    }
  }

  function snapshotBoundHistoryAction(params) {
    return Boolean(exactOptionalAuthorityString(params?.expectedDocumentEpoch, 9000)
      || exactOptionalAuthorityString(params?.expectedHistoryEntryKey, 512));
  }

  async function invokeSnapshotHistoryMutation(tab, params, state) {
    assertPageTab(tab);
    await executePageMutation({ tabId: tab.id, frameIds: [0] }, "historyAction", {
      action: params.action,
      expectedTabUrl: params.expectedTabUrl,
      expectedDocumentEpoch: params.expectedDocumentEpoch,
      expectedHistoryEntryKey: params.expectedHistoryEntryKey,
    }, state);
  }

  function normalizeBrowserActionParams(params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("browser action parameters are invalid before dispatch");
    const action = exactOptionalText(params.action, "browser action", 32);
    const allowed = new Set([
      "navigate", "reload", "back", "forward", "click", "double_click", "hover", "fill", "type_text", "select",
      "check", "uncheck", "focus", "press", "submit", "scroll_into_view",
    ]);
    if (!allowed.has(action)) throw new Error("unsupported browser action");
    let frameId = params.frameId;
    if (frameId === undefined || frameId === null) frameId = null;
    else if (!Number.isSafeInteger(frameId) || frameId < 0) throw new Error("browser action frame id is invalid before dispatch");
    const waitFor = params.waitFor === undefined ? "none" : exactOptionalText(params.waitFor, "browser action waitFor", 32);
    if (!["none", "domcontentloaded", "complete"].includes(waitFor)) throw new Error("browser action waitFor is invalid before dispatch");
    const inputMode = params.inputMode === undefined ? "auto" : exactOptionalText(params.inputMode, "browser action inputMode", 16);
    if (!["auto", "trusted", "dom"].includes(inputMode)) throw new Error("browser action inputMode is invalid before dispatch");
    const elementTimeoutMs = exactBoundedInteger(params.elementTimeoutMs, "browser action elementTimeoutMs", 10000, 1, 60000);
    const expectedTabUrl = exactOptionalAuthorityString(params.expectedTabUrl, 32768);
    const expectedDocumentEpoch = exactOptionalAuthorityString(params.expectedDocumentEpoch, 9000);
    const expectedHistoryEntryKey = exactOptionalAuthorityString(params.expectedHistoryEntryKey, 512);
    let value = params.value;
    if (value === undefined || value === null) value = null;
    else value = exactOptionalText(value, "browser action value", 131072);
    let key = params.key;
    if (key === undefined) key = "";
    else key = exactOptionalText(key, "browser action key", 100);
    let url = params.url;
    if (action === "navigate") {
      if (url === undefined || url === null || url === "") throw new Error("navigate requires url");
      if (typeof url !== "string" || !/^(https?|file):/i.test(url) || url.includes("\0") || url.length > 32768) {
        throw new Error("navigate requires a valid absolute url before dispatch");
      }
    } else if (url !== undefined && url !== null && url !== "") throw new Error("url is only valid for navigate before dispatch");
    else url = "";
    return {
      ...params, action, frameId, waitFor, inputMode, elementTimeoutMs, expectedTabUrl, expectedDocumentEpoch, expectedHistoryEntryKey, value, key, url,
    };
  }

  // Row-scoped methods are never translated into a generic inspect or action.
  // An older extension must fail rather than dropping the parent constraint.
  async function observeComputerRow(params, state) {
    const tab = await resolveTab(params.tabId);
    assertPageTab(tab);
    throwIfCancelled(state);
    const [execution] = await executePageAutomation({ tabId: tab.id, frameIds: [0] }, "inspectRow", { rowLocator: params.rowLocator });
    throwIfCancelled(state);
    const current = await documentState({ tabId: tab.id });
    const row = execution?.result;
    if (execution?.frameId !== 0 || !row?.document?.epoch || !row.document.url
        || current.tab_id !== tab.id || row.document.url !== tab.url || current.url !== tab.url
        || current.document_url !== tab.url || current.document_epoch !== row.document.epoch
        || !/^https?:\/\//iu.test(tab.url)) throw new Error("snapshot_ref_identity_changed_before_dispatch");
    const { epoch, url } = row.document;
    return {
      tab_id: tab.id, url, title: "", document_epoch: epoch, _machine_row: row._machine_row,
      capture: { navigation_coherent: true, frame_epochs_coherent: true, semantic_epoch: epoch, screenshot_source: "none" },
      semantic: {
        tab_id: tab.id, url, frames_truncated: false, total_elements: row.elements.length, max_elements: 1,
        selection: { row_scoped: true },
        frames: [{ frame_id: 0, document: { epoch, url }, truncated: row.truncated, elements: row.elements }],
      },
    };
  }

  async function clickComputerRow(raw, state) {
    const deadline = performance.now() + boundedRequestTimeout(state?.timeoutMs);
    const params = normalizeBrowserActionParams(raw);
    const { tabId, frameId, expectedTabUrl, expectedDocumentEpoch } = params;
    const declined = { ok: false, tab_id: tabId, row_verified: false };
    if (!Number.isSafeInteger(tabId) || tabId < 1 || frameId !== 0 || params.action !== "click"
        || params.inputMode !== "dom" || !params.selector?.ref || !params.expectedRow
        || params.expectedFrameEpoch !== expectedDocumentEpoch || params.expectedFrameUrl !== expectedTabUrl
        || params.waitFor !== "none" || params.value !== null || params.key || params.url) return declined;
    throwIfCancelled(state);
    const before = await documentState({ tabId });
    if (before.tab_id !== tabId || before.url !== expectedTabUrl || before.document_url !== expectedTabUrl
        || before.document_epoch !== expectedDocumentEpoch || performance.now() + 250 >= deadline) return declined;
    throwIfCancelled(state);
    const [execution] = await executePageMutation({ tabId, frameIds: [0] }, "clickRow", params, state, deadline);
    if (execution?.frameId !== 0 || typeof execution.result?.row_verified !== "boolean") throw pageMutationSettlementUnknown();
    return execution.result.row_verified ? { ok: true, tab_id: tabId, row_verified: true } : declined;
  }

  // A separate RPC prevents an older peer from treating a verified field as a
  // best-effort action. Spend one lease on both identity checks and readback.
  async function computerFormField(raw, state, verifyOnly = false) {
    const deadline = performance.now() + boundedRequestTimeout(state?.timeoutMs);
    let dispatched = false;
    try {
      const params = normalizeBrowserActionParams(raw);
      const { tabId, frameId, expectedDocumentEpoch } = params;
      const expectedFrameEpoch = exactOptionalAuthorityString(params.expectedFrameEpoch, 9000);
      const expectedFrameUrl = exactOptionalAuthorityString(params.expectedFrameUrl, 8192);
      if (!Number.isSafeInteger(tabId) || tabId < 1 || frameId === null
          || !expectedDocumentEpoch || !expectedFrameEpoch || !expectedFrameUrl
          || !["fill", "check", "uncheck"].includes(params.action) || params.inputMode !== "dom"
          || !params.selector?.ref || params.expectedIdentity?.sensitive !== false) {
        throw new Error("invalid form binding");
      }
      throwIfCancelled(state);
      const before = await documentState({ tabId });
      const topUrl = before.document_url;
      const top = new URL(topUrl);
      if (before.tab_id !== tabId || before.document_epoch !== expectedDocumentEpoch || before.url !== topUrl
          || (params.expectedTabUrl && params.expectedTabUrl !== topUrl)
          || !["https:", "http:"].includes(top.protocol) || new URL(expectedFrameUrl).origin !== top.origin
          || (frameId === 0 && (expectedFrameEpoch !== expectedDocumentEpoch || expectedFrameUrl !== topUrl))
          || performance.now() + 250 >= deadline) throw new Error("invalid form document");
      throwIfCancelled(state);
      dispatched = !verifyOnly;
      const operation = verifyOnly ? "verifyComputerFormField" : "computerFormField";
      const [execution] = await executePageMutation({ tabId, frameIds: [frameId] }, operation, {
        ...pageActionPayload(params), expectedFrameEpoch, expectedFrameUrl, topUrl,
      }, state, deadline);
      const after = await documentState({ tabId });
      throwIfCancelled(state);
      const proof = execution?.result;
      if (performance.now() >= deadline || execution?.frameId !== frameId || after.tab_id !== tabId
          || after.document_epoch !== expectedDocumentEpoch || after.document_url !== topUrl || after.url !== topUrl
          || proof?.supported !== true || typeof proof.matched !== "boolean" || typeof proof.stable !== "boolean") {
        throw new Error("invalid form evidence");
      }
      const matched = proof.matched && proof.stable;
      return { ok: true, tab_id: tabId, form_evidence: {
        supported: true, matched, stable: matched,
        reason: matched ? "compared" : proof.reason === "target_changed" ? "target_changed" : "not_matched",
      } };
    } catch {
      if (dispatched) throw pageMutationSettlementUnknown();
      throw new Error("snapshot_ref_identity_changed_before_dispatch");
    }
  }

  async function browserAction(params, state) {
    params = normalizeBrowserActionParams(params);
    throwIfCancelled(state);
    const tab = await resolveTab(params.tabId);
    throwIfCancelled(state);
    if (params.action === "navigate") {
      const waiter = beginTabWait(tab.id, params.waitFor, state?.timeoutMs, state);
      try {
        await assertExpectedNavigationTab(tab.id, params.expectedTabUrl);
        throwIfCancelled(state);
        const updated = await invokeBrowserMutation(() => chrome.tabs.update(tab.id, { url: params.url }), "because the navigation mutation API failed");
        await awaitPostDispatchWait(waiter);
        return postActionTabMetadata(updated.id);
      } catch (error) {
        waiter.cancel();
        throw error;
      }
    }
    if (params.action === "reload") {
      const waiter = beginTabWait(tab.id, params.waitFor, state?.timeoutMs, state);
      try {
        if (snapshotBoundHistoryAction(params)) {
          await invokeSnapshotHistoryMutation(tab, params, state);
        } else {
          await assertExpectedHistoryDocument(
            tab.id, params.expectedTabUrl, params.expectedDocumentEpoch, params.expectedHistoryEntryKey,
          );
          throwIfCancelled(state);
          await invokeBrowserMutation(() => chrome.tabs.reload(tab.id), "because the navigation mutation API failed");
        }
        await awaitPostDispatchWait(waiter);
        return postActionTabMetadata(tab.id);
      } catch (error) {
        waiter.cancel();
        throw error;
      }
    }
    if (params.action === "back" || params.action === "forward") {
      const waiter = beginTabWait(tab.id, params.waitFor, state?.timeoutMs, state);
      try {
        if (snapshotBoundHistoryAction(params)) {
          await invokeSnapshotHistoryMutation(tab, params, state);
        } else {
          await assertExpectedHistoryDocument(
            tab.id, params.expectedTabUrl, params.expectedDocumentEpoch, params.expectedHistoryEntryKey,
          );
          throwIfCancelled(state);
          if (params.action === "back") await invokeBrowserMutation(() => chrome.tabs.goBack(tab.id), "because the navigation mutation API failed");
          else await invokeBrowserMutation(() => chrome.tabs.goForward(tab.id), "because the navigation mutation API failed");
        }
        await awaitPostDispatchWait(waiter);
        return postActionTabMetadata(tab.id);
      } catch (error) {
        waiter.cancel();
        throw error;
      }
    }
    assertPageTab(tab);
    const waiter = beginTabWait(tab.id, params.waitFor, state?.timeoutMs, state);
    let result;
    try {
      result = await performPageAction(tab, params, state);
      await awaitPostDispatchWait(waiter);
    } catch (error) {
      waiter.cancel();
      throw error;
    }
    const current = await postActionTabMetadata(tab.id);
    return { ...result, ...current };
  }
  
  function pageActionPayload(params) {
    return {
      action: params.action, selector: params.selector, value: params.value, key: params.key,
      elementTimeoutMs: params.elementTimeoutMs, expectedIdentity: params.expectedIdentity,
    };
  }

  async function performPageAction(tab, params, state) {
    throwIfCancelled(state);
    const rendererParams = pageActionPayload(params);
    const trustedActions = new Set(["click", "double_click", "hover", "press", "type_text"]);
    if (params.inputMode === "trusted" && !trustedActions.has(params.action)) {
      throw new Error("trusted input is unavailable for this action");
    }
    const wantsTrusted = params.inputMode !== "dom" && trustedActions.has(params.action);
    const topFrame = !Number.isInteger(params.frameId) || params.frameId === 0;
    if (wantsTrusted && !topFrame && params.inputMode === "trusted") {
      throw new Error("trusted input currently requires the top frame; use input_mode=dom for a subframe");
    }
    if (wantsTrusted && topFrame) {
      const api = globalThis.__machineBridgeDevtoolsInput;
      if (!api?.perform) {
        if (params.inputMode === "trusted") throw new Error("trusted input module is unavailable");
        const [fallback] = await executePageMutation(scriptTarget(tab.id, params.frameId, false), "action", rendererParams, state);
        return {
          ...fallback.result,
          input_mode: "dom",
          trusted_input_fallback: true,
          fallback_reason: "trusted_input_unavailable_before_dispatch",
        };
      }
      const [prepared] = await executePageMutation(scriptTarget(tab.id, params.frameId, false), "prepareAction", rendererParams, state);
      throwIfCancelled(state);
      try {
        const details = { beforeDispatch: () => throwIfCancelledBeforeTrustedInput(state) };
        if (params.action === "click" || params.action === "double_click" || params.action === "hover") {
          details.point = prepared.result?.point;
        } else if (params.action === "press") {
          details.key = params.key || params.value || "Enter";
        } else if (params.action === "type_text") {
          details.text = params.value || "";
        }
        const { epoch, ...result } = prepared.result;
        const verifyTarget = !params.expectedIdentity ? null : async () => {
          const [checked] = await executePageAutomation({ tabId: tab.id, frameIds: [0] }, "inputTarget", {
            ref: result.element?.ref, expectedIdentity: params.expectedIdentity, epoch, action: params.action, point: details.point,
          });
          if (checked?.result !== true) throw new Error("snapshot_ref_identity_changed_before_dispatch");
          throwIfCancelled(state);
        };
        await api.perform(tab.id, params.action, details, verifyTarget);
        return { ...result, input_mode: "trusted", trusted_input_fallback: false };
      } catch (error) {
        const detail = String(error?.message || error).replace(/\s+/g, " ").slice(0, 500);
        throw new Error(`trusted browser input may have been partially dispatched; the action outcome is unknown. Inspect the page before retrying. (${detail})`);
      }
    }
    throwIfCancelled(state);
    const [execution] = await executePageMutation(scriptTarget(tab.id, params.frameId, false), "action", rendererParams, state);
    return { ...execution.result, input_mode: "dom", trusted_input_fallback: false };
  }
  function utf8ByteLength(value) {
    let bytes = 0;
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
        const next = value.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; index += 1; } else bytes += 3;
      } else bytes += 3;
    }
    return bytes;
  }

  function exactBrokerFrameId(value, label) {
    if (value === undefined || value === null) return null;
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} is invalid before dispatch`);
    return value;
  }

  function exactBrokerSelector(value, label) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object before dispatch`);
    return value;
  }

  function normalizeBrokerFillFormParams(params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("browser fill form parameters are invalid before dispatch");
    const allowed = new Set(["tabId", "frameId", "fields", "submit", "submitSelector", "waitFor", "elementTimeoutMs"]);
    for (const key of Object.keys(params)) if (!allowed.has(key)) throw new Error(`unknown browser fill form property before dispatch: ${key}`);
    if (!Array.isArray(params.fields) || params.fields.length < 1 || params.fields.length > 200) throw new Error("browser fill form fields are invalid before dispatch");
    const frameId = exactBrokerFrameId(params.frameId, "browser fill form frame id");
    const submit = exactBoolean(params.submit, "browser fill form submit", false);
    const submitSelector = params.submitSelector === undefined || params.submitSelector === null ? null : exactBrokerSelector(params.submitSelector, "browser fill form submit selector");
    const waitFor = params.waitFor === undefined ? "none" : exactOptionalText(params.waitFor, "browser fill form waitFor", 32);
    if (!["none", "domcontentloaded", "complete"].includes(waitFor)) throw new Error("browser fill form waitFor is invalid before dispatch");
    const elementTimeoutMs = exactBoundedInteger(params.elementTimeoutMs, "browser fill form elementTimeoutMs", 10000, 1, 60000);
    let totalValueBytes = 0;
    const fields = params.fields.map((field, index) => {
      if (!field || typeof field !== "object" || Array.isArray(field)) throw new Error(`browser fill form field ${index} is invalid before dispatch`);
      const allowedField = new Set(["selector", "value", "action", "sensitive"]);
      for (const key of Object.keys(field)) if (!allowedField.has(key)) throw new Error(`unknown browser fill form field ${index} property before dispatch: ${key}`);
      const selector = exactBrokerSelector(field.selector, `browser fill form field ${index} selector`);
      if (typeof field.action !== "string" || !["fill", "select", "check", "uncheck", "click"].includes(field.action)) throw new Error(`browser fill form field ${index} action is invalid before dispatch`);
      if (typeof field.sensitive !== "boolean") throw new Error(`browser fill form field ${index} sensitive flag must be boolean before dispatch`);
      let value = field.value;
      if (["fill", "select"].includes(field.action)) {
        if (typeof value !== "string" || value.includes("\0") || value.length > 128 * 1024) throw new Error(`browser fill form field ${index} value is invalid before dispatch`);
        totalValueBytes += utf8ByteLength(value);
        if (totalValueBytes > 4 * 1024 * 1024) throw new Error("browser fill form values exceed the 4 MiB aggregate budget before dispatch");
      } else if (value !== undefined && value !== null) throw new Error(`browser fill form field ${index} value is not valid before dispatch`);
      else value = null;
      return { selector, value, action: field.action, sensitive: field.sensitive };
    });
    return { tabId: params.tabId, frameId, fields, submit, submitSelector, waitFor, elementTimeoutMs };
  }

  function fillFormRendererPayload(params) {
    return { fields: params.fields, submit: params.submit, submitSelector: params.submitSelector, elementTimeoutMs: params.elementTimeoutMs };
  }

  function decodedBase64Bytes(value) {
    if (typeof value !== "string" || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
    const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
    return (value.length / 4) * 3 - padding;
  }

  function normalizeBrokerUploadParams(params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("browser upload parameters are invalid before dispatch");
    const allowed = new Set(["tabId", "frameId", "selector", "files", "elementTimeoutMs"]);
    for (const key of Object.keys(params)) if (!allowed.has(key)) throw new Error(`unknown browser upload property before dispatch: ${key}`);
    const frameId = exactBrokerFrameId(params.frameId, "browser upload frame id");
    const selector = exactBrokerSelector(params.selector, "browser upload selector");
    const elementTimeoutMs = exactBoundedInteger(params.elementTimeoutMs, "browser upload elementTimeoutMs", 10000, 1, 60000);
    if (!Array.isArray(params.files) || params.files.length < 1 || params.files.length > 8) throw new Error("browser upload files are invalid before dispatch");
    let totalBytes = 0;
    const files = params.files.map((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`browser upload file ${index} is invalid before dispatch`);
      for (const key of Object.keys(item)) if (!["filename", "mime", "data"].includes(key)) throw new Error(`unknown browser upload file ${index} property before dispatch: ${key}`);
      if (typeof item.filename !== "string" || !item.filename || item.filename === "." || item.filename === ".." || item.filename.length > 255 || /[\/\\\u0000-\u001f\u007f]/.test(item.filename)) throw new Error(`browser upload file ${index} filename is invalid before dispatch`);
      if (typeof item.mime !== "string" || item.mime.length > 200 || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(item.mime)) throw new Error(`browser upload file ${index} mime is invalid before dispatch`);
      const bytes = decodedBase64Bytes(item.data);
      if (bytes === null) throw new Error(`browser upload file ${index} data is invalid before dispatch`);
      totalBytes += bytes;
      if (totalBytes > 5 * 1024 * 1024) throw new Error("browser upload files exceed the 5 MiB aggregate budget before dispatch");
      return { filename: item.filename, mime: item.mime, data: item.data };
    });
    return { tabId: params.tabId, frameId, selector, files, elementTimeoutMs };
  }

  function uploadRendererPayload(params) {
    return { selector: params.selector, files: params.files, elementTimeoutMs: params.elementTimeoutMs };
  }

  async function fillForm(params, state) {
    params = normalizeBrokerFillFormParams(params);
    throwIfCancelled(state);
    const tab = await resolveTab(params.tabId);
    throwIfCancelled(state);
    assertPageTab(tab);
    const waiter = beginTabWait(tab.id, params.waitFor, state?.timeoutMs, state);
    let execution;
    try {
      [execution] = await executePageMutation(scriptTarget(tab.id, params.frameId, false), "fillForm", fillFormRendererPayload(params), state);
      await awaitPostDispatchWait(waiter);
    } catch (error) {
      waiter.cancel();
      throw error;
    }
    const current = await postActionTabMetadata(tab.id);
    return { ...execution.result, ...current };
  }
  
  async function uploadFiles(params, state) {
    params = normalizeBrokerUploadParams(params);
    throwIfCancelled(state);
    const tab = await resolveTab(params.tabId);
    throwIfCancelled(state);
    assertPageTab(tab);
    const [execution] = await executePageMutation(scriptTarget(tab.id, params.frameId, false), "uploadFiles", uploadRendererPayload(params), state);
    const current = await postActionTabMetadata(tab.id);
    return { ...execution.result, ...current };
  }
  
  async function screenshot(params, state) {
    const format = exactImageFormat(params.format, "browser screenshot format");
    const quality = exactBoundedInteger(params.quality, "browser screenshot quality", 90, 1, 100);
    const allowTabSwitch = exactBoolean(params.allowTabSwitch, "browser screenshot allowTabSwitch", true);
    throwIfCancelled(state);
    const tab = await resolveTab(params.tabId);
    const [previousActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
    throwIfCancelled(state);
    const changedActiveTab = previousActive?.id !== tab.id;
    if (changedActiveTab && !allowTabSwitch) {
      throw new Error("browser screenshot target tab is not active for non-disruptive capture");
    }
    if (changedActiveTab && !previousActive?.id) throw new Error("browser screenshot cannot safely switch tabs without a restore baseline");
    let data = null;
    let failure = null;
    let captureActive = null;
    let activationAttempted = false;
    try {
      if (changedActiveTab) {
        let activationBaseline = null;
        try { [activationBaseline] = await chrome.tabs.query({ active: true, windowId: tab.windowId }); }
        catch { throw new Error("browser screenshot could not revalidate the active tab before temporary activation"); }
        if (activationBaseline?.id !== previousActive.id) {
          throw new Error("browser screenshot active tab changed before temporary activation");
        }
        throwIfCancelled(state);
        activationAttempted = true;
        let activated;
        try { activated = await chrome.tabs.update(tab.id, { active: true }); }
        catch (error) {
          const detail = String(error?.message || error).replace(/\s+/g, " ").slice(0, 500);
          throw new Error(`browser screenshot temporary tab activation may have been dispatched; the outcome is unknown. Inspect tabs before retrying. (${detail})`);
        }
        if (activated?.id !== tab.id || activated.windowId !== tab.windowId) {
          throw new Error("browser screenshot temporary tab activation may have been dispatched; the outcome is unknown because target window provenance changed. Inspect tabs before retrying.");
        }
      }
      throwIfCancelled(state);
      try { [captureActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId }); }
      catch { failure = new Error("browser screenshot could not verify target tab at capture boundary"); }
      if (!failure && captureActive?.id !== tab.id) failure = new Error("browser screenshot target tab was not active at capture boundary");
      if (!failure) {
        throwIfCancelled(state);
        try {
          data = await chrome.tabs.captureVisibleTab(tab.windowId, { format, quality });
          throwIfCancelled(state);
        } catch (error) {
          failure = error;
        }
      }
      if (!failure) {
        try { [captureActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId }); }
        catch { failure = new Error("browser screenshot could not verify the active tab after capture"); }
        if (!failure && captureActive?.id !== tab.id) failure = new Error("browser screenshot active tab changed during capture");
      }
    } finally {
      if (activationAttempted && previousActive?.id) await restoreScreenshotActiveTab(tab, previousActive);
    }
    if (failure) throw failure;
    if (typeof data !== "string" || !/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(data)) {
      throw new Error("browser screenshot returned invalid image data");
    }
    return { ...publicTab(captureActive), tab_metadata_verified: true, data };
  }

  async function restoreScreenshotActiveTab(tab, previousActive) {
    let currentActive = null;
    try { [currentActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId }); }
    catch { throw new Error("browser screenshot could not verify active-tab restoration"); }
    if (!currentActive?.id) throw new Error("browser screenshot could not verify active-tab restoration");
    if (currentActive.id !== tab.id) return;
    let restoreBaseline = null;
    try { restoreBaseline = await chrome.tabs.get(previousActive.id); }
    catch { throw new Error("browser screenshot could not restore the previous active tab"); }
    if (restoreBaseline?.windowId !== tab.windowId) throw new Error("browser screenshot could not restore the previous active tab");
    try {
      const restoredTab = await chrome.tabs.update(previousActive.id, { active: true });
      if (restoredTab?.id !== previousActive.id || restoredTab.windowId !== tab.windowId) throw new Error("restore window changed");
      const [restored] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      if (restored?.id !== previousActive.id) throw new Error("restore verification mismatch");
    } catch (error) {
      const detail = String(error?.message || error).replace(/\s+/g, " ").slice(0, 500);
      throw new Error(`browser screenshot restoration may have been dispatched; the active-tab outcome is unknown. Inspect tabs before retrying. (${detail})`);
    }
  }
  
  async function postActionTabMetadata(tabId) {
    try {
      return { ...publicTab(await chrome.tabs.get(tabId)), tab_metadata_verified: true };
    } catch {
      return { tab_id: tabId, tab_metadata_verified: false };
    }
  }

  function publicTab(tab) {
    return { tab_id: tab.id, window_id: tab.windowId, title: tab.title || "", url: tab.url || "", status: tab.status || "" };
  }
  
  function assertPageTab(tab) {
    const url = exactOptionalAuthorityString(tab?.url, 32768);
    if (!url || !/^(https?|file):/i.test(url)) throw new Error("this page cannot be scripted by a browser extension");
  }
  
  function beginTabWait(tabId, mode, requestTimeoutMs = 30000, state = null) {
    if (!mode || mode === "none") return { promise: Promise.resolve(), cancel() {} };
    const waitTimeoutMs = Math.max(1000, boundedRequestTimeout(requestTimeoutMs) - 1000);
    let settled = false;
    let navigationStarted = false;
    let pollTimer = null;
    let cancellationTimer = null;
    let timeout = null;
    let lastPollError = "";
    let resolveWait;
    let rejectWait;
    const promise = new Promise((resolvePromise, rejectPromise) => {
      resolveWait = resolvePromise;
      rejectWait = rejectPromise;
    });
    const cleanup = () => {
      clearTimeout(timeout);
      clearTimeout(pollTimer);
      clearTimeout(cancellationTimer);
      chrome.tabs.onUpdated.removeListener(listener);
      chrome.tabs.onRemoved?.removeListener(removedListener);
    };
    const settle = (error = null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) rejectWait(error); else resolveWait();
    };
    const pollReadyState = async () => {
      if (settled || !navigationStarted || mode !== "domcontentloaded") return;
      try {
        const [execution] = await chrome.scripting.executeScript({ target: { tabId }, func: () => document.readyState });
        if (["interactive", "complete"].includes(execution?.result)) {
          settle();
          return;
        }
      } catch (error) {
        lastPollError = String(error?.message || error).replace(/\s+/g, " ").slice(0, 300);
      }
      pollTimer = setTimeout(pollReadyState, 100);
    };
    const pollCancellation = () => {
      if (settled) return;
      if (state?.cancelled) { settle(new Error("browser request cancelled")); return; }
      cancellationTimer = setTimeout(pollCancellation, 100);
    };
    const removedListener = (removedId) => {
      if (removedId === tabId) settle(new Error("browser tab closed during navigation wait"));
    };
    const listener = (updatedId, changeInfo, tab) => {
      if (updatedId !== tabId || settled) return;
      if (changeInfo.status === "loading" || typeof changeInfo.url === "string") navigationStarted = true;
      if (!navigationStarted) return;
      if (mode === "complete" && (changeInfo.status === "complete" || (typeof changeInfo.url === "string" && tab.status === "complete"))) settle();
      if (mode === "domcontentloaded") void pollReadyState();
    };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.onRemoved?.addListener(removedListener);
    pollCancellation();
    timeout = setTimeout(() => settle(new Error(`browser navigation wait timed out${lastPollError ? `: ${lastPollError}` : ""}`)), waitTimeoutMs);
    return { promise, cancel: () => settle() };
  }

  function awaitPostDispatchWait(waiter) {
    return invokeBrowserMutation(() => waiter.promise, "because post-dispatch wait failed");
  }

  async function invokeBrowserMutation(operation, failure, subject = "browser action") {
    try {
      return await operation();
    } catch (error) {
      const detail = String(error?.message || error).replace(/\s+/g, " ").slice(0, 500);
      throw new Error(`${subject} may have been dispatched; the ${subject === "browser action" ? "action " : ""}outcome is unknown ${failure}. Inspect ${subject === "browser action" ? "the page" : "tabs"} before retrying. (${detail})`);
    }
  }

  async function executePageMutation(target, method, params, state, deadline = null) {
    await injectPageModule(target, method);
    throwIfCancelled(state);
    if (deadline !== null && performance.now() + 250 >= deadline) throw new Error("browser request cancelled");
    if (rendererRequests.size >= MAX_RENDERER_REQUESTS) throw new Error("too many active renderer requests");
    const token = crypto.randomUUID();
    if (rendererRequests.has(token)) throw new Error("renderer request identity collision");
    const lease = {
      state, tabId: target.tabId, frameId: target.frameIds?.[0] ?? 0,
      deadline: deadline ?? performance.now() + boundedRequestTimeout(state?.timeoutMs),
    };
    rendererRequests.set(token, lease);
    let executions;
    try {
      executions = await chrome.scripting.executeScript({
        target,
        func: async (operation, payload, expectedVersion, requestToken) => {
          const protocol = "machine_bridge_page_mutation_v1";
          try {
            const api = globalThis.__machineBridgePageAutomation;
            if (!api || api.version !== expectedVersion) throw new Error("page automation module version mismatch");
            if (typeof api[operation] !== "function") throw new Error("page automation module is unavailable");
            return { protocol, ok: true, result: await api[operation](payload, { token: requestToken }) };
          } catch (error) {
            return { protocol, ok: false, error: String(error?.message || error).replace(/\s+/g, " ").slice(0, 1000) };
          }
        },
        args: [method, params, PAGE_AUTOMATION_VERSION, token],
      });
    } catch (error) {
      throw pageMutationDispatchUnknown(error);
    } finally {
      if (rendererRequests.get(token) === lease) rendererRequests.delete(token);
    }
    const settlement = Array.isArray(executions) && executions.length === 1 ? executions[0]?.result : null;
    if (settlement?.protocol !== "machine_bridge_page_mutation_v1") {
      throw pageMutationDispatchUnknown(new Error("page mutation settlement response was unavailable"));
    }
    if (settlement.ok === false) {
      if (typeof settlement.error !== "string" || !settlement.error || settlement.error.includes("\0") || settlement.error.length > 1000) {
        throw pageMutationSettlementUnknown();
      }
      throw new Error(settlement.error);
    }
    if (settlement.ok !== true) throw pageMutationSettlementUnknown();
    return [{ ...executions[0], result: settlement.result }];
  }

  function rendererProgress(token, sender) {
    const lease = typeof token === "string" ? rendererRequests.get(token) : null;
    const active = Boolean(lease && sender?.tab?.id === lease.tabId
      && (sender?.frameId ?? 0) === lease.frameId
      && lease.state?.cancelled !== true && performance.now() < lease.deadline);
    return { ok: true, active };
  }

  function handleRendererProgressMessage(message, sender, sendResponse) {
    if (message.type === "machine_bridge_internal_progress") {
      sendResponse(rendererProgress(message.request_token, sender));
      return false;
    }
    const delayMs = message.delay_ms;
    if (!Number.isSafeInteger(delayMs) || delayMs < 1 || delayMs > 250) {
      sendResponse({ ok: false });
      return false;
    }
    const scoped = message.request_token !== undefined;
    const response = () => scoped ? rendererProgress(message.request_token, sender) : { ok: true };
    const current = response();
    if (scoped && current.active !== true) { sendResponse(current); return false; }
    setTimeout(() => sendResponse(response()), delayMs);
    return true;
  }

  function pageMutationSettlementUnknown() {
    return new Error("browser action may have been dispatched; the action outcome is unknown because the page mutation settlement was malformed. Inspect the page before retrying.");
  }

  function pageMutationDispatchUnknown(error) {
    const detail = String(error?.message || error).replace(/\s+/g, " ").slice(0, 500);
    return new Error(`browser action may have been dispatched; the action outcome is unknown because the page mutation scripting call did not settle. Inspect the page before retrying. (${detail})`);
  }

  function injectPageModule(target, method) {
    return method === "clickRow" || method === "inspectRow"
      ? chrome.scripting.executeScript({ target, files: ["page-automation.js", "page-row.js"] })
      : chrome.scripting.executeScript({ target, files: ["page-automation.js"] });
  }

  function executePageAutomation(target, method, params) {
    return injectPageModule(target, method)
      .then(() => chrome.scripting.executeScript({
        target,
        func: (operation, payload) => {
          const api = globalThis.__machineBridgePageAutomation;
          if (!api || typeof api[operation] !== "function") throw new Error("page automation module is unavailable");
          return api[operation](payload);
        },
        args: [method, params],
      }));
  }
  
  function boundedRequestTimeout(value) {
    if (!Number.isSafeInteger(value)) return 30000;
    return Math.max(1000, Math.min(185000, value));
  }

  function requestCancelled(error) {
    return String(error?.message || error) === "browser request cancelled";
  }

  function throwIfCancelled(state) {
    if (state?.cancelled) throw new Error("browser request cancelled");
  }

  function throwIfCancelledBeforeTrustedInput(state) {
    if (!state?.cancelled) return;
    const error = new Error("browser request cancelled");
    Object.defineProperty(error, "machineBridgeBeforeDispatchAbort", { value: true });
    throw error;
  }

  Object.defineProperty(globalThis, "__machineBridgeBrowserOperations", {
    value: Object.freeze({ dispatch, methodMayMutate, responsePayload, boundedRequestTimeout, boundedDocumentSource, rendererProgress, handleRendererProgressMessage }),
    configurable: false,
  });
})();
