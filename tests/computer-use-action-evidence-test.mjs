import assert from "node:assert/strict";
import { test } from "node:test";
import { BridgeError } from "../src/local/core/errors.mjs";
import { observationDiff } from "../src/local/automation/computer-use-observation.mjs";
import {
  appCheckboxSnapshot, appSnapshot, appStub, browserSnapshot, browserStub, managerWith,
} from "./fixtures/computer-use/common.mjs";

const browserFrame = () => browserSnapshot("https://example.test/editor", "e1", "document-one");

async function browserFixture({ before = browserFrame(), after = structuredClone(before), backend, wait, ...options } = {}) {
  const calls = [];
  if (backend) before.frames[0].elements[0]._machine_backend_node_id = 37;
  const browser = browserStub({ inspectQueue: [before, after], calls });
  if (backend) browser.backendNodeAction = async (args) => {
    calls.push({ kind: "backend-act", args });
    return backend();
  };
  if (wait) browser.wait = wait;
  const manager = managerWith({ browser, ...options });
  const observed = await manager.observe({ surface: "browser", include_screenshot: false });
  const act = (extra = {}) => manager.act({
    surface: "browser", snapshot_id: observed.snapshot_id, action: "click", target: { ref: "e1" }, post_screenshot: "never", ...extra,
  });
  return { act, calls, browser };
}

test("an ambiguous or malformed trusted handoff cannot dispatch again via auto mode", async () => {
  for (const backend of [
    () => null, () => undefined, () => false, () => ({}), () => ({ ok: "true" }), () => ({ ok: false }),
    () => ({ ok: true, tab_id: 42 }),
    ...["pending", "unknown"].map((effect_settlement) => () => {
      throw new BridgeError("timeout", "snapshot backend trusted input unavailable before dispatch", {
        details: { effect_settlement },
      });
    }),
  ]) {
    const { act, calls } = await browserFixture({ backend });
    const result = await act();
    assert.equal(calls.filter((entry) => entry.kind === "backend-act").length, 1);
    assert.equal(calls.filter((entry) => entry.kind === "act").length, 0);
    assert.equal(result.dispatch_status, "unknown");
    assert.equal(result.effect_status, "unknown");
    assert.equal(result.retry_guidance.same_action_retry_allowed, false);
    await assert.rejects(act(), (error) => error.details?.reason === "snapshot_missing_or_expired");
  }
});

test("preflight requires affirmative wait evidence bound to the intended tab", async () => {
  for (const reply of [null, { ok: "true" }, { ok: true, tab_id: 42 }, { ok: true, condition: { matched: false } }]) {
    const { act, calls } = await browserFixture({ wait: async () => reply });
    await assert.rejects(act(), (error) => error.details?.reason === "stale_snapshot");
    assert(!calls.some((entry) => entry.kind === "act"));
  }
});

test("a missing or unrelated wait result cannot confirm a postcondition", async () => {
  for (const reply of [null, { ok: false }, { ok: true, tab_id: 42 }, { ok: true, condition: { matched: false } }]) {
    const { act } = await browserFixture({ wait: async (args) => args.state === "attached" ? { ok: true } : reply });
    const result = await act({ expect: { text: "Saved" } });
    assert.equal(result.dispatch_status, "completed");
    assert.equal(result.effect_status, "unknown");
    assert.equal(result.verification.inconclusive, true);
  }
});

test("an unrelated page change cannot satisfy a URL that no longer matches", async () => {
  const after = browserFrame();
  after.title = "Changed";
  const { act } = await browserFixture({ after });
  const result = await act({ expect: { url_contains: "/saved", semantic_change: true } });
  assert.equal(result.effect_status, "not_observed");
  assert.equal(result.verification.post_checks.find((entry) => entry.condition === "url_contains").matched, false);
});

test("missing frames, truncated scans and partial AX trees are not evidence of unchanged content", () => {
  const before = { surface: "browser", semantic: browserFrame() };
  const next = structuredClone(before);
  next.semantic.frames = [];
  assert.equal(observationDiff(before, next).semantic_changed, null);
  for (const accessibility of [
    { available: true, nodes: [] },
    { available: true, nodes: [], failed_frame_count: 1 },
    { available: true, nodes: [], truncated: true },
  ]) {
    const after = structuredClone(before);
    after.semantic.accessibility = accessibility;
    assert.equal(observationDiff(before, after).semantic_changed, null);
    if (accessibility.failed_frame_count) assert.equal(observationDiff(after, after).semantic_changed, null);
  }
});

test("a bounded scan cannot establish that its omitted target detached", async () => {
  const after = browserFrame();
  after.frames[0].elements = [];
  after.frames[0].document.scan_truncated = true;
  const { act } = await browserFixture({ after });
  const result = await act({ expect: { target_state: "detached" } });
  assert.equal(result.effect_status, "unknown");
  assert.equal(result.verification.inconclusive, true);
});

async function applicationFixture(initial, live, post, options = {}) {
  const calls = [];
  const applications = appStub({ inspectQueue: [initial, live, post], repeatLastInspect: true, calls });
  const manager = managerWith({ applications, ...options });
  const observed = await manager.observe({ surface: "application", application: "Notes", include_screenshot: false });
  const act = (extra = {}) => manager.act({
    surface: "application", snapshot_id: observed.snapshot_id, action: "click", target: { ref: "a0" },
    post_screenshot: "never", ...extra,
  });
  return { act, calls, applications };
}

test("a recycled identifier, new sibling, lost keyboard focus or changed toggle blocks dispatch", async () => {
  for (const patch of [{ role: "AXButton" }, { sensitive: true }, { enabled: false }, { name: "Other" }, { focused: false }, null]) {
    const before = appSnapshot(true, true);
    const current = structuredClone(before);
    if (patch) Object.assign(current.elements[0], patch);
    else current.elements.push({ ...current.elements[0], index: 1, focused: false });
    const { act, calls } = await applicationFixture(before, current, before);
    await assert.rejects(act({ action: "key_press", key: "Enter" }), (error) => error.details?.reason === "stale_snapshot");
    assert(!calls.some((entry) => entry.kind === "operate"));
  }
  const { act, calls } = await applicationFixture(appCheckboxSnapshot(false), appCheckboxSnapshot(true), appCheckboxSnapshot(false));
  await assert.rejects(act(), (error) => error.details?.reason === "stale_snapshot");
  assert(!calls.some((entry) => entry.kind === "operate"));
});

test("an explicit broad change cannot replace a checkbox click's intrinsic postcondition", async () => {
  const initial = appCheckboxSnapshot(false);
  const post = appCheckboxSnapshot(false);
  post.elements[0].focused = true;
  const { act } = await applicationFixture(initial, initial, post);
  const result = await act({ expect: { semantic_change: true } });
  assert.equal(result.observed_diff.semantic_changed, true);
  assert.equal(result.effect_status, "not_observed");
  assert.equal(result.verification.post_checks.find((entry) => entry.condition === "target_checked").matched, false);
});

test("missing checked-state evidence is inconclusive, not a negative result", async () => {
  const initial = appCheckboxSnapshot(false);
  const { act } = await applicationFixture(initial, initial, appCheckboxSnapshot(null));
  const result = await act({ action: "check" });
  assert.equal(result.effect_status, "unknown");
  assert.equal(result.verification.inconclusive, true);
});

test("ordinary late DOM and AX reads cannot publish an actionable snapshot", async () => {
  for (const surface of ["browser", "application"]) {
    for (const view of ["full", "compact"]) {
      let clock = 0;
      const browser = browserStub({ inspectQueue: [browserFrame()] });
      const applications = appStub({ inspectQueue: [appSnapshot(true, false)] });
      const backend = surface === "browser" ? browser : applications;
      const key = surface === "browser" ? "observeComputer" : "inspectApplication";
      const original = backend[key];
      backend[key] = async (args) => {
        const snapshot = await original(args);
        clock += 2000;
        return snapshot;
      };
      const manager = managerWith({ browser, applications, now: () => clock });
      const target = surface === "browser" ? { tab_id: 41 } : { application: "Notes" };
      await assert.rejects(manager.observe({ surface, view, ...target, include_screenshot: false, timeout_seconds: 2 }),
        (error) => error.code === "timeout" && error.details?.side_effects_started === false);
      assert.equal(manager.snapshots.items.size, 0);
    }
  }
});

test("late browser post-state preserves the dispatch but supplies no continuation authority", async () => {
  let clock = 0;
  const { act, calls, browser } = await browserFixture({ now: () => clock });
  const read = browser.observeComputer;
  browser.observeComputer = async (args) => {
    const snapshot = await read(args);
    clock += 1200;
    return snapshot;
  };
  const send = browser.act;
  browser.act = async (args) => {
    clock += 1800;
    return send(args);
  };
  const result = await act({ timeout_seconds: 3, expect: { target_state: "visible" } });
  assert.equal(result.dispatch_status, "completed");
  assert.equal(result.effect_status, "unknown");
  assert.equal(result.post_snapshot_id, null);
  assert.match(result.post_observation_error, /error_class=timeout/);
  assert.equal(result.retry_guidance.same_action_retry_allowed, false);
  assert.equal(calls.filter((entry) => entry.kind === "act").length, 1);
});

test("expired verification cannot confirm a later wait or reissue input", async () => {
  let clock = 0;
  const { act, calls } = await browserFixture({
    now: () => clock,
    wait: async (args) => {
      if (args.text) clock += 1001;
      return { ok: true };
    },
  });
  const result = await act({ expect: { text: "Saved" }, verify_timeout_seconds: 1 });
  assert.equal(result.dispatch_status, "completed");
  assert.equal(result.effect_status, "unknown");
  assert.equal(result.verification.inconclusive, true);
  assert.equal(calls.filter((entry) => entry.kind === "act").length, 1);
});

test("expired post capture never turns late focus evidence into a confirmed effect", async () => {
  let clock = 0;
  const initial = appSnapshot(true, false);
  const { act, calls, applications } = await applicationFixture(initial, initial, appSnapshot(true, true), { now: () => clock });
  const inspect = applications.inspectApplication;
  applications.inspectApplication = async (args) => {
    const result = await inspect(args);
    if (calls.some((entry) => entry.kind === "operate")) clock += 1001;
    return result;
  };
  const result = await act({ action: "focus", verify_timeout_seconds: 1 });
  assert.equal(result.dispatch_status, "completed");
  assert.equal(result.effect_status, "unknown");
  assert.equal(result.verification.inconclusive, true);
  assert.equal(calls.filter((entry) => entry.kind === "operate").length, 1);
});

test("missing or conflicting browser document evidence cannot authorize reusable local refs", async () => {
  for (const reply of [null, { tab_id: 41 }, { tab_id: 42, document_epoch: "document-one" },
    { tab_id: 41, url: "https://example.test/other", document_epoch: "document-one" }]) {
    const { browser, act, calls } = await browserFixture();
    browser.documentState = async () => reply;
    await assert.rejects(act(), (error) => ["stale_snapshot", "browser_document_preflight_unavailable"].some((reason) => reason === error.details?.reason));
    assert(!calls.some((entry) => entry.kind === "act"));
  }
});

test("cancellation after readonly preflight preserves the action claim; expiry during preflight does not", async () => {
  let cancelled = false;
  let now = 1;
  const { act, browser, calls } = await browserFixture({
    now: () => now,
    throwIfCancelled: () => { if (cancelled) throw new BridgeError("cancelled", "test cancellation"); },
  });
  browser.wait = async () => { cancelled = true; return { ok: true }; };
  await assert.rejects(act(), (error) => error.code === "cancelled");
  cancelled = false;
  browser.wait = async () => { now += 601_000; return { ok: true }; };
  await assert.rejects(act({ timeout_seconds: 60 }), (error) => error.code === "timeout");
  await assert.rejects(act(), (error) => error.details?.reason === "snapshot_missing_or_expired");
  assert(!calls.some((entry) => entry.kind === "act"));
});

test("successful navigation metadata is distinct from missing action settlement", async () => {
  const { browser, act } = await browserFixture();
  browser.act = async () => ({ tab_id: 41, tab_metadata_verified: false });
  const result = await act({ action: "navigate", url: "https://example.test/next", target: undefined });
  assert.equal(result.dispatch_status, "completed");
  assert.equal(result.dispatch.tab_metadata_verified, false);
  assert.equal(result.effect_status, "unknown");
  const initial = appSnapshot(true, false);
  const fixture = await applicationFixture(initial, initial, initial);
  fixture.applications.operateApplication = async () => ({ ok: "true" });
  const unknown = await fixture.act();
  assert.equal(unknown.dispatch_status, "unknown");
  assert.equal(unknown.retry_guidance.same_action_retry_allowed, false);
});

test("global selection omissions cannot prove detachment even with a complete per-frame scan", async () => {
  const after = browserFrame();
  after.frames[0].elements = [];
  after.selection = { candidate_truncated: true };
  const { act } = await browserFixture({ after });
  const result = await act({ expect: { target_state: "detached" } });
  assert.equal(result.effect_status, "unknown");
  assert.equal(result.observed_diff.semantic_changed, null);
});

test("an omitted target from a shallower post tree does not prove absence", async () => {
  const initial = appSnapshot(true, true);
  const { act } = await applicationFixture(initial, initial, { ...initial, elements: [] });
  const result = await act({ post_max_depth: 1, expect: { target_exists: false } });
  assert.equal(result.effect_status, "unknown");
  assert.equal(result.verification.inconclusive, true);
});

test("late resource verification disposes its one-shot handle even when dispatch exhausts the action budget", async () => {
  let clock = 0;
  const initial = appSnapshot(true, true);
  const { act, calls, applications } = await applicationFixture(initial, initial, initial, { now: () => clock });
  const operate = applications.operateApplication;
  applications.operateApplication = async (args) => {
    clock += 2001;
    return operate(args);
  };
  const result = await act({ action: "set_value", value_resource: "test-input", timeout_seconds: 2 });
  assert.equal(result.effect_status, "unknown");
  assert.equal(calls.filter((entry) => entry.kind === "discard-value").length, 1);
  assert.equal(calls.filter((entry) => entry.kind === "operate").length, 1);
});

test("malformed readback evidence and unsupported reason text cannot cross the verification boundary", async () => {
  for (const reply of [{ supported: true }, { supported: true, matched: "true" },
    { supported: false, reason: "private-fixture-marker" }]) {
    const initial = appSnapshot(true, true);
    const { act, applications } = await applicationFixture(initial, initial, initial);
    applications.verifyApplicationValue = async () => reply;
    const result = await act({ action: "set_value", value: "demo" });
    assert.equal(result.effect_status, "unknown");
    assert.doesNotMatch(JSON.stringify(result), /private-fixture-marker/);
  }
});

test("point settlement outranks stale-looking error text and never permits input replay", async () => {
  for (const action of ["click", "drag", "scroll"]) {
    const before = browserFrame();
    const calls = [];
    const pointActionError = new BridgeError("timeout", "visual snapshot changed before trusted input; observe again", {
      details: { effect_settlement: "pending" },
    });
    const browser = browserStub({ inspectQueue: [before, before], enhanced: true, pointActionError, calls });
    const manager = managerWith({ browser });
    const observed = await manager.observe({ surface: "browser" });
    const result = await manager.act({
      surface: "browser", snapshot_id: observed.$mcp.structuredContent.snapshot_id, action, post_screenshot: "never",
      target: { point: { x: 0.2, y: 0.3 } },
      ...(action === "scroll" ? { delta_y: 30 } : {}),
      ...(action === "drag" ? { destination: { point: { x: 0.6, y: 0.7 } } } : {}),
    });
    assert.equal(result.dispatch_status, "unknown");
    assert.equal(result.retry_guidance.same_action_retry_allowed, false);
    assert.equal(calls.filter((entry) => entry.kind === "point-act").length, 1);
    assert(!calls.some((entry) => entry.kind === "act"));
  }
});

test("semantic refs with no positive identity do not reach browser dispatch", async () => {
  const before = browserFrame();
  before.frames[0].elements[0] = { ref: "e1" };
  const { act, calls } = await browserFixture({ before });
  await assert.rejects(act(), (error) => error.details?.reason === "stale_snapshot");
  assert(!calls.some((entry) => entry.kind === "act"));
});
