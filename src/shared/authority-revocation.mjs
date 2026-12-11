// @ts-check
const ACCOUNT_ID = /^acct_[A-Za-z0-9_-]{20,96}$/;
const CLIENT_ID = /^mcp_client_[A-Za-z0-9_-]{43}$/;
const FAMILY_ID = /^mcp_family_[A-Za-z0-9_-]{43}$/;

/**
 * @typedef {Readonly<{ accountId: string, accountVersion: number, clientId?: string, familyId?: string }>} AuthorityRevocation
 */

/**
 * @param {unknown} value
 * @returns {AuthorityRevocation | null}
 */
export function normalizeAuthorityRevocation(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = /** @type {Record<string, unknown>} */ (value);
  const accountId = record.account_id;
  const accountVersion = record.account_version;
  const clientId = record.client_id;
  const familyId = record.family_id;
  if (typeof accountId !== "string" || !ACCOUNT_ID.test(accountId)
      || typeof accountVersion !== "number" || !Number.isSafeInteger(accountVersion) || accountVersion <= 0) return null;
  if (clientId !== undefined && (typeof clientId !== "string" || !CLIENT_ID.test(clientId))) return null;
  if (familyId !== undefined && (typeof familyId !== "string" || !clientId || !FAMILY_ID.test(familyId))) return null;
  return Object.freeze({
    accountId,
    accountVersion,
    ...(typeof clientId === "string" ? { clientId } : {}),
    ...(typeof familyId === "string" ? { familyId } : {}),
  });
}

/**
 * @param {{ owner_kind?: unknown, owner_account_id?: unknown, owner_account_version?: unknown, owner_client_id?: unknown, owner_family_id?: unknown } | null | undefined} record
 * @param {AuthorityRevocation | null | undefined} revocation
 * @returns {boolean}
 */
export function recordMatchesAuthorityRevocation(record, revocation) {
  if (!record || !revocation || record.owner_kind !== "account") return false;
  if (record.owner_account_id !== revocation.accountId || record.owner_account_version !== revocation.accountVersion) return false;
  if (revocation.clientId && record.owner_client_id !== revocation.clientId) return false;
  if (revocation.familyId && record.owner_family_id !== revocation.familyId) return false;
  return true;
}
