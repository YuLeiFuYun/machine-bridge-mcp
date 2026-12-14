import test from "node:test";
import assert from "node:assert/strict";
import { formatModelUsage, usageView } from "../src/local/cli/usage-report.mjs";

const hour = 3600000;
const midnight = Date.parse("2025-01-01T00:00:00Z");
const iso = value => new Date(value).toISOString();
function cell(index, options = {}) {
  const start = midnight + index * 24 * hour;
  const scale = index < 7 ? 1 : 2;
  return {
    provider: "openai", model: "gpt-5", source: "openai_completions", start: iso(start), end: iso(start + 24 * hour),
    granularity: "day", unsplit: false, requests: 1, total_tokens: 25 * scale, input_tokens: 20 * scale, output_tokens: 5 * scale,
    cache_read_tokens: 10 * scale, cache_write_tokens: 4, reasoning_tokens: 3, ...options,
  };
}
const daily = (length = 14) => Array.from({ length }, (_, i) => cell(i));
function data(rows, options = {}) {
  return { rows, status: "available", time_zone: "UTC", bucket: "day", issues: {}, ...options };
}
function hourly(a, hours, zone) {
  const start = Date.parse(a);
  const rows = Array.from({ length: hours }, (_, i) => cell(0, {
    start: iso(start + i * hour), end: iso(start + (i + 1) * hour), granularity: "hour",
  }));
  return data(rows, { bucket: "hour", time_zone: zone, observed_to: rows.at(-1).end });
}

test("calendar presets anchor on the import, not today; terminal, model share and drill-down all reconcile", () => {
  const source = data(daily(), { observed_from: cell(0).start, observed_to: cell(13).end });
  const view = usageView(source, { days: 7 });
  assert.equal(view.anchor, "2025-01-14");
  assert.equal(view.from, cell(7).start);
  assert.equal(view.to, cell(13).end);
  assert.equal(view.previous.from, cell(0).start);
  assert.equal(view.previous.to, view.from);
  assert.equal(view.previous.comparable, true);
  assert.equal(view.previous.totals.total_tokens, 175);
  assert.equal(view.previous.change.total_tokens, 1);
  assert.equal(view.previous.change.requests, 0);
  assert.equal(view.totals.total_tokens, 350);
  assert.equal(view.totals.cache_read_tokens, 140);
  assert.equal(view.totals.reasoning_tokens, 21);
  assert.equal(view.models[0].share, 1);
  const terminal = formatModelUsage(source);
  assert.match(terminal, /350 vs 175 tokens · \+100%/);
  assert.deepEqual(JSON.parse(formatModelUsage(source, { json: true })), source);
  const period = view.periods[3];
  const exact = usageView(source, { model: period.models[0].key, from: period.start, to: period.end });
  assert.equal(exact.rows.length, 1);
  assert.deepEqual(exact.totals, period.totals);
  assert.equal(exact.totals.total_tokens, 50);
});

test("calendar-day comparison respects the 23-hour spring day and 25-hour fall day, not fixed millisecond offsets", () => {
  for (const [start, width] of [["2026-03-07T08:00:00Z", 23], ["2026-10-31T07:00:00Z", 25]]) {
    const source = hourly(start, 24 + width, "America/Los_Angeles");
    const selection = usageView(source, { days: 1, bucket: "day" });
    assert.equal(selection.periods.length, 1);
    assert.equal(selection.rows.length, width);
    assert.equal(selection.previous.from, iso(start));
    assert.equal(selection.previous.totals.requests, 24);
    assert.equal(selection.previous.comparable, true);
    assert.equal(selection.previous.change.total_tokens, (width - 24) / 24);
  }
});

test("local date boundaries, partial buckets, adjacent months and repeated slices never synthesize detail", () => {
  const source = hourly("2024-12-30T16:00:00Z", 48, "Asia/Shanghai");
  const current = usageView(source, { from: "2025-01-01", to: "2025-01-02", bucket: "day" });
  assert.equal(current.from, "2024-12-31T16:00:00.000Z");
  assert.equal(current.previous.totals.requests, 24);
  assert.equal(current.previous.change.requests, 0);
  assert.equal(current.totals.requests, 24);
  const partial = usageView(source, { from: "2024-12-31T16:30:00Z", to: "2025-01-02" });
  assert.equal(partial.coverage.excluded, 1);
  assert.equal(partial.previous.comparable, false);
  assert.equal(partial.totals.requests, 23);
  const month = usageView(data(daily(59)), { from: "2025-02-01", to: "2025-03-01", bucket: "month" });
  assert.equal(month.previous.totals.requests, 31);
  assert.equal(month.totals.requests, 28);
  assert.equal(month.periods.length, 1);
  assert.equal(month.previous.change.requests, -3 / 31);
});

test("coverage by model and source is checked independently. No unrelated stream can plug a gap", () => {
  const second = daily().map(row => ({ ...row, model: "gpt-4", source: "openai_responses", granularity: "request" }));
  const source = data([...daily(), ...second.slice(1)]);
  const all = usageView(source, { days: 7 });
  assert.equal(all.coverage.gaps, 0);
  assert.equal(all.previous.comparable, false);
  assert.equal(all.previous.change.total_tokens, null);
  assert.deepEqual(all.models.map(model => model.share), [0.5, 0.5]);
  const selected = usageView(source, { days: 7, source: "openai_completions" });
  assert.equal(selected.previous.change.total_tokens, 1);
  assert.equal(selected.models.length, 1);
  const masked = usageView(data([...daily().slice(1), ...daily().map(row => ({ ...row, model: "gpt-4" }))]), { days: 7 });
  assert.equal(masked.previous.reason, "gap");
  const missing = usageView(data(daily().filter((_, i) => i !== 8)), { days: 7 });
  assert.equal(missing.periods[1].gap, true);
  assert.equal(missing.periods[1].total, null);
  assert.equal(missing.previous.reason, "gap");
});

test("coverage shows both sides of an absent stream and localizes bad imports", () => {
  const source = data([...daily(), cell(6, { source: "ccusage_codex_daily", model: "gpt-4" })]);
  const view = usageView(source, { days: 7 });
  assert.equal(view.previous.reason, "gap");
  assert.equal(view.coverage.partial, true);
  const absent = view.coverage.streams.find(s => s.model === "gpt-4");
  assert.equal(absent.rows, 0);
  assert.equal(absent.previousRows, 1);
  assert.equal(absent.continuous, false);
  const inverse = usageView(data([...daily(), cell(7, { source: "ccusage_codex_daily", model: "gpt-4" })]), { days: 7 });
  assert.equal(inverse.coverage.streams.find(s => s.model === "gpt-4").previousRows, 0);
  const errors = data(daily(), { status: "partial", global_issue: false, affected_sources: ["ccusage_codex_daily"] });
  assert.equal(usageView(errors, { days: 7 }).previous.comparable, false);
  const filter = { days: 7, source: "openai_completions" };
  assert.equal(usageView(errors, filter).previous.change.total_tokens, 1);
  assert.equal(usageView({ ...errors, global_issue: true }, filter).previous.comparable, false);
});

test("source span takes the outer observed bounds even when minute and hour cells share a day", () => {
  const isoHour = h => iso(midnight + h * hour);
  const rows = [cell(0, { granularity: "hour", observed_from: isoHour(0), observed_to: isoHour(3), complete: false, gaps: 1 }),
    cell(0, { granularity: "minute", observed_from: isoHour(1), observed_to: iso(midnight + hour + 60000), complete: false })];
  for (const group of [rows, rows.toReversed()]) {
    const [stream] = usageView(data(group)).coverage.streams;
    assert.equal(stream.from, isoHour(0));
    assert.equal(stream.to, isoHour(3));
    assert.equal(stream.continuous, false);
  }
});

test("mixed millisecond and nanosecond boundaries sort in chronological order and drill into the exact bucket", () => {
  const first = "2025-01-01T00:00:00.123Z", middle = "2025-01-01T00:00:00.123900000Z", last = "2025-01-01T00:00:00.124Z";
  const source = data([cell(0, { start: middle, end: last, unsplit: true }), cell(0, { start: first, end: middle, unsplit: true })]);
  const view = usageView(source);
  assert.deepEqual(view.periods.map(p => p.start), [first, middle]);
  assert.deepEqual(usageView(source, { from: middle }).rows, [source.rows[0]]);
  assert.deepEqual(usageView(source, { to: middle }).rows, [source.rows[1]]);
  assert.notEqual(view.time(first), view.time(middle));
  assert.match(view.time(middle), /00:00:00\.1239/u);
  assert.match(formatModelUsage(source, { lang: "zh-CN" }), /00:00:00\.1239/u);
});

test("the chart, report and terminal preserve nonzero signed changes and partial cells", () => {
  const source = data(daily().map((r, i) => ({ ...r, total_tokens: i === 7 ? 999 : 1000 })));
  assert.equal(usageView(source, { days: 7 }).previous.delta, "Down <0.1% (-1)");
  assert.match(formatModelUsage(source, { lang: "zh-CN" }), /下降不足 0\.1% \(-1\)/u);
  const partial = data([cell(0, { total_tokens: null, cache_read_tokens: null, known: { total_tokens: 5, cache_read_tokens: 0 } }), cell(1)]);
  const view = usageView(partial, { bucket: "month" });
  assert.equal(view.totals.total_tokens, null);
  assert.equal(view.known.total_tokens, 30);
  assert.equal(view.known.cache_read_tokens, 10);
  assert.equal(view.periods[0].subtotal, 30);
  assert.equal(view.models[0].subtotal, 30);
  const printed = formatModelUsage(partial);
  assert.match(printed, /Reported subtotal: 30 tokens/);
  assert.match(printed, /gpt-5 \(openai\)\s+30\*/);
  assert.match(printed, /5\* tokens/);
  assert.match(printed, /Cache read 10\*/);
  assert.match(printed, /\* Known subtotal/);
  const month = usageView(data([cell(0, { end: cell(31).start })], { bucket: "month" }));
  assert.deepEqual([7, 30, 90].map(month.hasWholePeriod), [false, false, true]);
});

test("unknown counts, true zero denominators and overflows stay non-comparable without losing exact detail", () => {
  const massive = Number.MAX_SAFE_INTEGER;
  const rows = [cell(0, { total_tokens: 0 }), cell(1, { total_tokens: massive })];
  const view = usageView(data(rows), { days: 1 });
  assert.equal(view.previous.reason, "zero");
  assert.equal(view.previous.change.total_tokens, null);
  assert.equal(view.number(view.totals.total_tokens), "9,007,199,254,740,991");
  assert.equal(view.percent(null, 1), "—");
  assert.equal(view.percent(1, 0), "—");
  const overflow = usageView(data([...rows, cell(2)]));
  assert.equal(overflow.totals.total_tokens, null);
  assert.equal(overflow.known.total_tokens, null);
  const incomplete = data([cell(0), cell(1, { total_tokens: null }), cell(2)]);
  const report = usageView(incomplete, { sort: "total_tokens", direction: "asc" });
  assert.equal(report.known.total_tokens, 50);
  assert.equal(report.totals.total_tokens, null);
  assert.equal(report.models[0].share, null);
  assert.equal(report.rows.at(-1).total_tokens, null);
  assert.equal(usageView(incomplete, { days: 1 }).previous.reason, "missing");
  assert.match(formatModelUsage(incomplete), /Reported subtotal: 50 tokens/);
});

test("ambiguous, coarser, clipped and event-only data never qualify for a trend", () => {
  const request = data(daily().map(row => ({ ...row, granularity: "request" })), { observed_to: cell(13).start });
  const recent = usageView(request, { days: 7 });
  assert.equal(recent.anchor, "2025-01-14");
  assert.equal(recent.previous.reason, "unverified");
  const partial = usageView(data(daily(), { status: "partial", issues: { overlaps: 2 } }), { days: 7 });
  assert.equal(partial.previous.reason, "partial");
  const clipped = usageView(data(daily(), { from: "2025-01-01T00:45:00Z" }), { days: 7 });
  assert.equal(clipped.previous.reason, "partial");
  const coarse = usageView(data([cell(0, { unsplit: true })], { time_zone: "Asia/Shanghai" }), { bucket: "hour" });
  assert.deepEqual(coarse.buckets, ["source", "month"]);
  assert.equal(coarse.bucket, "source");
  assert.equal(coarse.periods[0].start, cell(0).start);
  assert.equal(coarse.previous.reason, "unaligned");
  assert.equal(usageView(data([])).previous.reason, "empty");
});
