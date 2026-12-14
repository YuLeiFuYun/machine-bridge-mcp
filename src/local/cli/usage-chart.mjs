// Keep whole-token ticks at readable intervals, including sparse and all-zero views.
export function chartScale(peak) {
  const target = Math.max(1, peak / 4);
  const base = 10 ** Math.floor(Math.log10(target));
  const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map(n => n * base)
    .find(n => Number.isInteger(n) && n >= target);
  return [0, step, 2 * step, 3 * step, 4 * step];
}

// One palette and one model action for the chart key and ranking.
export function usageLegend(view, ui) {
  const { el, button, color, palette, state, choose, t } = ui;
  const { models, measured } = view;
  const legend = el("div");
  legend.id = "legend";
  const series = models.filter(m => palette.get(m.key) < 5 || state.model);
  const dot = key => el("i", "", "dot " + color(key));
  const shortName = name => name.length > 29 ? name.slice(0, 17) + "…" + name.slice(-9) : name;
  function modelButton(m, target) {
    const active = state.model === m.key;
    const node = button("", () => choose({ model: active ? "" : m.key }, `#${target} button[aria-pressed]`));
    node.setAttribute("aria-pressed", String(active));
    node.title = `${m.model} · ${m.provider} · ${measured(m)} ${t("tokens", "token")}`;
    const label = el("span", shortName(m.model), "name");
    label.prepend(dot(m.key));
    node.append(label);
    return node;
  }
  for (const m of series) {
    const node = modelButton(m, "legend");
    node.setAttribute("aria-label", node.title);
    legend.append(node);
  }
  if (series.length < models.length) {
    const other = el("span", "", "other");
    other.append(dot(""), el("span", t("Other", "其他") + ` (${models.length - series.length})`));
    legend.append(other);
  }
  return { legend, modelButton };
}

export function usageTicks(view, zone, t) {
  const { periods } = view;
  const sameDay = view.day(periods[0].start) === view.day(periods.at(-1).start);
  const crossYear = view.day(periods[0].start).slice(0, 4) !== view.day(periods.at(-1).start).slice(0, 4);
  const hours = view.bucket === "hour" || view.bucket === "source";
  const longLabels = crossYear || (hours && !sameDay);
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const stamp = new Intl.DateTimeFormat(t("en-GB", "zh-CN"), {
    timeZone: zone, month: "short", ...(view.bucket === "month" ? { year: "numeric" } : { day: "numeric" }),
  });
  function tickLabel(p) {
    const date = new Date(p.start), day = view.day(date);
    if (view.bucket === "month") return day.slice(0, 7);
    if (!hours) return crossYear ? day : stamp.format(date);
    const prefix = sameDay ? "" : (crossYear ? day : day.slice(5)) + " ";
    return prefix + clock.format(date);
  }
  return { tickLabel, longLabels };
}

// Standalone with no external chart library; each visible interval is a keyboard target.
export function usageChart(view, ui, chartScale, buildLegend) {
  const { el, button, zone, palette, color, figure, span, t, selected, matches, drill } = ui;
  const { periods, number, measured, time } = view;
  const { models, totals } = selected || view;
  const rankState = selected ? ui.state.selected : ui.state;
  const single = periods.length === 1;
  const focus = single || Boolean(selected);
  const root = el("div", "", single ? "analysis single" : "analysis");
  const chart = el("section", "", "timeline");
  const title = el("div", "", "heading");
  title.append(el("h2", single ? t("Token mix", "Token 构成") : t("Tokens over time", "Token 用量趋势")));
  const chartBody = el("div");
  chartBody.id = "time-chart";
  const inspector = el("div");
  inspector.id = "chart-inspect";
  inspector.setAttribute("aria-live", "polite");
  const { legend, modelButton } = buildLegend(view, ui);
  const ranking = el("section");
  ranking.id = "ranking";
  const top = el("div", "", "heading");
  top.append(el("h2", selected ? t("Models in selection", "所选时段模型用量") : t("Usage by model", "按模型拆分")));
  const head = el("div", "", "rank-head");
  const date = el("span");
  head.append(el("span", single ? t("Model", "模型") : t("Model · Trend", "模型 · 走势")),
    el("span", focus ? t("Share", "占比") : t("Range · %", "区间 · %")), date);
  const ranked = el("div", "", "ranked");
  ranking.append(top, head, ranked);
  const { tickLabel, longLabels } = usageTicks(view, zone, t);
  const short = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 4 }).format;
  const ticks = chartScale(Math.max(0, ...periods.map(p => p.total ?? 0)));
  const original = view.bucket === "source" || view.coverage.unsplit;
  function dates(slice, limit, style) {
    const axis = el("div", "", "axis " + style);
    const count = Math.min(slice.length, longLabels ? (limit === 4 ? 2 : 4) : limit);
    for (let i = 0; i < count; i++) {
      const index = Math.round(i * (slice.length - 1) / Math.max(count - 1, 1));
      const label = el("span", tickLabel(slice[index]));
      label.style.left = `${100 * (index + 0.5) / slice.length}%`;
      axis.append(label);
    }
    return axis;
  }
  let showing, entries, active;
  const size = 6;
  const previous = button(t("Previous", "上一页"), () => rank(rankState.rankOffset - size));
  const next = button(t("Next", "下一页"), () => rank(rankState.rankOffset + size));
  const progress = el("span");
  if (models.length > size) top.append(previous, progress, next);

  function rank(offset) {
    rankState.rankOffset = offset;
    previous.disabled = !offset;
    next.disabled = offset + size >= models.length;
    progress.textContent = `${offset + 1}–${Math.min(offset + size, models.length)} / ${models.length}`;
    ranked.replaceChildren();
    entries = models.slice(offset, offset + size).map(m => {
      const node = modelButton(m, "ranking");
      const share = view.percent(m.total, totals.total_tokens);
      const total = el("strong", focus ? share : measured(m, figure));
      total.title = focus ? share : measured(m);
      const selectedValue = el("b", "", "period-value");
      const spark = el("span", "", "spark " + color(m.key));
      spark.setAttribute("aria-hidden", "true");
      const records = showing.map(p => p.models.find(x => x.key === m.key));
      const values = records.map(row => row?.total);
      const maximum = Math.max(1, ...values.map(n => n ?? 0));
      for (const n of values) {
        const item = el("i", "", n == null ? "absent" : n === 0 ? "zero" : "");
        if (single) item.style.width = m.share == null ? "0" : `${100 * m.share}%`;
        else if (n != null && n > 0) item.style.height = `${100 * n / maximum}%`;
        spark.append(item);
      }
      node.append(total, selectedValue, spark);
      if (!focus) node.append(el("small", share));
      ranked.append(node);
      return { records, node, selectedValue, spark };
    });
    inspect(active);
  }
  function amount(p) {
    if (p.subtotal != null) return t("Known subtotal: ", "已知小计：") + number(p.subtotal);
    return p.gap ? t("No data", "缺报") : p.total == null ? t("Total not reported", "总量未知") : `${number(p.total)} ${t("tokens", "token")}`;
  }
  function inspect(index) {
    const p = showing[index];
    const when = span(p.start, p.end);
    date.textContent = focus ? t("Tokens", "总 token") : tickLabel(p);
    date.title = when;
    inspector.replaceChildren(el("span", when), el("b", amount(p)));
    for (const { records, node, selectedValue, spark } of entries) {
      const row = records[index];
      selectedValue.textContent = measured(row, figure);
      selectedValue.title = measured(row);
      node.setAttribute("aria-label", node.title + " · " + when + " · " + selectedValue.title);
      spark.children[active]?.classList.remove("current");
      spark.children[index].classList.add("current");
    }
    const buttons = chartBody.querySelector(".columns").children;
    buttons[active]?.classList.remove("current");
    buttons[index].classList.add("current");
    active = index;
  }
  function column(p, index) {
    const sorted = [...p.models].sort((a, b) => palette.get(a.key) - palette.get(b.key));
    const info = sorted.slice(0, 5).map(m => m.model + ": " + amount(m)).join(" · ");
    const action = button("", () => { if (!p.gap) drill(p); }, "period");
    action.dataset.start = p.start;
    action.dataset.end = p.end;
    action.setAttribute("aria-pressed", String(matches(p)));
    const label = `${time(p.start)} → ${time(p.end)} · ${amount(p)}`;
    action.setAttribute("aria-label", label + " · " + info);
    if (p.gap || original) action.title = label;
    if (p.gap) action.setAttribute("aria-disabled", "true");
    action.onfocus = action.onmouseenter = () => { if (!selected) inspect(index); };
    action.onkeydown = event => {
      const items = action.parentElement.children;
      const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
      if (step && items[index + step]) {
        event.preventDefault();
        items[index + step].focus();
      } else if (event.key === "Escape" && selected) drill(null);
    };
    const bar = el("span", "", "bar");
    if (p.total == null) bar.append(el("span", p.gap ? "//" : "?", "unknown"));
    else for (const [swatch, group] of Map.groupBy(sorted, m => color(m.key))) {
      const segment = el("i", "", swatch);
      const total = group.reduce((sum, m) => sum + m.total, 0);
      segment.style.height = `${100 * total / ticks.at(-1)}%`;
      bar.append(segment);
    }
    action.append(bar);
    return action;
  }
  const older = button(t("Earlier", "更早"), () => draw(end - 30));
  const newer = button(t("Later", "更晚"), () => draw(Math.min(periods.length, end + 30)));
  const shown = el("span");
  const index = periods.findIndex(matches);
  let end = periods.length;
  function draw(stop) {
    ui.state.chartEnd = end = stop;
    const begin = Math.max(0, end - 30);
    showing = periods.slice(begin, end);
    active = index >= 0 ? index - begin : showing.length - 1;
    older.disabled = !begin || Boolean(selected);
    newer.disabled = end === periods.length || Boolean(selected);
    shown.textContent = `${begin + 1}–${end} / ${periods.length}`;
    const plot = el("div", "", "plot");
    for (const tick of ticks) {
      const line = el("div", "", "rule");
      line.style.bottom = `${100 * tick / ticks.at(-1)}%`;
      line.append(el("span", short(tick)));
      plot.append(line);
    }
    const bars = el("div", "", "columns");
    bars.append(...showing.map(column));
    plot.append(bars);
    chartBody.replaceChildren(plot, dates(showing, 7, "wide"), dates(showing, 4, "narrow"));
    rank(rankState.rankOffset < models.length ? rankState.rankOffset : 0);
  }
  if (periods.length > 30) title.append(older, shown, newer);
  draw(index < 0 ? ui.state.chartEnd ?? end : end - 30 * Math.floor((end - index - 1) / 30));
  chart.append(title, inspector, chartBody, legend);
  const gaps = periods.some(p => p.gap);
  const notes = [
    gaps && t("// Compressed gap (no data)", "// 压缩缺口（无记录）"),
    periods.some(p => !p.gap && p.total == null) && t("? Token total missing", "? 总量未知"),
    original && t("Original intervals", "保留原始区间"),
    (gaps || original) && t("Column widths do not represent elapsed time", "柱宽不代表时长"),
  ].filter(Boolean);
  if (notes.length) chart.append(el("p", notes.join(" · "), "note"));
  if (models.some(m => m.subtotal != null)) ranking.append(el("p", t("* Known subtotal", "* 已知小计"), "note"));
  if (!single) ranking.append(el("p", t("Each trend uses its own scale. Select a bar to focus an interval.",
    "各行走势独立缩放。点柱可选中时段，再点取消。"), "note"));
  root.append(chart, ranking);
  return root;
}
