import assert from "node:assert/strict";
import { test } from "node:test";
import { appButtonSnapshot, appSnapshot, appStub, browserSnapshot, browserStub, managerWith } from "./fixtures/computer-use/common.mjs";
import { rebindComputerRef } from "../src/local/automation/computer-use-locator.mjs";

function web(item = null) {
  const page = browserSnapshot("https://example.test/editor", "source", "epoch-top");
  const frame = page.frames[0];
  frame.frame_id = 0;
  Object.assign(frame.elements[0], { sensitive: false, tag: "button" });
  if (item) frame.elements.push({ ...frame.elements[0], name: "Details", ref: item });
  page.total_elements = frame.elements.length;
  return page;
}

test("full and compact browser refs both reject changed same-URL history before input", async () => {
  for (const view of ["full", "compact"]) {
    const calls = [];
    const browser = browserStub({ inspectQueue: [web()], calls, documentStateHistoryEntryKey: "other-entry" });
    const manager = managerWith({ browser });
    const first = await manager.observe({ surface: "browser", view, include_screenshot: false });
    await assert.rejects(manager.act({
      surface: "browser", snapshot_id: first.snapshot_id, action: "click", target: { ref: "source" },
    }), (error) => error.details?.reason === "stale_snapshot");
    assert.equal(manager.snapshots.items.has(first.snapshot_id), true);
    assert.equal(calls.filter(({ kind }) => kind === "act").length, 0);
  }
});

test("expect.locate does not cross a same-URL browser history entry", async () => {
  const changed = web("details");
  changed._machine_history_entry_key = "another-entry";
  const calls = [];
  const manager = managerWith({ browser: browserStub({ inspectQueue: [web(), changed], calls }) });
  const first = await manager.observe({ surface: "browser", view: "compact" });
  const result = await manager.act({ surface: "browser", action: "click", snapshot_id: first.snapshot_id,
    target: { ref: "source" }, expect: { locate: { name: "Details" } } });
  assert.equal(result.effect_status, "unknown");
  assert.equal(result.verification.reason, "locate_target_changed");
  assert.equal(result.next_target, undefined);
  assert.equal(calls.filter(({ kind }) => kind === "act").length, 1);
});

test("an explicit final image cannot hand off a replaced lookalike", async () => {
  const manager = managerWith({ browser: browserStub({ inspectQueue: [web(), web("first"), web("replacement")] }) });
  const first = await manager.observe({ surface: "browser", view: "compact" });
  const response = await manager.act({ surface: "browser", action: "click", snapshot_id: first.snapshot_id,
    target: { ref: "source" }, post_screenshot: "always", expect: { locate: { name: "Details" } } });
  const result = response.$mcp?.structuredContent ?? response;
  assert.equal(result.effect_status, "unknown");
  assert.equal(result.next_target, undefined);
  assert.equal(manager.snapshots.items.size, 0);
});

test("form rebind cannot ignore replacement of a sibling document or a new history entry", async () => {
  for (const cause of ["entry", "frame"]) {
    const before = web();
    before.frames.push({ frame_id: 8, elements: [], document: { url: "https://example.test/child", epoch: "a" }, truncated: false });
    const after = structuredClone(before);
    if (cause === "entry") after._machine_history_entry_key = "next-entry";
    else after.frames[1].document.epoch = "b";
    const manager = managerWith({ browser: browserStub({ inspectQueue: [before, after] }) });
    const capture = () => manager.capture({ surface: "browser", include_screenshot: false });
    assert.equal(rebindComputerRef(await capture(), await capture(), "source"), null);
  }
});

test("AX compact and changes preflight reject a same-bounds window replacement before input", async () => {
  for (const view of ["compact", "changes"]) {
    const bounds = { x: 50, y: 40, width: 800, height: 600 };
    const page = appButtonSnapshot("Open", "opener", { x: 70, y: 70, width: 60, height: 26 });
    page.elements[0].window_screen_box = bounds;
    const earlier = structuredClone(page);
    earlier.elements[0].enabled = false;
    const calls = [];
    const initial = view === "changes" ? [earlier, page] : [page];
    const applications = appStub({ inspectQueue: [...initial, page, page], calls,
      windowStateResults: [...initial.map(() => ({ window: { id: 11, bounds } })), { window: { id: 12, bounds } }] });
    const manager = managerWith({ applications });
    const observe = (options) => manager.observe({ surface: "application", application: "Notes", view: "compact", ...options });
    const first = await observe();
    const current = view === "changes" ? await observe({ view, since_snapshot_id: first.snapshot_id }) : first;
    assert.equal(current.controls.length, 1);
    await assert.rejects(manager.act({ surface: "application", action: "click", snapshot_id: current.snapshot_id,
      target: { ref: current.controls[0].ref } }), { code: "conflict" });
    assert.equal(calls.filter(({ kind }) => kind === "operate").length, 0);
    assert.equal(manager.snapshots.items.has(current.snapshot_id), true);
  }
});

function windowScene(ids, view = "full") {
  const bounds = { x: 50, y: 40, width: 800, height: 600 };
  const page = appButtonSnapshot("Open", "opener", { x: 70, y: 70, width: 60, height: 26 });
  page.elements[0].window_screen_box = bounds;
  page.frontmost = true;
  const focused = structuredClone(page);
  focused.elements[0].focused = true;
  const calls = [];
  const manager = managerWith({ applications: appStub({ calls, repeatLastInspect: true, inspectQueue: [page, page, focused],
    windowStateResults: ids.map((id) => id ? { window: { id, bounds } } : {}) }) });
  const observe = () => manager.observe({ surface: "application", application: "Notes", view, include_screenshot: false,
    locate: { name: "Open", role: "button", state: "enabled" } });
  const act = (snapshot, expect = { target_focused: true }, timeout_seconds) => manager.act({
    surface: "application", action: "click", snapshot_id: snapshot.snapshot_id, target: { ref: snapshot.locate.ref },
    post_screenshot: "never", expect, ...(timeout_seconds ? { timeout_seconds } : {}),
  });
  return { manager, calls, observe, act, operations: () => calls.filter(call => call.kind === "operate") };
}

test("AX full and compact reject a same-bounds window change before claiming the original snapshot", async () => {
  for (const view of ["full", "compact"]) {
    for (const changed of [12, null]) {
      const scene = windowScene([11, changed, 11], view);
      const first = await scene.observe();
      await assert.rejects(scene.act(first), error => error.details?.reason === "stale_snapshot");
      assert.equal(scene.operations().length, 0);
      assert.equal(scene.manager.snapshots.items.has(first.snapshot_id), true);
    }
  }
});

test("AX ref preflight allows for a slow scan without exceeding the action deadline", async () => {
  for (const [timeout, expected] of [[6, 6], [45, 20]]) {
    const scene = windowScene([11, 11, 11]);
    const first = await scene.observe();
    const offset = scene.calls.length;
    const result = await scene.act(first, { target_focused: true }, timeout);
    const recheck = scene.calls.slice(offset).find(call => call.kind === "inspect-app");
    assert.equal(recheck?.args.timeout_seconds, expected);
    assert.equal(recheck?.args.include_window_state, true);
    assert.equal(result.dispatch_status, "completed");
    assert.equal(scene.operations().length, 1);
  }
});

test("read back a value only in its original AX window", async () => {
  for (const id of [11, 12]) {
    const calls = [];
    const page = appSnapshot(true, true);
    const bounds = { x: 5, y: 4, width: 800, height: 600 };
    page.elements[0].window_screen_box = bounds;
    const manager = managerWith({ applications: appStub({ calls, inspectQueue: [page, page, page],
      windowStateResults: [11, 11, id].map(number => ({ window: { id: number, bounds } })),
      verifyApplicationValueResult: { supported: true, matched: true } }) });
    const first = await manager.observe({ surface: "application", application: "Notes", include_screenshot: false });
    const result = await manager.act({ surface: "application", action: "set_value", value: "example",
      snapshot_id: first.snapshot_id, target: { ref: "a0" }, post_screenshot: "never" });
    assert.equal(result.effect_status, id === 11 ? "confirmed" : "unknown");
    assert.equal(calls.filter(call => call.kind === "operate").length, 1);
    assert.deepEqual(calls.filter(call => call.kind === "verify-value").map(call => call.args.expected_window_id), id === 11 ? [11] : []);
  }
});

test("post-window replacement or missing identity cannot confirm even a negative target assertion", async () => {
  for (const view of ["full", "compact"]) {
    for (const id of [11, 12, null]) {
      for (const expect of [{ target_focused: true }, { target_exists: false }, { frontmost: true }]) {
        const scene = windowScene([11, 11, id], view);
        const first = await scene.observe();
        const result = await scene.act(first, expect);
        const same = id === 11;
        assert.equal(result.dispatch_status, "completed");
        assert.equal(result.effect_status, expect.frontmost ? "confirmed" : !same ? "unknown"
          : expect.target_focused ? "confirmed" : "not_observed");
        assert.equal(result.continuation.target_identity_continues, same);
        assert.equal(result.continuation.mapped_post_target_ref, same ? "a0" : null);
        assert.equal(result.continuation.reobserve_recommended, !same);
        assert.equal(result.retry_guidance.same_action_retry_allowed, false);
        assert.equal(scene.operations().length, 1);
        assert.equal(scene.operations()[0].args.expected_window_id, 11);
        assert.doesNotMatch(JSON.stringify(result), /window_id|_machine_window|process_generation/u);
        await assert.rejects(scene.act(first), { code: "conflict" });
        assert.equal(scene.operations().length, 1);
      }
    }
  }
});
