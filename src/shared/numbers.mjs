// @ts-check

/**
 * Parse an integer input, fall back when it is not an integer, then clamp to bounds.
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} minimum
 * @param {number} maximum
 */
export function clampInteger(value, fallback, minimum, maximum) {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim()
      ? Number(value)
      : Number.NaN;
  const number = Number.isInteger(parsed) ? parsed : fallback;
  return Math.min(Math.max(number, minimum), maximum);
}

/**
 * Validate an optional safe-integer argument within [min, max], throwing when provided out of bounds.
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @param {(message: string) => Error} [createError]
 */
export function requireIntegerInRange(value, fallback, min, max, createError = (message) => new Error(message)) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || /** @type {number} */ (value) < min || /** @type {number} */ (value) > max) {
    throw createError(`expected an integer from ${min} to ${max}`);
  }
  return /** @type {number} */ (value);
}

/** @param {unknown} value @param {number} fallback */
export function positiveInteger(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const floored = Math.floor(number);
  return floored >= 1 ? floored : fallback;
}

/** @param {unknown} value @param {number} fallback */
export function nonNegativeInteger(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}
