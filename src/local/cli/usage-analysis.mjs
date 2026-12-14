// Shared by terminal analysis and the self-contained report.
export function usageClock(timeZone, zh) {
  const locale = zh ? "zh-CN" : "en-GB";
  const options = {
    timeZone, year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23", timeZoneName: "shortOffset",
  };
  const stamp = new Intl.DateTimeFormat(locale, options);
  const seconds = new Intl.DateTimeFormat(locale, { ...options, second: "2-digit" });
  function time(value) {
    const date = new Date(value);
    const fraction = /\.(\d+)Z$/.exec(value)?.[1].replace(/0+$/, "");
    if (!fraction && !date.getUTCSeconds()) return stamp.format(date);
    // Date truncates the import's fractional seconds to milliseconds.
    return seconds.formatToParts(date).map(p => p.type === "second" && fraction ? p.value + "." + fraction : p.value).join("");
  }
  const localDate = new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const day = value => localDate.format(new Date(value));
  const iso = ms => new Date(ms).toISOString();
  const shift = (date, days, months = 0) => {
    const d = new Date(date);
    d.setUTCMonth(d.getUTCMonth() + months, d.getUTCDate() + days);
    return iso(d).slice(0, 10);
  };
  const cache = new Map();
  function midnight(date) {
    if (!cache.has(date)) {
      // Also works in offline browsers without Temporal. Search for the first instant of
      // this civil day, including zones whose UTC offset changes at midnight.
      let lo = Date.parse(date) - 129600000, hi = lo + 259200000;
      while (lo + 1 < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (day(mid) < date) lo = mid;
        else hi = mid;
      }
      cache.set(date, iso(hi));
    }
    return cache.get(date);
  }
  const boundary = value => value.length === 10 ? midnight(value) : value.endsWith("Z") && value.length === 30 ? value : iso(value);
  // Both .123Z and .123900000Z are valid. Comparing the "Z" suffix as a
  // digit puts the earlier measurement last.
  const order = (a, b) => a === b ? 0 : a.slice(0, -1) < b.slice(0, -1) ? -1 : 1;
  const lastMoment = end => Date.parse(end) - (end.length === 30 ? 0 : 1);
  // Different source grains can overlap in display time without sharing observed bounds.
  function extent(rows, observed = false) {
    let from, to;
    for (const row of rows) {
      const a = (observed && row.observed_from) || row.start;
      const b = (observed && row.observed_to) || row.end;
      if (!from || order(a, from) < 0) from = a;
      if (!to || order(b, to) > 0) to = b;
    }
    return { from, to };
  }
  return { time, day, midnight, shift, iso, boundary, order, lastMoment, extent };
}

// It reads aggregated cells only. A missing observation is never a zero.
export function usageView(data, options = {}) {
  const { rows: cells, time_zone: timeZone, bucket: base } = data;
  const fields = ["total_tokens", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens", "requests"];
  const mapFields = fn => Object.fromEntries(fields.map(key => [key, fn(key)]));
  const numberFormat = new Intl.NumberFormat("en-US");
  const number = n => Number.isSafeInteger(n) ? numberFormat.format(n) : "—";
  function measured(row, fn = number, key = "total_tokens") {
    const n = row?.totals[key];
    const subtotal = key === "total_tokens" ? row?.subtotal : row?.known?.[key];
    return n == null && subtotal != null ? fn(subtotal) + "*" : fn(n);
  }
  const ratio = (n, d) => n == null || !d ? null : n / d;
  const percent = (n, d) => ratio(n, d) == null ? "—" : Number((100 * (n / d)).toFixed(1)) + "%";
  const zh = options.lang === "zh-CN";
  function difference(now, then) {
    const delta = now - then, sign = delta > 0 ? "+" : "";
    if (delta && Math.abs(delta / then) < .001) {
      const direction = delta > 0 ? (zh ? "上升" : "Up ") : (zh ? "下降" : "Down ");
      return direction + (zh ? "不足 0.1%" : "<0.1%") + " (" + sign + number(delta) + ")";
    }
    return sign + percent(delta, then) + " (" + sign + number(delta) + ")";
  }
  const { time, day, midnight, shift, iso, boundary, order, lastMoment, extent } = usageClock(timeZone, zh);
  const modelKey = row => JSON.stringify([row.provider, row.model]);
  const pair = row => JSON.stringify([row.source, modelKey(row)]);
  const sourceRows = cells.filter(row => (!options.model || options.model === modelKey(row)) && (!options.source || row.source === options.source));
  function selectionBounds() {
    const { from: start = "", to: end = "" } = extent(cells);
    const last = data.observed_to || end;
    const point = cells.some(row => row.granularity === "request" && order(row.start, last) <= 0 && order(row.end, last) > 0);
    const anchor = last ? day(point ? Date.parse(last) : lastMoment(last)) : "";
    const days = Number.isSafeInteger(options.days) && options.days > 0 && options.days <= 3660 && anchor ? options.days : 0;
    const from = options.from ? boundary(options.from) : days ? midnight(shift(anchor, 1 - days)) : start;
    const to = options.to ? boundary(options.to) : days ? midnight(shift(anchor, 1)) : end;
    return { from, to, anchor };
  }
  const { from, to, anchor } = selectionBounds();
  const hasWholePeriod = days => {
    if (!anchor) return false;
    const a = midnight(shift(anchor, 1 - days)), b = midnight(shift(anchor, 1));
    return sourceRows.some(row => inRange(row, a, b));
  };
  const inRange = (r, a, b) => order(r.start, a) >= 0 && order(r.end, b) <= 0;
  const ordered = sourceRows.filter(r => inRange(r, from, to)).sort((a, b) => order(a.start, b.start) || order(a.end, b.end));
  const excluded = sourceRows.filter(r => order(r.start, to) < 0 && order(r.end, from) > 0 && !inRange(r, from, to)).length;
  const calendar = ["hour", "day", "month"];
  const buckets = calendar.slice(calendar.indexOf(base)).filter(unit => !sourceRows.some(row => {
    if (!row.unsplit) return false;
    if (unit === "hour") return true;
    const prefix = unit === "day" ? 10 : 7;
    return day(row.start).slice(0, prefix) !== day(lastMoment(row.end)).slice(0, prefix);
  }));
  // A shorter DST day may fit within one local day without sharing its boundaries.
  if (sourceRows.some(row => row.unsplit)) buckets.unshift("source");
  const bucket = buckets.includes(options.bucket) ? options.bucket : buckets[0];
  function windowOf(row) {
    if (bucket === "source" || (bucket === base && !row.unsplit)) return row.start + "/" + row.end;
    const month = bucket === "month";
    const a = month ? day(row.start).slice(0, 7) + "-01" : day(row.start);
    const b = midnight(month ? shift(a, 0, 1) : shift(a, 1));
    return (order(midnight(a), from) < 0 ? from : midnight(a)) + "/" + (order(b, to) > 0 ? to : b);
  }
  function summarize(group, known = false) {
    return mapFields(key => {
      let sum = null;
      for (const row of group) {
        const value = known ? row[key] ?? row.known?.[key] : row[key];
        if (known && value == null) continue;
        if (!Number.isSafeInteger(value) || value < 0) return null;
        sum = (sum ?? 0) + value;
        if (!Number.isSafeInteger(sum)) return null;
      }
      return sum;
    });
  }
  function byModel(group, denominator) {
    return Array.from(Map.groupBy(group, modelKey), ([key, items]) => {
      const totals = summarize(items);
      const known = summarize(items, true);
      const subtotal = totals.total_tokens == null ? known.total_tokens : null;
      return { key, known, subtotal, model: items[0].model, provider: items[0].provider, totals, total: totals.total_tokens,
        input: totals.input_tokens, output: totals.output_tokens, share: ratio(totals.total_tokens, denominator) };
    }).sort((a, b) => (b.total ?? -1) - (a.total ?? -1) || a.key.localeCompare(b.key, "en"));
  }
  const periods = [];
  let cursor = from;
  const gap = end => periods.push({ gap: true, start: cursor, end, total: null, totals: summarize([]), models: [] });
  for (const [key, group] of Map.groupBy(ordered, windowOf)) {
    const [a, b] = key.split("/"), totals = summarize(group);
    if (order(cursor, a) < 0) gap(a);
    const subtotal = totals.total_tokens == null ? summarize(group, true).total_tokens : null;
    periods.push({ start: a, end: b, gap: false, totals, subtotal, total: totals.total_tokens, models: byModel(group, totals.total_tokens) });
    if (order(cursor, b) < 0) cursor = b;
  }
  if (ordered.length && order(cursor, to) < 0) gap(to);
  const totals = summarize(ordered), known = summarize(ordered, true), models = byModel(ordered, totals.total_tokens);
  const range = ordered.length ? time(from) + " → " + time(to) : "";
  const unique = key => [...new Set(ordered.map(row => row[key]))].sort().join(", ");
  const source = unique("source") + (zh ? " · 来源精度：" : " · Source precision: ") + unique("granularity");
  const sort = ["start", "end", "provider", "model", "source", ...fields].includes(options.sort) ? options.sort : "start";
  const sign = options.direction === "asc" ? 1 : -1;
  const rows = [...ordered].sort((a, b) => {
    const x = a[sort], y = b[sort];
    if (x == null || y == null) return Number(x == null) - Number(y == null);
    if (sort === "start" || sort === "end") return sign * order(x, y);
    return sign * (typeof x === "string" ? x.localeCompare(y, "en") : x - y);
  });
  const proven = row => !row.unsplit && row.granularity !== "request" && (row.complete ?? (row.granularity === base && ["hour", "day"].includes(base)));
  const affected = new Set(data.affected_sources);
  const globalIssue = data.global_issue ?? (data.status === "partial");
  const fault = globalIssue || (options.source ? affected.has(options.source) : affected.size > 0);
  const prior = previousStart();
  const before = prior ? sourceRows.filter(r => inRange(r, prior, from)) : [];
  function coverageOf(group, start, end) {
    let gaps = 0, edge = start, continuous = !globalIssue;
    for (const row of group) {
      if (order(row.start, edge) > 0) gaps++;
      if (row.start !== edge || !proven(row) || affected.has(row.source)) continuous = false;
      if (order(row.end, edge) > 0) edge = row.end;
    }
    if (edge && order(edge, end) < 0) gaps++;
    return { gaps, continuous: continuous && edge === end && !gaps };
  }
  function coverageForSelection() {
    const { gaps } = coverageOf(ordered, from, to), unsplit = ordered.filter(row => row.unsplit).length;
    const current = Map.groupBy(ordered, pair), previous = Map.groupBy(before, pair);
    const streams = Array.from(new Set([...current.keys(), ...previous.keys()]), key => {
      const group = current.get(key) || [], past = previous.get(key) || [];
      const { source, model, provider } = group[0] || past[0];
      const interval = coverageOf(group, from, to);
      const prev = coverageOf(past.sort((a, b) => order(a.start, b.start)), prior, from);
      return { source, model, provider, rows: group.length, previousRows: past.length,
        ...extent(group, true),
        continuous: interval.continuous, gaps: interval.gaps + group.reduce((n, r) => n + (r.gaps || 0), 0),
        previousGaps: prev.gaps + past.reduce((n, r) => n + (r.gaps || 0), 0), previousContinuous: prev.continuous };
    });
    const partial = fault || Boolean(excluded || gaps || (data.from && order(data.from, from) > 0) || (data.to && order(data.to, to) < 0));
    const notes = [];
    if (excluded) notes.push(zh ? excluded + " 个跨界区间已排除，不按比例拆分。" : excluded + " crossing intervals excluded, not prorated.");
    if (unsplit) notes.push(zh ? unsplit + " 个区间保留来源边界。" : unsplit + " intervals retain source boundaries.");
    if (gaps) notes.push(zh ? gaps + " 段缺失，未按零计算。" : gaps + " gaps in reported coverage; missing periods are not zero.");
    if (ordered.some(r => r.granularity === "request")) notes.push(zh ? "单条响应无法证明连续覆盖。" : "Individual responses do not establish continuous coverage.");
    if (fields.some(k => known[k] !== totals[k])) notes.push(zh ? "部分指标仅覆盖所选区间的一部分。* 已知小计。" : "Some metrics cover only part of this selection. * Known subtotal.");
    const missing = streams.some(stream => stream.gaps) || ordered.some(r => r.complete === false);
    if (missing && !gaps) notes.push(zh ? "部分模型或来源未覆盖完整区间。" : "Some model or source intervals are incomplete.");
    return { gaps, partial: partial || missing, unsplit, excluded, notes, streams };
  }
  const coverage = coverageForSelection();
  function previousStart() {
    if (!range || order(from, to) >= 0) return "";
    const a = day(from), b = day(to);
    if (from !== midnight(a) || to !== midnight(b)) return iso(2 * Date.parse(from) - Date.parse(to));
    if (bucket === "month" && a.endsWith("-01") && b.endsWith("-01")) {
      const months = date => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
      return midnight(shift(a, 0, months(a) - months(b)));
    }
    return midnight(shift(a, (Date.parse(a) - Date.parse(b)) / 86400000));
  }
  // Every model/source needs its own proof, including the inside of rolled-up cells.
  function compare() {
    if (!ordered.length) return "empty";
    if (coverage.gaps || coverage.streams.some(stream => stream.gaps)) return "gap";
    if (coverage.partial || (data.from && order(data.from, prior) > 0)) return "partial";
    if (coverage.unsplit || before.some(r => r.unsplit)) return "unaligned";
    if (!before.length) return "unavailable";
    if ((data.observed_from && order(data.observed_from, prior) > 0) || (data.observed_to && order(data.observed_to, to) < 0)) return "unverified";
    if (coverage.streams.some(s => s.previousGaps)) return "gap";
    if (coverage.streams.some(s => !s.continuous || !s.previousContinuous)) return "unverified";
    return "";
  }
  const issue = compare(), earlier = summarize(before);
  const reason = issue || (earlier.total_tokens == null || totals.total_tokens == null ? "missing" : !earlier.total_tokens ? "zero" : "");
  const messages = zh ? { empty: "没有匹配的区间。", partial: "导入或所选区间不完整。", unaligned: "来源区间未对齐。",
    gap: "模型或来源的时间覆盖存在缺口。", unverified: "无法确认时间范围连续覆盖。", zero: "上期总量为零。",
    missing: "Token 总量不完整。", unavailable: "导入数据不含上一期。" } :
    { empty: "No matching intervals.", partial: "Partial source or selection.", unaligned: "Source intervals are not aligned.",
    gap: "Incomplete model or source coverage.", unverified: "Continuous coverage cannot be verified.", zero: "Prior total is zero.",
    missing: "Token totals are incomplete.", unavailable: "No prior period in this import." };
  const change = mapFields(key => issue || !earlier[key] || totals[key] == null ? null : (totals[key] - earlier[key]) / earlier[key]);
  const previous = { delta: reason ? "" : difference(totals.total_tokens, earlier.total_tokens), from: prior, to: from, totals: earlier, comparable: !reason, reason, change, note: messages[reason] || "" };
  return { rows, totals, known, hasWholePeriod, order, midnight, models, periods, range, source, number, measured, percent, time, day, modelKey, buckets, bucket, from, to, anchor, previous, coverage };
}
