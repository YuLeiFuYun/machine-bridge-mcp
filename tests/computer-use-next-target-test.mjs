import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_TOOL_RESULT_BYTES } from "../src/local/core/tool-result.mjs";
import { BridgeError } from "../src/local/core/errors.mjs";
import { appSnapshot, appStub, browserSnapshot, browserStub, managerWith } from "./fixtures/computer-use/common.mjs";

const expect = { locate: { role: "menuitem", name: "Save As", state: "enabled" } };
function page(...items) {
  const snapshot = browserSnapshot("https://example.test/editor", "file", "editor");
  const frame = snapshot.frames[0];
  frame.frame_id = 0;
  frame.elements[0].name = "File";
  for (const changes of items) frame.elements.push({
    ref: "save", tag: "button", role: "menuitem", name: "Save As", enabled: true, visible: true, ...changes,
  });
  snapshot.total_elements = frame.elements.length;
  return snapshot;
}

async function setup(after, { before = page(), options = {}, managerOptions = {} } = {}) {
  const calls = [];
  const browser = browserStub({ calls, inspectQueue: [before, ...after], ...options });
  const manager = managerWith({ browser, ...managerOptions });
  const first = await manager.observe({ surface: "browser", tab_id: 41, include_screenshot: false });
  const act = (args = {}) => manager.act({
    surface: "browser", action: "click", target: { ref: "file" }, snapshot_id: first.snapshot_id, expect, ...args,
  });
  const writes = () => calls.filter(({ kind }) => kind === "act");
  return { act, manager, browser, calls, writes, first };
}

function stopped(result, reason, dispatch = "completed") {
  assert.equal(result.dispatch_status, dispatch);
  assert.equal(result.effect_status, reason === "locate_not_found" ? "not_observed" : "unknown");
  assert.equal(result.verification.reason, reason);
  assert.equal(result.verification.matched, false);
  assert.equal(result.next_target, undefined);
  assert.equal(result.post_snapshot_id, null);
  assert.equal(result.retry_guidance.same_action_retry_allowed, false);
  assert.equal(result.retry_guidance.next_step, "computer_observe");
}

test("a menu click waits inside act, publishes only the verified snapshot, and never selects a second item", async () => {
  const { act, manager, calls, writes } = await setup([page(), page({ enabled: false }), page({}), page()]);
  const result = await act();
  assert.equal(result.dispatch_status, "completed");
  assert.equal(result.effect_status, "confirmed");
  assert.equal(result.verification.reason, "locate_unique");
  assert.equal(result.verification.attempts, 3);
  assert.equal(result.verification.waited_ms, 300);
  assert.deepEqual(result.next_target, { ref: "save", snapshot_id: result.post_snapshot_id });
  assert.deepEqual([...manager.snapshots.items.keys()], [result.post_snapshot_id]);
  const captures = calls.filter(({ kind }) => kind === "observe");
  assert.equal(captures.length, 4);
  assert(captures.every(({ args }) => args.tab_id === 41 && !args.include_screenshot && !args.include_values));
  await assert.rejects(act(), { code: "conflict" });
  await assert.rejects(act({ snapshot_id: result.post_snapshot_id, expect: undefined }), { code: "conflict" });
  assert.deepEqual(writes().map(({ args }) => args.selector.ref), ["file"]);
  const next = { snapshot_id: result.next_target.snapshot_id, target: { ref: result.next_target.ref }, expect: undefined };
  await act(next);
  await assert.rejects(act(next), { code: "conflict" });
  assert.deepEqual(writes().map(({ args }) => args.selector.ref), ["file", "save"]);
});

test("mixed and intrinsic expectations, non-ref actions and pre-existing matches reject before consuming anything", async () => {
  const { act, writes, manager } = await setup([]);
  for (const options of [
    { expect: { ...expect, text: "Save As" } }, { expect: { locate: { wait_ms: 100, name: "File" } } },
    { expect: { locate: { name: "Open", state: "disabled" } } }, { expect: { locate: {} } },
    { action: "check" }, { wait_for: "complete" }, { action: "reload", target: undefined },
  ]) await assert.rejects(act(options), { code: "invalid_request" });
  await assert.rejects(act({ expect: { locate: { name: "File" } } }), { code: "conflict" });
  assert.equal(manager.snapshots.items.size, 1);
  assert.equal(writes().length, 0);
});

test("ambiguity, missing coverage and document replacement stop at the first uncertain sample", async () => {
  const incomplete = page({});
  incomplete.frames[0].truncated = true;
  const changed = page({});
  changed.frames[0].document.epoch = "other";
  const wrongTab = page({});
  wrongTab.tab_id++;
  for (const [sample, reason] of [
    [page({}, { ref: "second" }), "locate_ambiguous"], [incomplete, "locate_incomplete"],
    [changed, "locate_target_changed"], [wrongTab, "locate_target_changed"],
    [page({ enabled: null }), "locate_incomplete"],
  ]) {
    const { act, writes, manager } = await setup([sample, page({})]);
    const result = await act();
    stopped(result, reason);
    assert.equal(result.verification.attempts, 1);
    assert.equal(manager.snapshots.items.size, 0);
    assert.equal(writes().length, 1);
  }
});

test("a lookalike inside another unchanged frame is not a continuation", async () => {
  const before = page();
  before.frames.push({ frame_id: 9, document: { url: "https://example.test/frame", epoch: "child" }, elements: [], truncated: false });
  const after = structuredClone(before);
  after.frames[1].elements.push(page({}).frames[0].elements[1]);
  after.total_elements++;
  const { act, writes } = await setup([after], { before });
  stopped(await act(), "locate_wrong_frame");
  assert.equal(writes().length, 1);
});

test("confirmed absence uses a bounded backoff even when a caller supplies a long verification budget", async () => {
  const { act, writes, manager } = await setup(Array(12).fill(page()));
  const result = await act({ timeout_seconds: 60, verify_timeout_seconds: 60 });
  stopped(result, "locate_not_found");
  assert.equal(result.verification.attempts, 11);
  assert.equal(result.verification.waited_ms, 15000);
  assert.equal(manager.snapshots.items.size, 0);
  assert.equal(writes().length, 1);
});

test("unknown handoff cannot be promoted by a matching control or cause another write", async () => {
  const { act, writes, calls } = await setup([page({})], { options: { actResult: { ok: true, tab_id: 999 } } });
  const result = await act();
  stopped(result, "locate_dispatch_unknown", "unknown");
  assert.equal(result.verification.attempts, 0);
  assert.equal(calls.filter(({ kind }) => kind === "observe").length, 1);
  assert.equal(writes().length, 1);
});

test("cancellation, late captures and failed captures preserve the original dispatch receipt", async () => {
  for (const failure of ["cancelled", "timeout", "unavailable"]) {
    let clock = 0;
    let cancelled = false;
    const managerOptions = {
      now: () => clock,
      throwIfCancelled: () => { if (cancelled) throw new BridgeError("cancelled", "private-fixture"); },
      sleep: async (interval) => { clock += interval; cancelled = failure === "cancelled"; },
    };
    const { act, browser, writes, manager } = await setup([page(), page({})], { managerOptions });
    const original = browser.observeComputer;
    browser.observeComputer = async (args) => {
      if (failure === "unavailable") throw new Error("private-fixture");
      if (failure === "timeout") clock += 2200;
      return original(args);
    };
    const result = await act({ verify_timeout_seconds: 2 });
    stopped(result, "locate_" + failure);
    assert.equal(writes().length, 1);
    assert.equal(manager.snapshots.items.size, 0);
    assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
  }
});

test("the action deadline spans preflight, input and observation", async () => {
  let clock = 0;
  const { act, browser, writes, calls } = await setup([page({})], { managerOptions: { now: () => clock } });
  const original = browser.act;
  browser.act = async (args) => {
    clock += 2750;
    return original(args);
  };
  const result = await act({ timeout_seconds: 3, verify_timeout_seconds: 60 });
  stopped(result, "locate_timeout");
  assert.equal(writes().length, 1);
  assert.equal(calls.filter(({ kind }) => kind === "observe").length, 1);
});

test("post-handoff interruption remains unknown without another attempt or locator polling", async () => {
  for (const code of ["cancelled", "timeout", "network_error"]) {
    const { act, writes, manager } = await setup([page({})], { options: { actError: new BridgeError(code, "private-fixture") } });
    const result = await act();
    stopped(result, "locate_dispatch_unknown", "unknown");
    assert.equal(result.verification.attempts, 0);
    assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
    assert.equal(manager.snapshots.items.size, 0);
    assert.equal(writes().length, 1);
  }
});

test("browser RPC timeouts round down inside the shared verification budget", async () => {
  const { act, calls } = await setup([page(), page({})]);
  const result = await act({ verify_timeout_seconds: 3 });
  assert.equal(result.effect_status, "confirmed");
  assert.deepEqual(calls.filter(({ kind }) => kind === "observe").slice(1).map(({ args }) => args.timeout_seconds), [3, 2]);
});

test("a one-second verification budget permits one quick read despite a sub-millisecond clock tick", async () => {
  let clock = 1300;
  const { act, calls } = await setup([page({})], { managerOptions: { now: () => { clock += 0.01; return clock; } } });
  const result = await act({ verify_timeout_seconds: 1 });
  assert.equal(result.effect_status, "confirmed");
  assert.equal(result.verification.attempts, 1);
  assert.equal(calls.at(-1).args.timeout_seconds, 1);
});

test("one final screenshot must still match and is never attached to stale evidence", async () => {
  const { act, writes, calls } = await setup([page(), page({}), page()]);
  const result = await act({ post_screenshot: "always" });
  stopped(result, "locate_not_found");
  assert.deepEqual(calls.filter(({ kind }) => kind === "observe").map(({ args }) => args.include_screenshot), [false, false, false, true]);
  assert.equal(writes().length, 1);
});

test("dropping a large image preserves the single permitted next target, not the old ref", async () => {
  const { browser, act, writes } = await setup([page({}), page({})]);
  const read = browser.observeComputer;
  browser.observeComputer = async (args) => {
    const observed = await read(args);
    if (args.include_screenshot) observed.imageContent[0].data = "A".repeat(MAX_TOOL_RESULT_BYTES);
    return observed;
  };
  const result = await act({ post_screenshot: "always" });
  assert.equal(result.post_screenshot_included, false);
  assert.equal(result.result_budget_compacted, true);
  assert.equal(result.effect_status, "confirmed");
  assert.equal(result.continuation.reason, "locate_unique");
  assert.equal(result.continuation.previous_refs_reusable, false);
  assert.deepEqual(result.continuation.salient_post_refs, ["save"]);
  assert.deepEqual(result.next_target, { ref: "save", snapshot_id: result.post_snapshot_id });
  await assert.rejects(act({ snapshot_id: result.post_snapshot_id, expect: undefined }), { code: "conflict" });
  assert.equal(writes().length, 1);
});

test("competing calls against the same snapshot get at most one handoff", async () => {
  const { act, writes } = await setup([page({})]);
  const outcomes = await Promise.allSettled([act(), act()]);
  assert.equal(writes().length, 1);
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  assert.equal(outcomes.find(({ status }) => status === "fulfilled").value.next_target.ref, "save");
  assert.equal(outcomes.find(({ status }) => status === "rejected").reason.code, "conflict");
});

const bounds = { x: 50, y: 30, width: 800, height: 600 };
function application(withItem = false) {
  const frame = appSnapshot(true, false);
  const opener = {
    ...frame.elements[0], name: "File", identifier: "file", role: "AXButton", window_screen_box: bounds,
    screen_box: { x: 70, y: 40, width: 80, height: 30 },
  };
  frame.elements = [opener];
  if (withItem) frame.elements.push({
    ...opener, index: 1, name: "Save As", identifier: "save", role: "AXMenuItem",
    screen_box: { x: 70, y: 70, width: 80, height: 30 },
  });
  return frame;
}

async function appCase({ windowIds = [55], generations = ["g1"], first = application(), after = [application(), application(true)] } = {}) {
  const calls = [];
  const applications = appStub({
    calls, inspectQueue: [first, first, ...after], repeatLastInspect: true,
    windowStateResults: windowIds.map((id) => ({ window: { id, bounds } })),
    processGenerations: generations, operationProcessGeneration: "g1",
  });
  const manager = managerWith({ applications });
  const initial = await manager.observe({ surface: "application", application: "Notes", include_screenshot: false });
  const act = (args = {}) => manager.act({
    surface: "application", action: "click", snapshot_id: initial.snapshot_id,
    target: { ref: initial.semantic.elements[0].ref }, expect, ...args,
  });
  return { calls, manager, act };
}

test("a delayed macOS menu item is rebound to the window and usable only by a later explicit action", async () => {
  const { calls, manager, act } = await appCase();
  const result = await act();
  assert.equal(result.effect_status, "confirmed");
  assert.equal(result.verification.attempts, 2);
  assert.deepEqual([...manager.snapshots.items.keys()], [result.post_snapshot_id]);
  assert.equal(calls.filter(({ kind }) => kind === "operate").length, 1);
  await act({ snapshot_id: result.next_target.snapshot_id, target: { ref: result.next_target.ref }, expect: undefined });
  assert.deepEqual(calls.filter(({ kind }) => kind === "operate").map(({ args }) => args.selector.identifier), ["file", "save"]);
});

test("an AX screenshot consuming the verification budget prevents a second-stage semantic read", async () => {
  const { act, calls, manager } = await appCase({ after: [application(true)] });
  let clock = 1000;
  manager.now = () => clock;
  manager.applications.captureApplication = async (args) => {
    calls.push({ kind: "screen", args });
    clock += 1500;
    throw new Error("private-fixture");
  };
  const result = await act({ post_screenshot: "always", timeout_seconds: 30, verify_timeout_seconds: 2 });
  stopped(result, "locate_timeout");
  assert.equal(calls.filter(({ kind }) => kind === "inspect-app").length, 3);
  assert.equal(calls.at(-1).kind, "screen");
  assert.equal(calls.at(-1).args.timeout_seconds, 2);
  assert.equal(manager.snapshots.items.size, 0);
  assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
});

test("AX replacement windows, process generations and duplicate identifiers are never accepted", async () => {
  const duplicate = application(true);
  duplicate.elements[0].identifier = "save";
  for (const [options, reason] of [
    [{ windowIds: [55, 55, 56] }, "locate_target_changed"],
    [{ generations: ["g1", "g1", "g2"] }, "locate_target_changed"],
    [{ after: [duplicate] }, "locate_ambiguous"],
  ]) {
    const { act, calls, manager } = await appCase(options);
    stopped(await act(), reason);
    assert.equal(manager.snapshots.items.size, 0);
    assert.equal(calls.filter(({ kind }) => kind === "operate").length, 1);
  }
});

test("AX first-action window identity and intrinsic checks are protected before claim", async () => {
  const toggle = application();
  Object.assign(toggle.elements[0], { role: "AXDisclosureTriangle", expanded: false });
  for (const [options, code] of [[{ first: toggle }, "invalid_request"], [{ windowIds: [55, 56] }, "conflict"]]) {
    const { act, calls, manager } = await appCase(options);
    await assert.rejects(act(), { code });
    assert.equal(manager.snapshots.items.size, 1);
    assert.equal(calls.filter(({ kind }) => kind === "operate").length, 0);
  }
});
