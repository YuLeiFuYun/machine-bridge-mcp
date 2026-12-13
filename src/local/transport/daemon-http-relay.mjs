import { performance } from "node:perf_hooks";
import { randomBytes } from "node:crypto";
import relayContract from "../../shared/relay-contract.json" with { type: "json" };
import { readinessMismatch, classifyRelayTransportError, normalizeWorkerUrl } from "./relay-classification.mjs";
import { classifyOperationalError } from "../core/log.mjs";
import { createDaemonHttpRelayHeaders, classifyRelayTransportErrorReason, postDaemonHttpRelay, RelayInboundSequence, RelayOutboundSequence } from "./daemon-http-relay-protocol.mjs";
import { boundedRelayRetryAfterMs, relayFailureBackoffMs } from "./relay-recovery.mjs";
import { positiveInteger } from "../../shared/numbers.mjs";

const HTTP_SESSION_ID = /^relay_http_[A-Za-z0-9_-]{43}$/;

const ACTIVATION_TOKEN = /^activate_[A-Za-z0-9_-]{43}$/;

export class DaemonHttpRelayConnection {
  constructor(options = {}) {
    this.workerUrl = normalizeWorkerUrl(options.workerUrl);
    this.endpoint = `${this.workerUrl}/daemon/http`;
    this.deviceIdentity = options.deviceIdentity;
    this.deviceIdentityProvider = typeof options.deviceIdentityProvider === "function"
      ? options.deviceIdentityProvider : () => this.deviceIdentity;
    this.expectedServer = String(options.expectedServer || "");
    this.expectedVersion = String(options.expectedVersion || "");
    this.instanceId = String(options.instanceId || "");
    this.descriptor = typeof options.descriptor === "function" ? options.descriptor : () => ({});
    this.ownedCallIds = typeof options.ownedCallIds === "function" ? options.ownedCallIds : () => [];
    this.onMessage = typeof options.onMessage === "function" ? options.onMessage : () => {};
    this.onStartupFailure = options.onStartupFailure;
    this.onReady = typeof options.onReady === "function" ? options.onReady : () => {};
    this.onDisconnect = typeof options.onDisconnect === "function" ? options.onDisconnect : () => {};
    this.logger = options.logger || {};
    this.now = typeof options.now === "function" ? options.now : () => performance.now();
    this.wallNow = typeof options.wallNow === "function" ? options.wallNow : Date.now;
    this.scheduler = options.scheduler || { setTimeout, clearTimeout };
    this.postRequest = typeof options.postRequest === "function" ? options.postRequest : postDaemonHttpRelay;
    this.pollIntervalMs = positiveInteger(options.pollIntervalMs, relayContract.httpFallbackPollIntervalMs);
    this.minimumRequestIntervalMs = positiveInteger(options.minimumRequestIntervalMs, relayContract.httpFallbackMinimumRequestIntervalMs);
    this.standbyRetryIntervalMs = positiveInteger(options.standbyRetryIntervalMs, relayContract.httpFallbackStandbyRetryIntervalMs);
    this.failureBackoffBaseMs = positiveInteger(options.failureBackoffBaseMs, relayContract.httpFallbackFailureBackoffBaseMs);
    this.failureBackoffMaximumMs = positiveInteger(options.failureBackoffMaximumMs, relayContract.httpFallbackFailureBackoffMaximumMs);
    this.requestTimeoutMs = positiveInteger(options.requestTimeoutMs, relayContract.httpFallbackRequestTimeoutMs);
    this.takeoverRequestTimeoutMs = positiveInteger(options.takeoverRequestTimeoutMs, relayContract.httpFallbackTakeoverRequestTimeoutMs);
    this.livenessTimeoutMs = positiveInteger(options.livenessTimeoutMs, relayContract.httpFallbackLivenessTimeoutMs);
    this.sessionIdBase = positiveInteger(options.sessionIdBase, 1_000_000_000);
    this.outbound = new RelayOutboundSequence();
    this.inbound = new RelayInboundSequence();
    this.closed = true;
    this.ready = false;
    this.localReady = false;
    this.authenticated = false;
    this.activeSessionId = 0;
    this.sessionGeneration = 0;
    this.transportSessionId = "";
    this.activationToken = "";
    this.pollTimer = null;
    this.pollTimerDueAt = 0;
    this.inFlight = null;
    this.lastSuccessAt = 0;
    this.lastSuccessWallAt = 0;
    this.lastReadyWallAt = 0;
    this.lastErrorClass = "";
    this.lastErrorReason = "unknown";
    this.lastErrorReady = false;
    this.lastErrorAuthenticated = false;
    this.networkRoute = "system-network-stack";
    this.consecutiveFailures = 0;
    this.standby = false;
    this.lastRequestStartedAt = Number.NEGATIVE_INFINITY;
    this.retryNotBeforeAt = 0;
    this.lastRetryStatusCode = null;
    this.takeoverWebSocket = false;
    this.takeoverWebSocketConnectionId = "";
  }

  start(options = {}) {
    const takeoverConnectionId = typeof options.takeoverWebSocketConnectionId === "string"
      && /^connection_[A-Za-z0-9_-]{43}$/.test(options.takeoverWebSocketConnectionId)
      ? options.takeoverWebSocketConnectionId : "";
    let takeoverActivated = false;
    if (options.takeoverWebSocket === true && takeoverConnectionId) {
      takeoverActivated = !this.takeoverWebSocket || this.takeoverWebSocketConnectionId !== takeoverConnectionId;
      this.takeoverWebSocket = true;
      this.takeoverWebSocketConnectionId = takeoverConnectionId;
    }
    if (!this.closed) {
      if (takeoverActivated) {
        this.standby = false;
        this.clearPollTimer();
        if (this.inFlight) {
          const stale = this.inFlight;
          this.inFlight = null;
          stale.abort?.("daemon HTTP standby prewarm superseded by WebSocket takeover");
        }
      }
      this.schedulePoll(0);
      return;
    }
    this.closed = false;
    this.resetSession(false);
    this.schedulePoll(0);
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    this.clearPollTimer();
    this.inFlight?.abort?.("daemon HTTP relay stopped");
    this.inFlight = null;
    this.ready = false;
    this.localReady = false;
    this.authenticated = false;
    this.activeSessionId = 0;
    this.outbound.reset();
    this.inbound.reset();
    this.standby = false;
    this.takeoverWebSocket = false;
    this.takeoverWebSocketConnectionId = "";
  }

  status() {
    return {
      transport: "https",
      authenticated: this.authenticated,
      ready: this.ready,
      closed: this.closed,
      standby: this.standby === true,
      takeover_pending: this.takeoverWebSocket === true && this.ready !== true,
      network_route: this.networkRoute,
      application_heartbeat_interval_ms: this.pollIntervalMs,
      application_heartbeat_timeout_ms: this.livenessTimeoutMs,
      last_success_at: this.lastSuccessWallAt ? new Date(this.lastSuccessWallAt).toISOString() : null,
      last_ready_at: this.lastReadyWallAt ? new Date(this.lastReadyWallAt).toISOString() : null,
      last_transport_error_class: this.lastErrorClass || null,
      last_transport_error_reason: this.lastErrorReason,
      last_transport_error_ready: this.lastErrorReady,
      last_transport_error_authenticated: this.lastErrorAuthenticated,
      http_poll_failures: this.consecutiveFailures,
      http_retry_delay_ms: Math.max(0, Math.ceil(this.retryNotBeforeAt - this.now())),
      http_retry_status_code: this.lastRetryStatusCode,
    };
  }

  currentSessionId() { return this.authenticated ? this.activeSessionId : 0; }

  send(value) {
    if (!this.ready || this.closed) return false;
    try { this.outbound.enqueue(value); this.schedulePoll(0); return true; }
    catch (error) {
      this.lastErrorClass = classifyOperationalError(error);
      return false;
    }
  }

  sendForSession(value, expectedSessionId) {
    const sessionId = Number(expectedSessionId) || 0;
    if (!sessionId || sessionId !== this.activeSessionId) return { ok: false, reason: "session_ended" };
    if (this.closed || !this.authenticated) return { ok: false, reason: "transport_unavailable" };
    const preReadyControl = ["resume_calls_ack", "authority_revoke_ack"].includes(String(value?.type || ""));
    if (!this.ready && !preReadyControl) return { ok: false, reason: "transport_unavailable" };
    try { this.outbound.enqueue(value); this.schedulePoll(0); return { ok: true, reason: "sent" }; }
    catch { return { ok: false, reason: "send_failed" }; }
  }

  confirmReady(message = {}) {
    if (this.closed || !this.authenticated || this.localReady) return false;
    const mismatch = readinessMismatch(message, this.expectedServer, this.expectedVersion);
    if (mismatch) { this.resetSession(true); return false; }
    this.outbound.enqueue({ type: "https_ready" });
    this.localReady = true;
    return true;
  }

  interrupt() {
    if (this.closed) return false;
    const stale = this.inFlight;
    this.inFlight = null;
    stale?.abort?.("daemon HTTP relay interrupted");
    this.resetSession(true);
    this.schedulePoll(0);
    return true;
  }

  async poll() {
    if (this.closed || this.inFlight) return;
    this.clearPollTimer();
    const now = this.now();
    const earliest = Math.max(this.lastRequestStartedAt + this.minimumRequestIntervalMs, this.retryNotBeforeAt);
    if (now < earliest) { this.schedulePoll(earliest - now); return; }
    this.lastRequestStartedAt = now;
    let body;
    try { body = this.requestBody(); }
    catch {
      this.handleSessionFailure(Object.assign(new Error("invalid daemon HTTP relay envelope"), { code: "protocol_error" }));
      this.onStartupFailure?.("protocol_error");
      this.schedulePoll(this.nextPollDelay());
      return;
    }
    const controller = new AbortController();
    this.inFlight = controller;
    try {
      const headers = createDaemonHttpRelayHeaders(
        this.deviceIdentityProvider(), this.workerUrl, this.expectedServer, this.expectedVersion, body, this.wallNow(),
      );
      const response = await this.postRequest({
        url: this.endpoint, headers, body,
        timeoutMs: this.takeoverWebSocket && !this.ready ? this.takeoverRequestTimeoutMs : this.requestTimeoutMs,
        maximumResponseBytes: relayContract.httpFallbackMaximumEnvelopeBytes, signal: controller.signal,
      });
      if (this.inFlight !== controller || this.closed) return;
      this.networkRoute = response.networkRoute || this.networkRoute;
      await this.handleResponse(response.statusCode, response.body, response.retryAfterMs);
    } catch (error) {
      if (this.inFlight !== controller || this.closed) return;
      this.handleFailure(error);
      if (error?.code === "device_session_expired") this.onStartupFailure?.("relay_device_session_expired");
      if (error?.code === "relay_proxy_configuration") this.onStartupFailure?.(error.code);
    } finally {
      if (this.inFlight === controller) this.inFlight = null;
    }
    if (!this.closed) this.schedulePoll(this.nextPollDelay());
  }

  requestBody() {
    const descriptor = this.activationToken ? null : (this.descriptor(this.status()) || {});
    const envelope = {
      protocol: 1,
      session_id: this.transportSessionId,
      instance_id: this.instanceId,
      ...(this.activationToken ? { activation_token: this.activationToken } : {}),
      ack_worker_seq: this.inbound.acknowledged,
      owned_call_ids: [...this.ownedCallIds()].slice(0, 32),
      messages: [],
      ...(this.takeoverWebSocket ? { takeover_websocket: true } : {}),
      ...(this.takeoverWebSocketConnectionId ? { takeover_websocket_connection_id: this.takeoverWebSocketConnectionId } : {}),
      ...(descriptor ? {
        tools: descriptor.tools ?? [], policy: descriptor.policy ?? {},
        relay_diagnostics: descriptor.relayDiagnostics ?? {},
      } : {}),
    };
    const availableBytes = relayContract.httpFallbackMaximumEnvelopeBytes - Buffer.byteLength(JSON.stringify(envelope)) + 2;
    envelope.messages = this.outbound.snapshot(availableBytes);
    return JSON.stringify(envelope);
  }

  async handleResponse(statusCode, text, retryAfterMs = 0) {
    this.lastRetryStatusCode = [429, 503].includes(statusCode) ? statusCode : null;
    if (statusCode === 404 || statusCode === 405 || statusCode === 426) {
      this.handleSessionFailure(Object.assign(new Error("daemon HTTP fallback is not supported by the Worker"), { code: "daemon_http_unsupported" }));
      return;
    }
    if (statusCode === 401 || statusCode === 403) {
      this.handleSessionFailure(Object.assign(new Error("daemon HTTP fallback authentication failed"), { code: "authentication_failed" }));
      return;
    }
    if (statusCode === 409) {
      this.handleSessionFailure(Object.assign(new Error("daemon HTTP fallback session conflict"), { code: "conflict" }));
      return;
    }
    if (statusCode < 200 || statusCode >= 300) {
      this.handleFailure(Object.assign(new Error("daemon HTTP fallback request failed"), {
        code: "network_error", retryAfterMs: [429, 503].includes(statusCode) ? boundedRelayRetryAfterMs(retryAfterMs) : 0,
      }));
      return;
    }
    let body;
    try { body = JSON.parse(String(text || "")); } catch {
      this.handleSessionFailure(Object.assign(new Error("daemon HTTP fallback response was not valid JSON"), { code: "protocol_error" }));
      return;
    }
    if (!validResponse(body)) {
      this.handleSessionFailure(Object.assign(new Error("daemon HTTP fallback response violated the transport contract"), { code: "protocol_error" }));
      return;
    }
    if (!this.outbound.acknowledge(body.ack_daemon_seq)) {
      this.handleSessionFailure(Object.assign(new Error("daemon HTTP fallback acknowledgement was invalid"), { code: "protocol_error" }));
      return;
    }
    this.lastSuccessAt = this.now();
    this.lastSuccessWallAt = this.wallNow();
    this.consecutiveFailures = 0;
    this.retryNotBeforeAt = 0;
    this.standby = false;
    this.lastRetryStatusCode = null;
    if (body.phase === "standby") {
      this.resetSession(this.ready);
      this.standby = true;
      return;
    }
    if (!this.authenticated) {
      this.authenticated = true;
      this.sessionGeneration += 1;
      this.activeSessionId = this.sessionIdBase + this.sessionGeneration;
      this.activationToken = body.activation_token;
    }
    if (body.phase === "ready" && this.localReady && !this.ready) {
      this.ready = true;
      this.takeoverWebSocket = false;
      this.takeoverWebSocketConnectionId = "";
      this.lastReadyWallAt = this.lastSuccessWallAt;
      try { this.onReady({ reconnected: true, sessionId: this.activeSessionId, transport: "https" }); }
      catch { /* Readiness notification is advisory; the authenticated transport state is already committed. */ }
    }
    for (const message of body.messages) {
      const sequence = this.inbound.classify(message.seq);
      if (sequence === "duplicate") continue;
      if (sequence === "gap") {
        this.handleSessionFailure(Object.assign(new Error("daemon HTTP fallback response contained a sequence gap"), { code: "protocol_error" }));
        return;
      }
      const handlingSessionId = this.activeSessionId;
      const context = { sessionId: this.activeSessionId, authenticated: true, ready: this.ready, transport: "https" };
      let outcome;
      try { outcome = this.onMessage(JSON.stringify(message.payload), context); }
      catch (error) { this.logger.error?.("daemon HTTP relay message handler failed", { error_class: classifyOperationalError(error) }); return; }
      if (message.payload?.type === "tool_call") {
        if (this.closed || !this.authenticated || this.activeSessionId !== handlingSessionId) return;
        this.inbound.commit(message.seq);
        if (outcome && typeof outcome.catch === "function") {
          outcome.catch((error) => this.logger.error?.("daemon HTTP relay message handler failed", { error_class: classifyOperationalError(error) }));
        }
        continue;
      }
      try { await outcome; }
      catch (error) { this.logger.error?.("daemon HTTP relay control handler failed", { error_class: classifyOperationalError(error) }); return; }
      if (this.closed || !this.authenticated || this.activeSessionId !== handlingSessionId) return;
      this.inbound.commit(message.seq);
    }
  }

  handleFailure(error) {
    this.recordFailure(error);
    if (!this.ready) return;
    if (Math.max(this.now(), this.retryNotBeforeAt) < this.lastSuccessAt + this.livenessTimeoutMs) return;
    this.resetSession(true);
  }

  handleSessionFailure(error) {
    const notify = this.ready === true;
    this.recordFailure(error);
    this.resetSession(notify);
    if (!notify && ["daemon_http_unsupported", "authentication_failed"].includes(error?.code)) {
      this.onStartupFailure?.(error.code);
    }
  }

  recordFailure(error) {
    this.lastErrorClass = classifyHttpRelayFailure(error);
    this.lastErrorReason = classifyRelayTransportErrorReason(error);
    this.lastErrorReady = this.ready === true;
    this.lastErrorAuthenticated = this.authenticated === true;
    this.standby = false;
    this.consecutiveFailures += 1;
    const backoff = relayFailureBackoffMs(this.consecutiveFailures, this.failureBackoffBaseMs, this.failureBackoffMaximumMs);
    this.retryNotBeforeAt = Math.max(this.retryNotBeforeAt, this.now() + Math.max(backoff, boundedRelayRetryAfterMs(error?.retryAfterMs)));
  }

  resetSession(notify) {
    const wasReady = this.ready;
    this.ready = false;
    this.localReady = false;
    this.authenticated = false;
    this.activeSessionId = 0;
    this.activationToken = "";
    this.standby = false;
    this.transportSessionId = `relay_http_${randomBytes(32).toString("base64url")}`;
    if (!HTTP_SESSION_ID.test(this.transportSessionId)) throw new Error("could not create daemon HTTP relay session id");
    this.outbound.reset();
    this.inbound.reset();
    if (notify && wasReady) {
      try { this.onDisconnect({ transport: "https" }); }
      catch { /* Disconnect notification cannot restore the closed transport and must not block session reset. */ }
    }
  }

  nextPollDelay() {
    if (this.standby) return this.standbyRetryIntervalMs;
    if (this.consecutiveFailures > 0) return Math.max(0, this.retryNotBeforeAt - this.now());
    if (!this.authenticated || !this.ready || this.outbound.messages.length > 0) return 0;
    return this.pollIntervalMs;
  }

  schedulePoll(delay) {
    if (this.closed || this.inFlight) return;
    const now = this.now();
    const earliestDelay = Math.max(0, this.lastRequestStartedAt + this.minimumRequestIntervalMs - now, this.retryNotBeforeAt - now);
    const boundedDelay = Math.max(earliestDelay, Number(delay) || 0);
    const dueAt = now + boundedDelay;
    if (this.pollTimer && this.pollTimerDueAt <= dueAt && this.pollTimerDueAt >= now + earliestDelay) return;
    this.clearPollTimer();
    this.pollTimerDueAt = dueAt;
    this.pollTimer = this.scheduler.setTimeout(() => {
      this.pollTimer = null; this.pollTimerDueAt = 0; void this.poll();
    }, boundedDelay);
    this.pollTimer?.unref?.();
  }

  clearPollTimer() {
    if (!this.pollTimer) return;
    this.scheduler.clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.pollTimerDueAt = 0;
  }
}

function validResponse(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) || body.protocol !== 1) return false;
  if (!["probing", "ready", "standby"].includes(body.phase)) return false;
  if (!Number.isSafeInteger(body.ack_daemon_seq) || body.ack_daemon_seq < 0 || !Array.isArray(body.messages) || body.messages.length > 64) return false;
  if (body.phase !== "standby" && (typeof body.activation_token !== "string" || !ACTIVATION_TOKEN.test(body.activation_token))) return false;
  return body.messages.every((message) => message && typeof message === "object" && !Array.isArray(message)
    && Number.isSafeInteger(message.seq) && message.seq > 0 && message.payload && typeof message.payload === "object" && !Array.isArray(message.payload));
}

function classifyHttpRelayFailure(error) {
  const code = String(error?.code || "");
  if (code === "daemon_http_timeout") return "timeout";
  if (code === "daemon_http_unsupported") return "unavailable";
  if (code === "daemon_http_response_too_large") return "limit_exceeded";
  if (code === "daemon_http_invalid_url") return "invalid_request";
  return classifyRelayTransportError(error);
}
