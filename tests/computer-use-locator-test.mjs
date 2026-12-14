import assert from "node:assert/strict";
import test from "node:test";
import { MAX_TOOL_RESULT_BYTES } from "../src/local/core/tool-result.mjs";
import { captureComputerUse } from "../src/local/automation/computer-use-capture.mjs";
import { normalizeComputerLocator, rebindComputerRef } from "../src/local/automation/computer-use-locator.mjs";
import { appButtonSnapshot, appStub, browserSnapshot, browserStub, managerWith } from "./fixtures/computer-use/common.mjs";

const web = { surface: "browser", tab_id: 41, include_screenshot: false };
const app = { surface: "application", application: "Notes", include_screenshot: false };
const bounds = { x: -760, y: 100, width: 700, height: 500 };
const windowState = (id = 9) => ({ window: { id, bounds } });

function page(...elements) {
  const snapshot = browserSnapshot("https://example.test/form", "initial", "doc");
  snapshot.frames[0].frame_id = 0;
  snapshot.frames[0].elements = elements;
  snapshot.total_elements = elements.length;
  return snapshot;
}

function button(ref, name = "保存", other = {}) {
  return { ref, role: "button", name, visible: true, enabled: true, sensitive: false, ...other };
}

function websites(inspectQueue, options = {}, calls = []) {
  return managerWith({ browser: browserStub({ inspectQueue, calls, enhanced: true }), ...options });
}

function form(name = "保存", identifier = "save") {
  const result = appButtonSnapshot(name, identifier, { x: -720, y: 120, width: 90, height: 30 });
  result.elements[0].window_screen_box = bounds;
  return result;
}

function desktop(inspectQueue, windowStateResults = [windowState()], extra = {}) {
  return managerWith({ applications: appStub({ inspectQueue, windowStateResults, ...extra }) });
}

test("invalid locators fail before a single probe", async () => {
  const calls = [];
  const manager = websites([], {}, calls);
  for (const locate of [
    null, [], {}, { role: false }, { name: ["x"] }, { role: "x", name: "  " }, { role: "x".repeat(81) },
    { name: "名".repeat(501) }, { name: "a\0b" }, { name: "x", state: "constructor" }, { state: "enabled" },
    { role: "button", wait_ms: "1" }, { name: "x", wait_ms: 15001 }, { name: "x", wait_ms: -1 },
    { name: "x", wait_ms: 0.5 }, { name: "x", ["__proto__"]: true },
  ]) {
    await assert.rejects(manager.observe({ ...web, locate }), { code: "invalid_request" });
  }
  assert.equal(calls.length, 0);
  assert.equal(normalizeComputerLocator({ name: "  CAFE\u0301   订单 " }).name, "café 订单");
});

test("exact names outrank hints; neither nearby text nor values become a ref", async () => {
  const near = button("similar", "保存 草稿箱", { value: "private-fixture" });
  const manager = websites([page(near, button("target", "  保存  草稿 ")), page(near)]);
  const query = { ...web, locate: { name: "保存 草稿", role: "BUTTON", state: "enabled" } };
  const { locate } = await manager.observe(query);
  assert.equal(locate.status, "unique");
  assert.equal(locate.ref, "target");
  assert.equal(locate.candidates[0].ref, "target");
  assert.deepEqual(locate.candidates[0].reasons, ["role_exact", "name_exact", "state_match"]);
  assert.equal(locate.candidates[1].ref, null);
  assert.doesNotMatch(JSON.stringify(locate), /private-fixture/u);
  const hint = (await manager.observe(query)).locate;
  assert.equal(hint.status, "not_found");
  assert.equal(hint.ref, null);
  assert.equal(hint.candidates[0].ref, null);
});

test("all matching siblings count even beyond the eight displayed candidates", async () => {
  const manager = websites([page(...Array.from({ length: 71 }, (_, index) => button("ref" + index)))]);
  const { locate } = await manager.observe({ ...web, locate: { role: "button" } });
  assert.equal(locate.match_count, 71);
  assert.equal(locate.candidates.length, 8);
  assert.equal(locate.candidates_truncated, true);
  assert.equal(locate.status, "ambiguous");
  assert.equal(locate.ref, null);
});

test("state selectors distinguish native false, unknown, and textual select values", async () => {
  for (const [state, field, value] of [
    ["editable", "editable", true], ["visible", "visible", true], ["disabled", "enabled", false],
    ["focused", "focused", true], ["checked", "checked", true], ["unchecked", "checked", false],
    ["expanded", "expanded", true], ["collapsed", "expanded", false], ["selected", "selected_state", true],
  ]) {
    const manager = websites([page(button("target", "x", { [field]: value }), button("other", "x", { [field]: !value }))]);
    assert.equal((await manager.observe({ ...web, locate: { state, name: "x" } })).locate.ref, "target", state);
  }
  const manager = websites([page(button("e", "x", { selected: "true" }), button("f", "x", { selected: true }))]);
  assert.equal((await manager.observe({ ...web, locate: { state: "selected", name: "x" } })).locate.status, "incomplete");
});

test("partial coverage proves neither absence nor uniqueness", async () => {
  for (const alter of [
    (s) => { s.frames_truncated = true; },
    (s) => { s.frames[0].truncated = true; },
    (s) => { s.frames[0].document.scan_truncated = true; },
    (s) => { s.selection = { candidate_truncated: true }; },
    (s) => { s.selection = { query_search_exhaustive: false }; },
    (s) => { s.frames[0].document.epoch = ""; },
  ]) {
    for (const snapshot of [page(), page(button("same"))]) {
      alter(snapshot);
      const { locate } = await websites([snapshot]).observe({ ...web, locate: { name: "保存" } });
      assert.equal(locate.status, "incomplete");
      assert.equal(locate.ref, null);
    }
  }
});

test("frame-local refs never authorize the wrong frame", async () => {
  const snapshot = page(button("same"));
  snapshot.frames.push({ ...structuredClone(snapshot.frames[0]), frame_id: 7, document: { epoch: "child", url: "https://child.example/" } });
  snapshot.total_elements++;
  const { locate } = await websites([snapshot]).observe({ ...web, locate: { name: "保存" } });
  assert.equal(locate.status, "ambiguous");
  assert.deepEqual(locate.candidates.map((item) => item.frame_id), [0, 7]);
  assert.ok(locate.candidates.every((item) => item.ref === null));
});

test("read-only waiting binds the tab, retains one snapshot and captures only one final image", async () => {
  const calls = [];
  const hit = page(button("delayed"));
  const manager = websites([page(), page(), hit, hit], {}, calls);
  const { $mcp } = await manager.observe({ surface: "browser", locate: { name: "保存", wait_ms: 800 }, include_marks: true });
  const { locate } = $mcp.structuredContent;
  assert.equal(locate.ref, "delayed");
  assert.equal(locate.attempts, 4);
  assert.equal(locate.waited_ms, 300);
  assert.equal(manager.snapshots.items.size, 1);
  assert.deepEqual(calls.map((call) => call.args.include_screenshot), [false, false, false, true]);
  assert.ok(calls.slice(1).every((call) => call.kind === "observe" && call.args.tab_id === 41));
});

test("a new document, changed subframe, cancellation or exhausted budget cannot publish a probe", async () => {
  for (const replace of [
    (s) => { s.frames[0].document.epoch = "replacement"; },
    (s) => { s.frames[0].frame_id = 5; },
    (s) => { s.tab_id = 42; },
  ]) {
    const changed = page(button("wrong"));
    replace(changed);
    const manager = websites([page(), changed]);
    await assert.rejects(manager.observe({ ...web, locate: { name: "保存", wait_ms: 500 } }), { code: "conflict" });
    assert.equal(manager.snapshots.items.size, 0);
  }
  for (const cancel of [false, true]) {
    let clock = 0;
    const calls = [];
    const manager = websites([page()], {
      now: () => clock,
      sleep: async () => { clock = 6000; },
      throwIfCancelled() { if (clock && cancel) throw new Error("cancelled"); },
    }, calls);
    await assert.rejects(manager.observe({ ...web, timeout_seconds: 5, locate: { name: "保存", wait_ms: 800 } }),
      cancel ? /cancelled/ : { code: "timeout" });
    assert.equal(calls.length, 1);
    assert.equal(manager.snapshots.items.size, 0);
  }
});

test("negative polling terminates by the requested duration and a hard attempt limit", async () => {
  const manager = websites(Array.from({ length: 12 }, () => page()));
  const { locate } = await manager.observe({ ...web, locate: { name: "missing", wait_ms: 15000 } });
  assert.equal(locate.status, "not_found");
  assert.equal(locate.waited_ms, 15000);
  assert.ok(locate.attempts <= 11);
  assert.equal(manager.snapshots.items.size, 1);
});

test("AX-only waiting verifies the same selected window, never requests images and leaks no global coordinates", async () => {
  const first = form("准备中");
  const calls = [];
  const manager = desktop([first, form()], [windowState()], { calls });
  const observed = await manager.observe({ ...app, locate: { role: "button", name: "保存", state: "visible", wait_ms: 500 } });
  assert.equal(observed.locate.ref, "a0");
  assert.equal(observed.capabilities.snapshot_bound_semantic_points, false);
  assert.doesNotMatch(JSON.stringify(observed), /-760/u);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.kind === "inspect-app" && call.args.include_window_state));
  const other = desktop([first, form()], [windowState(), windowState(10)]);
  await assert.rejects(other.observe({ ...app, locate: { name: "保存", wait_ms: 500 } }), { code: "conflict" });
  assert.equal(other.snapshots.items.size, 0);
  const truncated = form();
  truncated.truncated = true;
  assert.equal((await desktop([truncated]).observe({ ...app, locate: { name: "保存" } })).locate.status, "incomplete");
});

test("a private form probe does not evict snapshots; ref rotation requires the very same trusted backend", async () => {
  const field = (ref, id) => button(ref, "姓名", { _machine_backend_node_id: id, role: "textbox", editable: true });
  const initial = page(field("first", 12));
  const manager = websites([initial, page(field("second", 12)), page(field("third", 13)), page(field("first", 13))]);
  const capture = () => captureComputerUse(manager, web, {}, null, false);
  const original = await capture();
  assert.equal(rebindComputerRef(original, original, "first"), "first");
  assert.equal(rebindComputerRef(original, await capture(), "first"), "second");
  assert.equal(rebindComputerRef(original, await capture(), "first"), null);
  assert.equal(rebindComputerRef(original, await capture(), "first"), null);
  assert.equal(manager.snapshots.items.size, 0);
});

test("same text cannot rebind a replacement DOM node, frame, document, role or disabled control", async () => {
  const initial = page(button("original"));
  for (const replace of [
    (s) => { s.frames[0].elements[0].ref = "other"; },
    (s) => { s.frames[0].elements[0].role = "textbox"; },
    (s) => { s.frames[0].elements[0].enabled = false; },
    (s) => { s.frames[0].elements[0].sensitive = true; },
    (s) => { s.frames[0].frame_id = 9; },
    (s) => { s.frames[0].document.epoch = "new"; },
    (s) => { s.frames[0].truncated = true; },
  ]) {
    const changed = structuredClone(initial);
    replace(changed);
    const manager = websites([initial, changed]);
    assert.equal(rebindComputerRef(await manager.capture(web), await manager.capture(web), "original"), null);
  }
});

test("AX rebind follows a stable identifier despite sorting, never an occurrence alone or a new window", async () => {
  const initial = form();
  const sorted = form();
  sorted.elements.unshift({ ...sorted.elements[0], identifier: "other", focused: true });
  const duplicate = structuredClone(sorted);
  duplicate.elements[0].identifier = "save";
  const manager = desktop([initial, sorted, duplicate, initial], [windowState(), windowState(), windowState(), windowState(2)]);
  const first = await manager.capture(app);
  assert.equal(rebindComputerRef(first, await manager.capture(app), "a0"), "a1");
  assert.equal(rebindComputerRef(first, await manager.capture(app), "a0"), null);
  assert.equal(rebindComputerRef(first, await manager.capture(app), "a0"), null);
  const anonymous = await desktop([form("保存", "")]).capture(app);
  assert.equal(rebindComputerRef(anonymous, anonymous, "a0"), null);
  const restarted = desktop([initial, initial], [windowState()], { processGenerations: ["session-one", "session-two"] });
  assert.equal(rebindComputerRef(await restarted.capture(app), await restarted.capture(app), "a0"), null);
});

test("budget compaction can drop candidate details but never convert ambiguity into uniqueness", async () => {
  const rows = Array.from({ length: 16 }, (_, i) => button("row" + i, "名".repeat(160)));
  const snapshot = page(...rows);
  const query = { ...web, locate: { role: "button" } };
  const estimate = await websites([snapshot]).observe(query);
  estimate.locate.candidates = [];
  snapshot.frames[0].elements[0].pad = "x".repeat(MAX_TOOL_RESULT_BYTES - Buffer.byteLength(JSON.stringify(estimate)) - 400);
  const result = await websites([snapshot]).observe(query);
  assert.equal(result.locate.status, "ambiguous");
  assert.equal(result.locate.ref, null);
  assert.equal(result.locate.match_count, rows.length);
  assert.equal(result.locate.candidates.length, 0);
  assert.equal(result.locate.candidates_truncated, true);
});

test("a field cannot become read-only or silently lose frame coverage", async () => {
  const field = (editable) => page(button("field", "姓名", { role: "textbox", editable }));
  const manager = websites([field(true), field(false), field(true)]);
  const first = await manager.capture(web);
  assert.equal(rebindComputerRef(first, await manager.capture(web), "field"), null);
  assert.equal(rebindComputerRef(first, await manager.capture({ ...web, all_frames: false }), "field"), null);
});

test("a browser producer over the semantic inventory ceiling does not authorize locator matches", async () => {
  const over = page(button("first"), ...Array.from({ length: 1000 }, (_, i) => button("s" + i, "other")));
  const { locate } = await websites([over]).observe({ ...web, locate: { name: "保存" }, max_elements: 1000 });
  assert.equal(locate.status, "incomplete");
  assert.equal(locate.ref, null);
});
