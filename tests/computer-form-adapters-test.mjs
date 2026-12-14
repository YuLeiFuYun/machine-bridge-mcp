import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { AppAutomationManager } from "../src/local/automation/app-automation.mjs";
import { MACOS_UI_JXA } from "../src/local/automation/app-macos-jxa.mjs";
import { BrowserOperationService } from "../src/local/automation/browser-operation-service.mjs";

const sources = await Promise.all(["page-automation", "browser-operation-contract", "browser-computer-actions",
  "browser-computer-observation", "browser-operations"].map((name) =>
  readFile(new URL("../browser-extension/" + name + ".js", import.meta.url), "utf8")));
const marker = "Only the intended control should see this 931";
const yes = { supported: true, matched: true, stable: true, reason: "compared" };
const noEcho = (result) => assert.doesNotMatch(JSON.stringify(result), new RegExp(RegExp.escape(marker), "u"));

// A real Node adapter, extension dispatcher and injected renderer share one
// simulated clock. Only the DOM, tab transport and worker timer are synthetic.
function browser(type = "text", frame = 0) {
  const events = [];
  const document = { activeElement: null, readyState: "complete" };
  const state = { clock: 0, writes: 0, requests: 0, delays: 0, onDelay() {}, onFocus() {}, onInput() {} };
  class Input {
    constructor() {
      Object.assign(this, { type, tagName: "INPUT", id: "city", isConnected: true, ownerDocument: document,
        checked: false, data: "", attributes: { type, "aria-expanded": "false", "aria-selected": "true" } });
      if (type === "submit") Object.assign(this.attributes, { role: "checkbox", "aria-checked": "false" });
    }
    getRootNode() { return document; }
    getAttribute(key) { return this.attributes[key] ?? null; }
    getBoundingClientRect() { return { x: 16, y: 12, width: 100, height: 18 }; }
    focus() { document.activeElement = this; state.onFocus(); }
    get value() { return this.data; }
    set value(value) { state.writes++; this.data = value; }
    dispatchEvent(event) { events.push(event.type); if (event.type === "input") state.onInput(); }
    click() { state.writes++; this.checked = !this.checked; }
  }
  const input = new Input();
  document.querySelectorAll = () => [input];
  document.elementFromPoint = () => state.obscured ? {} : input;
  const location = { href: "https://example.test/form" };
  const context = vm.createContext({
    document, location, crypto: webcrypto, URL, Event, performance: { now: () => state.clock },
    HTMLInputElement: Input, HTMLTextAreaElement: class {}, HTMLSelectElement: class {}, ShadowRoot: class {},
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    TextEncoder, TextDecoder, setTimeout, clearTimeout, innerWidth: 300, innerHeight: 200,
  });
  const parent = { document: {}, location: { href: "https://example.test/container" } };
  if (frame) {
    parent.top = parent;
    context.top = context.parent = parent;
    parent.document.activeElement = context.frameElement = { getRootNode: () => parent.document };
  } else vm.runInContext("globalThis.top = globalThis", context);
  for (const source of sources) vm.runInContext(source, context);
  const page = context.__machineBridgePageAutomation;
  const operations = context.__machineBridgeBrowserOperations;
  const snapshot = page.inspect({ maxElements: 2 });
  const [item] = snapshot.elements;
  const sender = { tab: { id: 8 }, frameId: frame };
  const top = frame ? { epoch: "parent-doc", url: parent.location.href } : snapshot.document;
  context.chrome = {
    tabs: { get: async () => ({ id: 8, url: frame ? parent.location.href : location.href, title: marker }) },
    scripting: { async executeScript(request) {
      if (request.files) return [];
      if (frame && request.target.frameIds[0] === 0) return [{ frameId: 0, result: top }];
      return [{ frameId: request.target.frameIds[0], result: await request.func(...request.args) }];
    } },
    runtime: { sendMessage(message) {
      if (message.type === "machine_bridge_internal_delay") {
        state.clock += message.delay_ms;
        state.delays++;
        state.onDelay();
      }
      return operations.rendererProgress(message.request_token, sender);
    } },
  };
  const bridge = { extensionConnected: true, extensionInfo: { capabilities: ["computer_form_field_v1"] } };
  const service = new BrowserOperationService({ authorizeTool() {}, bridgeStatus: () => bridge,
    request: async (method, params, timeout) => {
      state.requests++;
      return operations.dispatch(method, params, { timeoutMs: timeout * 1000 });
    } });
  const args = {
    computer_form: true, action: "fill", input_mode: "dom", tab_id: 8, frame_id: frame, timeout_seconds: 1,
    expected_document_epoch: top.epoch, expected_tab_url: top.url, expected_frame_epoch: snapshot.document.epoch,
    expected_frame_url: snapshot.document.url, selector: { ref: item.ref }, value: marker,
    expected_ref_identity: { tag: item.tag, type: item.type, id: item.id, sensitive: false },
  };
  const run = async (overrides = {}) => {
    const result = await service.act({ ...args, ...overrides });
    noEcho(result);
    return result.form_evidence;
  };
  const verify = () => service.verifyComputerFormField(args);
  return { state, input, events, run, verify, service, bridge, item, document, location, parent };
}

test("verified browser fill compares the actual value twice, emits one event pair and no page metadata", async () => {
  const { run, input, events, state, item } = browser();
  assert.equal(item.focused, false);
  assert.equal(item.expanded, false);
  assert.equal(item.selected_state, true);
  assert.deepEqual(await run(), yes);
  assert.equal(input.value, marker);
  assert.equal(state.writes, 1);
  assert.equal(state.delays, 2);
  assert.equal(state.clock, 200);
  assert.deepEqual(events, ["input", "change"]);
});

test("subframes require an unchanged same-origin parent and unbroken focus chain", async () => {
  const good = browser("text", 3);
  assert.deepEqual(await good.run(), yes);
  assert.equal(good.state.writes, 1);
  const redirected = browser("text", 3);
  await assert.rejects(redirected.run({ expected_tab_url: "https://example.test/other" }), /outcome is unknown/);
  assert.equal(redirected.state.writes, 0);
  const focus = browser("text", 3);
  focus.state.onFocus = () => { focus.parent.document.activeElement = {}; };
  assert.equal((await focus.run()).matched, false);
  assert.equal(focus.state.writes, 0);
  const sibling = browser("text", 3);
  await assert.rejects(sibling.run({ frame_id: 4 }), /outcome is unknown/);
  assert.equal(sibling.state.writes, 0);
});

test("a late rollback, DOM replacement or stolen focus is never a successful fill or a retry", async () => {
  for (const scenario of ["rollback", "replace", "focus", "mask", "unrelated"]) {
    const { run, input, state, document } = browser();
    state.onDelay = () => {
      if (state.delays !== 2) return;
      if (scenario === "rollback") input.data = "";
      if (scenario === "replace") input.isConnected = false;
      if (scenario === "focus") document.activeElement = {};
      if (scenario === "mask") input.attributes.type = input.type = "password";
      if (scenario === "unrelated") { document.title = marker; input.data = "something else"; }
    };
    assert.equal((await run()).matched, false);
    assert.equal(state.writes, 1);
    assert.equal(state.requests, 1);
  }
});

test("an old peer, wrong frame, changed epoch, sensitive control or focus diversion cannot receive a value", async () => {
  for (const scenario of ["old", "reload", "epoch", "frame", "origin", "sensitive", "password", "file", "disabled", "focus"]) {
    const { run, bridge, input, document, service, state } = browser(scenario === "file" ? "file" : "text");
    const overrides = {};
    if (scenario === "old") bridge.extensionInfo.capabilities = [];
    if (scenario === "reload") bridge.extensionReloadRequired = true;
    if (scenario === "epoch") overrides.expected_document_epoch = "new";
    if (scenario === "frame") overrides.expected_frame_epoch = "new";
    if (scenario === "origin") overrides.expected_frame_url = "https://other.test/form";
    if (scenario === "sensitive") input.attributes.autocomplete = "one-time-code";
    if (scenario === "password") input.attributes.type = input.type = "password";
    if (scenario === "disabled") input.disabled = true;
    if (scenario === "focus") state.onFocus = () => { document.activeElement = {}; };
    if (scenario === "focus") assert.equal((await run()).matched, false);
    else await assert.rejects(run(overrides), /unavailable before dispatch|outcome is unknown/);
    if (scenario === "old" || scenario === "reload") {
      assert.equal(service.supportsComputerForm(), false);
      assert.equal(state.requests, 0);
    }
    assert.equal(state.writes, 0);
  }
});

test("form edits do not activate ARIA-decorated submit controls or obscured native fields", async () => {
  const submit = browser("submit");
  await assert.rejects(submit.run({ action: "check", value: undefined }), /outcome is unknown/);
  assert.equal(submit.state.writes, 0);
  const covered = browser();
  covered.state.obscured = true;
  await assert.rejects(covered.run(), /outcome is unknown/);
  assert.equal(covered.state.writes, 0);
  const focusOverlay = browser();
  focusOverlay.state.onFocus = () => { focusOverlay.state.obscured = true; };
  assert.equal((await focusOverlay.run()).matched, false);
  assert.equal(focusOverlay.state.writes, 0);
});

test("checkbox readback includes no-op, failed rollback and unsupported radio uncheck", async () => {
  const { run, input, state } = browser("checkbox");
  const check = () => run({ action: "check", value: undefined });
  assert.deepEqual(await check(), yes);
  assert.equal(input.checked, true);
  assert.deepEqual(await check(), yes);
  assert.equal(state.writes, 1);
  state.onDelay = () => { input.checked = true; };
  assert.equal((await run({ action: "uncheck", value: undefined })).matched, false);
  assert.equal(state.writes, 2);
  assert.equal(input.checked, true);
  const radio = browser("radio");
  await assert.rejects(radio.run({ action: "uncheck", value: undefined }), /outcome is unknown/);
  assert.equal(radio.state.writes, 0);
});

test("expired lease, post-write navigation and renderer exceptions never replay or echo input", async () => {
  for (const scenario of ["timeout", "navigation", "throw"]) {
    const { run, state, location } = browser();
    state.onInput = () => {
      if (scenario === "timeout") state.clock += 1000;
      if (scenario === "navigation") location.href += "?redirect";
      if (scenario === "throw") throw new Error(marker);
    };
    await assert.rejects(run(), (error) => {
      noEcho(error);
      assert.doesNotMatch(error.message, new RegExp(marker));
      assert.equal(error.retryable, false);
      assert.match(error.message, /outcome is unknown/);
      return true;
    });
    assert.equal(state.writes, 1);
    assert.equal(state.requests, 1);
  }
});

test("final audit of earlier fields is read-only, even after focus moves to the last field", async () => {
  const { run, verify, input, document, state } = browser();
  assert.deepEqual(await run(), yes);
  const last = {};
  document.activeElement = last;
  assert.deepEqual(await verify(), yes);
  input.data = "";
  assert.equal((await verify()).matched, false);
  assert.equal(document.activeElement, last);
  assert.equal(state.writes, 1);
  assert.equal(input.data, "");
});

// Execute the shipped JXA rather than replacing its comparison with a stub.
// No system apps, foreground window, keystrokes or real AX APIs are used.
function application(role = "AXTextField") {
  const state = { writes: 0, reads: 0, current: role === "AXTextField" ? "" : 0, sleep() {},
    windowId: 22, pid: 42, birth: "birth", subrole: "", id: "city", protected: false, enabled: true, settable: true };
  const box = { x: 0, y: 0, width: 300, height: 200 };
  const field = { x: 20, y: 30, width: 100, height: 18 };
  const rect = (bounds) => ({ position: () => [bounds.x, bounds.y], size: () => [bounds.width, bounds.height] });
  const element = {
    ...rect(field), role: () => role, subrole: () => state.subrole, enabled: () => state.enabled,
    actions: { byName: () => ({ exists: () => true, perform() { state.current = 1 - state.current; state.writes++; } }) },
    attributes: { byName: (name) => ({
      value: () => name === "AXIdentifier" ? state.id : name === "AXProtectedContent" ? state.protected : null,
      settable: () => state.settable,
    }) },
    get value() { return () => { state.reads++; return state.current; }; },
    set value(value) { state.writes++; state.current = value; },
  };
  const window = { ...rect(box), role: () => "AXWindow", uiElements: () => [element] };
  const process = { exists: () => true, unixId: () => state.pid, uiElements: () => [window],
    windows: () => [state.otherWindow ? rect(field) : window] };
  const dict = (data) => ({ objectForKey: (key) => data[key] });
  const runProcess = async (...params) => {
    const input = params[7];
    const windowList = () => [
      dict({ kCGWindowOwnerPID: 7, kCGWindowLayer: 0, kCGWindowNumber: 123 }),
      dict({ kCGWindowOwnerPID: 42, kCGWindowLayer: 0, kCGWindowNumber: state.windowId,
        kCGWindowBounds: dict({ X: 0, Y: 0, Width: 300, Height: 200 }) }),
    ];
    const lists = new WeakMap();
    const $ = {
      NSFileHandle: { fileHandleWithStandardInput: {} }, NSString: { alloc: { initWithDataEncoding: () => input } },
      NSRunningApplication: { runningApplicationWithProcessIdentifier: () => ({ terminated: false, isEqual: () => true }) },
      NSMutableData: { dataWithLength: () => ({ subdataWithRange: () => ({ base64EncodedStringWithOptions: () => state.birth }) }) },
      proc_pidinfo: () => 136, NSMakeRange: () => 0, NSThread: { sleepForTimeInterval: () => state.sleep() },
      CGWindowListCopyWindowInfo: () => { const raw = {}; lists.set(raw, windowList()); return raw; },
      CFArrayGetCount: (raw) => lists.get(raw).length, CFArrayGetValueAtIndex: (raw, i) => lists.get(raw)[i],
      CFRelease() { throw new Error("manually released the JXA-owned window list"); },
    };
    const stdout = vm.runInNewContext(MACOS_UI_JXA, {
      $, ObjC: { import() {}, bindFunction() {}, unwrap: (x) => x,
        castRefToObject: (x) => {
          const list = lists.get(x);
          return list ? { count: list.length, objectAtIndex: (i) => list[i] } : x;
        } },
      Application: () => ({ applicationProcesses: { byName: () => process } }),
    });
    noEcho(stdout);
    return { code: 0, stdout };
  };
  const manager = new AppAutomationManager({ platform: "darwin", authorizeTool() {}, runProcess });
  const args = { application: "Fixture", computer_form: true, expected_process_id: 42, expected_process_generation: "proc:birth",
    expected_window_id: 22, expected_window_bounds: box, expected_element_bounds: field, selector: { role, identifier: "city" } };
  const run = (action = "set_value") => manager.operateApplication({ ...args, action, ...(action === "set_value" ? { value: marker } : {}) });
  const verify = () => manager.verifyApplicationValue({ ...args, value: marker });
  return { run, verify, state, manager, args };
}

test("native window observation uses bridge-owned arrays and binds only the target process", async () => {
  const { manager, args } = application();
  const result = await manager.inspectApplication({ application: args.application, include_window_state: true, include_process_id: true, include_geometry: true });
  assert.equal(result._machine_window_state_checked, true);
  assert.equal(result._machine_window?.id, args.expected_window_id);
  assert.equal(result._machine_window?.process_id, args.expected_process_id);
  assert.equal(result._machine_window?.process_generation, args.expected_process_generation);
});

test("ordinary AX dispatch and readback reject a lookalike in a replacement same-bounds window at the helper", async () => {
  const { args, manager, state } = application();
  const target = { ...args, computer_form: false, value: marker };
  const set = () => manager.operateApplication({ ...target, action: "set_value" });
  await set();
  assert.equal((await manager.verifyApplicationValue(target)).matched, true);
  state.otherWindow = true;
  await assert.rejects(set(), /target window changed/);
  await assert.rejects(manager.verifyApplicationValue(target), /window changed/);
  state.otherWindow = false;
  state.windowId = 23;
  await assert.rejects(set(), /target window changed/);
  await assert.rejects(manager.verifyApplicationValue(target), /window changed/);
  assert.equal(state.writes, 1);
});

test("AX compares the real string twice and fails on rollback, window, identity or process birth drift", async () => {
  for (const scenario of ["same", "rollback", "window", "birth", "pid", "field"]) {
    const { state, verify, run, manager } = application();
    assert.equal(manager.supportsComputerForm(), true);
    noEcho(await run());
    assert.equal(state.current, marker);
    state.sleep = () => {
      if (scenario === "rollback") state.current = "";
      if (scenario === "window") state.windowId++;
      if (scenario === "birth") state.birth = "other";
      if (scenario === "pid") state.pid++;
      if (scenario === "field") state.id = "other";
    };
    const result = await verify();
    noEcho(result);
    assert.equal(result.matched, scenario === "same");
    if (scenario === "same") assert.equal(state.reads, 2);
    assert.equal(state.writes, 1);
  }
});

test("AX refuses protected/secure, disabled or stale controls before writing", async () => {
  for (const overrides of [{ protected: true }, { subrole: "AXSecureTextField" }, { enabled: null },
    { enabled: false }, { settable: null }, { settable: false }, { windowId: 300 }, { birth: "stale" }, { id: "other" }]) {
    const { state, run } = application();
    Object.assign(state, overrides);
    await assert.rejects(run(), /outcome is unknown/);
    assert.equal(state.writes, 0);
  }
});

test("AX verifies check and uncheck, never presses again on rollback or a matching state", async () => {
  const { run, state } = application("AXCheckBox");
  assert.deepEqual((await run("check")).form_evidence, yes);
  assert.equal(state.current, 1);
  assert.equal((await run("check")).no_input_required, true);
  assert.equal(state.writes, 1);
  state.sleep = () => { state.current = 1; };
  const result = await run("uncheck");
  assert.equal(result.checked_after, true);
  assert.equal(result.form_evidence.matched, false);
  assert.equal(state.writes, 2);
});
