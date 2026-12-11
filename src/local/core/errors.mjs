// @ts-check
import { Buffer } from "node:buffer";
import { settlementGuidance } from "../../shared/error-guidance.mjs";
import { positiveInteger } from "../../shared/numbers.mjs";

const ERROR_CODES = new Set([
  "cancelled", "timeout", "authentication_failed", "authorization_denied", "policy_denied",
  "invalid_request", "not_found", "conflict", "limit_exceeded", "permission_denied",
  "path_boundary", "network_error", "protocol_error", "unavailable", "integrity_error",
  "execution_failed", "internal_error",
]);

const RETRYABLE_CODES = new Set(["timeout", "network_error", "unavailable"]);

// One ceiling for every error string a caller can read, verbose or not. Two different
// caps for the same text only makes the message field and its debug copy disagree.
const MAX_PUBLIC_ERROR_MESSAGE_CHARS = 2000;

const MAX_PUBLIC_ERROR_DETAILS_BYTES = 512 * 1024;

const UNSAFE_ERROR_CONTROLS = /[\u0000-\u001f\u007f\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/**
 * @typedef {Object} BridgeErrorOptions
 * @property {unknown} [cause]
 * @property {boolean} [retryable]
 * @property {boolean} [expose]
 * @property {Record<string, unknown>} [details]
 */

export class BridgeError extends Error {
  /**
   * @param {string} [code]
   * @param {string} [message]
   * @param {BridgeErrorOptions} [options]
   */
  constructor(code, message, options = {}) {
    const normalizedCode = normalizeErrorCode(code);
    super(String(message || defaultMessage(normalizedCode)), options.cause ? { cause: options.cause } : undefined);
    this.name = "BridgeError";
    this.code = normalizedCode;
    this.retryable = options.retryable === undefined ? RETRYABLE_CODES.has(normalizedCode) : options.retryable === true;
    this.expose = options.expose !== false;
    this.details = isRecord(options.details) ? Object.freeze({ ...options.details }) : undefined;
  }
}

/**
 * @typedef {Object} NormalizeBridgeErrorOptions
 * @property {string} [defaultCode]
 * @property {string | ((error: unknown) => string)} [safeMessage]
 * @property {boolean} [expose]
 * @property {boolean} [retryable]
 */

/**
 * @param {unknown} error
 * @param {NormalizeBridgeErrorOptions} [options]
 * @returns {BridgeError}
 */
export function normalizeBridgeError(error, options = {}) {
  if (error instanceof BridgeError) return error;
  const code = errorCode(error, options.defaultCode);
  const message = typeof options.safeMessage === "function"
    ? options.safeMessage(error)
    : typeof options.safeMessage === "string"
      ? options.safeMessage
      : safeFallbackMessage(error, code);
  return new BridgeError(code, message, {
    cause: error instanceof Error ? error : undefined,
    expose: options.expose === true,
    retryable: options.retryable,
    details: executionFailureReason(error, code),
  });
}

/**
 * @param {any} error
 * @param {string} [fallback]
 * @returns {string}
 */
export function errorCode(error, fallback = "execution_failed") {
  if (error instanceof BridgeError) return error.code;
  const direct = normalizeErrorCode(error?.code, "");
  if (direct && ERROR_CODES.has(direct)) return direct;
  const nodeCode = String(error?.code || "").toUpperCase();
  if (["ENOENT", "ENOTDIR"].includes(nodeCode)) return "not_found";
  if (["EACCES", "EPERM", "EROFS"].includes(nodeCode)) return "permission_denied";
  if (["ETIMEDOUT", "ESOCKETTIMEDOUT"].includes(nodeCode)) return "timeout";
  if (["ECONNRESET", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN"].includes(nodeCode)) return "network_error";
  if (["EEXIST", "ENOTEMPTY", "EBUSY"].includes(nodeCode)) return "conflict";

  return normalizeErrorCode(fallback);
}

/**
 * @typedef {Object} PublicErrorOptions
 * @property {string} [defaultCode]
 * @property {string | ((error: unknown) => string)} [safeMessage]
 * @property {boolean} [expose]
 * @property {boolean} [retryable]
 * @property {boolean} [verbose]
 */

/**
 * @param {any} error
 * @param {PublicErrorOptions} [options]
 * @returns {Record<string, unknown>}
 */
export function publicError(error, options = {}) {
  const normalized = normalizeBridgeError(error, options);
  // Verbose diagnostics are an explicit, per-call decision made by a local boundary.
  // They are never derived from process-wide environment state, because the same
  // projection also serves remote relay callers.
  const verbose = options.verbose === true;
  const details = normalized.expose || verbose ? publicErrorDetails(normalized.details, verbose ? normalized : null) : undefined;
  const fallbackDetails = {};
  if (normalized.details?.reason) fallbackDetails.reason = normalized.details.reason;
  if (normalized.details?.stuck_loop_warning) fallbackDetails.stuck_loop_warning = normalized.details.stuck_loop_warning;
  if (normalized.details?.stuck_loop_pattern) fallbackDetails.stuck_loop_pattern = normalized.details.stuck_loop_pattern;
  const result = {
    code: normalized.code,
    message: publicErrorMessage(normalized.expose || verbose ? normalized.message : defaultMessage(normalized.code)),
    retryable: normalized.retryable,
    ...(details ? { details } : (Object.keys(fallbackDetails).length ? { details: fallbackDetails } : {})),
  };
  const remedy = settlementGuidance(result);
  return { ...result, ...(remedy ? { actionable_remedy: remedy } : {}) };
}

/**
 * A machine code is safe to publish even when the message is not: it names the failing
 * subsystem without leaking paths, arguments, or file contents. Callers otherwise only see
 * `execution_failed: operation failed`, which is not actionable.
 * @param {any} error
 * @param {string} code
 * @returns {Record<string, unknown> | undefined}
 */
function executionFailureReason(error, code) {
  if (code !== "execution_failed" && code !== "internal_error") return undefined;
  const machine = String(error?.code || "");
  if (!/^(?:MBM_[A-Z0-9_]+|E[A-Z]{2,})$/.test(machine)) return undefined;
  return { reason: machine.toLowerCase() };
}

/**
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
function normalizeErrorCode(value, fallback = "execution_failed") {
  const code = String(value || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 64);
  return ERROR_CODES.has(code) ? code : fallback;
}

/**
 * @param {unknown} error
 * @param {string} code
 * @returns {string}
 */
function safeFallbackMessage(error, code) {
  if (error instanceof Error && error.message) return String(error.message).slice(0, 2000);
  return defaultMessage(code);
}

/**
 * @param {string} code
 * @returns {string}
 */
function defaultMessage(code) {
  /** @type {Record<string, string>} */
  const messages = {
    cancelled: "operation cancelled",
    timeout: "operation timed out",
    authentication_failed: "authentication failed",
    authorization_denied: "authorization denied",
    policy_denied: "operation denied by policy",
    invalid_request: "invalid request",
    not_found: "requested resource was not found",
    conflict: "operation conflicts with current state",
    limit_exceeded: "operation exceeded a configured limit",
    permission_denied: "permission denied",
    path_boundary: "path is outside the configured boundary",
    network_error: "network operation failed",
    protocol_error: "protocol error",
    unavailable: "service is unavailable",
    integrity_error: "integrity check failed",
    internal_error: "internal error",
    execution_failed: "operation failed",
  };
  return messages[code] || messages.execution_failed;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function publicErrorMessage(value) {
  const normalized = String(value || "").replace(UNSAFE_ERROR_CONTROLS, " ").replace(/\s+/g, " ").trim();
  return (normalized || "operation failed").slice(0, MAX_PUBLIC_ERROR_MESSAGE_CHARS);
}

/**
 * @param {unknown} value
 * @param {BridgeError | null} [debugNormalized]
 * @returns {Record<string, unknown> | undefined}
 */
function publicErrorDetails(value, debugNormalized = null) {
  /** @type {Record<string, any> | undefined} */
  let target = isRecord(value) ? { ...value } : (debugNormalized ? {} : undefined);
  if (debugNormalized && target && !target.debug_error) {
    const causeObj = debugNormalized.cause && typeof debugNormalized.cause === "object" && "message" in debugNormalized.cause
      ? /** @type {{ message?: unknown }} */ (debugNormalized.cause)
      : null;
    target = {
      ...target,
      debug_error: {
        message: publicErrorMessage(debugNormalized.message),
        ...(debugNormalized.cause ? { cause: publicErrorMessage(causeObj?.message || debugNormalized.cause) } : {}),
      },
    };
  }
  if (!isRecord(target)) return undefined;
  try {
    const serialized = JSON.stringify(target, (_key, current) => {
      if (["bigint", "function", "symbol", "undefined"].includes(typeof current)) throw new TypeError("unsupported error detail");
      if (typeof current === "number" && !Number.isFinite(current)) throw new TypeError("unsupported error detail");
      return current;
    });
    if (!serialized || Buffer.byteLength(serialized) > MAX_PUBLIC_ERROR_DETAILS_BYTES) return undefined;
    return JSON.parse(serialized);
  } catch { return undefined; }
}

/**
 * @param {any} error
 * @returns {unknown}
 */
export function actionableGuidance(error) {
  return settlementGuidance({ code: errorCode(error), retryable: error?.retryable, details: error?.details });
}

export const MAX_TOOL_RESULT_BYTES = 7 * 1024 * 1024;

/**
 * @param {unknown} value
 * @param {{ maximumBytes?: number }} [options]
 */
export function normalizeToolResult(value, options = {}) {
  const maximumBytes = positiveInteger(options.maximumBytes, MAX_TOOL_RESULT_BYTES);
  let serialized;
  try {
    serialized = JSON.stringify(value, rejectUnsupportedJsonValue);
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError("internal_error", "tool returned a result that could not be serialized", {
      cause: error instanceof Error ? error : undefined,
      expose: false,
    });
  }
  if (typeof serialized !== "string") {
    throw new BridgeError("internal_error", "tool returned an unsupported result", { expose: false });
  }
  const bytes = Buffer.byteLength(serialized);
  if (bytes > maximumBytes) {
    throw new BridgeError("limit_exceeded", "tool result exceeded the relay response limit", {
      retryable: false,
      details: { maximum_bytes: maximumBytes, actual_bytes: bytes },
    });
  }
  try {
    return Object.freeze({ value: JSON.parse(serialized), bytes });
  } catch (error) {
    throw new BridgeError("internal_error", "tool result normalization failed", {
      cause: error instanceof Error ? error : undefined,
      expose: false,
    });
  }
}

/**
 * @param {string} _key
 * @param {unknown} current
 */
function rejectUnsupportedJsonValue(_key, current) {
  if (typeof current === "bigint" || typeof current === "function" || typeof current === "symbol" || typeof current === "undefined") {
    throw new BridgeError("internal_error", "tool returned a non-JSON value", { expose: false });
  }
  if (typeof current === "number" && !Number.isFinite(current)) {
    throw new BridgeError("internal_error", "tool returned a non-finite number", { expose: false });
  }
  return current;
}
