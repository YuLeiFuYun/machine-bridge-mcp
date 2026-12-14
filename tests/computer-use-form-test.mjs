import assert from "node:assert/strict";
import { test } from "node:test";
import { BridgeError } from "../src/local/core/errors.mjs";
import { appSnapshot, appStub, browserSnapshot, browserStub, managerWith } from "./fixtures/computer-use/common.mjs";

const value = "private-fixture-文档😀";
const evidence = { supported: true, matched: true, stable: true };
const text = (index) => ({ ref: "e" + index, action: "fill", value });
const defaults = [text(1), { ref: "e2", action: "check" }];
const sample = () => {
  const page = browserSnapshot("https://example.test/form", "e1", "doc-form");
  const frame = page.frames[0];
  frame.frame_id = 0;
  frame.elements = Array.from({ length: 6 }, (_, i) => ({
    ...frame.elements[0], ref: "e" + (i + 1), id: "input-" + i, tag: "input",
    name: "Control " + i, type: i === 1 ? "checkbox" : "text", role: i === 1 ? "checkbox" : "textbox",
    editable: i !== 1, checked: i === 1 ? false : null, sensitive: false,
  }));
  page.total_elements = frame.elements.length;
  return page;
};

async function setup({ page = sample(), onWrite, now, throwIfCancelled } = {}) {
  const calls = [];
  const writes = [];
  const browser = browserStub({ inspectQueue: Array(40).fill(page), calls });
  browser.supportsComputerForm = async () => true;
  browser.verifyComputerFormField = async (args) => {
    calls.push({ kind: "readback", args });
    return evidence;
  };
  browser.act = async (args) => {
    writes.push(args);
    const recipient = page.frames[0].elements.find((item) => item.ref === args.selector.ref);
    if (recipient && args.action !== "fill") recipient.checked = args.action === "check";
    const result = { ok: true, tab_id: 41, form_evidence: evidence, title: value, url: value };
    return onWrite ? onWrite({ result, page, args, writes }) : result;
  };
  const manager = managerWith({ browser, now, throwIfCancelled });
  const observed = await manager.observe({ surface: "browser", tab_id: 41, include_screenshot: false });
  const run = (args = {}) => manager.act({
    surface: "browser", snapshot_id: observed.snapshot_id, action: "form", fields: defaults, ...args,
  });
  return { manager, browser, calls, page, observed, writes, run };
}

function stopped(result, expectedCount, reason) {
  assert.equal(result.status, "stopped");
  assert.equal(result.completed_count, expectedCount);
  assert.equal(result.effect_status, "unknown");
  assert.equal(result.post_snapshot_id, null);
  assert.equal(result.stop_reason, reason);
  assert.equal(result.retry_guidance.same_action_retry_allowed, false);
  assert.equal(result.retry_guidance.next_step, "computer_observe");
  assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
}

test("default preview is read-only; one explicit call can apply six guarded fields", async () => {
  const { manager, calls, writes, observed, run } = await setup();
  const fields = [...defaults, text(3), text(4), text(5), text(6)];
  const preview = await run({ fields });
  assert.equal(preview.status, "preview");
  assert.equal(preview.dispatch_status, "not_started");
  assert.equal(preview.completed_count, 0);
  assert.equal(preview.steps.length, 6);
  assert.equal(writes.length, 0);
  assert.deepEqual([...manager.snapshots.items.keys()], [observed.snapshot_id]);
  assert.doesNotMatch(JSON.stringify(preview), /private-fixture/);
  const result = await run({ mode: "apply", fields });
  assert.equal(result.status, "completed");
  assert.equal(result.dispatch_status, "completed");
  assert.equal(result.effect_status, "confirmed");
  assert.equal(result.completed_count, 6);
  assert.deepEqual(result.steps.map((step) => step.ref), fields.map((field) => field.ref));
  assert.deepEqual([...manager.snapshots.items.keys()], [result.post_snapshot_id]);
  assert.equal(writes.length, 6);
  const readbacks = calls.filter(({ kind }) => kind === "readback");
  assert.deepEqual(readbacks.map(({ args }) => args.selector.ref), ["e1", "e3", "e4", "e5"]);
  for (const call of writes) {
    assert.equal(call.input_mode, "dom");
    assert.equal(call.computer_form, true);
    assert.equal(call.tab_id, 41);
    assert.equal(call.frame_id, 0);
    assert.equal(call.expected_tab_url, "https://example.test/form");
    assert.equal(call.expected_frame_url, "https://example.test/form");
    assert.equal(call.expected_document_epoch, "doc-form");
    assert.equal(call.expected_frame_epoch, "doc-form");
    assert.equal(call.expected_ref_identity.sensitive, false);
    assert.equal(call.wait_for, "none");
  }
  for (const { args } of calls.filter((entry) => entry.kind === "observe")) {
    assert.equal(args.include_screenshot, false);
    assert.equal(args.include_values, false);
  }
  assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
  assert(Buffer.byteLength(JSON.stringify(result)) < 2048);
  await assert.rejects(run({ mode: "apply" }), { code: "conflict" });
  assert.equal(writes.length, 6);
});

test("all fields, mode and options are checked before any write", async () => {
  const { run, writes, calls } = await setup();
  for (const fields of [
    [], Array(7).fill(text(1)), [text(1), text(1)], [null], [text(1), { ref: "e2", action: "click" }],
    [{ ref: "e1", action: "fill" }], [{ ...text(1), value: [] }], [{ ...text(1), value: "x".repeat(4001) }],
    [{ ...text(1), value_resource: "test" }], [{ ...text(1), action: "set_value" }], [{ ...text(1), action: "submit" }],
    [{ ...text(1), script: value }], [{ ...text(1), key: "Enter" }], [{ ...defaults[1], value: "" }],
  ]) await assert.rejects(run({ mode: "apply", fields }), { code: "invalid_request" });
  for (const extra of [{ mode: null }, { mode: ["apply"] }, { target: { ref: "e1" } }, { action: "click" },
    { url: "https://example.test" }, { expect: {} }, { input_mode: "dom" }, { value_resource: "test" }]) {
    await assert.rejects(run(extra), { code: "invalid_request" });
  }
  assert.equal(calls.length, 1);
  assert.equal(writes.length, 0);
});

test("fresh all-field checks catch sensitivity, disabled siblings and unsupported backends", async () => {
  const { run, browser, writes, page } = await setup();
  browser.supportsComputerForm = async () => false;
  await assert.rejects(run({ mode: "apply" }), { code: "unavailable" });
  browser.supportsComputerForm = async () => true;
  const verify = browser.verifyComputerFormField;
  browser.verifyComputerFormField = undefined;
  await assert.rejects(run({ mode: "apply" }), { code: "unavailable" });
  browser.verifyComputerFormField = verify;
  assert.equal((await run()).status, "preview");
  const checkbox = page.frames[0].elements[1];
  for (const change of [{ sensitive: true }, { enabled: false }, { visible: false }, { type: "hidden" }]) {
    page.frames[0].elements[1] = { ...checkbox, ...change };
    const result = await run({ mode: "apply" });
    stopped(result, 0, "target_changed");
    assert.equal(result.dispatch_status, "not_started");
  }
  assert.equal(writes.length, 0);
});

test("browser plans reject non-native text controls, unverified sensitivity and cross-origin targets", async () => {
  for (const change of [{ type: "password" }, { sensitive: null }, { editable: false }, { tag: "div" }, { url: "https://other.example/" }]) {
    const page = sample();
    if (change.url) page.frames[0].document.url = change.url;
    else Object.assign(page.frames[0].elements[0], change);
    const { run, writes } = await setup({ page });
    await assert.rejects(run({ mode: "apply" }));
    assert.equal(writes.length, 0);
  }
});

test("a lost or negative second result preserves the verified prefix and stops before field three", async () => {
  for (const [response, reason] of [
    [null, "dispatch_unknown"], [{}, "effect_unknown"], [{ ...evidence, stable: false }, "effect_unknown"],
    [{ ...evidence, matched: false }, "effect_not_observed"], ["throw", "dispatch_unknown"],
  ]) {
    const { run, writes, manager } = await setup({ onWrite({ result, writes }) {
      if (writes.length !== 2) return result;
      if (response === "throw") throw new BridgeError("network_error", value, { details: { effect_settlement: "unknown" } });
      return response ? { ...result, form_evidence: response } : null;
    } });
    const result = await run({ mode: "apply", fields: [...defaults, text(3)] });
    stopped(result, 1, reason);
    assert.equal(result.dispatch_status, "unknown");
    assert.equal(result.steps.length, 2);
    assert.equal(result.steps[0].effect_status, "confirmed");
    assert.equal(writes.length, 2);
    assert.equal(manager.snapshots.items.size, 0);
    await assert.rejects(run(), { code: "conflict" });
  }
});

test("a document switch or recipient replacement invalidates the remaining plan", async () => {
  for (const drift of ["epoch", "label", "recipient"]) {
    const { run, writes } = await setup({ onWrite({ result, page }) {
      const frame = page.frames[0];
      if (drift === "epoch") frame.document.epoch = "doc-new";
      if (drift === "label") frame.elements[0].name = "Replacement";
      if (drift === "recipient") frame.elements[1].ref = "new-ref";
      return result;
    } });
    const result = await run({ mode: "apply" });
    stopped(result, drift === "recipient" ? 1 : 0, "target_changed");
    assert.equal(writes.length, 1);
  }
});

test("an earlier field lost during the last input cannot remain confirmed", async () => {
  const { calls, run, writes } = await setup({ onWrite({ page, result, writes }) {
    if (writes.length === 2) page.frames[0].elements[0].ref = "different-field";
    return result;
  } });
  const result = await run({ mode: "apply" });
  stopped(result, 1, "target_changed");
  assert.deepEqual(result.steps.map((step) => step.effect_status), ["unknown", "confirmed"]);
  assert.deepEqual(result.steps.map((step) => step.dispatch_status), ["completed", "completed"]);
  assert.equal(calls.filter(({ kind }) => kind === "readback").length, 0);
  assert.equal(writes.length, 2);
});

test("an interrupted final pass never keeps stale confirmations for pending fields", async () => {
  const { writes, run } = await setup({ onWrite({ page, result, writes }) {
    if (writes.length === 3) {
      const controls = page.frames[0].elements;
      controls[0].name = "Replacement";
      controls[1].checked = false;
    }
    return result;
  } });
  const result = await run({ mode: "apply", fields: [...defaults, text(3)] });
  stopped(result, 1, "target_changed");
  assert.deepEqual(result.steps.map((step) => step.effect_status), ["unknown", "unknown", "confirmed"]);
  assert.equal(writes.length, 3);
});

test("final browser readback catches overwritten text without repeating input", async () => {
  for (const mode of ["changed", "unknown", "timeout"]) {
    const { browser, writes, run } = await setup();
    browser.verifyComputerFormField = async (args) => {
      assert.equal(args.expected_tab_url, "https://example.test/form");
      assert.equal(args.expected_document_epoch, "doc-form");
      assert.equal(args.expected_frame_epoch, "doc-form");
      assert.equal(args.selector.ref, "e1");
      if (mode === "timeout") throw new BridgeError("timeout", value);
      return mode === "unknown" ? { supported: false } : { ...evidence, matched: false };
    };
    const result = await run({ mode: "apply" });
    stopped(result, 1, mode === "timeout" ? "timeout" : "prior_effect_" + mode);
    assert.equal(result.steps[1].effect_status, "confirmed");
    assert.equal(writes.length, 2);
  }
});

test("located refs support a guarded field without exposing the lookup or the value", async () => {
  const { manager, writes } = await setup();
  const located = await manager.observe({ surface: "browser", tab_id: 41, include_screenshot: false,
    locate: { role: "textbox", name: "Control 0" } });
  assert.equal(located.locate.status, "unique");
  const result = await manager.act({
    surface: "browser", snapshot_id: located.snapshot_id, action: "form", mode: "apply",
    fields: [{ ref: located.locate.ref, action: "fill", value }],
  });
  assert.equal(result.status, "completed");
  assert.equal(writes.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /private-fixture|Control/);
});

test("two concurrent plans cannot share even the first handoff", async () => {
  const { run, writes } = await setup();
  const outcomes = await Promise.all([run({ mode: "apply" }), run({ mode: "apply" })]);
  assert.deepEqual(outcomes.map((result) => result.status).sort(), ["completed", "stopped"]);
  assert.equal(writes.length, 2);
});

test("a shared deadline bounds all fields and cancellation never triggers recovery input", async () => {
  for (const reason of ["cancelled", "timeout"]) {
    let cancel = false;
    let clock = 0;
    const { run, writes } = await setup({
      now: () => clock,
      throwIfCancelled() { if (cancel) throw new BridgeError("cancelled", value); },
      onWrite({ result }) {
        if (reason === "cancelled") cancel = true;
        else clock += 3000;
        return result;
      },
    });
    const result = await run({ mode: "apply", timeout_seconds: 3 });
    stopped(result, 0, reason);
    assert.equal(result.steps[0].dispatch_status, "completed");
    assert.equal(writes.length, 1);
  }
});

async function applicationSetup({ unstable = false, changeWindow = false } = {}) {
  const page = appSnapshot(true, false);
  const bounds = { x: 5, y: 10, width: 460, height: 200 };
  const window = { id: 71, bounds };
  page.elements[0] = {
    ...page.elements[0], role: "AXTextField", window_screen_box: bounds, screen_box: { x: 30, y: 24, width: 160, height: 22 },
  };
  page.elements.push({
    ...page.elements[0], role: "AXCheckBox", name: "Alerts", identifier: "alerts", checked: false, index: 1,
    screen_box: { x: 30, y: 64, width: 20, height: 20 },
  });
  const calls = [];
  const applications = appStub({
    inspectQueue: [page], repeatLastInspect: true, windowStateResults: [{ window }], calls,
    verifyApplicationValueResult: { ...evidence, stable: !unstable },
  });
  applications.supportsComputerForm = () => true;
  applications.operateApplication = async (args) => {
    calls.push({ kind: "operate", args });
    if (args.action === "check") page.elements[1].checked = true;
    if (changeWindow) window.id = 72;
    return { ok: true, form_evidence: evidence };
  };
  const manager = managerWith({ applications });
  const observed = await manager.observe({ surface: "application", application: "Notes", include_screenshot: false });
  const refFor = (id) => observed.semantic.elements.find((item) => item.identifier === id).ref;
  const run = (mode) => manager.act({
    surface: "application", snapshot_id: observed.snapshot_id, action: "form", mode,
    fields: [{ ref: refFor("editor"), action: "set_value", value }, { ref: refFor("alerts"), action: "check" }],
  });
  return { run, calls, applications };
}

test("AX form verification is process-, window- and control-bound and never returns the field value", async () => {
  const { run, calls } = await applicationSetup();
  assert.equal((await run("preview")).status, "preview");
  const result = await run("apply");
  assert.equal(result.status, "completed");
  assert.equal(result.completed_count, 2);
  const requests = calls.filter(({ kind }) => kind === "operate" || kind === "verify-value");
  assert.deepEqual(requests.map(({ kind }) => kind), ["operate", "verify-value", "operate", "verify-value"]);
  for (const { args } of requests) {
    assert.equal(args.computer_form, true);
    assert.equal(args.expected_window_id, 71);
    assert.equal(args.expected_window_bounds.width, 460);
    assert(args.expected_element_bounds.width > 0);
    assert.equal(args.expected_process_id, 7001);
    assert.equal(args.expected_process_generation, "gen-7001");
    assert.deepEqual(args.selector, args.action === "check"
      ? { identifier: "alerts", role: "AXCheckBox" } : { identifier: "editor", role: "AXTextField" });
  }
  assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
});

test("a later AX edit invalidating an earlier field never triggers re-entry", async () => {
  for (const mode of ["changed", "unknown", "cancelled"]) {
    const { run, calls, applications } = await applicationSetup();
    let probes = 0;
    applications.verifyApplicationValue = async () => {
      if (++probes === 1) return evidence;
      if (mode === "cancelled") throw new BridgeError("cancelled", value);
      return mode === "unknown" ? {} : { ...evidence, matched: false };
    };
    const result = await run("apply");
    stopped(result, 1, mode === "cancelled" ? mode : "prior_effect_" + mode);
    assert.equal(result.steps[1].effect_status, "confirmed");
    assert.equal(calls.filter((entry) => entry.kind === "operate").length, 2);
    assert.equal(probes, 2);
  }
});

test("AX unstable value or replaced window stops without touching another field", async () => {
  for (const changeWindow of [false, true]) {
    const { run, calls } = await applicationSetup({ changeWindow, unstable: !changeWindow });
    const result = await run("apply");
    stopped(result, 0, changeWindow ? "target_changed" : "effect_unknown");
    assert.equal(calls.filter((entry) => entry.kind === "operate").length, 1);
    assert.equal(calls.filter((entry) => entry.kind === "verify-value").length, changeWindow ? 0 : 1);
  }
});
