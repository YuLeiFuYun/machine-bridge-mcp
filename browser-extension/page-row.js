(() => {
  if (globalThis.__machineBridgePageRow?.version === 1) return;
  const MAX_NODES = 12000;
  const MAX_ROWS = 1000;
  const MAX_DEPTH = 32;
  const ids = new WeakMap();
  const rowFields = ["within_row", "name", "role", "state"];
  const guardFields = [...rowFields, "table_ref", "row_ref", "header_ref"];
  const incomplete = { status: "incomplete", match_count: 0 };
  const unsupported = { ...incomplete, recovery: "inspect_table_structure" };
  const obscured = { ...incomplete, recovery: "reveal_control" };

  // Structural identities are not page action refs. Re-ordering the same nodes
  // preserves their identities; a replacement with identical text cannot inherit one.
  function identity(element) {
    if (!ids.has(element)) ids.set(element, crypto.randomUUID());
    return ids.get(element);
  }

  function normalized(value, limit) {
    return typeof value === "string" && value.length <= limit && !value.includes("\0")
      ? value.trim().replace(/\s+/gu, " ").normalize("NFC").toLowerCase() : "";
  }

  function queryOf(input, guarded = false) {
    if (!input || typeof input !== "object" || Array.isArray(input)
        || Object.keys(input).some((key) => !(guarded ? guardFields : rowFields).includes(key))) return null;
    const within_row = normalized(input.within_row, 160);
    const name = normalized(input.name, 500);
    const role = normalized(input.role, 80);
    if (!within_row || (!name && !role) || (input.role !== undefined && role !== "button")
        || (input.name !== undefined && !name)
        || (input.state !== undefined && !["visible", "enabled"].includes(input.state))) return null;
    return { within_row, ...(role ? { role } : {}), ...(name ? { name } : {}), ...(input.state ? { state: input.state } : {}) };
  }

  const has = (node, ...keys) => keys.some((key) => node.hasAttribute(key));
  function partial(node) {
    return has(node, "aria-rowcount", "aria-rowindex", "aria-owns", "aria-setsize", "aria-posinset",
      "data-row-index", "data-virtualized", "data-virtual-index") || node.getAttribute("aria-busy") === "true";
  }

  function plainLabel(node, limit) {
    if (node.childNodes.length !== 1 || node.childNodes[0].nodeType !== 3
        || has(node, "aria-labelledby", "aria-label", "abbr") || node.isContentEditable) return "";
    return normalized(node.childNodes[0].data, limit);
  }

  function obstruction(node, api) {
    if (!api.isVisible(node) || node.getClientRects().length !== 1
        || node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1) return obscured;
    const r = node.getBoundingClientRect();
    const viewport = globalThis.visualViewport;
    const x = viewport?.offsetLeft ?? 0;
    const y = viewport?.offsetTop ?? 0;
    if (!(r.left >= x && r.top >= y && r.right <= x + (viewport?.width ?? innerWidth)
        && r.bottom <= y + (viewport?.height ?? innerHeight))) return { ...incomplete, recovery: "scroll_then_observe" };
    let depth = 0;
    for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) {
      if (++depth > MAX_DEPTH || partial(ancestor) || ancestor.hidden || ancestor.inert
          || ancestor.getAttribute("aria-hidden") === "true") return obscured;
      const style = getComputedStyle(ancestor);
      if (style.visibility !== "visible" || style.display === "none" || Number(style.opacity) <= 0
          || (style.clipPath && style.clipPath !== "none") || (style.maskImage && style.maskImage !== "none")) return obscured;
      if (ancestor !== node) {
        const rect = ancestor.getBoundingClientRect();
        if ((style.overflowX && style.overflowX !== "visible" && (r.left < rect.left || r.right > rect.right))
            || (style.overflowY && style.overflowY !== "visible" && (r.top < rect.top || r.bottom > rect.bottom))) return obscured;
      }
    }
    return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === node ? null : obscured;
  }

  function indexRows(elements) {
    const rows = new Map();
    for (const node of elements) {
      const tag = node.localName;
      const role = node.getAttribute("role");
      if (["row", "rowheader", "table", "grid", "treegrid"].includes(role)
          || ["iframe", "frame", "fencedframe"].includes(tag)) return null;
      if (!["table", "tr", "th", "td"].includes(tag)) continue;
      if (node.namespaceURI !== "http://www.w3.org/1999/xhtml" || role || partial(node)) return null;
      const parent = node.parentElement;
      if (tag === "table") {
        let depth = 0;
        for (let ancestor = parent; ancestor; ancestor = ancestor.parentElement) {
          if (++depth > MAX_DEPTH || ancestor.localName === "table" || partial(ancestor)) return null;
        }
      } else if (tag === "tr") {
        const table = ["thead", "tbody", "tfoot"].includes(parent?.localName) ? parent.parentElement : parent;
        if (table?.localName !== "table" || rows.size >= MAX_ROWS || partial(parent)) return null;
        if (parent.localName !== "thead") rows.set(node, { table, row: node, header: null });
      } else {
        if (has(node, "headers", "aria-rowspan", "aria-colspan")
            || ["rowspan", "colspan"].some((key) => node.hasAttribute(key) && node.getAttribute(key) !== "1")) return null;
        if (parent?.parentElement?.localName === "thead") {
          if (tag !== "th" || node.getAttribute("scope") === "row") return null;
          continue;
        }
        const entry = rows.get(parent);
        if (!entry) return null;
        if (tag === "th") {
          if (entry.header || node.getAttribute("scope") !== "row" || parent.children[0] !== node) return null;
          entry.header = node;
        }
      }
    }
    return rows;
  }

  // No row text, positions, CSS selectors, or nearest-neighbour fallback.
  // Scan once, before any salience reduction, and require one explicit heading.
  function find(query, api) {
    if (!query || globalThis.top !== globalThis || globalThis.length !== 0 || document.readyState === "loading") return incomplete;
    const scan = api.scanPageElements(MAX_NODES);
    if (scan.truncated || scan.roots.length !== 1) return incomplete;
    const rows = indexRows(scan.entries[0].elements);
    if (!rows) return unsupported;
    const matches = [];
    for (const entry of rows.values()) {
      const label = entry.header && plainLabel(entry.header, 160);
      if (!label) return unsupported;
      if (label === query.within_row) matches.push(entry);
    }
    if (matches.length > 1) return { status: "ambiguous", match_count: matches.length };
    if (!matches.length) return { status: "not_found", match_count: 0 };
    return matchControl(query, api, matches[0]);
  }

  function matchControl(query, api, { table, row, header }) {
    const blocked = obstruction(header, api);
    if (blocked || !api.isEnabled(header)) return blocked || incomplete;
    const targets = [];
    for (const cell of row.children) {
      if (cell === header) continue;
      if (cell.localName !== "td") return unsupported;
      for (const node of cell.children) {
        if (node.localName !== "button") {
          if (node.children.length || node.getAttribute("role") === "button" || node.localName === "input") return unsupported;
          continue;
        }
        const label = plainLabel(node, 500);
        if (!(node instanceof HTMLButtonElement) || !label || node.form || has(node, "role", "form", "formaction", "commandfor", "popovertarget")
            || node.labels?.length || !["", "button"].includes(node.getAttribute("type") || "")) return unsupported;
        if (!query.name || query.name === label) targets.push(node);
      }
    }
    if (targets.length > 1) return { status: "ambiguous", match_count: targets.length };
    if (!targets.length) return { status: "not_found", match_count: 0 };
    const button = targets[0];
    const problem = obstruction(button, api);
    if (problem) return problem;
    const control = api.describeElement(button, 0, false);
    if (control.role !== "button" || control.sensitive !== false || control.visible !== true
        || normalized(control.name, 500) !== plainLabel(button, 500)) return incomplete;
    if (control.enabled !== true || !api.isEnabled(button)) {
      return query.state === "enabled" && control.enabled === false && button.disabled === true
        ? { ...incomplete, recovery: "wait_until_enabled" } : incomplete;
    }
    const guard = { ...query, table_ref: identity(table), row_ref: identity(row), header_ref: identity(header) };
    return { status: "unique", match_count: 1, frame_id: 0, ref: control.ref, guard, control, button };
  }

  function inspectRow(params, api) {
    const { epoch, url } = api.documentState();
    const { control, button: _node, ...proof } = find(queryOf(params?.rowLocator), api);
    return { document: { epoch, url }, elements: control ? [control] : [], truncated: false, _machine_row: proof };
  }

  async function clickRow(params, progress, api) {
    const refused = { row_verified: false };
    const expected = params?.expectedRow;
    const query = queryOf(expected, true);
    if (!query || !progress || params.action !== "click" || params.inputMode !== "dom"
        || params.expectedIdentity?.tag !== "button" || params.expectedIdentity.sensitive !== false
        || !params.selector?.ref || Object.keys(params.selector).length !== 1) return refused;
    await api.checkProgress(progress);
    // From here to click there is no yield, focus change, scrolling or event synthesis.
    const { epoch, url } = api.documentState();
    if (params.expectedDocumentEpoch !== epoch || params.expectedTabUrl !== url
        || params.expectedFrameEpoch !== epoch || params.expectedFrameUrl !== url
        || location.href !== url || !/^https?:\/\//iu.test(url)) return refused;
    const target = find(query, api);
    if (target.status !== "unique" || target.ref !== params.selector.ref
        || guardFields.some((key) => target.guard[key] !== expected[key])
        || !api.snapshotIdentityMatches(target.button, params.expectedIdentity)) return refused;
    target.button.click();
    return { row_verified: true };
  }

  Object.defineProperty(globalThis, "__machineBridgePageRow", {
    value: Object.freeze({ version: 1, inspectRow, clickRow }), configurable: true,
  });
})();
