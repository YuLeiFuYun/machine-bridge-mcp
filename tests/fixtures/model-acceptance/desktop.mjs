// A stateful, offline service boundary. The manager, capture, preflight,
// locator, action planning, snapshot claims and verification are production code.
import assert from "node:assert/strict";
import { ComputerUseManager } from "../../../src/local/automation/computer-use.mjs";
import { BridgeError } from "../../../src/local/core/errors.mjs";

const url = "https://example.test/preferences";
const app = "Example";
const bounds = { x: 10, y: 20, width: 560, height: 400 };
const names = ["城市", "街道", "使用别名", "地区", "语言", "备注"];
const inputs = ["城市样本-17", "街道样本-48", true, "地区样本-80", "语言样本-82", "备注样本-39"];
const generation = "synthetic-generation-3";
const appIdentity = { _machine_process_id: 7001, _machine_process_generation: generation };

export function assertPrivateReceipt(receipt) {
  const text = JSON.stringify(receipt);
  for (const value of [...inputs.filter(item => typeof item === "string"), generation, "private-adapter-detail"]) {
    assert.doesNotMatch(text, new RegExp(RegExp.escape(value), "u"), "form receipt exposed a value or private backend evidence");
  }
  assert.doesNotMatch(text, /"type"\s*:\s*"image"/u, "unexpected form screenshot");
}

export function desktop(surface, fault = "", count = 3) {
  const web = surface === "browser";
  const values = inputs.slice(0, count);
  const controls = [...names.slice(0, count), "备用城市"].map((name, index) => ({
    name: index === count && fault === "same-name" ? names[0] : name,
    key: "field-" + index, ref: "e" + (index + 1), index,
    value: index === 2 ? false : "",
  }));
  const writes = [];
  const readbacks = [];
  const calls = [];
  let captures = 0;
  let clock = 1000;
  let sequence = 0;
  const changed = () => writes.length > 0;
  const epoch = () => changed() && fault === "document" ? "doc-replaced" : "doc-initial";
  const window = () => ({
    id: changed() && fault === "window" ? 902 : 901,
    bounds: { ...bounds }, process_id: 7001, process_generation: generation,
  });
  function elements(geometry = true) {
    const ordered = changed() && fault === "reorder" ? controls.toReversed() : controls;
    return ordered.filter(c => !(fault === "delayed" && captures < 2 && c.index === 0)).map((c, index) => {
      const toggle = c.index === 2;
      const box = { x: 60, y: 60 + c.index * 55, width: 120, height: 28 };
      const common = {
        name: c.name, enabled: true, focused: false, sensitive: false,
        ...(toggle ? { checked: c.value } : {}),
      };
      if (web) return {
        ...common, ref: c.ref, id: c.key, tag: "input", type: toggle ? "checkbox" : "text",
        role: toggle ? "checkbox" : "textbox", editable: !toggle, visible: true,
        in_shadow_dom: false, bounding_box: box,
      };
      return {
        ...common, index, identifier: c.key, subrole: "", role: toggle ? "AXCheckBox" : "AXTextField",
        title: "", description: "",
        ...(geometry ? { screen_box: box, window_screen_box: { ...bounds } } : {}),
      };
    });
  }

  function find(selector) {
    const item = controls.find(c => web ? c.ref === selector?.ref : c.key === selector?.identifier);
    assert.ok(item, "input did not identify a control");
    return item;
  }
  function write(args) {
    const control = find(args.selector);
    const value = args.action === "check" ? true : args.value;
    writes.push(control.index);
    control.value = value;
    if (fault === "lost" && writes.length === 2) {
      throw new BridgeError("unavailable", "private-adapter-detail", { details: { effect_settlement: "unknown" } });
    }
    if (fault === "rollback" && writes.length === 2) control.value = "";
    if (fault === "reset-prior" && control.index === 2) controls[0].value = "";
    if (fault === "timeout") clock += 61_000;
    return control.value === value;
  }
  function proof(matched) {
    return { supported: true, matched, stable: matched, reason: matched ? "compared" : "not_matched" };
  }
  function readback(control, value) {
    readbacks.push({ field: control.index, writes: writes.length });
    return proof(typeof value === "string" && control.value === value);
  }
  const browser = {
    supportsComputerForm: () => true,
    async observeComputer() {
      captures++;
      const nodes = elements();
      const frame = { frame_id: 0, snapshot_version: 3, document: { url, epoch: epoch() }, elements: nodes, truncated: false };
      const semantic = { tab_id: 41, title: app, url, frames: [frame], total_elements: nodes.length, max_elements: 300, frames_truncated: false };
      return {
        tab_id: 41, url, title: app, semantic, document_epoch: epoch(), imageContent: [],
        capture: { atomic: false, navigation_coherent: true, semantic_epoch: epoch(), cdp: false, screenshot_source: "none" },
      };
    },
    async listTabs() { return { tabs: [{ id: 41, title: app, url }] }; },
    async documentState() { return { tab_id: 41, url, document_url: url, document_epoch: epoch(), ready_state: "complete" }; },
    async wait({ selector, state }) {
      const item = find(selector);
      return { ok: state === "attached" || (state === "checked" && item.value === true), tab_id: 41 };
    },
    async act(args) {
      const matched = write(args);
      return {
        ok: true, input_mode: "dom", tab_id: 41, url, title: app,
        ...(args.computer_form ? { form_evidence: proof(matched) } : {}),
      };
    },
    async verifyComputerFormField(args) {
      const control = find(args.selector);
      assert.equal(args.computer_form, true);
      assert.deepEqual([args.tab_id, args.frame_id, args.action, args.input_mode], [41, 0, "fill", "dom"]);
      assert.deepEqual([args.expected_tab_url, args.expected_frame_url], [url, url]);
      assert.deepEqual([args.expected_document_epoch, args.expected_frame_epoch], [epoch(), epoch()]);
      assert.equal(args.expected_ref_identity.id, control.key);
      assert.equal(args.expected_ref_identity.sensitive, false);
      return readback(control, args.value);
    },
  };
  if (fault === "legacy") delete browser.verifyComputerFormField;
  const applications = {
    supportsComputerForm: () => true,
    visualPointCapability: () => ({ available: false, configured: false }),
    async inspectApplication(args) {
      captures++;
      return {
        application: app, process_name: app, platform: "darwin", frontmost: true,
        elements: elements(args.include_geometry), truncated: false, menus_included: false,
        ...(args.include_process_id ? appIdentity : {}),
        ...(args.include_window_state ? { _machine_window_state_checked: true, _machine_window: window() } : {}),
      };
    },
    async inspectApplicationWindow() { return { window: window(), ...appIdentity }; },
    async operateApplication(args) {
      const before = find(args.selector).value;
      const matched = write(args);
      if (!args.computer_form) return { ok: true, matched: 1, selected_index: 0 };
      if (args.action === "set_value") return { ok: true };
      return { ok: true, checked_before: before, checked_after: find(args.selector).value,
        no_input_required: false, form_evidence: proof(matched) };
    },
    async verifyApplicationValue(args) {
      if (args.computer_form) {
        assert.equal(args.expected_process_id, appIdentity._machine_process_id);
        assert.equal(args.expected_process_generation, generation);
        assert.equal(args.expected_window_id, window().id);
        assert.equal(args.selector.role, "AXTextField");
      }
      return readback(find(args.selector), args.value);
    },
  };
  const manager = new ComputerUseManager({
    authorizeTool() {}, browserBridgeManager: browser, appAutomationManager: applications,
    createId: () => "cu_acceptance" + (++sequence),
    now: () => clock, sleep: async ms => { clock += ms; },
    throwIfCancelled() {
      if (fault === "cancel" && changed()) throw new BridgeError("cancelled", "fixture cancellation");
    },
  });

  const observe = (locate) => {
    calls.push("observe");
    return manager.observe({ surface, ...(web ? { tab_id: 41 } : { application: app }),
      include_screenshot: false, ...(locate ? { locate } : {}) });
  };
  function field(snapshot, index) {
    const elements = web ? snapshot.semantic.frames[0].elements : snapshot.semantic.elements;
    const found = elements.filter(item => item.name === names[index]);
    assert.equal(found.length, 1, "required field missing or ambiguous in the actual observation");
    return { ref: found[0].ref, ...(index === 2 ? { action: "check" } : {
      action: web ? "fill" : "set_value", value: values[index],
    }) };
  }
  function plan(snapshot, mode) {
    return {
      surface, action: "form", snapshot_id: snapshot.snapshot_id, ...(mode ? { mode } : {}),
      fields: values.map((_, i) => field(snapshot, i)),
    };
  }
  const act = args => {
    calls.push("act");
    return manager.act(args);
  };
  async function singles() {
    let observation = await observe();
    for (const index of values.keys()) {
      const { ref, ...args } = field(observation, index);
      const result = await act({ surface, snapshot_id: observation.snapshot_id, ...args,
        ...(web ? { input_mode: "dom" } : {}), target: { ref }, post_screenshot: "never", post_observation_detail: "full" });
      assert.equal(result.dispatch_status, "completed");
      observation = result.post_observation;
    }
    assertGoal();
  }
  function assertGoal() {
    assert.deepEqual(writes, [...values.keys()], "wrong, missing or duplicate input");
    assert.deepEqual(controls.map(c => c.value), [...values, ""], "goal not reached or sibling modified");
  }
  return {
    observe, plan, act, singles, assertGoal, calls, writes, readbacks,
    advance: ms => { clock += ms; }, captures: () => captures,
  };
}

export async function computerUseModelOutputSamples() {
  const samples = [];
  for (const surface of ["browser", "application"]) {
    const scene = desktop(surface);
    const observed = await scene.observe({ name: names[0] });
    const preview = await scene.act(scene.plan(observed));
    assert.equal(preview.status, "preview");
    assert.deepEqual(scene.writes, []);
    const completed = await scene.act(scene.plan(observed, "apply"));
    scene.assertGoal();
    assert.equal(completed.status, "completed");
    samples.push(["computer_observe", observed], ["computer_act", preview], ["computer_act", completed]);
  }
  const failure = desktop("browser", "lost");
  const partial = await failure.act(failure.plan(await failure.observe(), "apply"));
  assert.equal(partial.status, "stopped");
  assert.deepEqual(failure.writes, [0, 1]);
  samples.push(["computer_act", partial], ["computer_observe", await desktop("browser", "same-name").observe({ name: names[0] })]);
  for (const [, result] of samples) assertPrivateReceipt(result);
  return samples;
}
