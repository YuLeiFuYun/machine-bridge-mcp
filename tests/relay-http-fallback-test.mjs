import assert from "node:assert/strict";
import relayContract from "../src/shared/relay-contract.json" with { type: "json" };
import { testInitialRelaySettlement } from "./relay-startup-cases.mjs";
import { EventEmitter } from "node:events";
import { testRelayRetryPolicy } from "./relay-http-retry-cases.mjs";
import { testExecutedIdleRelayBudget } from "./relay-http-budget-cases.mjs";
import { createDaemonPreflightHeaders, createDeviceIdentity, createDeviceSessionIdentity, publicDeviceJwkJson } from "../src/local/state/device-identity.mjs";
import { createDaemonHttpRelayHeaders } from "../src/local/transport/daemon-http-relay-protocol.mjs";
import { DaemonHttpRelayConnection } from "../src/local/transport/daemon-http-relay.mjs";
import { postDaemonHttpRelay } from "../src/local/transport/daemon-http-relay-protocol.mjs";
import { RelayInboundSequence, RelayOutboundSequence } from "../src/local/transport/daemon-http-relay-protocol.mjs";
import { proxyAgentForRelayHttp } from "../src/local/transport/network-proxy.mjs";
import { relayHandshakeDiagnostics } from "../src/local/transport/relay-recovery.mjs";
import { runtimeRelayConnectionOptions } from "../src/local/runtime/runtime-relay.mjs";
import { ResilientRelayConnection } from "../src/local/transport/resilient-relay.mjs";
import { reconnectDelay } from "../src/local/transport/relay-classification.mjs";
import { compactRuntimeRelay } from "../src/local/runtime/runtime-projections.mjs";
import { verifyDaemonHttpRelayRequest } from "../src/worker/daemon/http-controller.ts";
import { consumeDaemonPreflightNonce, verifyDaemonPreflight } from "../src/worker/daemon/auth.ts";
import { DaemonHttpChannel } from "../src/worker/daemon/http-channel.ts";
import { relayDiagnosticsAfterReady, sanitizeDaemonRelayDiagnostics } from "../src/worker/daemon/relay-diagnostics.ts";

const ORIGIN = "https://relay.example.invalid";
const SERVER = "machine-bridge-mcp";
const VERSION = "3.0.0-beta.102";
const NOW = Date.UTC(2026, 7, 18, 4, 0, 0);

async function testSignedHttpRelayAuthentication() {
  const root = createDeviceIdentity();
  const session = createDeviceSessionIdentity(root, ORIGIN, SERVER, VERSION, NOW);
  const publicKeyJson = publicDeviceJwkJson(root);
  const body = Buffer.from(JSON.stringify({ protocol: 1, value: "bounded" }));
  const storage = new MemoryStorage();
  const headers = new Headers(createDaemonHttpRelayHeaders(session, ORIGIN, SERVER, VERSION, body, NOW));
  assert.equal(await verifyDaemonHttpRelayRequest({
    storage, publicKeyJson, headers, body, workerOrigin: ORIGIN, server: SERVER, version: VERSION,
    now: Math.floor(NOW / 1000),
  }), true, "valid signed daemon HTTP exchange was rejected");
  assert.equal(storage.putCalls, 1, "accepted HTTP relay authentication did not consume exactly one durable replay-nonce write");
  assert.equal(await verifyDaemonHttpRelayRequest({
    storage, publicKeyJson, headers, body, workerOrigin: ORIGIN, server: SERVER, version: VERSION,
    now: Math.floor(NOW / 1000),
  }), false, "daemon HTTP exchange nonce replay was accepted");
  assert.equal(storage.putCalls, 1, "rejected HTTP relay replay performed an additional durable nonce write");

  const preflightHeaders = new Headers(createDaemonPreflightHeaders(session, ORIGIN, SERVER, VERSION, NOW));
  const preflight = await verifyDaemonPreflight({
    publicKeyJson, headers: preflightHeaders, workerOrigin: ORIGIN, server: SERVER, version: VERSION,
    now: Math.floor(NOW / 1000),
  });
  assert(preflight, "valid signed daemon WebSocket preflight was rejected");
  assert.equal(await consumeDaemonPreflightNonce(storage, preflight, Math.floor(NOW / 1000)), true,
    "valid daemon WebSocket preflight nonce was rejected");
  assert.equal(storage.putCalls, 2,
    "accepted WebSocket preflight did not consume exactly one durable replay-nonce write");
  assert.equal(await consumeDaemonPreflightNonce(storage, preflight, Math.floor(NOW / 1000)), false,
    "daemon WebSocket preflight nonce replay was accepted");
  assert.equal(storage.putCalls, 2,
    "rejected WebSocket preflight replay performed an additional durable nonce write");

  const tamperedHeaders = new Headers(createDaemonHttpRelayHeaders(session, ORIGIN, SERVER, VERSION, body, NOW));
  assert.equal(await verifyDaemonHttpRelayRequest({
    storage: new MemoryStorage(), publicKeyJson, headers: tamperedHeaders,
    body: Buffer.from(JSON.stringify({ protocol: 1, value: "changed" })), workerOrigin: ORIGIN,
    server: SERVER, version: VERSION, now: Math.floor(NOW / 1000),
  }), false, "daemon HTTP body tampering was not rejected");

  const expiredHeaders = new Headers(createDaemonHttpRelayHeaders(session, ORIGIN, SERVER, VERSION, body, NOW - 31_000));
  assert.equal(await verifyDaemonHttpRelayRequest({
    storage: new MemoryStorage(), publicKeyJson, headers: expiredHeaders, body,
    workerOrigin: ORIGIN, server: SERVER, version: VERSION, now: Math.floor(NOW / 1000),
  }), false, "expired daemon HTTP request replay window was accepted");
}

function testQuotaSafeRelayCadenceDefaults() {
  const connection = new DaemonHttpRelayConnection({ workerUrl: ORIGIN });
  const dayMs = 24 * 60 * 60 * 1000;
  assert.equal(connection.pollIntervalMs, 5_000,
    "ready HTTPS fallback default idle cadence drifted from the quota-reviewed five-second budget");
  assert.equal(connection.standbyRetryIntervalMs, 30_000,
    "HTTPS standby retry cadence drifted from the quota-reviewed thirty-second budget");
  const maximumHttpsIdleRequests = Math.ceil(dayMs / connection.pollIntervalMs);
  let elapsed = 0; let reconnectAttempts = 0; let attempt = 0;
  while (elapsed < dayMs) {
    elapsed += reconnectDelay(attempt++, () => 0, 0, 30_000);
    if (elapsed <= dayMs) reconnectAttempts += 1;
  }
  const maintenanceRequestsAndNonceWrites = maximumHttpsIdleRequests + reconnectAttempts;
  assert(maintenanceRequestsAndNonceWrites < 25_000,
    `idle polls plus modeled reconnects exceeded their request/nonce-only scenario budget: ${maintenanceRequestsAndNonceWrites}`);
}

async function testDynamicHttpDeviceSessionProvider() {
  const root = createDeviceIdentity();
  let current = createDeviceSessionIdentity(root, ORIGIN, SERVER, VERSION, NOW);
  const scheduler = new ManualScheduler();
  const keys = [];
  const connection = new DaemonHttpRelayConnection({
    workerUrl: ORIGIN, deviceIdentity: current, deviceIdentityProvider: () => current,
    expectedServer: SERVER, expectedVersion: VERSION, instanceId: "instance_session_rotate_1",
    scheduler, now: () => scheduler.now, wallNow: () => NOW + scheduler.now,
    minimumRequestIntervalMs: 1, pollIntervalMs: 1000, standbyRetryIntervalMs: 1,
    descriptor: () => ({ tools: [], policy: {}, relayDiagnostics: {} }), ownedCallIds: () => [],
    postRequest: async ({ headers }) => {
      keys.push(headers["X-Bridge-Device-Key"]);
      return response({ protocol: 1, phase: "standby", ack_daemon_seq: 0, messages: [] });
    },
  });
  connection.start();
  await runNext(scheduler);
  current = createDeviceSessionIdentity(root, ORIGIN, SERVER, VERSION, NOW + 1_000);
  await runNext(scheduler);
  assert.equal(keys.length, 2, "dynamic HTTP session fixture did not issue two authenticated polls");
  assert.notEqual(keys[0], keys[1],
    "HTTPS fallback retained the startup device-session identity after the shared provider rotated");
  connection.stop();
}

function testTransportSequences() {
  const outbound = new RelayOutboundSequence();
  outbound.enqueue({ type: "tool_result", id: "call_12345678", ok: true });
  const first = outbound.snapshot();
  const retry = outbound.snapshot();
  assert.deepEqual(retry, first, "unacknowledged daemon HTTP payload changed identity across retry");
  assert.equal(first[0].seq, 1, "daemon HTTP outbound sequence did not start at one");
  assert.equal(outbound.acknowledge(1), true, "daemon HTTP outbound acknowledgement was rejected");
  assert.deepEqual(outbound.snapshot(), [], "acknowledged daemon HTTP payload remained queued");

  const inbound = new RelayInboundSequence();
  assert.equal(inbound.classify(1), "new");
  inbound.commit(1);
  assert.equal(inbound.classify(1), "duplicate", "duplicate transport sequence was not recognized");
  assert.equal(inbound.classify(3), "gap", "transport sequence gap was not rejected");

  const channel = new DaemonHttpChannel({
    sessionId: `relay_http_${"a".repeat(43)}`,
    activationToken: `activate_${"b".repeat(43)}`,
    attachment: { role: "candidate", connectedAt: new Date(NOW).toISOString() },
    now: NOW,
  });
  channel.activate(NOW);
  assert.equal(channel.readyState, 0, "activated HTTPS fallback became schedulable before verified-ready proof");
  channel.send(JSON.stringify({ type: "tool_call", id: "call_abcdefgh" }));
  assert.deepEqual(channel.outboundMessages(), channel.outboundMessages(),
    "Worker HTTP channel changed an unacknowledged payload across retry");
  assert.equal(channel.acknowledgeWorker(1), true);
  assert.deepEqual(channel.outboundMessages(), []);
  channel.verifyReady(NOW + 1);
  assert.equal(channel.readyState, 1, "verified HTTPS fallback did not become schedulable");
  assert.throws(() => channel.send(JSON.stringify({ payload: "x".repeat(8_500_000) })), /capacity exceeded/,
    "single unsendable Worker fallback payload exceeded envelope limit without rejection");
}

async function testDedicatedHttpFallbackProxy() {
  const targetUrl = "http://relay-fallback.example.invalid:47891/daemon/http";
  let resolverCalls = 0;
  const dedicatedProxy = proxyAgentForRelayHttp(
    targetUrl,
    () => { resolverCalls += 1; return ""; },
    {
      MBM_RELAY_PROXY: "http://proxy.example.invalid:8080",
      NO_PROXY: "relay-fallback.example.invalid",
      no_proxy: "relay-fallback.example.invalid",
    },
  );
  assert.equal(dedicatedProxy.mode, "proxy",
    "signed HTTPS fallback did not select the dedicated application proxy route");
  assert(dedicatedProxy.agent, "dedicated relay proxy did not construct an HTTP proxy agent");
  const repeatedDedicatedProxy = proxyAgentForRelayHttp(
    targetUrl,
    () => { resolverCalls += 1; return ""; },
    { MBM_RELAY_PROXY: "http://proxy.example.invalid:8080" },
  );
  assert.equal(repeatedDedicatedProxy.agent, dedicatedProxy.agent,
    "signed HTTPS standby rebuilt its proxy CONNECT agent instead of reusing the warm bounded path");
  assert.equal(dedicatedProxy.agent.keepAlive, true,
    "signed HTTPS standby proxy agent did not enable connection keep-alive");
  assert.equal(resolverCalls, 0,
    "signed HTTPS fallback allowed NO_PROXY resolution to override MBM_RELAY_PROXY");

  let independentResolverCalls = 0;
  const independentFallback = proxyAgentForRelayHttp(
    targetUrl,
    () => { independentResolverCalls += 1; return ""; },
    {
      MBM_RELAY_PROXY: "http://proxy.example.invalid:8080",
      MBM_RELAY_FALLBACK_PROXY: "",
    },
  );
  assert.equal(independentFallback.mode, "direct",
    "explicit empty fallback proxy did not bypass the primary relay proxy");
  assert.equal(independentFallback.agent, null,
    "explicit empty fallback proxy unexpectedly constructed an application proxy agent");
  assert.equal(independentResolverCalls, 1,
    "explicit empty fallback proxy did not restore standard environment-proxy resolution");

  let fallbackProxyResolverCalls = 0;
  const independentFallbackProxy = proxyAgentForRelayHttp(
    targetUrl,
    () => { fallbackProxyResolverCalls += 1; return "http://standard.example.invalid:8081"; },
    {
      MBM_RELAY_PROXY: "http://primary.example.invalid:8080",
      MBM_RELAY_FALLBACK_PROXY: "http://fallback.example.invalid:8082",
    },
  );
  assert.equal(independentFallbackProxy.mode, "proxy");
  assert(independentFallbackProxy.agent,
    "explicit fallback proxy did not construct an independent HTTP proxy agent");
  assert.equal(fallbackProxyResolverCalls, 0,
    "explicit fallback proxy unexpectedly consulted standard environment-proxy resolution");

  const proxyMarker = { kind: "synthetic-relay-proxy" };
  const requests = [];
  assert.throws(() => new DaemonHttpRelayConnection({ workerUrl: [ORIGIN] }), /invalid Worker URL/,
    "HTTP fallback coerced an array into an authenticated Worker origin");
  await assert.rejects(
    postDaemonHttpRelay({
      url: [targetUrl], headers: {}, body: "{}", timeoutMs: 100, maximumResponseBytes: 1024,
      selectProxy: () => ({ agent: null, mode: "direct" }),
    }),
    (error) => error?.code === "daemon_http_invalid_url",
    "HTTP relay adapter coerced a non-string URL instead of returning its fixed invalid-URL error",
  );
  const result = await postDaemonHttpRelay({
    url: targetUrl,
    headers: { "Content-Type": "application/json" },
    body: "{}",
    timeoutMs: 2_000,
    maximumResponseBytes: 1024,
    selectProxy: (url) => {
      assert.equal(url, targetUrl);
      return { agent: proxyMarker, mode: "proxy" };
    },
    request: fakeHttpRequest(({ target, options, body }) => {
      requests.push({ target: target.href, options, body });
      return { statusCode: 200, body: "{}" };
    }),
  });
  assert.equal(result.statusCode, 200);
  assert.equal(result.networkRoute, "application-http-proxy",
    "signed HTTPS fallback did not report the dedicated application proxy route");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].target, targetUrl);
  assert.equal(requests[0].options.agent, proxyMarker,
    "signed HTTPS fallback did not pass the dedicated proxy agent to the HTTP request");
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].body, "{}");

  let failedRequests = 0;
  await assert.rejects(
    postDaemonHttpRelay({
      url: targetUrl,
      headers: { "Content-Type": "application/json" },
      body: "{}",
      timeoutMs: 2_000,
      maximumResponseBytes: 1024,
      selectProxy: () => ({ agent: proxyMarker, mode: "proxy" }),
      request: fakeHttpRequest(({ options }) => {
        failedRequests += 1;
        assert.equal(options.agent, proxyMarker);
        throw Object.assign(new Error("synthetic proxy unavailable"), { code: "ECONNREFUSED" });
      }),
    }),
    /synthetic proxy unavailable/,
    "unreachable MBM_RELAY_PROXY fell back to a directly reachable relay target",
  );
  assert.equal(failedRequests, 1,
    "proxy request failure retried the relay through a direct network route");
}

async function testHttpFallbackFailureClassification() {
  const connection = new DaemonHttpRelayConnection({ workerUrl: ORIGIN });
  connection.handleFailure(Object.assign(new Error("timeout"), { code: "daemon_http_timeout" }));
  assert.equal(connection.status().last_transport_error_class, "timeout",
    "HTTPS fallback request timeout collapsed into a generic execution failure");
  assert.equal(connection.status().last_transport_error_reason, "connection_timeout",
    "HTTPS fallback timeout lost the privacy-safe transport reason");
  await connection.handleResponse(200, JSON.stringify({ protocol: 1, phase: "standby", ack_daemon_seq: 0, messages: [] }));
  assert.equal(connection.status().last_ready_at, null,
    "successful standby probe was mislabeled as a verified HTTPS-fallback ready transition");
  assert.equal(typeof connection.status().last_success_at, "string",
    "successful HTTPS fallback response did not expose its distinct request-success timestamp");
  assert.equal(connection.status().last_transport_error_class, "timeout");
  assert.equal(connection.status().last_transport_error_reason, "connection_timeout");
  assert.equal(connection.status().http_poll_failures, 0,
    "successful HTTPS fallback response did not reset current failure count while retaining historical error evidence");
  connection.handleFailure(Object.assign(new Error("unsupported"), { code: "daemon_http_unsupported" }));
  assert.equal(connection.status().last_transport_error_class, "unavailable",
    "unsupported HTTPS fallback collapsed into a generic execution failure");
  connection.handleFailure(new AggregateError([
    Object.assign(new Error("v6 timeout"), { code: "ETIMEDOUT" }),
    Object.assign(new Error("v4 unreachable"), { code: "ENETUNREACH" }),
  ]));
  assert.equal(connection.status().last_transport_error_class, "network_error");
  assert.equal(connection.status().last_transport_error_reason, "multi_address_failure",
    "HTTPS fallback lost Happy Eyeballs aggregate network evidence");

  const protocolFailure = new DaemonHttpRelayConnection({
    workerUrl: ORIGIN, now: () => 0, failureBackoffBaseMs: 10, failureBackoffMaximumMs: 40,
  });
  await protocolFailure.handleResponse(409, "");
  assert.equal(protocolFailure.status().last_transport_error_class, "conflict",
    "HTTPS fallback session conflict was not retained as bounded diagnostic evidence");
  assert.equal(protocolFailure.status().http_poll_failures, 1);
  assert.equal(protocolFailure.nextPollDelay(), 10,
    "HTTPS fallback session conflict bypassed the first bounded retry backoff");
  await protocolFailure.handleResponse(200, "not-json");
  assert.equal(protocolFailure.status().last_transport_error_class, "protocol_error",
    "malformed HTTPS fallback response was not classified as a protocol failure");
  assert.equal(protocolFailure.status().http_poll_failures, 2);
  assert.equal(protocolFailure.nextPollDelay(), 20,
    "repeated fallback protocol/session failures bypassed exponential retry backoff");

  for (const permanentStatus of [401, 404]) {
    let disconnects = 0;
    const perm = new DaemonHttpRelayConnection({
      workerUrl: ORIGIN, now: () => 0, onDisconnect: () => { disconnects += 1; },
    });
    perm.authenticated = true;
    perm.ready = true;
    await perm.handleResponse(permanentStatus, "");
    assert.equal(disconnects, 1, `HTTPS fallback status ${permanentStatus} did not immediately tear down the ready session`);
    assert.equal(perm.ready, false);
  }
}

async function testLocalLostResponseDoesNotReplayToolCall() {
  const root = createDeviceIdentity();
  const session = createDeviceSessionIdentity(root, ORIGIN, SERVER, VERSION, NOW);
  const scheduler = new ManualScheduler();
  const requests = [];
  let requestNumber = 0;
  let toolCallExecutions = 0;
  let readyEvents = 0;
  let resumeSeen = false;
  let connection;
  const activation = `activate_${"c".repeat(43)}`;

  const postRequest = async ({ body }) => {
    requestNumber += 1;
    const parsed = JSON.parse(body);
    requests.push({ at: scheduler.now, body: parsed });
    if (requestNumber === 1) return response({
      protocol: 1, phase: "probing", activation_token: activation, ack_daemon_seq: 0,
      messages: [
        { seq: 1, payload: { type: "resume_calls", ids: [] } },
        { seq: 2, payload: { type: "ready_ack", server: SERVER, version: VERSION } },
      ],
    });
    if (requestNumber === 2) {
      assert.deepEqual(parsed.messages.map((message) => [message.seq, message.payload?.type]),
        [[1, "https_ready"], [2, "resume_calls_ack"]],
      "fallback probing proof did not establish local readiness before missing-call acknowledgement");
      throw Object.assign(new Error("simulated response loss"), { code: "ECONNRESET" });
    }
    if (requestNumber === 3) {
      assert.deepEqual(parsed.messages.map((message) => [message.seq, message.payload?.type]),
        [[1, "https_ready"], [2, "resume_calls_ack"]],
      "response loss changed probing proof sequences instead of retrying the same envelope");
      return response({
        protocol: 1, phase: "ready", activation_token: activation, ack_daemon_seq: 2,
        messages: [{ seq: 3, payload: toolCallEnvelope() }],
      });
    }
    if (requestNumber === 4) {
      assert.equal(parsed.ack_worker_seq, 3, "tool-call transport sequence was not acknowledged after handoff");
      return response({
        protocol: 1, phase: "ready", activation_token: activation, ack_daemon_seq: 2,
        messages: [{ seq: 3, payload: toolCallEnvelope() }],
      });
    }
    return response({ protocol: 1, phase: "ready", activation_token: activation, ack_daemon_seq: 2, messages: [] });
  };

  connection = new DaemonHttpRelayConnection({
    workerUrl: ORIGIN, deviceIdentity: session, expectedServer: SERVER, expectedVersion: VERSION,
    instanceId: "instance_abcdefgh12345678", scheduler, now: () => scheduler.now, wallNow: () => NOW + scheduler.now,
    minimumRequestIntervalMs: 750, pollIntervalMs: 1000, requestTimeoutMs: 8000, livenessTimeoutMs: 12000,
    descriptor: () => ({ tools: ["list_dir"], policy: { profile: "full" }, relayDiagnostics: {} }),
    ownedCallIds: () => [], postRequest,
    onReady: () => { readyEvents += 1; },
    onMessage: (raw, context) => {
      const message = JSON.parse(raw);
      if (message.type === "resume_calls") {
        resumeSeen = true;
      } else if (message.type === "ready_ack") {
        assert.equal(resumeSeen, true, "fallback ready acknowledgement arrived before resume reconciliation");
        assert.equal(connection.confirmReady(message), true, "fallback ready acknowledgement was rejected");
        const outcome = connection.sendForSession({ type: "resume_calls_ack", missing_ids: [] }, context.sessionId);
        assert.equal(outcome.ok, true, "fallback resume acknowledgement could not be queued after local readiness");
      } else if (message.type === "tool_call") {
        toolCallExecutions += 1;
        return new Promise(() => {});
      }
    },
  });
  connection.start();
  await runNext(scheduler); // signed probing response with resume/ready controls
  assert.equal(readyEvents, 0, "HTTPS fallback reported ready before Worker verified the local ready proof");
  await runNext(scheduler); // response loss carrying resume ack + https_ready
  assert.equal(readyEvents, 0, "lost verified-ready response falsely completed local readiness");
  await runNext(scheduler); // retry same proof, Worker phase ready, receive tool_call seq 3
  assert.equal(readyEvents, 1, "HTTPS fallback did not reach ready after bidirectional verified-ready proof");
  assert.equal(typeof connection.status().last_ready_at, "string",
    "verified HTTPS fallback readiness did not publish its distinct ready timestamp");
  assert.equal(typeof connection.status().last_success_at, "string",
    "verified HTTPS fallback readiness lost the general successful-exchange timestamp");
  await runNext(scheduler); // duplicate tool_call seq 3
  assert.equal(toolCallExecutions, 1, "duplicate HTTP transport delivery replayed a tool_call side effect");
  for (let index = 1; index < requests.length; index += 1) {
    assert(requests[index].at - requests[index - 1].at >= 750,
      "daemon HTTP fallback exceeded its bounded request-rate interval");
  }
  connection.stop();
}

async function testSessionResetDoesNotCommitPriorInboundSequence() {
  const root = createDeviceIdentity();
  const session = createDeviceSessionIdentity(root, ORIGIN, SERVER, VERSION, NOW);
  const scheduler = new ManualScheduler();
  const activation = `activate_${"r".repeat(43)}`;
  let connection;
  let messages = 0;
  connection = new DaemonHttpRelayConnection({
    workerUrl: ORIGIN, deviceIdentity: session, expectedServer: SERVER, expectedVersion: VERSION,
    instanceId: "instance_reset12345678", scheduler, now: () => scheduler.now, wallNow: () => NOW + scheduler.now,
    minimumRequestIntervalMs: 750, pollIntervalMs: 1000, requestTimeoutMs: 8000, livenessTimeoutMs: 12000,
    descriptor: () => ({ tools: ["list_dir"], policy: { profile: "full" }, relayDiagnostics: {} }),
    ownedCallIds: () => [],
    postRequest: async () => response({
      protocol: 1, phase: "probing", activation_token: activation, ack_daemon_seq: 0,
      messages: [{ seq: 1, payload: { type: "resume_calls", ids: [] } }],
    }),
    onMessage: () => {
      messages += 1;
      connection.interrupt("synthetic_protocol_reset");
    },
  });
  connection.start();
  await runNext(scheduler);
  assert.equal(messages, 1, "session-reset fixture did not enter the inbound handler");
  assert.equal(connection.inbound.acknowledged, 0,
    "an old HTTP response committed its sequence after the handler reset the transport session");
  assert.equal(connection.inbound.classify(1), "new",
    "fresh HTTP session could not accept sequence one after an old handler-triggered reset");
  connection.stop();
}

async function testTakeoverPreemptsStandbyRequest() {
  const root = createDeviceIdentity();
  const session = createDeviceSessionIdentity(root, ORIGIN, SERVER, VERSION, NOW);
  const scheduler = new ManualScheduler();
  const requests = [];
  let firstAborted = false;
  const connectionId = `connection_${"q".repeat(43)}`;
  const connection = new DaemonHttpRelayConnection({
    workerUrl: ORIGIN, deviceIdentity: session, expectedServer: SERVER, expectedVersion: VERSION,
    instanceId: "instance_takeover123456", scheduler, now: () => scheduler.now, wallNow: () => NOW + scheduler.now,
    minimumRequestIntervalMs: 1, pollIntervalMs: 1000, requestTimeoutMs: 8000, livenessTimeoutMs: 12000,
    descriptor: () => ({ tools: ["list_dir"], policy: { profile: "full" }, relayDiagnostics: {} }),
    ownedCallIds: () => [],
    postRequest: ({ body, signal }) => {
      requests.push(JSON.parse(body));
      if (requests.length > 1) return Promise.resolve(response({ protocol: 1, phase: "standby", ack_daemon_seq: 0, messages: [] }));
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => {
          firstAborted = true;
          reject(Object.assign(new Error("standby request superseded"), { code: "ECONNABORTED" }));
        }, { once: true });
      });
    },
  });
  connection.start();
  await runNext(scheduler);
  assert.equal(requests.length, 1, "fallback prewarm fixture did not start its standby request");
  connection.start({ takeoverWebSocket: true, takeoverWebSocketConnectionId: connectionId });
  assert.equal(firstAborted, true, "takeover left an obsolete standby HTTP request occupying the fallback channel");
  await runNext(scheduler);
  assert.equal(requests.length, 2, "takeover did not dispatch immediately after aborting standby prewarm");
  assert.equal(requests[1].takeover_websocket, true);
  assert.equal(requests[1].takeover_websocket_connection_id, connectionId,
    "takeover replacement request lost its exact WebSocket-generation binding");
  connection.stop();
}

async function testStandbyAndFailureBackoff() {
  const root = createDeviceIdentity();
  const session = createDeviceSessionIdentity(root, ORIGIN, SERVER, VERSION, NOW);
  const scheduler = new ManualScheduler();
  const requests = [];
  const takeoverConnectionId = `connection_${"b".repeat(43)}`;
  const connection = new DaemonHttpRelayConnection({
    workerUrl: ORIGIN, deviceIdentity: session, expectedServer: SERVER, expectedVersion: VERSION,
    instanceId: "instance_backoff123456", scheduler, now: () => scheduler.now, wallNow: () => NOW + scheduler.now,
    minimumRequestIntervalMs: 1, pollIntervalMs: 1000, standbyRetryIntervalMs: 50,
    failureBackoffBaseMs: 10, failureBackoffMaximumMs: 40,
    requestTimeoutMs: 8000, livenessTimeoutMs: 12000,
    descriptor: () => ({ tools: ["list_dir"], policy: { profile: "full" }, relayDiagnostics: {} }),
    ownedCallIds: () => [],
    postRequest: async ({ body }) => {
      requests.push({ at: scheduler.now, body: JSON.parse(body) });
      if (requests.length === 1 || requests.length === 4 || requests.length >= 5) {
        return response({ protocol: 1, phase: "standby", ack_daemon_seq: 0, messages: [] });
      }
      throw Object.assign(new Error("synthetic fast network failure"), { code: "ECONNRESET" });
    },
  });
  connection.start();
  await runNext(scheduler);
  assert.equal(connection.status().standby, true,
    "successful standby response was not exposed as warm fallback state");
  assert.equal(connection.status().takeover_pending, false,
    "ordinary standby was mislabeled as an exact-generation takeover");
  scheduler.advance(49); await flushAsync();
  assert.equal(requests.length, 1, "successful standby prewarm still retried at the old sub-second cadence");
  scheduler.advance(1); await flushAsync();
  assert.equal(requests.length, 2);
  scheduler.advance(9); await flushAsync();
  assert.equal(requests.length, 2, "first fast fallback failure ignored its retry backoff");
  scheduler.advance(1); await flushAsync();
  assert.equal(requests.length, 3);
  scheduler.advance(19); await flushAsync();
  assert.equal(requests.length, 3, "second fast fallback failure ignored exponential retry backoff");
  scheduler.advance(1); await flushAsync();
  assert.equal(requests.length, 4);
  assert.deepEqual(requests.map((request) => request.at), [0, 50, 60, 80],
    "fallback standby/failure retries did not follow the bounded 50/10/20 millisecond fixture cadence");

  connection.start({ takeoverWebSocket: true, takeoverWebSocketConnectionId: takeoverConnectionId });
  assert.equal(connection.status().takeover_pending, true,
    "exact-generation takeover did not replace standby state before its first request");
  await runNext(scheduler);
  assert.equal(requests.length, 5, "exact-generation takeover did not preempt the longer standby retry timer");
  assert.equal(requests[4].at, 81, "takeover preemption bypassed or exceeded the minimum request interval");
  assert.equal(requests[4].body.takeover_websocket, true);
  assert.equal(requests[4].body.takeover_websocket_connection_id, takeoverConnectionId,
    "preempted fallback request lost its exact WebSocket-generation takeover binding");
  connection.stop();
}

async function testTakeoverTimeoutFitsNewCallRecoveryWindow() {
  const root = createDeviceIdentity();
  const session = createDeviceSessionIdentity(root, ORIGIN, SERVER, VERSION, NOW);
  const scheduler = new ManualScheduler();
  const activation = `activate_${"t".repeat(43)}`;
  const connectionId = `connection_${"u".repeat(43)}`;
  const requestTimeouts = [];
  let requestNumber = 0;
  let readyAt = null;
  let connection;
  connection = new DaemonHttpRelayConnection({
    workerUrl: ORIGIN, deviceIdentity: session, expectedServer: SERVER, expectedVersion: VERSION,
    instanceId: "instance_takeover_budget", scheduler, now: () => scheduler.now, wallNow: () => NOW + scheduler.now,
    minimumRequestIntervalMs: 750, pollIntervalMs: 1000, failureBackoffBaseMs: 1000,
    requestTimeoutMs: 7000, takeoverRequestTimeoutMs: 3000, livenessTimeoutMs: 12000,
    descriptor: () => ({ tools: ["list_dir"], policy: { profile: "full" }, relayDiagnostics: {} }),
    ownedCallIds: () => [],
    postRequest: ({ body, timeoutMs }) => {
      requestNumber += 1;
      requestTimeouts.push(timeoutMs);
      const parsed = JSON.parse(body);
      assert.equal(parsed.takeover_websocket, true,
        "recovery-budget fixture lost exact-generation takeover while retrying");
      assert.equal(parsed.takeover_websocket_connection_id, connectionId,
        "recovery-budget fixture changed takeover generation while retrying");
      if (requestNumber === 1) {
        return new Promise((_resolve, reject) => {
          scheduler.setTimeout(() => reject(Object.assign(new Error("synthetic stale network epoch"), { code: "ETIMEDOUT" })), timeoutMs);
        });
      }
      if (requestNumber === 2) {
        return Promise.resolve(response({
          protocol: 1, phase: "probing", activation_token: activation, ack_daemon_seq: 0,
          messages: [
            { seq: 1, payload: { type: "resume_calls", ids: [] } },
            { seq: 2, payload: { type: "ready_ack", server: SERVER, version: VERSION } },
          ],
        }));
      }
      return Promise.resolve(response({
        protocol: 1, phase: "ready", activation_token: activation, ack_daemon_seq: 2, messages: [],
      }));
    },
    onMessage: (raw, context) => {
      const message = JSON.parse(raw);
      if (message.type !== "ready_ack") return;
      assert.equal(connection.confirmReady(message), true,
        "takeover recovery-budget fixture rejected Worker readiness acknowledgement");
      assert.equal(connection.sendForSession({ type: "resume_calls_ack", missing_ids: [] }, context.sessionId).ok, true,
        "takeover recovery-budget fixture could not queue resume acknowledgement");
    },
    onReady: () => { readyAt = scheduler.now; },
  });

  connection.start({ takeoverWebSocket: true, takeoverWebSocketConnectionId: connectionId });
  await runNext(scheduler); // dispatch first takeover request; it remains stuck on the stale network epoch
  await runNext(scheduler); // bounded takeover deadline rejects the stale request
  await runNext(scheduler); // first failure backoff expires; replacement probing request succeeds
  await runNext(scheduler); // verified-ready proof completes after the hard request-start interval
  assert.deepEqual(requestTimeouts, [3000, 3000, 3000],
    "takeover handshake used the ordinary seven-second request budget instead of the recovery-bounded deadline");
  assert(readyAt !== null && readyAt < 15000,
    `takeover did not recover inside the new-call recovery window: ready_at_ms=${readyAt}`);
  connection.stop();
}

async function testPrimaryFallbackHandover() {
  const scheduler = new ManualScheduler();
  const ready = [];
  const disconnected = [];
  FakeWebSocketRelay.instances.length = 0;
  FakeHttpRelay.instances.length = 0;
  const relay = new ResilientRelayConnection({
    scheduler, fallbackDelayMs: 1500,
    WebSocketRelayClass: FakeWebSocketRelay,
    HttpRelayClass: FakeHttpRelay,
    websocket: {}, http: {},
    onReady: (event) => ready.push(event.transport),
    onDisconnect: (event) => disconnected.push(event.transport),
  });
  const started = relay.start();
  const ws = FakeWebSocketRelay.instances[0];
  const http = FakeHttpRelay.instances[0];
  assert.equal(ws.started, true);
  scheduler.advance(1499);
  assert.equal(http.started, false, "HTTPS fallback started before primary WSS activation grace elapsed");
  ws.emitReady();
  assert.equal(await started, true);
  scheduler.advance(24 * 60 * 60 * 1000);
  assert.equal(http.started, false,
    "healthy verified WSS generated HTTPS fallback maintenance traffic during a full simulated day");
  assert.equal(relay.status().https_fallback_warming, false);
  assert.equal(relay.status().https_fallback_standby, false);
  assert.equal(relay.send({ type: "one" }), true);
  assert.equal(ws.sent.length, 1, "ready WSS was not the preferred send path");

  ws.emitDegraded();
  scheduler.advance(0);
  assert.equal(http.started, true, "WSS liveness suspicion did not make the fallback available for confirmation failure");
  assert.equal(http.startOptions?.takeoverWebSocket, false,
    "WSS liveness suspicion prematurely took ownership away from a WSS still under confirmation");
  ws.emitRecovered();
  assert.equal(http.stopped, true, "recovered WSS left quota-consuming HTTPS fallback polling active");
  http.emitReady();
  assert.equal(http.stopped, true,
    "late HTTPS readiness after verified WSS recovery re-armed quota-consuming fallback polling");
  assert.equal(relay.status().transport, "websocket",
    "late HTTPS readiness stole transport ownership back from a recovered WSS generation");

  ws.emitDisconnect();
  scheduler.advance(0);
  assert.equal(http.started, true, "verified WSS loss did not start the HTTPS fallback");
  assert.equal(http.startOptions?.takeoverWebSocket, true,
    "established WSS loss did not promote standby into exact-generation HTTPS takeover");
  assert.equal(http.startOptions?.takeoverWebSocketConnectionId, `connection_${"a".repeat(43)}`,
    "HTTPS fallback takeover was not bound to the disconnected WebSocket generation");
  ws.lastErrorClass = "network_error"; ws.lastErrorReason = "network_unreachable";
  ws.lastErrorReady = true; ws.lastErrorAuthenticated = true;
  http.lastErrorClass = "timeout"; http.lastErrorReason = "connection_timeout";
  http.lastErrorReady = false; http.lastErrorAuthenticated = true;
  ws.outageDurationMs = 1350;
  http.emitReady();
  assert.equal(relay.status().transport, "https");
  assert.equal(relay.status().last_transport_error_class, "timeout");
  assert.equal(relay.status().last_transport_error_reason, "connection_timeout");
  assert.equal(relay.status().last_transport_error_ready, false);
  assert.equal(relay.status().last_transport_error_authenticated, true,
    "active HTTPS projection mixed WSS error context with fallback error classification");
  assert.equal(relay.status().outage_active, false,
    "ready HTTPS fallback still reported the bridge as globally unavailable");
  assert.equal(relay.status().https_fallback_last_takeover_ms, 1350,
    "verified HTTPS takeover did not retain the bounded bridge-continuity gap");
  assert.equal(relay.send({ type: "two" }), true);
  assert.equal(http.sent.length, 1, "ready HTTPS fallback did not carry relay traffic");

  ws.emitReady();
  assert.equal(relay.status().transport, "websocket", "verified WSS did not reclaim primary transport ownership");
  assert.equal(relay.status().https_fallback_last_takeover_ms, 1350,
    "WSS recovery erased the preceding HTTPS continuity evidence");
  assert.equal(http.stopped, true, "WSS reclaim did not retire the takeover session");
  scheduler.advance(24 * 60 * 60 * 1000);
  assert.equal(http.stopped, true, "WSS reclaim restarted quota-consuming HTTPS standby polling");
  assert.deepEqual(disconnected, ["websocket"], "transport handover generated a false second runtime disconnect");
  assert.deepEqual(ready, ["websocket", "https"],
    "preferred WSS reclaim emitted a duplicate global bridge-ready notification");
  relay.stop();
}


async function testFallbackOutageAttributionHistory() {
  const scheduler = new ManualScheduler();
  FakeWebSocketRelay.instances.length = 0;
  FakeHttpRelay.instances.length = 0;
  const relay = new ResilientRelayConnection({
    scheduler, fallbackDelayMs: 1500,
    WebSocketRelayClass: FakeWebSocketRelay,
    HttpRelayClass: FakeHttpRelay,
    websocket: {}, http: {},
  });
  const started = relay.start();
  const ws = FakeWebSocketRelay.instances[0];
  const http = FakeHttpRelay.instances[0];
  ws.emitReady();
  assert.equal(await started, true);

  ws.outageCount = 1; ws.outageActive = true; ws.outageDurationMs = 1100; ws.recentOutages = [];
  ws.emitDisconnect();
  scheduler.advance(0);
  http.emitReady();
  assert.equal(relay.status().https_fallback_last_takeover_outage_number, 1,
    "fallback takeover was not bound to the active WebSocket outage number");
  ws.outageActive = false; ws.recentOutages = [{ outage_number: 1 }];
  ws.emitReady();
  let history = relay.status().recent_outages;
  assert.deepEqual(history.map((entry) => [entry.outage_number, entry.https_fallback_taken_over, entry.https_fallback_takeover_ms]),
    [[1, true, 1100]], "completed outage lost its fallback takeover evidence");

  ws.outageCount = 2; ws.outageActive = true; ws.outageDurationMs = 900;
  ws.emitDisconnect();
  scheduler.advance(0);
  ws.outageActive = false; ws.recentOutages = [{ outage_number: 2 }, { outage_number: 1 }];
  ws.emitReady();
  history = relay.status().recent_outages;
  assert.deepEqual(history.map((entry) => [entry.outage_number, entry.https_fallback_taken_over, entry.https_fallback_takeover_ms]),
    [[2, false, 0], [1, true, 1100]],
    "prior fallback evidence was either lost or misattributed to a later no-takeover outage");

  ws.outageCount = 3; ws.outageActive = true; ws.outageDurationMs = 700;
  ws.emitDisconnect();
  scheduler.advance(0);
  http.emitReady();
  ws.outageActive = false; ws.recentOutages = [{ outage_number: 3 }, { outage_number: 2 }, { outage_number: 1 }];
  ws.emitReady();
  history = relay.status().recent_outages;
  assert.deepEqual(history.map((entry) => [entry.outage_number, entry.https_fallback_taken_over, entry.https_fallback_takeover_ms]),
    [[3, true, 700], [2, false, 0], [1, true, 1100]],
    "multiple takeover episodes were not retained independently in recent outage history");
  assert.equal(relay.status().https_fallback_last_takeover_outage_number, 3,
    "last takeover outage identity did not advance with the newest takeover");
  relay.stop();
}

function testFallbackDiagnosticProjectionContract() {
  const local = relayHandshakeDiagnostics({
    outage_count: 8,
    outage_active: true,
    outage_started_at: "2026-09-13T00:00:00.000Z",
    outage_duration_ms: 8000,
    outage_attempts: 2,
    last_disconnected_at: "2026-09-13T00:00:07.000Z",
    https_fallback_last_takeover_ms: 1350,
    https_fallback_last_takeover_outage_number: 8,
    recent_outages: [{
      outage_number: 7,
      disconnected_at: "2026-09-12T23:59:00.000Z",
      last_disconnect_at: "2026-09-12T23:59:01.000Z",
      ready_at: "2026-09-12T23:59:02.000Z",
      duration_ms: 2000,
      https_fallback_taken_over: true,
      https_fallback_takeover_ms: 700,
      private_connection_id: "must-not-survive",
    }, {
      outage_number: 6,
      duration_ms: 1000,
      https_fallback_taken_over: false,
      https_fallback_takeover_ms: 999,
      private_proxy_url: "must-not-survive",
    }],
  });
  assert.equal(local.https_fallback_last_takeover_outage_number, 8,
    "local relay sanitizer lost the latest takeover outage identity");
  assert.deepEqual(local.recent_outages.map((entry) => [
    entry.outage_number, entry.https_fallback_taken_over, entry.https_fallback_takeover_ms,
  ]), [[7, true, 700], [6, false, 0]],
  "local relay sanitizer did not preserve exact takeover/no-takeover episode semantics");
  assert.equal(local.recent_outages[0].private_connection_id, undefined);
  assert.equal(local.recent_outages[1].private_proxy_url, undefined);

  const floatDiagnostics = relayHandshakeDiagnostics({
    last_ready_duration_ms: 11628224.7105,
    heartbeat: {
      last_probe_dispatch_ms: 3099.482,
    },
  });
  assert.equal(floatDiagnostics.previous_ready_duration_ms, 11628225);
  assert.equal(floatDiagnostics.last_probe_dispatch_ms, 3099);

  const worker = sanitizeDaemonRelayDiagnostics(local);
  assert(worker, "Worker sanitizer rejected the bounded local relay diagnostic schema");
  assert.equal(worker.https_fallback_last_takeover_outage_number, 8);
  assert.deepEqual(worker.recent_outages.map((entry) => [
    entry.outage_number, entry.https_fallback_taken_over, entry.https_fallback_takeover_ms,
  ]), [[7, true, 700], [6, false, 0]],
  "Worker sanitizer changed bounded per-outage fallback attribution");

  const recovered = relayDiagnosticsAfterReady(worker, "2026-09-13T00:00:09.000Z");
  assert(recovered && recovered.recent_outages[0].outage_number === 8
    && recovered.recent_outages[0].https_fallback_taken_over === true
    && recovered.recent_outages[0].https_fallback_takeover_ms === 1350,
  "Worker synthesized recovery did not bind the matching latest takeover to outage 8");
  const stale = relayDiagnosticsAfterReady({
    ...worker, https_fallback_last_takeover_outage_number: 7,
  }, "2026-09-13T00:00:09.000Z");
  assert(stale && stale.recent_outages[0].outage_number === 8
    && stale.recent_outages[0].https_fallback_taken_over === false
    && stale.recent_outages[0].https_fallback_takeover_ms === 0,
  "Worker synthesized recovery misattributed an older fallback takeover to outage 8");

  const compact = compactRuntimeRelay({
    authenticated: true, ready: true, closed: false, transport: "https",
    network_route: "system-network-stack", outage_count: 8,
    https_fallback_active: true, websocket_ready: false,
    https_fallback_last_takeover_ms: 1350,
    https_fallback_last_takeover_outage_number: 8,
    https_fallback: { private_proxy_url: "must-not-survive" },
  });
  assert(compact?.https_fallback_last_takeover_ms === 1350
    && compact.https_fallback_last_takeover_outage_number === 8
    && !("https_fallback" in compact),
  "compact relay summary lost bounded takeover correlation or leaked fallback internals");

  const invalidLocal = relayHandshakeDiagnostics({
    https_fallback_last_takeover_ms: Number.POSITIVE_INFINITY,
    https_fallback_last_takeover_outage_number: Number.POSITIVE_INFINITY,
    recent_outages: [{
      outage_number: 1, https_fallback_taken_over: false,
      https_fallback_takeover_ms: 999, private_value: "must-not-survive",
    }],
  });
  assert.equal(invalidLocal.https_fallback_last_takeover_ms, 0);
  assert.equal(invalidLocal.https_fallback_last_takeover_outage_number, 0);
  assert.equal(invalidLocal.recent_outages[0].https_fallback_taken_over, false);
  assert.equal(invalidLocal.recent_outages[0].https_fallback_takeover_ms, 0);
  assert.equal(invalidLocal.recent_outages[0].private_value, undefined);

  const invalidWorker = sanitizeDaemonRelayDiagnostics({
    schema_version: 1,
    https_fallback_last_takeover_ms: Number.POSITIVE_INFINITY,
    https_fallback_last_takeover_outage_number: Number.POSITIVE_INFINITY,
    recent_outages: [{
      outage_number: 1, https_fallback_taken_over: true,
      https_fallback_takeover_ms: Number.POSITIVE_INFINITY, private_value: "must-not-survive",
    }],
  });
  assert(invalidWorker
    && invalidWorker.https_fallback_last_takeover_ms === 0
    && invalidWorker.https_fallback_last_takeover_outage_number === 0
    && invalidWorker.recent_outages[0].https_fallback_taken_over === true
    && invalidWorker.recent_outages[0].https_fallback_takeover_ms === 0
    && invalidWorker.recent_outages[0].private_value === undefined,
  "Worker sanitizer accepted unbounded or private fallback diagnostic metadata");
}

async function testWebSocketHandshakeUsesResilientFallbackDiagnostics() {
  const now = Date.now();
  const root = createDeviceIdentity();
  const session = createDeviceSessionIdentity(root, ORIGIN, SERVER, VERSION, now);
  const issuedAt = Math.floor(now / 1000);
  const wrapperStatus = {
    transport: "https", network_route: "system-network-stack",
    last_transport_error_reason: "connection_timeout",
    outage_count: 4,
    https_fallback_last_takeover_ms: 850,
    https_fallback_last_takeover_outage_number: 4,
    recent_outages: [{
      outage_number: 4,
      duration_ms: 1900,
      https_fallback_taken_over: true,
      https_fallback_takeover_ms: 850,
      private_proxy_url: "must-not-survive",
    }],
  };
  const rawWebSocketStatus = {
    transport: "websocket", network_route: "application-http-proxy",
    last_transport_error_reason: "connection_reset",
    outage_count: 4,
    https_fallback_last_takeover_ms: 0,
    https_fallback_last_takeover_outage_number: 0,
    recent_outages: [{ outage_number: 4, duration_ms: 1900 }],
  };
  const runtime = {
    logger: { info() {}, warn() {}, error() {} },
    relayInstanceId: "instance_runtime_relay_projection_1",
    tools: () => [],
    policy: {},
    relay: { status: () => wrapperStatus },
    relayOwnedCallIds: () => [],
    handleRelayDisconnect() {},
    handleRelayReady() {},
    async stop() {},
  };
  const options = runtimeRelayConnectionOptions(runtime, {
    workerUrl: ORIGIN,
    sessionIdentity: session,
    expectedVersion: VERSION,
    onMessage() {},
  });
  const welcome = {
    type: "welcome",
    server: SERVER,
    version: VERSION,
    worker_origin: ORIGIN,
    authentication: {
      scheme: session.scheme,
      challenge: `daemon_challenge_${"a".repeat(40)}`,
      issued_at: issuedAt,
      expires_at: issuedAt + 60,
    },
  };
  const hello = await options.websocket.helloMessage(welcome, rawWebSocketStatus);
  assert.equal(hello.relay_diagnostics.transport, "websocket");
  assert.equal(hello.relay_diagnostics.network_route, rawWebSocketStatus.network_route);
  assert.equal(hello.relay_diagnostics.last_transport_error_reason, "connection_reset");
  const http = options.http.descriptor({
    transport: "https", network_route: "system-network-stack", last_transport_error_reason: "connection_timeout",
  });
  assert.equal(http.relayDiagnostics.transport, "https");
  assert.equal(http.relayDiagnostics.network_route, "system-network-stack");
  assert.equal(http.relayDiagnostics.last_transport_error_reason, "connection_timeout");
  assert.equal(http.relayDiagnostics.https_fallback_last_takeover_outage_number, 4);
  assert.equal(hello.relay_diagnostics.https_fallback_last_takeover_outage_number, 4,
    "WebSocket daemon hello ignored resilient fallback takeover identity");
  assert.deepEqual(hello.relay_diagnostics.recent_outages.map((entry) => [
    entry.outage_number, entry.https_fallback_taken_over, entry.https_fallback_takeover_ms,
  ]), [[4, true, 850]],
  "WebSocket daemon hello lost resilient per-outage fallback takeover attribution");
  assert.equal(hello.relay_diagnostics.recent_outages[0].private_proxy_url, undefined,
    "WebSocket daemon hello leaked private relay diagnostic metadata");

  runtime.relay = null;
  const startupHello = await options.websocket.helloMessage(welcome, rawWebSocketStatus);
  assert.deepEqual(startupHello.relay_diagnostics.recent_outages.map((entry) => [
    entry.outage_number, entry.https_fallback_taken_over, entry.https_fallback_takeover_ms,
  ]), [[4, false, 0]],
  "WebSocket daemon hello lost the raw-status fallback before the resilient wrapper is available");
}

async function testPrimaryFallbackHandoverStress() {
  const cycles = 128;
  const scheduler = new ManualScheduler();
  const ready = [];
  const disconnected = [];
  FakeWebSocketRelay.instances.length = 0;
  FakeHttpRelay.instances.length = 0;
  const relay = new ResilientRelayConnection({
    scheduler, fallbackDelayMs: 1500,
    WebSocketRelayClass: FakeWebSocketRelay,
    HttpRelayClass: FakeHttpRelay,
    websocket: {}, http: {},
    onReady: (event) => ready.push(event.transport),
    onDisconnect: (event) => disconnected.push(event.transport),
  });
  const started = relay.start();
  const ws = FakeWebSocketRelay.instances[0];
  const http = FakeHttpRelay.instances[0];
  ws.emitReady();
  assert.equal(await started, true);

  for (let index = 0; index < cycles; index += 1) {
    const generation = `connection_${String.fromCharCode(65 + (index % 26)).repeat(43)}`;
    ws.takeoverConnectionId = () => generation;
    assert.equal(relay.status().transport, "websocket",
      `stress cycle ${index} did not begin with WSS ownership`);
    assert.equal(http.stopped, true,
      `stress cycle ${index} began with quota-consuming HTTPS standby activity`);

    ws.emitDisconnect();
    scheduler.advance(0);
    assert.equal(http.startOptions?.takeoverWebSocket, true,
      `stress cycle ${index} did not promote standby after WSS loss`);
    assert.equal(http.startOptions?.takeoverWebSocketConnectionId, generation,
      `stress cycle ${index} lost exact disconnected-generation binding`);

    ws.outageDurationMs = index + 1;
    http.emitReady();
    assert.equal(relay.status().transport, "https",
      `stress cycle ${index} did not converge to HTTPS ownership`);
    assert.equal(relay.send({ type: "stress_https", index }), true,
      `stress cycle ${index} could not send through HTTPS takeover`);

    ws.emitReady();
    assert.equal(relay.status().transport, "websocket",
      `stress cycle ${index} did not return ownership to WSS`);
    assert.equal(http.stopped, true,
      `stress cycle ${index} left HTTPS fallback polling active after WSS reclaim`);
    assert.equal(relay.send({ type: "stress_websocket", index }), true,
      `stress cycle ${index} could not send through reclaimed WSS`);
  }

  assert.equal(disconnected.length, cycles,
    "stress handovers produced a missing or duplicate global disconnect notification");
  assert(disconnected.every((transport) => transport === "websocket"),
    "stress handovers reported a false HTTPS global disconnect");
  assert.equal(ready.filter((transport) => transport === "websocket").length, 1,
    "stress WSS reclaims emitted duplicate global ready notifications");
  assert.equal(ready.filter((transport) => transport === "https").length, cycles,
    "stress HTTPS takeovers produced a missing or duplicate global ready notification");
  relay.stop();
}

function testSourceBoundRelaySessionRouting() {
  FakeWebSocketRelay.instances.length = 0;
  FakeHttpRelay.instances.length = 0;
  const relay = new ResilientRelayConnection({
    scheduler: new ManualScheduler(), WebSocketRelayClass: FakeWebSocketRelay, HttpRelayClass: FakeHttpRelay,
    websocket: {}, http: {},
  });
  const ws = FakeWebSocketRelay.instances[0];
  const http = FakeHttpRelay.instances[0];
  ws.ready = true;
  http.ready = true;
  http.sessionId = 1_000_000_007;
  assert.equal(relay.isCurrentSession({ transport: "websocket", sessionId: 7 }), true);
  assert.equal(relay.isCurrentSession({ transport: "https", sessionId: 1_000_000_007 }), true);
  assert.equal(relay.isCurrentSession({ transport: "websocket", sessionId: 6 }), false,
    "ended WebSocket generation was accepted as current");
  const interrupted = [];
  ws.interrupt = (category) => { interrupted.push(["websocket", category]); return true; };
  http.interrupt = (category) => { interrupted.push(["https", category]); return true; };
  assert.equal(relay.interruptForContext("relay_transport_error",
    { transport: "https", sessionId: 1_000_000_007 }), true);
  assert.deepEqual(interrupted, [["https", "relay_transport_error"]],
    "source-bound interrupt affected the wrong relay transport");
  assert.equal(relay.interruptForContext("relay_transport_error",
    { transport: "websocket", sessionId: 6 }), false);
  assert.equal(interrupted.length, 1, "stale generation interrupt fell through to the active transport");
}

function testAuthenticationRefreshInterruptsBothTransports() {
  FakeWebSocketRelay.instances.length = 0;
  FakeHttpRelay.instances.length = 0;
  const relay = new ResilientRelayConnection({
    scheduler: new ManualScheduler(), WebSocketRelayClass: FakeWebSocketRelay, HttpRelayClass: FakeHttpRelay,
    websocket: {}, http: {},
  });
  const ws = FakeWebSocketRelay.instances[0];
  const http = FakeHttpRelay.instances[0];
  const categories = [];
  ws.interrupt = (category) => { categories.push(["websocket", category]); return true; };
  http.interrupt = (category) => { categories.push(["https", category]); return true; };
  assert.equal(relay.refreshAuthentication(), true,
    "session rotation did not request transport authentication refresh");
  assert.deepEqual(categories, [
    ["websocket", "relay_session_rotated"], ["https", "relay_session_rotated"],
  ], "session rotation refreshed only one relay transport or used an unstable close category");
}

function toolCallEnvelope() {
  return {
    type: "tool_call", id: "call_abcdefgh", tool: "list_dir", arguments: {}, timeout_ms: 20000,
    authorization: {
      account_id: "acct_abcdefghijklmnopqrst", account_version: 1,
      client_id: `mcp_client_${"d".repeat(43)}`, family_id: `mcp_family_${"e".repeat(43)}`, role: "owner",
    },
  };
}

function response(body) { return { statusCode: 200, body: JSON.stringify(body), networkRoute: "system-network-stack" }; }

async function runNext(scheduler) {
  scheduler.runNext();
  await flushAsync();
}

async function flushAsync() {
  await new Promise((resolve) => { setImmediate(resolve); });
}

function fakeHttpRequest(handler) {
  return (target, options, onResponse) => {
    const request = new EventEmitter();
    request.destroy = (error) => { if (error) queueMicrotask(() => request.emit("error", error)); };
    request.end = (body) => {
      queueMicrotask(() => {
        let scripted;
        try { scripted = handler({ target, options, body }); }
        catch (error) { request.emit("error", error); return; }
        const response = new EventEmitter();
        response.statusCode = scripted.statusCode ?? 200;
        response.headers = scripted.headers ?? {};
        response.destroy = () => {};
        onResponse(response);
        const payload = Buffer.from(scripted.body ?? "");
        if (payload.length > 0) response.emit("data", payload);
        response.emit("end");
      });
    };
    return request;
  };
}

class MemoryStorage {
  constructor() { this.values = new Map(); this.putCalls = 0; }
  async get(key) { return this.values.get(key); }
  async put(key, value) { this.putCalls += 1; this.values.set(key, structuredClone(value)); }
  async transaction(callback) { return callback(this); }
}

class ManualScheduler {
  constructor() { this.now = 0; this.nextId = 1; this.tasks = new Map(); }
  setTimeout(callback, delay) {
    const id = this.nextId++;
    this.tasks.set(id, { at: this.now + Math.max(0, Number(delay) || 0), callback });
    return { id, unref() {} };
  }
  clearTimeout(handle) { if (handle?.id) this.tasks.delete(handle.id); }
  advance(milliseconds) { this.now += milliseconds; this.runDue(); }
  runNext() {
    const next = [...this.tasks.entries()].sort((left, right) => left[1].at - right[1].at || left[0] - right[0])[0];
    assert(next, "manual scheduler had no pending task");
    this.now = Math.max(this.now, next[1].at);
    this.tasks.delete(next[0]);
    next[1].callback();
  }
  runDue() {
    for (;;) {
      const next = [...this.tasks.entries()].filter(([, task]) => task.at <= this.now)
        .sort((left, right) => left[1].at - right[1].at || left[0] - right[0])[0];
      if (!next) return;
      this.tasks.delete(next[0]); next[1].callback();
    }
  }
}

class FakeRelayBase {
  constructor(options) {
    this.options = options; this.started = false; this.stopped = false; this.ready = false; this.sent = []; this.sessionId = 7;
    this.startOptions = undefined; this.standby = false;
    this.lastErrorClass = null; this.lastErrorReason = "unknown"; this.lastErrorReady = false; this.lastErrorAuthenticated = false;
  }
  start(options = {}) { this.started = true; this.stopped = false; this.startOptions = options; if (options.takeoverWebSocket === true) this.standby = false; return new Promise(() => {}); }
  stop() { this.stopped = true; this.ready = false; this.standby = false; }
  status() { return {
    ready: this.ready, closed: !this.started || this.stopped, transport: this.kind, standby: this.standby,
    outage_count: this.outageCount || 0, outage_active: this.outageActive === true,
    outage_duration_ms: this.outageDurationMs || 0,
    recent_outages: Array.isArray(this.recentOutages) ? structuredClone(this.recentOutages) : [],
    last_transport_error_class: this.lastErrorClass,
    last_transport_error_reason: this.lastErrorReason,
    last_transport_error_ready: this.lastErrorReady,
    last_transport_error_authenticated: this.lastErrorAuthenticated,
  }; }
  currentSessionId() { return this.ready ? this.sessionId : 0; }
  send(value) { if (!this.ready) return false; this.sent.push(value); return true; }
  sendForSession(value, sessionId) { return this.ready && sessionId === this.sessionId && this.send(value)
    ? { ok: true, reason: "sent" } : { ok: false, reason: "transport_unavailable" }; }
  interrupt() { this.emitDisconnect(); return true; }
  confirmReady() { return true; }
  handleServerError() { return false; }
  observeWelcome() { return false; }
  acknowledge() { return false; }
  emitReady() { this.ready = true; this.standby = false; this.stopped = false; this.options.onReady?.({ sessionId: this.sessionId }); }
  markStandby() { this.ready = false; this.standby = true; this.stopped = false; }
  emitDisconnect() { const wasReady = this.ready; this.ready = false; if (wasReady) this.options.onDisconnect?.(); }
}

class FakeWebSocketRelay extends FakeRelayBase {
  static instances = [];
  constructor(options) { super(options); this.kind = "websocket"; FakeWebSocketRelay.instances.push(this); }
  takeoverConnectionId() { return `connection_${"a".repeat(43)}`; }
  emitDegraded() { this.options.onDegraded?.({ category: "relay_transport_timeout" }); }
  emitRecovered() { this.options.onRecovered?.({ category: "relay_transport_timeout" }); }
}
class FakeHttpRelay extends FakeRelayBase {
  static instances = [];
  constructor(options) { super(options); this.kind = "https"; FakeHttpRelay.instances.push(this); }
}

await testInitialRelaySettlement({ ManualScheduler, FakeWebSocketRelay, FakeHttpRelay, ORIGIN, SERVER, VERSION, NOW });
await testRelayRetryPolicy({ ManualScheduler, runNext, fakeHttpRequest, MemoryStorage, ORIGIN, SERVER, VERSION, NOW });
await testExecutedIdleRelayBudget();
await testSignedHttpRelayAuthentication();
testQuotaSafeRelayCadenceDefaults();
await testDynamicHttpDeviceSessionProvider();
testTransportSequences();
await testSignedHttpEnvelopeBudget();
await testDedicatedHttpFallbackProxy();
await testHttpFallbackFailureClassification();
await testLocalLostResponseDoesNotReplayToolCall();
await testSessionResetDoesNotCommitPriorInboundSequence();
await testTakeoverPreemptsStandbyRequest();
await testStandbyAndFailureBackoff();
await testTakeoverTimeoutFitsNewCallRecoveryWindow();
testAuthenticationRefreshInterruptsBothTransports();
testSourceBoundRelaySessionRouting();
await testPrimaryFallbackHandover();
await testFallbackOutageAttributionHistory();
testFallbackDiagnosticProjectionContract();
await testWebSocketHandshakeUsesResilientFallbackDiagnostics();
await testPrimaryFallbackHandoverStress();
await testPhase5ResilienceFixes();
console.log("relay HTTP fallback reliability test ok");

async function testSignedHttpEnvelopeBudget() {
  const root = createDeviceIdentity();
  const identity = createDeviceSessionIdentity(root, ORIGIN, SERVER, VERSION, NOW);
  const scheduler = new ManualScheduler();
  const receivedSequences = [];
  const storage = new MemoryStorage();
  const activationToken = "activate_" + "b".repeat(43);
  const connection = new DaemonHttpRelayConnection({
    workerUrl: ORIGIN, deviceIdentity: identity, expectedServer: SERVER, expectedVersion: VERSION,
    instanceId: "instance_envelope_budget_12345678", scheduler,
    now: () => scheduler.now, wallNow: () => NOW + scheduler.now, minimumRequestIntervalMs: 1,
    ownedCallIds: () => Array.from({ length: 32 }, (_, index) => "call_" + String(index).padStart(3, "0") + "a".repeat(237)),
    postRequest: async ({ headers, body }) => {
      assert(Buffer.byteLength(body) <= relayContract.httpFallbackMaximumEnvelopeBytes,
        "signed HTTPS poll omitted framing or request metadata from its byte budget");
      assert.equal(await verifyDaemonHttpRelayRequest({
        storage, publicKeyJson: publicDeviceJwkJson(root), headers: new Headers(headers), body: Buffer.from(body),
        workerOrigin: ORIGIN, server: SERVER, version: VERSION, now: Math.floor((NOW + scheduler.now) / 1000),
      }), true, "bounded outbound poll lost its exact-body device authentication");
      const request = JSON.parse(body);
      receivedSequences.push(...request.messages.map((message) => message.seq));
      return response({ protocol: 1, phase: "probing", activation_token: activationToken,
        ack_daemon_seq: request.messages.at(-1)?.seq ?? connection.outbound.acknowledged, messages: [] });
    },
  });
  try {
    connection.start();
    connection.authenticated = true;
    connection.activationToken = activationToken;
    for (const size of [relayContract.httpFallbackMaximumMessageBytes, 64 * 1024]) {
      const payload = { type: "tool_result", id: "call_12345678", result: "" };
      payload.result = "x".repeat(size - Buffer.byteLength(JSON.stringify(payload)));
      connection.outbound.enqueue(payload);
    }
    await connection.poll();
    assert.deepEqual(receivedSequences, [1], "first bounded envelope did not retain the unsent tail");
    assert.equal(connection.outbound.messages.length, 1);
    scheduler.now += connection.minimumRequestIntervalMs;
    await connection.poll();
    assert.deepEqual(receivedSequences, [1, 2], "bounded poll lost or replayed the deferred result");
    assert.equal(connection.outbound.messages.length, 0);
  } finally { connection.stop(); }
}

async function testPhase5ResilienceFixes() {
  // 1. Degraded zero-delay fallback timer must be superseded when disconnect supplies takeoverConnectionId.
  const scheduler = new ManualScheduler();
  const ready = [];
  const handovers = [];
  FakeWebSocketRelay.instances.length = 0;
  FakeHttpRelay.instances.length = 0;
  const relay = new ResilientRelayConnection({
    scheduler, fallbackDelayMs: 1500,
    WebSocketRelayClass: FakeWebSocketRelay,
    HttpRelayClass: FakeHttpRelay,
    websocket: {}, http: {},
    onReady: (event) => ready.push(event.transport),
    onTransportHandover: (event) => handovers.push(event),
  });
  const started = relay.start();
  const ws = FakeWebSocketRelay.instances[0];
  const http = FakeHttpRelay.instances[0];
  ws.emitReady();
  await started;
  ws.emitDegraded();
  ws.emitDisconnect();
  scheduler.advance(0);
  assert.equal(http.startOptions?.takeoverWebSocket, true,
    "degraded zero-delay fallback dropped takeover_websocket on synchronous disconnect");
  assert.equal(http.startOptions?.takeoverWebSocketConnectionId, `connection_${"a".repeat(43)}`);

  // 2. HTTPS->WS reclaim fires onTransportHandover without duplicating global onReady.
  http.emitReady();
  ws.emitReady();
  assert.deepEqual(ready, ["websocket", "https"]);
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].transport, "websocket");
  assert.equal(handovers[0].previousTransport, "https");
  relay.stop();

  // 3. Interrupt during in-flight poll reschedules immediately with 0 failures; ready clears takeover fields.
  const root = createDeviceIdentity();
  const identity = createDeviceSessionIdentity(root, ORIGIN, SERVER, VERSION, NOW);
  const httpScheduler = new ManualScheduler();
  const sentEnvelopes = [];
  let releaseFirstPoll;
  const activationToken = "activate_" + "c".repeat(43);
  const connection = new DaemonHttpRelayConnection({
    workerUrl: ORIGIN, deviceIdentity: identity, expectedServer: SERVER, expectedVersion: VERSION,
    instanceId: "instance_interrupt_clear_1234567", scheduler: httpScheduler,
    now: () => httpScheduler.now, wallNow: () => NOW + httpScheduler.now,
    minimumRequestIntervalMs: 1, pollIntervalMs: 1000,
    postRequest: async ({ body, signal }) => {
      const parsed = JSON.parse(body);
      sentEnvelopes.push(parsed);
      if (sentEnvelopes.length === 1) {
        return new Promise((_resolve, reject) => {
          releaseFirstPoll = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          signal.addEventListener("abort", releaseFirstPoll, { once: true });
        });
      }
      if (sentEnvelopes.length === 2) {
        return response({ protocol: 1, phase: "probing", activation_token: activationToken, ack_daemon_seq: 0,
          messages: [{ seq: 1, payload: { type: "ready_ack", server: SERVER, version: VERSION } }] });
      }
      return response({ protocol: 1, phase: "ready", activation_token: activationToken, ack_daemon_seq: parsed.messages.at(-1)?.seq ?? 0, messages: [] });
    },
    onMessage: (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === "ready_ack") connection.confirmReady(msg);
    },
  });
  try {
    connection.start({ takeoverWebSocket: true, takeoverWebSocketConnectionId: `connection_${"a".repeat(43)}` });
    await runNext(httpScheduler);
    assert.equal(sentEnvelopes.length, 1);
    assert.equal(connection.interrupt(), true);
    assert.equal(connection.inFlight, null);
    await flushAsync();
    assert.equal(connection.consecutiveFailures, 0, "interrupt counted aborted poll as transport failure");
    await runNext(httpScheduler);
    await runNext(httpScheduler);
    assert.equal(connection.ready, true);
    await runNext(httpScheduler);
    assert.equal(sentEnvelopes.at(-1)?.takeover_websocket, undefined,
      "ready HTTP relay continued sending stale takeover_websocket field");
    assert.equal(sentEnvelopes.at(-1)?.takeover_websocket_connection_id, undefined,
      "ready HTTP relay continued sending stale takeover_websocket_connection_id");
  } finally { connection.stop(); }
}
