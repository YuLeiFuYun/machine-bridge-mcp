import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { BrowserOperationService } from "../src/local/automation/browser-operation-service.mjs";
import { browserMethodMayMutate } from "../src/local/automation/browser-extension-protocol.mjs";
import { browserSnapshotIdentity } from "../src/local/automation/computer-use-verification.mjs";
import { browserSnapshot, browserStub, managerWith } from "./fixtures/computer-use/common.mjs";

const readModule = (name) => readFile(new URL("../browser-extension/" + name + ".js", import.meta.url), "utf8");
const modules = await Promise.all(["page-automation", "browser-operation-contract", "browser-computer-actions",
  "browser-computer-observation", "browser-operations"].map(readModule));
const query = { within_row: "华南 41", role: "button", name: "选择" };

// Only the DOM, tab transport and lease clock are synthetic. The observation,
// snapshot identity, transport validation and final click use production code.
function report(count = 60) {
  const writes = [];
  const document = { activeElement: null, readyState: "complete" };
  let created = 0;
  class Element {
    constructor(tag, text = "", attributes = {}) {
      this.tagName = tag.toUpperCase();
      this.localName = tag;
      this.attributes = attributes;
      this.textContent = text;
      this.ownerDocument = document;
      this.isConnected = true;
      this.id = "";
      this.children = [];
      this.childNodes = text ? [{ nodeType: 3, data: text }] : [];
      this.style = { visibility: "visible", display: "block", opacity: "1" };
      this.rect = { x: 20 + 110 * (created % 8), y: 20 + 25 * Math.floor(created++ / 8), width: 100, height: 20 };
      this.scrollWidth = this.clientWidth = 100;
      this.scrollHeight = this.clientHeight = 20;
      this.namespaceURI = "http://www.w3.org/1999/xhtml";
    }
    append(child) {
      this.children.push(child);
      this.childNodes.push(child);
      child.parentElement = this;
      return child;
    }
    getRootNode() { return document; }
    getAttribute(key) { return this.attributes[key] ?? null; }
    hasAttribute(key) { return Object.hasOwn(this.attributes, key); }
    getBoundingClientRect() { return { ...this.rect, left: this.rect.x, top: this.rect.y, right: this.rect.x + this.rect.width, bottom: this.rect.y + this.rect.height }; }
    getClientRects() { return [this.rect]; }
    closest(selector) { return this.localName === selector ? this : this.parentElement?.closest(selector) ?? null; }
    contains(node) { return node === this || this.children.some((item) => item.contains(node)); }
    click() { writes.push(this); this.onClick?.(); }
  }
  const root = new Element("html");
  document.documentElement = root;
  const table = root.append(new Element("table"));
  const body = table.append(new Element("tbody"));
  const rows = [];
  for (let i = 0; i < count; i++) {
    const row = body.append(new Element("tr"));
    const header = row.append(new Element("th", "华南 " + i, { scope: "row" }));
    const cell = row.append(new Element("td"));
    const button = cell.append(new Element("button", "选择", { type: "button" }));
    const other = cell.append(new Element("button", "导出", { type: "button" }));
    rows.push({ row, header, cell, button, other });
  }
  const all = (item) => [item, ...item.children.flatMap(all)];
  document.querySelectorAll = () => all(root);
  document.elementFromPoint = (x, y) => all(root).find((el) => el.rect.x <= x && x < el.rect.x + el.rect.width
    && el.rect.y <= y && y < el.rect.y + el.rect.height);
  const location = { href: "https://example.test/report" };
  const ctx = vm.createContext({
    document, location, URL, crypto: webcrypto, Event, performance, TextEncoder, TextDecoder,
    HTMLButtonElement: Element, HTMLTextAreaElement: class {}, HTMLInputElement: class {}, ShadowRoot: class {},
    getComputedStyle: (element) => element.style, setTimeout, clearTimeout,
    innerWidth: 1000, innerHeight: 6000, length: 0,
  });
  vm.runInContext("globalThis.top = globalThis", ctx);
  for (const src of modules) vm.runInContext(src, ctx);
  const api = ctx.__machineBridgePageAutomation;
  const operations = ctx.__machineBridgeBrowserOperations;
  const state = { writes, calls: [], phase: "", onProgress() {}, onRequest() {} };
  const bridge = { extensionConnected: true, extensionInfo: { capabilities: ["computer_row_v1"] } };
  ctx.chrome = {
    tabs: { get: async () => ({ id: 41, url: location.href }) },
    scripting: { async executeScript(request) {
      if (request.files) {
        for (const name of request.files) vm.runInContext(await readModule(name.slice(0, -3)), ctx);
        return [];
      }
      return [{ frameId: 0, result: await request.func(...request.args) }];
    } },
    runtime: { sendMessage(message) {
      state.onProgress();
      return operations.rendererProgress(message.request_token, { tab: { id: 41 }, frameId: 0 });
    } },
  };
  const service = new BrowserOperationService({ authorizeTool() {}, bridgeStatus: () => bridge,
    request: async (method, params, timeout) => {
      state.calls.push(method);
      state.onRequest(method);
      return operations.dispatch(method, params, { timeoutMs: timeout * 1000 });
    } });
  const inspect = (row_locator = query) => service.observeComputer({ tab_id: 41, row_locator, include_screenshot: false });
  const click = (observed, options = {}) => service.clickComputerRow({
    computer_row: true, action: "click", input_mode: "dom", tab_id: 41, frame_id: 0, timeout_seconds: 2,
    selector: { ref: observed._machine_row.ref }, expected_row: observed._machine_row.guard,
    expected_ref_identity: browserSnapshotIdentity(observed.semantic.frames[0].elements[0]),
    expected_tab_url: observed.url, expected_document_epoch: observed.capture.semantic_epoch,
    expected_frame_epoch: observed.capture.semantic_epoch, expected_frame_url: observed.url, ...options,
  });
  return { api, operations, service, bridge, inspect, click, state, rows, table, body, root, Element, document, location, ctx };
}

test("an offscreen or clipped button does not qualify for an enabled wait even if disabled", async () => {
  const { inspect, rows, state } = report(1);
  const button = rows[0].button;
  const request = { ...query, within_row: "华南 0", state: "enabled" };
  button.disabled = true;
  button.rect.x = -1;
  assert.equal((await inspect(request))._machine_row.recovery, "scroll_then_observe");
  button.rect.x = 20;
  button.scrollWidth = button.clientWidth + 5;
  assert.equal((await inspect(request))._machine_row.recovery, "reveal_control");
  assert.deepEqual(state.writes, []);
});

test("the legacy flat control inventory cannot distinguish identical button labels across report rows", async (t) => {
  const { api } = report();
  const result = api.inspect({ maxElements: 300 });
  const snapshot = browserSnapshot(result.document.url, "initial", result.document.epoch);
  snapshot.frames = [{ ...result, frame_id: 0 }];
  snapshot.total_elements = result.elements.length;
  const manager = managerWith({ browser: browserStub({ inspectQueue: [snapshot] }) });
  const initial = await manager.observe({ surface: "browser", tab_id: 41, include_screenshot: false, locate: { role: "button", name: "选择" } });
  assert.equal(initial.locate.status, "ambiguous");
  assert.equal(initial.locate.match_count, 60);
  t.diagnostic("unscoped controls=" + initial.semantic.total_elements + "; matching buttons=" + initial.locate.match_count);
});

test("a bounded explicit row header picks the same button across reorders, without leaking scope into the receipt", async (t) => {
  const { inspect, click, rows, body, state, operations } = report();
  const first = await inspect({ ...query, within_row: "  华南   41 " });
  assert.equal(first._machine_row.status, "unique");
  assert.equal(first.semantic.frames[0].elements.length, 1);
  assert.equal(first.semantic.selection.row_scoped, true);
  assert.equal(first.capture.navigation_coherent, true);
  assert.equal(first._machine_row.guard.within_row, "华南 41");
  body.children.reverse();
  const after = await inspect();
  assert.deepEqual(after._machine_row, first._machine_row);
  assert.notEqual((await inspect({ ...query, name: "导出" }))._machine_row.ref, first._machine_row.ref);
  const result = await click(first);
  assert.deepEqual(result, { ok: true, tab_id: 41, row_verified: true, input_mode: "dom" });
  assert.deepEqual(state.writes, [rows[41].button]);
  assert.deepEqual(state.calls, ["observe_computer_row", "observe_computer_row", "observe_computer_row", "computer_row_click"]);
  assert.equal(browserMethodMayMutate("computer_row_click"), true);
  assert.equal(operations.methodMayMutate("computer_row_click"), true);
  assert.equal(operations.methodMayMutate("observe_computer_row"), false);
  t.diagnostic("row-scoped matches=" + first._machine_row.match_count + "; writes=" + state.writes.length);
});

test("duplicate rows, duplicate controls, substring hints and whole-row text cannot disambiguate", async () => {
  const { inspect, rows, root, body, Element } = report();
  assert.equal((await inspect({ ...query, within_row: "华南" }))._machine_row.status, "not_found");
  assert.equal((await inspect({ ...query, name: "选" }))._machine_row.status, "not_found");
  assert.equal((await inspect({ ...query, within_row: "华南 41 选择 导出" }))._machine_row.status, "not_found");
  assert.equal((await inspect({ within_row: query.within_row, role: "button" }))._machine_row.status, "ambiguous");
  const duplicate = rows[0];
  duplicate.header.childNodes[0].data = query.within_row;
  duplicate.row.hidden = true;
  const other = root.append(new Element("table")).append(new Element("tbody"));
  body.children.shift();
  other.append(duplicate.row);
  const observed = await inspect();
  assert.equal(observed._machine_row.status, "ambiguous");
  assert.equal(observed._machine_row.match_count, 2);
  assert.deepEqual([...observed.semantic.frames[0].elements], []);
  assert.equal(observed._machine_row.guard, undefined);
});

test("unsupported, clipped, virtualized and hidden table evidence abstains instead of guessing", async () => {
  for (const mutate of [
    ({ header }) => { delete header.attributes.scope; },
    ({ header }) => { header.attributes.scope = "col"; },
    ({ row }, { Element }) => row.append(new Element("th", "extra", { scope: "row" })),
    ({ row }) => { row.attributes["aria-rowindex"] = "17"; },
    (_row, { table }) => { table.attributes["aria-rowcount"] = "70"; },
    ({ header }) => { header.attributes.rowspan = "2"; },
    ({ cell }) => { cell.attributes.headers = "other"; },
    ({ cell }, { Element }) => cell.append(new Element("table")),
    ({ header }) => { header.style.opacity = "0"; },
    ({ row }) => { row.style.visibility = "hidden"; },
    ({ button }) => { button.disabled = true; },
    ({ button }) => { button.form = {}; },
    ({ button }) => { button.attributes["aria-labelledby"] = "other"; },
    ({ button }) => { button.rect.x = -1; },
    ({ button }) => { button.rect.x = 950; },
    ({ cell }) => { cell.style.overflowX = "hidden"; },
    ({ header }) => { header.scrollWidth += 20; },
    ({ header }) => { header.childNodes[0].data += "x".repeat(161); },
    (_row, { document }) => { document.elementFromPoint = () => null; },
    (_row, { ctx }) => { ctx.length = 1; },
    (_row, { root }) => { root.shadowRoot = { querySelectorAll: () => [] }; },
  ]) {
    const fixture = report(1);
    mutate(fixture.rows[0], fixture);
    const answer = await fixture.inspect({ ...query, within_row: "华南 0" });
    assert.equal(answer._machine_row.status, "incomplete", String(mutate));
    assert.equal(answer.semantic.total_elements, 0);
  }
});

test("source limits abort instead of deciding uniqueness from an early prefix", async () => {
  assert.equal((await report(1001).inspect())._machine_row.status, "incomplete");
  const large = report();
  for (let i = 0; i < 12001; i++) large.root.append(new large.Element("span"));
  assert.equal((await large.inspect())._machine_row.status, "incomplete");
});

test("last-hop checks see row reuse, identical replacements, reparenting, overlap and navigation during awaits", async () => {
  for (const mutate of [
    ({ header }) => { header.childNodes[0].data = "华南 42"; },
    ({ row, header }, { Element }) => {
      const replacement = new Element("th", header.textContent, { scope: "row" });
      replacement.parentElement = row;
      row.children[0] = replacement;
    },
    ({ row }, { body, Element }) => {
      const replacement = new Element("tr");
      replacement.parentElement = body;
      row.children.forEach((child) => replacement.append(child));
      body.children[41] = replacement;
    },
    (_row, { body, root, Element }) => {
      const replacement = new Element("table");
      replacement.parentElement = root;
      replacement.append(body);
      root.children[0] = replacement;
    },
    ({ cell }, { Element }) => {
      const next = new Element("button", "选择", { type: "button" });
      next.parentElement = cell;
      cell.children[0] = next;
    },
    ({ button }) => { button.id = "repurposed"; },
    ({ button }) => { button.disabled = true; },
    (_row, { document }) => { document.elementFromPoint = () => ({}); },
    (_row, { location }) => { location.href += "/next"; },
    (_row, { ctx }) => { ctx.length = 3; },
  ]) {
    const fixture = report();
    const before = await fixture.inspect();
    fixture.state.onProgress = () => mutate(fixture.rows[41], fixture);
    await assert.rejects(fixture.click(before), { code: "conflict", details: { side_effects_started: false, reason: "stale_snapshot" } });
    assert.equal(fixture.state.writes.length, 0, String(mutate));
    assert.equal(fixture.state.calls.at(-1), "computer_row_click");
  }
});

test("stale capabilities, forged authority and generic public calls cannot downgrade into a normal click", async () => {
  const { service, inspect, click, bridge, state } = report();
  const observed = await inspect();
  for (const override of [
    { computer_row: false }, { input_mode: "auto" }, { input_mode: "trusted" },
    { expected_frame_epoch: "stale" }, { frame_id: 2 }, { action: "double_click" },
    { expected_row: { ...observed._machine_row.guard, css: "button" } },
    { expected_row: { ...observed._machine_row.guard, table_ref: [observed._machine_row.guard.table_ref] } },
  ]) await assert.rejects(click(observed, override));
  await assert.rejects(service.act({ action: "click", selector: { ref: observed._machine_row.ref }, expected_row: observed._machine_row.guard }), { code: "invalid_request" });
  bridge.extensionReloadRequired = true;
  await assert.rejects(click(observed), { code: "unavailable" });
  bridge.extensionReloadRequired = false;
  bridge.extensionInfo.capabilities = [];
  await assert.rejects(inspect(), { code: "unavailable" });
  await assert.rejects(click(observed), { code: "unavailable" });
  assert.deepEqual(state.calls, ["observe_computer_row"]);
  assert.equal(state.writes.length, 0);
});

test("missing guard echo or a mismatched frame does not create a scoped observation", async () => {
  const { service, inspect } = report();
  const original = service.request;
  for (const corrupt of [
    (value) => { delete value._machine_row; },
    (value) => { delete value.semantic.selection.row_scoped; },
    (value) => { value._machine_row.guard.within_row = "other"; },
    (value) => { value.semantic.frames[0].frame_id = 5; },
    (value) => { value.semantic.frames[0].elements[0].sensitive = true; },
  ]) {
    service.request = async (...args) => {
      const observed = await original(...args);
      corrupt(observed);
      return observed;
    };
    await assert.rejects(inspect(), { code: "conflict" });
  }
});

test("post-handoff ambiguity is never classified as a safe retry or exposed as page text", async () => {
  for (const mode of ["throw", "malformed", "wrong_tab"]) {
    const { inspect, click, service, state } = report();
    const before = await inspect();
    const original = service.request;
    service.request = async (...params) => {
      await original(...params);
      if (mode === "throw") throw new Error("private page text");
      return mode === "malformed" ? { ok: true } : { ok: true, tab_id: 72, row_verified: true };
    };
    await assert.rejects(click(before), (error) => error.details?.effect_settlement === "unknown"
      && !error.retryable && !/private page text|华南/u.test(error.message));
    assert.equal(state.writes.length, 1);
    assert.equal(state.calls.length, 2);
  }
});
