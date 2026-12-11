import nodeAssert from "node:assert/strict";
import { dpopJtiStorageKey, jwkThumbprint, verifyDpopProof } from "../src/worker/oauth/dpop.ts";
import { verifyP256Signature } from "../src/worker/oauth/device-session-verifier.ts";
import { handleDaemonHttpRelay } from "../src/worker/daemon/http-controller.ts";
import { DaemonRegistry } from "../src/worker/daemon/registry.ts";
import { WorkerObservability } from "../src/worker/core/observability.ts";
import { createDaemonHttpRelayHeaders } from "../src/local/transport/daemon-http-relay-protocol.mjs";
import { accountAdminAuthorized, handleAccountAdminOperation } from "../src/worker/oauth/account-admin.ts";
import { discardRequestBody, readBoundedText } from "../src/worker/core/http.ts";
import { handleOAuthClientAdminOperation } from "../src/worker/oauth/client-admin.ts";
import { OAUTH_CLIENT_REGISTRATION_REVISION } from "../src/worker/oauth/contracts.ts";
import { currentOAuthTokenAuthority, exchangeOAuthToken } from "../src/worker/oauth/oauth-tokens.ts";
import {
  acknowledgeAuthorityRevocation, authorityRevocationWireMessage, authorityRevocations, putWithAuthorityRevocation,
} from "../src/worker/oauth/authority-revocations.ts";
import { normalizeAuthorityRevocation, recordMatchesAuthorityRevocation } from "../src/shared/authority-revocation.mjs";
import { deriveRefreshReplacementPair } from "../src/worker/oauth/token-issuance.ts";
import {
  loadOAuthRefreshStore,
  recordConsumedRefreshToken,
  revokeOAuthRefreshFamily,
} from "../src/worker/oauth/refresh-families.ts";
import { oauthRefreshPersistenceEntries, saveOAuthRefreshStore } from "../src/worker/oauth/token-issuance.ts";
import {
  createAccount,
  emptyOAuthRefreshStore,
  emptyOAuthStore,
  pkceS256,
  sha256Hex,
} from "../src/worker/oauth/state.ts";
import { accountAdminRequestHeaders, generateAccountPassword } from "../src/local/state/account-admin.mjs";
import { createDeviceIdentity, createDeviceSessionIdentity, publicDeviceJwkJson } from "../src/local/state/device-identity.mjs";
import { createDpopFixture, createDpopProof } from "./test-dpop-proof.mjs";

const BASE = "https://bridge.example.test";
const SERVER = "machine-bridge-mcp";
const NOW = 1_800_000_000;
const CLIENT_ID = `mcp_client_${"c".repeat(43)}`;
const REDIRECT = "https://client.example.test/callback";
const VERSION = "3.0.0-beta.1";
const ADMIN_ROOT = createDeviceIdentity();
const ADMIN_SESSION = createDeviceSessionIdentity(ADMIN_ROOT, BASE, SERVER, VERSION, NOW * 1000);

async function testAdminAuthentication() {
  const body = JSON.stringify({ account_id: `acct_${"a".repeat(32)}` });
  const headers = accountAdminRequestHeaders({
    sessionIdentity: ADMIN_SESSION,
    origin: BASE,
    method: "DELETE",
    pathname: "/admin/accounts",
    body,
    now: NOW * 1000,
    nonce: "n".repeat(32),
  });
  const request = new Request(`${BASE}/admin/accounts`, { method: "DELETE", headers, body });
  const authorized = await accountAdminAuthorized(request, publicDeviceJwkJson(ADMIN_ROOT), BASE, SERVER, VERSION, NOW);
  assert(authorized?.nonce === "n".repeat(32), "valid device-signed admin request was rejected");
  assert(await authorized.request.text() === body, "admin authorization did not preserve the exact bounded request body for the operation parser");
  const otherRoot = createDeviceIdentity();
  assert(await accountAdminAuthorized(request, publicDeviceJwkJson(otherRoot), BASE, SERVER, VERSION, NOW) === null, "admin request was accepted under another device root");
  const staleHeaders = accountAdminRequestHeaders({
    sessionIdentity: ADMIN_SESSION, origin: BASE, method: "GET", pathname: "/admin/accounts", now: (NOW - 301) * 1000, nonce: "s".repeat(32),
  });
  assert(await accountAdminAuthorized(new Request(`${BASE}/admin/accounts`, { headers: staleHeaders }), publicDeviceJwkJson(ADMIN_ROOT), BASE, SERVER, VERSION, NOW) === null, "stale admin signature was accepted");
  const changedBody = new Request(`${BASE}/admin/accounts`, { method: "DELETE", headers, body: JSON.stringify({ changed: true }) });
  assert(await accountAdminAuthorized(changedBody, publicDeviceJwkJson(ADMIN_ROOT), BASE, SERVER, VERSION, NOW) === null, "admin signature was accepted for a changed body");
  const wrongVersion = await accountAdminAuthorized(request, publicDeviceJwkJson(ADMIN_ROOT), BASE, SERVER, "3.0.1", NOW);
  assert(wrongVersion === null, "admin session certificate was reusable for another Worker version");

  const oversizedBody = "x".repeat(128 * 1024);
  const oversizedHeaders = accountAdminRequestHeaders({
    sessionIdentity: ADMIN_SESSION, origin: BASE, method: "POST", pathname: "/admin/accounts", body: oversizedBody,
    now: NOW * 1000, nonce: "o".repeat(32),
  });
  const oversizedStream = streamedText(oversizedBody, 32 * 1024);
  const oversizedRequest = new Request(`${BASE}/admin/accounts`, {
    method: "POST", headers: oversizedHeaders, body: oversizedStream.stream, duplex: "half",
  });
  let oversizedError;
  try { await accountAdminAuthorized(oversizedRequest, publicDeviceJwkJson(ADMIN_ROOT), BASE, SERVER, VERSION, NOW); }
  catch (error) { oversizedError = error; }
  assert(oversizedError?.status === 413 && oversizedError?.code === "request_body_too_large",
    "signed oversized admin body was not rejected by the streaming byte bound");
  assert(oversizedStream.cancelled === true && oversizedStream.pulls <= 3,
    "signed oversized admin body continued reading after the 64 KiB authorization bound");

  const declaredBody = "{}";
  const declaredHeaders = accountAdminRequestHeaders({
    sessionIdentity: ADMIN_SESSION, origin: BASE, method: "POST", pathname: "/admin/accounts", body: declaredBody,
    now: NOW * 1000, nonce: "d".repeat(32),
  });
  declaredHeaders["content-length"] = String(128 * 1024);
  const declaredStream = streamedText(declaredBody, declaredBody.length);
  const declaredRequest = new Request(`${BASE}/admin/accounts`, {
    method: "POST", headers: declaredHeaders, body: declaredStream.stream, duplex: "half",
  });
  let declaredError;
  try { await accountAdminAuthorized(declaredRequest, publicDeviceJwkJson(ADMIN_ROOT), BASE, SERVER, VERSION, NOW); }
  catch (error) { declaredError = error; }
  assert(declaredError?.status === 413 && declaredError?.code === "request_body_too_large",
    "declared oversized signed admin body was not rejected before reading");
  assert(declaredStream.cancelled === true && declaredStream.pulls === 0,
    "declared oversized signed admin body consumed attacker-controlled bytes before cancellation");
}

async function testAccountOperations() {
  const store = emptyOAuthStore();
  let saves = 0;
  const revocations = [];
  const save = async (revocation) => { saves += 1; if (revocation) revocations.push(revocation); };
  const emptyList = await handleAccountAdminOperation({ request: request("GET", "/admin/accounts"), operation: "accounts", store, save, now: NOW });
  assert(emptyList.status === 200 && (await emptyList.json()).accounts.length === 0, "empty account list failed");

  const firstNonOwner = await handleAccountAdminOperation({
    request: request("POST", "/admin/accounts", { name: "reviewer.one", role: "reviewer", password: generateAccountPassword() }),
    operation: "accounts", store, save, now: NOW,
  });
  assert(firstNonOwner.status === 409, "first account was allowed to be non-owner");

  const ownerPassword = generateAccountPassword();
  const ownerResponse = await handleAccountAdminOperation({
    request: request("POST", "/admin/accounts", { name: "owner.one", role: "owner", password: ownerPassword }),
    operation: "accounts", store, save, now: NOW,
  });
  assert(ownerResponse.status === 201, "owner account creation failed");
  const owner = (await ownerResponse.json()).account;
  for (const body of [
    { name: ["array.name"], role: "reviewer", password: generateAccountPassword() },
    { name: "array.role", role: ["reviewer"], password: generateAccountPassword() },
  ]) {
    const coercedAccount = await handleAccountAdminOperation({
      request: request("POST", "/admin/accounts", body),
      operation: "accounts", store, save, now: NOW,
    });
    assert(coercedAccount.status === 400,
      "account administration coerced a non-string name or role into a valid account identity");
  }
  const duplicate = await handleAccountAdminOperation({
    request: request("POST", "/admin/accounts", { name: "owner.one", role: "owner", password: generateAccountPassword() }),
    operation: "accounts", store, save, now: NOW,
  });
  assert(duplicate.status === 409, "duplicate account name was accepted");

  const editorResponse = await handleAccountAdminOperation({
    request: request("POST", "/admin/accounts", { name: "editor.one", role: "editor", password: generateAccountPassword() }),
    operation: "accounts", store, save, now: NOW,
  });
  const editor = (await editorResponse.json()).account;
  const removeLastOwner = await handleAccountAdminOperation({
    request: request("PATCH", "/admin/accounts", { account_id: owner.account_id, active: false }),
    operation: "accounts", store, save, now: NOW + 1,
  });
  assert(removeLastOwner.status === 409, "last active owner could be disabled");

  const update = await handleAccountAdminOperation({
    request: request("PATCH", "/admin/accounts", { account_id: editor.account_id, role: "operator", display_name: "Build Operator" }),
    operation: "accounts", store, save, now: NOW + 2,
  });
  assert(update.status === 200 && (await update.json()).account.role === "operator", "account role update failed");
  const coercedUpdate = await handleAccountAdminOperation({
    request: request("PATCH", "/admin/accounts", { account_id: [editor.account_id], role: "reviewer" }),
    operation: "accounts", store, save, now: NOW + 2,
  });
  assert(coercedUpdate.status === 404 && store.accounts[editor.account_id].role === "operator",
    "array account id was coerced into account-administration authority");
  for (const inherited of ["constructor", "__proto__", "toString", "valueOf"]) {
    for (const [method, path, body] of [
      ["PATCH", "/admin/accounts", { account_id: inherited, role: "owner" }],
      ["DELETE", "/admin/accounts", { account_id: inherited }],
      ["POST", "/admin/accounts/rotate-password", { account_id: inherited, password: generateAccountPassword() }],
    ]) {
      const inheritedAccount = await handleAccountAdminOperation({
        request: request(method, path, body),
        operation: path.endsWith("rotate-password") ? "rotate-password" : "accounts",
        store, save, now: NOW + 2,
      });
      assert(inheritedAccount.status === 404,
        `prototype-shaped account id ${inherited} reached account administration through ${method}`);
    }
  }

  const badRotation = await handleAccountAdminOperation({
    request: request("POST", "/admin/accounts/rotate-password", { account_id: editor.account_id, password: "human-password" }),
    operation: "rotate-password", store, save, now: NOW + 3,
  });
  assert(badRotation.status === 400, "invalid generated-token password was accepted");
  const rotation = await handleAccountAdminOperation({
    request: request("POST", "/admin/accounts/rotate-password", { account_id: editor.account_id, password: generateAccountPassword() }),
    operation: "rotate-password", store, save, now: NOW + 4,
  });
  assert(rotation.status === 200, "valid account password rotation failed");

  const removed = await handleAccountAdminOperation({
    request: request("DELETE", "/admin/accounts", { account_id: editor.account_id }),
    operation: "accounts", store, save, now: NOW + 5,
  });
  assert(removed.status === 204 && !store.accounts[editor.account_id], "account removal failed");
  const unknown = await handleAccountAdminOperation({
    request: request("DELETE", "/admin/accounts", { account_id: editor.account_id }),
    operation: "accounts", store, save, now: NOW + 6,
  });
  assert(unknown.status === 404, "unknown account removal did not return not_found");
  assert(saves >= 4, "account mutations were not persisted");
  assert(revocations.length === 3
    && revocations[0]?.accountId === editor.account_id && revocations[0]?.accountVersion === 1
    && revocations[1]?.accountId === editor.account_id && revocations[1]?.accountVersion === 2
    && revocations[2]?.accountId === editor.account_id && revocations[2]?.accountVersion === 3,
  "account mutations did not revoke the exact previous account versions in commit order");
}

async function testClientOperations() {
  const store = emptyOAuthStore();
  const refreshStore = emptyOAuthRefreshStore();
  const account = await createAccount({ name: "owner.client", role: "owner", password: generateAccountPassword(), now: NOW });
  store.accounts[account.account_id] = account;
  store.clients[CLIENT_ID] = {
    client_id: CLIENT_ID, client_name: "Trusted Client", redirect_uris: [REDIRECT], created_at: NOW, last_used_at: NOW,
    has_been_authorized: true, registration_identity: `hmac-sha256:${"c".repeat(64)}`,
    registration_revision: OAUTH_CLIENT_REGISTRATION_REVISION,
    trusted_account_id: account.account_id, trusted_account_version: account.version, trusted_role: account.role, trusted_at: NOW,
  };
  store.tokens[`sha256:${"a".repeat(64)}`] = tokenRecord(account, NOW + 300);
  refreshStore.tokens[`sha256:${"b".repeat(64)}`] = { ...tokenRecord(account, NOW + 600), issued_at: NOW, family_expires_at: NOW + 1200 };
  const revocations = [];
  let saves = 0;
  const save = async (revocation) => { saves += 1; revocations.push(revocation); };
  const listed = await handleOAuthClientAdminOperation({ request: request("GET", "/admin/clients"), store, refreshStore, save, now: NOW });
  const listedBody = await listed.json();
  const clients = listedBody.clients;
  assert(clients.length === 1 && clients[0].active_access_tokens === 1 && clients[0].active_refresh_tokens === 1, "trusted client inventory lost token counts");
  assert(!Object.hasOwn(clients[0], "registration_revision") && !Object.hasOwn(clients[0], "registration_current"),
    "client inventory retained obsolete registration-compatibility status");
  assert(listedBody.maximum === 50, "client admin reported a capacity different from the DCR registration ceiling");
  const invalid = await handleOAuthClientAdminOperation({ request: request("DELETE", "/admin/clients", { client_id: "invalid" }), store, refreshStore, save, now: NOW });
  assert(invalid.status === 400, "invalid OAuth client id was accepted for revocation");
  const coerced = await handleOAuthClientAdminOperation({ request: request("DELETE", "/admin/clients", { client_id: [CLIENT_ID] }), store, refreshStore, save, now: NOW });
  assert(coerced.status === 400 && store.clients[CLIENT_ID], "array OAuth client id was coerced into revocation authority");
  const method = await handleOAuthClientAdminOperation({ request: request("POST", "/admin/clients", {}), store, refreshStore, save, now: NOW });
  assert(method.status === 405 && method.headers.get("allow") === "GET, DELETE", "client admin accepted an unsupported method");
  const unknown = await handleOAuthClientAdminOperation({ request: request("DELETE", "/admin/clients", { client_id: `mcp_client_${"z".repeat(43)}` }), store, refreshStore, save, now: NOW });
  assert(unknown.status === 404, "unknown OAuth client revocation did not return not_found");
  const removed = await handleOAuthClientAdminOperation({ request: request("DELETE", "/admin/clients", { client_id: CLIENT_ID }), store, refreshStore, save, now: NOW });
  assert(removed.status === 200 && !store.clients[CLIENT_ID], "trusted OAuth client was not removed");
  assert(Object.keys(store.tokens).length === 0 && Object.keys(refreshStore.tokens).length === 0, "client revocation retained access or refresh tokens");
  assert(saves === 1 && revocations[0]?.accountId === account.account_id
    && revocations[0]?.accountVersion === account.version && revocations[0]?.clientId === CLIENT_ID,
  "client revocation was not persisted with the bound account/client authority revocation");
}

async function testRefreshReplacementDerivation() {
  const seed = `mcp_rt_${"s".repeat(43)}`;
  const first = await deriveRefreshReplacementPair("deployment-secret", seed);
  const repeated = await deriveRefreshReplacementPair("deployment-secret", seed);
  const different = await deriveRefreshReplacementPair("deployment-secret", `mcp_rt_${"t".repeat(43)}`);
  assert(first.accessToken === repeated.accessToken && first.refreshToken === repeated.refreshToken,
    "refresh replacement derivation was not idempotent");
  assert(first.accessToken !== different.accessToken && first.refreshToken !== different.refreshToken,
    "refresh replacement derivation did not bind the consumed token");
  await expectReject(() => deriveRefreshReplacementPair("", seed), "derivation key");
  await expectReject(() => deriveRefreshReplacementPair("deployment-secret", "invalid"), "seed is invalid");
}

async function testTokenRotationAndReplay() {
  const store = emptyOAuthStore();
  const storage = new MemoryStorage();
  const account = await createAccount({ name: "owner.token", role: "owner", password: generateAccountPassword(), now: NOW });
  store.accounts[account.account_id] = account;
  store.clients[CLIENT_ID] = {
    client_id: CLIENT_ID, client_name: "Token Client", redirect_uris: [REDIRECT], created_at: NOW, last_used_at: NOW,
    has_been_authorized: true, trusted_account_id: account.account_id, trusted_account_version: account.version, trusted_role: account.role, trusted_at: NOW,
  };
  const verifier = "v".repeat(43);
  const code = `mcp_code_${"k".repeat(43)}`;
  store.codes[code] = {
    client_id: CLIENT_ID, account_id: account.account_id, account_version: account.version, role: account.role,
    redirect_uri: REDIRECT, code_challenge: await pkceS256(verifier), scope: `${SERVER} offline_access`, resource: `${BASE}/mcp`, expires_at: NOW + 300,
  };
  const familyRevocations = [];
  const options = {
    storage, tokenVersion: "token-version", serverName: SERVER,
    loadOAuthStore: async () => store,
    withLock: async (callback) => callback(),
    saveStores: async (oauthStore, refreshStore, revocation) => {
      familyRevocations.push(revocation);
      await putWithAuthorityRevocation(storage, { oauth: oauthStore, ...oauthRefreshPersistenceEntries(refreshStore) }, revocation);
    },
  };
  for (const [field, value, expectedError] of [
    ["grant_type", ["authorization_code"], "unsupported_grant_type"],
    ["code", [code], "invalid_grant"],
    ["client_id", [CLIENT_ID], "invalid_grant"],
    ["redirect_uri", [REDIRECT], "invalid_grant"],
    ["code_verifier", [verifier], "invalid_grant"],
    ["resource", [`${BASE}/mcp`], "invalid_target"],
  ]) {
    const response = await exchangeOAuthToken(jsonTokenRequest({
      grant_type: "authorization_code", code, client_id: CLIENT_ID, redirect_uri: REDIRECT,
      code_verifier: verifier, resource: `${BASE}/mcp`, [field]: value,
    }), BASE, options);
    assert(response.status === 400 && (await response.json()).error === expectedError,
      `OAuth authorization-code exchange coerced non-string ${field}`);
    assert(store.codes[code], `invalid ${field} consumed the authorization code`);
  }
  for (const [override, expectedName] of [
    [{ loadOAuthStore: async () => { throw new Error("simulated load failure"); } }, "oauth_token_stage_load_oauth"],
    [{ withLock: async () => { throw new Error("simulated lock failure"); } }, "oauth_token_stage_lock"],
  ]) {
    let stagedError;
    try {
      await exchangeOAuthToken(formTokenRequest({
        grant_type: "authorization_code", code, client_id: CLIENT_ID, redirect_uri: REDIRECT,
        code_verifier: verifier, resource: `${BASE}/mcp`,
      }), BASE, { ...options, ...override });
    } catch (error) { stagedError = error; }
    assert(stagedError?.name === expectedName, `authorization-code diagnostics lost ${expectedName}`);
  }
  const dpopKeys = await createDpopFixture();
  const dpopJtiKey = await dpopJtiStorageKey(await jwkThumbprint(dpopKeys.publicJwk));
  const dpopIssuedAt = Math.floor(Date.now() / 1000);
  const invalidDpopProof = await createDpopProof({
    ...dpopKeys, method: "POST", url: `${BASE}/oauth/token`, issuedAt: dpopIssuedAt,
    jti: "invalid-grant-proof-123456",
  });
  const invalidDpopGrant = await exchangeOAuthToken(formTokenRequest({
    grant_type: "authorization_code", code: `mcp_code_${"x".repeat(43)}`, client_id: CLIENT_ID,
    redirect_uri: REDIRECT, code_verifier: verifier, resource: `${BASE}/mcp`,
  }, { DPoP: invalidDpopProof }), BASE, options);
  assert(invalidDpopGrant.status === 400, "invalid DPoP grant was not rejected");
  assert(await storage.get(dpopJtiKey) === undefined, "invalid OAuth credentials consumed DPoP replay capacity");

  const dpopCode = `mcp_code_${"d".repeat(43)}`;
  store.codes[dpopCode] = { ...store.codes[code] };
  const validDpopProof = await createDpopProof({
    ...dpopKeys, method: "POST", url: `${BASE}/oauth/token`, issuedAt: dpopIssuedAt,
    jti: "valid-grant-proof-12345678",
  });
  const dpopExchange = await exchangeOAuthToken(formTokenRequest({
    grant_type: "authorization_code", code: dpopCode, client_id: CLIENT_ID,
    redirect_uri: REDIRECT, code_verifier: verifier, resource: `${BASE}/mcp`,
  }, { DPoP: validDpopProof }), BASE, options);
  const dpopPair = await dpopExchange.json();
  assert(dpopExchange.status === 200 && dpopPair.token_type === "DPoP", "valid DPoP authorization-code exchange failed");
  assert(await storage.get(dpopJtiKey), "successful DPoP grant did not consume a replay marker");
  const dpopRefreshProof = await createDpopProof({
    ...dpopKeys, method: "POST", url: `${BASE}/oauth/token`, issuedAt: dpopIssuedAt,
    jti: "valid-refresh-proof-1234567",
  });
  const dpopRefresh = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: dpopPair.refresh_token, client_id: CLIENT_ID,
    resource: `${BASE}/mcp`, scope: `${SERVER} offline_access`,
  }, { DPoP: dpopRefreshProof }), BASE, options);
  assert(dpopRefresh.status === 200, "DPoP-bound refresh rotation failed");
  const replayedDpopProof = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: dpopPair.refresh_token, client_id: CLIENT_ID,
    resource: `${BASE}/mcp`, scope: `${SERVER} offline_access`,
  }, { DPoP: dpopRefreshProof }), BASE, options);
  assert(replayedDpopProof.status === 400 && (await replayedDpopProof.json()).error === "invalid_dpop_proof",
    "replayed DPoP proof consumed a concurrent refresh retry");

  const exchange = await exchangeOAuthToken(formTokenRequest({
    grant_type: "authorization_code", code, client_id: CLIENT_ID, redirect_uri: REDIRECT, code_verifier: verifier, resource: `${BASE}/mcp`,
  }), BASE, options);
  assert(exchange.status === 200, "authorization code exchange failed");
  const first = await exchange.json();
  assert(first.expires_in === 900 && first.token_type === "Bearer" && first.refresh_token, "token pair response is incomplete");
  assert(!store.codes[code], "authorization code remained reusable");

  const staleCode = `mcp_code_${"s".repeat(43)}`;
  store.codes[staleCode] = {
    client_id: CLIENT_ID, account_id: account.account_id, account_version: account.version, role: account.role,
    redirect_uri: REDIRECT, code_challenge: await pkceS256(verifier), scope: `${SERVER} offline_access`, resource: `${BASE}/mcp`, expires_at: NOW + 300,
  };
  const staleInitial = await exchangeOAuthToken(formTokenRequest({
    grant_type: "authorization_code", code: staleCode, client_id: CLIENT_ID,
    redirect_uri: REDIRECT, code_verifier: verifier, resource: `${BASE}/mcp`,
  }), BASE, options);
  const staleA = await staleInitial.json();
  assert(staleInitial.status === 200, "stale-refresh fixture authorization-code exchange failed");
  const staleRotationOne = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: staleA.refresh_token, client_id: CLIENT_ID, resource: `${BASE}/mcp`,
  }), BASE, options);
  const staleB = await staleRotationOne.json();
  assert(staleRotationOne.status === 200, "first stale-refresh fixture rotation failed");
  const staleRotationTwo = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: staleB.refresh_token, client_id: CLIENT_ID, resource: `${BASE}/mcp`,
  }), BASE, options);
  const staleC = await staleRotationTwo.json();
  assert(staleRotationTwo.status === 200, "second stale-refresh fixture rotation failed");
  const staleAccessKey = `sha256:${await sha256Hex(staleC.access_token)}`;
  const staleAccessRecord = structuredClone(store.tokens[staleAccessKey]);
  const staleReplay = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: staleA.refresh_token, client_id: CLIENT_ID, resource: `${BASE}/mcp`,
  }), BASE, options);
  assert(staleReplay.status === 400 && (await staleReplay.json()).error === "invalid_grant",
    "an older consumed refresh token reactivated its already-rotated replacement");
  const staleState = await loadOAuthRefreshStore(store, storage);
  const actualStaleFamily = staleState.revoked_families[staleState.consumed[`sha256:${await sha256Hex(staleA.refresh_token)}`]?.family_id]
    ? staleState.consumed[`sha256:${await sha256Hex(staleA.refresh_token)}`].family_id
    : "";
  assert(actualStaleFamily && !Object.values(staleState.tokens).some((token) => token.family_id === actualStaleFamily),
    "stale refresh replay did not revoke the entire token family");
  assert(!Object.hasOwn(store.tokens, staleAccessKey), "stale refresh replay left the newest access token active");
  store.tokens[staleAccessKey] = staleAccessRecord;
  assert(await currentOAuthTokenAuthority(store, staleAccessKey, "token-version", SERVER, BASE, staleState.revoked_families) === null
      && !Object.hasOwn(store.tokens, staleAccessKey),
    "access-token validation accepted a token whose refresh-token family had been revoked");

  for (const [field, value, expectedError] of [
    ["grant_type", ["refresh_token"], "unsupported_grant_type"],
    ["refresh_token", [first.refresh_token], "invalid_grant"],
    ["client_id", [CLIENT_ID], "invalid_grant"],
    ["resource", [`${BASE}/mcp`], "invalid_target"],
    ["scope", [`${SERVER} offline_access`], "invalid_scope"],
  ]) {
    const response = await exchangeOAuthToken(jsonTokenRequest({
      grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: CLIENT_ID,
      resource: `${BASE}/mcp`, scope: `${SERVER} offline_access`, [field]: value,
    }), BASE, options);
    assert(response.status === 400 && (await response.json()).error === expectedError,
      `OAuth refresh exchange coerced non-string ${field}`);
  }

  const refresh = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: CLIENT_ID, resource: `${BASE}/mcp`, scope: `${SERVER} offline_access`,
  }), BASE, options);
  assert(refresh.status === 200, "refresh token rotation failed");
  const second = await refresh.json();
  assert(second.refresh_token !== first.refresh_token && second.access_token !== first.access_token, "refresh rotation reused token material");

  const malformedRefresh = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: "not-a-refresh-token", client_id: CLIENT_ID,
  }), BASE, options);
  assert(malformedRefresh.status === 400 && (await malformedRefresh.json()).error === "invalid_grant",
    "malformed refresh token did not use the bounded invalid-grant path");
  for (const [overrides, expected] of [
    [{ client_id: `mcp_client_${"x".repeat(43)}` }, "invalid_grant"],
    [{ resource: "https://other.example.test/mcp" }, "invalid_target"],
    [{ scope: `${SERVER} unknown_scope` }, "invalid_scope"],
  ]) {
    const rejected = await exchangeOAuthToken(formTokenRequest({
      grant_type: "refresh_token", refresh_token: second.refresh_token, client_id: CLIENT_ID,
      resource: `${BASE}/mcp`, scope: `${SERVER} offline_access`, ...overrides,
    }), BASE, options);
    assert(rejected.status === 400 && (await rejected.json()).error === expected,
      `refresh grant validation did not reject ${expected}`);
  }

  const retryOne = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: CLIENT_ID, resource: `${BASE}/mcp`,
  }), BASE, options);
  const retryOnePair = await retryOne.json();
  assert(retryOne.status === 200
    && retryOnePair.refresh_token === second.refresh_token
    && retryOnePair.access_token === second.access_token,
  "first concurrent refresh retry did not reproduce the original replacement pair");
  const retryTwo = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: CLIENT_ID, resource: `${BASE}/mcp`,
  }), BASE, options);
  const retryTwoPair = await retryTwo.json();
  assert(retryTwo.status === 200
    && retryTwoPair.refresh_token === second.refresh_token
    && retryTwoPair.access_token === second.access_token,
  "second bounded concurrent refresh retry created a divergent credential branch");
  const retryOverflow = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: CLIENT_ID, resource: `${BASE}/mcp`,
  }), BASE, options);
  assert(retryOverflow.status === 429 && (await retryOverflow.json()).error === "temporarily_unavailable", "refresh retry budget was not bounded");

  const refreshKey = `sha256:${await sha256Hex(first.refresh_token)}`;
  const persistedRefresh = await loadOAuthRefreshStore(store, storage);
  persistedRefresh.consumed[refreshKey].consumed_at = Math.floor(Date.now() / 1000) - 60;
  persistedRefresh.consumed[refreshKey].retry_until = Math.floor(Date.now() / 1000) - 30;
  await saveOAuthRefreshStore(storage, persistedRefresh);
  const replay = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: CLIENT_ID, resource: `${BASE}/mcp`,
  }), BASE, options);
  assert(replay.status === 400 && (await replay.json()).error === "invalid_grant", "post-grace refresh-token replay was not rejected");
  const familyId = persistedRefresh.consumed[refreshKey].family_id;
  assert(familyRevocations.at(-1)?.accountId === account.account_id
    && familyRevocations.at(-1)?.accountVersion === account.version
    && familyRevocations.at(-1)?.clientId === CLIENT_ID
    && familyRevocations.at(-1)?.familyId === familyId,
  "post-grace refresh replay did not persist the bound authority-family revocation");
  assert(!Object.values(store.tokens).some((token) => token.family_id === familyId), "post-grace replay did not revoke the complete access-token family");
  const finalRefreshStore = await loadOAuthRefreshStore(store, storage);
  assert(!Object.values(finalRefreshStore.tokens).some((token) => token.family_id === familyId), "post-grace replay retained refresh tokens");

  const narrowCode = `mcp_code_${"n".repeat(43)}`;
  store.codes[narrowCode] = {
    client_id: CLIENT_ID, account_id: account.account_id, account_version: account.version, role: account.role,
    redirect_uri: REDIRECT, code_challenge: await pkceS256(verifier), scope: `${SERVER} offline_access`, resource: `${BASE}/mcp`, expires_at: NOW + 300,
  };
  const narrowInitial = await exchangeOAuthToken(formTokenRequest({
    grant_type: "authorization_code", code: narrowCode, client_id: CLIENT_ID,
    redirect_uri: REDIRECT, code_verifier: verifier, resource: `${BASE}/mcp`,
  }), BASE, options);
  const narrowInitialPair = await narrowInitial.json();
  assert(narrowInitial.status === 200, "narrow-scope refresh fixture authorization-code exchange failed");
  const narrowed = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: narrowInitialPair.refresh_token, client_id: CLIENT_ID,
    resource: `${BASE}/mcp`, scope: SERVER,
  }), BASE, options);
  const narrowedPair = await narrowed.json();
  assert(narrowed.status === 200 && narrowedPair.scope === SERVER, "refresh-token access scope could not be narrowed to an originally granted subset");
  const narrowedAccessKey = `sha256:${await sha256Hex(narrowedPair.access_token)}`;
  assert(store.tokens[narrowedAccessKey]?.scope === SERVER, "narrowed refresh response did not persist the access token's reduced scope");
  const narrowedRefreshKey = `sha256:${await sha256Hex(narrowedPair.refresh_token)}`;
  const afterNarrow = await loadOAuthRefreshStore(store, storage);
  assert(afterNarrow.tokens[narrowedRefreshKey]?.scope === `${SERVER} offline_access`, "replacement refresh token inherited the narrowed access scope instead of the original grant");
  const consumedNarrowKey = `sha256:${await sha256Hex(narrowInitialPair.refresh_token)}`;
  assert(afterNarrow.consumed[consumedNarrowKey]?.access_scope === SERVER, "consumed refresh marker did not retain the access scope needed for idempotent retry");
  const narrowedRetry = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: narrowInitialPair.refresh_token, client_id: CLIENT_ID,
    resource: `${BASE}/mcp`, scope: SERVER,
  }), BASE, options);
  const narrowedRetryPair = await narrowedRetry.json();
  assert(narrowedRetry.status === 200
    && narrowedRetryPair.access_token === narrowedPair.access_token
    && narrowedRetryPair.refresh_token === narrowedPair.refresh_token
    && narrowedRetryPair.scope === SERVER,
  "same-scope concurrent retry did not reproduce the narrowed token pair");
  const widenedRetry = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: narrowInitialPair.refresh_token, client_id: CLIENT_ID,
    resource: `${BASE}/mcp`,
  }), BASE, options);
  assert(widenedRetry.status === 400 && (await widenedRetry.json()).error === "invalid_scope",
    "changed-scope retry of a consumed refresh token was allowed to reinterpret a deterministic access token");
  assert(store.tokens[narrowedAccessKey]?.scope === SERVER, "changed-scope retry widened the already issued deterministic access token");

  const corruptCode = `mcp_code_${"q".repeat(43)}`;
  store.codes[corruptCode] = {
    client_id: CLIENT_ID, account_id: account.account_id, account_version: account.version, role: account.role,
    redirect_uri: REDIRECT, code_challenge: await pkceS256(verifier), scope: "offline_access", resource: `${BASE}/mcp`, expires_at: NOW + 300,
  };
  const corruptCodeExchange = await exchangeOAuthToken(formTokenRequest({
    grant_type: "authorization_code", code: corruptCode, client_id: CLIENT_ID,
    redirect_uri: REDIRECT, code_verifier: verifier, resource: `${BASE}/mcp`,
  }), BASE, options);
  assert(corruptCodeExchange.status === 400 && (await corruptCodeExchange.json()).error === "invalid_grant",
    "persisted authorization code without the MCP resource scope minted credentials");

  const corruptRefreshStore = await storage.get("oauth-refresh");
  corruptRefreshStore.tokens[narrowedRefreshKey].scope = "offline_access";
  await storage.put("oauth-refresh", corruptRefreshStore);
  const corruptRefresh = await exchangeOAuthToken(formTokenRequest({
    grant_type: "refresh_token", refresh_token: narrowedPair.refresh_token, client_id: CLIENT_ID, resource: `${BASE}/mcp`,
  }), BASE, options);
  assert(corruptRefresh.status === 400 && (await corruptRefresh.json()).error === "invalid_grant",
    "persisted refresh token without the MCP resource scope remained rotatable");

  const unsupported = await exchangeOAuthToken(formTokenRequest({ grant_type: "password" }), BASE, options);
  assert(unsupported.status === 400 && (await unsupported.json()).error === "unsupported_grant_type", "unsupported OAuth grant was accepted");
}

async function testRefreshStateLifecycle() {
  const account = await createAccount({ name: "owner.refresh", role: "owner", password: generateAccountPassword(), now: NOW });
  const oauthStore = emptyOAuthStore();
  oauthStore.accounts[account.account_id] = account;
  oauthStore.clients[CLIENT_ID] = {
    client_id: CLIENT_ID, client_name: "Refresh Client", redirect_uris: [REDIRECT], created_at: NOW, last_used_at: NOW,
    has_been_authorized: true, trusted_account_id: account.account_id, trusted_account_version: account.version, trusted_role: account.role, trusted_at: NOW,
  };
  const refreshStore = emptyOAuthRefreshStore();
  const family = `mcp_family_${"f".repeat(43)}`;
  const activeHash = `sha256:${"d".repeat(64)}`;
  refreshStore.tokens[activeHash] = { ...tokenRecord(account, NOW + 600), family_id: family, issued_at: NOW, family_expires_at: NOW + 1200 };
  const expiredHash = `sha256:${"e".repeat(64)}`;
  refreshStore.tokens[expiredHash] = { ...tokenRecord(account, 2), family_id: `mcp_family_${"g".repeat(43)}`, issued_at: 1, family_expires_at: 3 };
  const storage = new MemoryStorage(oauthRefreshPersistenceEntries(refreshStore));
  const loaded = await loadOAuthRefreshStore(oauthStore, storage);
  assert(loaded.tokens[activeHash] && !loaded.tokens[expiredHash], "refresh-state load did not prune expired records");

  const accessHash = `sha256:${"f".repeat(64)}`;
  oauthStore.tokens[accessHash] = { ...tokenRecord(account, NOW + 300), family_id: family };
  recordConsumedRefreshToken(oauthStore, loaded, `sha256:${"1".repeat(64)}`, loaded.tokens[activeHash], NOW + 1200, NOW);
  revokeOAuthRefreshFamily(oauthStore, loaded, family, NOW + 1200);
  assert(!loaded.tokens[activeHash] && !oauthStore.tokens[accessHash] && loaded.revoked_families[family], "refresh family revocation was incomplete");
}


async function testRequestBodyStreamingBoundaries() {
  const discardedBody = countedBody(8);
  const discarded = await discardRequestBody({
    headers: new Headers(), body: discardedBody.stream,
  }, 16);
  assert(discarded.exceeded === true && discarded.bytes_read === 17,
    "discarded request body did not stop at the bounded overflow marker");
  assert(discardedBody.cancelled === true && discardedBody.pulls <= 3,
    "discarded oversized request continued consuming attacker-controlled body data");

  const exact = await readBoundedText(new Request(`${BASE}/mcp`, { method: "POST", body: "exact" }), 5);
  assert(exact === "exact", "bounded body reader changed an exact-limit payload");

  const oversizedBody = countedBody(3);
  let oversized;
  try {
    await readBoundedText({ headers: new Headers(), body: oversizedBody.stream }, 4);
  } catch (error) { oversized = error; }
  assert(oversized?.status === 413 && oversized?.code === "request_body_too_large",
    "bounded body reader did not reject an oversized stream");
  assert(oversizedBody.cancelled === true && oversizedBody.pulls <= 2,
    "bounded body reader drained data after the size limit was known");

  let declaredCancelled = false;
  const declared = await discardRequestBody({
    headers: new Headers({ "content-length": "1000" }),
    body: new ReadableStream({
      pull(controller) { controller.enqueue(new TextEncoder().encode("small")); },
      cancel() { declaredCancelled = true; },
    }, { highWaterMark: 0 }),
  }, 8);
  assert(declared.exceeded === true && declared.bytes_read === 0 && declaredCancelled,
    "declared oversized body was read instead of being cancelled immediately");
}

function streamedText(text, chunkBytes) {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1;
      if (offset >= bytes.byteLength) { controller.close(); return; }
      const end = Math.min(bytes.byteLength, offset + chunkBytes);
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
      if (offset >= bytes.byteLength) controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  return { stream, get pulls() { return pulls; }, get cancelled() { return cancelled; } };
}

function countedBody(chunkBytes) {
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(chunkBytes));
      if (pulls >= 16) controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  return {
    stream,
    get pulls() { return pulls; },
    get cancelled() { return cancelled; },
  };
}

function tokenRecord(account, expiresAt) {
  return {
    client_id: CLIENT_ID, account_id: account.account_id, account_version: account.version, role: account.role,
    scope: `${SERVER} offline_access`, resource: `${BASE}/mcp`, version: "token-version",
    family_id: `mcp_family_${"f".repeat(43)}`, expires_at: expiresAt,
  };
}

function request(method, pathname, body) {
  return new Request(`${BASE}${pathname}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function formTokenRequest(body, headers = {}) {
  return new Request(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(body),
  });
}

function jsonTokenRequest(body, headers = {}) {
  return new Request(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function testAuthorityWritesAvoidBulkPut() {
  const storage = new MemoryStorage();
  const ordinaryPut = storage.put.bind(storage);
  let bulkPutCalled = false;
  storage.put = async (key, value) => {
    if (key && typeof key === "object") {
      bulkPutCalled = true;
      throw new Error("synthetic bulk put rejection");
    }
    return ordinaryPut(key, value);
  };
  await putWithAuthorityRevocation(storage, {
    oauth: { marker: "oauth" },
    "oauth-refresh": { marker: "refresh" },
  });
  assert(bulkPutCalled === false, "authority persistence returned to the deployment-incompatible bulk put path");
  assert(storage.values.get("oauth")?.marker === "oauth" && storage.values.get("oauth-refresh")?.marker === "refresh",
    "authority persistence transaction did not commit every protected state entry");
  await expectReject(() => putWithAuthorityRevocation(storage, {
    "authority-revocations": { schema_version: 1, records: [] },
  }), "protected writes cannot replace the authority revocation queue");
  assert(!storage.values.has("authority-revocations"), "reserved authority queue key was writable through protected-state entries");
}

async function testAuthorityRevocationQueue() {
  const storage = new MemoryStorage();
  const accountId = `acct_${"q".repeat(32)}`;
  const clientId = `mcp_client_${"q".repeat(43)}`;
  const familyId = `mcp_family_${"q".repeat(43)}`;
  const family = { accountId, accountVersion: 7, clientId, familyId };
  await putWithAuthorityRevocation(storage, { oauth: { marker: 1 } }, family, NOW);
  let queued = await authorityRevocations(storage);
  assert(queued.length === 1 && storage.values.get("oauth")?.marker === 1,
    "authority revocation was not committed with its protected state mutation");
  const wire = authorityRevocationWireMessage(queued[0]);
  assert(wire.type === "authority_revoke" && wire.family_id === familyId
    && recordMatchesAuthorityRevocation({
      owner_kind: "account", owner_account_id: accountId, owner_account_version: 7,
      owner_client_id: clientId, owner_family_id: familyId,
    }, family), "authority revocation wire/matcher lost the exact principal binding");
  await putWithAuthorityRevocation(storage, { oauth: { marker: 2 } }, { accountId, accountVersion: 7 }, NOW + 1);
  queued = await authorityRevocations(storage);
  assert(queued.length === 1 && !queued[0].client_id,
    "account-wide authority revocation did not subsume narrower client/family entries");
  assert(await acknowledgeAuthorityRevocation(storage, queued[0].id), "authority revocation acknowledgement did not remove the durable obligation");
  assert((await authorityRevocations(storage)).length === 0, "acknowledged authority revocation remained queued");
  assert(!await acknowledgeAuthorityRevocation(storage, "invalid"), "invalid authority revocation acknowledgement was accepted");
}

async function testAuthorityRevocationCapacityBudget() {
  const records = [];
  for (let index = 0; index < 1_024; index += 1) {
    const suffix = index.toString(36).padStart(6, "0");
    records.push({
      id: `revoke_${"r".repeat(37)}${suffix}`,
      account_id: `acct_${"a".repeat(90)}${suffix}`,
      account_version: Number.MAX_SAFE_INTEGER,
      client_id: `mcp_client_${"c".repeat(37)}${suffix}`,
      family_id: `mcp_family_${"f".repeat(37)}${suffix}`,
      queued_at: Number.MAX_SAFE_INTEGER,
    });
  }
  const queue = { schema_version: 1, records };
  const encodedBytes = new TextEncoder().encode(JSON.stringify(queue)).byteLength;
  assert(encodedBytes < 512_000,
    "maximum authority revocation queue no longer retains a conservative single-value size budget");
  const storage = new MemoryStorage({ "authority-revocations": queue });
  assert((await authorityRevocations(storage)).length === 1_024,
    "maximum bounded authority revocation queue was rejected");
  await storage.put("authority-revocations", { ...queue, future_payload: "x" });
  await expectReject(() => authorityRevocations(storage), "authority revocation state is invalid");
  await storage.put("authority-revocations", { schema_version: 1, records: [{ ...records[0], future_payload: "x" }] });
  await expectReject(() => authorityRevocations(storage), "authority revocation state is invalid");
  await storage.put("authority-revocations", { schema_version: 1, records: [...records, records[0]] });
  await expectReject(() => authorityRevocations(storage), "authority revocation state is invalid");

  // Collapsing the most populous multi-record (account_id, account_version) frees capacity for an unrelated account.
  const sharedAccount = `acct_${"s".repeat(43)}`;
  const sharedClient = `mcp_client_${"q".repeat(43)}`;
  const distinctTail = records.slice(20);
  const floodRecords = Array.from({ length: 20 }, (_, i) => ({
    id: `revoke_${"q".repeat(37)}${String(i).padStart(6, "0")}`,
    account_id: sharedAccount,
    account_version: 2,
    client_id: sharedClient,
    family_id: `mcp_family_${"q".repeat(37)}${String(i).padStart(6, "0")}`,
    queued_at: 100 + i,
  }));
  const sharedFloodStorage = new MemoryStorage({
    "authority-revocations": { schema_version: 1, records: [...floodRecords, ...distinctTail] },
  });
  const newcomer = `acct_${"n".repeat(43)}`;
  await putWithAuthorityRevocation(sharedFloodStorage, { "state:k": "v" }, {
    accountId: newcomer, accountVersion: 3, clientId: `mcp_client_${"n".repeat(43)}`, familyId: `mcp_family_${"n".repeat(43)}`,
  }, 500);
  const postCollapse = await authorityRevocations(sharedFloodStorage);
  assert(postCollapse.length === 1_006, `expected 1006 records after collapsing multi-record group, got ${postCollapse.length}`);
  assert(postCollapse.some((r) => r.account_id === sharedAccount && r.account_version === 2 && !r.family_id),
    "populous multi-record account was not collapsed into a whole-version revocation");
  assert(postCollapse.some((r) => r.account_id === newcomer && r.account_version === 3),
    "unrelated account revocation was lost during capacity collapse");

  // 1,024 distinct whole-version accounts still fail closed when a 1,025th distinct account arrives.
  const fullDistinctStorage = new MemoryStorage({ "authority-revocations": queue });
  await expectReject(() => putWithAuthorityRevocation(fullDistinctStorage, { "state:k": "v" }, {
    accountId: newcomer, accountVersion: 1,
  }, 500), "authority revocation queue is full");
}

class MemoryStorage {
  constructor(initial = {}) { this.values = new Map(Object.entries(structuredClone(initial))); }
  async get(key) {
    if (Array.isArray(key)) return new Map(key.flatMap((name) => this.values.has(name) ? [[name, structuredClone(this.values.get(name))]] : []));
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    if (key && typeof key === "object") {
      for (const [name, entry] of Object.entries(key)) this.values.set(name, structuredClone(entry));
    } else this.values.set(key, structuredClone(value));
  }
  async delete(key) { return this.values.delete(key); }
  async transaction(callback) {
    const transaction = new MemoryStorage();
    transaction.values = new Map([...this.values].map(([key, value]) => [key, structuredClone(value)]));
    const result = await callback(transaction);
    this.values = transaction.values;
    return result;
  }
}

await testAdminAuthentication();
await testAccountOperations();
await testClientOperations();
await testAuthorityWritesAvoidBulkPut();
await testAuthorityRevocationQueue();
await testAuthorityRevocationCapacityBudget();
await testRefreshReplacementDerivation();
await testTokenRotationAndReplay();
await testRefreshStateLifecycle();
await testRequestBodyStreamingBoundaries();


async function expectReject(callback, expected) {
  let rejection;
  try { await callback(); } catch (error) { rejection = error; }
  assert(rejection && String(rejection.message || rejection).includes(expected),
    `expected rejection containing ${expected}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function test_dpop_invalid_htu_throws() {
 const {publicJwk}=await createDpopFixture();
 const encoded=(v)=>Buffer.from(JSON.stringify(v)).toString("base64url");
 const proof=encoded({typ:"dpop+jwt",alg:"ES256",jwk:publicJwk})+"."+encoded({htm:"POST",htu:"not a URL",iat:Math.floor(Date.now()/1000),jti:"synthetic_proof_0001"})+"."+Buffer.alloc(64).toString("base64url");
 nodeAssert.equal(await verifyDpopProof({request:new Request("https://relay.example.invalid/mcp",{method:"POST",headers:{DPoP:proof}})}),null);
}

await test_dpop_invalid_htu_throws();

async function test_async_signature_failure_escapes() {
 const {publicJwk}=await createDpopFixture();
 const verify=crypto.subtle.verify;
 crypto.subtle.verify=async()=>{throw new Error("synthetic verification failure");};
 try {nodeAssert.equal(await verifyP256Signature(publicJwk,"synthetic",new Uint8Array(64)),false);}
 finally {crypto.subtle.verify=verify;}
}

await test_async_signature_failure_escapes();

async function test_https_revocation_backlog_prevents_ready() {
 const server="machine-bridge-mcp",version="3.0.0-test",origin="https://relay.example.invalid";
 const root=createDeviceIdentity(),identity=createDeviceSessionIdentity(root,origin,server,version);
 const records=Array.from({length:1024},(_,i)=>({id:"revoke_"+"r".repeat(37)+String(i).padStart(6,"0"),account_id:"acct_"+"a".repeat(37)+String(i).padStart(6,"0"),account_version:1,queued_at:Math.floor(Date.now()/1000)}));
 const storage=new MemoryStorage({"authority-revocations":{schema_version:1,records}});
 const registry=new DaemonRegistry({getWebSockets(){return[];}});
 const pending={rebindInstance(){return[];}};
 const session="relay_http_"+"s".repeat(43);let activation,workerSeq=0,daemonSeq=0,messages=[],ready=false;
 for(let poll=0;poll<20&&!ready;poll++){
  const body=JSON.stringify({protocol:1,session_id:session,instance_id:"daemon_"+"d".repeat(43),ack_worker_seq:workerSeq,messages,owned_call_ids:[],...(activation?{activation_token:activation}:{tools:["read_file"],policy:{}})});
  const request=new Request(origin+"/daemon/http",{method:"POST",headers:createDaemonHttpRelayHeaders(identity,origin,server,version,body),body});
  const response=await handleDaemonHttpRelay({request,storage,registry,pending,observability:new WorkerObservability(),publicKeyJson:publicDeviceJwkJson(root),server,version,scheduleAlarm:async()=>{},detachChannel:async()=>{},retireWebSocket:async()=>{}});
  nodeAssert.equal(response.status,200);const reply=await response.json();activation=reply.activation_token;messages=[];
  assert(reply.messages.length<=64);
  for(const message of reply.messages){
   workerSeq=message.seq;
   if(message.payload.type==="authority_revoke")messages.push({seq:++daemonSeq,payload:{type:"authority_revoke_ack",revocation_id:message.payload.revocation_id}});
   if(message.payload.type==="ready_ack")messages.push({seq:++daemonSeq,payload:{type:"https_ready"}});
  }
  ready=reply.phase==="ready";
 }
 assert(ready);nodeAssert.equal((await authorityRevocations(storage)).length,0);
}

await test_https_revocation_backlog_prevents_ready();

{
  const valid = { account_id: `acct_${"a".repeat(43)}`, account_version: 1,
    client_id: `mcp_client_${"c".repeat(43)}`, family_id: `mcp_family_${"f".repeat(43)}` };
  assert(normalizeAuthorityRevocation(valid)?.familyId === valid.family_id, "valid scoped revocation was rejected");
  for (const [field, values] of [
    ["account_id", [null, [valid.account_id]]], ["account_version", ["1", [1], true]],
    ["client_id", [null, "", [valid.client_id], {}]], ["family_id", [null, "", [valid.family_id], {}]],
  ]) {
    for (const value of values) assert(normalizeAuthorityRevocation({ ...valid, [field]: value }) === null,
      "malformed authority field widened or coerced the revocation scope");
  }
  const storage = new MemoryStorage({ "authority-revocations": { schema_version: 1, records: [{
    id: `revoke_${"r".repeat(43)}`, ...valid, client_id: null, queued_at: 1,
  }] } });
  await expectReject(() => authorityRevocations(storage), "authority revocation state is invalid");
}

console.log("Worker security boundary state-machine test ok");
