// @ts-check
import { isRecord } from "../../shared/records.mjs";
import { modelName } from "./usage-providers.mjs";

/** @typedef {Record<string, unknown>} Fields */
/** @typedef {import("./usage-providers.mjs").Fact} Fact */
/** @typedef {import("./usage-providers.mjs").Counts} Counts */
const BASIC = ["inputTokens", "cacheCreationTokens", "cacheReadTokens", "outputTokens"];
const MODEL = ["cost", "storedCost", "missingPricing", "estimatedPricing"];
const CLAUDE = ["modelName", "cacheCreation1hTokens", "totalTokens", ...MODEL];
const CODEX = ["isFallback", "reasoningOutputTokens", "tierBreakdowns", "totalTokens", ...MODEL];
const ANNOTATIONS = ["unpricedModels", "estimatedModels"];

/** @param {unknown} value @param {string[]} extra */
function fields(value, extra) {
  if (!isRecord(value)) throw new Error("ccusage_format");
  for (const key in value) {
    if (!BASIC.includes(key) && !extra.includes(key)) throw new Error("ccusage_format");
    // Prices, warnings and tier details are not usage. Never retain or return them.
    if (MODEL.includes(key) || key === "totalCost" || key === "costUSD") {
      if (typeof value[key] !== "number" && typeof value[key] !== "boolean") throw new Error("ccusage_format");
    }
    if (key === "credits" && (typeof value[key] !== "number" || !Number.isFinite(value[key]))) throw new Error("ccusage_format");
    if (ANNOTATIONS.includes(key) && (!Array.isArray(value[key]) || value[key].some(name => typeof name !== "string"))) {
      throw new Error("ccusage_format");
    }
  }
  return value;
}

/** @param {unknown} value */
function tokens(value) {
  if (value == null) throw new Error("ccusage_format");
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error("ccusage_mismatch");
  if (!Number.isSafeInteger(value)) throw new Error("overflow");
  return value;
}

/** @param {Fields} item @param {boolean} codex @param {boolean} [model] @returns {Counts} */
function amounts(item, codex, model = false) {
  // Focused Codex JSON uses non_cached_input_tokens, unlike OpenAI's API.
  // Claude also reports uncached input. Reasoning is already part of output.
  const read = tokens(item.cacheReadTokens), write = tokens(item.cacheCreationTokens);
  const input = tokens(tokens(item.inputTokens) + read + write);
  const output = tokens(item.outputTokens), total = tokens(input + output);
  const reasoning = codex ? tokens(item.reasoningOutputTokens) : null;
  if ((codex || !model || item.totalTokens !== undefined) && tokens(item.totalTokens) !== total) throw new Error("ccusage_mismatch");
  if ((reasoning ?? 0) > output || (item.cacheCreation1hTokens !== undefined && tokens(item.cacheCreation1hTokens) > write)) {
    throw new Error("ccusage_mismatch");
  }
  return { input_tokens: input, output_tokens: output, total_tokens: total, cache_read_tokens: read,
    cache_write_tokens: write, reasoning_tokens: reasoning, requests: null };
}

/** @param {Counts} expected @param {Counts[]} parts */
function reconcile(expected, parts) {
  for (const key of /** @type {(keyof Counts)[]} */ (Object.keys(expected))) {
    if (expected[key] === null) continue;
    const sum = parts.reduce((n, item) => tokens(n + tokens(item[key])), 0);
    if (sum !== expected[key]) throw new Error("ccusage_mismatch");
  }
}

/** @param {Fields} item @param {boolean} codex @param {() => void} charge */
function breakdown(item, codex, charge) {
  /** @type {{model:string, counts:Counts, fallback:boolean}[]} */
  const details = [];
  const names = new Set();
  /** @param {unknown} model @param {Fields} entry */
  function add(model, entry) {
    if (typeof model !== "string" || !model || model.length > 256) throw new Error("missing_model");
    if (names.has(model)) throw new Error("ccusage_mismatch");
    names.add(model);
    details.push({ model, counts: amounts(entry, codex, true), fallback: entry.isFallback === true });
  }
  if (codex) {
    if (!isRecord(item.models)) throw new Error("ccusage_format");
    for (const model in item.models) {
      charge();
      const entry = fields(item.models[model], CODEX);
      if (typeof entry.isFallback !== "boolean") throw new Error("ccusage_format");
      if (entry.tierBreakdowns !== undefined) {
        if (!Array.isArray(entry.tierBreakdowns) || entry.tierBreakdowns.length > 32) throw new Error("ccusage_format");
        for (const tier of entry.tierBreakdowns) {
          const detail = fields(tier, ["tier"]);
          if (typeof detail.tier !== "string") throw new Error("ccusage_format");
          for (const key of BASIC) tokens(detail[key]);
        }
      }
      add(model, entry);
    }
  } else {
    if (!Array.isArray(item.modelBreakdowns) || !item.modelBreakdowns.length || !Array.isArray(item.modelsUsed)) throw new Error("ccusage_format");
    for (const value of item.modelBreakdowns) {
      charge();
      const entry = fields(value, CLAUDE);
      add(entry.modelName, entry);
    }
    if (item.modelsUsed.length !== names.size || !item.modelsUsed.every(name => names.delete(name))) throw new Error("ccusage_mismatch");
  }
  if (!details.length) throw new Error("ccusage_format");
  return details.sort((a, b) => a.model.localeCompare(b.model, "en"));
}

/** @param {unknown} date @param {string} zone */
function bounds(date, zone) {
  if (typeof date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(date)) throw new Error("missing_time");
  try {
    const day = Reflect.get(globalThis, "Temporal").PlainDate.from(date);
    const start = BigInt(day.toZonedDateTime(zone).epochNanoseconds);
    const end = BigInt(day.add({ days: 1 }).toZonedDateTime(zone).epochNanoseconds);
    if (end <= start) throw new Error("missing_time");
    return { start, end };
  } catch { throw new Error("missing_time"); }
}

/** Accept exactly one focused daily report; a bad control total rejects that report atomically.
 * @param {Fields} report @param {string | undefined} zone @param {() => void} charge */
export function ccusageDays(report, zone, charge) {
  const daily = report.daily;
  if (!Array.isArray(daily) || !daily.length || !isRecord(report.totals)) throw new Error("ccusage_format");
  for (const key in report) if (key !== "daily" && key !== "totals") throw new Error("ccusage_format");
  const codex = isRecord(daily[0]) && Object.hasOwn(daily[0], "models");
  const counters = codex ? ["totalTokens", "reasoningOutputTokens", "costUSD"] : ["totalTokens", "totalCost", "credits"];
  const keys = [...counters, "date", ...(codex ? ["models"] : ["modelsUsed", "modelBreakdowns"])];
  const totals = amounts(fields(report.totals, [...counters, ...ANNOTATIONS]), codex);
  const dates = new Set();
  const days = daily.map(value => {
    const item = fields(value, keys);
    if (!zone) throw new Error("ccusage_timezone");
    const { start, end } = bounds(item.date, zone);
    if (dates.has(start)) throw new Error("ccusage_mismatch");
    dates.add(start);
    const entries = breakdown(item, codex, charge);
    const counts = amounts(item, codex);
    reconcile(counts, entries.map(row => row.counts));
    return { start, end, codex, counts, entries };
  });
  reconcile(totals, days.map(row => row.counts));
  return days;
}

/** @typedef {ReturnType<typeof ccusageDays>[number]} Day */
/** @param {Day[]} days @param {{overlaps:number, duplicates:number, ccusage_fallback:number, missing_model:number}} issues @param {Set<string>} affected */
export function ccusageFacts(days, issues, affected) {
  // Two different daily exports for the same agent/day can be overlapping snapshots.
  // Compare the whole model partition, not just the day's total or one of its models.
  /** @type {Fact[]} */
  const facts = [];
  /** @type {Map<string,Day[]>} */
  const groups = new Map();
  for (const day of days) {
    const key = day.start + ":" + day.codex;
    const group = groups.get(key);
    if (group) group.push(day);
    else groups.set(key, [day]);
  }
  for (const group of groups.values()) {
    const { start, end, codex, entries } = group[0];
    const source = codex ? "ccusage_codex_daily" : "ccusage_claude_daily";
    const signature = JSON.stringify(entries);
    if (group.some(day => JSON.stringify(day.entries) !== signature)) {
      affected.add(source);
      issues.overlaps += group.length;
      continue;
    }
    issues.duplicates += group.length - 1;
    const provider = codex ? "openai" : "anthropic";
    for (const { model, counts, fallback } of entries) {
      if (fallback) { affected.add(source); issues.ccusage_fallback++; continue; }
      try { modelName(provider, model); }
      catch { affected.add(source); issues.missing_model++; continue; }
      facts.push({ start, end, provider, source, model, counts, shape: "daily", identity: "" });
    }
  }
  return facts;
}
