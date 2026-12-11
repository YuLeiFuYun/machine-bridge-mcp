// @ts-check
import { canonicalTrustedOrigin } from "./trusted-origin.mjs";

export const DEVICE_SESSION_CERTIFICATE_SCHEME = "device-session-certificate-v1";
export const DEVICE_SESSION_MAX_LIFETIME_SECONDS = 24 * 60 * 60;

/**
 * @param {{ publicJwk?: unknown, workerOrigin?: unknown, server?: unknown, version?: unknown, rootKeyId?: unknown, issuedAt?: unknown, expiresAt?: unknown, nonce?: unknown }} [input]
 * @returns {string}
 */
export function deviceSessionCertificateTranscript(input = {}) {
  const publicJwk = canonicalPublicJwk(input.publicJwk);
  return [
    DEVICE_SESSION_CERTIFICATE_SCHEME,
    requiredOrigin(input.workerOrigin),
    requiredText(input.server, "server", 1, 128),
    requiredText(input.version, "version", 1, 64),
    requiredText(input.rootKeyId, "root key id", 16, 128),
    JSON.stringify(publicJwk),
    requiredInteger(input.issuedAt, "issued at"),
    requiredInteger(input.expiresAt, "expires at"),
    requiredText(input.nonce, "nonce", 24, 128),
  ].join("\0");
}

/**
 * @param {unknown} value
 * @returns {{ crv: "P-256", kty: "EC", x: string, y: string }}
 */
export function canonicalPublicJwk(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("device session public key is invalid");
  const jwk = /** @type {Record<string, unknown>} */ (value);
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string" || jwk.d !== undefined) {
    throw new Error("device session public key is invalid");
  }
  if (!/^[A-Za-z0-9_-]{42,44}$/.test(jwk.x) || !/^[A-Za-z0-9_-]{42,44}$/.test(jwk.y)) {
    throw new Error("device session public key is invalid");
  }
  return { crv: "P-256", kty: "EC", x: jwk.x, y: jwk.y };
}

/** @param {unknown} value */
function requiredOrigin(value) {
  return canonicalTrustedOrigin(value, "device session Worker origin is invalid");
}

/** @param {unknown} value @param {string} label @param {number} minimum @param {number} maximum */
function requiredText(value, label, minimum, maximum) {
  if (typeof value !== "string" || value.length < minimum || value.length > maximum || /[\0\r\n]/.test(value)) {
    throw new Error(`device session ${label} is invalid`);
  }
  return value;
}

/** @param {unknown} value @param {string} label */
function requiredInteger(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error(`device session ${label} is invalid`);
  return String(value);
}
