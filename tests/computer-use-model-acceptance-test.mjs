import assert from "node:assert/strict";
import test from "node:test";
import { assertPrivateReceipt, computerUseModelOutputSamples, desktop } from "./fixtures/model-acceptance/desktop.mjs";
import { verifyModelReports } from "./fixtures/model-acceptance/usage.mjs";

// Count only the public observe/act boundary. Native reads, writes and model
// inference are different costs. The single-action path reuses full post-state.
for (const surface of ["browser", "application"]) {
  for (const count of [3, 6]) {
    test(`${surface}: same ${count} fields via singles, preview+apply or authorized apply`, async t => {
      const baseline = desktop(surface, "", count);
      await baseline.singles();
      assert.equal(baseline.calls.length, count + 1);
      const turns = [baseline.calls.length];
      for (const previewFirst of [true, false]) {
        const scene = desktop(surface, "", count);
        const observed = await scene.observe({ name: "城市" });
        assert.equal(observed.locate.status, "unique");
        if (previewFirst) {
          const preview = await scene.act(scene.plan(observed));
          assertPrivateReceipt(preview);
          assert.equal(preview.status, "preview");
          assert.deepEqual(scene.writes, []);
        }
        const receipt = await scene.act(scene.plan(observed, "apply"));
        assertPrivateReceipt(receipt);
        assert.equal(receipt.status, "completed", receipt.stop_reason);
        assert.equal(receipt.completed_count, count);
        scene.assertGoal();
        turns.push(scene.calls.length);
      }
      assert.deepEqual(turns, [count + 1, 3, 2]);
      t.diagnostic(`Public calls (singles / preview+apply / authorized apply): ${turns.join(" / ")}; ${count} writes on each path`);
    });
  }

  test(`${surface}: wait for unique evidence, abstain on equal siblings`, async () => {
    const delayed = desktop(surface, "delayed");
    const result = await delayed.observe({ name: "城市", wait_ms: 1500 });
    assert.equal(result.locate.status, "unique");
    assert.ok(result.locate.ref && delayed.captures() > 1);
    const twins = desktop(surface, "same-name");
    const ambiguous = await twins.observe({ name: "城市" });
    assert.equal(ambiguous.locate.status, "ambiguous");
    assert.equal(ambiguous.locate.ref, null);
    assert.deepEqual([...delayed.writes, ...twins.writes], []);
  });

  test(`${surface}: reorder controls without rerouting input to a sibling`, async () => {
    const scene = desktop(surface, "reorder");
    const receipt = await scene.act(scene.plan(await scene.observe(), "apply"));
    assert.equal(receipt.status, "completed", receipt.stop_reason);
    scene.assertGoal();
  });

  test(`${surface}: the last field clears the first; final readback stops without replay`, async () => {
    const scene = desktop(surface, "reset-prior");
    const receipt = await scene.act(scene.plan(await scene.observe(), "apply"));
    assertPrivateReceipt(receipt);
    assert.deepEqual(scene.writes, [0, 1, 2]);
    assert.deepEqual(scene.readbacks.at(-1), { field: 0, writes: 3 });
    assert.equal(receipt.status, "stopped");
    assert.equal(receipt.stop_reason, "prior_effect_unknown");
    assert.deepEqual(receipt.steps.map(step => step.effect_status), ["unknown", "unknown", "confirmed"]);
    assert.equal(receipt.completed_count, 1);
    assert.equal(receipt.retry_guidance.same_action_retry_allowed, false);
  });

  test(`${surface}: refuse expired and competing claims without additional input`, async () => {
    const expired = desktop(surface);
    const old = expired.plan(await expired.observe(), "apply");
    expired.advance(601_000);
    await assert.rejects(expired.act(old), error => error.details?.reason === "snapshot_missing_or_expired");
    assert.deepEqual(expired.writes, []);
    const scene = desktop(surface);
    const request = scene.plan(await scene.observe(), "apply");
    const races = await Promise.allSettled([scene.act(request), scene.act(request)]);
    assert.equal(races.filter(r => r.status === "fulfilled" && r.value.status === "completed").length, 1);
    scene.assertGoal();
  });
}

test("browser: no input when a legacy backend cannot recheck a prior field", async () => {
  const scene = desktop("browser", "legacy");
  const request = scene.plan(await scene.observe(), "apply");
  await assert.rejects(scene.act(request), { code: "unavailable" });
  assert.deepEqual(scene.writes, []);
});

for (const [surface, fault, writes] of [
  ["browser", "document", [0]], ["application", "window", [0]],
  ["browser", "rollback", [0, 1]], ["application", "rollback", [0, 1]],
  ["browser", "lost", [0, 1]], ["browser", "cancel", [0]], ["browser", "timeout", [0]],
]) {
  test(`${surface}: stop after ${fault} without replay or later input`, async () => {
    const scene = desktop(surface, fault);
    const receipt = await scene.act(scene.plan(await scene.observe(), "apply"));
    assertPrivateReceipt(receipt);
    assert.deepEqual(scene.writes, writes);
    assert.equal(receipt.status, "stopped");
    assert.ok(receipt.stop_reason && !receipt.post_snapshot_id);
    if (writes.length === 2) assert.equal(receipt.completed_count, 1);
    if (fault === "lost") assert.equal(receipt.stop_reason, "dispatch_unknown");
  });
}

test("automation output samples use live manager results", async () => {
  const samples = await computerUseModelOutputSamples();
  assert.ok(samples.some(([tool, result]) => tool === "computer_act" && result.status === "stopped"));
});

test("offline model CLI: independent provider arithmetic, no leaks or invented time precision", verifyModelReports);
