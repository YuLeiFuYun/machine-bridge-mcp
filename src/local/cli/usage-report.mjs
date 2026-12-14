import { displayShare, usagePage } from "./usage-dashboard.mjs";
import { usageView } from "./usage-analysis.mjs";

export { usageView };

function guidance(zh) {
  const api = "machine-mcp usage --input usage.json --html > report.html";
  const daily = "machine-mcp usage --input daily.json --source-timezone Asia/Shanghai --timezone Asia/Shanghai --html > report.html";
  return zh ? [
    "尚无可显示的模型用量。无法直接读取 ChatGPT 或 Gemini 网页端的用量与额度。",
    "导出按模型分组、含起止时间的 OpenAI 或 Anthropic 组织用量，或使用带时间和用量的 OpenAI Responses、Gemini GenerateContent 记录。",
    "运行：" + api.replace("--html", "--lang zh-CN --html"),
    "使用 ccusage 时，任选一条命令导出单独日报，不要使用混合日报：",
    "运行：ccusage claude daily --json > daily.json",
    "运行：ccusage codex daily --json > daily.json",
    "将 --source-timezone 设为导出日报所用时区，--timezone 设为显示时区。下方以上海为例。",
    "运行：" + daily.replace("--html", "--lang zh-CN --html"),
    "只导入计量文件，不要提供密钥或对话历史。报表仅在本地生成。",
  ] : [
    "No model usage to display. ChatGPT and Gemini web usage is not available through this command.",
    "Export OpenAI or Anthropic organization usage grouped by model and interval, or timestamped OpenAI Responses or Gemini GenerateContent records with usage.",
    "Run: " + api,
    "Using ccusage? Choose one command for a single-agent report, not a combined export:",
    "Run: ccusage claude daily --json > daily.json",
    "Run: ccusage codex daily --json > daily.json",
    "Set --source-timezone to the export time zone and --timezone to the display zone. Shanghai is an example.",
    "Run: " + daily,
    "Use a metering export, not credentials or a conversation export. No automatic history scan or network requests.",
  ];
}

// Only bounded issue counts and local recovery instructions cross into a report.
function notices(issues, zh) {
  const tips = {
    missing_model: ["Missing model: group the export by model", "缺少模型名，请按模型分组导出"],
    missing_time: ["Missing time: include timestamped results", "缺少时间，请导出带时间的记录"],
    invalid: ["Invalid data: check the JSON format and token counts", "格式有误，请核对 JSON 结构和 token 数量"],
    duplicates: ["Duplicates skipped", "已跳过重复记录"],
    non_additive_groups: ["Team memberships overlap: export by model only, without teams", "团队归属可重叠，请仅按模型分组导出，不按团队分组"],
    overlaps: ["Overlaps: import one source per model and interval", "计量重叠，每个模型的同一时段只导入一次"],
    incomplete_pages: ["Cannot verify pagination: use a complete, finalized export", "无法确认分页完整性，请使用已完成统计的完整导出"],
    unreadable: ["Unreadable input: check file path and permissions", "无法读取，请检查文件路径和读取权限"],
    filtered: ["Outside selected filters", "不在筛选范围"],
    overflow: ["Value too large: narrow the export", "数值过大，请缩小导出范围"],
    limits: ["Limit exceeded: split the export by date", "超出上限，请按日期分批导出"],
    unsplit: ["Original intervals retained", "保留了原始时间区间"],
    partial_buckets: ["Crossing intervals excluded: align date boundaries", "已排除跨界数据，请对齐时段边界"],
    ccusage_timezone: ["Set --source-timezone to the ccusage export zone", "请用 --source-timezone 指定 ccusage 导出时区"],
    ccusage_format: ["Use daily --json from just Claude Code or Codex", "请单独导出 Claude Code 或 Codex 的 daily --json"],
    ccusage_mismatch: ["Daily totals differ from model rows: re-export", "日报汇总和模型明细不符，请重新导出"],
    ccusage_fallback: ["Unattributed model: export model breakdowns", "无法确定实际模型，请导出按模型拆分的明细"],
  };
  return Object.entries(tips).filter(([key]) => Number.isSafeInteger(issues[key]) && issues[key] > 0)
    .map(([key, pair]) => `${pair[zh ? 1 : 0]} (${issues[key]})`).join(" · ");
}

function terminal(view, heading, issues, recent, zh) {
  const { totals: t, range, source, periods, models, number: n, time } = view;
  const text = (en, cn) => zh ? cn : en;
  const count = (key, row = view) => view.measured(row, n, key);
  const pct = (part, whole) => displayShare(part, whole, view.percent);
  const lines = [
    heading, range, source, ...(issues ? [issues] : []), "",
    `${text("Tokens", "总 token")}  ${n(t.total_tokens)}   ·   ${text("Input", "输入")} ${count("input_tokens")}   ·   ${text("Output", "输出")} ${count("output_tokens")}`,
    `${text("Cache read", "缓存读取")} ${count("cache_read_tokens")} (${zh ? "占输入 " : ""}${pct(t.cache_read_tokens, t.input_tokens)}${zh ? "" : " of input"})   ·   ${text("Cache write", "缓存写入")} ${count("cache_write_tokens")}`,
    `${text("Reasoning", "推理")} ${count("reasoning_tokens")} (${zh ? "占输出 " : ""}${pct(t.reasoning_tokens, t.output_tokens)}${zh ? "" : " of output"})   ·   ${text("Requests", "请求")} ${count("requests")}`,
    "", `${text("Models by tokens", "模型用量排行")}  ·  ${Math.min(10, models.length)} / ${models.length}`,
  ];
  for (const row of models.slice(0, 10)) {
    lines.push(`  ${row.model} (${row.provider})  ${view.measured(row)}  ·  ${pct(row.total, t.total_tokens)}  ·  ${text("in", "输入")} ${count("input_tokens", row)} / ${text("out", "输出")} ${count("output_tokens", row)}`);
  }
  const prior = recent?.previous;
  if (prior?.comparable) {
    lines.push("", text("Last 7 calendar days vs prior 7 · ", "最近 7 天与上个 7 天对比 · ") + recent.range,
      `  ${n(recent.totals.total_tokens)} vs ${n(prior.totals.total_tokens)} ${text("tokens", "token")} · ${prior.delta}`);
  } else lines.push("", text("Comparison unavailable · ", "无法比较 · ") + (prior?.note || view.previous.note || text("Source resolution is too coarse.", "原始时间粒度过粗。")));
  lines.push("", `${text("Latest intervals", "最近时段")}  ·  ${Math.min(6, periods.length)} / ${periods.length}`);
  for (const row of periods.slice(-6)) lines.push(`  ${time(row.start)} → ${time(row.end)}  ${row.gap ? text("no data", "缺报") : view.measured(row) + text(" tokens", " token")}`);
  lines.push(...view.coverage.notes);
  if (view.known.total_tokens !== null && t.total_tokens === null) lines.push(text("Reported subtotal: ", "已知小计：") + n(view.known.total_tokens) + text(" tokens", " token"));
  lines.push(text("End times exclusive. — = not reported or undefined. Use --json or --html for all rows.",
    "不含结束时间。— 表示未上报或无法计算。使用 --json 或 --html 查看全部记录。"));
  return lines.join("\n");
}

export function formatModelUsage(data, { json, html, lang = "en" } = {}) {
  if (json) return JSON.stringify(data, null, 2);
  const zh = lang === "zh-CN";
  const warnings = { en: notices(data.issues, false), "zh-CN": notices(data.issues, true) };
  const issues = warnings[lang] ? (zh ? "导入提示：" : "Import: ") + warnings[lang] : "";
  if (!data.rows.length) {
    const guide = [issues, ...guidance(zh)].filter(Boolean);
    return html ? usagePage({ guide, lang }) : guide.join("\n");
  }
  if (html) return usagePage({ data, lang, warnings, usageView });
  const view = usageView(data, { lang });
  const recent = view.buckets.includes("day") ? usageView(data, { days: 7, bucket: "day", lang }) : null;
  const heading = zh ? `模型用量 · ${data.time_zone} · ${data.status === "partial" ? "部分数据" : "已导入"}`
    : `Model usage · ${data.bucket} · ${data.time_zone} · ${data.status}`;
  const coverage = data.observed_from && data.observed_to
    ? `${zh ? "原始覆盖：" : "Source span: "}${view.time(data.observed_from)} → ${view.time(data.observed_to)}` : "";
  return terminal(view, [heading, coverage].filter(Boolean).join("\n"), issues, recent, zh);
}

export async function usageCommand(args) {
  const { loadModelUsage } = await import("../runtime/usage-model.mjs");
  const data = await loadModelUsage({
    files: args.input ?? [], model: args.model, bucket: args.bucket, timeZone: args.timezone, sourceTimeZone: args.sourceTimezone,
    from: args.from, to: args.to,
  });
  console.log(formatModelUsage(data, args));
  if (args.strict && data.import_failed) process.exitCode = 1;
  return data;
}
