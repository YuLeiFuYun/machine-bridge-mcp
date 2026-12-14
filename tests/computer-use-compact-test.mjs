import assert from "node:assert/strict";
import test from "node:test";
import { MAX_TOOL_RESULT_BYTES } from "../src/local/core/tool-result.mjs";
import { fitActionResultToBudget } from "../src/local/automation/computer-use-result-budget.mjs";
import { appButtonSnapshot, appStub, browserSnapshot, browserStub, managerWith } from "./fixtures/computer-use/common.mjs";

const web = { surface: "browser", tab_id: 41 };
const app = { surface: "application", application: "Notes" };
const box = { x: 100, y: 50, width: 600, height: 300 };
const window = (id = 23) => ({ window: { id, bounds: box } });
const size = (value) => Buffer.byteLength(JSON.stringify(value));
const changes = (snapshot, args = web) => ({ ...args, view: "changes", since_snapshot_id: snapshot.snapshot_id });

function control(id, name = "保存") {
  return {
    ref: "r" + id, role: "button", name, visible: true, enabled: true, sensitive: false, focused: false,
    tag: "button", type: "button", editable: false, label: name, placeholder: "", checked: false,
    bounding_box: { x: 4, y: 30 * id, width: 60, height: 24 }, in_shadow_dom: false,
  };
}

function page(...elements) {
  const source = browserSnapshot("https://example.test/desk", "initial", "doc");
  source.frames[0].frame_id = 0;
  source.frames[0].elements = elements;
  source.total_elements = elements.length;
  return source;
}

function documents(inspectQueue, calls = [], options = {}) {
  return managerWith({ browser: browserStub({ inspectQueue, calls, enhanced: true }), ...options });
}

function native(...ids) {
  const source = appButtonSnapshot("保存", "old", { x: 130, y: 90, width: 60, height: 24 });
  source.elements = ids.map((identifier) => ({ ...source.elements[0], identifier, window_screen_box: box }));
  return source;
}

function desktop(inspectQueue, options = {}) {
  return managerWith({ applications: appStub({ inspectQueue, windowStateResults: [window()], ...options }) });
}

test("view contracts reject unsupported or unsafe combinations before provider reads", async () => {
  const calls = [];
  const ctx = documents([], calls);
  for (const request of [
    { view: "tiny" }, { view: null }, { view: "changes" }, { view: "changes", since_snapshot_id: ["cu_exampleref"] },
    { view: "changes", since_snapshot_id: "cu_exampleref", locate: { name: "保存" } },
    { since_snapshot_id: "cu_exampleref" }, { view: "compact", since_snapshot_id: "cu_exampleref" },
    ...["include_marks", "set_of_marks", "include_values", "include_screenshot"].map((key) => ({ view: "compact", [key]: true })),
  ]) await assert.rejects(ctx.observe({ ...web, ...request }), { code: "invalid_request" });
  assert.equal(calls.length, 0);
});

test("dense DOM: compact preserves every ref and the located control, changes reports only the new state", async (t) => {
  const rows = Array.from({ length: 100 }, (_, i) => control(i, "按钮 " + i));
  const next = structuredClone(rows);
  next[99].enabled = false;
  const calls = [];
  const ctx = documents([page(...rows), page(...rows), page(...next)], calls);
  const locate = { role: "button", name: "按钮 99" };
  const full = await ctx.observe({ ...web, include_screenshot: false, locate });
  const compact = await ctx.observe({ ...web, view: "compact", locate });
  const updated = await ctx.observe(changes(compact));
  t.diagnostic("UTF-8 JSON bytes: full " + size(full) + ", compact " + size(compact) + ", changes " + size(updated));
  assert.ok(size(compact) < size(full) / 2);
  assert.ok(size(updated) < size(compact) / 10);
  assert.equal(compact.controls[0].ref, full.locate.ref);
  assert.equal(compact.locate.ref, full.locate.ref);
  assert.ok(compact.coverage.complete);
  assert.deepEqual(new Set(compact.controls.map((x) => x.ref)), new Set(rows.map((x) => x.ref)));
  assert.equal(updated.changes.complete, true);
  assert.deepEqual(updated.controls, [{ ...compact.controls[0], change: "changed", changed_fields: ["enabled"], enabled: false }]);
  assert.equal(updated.changes.changed_count, 1);
  assert.equal(updated.changes.added_count, 0);
  assert.equal(updated.changes.removed_count, 0);
  assert.ok(calls.every(({ args }) => !args.include_screenshot && !args.include_values));
  assert.equal(ctx.snapshots.get(updated.snapshot_id).observation.semantic.frames[0].elements.length, 100);
  assert.deepEqual([...ctx.snapshots.get(updated.snapshot_id).privateState.delivered_refs], ["r99"]);
});

test("full remains the default; semantic views expose no image, values, URLs or private bindings", async () => {
  const element = { ...control(1), value: "private-value", selected: "private-selection", _machine_backend_node_id: 456789 };
  const ctx = documents([page(element), page(element), page(element)]);
  const one = await ctx.observe(web);
  const two = await ctx.observe({ ...web, view: "full" });
  assert.deepEqual(Object.keys(one.$mcp.structuredContent), Object.keys(two.$mcp.structuredContent));
  const result = await ctx.observe({ ...web, view: "compact" });
  assert.doesNotMatch(JSON.stringify(result), /private-|456789|machine|history|http|imageContent|document_epoch/u);
  const stored = ctx.snapshots.get(result.snapshot_id);
  assert.doesNotMatch(JSON.stringify(stored.observation), /private-value|private-selection/u);
  assert.equal(stored.observation.capture.screenshot, false);
  assert.equal(stored.observation.capabilities.snapshot_bound_visual_points, false);
  assert.equal(stored.privateState.browser_ref_bindings.get("r1").backend_node_id, 456789);
});

test("duplicate names, DOM reordering and additions use identity, never array position", async () => {
  const ctx = documents([page(control(1), control(2)), page(control(2), control(1)), page(control(2), control(3))]);
  const first = await ctx.observe({ ...web, view: "compact", locate: { name: "保存" } });
  assert.equal(first.locate.status, "ambiguous");
  const moved = await ctx.observe(changes(first));
  assert.deepEqual(moved.controls, []);
  assert.equal(moved.changes.changed_count, 0);
  const next = await ctx.observe(changes(moved));
  assert.deepEqual(next.controls.map((row) => [row.ref, row.change]), [["r3", "added"]]);
  assert.deepEqual(next.changes.removed, [{ role: "button", name: "保存", frame_id: 0 }]);
  assert.deepEqual([...ctx.snapshots.get(next.snapshot_id).privateState.delivered_refs], ["r3"]);
});

test("partial DOM coverage proves neither disappearance nor an unchanged page; matched positive evidence survives", async () => {
  for (const alter of [
    (s) => { s.frames_truncated = true; }, (s) => { s.frames[0].truncated = true; },
    (s) => { s.selection = { candidate_truncated: true }; }, (s) => { s.frames[0].document.scan_truncated = true; },
    (s) => { s.frames[0].document.focus_query_search_exhaustive = false; },
  ]) {
    const partial = page(control(1));
    alter(partial);
    const modified = structuredClone(partial);
    modified.frames[0].elements[0].expanded = true;
    const ctx = documents([page(control(1), control(2)), partial, modified]);
    const first = await ctx.observe({ ...web, view: "compact" });
    const same = await ctx.observe(changes(first));
    assert.equal(same.changes.complete, false);
    assert.equal(same.changes.changed_count, null);
    assert.equal(same.changes.removed_count, null);
    assert.ok(same.reobserve);
    const next = await ctx.observe(changes(first));
    assert.equal(next.changes.changed_count, 1);
    assert.deepEqual(next.controls[0].changed_fields, ["expanded"]);
    assert.deepEqual(next.changes.removed, []);
  }
});

test("AX uses native identity through reordering and never exports it as action authority", async () => {
  const initial = native("native-a", "native-b");
  const reordered = native("native-b", "native-a");
  const updated = structuredClone(reordered);
  updated.elements[0].enabled = false;
  const ctx = desktop([initial, reordered, updated]);
  const first = await ctx.observe({ ...app, view: "compact" });
  const moved = await ctx.observe(changes(first, app));
  assert.deepEqual(moved.controls, []);
  assert.equal(moved.changes.complete, true);
  const next = await ctx.observe(changes(moved, app));
  assert.equal(next.changes.changed_count, 1);
  assert.equal(next.controls[0].enabled, false);
  assert.equal(ctx.snapshots.get(next.snapshot_id).privateState.application_ref_bindings.get(next.controls[0].ref).selector.identifier, "native-b");
  assert.doesNotMatch(JSON.stringify([first, next]), /native-|identifier|window_id|process_id|generation|screen_box/u);
});

test("missing, reused or incompatible AX identifiers never create negative evidence", async () => {
  const different = native("native-a");
  different.elements[0].role = "AXTextField";
  const unowned = native("native-a");
  unowned.elements[0].window_screen_box = { ...box, x: 400 };
  for (const next of [native(""), native("native-a", "Native-A"), different, unowned]) {
    const ctx = desktop([native("native-a"), next]);
    const result = await ctx.observe(changes(await ctx.observe({ ...app, view: "compact" }), app));
    assert.equal(result.changes.complete, false);
    assert.equal(result.changes.removed_count, null);
    assert.deepEqual(result.controls, []);
  }
});

test("cross-tab, navigation, process generation and window drift never publish a comparison", async () => {
  for (const alter of [
    (s) => { s.frames[0].document.epoch = "next"; }, (s) => { s.frames[0].frame_id = 7; },
    (s) => { s.url += "/next"; }, (s) => { s.frames[0].document.url += "/next"; },
    (s) => { s._machine_history_entry_key = "another"; },
  ]) {
    const next = page(control(1));
    alter(next);
    const ctx = documents([page(control(1)), next]);
    const first = await ctx.observe({ ...web, view: "compact" });
    await assert.rejects(ctx.observe(changes(first, { ...web, tab_id: 42 })), { code: "conflict" });
    await assert.rejects(ctx.observe(changes(first, app)), { code: "conflict" });
    await assert.rejects(ctx.observe(changes(first)), { code: "conflict" });
    assert.equal(ctx.snapshots.items.size, 1);
  }
  for (const options of [{ windowStateResults: [window(), window(2)] }, { processGenerations: ["first", "new"] }]) {
    const ctx = desktop([native("same"), native("same")], options);
    const first = await ctx.observe({ ...app, view: "compact" });
    await assert.rejects(ctx.observe(changes(first, app)), { code: "conflict" });
    assert.equal(ctx.snapshots.items.size, 1);
  }
});

test("consumed and expired baselines cannot be used even if the provider was already capturing", async () => {
  for (const consume of [true, false]) {
    let clock = 0;
    const ctx = documents([page(control(1)), page(control(1))], [], { now: () => clock });
    const first = await ctx.observe({ ...web, view: "compact" });
    const observe = ctx.browser.observeComputer;
    ctx.browser.observeComputer = async (args) => {
      if (consume) ctx.snapshots.claim(first.snapshot_id, ctx.snapshots.get(first.snapshot_id));
      else clock += 600001;
      return observe(args);
    };
    await assert.rejects(ctx.observe(changes(first)), { code: "conflict" });
    await assert.rejects(ctx.observe(changes(first)), { code: "conflict" });
    assert.equal(ctx.snapshots.items.size, 0);
  }
});

test("a narrowed source scope cannot manufacture removal in DOM or AX", async () => {
  const ctx = documents([page(control(1), control(2)), page(control(1))]);
  const first = await ctx.observe({ ...web, include_screenshot: false });
  const reduced = await ctx.observe(changes(first, { ...web, max_elements: 15 }));
  assert.equal(reduced.changes.removed_count, null);
  const ax = desktop([native("a", "b"), native("a")]);
  const initial = await ax.observe({ ...app, view: "compact" });
  const scoped = await ax.observe(changes(initial, { ...app, max_depth: 3 }));
  assert.equal(scoped.changes.removed_count, null);
});

test("a reused DOM ref with a conflicting private node is not a control transition", async () => {
  const before = page({ ...control(1), _machine_backend_node_id: 7 });
  const after = page({ ...control(1), _machine_backend_node_id: 8, enabled: false });
  const ctx = documents([before, after]);
  const first = await ctx.observe({ ...web, view: "compact" });
  const replaced = await ctx.observe(changes(first));
  assert.deepEqual(replaced.controls, []);
  assert.equal(replaced.changes.complete, false);
  assert.equal(replaced.changes.changed_count, null);
  assert.equal(replaced.changes.removed_count, null);
  assert.deepEqual([...ctx.snapshots.get(replaced.snapshot_id).privateState.delivered_refs], []);
});

test("byte budget handles Unicode, escaping and heavy churn while preserving focus and forbidding omitted refs", async () => {
  const text = '名\u001e"🧪'.repeat(200);
  const rows = Array.from({ length: 300 }, (_, i) => control(i, text));
  rows[299].focused = true;
  const ctx = documents([page(...rows), page(...rows.map((item) => ({ ...item, enabled: false })))]);
  const compact = await ctx.observe({ ...web, view: "compact", locate: { role: "button", state: "focused" } });
  const next = await ctx.observe(changes(compact));
  assert.equal(compact.locate.ref, "r299");
  assert.equal(next.changes.changed_count, 300);
  for (const value of [compact, next]) {
    assert.ok(size(value) <= 32768);
    assert.equal(value.controls[0].ref, "r299");
    assert.equal(value.controls.length + value.coverage.omitted, 300);
    assert.ok(value.coverage.omitted > 0);
    assert.equal(value.coverage.complete, false);
    assert.ok(value.controls.every(({ name }) => name.isWellFormed() && name.length <= 96));
    assert.deepEqual([...ctx.snapshots.get(value.snapshot_id).privateState.delivered_refs], value.controls.map(({ ref }) => ref));
    await assert.rejects(ctx.act({ ...pickAction(value), target: { ref: "r298" } }), { code: "conflict" });
  }
});

function pickAction(snapshot) {
  return { surface: "browser", snapshot_id: snapshot.snapshot_id, action: "click" };
}

test("only current changed refs act, and successful delivery consumes the snapshot once", async () => {
  const calls = [];
  const ctx = documents([page(control(1), control(2)), page(control(1), control(2, "重试")), page(control(1))], calls);
  const first = await ctx.observe({ ...web, view: "compact" });
  const updated = await ctx.observe(changes(first));
  assert.equal(updated.controls[0].ref, "r2");
  await assert.rejects(ctx.act({ ...pickAction(updated), target: { ref: "r1" } }), { code: "conflict" });
  const action = { ...pickAction(updated), target: { ref: updated.controls[0].ref } };
  await ctx.act(action);
  await assert.rejects(ctx.act(action), { code: "conflict" });
  assert.equal(calls.filter((item) => item.kind === "act").length, 1);
});

test("emergency action budget keeps only a verified and actually delivered next target", () => {
  const id = "cu_examplepost";
  const next = { ref: "r2", snapshot_id: id };
  const result = {
    surface: "browser", action: "click", snapshot_id: "cu_examplebase", dispatch_status: "dispatched",
    effect_status: "confirmed", verification: { requested: true, matched: true, inconclusive: false, reason: "locate_unique" },
    post_snapshot_id: id, next_target: { ...next, detail: "discard" }, post_observation_detail: "summary",
    post_screenshot_policy: "never", post_observation: { data: "A".repeat(MAX_TOOL_RESULT_BYTES) },
  };
  const fit = (overrides = {}, delivered = ["r2"]) => fitActionResultToBudget({
    result: { ...result, ...overrides }, imageContent: [],
    postCapture: { observation: { snapshot_id: id }, privateState: { delivered_refs: new Set(delivered) } },
  });
  assert.deepEqual(fit().next_target, next);
  assert.equal(fit({}, []).next_target, undefined);
  assert.equal(fit({ effect_status: "unknown" }).next_target, undefined);
  assert.equal(fit({ post_snapshot_id: "cu_different" }).next_target, undefined);
});

test("a redundant payload over the full result limit is pruned, never the underlying candidates", async () => {
  const source = page({ ...control(1), padding: "x".repeat(MAX_TOOL_RESULT_BYTES) }, control(2));
  const ctx = documents([source, source, page(control(2), control(1))]);
  const args = { ...web, include_screenshot: false, locate: { name: "保存" } };
  await assert.rejects(ctx.observe(args), { code: "limit_exceeded" });
  const compact = await ctx.observe({ ...args, view: "compact" });
  assert.equal(compact.locate.status, "ambiguous");
  assert.equal(compact.locate.match_count, 2);
  assert.equal(compact.controls.length, 2);
  const state = ctx.snapshots.get(compact.snapshot_id);
  assert.equal(state.observation.semantic.frames[0].elements.length, 2);
  assert.ok(size(state.observation) < 4096);
  const delta = await ctx.observe(changes(compact));
  assert.equal(delta.changes.changed_count, 0);
  assert.equal(delta.changes.complete, true);
});

test("overlarge mandatory identity evidence fails closed without silently narrowing coverage", async () => {
  const ctx = documents([page({ ...control(1), name: "x".repeat(MAX_TOOL_RESULT_BYTES) }, control(2))]);
  await assert.rejects(ctx.observe({ ...web, view: "compact" }), { code: "limit_exceeded" });
  assert.equal(ctx.snapshots.items.size, 0);
});

test("removed select values are neither leaked nor mistaken for post-action changes", async () => {
  const source = page({ ...control(1), tag: "select", role: "combobox", selected: "private-selection" });
  const ctx = documents([source, source]);
  const before = await ctx.observe({ ...web, view: "compact" });
  const result = await ctx.act({ ...pickAction(before), target: { ref: "r1" } });
  assert.equal(result.observed_diff.semantic_changed, null);
  assert.equal(result.observed_diff.semantic_delta.changed_count, 0);
});

test("cross-frame ref collisions, malformed identity and sensitive names cannot become shortcuts", async () => {
  const page1 = page(control(1));
  page1.frames.push({ ...structuredClone(page1.frames[0]), frame_id: 9, document: { epoch: "frame", url: "https://example.test/frame" } });
  const page2 = page({ ...control(1), enabled: true, id: [] }, { ...control(2, "hidden-name"), sensitive: true });
  const ctx = documents([page1, page2]);
  for (const ref of [[], ["r2"]]) {
    const snapshot = await ctx.observe({ ...web, view: "compact", locate: { name: "保存" } });
    assert.equal(snapshot.coverage.complete, false);
    assert.deepEqual(snapshot.controls.map((item) => item.ref), ref);
    assert.equal(snapshot.locate.ref, null);
    assert.doesNotMatch(JSON.stringify(snapshot), /hidden-name/u);
  }
});
