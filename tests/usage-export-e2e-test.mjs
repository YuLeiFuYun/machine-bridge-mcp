// Expectations are written in provider-native units and calendar constants,
// never produced by the report generator under test.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { claude, codex, mixed, organization, sentinel, usageCli } from "./fixtures/usage-synthetic.mjs";

const display = ["--timezone", "UTC"];
const utc = [...display, "--source-timezone", "UTC"];
const source = ["--source-timezone", "America/Los_Angeles"];
const numbers = row => [row.input_tokens, row.output_tokens, row.total_tokens, row.cache_read_tokens,
  row.cache_write_tokens, row.reasoning_tokens, row.requests];

test("strict exits nonzero after printing diagnostics, but not for guidance or a valid empty filter", t => {
  const dir = mkdtempSync(join(tmpdir(), "mbm-usage-status-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../bin/machine-mcp.mjs", import.meta.url));
  const env = { HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  writeFileSync(join(dir, "mixed.jsonl"), "{bad}\n" + JSON.stringify(organization()) + "\n", { mode: 0o600 });
  for (const input of ["missing.json", "mixed.jsonl"]) {
    const result = spawnSync(process.execPath, [cli, "usage", "--input", input, "--json", "--strict"], {
      cwd: dir, env, encoding: "utf8", timeout: 15000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    const output = JSON.parse(result.stdout);
    assert.equal(output.import_failed, true);
    assert.equal(output.totals.total_tokens, input === "mixed.jsonl" ? 500 : null);
    assert.doesNotMatch(result.stdout + result.stderr, /missing\.json|mixed\.jsonl|synthetic-project-never-export/);
  }
  assert.equal(usageCli([], ["--strict"]).import_failed, false);
  const empty = usageCli([organization()], ["--strict", "--model", "gpt-4"]);
  assert.equal(empty.rows.length, 0);
  assert.equal(empty.import_failed, false);
});

test("focused ccusage exports count each cache exactly once and do not add reasoning to output again", () => {
  const data = usageCli([claude(), codex()], utc);
  assert.equal(data.rows.length, 3);
  assert.deepEqual(numbers(data.totals), [410, 80, 490, 90, 20, null, null]);
  const sonnet = data.rows.find(r => r.model === "claude-sonnet-4-5");
  assert.deepEqual(numbers(sonnet), [152, 28, 180, 40, 12, null, null]);
  assert.equal(sonnet.source, "ccusage_claude_daily");
  const gpt = data.rows.find(r => r.model === "gpt-5.4");
  assert.deepEqual(numbers(gpt), [220, 30, 250, 40, 0, 12, null]);
  assert.equal(gpt.source, "ccusage_codex_daily");
  assert.equal(data.source_time_zone, "UTC");
  assert.equal(data.observed_from, "2026-03-08T00:00:00.000Z");
  assert.equal(data.observed_to, "2026-03-09T00:00:00.000Z");
});

test("calendar-day exports retain 23h and 25h local bounds through a display-zone change", () => {
  const missing = usageCli([claude()], display);
  assert.equal(missing.rows.length, 0);
  assert.equal(missing.issues.ccusage_timezone, 1);
  for (const [date, from, to] of [
    ["2026-03-08", "2026-03-08T08:00:00.000Z", "2026-03-09T07:00:00.000Z"],
    ["2026-11-01", "2026-11-01T07:00:00.000Z", "2026-11-02T08:00:00.000Z"],
  ]) {
    const data = usageCli([codex(date)], [...display, ...source]);
    assert.equal(data.time_zone, "UTC");
    assert.equal(data.source_time_zone, "America/Los_Angeles");
    assert.equal(data.rows.length, 1);
    const [day] = data.rows;
    assert.deepEqual([day.start, day.end, day.total_tokens, day.unsplit, day.granularity], [from, to, 250, true, "day"]);
  }
  const clipped = usageCli([codex()], [...display, ...source, "--to", "2026-03-09"]);
  assert.equal(clipped.rows.length, 0);
  assert.equal(clipped.issues.partial_buckets, 1);
});

test("official reports and daily focused reports keep provenance and known counts independently", () => {
  const data = usageCli(mixed(), utc);
  assert.equal(data.rows.length, 6);
  assert.deepEqual(numbers(data.totals), [970, 220, 1190, 208, null, null, null]);
  assert.deepEqual(data.rows.map(r => [r.source, r.model, r.total_tokens]).sort(), [
    ["anthropic_messages", "claude-haiku-4-5", 100],
    ["ccusage_claude_daily", "claude-opus-4-1", 60],
    ["ccusage_claude_daily", "claude-sonnet-4-5", 180],
    ["ccusage_codex_daily", "gpt-5.4", 250],
    ["gemini_generate", "gemini-2.5-flash", 100],
    ["openai_completions", "gpt-5-mini", 500],
  ]);
  assert.deepEqual(numbers(data.rows.find(r => r.provider === "google")), [80, 20, 100, 8, null, 3, 1]);
  const selected = usageCli(mixed(), [...utc, "--model", "gpt-5-mini"]);
  assert.equal(selected.rows.length, 1);
  assert.deepEqual(numbers(selected.totals), [400, 100, 500, 100, null, null, 4]);
});

test("repeated, conflicting and overlapping records never turn into additional spend or double counts", () => {
  const repeated = usageCli([codex(), codex()], utc);
  assert.equal(repeated.totals.total_tokens, 250);
  assert.ok(repeated.issues.duplicates > 0);
  const conflict = codex();
  for (const part of [conflict.totals, conflict.daily[0], conflict.daily[0].models["gpt-5.4"]]) {
    part.inputTokens++;
    part.totalTokens++;
  }
  const conflicting = usageCli([codex(), conflict], utc);
  assert.equal(conflicting.rows.length, 0);
  assert.ok(conflicting.issues.overlaps > 0);
  const overlapping = usageCli([organization("gpt-5.4"), codex(), claude()], utc);
  assert.ok(overlapping.issues.overlaps > 0);
  assert.equal(overlapping.totals.total_tokens, 240);
  assert.equal(overlapping.rows.length, 2);
});

test("ambiguous or unrecognized identities are not billed or leaked while valid siblings remain", () => {
  const partial = claude();
  const name = "project/" + sentinel;
  partial.daily[0].modelsUsed[0] = name;
  partial.daily[0].modelBreakdowns[1].modelName = name;
  const fallback = codex();
  fallback.daily[0].models["gpt-5.4"].isFallback = true;
  const data = usageCli([partial, fallback], utc);
  assert.equal(data.status, "partial");
  assert.equal(data.issues.missing_model, 1);
  assert.equal(data.issues.ccusage_fallback, 1);
  assert.deepEqual(data.rows.map(row => row.model), ["claude-sonnet-4-5"]);
  assert.equal(data.totals.total_tokens, 180);
});

test("an aggregate without trustworthy per-model attribution cannot create a plausible number", () => {
  const missing = claude();
  delete missing.daily[0].modelBreakdowns;
  const bad = codex();
  bad.daily[0].models["gpt-5.4"].reasoningOutputTokens = 99;
  const unified = claude();
  const day = unified.daily[0];
  day.period = day.date;
  day.agent = "all";
  delete day.date;
  const privateName = claude();
  privateName.daily[0].modelBreakdowns[1].modelName = "project/" + sentinel;
  for (const item of [missing, bad, unified, privateName]) {
    const result = usageCli([item], utc);
    assert.equal(result.rows.length, 0);
    assert.notEqual(result.status, "available");
  }
});
