// Independent arithmetic and calendar constants; no imports from metric code.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../../bin/machine-mcp.mjs", import.meta.url));
const privateMarker = "synthetic-private-do-not-project";
const seconds = iso => Date.parse(iso) / 1000;

function completionReport() {
  return {
    object: "page", has_more: false, next_page: null,
    data: [{
      object: "bucket", start_time: seconds("2026-03-08T00:00:00Z"), end_time: seconds("2026-03-09T00:00:00Z"),
      results: [{
        object: "organization.usage.completions.result", model: "gpt-example",
        input_tokens: 800, input_cached_tokens: 400, output_tokens: 125,
        num_model_requests: 3, project_id: privateMarker,
      }],
    }],
  };
}

function anthropicReport() {
  return {
    has_more: false, next_page: null,
    data: [{
      starting_at: "2026-03-08T00:00:00Z", ending_at: "2026-03-09T00:00:00Z",
      results: [{
        model: "claude-example", uncached_input_tokens: 500, cache_read_input_tokens: 40,
        cache_creation: { ephemeral_5m_input_tokens: 50, ephemeral_1h_input_tokens: 10 },
        output_tokens: 75, workspace_id: privateMarker, server_tool_use: { web_search_requests: 47 },
      }],
    }],
  };
}

function response(n, createdAt) {
  return {
    object: "response", id: "resp_" + privateMarker + n, created_at: seconds(createdAt),
    status: "completed", model: "gpt-example", instructions: privateMarker,
    usage: {
      input_tokens: 500, input_tokens_details: { cached_tokens: 200, cache_write_tokens: 30 },
      output_tokens: 100, output_tokens_details: { reasoning_tokens: 70 }, total_tokens: 600,
    },
  };
}

export function verifyModelReports() {
  const dir = mkdtempSync(join(tmpdir(), "mbm-offline-model-"));
  // Never inherit real API credentials, configuration, or account history.
  const env = { HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  const file = (name, records) => {
    const path = join(dir, name);
    const bytes = Array.isArray(records) ? records.map(x => JSON.stringify(x)).join("\n") + "\n" : JSON.stringify(records);
    writeFileSync(path, bytes, { mode: 0o600 });
    return path;
  };
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, "usage", ...args], {
      cwd: dir, env, windowsHide: true, encoding: "utf8", timeout: 15_000, maxBuffer: 2 * 1024 * 1024,
    });
    assert.ifError(result.error);
    for (const text of [result.stdout, result.stderr]) {
      assert.doesNotMatch(text, new RegExp(RegExp.escape(privateMarker), "u"), "CLI leaked private source content");
      assert.doesNotMatch(text, new RegExp(RegExp.escape(dir), "u"), "CLI leaked a local path");
    }
    assert.equal(result.status, 0, result.stderr.slice(0, 350));
    return result.stdout;
  }
  const report = (...args) => JSON.parse(run(...args, "--json"));
  try {
    const empty = report();
    assert.equal(empty.status, "unavailable");
    assert.deepEqual(empty.rows, []);
    assert.equal(empty.totals.total_tokens, null, "missing data is not zero activity");
    const openai = file("official.json", completionReport());
    const anthropic = file("messages.json", anthropicReport());
    const both = ["--input", openai, "--input", anthropic, "--timezone", "UTC"];
    const summary = report(...both);
    assert.equal(summary.schema_version, 2);
    assert.equal(summary.rows.length, 2);
    const gpt = summary.rows.find(row => row.model === "gpt-example");
    const claude = summary.rows.find(row => row.model === "claude-example");
    assert.deepEqual([gpt.source, gpt.input_tokens, gpt.cache_read_tokens, gpt.output_tokens, gpt.total_tokens, gpt.requests],
      ["openai_completions", 800, 400, 125, 925, 3]);
    assert.deepEqual([claude.source, claude.input_tokens, claude.cache_read_tokens, claude.cache_write_tokens,
      claude.output_tokens, claude.total_tokens, claude.requests],
    ["anthropic_messages", 600, 40, 60, 75, 675, null]);
    assert.deepEqual([summary.totals.total_tokens, summary.totals.requests, summary.totals.reasoning_tokens], [1600, null, null]);
    const html = run(...both, "--html");
    assert.match(html, /gpt-example/u, "report omitted the OpenAI model");
    assert.match(html, /claude-example/u, "report omitted the Anthropic model");
    const coarse = report("--input", openai, "--timezone", "Asia/Shanghai", "--bucket", "hour");
    assert.equal(coarse.rows.length, 1);
    assert.deepEqual([coarse.rows[0].unsplit, coarse.rows[0].start, coarse.rows[0].end, coarse.rows[0].total_tokens],
      [true, "2026-03-08T00:00:00.000Z", "2026-03-09T00:00:00.000Z", 925], "a UTC day cannot be estimated into local hours");

    const responses = file("metered.jsonl", [
      response(1, "2026-03-07T15:59:59Z"), response(2, "2026-03-07T16:00:00Z"),
      response(3, "2026-03-08T08:00:00Z"), response(4, "2026-03-09T07:00:00Z"),
    ]);
    const day = zone => report("--input", responses, "--model", "gpt-example", "--timezone", zone,
      "--from", "2026-03-08", "--to", "2026-03-09", "--bucket", "day");
    const east = day("Asia/Shanghai");
    assert.equal(east.rows.length, 1);
    assert.deepEqual([east.rows[0].start, east.rows[0].end, east.totals.requests, east.totals.total_tokens],
      ["2026-03-07T16:00:00.000Z", "2026-03-08T16:00:00.000Z", 2, 1200]);
    const west = day("America/Los_Angeles");
    assert.equal(west.rows.length, 1);
    assert.deepEqual([west.rows[0].start, west.rows[0].end, west.totals.requests, west.totals.total_tokens],
      ["2026-03-08T08:00:00.000Z", "2026-03-09T07:00:00.000Z", 1, 600], "23-hour day, end exclusive");
    assert.deepEqual([west.totals.input_tokens, west.totals.output_tokens, west.totals.cache_read_tokens,
      west.totals.cache_write_tokens, west.totals.reasoning_tokens], [500, 100, 200, 30, 70]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
