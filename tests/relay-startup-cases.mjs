import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupRuntimeStartFailure } from "../src/local/cli/cli.mjs";
import { acquireDaemonLock, acquireStartupLock } from "../src/local/state/state-locks.mjs";
import { createDeviceIdentity, createDeviceSessionIdentity } from "../src/local/state/device-identity.mjs";
import { ResilientRelayConnection } from "../src/local/transport/resilient-relay.mjs";
import { DaemonHttpRelayConnection } from "../src/local/transport/daemon-http-relay.mjs";

const turn = () => new Promise((resolve) => { setImmediate(resolve); });
function observe(promise) {
  const record = {};
  promise.then((value) => { record.value = value; }, (error) => { record.error = error; });
  return record;
}

export async function testInitialRelaySettlement({ ManualScheduler, FakeWebSocketRelay, FakeHttpRelay, ORIGIN, SERVER, VERSION, NOW }) {
  const identity = createDeviceSessionIdentity(createDeviceIdentity(), ORIGIN, SERVER, VERSION, NOW);
  const ready = [];
  function setup({ wsError, postRequest, httpOptions, realWebSocket = false } = {}) {
    const scheduler = new ManualScheduler();
    const now = () => scheduler.now;
    class RejectingRelay extends FakeWebSocketRelay {
      start() { return Promise.reject(Object.assign(new Error("private relay sentinel"), { code: wsError })); }
    }
    const relay = new ResilientRelayConnection({
      scheduler, now, startupTimeoutMs: 100, fallbackDelayMs: 10,
      ...(realWebSocket ? {} : { WebSocketRelayClass: wsError ? RejectingRelay : FakeWebSocketRelay }),
      HttpRelayClass: postRequest ? DaemonHttpRelayConnection : FakeHttpRelay,
      websocket: {
        workerUrl: ORIGIN, scheduler, now, logger: {}, proxyAgentForUrl: () => null,
        connectionHeaders() { throw Object.assign(new Error("private relay sentinel"), { code: "device_session_expired" }); },
      },
      http: {
        workerUrl: ORIGIN, scheduler, now, wallNow: () => NOW, postRequest,
        deviceIdentity: identity, expectedVersion: VERSION, expectedServer: SERVER,
        minimumRequestIntervalMs: 1, failureBackoffBaseMs: 2, ...httpOptions,
      },
      onReady: ({ transport }) => ready.push(transport),
    });
    const started = relay.start();
    assert.equal(started, relay.start(), "concurrent starts did not share ownership");
    return { relay, scheduler, started, outcome: observe(started) };
  }

  // The local session provider is shared by both routes. No network request
  // should be attempted with an already-expired local session certificate.
  {
    const { relay, scheduler, outcome } = setup({ realWebSocket: true });
    await turn();
    assert.equal(outcome.error?.code, "relay_device_session_expired", "shared initial rejection did not settle");
    assert.doesNotMatch(outcome.error.message, /sentinel/);
    assert.equal(scheduler.tasks.size, 0);
    assert.equal(relay.http.started, false);
  }
  {
    const { relay, scheduler, outcome } = setup({ wsError: "relay_proxy_configuration" });
    await turn();
    scheduler.advance(10);
    assert(relay.http.started, "WebSocket-only failure killed a usable HTTPS fallback");
    relay.http.emitReady();
    await turn();
    assert.equal(outcome.value, true);
    scheduler.advance(200);
    assert.equal(relay.status().transport, "https");
    relay.stop();
  }
  {
    const { relay, scheduler } = setup({
      postRequest: () => assert.fail("invalid descriptors cannot reach the network"),
      httpOptions: { descriptor() { throw new Error("private descriptor sentinel"); } },
    });
    relay.http.start();
    await relay.http.poll();
    assert(relay.http.status().closed, "fatal local envelope error escaped or kept polling");
    relay.websocket.emitReady();
    assert.equal(await relay.start(), true);
    relay.stop();
    assert.equal(scheduler.tasks.size, 0);
  }
  for (const statusCode of [401, 403, 404, 405, 426]) {
    let requests = 0;
    const postRequest = async () => { requests++; return { statusCode, body: "private sentinel" }; };
    const { relay, scheduler, outcome } = setup({ postRequest });
    scheduler.advance(10);
    await turn();
    scheduler.advance(20);
    await turn();
    assert.equal(requests, 1, "non-retryable HTTP startup failure was reissued");
    assert.deepEqual(outcome, {}, "HTTP rejection incorrectly ruled out a viable WebSocket");
    relay.websocket.emitReady();
    await turn();
    assert.equal(outcome.value, true);
    assert.equal(scheduler.tasks.size, 0);
    relay.stop();

    const both = setup({ wsError: "relay_authentication_failed", postRequest });
    both.scheduler.advance(10);
    await turn();
    assert.equal(both.outcome.error?.code, "relay_startup_unavailable");
    assert.doesNotMatch(both.outcome.error.message, /sentinel/);
    assert.equal(both.scheduler.tasks.size, 0);
  }
  {
    const requests = [];
    const { relay, scheduler, outcome } = setup({ postRequest: async () => {
      requests.push(scheduler.now);
      return { statusCode: 503, retryAfterMs: 60, body: "" };
    } });
    scheduler.advance(10);
    await turn();
    scheduler.advance(59);
    assert.deepEqual(requests, [10]);
    scheduler.advance(1);
    await turn();
    assert.deepEqual(requests, [10, 70], "startup bypassed Retry-After");
    scheduler.advance(30);
    await turn();
    assert.equal(outcome.error?.code, "relay_startup_timeout");
    assert.equal(scheduler.tasks.size, 0);
    assert.equal(relay.closed, true);
    await testTemporaryOwnership(outcome.error, relay);
  }
  {
    let pending;
    const { relay, scheduler, outcome } = setup({ postRequest: ({ signal }) => new Promise((resolve) => { pending = { resolve, signal }; }) });
    scheduler.advance(10);
    await turn();
    const count = ready.length;
    scheduler.advance(90);
    await turn();
    assert.equal(outcome.error?.code, "relay_startup_timeout");
    assert.equal(pending.signal.aborted, true);
    pending.resolve({ statusCode: 200, body: "{}" });
    relay.websocket.emitReady();
    await turn();
    assert.equal(ready.length, count, "late callback revived abandoned startup");
    assert.equal(scheduler.tasks.size, 0);
  }
  {
    const { relay, scheduler, started } = setup();
    relay.stop();
    assert.equal(await started, false);
    assert.equal(scheduler.tasks.size, 0);
  }
}

async function testTemporaryOwnership(error, relay) {
  const dir = mkdtempSync(join(tmpdir(), "mbm-relay-start-"));
  try {
    const state = { paths: { stateRoot: dir, profileDir: join(dir, "state") }, workspace: { path: dir } };
    const startup = acquireStartupLock(state);
    const daemon = acquireDaemonLock(state);
    assert(startup.acquired && daemon.acquired);
    try {
      const failure = await cleanupRuntimeStartFailure(error, { stop() {
        assert(existsSync(daemon.path), "daemon ownership was released before cleanup");
        relay.stop();
      } }, daemon);
      assert.equal(failure, error);
    } finally { startup.release(); }
    assert(!existsSync(startup.path) && !existsSync(daemon.path));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
