import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { parseArgs, validateCommandOptions, validatePositionals } from "../src/local/cli/cli-activate.mjs";
import { formatModelUsage, usageView } from "../src/local/cli/usage-report.mjs";

const date = day => new Date(Date.UTC(2026, 0, day)).toISOString();
function cell(day, model, overrides = {}) {
  return {
    provider: "openai", model, source: "openai_responses", granularity: "request", unsplit: false,
    start: date(day), end: date(day + 1), total_tokens: 125, input_tokens: 100, output_tokens: 25,
    cache_read_tokens: 20, cache_write_tokens: null, reasoning_tokens: 10, requests: 1, ...overrides,
  };
}
const viewOf = (rows, options) => usageView({ rows, time_zone: "UTC", bucket: "day" }, options);
function dataset(rows) {
  return {
    schema_version: 2, time_zone: "UTC", bucket: "day", status: rows.length ? "available" : "unavailable",
    rows, issues: {}, totals: viewOf(rows).totals,
  };
}

test("usage accepts repeated inputs, bounded date options and a single output format", () => {
  const args = parseArgs(["--input", "first.json", "--input=second.jsonl", "--bucket", "hour", "--model", "alpha",
    "--timezone", "Asia/Shanghai", "--from", "2026-01-01", "--to", "2026-01-02", "--html"]);
  validateCommandOptions("usage", args);
  validatePositionals("usage", args);
  assert.deepEqual(args.input, ["first.json", "second.jsonl"]);
  assert.equal(args.timezone, "Asia/Shanghai");
  assert.throws(() => parseArgs(["--model", "a", "--model", "b"]), /Duplicate/);
  assert.throws(() => parseArgs(["--input", "--json"]), /requires a value/);
  assert.throws(() => validateCommandOptions("usage", parseArgs(["--html", "--json"])), /cannot be used together/);
  assert.throws(() => validateCommandOptions("usage", parseArgs(["--workspace", "work"])), /not valid/);
  assert.throws(() => validateCommandOptions("start", parseArgs(["--input", "file"])), /not valid/);
  assert.throws(() => validatePositionals("usage", parseArgs(["file"])), /positional/);
});

test("model and half-open time selectors recompute totals, rankings, shares and exact rows", () => {
  const rows = [cell(2, "beta"), cell(1, "alpha"), cell(2, "alpha"), cell(3, "alpha")];
  const view = viewOf(rows);
  assert.equal(view.totals.total_tokens, 500);
  assert.equal(view.totals.input_tokens, 400);
  assert.equal(view.percent(view.totals.cache_read_tokens, view.totals.input_tokens), "20%");
  assert.equal(view.percent(view.totals.reasoning_tokens, view.totals.output_tokens), "40%");
  assert.deepEqual(view.models.map(m => [m.model, m.total]), [["alpha", 375], ["beta", 125]]);
  assert.deepEqual(view.periods.map(p => p.total), [125, 250, 125]);
  const selected = viewOf(rows, { model: view.models[0].key, from: date(2), to: date(3) });
  assert.deepEqual(selected.rows, [rows[2]]);
  assert.deepEqual(selected.totals, {
    total_tokens: 125, input_tokens: 100, output_tokens: 25, cache_read_tokens: 20,
    cache_write_tokens: null, reasoning_tokens: 10, requests: 1,
  });
  assert.equal(selected.periods[0].models.length, 1);
  assert.equal(viewOf(rows, { from: date(5) }).totals.total_tokens, null);
  const data = dataset(rows);
  assert.deepEqual(JSON.parse(formatModelUsage(data, { json: true })), data);
  assert.match(formatModelUsage(data), /alpha \(openai\)\s+375/);
});

test("gaps, partial coverage, true zeros and overlapping coarse intervals remain distinct", () => {
  const coarse = cell(1, "x", { end: date(5), unsplit: true, granularity: "bucket" });
  const unknown = cell(2, "y", { input_tokens: null, output_tokens: null });
  const zero = cell(8, "x", { input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_tokens: 0, reasoning_tokens: 0 });
  const rows = [coarse, unknown, zero];
  const view = viewOf(rows);
  assert.deepEqual(view.periods.map(p => p.total), [125, 125, null, 0]);
  assert.equal(view.periods[2].start, date(5));
  assert.equal(view.periods[2].end, date(8));
  assert.equal(view.totals.total_tokens, 250);
  assert.equal(view.totals.input_tokens, null);
  assert.equal(view.totals.output_tokens, null);
  assert.equal(view.percent(0, 0), "—");
  assert.equal(view.percent(null, 1), "—");
  assert.deepEqual(viewOf(rows, { to: date(4) }).rows, [unknown]);
  assert.match(formatModelUsage(dataset(rows)), /no data/);
});

test("offline report pins a data-independent script and embeds only aggregate fields as inert JSON", () => {
  const name = "<script>test</script>&例";
  const html = formatModelUsage(dataset([cell(1, name, { raw_id: "private-record", prompt: "private-body" })]), { html: true });
  assert.doesNotMatch(html, /private-record|private-body|<script>test|<iframe|<link|https?:|\.innerHTML|eval\(/i);
  const payload = JSON.parse(html.match(/<script id="usage" type="application\/json">([^<]*)<\/script>/)[1]);
  assert.equal(payload.rows[0].model, name);
  assert.equal(payload.rows[0].prompt, undefined);
  assert.equal(payload.rows[0].raw_id, undefined);
  const code = html.match(/<script>([\s\S]+?)<\/script>/iu)[1];
  const hash = createHash("sha256").update(code).digest("base64");
  assert.equal(html.match(/script-src 'sha256-([^']+)'/)[1], hash);
  const alternate = formatModelUsage(dataset([cell(2, "constructor"), cell(1, "__proto__")]), { html: true });
  assert.equal(alternate.match(/<script>([\s\S]+?)<\/script>/iu)[1], code);
  assert.match(html, /default-src 'none'/);
});

test("no data presents import guidance, not simulated model usage or dead controls", () => {
  for (const html of [false, true]) {
    const output = formatModelUsage(dataset([]), { html });
    assert.match(output, /machine-mcp usage --input/);
    assert.match(output, /ChatGPT and Gemini web usage/);
    assert.doesNotMatch(output, /<script|<select|<button|[0-9] tokens|In flight/);
  }
});
