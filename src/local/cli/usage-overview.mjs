// The headline follows the selected interval. The chart keeps the wider time context.
export function usageOverview(view, ui) {
  const { el, button, figure, span, color, t, data, sourceName } = ui;
  const { totals, known, previous, number, coverage, percent } = view;
  const root = el("section", "", "overview");
  const metrics = el("div", "", "metrics");
  const primary = el("div", "", "primary");
  const headline = el("div", "", "headline");
  const detail = el("div", "", "facts");
  const subset = key => totals[key] == null && known[key] != null;
  function value(key, id) {
    const n = subset(key) ? known[key] : totals[key];
    const node = el("b", figure(n), "value");
    node.id = id;
    node.title = number(n);
    node.setAttribute("aria-label", node.title);
    return node;
  }
  const delta = el("span", "", "delta");
  delta.id = "total-change";
  if (!previous.comparable) delta.textContent = previous.note;
  else {
    delta.textContent = previous.delta + t(" vs previous", " 较上期");
    delta.title = span(previous.from, previous.to) + " · " + number(previous.totals.total_tokens) + t(" tokens", " token");
    delta.classList.add("compared");
  }
  headline.append(el("span", subset("total_tokens") ? t("Known subtotal", "已知小计") : t("Total tokens", "总 token")),
    value("total_tokens", "total-tokens"), delta);
  if (ui.selected) headline.append(button(t("Clear interval", "取消时段选择"), () => ui.drill(null), "clear"));
  for (const [key, label, id] of [
    ["input_tokens", t("Input", "输入"), "input-tokens"], ["output_tokens", t("Output", "输出"), "output-tokens"],
    ["requests", t("Requests", "请求"), "requests"],
  ]) {
    const item = el("span", label + (subset(key) ? t(" subtotal", "小计") : ""));
    item.append(value(key, id));
    detail.append(item);
  }
  const fractions = [
    [t("Cached input", "输入缓存命中"), "cache_read_tokens", "input_tokens"],
    [t("Reasoning in output", "输出中推理占比"), "reasoning_tokens", "output_tokens"],
  ];
  for (const [label, key, base] of fractions) {
    if (totals[key] == null || !totals[base]) continue;
    const item = el("span", label);
    item.append(el("b", percent(totals[key], totals[base])));
    detail.append(item);
  }
  primary.append(headline, detail);
  const highlights = el("div", "", "highlights");
  function highlight(id, label, name, total, suffix, onClick, key, fullName = name) {
    const item = button("", onClick);
    item.id = id;
    const title = el("strong", name);
    if (key) title.prepend(el("i", "", "dot " + color(key)));
    else title.style.whiteSpace = "normal";
    item.append(el("span", label), title, el("b", figure(total)), el("small", suffix));
    item.title = `${label} · ${fullName} · ${number(total)} ${t("tokens", "token")}`;
    if (key && suffix !== "—") item.title += " · " + suffix;
    item.setAttribute("aria-label", item.title);
    highlights.append(item);
  }
  const top = view.models[0];
  const complete = totals.total_tokens != null && !coverage.partial && !coverage.streams?.some(s => !s.continuous);
  if (top) highlight("leader", complete ? t("Top model", "主要模型") : t("Reported model", "已报模型"),
    top.model, top.total ?? top.subtotal, top.subtotal != null ? t("subtotal", "小计") : complete ? percent(top.total, totals.total_tokens) : "—",
    () => ui.choose({ model: ui.state.model ? "" : top.key }, "#leader"), top.key);
  const peak = ui.selected || view.periods.reduce((best, p) => p.total != null && (!best || p.total > best.total) ? p : best, null);
  if (peak) {
    const { start, end } = peak;
    let label = span(start, end);
    if (view.day(start) === view.day(end) && [start, end].every(s => s.endsWith(":00.000Z"))) {
      const zone = new Intl.DateTimeFormat("en-GB", { timeZone: ui.zone, timeZoneName: "shortOffset" });
      const offset = date => zone.formatToParts(date).find(part => part.type === "timeZoneName")?.value;
      const a = new Date(start), b = new Date(end);
      // A repeated wall-clock hour must retain both offsets.
      if (offset(a) === offset(b)) label = new Intl.DateTimeFormat(t("en-GB", "zh-CN"), {
        timeZone: ui.zone, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      }).formatRange(a, b);
    }
    const caption = ui.selected ? t("Selected", "已选时段") : complete ? t("Peak", "峰值时段") : t("Reported peak", "已报峰值");
    highlight("peak", caption, label, peak.total ?? known.total_tokens,
      peak.total == null ? t("subtotal", "小计") : t("tokens", "token"), () => ui.drill(peak), null,
      view.time(start) + " → " + view.time(end) + " · " + ui.zone);
  }
  metrics.append(primary, highlights);
  root.append(metrics);

  const source = el("details", "", "provenance");
  source.id = "source-coverage";
  source.open = ui.coverageOpen;
  const streams = coverage.streams || [];
  const warnings = data.warnings?.[ui.lang];
  const flagged = streams.filter(s => !s.continuous).length;
  const summary = el("summary", t("Data coverage", "数据覆盖"));
  if (flagged) summary.append(el("span", t(" · Unverified time spans: ", " · 连续性未确认：") + flagged, "warning"));
  if (warnings) summary.append(el("span", t(" · Import notes", " · 导入提示"), "warning"));
  source.append(summary);
  if (warnings) source.append(el("p", warnings, "notice"));
  if (data.observed_from && data.observed_to) {
    source.append(el("p", t("Imported span: ", "导入数据跨度：") + view.time(data.observed_from) + " → " + view.time(data.observed_to)));
  }
  if (data.source_time_zone) source.append(el("p", t("Export time zone: ", "日报导出时区：") + data.source_time_zone));
  for (const note of coverage.notes) source.append(el("p", note));
  if (streams.length) {
    source.append(el("p", t("Continuity refers only to time in this selection, not to all metrics or your account.",
      "仅检查所选时段是否连续，不代表覆盖账号的全部用量或所有指标。")));
    const list = el("div");
    const earlier = button(t("Previous", "上一页"), () => show(offset - 10));
    const later = button(t("More", "下一页"), () => show(offset + 10));
    let offset = 0;
    function show(index) {
      offset = index;
      earlier.disabled = !index;
      later.disabled = index + 10 >= streams.length;
      list.replaceChildren();
      for (const s of streams.slice(index, index + 10)) {
        const status = (count, continuous, gaps) => !count ? t("No records", "无记录")
          : continuous ? t("Continuous", "连续") : gaps ? t("Gaps: ", "缺口：") + gaps : t("Unverified", "未确认");
        const current = status(s.rows, s.continuous, s.gaps);
        const past = status(s.previousRows, s.previousContinuous, s.previousGaps);
        list.append(el("p", [sourceName(s.source), s.model, s.rows ? span(s.from, s.to) : "",
          t("Current: ", "本期：") + current, t("Prior: ", "上期：") + past].filter(Boolean).join(" · ")));
      }
    }
    source.append(list);
    if (streams.length > 10) source.append(earlier, later);
    show(0);
  }
  root.append(source);
  return root;
}
