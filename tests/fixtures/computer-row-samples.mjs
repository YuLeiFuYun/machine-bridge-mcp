import assert from "node:assert/strict";
import { ComputerUseManager } from "../../src/local/automation/computer-use.mjs";

import { BrowserOperationService } from "../../src/local/automation/browser-operation-service.mjs";

export function offlineBrowser(request) {
  return new BrowserOperationService({
    authorizeTool() {}, request,
    bridgeStatus: () => ({
      extensionConnected: true, extensionReloadRequired: false, extensionGeneration: 1,
      extensionInfo: { capabilities: ["computer_row_v1", "computer_observation_v1"] },
    }),
  });
}

export const reportUrl = "https://example.test/fixture";
export const selectRow = { within_row: "北区 2026-04", name: "选择", role: "button", state: "enabled" };

// The service normally wraps an inspected frame before returning it to the
// manager. Shared by the deterministic output generator and offline renderer.
export function wrapReportFrame({ _machine_row: row, ...frame }, maxElements) {
  const url = frame.document.url;
  const epoch = frame.document.epoch;
  const title = "库存报表";
  const semantic = {
    tab_id: 41, title, url, frames: [{ ...frame, frame_id: 0 }], frames_truncated: false,
    total_elements: frame.elements.length, max_elements: maxElements,
    ...(row ? { selection: { row_scoped: true } } : {}),
  };
  return {
    tab_id: 41, url, title, semantic, document_epoch: epoch, imageContent: [],
    capture: { atomic: false, navigation_coherent: true, semantic_epoch: epoch, cdp: false, screenshot_source: "none" },
    ...(row ? { _machine_row: row } : {}),
  };
}

export function reportClick(snapshot) {
  assert.equal(snapshot.locate.status, "unique");
  return {
    surface: "browser", action: "click", input_mode: "dom", target: { ref: snapshot.locate.ref },
    snapshot_id: snapshot.snapshot_id, post_screenshot: "never",
  };
}

// No installed browser is needed for generating public output contracts.
// Chromium exercises the actual renderer separately, including stale rows.
export async function computerRowOutputSamples() {
  const epoch = "doc-report";
  const url = reportUrl;
  const element = {
    ref: "e1", name: "选择", role: "button", type: "button", tag: "button",
    enabled: true, visible: true, sensitive: false, in_shadow_dom: false,
  };
  const guard = { ...selectRow, table_ref: "e2", row_ref: "e3", header_ref: "e4" };
  let clicks = 0;
  let sequence = 0;
  const browser = offlineBrowser(async (method, { rowLocator, expectedRow, selector }) => {
    if (method === "observe_computer_row") {
      const matched = rowLocator.within_row === selectRow.within_row;
      const frame = { snapshot_version: 3, document: { url, epoch }, truncated: false, elements: matched ? [element] : [] };
      frame._machine_row = matched
        ? { status: "unique", match_count: 1, frame_id: 0, ref: element.ref, guard }
        : { status: "not_found", match_count: 0 };
      return wrapReportFrame(frame, 1);
    }
    assert.equal(method, "computer_row_click");
    assert.deepEqual(expectedRow, guard);
    assert.equal(selector.ref, element.ref);
    clicks++;
    return { tab_id: 41, ok: true, row_verified: true };
  });
  const manager = new ComputerUseManager({
    authorizeTool() {}, browserBridgeManager: browser, createId: () => "cu_report_row_sample_" + (++sequence),
  });
  const request = { surface: "browser", tab_id: 41, include_screenshot: false };
  const full = await manager.observe({ ...request, locate: selectRow });
  const compact = await manager.observe({ ...request, locate: selectRow, view: "compact" });
  const missing = await manager.observe({ ...request, locate: { ...selectRow, within_row: "西区" } });
  assert.equal(full.locate.status, "unique");
  assert.equal(missing.locate.status, "not_found");
  const clicked = await manager.act(reportClick(compact));
  assert.equal(clicks, 1);
  assert.equal(clicked.dispatch_status, "completed");
  const samples = [
    ["computer_observe", full], ["computer_observe", compact], ["computer_observe", missing], ["computer_act", clicked],
  ];
  assert.doesNotMatch(JSON.stringify(samples), /_machine_row|table_ref|header_ref|row_ref/u);
  return samples;
}
