import { BridgeError } from "../core/errors.mjs";
import { clampInt, optionalInteger } from "./browser-commands.mjs";

const queryKeys = ["within_row", "role", "name", "state"];
const bindingKeys = ["table_ref", "row_ref", "header_ref"];

function reject() {
  throw new BridgeError("conflict", "browser row binding is unavailable or changed; observe again before acting", {
    retryable: false, details: { side_effects_started: false, reason: "stale_snapshot" },
  });
}

function requirePeer(service) {
  if (!service.supportsComputerRow()) {
    throw new BridgeError("unavailable", "verified row selection requires a compatible browser extension", {
      retryable: false, details: { side_effects_started: false },
    });
  }
}

function text(value, limit) {
  return typeof value === "string" && value.length > 0 && value.length <= limit && !value.includes("\0");
}

function normalized(value, limit) {
  if (!text(value, limit)) reject();
  const result = value.trim().replace(/\s+/gu, " ").normalize("NFC").toLowerCase();
  if (!text(result, limit)) reject();
  return result;
}

function locator(input, guard = false) {
  if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some((key) => !queryKeys.includes(key) && !(guard && bindingKeys.includes(key)))) reject();
  const query = { within_row: normalized(input.within_row, 160) };
  if (input.name !== undefined) query.name = normalized(input.name, 500);
  if (input.role !== undefined) query.role = normalized(input.role, 80);
  if (input.state !== undefined) query.state = input.state;
  if ((!query.name && !query.role) || (query.role && query.role !== "button")
      || (query.state !== undefined && !["enabled", "visible"].includes(query.state))) reject();
  return query;
}

function validGuard(guard, ref, expected) {
  const actual = locator(guard, true);
  if (queryKeys.some((key) => actual[key] !== expected[key] || guard[key] !== expected[key])) return false;
  const ids = bindingKeys.map((key) => guard[key]);
  return text(ref, 100) && ids.every((id) => text(id, 100)) && new Set([ref, ...ids]).size === 4;
}

export async function observeComputerRow(service, args, context) {
  service.authorizeTool("computer_observe");
  requirePeer(service);
  if (args.all_frames === false || args.include_values === true || args.include_screenshot === true) reject();
  const rowLocator = locator(args.row_locator);
  const tabId = optionalInteger(args.tab_id, "tab_id", 1, Number.MAX_SAFE_INTEGER);
  const seconds = clampInt(args.timeout_seconds, 30, 1, 120);
  const result = await service.request("observe_computer_row", { tabId, rowLocator }, seconds, context);
  const frame = onlyFrame(result, tabId);
  verifyCandidate(result._machine_row, frame, rowLocator);
  return { ...result, imageContent: [] };
}

function onlyFrame(result, tabId) {
  const row = result?._machine_row;
  const semantic = result?.semantic;
  const frame = semantic?.frames?.[0];
  if (!row || !Number.isSafeInteger(result.tab_id) || result.tab_id < 1 || (tabId && tabId !== result.tab_id)
      || semantic?.tab_id !== result.tab_id || !text(result.url, 8192) || !/^https?:\/\//iu.test(result.url)
      || semantic?.url !== result.url || result.capture?.navigation_coherent !== true
      || !text(result.document_epoch, 9000) || result.capture.semantic_epoch !== result.document_epoch
      || semantic.selection?.row_scoped !== true || semantic.frames_truncated !== false
      || !Array.isArray(semantic.frames) || semantic.frames.length !== 1 || frame?.frame_id !== 0
      || frame.document?.url !== result.url || frame.document.epoch !== result.document_epoch
      || frame.truncated !== false || !Array.isArray(frame.elements) || frame.elements.length !== semantic.total_elements
      || !Number.isSafeInteger(row.match_count) || row.match_count < 0 || row.match_count > 12000) reject();
  return frame;
}

function verifyCandidate(row, frame, rowLocator) {
  if (row.status === "unique") {
    const item = frame.elements[0];
    if (row.match_count !== 1 || row.frame_id !== 0 || frame.elements.length !== 1
        || !item || item.ref !== row.ref || item.tag !== "button" || item.role !== "button"
        || item.sensitive !== false || item.enabled !== true || item.visible !== true
        || (rowLocator.name && normalized(item.name, 500) !== rowLocator.name)
        || !validGuard(row.guard, row.ref, rowLocator)) reject();
  } else if (frame.elements.length || row.guard !== undefined || row.ref !== undefined
      || !(["incomplete", "not_found"].includes(row.status) ? row.match_count === 0
        : row.status === "ambiguous" && row.match_count >= 2)) reject();
}

export async function clickComputerRow(service, args, payload, context) {
  service.authorizeTool("computer_act");
  requirePeer(service);
  const { tabId, selector, expectedTabUrl, expectedDocumentEpoch, expectedIdentity } = payload;
  const expectedRow = args.expected_row;
  if (args.computer_row !== true || args.computer_form !== undefined || payload.action !== "click" || payload.inputMode !== "dom"
      || !tabId || payload.frameId !== 0 || !text(expectedDocumentEpoch, 9000) || !text(expectedTabUrl, 8192)
      || !/^https?:\/\//iu.test(expectedTabUrl) || args.expected_frame_epoch !== expectedDocumentEpoch
      || args.expected_frame_url !== expectedTabUrl || expectedIdentity?.tag !== "button" || expectedIdentity.role !== "button"
      || expectedIdentity.sensitive !== false || !validGuard(expectedRow, selector?.ref, locator(expectedRow, true))
      || payload.key || args.url || payload.waitFor !== "none" || payload.expectedHistoryEntryKey) reject();
  const seconds = clampInt(args.timeout_seconds, 15, 1, 120);
  let result;
  try {
    result = await service.request("computer_row_click", {
      ...payload, expectedRow, expectedFrameEpoch: expectedDocumentEpoch, expectedFrameUrl: expectedTabUrl,
    }, seconds, context);
  } catch {
    // A transport failure after handoff is not evidence of non-execution.
  }
  if (result?.tab_id === tabId) {
    if (result.ok === true && result.row_verified === true) return { ok: true, tab_id: tabId, row_verified: true, input_mode: "dom" };
    if (result.ok === false && result.row_verified === false) reject();
  }
  throw new BridgeError("execution_failed", "browser row click outcome is unknown; inspect before continuing", {
    retryable: false, details: { side_effects_started: true, effect_settlement: "unknown" },
  });
}
