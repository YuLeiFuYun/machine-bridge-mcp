import { BridgeError } from "./errors.mjs";

const BEGIN = "*** Begin Patch";

const END = "*** End Patch";

const SECTION_PREFIXES = ["*** Add File: ", "*** Update File: ", "*** Delete File: "];

export const MAX_PATCH_BYTES = 5 * 1024 * 1024;
const PATCH_LIMITS = Object.freeze({
  operations: 256, paths: 256, hunks: 4096, envelopeLines: 512 * 1024,
  readBytes: 3 * 32 * 1024 * 1024, writeBytes: 32 * 1024 * 1024,
  sourceLines: 8 * 1024 * 1024, candidates: 16 * 1024 * 1024,
  comparisons: 10_000_000, matchUnits: 128 * 1024 * 1024,
});

// Limits are process-local configuration for smaller fixtures, never tool arguments.
// All stages of a single patch share these counters, including precommit and backup reads.
export function patchWorkBudget(overrides = {}, check = () => {}) {
  const limits = { ...PATCH_LIMITS };
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(limits, key) || !Number.isSafeInteger(value) || value < 0 || value > limits[key]) {
      throw new RangeError("invalid patch budget");
    }
    limits[key] = value;
  }
  const remaining = { ...limits };
  let ticks = 0;
  function ensure(dimension, units) {
    if (units > remaining[dimension]) {
      throw new BridgeError("limit_exceeded", "patch exceeded its shared work budget", {
        details: { reason: "patch_complexity_limit", dimension, maximum: limits[dimension] },
      });
    }
  }
  function charge(dimension, units = 1) {
    if (++ticks % 2048 === 0) check();
    ensure(dimension, units);
    remaining[dimension] -= units;
  }
  return { charge, check, reserveValidationReads() {
    ensure("readBytes", 2 * (limits.readBytes - remaining.readBytes));
  } };
}

export function parsePatchEnvelope(input, budget = patchWorkBudget()) {
  const raw = String(input ?? "");
  if (Buffer.byteLength(raw) > MAX_PATCH_BYTES) throw new BridgeError("limit_exceeded", "patch exceeds maximum size", {
    details: { reason: "patch_limit", maximum_bytes: MAX_PATCH_BYTES },
  });
  budget.check();
  budget.charge("envelopeLines");
  for (let pos = raw.indexOf("\n"); pos !== -1; pos = raw.indexOf("\n", pos + 1)) budget.charge("envelopeLines");
  const text = raw.replaceAll("\r\n", "\n");
  const lines = text.split("\n");
  if (lines[0] !== BEGIN) throw new BridgeError("invalid_request", `patch must start with ${BEGIN}`, { details: { reason: "missing_begin_marker" } });
  const endIndex = lines.lastIndexOf(END);
  if (endIndex < 1) throw new BridgeError("invalid_request", `patch must end with ${END}`, { details: { reason: "missing_end_marker" } });
  if (lines.slice(endIndex + 1).some((line) => line !== "")) throw new BridgeError("invalid_request", "unexpected content after patch envelope", { details: { reason: "trailing_content" } });

  const operations = [];
  let index = 1;
  while (index < endIndex) {
    if (!lines[index]) {
      index += 1;
      continue;
    }
    const header = lines[index];
    const kind = header.startsWith(SECTION_PREFIXES[0])
      ? "add"
      : header.startsWith(SECTION_PREFIXES[1])
        ? "update"
        : header.startsWith(SECTION_PREFIXES[2])
          ? "delete"
          : "";
    if (!kind) throw new BridgeError("invalid_request", `invalid patch section header at line ${index + 1}`, { details: { reason: "invalid_section_header", line: index + 1 } });
    budget.charge("operations");
    budget.charge("paths");
    const prefix = SECTION_PREFIXES[kind === "add" ? 0 : kind === "update" ? 1 : 2];
    const path = header.slice(prefix.length).trim();
    if (!path) throw new BridgeError("invalid_request", `patch ${kind} path is empty`, { details: { reason: "empty_path", operation: kind } });
    index += 1;

    if (kind === "add") {
      const parsedAdd = parseAddedFileContent(lines, index, endIndex, budget);
      index = parsedAdd.nextIndex;
      operations.push({ kind, path, content: parsedAdd.content });
      continue;
    }

    if (kind === "delete") {
      if (index < endIndex && !isSectionHeader(lines[index]) && lines[index] !== "") {
        throw new BridgeError("invalid_request", `delete section must not contain patch body at line ${index + 1}`, { details: { reason: "unexpected_delete_body", line: index + 1 } });
      }
      operations.push({ kind, path });
      continue;
    }

    let moveTo = "";
    if (lines[index]?.startsWith("*** Move to: ")) {
      budget.charge("paths");
      moveTo = lines[index].slice("*** Move to: ".length).trim();
      if (!moveTo) throw new BridgeError("invalid_request", "move destination is empty", { details: { reason: "empty_move_destination" } });
      index += 1;
    }
    const hunks = [];
    while (index < endIndex && !isSectionHeader(lines[index])) {
      if (!lines[index]) {
        index += 1;
        continue;
      }
      if (!lines[index].startsWith("@@")) throw new BridgeError("invalid_request", `update hunk must start with @@ at line ${index + 1}`, { details: { reason: "missing_hunk_header", line: index + 1 } });
      budget.charge("hunks");
      const headerText = lines[index].slice(2).trim();
      index += 1;
      const hunkLines = [];
      while (index < endIndex && !isSectionHeader(lines[index]) && !lines[index].startsWith("@@")) {
        const line = lines[index];
        if (!line || ![" ", "+", "-"].includes(line[0])) {
          throw new BridgeError("invalid_request", `invalid update line prefix at line ${index + 1}`, { details: { reason: "invalid_update_line", line: index + 1 } });
        }
        if (index % 2048 === 0) budget.check();
        hunkLines.push({ type: line[0], text: line.slice(1) });
        index += 1;
      }
      if (!hunkLines.length) throw new BridgeError("invalid_request", "empty update hunk", { details: { reason: "empty_hunk" } });
      if (!hunkLines.some((line) => line.type !== "+")) throw new BridgeError("invalid_request", "update hunk needs context or removed lines", { details: { reason: "context_free_hunk" } });
      hunks.push({ header: headerText, lines: hunkLines });
    }
    if (!hunks.length) throw new BridgeError("invalid_request", "update section contains no hunks", { details: { reason: "missing_hunks" } });
    operations.push({ kind, path, moveTo: moveTo || undefined, hunks });
  }

  if (!operations.length) throw new BridgeError("invalid_request", "patch contains no file operations", { details: { reason: "empty_patch" } });
  const touched = new Set();
  for (const operation of operations) {
    for (const path of [operation.path, operation.moveTo].filter(Boolean)) {
      if (touched.has(path)) throw new BridgeError("conflict", "patch touches the same path more than once", { details: { reason: "duplicate_path" } });
      touched.add(path);
    }
  }
  return operations;
}

/**
 * Apply update hunks without rewriting the file's line endings.
 *
 * Hunk text is always LF in the patch envelope, so matching happens on LF-normalized line
 * text, but every untouched line keeps its exact original terminator. Replacement lines
 * inherit the terminators of the lines they replace; inserted lines inherit the local
 * terminator. Mixed CRLF/LF files therefore retain their per-line style instead of falling
 * back to LF, and a missing final newline remains missing.
 */
export function applyUpdateHunks(content, hunks, maximumPaddingBytes = Infinity, budget = patchWorkBudget()) {
  const { lines, terminators } = splitLinesWithTerminators(String(content), budget);
  const defaultEol = preferredLineEnding(terminators);
  const output = [];
  let searchFrom = 0;
  let paddingBytes = 0;
  let outputBytes = 0;
  // Later hunks cannot revisit a replacement. Emit each untouched run and replacement
  // once, rather than shifting the rest of the source twice on every edit.
  function emit(line, ending, delta = 0) {
    const shift = delta && line.trim() ? Math.max(delta, -leadingSpaces(line)) : 0;
    paddingBytes += Math.max(0, shift);
    if (paddingBytes > maximumPaddingBytes) {
      throw new BridgeError("limit_exceeded", "patched file exceeds maximum size after indentation adjustment", {
        details: { reason: "write_limit", maximum_bytes: maximumPaddingBytes },
      });
    }
    const bytes = Buffer.byteLength(line) + shift + ending.length;
    outputBytes += bytes;
    if (outputBytes > MAX_PATCH_BYTES) throw new BridgeError("limit_exceeded", "patched file exceeds maximum size", {
      details: { reason: "write_limit", maximum_bytes: MAX_PATCH_BYTES },
    });
    budget.charge("writeBytes", bytes);
    output.push((shift ? shiftLineIndent(line, shift) : line) + ending);
  }
  for (const [hunkIndex, hunk] of hunks.entries()) {
    budget.check();
    const oldLines = hunk.lines.filter((line) => line.type !== "+").map((line) => line.text);
    const rawNewLines = hunk.lines.filter((line) => line.type !== "-").map((line) => line.text);
    const { matches, indentDeltas } = findSequenceMatches(lines, oldLines, searchFrom, budget);
    if (matches.length === 0) {
      throw new BridgeError("conflict", "patch context did not match current file state", { details: { reason: "context_not_found", hunk: hunkIndex + 1 } });
    }
    if (matches.length > 1) {
      throw new BridgeError("conflict", "patch context matched more than once", { details: { reason: "context_ambiguous", hunk: hunkIndex + 1 } });
    }
    const at = matches[0];
    const delta = indentDeltas[0] || 0;
    for (let i = searchFrom; i < at; i++) emit(lines[i], terminators[i]);
    const removedTerminators = terminators.slice(at, at + oldLines.length);
    const endings = replacementLineTerminators({
      removedTerminators, newLineCount: rawNewLines.length, terminators, at, defaultEol,
    });
    for (const [i, line] of rawNewLines.entries()) emit(line, endings[i], delta);
    searchFrom = at + oldLines.length;
  }
  for (let i = searchFrom; i < lines.length; i++) emit(lines[i], terminators[i]);
  return output.join("");
}

function splitLinesWithTerminators(source, budget) {
  if (!source) return { lines: [""], terminators: [""] };
  const lines = [];
  const terminators = [];
  let lineStart = 0;
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] !== "\n") continue;
    budget.charge("sourceLines");
    const crlf = index > lineStart && source[index - 1] === "\r";
    lines.push(source.slice(lineStart, crlf ? index - 1 : index));
    terminators.push(crlf ? "\r\n" : "\n");
    lineStart = index + 1;
  }
  if (lineStart < source.length) {
    budget.charge("sourceLines");
    lines.push(source.slice(lineStart));
    terminators.push("");
  }
  return { lines, terminators };
}

function preferredLineEnding(terminators) {
  const crlf = terminators.filter((value) => value === "\r\n").length;
  const lf = terminators.filter((value) => value === "\n").length;
  return crlf > lf ? "\r\n" : "\n";
}

function replacementLineTerminators({ removedTerminators, newLineCount, terminators, at, defaultEol }) {
  if (!newLineCount) return [];
  if (!removedTerminators.length) {
    const before = at > 0 ? terminators[at - 1] : "";
    const after = at < terminators.length ? terminators[at] : "";
    const fill = before || after || defaultEol;
    if (at > 0 && before === "") terminators[at - 1] = defaultEol;
    return Array.from({ length: newLineCount }, (_, index) => (
      at === terminators.length && index === newLineCount - 1 && before === "" ? "" : fill
    ));
  }

  const replacement = removedTerminators.slice(0, newLineCount);
  const fill = removedTerminators.at(-1) || defaultEol;
  while (replacement.length < newLineCount) replacement.push(fill);

  if (removedTerminators.at(-1) === "") {
    replacement[newLineCount - 1] = "";
    for (let index = 0; index < newLineCount - 1; index += 1) {
      if (!replacement[index]) replacement[index] = defaultEol;
    }
  }
  return replacement;
}

function leadingSpaces(line) {
  let count = 0;
  while (count < line.length && line[count] === " ") count += 1;
  return count;
}

function shiftLineIndent(line, delta) {
  if (delta > 0) return `${" ".repeat(delta)}${line}`;
  const remove = Math.min(-delta, leadingSpaces(line));
  return line.slice(remove);
}

function findSequenceMatches(lines, sequence, start, budget) {
  const matches = [];
  const indentDeltas = [];
  if (!sequence.length) return { matches, indentDeltas };
  const minStart = Math.max(0, start);
  const maxStart = lines.length - sequence.length;
  if (maxStart < minStart) return { matches, indentDeltas };
  const checkBudget = (fileLine, patchLine) => {
    budget.charge("comparisons");
    budget.charge("matchUnits", fileLine.length + patchLine.length);
  };
  const collectMatches = (keyFn, matchAt) => {
    // A single key is queried per pass. Stream its candidates, charging even
    // unsuccessful probes and stopping as soon as ambiguity is established.
    const key = keyFn(sequence[0]);
    for (let index = minStart; index <= maxStart; index++) {
      budget.charge("candidates");
      budget.charge("matchUnits", lines[index].length + Math.min(lines[index].length, key.length));
      if (keyFn(lines[index]) !== key) continue;
      const delta = matchAt(index);
      if (delta === null) continue;
      matches.push(index);
      indentDeltas.push(delta);
      if (matches.length === 2) return true;
    }
    return matches.length > 0;
  };

  if (collectMatches((line) => line, (index) => {
    for (let offset = 0; offset < sequence.length; offset += 1) {
      checkBudget(lines[index + offset], sequence[offset]);
      if (lines[index + offset] !== sequence[offset]) return null;
    }
    return 0;
  })) return { matches, indentDeltas };

  if (collectMatches((line) => line.trimEnd(), (index) => {
    for (let offset = 0; offset < sequence.length; offset += 1) {
      checkBudget(lines[index + offset], sequence[offset]);
      if (lines[index + offset].trimEnd() !== sequence[offset].trimEnd()) return null;
    }
    return 0;
  })) return { matches, indentDeltas };

  if (sequence.filter((line) => line.trim().length > 0).length >= 2) {
    collectMatches((line) => line.trim(), (index) => {
      let expectedDelta = null;
      for (let offset = 0; offset < sequence.length; offset += 1) {
        checkBudget(lines[index + offset], sequence[offset]);
        const fileLine = lines[index + offset];
        const seqLine = sequence[offset];
        if (fileLine.trim() !== seqLine.trim()) return null;
        if (seqLine.trim().length > 0) {
          if (fileLine.startsWith("\t") || seqLine.startsWith("\t")) return null;
          const delta = leadingSpaces(fileLine) - leadingSpaces(seqLine);
          if (expectedDelta === null) expectedDelta = delta;
          else if (delta !== expectedDelta) return null;
        }
      }
      return expectedDelta;
    });
  }
  return { matches, indentDeltas };
}

function isSectionHeader(line) {
  return SECTION_PREFIXES.some((prefix) => line.startsWith(prefix));
}

function parseAddedFileContent(lines, startIndex, endIndex, budget) {
  const contentLines = [];
  let index = startIndex;
  while (index < endIndex && !isSectionHeader(lines[index])) {
    const line = lines[index];
    if (line === "") {
      let lookahead = index + 1;
      while (lookahead < endIndex && lines[lookahead] === "") lookahead += 1;
      if (lookahead === endIndex || isSectionHeader(lines[lookahead])) {
        return { nextIndex: lookahead, content: contentLines.length ? `${contentLines.join("\n")}\n` : "" };
      }
    }
    if (!line.startsWith("+")) {
      throw new BridgeError("invalid_request", `added file content must start with + at line ${index + 1}`, {
        details: { reason: "invalid_add_line", line: index + 1 },
      });
    }
    // Each '+' is replaced by one LF. Charge before retaining or joining the lines.
    budget.charge("writeBytes", Buffer.byteLength(line));
    contentLines.push(line.slice(1));
    index += 1;
  }
  return { nextIndex: index, content: contentLines.length ? `${contentLines.join("\n")}\n` : "" };
}
