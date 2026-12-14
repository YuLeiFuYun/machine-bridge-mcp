import assert from "node:assert/strict";
import test from "node:test";
import { compareViews, computerNavigationOutputSamples, navigationTask } from "./fixtures/computer-navigation.mjs";
import { withIsolatedChromium } from "./fixtures/isolated-chromium.mjs";

async function benchmark(t, page) {
  // Same delayed panel, independent state. The old flow has to locate the
  // next control in a separate public call. Neither path clicks it implicitly.
  const baseline = await (await navigationTask({ page })).complete(false);
  const verified = await (await navigationTask({ page })).complete(true);
  assert.equal(baseline.calls, 4);
  assert.equal(verified.calls, 3);
  assert.ok(verified.inspections >= 3);
  const { full, compact, changes } = await compareViews(page);
  const bytes = [full, compact, changes].map(view => Buffer.byteLength(JSON.stringify(view)));
  assert.ok(bytes[2] < bytes[1] && bytes[1] < bytes[0], "expected one change to cost less than the full set");
  for (const view of [compact, changes]) {
    assert.doesNotMatch(JSON.stringify(view), /private-ax-identity|_machine_|owner_window_bounds|backend_node_id|imageContent/u);
  }
  t.diagnostic(JSON.stringify({ surface: page ? "renderer" : "synthetic AX", baseline, verified, fullCompactChangesBytes: bytes }));
}

async function stopped(page, fault, reason) {
  const task = await navigationTask({ page, fault });
  const { result, target } = await task.open();
  assert.equal(result.dispatch_status, fault === "lost" ? "unknown" : "completed");
  assert.equal(result.verification.reason, reason);
  assert.equal(result.effect_status, fault === "never" ? "not_observed" : "unknown");
  assert.equal(result.verification.matched, false);
  assert.ok(!result.next_target);
  assert.equal(result.retry_guidance.same_action_retry_allowed, false);
  assert.doesNotMatch(JSON.stringify(result), /private dispatch detail|private-ax-identity/u);
  // A replay of the consumed input snapshot must never reach the backend.
  await assert.rejects(task.click(target), error => error.details?.reason === "snapshot_missing_or_expired");
  assert.deepEqual(await task.state(), { clicks: ["open"], finished: false });
}

test("application: locate a delayed panel, use its new ref and compare dense views", async t => {
  await benchmark(t);
});
for (const [fault, reason] of [
  ["duplicate", "locate_ambiguous"], ["truncated", "locate_incomplete"],
  ["drift", "locate_target_changed"], ["cancel", "locate_cancelled"],
  ["never", "locate_not_found"], ["timeout", "locate_timeout"], ["lost", "locate_dispatch_unknown"],
]) {
  test("application: stop after one click on " + fault, () => stopped(undefined, fault, reason));
}

test("computer navigation output samples exercise a real manager without a browser dependency", async () => {
  const samples = await computerNavigationOutputSamples();
  assert.equal(samples.length, 5);
  assert.doesNotMatch(JSON.stringify(samples), /private dispatch detail|private-ax-identity/u);
});

test("offline Chromium: use production DOM renderer, stop on document replacement and unknown dispatch", async t => {
  const available = await withIsolatedChromium(async page => {
    t.diagnostic(page.version);
    await benchmark(t, page);
    await stopped(page, "drift", "locate_target_changed");
    await stopped(page, "lost", "locate_dispatch_unknown");
    assert.deepEqual(page.requests, []);
    assert.deepEqual(page.errors, []);
  });
  if (!available) t.skip("no local Chromium installation");
});
