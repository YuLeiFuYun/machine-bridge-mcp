import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ComputerUseManager } from "../../src/local/automation/computer-use.mjs";
import { BridgeError } from "../../src/local/core/errors.mjs";
import { offlineBrowser, reportClick, reportUrl, wrapReportFrame } from "./computer-row-samples.mjs";

// The fixture page cannot see the isolated renderer world. Only the packaged
// extension's progress and delay transport is simulated in that world.
const timing = `
  globalThis.chrome ??= {};
  globalThis.chrome.runtime = { async sendMessage(message) {
    if (message.type === "machine_bridge_internal_progress") return { ok: true, active: true };
    if (message.type !== "machine_bridge_internal_delay" || !Number.isInteger(message.delay_ms)
        || message.delay_ms < 1 || message.delay_ms > 250) throw new Error("unexpected renderer message");
    await new Promise(resolve => setTimeout(resolve, message.delay_ms));
    return { ok: true, active: true };
  } };
`;

const modifications = {
  reorder: "body.prepend(body.rows[2])",
  drift: 'body.rows[2].cells[0].textContent = "北区 2026-04 副本"',
  replace: "body.rows[2].replaceWith(body.rows[2].cloneNode(true))",
  duplicate: "body.append(body.rows[2].cloneNode(true))",
  hidden: "body.append(body.rows[2].cloneNode(true)); body.lastElementChild.hidden = true",
  clipped: 'document.querySelector("main").style.cssText = "overflow:hidden;width:36px"',
};

export async function reportTask(page, fault = "") {
  const html = await readFile(new URL("./computer-report.html", import.meta.url), "utf8");
  await page.setContent(html);
  const contextId = await page.rendererWorld();
  async function evaluate(expression, isolated = true) {
    const result = await page.send("Runtime.evaluate", {
      expression, ...(isolated ? { contextId } : {}), returnByValue: true, awaitPromise: true,
    });
    assert.ok(!result.exceptionDetails, "offline renderer exception: " + result.exceptionDetails?.exception?.description);
    return result.result.value;
  }
  await evaluate(timing);
  for (const file of ["page-automation.js", "page-row.js"]) {
    await evaluate(await readFile(new URL("../../browser-extension/" + file, import.meta.url), "utf8"));
  }
  const change = name => evaluate(modifications[name] + ";void 0", false);
  const view = () => evaluate('({clicks,ready:!exporter.disabled,heading:indicator.value})', false);
  const calls = [];
  const reads = [];
  const dispatches = [];
  let rowReads = 0;
  const browser = offlineBrowser(async (method, args) => {
    if (method !== "computer_row_click" && method !== "action") reads.push(method);
    if (method === "observe_computer_row" || method === "observe_computer") {
      const scoped = method === "observe_computer_row";
      if (scoped) rowReads++;
      const frame = scoped
        ? await evaluate("__machineBridgePageAutomation.inspectRow(" + JSON.stringify({ rowLocator: args.rowLocator }) + ")")
        : await evaluate("__machineBridgePageAutomation.inspect(" + JSON.stringify({
          maxElements: args.maxElements, focusQuery: args.focusQuery,
        }) + ")");
      assert.equal(frame.document.url, reportUrl);
      return wrapReportFrame(frame, args.maxElements ?? 1);
    }
    if (method === "list_tabs") return { tabs: [{ id: 41, title: "库存报表", url: reportUrl }] };
    if (method === "document_state") {
      const doc = await evaluate("__machineBridgePageAutomation.documentState()");
      return { tab_id: 41, url: doc.url, document_url: doc.url, document_epoch: doc.epoch, ready_state: doc.ready_state };
    }
    if (method === "wait") {
      const { selector, state } = args;
      const result = await evaluate("__machineBridgePageAutomation.checkWait(" + JSON.stringify({ selector, state }) + ")");
      return { ok: result.matched, tab_id: 41, condition: { ...result, url_matched: true } };
    }
    assert.deepEqual([args.tabId, args.frameId, args.action, args.inputMode], [41, 0, "click", "dom"]);
    if (method === "action") {
      const { action, selector, elementTimeoutMs, expectedIdentity } = args;
      const payload = { action, selector, elementTimeoutMs, expectedIdentity };
      dispatches.push("ordinary");
      const result = await evaluate("__machineBridgePageAutomation.action(" + JSON.stringify(payload) + ")");
      return { ok: result.ok, tab_id: 41, input_mode: result.input_mode, url: reportUrl };
    }
    assert.equal(method, "computer_row_click");
    // Interleave a page edit *after* the manager's private preflight and
    // before dispatch. Only the renderer's final guard can catch this race.
    if (fault === "late-drift") await change("drift");
    if (fault === "late-replace") await change("replace");
    const result = await evaluate("__machineBridgePageAutomation.clickRow(" + JSON.stringify(args) + ",{token:crypto.randomUUID()})");
    dispatches.push(result.row_verified ? "verified" : "declined");
    if (fault === "lost") throw new Error("private response lost");
    return { ok: result.row_verified, tab_id: 41, row_verified: result.row_verified };
  });
  const manager = new ComputerUseManager({
    authorizeTool() {}, browserBridgeManager: browser,
    throwIfCancelled() {
      if (fault === "cancel" && rowReads >= 2) throw new BridgeError("cancelled", "fixture cancellation");
    },
  });

  return {
    change, view, calls, reads, dispatches,
    observe(locate) {
      calls.push("observe");
      return manager.observe({ surface: "browser", tab_id: 41, view: "compact", include_screenshot: false, locate });
    },
    click(snapshot) {
      calls.push("act");
      return manager.act(reportClick(snapshot));
    },
  };
}
