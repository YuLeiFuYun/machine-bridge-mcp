// Preserve exact values and timestamps even when the overview uses short axis labels.
export function usageTable(view, ui) {
  const { el, button, sourceName, color, state, choose, turn, page, t } = ui;
  const section = el("section", "", "details");
  section.id = "usage-details";
  section.tabIndex = -1;
  const top = el("div", "", "heading");
  top.append(el("h2", t("Usage details", "精确明细")), el("span", view.number(view.rows.length) + t(" records", " 条记录")));
  const size = 12;
  if (view.rows.length > size) {
    const previous = button(t("Previous", "上一页"), () => turn(page - 1));
    const next = button(t("Next", "下一页"), () => turn(page + 1));
    previous.disabled = page === 0;
    next.disabled = (page + 1) * size >= view.rows.length;
    top.append(previous, el("span", `${page + 1} / ${Math.ceil(view.rows.length / size)}`), next);
  }
  const region = el("div", "", "scroll");
  region.tabIndex = 0;
  region.setAttribute("role", "region");
  region.setAttribute("aria-label", t("Usage details by display interval", "按展示时段列出的用量明细"));
  const table = el("table");
  table.createCaption().textContent = t("Display intervals · End exclusive · Cache and reasoning already included · — Not reported", "展示时段不含结束时间。缓存和推理已计入相应的输入、输出；— 表示未上报。");
  const header = table.createTHead().insertRow();
  const columns = [
    ["start", t("Interval", "时段")], ["model", t("Model", "模型")], ["source", t("Source", "来源")], ["total_tokens", t("Tokens", "总 token")],
    ["input_tokens", t("Input", "输入")], ["output_tokens", t("Output", "输出")], ["cache_read_tokens", t("Cache read", "缓存读取")],
    ["cache_write_tokens", t("Cache write", "缓存写入")], ["reasoning_tokens", t("Reasoning", "推理")], ["requests", t("Requests", "请求")],
  ];
  for (const [key, label] of columns) {
    const active = state.sort === key;
    const asc = active && state.direction === "asc";
    const cell = el("th");
    cell.scope = "col";
    if (active) cell.setAttribute("aria-sort", asc ? "ascending" : "descending");
    const sort = () => choose({ sort: key, direction: active && !asc ? "asc" : "desc" }, `#sort-${key}`);
    const control = button(label + (active ? asc ? " ↑" : " ↓" : ""), sort);
    control.id = "sort-" + key;
    cell.append(control);
    header.append(cell);
  }
  const body = table.createTBody();
  for (const record of view.rows.slice(page * size, (page + 1) * size)) {
    const row = body.insertRow();
    for (const [key, label] of columns) {
      const cell = row.insertCell();
      cell.dataset.label = label;
      if (key === "start") {
        const interval = el("details");
        const start = ui.span(record.start, record.end);
        const end = view.time(record.end);
        interval.append(el("summary", start), el("small", t("Until ", "截止 ") + end),
          el("small", `${record.start} → ${record.end}`));
        const first = record.observed_from || record.start, last = record.observed_to || record.end;
        if (first !== record.start || last !== record.end || record.gaps) {
          interval.append(el("small", t("Observed: ", "实测：") + first + " → " + last));
          const gaps = record.gaps ? t(" · Gaps: ", " · 缺口：") + record.gaps : "";
          cell.append(el("small", t("Observed: ", "实测：") + (first === last ? view.time(first) : ui.span(first, last)) + gaps));
        }
        cell.prepend(interval);
      } else if (key === "model") {
        const name = el("b", record.model);
        name.prepend(el("i", "", "dot " + color(view.modelKey(record))));
        cell.append(name);
      } else if (key === "source") {
        cell.append(el("span", sourceName(record.source)),
          el("small", ui.precision(record.granularity) + (record.unsplit ? t(" · unsplit", " · 未拆分") : "")));
      } else if (record[key] == null && record.known?.[key] != null) {
        cell.append(el("small", t("Known subtotal", "已知小计")), view.number(record.known[key]));
      } else cell.textContent = view.number(record[key]);
    }
  }
  region.append(table);
  section.append(top, region);
  return section;
}
