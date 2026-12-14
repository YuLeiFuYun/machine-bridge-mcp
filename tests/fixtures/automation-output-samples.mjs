// Offline only. Real extension dispatch and service projections run against synthetic
// tab, renderer and native-process responses. No browser connection or app discovery.
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { AppAutomationManager } from "../../src/local/automation/app-automation.mjs";
import { BrowserOperationService } from "../../src/local/automation/browser-operation-service.mjs";
import { browserRequestResponseError, browserRequestTransportError } from "../../src/local/automation/browser-extension-protocol.mjs";
import { publicError } from "../../src/local/core/errors.mjs";
import { toolResult } from "../../src/local/runtime/observability.mjs";
import { textToolResult } from "../../src/worker/mcp/jsonrpc.ts";
import { appSnapshot, appStub, browserSnapshot, browserStub, managerWith, PNG_A_BASE64 } from "./computer-use/common.mjs";
import { computerUseModelOutputSamples } from "./model-acceptance/desktop.mjs";
import { computerNavigationOutputSamples } from "./computer-navigation.mjs";
import { computerRowOutputSamples } from "./computer-row-samples.mjs";

const url = "https://example.test/";
const tab = { id: 41, windowId: 7, title: "Example", url, active: true, status: "complete" };
const selector = { ref: "e1" };
const element = { ref: "e1", role: "textbox", name: "Example" };
const serialize = (value) => JSON.parse(JSON.stringify(value));

async function browserFixture() {
  const context = vm.createContext({
    performance, TextEncoder, URL, crypto: webcrypto,
    __machineBridgeDevtoolsSession: { async run(_tab, callback) { return callback({ send: async () => ({}) }); } },
    chrome: {
      tabs: {
        async get() { return tab; }, async query() { return [tab]; }, async create() { return tab; },
        async update() { return tab; }, async reload() {}, async remove() {},
        async captureVisibleTab() { return "data:image/png;base64," + PNG_A_BASE64; },
      },
      windows: { async update() {} },
      scripting: { async executeScript({ files, args }) {
        if (files) return [];
        const [method] = args;
        if (typeof method === "number") return [{ result: { source: "x", bytes: 1, truncated: true } }];
        if (method === "inspect") return [{ result: { document: { url }, elements: [element], truncated: true } }];
        // Match the page-automation result envelopes without touching an actual DOM.
        const result = new Map([
          ["action", { ok: true, element, input_mode: "dom" }],
          ["fillForm", { ok: true, fields: [], submitted: false, values_exposed: false }],
          ["uploadFiles", { ok: true, file_count: 1, element, values_exposed: false }],
        ]).get(method);
        assert(result, "missing offline renderer projection for " + method);
        return [{ result: { protocol: "machine_bridge_page_mutation_v1", ok: true, result } }];
      } },
    },
  });
  for (const file of ["browser-operation-contract", "devtools-observation", "browser-computer-actions", "browser-computer-observation", "browser-operations"]) {
    const source = await readFile(new URL("../../browser-extension/" + file + ".js", import.meta.url), "utf8");
    vm.runInContext(source, context, { filename: file });
  }
  return new BrowserOperationService({
    authorizeTool() {}, bridgeStatus: () => ({ extensionGeneration: 1 }),
    readResourceBinary: () => ({ path: "sample.txt", buffer: Buffer.from("sample") }),
    async request(method, params) {
      const result = await context.__machineBridgeBrowserOperations.dispatch(method, serialize(params), { timeoutMs: 1000 });
      return serialize(result);
    },
  });
}

function applicationFixture() {
  const base = { code: 0, stdout: "", stderr: "", stdout_truncated_bytes: 0, stderr_truncated_bytes: 0 };
  return new AppAutomationManager({
    platform: "darwin", home: "/synthetic", backgroundVisualBackend: "disabled", authorizeTool() {},
    async runProcess(cmd, _argv, _timeout, _failure, _limit, _context, _cwd, stdin) {
      if (cmd === "open") return { ...base };
      assert.equal(cmd, "osascript");
      const { operation, action, includeMenus } = JSON.parse(stdin);
      const result = operation === "inspect"
        ? { process_id: 7001, frontmost: true, elements: [], truncated: true, menus_included: includeMenus }
        : { ok: true, matched: 1, ...(action === "activate" ? {} : { selected_index: 0, element: { role: "AXButton" } }) };
      return { ...base, stdout: JSON.stringify(result) };
    },
  });
}

async function computerSamples(record) {
  for (const outcome of ["completed", "unknown", "post_unavailable"]) {
    const snapshot = browserSnapshot(url, "e1");
    const manager = managerWith({ browser: browserStub({
      inspectQueue: outcome === "post_unavailable" ? [snapshot] : [snapshot, structuredClone(snapshot)],
      actError: outcome === "unknown" ? browserRequestTransportError({
        pending: { method: "action", dispatchAttempted: true }, code: "unavailable", fallback: "disconnected",
      }) : null,
    }) });
    const observed = record("computer_observe", await manager.observe({
      surface: "browser", include_screenshot: outcome === "completed", include_marks: outcome === "completed",
    }));
    if (outcome === "completed") assert.equal(typeof observed.set_of_marks_omitted_reason, "string");
    const acted = record("computer_act", await manager.act({
      surface: "browser", action: "click", snapshot_id: observed.snapshot_id, target: selector,
      input_mode: "dom", post_screenshot: "never",
    }));
    if (outcome === "unknown") assert.equal(acted.dispatch_status, "unknown");
    if (outcome === "post_unavailable") assert.equal(acted.post_observation, null);
  }
  const alignedSnapshot = browserSnapshot(url, "e1");
  alignedSnapshot.frames[0].frame_id = 0;
  const marksManager = managerWith({ browser: browserStub({ inspectQueue: [alignedSnapshot], enhanced: true }) });
  const withMarks = record("computer_observe", await marksManager.observe({
    surface: "browser", tab_id: 41, include_screenshot: true, include_marks: true,
  }));
  assert.equal(withMarks.set_of_marks[0].ref, "e1");
  assert.match(withMarks.set_of_marks_svg, /<svg/u);
  const manager = managerWith({ applications: appStub({
    inspectQueue: [appSnapshot(false, false), appSnapshot(false, false), appSnapshot(true, true)], repeatLastInspect: true,
  }) });
  const observed = record("computer_observe", await manager.observe({
    surface: "application", application: "Notes", include_screenshot: false,
  }));
  record("computer_act", await manager.act({
    surface: "application", action: "focus", snapshot_id: observed.snapshot_id, target: { ref: "a0" }, post_screenshot: "never",
  }));
}

export async function automationOutputSamples() {
  const successes = new Map();
  const errors = [];
  function record(name, result) {
    const local = serialize(toolResult(result));
    const remote = serialize(textToolResult(result));
    assert.deepEqual(local.structuredContent, remote.structuredContent, name + " projection drift");
    assert.equal(local.isError, false);
    assert.equal(remote.isError, false);
    const value = local.structuredContent;
    assert(value && !Array.isArray(value) && typeof value === "object", name + " missing structured projection");
    if (!successes.has(name)) successes.set(name, []);
    successes.get(name).push(value);
    return value;
  }
  const browser = await browserFixture();
  const target = { tab_id: tab.id };
  record("browser_list_tabs", await browser.listTabs());
  for (const action of ["new", "activate", "close"]) {
    record("browser_manage_tabs", await browser.manageTabs(action === "new" ? { action, url } : { action, ...target }));
  }
  record("browser_wait", await browser.wait({ ...target, url_contains: "example" }));
  record("browser_get_source", await browser.getSource({ ...target, max_bytes: 1 }));
  record("browser_inspect_page", await browser.inspectPage({ ...target, all_frames: false }));
  record("browser_action", await browser.act({ ...target, action: "reload", wait_for: "none" }));
  record("browser_action", await browser.act({ ...target, selector, action: "click", wait_for: "none", input_mode: "dom" }));
  record("browser_fill_form", await browser.fillForm({ ...target, fields: [{ selector, value: "example", action: "fill" }], wait_for: "none" }));
  record("browser_upload_files", await browser.uploadFiles({ ...target, selector, resources: ["sample"] }));
  record("browser_screenshot", await browser.screenshot({ ...target, format: "png", allow_tab_switch: false }));
  record("browser_network_log", await browser.networkLog({ ...target, clear: true, wait_ms: 0 }));
  const app = applicationFixture();
  const application = "Notes";
  record("open_local_application", await app.openApplication({ application }));
  record("inspect_local_application", await app.inspectApplication({ application }));
  record("operate_local_application", await app.operateApplication({ application, action: "activate" }));
  record("operate_local_application", await app.operateApplication({ application, action: "focus", selector: { role: "AXButton" } }));
  await computerSamples(record);
  for (const [name, result] of await computerUseModelOutputSamples()) record(name, result);
  for (const [name, result] of await computerNavigationOutputSamples()) record(name, result);
  for (const [name, result] of await computerRowOutputSamples()) record(name, result);
  const pending = { method: "manage_tabs", activation: true, dispatchAttempted: true };
  for (const error of [
    browserRequestResponseError("activation failed", pending, { phase: "activated", settlement: "unknown" }),
    browserRequestResponseError("verification failed", pending, { phase: "focused", settlement: "applied" }),
    browserRequestTransportError({ pending, code: "unavailable", fallback: "disconnected" }),
  ]) {
    assert.equal(error.retryable, false);
    const value = publicError(error);
    errors.push(toolResult(value, true), textToolResult(value, true));
  }
  assert.equal(successes.size, 15);
  return { successes, errors };
}
