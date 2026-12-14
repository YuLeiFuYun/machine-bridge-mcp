// @ts-check
import { asObject, isRecord } from "../../shared/records.mjs";

/** @typedef {Record<string, unknown>} Fields */
/** @typedef {number | null} Count */
/** @typedef {{ input_tokens: Count, output_tokens: Count, total_tokens: Count, cache_read_tokens: Count, cache_write_tokens: Count, reasoning_tokens: Count, requests: Count }} Counts */

const MODELS = {
  openai: /^(?:gpt-|chatgpt-|o[1-9](?:-|$)|codex-|computer-use-)/,
  anthropic: /^claude-/,
  google: /^gemini-/,
};
const COMMON = ["project_id", "api_key_id", "service_tier", "organization_id"];
const OPENAI = [...COMMON, "user_id", "batch", "completion_window"];
const ANTHROPIC = [...COMMON, "workspace_id", "account_id", "context_window", "speed", "inference_geo",
  "api_source", "product", "service_account_id", "slack_channel_id", "claude_tag_category", "claude_tag_user_id",
  "rbac_group_id", "user_profile_id", "agent_id", "environment_id", "deployment_id", "session_id", "actor_type",
  "actor", "claude_project_id"];

/** @param {unknown} value */
function count(value) {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error("invalid");
  if (!Number.isSafeInteger(value)) throw new Error("overflow");
  return value;
}

/** @param {Count} a @param {Count} b */
export function add(a, b) {
  return a === null || b === null ? null : count(a + b);
}

/** @param {Count} a @param {Count} b */
function reconcile(a, b) {
  if (a !== null && b !== null && a !== b) throw new Error("invalid");
  return a ?? b;
}

/** @param {Count} input @param {Count} output @param {Count} total @param {Count} read @param {Count} write @param {Count} reasoning @param {Count} requests @returns {Counts} */
function metrics(input, output, total, read, write, reasoning, requests) {
  const combined = reconcile(total, add(input, output));
  if (input === null && output === null && combined === null) throw new Error("invalid");
  const cached = add(read ?? 0, write ?? 0) ?? 0;
  const minimum = add(input ?? cached, output ?? reasoning ?? 0) ?? 0;
  if ((input !== null && cached > input) || (output !== null && (reasoning ?? 0) > output)
    || (combined !== null && minimum > combined)) throw new Error("invalid");
  return {
    input_tokens: input, output_tokens: output, total_tokens: combined, cache_read_tokens: read,
    cache_write_tokens: write, reasoning_tokens: reasoning, requests,
  };
}

// Missing components do not imply zero. Their known siblings still bound the enclosing total.
/** @param {Count} total @param {...Count} parts */
function atLeast(total, ...parts) {
  let minimum = 0;
  for (const part of parts) minimum += part ?? 0;
  if (!Number.isSafeInteger(minimum)) throw new Error("overflow");
  if (total !== null && minimum > total) throw new Error("invalid");
  return minimum;
}

/** @param {unknown} value @returns {Fields} */
function optionalRecord(value) {
  if (value == null) return {};
  if (!isRecord(value)) throw new Error("invalid");
  return value;
}

/** @param {Fields} usage @param {boolean} aggregate */
function openai(usage, aggregate) {
  const details = optionalRecord(usage.input_tokens_details);
  const write = optionalRecord(details.cache_write_tokens_details);
  const cache = aggregate ? count(usage.input_cached_tokens) : count(details.cached_tokens);
  const fast = count(aggregate ? usage.input_cache_write_30m_tokens : write.ttl_30m_tokens);
  const long = count(aggregate ? usage.input_cache_write_12h_tokens : write.ttl_12h_tokens);
  const written = reconcile(count(aggregate ? usage.input_cache_write_tokens : details.cache_write_tokens), add(fast, long));
  const minimumWrite = atLeast(written, fast, long);
  const input = count(usage.input_tokens), output = count(usage.output_tokens), total = count(usage.total_tokens);
  const reasoning = aggregate ? null : count(optionalRecord(usage.output_tokens_details).reasoning_tokens);
  const uncached = aggregate ? count(usage.input_uncached_tokens) : null;
  reconcile(input, add(uncached, add(cache, written)));
  const minimum = atLeast(input, uncached, cache, written ?? minimumWrite);
  atLeast(total, input ?? minimum, output ?? reasoning);
  return metrics(input, output, total, cache, written, reasoning, aggregate ? count(usage.num_model_requests) : 1);
}

/** @param {Fields} usage @param {boolean} analytics */
function anthropic(usage, analytics) {
  const creation = optionalRecord(usage.cache_creation);
  const fast = count(creation.ephemeral_5m_input_tokens), long = count(creation.ephemeral_1h_input_tokens);
  const uncached = count(usage.uncached_input_tokens), read = count(usage.cache_read_input_tokens);
  const write = add(fast, long), input = add(add(uncached, read), write);
  const total = analytics ? count(usage.total_tokens) : null, output = count(usage.output_tokens);
  atLeast(total, uncached, read, fast, long, output);
  return metrics(input, output, total, read, write, null, analytics ? count(usage.requests) : null);
}

/** @param {Fields} usage */
function google(usage) {
  const prompt = count(usage.promptTokenCount), candidates = count(usage.candidatesTokenCount);
  const tools = count(usage.toolUsePromptTokenCount), thoughts = count(usage.thoughtsTokenCount);
  const total = count(usage.totalTokenCount);
  let input = add(prompt, tools), output = add(candidates, thoughts);
  // Vertex counts tool results as input and thoughts as output. Optional counters often disappear at zero.
  // Recover a side only if the total uniquely determines it; never fabricate a missing subcount.
  if (total !== null && prompt !== null && candidates !== null) {
    const remaining = total - prompt - candidates - (tools ?? 0) - (thoughts ?? 0);
    if (remaining < 0) throw new Error("invalid");
    if (remaining === 0 || thoughts !== null) input = total - candidates - (thoughts ?? 0);
    if (remaining === 0 || tools !== null) output = total - prompt - (tools ?? 0);
  }
  const cached = count(usage.cachedContentTokenCount);
  atLeast(prompt, cached);
  atLeast(total, prompt ?? cached, tools, candidates, thoughts);
  return metrics(input, output, total, cached, null, thoughts, 1);
}

/** @param {unknown} value */
export function isoTime(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) throw new Error("missing_time");
  try {
    return /** @type {bigint} */ (Reflect.get(globalThis, "Temporal").Instant.from(value).epochNanoseconds);
  } catch { throw new Error("missing_time"); }
}

/** @param {unknown} value */
function seconds(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 253402300799) throw new Error("missing_time");
  return BigInt(value) * 1_000_000_000n;
}

/** @param {Fields} values @param {boolean} oa @param {boolean} nested */
function grouping(values, oa, nested) {
  const keys = oa ? OPENAI : ANTHROPIC;
  /** @type {Map<string, unknown>} */
  const dims = new Map();
  if (nested) for (const key in values) {
    if (!keys.includes(key) && key !== "model" && key !== "tags") throw new Error("invalid");
  }
  for (const key of keys) {
    if (!Object.hasOwn(values, key)) continue;
    let value = values[key];
    if (key === "actor" && isRecord(value)) {
      // Display labels are neither stable nor public identity evidence.
      const record = value;
      const actor = ["user_id", "service_account_id", "api_key_id", "id"].map(field => record[field] ?? null);
      if (!actor.some(Boolean) || actor.some(id => id !== null && (typeof id !== "string" || id.length > 256))) throw new Error("invalid");
      value = actor;
    } else if (value !== null && (key === "batch" ? typeof value !== "boolean"
      : typeof value !== "string" || !value || value.length > 256)) throw new Error("invalid");
    dims.set(key, value);
  }
  if (nested && values.tags != null) {
    if (!isRecord(values.tags)) throw new Error("invalid");
    for (const name in values.tags) if (name !== "claude_project") throw new Error("invalid");
    const tags = values.tags.claude_project;
    if (tags != null) {
      if (!isRecord(tags)) throw new Error("invalid");
      const names = [];
      for (const key in tags) {
        const value = tags[key];
        if (names.length >= 5 || !key || key.length > 256 || (value !== null && (typeof value !== "string" || value.length > 256))) throw new Error("invalid");
        names.push(key);
      }
      for (const key of names.sort()) dims.set("tag:" + key, tags[key]);
    }
  }
  return dims;
}

/** @param {keyof typeof MODELS} provider @param {unknown} name */
export function modelName(provider, name) {
  // Do not publish fine-tune suffixes, resource paths, custom account labels or free text.
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9.-]{0,95}$/.test(name) || !MODELS[provider].test(name)) throw new Error("missing_model");
  return name;
}

/** Classify once, even if a later counter is malformed. Empty means unattributable.
 * @param {unknown} item @param {unknown} [result] */
export function usageSource(item, result) {
  const raw = asObject(item);
  if (result !== undefined) {
    const row = asObject(result);
    if (row.object === "organization.usage.completions.result") return "openai_completions";
    if (Object.hasOwn(row, "requests") || Object.hasOwn(row, "rbac_group_id")) return "anthropic_analytics";
    return Object.hasOwn(row, "uncached_input_tokens") ? "anthropic_messages" : "";
  }
  if (isRecord(raw.group) && isRecord(raw.usage)) return "anthropic_analytics";
  if (raw.object === "response") return "openai_responses";
  return isRecord(raw.usageMetadata) ? "gemini_generate" : "";
}

/** @param {Fields} bucket @param {Fields} result @param {string} source */
function organization(bucket, result, source) {
  const oa = source === "openai_completions";
  const nested = bucket === result && isRecord(bucket.group);
  const grouped = nested ? asObject(bucket.group) : result;
  const usage = nested ? asObject(bucket.usage) : result;
  if (!oa && (!Object.hasOwn(usage, "uncached_input_tokens") || Object.hasOwn(usage, "object"))) throw new Error("invalid");
  const provider = oa ? "openai" : "anthropic";
  const model = modelName(provider, grouped.model);
  const start = oa ? seconds(bucket.start_time) : isoTime(bucket.starting_at);
  const end = oa ? seconds(bucket.end_time) : isoTime(bucket.ending_at);
  if (end <= start) throw new Error("missing_time");
  return {
    provider, model, start, end, source, dimensions: grouping(grouped, oa, nested),
    counts: oa ? openai(usage, true) : anthropic(usage, source === "anthropic_analytics"),
  };
}

/** @param {Fields} result @param {string} source */
function request(result, source) {
  const oa = source === "openai_responses";
  const provider = oa ? "openai" : "google";
  const model = modelName(provider, oa ? result.model : result.modelVersion);
  const start = oa ? seconds(result.created_at) : isoTime(result.createTime);
  const id = oa ? result.id : result.responseId;
  if (id != null && (typeof id !== "string" || !id || id.length > 256)) throw new Error("invalid");
  return {
    provider, model, start, end: start, source,
    counts: oa ? openai(asObject(result.usage), false) : google(asObject(result.usageMetadata)),
    shape: id ? "request" : "anonymous", identity: id || "",
  };
}

/** @typedef {{source:string, provider:string, model:string, counts:Counts, start:bigint, end:bigint, shape:string, identity:string, team?:string}} Fact */

/** @param {unknown} item @param {unknown} result @param {string} source */
export function usageFact(item, result, source) {
  if (!source || !isRecord(item)) throw new Error("invalid");
  return result !== undefined || source === "anthropic_analytics"
    ? organization(item, result === undefined ? item : asObject(result), source)
    : request(item, source);
}

// A null column on its own does not prove grouping. Another member of this same
// provider page can establish it, but a different file or a naked row cannot.
/** @param {ReturnType<typeof usageFact>[]} members @param {Fact[]} facts */
export function appendPage(members, facts) {
  const active = new Set();
  for (const row of members) if ("dimensions" in row) {
    for (const [key, value] of row.dimensions) if (value !== null) active.add(row.source + ":" + key);
  }
  for (const row of members) {
    if (!("dimensions" in row)) { facts.push(row); continue; }
    const { dimensions, ...fact } = row;
    const keys = [...dimensions.keys()].filter(key => active.has(row.source + ":" + key));
    const team = dimensions.get("rbac_group_id");
    facts.push({ ...fact, shape: JSON.stringify(keys), identity: JSON.stringify(keys.map(key => dimensions.get(key))),
      ...(typeof team === "string" ? { team } : {}) });
  }
}
