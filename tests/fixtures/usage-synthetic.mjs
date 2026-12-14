// Focused ccusage JSON (date, not unified period), plus official exports.
// All values are invented here. Expected totals live in the tests, not in an
// adapter imported from the product. Neither CLI input nor HOME is user data.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../bin/machine-mcp.mjs", import.meta.url));
export const sentinel = "synthetic-project-never-export";

export function claude(date = "2026-03-08") {
  const totals = { inputTokens: 120, cacheCreationTokens: 20, cacheReadTokens: 50, outputTokens: 50,
    totalTokens: 240, totalCost: 0.123456789 };
  return { daily: [{ date, ...totals, modelsUsed: ["claude-opus-4-1", "claude-sonnet-4-5"], modelBreakdowns: [
    { modelName: "claude-sonnet-4-5", inputTokens: 100, cacheCreationTokens: 12, cacheReadTokens: 40, outputTokens: 28, cost: 0.1 },
    { modelName: "claude-opus-4-1", inputTokens: 20, cacheCreationTokens: 8, cacheReadTokens: 10, outputTokens: 22, cost: 0.023456789 },
  ] }], totals };
}

export function codex(date = "2026-03-08") {
  const counts = { inputTokens: 180, cacheReadTokens: 40, cacheCreationTokens: 0, outputTokens: 30,
    reasoningOutputTokens: 12, totalTokens: 250 };
  const totals = { ...counts, costUSD: 0.123456789 };
  return { daily: [{ date, ...totals, models: { "gpt-5.4": { ...counts, isFallback: false } } }], totals };
}

export function organization(model = "gpt-5-mini") {
  const start = Date.UTC(2026, 2, 8) / 1000;
  return { object: "page", has_more: false, data: [
    { object: "bucket", start_time: start, end_time: start + 86400, results: [
      { object: "organization.usage.completions.result", model, input_tokens: 400, input_cached_tokens: 100,
        output_tokens: 100, num_model_requests: 4, project_id: sentinel, api_key_id: sentinel, user_id: sentinel },
    ] },
  ] };
}

export function mixed() {
  const messages = { data: [{ starting_at: "2026-03-08T00:00:00Z", ending_at: "2026-03-09T00:00:00Z",
    results: [{ model: "claude-haiku-4-5", workspace_id: sentinel, uncached_input_tokens: 60, cache_read_input_tokens: 10,
      cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 5 }, output_tokens: 20 }] }] };
  const gemini = { createTime: "2026-03-08T01:37:00Z", modelVersion: "gemini-2.5-flash", responseId: sentinel,
    candidates: [{ content: { parts: [{ text: sentinel }] } }],
    usageMetadata: { promptTokenCount: 70, toolUsePromptTokenCount: 10, candidatesTokenCount: 17,
      thoughtsTokenCount: 3, totalTokenCount: 100, cachedContentTokenCount: 8 } };
  return [claude(), codex(), organization(), messages, gemini];
}

export function usageCli(files, options = [], html = false) {
  const dir = mkdtempSync(join(tmpdir(), "mbm-usage-fixture-"));
  try {
    const args = ["usage", ...options, html ? "--html" : "--json"];
    for (const [index, data] of files.entries()) {
      const input = join(dir, "synthetic-" + index + ".json");
      writeFileSync(input, JSON.stringify(data), { mode: 0o600 });
      args.push("--input", input);
    }
    const env = { HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir };
    if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: dir, env, encoding: "utf8", timeout: 15000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    });
    assert.ifError(result.error);
    for (const value of [dir, sentinel, "project_id", "api_key_id", "workspace_id", "user_id", "0.123456789"]) {
      assert.doesNotMatch(result.stdout + result.stderr, new RegExp(RegExp.escape(value), "u"), "private source data reached a CLI stream");
    }
    assert.equal(result.status, 0, "synthetic usage CLI failed");
    if (!html) return JSON.parse(result.stdout);
    assert.match(result.stdout, /<!doctype html>/i);
    assert.match(result.stdout, /default-src 'none'/);
    return result.stdout;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
