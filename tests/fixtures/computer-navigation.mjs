// Synthetic surfaces with their own success criteria. The production manager
// owns locating, snapshot retention, preflight, dispatch and postconditions.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ComputerUseManager } from "../../src/local/automation/computer-use.mjs";
import { applicationInputOutcomeUnknown } from "../../src/local/automation/computer-use-contracts.mjs";
import { BridgeError } from "../../src/local/core/errors.mjs";

const first = { name: "展开收藏", state: "enabled" };
const next = { name: "查看详情", state: "enabled" };
const initial = [
  ["alternate", first.name + "（旧版）"], ["open", first.name], ["other", next.name + "（副本）"],
  ...Array.from({ length: 57 }, (_, i) => ["item-" + i, "分组 " + (i + 1)]),
];
const url = "https://example.test/fixture";
const generation = "private-ax-identity";
const bounds = { x: 10, y: 20, width: 900, height: 800 };
const processIdentity = { _machine_process_id: 7101, _machine_process_generation: generation };

function applicationPanel(fault, reads) {
  const clicks = [];
  let shown = false;
  let finished = false;
  const window = () => ({
    id: fault === "drift" && clicks.length ? 42 : 41,
    bounds, process_id: 7101, process_generation: generation,
  });

  function items() {
    if (!shown) return initial;
    // Inserting ahead of the original nodes changes positional AX refs.
    const head = [["details", next.name]];
    if (fault === "duplicate") head.push(["decoy", next.name]);
    return [...head, ...initial];
  }

  const service = {
    visualPointCapability: () => ({ available: false, configured: false }),
    async inspectApplication(args) {
      reads.push("inspect");
      const limited = fault === "truncated" && shown;
      const nodes = items();
      const elements = nodes.slice(0, limited ? 2 : args.max_elements).map(([identifier, name], index) => ({
        identifier, index, name, role: "AXButton", title: "", description: "", subrole: "",
        enabled: true, visible: true, focused: false, sensitive: false,
        ...(args.include_geometry ? {
          window_screen_box: bounds,
          screen_box: { x: 30 + index % 5 * 160, y: 50 + Math.floor(index / 5) * 40, width: 144, height: 32 },
        } : {}),
      }));
      return {
        application: "Example", process_name: "Example", platform: "darwin", frontmost: true, menus_included: false,
        elements, truncated: elements.length < nodes.length,
        ...(args.include_process_id ? processIdentity : {}),
        ...(args.include_window_state ? { _machine_window_state_checked: true, _machine_window: window() } : {}),
      };
    },
    async inspectApplicationWindow() {
      reads.push("window");
      return { window: window(), ...processIdentity };
    },
    async operateApplication(args) {
      assert.equal(args.expected_process_generation, generation);
      assert.equal(args.expected_process_id, 7101);
      assert.equal(args.action, "click");
      const key = args.selector.identifier;
      assert.ok(items().some(([id]) => id === key));
      clicks.push(key);
      if (key === "details" && shown) finished = true;
      if (fault === "lost") throw applicationInputOutcomeUnknown("private dispatch detail");
      return { ok: true, matched: 1, selected_index: 0 };
    },
  };
  return {
    service, reveal() { if (fault !== "never") shown = true; },
    state: () => ({ clicks: clicks.slice(), finished }),
  };
}

// The browser is real; the authenticated extension/broker transport is not.
// Load the packaged renderer on a fixed in-memory page. The promise gates
// asynchronous insertion so the first post-capture always sees a pending panel.
async function browserPanel(page, fault, reads) {
  const source = await readFile(new URL("../../browser-extension/page-automation.js", import.meta.url), "utf8");
  const buttons = initial.map(([id, name]) => '<button id="' + id + '">' + name + '</button>').join("");
  const html = '<!doctype html><title>Example</title><main>' + buttons + '</main><output></output>' +
    '<script>const clicks=[]; const pending=Promise.withResolvers();' +
    'document.addEventListener("click", async event => {' +
    '  const key=event.target.id; clicks.push(key);' +
    '  if(key==="open"){await pending.promise; showDetails();}' +
    '  if(key==="details")document.querySelector("output").value="已打开";' +
    '}); function showDetails(){const btn=document.createElement("button");' +
    'btn.id="details";btn.textContent="查看详情";document.querySelector("main").prepend(btn)}' +
    '</script><script>' + source + '</script>';
  await page.setContent(html);
  async function read(expression) {
    const result = await page.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!result.exceptionDetails, "fixed local renderer operation failed");
    return result.result.value;
  }
  const archived = [];
  async function state() {
    const result = await read('({clicks,finished:document.querySelector("output").value==="已打开"})');
    return { clicks: [...archived, ...result.clicks], finished: result.finished };
  }
  const service = {
    async observeComputer(args) {
      reads.push("inspect");
      const options = { maxElements: args.max_elements, focusQuery: args.focus_query };
      const frame = await read("__machineBridgePageAutomation.inspect(" + JSON.stringify(options) + ")");
      assert.equal(frame.document.url, url);
      const epoch = frame.document.epoch;
      const semantic = {
        tab_id: 41, title: "Example", url, frames: [{ frame_id: 0, ...frame }], frames_truncated: false,
        total_elements: frame.elements.length, max_elements: args.max_elements,
      };
      return {
        tab_id: 41, title: "Example", url, semantic, document_epoch: epoch, imageContent: [],
        capture: { atomic: false, navigation_coherent: true, semantic_epoch: epoch, cdp: false, screenshot_source: "none" },
      };
    },
    async listTabs() {
      reads.push("tabs");
      return { tabs: [{ id: 41, url, title: "Example" }] };
    },
    async documentState() {
      reads.push("document");
      const current = await read("__machineBridgePageAutomation.documentState()");
      return { tab_id: 41, url: current.url, document_url: current.url, document_epoch: current.epoch, ready_state: current.ready_state };
    },
    async wait({ selector, state: expected }) {
      reads.push("wait");
      const payload = { selector, state: expected };
      const result = await read("__machineBridgePageAutomation.checkWait(" + JSON.stringify(payload) + ")");
      return { ok: result.matched, tab_id: 41 };
    },
    async act(args) {
      assert.deepEqual([args.tab_id, args.frame_id, args.input_mode, args.action], [41, 0, "dom", "click"]);
      assert.ok(args.expected_ref_identity?.id);
      const payload = { selector: args.selector, action: "click", elementTimeoutMs: 2000, expectedIdentity: args.expected_ref_identity };
      const result = await read("__machineBridgePageAutomation.action(" + JSON.stringify(payload) + ")");
      if (fault === "lost") {
        throw new BridgeError("unavailable", "private dispatch detail", { details: { effect_settlement: "unknown" } });
      }
      return { ok: result.ok, tab_id: 41, url, title: "Example", input_mode: result.input_mode };
    },
  };
  return {
    service, state,
    async reveal(external) {
      if (fault === "drift") {
        // Same URL and controls, but a different document and renderer epoch.
        archived.push(...(await state()).clicks);
        await page.setContent(html);
        await read("showDetails()");
      } else if (external) await read("showDetails()");
      else await read("pending.resolve()");
    },
  };
}

export async function navigationTask({ page, fault } = {}) {
  const reads = [];
  const calls = [];
  const panel = page ? await browserPanel(page, fault, reads) : applicationPanel(fault, reads);
  const surface = page ? "browser" : "application";
  let clock = 1000;
  let sequence = 0;
  let dispatched = false;
  let revealing = false;
  const action = page ? "act" : "operateApplication";
  const adapter = {
    ...panel.service,
    async [action](args) {
      dispatched = true;
      return panel.service[action](args);
    },
  };
  const manager = new ComputerUseManager({
    authorizeTool() {},
    ...(page ? { browserBridgeManager: adapter } : { appAutomationManager: adapter }),
    createId: () => "cu_navigation" + (++sequence),
    now: () => clock,
    async sleep(ms) {
      clock += fault === "timeout" ? 5000 : ms;
      if (dispatched && !revealing) {
        revealing = true;
        await panel.reveal(false);
      }
    },
    throwIfCancelled() {
      if (fault === "cancel" && dispatched) throw new BridgeError("cancelled", "private dispatch detail");
    },
  });

  async function observe(params) {
    calls.push("observe");
    return manager.observe({
      surface, ...(page ? { tab_id: 41 } : { application: "Example" }),
      include_screenshot: false, ...params,
    });
  }
  async function click({ snapshot_id, ref }, expectNext = false) {
    calls.push("act");
    return manager.act({
      surface, snapshot_id, target: { ref }, action: "click", post_screenshot: "never", post_observation_detail: "summary",
      ...(page ? { input_mode: "dom" } : {}),
      ...(expectNext ? { expect: { locate: next }, verify_timeout_seconds: 2 } : {}),
    });
  }

  async function open(verified = true) {
    const start = await observe({ ...(verified ? { view: "compact" } : {}), locate: first });
    assert.equal(start.locate.status, "unique");
    const target = { snapshot_id: start.snapshot_id, ref: start.locate.ref };
    const result = await click(target, verified);
    assert.deepEqual(await panel.state(), { clicks: ["open"], finished: false });
    return { start, target, result };
  }

  async function complete(verified) {
    const { start, result } = await open(verified);
    assert.equal(result.dispatch_status, "completed");
    const receipts = [start, result];
    let target;
    if (verified) {
      assert.equal(result.effect_status, "confirmed");
      assert.equal(result.verification.reason, "locate_unique");
      assert.equal(result.verification.matched, true);
      assert.equal(result.next_target.snapshot_id, result.post_snapshot_id);
      target = result.next_target;
    } else {
      const found = await observe({ locate: { ...next, wait_ms: 2000 } });
      assert.equal(found.locate.status, "unique");
      receipts.push(found);
      target = { snapshot_id: found.snapshot_id, ref: found.locate.ref };
    }
    assert.ok(revealing, "async panel was not awaited");
    const done = await click(target);
    assert.equal(done.dispatch_status, "completed");
    assert.deepEqual(await panel.state(), { clicks: ["open", "details"], finished: true });
    receipts.push(done);
    return {
      calls: calls.length, reads: reads.length, inspections: reads.filter(name => name === "inspect").length,
      resultBytes: receipts.reduce((total, result) => total + Buffer.byteLength(JSON.stringify(result)), 0),
    };
  }
  return { observe, click, open, complete, state: panel.state, reveal: () => panel.reveal(true) };
}

export async function compareViews(page) {
  const task = await navigationTask({ page });
  const baseline = await task.observe({ view: "compact" });
  await task.reveal();
  const full = await task.observe({ view: "full" });
  const compact = await task.observe({ view: "compact" });
  const changes = await task.observe({ view: "changes", since_snapshot_id: baseline.snapshot_id });
  assert.equal(compact.coverage.complete, true);
  assert.equal(changes.changes.complete, true);
  assert.equal(changes.changes.added_count, 1);
  const found = changes.controls.filter(item => item.change === "added");
  assert.deepEqual(found.map(item => item.name), [next.name]);
  const elements = page ? full.semantic.frames[0].elements : full.semantic.elements;
  assert.equal(elements.length, initial.length + 1);
  assert.equal(compact.controls.length, elements.length);
  await task.click({ snapshot_id: changes.snapshot_id, ref: found[0].ref });
  assert.deepEqual(await task.state(), { clicks: ["details"], finished: true });
  return { full, compact, changes };
}

export async function computerNavigationOutputSamples() {
  const { compact, changes } = await compareViews();
  const { start, result } = await (await navigationTask()).open();
  const failed = await (await navigationTask({ fault: "duplicate" })).open();
  assert.equal(result.verification.reason, "locate_unique");
  assert.equal(failed.result.verification.reason, "locate_ambiguous");
  return [
    ["computer_observe", compact], ["computer_observe", changes], ["computer_observe", start],
    ["computer_act", result], ["computer_act", failed.result],
  ];
}
