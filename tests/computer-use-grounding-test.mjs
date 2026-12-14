import assert from "node:assert/strict";
import test from "node:test";
import { projectSetOfMarks, renderSetOfMarksSvg } from "../src/local/automation/computer-use-marks.mjs";
import { buildContinuation, observationDiff } from "../src/local/automation/computer-use-diff.mjs";
import { appButtonSnapshot, appStub, browserSnapshot, browserStub, managerWith, PNG_A_BASE64 } from "./fixtures/computer-use/common.mjs";

const viewport = { width: 800, height: 600, scale: 1 };

test("marks keep thin edge targets inside the visible box and do not invent missing geometry", () => {
  const rect = { x: 799, y: 599, width: 8, height: 4 };
  const marks = projectSetOfMarks([
    { ref: "edge", rect },
    { ref: "malformed", rect: { ...rect, x: [17] } },
    { ref: "missing", rect: { width: 8, height: 4 } },
    { ref: "hidden", tag: "input", type: "hidden", rect },
    { ref: "fractional", rect: { x: -10, y: 5.5, width: 10.25, height: 0.5 } },
  ], viewport);
  assert.deepEqual(marks.map((mark) => [mark.mark_id, mark.ref]), [[1, "edge"], [2, "fractional"]]);
  assert.deepEqual(marks[0].center, { x: 799.5, y: 599.5 });
  assert.deepEqual(marks[1].center, { x: 0.125, y: 5.75 });
  const svg = renderSetOfMarksSvg(marks, viewport);
  assert.match(svg, /<text x="790" y="594"/, "the edge badge must be visible within the overlay");
});

function browserFixture(change) {
  const snapshot = browserSnapshot("https://example.test/", "button");
  snapshot.frames[0].frame_id = 0;
  const browser = browserStub({ inspectQueue: [snapshot], enhanced: true });
  const observe = browser.observeComputer;
  browser.observeComputer = async (args) => {
    const result = await observe(args);
    change(result);
    return result;
  };
  return managerWith({ browser });
}

test("a browser snapshot cannot redirect a request or mix two tabs", async () => {
  for (const change of [
    (result) => { result.tab_id = result.semantic.tab_id = 42; },
    (result) => { result.semantic.tab_id = 42; },
  ]) {
    const manager = browserFixture(change);
    await assert.rejects(manager.observe({ surface: "browser", tab_id: 41 }),
      (error) => error.code === "conflict" && error.details.reason === "stale_snapshot");
  }
});

test("only an aligned viewport supplies screenshot marks and point authority", async () => {
  for (const extra of [{ scale: 1.25 }, { offset_left: 12 }, { offset_top: [0] }, { width: "800" }]) {
    const manager = browserFixture((result) => Object.assign(result.viewport, extra));
    const observed = (await manager.observe({ surface: "browser", tab_id: 41, include_marks: true })).$mcp.structuredContent;
    assert.equal(observed.capabilities.snapshot_bound_visual_points, false);
    assert.equal(observed.set_of_marks_svg, undefined);
    await assert.rejects(manager.act({
      surface: "browser", snapshot_id: observed.snapshot_id, action: "click", target: { point: { x: 0.1, y: 0.1 } },
    }), (error) => error.code === "conflict" && error.details.reason === "visual_viewport_missing");
  }
  const manager = browserFixture((result) => Object.assign(result.viewport, { x: 200, y: 600 }));
  const observed = (await manager.observe({ surface: "browser", tab_id: 41, include_marks: true })).$mcp.structuredContent;
  assert.equal(observed.capabilities.snapshot_bound_visual_points, true);
  assert.equal(observed.set_of_marks[0].ref, "button");
});

test("a skipped browser image does not leave a digest or point authority", async () => {
  const manager = browserFixture((result) => { result.imageContent = []; });
  const observed = await manager.observe({ surface: "browser", tab_id: 41 });
  assert.equal(observed.capture.screenshot, false);
  assert.equal(observed.capture.screenshot_sha256, "");
  assert.equal(observed.capabilities.snapshot_bound_visual_points, false);
});

async function layeredPoint({ ambiguous }) {
  const bounds = { x: -1800, y: -120, width: 400, height: 300 };
  const shot = { window: { id: 25, bounds }, screenshot: { source: "macos_window", mime_type: "image/png", data: PNG_A_BASE64 } };
  const snapshot = appButtonSnapshot("Confirm", "confirm", { x: -1650, y: 0, width: 100, height: 60 });
  for (let i = 0; i < 4; i += 1) {
    snapshot.elements.push({
      ...snapshot.elements[0], identifier: "layer" + i, role: ambiguous && !i ? "AXButton" : "AXStaticText",
      screen_box: { x: -1610, y: 20, width: 20, height: 20 },
    });
  }
  const calls = [];
  // If an overlapping control disappears before preflight, we still may not guess
  // which hit was intended in the original snapshot.
  const live = structuredClone(snapshot);
  if (ambiguous) live.elements.shift();
  const applications = appStub({ calls, inspectQueue: [snapshot, live, live], screenshotResults: [shot, shot, shot] });
  const manager = managerWith({ applications });
  const observed = (await manager.observe({
    surface: "application", application: "Notes", include_marks: true,
  })).$mcp.structuredContent;
  const mark = observed.set_of_marks.find((item) => item.role === "AXButton" && item.bounds.width === 100);
  assert.deepEqual(mark.center, { x: 200, y: 150 });
  const act = () => manager.act({
    surface: "application", snapshot_id: observed.snapshot_id, action: "click",
    target: { point: { x: mark.center.x / bounds.width, y: mark.center.y / bounds.height } },
  });
  return { act, calls, mark };
}

test("four smaller decorative layers cannot hide the only button from semantic delivery", async () => {
  const { act, calls, mark } = await layeredPoint({ ambiguous: false });
  const { dispatch } = (await act()).$mcp.structuredContent;
  assert.equal(dispatch.coordinate_source, "accessibility_point_resolution");
  assert.equal(dispatch.semantic_point_candidates.length, 4);
  assert.ok(dispatch.semantic_point_candidates.some((candidate) => candidate.ref === mark.ref));
  assert.equal(calls.filter((call) => call.kind === "operate").length, 1);
  assert.equal(calls.some((call) => call.kind === "point-app"), false);
});

test("a fifth hit can make a click ambiguous even with a pixel backend available", async () => {
  const { act, calls } = await layeredPoint({ ambiguous: true });
  await assert.rejects(act, (error) => error.code === "conflict" && error.details.reason === "application_visual_snapshot_not_actionable");
  assert.equal(calls.filter((call) => call.kind === "inspect-app").length, 1, "reject before preflight can change the scene");
  assert.deepEqual(calls.filter(({ kind }) => kind === "operate" || kind === "point-app"), []);
});

test("no frame inventory is not a stable frame namespace", () => {
  const empty = { surface: "browser", capture: { semantic_epoch: "main" }, semantic: { frames: [], frames_truncated: false } };
  const diff = observationDiff(empty, empty);
  assert.equal(diff.frame_epoch_changed, null);
  assert.equal(buildContinuation(empty, empty, null, diff).stable_ref_namespace, false);
});

test("a surviving ref cannot be reused if a sibling frame now also exposes it", async () => {
  const before = browserSnapshot("https://example.test/", "same");
  const after = structuredClone(before);
  after.frames.push({ ...structuredClone(before.frames[0]), frame_id: 8, document: { url: "https://child.example/", epoch: "child" } });
  const manager = managerWith({ browser: browserStub({ inspectQueue: [before, after] }) });
  const observed = await manager.observe({ surface: "browser", tab_id: 41, include_screenshot: false });
  const result = await manager.act({ surface: "browser", action: "click", snapshot_id: observed.snapshot_id, target: { ref: "same" } });
  assert.equal(result.continuation.previous_target_ref_reusable, false);
});

test("an application identifier alone cannot map a replacement control", async () => {
  for (const replacement of [{ role: "AXCheckBox" }, { subrole: "AXCloseButton" }, { sensitive: true }]) {
    const before = appButtonSnapshot("Apply", "apply", { x: 90, y: 40, width: 60, height: 20 });
    const after = structuredClone(before);
    Object.assign(after.elements[0], replacement);
    const manager = managerWith({ applications: appStub({ inspectQueue: [before, before, after] }) });
    const observed = await manager.observe({ surface: "application", application: "Notes", include_screenshot: false });
    const result = await manager.act({ surface: "application", action: "click", snapshot_id: observed.snapshot_id, target: { ref: "a0" } });
    assert.equal(result.continuation.mapped_post_target_ref, null);
    assert.equal(result.continuation.target_identity_continues, false);
    assert.equal(result.retry_guidance.mapped_post_target_ref, undefined);
  }
});

test("an application crop retains subpixel geometry at a negative-origin display edge", async () => {
  const bounds = { x: -1800, y: -120, width: 400, height: 300 };
  const screenshotResult = { window: { id: 25, bounds }, screenshot: { source: "macos_window", mime_type: "image/png", data: PNG_A_BASE64 } };
  const before = appButtonSnapshot("Apply", "apply", { x: -1400.125, y: 0, width: 80, height: 20 });
  const manager = managerWith({ applications: appStub({ inspectQueue: [before], screenshotResult }) });
  const observed = (await manager.observe({
    surface: "application", application: "Notes", include_marks: true,
  })).$mcp.structuredContent;
  assert.deepEqual(observed.set_of_marks[0].center, { x: 399.9375, y: 130 });
  assert.match(observed.set_of_marks_svg, /x="399.875" y="120" width="0.125"/);
});
