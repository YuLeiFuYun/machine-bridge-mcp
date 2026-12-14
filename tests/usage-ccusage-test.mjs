import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadModelUsage } from "../src/local/runtime/usage-model.mjs";
import { usageView } from "../src/local/cli/usage-analysis.mjs";

const sourceTimeZone = "America/Los_Angeles";
const date = "2025-03-09";
const first = { modelName: "claude-sonnet-4", inputTokens: 120, cacheCreationTokens: 20,
  cacheCreation1hTokens: 15, cacheReadTokens: 100, outputTokens: 40, cost: 8, storedCost: 3 };
const second = { modelName: "claude-opus-4", inputTokens: 30, cacheCreationTokens: 0,
  cacheReadTokens: 10, outputTokens: 5, missingPricing: true };
const claudeTotals = { inputTokens: 150, cacheCreationTokens: 20, cacheReadTokens: 110, outputTokens: 45, totalTokens: 325 };
const claudeDay = { date, ...claudeTotals, modelBreakdowns: [first, second], modelsUsed: [second.modelName, first.modelName] };
const claude = { daily: [claudeDay], totals: { ...claudeTotals, unpricedModels: ["private-marker"] } };
const codexTotals = { inputTokens: 100, cacheCreationTokens: 30, cacheReadTokens: 150,
  outputTokens: 70, reasoningOutputTokens: 55, totalTokens: 350 };
const model = { ...codexTotals, isFallback: false, tierBreakdowns: [
  { tier: "fast", inputTokens: 100, cacheCreationTokens: 30, cacheReadTokens: 150, outputTokens: 70 },
] };
const codexDay = { date, ...codexTotals, costUSD: 7, models: { "gpt-5": model } };
const codex = { daily: [codexDay], totals: codexTotals };

function loader(t) {
  const dir = mkdtempSync(join(tmpdir(), "cc-daily-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (inputs, options = {}, ext = ".json") => {
    const files = inputs.map((item, i) => {
      const file = join(dir, "day-" + i + ext);
      writeFileSync(file, typeof item === "string" ? item : JSON.stringify(item));
      return file;
    });
    return loadModelUsage({ files, sourceTimeZone, ...options });
  };
}

test("focused Claude and Codex daily: independently reconcile rows, dates and report controls without re-adding any totals", async t => {
  const read = loader(t);
  const data = await read([claude, codex]);
  assert.equal(data.status, "available");
  assert.equal(data.time_zone, sourceTimeZone);
  assert.equal(data.source_time_zone, sourceTimeZone);
  assert.equal(data.observed_from, "2025-03-09T08:00:00.000Z");
  assert.equal(data.observed_to, "2025-03-10T07:00:00.000Z");
  assert.deepEqual(data.totals, { input_tokens: 560, output_tokens: 115, total_tokens: 675, cache_read_tokens: 260,
    cache_write_tokens: 50, reasoning_tokens: null, requests: null });
  assert.deepEqual(data.rows.map(r => [r.source, r.model, r.input_tokens, r.output_tokens, r.granularity]), [
    ["ccusage_claude_daily", "claude-opus-4", 40, 5, "day"], ["ccusage_claude_daily", "claude-sonnet-4", 240, 40, "day"],
    ["ccusage_codex_daily", "gpt-5", 280, 70, "day"],
  ]);
  assert.doesNotMatch(JSON.stringify(data), /private-marker|unpricedModels|cc-daily|storedCost|costUSD|tierBreakdowns|modelsUsed/);
  const view = usageView(data, { source: "ccusage_codex_daily", lang: "zh-CN" });
  assert.equal(view.totals.total_tokens, 350);
  assert.equal(view.totals.reasoning_tokens, 55);
  assert.equal(view.coverage.streams[0].continuous, true);
  assert.equal(view.known.requests, null);
  assert.match(view.time(view.from), /00:00/);
  assert.match(view.previous.note, /上一期/);
  assert.equal(usageView(data).known.reasoning_tokens, 55);
  assert.equal((await read([claude, codex], { model: "claude-opus-4" })).totals.total_tokens, 45);
});

test("source zone is mandatory even when display zone is set; daily bars cannot be split or shifted to fit the calendar", async t => {
  const read = loader(t);
  const noZone = await read([claude], { sourceTimeZone: undefined, timeZone: "UTC" });
  assert.equal(noZone.issues.ccusage_timezone, 1);
  assert.equal(noZone.rows.length, 0);
  for (const zone of ["", "bad/zone", "+08:00", 0]) await assert.rejects(read([codex], { sourceTimeZone: zone }), TypeError);
  for (const wrongDate of ["2025-02-29", "2025/03/09", "2011-12-30"]) {
    assert.equal((await read([{ ...codex, daily: [{ ...codexDay, date: wrongDate }] }], { sourceTimeZone: "Pacific/Apia" })).issues.missing_time, 1);
  }
  const shifted = await read([codex], { timeZone: "Asia/Shanghai" });
  assert.equal(shifted.issues.unsplit, 1);
  assert.equal(shifted.rows[0].start, "2025-03-09T08:00:00.000Z");
  assert.deepEqual(usageView(shifted).buckets, ["source", "month"]);
  assert.match(usageView(shifted, { lang: "zh-CN" }).coverage.notes[0], /来源边界/);
  const hourly = await read([codex], { bucket: "hour" });
  assert.equal(hourly.rows.length, 1);
  assert.deepEqual(usageView(hourly).buckets, ["source", "day", "month"]);
  const clipped = await read([codex], { from: "2025-03-09T09:00:00Z" });
  assert.equal(clipped.issues.partial_buckets, 1);
  assert.equal(clipped.totals.total_tokens, null);
  assert.equal((await read([codex], { from: date, to: "2025-03-10" })).totals.total_tokens, 350);
});

test("fall-back day spans 25 hours. Exact civil days compare; month rollup records partial coverage", async t => {
  const read = loader(t);
  const totals = { inputTokens: 200, cacheCreationTokens: 60, cacheReadTokens: 300,
    outputTokens: 140, reasoningOutputTokens: 110, totalTokens: 700 };
  const report = { totals, daily: ["2025-11-01", "2025-11-02"].map(date => ({ ...codexDay, date })) };
  const data = await read([report]);
  assert.equal(data.rows[1].start, "2025-11-02T07:00:00.000Z");
  assert.equal(data.rows[1].end, "2025-11-03T08:00:00.000Z");
  const view = usageView(data, { days: 1 });
  assert.equal(view.previous.comparable, true);
  assert.equal(view.previous.change.total_tokens, 0);
  assert.equal(view.previous.totals.reasoning_tokens, 55);
  assert.equal(view.previous.change.requests, null);
  const month = await read([report], { bucket: "month" });
  assert.equal(month.rows[0].complete, false);
  assert.equal(month.totals.total_tokens, 700);
  assert.equal(usageView(month).coverage.partial, true);
  const future = await read([{ ...codex, daily: [{ ...codexDay, date: "2099-01-02" }] }]);
  assert.equal(future.rows[0].complete, false);
});

test("fallback models are not measured model attribution. Reconcile before dropping unknown or unsafe labels", async t => {
  const read = loader(t);
  const report = { ...codex, daily: [{ ...codexDay, models: { "gpt-5": { ...model, isFallback: true } } }] };
  const data = await read([report, claude]);
  assert.equal(data.issues.ccusage_fallback, 1);
  assert.equal(data.totals.total_tokens, 325);
  assert.equal(data.status, "partial");
  const badName = { ...codex, daily: [{ ...codexDay, models: { "private-marker": model } }] };
  const missing = await read([badName]);
  assert.equal(missing.issues.missing_model, 1);
  assert.equal(missing.rows.length, 0);
  assert.doesNotMatch(JSON.stringify(missing), /private-marker/);
});

test("strict fields: reject sessions, unified or mixed reports, missing counters and inconsistent controls atomically", async t => {
  const read = loader(t);
  const edit = part => ({ ...codex, daily: [{ ...codexDay, ...part }] });
  const detail = part => edit({ models: { "gpt-5": { ...model, ...part } } });
  const cases = [
    { sessions: [] }, { ...codex, sessions: [{ prompt: "private-marker" }] }, [codex], { daily: [], totals: null },
    { ...claude, daily: [{ ...claudeDay, agent: "all", period: date }] }, { ...claude, daily: [{ ...claudeDay, modelsUsed: undefined }] },
    { ...claude, daily: [{ ...claudeDay, modelBreakdowns: [] }] }, { ...claude, daily: [{ ...claudeDay, modelBreakdowns: [null] }] },
    edit({ models: {} }), edit({ models: null }), edit({ sessionId: "private-marker" }), edit({ outputTokens: null }), edit({ costUSD: {} }),
    detail({ isFallback: undefined }), detail({ tierBreakdowns: {} }), detail({ tierBreakdowns: [{ tier: 5 }] }),
    { ...codex, totals: { ...codexTotals, estimatedModels: [{}] } },
  ];
  for (const [index, item] of cases.entries()) {
    const data = await read([item]);
    assert.equal(data.issues.ccusage_format, 1, "report " + index);
    assert.equal(data.rows.length, 0);
    assert.doesNotMatch(JSON.stringify(data), /private-marker/);
  }
  assert.equal((await read([codex], {}, ".jsonl")).issues.ccusage_format, 1);
  for (const item of [detail({ totalTokens: 0 }), detail({ reasoningOutputTokens: 71 }), detail({ inputTokens: -1 }),
    edit({ totalTokens: 349 }), edit({ reasoningOutputTokens: 54 }), { ...codex, totals: { ...codexTotals, reasoningOutputTokens: 0 } },
    { ...claude, daily: [{ ...claudeDay, modelBreakdowns: [first, first] }] },
    { ...claude, daily: [{ ...claudeDay, modelsUsed: [first.modelName, first.modelName] }] },
    { ...codex, daily: [codexDay, codexDay] }]) {
    const failed = await read([item]);
    assert.equal(failed.issues.ccusage_mismatch, 1);
    assert.equal(failed.rows.length, 0);
  }
  assert.equal((await read([detail({ inputTokens: Number.MAX_SAFE_INTEGER })])).issues.overflow, 1);
  assert.equal((await read([detail({ tierBreakdowns: Array(33).fill({}) })])).issues.ccusage_format, 1);
  const repeated = JSON.stringify(codex).replace('"gpt-5":', '"gpt-\\u0035":{},"gpt-5":');
  assert.equal((await read([repeated])).issues.invalid, 1);
});

test("whole-day identity: reordered duplicates, changed partitions, cross-source collisions and adjacent requests", async t => {
  const read = loader(t);
  const reversed = { ...claude, daily: [{ ...claudeDay, modelBreakdowns: [second, first] }] };
  const duplicate = await read([claude, reversed]);
  assert.equal(duplicate.issues.duplicates, 1);
  assert.equal(duplicate.totals.total_tokens, 325);
  const different = { ...codex, daily: [{ ...codexDay, models: { "gpt-4": model } }] };
  const conflict = await read([codex, different]);
  assert.equal(conflict.issues.overlaps, 2);
  assert.equal(conflict.rows.length, 0);
  const response = { object: "response", id: "private-marker", model: "gpt-5",
    created_at: Date.parse("2025-03-09T08:00:00Z") / 1000, usage: { input_tokens: 10, output_tokens: 5 } };
  const clash = await read([response, codex, claude]);
  assert.equal(clash.issues.overlaps, 2);
  assert.equal(clash.status, "partial");
  assert.equal(clash.totals.total_tokens, 325);
  const next = { ...response, created_at: response.created_at + 23 * 3600 };
  assert.equal((await read([next, codex])).totals.total_tokens, 365);
});

test("complete hourly organization rows prove time coverage after rollup; holes cannot be masked by another model", async t => {
  const read = loader(t);
  const start = Date.parse("2025-03-08T08:00:00Z") / 1000;
  const result = { object: "organization.usage.completions.result", model: "gpt-5", input_tokens: 15, output_tokens: 5,
    input_cached_tokens: 4, input_cache_write_tokens: 3, input_uncached_tokens: 8, num_model_requests: 1 };
  const buckets = Array.from({ length: 47 }, (_, n) => ({ start_time: start + n * 3600, end_time: start + (n + 1) * 3600,
    results: [{ ...result, completion_window: "2h" }, { ...result, completion_window: "8h" }] }));
  const full = await read([{ data: buckets }]);
  assert.deepEqual(full.rows.map(row => row.complete), [true, true]);
  const view = usageView(full, { days: 1 });
  assert.equal(view.previous.comparable, true);
  assert.equal(view.previous.totals.total_tokens, 960);
  assert.equal(view.totals.total_tokens, 920);
  assert.equal(view.previous.change.total_tokens, -40 / 960);
  const missing = await read([{ data: buckets.filter((_, n) => n !== 31) }, claude]);
  assert.equal(missing.rows.find(row => row.model === "gpt-5" && row.start === "2025-03-09T08:00:00.000Z").complete, false);
  const clipped = usageView(missing, { days: 1, lang: "zh-CN" });
  assert.equal(clipped.coverage.streams.find(s => s.model === "gpt-5").continuous, false);
  assert.equal(clipped.previous.comparable, false);
  assert.match(clipped.coverage.notes.join(" "), /未覆盖/);
  const paged = await read([{ data: buckets, has_more: true }]);
  assert.equal(paged.rows[0].complete, false);
  assert.equal((await read([{ ...buckets[0], results: [{ ...result, input_uncached_tokens: 10 }] }])).issues.invalid, 1);
});

test("provider grouping retains independent actors privately, and cached input cannot exceed actual prompt tokens", async t => {
  const read = loader(t);
  const data = ["private-a", "private-b"].map(user_id => ({
    starting_at: "2025-03-09T00:00:00Z", ending_at: "2025-03-10T00:00:00Z",
    group: { model: "claude-opus-4", actor: { user_id, name: "private-marker" } },
    usage: { uncached_input_tokens: 10, cache_read_input_tokens: 12, output_tokens: 8, requests: 1,
      cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 1 } },
  }));
  const actors = await read([{ data }], { timeZone: "UTC" });
  assert.equal(actors.totals.total_tokens, 62);
  assert.doesNotMatch(JSON.stringify(actors), /private-/);
  const gemini = { createTime: data[0].starting_at, modelVersion: "gemini-2.5-pro",
    usageMetadata: { cachedContentTokenCount: 9, promptTokenCount: 6, toolUsePromptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 18 } };
  assert.equal((await read([gemini])).issues.invalid, 1);
  const unsafe = { object: "response", model: "gpt-5", created_at: 1735689600,
    usage: { total_tokens: 20, output_tokens: 16, input_tokens_details: { cached_tokens: 10 } } };
  assert.equal((await read([unsafe])).issues.invalid, 1);
});

test("attributable report errors keep unrelated streams usable; optional credit estimates are not tokens", async t => {
  const read = loader(t);
  const withCredits = { ...claude, daily: [{ ...claudeDay, credits: 1.25 }], totals: { ...claudeTotals, credits: 1.25 } };
  const imported = await read([withCredits]);
  assert.equal(imported.totals.total_tokens, 325);
  assert.doesNotMatch(JSON.stringify(imported), /credits/);
  const broken = { ...codex, totals: { ...codexTotals, totalTokens: 1 } };
  const bad = { ...claude, daily: [{ ...claudeDay, credits: "unknown" }] };
  for (const [invalid, valid, source] of [[broken, claude, "ccusage_codex_daily"], [bad, codex, "ccusage_claude_daily"]]) {
    const data = await read([invalid, valid]);
    assert.equal(data.status, "partial");
    assert.equal(data.global_issue, false);
    assert.deepEqual(data.affected_sources, [source]);
    assert.equal(data.rows[0].complete, true);
    assert.equal(data.import_failed, true);
  }
});
