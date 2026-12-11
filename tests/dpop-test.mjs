import { webcrypto } from "node:crypto";
import {
  consumeDpopProof, dpopJtiStorageKey, jwkThumbprint, normalizedHtu, verifyDpopProof,
} from "../src/worker/oauth/dpop.ts";
import { authorizeMcpRequest } from "../src/worker/mcp/access.ts";

class MemoryStorage {
  constructor() { this.values = new Map(); }
  async get(key) { return structuredClone(this.values.get(key)); }
  async put(key, value) { this.values.set(key, structuredClone(value)); }
}

const now = 1_800_000_000;
const endpoint = "https://bridge.example.com/mcp?ignored=query";
const token = `mcp_at_${"t".repeat(43)}`;
const keys = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const privateJwk = await webcrypto.subtle.exportKey("jwk", keys.privateKey);
const publicJwk = await webcrypto.subtle.exportKey("jwk", keys.publicKey);
const jkt = await jwkThumbprint(publicJwk);
const storage = new MemoryStorage();

const validProof = await createProof({ privateJwk, publicJwk, htm: "POST", htu: endpoint, iat: now, jti: "proof-valid-1234567890", accessToken: token });
const request = new Request(endpoint, {
  method: "POST",
  headers: { Authorization: `DPoP ${token}`, DPoP: validProof },
});
const verified = await verifyDpopProof({ request, accessToken: token, expectedJkt: jkt, now });
assert(verified?.jkt === jkt, "valid DPoP proof was rejected");
const jtiKey = await dpopJtiStorageKey(jkt);
assert(/^dpop-jtis-[0-9a-f]{32}$/.test(jtiKey), "partitioned DPoP JTI storage key format is invalid");
assert(await storage.get(jtiKey) === undefined, "cryptographic DPoP validation consumed replay capacity before authorization");
assert(await consumeDpopProof(storage, verified, now), "authorized DPoP proof was not consumed");
const replay = await verifyDpopProof({ request, accessToken: token, expectedJkt: jkt, now: now + 1 });
assert(replay && !await consumeDpopProof(storage, replay, now + 1), "DPoP jti replay was accepted");

const accessNow = Math.floor(Date.now() / 1000);
const accessProof = await createProof({
  privateJwk, publicJwk, htm: "POST", htu: endpoint, iat: accessNow,
  jti: "proof-access-12345678901", accessToken: token,
});
const accessRequest = () => new Request(endpoint, {
  method: "POST",
  headers: { Authorization: `DPoP ${token}`, DPoP: accessProof },
});
const authorizedToken = {
  tokenKey: "sha256:synthetic",
  accountId: "acct_synthetic",
  accountVersion: 1,
  clientId: "client_synthetic",
  familyId: "family_synthetic",
  dpopJkt: jkt,
  role: "owner",
};
const oauth = { async verifyAccessToken(value) { return value === token ? authorizedToken : null; } };
const accessStorage = new MemoryStorage();
const firstAccess = await authorizeMcpRequest({
  request: accessRequest(), base: "https://bridge.example.com", oauth,
  storage: accessStorage, bodyLimitBytes: 1024, requiredScope: "machine-bridge-mcp",
});
assert(firstAccess.authorized?.accountId === authorizedToken.accountId,
  "first MCP DPoP authorization failed");
const repeatedAccess = await authorizeMcpRequest({
  request: accessRequest(), base: "https://bridge.example.com", oauth,
  storage: accessStorage, bodyLimitBytes: 1024, requiredScope: "machine-bridge-mcp",
});
assert(repeatedAccess.response?.status === 401,
  "request-scoped DPoP proof replay was accepted");
assert(repeatedAccess.response?.headers.get("www-authenticate")
    === 'DPoP resource_metadata="https://bridge.example.com/.well-known/oauth-protected-resource/mcp", scope="machine-bridge-mcp"',
  "DPoP challenge omitted the protected-resource metadata URL or minimum scope");

const wrongMethodProof = await createProof({ privateJwk, publicJwk, htm: "GET", htu: endpoint, iat: now, jti: "proof-method-123456789", accessToken: token });
assert(await verifyDpopProof({
  request: new Request(endpoint, { method: "POST", headers: { DPoP: wrongMethodProof } }),
  accessToken: token, expectedJkt: jkt, now,
}) === null, "DPoP proof was reusable under another HTTP method");
const wrongMethodCaseProof = await createProof({ privateJwk, publicJwk, htm: "post", htu: endpoint, iat: now, jti: "proof-method-case-123456", accessToken: token });
assert(await verifyDpopProof({
  request: new Request(endpoint, { method: "POST", headers: { DPoP: wrongMethodCaseProof } }),
  accessToken: token, expectedJkt: jkt, now,
}) === null, "DPoP proof accepted a case-normalized htm claim instead of the exact HTTP method");

const wrongTokenProof = await createProof({ privateJwk, publicJwk, htm: "POST", htu: endpoint, iat: now, jti: "proof-token-1234567890", accessToken: "different-token" });
assert(await verifyDpopProof({
  request: new Request(endpoint, { method: "POST", headers: { DPoP: wrongTokenProof } }),
  accessToken: token, expectedJkt: jkt, now,
}) === null, "DPoP proof was reusable for another access token");

const otherKeys = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const otherPublicJwk = await webcrypto.subtle.exportKey("jwk", otherKeys.publicKey);
assert(await verifyDpopProof({
  request: new Request(endpoint, { method: "POST", headers: { DPoP: await createProof({ privateJwk, publicJwk, htm: "POST", htu: endpoint, iat: now, jti: "proof-key-123456789012", accessToken: token }) } }),
  accessToken: token, expectedJkt: await jwkThumbprint(otherPublicJwk), now,
}) === null, "DPoP proof was accepted under another bound key");

const criticalProof = await createProof({ privateJwk, publicJwk, htm: "POST", htu: endpoint, iat: now, jti: "proof-critical-12345678", accessToken: token, headerExtra: { crit: ["b64"], b64: false } });
assert(await verifyDpopProof({ request: new Request(endpoint, { method: "POST", headers: { DPoP: criticalProof } }), accessToken: token, expectedJkt: jkt, now }) === null, "DPoP accepted unsupported critical JWS semantics");

assert(normalizedHtu(endpoint) === "https://bridge.example.com/mcp", "DPoP htu normalization retained query data");
assert(normalizedHtu("http://[::1]:8787/mcp") === "http://[::1]:8787/mcp", "DPoP htu rejected loopback IPv6 URI");
let rejectedQueryHtu = false;
try {
  normalizedHtu(endpoint, false);
} catch {
  rejectedQueryHtu = true;
}
assert(rejectedQueryHtu, "normalizedHtu(allowQuery=false) did not reject query string");

const queryProof = await createProof({
  privateJwk, publicJwk, htm: "POST", rawHtu: endpoint, iat: now, jti: "proof-query-12345678901", accessToken: token,
});
assert(await verifyDpopProof({
  request: new Request(endpoint, { method: "POST", headers: { DPoP: queryProof } }),
  accessToken: token, expectedJkt: jkt, now,
}) === null, "DPoP accepted a proof whose htu contained query parameters");

// Clock skew backward up to 300s must still allow consumeDpopProof when future-dated JTIs exist.
const skewStorage = new MemoryStorage();
const skewedProof = await verifyDpopProof({
  request: new Request(endpoint, {
    method: "POST",
    headers: { DPoP: await createProof({ privateJwk, publicJwk, htm: "POST", htu: endpoint, iat: now + 200, jti: "proof-skew-ahead-123456", accessToken: token }) },
  }),
  accessToken: token, expectedJkt: jkt, now,
});
assert(skewedProof && await consumeDpopProof(skewStorage, skewedProof, now), "forward-skewed proof was not stored");
const laterProof = await verifyDpopProof({
  request: new Request(endpoint, {
    method: "POST",
    headers: { DPoP: await createProof({ privateJwk, publicJwk, htm: "POST", htu: endpoint, iat: now - 100, jti: "proof-skew-back-1234567", accessToken: token }) },
  }),
  accessToken: token, expectedJkt: jkt, now: now - 100,
});
assert(laterProof && await consumeDpopProof(skewStorage, laterProof, now - 100), "clock-skew slack rejected legitimate proof");

// Partitioned JTI buckets isolate one key's replay flood from another key.
const isolatedStorage = new MemoryStorage();
const peerJkt = await jwkThumbprint(otherPublicJwk);
const otherPrivateJwk = await webcrypto.subtle.exportKey("jwk", otherKeys.privateKey);
for (let i = 0; i < 256; i += 1) {
  const attackerProof = await verifyDpopProof({
    request: new Request(endpoint, {
      method: "POST",
      headers: { DPoP: await createProof({ privateJwk, publicJwk, htm: "POST", htu: endpoint, iat: now, jti: `proof-flood-${String(i).padStart(8, "0")}`, accessToken: token }) },
    }),
    accessToken: token, expectedJkt: jkt, now,
  });
  assert(attackerProof && await consumeDpopProof(isolatedStorage, attackerProof, now), "attacker key DPoP storage failed");
}
const saturatedProof = await verifyDpopProof({
  request: new Request(endpoint, {
    method: "POST",
    headers: { DPoP: await createProof({ privateJwk, publicJwk, htm: "POST", htu: endpoint, iat: now, jti: "proof-flood-overflow-123", accessToken: token }) },
  }),
  accessToken: token, expectedJkt: jkt, now,
});
assert(saturatedProof && !await consumeDpopProof(isolatedStorage, saturatedProof, now), "attacker DPoP bucket exceeded per-key capacity");
const victimProof = await verifyDpopProof({
  request: new Request(endpoint, {
    method: "POST",
    headers: { DPoP: await createProof({ privateJwk: otherPrivateJwk, publicJwk: otherPublicJwk, htm: "POST", htu: endpoint, iat: now, jti: "proof-victim-1234567890", accessToken: token }) },
  }),
  accessToken: token, expectedJkt: peerJkt, now,
});
assert(victimProof && await consumeDpopProof(isolatedStorage, victimProof, now), "victim DPoP key failed under peer flood");
assert(!await consumeDpopProof(isolatedStorage, victimProof, now + 1), "victim DPoP replay succeeded after peer key flood");
console.log("DPoP proof test ok");

async function createProof({ privateJwk, publicJwk, htm, htu, rawHtu, iat, jti, accessToken, headerExtra = {} }) {
  const header = base64Url(Buffer.from(JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk, ...headerExtra })));
  const payload = {
    htm,
    htu: rawHtu ?? normalizedHtu(htu),
    iat,
    jti,
    ...(accessToken ? { ath: await sha256Base64Url(accessToken) } : {}),
  };
  const encodedPayload = base64Url(Buffer.from(JSON.stringify(payload)));
  const key = await webcrypto.subtle.importKey("jwk", privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(`${header}.${encodedPayload}`));
  return `${header}.${encodedPayload}.${base64Url(Buffer.from(signature))}`;
}

async function sha256Base64Url(value) {
  return base64Url(Buffer.from(await webcrypto.subtle.digest("SHA-256", Buffer.from(value))));
}

function base64Url(value) {
  return Buffer.from(value).toString("base64url");
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
