import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { BrowserOperationService } from "../src/local/automation/browser-operation-service.mjs";
import { AppAutomationManager } from "../src/local/automation/app-automation.mjs";
import { MACOS_UI_JXA } from "../src/local/automation/app-macos-jxa.mjs";

const modules = await Promise.all(["page-automation", "browser-operation-contract", "devtools-input", "browser-computer-actions"]
  .map((name) => readFile(new URL("../browser-extension/" + name + ".js", import.meta.url), "utf8")));

// Exercise the actual renderer, snapshot adapter and input transport in a disposable VM.
function browser(action = "click", { frame = 0, onCommand } = {}) {
  const sent = [];
  const document = { activeElement: null, readyState: "complete" };
  class Control {
    constructor(id, x) {
      this.id = id;
      this.x = x;
      this.tagName = action === "fill" ? "INPUT" : "BUTTON";
      this.type = this.tagName === "INPUT" ? "text" : "button";
      this.textContent = "Save";
      this.isConnected = true;
    }
    getRootNode() { return document; }
    getAttribute() { return null; }
    getBoundingClientRect() { return { x: this.x, y: 10, width: 40, height: 20 }; }
    focus() { document.activeElement = this; }
    scrollIntoView() {}
    click() { sent.push("domClick"); }
  }
  const target = new Control("primary", 10);
  const other = new Control("other", 70);
  document.querySelectorAll = () => [target, other];
  document.elementFromPoint = (x) => x < 60 ? target : other;
  const context = vm.createContext({
    document, location: { href: "https://example.test/" }, crypto: webcrypto, URL, performance, setTimeout, atob,
    innerWidth: 200, innerHeight: 200, HTMLInputElement: Control, HTMLTextAreaElement: class {}, ShadowRoot: class {},
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    __machineBridgeDevtoolsSession: { run: (_id, callback) => callback({ send }) },
  });
  for (const source of modules) vm.runInContext(source, context);
  const page = context.__machineBridgePageAutomation;
  const snapshot = page.inspect({ maxElements: 2 });
  const { epoch, url } = snapshot.document;
  const [source, destination] = [target, other].map(({ id }) => snapshot.elements.find((item) => item.id === id));
  const service = context.__machineBridgeBrowserComputerActions.create({
    resolveTab: async (id) => ({ id }), assertPageTab() {}, throwIfCancelled() {}, throwIfCancelledBeforeTrustedInput() {},
    documentState: async () => ({ document_epoch: epoch, document_url: url, viewport: page.documentState().viewport }),
    executePageAutomation: async (_target, method, params) => [{ result: page[method](params) }],
    postActionTabMetadata: async () => ({ tab_id: 7 }),
  });
  async function send(method, params = {}) {
    if (method.startsWith("Input.")) sent.push(params.type || method);
    if (method === "DOM.focus") target.focus();
    const answer = onCommand?.({ method, params, target, other, document, context });
    if (answer !== undefined) return answer;
    if (method === "Page.enable") return {};
    if (method === "Page.captureScreenshot") return { data: btoa("fixture") };
    if (method === "DOM.getContentQuads") {
      const x = params.backendNodeId === 70 ? 70 : 10;
      return { quads: [[x, 10, x + 40, 10, x + 40, 30, x, 30]] };
    }
    if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 200, clientHeight: 200, scale: 1 } };
    if (method === "DOM.getNodeForLocation") return { backendNodeId: params.x < 60 ? 10 : 70 };
    if (method === "DOM.focus" || method.startsWith("Input.")) return {};
    throw new Error("unexpected DevTools operation");
  }
  const expectedIdentity = { name: "Save", id: target.id };
  const dispatch = () => service.backendNodeAction({
    tabId: 7, action, expectedDocumentEpoch: epoch, backendNodeId: 10, extensionFrameId: frame,
    expectedFrameDocumentEpoch: epoch, expectedFrameUrl: url, extensionRef: source.ref, expectedIdentity,
    destinationBackendNodeId: 70, destinationExtensionFrameId: frame, destinationExpectedFrameDocumentEpoch: epoch,
    destinationExpectedFrameUrl: url, destinationExtensionRef: destination.ref, destinationExpectedIdentity: { name: "Save", id: other.id },
    value: "fixture", deltaX: 0, deltaY: 20,
  }, {});
  const dom = () => page.action({ action, selector: { ref: source.ref }, expectedIdentity, elementTimeoutMs: 500 });
  const point = () => service.pointAction({
    tabId: 7, action, expectedDocumentEpoch: epoch, expectedViewport: page.documentState().viewport,
    expectedScreenshotSha256: createHash("sha256").update("fixture").digest("hex"),
    screenshotFormat: "png", screenshotQuality: 90, normalizedX: 0.15, normalizedY: 0.1,
  }, {});
  return { sent, document, target, other, dispatch, dom, page, source, point };
}

test("identical controls in other frames or same-URL replacements never inherit the old ref", () => {
  const { page, source } = browser();
  const next = browser();
  assert.equal(page.refIdentity({ ref: source.ref }).attached, true);
  assert.notEqual(next.source.ref, source.ref);
  assert.equal(next.page.refIdentity({ ref: source.ref }).attached, false);
});

test("a ref must actually receive the pointer, including both drag endpoints and cross-frame hits", async () => {
  for (const action of ["click", "scroll", "drag"]) {
    const { dispatch, sent, document, target, other } = browser(action);
    document.elementFromPoint = () => action === "drag" ? target : other;
    await assert.rejects(dispatch, /snapshot_backend_target_changed_before_dispatch/);
    assert.deepEqual(sent, []);
  }
  const nested = browser();
  nested.document.elementFromPoint = () => nested.other;
  nested.target.contains = () => true;
  nested.other.closest = () => nested.other;
  await assert.rejects(nested.dispatch, /snapshot_backend_target_changed_before_dispatch/);
  assert.deepEqual(nested.sent, []);
  const stale = browser("click", { frame: 3, onCommand: ({ method }) =>
    method === "DOM.getNodeForLocation" ? { backendNodeId: 70 } : undefined });
  await assert.rejects(stale.dispatch, /snapshot_backend_target_changed_before_dispatch/);
  assert.deepEqual(stale.sent, []);
  const good = browser();
  await good.dispatch();
  assert.deepEqual(good.sent, ["mouseMoved", "mousePressed", "mouseReleased"]);
});

test("hover and the first click can replace a target; never press a replacement", async () => {
  for (const type of ["mouseMoved", "mouseReleased"]) {
    const { dispatch, sent } = browser("double_click", { onCommand: ({ params, target }) => {
      if (params.type === type) target.textContent = "Delete";
    } });
    await assert.rejects(dispatch, /outcome is unknown/);
    assert.deepEqual(sent, type === "mouseMoved" ? ["mouseMoved"] : ["mouseMoved", "mousePressed", "mouseReleased"]);
  }
});

test("focus theft before typing or during select-all never receives the payload", async () => {
  for (const phase of ["DOM.focus", "keyUp"]) {
    const { dispatch, sent } = browser("fill", { onCommand: ({ method, params, other }) => {
      if (method === phase || params.type === phase) other.focus();
    } });
    await assert.rejects(dispatch, /outcome is unknown/);
    assert.deepEqual(sent, phase === "DOM.focus" ? [] : ["rawKeyDown", "keyUp"]);
  }
  const good = browser("fill");
  await good.dispatch();
  assert.deepEqual(good.sent, ["rawKeyDown", "keyUp", "rawKeyDown", "keyUp", "Input.insertText"]);
});

test("the checked IDL property on every HTML input is not evidence of a toggle", async () => {
  const { page, source, target, sent } = browser("fill");
  target.type = "submit";
  target.checked = false;
  const selector = { ref: source.ref };
  const failure = await page.action({ action: "check", selector, elementTimeoutMs: 20 }).catch((error) => error);
  assert.deepEqual(sent, []);
  assert.match(failure.message, /not checkable/);
  assert.equal(page.checkWait({ selector, state: "unchecked" }).matched, false);
  target.type = "radio";
  target.checked = true;
  await assert.rejects(() => page.action({ action: "uncheck", selector, elementTimeoutMs: 20 }), /not checkable/);
  assert.deepEqual(sent, []);
  target.type = "checkbox";
  await page.action({ action: "check", selector, elementTimeoutMs: 20 });
  assert.deepEqual(sent, []);
  target.indeterminate = true;
  assert.equal(page.checkWait({ selector, state: "checked" }).matched, false);
});

test("a matching visual digest cannot excuse a changed hit surface or scroll after capture", async () => {
  for (const change of ["hit", "scroll", "url"]) {
    const { point, sent } = browser("click", { onCommand: ({ method, context, document, other }) => {
      if (method === "Page.captureScreenshot") {
        if (change === "hit") document.elementFromPoint = () => other;
        if (change === "scroll") context.scrollY = 500;
        if (change === "url") context.location.href = "https://example.test/next";
      }
    } });
    await assert.rejects(point, /visual_snapshot_changed_before_dispatch/);
    assert.deepEqual(sent, []);
  }
  const stable = browser();
  await stable.point();
  assert.deepEqual(stable.sent, ["mouseMoved", "mousePressed", "mouseReleased"]);
});

test("a tab-bound wait requires matching tab and condition evidence", async () => {
  const condition = { matched: true, url_matched: true, ready_state: "complete" };
  const good = { ok: true, tab_id: 7, condition };
  let reply = good;
  const service = new BrowserOperationService({ authorizeTool() {}, request: async () => reply });
  const wait = () => service.wait({ tab_id: 7, load_state: "complete" });
  assert.equal(await wait(), good);
  for (reply of [{ ok: true }, { ...good, tab_id: 8 }, { ...good, tab_id: "7" }, { ...good, ok: false },
    ...[{ matched: 1 }, { url_matched: false }, { ready_state: "interactive" }]
      .map((change) => ({ ...good, condition: { ...condition, ...change } }))]) {
    await assert.rejects(wait, /browser wait/);
  }
});

test("a visual viewport offset or zoom cannot authorize layout coordinates", async () => {
  for (const metrics of [{ offsetX: 10 }, { offsetY: [0] }, { scale: 1.2 }]) {
    const { dispatch, sent } = browser("click", { onCommand: ({ method }) => method === "Page.getLayoutMetrics"
      ? { cssVisualViewport: { clientWidth: 200, clientHeight: 200, ...metrics } } : undefined });
    await assert.rejects(dispatch, /snapshot_backend_target_changed_before_dispatch/);
    assert.deepEqual(sent, []);
  }
});

test("DOM rechecks identity and actionability after positioning", async () => {
  for (const change of [{ textContent: "Delete" }, { disabled: true }, { inert: true }]) {
    const { target, dom, sent } = browser();
    target.scrollIntoView = () => Object.assign(target, change);
    await assert.rejects(dom, /outcome is unknown/);
    assert.deepEqual(sent, []);
  }
});

// The fixed JXA runs without osascript, System Events, a desktop, or real process access.
function ax(change, action = "click") {
  const pressed = [];
  const payload = { application: "Example", operation: "act", action, maxDepth: 5, maxElements: 20,
    expectedWindowBounds: { x: 0, y: 0, width: 200, height: 200 },
    expectedElementBounds: { x: 20, y: 20, width: 60, height: 20 }, selector: { role: "AXCheckBox", index: 0 } };
  const state = { title: "Save", enabled: true, checked: false, x: 20, windowX: 0 };
  const element = {
    role: () => "AXCheckBox", title: () => state.title, enabled: () => state.enabled, value: () => state.checked,
    position: () => [state.x, 20], size: () => [60, 20], uiElements: () => { Object.assign(state, change); return []; },
    actions: { byName: () => ({ exists: () => true, perform: () => pressed.push("AXPress") }) },
  };
  const window = { role: () => "AXWindow", position: () => [state.windowX, 0], size: () => [200, 200], uiElements: () => [element] };
  const process = { exists: () => true, unixId: () => 42, uiElements: () => [window] };
  const result = vm.runInNewContext(MACOS_UI_JXA, {
    ObjC: { import() {}, bindFunction() {}, unwrap: (value) => value },
    $: { NSFileHandle: { fileHandleWithStandardInput: {} }, NSString: { alloc: { initWithDataEncoding: () => JSON.stringify(payload) } } },
    Application: () => ({ applicationProcesses: { byName: () => process } }),
  });
  return { ...JSON.parse(result), pressed };
}

test("AX traversal cannot authorize a moved, repurposed, or disabled element", () => {
  for (const change of [{ title: "Delete" }, { x: 80 }, { windowX: 40 }, { enabled: false }]) {
    const result = ax(change);
    assert.deepEqual(result.pressed, []);
    assert.match(result.error, /before dispatch/);
  }
  assert.deepEqual(ax({}).pressed, ["AXPress"]);
  const current = ax({ checked: true }, "check");
  assert.equal(current.no_input_required, true);
  assert.deepEqual(current.pressed, []);
});

test("keyboard handoff rejects a focused helper result from the wrong process", async () => {
  const sent = [];
  const manager = new AppAutomationManager({ platform: "darwin", backgroundInputService: { keystroke: () => sent.push("input") } });
  for (const [process_id, process_generation] of [[43, "gen"], [42, "other"], [42, null]]) {
    await assert.rejects(() => manager.dispatchPreparedApplicationKeyboard({
      action: "keystroke", expectedProcessId: 42, expectedProcessGeneration: "gen", value: "fixture",
      result: { process_id, process_generation, element: { focused: true } },
    }, {}), /process.*changed|generation.*unavailable/);
  }
  assert.deepEqual(sent, []);
});
