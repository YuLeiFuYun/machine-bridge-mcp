// @ts-check

/**
 * @typedef {{
 *   x?: unknown,
 *   y?: unknown,
 *   left?: unknown,
 *   top?: unknown,
 *   width?: unknown,
 *   height?: unknown,
 *   w?: unknown,
 *   h?: unknown,
 * }} RawBounds
 */
/**
 * @typedef {{
 *   visible?: unknown,
 *   rect?: RawBounds,
 *   bounding_box?: RawBounds,
 *   bounds?: RawBounds,
 *   geometry?: RawBounds,
 *   role?: unknown,
 *   tag?: unknown,
 *   type?: unknown,
 *   name?: unknown,
 *   label?: unknown,
 *   placeholder?: unknown,
 *   text?: unknown,
 *   targetId?: unknown,
 *   ref?: unknown,
 * }} MarkableElement
 */
/**
 * @typedef {{
 *   mark_id: number,
 *   markId: number,
 *   targetId: unknown,
 *   ref: unknown,
 *   role: string,
 *   name: string,
 *   label: string,
 *   bounds: { x: number, y: number, width: number, height: number },
 *   center: { x: number, y: number },
 * }} SetOfMark
 */

/**
 * Keep the producer's coordinate space. Missing origins and coercible values are not geometry.
 *
 * @param {MarkableElement} el
 * @param {number | null} maxW
 * @param {number | null} maxH
 * @returns {{ x: number, y: number, width: number, height: number } | null}
 */
function clipMarkBounds(el, maxW, maxH) {
  const b = el.rect || el.bounding_box || el.bounds || el.geometry;
  if (!b || typeof b !== "object") return null;
  const rawX = b.x ?? b.left;
  const rawY = b.y ?? b.top;
  const rawWidth = b.width ?? b.w;
  const rawHeight = b.height ?? b.h;
  if (typeof rawX !== "number" || typeof rawY !== "number"
      || typeof rawWidth !== "number" || typeof rawHeight !== "number"
      || !Number.isFinite(rawX + rawWidth) || !Number.isFinite(rawY + rawHeight)
      || rawWidth <= 0 || rawHeight <= 0) return null;
  const right = maxW !== null ? Math.min(maxW, rawX + rawWidth) : rawX + rawWidth;
  const bottom = maxH !== null ? Math.min(maxH, rawY + rawHeight) : rawY + rawHeight;
  const x = Math.max(0, rawX);
  const y = Math.max(0, rawY);
  const width = right - x;
  const height = bottom - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/**
 * Projects interactive elements into Set-of-Marks (SoM) bounding boxes with numeric visual IDs.
 * Aligns vision-language observations with discrete action targets.
 * Reference: Set-of-Mark Prompting (arXiv:2310.11441) and OmniParser (arXiv:2408.00203).
 *
 * @param {unknown} elements
 * @param {{ width?: number, height?: number } | null} [dimensions]
 * @returns {SetOfMark[]}
 */
export function projectSetOfMarks(elements, dimensions = null) {
  if (!Array.isArray(elements)) return [];
  const { width: maxW = null, height: maxH = null } = dimensions ?? {};
  if ((maxW !== null && (!Number.isFinite(maxW) || maxW <= 0))
      || (maxH !== null && (!Number.isFinite(maxH) || maxH <= 0))) return [];
  /** @type {SetOfMark[]} */
  const marks = [];
  let markId = 1;
  for (const item of elements) {
    const el = /** @type {MarkableElement | null} */ (item);
    if (!el || typeof el !== "object" || el.visible === false || (el.tag === "input" && el.type === "hidden")) continue;
    const bounds = clipMarkBounds(el, maxW, maxH);
    if (!bounds) continue;
    const role = String(el.role || el.tag || "element");
    const name = String(el.name || el.label || el.placeholder || el.text || "").slice(0, 80);
    const label = (name ? `${role} "${name}"` : role).slice(0, 100);
    marks.push({
      mark_id: markId,
      markId,
      targetId: el.targetId || el.ref || null,
      ref: el.ref || null,
      role,
      name,
      label,
      bounds,
      // The right/bottom edges are exclusive; rounding a thin clipped box can hit its neighbour.
      center: { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
    });
    markId += 1;
  }
  return marks;
}

/**
 * Renders a high-contrast Set-of-Marks (SoM) visual overlay as an SVG string,
 * suitable for embedding, client-side overlay, or compositing over screenshot images.
 * Reference: OmniParser (arXiv:2408.00203) / Set-of-Mark Prompting (arXiv:2310.11441).
 *
 * @param {ReadonlyArray<{ markId?: number, mark_id?: number, bounds?: { x: number, y: number, width: number, height: number } }>} marks
 * @param {{ width?: number, height?: number }} [dimensions]
 * @returns {string} SVG overlay string
 */
export function renderSetOfMarksSvg(marks, dimensions = {}) {
  const rawWidth = Number(dimensions?.width);
  const rawHeight = Number(dimensions?.height);
  const width = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : 1280;
  const height = Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : 800;
  if (!Array.isArray(marks) || marks.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${svgNumber(width)}" height="${svgNumber(height)}" viewBox="0 0 ${svgNumber(width)} ${svgNumber(height)}"></svg>`;
  }

  const PALETTE = ["#ef4444", "#3b82f6", "#10b981", "#f59e0b", "#8b5cf6", "#ec4899", "#06b6d4"];
  /** @type {string[]} */
  const elements = [];

  for (let i = 0; i < marks.length; i += 1) {
    const mark = marks[i];
    if (!mark?.bounds) continue;
    const bw = svgNumber(mark.bounds.width);
    const bh = svgNumber(mark.bounds.height);
    if (!(bw > 0) || !(bh > 0)) continue;
    const x = svgNumber(mark.bounds.x);
    const y = svgNumber(mark.bounds.y);
    if (x + bw <= 0 || y + bh <= 0 || x >= width || y >= height) continue;
    const color = PALETTE[i % PALETTE.length];
    const markId = escapeXml(mark.markId ?? mark.mark_id ?? (i + 1));

    elements.push(`<rect x="${x}" y="${y}" width="${bw}" height="${bh}" fill="none" stroke="${color}" stroke-width="2" stroke-dasharray="4,2"/>`);

    const badgeW = Math.max(20, markId.length * 9 + 8);
    const badgeH = 18;
    const badgeX = Math.max(0, Math.min(x, width - badgeW));
    const badgeY = Math.max(0, Math.min(y >= badgeH ? y - badgeH : y, height - badgeH));
    elements.push(`<rect x="${badgeX}" y="${badgeY}" width="${badgeW}" height="${badgeH}" fill="${color}" rx="3"/>`);
    elements.push(`<text x="${badgeX + badgeW / 2}" y="${badgeY + 13}" fill="#ffffff" font-size="11" font-weight="bold" font-family="monospace" text-anchor="middle">${markId}</text>`);
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${svgNumber(width)}" height="${svgNumber(height)}" viewBox="0 0 ${svgNumber(width)} ${svgNumber(height)}">\n  ${elements.join("\n  ")}\n</svg>`;
}

/** @type {Readonly<Record<string, string>>} */
const XML_ESCAPES = Object.freeze({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
});

/**
 * The renderer is exported and may receive labels or geometry from callers other than
 * `projectSetOfMarks`, so attribute and text values are escaped and coerced here.
 *
 * @param {unknown} value
 * @returns {string}
 */
function escapeXml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => XML_ESCAPES[character] ?? character);
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function svgNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}
