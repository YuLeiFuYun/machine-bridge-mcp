import assert from "node:assert/strict";
import test from "node:test";
import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadModelUsage } from "../src/local/runtime/usage-model.mjs";

const JAN = 1735689600;
const utc = { timeZone: "UTC" };
const iso = seconds => new Date(seconds * 1000).toISOString();
const outcome = {
  object: "organization.usage.completions.result", model: "gpt-5", num_model_requests: 5, input_tokens: 800,
  input_cached_tokens: 400, input_cache_write_tokens: 30, output_tokens: 125,
};
const message = {
  model: "claude-sonnet-4", uncached_input_tokens: 500, cache_read_input_tokens: 40, output_tokens: 75,
  cache_creation: { ephemeral_5m_input_tokens: 50, ephemeral_1h_input_tokens: 10 },
};
const bucket = (start, width, results = [outcome]) => ({ object: "bucket", start_time: start, end_time: start + width, results });
const period = { starting_at: iso(JAN), ending_at: iso(JAN + 86400) };
const page = (...data) => ({ data, has_more: false, next_page: null });
const response = (id, created_at = JAN, usage = { input_tokens: 10, output_tokens: 5 }) =>
  ({ object: "response", model: "gpt-5", id, created_at, usage });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "usage-model-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let n = 0;
  function file(value, suffix = "json") {
    const path = join(root, "export-" + n++ + "." + suffix);
    writeFileSync(path, typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value));
    return path;
  }
  const read = (value, options = {}) => loadModelUsage({ ...utc, files: [file(value)], ...options });
  return { root, file, read };
}

test("model-grouped organization exports: avoid cached double counts and never turn missing model request totals into zero", async (t) => {
  const { file } = fixture(t);
  const files = [file(page(bucket(JAN, 86400))), file(page({ ...period, results: [message] }))];
  const data = await loadModelUsage({ ...utc, files });
  assert.equal(data.status, "available");
  assert.equal(data.rows.length, 2);
  assert.deepEqual(data.totals, {
    input_tokens: 1400, output_tokens: 200, total_tokens: 1600, cache_read_tokens: 440,
    cache_write_tokens: 90, reasoning_tokens: null, requests: null,
  });
  assert.deepEqual(data.rows.map(r => [r.source, r.model, r.input_tokens, r.requests, r.granularity]), [
    ["anthropic_messages", "claude-sonnet-4", 600, null, "day"], ["openai_completions", "gpt-5", 800, 5, "day"],
  ]);
  const one = await loadModelUsage({ files, ...utc, model: "gpt-5", bucket: "month" });
  assert.equal(one.rows[0].end, "2025-02-01T00:00:00.000Z");
  assert.equal(one.issues.filtered, 1);
  assert.equal(one.totals.requests, 5);
});

test("the current Anthropic analytics row keeps its own request count, distinct from server-side searches", async (t) => {
  const { read } = fixture(t);
  const row = { ...period, group: { model: message.model, actor: { name: "private", user_id: "sample" } },
    usage: { ...message, requests: 4, total_tokens: 675, server_tool_use: { web_search_requests: 8 } } };
  const data = await read({ ...page(row), data_refreshed_at: iso(JAN + 3600) });
  assert.equal(data.status, "partial");
  assert.equal(data.rows[0].source, "anthropic_analytics");
  assert.equal(data.totals.requests, 4);
  assert.equal(data.totals.total_tokens, 675);
  assert.equal(data.issues.incomplete_pages, 1);
  assert.doesNotMatch(JSON.stringify(data), /private|sample|user_id|server_tool_use/);
  const conflict = await read(page(row, { ...period, results: [message] }));
  assert.equal(conflict.status, "unavailable");
  assert.equal(conflict.issues.overlaps, 2);
});

test("Responses JSONL: project only time, model, provider and metrics. Deduplicate across files and tolerate invalid lines", async (t) => {
  const { file } = fixture(t);
  const raw = { ...response("resp_private"), input: "secret", output: [{ text: "secret" }], user: "private",
    usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30, input_tokens_details: { cached_tokens: 6, cache_write_tokens: 4 },
      output_tokens_details: { reasoning_tokens: 8 } } };
  const lines = [JSON.stringify(raw), " ", "{invalid", JSON.stringify({ ...raw, id: "second_private" })].join("\r\n");
  const files = [file(lines, "jsonl"), file([raw])];
  const data = await loadModelUsage({ ...utc, files });
  assert.equal(data.status, "partial");
  assert.equal(data.issues.duplicates, 1);
  assert.equal(data.issues.invalid, 1);
  assert.equal(data.rows.length, 1);
  assert.deepEqual(data.totals, {
    input_tokens: 40, output_tokens: 20, total_tokens: 60, cache_read_tokens: 12, cache_write_tokens: 8,
    requests: 2, reasoning_tokens: 16,
  });
  assert.doesNotMatch(JSON.stringify(data), /secret|private|usage-model-|output_tokens_details|resp_|input_tokens_details/);
});

test("Vertex prompt includes cached content. Tool results and thoughts contribute exactly once", async (t) => {
  const { read } = fixture(t);
  const raw = { responseId: "example-private", modelVersion: "gemini-2.5-pro", createTime: "2025-01-01T00:00:00.123456Z",
    usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 20,
      thoughtsTokenCount: 8, toolUsePromptTokenCount: 5, totalTokenCount: 133 } };
  const data = await read([raw, raw]);
  assert.deepEqual(data.totals, {
    input_tokens: 105, output_tokens: 28, total_tokens: 133, cache_read_tokens: 40,
    cache_write_tokens: null, reasoning_tokens: 8, requests: 1,
  });
  assert.equal(data.issues.duplicates, 1);
  const ambiguous = await read({ ...raw, usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 15 } });
  assert.equal(ambiguous.totals.input_tokens, null);
  assert.equal(ambiguous.totals.total_tokens, 15);
  assert.equal((await read({ ...raw, createTime: undefined })).issues.missing_time, 1);
});

test("DST uses local day/month boundaries and keeps both fall-back hours; UTC+08 date-only filtering is half-open", async (t) => {
  const { read } = fixture(t);
  const zone = "America/Los_Angeles";
  const sec = value => Date.parse(value) / 1000;
  const summer = await read(response("spring", sec("2026-03-08T10:00:00Z")), { timeZone: zone });
  assert.equal(summer.rows[0].start, "2026-03-08T08:00:00.000Z");
  assert.equal(summer.rows[0].end, "2026-03-09T07:00:00.000Z");
  const fall = await read([response("a", sec("2026-11-01T08:30:00Z")), response("b", sec("2026-11-01T09:30:00Z"))],
    { timeZone: zone, bucket: "hour" });
  assert.deepEqual(fall.rows.map(r => r.start), ["2026-11-01T08:00:00.000Z", "2026-11-01T09:00:00.000Z"]);
  const local = await read([response("a", JAN - 28800), response("b", JAN + 57600), response("c", JAN - 28801)],
    { timeZone: "Asia/Shanghai", from: "2025-01-01", to: "2025-01-02" });
  assert.equal(local.rows[0].start, "2024-12-31T16:00:00.000Z");
  assert.equal(local.rows[0].end, "2025-01-01T16:00:00.000Z");
  assert.equal(local.totals.requests, 1);
  assert.equal(local.issues.filtered, 2);
});

test("do not split source buckets across local boundaries or a partial filter", async (t) => {
  const { read } = fixture(t);
  const body = page(bucket(JAN, 86400));
  const local = await read(body, { timeZone: "Asia/Kathmandu" });
  assert.equal(local.issues.unsplit, 1);
  assert.equal(local.rows[0].start, iso(JAN));
  assert.equal(local.rows[0].end, iso(JAN + 86400));
  const excluded = await read(body, { from: "2025-01-01T01:00:00Z" });
  assert.equal(excluded.issues.partial_buckets, 1);
  assert.equal(excluded.totals.total_tokens, null);
  const partial = await read([body, response("b", JAN + 86400)], { from: "2025-01-01T02:00:00+01:00" });
  assert.equal(partial.status, "partial");
  assert.equal(partial.totals.total_tokens, 15);
});

test("identical aggregates count once; disjoint projects sum; overlapping grains, source rollups and conflicting IDs are blocked", async (t) => {
  const { read } = fixture(t);
  const a = bucket(JAN, 3600);
  const duplicate = await read(page(a, a));
  assert.equal(duplicate.totals.requests, 5);
  assert.equal(duplicate.issues.duplicates, 1);
  const split = bucket(JAN, 3600, ["private-a", "private-b"].map(project_id => ({ ...outcome, project_id })));
  const groups = await read(page(split));
  assert.equal(groups.totals.requests, 10);
  assert.doesNotMatch(JSON.stringify(groups), /private|project_id/);
  for (const pair of [[a, response("r")], [a, bucket(JAN + 3500, 3600)], [a, split], [response("r"), response("r", JAN + 1)], [response(), response()]]) {
    const data = await read(pair);
    assert.equal(data.status, "unavailable");
    assert.ok(data.issues.overlaps >= 2);
  }
  const neighbor = await read([a, response("r", JAN + 3600)]);
  assert.equal(neighbor.totals.requests, 6);
});

test("no labels or data invented for absent, legacy, malformed, private or incomplete fields", async (t) => {
  const { read } = fixture(t);
  const empty = await loadModelUsage();
  assert.equal(empty.status, "unavailable");
  assert.deepEqual(empty.rows, []);
  assert.ok(Object.values(empty.totals).every(value => value === null));
  const unknown = ["__proto__", "constructor", "hasOwnProperty", "toString", "valueOf", "ft:gpt-5:private", "user_private", "gpt-x\nprivate"];
  const data = await read({ has_more: true, next_page: "private", data: [
    ...unknown.map(model => ({ ...response(model), model })), { ...response("b"), created_at: undefined },
    { ...period, results: [{ ...message, cache_creation: undefined }] }, { uptime_ms: 23, tool_calls: {} },
  ] });
  assert.equal(data.issues.missing_model, unknown.length);
  assert.equal(data.issues.missing_time, 1);
  assert.equal(data.issues.invalid, 1);
  assert.equal(data.issues.incomplete_pages, 1);
  assert.equal(data.totals.input_tokens, null);
  assert.equal(data.totals.total_tokens, null);
  assert.equal(data.totals.output_tokens, 75);
  assert.doesNotMatch(JSON.stringify(data), /private|uptime_ms/);
  const invalid = [
    { bucket: "never" }, { timeZone: "sample/invalid" }, { from: "2025-02-30" },
    { from: "2025-01-01T00:00:00" }, { from: "2025-01-01", to: "2025-01-01" },
  ];
  for (const options of invalid) await assert.rejects(loadModelUsage(options), TypeError);
});

test("reject malformed values and prevent unsafe integer accumulation without returning imprecise totals", async (t) => {
  const { read } = fixture(t);
  const max = Number.MAX_SAFE_INTEGER;
  const data = await read([
    response("large", JAN, { input_tokens: max, output_tokens: 1 }),
    response("invalid", JAN, { input_tokens: "5" }), response("negative", JAN, { output_tokens: -1 }),
    response("impossible", JAN, { input_tokens: 1, output_tokens: 2, total_tokens: 4 }),
    response("cache", JAN, { input_tokens: 1, input_tokens_details: { cached_tokens: 3 } }),
    response("fraction", JAN, { output_tokens: 1.5 }),
  ]);
  assert.equal(data.issues.invalid, 5);
  assert.equal(data.issues.overflow, 1);
  const sum = await read([response("ok", JAN, { input_tokens: max, output_tokens: 0 }), response("more")]);
  assert.equal(sum.issues.overflow, 1);
  assert.equal(sum.status, "unavailable");
  const hidden = await read([response("unknown", JAN, { output_tokens: 4 }),
    response("large", JAN + 1, { input_tokens: max }), response("plus", JAN + 2, { input_tokens: 2 })]);
  assert.equal(hidden.issues.overflow, 1);
});

test("unreadable structure and illegal dates are not empty data; duplicate anonymous requests remain ambiguous", async (t) => {
  const { read } = fixture(t);
  assert.equal((await read("{bad json}")).issues.invalid, 1);
  assert.equal((await read("null")).issues.invalid, 1);
  assert.equal((await read({ ...period, ending_at: period.starting_at, results: [message] })).issues.missing_time, 1);
  const empty = await read([page(), bucket(JAN, 60, [])]);
  assert.equal(empty.status, "unavailable");
  const anonymous = await read([response(), response()]);
  assert.equal(anonymous.issues.overlaps, 2);
  assert.equal(anonymous.status, "unavailable");
});

test("no-follow bounded reads, depth, byte, file, record, model and rendered-cell limits", async (t) => {
  const { root, file, read } = fixture(t);
  const original = file(response("a"));
  const hard = join(root, "hard");
  linkSync(original, hard);
  const files = [original, root, file("界".repeat(2800000)), file(Buffer.from([0xff, 0xff]))];
  if (process.platform !== "win32") {
    const link = join(root, "link");
    symlinkSync(original, link);
    files.push(link);
  }
  assert.equal((await loadModelUsage({ files })).issues.unreadable, files.length);
  assert.equal((await loadModelUsage({ files: Array(9).fill(original) })).issues.limits, 1);
  for (const sample of [
    "[".repeat(65) + "]".repeat(65), Array(20001).fill(1),
    Array.from({ length: 257 }, (_, i) => ({ ...response(String(i)), model: "gpt-" + i })),
    Array.from({ length: 4097 }, (_, i) => response(String(i), JAN + i * 86400)),
  ]) {
    const data = await read(sample);
    assert.equal(data.issues.limits, 1);
    assert.equal(data.status, "unavailable");
  }
});

const measured = {
  uncached_input_tokens: 10, cache_read_input_tokens: 3, cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 0 },
  output_tokens: 5, requests: 1,
};
const analytic = (dims, usage = measured) => ({ ...period, group: { model: message.model, ...dims }, usage });

test("Analytics identity uses private project, canonical tag and same-page nullable dimensions, never price or amount", async t => {
  const { read, file } = fixture(t);
  const project = id => ({ claude_project_id: id });
  const tag = tags => ({ ...project("private-a"), tags: { claude_project: tags } });
  for (const [a, b] of [
    [project("private-a"), project("private-b")],
    [{ api_key_id: null }, { api_key_id: "private-b" }],
    [tag({ code: "private-a" }), tag({ code: "private-b" })],
    [tag({ code: null }), tag({ code: "private-b" })],
  ]) {
    for (const extra of [0, 3]) {
      const rows = [analytic(a), analytic(b, { ...measured, output_tokens: 5 + extra })];
      const data = await read(page(...rows));
      assert.deepEqual([data.status, data.totals.total_tokens, data.totals.requests], ["available", 40 + extra, 2]);
      assert.deepEqual(await read(page(...rows.reverse())), data);
      assert.doesNotMatch(JSON.stringify(data), /private-|claude_project|api_key_id|tags/);
    }
  }
  const a = analytic(tag({ x: "a", y: "b" })), b = analytic(tag({ y: "b", x: "a" }));
  const same = await read(page(a, b));
  assert.equal(same.issues.duplicates, 1);
  assert.equal(same.totals.total_tokens, 20);
  const plain = analytic({ api_key_id: null });
  const grouped = analytic({ api_key_id: "private-b" });
  const separate = await loadModelUsage({ files: [file(page(plain)), file(page(grouped))] });
  assert.equal(separate.issues.overlaps, 2);
  assert.equal(separate.totals.total_tokens, null);
  for (const dims of [tag({ code: [] }), { tags: true }, { tags: { unsupported: {} } }, { tags: { claude_project: 4 } },
    { future_dimension: true }, { rbac_group_id: true }, { actor: { name: "no-stable-id" } }, { claude_project_id: 9 }]) {
    assert.equal((await read(page(analytic(dims)))).issues.invalid, 1);
  }
});

test("old and new Analytics: keep request totals, reject overlapping named memberships, preserve the unassigned group", async t => {
  const { read } = fixture(t);
  const group = rbac_group_id => ({ rbac_group_id });
  const modern = ids => page(...ids.map(id => analytic(group(id))));
  const old = ids => page({ ...period, results: ids.map(id => ({ model: message.model, ...measured, ...group(id) })) });
  for (const exportPage of [old, modern]) {
    for (const ids of [["private-a"], ["private-a", "private-a"], [null]]) {
      const data = await read(exportPage(ids));
      assert.deepEqual([data.rows[0].source, data.totals.requests, data.totals.total_tokens], ["anthropic_analytics", 1, 20]);
    }
    const overlap = await read(exportPage(["private-a", "private-b"]));
    assert.deepEqual([overlap.status, overlap.totals.total_tokens, overlap.issues.non_additive_groups], ["unavailable", null, 2]);
    assert.equal(overlap.import_failed, true);
    assert.deepEqual(overlap.affected_sources, ["anthropic_analytics"]);
    assert.doesNotMatch(JSON.stringify(overlap), /private-|rbac_group_id/);
    assert.equal((await read(exportPage([null, "private-a"]))).totals.total_tokens, 40);
  }
  assert.equal((await read(page({ ...period, results: [{ ...measured, model: message.model }] }))).totals.requests, 1);
});

test("known sums are grain-invariant; a known zero and an unknown never collapse into one state", async t => {
  const { read } = fixture(t);
  const record = (id, at, n) => response(id, JAN + at, { input_tokens: 10, output_tokens: 5,
    input_tokens_details: { cached_tokens: n }, output_tokens_details: { reasoning_tokens: 0 } });
  const records = [record("a", 0, 6), response("b", JAN + 3600, { output_tokens: 6 }), record("c", 86400, 1)];
  for (const bucket of ["hour", "day", "month"]) {
    const data = await read(records, { bucket });
    assert.deepEqual(data.known, { total_tokens: 30, input_tokens: 20, output_tokens: 16, requests: 3, cache_read_tokens: 7,
      cache_write_tokens: null, reasoning_tokens: 0 });
    assert.equal(data.totals.total_tokens, null);
    assert.equal(data.totals.output_tokens, 16);
    for (const metric of ["total_tokens", "cache_read_tokens", "reasoning_tokens"]) {
      const known = data.rows.map(row => row[metric] ?? row.known?.[metric]).filter(value => value != null);
      assert.equal(known.reduce((a, b) => a + b), data.known[metric]);
    }
  }
  const actual = await read(page(...[12, 13, 16].map(i => bucket(JAN + i * 3600, 3600))));
  const [row] = actual.rows;
  assert.deepEqual([row.observed_from, row.observed_to, row.gaps, row.complete], [iso(JAN + 43200), iso(JAN + 61200), 1, false]);
});

test("known parts constrain reported totals even when a sibling is missing", async t => {
  const { read } = fixture(t);
  const impossible = [
    analytic({}, { ...measured, total_tokens: 19, cache_creation: { ephemeral_5m_input_tokens: 2 } }),
    response("a", JAN, { input_tokens: 4, output_tokens: 2, input_tokens_details: { cache_write_tokens_details: { ttl_30m_tokens: 5 } } }),
    response("b", JAN, { total_tokens: 6, input_tokens_details: { cached_tokens: 3, cache_write_tokens_details: { ttl_12h_tokens: 4 } } }),
    bucket(JAN, 60, [{ ...outcome, input_tokens: undefined, input_uncached_tokens: 7, input_cache_write_tokens: undefined,
      input_cached_tokens: 3, total_tokens: 134 }]),
    { createTime: period.starting_at, modelVersion: "gemini-2.5-pro",
      usageMetadata: { promptTokenCount: 7, thoughtsTokenCount: 3, totalTokenCount: 9 } },
  ];
  const data = await read(impossible);
  assert.equal(data.issues.invalid, impossible.length);
  assert.equal(data.totals.total_tokens, null);
  assert.equal(data.global_issue, false);
  assert.deepEqual(data.affected_sources, ["anthropic_analytics", "gemini_generate", "openai_completions", "openai_responses"]);
});

test("Gemini nanoseconds survive identity, half-open filters and exact observed ranges", async t => {
  const { read } = fixture(t);
  const event = fraction => ({ createTime: "2025-01-01T00:00:00." + fraction + "Z", modelVersion: "gemini-2.5-pro",
    responseId: fraction, usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 } });
  const events = [event("123100"), event("123900")], mid = event("123500").createTime;
  const left = await read(events, { to: mid }), right = await read(events, { from: mid });
  assert.deepEqual([left.totals.total_tokens, right.totals.total_tokens], [6, 6]);
  assert.equal(left.observed_to, event("123100000").createTime);
  assert.equal(right.observed_from, event("123900000").createTime);
  const boundary = await read([event("123499999"), event("123500000"), event("123500001")],
    { from: mid, to: event("123500001").createTime });
  assert.equal(boundary.totals.total_tokens, 6);
  assert.equal((await read(event("1235000001"))).issues.missing_time, 1);
  await assert.rejects(read(events, { to: event("1235000001").createTime }), TypeError);
  assert.equal((await read([events[0], { ...events[1], responseId: events[0].responseId }])).issues.overlaps, 2);
});

test("bad JSONL records consume budget but cannot suppress later good rows; global limits still reject the import", async t => {
  const { file, read } = fixture(t);
  const a = JSON.stringify(response("a")), b = JSON.stringify(response("b"));
  const invalid = ['{"x":1,"x":2}', '{"daily":[]}', '{"data_refreshed_at":"bad"}', '{"bad":'];
  for (const format of ["jsonl", "ndjson"]) {
    const data = await loadModelUsage({ files: [file([a, ...invalid, b].join("\n"), format), file(response("c"))] });
    assert.equal(data.status, "partial");
    assert.equal(data.totals.total_tokens, 45);
    assert.deepEqual([data.issues.invalid, data.issues.ccusage_format, data.issues.missing_time], [2, 1, 1]);
    assert.equal(data.global_issue, true);
    assert.equal(data.import_failed, true);
    for (const bad of ["[".repeat(65) + "]".repeat(65), (invalid[1] + "\n").repeat(20000)]) {
      const limited = await loadModelUsage({ files: [file(a + "\n" + bad + "\n" + b, format)] });
      assert.equal(limited.issues.limits, 1);
      assert.equal(limited.rows.length, 0);
    }
  }
  assert.equal((await read("[" + a + "," + invalid[0] + "," + b + "]")).rows.length, 0);
  assert.equal((await read(response("a"), { model: "gpt-4" })).import_failed, false);
  assert.equal((await loadModelUsage()).import_failed, false);
});

test("conflict counts do not depend on the order of identical and conflicting request IDs", async t => {
  const { read } = fixture(t);
  const a = response("r"), b = response("r", JAN + 1);
  for (const input of [[a, a, b], [a, b, a], [b, a, a]]) {
    const data = await read(input);
    assert.deepEqual([data.issues.overlaps, data.issues.duplicates], [3, 0]);
  }
});

test("a malformed page watermark in a parsed JSON array cannot hide later valid documents", async t => {
  const { read } = fixture(t);
  const bad = { data_refreshed_at: "not-a-time", data: [response("discarded")] };
  const a = response("a"), b = response("b");
  for (const rows of [[bad, a, b], [a, bad, b], [a, b, bad]]) {
    const data = await read(rows);
    assert.deepEqual([data.status, data.import_failed, data.issues.missing_time, data.totals.total_tokens], ["partial", true, 1, 30]);
  }
  const exhausted = await read(Array(20001).fill({ data_refreshed_at: "invalid" }));
  assert.deepEqual([exhausted.issues.limits, exhausted.status], [1, "unavailable"]);
});

test("only an absent or explicit false has_more can finish an export; malformed flags warn without losing counts", async t => {
  const { read } = fixture(t);
  for (const has_more of ["true", "false", 0, null, {}, undefined, false]) {
    const data = await read({ ...page(bucket(JAN, 86400)), has_more });
    const finished = has_more === false || has_more === undefined;
    assert.equal(data.totals.total_tokens, 925);
    assert.equal(data.rows[0].complete, finished);
    assert.equal(data.issues.incomplete_pages, finished ? 0 : 1);
    assert.equal(data.import_failed, !finished);
    assert.deepEqual(data.affected_sources, finished ? [] : ["openai_completions"]);
  }
});

test("wrong container types are not missing counters; isolate invalid rows and retain unrelated sources", async t => {
  const { read } = fixture(t);
  const broken = [
    response("a", JAN, { input_tokens: 5, input_tokens_details: [] }),
    response("b", JAN, { output_tokens: 2, output_tokens_details: "bad" }),
    response("c", JAN, { input_tokens: 3, input_tokens_details: { cache_write_tokens_details: 3 } }),
    analytic({}, { ...measured, cache_creation: false }),
  ];
  const valid = response("d", JAN, { input_tokens: 10, output_tokens: 5, input_tokens_details: null });
  const data = await read([...broken, valid]);
  assert.deepEqual([data.import_failed, data.issues.invalid, data.totals.total_tokens, data.totals.requests], [true, broken.length, 15, 1]);
  assert.deepEqual(data.affected_sources, ["anthropic_analytics", "openai_responses"]);
  assert.equal(data.global_issue, false);
  assert.equal(data.totals.cache_read_tokens, null);
});

test("unsplit source windows retain chronological order across milliseconds and nanoseconds", async t => {
  const { read } = fixture(t);
  const start = fraction => "2025-01-01T00:00:00." + fraction + "Z";
  const entry = (model, fraction) => ({ ...analytic({ model }), starting_at: start(fraction), ending_at: iso(JAN + 86401) });
  const data = await read([entry("claude-opus-4", "123000001"), entry("claude-sonnet-4", "123")]);
  assert.equal(data.issues.unsplit, 2);
  assert.deepEqual(data.rows.map(r => r.start), [start("123"), start("123000001")]);
});
