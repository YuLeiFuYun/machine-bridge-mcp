import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { withIsolatedChromium } from "./fixtures/isolated-chromium.mjs";

import { claude, mixed, organization, sentinel, usageCli } from "./fixtures/usage-synthetic.mjs";

const output = fileURLToPath(new URL("../.project-local/usage-visual/", import.meta.url));
const models = ["gpt-5.4", "gpt-5-mini", "gpt-4.1", "o4-mini"];
const longName = "gpt-" + "x".repeat(92);
const points = [
  [59, 36, 72, 45, 54, 83, 41, 96, 71, 116, 88, 132, 94, 53],
  [26, 14, 48, 38, 25, 28, 31, 32, 47, 16, 50, 51, 49, 35],
  [15, 24, 12, 25, 17, 32, 15, 29, 12, 44, 19, 34, 36, 26],
  [7, 12, 8, 10, 9, 6, 8, 12, 6, 11, 15, 9, 10, 7],
];

// One point is 1,092 input + 273 output, not 1,365 plus the cached subset.
// Two weeks: 800 + 1,200 points. Model totals: 1,040 / 490 / 340 / 130.
function bucket(day, results) {
  const start = Date.UTC(2026, 2, day) / 1000;
  return { object: "bucket", start_time: start, end_time: start + 86400, results };
}
function row(model, n) {
  return { object: "organization.usage.completions.result", model, input_tokens: 1092 * n, output_tokens: 273 * n,
    input_cached_tokens: 273 * n, num_model_requests: 3 * n, project_id: sentinel, api_key_id: sentinel, user_id: sentinel };
}
const fortnight = Array.from({ length: 14 }, (_, d) => bucket(d + 1, models.map((name, i) => row(name, points[i][d]))));

function report(data, language = "en") {
  return usageCli(data ? [{ object: "page", has_more: false, data }] : [],
    ["--bucket", "day", "--timezone", "UTC", "--lang", language], true);
}

function reports() {
  // Different sources and models: an hour nested inside a day. Never add
  // the hourly count to a drill-down on the daily bar or steal its focus.
  const hour = organization();
  hour.data[0].end_time -= 23 * 3600;
  const day = organization("gpt-5.4");
  Object.assign(day.data[0].results[0], { input_tokens: 200, output_tokens: 40 });
  const short = organization();
  short.data = [12, 13].map((offset, i) => {
    const start = short.data[0].start_time + offset * 3600;
    return { ...short.data[0], start_time: start, end_time: start + 3600,
      results: [{ object: "organization.usage.completions.result", model: "gpt-5-mini", input_tokens: 10, output_tokens: i ? 15 : 5, num_model_requests: 1 }] };
  });
  const month = Array.from({ length: 31 }, (_, i) => bucket(i + 1, [{ object: "organization.usage.completions.result", model: "gpt-5", input_tokens: 8, output_tokens: 2 }]));
  const partial = row(models[0], 1);
  delete partial.input_tokens;
  // Seven models, 41 measured days with an initial gap of about a century.
  const roster = [...models, "gpt-5.1", "gpt-5.2", "gpt-5.3"];
  const sparse = [bucket(1, roster.map((m, i) => row(m, i + 1))),
    ...Array.from({ length: 40 }, (_, i) => bucket(36525 + 2 * i, [row(roster[i % 7], 1)]))];
  return {
    overview: report(fortnight), chinese: report(fortnight, "zh-CN"),
    mixed: usageCli(mixed(), ["--timezone", "UTC", "--source-timezone", "UTC", "--lang", "zh-CN"], true),
    nested: usageCli([claude(), hour], ["--timezone", "UTC", "--source-timezone", "UTC", "--bucket", "hour"], true),
    switchModel: usageCli([day, hour, claude()], ["--timezone", "UTC", "--source-timezone", "Asia/Shanghai", "--bucket", "hour"], true),
    precise: usageCli([{ data: [{ starting_at: "2026-03-08T12:58:11.123456789Z", ending_at: "2026-03-08T13:00:09.123456789Z",
      results: [{ model: "claude-sonnet-4-5", uncached_input_tokens: 10, cache_read_input_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, output_tokens: 10 }] }] }],
    ["--timezone", "UTC", "--bucket", "hour"], true),
    short: usageCli([short], ["--timezone", "UTC", "--bucket", "day", "--from", "2026-03-08T12:00:00Z", "--to", "2026-03-08T14:00:00Z"], true),
    month: usageCli([{ object: "page", data: month }], ["--timezone", "UTC", "--bucket", "month"], true),
    sparse: report(sparse),
    single: report([bucket(1, [row(longName, 1000000000000), row(models[1], 1)])]),
    partial: report([bucket(1, [partial]), bucket(7, [row(models[0], 2)])]),
    empty: report(),
    invalid: report([bucket(1, [row("private-model:" + sentinel, 1)])]),
  };
}

// The only page ever loaded comes from the isolated CLI above. The two page
// probes and every gesture below are fixed by this test, not by caller input.
function inspect() {
  const { document, innerWidth } = globalThis;
  const find = css => document.querySelector(css);
  const many = css => [...document.querySelectorAll(css)];
  const text = css => find(css)?.innerText.trim() ?? "";
  const exact = css => [text(css), find(css)?.title, find(css)?.getAttribute("aria-label")].join(" ").replaceAll(",", "");
  const periods = many("#time-chart .period");
  const style = find("#total-tokens") ? globalThis.getComputedStyle(find("#total-tokens")) : null;
  const channel = n => n < .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4;
  const luminance = color => {
    const [r, g, b] = color.match(/[\d.]+/g).slice(0, 3).map(v => channel(Number(v) / 255));
    return .2126 * r + .7152 * g + .0722 * b;
  };
  let base = find("#total-tokens") ?? document.body;
  let background = globalThis.getComputedStyle(base).backgroundColor;
  while (base.parentElement && background === "rgba(0, 0, 0, 0)") {
    base = base.parentElement;
    background = globalThis.getComputedStyle(base).backgroundColor;
  }
  const a = luminance(background), b = luminance((style ?? globalThis.getComputedStyle(document.body)).color);
  const extent = find("#time-chart")?.getBoundingClientRect();
  const visible = css => {
    const node = find(css);
    if (!node) return false;
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= globalThis.innerHeight;
  };
  const wraps = many("#time-chart .rule span, .metrics .value").some(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const lines = new Set([...range.getClientRects()].map(r => Math.round(r.top)));
    return lines.size > 1;
  });
  const dates = many("#time-chart .axis span").map(n => n.getBoundingClientRect()).filter(r => r.width > 0);
  const labelOverlap = dates.some((r, i) => i && r.left < dates[i - 1].right);
  return {
    overflow: document.documentElement.scrollWidth - innerWidth,
    coverageOpen: find("#source-coverage")?.open, coverageText: text("#source-coverage"),
    dateValues: many("#from option").map(option => option.value), bucket: find("#bucket")?.value,
    dates: many("#time-chart .axis span").filter(node => node.getBoundingClientRect().width).map(node => node.textContent),
    blockedPresets: many("#window :disabled").map(button => button.dataset.days),
    observed: text("td:first-child > small"), range: text("#range"),
    from: find("#from")?.value, language: document.documentElement.lang, focus: document.activeElement?.id,
    focusOnSelected: document.activeElement?.matches("#time-chart .period[aria-pressed=true]"),
    focusOnPeriod: document.activeElement?.matches("#time-chart .period"),
    leader: exact("#leader"), peak: exact("#peak"), aboveFold: visible("#leader") && visible("#peak"),
    selectedDays: periods.filter(p => p.getAttribute("aria-pressed") === "true").length,
    modelAmount: exact("#ranking .ranked button .period-value"), source: find("#source")?.value,
    rankShare: text("#ranking .ranked button strong"), rankTitle: find("#ranking .ranked button")?.title,
    sourceCount: find("#source")?.options.length, title: text("h1"),
    wraps, labelOverlap, modelButtons: many("#legend button[aria-pressed=true], #ranking .ranked button[aria-pressed=true]").length,
    background, contrast: (Math.max(a, b) + .05) / (Math.min(a, b) + .05),
    font: parseFloat(style?.fontSize ?? "0"), width: innerWidth,
    pixels: extent?.width, top: extent?.top, dark: globalThis.matchMedia("(prefers-color-scheme: dark)").matches,
    kpi: ["#total-tokens", "#input-tokens", "#output-tokens", "#requests"].map(exact),
    comparison: text("#total-change"), model: find("#model")?.value,
    inspect: text("#chart-inspect"), periodLabels: periods.map(p => p.getAttribute("aria-label")),
    legends: many("#legend button").map(b => b.innerText),
    ranking: many("#ranking .ranked button .name").map(b => b.textContent.trim()),
    rows: many("#usage-details tbody tr").map(tr => {
      const field = i => tr.cells[i]?.textContent.trim().replaceAll(",", "");
      return { model: field(1), total: field(3), input: field(4), output: field(5), requests: field(9) };
    }),
    activeDays: find("#window [aria-pressed=true]")?.dataset.days,
    content: document.body.innerText, selected: find("#model")?.selectedOptions[0]?.textContent,
  };
}

function target({ name, touch }) {
  const { document } = globalThis;
  const targets = {
    first: "#time-chart .period", dates: "#dates", from: "#from", bucket: "#bucket", coverage: "#source-coverage summary",
    leader: "#leader", peak: "#peak", source: "#source", lang: "#lang", sort: "#sort-total_tokens", next: "#usage-details .heading button:last-of-type",
    nextRank: "#ranking .heading button:last-of-type", earlier: ".timeline .heading button:first-of-type",
    model: "#model", reset: "#reset", week: "#window button[data-days='7']",
    last: "#time-chart .period", rank: "#ranking .ranked button", legend: "#legend button",
  };
  const all = document.querySelectorAll(targets[name]);
  const button = all[name === "last" ? all.length - 1 : 0];
  button.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  if (!touch) button.focus({ preventScroll: true });
  const rect = button.getBoundingClientRect();
  const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
  return { x, y, focus: button === document.activeElement, hit: button.contains(document.elementFromPoint(x, y)) };
}

function gestures(send) {
  async function sample(probe, arg = "") {
    const { result, exceptionDetails } = await send("Runtime.evaluate", {
      expression: "(" + probe.toString() + ")(" + JSON.stringify(arg) + ")", returnByValue: true,
    });
    assert.equal(Boolean(exceptionDetails), false, "offline report probe failed: " + probe.name + " " + arg);
    return result.value;
  }
  async function move(name) {
    const { x, y, focus, hit } = await sample(target, { name });
    assert.equal(focus && hit, true, "not reachable by focus and pointer: " + name);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    return { x, y };
  }
  async function click(name) {
    const point = await move(name);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await send("Input.dispatchMouseEvent", { type, button: "left", clickCount: 1, ...point });
    }
  }
  async function tap(name) {
    const { x, y, hit } = await sample(target, { name, touch: true });
    assert.equal(hit, true, "touch target is covered: " + name);
    await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await send("Runtime.evaluate", { expression: "new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))", awaitPromise: true });
  }
  async function key(key) {
    const special = { Enter: 13, ArrowLeft: 37, Escape: 27 };
    const code = special[key] ? key : (/^\d$/u.test(key) ? "Digit" : "Key") + key.toUpperCase();
    const windowsVirtualKeyCode = special[key] ?? key.toUpperCase().charCodeAt(0);
    const text = key === "Enter" ? "\r" : special[key] ? "" : key;
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode, text, unmodifiedText: text });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
  }
  return { read: () => sample(inspect), move, click, tap, key };
}

function checkNumbers({ kpi }, values) {
  for (const [index, value] of values.entries()) {
    assert.match(kpi[index], new RegExp("\\b" + value + "\\b", "u"), "missing exact KPI " + value + ", got " + kpi[index]);
  }
}

async function interact(send, name) {
  const { read, click, move, key } = gestures(send);
  const initial = await read();
  checkNumbers(initial, [2730000, 2184000, 546000, 6000]);
  assert.equal(initial.periodLabels.length, 14);
  assert.equal(initial.legends.length, 4);
  assert.deepEqual(initial.ranking, models);
  assert.equal(initial.periodLabels.every(Boolean), true);
  await click("week");
  const week = await read();
  checkNumbers(week, [1638000, 1310400, 327600, 3600]);
  assert.match(week.comparison, /\+50(?:\.0)?%/u);
  assert.equal(week.activeDays, "7");
  assert.equal(week.labelOverlap || week.wraps, false, "comparison chart should remain readable");
  await capture(send, name.replace("overview", "comparison"));
  await click("reset");
  await click("rank");
  const ranked = await read();
  assert.match(ranked.selected, /gpt-5\.4/u);
  assert.equal(ranked.modelButtons, 2, "legend and ranking should identify the same selection");
  checkNumbers(ranked, [1419600]);
  await click("reset");
  await click("legend");
  assert.notEqual((await read()).model, initial.model, "legend click did not select a model");
  await click("reset");
  await move("model");
  await key("g");
  assert.notEqual((await read()).model, initial.model, "model select keyboard search failed");
  await click("reset");
  await move("last");
  const preview = await read();
  assert.match(preview.inspect.replaceAll(",", ""), /165165/u);
  checkNumbers(preview, [2730000]);
  await key("Enter");
  const day = await read();
  assert.equal(day.periodLabels.length, 14, "do not lose temporal context on drill-down");
  assert.equal(day.selectedDays, 1, "Enter did not select the date");
  assert.equal(day.focusOnPeriod, true, "keyboard drill-down lost focus");
  assert.match(day.modelAmount, /72345/u);
  assert.equal(day.rankShare, "43.8%", "share must be 53/121 on Mar 14, not 1040/2000 for the fortnight");
  assert.match(day.rankTitle.replaceAll(",", ""), /72345/u);
  checkNumbers(day, [165165, 132132, 33033, 363]);
  assert.equal(day.rows.length, 4);
  const model = day.rows.find(value => value.model === models[0]);
  assert.deepEqual(model, { model: models[0], total: "72345", input: "57876", output: "14469", requests: "159" });
  await click("reset");
  await click("last");
  const clickedDay = await read();
  assert.equal(clickedDay.periodLabels.length, 14);
  assert.equal(clickedDay.selectedDays, 1, "pointer did not select the date");
  checkNumbers(clickedDay, [165165]);
  await click("last");
  const whole = await read();
  assert.equal(whole.selectedDays, 0);
  assert.match(whole.rankTitle.replaceAll(",", ""), /1419600/u);
  checkNumbers(whole, [2730000]);
  await click("reset");
  const reset = await read();
  assert.deepEqual(reset.kpi, initial.kpi);
  assert.equal(reset.model, initial.model);
  assert.equal(reset.modelButtons, 0);
  if (reset.width === 1440) {
    await click("sort");
    assert.equal((await read()).rows[0]?.total, "180180", "exact descending token sort");
    await click("next");
    assert.equal((await read()).rows.some(r => r.total === "180180"), false, "next page must not repeat the largest row");
    await navigateDates(send);
  }
}

async function localizedDrill(send) {
  const { read, move, key, tap, click } = gestures(send);
  const original = await read();
  const press = original.width < 500 ? tap : click;
  await press("week");
  const week = await read();
  checkNumbers(week, [1638000, 1310400, 327600, 3600]);
  assert.equal(week.activeDays, "7");
  await press("last");
  const day = await read();
  checkNumbers(day, [165165]);
  assert.equal(day.selectedDays, 1);
  await move("lang");
  await key("e");
  const translated = await read();
  assert.equal(translated.language, "en");
  assert.notEqual(translated.title, original.title);
  assert.equal(translated.selectedDays, 1);
  assert.equal(translated.focus, "lang");
  checkNumbers(translated, [165165]);
  assert.deepEqual(translated.rows, day.rows);
  await press("reset");
  assert.equal((await read()).language, "en");
  await press("leader");
  const leader = await read();
  checkNumbers(leader, [1419600]);
  assert.match(leader.selected, /gpt-5\.4/u);
  await press("reset");
  await press("peak");
  const peak = await read();
  checkNumbers(peak, [308490]);
  assert.equal(peak.selectedDays, 1);
  await press("reset");
}

async function checkNested(send) {
  const { read, click } = gestures(send);
  const original = await read();
  checkNumbers(original, [740]);
  assert.equal(original.periodLabels.length, 2);
  assert.match(original.periodLabels[0], /500/u);
  assert.match(original.periodLabels[1], /240/u);
  await click("last");
  const daily = await read();
  checkNumbers(daily, [240, 190, 50]);
  assert.deepEqual(daily.rows.map(r => r.total).sort(), ["180", "60"]);
  assert.deepEqual(daily.ranking, ["claude-sonnet-4-5", "claude-opus-4-1"]);
  assert.equal(daily.rankShare, "75%");
  assert.equal(daily.focusOnSelected, true, "selected daily interval shares its start with an unrelated hour");
  await click("last");
  await click("first");
  const hourly = await read();
  checkNumbers(hourly, [500, 400, 100, 4]);
  assert.equal(hourly.rows.length, 1);
  assert.deepEqual(hourly.ranking, ["gpt-5-mini"]);
  assert.equal(hourly.rankShare, "100%");
  assert.equal(hourly.rows[0].model, "gpt-5-mini");
}

async function navigateDates(send) {
  const { read, move, click, key } = gestures(send);
  await click("reset");
  await move("last");
  await key("ArrowLeft");
  const penultimate = await read();
  assert.match(penultimate.inspect.replaceAll(",", ""), /257985/u);
  checkNumbers(penultimate, [2730000]);
  await key("Enter");
  checkNumbers(await read(), [257985]);
  await key("Escape");
  checkNumbers(await read(), [2730000]);
  await click("dates");
  await move("from");
  await key("0");
  await key("2");
  const shifted = await read();
  assert.equal(shifted.from, "2026-03-02T00:00:00.000Z");
  checkNumbers(shifted, [2583945]);
  assert.equal(shifted.periodLabels.length, 13);
  await move("bucket");
  await key("m");
  const monthly = await read();
  assert.equal(monthly.periodLabels.length, 1);
  checkNumbers(monthly, [2583945]);
  await click("reset");
  checkNumbers(await read(), [2730000]);
}

async function inspectPages(send) {
  const { read, click, move, key } = gestures(send);
  const latest = await read();
  await click("nextRank");
  const seventh = await read();
  assert.deepEqual(seventh.ranking, ["gpt-5.4"]);
  assert.deepEqual(latest.ranking, ["gpt-5.3", "gpt-5.1", "gpt-5.2", "o4-mini", "gpt-4.1", "gpt-5-mini"]);
  await click("earlier");
  await click("earlier");
  const previous = await read();
  assert.notDeepEqual(previous.periodLabels, latest.periodLabels);
  checkNumbers(previous, [92820]);
  assert.match(previous.dates[0], /2026/);
  assert.match(previous.dates.at(-1), /2126/);
  await move("first");
  await key("Enter");
  const selected = await read();
  assert.equal(selected.focusOnSelected, true);
  assert.equal(selected.ranking.length, 6, "selection starts its own ranking page");
  await key("Enter");
  const cleared = await read();
  assert.equal(cleared.focusOnPeriod, true);
  assert.equal(cleared.selectedDays, 0);
  assert.deepEqual(cleared.ranking, seventh.ranking);
  assert.deepEqual(cleared.periodLabels, previous.periodLabels);
  await click("week");
  await click("dates");
  const { dateValues } = await read();
  assert.deepEqual(dateValues, [...new Set(dateValues)].sort());
}

async function switchModel(send) {
  const { read, click, move, key } = gestures(send);
  await move("model");
  await key("g");
  assert.match((await read()).selected, /gpt-5-mini/);
  await move("bucket");
  await key("d");
  await click("last");
  const mini = await read();
  assert.equal(mini.bucket, "day");
  checkNumbers(mini, [500]);
  assert.equal(mini.selectedDays, 1);
  await move("model");
  await key("a");
  const all = await read();
  assert.equal(all.bucket, "source");
  assert.equal(all.selectedDays, 0);
  assert.match(all.range, /Selection cleared/);
  checkNumbers(all, [980]);
  assert.equal(all.rows.reduce((sum, r) => sum + Number(r.total), 0), 980);
  await click("last");
  const selected = await read();
  checkNumbers(selected, [240]);
  assert.equal(selected.selectedDays, 1);
  assert.match(selected.inspect, /240/);
  assert.match(selected.peak, /Selected.*240/s);
  assert.deepEqual(selected.rows.map(r => r.total), ["240"]);
}

async function chooseSource(send) {
  const { read, move, key, click } = gestures(send);
  await click("coverage");
  const coverage = await read();
  assert.match(coverage.coverageText, /ccusage · Claude Code/u);
  assert.match(coverage.coverageText, /ccusage · Codex/u);
  assert.match(coverage.coverageText, /Gemini Generate/u);
  assert.match(coverage.coverageText, /UTC/u);
  await move("lang");
  await key("e");
  assert.equal((await read()).coverageOpen, true, "language switch collapsed the source evidence");
  await move("source");
  await key("c");
  const view = await read();
  assert.equal(view.source, "ccusage_claude_daily");
  assert.equal(view.coverageOpen, true);
  assert.match(view.coverageText, /claude-sonnet-4-5/u);
  assert.doesNotMatch(view.coverageText, /Gemini Generate|ccusage · Codex/u);
  checkNumbers(view, [240, 190, 50]);
  assert.deepEqual(view.rows.map(row => row.total).sort(), ["180", "60"]);
  await click("reset");
  checkNumbers(await read(), [1190]);
}

function validateLayout(view, width, theme, scenario) {
  const label = [width, theme, scenario].join(" ");
  assert.equal(view.width, width);
  assert.equal(view.dark, theme === "dark");
  assert.ok(view.overflow <= 1, label + " horizontal page overflow: " + view.overflow);
  assert.doesNotMatch(view.content, /NaN|Infinity|undefined|synthetic-project-never-export/u);
  if (scenario === "empty" || scenario === "invalid") {
    assert.match(view.content, /--input/u);
    if (scenario === "invalid") assert.match(view.content, /missing model|check your filters|invalid/iu);
    assert.equal(view.periodLabels.length, 0);
    return;
  }
  assert.ok(view.font >= 22, label + " primary number too small");
  assert.ok(view.contrast >= 4.5, label + " primary foreground contrast: " + view.contrast);
  assert.ok(view.pixels >= 250, label + " chart is too narrow");
  const localized = scenario === "chinese" || scenario === "mixed";
  assert.equal(view.language, localized ? "zh-CN" : "en");
  if (localized) assert.match(view.title, /[\u4e00-\u9fff]/u);
  assert.equal(view.wraps, false, label + " KPI or tick broken across lines");
  assert.equal(view.labelOverlap, false, label + " dates overlap");
  if (scenario === "overview" || scenario === "chinese") {
    assert.equal(view.aboveFold, true, "top model and peak date should be visible without hovering or scrolling");
    assert.match(view.leader, /gpt-5\.4/u);
    assert.match(view.leader, /1419600|52(?:\.0)?%/u);
    assert.match(view.peak, /12/u);
    assert.match(view.peak, /308490/u);
    assert.ok(view.top < 760, label + " trend below the fold");
    checkNumbers(view, [2730000, 2184000, 546000, 6000]);
  } else if (scenario === "switchModel") {
    checkNumbers(view, [980]);
    assert.equal(view.bucket, "source");
  } else if (scenario === "month") {
    checkNumbers(view, [310]);
    assert.deepEqual(view.blockedPresets, ["7", "30"]);
  } else if (scenario === "precise") {
    checkNumbers(view, [20]);
    assert.match(view.inspect, /12:58:11\.123456789.*13:00:09\.123456789/s);
  } else if (scenario === "short") {
    checkNumbers(view, [40]);
    assert.match(view.observed, /12:00.*14:00/s);
  } else if (scenario === "mixed") {
    checkNumbers(view, [1190, 970, 220]);
    assert.equal(view.sourceCount, 6);
    assert.equal(view.rows.length, 6);
    assert.deepEqual(view.rows.map(row => row.total).sort(), ["100", "100", "180", "250", "500", "60"]);
  } else if (scenario === "nested") {
    checkNumbers(view, [740]);
    assert.equal(view.periodLabels.length, 2, "nested intervals must remain distinguishable");
  } else if (scenario === "sparse") {
    checkNumbers(view, [92820]);
    assert.equal(view.ranking.length, 6, "overview should show a bounded first page of ranked models");
    assert.ok(view.periodLabels.length <= 31, "long sparse spans require bounded rendering");
    assert.match(view.content, /compress|not to scale|not proportional/iu);
  } else if (scenario === "single") {
    assert.equal(view.periodLabels.length, 1);
    checkNumbers(view, [1365000000001365]);
    assert.match(view.content, /<0\.1%/u, "nonzero tail must not appear as zero");
    assert.match(view.content, />99\.9%/u, "rounded share must not be presented as the entire population");
    assert.ok(view.rows.some(value => value.model === longName), "the detail table lost the complete model name");
  } else {
    assert.match(view.content, /partial|unavailable|not reported|missing|unknown|no data|incomplete|—/iu);
    assert.doesNotMatch(view.comparison, /\d%/u);
    assert.equal(view.periodLabels.length, 3, "one interval, a five-day hole and another interval");
    assert.equal(view.rankShare, "2,730*", "partial reported counts are marked, not erased");
    assert.match(view.content, /\* Known subtotal/u);
    assert.match(view.content, /compress|not to scale|not proportional/iu, "collapsed gap needs an explicit warning");
  }
}

async function render({ send, setContent }, html, width, theme) {
  await send("Emulation.setDeviceMetricsOverride", {
    width, height: width === 320 ? 640 : width === 390 ? 844 : width === 1280 ? 800 : 1024,
    deviceScaleFactor: width === 390 ? 2 : 1, mobile: width < 500,
  });
  await send("Emulation.setTouchEmulationEnabled", { enabled: width < 500 });
  await send("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "reduce" },
  ] });
  await setContent(html);
  return gestures(send).read();
}

async function capture(send, name) {
  if (!new Set(process.argv).has("--capture-synthetic")) return;
  const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  writeFileSync(join(output, "synthetic-demo-" + name + ".png"), Buffer.from(data, "base64"), { mode: 0o600 });
  if (name.endsWith("-overview") || name.endsWith("-chinese")) {
    const { cssContentSize: size } = await send("Page.getLayoutMetrics");
    const clip = { x: 0, y: 0, width: size.width, height: Math.min(size.height, 2200), scale: 1 };
    const full = await send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: true });
    writeFileSync(join(output, "synthetic-demo-" + name + "-extended.png"), Buffer.from(full.data, "base64"), { mode: 0o600 });
  }
}

test("offline usage: real CLI exports in isolated Chromium, four viewports, two languages and two themes", async t => {
  const pages = reports();
  const tested = await withIsolatedChromium(async browser => {
    t.diagnostic("Synthetic report only · " + browser.version);
    if (new Set(process.argv).has("--capture-synthetic")) {
      mkdirSync(output, { recursive: true });
      for (const [name, html] of [["usage", pages.overview], ["usage-zh", pages.chinese], ["sources-zh", pages.mixed]]) {
        writeFileSync(join(output, "synthetic-demo-" + name + ".html"), html, { mode: 0o600 });
      }
    }
    const failures = [];
    for (const width of [1440, 1280, 390, 320]) {
      const backgrounds = new Set();
      for (const theme of ["light", "dark"]) {
        for (const [scenario, html] of Object.entries(pages)) {
          let view = await render(browser, html, width, theme);
          if (scenario === "precise") {
            const page = gestures(browser.send);
            await page.click("dates");
            view = await page.read();
          }
          const name = [width, theme, scenario].join("-");
          if (width === 1440 || width === 390 || scenario === "overview" || scenario === "chinese" || scenario === "sparse") {
            await capture(browser.send, name);
          }
          try {
            validateLayout(view, width, theme, scenario);
          } catch (error) { failures.push(name + ": " + error.message); }
          if (scenario === "overview") {
            backgrounds.add(view.background);
            t.diagnostic(name + ": " + view.font + "px KPI, contrast " + view.contrast.toFixed(1) + ", trend top " + view.top);
            try { await interact(browser.send, name); } catch (error) { failures.push(name + ": " + error.message); }
          } else if (scenario === "chinese" && theme === "light") {
            try { await localizedDrill(browser.send); } catch (error) { failures.push(name + ": " + error.message); }
          } else if (scenario === "nested" && theme === "light") {
            try { await checkNested(browser.send); } catch (error) { failures.push(name + ": " + error.message); }
          } else if (scenario === "switchModel" && theme === "light" && (width === 1280 || width === 320)) {
            try { await switchModel(browser.send); } catch (error) { failures.push(name + ": " + error.message); }
          } else if (scenario === "sparse" && theme === "light" && (width === 1440 || width === 320)) {
            try { await inspectPages(browser.send); } catch (error) { failures.push(name + ": " + error.message); }
          } else if (scenario === "mixed" && theme === "dark" && width === 1440) {
            try { await chooseSource(browser.send); } catch (error) { failures.push(name + ": " + error.message); }
          }
        }
      }
      if (backgrounds.size !== 2) failures.push(width + ": identical KPI backgrounds across themes");
    }
    assert.deepEqual(browser.requests, [], "offline dashboard attempted a network request");
    assert.deepEqual(browser.errors, [], "offline dashboard emitted a console or page error");
    assert.deepEqual(failures, []);
  });
  if (!tested) t.skip("isolated Chromium is not installed; CLI only, browser rendering unverified");
});
