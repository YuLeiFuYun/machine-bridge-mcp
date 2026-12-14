// @ts-check
import { asObject, isRecord } from "../../shared/records.mjs";
import { readBoundedRegularFileSync } from "../core/secure-file.mjs";
import { ccusageDays, ccusageFacts } from "./usage-ccusage.mjs";
import { add, appendPage, isoTime, usageFact, usageSource } from "./usage-providers.mjs";

/** @typedef {import("./usage-providers.mjs").Fact} Fact */
/** @typedef {import("./usage-providers.mjs").Counts} Counts */
/** @typedef {{files?: string[], from?: string, to?: string, timeZone?: string, sourceTimeZone?: string, model?: string, bucket?: string}} Options */
const MAX_FILE = 8 * 1024 * 1024;
const MAX_RECORDS = 20_000;
const EMPTY = Object.freeze({
  input_tokens: null, output_tokens: null, total_tokens: null, cache_read_tokens: null,
  cache_write_tokens: null, reasoning_tokens: null, requests: null,
});
const KEYS = /** @type {(keyof Counts)[]} */ (Object.keys(EMPTY));
const ISSUES = {
  invalid: 0, duplicates: 0, overlaps: 0, non_additive_groups: 0, missing_model: 0, missing_time: 0, incomplete_pages: 0,
  ccusage_timezone: 0, ccusage_format: 0, ccusage_mismatch: 0, ccusage_fallback: 0,
  unreadable: 0, filtered: 0, overflow: 0, unsplit: 0, partial_buckets: 0, limits: 0,
};
/** @typedef {typeof ISSUES} Issues */

// Node 26 supplies Temporal by default. Calendar boundaries must not assume a day is 86,400 seconds.
const calendar = Reflect.get(globalThis, "Temporal");
/** @param {string | undefined} text @param {string} zone @returns {bigint | null} */
function boundary(text, zone) {
  if (text === undefined) return null;
  try {
    if (/^\d{4}-\d\d-\d\d$/.test(text)) return BigInt(calendar.PlainDate.from(text).toZonedDateTime(zone).epochNanoseconds);
    return isoTime(text);
  } catch { throw new TypeError("Use YYYY-MM-DD or ISO timestamps with an explicit offset."); }
}

/** @param {Options} options */
function filters(options) {
  const bucket = options.bucket ?? "day";
  if (!["hour", "day", "month"].includes(bucket)) throw new TypeError("Choose hour, day or month.");
  let zone, sourceZone;
  try {
    if (options.sourceTimeZone !== undefined) {
      const origin = options.sourceTimeZone;
      if (typeof origin !== "string" || !/^[A-Za-z][A-Za-z0-9_+./-]{0,95}$/.test(origin)) throw new Error();
      sourceZone = new Intl.DateTimeFormat("en", { timeZone: origin }).resolvedOptions().timeZone;
    }
    zone = new Intl.DateTimeFormat("en", { timeZone: options.timeZone ?? sourceZone }).resolvedOptions().timeZone;
  } catch { throw new TypeError("Use a valid time zone."); }
  const from = boundary(options.from, zone), to = boundary(options.to, zone);
  if (from !== null && to !== null && from >= to) throw new TypeError("The end must be after the start.");
  return { from, to, bucket, zone, sourceZone, model: options.model };
}

/** @param {Fact} fact @param {ReturnType<typeof filters>} selection */
function windowFor(fact, { zone, bucket }) {
  const at = calendar.Instant.fromEpochNanoseconds(fact.start).toZonedDateTimeISO(zone);
  let start, end;
  if (bucket === "hour") {
    // Cut off partial civil hours at transitions, including non-hour DST changes.
    const offset = at.offsetNanoseconds / 1e6;
    const local = Math.floor((at.epochMilliseconds + offset) / 3600000) * 3600000 - offset;
    start = Math.max(local, at.add({ nanoseconds: 1 }).getTimeZoneTransition("previous")?.epochMilliseconds ?? local);
    end = Math.min(local + 3600000, at.getTimeZoneTransition("next")?.epochMilliseconds ?? Infinity);
  } else {
    const date = bucket === "month" ? at.toPlainDate().with({ day: 1 }) : at.toPlainDate();
    start = Number(date.toZonedDateTime(zone).epochMilliseconds);
    end = Number(date.add(bucket === "month" ? { months: 1 } : { days: 1 }).toZonedDateTime(zone).epochMilliseconds);
  }
  start = BigInt(start) * 1_000_000n;
  end = BigInt(end) * 1_000_000n;
  if (fact.end > end || (fact.shape === "daily" && bucket === "day" && (fact.start !== start || fact.end !== end))) return { start: fact.start, end: fact.end, unsplit: true };
  return { start, end, unsplit: false };
}

/** @param {string} text */
function checkStructure(text) {
  let quoted = false, depth = 0, separators = 0, offset = 0;
  /** @type {Set<string>[]} */
  const keys = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted && c === "\\") i++;
    else if (c === '"') {
      if (!quoted) offset = i;
      else if (keys[depth]) {
        let j = i + 1;
        while (j < text.length && " \r\n\t".includes(text[j])) j++;
        if (text[j] === ":") {
          // JSON.parse silently drops earlier values for repeated model keys.
          const key = JSON.parse(text.slice(offset, i + 1));
          if (keys[depth].has(key)) throw new Error("invalid");
          keys[depth].add(key);
        }
      }
      quoted = !quoted;
    }
    else if (!quoted) {
      if (c === "[" || c === "{") keys[++depth] = new Set();
      if (c === "]" || c === "}") depth--;
      if (depth > 64 || (c === "," && ++separators > 400_000)) throw new Error("limits");
    }
  }
}

/** @param {string} text @param {boolean} lines */
function* documents(text, lines) {
  if (!lines) {
    checkStructure(text);
    const data = JSON.parse(text);
    if (Array.isArray(data)) {
      if (data.some(item => isRecord(item) && "daily" in item)) throw new Error("ccusage_format");
      yield* data;
    }
    else yield data;
    return;
  }
  let i = 0;
  while (i < text.length) {
    const newline = text.indexOf("\n", i);
    const item = text.slice(i, newline === -1 ? text.length : newline).trim();
    i = newline === -1 ? text.length : newline + 1;
    if (!item) continue;
    try { checkStructure(item); yield JSON.parse(item); }
    catch (error) {
      if (error instanceof Error && error.message === "limits") throw error;
      yield null; // Invalid lines still consume one record slot.
    }
  }
}

/** @param {string[]} files @param {Issues} issues @param {Set<string>} affected @param {string | undefined} sourceZone */
function readFacts(files, issues, affected, sourceZone) {
  if (!Array.isArray(files) || files.length > 8) throw new Error("limits");
  let remaining = MAX_FILE * 4, budget = MAX_RECORDS;
  /** @type {Fact[]} */
  const facts = [];
  /** @type {ReturnType<typeof ccusageDays>} */
  const days = [];
  function charge() { if (--budget < 0) throw new Error("limits"); }
  /** @param {unknown} error @param {string} [source] */
  function reject(error, source = "") {
    const code = error instanceof Error ? error.message : "";
    if (code === "limits") throw error;
    affected.add(source);
    if (code === "ccusage_format" || code === "ccusage_timezone" || code === "ccusage_mismatch" ||
      code === "missing_time" || code === "missing_model" || code === "overflow") issues[code]++;
    else issues.invalid++;
  }

  /** @param {unknown} doc @param {boolean} lines */
  function pageFacts(doc, lines) {
    const page = asObject(doc);
    if (["daily", "weekly", "monthly", "sessions", "blocks"].some(key => Object.hasOwn(page, key))) {
      if (lines) throw new Error("ccusage_format");
      try { days.push(...ccusageDays(page, sourceZone, charge)); }
      catch (error) {
        const first = Array.isArray(page.daily) ? asObject(page.daily[0]) : {};
        const codex = isRecord(first.models), claude = Array.isArray(first.modelBreakdowns);
        reject(error, codex === claude ? "" : codex ? "ccusage_codex_daily" : "ccusage_claude_daily");
      }
      return;
    }
    const watermark = page.data_refreshed_at == null ? null : isoTime(page.data_refreshed_at);
    const pending = (Object.hasOwn(page, "has_more") && page.has_more !== false) || page.next_page != null;
    if (pending) issues.incomplete_pages++;
    /** @type {ReturnType<typeof usageFact>[]} */
    const members = [];
    /** @param {unknown} item @param {unknown} [result] */
    function ingest(item, result) {
      charge();
      const source = usageSource(item, result);
      try {
        const fact = usageFact(item, result, source);
        const stale = watermark !== null && fact.end > watermark;
        if (stale) issues.incomplete_pages++;
        if (pending || stale) affected.add(fact.source);
        members.push(fact);
      } catch (error) { reject(error, source); }
    }
    if (Array.isArray(page.data) && !page.data.length) charge();
    for (const item of Array.isArray(page.data) ? page.data : [doc]) {
      if (isRecord(item) && Array.isArray(item.results)) {
        if (!item.results.length) charge();
        for (const row of item.results) ingest(item, row);
      } else ingest(item);
    }
    if (pending && !members.length) affected.add("");
    appendPage(members, facts);
  }
  for (const file of files) {
    let text;
    try {
      if (typeof file !== "string" || !file || file.length > 4096) throw new Error("invalid");
      const buffer = readBoundedRegularFileSync(file, Math.min(remaining, MAX_FILE), "model usage input", {
        verifyPathIdentity: true, rejectMultipleLinks: true,
      });
      remaining -= buffer.length;
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch { issues.unreadable++; affected.add(""); continue; }
    const lines = /\.(jsonl|ndjson)$/i.test(file);
    try {
      for (const doc of documents(text, lines)) {
        try { pageFacts(doc, lines); }
        catch (error) {
          // A bad page does not invalidate its siblings in a syntactically valid array.
          charge();
          reject(error);
        }
      }
    } catch (error) { reject(error); }
  }
  return facts.concat(ccusageFacts(days, issues, affected));
}

/** @param {Fact} row */
function intervalKey(row) {
  return [row.provider, row.model, row.start, row.end].join("|");
}

/** @param {Fact[]} facts @param {Issues} issues @param {Set<string>} affected */
function disjoint(facts, issues, affected) {
  /** @type {Map<string,{fact: Fact, copies: number, conflict: boolean}>} */
  const unique = new Map();
  for (const fact of facts) {
    const key = fact.shape === "request" ? [fact.source, fact.identity] : [intervalKey(fact), fact.source, fact.shape, fact.identity];
    const identity = JSON.stringify(key);
    const seen = unique.get(identity);
    if (!seen) unique.set(identity, { fact, copies: 1, conflict: false });
    else {
      seen.copies++;
      if (fact.shape === "anonymous" || intervalKey(seen.fact) !== intervalKey(fact) ||
        JSON.stringify(seen.fact.counts) !== JSON.stringify(fact.counts)) seen.conflict = true;
    }
  }
  const ordered = [];
  for (const { fact, copies, conflict } of unique.values()) {
    if (conflict) { issues.overlaps += copies; affected.add(fact.source); }
    else { issues.duplicates += copies - 1; ordered.push(fact); }
  }
  ordered.sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model) ||
    Number(a.start - b.start) || Number(a.end - b.end));
  // Same grouping is necessary, not sufficient. Named RBAC teams can share users.
  // Neither equal amounts nor distinct team IDs prove an additive organization total.
  const safe = [];
  for (let i = 0; i < ordered.length;) {
    const first = ordered[i];
    let end = first.end, j = i + 1, collision = false, team = first.team, shared = false;
    while (j < ordered.length) {
      const next = ordered[j];
      if (next.model !== first.model || next.provider !== first.provider || (next.start >= end && next.start !== first.start)) break;
      if (next.start !== first.start || next.end !== first.end || next.source !== first.source || next.shape !== first.shape) collision = true;
      if (next.team && team && next.team !== team) shared = true;
      team ??= next.team;
      if (end < next.end) end = next.end;
      j++;
    }
    if (shared) issues.non_additive_groups += j - i;
    if (collision || shared) {
      issues.overlaps += j - i;
      for (let index = i; index < j; index++) affected.add(ordered[index].source);
    } else for (let index = i; index < j; index++) safe.push(ordered[index]);
    i = j;
  }
  return safe;
}

/** @param {bigint} ns */
function iso(ns) {
  return String(calendar.Instant.fromEpochNanoseconds(ns).toString({ fractionalSecondDigits: ns % 1_000_000n ? 9 : 3 }));
}

/** @param {bigint} duration */
function grain(duration) {
  if (duration === 0n) return "request";
  if (duration === 60_000_000_000n) return "minute";
  if (duration === 3_600_000_000_000n) return "hour";
  return duration === 86_400_000_000_000n ? "day" : "bucket";
}

/** @typedef {Counts & {provider:string, source:string, model:string, start:string, end:string, granularity:string,
 * unsplit:boolean, complete?:boolean, observed_from?:string, observed_to?:string, gaps?:number, known?:Partial<Counts>}} Cell */

/** @param {Cell} row @param {Counts} value */
function combine(row, value) {
  for (const key of KEYS) {
    const before = row[key] ?? row.known?.[key] ?? null;
    row[key] = add(row[key], value[key]);
    // Store a sidecar only where the exact metric is missing and a subtotal exists.
    if (row[key] === null && (before !== null || value[key] !== null)) {
      (row.known ??= {})[key] = add(before ?? 0, value[key] ?? 0);
    }
  }
}

/** @param {Fact[]} facts @param {ReturnType<typeof filters>} selection @param {Issues} issues @param {Set<string>} affected */
function aggregate(facts, selection, issues, affected) {
  const { from, to, model } = selection;
  const models = new Set();
  /** @type {Map<string, {row: Cell, start:bigint, first:bigint, edge:bigint}>} */
  const cells = new Map();
  const sampled = BigInt(Date.now()) * 1_000_000n;
  /** @type {bigint | null} */
  let first = null, last = null;
  /** @type {Counts} */
  const totals = { ...EMPTY };
  /** @type {Set<keyof Counts>} */
  const missing = new Set();
  for (const fact of facts) {
    if ((model && model !== fact.model) || (to !== null && fact.start >= to)
      || (from !== null && fact.start < from && fact.end <= from)) { issues.filtered++; continue; }
    if ((from !== null && fact.start < from) || (to !== null && fact.end > to)) {
      issues.partial_buckets++; affected.add(fact.source); continue;
    }
    const { start, end, unsplit } = windowFor(fact, selection);
    if (unsplit) issues.unsplit++;
    const granularity = fact.shape === "daily" ? "day" : grain(fact.end - fact.start);
    const key = [fact.model, fact.source, granularity, start, end].join("|");
    const current = cells.get(key);
    if (current) {
      combine(current.row, fact.counts);
      if (granularity !== "request" && fact.start > current.edge) current.row.gaps = (current.row.gaps ?? 0) + 1;
      current.edge = fact.end;
    } else {
      cells.set(key, { start, first: fact.start, edge: fact.end, row: {
        provider: fact.provider, source: fact.source, model: fact.model, granularity, unsplit,
        start: iso(start), end: iso(end), ...fact.counts,
      } });
      models.add(fact.model);
      if (cells.size > 4096 || models.size > 256) throw new Error("limits");
    }
    if (first === null || fact.start < first) first = fact.start;
    if (last === null || fact.end > last) last = fact.end;
    // Check even a partial column for overflow: a later UI filter can select just its known rows.
    for (const field of KEYS) {
      if (fact.counts[field] === null) missing.add(field);
      else totals[field] = add(totals[field] ?? 0, fact.counts[field]);
    }
  }
  const known = { ...totals };
  for (const field of missing) totals[field] = null;
  const ordered = [...cells.values()].sort((a, b) => Number(a.start - b.start) ||
    a.row.model.localeCompare(b.row.model) || a.row.source.localeCompare(b.row.source));
  const rows = ordered.map(({ row, first, edge }) => {
    const a = iso(first), b = iso(edge);
    if (a !== row.start || b !== row.end) { row.observed_from = a; row.observed_to = b; }
    if (row.granularity !== "request") row.complete = !row.unsplit && !row.gaps && a === row.start && b === row.end
      && edge <= sampled && !affected.has("") && !affected.has(row.source);
    return row;
  });
  return { rows, totals, known, observed_from: first === null ? null : iso(first), observed_to: last === null ? null : iso(last) };
}

/** @param {Options} [options] */
export async function loadModelUsage(options = {}) {
  const selection = filters(options);
  const { from, to, zone, bucket } = selection;
  const issues = { ...ISSUES };
  /** @type {Set<string>} */
  const affected = new Set();
  let data;
  try {
    const facts = disjoint(readFacts(options.files ?? [], issues, affected, selection.sourceZone), issues, affected);
    data = aggregate(facts, selection, issues, affected);
  } catch (error) {
    if (error instanceof Error && error.message === "limits") issues.limits++;
    else if (error instanceof Error && error.message === "overflow") issues.overflow++;
    else throw new Error("Could not aggregate model usage.");
    affected.add("");
    data = { rows: [], totals: EMPTY, known: EMPTY, observed_from: null, observed_to: null };
  }
  const importedWithErrors = Object.entries(issues).some(([key, n]) => n > 0 && !["duplicates", "filtered", "unsplit", "partial_buckets"].includes(key));
  const global = affected.delete("");
  return {
    ...(selection.sourceZone ? { source_time_zone: selection.sourceZone } : {}),
    schema_version: 2, status: !data.rows.length ? "unavailable" : importedWithErrors || issues.partial_buckets ? "partial" : "available",
    global_issue: global, affected_sources: [...affected].sort(), import_failed: importedWithErrors,
    time_zone: zone, bucket, from: from === null ? null : iso(from), to: to === null ? null : iso(to), ...data, issues,
  };
}
