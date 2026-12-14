import { createHash } from "node:crypto";
import { usageClock } from "./usage-analysis.mjs";
import { chartScale, usageChart, usageLegend, usageTicks } from "./usage-chart.mjs";
import { usageOverview } from "./usage-overview.mjs";
import { usageTable } from "./usage-table.mjs";
import { dashboardStyle } from "./usage-style.mjs";

// Rounding a small but non-zero share to 0% also makes the leader appear to own 100%.
export function displayShare(n, d, format) {
  if (n > 0 && n < d) {
    if (n < d / 1000) return "<0.1%";
    if (d - n < d / 1000) return ">99.9%";
  }
  return format(n, d);
}

// Resolve the grain before applying a drill-down. A calendar rollup and an
// original interval may share timestamps without representing the same rows.
export function dashboardViews(data, state, analyze) {
  const context = analyze(data, state);
  const key = state.selected;
  const matches = key?.bucket === context.bucket
    ? context.periods.filter(p => !p.gap && p.start === key.start && p.end === key.end) : [];
  if (matches.length !== 1) return { context, view: context, selected: null };
  const [selected] = matches;
  const cells = context.bucket === "source" ? {
    ...data, rows: context.rows.filter(r => r.start === key.start && r.end === key.end),
  } : data;
  const view = analyze(cells, { ...state, bucket: context.bucket, from: key.start, to: key.end, days: 0 });
  return { context, view, selected };
}

function escape(text) {
  return String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

// Only whitelisted, already aggregated facts cross into the self-contained report.
function payload(data, warnings) {
  const counts = ["input_tokens", "output_tokens", "total_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens", "requests"];
  const fields = ["provider", "model", "source", "start", "end", "granularity", "unsplit", "complete",
    "observed_from", "observed_to", "gaps", ...counts];
  const rows = data.rows.map(row => {
    const cell = Object.fromEntries(fields.map(field => [field, row[field]]));
    if (row.known) cell.known = Object.fromEntries(counts.map(key => [key, row.known[key]]));
    return cell;
  });
  const { status, from, to, time_zone, source_time_zone, bucket, observed_from, observed_to, global_issue, affected_sources } = data;
  return JSON.stringify({ status, from, to, time_zone, source_time_zone, bucket, observed_from, observed_to,
    global_issue, affected_sources, warnings, rows })
    .replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
}

const controls = `<div class="tools" role="group" id="filters">
  <div class="selectors"><select id="model"></select><select id="source"></select><select id="bucket"></select></div>
  <div class="actions"><div id="window" role="group"></div>
    <button id="dates" aria-expanded="false" aria-controls="custom"></button><button id="reset"></button></div>
</div>
<div id="custom" hidden><label><span id="from-label"></span> <select id="from"></select></label>
<label><span id="to-label"></span> <select id="to"></select></label></div>
<div id="report"></div>`;

export function usagePage({ guide, data, warnings, usageView, lang = "en" }) {
  // Hash only fixed UI functions, never data values. Normalize line endings for file: URLs.
  const args = [usageView, usageOverview, usageChart, chartScale, usageLegend, usageTable, displayShare, dashboardViews].join(",");
  const script = guide ? "" : `(() => { ${usageClock} ${usageTicks} (${mount})(document,${args}); })();`.replace(/\r\n?/g, "\n");
  const policy = script ? `script-src 'sha256-${createHash("sha256").update(script).digest("base64")}';` : "";
  const zh = lang === "zh-CN";
  const title = zh ? "模型用量" : "Model usage";
  const selector = '<select id="lang" aria-label="Language / 界面语言"><option value="en">English</option><option value="zh-CN">简体中文</option></select>';
  const body = guide ? `<section class="empty"><h2>${zh ? "导入用量文件" : "Import usage"}</h2>${guide.map(line => {
    const command = line.replace(/^(?:Run: |运行：)/, "");
    return command !== line ? `<code>${escape(command)}</code>` : `<p>${escape(line)}</p>`;
  }).join("")}</section>`
    : `${controls}<noscript>${zh ? "请在本地启用 JavaScript，或改用 JSON 报表。" : "Enable JavaScript locally or open the JSON report."}</noscript>
      <footer id="privacy"></footer><script id="usage" type="application/json">${payload(data, warnings)}</script><script>${script}</script>`;
  return `<!doctype html>
<html lang="${zh ? "zh-CN" : "en"}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; ${policy} base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Machine Bridge</title><style>${dashboardStyle}</style></head>
<body><main><header><div><span class="brand">Machine Bridge</span><h1 id="title">${title}</h1></div>
${guide ? "" : '<div class="range"><strong id="range" role="status"></strong><span id="coverage"></span></div>' + selector}</header>
${body}</main></body></html>`;
}

function mount(document, analyze, overview, chart, scale, legend, table, share, dashboardViews) {
  const get = id => document.getElementById(id);
  const data = JSON.parse(get("usage").textContent);
  const zone = data.time_zone;
  const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 4 }).format;
  const initial = { from: "", to: "", model: "", source: "", bucket: "", days: 0, sort: "start", direction: "desc",
    selected: null, page: 0, rankOffset: 0, chartEnd: null };
  let state = { ...initial };
  let all, dates;
  const lang = () => document.documentElement.lang;
  const t = (en, zh) => lang() === "zh-CN" ? zh : en;
  function span(start, end) {
    if (all.order(start, end) < 0 && all.midnight(all.day(start)) === start && all.midnight(all.day(end)) === end) {
      return dates.formatRange(new Date(start), new Date(Date.parse(end) - 1));
    }
    return all.time(start) + " → " + all.time(end);
  }
  const sourceNames = new Map([
    ["openai_responses", "OpenAI Responses"], ["openai_completions", "OpenAI Completions"],
    ["gemini_generate", "Gemini Generate"], ["anthropic_messages", "Anthropic Messages"],
    ["anthropic_analytics", "Anthropic Analytics"], ["ccusage_claude_daily", "ccusage · Claude Code"],
    ["ccusage_codex_daily", "ccusage · Codex"],
  ]);
  const sourceName = key => sourceNames.get(key) || key;
  const el = (tag, text = "", css = "") => {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = css;
    return node;
  };
  function button(label, handler, css = "") {
    const node = el("button", label, css);
    node.onclick = handler;
    return node;
  }
  function option(field, value, label) {
    const node = el("option", label);
    node.value = value;
    get(field).append(node);
  }
  const palette = new Map();
  const color = key => "s" + (palette.get(key) ?? 5);
  const figure = n => n >= 10_000_000 ? compact(n) : all.number(n);
  const precision = key => new Map([
    ["hour", t("Hour", "小时")], ["day", t("Day", "日")], ["month", t("Month", "月")],
    ["source", t("Original", "原时段")], ["request", t("Request", "单次请求")],
    ["bucket", t("Source interval", "原始区间")], ["minute", t("Minute", "分钟")],
  ]).get(key) || key;

  function choose(patch, focus) {
    const filters = ["from", "to", "source", "model", "bucket", "days"].some(k => k in patch);
    state = { ...state, page: 0, ...(filters ? { rankOffset: 0, chartEnd: null } : {}), ...patch };
    render();
    if (focus) document.querySelector(focus)?.focus({ preventScroll: true });
  }
  function drill(period) {
    const anchor = period || state.selected;
    const same = state.selected?.start === anchor.start && state.selected?.end === anchor.end;
    const selected = same ? null : { start: anchor.start, end: anchor.end, bucket: state.bucket };
    choose({ selected }, '#time-chart [data-start="' + anchor.start + '"][data-end="' + anchor.end + '"]');
  }
  function sync(view, context) {
    get("bucket").replaceChildren();
    for (const key of context.buckets) option("bucket", key, precision(key));
    state.bucket = context.bucket;
    for (const key of ["model", "source", "bucket"]) {
      get(key).value = state[key];
      get(key).title = get(key).selectedOptions[0]?.textContent || "";
    }
    for (const node of get("window").children) {
      const current = !state.from && !state.to && state.days === Number(node.dataset.days);
      node.setAttribute("aria-pressed", String(current));
      node.disabled = Boolean(Number(node.dataset.days)) && !context.hasWholePeriod(Number(node.dataset.days));
      node.title = node.disabled ? t("No whole interval in this range", "所选范围内没有完整时段") : "";
    }
    if (!get("custom").hidden) fillDates(context);
    get("dates").setAttribute("aria-pressed", String(Boolean(state.from || state.to)));
    get("range").textContent = view.rows.length ? span(view.from, view.to) : t("No matching intervals", "没有匹配的时段");
    const incomplete = Object.keys(view.totals).some(k => view.known[k] !== view.totals[k]);
    const partial = view.coverage.partial || incomplete || view.coverage.streams?.some(s => !s.continuous);
    const sources = [...new Set(view.rows.map(r => sourceName(r.source)))];
    const label = sources.length > 1 ? sources.length + t(" sources", " 个来源") : sources[0];
    get("coverage").textContent = [zone, label, partial && t("Partial coverage", "仅部分覆盖")].filter(Boolean).join(" · ");
  }
  function render() {
    const { context, view, selected } = dashboardViews(data, { ...state, lang: lang() }, analyze);
    for (const dataView of new Set([context, view])) {
      const format = dataView.percent;
      dataView.percent = (n, d) => share(n, d, format);
    }
    const cleared = state.selected && !selected;
    if (cleared) state.selected = null;
    sync(view, context);
    if (cleared) get("range").append(t(" · Selection cleared: interval changed", " · 时段已变，已取消选择"));
    const report = get("report");
    if (!view.rows.length) {
      const empty = el("p", t("No whole intervals matched. Widen your dates or reset the filters.",
        "未匹配完整时段。请扩大日期范围或重置筛选。"), "empty");
      if (selected) empty.append(button(t("Clear interval", "取消时段选择"), () => drill(null), "clear"));
      report.replaceChildren(empty);
      return;
    }
    const ui = { el, button, color, palette, state, choose, drill, matches: p => p === selected, selected, zone, sourceName, page: state.page, figure, span,
      t, lang: lang(), precision, data, coverageOpen: Boolean(get("source-coverage")?.open),
      turn: index => { state.page = index; render(); get("usage-details").focus({ preventScroll: true }); } };
    report.replaceChildren(overview(view, ui), chart(context, ui, scale, legend), table(view, ui));
  }

  function localize(locale) {
    document.documentElement.lang = locale;
    get("lang").value = locale;
    all = analyze(data, { lang: locale });
    dates = new Intl.DateTimeFormat(t("en-GB", "zh-CN"), { timeZone: zone, dateStyle: "medium" });
    get("title").textContent = t("Model usage", "模型用量");
    document.title = get("title").textContent + " · Machine Bridge";
    get("privacy").textContent = t("Local report · Imported usage only · No web subscription data",
      "仅汇总本地导入的用量，不含网页端订阅额度。");
    for (const [id, label] of [
      ["filters", t("Usage filters", "筛选用量")], ["model", t("Model", "模型")], ["source", t("Source", "来源")],
      ["bucket", t("Interval", "时间粒度")], ["window", t("Date range", "日期范围")],
    ]) get(id).setAttribute("aria-label", label);
    for (const id of ["model", "source", "from", "to", "window"]) get(id).replaceChildren();
    option("model", "", t("All models", "全部模型"));
    for (const [index, m] of all.models.entries()) {
      palette.set(m.key, Math.min(index, 5));
      option("model", m.key, `${m.model} · ${m.provider}`);
    }
    option("source", "", t("All sources", "全部来源"));
    for (const source of new Set(data.rows.map(r => r.source))) option("source", source, sourceName(source));
    for (const days of [7, 30, 90, 0]) {
      const item = button(days ? days + t("D", "天") : t("All", "全部"), () => choose({ days, from: "", to: "" }));
      item.dataset.days = String(days);
      get("window").append(item);
    }
    get("from-label").textContent = t("From", "起始");
    get("to-label").textContent = t("Until (exclusive)", "结束（不含）");
    get("dates").textContent = t("Dates", "自定义");
    get("reset").textContent = t("Reset", "重置");
    render();
  }
  for (const key of ["model", "source", "bucket"]) get(key).onchange = () => choose({ [key]: get(key).value });
  for (const key of ["from", "to"]) get(key).onchange = () => choose({ from: get("from").value, to: get("to").value, days: 0 });
  function fillDates(context) {
    for (const [id, key] of [["from", "start"], ["to", "end"]]) {
      const selector = get(id);
      const value = state[id] || context[id];
      const values = new Set(data.rows.map(r => r[key]));
      if (value) values.add(value);
      selector.replaceChildren();
      for (const iso of [...values].sort(context.order)) {
        option(id, iso, all.time(iso));
        selector.lastChild.disabled = id === "from" ? context.order(iso, context.to) >= 0 : context.order(iso, context.from) <= 0;
      }
      selector.value = value || "";
    }
  }
  get("dates").onclick = () => {
    get("custom").hidden = !get("custom").hidden;
    get("dates").setAttribute("aria-expanded", String(!get("custom").hidden));
    if (!get("custom").hidden) render();
  };
  get("reset").onclick = () => {
    get("custom").hidden = true;
    get("dates").setAttribute("aria-expanded", "false");
    choose(initial);
  };
  get("lang").onchange = () => localize(get("lang").value);
  localize(lang());
}
