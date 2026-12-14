import assert from "node:assert/strict";
import test from "node:test";
import { reportTask } from "./fixtures/computer-report-renderer.mjs";
import { computerRowOutputSamples, selectRow } from "./fixtures/computer-row-samples.mjs";
import { withIsolatedChromium } from "./fixtures/isolated-chromium.mjs";

function publicEvidence(value) {
  assert.doesNotMatch(JSON.stringify(value), /_machine_|header_ref|table_ref|row_ref|private response lost|2026-0[345]/u);
}

function verifyReport(bytes, expected) {
  // The fixture uses only comma-free labels and integer columns. Do not
  // derive this oracle from page state or its calculation.
  const csv = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const lines = csv.split("\r\n");
  assert.equal(lines.length, 3, "must export exactly one data record");
  assert.equal(lines[0], "warehouse,quantity,price,total");
  assert.equal(lines[2], "");
  assert.deepEqual(lines[1].split(","), expected);
}

async function exportRecord(page, expected, reorder) {
  const task = await reportTask(page);
  const [heading] = expected;
  const snapshot = await task.observe({ ...selectRow, within_row: heading });
  publicEvidence(snapshot);
  assert.equal(snapshot.controls.length, 1);
  if (reorder) await task.change("reorder");
  const result = await task.click(snapshot);
  publicEvidence(result);
  assert.equal(result.dispatch_status, "completed");
  assert.equal(result.effect_status, "unknown", "dispatch alone cannot establish the task outcome");
  assert.equal(result.retry_guidance.same_action_retry_allowed, false);
  const ready = await task.observe({ name: "导出 CSV", role: "button", state: "enabled", wait_ms: 4000 });
  assert.equal(ready.locate.status, "unique");
  assert.deepEqual(await task.view(), { clicks: [heading], ready: true, heading });
  const bytes = await page.captureReport(async () => {
    const done = await task.click(ready);
    assert.equal(done.dispatch_status, "completed");
  });
  verifyReport(bytes, expected);
  assert.deepEqual((await task.view()).clicks, [heading, "export"]);
  assert.deepEqual(task.dispatches, ["verified", "ordinary"]);
  assert.deepEqual(task.calls, ["observe", "act", "observe", "act"]);
  return { calls: task.calls.length, reads: task.reads.length, clicks: task.dispatches.length, bytes: bytes.length };
}

test("output fixtures use public row projections without requiring a browser", async () => {
  const samples = await computerRowOutputSamples();
  assert.equal(samples.length, 4);
  publicEvidence(samples);
});

test("offline Chromium: select a report by row header and verify the actual CSV artifact", async t => {
  const available = await withIsolatedChromium(async page => {
    assert.throws(() => page.send("Browser.setDownloadBehavior", {}), /not a supported fixture command/u);
    await assert.rejects(page.captureReport("external-path"), /only a fixed report callback/u);
    await assert.rejects(page.captureReport(() => {}, "external-path"), /only a fixed report callback/u);
    const task = await reportTask(page);
    const old = await task.observe({ name: "选择", role: "button", state: "enabled" });
    assert.equal(old.locate.status, "ambiguous");
    assert.equal(old.locate.match_count, 6);
    assert.equal(old.locate.ref, null);
    assert.deepEqual(await task.view(), { clicks: [], ready: false, heading: "请选择记录" });
    const records = [
      ["北区 2026-04", "34", "12", "408"],
      ["东北区 2026-04", "9", "8", "72"],
      ["北区 2026-04 副本", "39", "10", "390"],
    ];
    const reports = [];
    for (const [index, expected] of records.entries()) {
      reports.push(await exportRecord(page, expected, index === 0));
    }
    t.diagnostic(JSON.stringify({ renderer: page.version, baselineMatches: old.locate.match_count, reports }));
    assert.deepEqual(page.requests, []);
    assert.deepEqual(page.errors, []);
  });
  if (!available) t.skip("no local Chromium installation");
});

test("offline Chromium: decline incomplete rows, recheck binding at dispatch and never replay", async t => {
  const available = await withIsolatedChromium(async page => {
    for (const [fault, status] of [["duplicate", "ambiguous"], ["hidden", "ambiguous"], ["clipped", "incomplete"]]) {
      const task = await reportTask(page);
      await task.change(fault);
      const observed = await task.observe(selectRow);
      publicEvidence(observed);
      assert.equal(observed.locate.status, status, fault);
      assert.equal(observed.locate.ref, null);
      assert.deepEqual(observed.controls, []);
      assert.deepEqual((await task.view()).clicks, []);
    }
    const pending = await reportTask(page);
    const prepare = await page.send("Runtime.evaluate", {
      expression: "body.rows[2].querySelector('button').disabled = true; void 0",
    });
    assert.ok(!prepare.exceptionDetails);
    const disabled = await pending.observe(selectRow);
    assert.equal(disabled.locate.recovery, "wait_until_enabled");
    assert.equal(disabled.locate.ref, null);
    const timer = await page.send("Runtime.evaluate", {
      expression: "setTimeout(() => {body.rows[2].querySelector('button').disabled = false;},300); void 0",
    });
    assert.ok(!timer.exceptionDetails);
    const ready = await pending.observe({ ...selectRow, wait_ms: 2000 });
    assert.equal(ready.locate.status, "unique");
    assert.ok(ready.locate.attempts > 1);
    t.diagnostic(JSON.stringify({ delayedEnableAttempts: ready.locate.attempts, waitedMs: ready.locate.waited_ms }));
    assert.deepEqual((await pending.view()).clicks, []);
    publicEvidence(ready);
    for (const fault of ["drift", "replace", "cancel"]) {
      const task = await reportTask(page, fault);
      const observed = await task.observe(selectRow);
      if (fault !== "cancel") await task.change(fault);
      await assert.rejects(task.click(observed), error => fault === "cancel"
        ? error.code === "cancelled" : error.details?.reason === "row_target_changed");
      assert.deepEqual((await task.view()).clicks, []);
      assert.deepEqual(task.dispatches, []);
    }
    for (const fault of ["late-drift", "late-replace", "lost"]) {
      const task = await reportTask(page, fault);
      const observed = await task.observe(selectRow);
      if (fault === "lost") {
        const result = await task.click(observed);
        publicEvidence(result);
        assert.equal(result.dispatch_status, "unknown");
        assert.equal(result.retry_guidance.same_action_retry_allowed, false);
      } else {
        await assert.rejects(task.click(observed), error =>
          error.details?.reason === "row_target_changed" && error.details?.side_effects_started === false);
      }
      await assert.rejects(task.click(observed), error => error.details?.reason === "snapshot_missing_or_expired");
      assert.deepEqual((await task.view()).clicks, fault === "lost" ? [selectRow.within_row] : []);
      assert.deepEqual(task.dispatches, [fault === "lost" ? "verified" : "declined"]);
    }
    assert.deepEqual(page.requests, []);
    assert.deepEqual(page.errors, []);
  });
  if (!available) t.skip("no local Chromium installation");
});
