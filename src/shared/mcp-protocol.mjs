// @ts-check
export const MCP_PROTOCOL_VERSION = "2026-07-28";
export const MCP_PROTOCOL_VERSIONS = Object.freeze([MCP_PROTOCOL_VERSION]);
export const MCP_HEADER_MISMATCH = -32020;
export const MCP_MISSING_REQUIRED_CLIENT_CAPABILITY = -32021;
export const MCP_UNSUPPORTED_PROTOCOL_VERSION = -32022;
export const MCP_REMOVED_PROTOCOL_MESSAGE = "MCP session protocol was removed; upgrade the client and use request-scoped metadata/server/discover";
const MCP_RESULT_COMPLETE = "complete";

const PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CLIENT_INFO_KEY = "io.modelcontextprotocol/clientInfo";
const CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";
const SUBSCRIPTION_ID_KEY = "io.modelcontextprotocol/subscriptionId";
const LOG_LEVELS = new Set(["debug", "info", "notice", "warning", "error", "critical", "alert", "emergency"]);
const META_KEY = /^(?:(?:[A-Za-z](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)*[A-Za-z](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/)?(?:[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?)?$/;
const MAX_MCP_JSON_DEPTH = 32;
const MAX_MCP_JSON_NODES = 4096;
const MAX_MCP_JSON_KEY_LENGTH = 256;
const MAX_RESOURCE_SUBSCRIPTIONS = 128;
const MAX_RESOURCE_SUBSCRIPTION_URI_LENGTH = 4096;

export class McpProtocolError extends Error {
  /** @param {number} code @param {string} message @param {unknown} [data] */
  constructor(code, message, data) {
    super(message);
    this.name = "McpProtocolError";
    this.code = code;
    this.data = data;
  }
}

/** @param {unknown} value @returns {Record<string, unknown>} */
export function asMcpObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : {};
}

/** @param {unknown} value */
function requestMeta(value) {
  return asMcpObject(asMcpObject(value).params)._meta;
}

/** @param {unknown} value @returns {string} */
export function requestProtocolVersion(value) {
  const version = asMcpObject(requestMeta(value))[PROTOCOL_VERSION_KEY];
  return typeof version === "string" ? version : "";
}

/** @param {unknown} value @param {readonly string[]} [supportedVersions] */
export function validateRequestMetadata(value, supportedVersions = MCP_PROTOCOL_VERSIONS) {
  const params = asMcpObject(asMcpObject(value).params);
  const meta = asMcpObject(params._meta);
  assertBoundedMcpJsonStructure(meta, "request metadata");
  const version = meta[PROTOCOL_VERSION_KEY];
  if (typeof version !== "string" || !version) {
    throw new McpProtocolError(-32602, `Missing required request metadata: ${PROTOCOL_VERSION_KEY}`);
  }
  if (!supportedVersions.includes(version)) {
    throw new McpProtocolError(MCP_UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
      supported: [...supportedVersions],
      requested: boundedProtocolVersion(version),
    });
  }
  validateMetaKeys(meta);
  const clientCapabilities = meta[CLIENT_CAPABILITIES_KEY];
  if (!isPlainObject(clientCapabilities)) {
    throw new McpProtocolError(-32602, `Missing required request metadata: ${CLIENT_CAPABILITIES_KEY}`);
  }
  validateClientCapabilities(clientCapabilities);
  const clientInfo = meta[CLIENT_INFO_KEY];
  if (clientInfo !== undefined && !isImplementation(clientInfo)) {
    throw new McpProtocolError(-32602, `Invalid request metadata: ${CLIENT_INFO_KEY}`);
  }
  const progressToken = meta.progressToken;
  if (progressToken !== undefined && !isProgressToken(progressToken)) {
    throw new McpProtocolError(-32602, "Invalid request metadata: progressToken");
  }
  const logLevel = meta["io.modelcontextprotocol/logLevel"];
  if (logLevel !== undefined && (typeof logLevel !== "string" || !LOG_LEVELS.has(logLevel))) {
    throw new McpProtocolError(-32602, "Invalid request metadata: io.modelcontextprotocol/logLevel");
  }
  return {
    version,
    clientCapabilities,
    clientInfo: clientInfo ?? null,
    progressToken,
    logLevel,
  };
}

/** @param {{ name: unknown, version: unknown, title?: unknown, description?: unknown }} input @returns {Record<string, string>} */
export function serverImplementation({ name, version, title, description }) {
  /** @type {Record<string, string>} */
  const implementation = { name: String(name), version: String(version) };
  if (title) implementation.title = String(title);
  if (description) implementation.description = String(description);
  return implementation;
}

/**
 * Add the schema-generation marker to a host-visible tool description. The marker
 * must be idempotent because Worker and stdio projections may be composed.
 * @param {Record<string, unknown>} tool
 * @param {unknown} generation
 */
export function tagToolSchemaGeneration(tool, generation) {
  const value = Number(generation);
  if (!Number.isSafeInteger(value) || value < 0) return tool;
  const suffix = `Tool schema generation ${value}.`;
  const description = typeof tool?.description === "string" ? tool.description.trim() : "";
  if (!description) return { ...tool, description: suffix };
  if (description.endsWith(suffix)) return tool;
  return { ...tool, description: `${description} ${suffix}` };
}

/** @param {Record<string, unknown>} [fields] @param {Record<string, unknown>} [serverInfo] @returns {Record<string, unknown>} */
export function completeResult(fields = {}, serverInfo) {
  return result(MCP_RESULT_COMPLETE, fields, serverInfo);
}

/** @param {Record<string, unknown>} [fields] @param {Record<string, unknown>} [serverInfo] @returns {Record<string, unknown>} */
export function taskCreatedResult(fields = {}, serverInfo) {
  const output = completeResult(fields, serverInfo);
  output.resultType = "task";
  return output;
}

/** @param {Record<string, unknown>} fields @param {{ ttlMs: unknown, cacheScope: unknown, serverInfo?: Record<string, unknown> }} options */
export function cacheableResult(fields, { ttlMs, cacheScope, serverInfo }) {
  const normalizedTtl = Number(ttlMs);
  if (!Number.isFinite(normalizedTtl) || normalizedTtl < 0) throw new Error("ttlMs must be a non-negative number");
  if (cacheScope !== "public" && cacheScope !== "private") throw new Error("cacheScope must be public or private");
  return completeResult({ ...fields, ttlMs: normalizedTtl, cacheScope }, serverInfo);
}

/** @param {{ supportedVersions: Iterable<string>, capabilities: Record<string, unknown>, instructions?: unknown, ttlMs?: number, serverInfo?: Record<string, unknown> }} input */
export function discoverResult({ supportedVersions, capabilities, instructions, ttlMs = 0, serverInfo }) {
  /** @type {Record<string, unknown>} */
  const fields = {
    supportedVersions: [...supportedVersions],
    capabilities: structuredClone(capabilities),
  };
  if (instructions) fields.instructions = String(instructions);
  return cacheableResult(fields, { ttlMs, cacheScope: "public", serverInfo });
}

/** @param {unknown} value */
export function validateSubscriptionRequest(value) {
  const notifications = asMcpObject(asMcpObject(value).params).notifications;
  if (!isPlainObject(notifications)) {
    throw new McpProtocolError(-32602, "subscriptions/listen requires a notifications object");
  }
  assertBoundedMcpJsonStructure(notifications, "subscription filter");
  for (const key of ["toolsListChanged", "promptsListChanged", "resourcesListChanged"]) {
    if (notifications[key] !== undefined && typeof notifications[key] !== "boolean") {
      throw new McpProtocolError(-32602, `Invalid subscriptions/listen notification filter: ${key}`);
    }
  }
  const resources = notifications.resourceSubscriptions;
  if (resources === undefined) {
    return Object.freeze({
      toolsListChanged: notifications.toolsListChanged === true,
      promptsListChanged: notifications.promptsListChanged === true,
      resourcesListChanged: notifications.resourcesListChanged === true,
      resourceSubscriptions: Object.freeze(/** @type {string[]} */ ([])),
    });
  }
  if (!Array.isArray(resources) || resources.length > MAX_RESOURCE_SUBSCRIPTIONS
      || resources.some((uri) => typeof uri !== "string" || !uri || uri.length > MAX_RESOURCE_SUBSCRIPTION_URI_LENGTH)) {
    throw new McpProtocolError(-32602, "Invalid subscriptions/listen notification filter: resourceSubscriptions");
  }
  return Object.freeze({
    toolsListChanged: notifications.toolsListChanged === true,
    promptsListChanged: notifications.promptsListChanged === true,
    resourcesListChanged: notifications.resourcesListChanged === true,
    resourceSubscriptions: Object.freeze(/** @type {string[]} */ ([...resources])),
  });
}

/** @param {string | number} requestId @param {Record<string, unknown>} [notifications] */
export function subscriptionAcknowledgement(requestId, notifications = {}) {
  return {
    jsonrpc: "2.0",
    method: "notifications/subscriptions/acknowledged",
    params: {
      notifications: structuredClone(notifications),
      _meta: { [SUBSCRIPTION_ID_KEY]: requestId },
    },
  };
}

/** @param {string | number} requestId */
export function emptySubscriptionAcknowledgement(requestId) {
  return subscriptionAcknowledgement(requestId);
}

/** @param {string | number} requestId */
export function toolsListChangedNotification(requestId) {
  return {
    jsonrpc: "2.0",
    method: "notifications/tools/list_changed",
    params: { _meta: { [SUBSCRIPTION_ID_KEY]: requestId } },
  };
}

/** @param {string | number} requestId @param {Record<string, unknown>} [serverInfo] */
export function subscriptionCompleteResult(requestId, serverInfo) {
  const output = completeResult({}, serverInfo);
  output._meta = { ...asMcpObject(output._meta), [SUBSCRIPTION_ID_KEY]: requestId };
  return output;
}

// `notifications/progress` is the only in-flight signal a client can use to distinguish a slow
// tool from a stalled one. `progress` must strictly increase for a given token, so callers pass
// elapsed milliseconds rather than a step counter that could repeat.
/** @param {{ progressToken: string | number, progress: number, total?: number, message?: string }} input */
export function progressNotification({ progressToken, progress, total, message }) {
  /** @type {{ progressToken: string | number, progress: number, total?: number, message?: string }} */
  const params = { progressToken, progress: Math.max(0, Number(progress) || 0) };
  if (total !== undefined) params.total = total;
  if (message) params.message = String(message);
  return { jsonrpc: "2.0", method: "notifications/progress", params };
}

// A valid tools/call with invalid tool-specific arguments is actionable tool
// feedback. Keep transport/request-shape errors on the JSON-RPC error channel.
/** @param {unknown} issues */
export function toolArgumentValidationError(issues) {
  return {
    error: {
      code: "invalid_request",
      message: "Tool arguments do not match the input schema",
      retryable: false,
      details: { side_effects_started: false, validation_issues: issues },
    },
  };
}

/** @param {Record<string, unknown> | undefined} serverInfo */
function serverInfoMeta(serverInfo) {
  return serverInfo ? { [SERVER_INFO_KEY]: structuredClone(serverInfo) } : undefined;
}

/** @param {string} resultType @param {Record<string, unknown>} fields @param {Record<string, unknown> | undefined} serverInfo @returns {Record<string, unknown>} */
function result(resultType, fields, serverInfo) {
  /** @type {Record<string, unknown>} */
  const output = { ...structuredClone(fields), resultType };
  const meta = serverInfoMeta(serverInfo);
  if (meta) output._meta = { ...asMcpObject(output._meta), ...meta };
  return output;
}

/** @param {unknown} value @param {string} [label] */
export function assertBoundedMcpJsonStructure(value, label = "MCP value") {
  /** @type {Array<{ value: unknown, depth: number }>} */
  const stack = [{ value, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    nodes += 1;
    if (nodes > MAX_MCP_JSON_NODES || current.depth > MAX_MCP_JSON_DEPTH) {
      throw new McpProtocolError(-32602, `${label} exceeds bounded structural limits`);
    }
    if (Array.isArray(current.value)) {
      if (current.value.length > MAX_MCP_JSON_NODES - nodes - stack.length) {
        throw new McpProtocolError(-32602, `${label} exceeds bounded structural limits`);
      }
      for (let index = 0; index < current.value.length; index += 1) {
        stack.push({ value: current.value[index], depth: current.depth + 1 });
      }
      continue;
    }
    if (!current.value || typeof current.value !== "object") continue;
    if (!isPlainObject(current.value)) throw new McpProtocolError(-32602, `${label} contains a non-JSON object`);
    for (const key in current.value) {
      if (!Object.hasOwn(current.value, key)) continue;
      if (key.length > MAX_MCP_JSON_KEY_LENGTH || stack.length + nodes >= MAX_MCP_JSON_NODES) {
        throw new McpProtocolError(-32602, `${label} exceeds bounded structural limits`);
      }
      stack.push({ value: current.value[key], depth: current.depth + 1 });
    }
  }
}

/** @param {Record<string, unknown>} meta */
function validateMetaKeys(meta) {
  for (const key in meta) {
    if (!Object.hasOwn(meta, key)) continue;
    if (key.length > MAX_MCP_JSON_KEY_LENGTH || !META_KEY.test(key)) {
      throw new McpProtocolError(-32602, "Invalid request metadata key");
    }
  }
}

/** @param {Record<string, unknown>} value */
function validateClientCapabilities(value) {
  validateCapabilityObject(value, "roots");
  validateCapabilityMap(value, "experimental");
  validateCapabilityFields(value, "sampling", ["context", "tools"]);
  validateCapabilityFields(value, "elicitation", ["form", "url"]);
  const extensions = value.extensions;
  if (extensions === undefined) return;
  if (!isPlainObject(extensions)) throw new McpProtocolError(-32602, "Invalid client capability: extensions");
  for (const key in extensions) {
    if (!Object.hasOwn(extensions, key)) continue;
    const settings = extensions[key];
    if (key.length > MAX_MCP_JSON_KEY_LENGTH || !key.includes("/") || !META_KEY.test(key) || !isPlainObject(settings)) {
      throw new McpProtocolError(-32602, "Invalid client extension capability");
    }
  }
}

/** @param {Record<string, unknown>} value @param {string} key */
function validateCapabilityObject(value, key) {
  if (value[key] !== undefined && !isPlainObject(value[key])) {
    throw new McpProtocolError(-32602, `Invalid client capability: ${key}`);
  }
}

/** @param {Record<string, unknown>} value @param {string} key */
function validateCapabilityMap(value, key) {
  validateCapabilityObject(value, key);
  const nested = value[key];
  if (!isPlainObject(nested)) return;
  for (const name in nested) {
    if (!Object.hasOwn(nested, name)) continue;
    if (name.length > MAX_MCP_JSON_KEY_LENGTH || !isPlainObject(nested[name])) {
      throw new McpProtocolError(-32602, `Invalid client capability: ${key}`);
    }
  }
}

/** @param {Record<string, unknown>} value @param {string} key @param {readonly string[]} fields */
function validateCapabilityFields(value, key, fields) {
  validateCapabilityObject(value, key);
  const nested = value[key];
  if (!isPlainObject(nested)) return;
  for (const field of fields) {
    if (nested[field] !== undefined && !isPlainObject(nested[field])) {
      throw new McpProtocolError(-32602, `Invalid client capability: ${key}.${field}`);
    }
  }
}

/** @param {string} value */
function boundedProtocolVersion(value) {
  return value.length <= 128 ? value : "<invalid-length>";
}

/** @param {unknown} value */
function isProgressToken(value) {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/** @param {unknown} value */
function isImplementation(value) {
  if (!isPlainObject(value) || typeof value.name !== "string" || typeof value.version !== "string") return false;
  for (const field of ["title", "description"]) {
    if (value[field] !== undefined && typeof value[field] !== "string") return false;
  }
  if (value.websiteUrl !== undefined && !isAbsoluteUri(value.websiteUrl)) return false;
  if (value.icons !== undefined && (!Array.isArray(value.icons) || !value.icons.every(isIcon))) return false;
  return true;
}

/** @param {unknown} value */
function isIcon(value) {
  if (!isPlainObject(value) || !isAbsoluteUri(value.src)) return false;
  if (value.mimeType !== undefined && typeof value.mimeType !== "string") return false;
  if (value.sizes !== undefined && (!Array.isArray(value.sizes) || !value.sizes.every((size) => typeof size === "string"))) return false;
  return value.theme === undefined || value.theme === "light" || value.theme === "dark";
}

/** @param {unknown} value */
function isAbsoluteUri(value) {
  if (typeof value !== "string" || !value) return false;
  try {
    return Boolean(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
