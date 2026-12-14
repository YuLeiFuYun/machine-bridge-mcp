// @ts-check
import { clampInteger } from "../../shared/numbers.mjs";
import { BridgeError } from "../core/errors.mjs";

/** @param {string} selected @param {number} start @param {number} end */
function formatNumberedSlice(selected, start, end) {
  const lines = selected.split(/\r?\n/);
  if (lines.length > end - start + 1) lines.pop();
  const width = Math.max(4, String(end).length);
  return lines.map((line, i) => String(start + i).padStart(width) + " | " + line).join("\n");
}

/** @param {Buffer} buffer @param {number} start @param {number | undefined} last
 * @param {number} maxBytes @param {boolean} numbered @param {boolean} retainOffsets */
function selectLines(buffer, start, last, maxBytes, numbered, retainOffsets) {
  if (last !== undefined && last < start) throw new BridgeError("invalid_request", "end_line must be greater than or equal to start_line", { details: { reason: "invalid_line_range" } });
  const offsets = [];
  let total = 0, begin = 0, end = start - 1, stop = 0, crlf = 0, next = 0;
  do {
    const cursor = next;
    const lf = buffer.indexOf(10, cursor);
    next = lf < 0 ? buffer.length : lf + 1;
    total++;
    // Before the first row and after the last fitting row, count lines only.
    if (total !== end + 1 || (last !== undefined && total > last)) continue;
    if (total === start) begin = cursor;
    let bytes = next - begin;
    if (numbered) {
      // Normalize CRLF to LF, omit the last terminator and pad *all* numbers
      // to the width of this window's final line.
      if (lf > cursor && buffer[lf - 1] === 13) crlf++;
      bytes += (total - start + 1) * (Math.max(4, String(total).length) + 3) - crlf - Number(lf >= 0);
    }
    // Explicit windows are all-or-nothing. Report their entire requested size.
    if (bytes > maxBytes && (last === undefined || total === last || next === buffer.length)) {
      if (last === undefined && total > start) continue;
      throw new BridgeError("limit_exceeded", `selected content exceeds max_bytes (${bytes} > ${maxBytes})`, {
        details: { reason: "read_limit", selected_bytes: bytes, maximum_bytes: maxBytes },
      });
    }
    end = total;
    stop = next;
    if (retainOffsets) offsets.push(next);
  } while (next < buffer.length);
  if (start > total) throw new BridgeError("invalid_request", `start_line exceeds total lines (${start} > ${total})`, { details: { reason: "line_out_of_range", total_lines: total } });
  return { total, begin, end, stop, offsets };
}

/**
 * Window an already validated UTF-8 snapshot. LF is an unambiguous byte boundary.
 * Count all lines but retain offsets only for relay candidates within the content cap.
 * @param {Buffer} buffer
 * @param {{path:string, size:number, sha256:string}} base
 * @param {{path:string, start_line?:number, end_line?:number, max_bytes?:number, with_line_numbers?:boolean}} args
 * @param {{maximumBytes:number, defaultBytes:number, resultBytes?:number}} limits
 */
export function readFileWindow(buffer, base, args, limits) {
  const maxBytes = clampInteger(args.max_bytes, limits.defaultBytes, 1, limits.maximumBytes);
  const start = clampInteger(args.start_line, 1, 1, Number.MAX_SAFE_INTEGER);
  const automatic = args.end_line === undefined;
  const last = automatic ? undefined : clampInteger(args.end_line, Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER);
  const numbered = args.with_line_numbers === true;
  const relayLimit = limits.resultBytes;
  const { total, begin, end, stop, offsets } = selectLines(buffer, start, last, maxBytes, numbered, automatic && relayLimit !== undefined);
  const page = (line = end, offset = stop) => {
    const raw = buffer.toString("utf8", begin, offset);
    const truncated = automatic && line < total;
    return {
      ...base, content: numbered ? formatNumberedSlice(raw, start, line) : raw,
      start_line: start, end_line: line, total_lines: total, complete: start === 1 && line === total,
      truncated, ...(truncated ? { next_start_line: line + 1 } : {}),
    };
  };
  const full = page();
  if (relayLimit === undefined) return {
    ...full,
    ...(full.truncated ? { next_action_affordance: {
      action: "read_file", path: args.path, start_line: end + 1,
      ...(args.max_bytes === undefined ? {} : { max_bytes: maxBytes }),
      ...(args.with_line_numbers === undefined ? {} : { with_line_numbers: numbered }),
    } } : {}),
    ...(total > 300 && (end < total || automatic) ? { pagination_guidance: end < total
      ? `File has ${total} lines. Continue with start_line=${end + 1}, retaining read options and omitting end_line.`
      : `Large file (${total} lines). Use start_line and end_line to inspect specific windows.` } : {}),
  };

  // A final page omits continuation metadata. Test it separately before searching
  // the monotone range of shorter, necessarily truncated pages.
  if (Buffer.byteLength(JSON.stringify(full)) <= relayLimit) return full;
  if (automatic) {
    let low = start, high = end - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const value = page(middle, offsets[middle - start]);
      if (Buffer.byteLength(JSON.stringify(value)) <= relayLimit) low = middle + 1;
      else high = middle - 1;
    }
    if (high >= start) return page(high, offsets[high - start]);
  }
  const rejected = automatic ? page(start, offsets[0]) : full;
  throw new BridgeError("limit_exceeded", `hosted read_file result exceeds the ${relayLimit}-byte serialized result budget`, {
    details: {
      reason: "hosted_read_result_limit", maximum_result_bytes: relayLimit, actual_result_bytes: Buffer.byteLength(JSON.stringify(rejected)),
      maximum_content_bytes: maxBytes, selected_content_bytes: Buffer.byteLength(rejected.content),
    },
  });
}

// Keep a diagnostic smaller than the error envelope even if every character
// requires a JSON escape. A nearby row is context, not part of the match.
const PREVIEW_UNITS = 512;

/** @param {string} current @param {string} oldText */
export function findNearMiss(current, oldText) {
  const anchor = oldText.trimStart().split("\n", 1)[0].trimEnd();
  if (!anchor) return null;
  let best = null;
  // Traverse actual rows like read_file, without an array of every line or
  // a phantom row after a trailing terminator. Prefer an exact trimmed row.
  for (let cursor = 0, number = 1; cursor < current.length; number++) {
    const lf = current.indexOf("\n", cursor);
    const end = lf < 0 ? current.length : lf;
    const line = current.slice(cursor, end - Number(lf > cursor && current.charCodeAt(end - 1) === 13));
    cursor = end + 1;
    const trimmed = line.trim();
    if (trimmed === anchor) { best = { line, number }; break; }
    if (best || trimmed.length <= 5 || anchor.length <= 5) continue;
    if (trimmed.includes(anchor) || (anchor.length <= PREVIEW_UNITS && anchor.includes(trimmed))) best = { line, number };
  }
  if (!best) return null;
  const { line, number } = best;
  let cut = PREVIEW_UNITS;
  if (line.charCodeAt(cut - 1) >= 0xd800 && line.charCodeAt(cut - 1) <= 0xdbff) cut--;
  const preview = line.length > cut ? line.slice(0, cut) + "…" : line;
  return {
    hint: "Exact match failed. Check indentation, whitespace, or line endings around line " + number + ".",
    candidate_lines: { start: number, end: number },
    candidate_snippet: formatNumberedSlice(preview, number, number),
  };
}
