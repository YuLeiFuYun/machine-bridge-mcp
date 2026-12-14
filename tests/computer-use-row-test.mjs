import assert from "node:assert/strict";
import { test } from "node:test";
import { BridgeError } from "../src/local/core/errors.mjs";
import { BrowserBridgeManager } from "../src/local/automation/browser-bridge.mjs";
import { managerWith } from "./fixtures/computer-use/common.mjs";

const surface = "browser";
const locate = { within_row: "  Q4   2026 ", role: "button", name: "Export", state: "enabled" };
const normalized = { within_row: "q4 2026", role: "button", name: "export", state: "enabled" };
const base = { surface, locate };
const frame = { epoch: "private-epoch", url: "https://example.test/private-location" };
const ref = "action-one";
const success = { ok: true, tab_id: 9, row_verified: true, input_mode: "dom" };
const guard = { ...normalized, table_ref: "private-table", row_ref: "private-row", header_ref: "private-header" };

function response(status = "unique") {
  const unique = status === "unique";
  const element = {
    tag: "button", role: "button", name: "Export", ref, id: "private-id", enabled: true, visible: true,
    sensitive: false, value: "private-value", bounding_box: { x: 0, y: 10, width: 30, height: 20 },
  };
  return {
    tab_id: 9, title: "private-title", url: frame.url, document_epoch: frame.epoch, _machine_history_entry_key: "private-entry",
    capture: { navigation_coherent: true, semantic_epoch: frame.epoch },
    imageContent: [{ type: "image", data: "private-image" }], accessibility: { nodes: [{ name: "private-tree" }] },
    semantic: {
      frames: [{ frame_id: 0, document: { ...frame }, truncated: false, elements: unique ? [element] : [] }],
      frames_truncated: false, selection: { row_scoped: true }, url: frame.url,
    },
    _machine_row: {
      status, match_count: unique ? 1 : status === "ambiguous" ? 2 : 0,
      ...(unique ? { guard: { ...guard }, frame_id: 0, ref } : {}),
    },
  };
}

function fixture(samples = [response(), response()], { onAct, options = {}, onRead } = {}) {
  const reads = [];
  const calls = [];
  const browser = {
    supportsComputerRow: () => true,
    async observeComputer(args) {
      reads.push(args);
      onRead?.(reads.length);
      return samples.shift() ?? response();
    },
    async act() { throw new Error("the ordinary browser path must never receive a row action"); },
    async clickComputerRow(args) {
      calls.push(args);
      return onAct ? onAct(args) : success;
    },
  };
  const manager = managerWith({ browser, ...options });
  const observe = (extras = {}) => manager.observe({ ...base, ...extras });
  const act = (first, extras = {}) => manager.act({
    surface, action: "click", input_mode: "dom", snapshot_id: first.snapshot_id, target: { ref }, ...extras,
  });
  return { manager, browser, reads, calls, observe, act };
}

test("cold BrowserBridge prepares once before checking optional capabilities; incompatible peers get no request", async () => {
  for (const compatible of [true, false]) {
    const browser = new BrowserBridgeManager({ authorizeTool() {} });
    const manager = managerWith({ browser });
    let starts = 0;
    let reads = 0;
    browser.start = async () => {
      starts++;
      browser.upstream = { readyState: 1 };
      browser.proxyExtensionConnected = true;
      browser.proxyExtensionInfo = { capabilities: compatible ? ["computer_row_v1"] : [] };
    };
    browser.requestRegistry.request = ({ method }) => {
      assert.equal(method, "observe_computer_row");
      reads++;
      const result = response("not_found");
      Object.assign(result.semantic, { tab_id: 9, total_elements: 0 });
      return result;
    };
    for (let n = 0; n < 2; n++) {
      if (compatible) assert.equal((await manager.observe(base)).locate.status, "not_found");
      else await assert.rejects(manager.observe(base), { code: "unavailable" });
    }
    assert.deepEqual({ starts, reads }, { starts: 1, reads: compatible ? 2 : 0 });
  }
});

test("incomplete evidence never grants a ref or waits on an untrusted or truncated hint", async () => {
  for (const [hint, truncated, expected] of [
    ["wait_until_enabled", true, "inspect_page"], ["private-hint", false, "inspect_page"],
    ["reveal_control", false, "reveal_control"], ["scroll_then_observe", false, "scroll_then_observe"],
    ["inspect_table_structure", false, "inspect_table_structure"],
  ]) {
    const sample = response("incomplete");
    sample._machine_row.recovery = hint;
    sample.semantic.frames[0].document.scan_truncated = truncated;
    const { observe, calls, reads } = fixture([sample]);
    const result = await observe({ locate: { ...locate, wait_ms: 500 } });
    assert.equal(result.locate.recovery, expected);
    assert.equal(result.locate.ref, null);
    assert.deepEqual([reads.length, calls.length], [1, 0]);
    assert.doesNotMatch(JSON.stringify(result), /private-/u);
  }
});

test("a partial row scan cannot establish absence or start polling for a different match", async () => {
  for (const truncate of [
    (s) => { s.frames[0].document.scan_truncated = true; },
    (s) => { s.frames[0].document.focus_query_search_exhaustive = false; },
    (s) => { s.selection.candidate_truncated = true; },
    (s) => { s.selection.query_search_exhaustive = false; },
  ]) {
    const sample = response("not_found");
    truncate(sample.semantic);
    const { observe, reads, calls } = fixture([sample, response()]);
    const result = await observe({ locate: { ...locate, wait_ms: 500 }, view: "compact" });
    assert.equal(result.locate.status, "incomplete");
    assert.equal(result.locate.ref, null);
    assert.equal(result.coverage.complete, false);
    assert.deepEqual([reads.length, calls.length], [1, 0]);
  }
});

test("abandon a cold row wait on cancellation without disrupting another caller sharing the broker", async () => {
  const { browser, manager, reads, calls } = fixture();
  const controller = new AbortController();
  const ready = Promise.withResolvers();
  browser.ensureStarted = () => ready.promise;
  const cancelled = manager.observe(base, { signal: controller.signal });
  const other = manager.observe(base);
  controller.abort();
  await assert.rejects(cancelled, { code: "cancelled" });
  assert.equal(reads.length, 0);
  ready.resolve();
  assert.equal((await other).locate.ref, ref);
  assert.equal(reads.length, 1);
  assert.equal(calls.length, 0);
});

test("row startup consumes the observation deadline before any renderer read", async () => {
  let now = 0;
  const { browser, manager, reads } = fixture(undefined, { options: { now: () => now } });
  browser.ensureStarted = async () => { now += 2000; };
  await assert.rejects(manager.observe({ ...base, timeout_seconds: 2 }), { code: "timeout" });
  assert.equal(reads.length, 0);
});

test("row evidence expiring at publication is never added to the store", async () => {
  let elapsed = 0;
  const { observe, manager, calls } = fixture(undefined, {
    onRead() { elapsed = 1999; },
    options: { now: () => elapsed ? elapsed++ : 0 },
  });
  await assert.rejects(observe({ timeout_seconds: 2 }), { code: "timeout" });
  assert.equal(manager.snapshots.items.size, 0);
  assert.equal(calls.length, 0);
});

test("only the one verified button leaves either projection; an explicit click asserts dispatch, not export", async () => {
  for (const view of [undefined, "compact", "full"]) {
    const { observe, act, reads, calls, manager } = fixture();
    const snapshot = await observe({ view });
    assert.equal(snapshot.locate.ref, ref);
    assert.equal(snapshot.locate.next_step, "click_dom");
    const controls = snapshot.controls ?? snapshot.semantic.frames[0].elements;
    assert.deepEqual(controls.map((control) => control.ref), [ref]);
    assert.equal(calls.length, 0);
    assert.equal(reads.length, 1);
    const receipt = await act(snapshot);
    assert.equal(receipt.dispatch_status, "completed");
    assert.equal(receipt.effect_status, "unknown");
    assert.equal(receipt.post_snapshot_id, null);
    assert.equal(receipt.retry_guidance.next_step, "computer_observe");
    assert.equal(receipt.retry_guidance.same_action_retry_allowed, false);
    assert.equal(reads.length, 2);
    for (const read of reads) {
      assert.deepEqual(read.row_locator, normalized);
      assert.equal(read.include_values, false);
      assert.equal(read.include_screenshot, false);
    }
    assert.equal(reads[1].tab_id, 9);
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.action, "click");
    assert.equal(call.input_mode, "dom");
    assert.equal(call.computer_row, true);
    assert.deepEqual(call.selector, { ref });
    assert.equal(call.tab_id, 9);
    assert.equal(call.frame_id, 0);
    assert.equal(call.expected_document_epoch, frame.epoch);
    assert.equal(call.expected_frame_url, frame.url);
    assert.equal(call.expected_tab_url, frame.url);
    assert.equal(call.expected_frame_epoch, frame.epoch);
    assert.deepEqual(call.expected_row, guard);
    assert.equal(call.expected_ref_identity.id, "private-id");
    assert.equal(manager.snapshots.items.size, 0);
    assert.doesNotMatch(JSON.stringify([snapshot, receipt]), /private-|Q4|q4|_machine|row_ref|table_ref|header_ref/);
    await assert.rejects(act(snapshot), { code: "conflict" });
    assert.equal(calls.length, 1);
  }
});

test("old providers, AX, mixed views, media, broad filters and invalid strings cannot degrade into ordinary lookup", async () => {
  const { browser, observe, reads } = fixture();
  for (const option of [
    { surface: "application", application: "Notes" }, { view: "changes" }, { all_frames: false },
    { include_screenshot: true }, { include_values: true }, { include_marks: true }, { set_of_marks: true },
    { focus_query: "other" }, { locate: { within_row: "row" } }, { locate: { ...locate, state: "checked" } },
    ...[null, [], {}, 1, true, "", "   ", "a\0", "a".repeat(161)].map((within_row) => ({ locate: { ...locate, within_row } })),
    { locate: { ...locate, role: "link" } }, { locate: { ...locate, role: "AXButton" } },
  ]) await assert.rejects(observe(option), { code: "invalid_request" });
  delete browser.supportsComputerRow;
  await assert.rejects(observe(), { code: "unavailable" });
  assert.equal(reads.length, 0);
});

test("row-scoped handles never become an ordinary form, targetless, point, drag or alternate ref action", async () => {
  const { manager, observe, act, calls, reads } = fixture();
  const first = await observe();
  for (const extras of [
    { action: "form", fields: [{ ref, action: "check" }] }, { action: "reload", target: undefined },
    { action: "drag", destination: { ref } }, { action: "double_click" }, { action: "press", key: "Enter" },
    { target: { point: { x: 0.1, y: 0.1 } } }, { target: { ref: "private-row" } }, { target: { ref: "sibling" } },
    { input_mode: "trusted" }, { input_mode: "auto" }, { input_mode: undefined }, { post_screenshot: "always" },
    { expect: { locate } }, { expect: { text: "Ready" } }, { url: "https://example.test/" }, { wait_for: "complete" },
  ]) await assert.rejects(act(first, extras));
  await assert.rejects(manager.observe({ surface, view: "changes", since_snapshot_id: first.snapshot_id }), { code: "conflict" });
  assert.equal(calls.length, 0);
  assert.equal(reads.length, 1);
  assert.equal(manager.snapshots.items.size, 1);
});

test("ambiguous, cropped and absent rows publish no executable capability", async () => {
  for (const status of ["ambiguous", "incomplete", "not_found"]) {
    const { observe, act, calls } = fixture([response(status)]);
    const result = await observe({ view: "compact" });
    assert.equal(result.locate.status, status);
    assert.equal(result.locate.ref, null);
    assert.deepEqual(result.controls, []);
    await assert.rejects(act(result), { code: "conflict" });
    assert.equal(calls.length, 0);
  }
});

test("a missing private marker, sibling frames, duplicate refs or coercible state cannot establish proof", async () => {
  for (const mutate of [
    (s) => { delete s._machine_row; }, (s) => { delete s.semantic.selection.row_scoped; },
    (s) => { s.semantic.frames_truncated = true; }, (s) => { s.semantic.frames[0].truncated = true; },
    (s) => { s.semantic.frames[0].document.scan_truncated = true; },
    (s) => { s.semantic.frames.push({ ...s.semantic.frames[0], frame_id: 1 }); },
    (s) => { s.semantic.frames[0].elements[0].visible = "true"; }, (s) => { s._machine_row.frame_id = [0]; },
    (s) => { s.semantic.frames[0].elements[0].name = "Export all"; },
    (s) => { s.semantic.frames[0].elements[0].sensitive = true; },
    (s) => { s._machine_row.guard.table_ref = ref; }, (s) => { s._machine_row.guard.role = "link"; },
    (s) => { s._machine_row.guard.within_row = "nearby"; }, (s) => { s._machine_row.match_count = 2; },
  ]) {
    const sample = response();
    mutate(sample);
    const { observe, calls, manager } = fixture([sample]);
    await assert.rejects(observe(), { code: "unavailable" });
    assert.equal(calls.length, 0);
    assert.equal(manager.snapshots.items.size, 0);
  }
});

test("preflight catches changed table, header, row, button and navigation before claim", async () => {
  for (const mutate of [
    (s) => { s._machine_row.guard.table_ref = "other-table"; }, (s) => { s._machine_row.guard.header_ref = "other-header"; },
    (s) => { s._machine_row.guard.row_ref = "reused"; }, (s) => { s.semantic.frames[0].elements[0].id = "replacement"; },
    (s) => { s.tab_id = 10; }, (s) => { s._machine_history_entry_key = "other"; },
    (s) => { s.semantic.frames[0].document.epoch = s.capture.semantic_epoch = "new"; },
    (s) => { s._machine_row.ref = s.semantic.frames[0].elements[0].ref = "sibling"; },
    (s) => { Object.assign(s, response("ambiguous")); },
  ]) {
    const replacement = response();
    mutate(replacement);
    const { manager, observe, act, calls } = fixture([response(), replacement]);
    const first = await observe();
    await assert.rejects(act(first), { code: "conflict" });
    assert.equal(manager.snapshots.items.has(first.snapshot_id), true);
    assert.equal(calls.length, 0);
  }
});

test("read-only waiting binds the initial document and never opens a second tab or issues input", async () => {
  const { observe, calls, reads, manager } = fixture([response("not_found"), response()]);
  const first = await observe({ locate: { ...locate, wait_ms: 600 } });
  assert.equal(first.locate.attempts, 2);
  assert.equal(first.locate.waited_ms, 100);
  assert.equal(reads[1].tab_id, 9);
  assert.equal(manager.snapshots.items.size, 1);
  assert.equal(calls.length, 0);
  const moved = response();
  moved._machine_history_entry_key = "elsewhere";
  const other = fixture([response("not_found"), moved]);
  await assert.rejects(other.observe({ locate: { ...locate, wait_ms: 600 } }), { code: "conflict" });
  assert.equal(other.manager.snapshots.items.size, 0);
});

test("timeout or cancellation during the read-only recheck cannot issue an input", async () => {
  for (const code of ["timeout", "cancelled"]) {
    let clock = 0;
    let cancelled = false;
    const options = { now: () => clock, throwIfCancelled() { if (cancelled) throw new BridgeError("cancelled", "cancelled"); } };
    const { observe, act, calls, manager } = fixture(undefined, {
      options, onRead(n) { if (n === 2) { clock += 3000; cancelled = code === "cancelled"; } },
    });
    const first = await observe();
    await assert.rejects(act(first, { timeout_seconds: 3 }), { code });
    assert.equal(manager.snapshots.items.size, 1);
    assert.equal(calls.length, 0);
  }
});

test("two winning preflight checks cannot share the one-shot claim", async () => {
  const { observe, act, calls, manager } = fixture();
  const first = await observe();
  const results = await Promise.allSettled([act(first), act(first)]);
  assert.equal(calls.length, 1);
  assert.deepEqual(results.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  assert.equal(manager.snapshots.items.size, 0);
});

test("late refusals, unknown outcomes and malformed success envelopes never trigger fallback", async () => {
  for (const event of ["refused", "lost", "wrong_tab", "missing_guard", "wrong_mode", "interrupted"]) {
    const { observe, act, calls, manager } = fixture(undefined, { onAct() {
      if (event === "refused") throw new BridgeError("conflict", "private-fixture", { details: { side_effects_started: false } });
      if (event === "lost") throw new BridgeError("execution_failed", "private-fixture", { details: { effect_settlement: "unknown" } });
      if (event === "interrupted") throw new Error("private-fixture");
      if (event === "wrong_tab") return { ...success, tab_id: 77 };
      if (event === "missing_guard") return { ...success, row_verified: undefined };
      return { ...success, input_mode: "trusted" };
    } });
    const first = await observe();
    if (event === "refused") await assert.rejects(act(first), { code: "conflict" });
    else {
      const result = await act(first);
      assert.equal(result.dispatch_status, "unknown");
      assert.equal(result.effect_status, "unknown");
      assert.equal(result.retry_guidance.same_action_retry_allowed, false);
      assert.doesNotMatch(JSON.stringify(result), /private-/);
    }
    await assert.rejects(act(first), { code: "conflict" });
    assert.equal(manager.snapshots.items.size, 0);
    assert.equal(calls.length, 1);
  }
});
