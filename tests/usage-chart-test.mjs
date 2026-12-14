import assert from "node:assert/strict";
import test from "node:test";
import { claude, organization, usageCli } from "./fixtures/usage-synthetic.mjs";
import { chartScale } from "../src/local/cli/usage-chart.mjs";
import { displayShare, dashboardViews, usagePage } from "../src/local/cli/usage-dashboard.mjs";
import { formatModelUsage, usageView } from "../src/local/cli/usage-report.mjs";

test("token axis uses evenly spaced whole tokens, including zero and extreme usage", () => {
  assert.deepEqual(chartScale(0), [0, 1, 2, 3, 4]);
  assert.deepEqual(chartScale(1), [0, 1, 2, 3, 4]);
  assert.deepEqual(chartScale(320000), [0, 80000, 160000, 240000, 320000]);
  for (const peak of [2, 3, 7, 11, 137, 8999, 254936, 320001, 1_365_000_000_001_365, Number.MAX_SAFE_INTEGER]) {
    const ticks = chartScale(peak);
    assert.equal(ticks[0], 0);
    assert.ok(ticks.at(-1) >= peak);
    assert.ok(ticks.at(-1) <= 2 * peak);
    for (const [index, tick] of ticks.entries()) {
      assert.ok(Number.isInteger(tick));
      assert.equal(tick, ticks[1] * index);
    }
  }
});

test("no model usage yields a copyable import command with no executable assets", () => {
  const output = usagePage({ guide: ["Run: machine-mcp usage --input sample.json --html > report.html"] });
  assert.match(output, /<code>machine-mcp usage --input sample\.json --html &gt; report\.html<\/code>/);
  assert.doesNotMatch(output, /<script|<button|<select|script-src/);
});

test("only the normalized measurements needed by interactive controls cross into the browser", () => {
  const row = {
    model: "alpha", start: "2026-01-01T00:00:00.000Z", end: "2026-01-02T00:00:00.000Z",
    granularity: "day", complete: false, unsplit: false, total_tokens: 123, input_tokens: null, provider: "openai",
    source: "openai_completions", raw: "discard-me",
  };
  const data = {
    rows: [row], status: "partial", source_time_zone: "Asia/Shanghai", time_zone: "UTC", bucket: "day", observed_from: row.start,
    observed_to: row.end, issues: { "discard-me": 1 }, diagnostic: "discard-me",
  };
  const output = usagePage({ data, usageView });
  assert.doesNotMatch(output, /discard-me/);
  const encoded = output.match(/<script id="usage" type="application\/json">([^<]*)<\/script>/)[1];
  const decoded = JSON.parse(encoded);
  assert.equal(decoded.observed_to, row.end);
  assert.equal(decoded.rows[0].total_tokens, 123);
  assert.equal(decoded.rows[0].complete, false);
  assert.equal(decoded.source_time_zone, "Asia/Shanghai");
  assert.equal(decoded.rows[0].input_tokens, null);
  assert.equal(decoded.rows[0].output_tokens, undefined);
});

test("localized import recovery uses only recognized counts and offers a usable local command", () => {
  const data = {
    rows: [], issues: { ccusage_timezone: 2, missing_model: 1, invalid: "private-path", "private-source": 3 },
  };
  const html = formatModelUsage(data, { html: true, lang: "zh-CN" });
  assert.match(html, /<html lang="zh-CN">/u);
  assert.match(html, /请用 --source-timezone 指定 ccusage 导出时区 \(2\)/u);
  assert.match(html, /缺少模型名/u);
  assert.match(html, /<code>ccusage claude daily --json &gt; daily.json<\/code>/u);
  assert.match(html, /<code>ccusage codex daily --json &gt; daily.json<\/code>/u);
  assert.match(html, /<code>machine-mcp usage --input usage.json --lang zh-CN --html &gt; report.html<\/code>/u);
  assert.doesNotMatch(html, /<script|<select|<button|private-|https?:/u);
  assert.match(formatModelUsage(data), /Set --source-timezone/u);
  assert.deepEqual(JSON.parse(formatModelUsage(data, { json: true, lang: "zh-CN" })), data);
});

test("localized analytics share one fixed script, including with incomplete daily imports", () => {
  const row = {
    model: "alpha", start: "2026-01-01T00:00:00.000Z", end: "2026-01-02T00:00:00.000Z",
    granularity: "day", total_tokens: 123, input_tokens: 100, output_tokens: 23,
    cache_read_tokens: 15, reasoning_tokens: 8, requests: null, provider: "openai", source: "ccusage_codex_daily",
  };
  const data = { rows: [row], status: "partial", time_zone: "UTC", bucket: "day", issues: { ccusage_mismatch: 1 } };
  const html = lang => formatModelUsage(data, { html: true, lang });
  const inline = lang => html(lang).match(/<script>([\s\S]+?)<\/script>/iu)[1];
  assert.equal(inline("zh-CN"), inline("en"));
  const zh = formatModelUsage(data, { lang: "zh-CN" });
  assert.match(zh, /总 token\s+123/u);
  assert.match(zh, /日报汇总和模型明细不符/u);
  assert.match(zh, /请求 —/u);
  assert.doesNotMatch(zh, /NaN|Infinity|undefined/u);
});

test("small real shares stay distinct from true zeroes and exact 100 percent", () => {
  const { percent } = usageView({ rows: [], time_zone: "UTC", bucket: "day" });
  assert.equal(displayShare(1365, 1365000000001365, percent), "<0.1%");
  assert.equal(displayShare(1365000000000000, 1365000000001365, percent), ">99.9%");
  assert.equal(displayShare(1, 1000, percent), "0.1%");
  assert.equal(displayShare(999, 1000, percent), "99.9%");
  assert.equal(displayShare(100, 100, percent), "100%");
  assert.equal(displayShare(0, 100, percent), "0%");
  assert.equal(displayShare(null, 100, percent), "—");
  assert.equal(displayShare(0, 0, percent), "—");
});

test("a 23-hour source day inside a 24-hour display day keeps its own bar unless explicitly rolled up", () => {
  const page = organization();
  page.data[0].start_time += 7 * 3600;
  page.data[0].end_time += 7 * 3600;
  const get = zone => usageCli([claude(), page], [
    "--source-timezone", "America/Los_Angeles", "--timezone", zone, "--bucket", "day", "--strict",
  ]);
  const data = get("America/Phoenix");
  for (const [bucket, expected] of [[undefined, [500, 240]], ["day", [740]], ["month", [740]]]) {
    const context = usageView(data, { bucket });
    const periods = context.periods.filter(p => !p.gap);
    for (const p of periods) {
      const selected = { bucket: context.bucket, start: p.start, end: p.end };
      const { view, selected: picked } = dashboardViews(data, { bucket, selected }, usageView);
      assert.ok(picked);
      assert.deepEqual(view.totals, p.totals);
    }
    assert.equal(context.bucket, bucket ?? "source");
    assert.deepEqual(periods.map(p => p.total), expected);
  }
  assert.equal(usageView(data, { source: "openai_completions" }).bucket, "day");
  assert.deepEqual(usageView(get("UTC")).buckets, ["source", "month"]);
});

test("original interval drill-down uses both boundaries rather than swallowing nested sources", () => {
  const at = h => new Date(Date.UTC(2026, 2, 1, h)).toISOString();
  const day = {
    source: "ccusage_claude_daily", provider: "anthropic", model: "alpha", granularity: "day",
    unsplit: true, total_tokens: 240, start: at(0), end: at(24),
  };
  const hour = { ...day, source: "openai_completions", provider: "openai", model: "beta",
    granularity: "hour", unsplit: false, total_tokens: 500, start: at(1), end: at(2) };
  const data = { rows: [day, hour, { ...hour, start: at(0), end: at(1) }], time_zone: "UTC", bucket: "hour" };
  const context = usageView(data);
  assert.equal(context.bucket, "source");
  assert.equal(context.totals.total_tokens, 1240);
  for (const p of context.periods) {
    const selected = { bucket: "source", start: p.start, end: p.end };
    const { view: picked } = dashboardViews(data, { selected }, usageView);
    assert.equal(picked.totals.total_tokens, p.total);
    assert.equal(picked.rows.length, 1);
  }
  const selected = { bucket: "day", start: at(0), end: at(24) };
  // Equivalent UTC span, but a third daily source now crosses the local midnight.
  const crossing = { ...day, model: "third", start: at(-8), end: at(16) };
  const wider = { ...data, rows: [...data.rows, crossing] };
  const cleared = dashboardViews(wider, { bucket: "day", selected }, usageView);
  assert.equal(cleared.selected, null);
  assert.equal(cleared.view, cleared.context);
  assert.equal(cleared.view.totals.total_tokens, 1480);
});
