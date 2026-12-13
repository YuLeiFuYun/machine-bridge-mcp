import assert from "node:assert/strict";
import { CODE_MODE_SDK_RESOURCE_URI } from "../src/shared/help-resources.mjs";
import { MCP_2025_PROTOCOL_VERSION, McpController } from "../src/worker/mcp/controller.ts";
import { MCP_SERVER_CAPABILITIES } from "../src/worker/room/server-info.ts";
import {
  MAX_ACTIVE_MCP_SUBSCRIPTIONS, MAX_ACTIVE_MCP_SUBSCRIPTIONS_PER_ACCOUNT,
  MAX_OPENED_MCP_SUBSCRIPTION_ACCOUNTS, McpSubscriptionCapacity,
} from "../src/worker/mcp/subscriptions.ts";
import { McpSubscriptionRegistry } from "../src/worker/mcp/subscriptions.ts";
import { McpRequestCancellationRegistry } from "../src/worker/mcp/request-cancellation.ts";
import { removedProtocolResponse } from "../src/worker/mcp/http-contract.ts";
import { MCP_PROTOCOL_VERSION, serverImplementation } from "../src/shared/mcp-protocol.mjs";
import { MCP_STREAM_PROXY_ID_HEADER, MCP_STREAM_PROXY_MODE_HEADER } from "../src/worker/mcp/response-proxy.ts";
import { JOB_MONITOR_RESOURCE_URI, MCP_APP_MIME_TYPE, MCP_UI_EXTENSION_ID } from "../src/worker/mcp/job-monitor.ts";
import { serverInfoTool, workspaceTools } from "../src/worker/mcp/tool-catalog.ts";
import { WorkerToolError } from "../src/worker/core/errors.ts";

const STREAM_ID = `stream_${"A".repeat(43)}`;
const authorized = {
  tokenKey: "token-key",
  accountId: "account",
  accountVersion: 1,
  clientId: "client",
  familyId: "family",
  role: "owner",
};
const serverInfo = serverImplementation({ name: "machine-bridge-mcp", version: "test" });
const calls = [];
const cancellations = [];
const errors = [];

let cancellationClock = 1_000;
let cancellationFailClosedEvents = 0;
const requestCancellations = new McpRequestCancellationRegistry({
  now: () => cancellationClock, tombstoneTtlMs: 50, maximumTombstones: 2,
  onFailClosed: () => { cancellationFailClosedEvents += 1; },
});
assert.equal(requestCancellations.cancel("stream:cancel-before-open"), true);
const cancelledBeforeOpen = requestCancellations.open("stream:cancel-before-open", new AbortController().signal);
assert.equal(cancelledBeforeOpen.signal.aborted, true, "pre-open MCP cancellation did not bind to the later direct request");
cancelledBeforeOpen.release();
const liveCancellation = requestCancellations.open("stream:cancel-active", new AbortController().signal);
assert.equal(requestCancellations.cancel("stream:cancel-active"), true);
assert.equal(liveCancellation.signal.aborted, true, "active MCP cancellation did not abort the direct request lease");
liveCancellation.release();
const alreadyAbortedController = new AbortController();
alreadyAbortedController.abort("already gone");
const alreadyAbortedLease = requestCancellations.open("stream:already-aborted", alreadyAbortedController.signal);
assert.equal(alreadyAbortedLease.signal.aborted, true, "already-aborted request signal was lost while opening cancellation ownership");
alreadyAbortedLease.release();
requestCancellations.cancel("stream:expiring-cancel");
cancellationClock += 51;
assert.equal(requestCancellations.snapshot().cancelled_before_open, 0, "expired cancellation tombstone was retained indefinitely");
requestCancellations.cancel("stream:capacity-1");
requestCancellations.cancel("stream:capacity-2");
requestCancellations.cancel("stream:capacity-overflow");
requestCancellations.cancel("stream:capacity-overflow-again");
assert.equal(requestCancellations.snapshot().fail_closed, true,
  "pre-open cancellation tombstone overflow did not fail closed");
assert.equal(cancellationFailClosedEvents, 1,
  "one cancellation fail-closed window emitted duplicate observability events");
const overflowLease = requestCancellations.open("stream:unrelated-during-overflow", new AbortController().signal);
assert.equal(overflowLease.signal.aborted, true,
  "cancellation tombstone overflow evicted evidence and allowed an unrelated delayed side effect to dispatch");
overflowLease.release();
cancellationClock += 51;
assert.equal(requestCancellations.snapshot().fail_closed, false,
  "bounded cancellation overflow fail-closed state did not recover after its TTL");
requestCancellations.cancel("stream:capacity-3");
requestCancellations.cancel("stream:capacity-4");
requestCancellations.cancel("stream:capacity-overflow-later");
assert.equal(cancellationFailClosedEvents, 2,
  "a later cancellation fail-closed window did not emit fresh observability");
const controller = new McpController({
  capabilities: MCP_SERVER_CAPABILITIES,
  serverInfo,
  instructions: "Use tools.",
  supportedVersions: [MCP_PROTOCOL_VERSION],
  discoveryTtlMs: 1000,
  toolListTtlMs: 2000,
  tools: () => [serverInfoTool, ...workspaceTools],
  recordError: (code) => errors.push(code),
  cancelClientRequest: async (key) => { cancellations.push(key); },
  callTool: async (input) => {
    calls.push(input);
    if (input.name === "read_file") throw new WorkerToolError("unavailable", "test unavailable", true);
    return { ok: true, name: input.name };
  },
});

const geminiInit = await controller.handleRequest({
  request: new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "MCP-Protocol-Version": MCP_2025_PROTOCOL_VERSION },
    body: "{}",
  }),
  body: {
    jsonrpc: "2.0",
    id: "init-2025",
    method: "initialize",
    params: { protocolVersion: MCP_2025_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "stateless", version: "1" } },
  },
  base: "https://example.test",
  authorized,
  proxyMode: "",
  protocolMode: MCP_2025_PROTOCOL_VERSION,
  mcpPath: "/mcp",
});
assert.equal(geminiInit.status, 200);
const geminiInitBody = await geminiInit.json();
assert.equal(geminiInitBody.result.instructions, "Use tools.");

const geminiTools = await controller.handleRequest({
  request: new Request("https://example.test/mcp/gemini", {
    method: "POST",
    headers: { "MCP-Protocol-Version": MCP_2025_PROTOCOL_VERSION },
    body: "{}",
  }),
  body: { jsonrpc: "2.0", id: 0, method: "tools/list" },
  base: "https://example.test",
  authorized,
  proxyMode: "",
  protocolMode: MCP_2025_PROTOCOL_VERSION,
  mcpPath: "/mcp/gemini",
});
assert.equal(geminiTools.status, 200);
const geminiResult = await geminiTools.json();
assert.equal(geminiResult.id, 0);
assert.deepEqual(Object.keys(geminiResult.result), ["tools"]);
assert.equal(geminiResult.result.tools[0].name, "server_info");

const geminiCall = await controller.handleRequest({
  request: new Request("https://example.test/mcp/gemini", {
    method: "POST",
    headers: { "MCP-Protocol-Version": MCP_2025_PROTOCOL_VERSION },
    body: "{}",
  }),
  body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "server_info", arguments: { detail: "summary" } } },
  base: "https://example.test",
  authorized,
  proxyMode: "",
  protocolMode: MCP_2025_PROTOCOL_VERSION,
  mcpPath: "/mcp/gemini",
});
assert.equal(geminiCall.status, 200);
assert.equal(calls.at(-1)?.name, "server_info");
assert.equal(calls.at(-1)?.mcpPath, "/mcp/gemini");
calls.length = 0;

assert.equal(removedProtocolResponse(new Request("https://example.test/mcp"), request("tools/list", {}), [MCP_PROTOCOL_VERSION]), null);
const removedInitialize = removedProtocolResponse(new Request("https://example.test/mcp"), request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "outdated-client", version: "1" } }), [MCP_PROTOCOL_VERSION]);
assert.equal(removedInitialize.status, 400);
assert.equal((await removedInitialize.json()).error.code, -32601);
const removedSession = removedProtocolResponse(new Request("https://example.test/mcp", {
  headers: { "Mcp-Session-Id": "obsolete" },
}), request("tools/list", {}), [MCP_PROTOCOL_VERSION]);
assert.equal(removedSession.status, 400);
assert.deepEqual((await removedSession.json()).error.data.supported, [MCP_PROTOCOL_VERSION]);
const futureSessionShape = removedProtocolResponse(new Request("https://example.test/mcp", {
  headers: { "Mcp-Session-Id": "future-shape" },
}), request("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } }), [MCP_PROTOCOL_VERSION]);
assert.equal(futureSessionShape, null, "future protocol metadata was misclassified as a removed session protocol");

assert.equal(await controller.handleControl(new Request("https://example.test/mcp"), ""), null);
const invalidControl = await controller.handleControl(controlRequest("bad"), "cancel");
assert.equal(invalidControl.status, 400);
const validControl = await controller.handleControl(controlRequest(STREAM_ID), "cancel");
assert.equal(validControl.status, 202);
assert.equal(cancellations.length, 2);
assert.equal(cancellations[0], undefined);
assert.match(cancellations[1], /^stream:stream_/);

const notification = await handle({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
assert.equal(notification.status, 202);
assert.equal(await notification.text(), "");
const idlessRequest = await handle({ jsonrpc: "2.0", method: "tools/list", params: {} });
assert.equal(idlessRequest.status, 400);
assert.equal((await idlessRequest.json()).error.code, -32600);
const nullId = await handle(request("tools/list", {}, null));
assert.equal(nullId.status, 400);
assert.equal((await nullId.json()).error.code, -32600);
const badStreamIdentity = await handle(request("tools/call", { name: "list_dir", arguments: { path: "." } }), {
  proxyMode: "direct",
});
assert.equal(badStreamIdentity.status, 400);

const discover = await jsonResult(await handle(request("server/discover", {})));
assert.equal(discover.result.resultType, "complete");
assert.deepEqual(discover.result.supportedVersions, [MCP_PROTOCOL_VERSION]);
assert.equal(discover.result.cacheScope, "public");
const listed = await jsonResult(await handle(request("tools/list", {})));
assert.equal(listed.result.cacheScope, "private");
assert(listed.result.tools.some((tool) => tool.name === "list_dir"));
const resources = await jsonResult(await handle(request("resources/list", {})));
assert.equal(resources.result.cacheScope, "public");
assert.equal(resources.result.resources[0].uri, JOB_MONITOR_RESOURCE_URI);
assert.equal(resources.result.resources[0].mimeType, MCP_APP_MIME_TYPE);
const monitorResource = await jsonResult(await handle(request("resources/read", { uri: JOB_MONITOR_RESOURCE_URI })));
assert.equal(monitorResource.result.contents[0].uri, JOB_MONITOR_RESOURCE_URI);
assert.equal(monitorResource.result.contents[0].mimeType, MCP_APP_MIME_TYPE);
assert.equal(resources.result.ttlMs, 0);
assert(Object.hasOwn(discover.result.capabilities, "resources"), "resource routes were tested without the production capability declaration");
const resourceTemplatesResponse = await handle(request("resources/templates/list", {}));
assert.equal(resourceTemplatesResponse.status, 200);
const resourceTemplates = await jsonResult(resourceTemplatesResponse);
assert.deepEqual(resourceTemplates.result.resourceTemplates, []);
assert.equal(resourceTemplates.result.ttlMs, 0);
assert.equal(resourceTemplates.result.cacheScope, "public");
const privateResourceUri = "ui://machine-bridge/owned-private-" + "x".repeat(65536);
const missingResource = await handle(request("resources/read", { uri: privateResourceUri }));
assert.equal(missingResource.status, 400);
const missingResourceText = await missingResource.text();
assert.equal(JSON.parse(missingResourceText).error.code, -32602);
assert(!missingResourceText.includes("owned-private-") && Buffer.byteLength(missingResourceText) < 1024,
  "unknown resource error reflected private input or grew with its URI");
const unknownMethod = await handle(request("private/unknown", {}));
assert.equal(unknownMethod.status, 404);
for (const id of [1.5, null, {}, [0], true, Number.MAX_SAFE_INTEGER + 1]) {
  const invalid = await handle(request("tools/list", {}, id));
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, -32600);
}
for (const id of ["", 0, -1, "constructor", "toString"]) {
  assert.equal((await (await handle(request("tools/list", {}, id))).json()).id, id);
}
const undeclared = await handle(request("subscriptions/listen", { notifications: { taskIds: ["job_" + "a".repeat(32)] } }));
assert.equal(undeclared.status, 400);
assert.equal((await undeclared.json()).error.code, -32021);
assert.equal((await unknownMethod.json()).error.code, -32601);

const missingName = await jsonResult(await handle(request("tools/call", { arguments: {} }), { accept: "application/json" }));
assert.equal(missingName.error.code, -32602);
const unknown = await jsonResult(await handle(request("tools/call", { name: "not_a_tool", arguments: {} }), { accept: "application/json" }));
assert.equal(unknown.error.code, -32602);
const privateUnknownName = "private-" + "x".repeat(4096);
const boundedUnknown = await jsonResult(await handle(request("tools/call", {
  name: privateUnknownName, arguments: {},
}), { accept: "application/json" }));
assert.equal(boundedUnknown.error.code, -32602);
assert(!JSON.stringify(boundedUnknown).includes(privateUnknownName) && JSON.stringify(boundedUnknown).length < 1024);
const boundedMethod = await jsonResult(await handle(request("private-" + "x".repeat(4096), {})));
assert.equal(boundedMethod.error.code, -32601);
assert(JSON.stringify(boundedMethod).length < 1024);
const malformed = await jsonResult(await handle(request("tools/call", { name: "list_dir", arguments: { unexpected: true } }), { accept: "application/json" }));
assert.equal(malformed.result.isError, true);
assert.equal(malformed.result.structuredContent.error.code, "invalid_request");
assert.equal(malformed.result.structuredContent.error.details.side_effects_started, false);
assert.equal(malformed.result.structuredContent.error.details.validation_issues[0].keyword, "additionalProperties");
assert(JSON.parse(malformed.result.content[0].text).error.details.validation_issues.length > 0);
for (const argumentsValue of [null, [], 42, "private-invalid-arguments"]) {
  const invalidShape = await jsonResult(await handle(request("tools/call", { name: "list_dir", arguments: argumentsValue }), { accept: "application/json" }));
  assert.equal(invalidShape.error.code, -32602);
  assert.equal(invalidShape.error.message, "tools/call arguments must be an object");
}
const overDurableTimeoutSchema = await jsonResult(await handle(request("tools/call", {
  name: "run_process", arguments: { argv: ["must-not-run"], timeout_seconds: 601, idempotency_key: "over-durable-timeout" },
}), { accept: "application/json" }));
assert.equal(overDurableTimeoutSchema.result.isError, true);
assert.equal(overDurableTimeoutSchema.result.structuredContent.error.code, "invalid_request");
assert.equal(overDurableTimeoutSchema.result.structuredContent.error.details.side_effects_started, false);
assert.equal(overDurableTimeoutSchema.result.structuredContent.error.details.schema_refresh_recommended, true);
assert.equal(overDurableTimeoutSchema.result.structuredContent.error.details.validation_issues[0].keyword, "maximum");
const missingDurableRecoveryKey = await jsonResult(await handle(request("tools/call", {
  name: "run_process", arguments: { argv: ["must-not-run"], timeout_seconds: 10 },
}), { accept: "application/json" }));
assert.equal(missingDurableRecoveryKey.result.isError, true);
assert.equal(missingDurableRecoveryKey.result.structuredContent.error.code, "invalid_request");
assert.equal(missingDurableRecoveryKey.result.structuredContent.error.details.side_effects_started, false);
assert.equal(missingDurableRecoveryKey.result.structuredContent.error.details.schema_refresh_recommended, true);
assert.equal(missingDurableRecoveryKey.result.structuredContent.error.details.recovery_credential_required, "idempotency_key");
const missingHostedJobRecovery = await jsonResult(await handle(request("tools/call", {
  name: "read_job", arguments: { job_id: `job_${"h".repeat(24)}`, wait_ms: 0 },
}), { accept: "application/json" }));
assert.equal(missingHostedJobRecovery.result.isError, true);
assert.equal(missingHostedJobRecovery.result.structuredContent.error.details.side_effects_started, false);
assert.equal(missingHostedJobRecovery.result.structuredContent.error.details.schema_refresh_recommended, true);
assert.equal(missingHostedJobRecovery.result.structuredContent.error.details.recovery_credential_required, "recovery_key");
assert(missingHostedJobRecovery.result.structuredContent.error.message.includes("job_id alone is not remote managed-job authority")
  && missingHostedJobRecovery.result.structuredContent.error.message.includes("local CLI/stdio"));
const staleMissingHostedJobRecovery = await jsonResult(await handle(request("tools/call", {
  name: "read_job", arguments: { job_id: `job_${"s".repeat(24)}`, wait_ms: 300000 },
}), { accept: "application/json" }));
assert.equal(staleMissingHostedJobRecovery.result.isError, true);
assert.equal(staleMissingHostedJobRecovery.result.structuredContent.error.details.side_effects_started, false);
assert.equal(staleMissingHostedJobRecovery.result.structuredContent.error.details.schema_refresh_recommended, true);
assert.equal(staleMissingHostedJobRecovery.result.structuredContent.error.details.recovery_credential_required, "recovery_key");
assert(staleMissingHostedJobRecovery.result.structuredContent.error.details.validation_issues.some((issue) => issue.instancePath === "/wait_ms" && issue.keyword === "maximum"));
const missingHostedJobControl = await jsonResult(await handle(request("tools/call", {
  name: "cancel_job", arguments: { job_id: `job_${"h".repeat(24)}` },
}), { accept: "application/json" }));
assert.equal(missingHostedJobControl.result.isError, true);
assert.equal(missingHostedJobControl.result.structuredContent.error.details.schema_refresh_recommended, true);
assert.equal(missingHostedJobControl.result.structuredContent.error.details.recovery_credential_required, "control_key");
const missingHostedDependencyRecovery = await jsonResult(await handle(request("tools/call", {
  name: "start_job", arguments: {
    idempotency_key: "stale-dependency-schema", depends_on: [`job_${"d".repeat(24)}`], steps: [{ argv: ["true"] }],
  },
}), { accept: "application/json" }));
assert.equal(missingHostedDependencyRecovery.result.isError, true);
assert.equal(missingHostedDependencyRecovery.result.structuredContent.error.details.side_effects_started, false);
assert.equal(missingHostedDependencyRecovery.result.structuredContent.error.details.schema_refresh_recommended, true);
assert.equal(missingHostedDependencyRecovery.result.structuredContent.error.details.required_field, "dependency_recovery");
const missingHostedBrowserTab = await jsonResult(await handle(request("tools/call", {
  name: "browser_inspect_page", arguments: {},
}), { accept: "application/json" }));
assert.equal(missingHostedBrowserTab.result.isError, true);
assert.equal(missingHostedBrowserTab.result.structuredContent.error.details.side_effects_started, false);
assert.equal(missingHostedBrowserTab.result.structuredContent.error.details.schema_refresh_recommended, true);
assert.equal(missingHostedBrowserTab.result.structuredContent.error.details.required_field, "tab_id");
assert(missingHostedBrowserTab.result.structuredContent.error.message.includes("browser_list_tabs")
  && missingHostedBrowserTab.result.structuredContent.error.message.includes("active-tab"));
const staleReadPollSchema = await jsonResult(await handle(request("tools/call", {
  name: "read_process", arguments: { session_id: "proc_synthetic", wait_ms: 5000 },
}), { accept: "application/json" }));
assert.equal(staleReadPollSchema.result.isError, true);
assert.equal(staleReadPollSchema.result.structuredContent.error.code, "invalid_request");
assert.equal(staleReadPollSchema.result.structuredContent.error.details.side_effects_started, false);
assert.equal(staleReadPollSchema.result.structuredContent.error.details.schema_refresh_recommended, true);
assert.equal(staleReadPollSchema.result.structuredContent.error.details.validation_issues[0].instancePath, "/wait_ms");
const staleReadPollMessage = staleReadPollSchema.result.structuredContent.error.message;
assert(/one-second limit/.test(staleReadPollMessage)
  && /next_blocking_poll_after_ms/.test(staleReadPollMessage)
  && /same MCP call/.test(staleReadPollMessage)
  && /instead of rapid retrying/.test(staleReadPollMessage)
  && /run_process\/read_job/.test(staleReadPollMessage)
  && !/short polling/.test(staleReadPollMessage),
"stale read_process compatibility guidance lost server-paced follow-up limits");
const staleReadJobSchema = await jsonResult(await handle(request("tools/call", {
  name: "read_job", arguments: { job_id: `job_${"j".repeat(24)}`, recovery_key: `mcp_jr_${"r".repeat(43)}`, wait_ms: 300000 },
}), { accept: "application/json" }));
assert.equal(staleReadJobSchema.result.isError, true);
assert.equal(staleReadJobSchema.result.structuredContent.error.code, "invalid_request");
assert.equal(staleReadJobSchema.result.structuredContent.error.details.side_effects_started, false);
assert.equal(staleReadJobSchema.result.structuredContent.error.details.schema_refresh_recommended, true);
assert.equal(staleReadJobSchema.result.structuredContent.error.details.validation_issues[0].instancePath, "/wait_ms");
const staleReadJobMessage = staleReadJobSchema.result.structuredContent.error.message;
assert(/refresh tools\/list/.test(staleReadJobMessage)
  && /same durable job/.test(staleReadJobMessage)
  && /server-paced read_job/.test(staleReadJobMessage),
"stale read_job compatibility guidance lost refresh/continuation semantics");
const malformedReadPoll = await jsonResult(await handle(request("tools/call", {
  name: "read_process", arguments: { session_id: "proc_synthetic", wait_ms: "5000" },
}), { accept: "application/json" }));
assert.equal(malformedReadPoll.result.isError, true);
assert.equal(malformedReadPoll.result.structuredContent.error.details.validation_issues[0].keyword, "type");
assert.equal(calls.length, 0);
const uiCapabilities = { extensions: { [MCP_UI_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } };
await jsonResult(await handle(request("tools/call", {
  name: "list_dir", arguments: {}, _meta: { "io.modelcontextprotocol/clientCapabilities": uiCapabilities },
}), { accept: "application/json" }));
assert.deepEqual(calls.at(-1).clientCapabilities, uiCapabilities);

const succeeded = await jsonResult(await handle(request("tools/call", { name: "list_dir", arguments: { path: "." } }), { accept: "application/json" }));
assert.equal(succeeded.result.resultType, "complete");
assert.equal(succeeded.result.isError, false);
assert.equal(succeeded.result.structuredContent.ok, true);
const failed = await jsonResult(await handle(request("tools/call", { name: "read_file", arguments: { path: "x" } }), { accept: "application/json" }));
assert.equal(failed.result.resultType, "complete");
assert.equal(failed.result.isError, true);
assert.equal(failed.result.structuredContent.error.code, "unavailable");

const noSubscriptionStream = await handle(
  request("subscriptions/listen", { notifications: {} }), { accept: "application/json" },
);
assert.equal(noSubscriptionStream.status, 406);
assert.equal((await noSubscriptionStream.json()).error.code, -32602);
for (const params of [
  {},
  { notifications: null },
  { notifications: { toolsListChanged: "yes" } },
  { notifications: { resourceSubscriptions: Array(129).fill("file:///bounded") } },
  { notifications: { extension: deepSubscriptionFilter(40) } },
]) {
  const malformedSubscription = await handle(request("subscriptions/listen", params));
  assert.equal(malformedSubscription.status, 400);
  assert.equal((await malformedSubscription.json()).error.code, -32602);
}
const subscription = await handle(request("subscriptions/listen", {
  notifications: { toolsListChanged: true, unknownExtensionFilter: { enabled: true } },
}));
assert.equal(subscription.status, 200);
assert.deepEqual(controller.toolListSubscriptionSnapshot(authorized.accountId), {
  activeForAccount: 1, openedForAccount: true,
});
assert.match(subscription.headers.get("content-type") ?? "", /^text\/event-stream/);
const subscriptionReader = subscription.body.getReader();
const subscriptionMessages = await readSseMessages(subscriptionReader, 2);
assert.equal(subscriptionMessages.length, 2);
assert.equal(subscriptionMessages[0].method, "notifications/subscriptions/acknowledged");
assert.deepEqual(subscriptionMessages[0].params.notifications, { toolsListChanged: true });
assert.equal(subscriptionMessages[0].params._meta["io.modelcontextprotocol/subscriptionId"], 1);
assert.equal(subscriptionMessages[1].method, "notifications/tools/list_changed");
assert.equal(subscriptionMessages[1].params._meta["io.modelcontextprotocol/subscriptionId"], 1);
const pendingSubscriptionRead = subscriptionReader.read();
assert.equal(await Promise.race([
  pendingSubscriptionRead.then(() => "settled"),
  new Promise((resolve) => { setTimeout(() => resolve("open"), 20); }),
]), "open", "toolsListChanged subscription closed immediately after its initial freshness edge");
await subscriptionReader.cancel("test complete");
assert.equal((await pendingSubscriptionRead).done, true, "subscription cancellation did not settle the pending read");
assert.deepEqual(controller.toolListSubscriptionSnapshot(authorized.accountId), {
  activeForAccount: 0, openedForAccount: true,
}, "subscription diagnostics forgot that the server had opened a freshness stream for this account");
assert.deepEqual(controller.toolListSubscriptionSnapshot("different-account"), {
  activeForAccount: 0, openedForAccount: false,
}, "subscription diagnostics leaked another account's opened-stream state");

const proxiedSubscription = await handle(request("subscriptions/listen", {
  notifications: { toolsListChanged: true },
}, 2), { streamId: STREAM_ID, proxyMode: "direct" });
const proxiedSubscriptionReader = proxiedSubscription.body.getReader();
await readSseMessages(proxiedSubscriptionReader, 2);
const pendingProxiedRead = proxiedSubscriptionReader.read();
const proxiedCancel = await controller.handleControl(controlRequest(STREAM_ID), "cancel");
assert.equal(proxiedCancel.status, 202, "stream control cancellation rejected a live toolsListChanged subscription");
assert.equal((await pendingProxiedRead).done, true,
  "stream control cancellation did not close the live toolsListChanged subscription");
assert.deepEqual(controller.toolListSubscriptionSnapshot(authorized.accountId), {
  activeForAccount: 0, openedForAccount: true,
}, "stream control cancellation did not release subscription capacity while preserving opened-stream evidence");

const revokedSubscription = await handle(request("subscriptions/listen", {
  notifications: { toolsListChanged: true },
}, 3), { streamId: `${STREAM_ID.slice(0, -1)}B`, proxyMode: "direct" });
const revokedSubscriptionReader = revokedSubscription.body.getReader();
await readSseMessages(revokedSubscriptionReader, 2);
const pendingRevokedRead = revokedSubscriptionReader.read();
assert.equal(controller.cancelAuthority({
  accountId: authorized.accountId,
  accountVersion: authorized.accountVersion,
  clientId: authorized.clientId,
  familyId: "different-family",
}), 0, "subscription authority revocation matched a different refresh family");
assert.equal(controller.cancelAuthority({
  accountId: authorized.accountId,
  accountVersion: authorized.accountVersion,
  clientId: authorized.clientId,
  familyId: authorized.familyId,
}), 1, "subscription authority revocation did not cancel the matching long-lived stream");
assert.equal((await pendingRevokedRead).done, true,
  "subscription authority revocation did not close the matching response stream");
assert.deepEqual(controller.toolListSubscriptionSnapshot(authorized.accountId), {
  activeForAccount: 0, openedForAccount: true,
}, "subscription authority revocation leaked active capacity");
assert.equal(controller.cancelAuthority({
  accountId: authorized.accountId,
  accountVersion: authorized.accountVersion,
  clientId: authorized.clientId,
  familyId: authorized.familyId,
}), 0, "subscription authority revocation was not idempotent after stream cleanup");

const heldSubscriptions = [];
for (let index = 0; index < MAX_ACTIVE_MCP_SUBSCRIPTIONS_PER_ACCOUNT; index += 1) {
  const held = await handle(request("subscriptions/listen", {
    notifications: { toolsListChanged: true },
  }, 10_000 + index));
  assert.equal(held.status, 200, "subscription capacity rejected a slot below the active-stream bound");
  heldSubscriptions.push(held);
}
const overCapacitySubscription = await handle(request("subscriptions/listen", {
  notifications: { toolsListChanged: true },
}, 11_000));
assert.equal(overCapacitySubscription.status, 429, "subscription capacity failed open above its active-stream bound");
assert.equal((await overCapacitySubscription.json()).error?.message, "Subscription capacity exceeded");
await heldSubscriptions[0].body.cancel("release capacity slot");
const recoveredSubscription = await handle(request("subscriptions/listen", {
  notifications: { toolsListChanged: true },
}, 11_001));
assert.equal(recoveredSubscription.status, 200, "subscription cancellation did not return its active-stream capacity slot");
await recoveredSubscription.body.cancel("test complete");
for (const held of heldSubscriptions.slice(1)) await held.body.cancel("test complete");

const capacity = new McpSubscriptionCapacity();
assert.equal(capacity.reserve(["account-a"]), null, "non-string subscription account identity crossed the capacity boundary");
const capacityReleases = [];
for (const accountId of ["account-a", "account-b", "account-c", "account-d"]) {
  for (let index = 0; index < MAX_ACTIVE_MCP_SUBSCRIPTIONS_PER_ACCOUNT; index += 1) {
    const release = capacity.reserve(accountId);
    assert.equal(typeof release, "function", "subscription capacity rejected a valid per-account/global slot");
    capacityReleases.push(release);
  }
  assert.equal(capacity.reserve(accountId), null, "subscription capacity failed to isolate one account at its per-account ceiling");
}
assert.equal(capacityReleases.length, MAX_ACTIVE_MCP_SUBSCRIPTIONS);
assert.equal(capacity.reserve("account-e"), null, "subscription capacity failed open beyond the global active-stream ceiling");
capacityReleases[0]();
capacityReleases[0]();
const recoveredGlobalSlot = capacity.reserve("account-e");
assert.equal(typeof recoveredGlobalSlot, "function", "idempotent release did not return exactly one global subscription slot");
assert.deepEqual(capacity.snapshot("account-e"), { activeForAccount: 1, openedForAccount: false });
capacity.markOpened("account-e");
assert.deepEqual(capacity.snapshot("account-e"), { activeForAccount: 1, openedForAccount: true });
recoveredGlobalSlot();
assert.deepEqual(capacity.snapshot("account-e"), { activeForAccount: 0, openedForAccount: true });
for (const release of capacityReleases.slice(1)) release();
for (let index = 0; index <= MAX_OPENED_MCP_SUBSCRIPTION_ACCOUNTS; index += 1) {
  const accountId = `opened-${index}`;
  const release = capacity.reserve(accountId);
  assert.equal(typeof release, "function");
  capacity.markOpened(accountId);
  release();
}
assert.equal(capacity.snapshot("opened-0").openedForAccount, false,
  "subscription-open diagnostics retained an unbounded history of retired accounts");
assert.equal(capacity.snapshot(`opened-${MAX_OPENED_MCP_SUBSCRIPTION_ACCOUNTS}`).openedForAccount, true,
  "bounded subscription-open diagnostics evicted the newest account");

const leasedRegistry = new McpSubscriptionRegistry({ leaseMs: 20 });
const leasedAbort = new AbortController();
const leasedResponse = leasedRegistry.open({
  authority: authorized,
  requestKey: "stream:leased-subscription",
  requestSignal: leasedAbort.signal,
  requestId: 72, serverInfo,
  acknowledged: { jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged",
    params: { _meta: { "io.modelcontextprotocol/subscriptionId": 72 } } },
  initialMessages: [{ jsonrpc: "2.0", method: "notifications/tools/list_changed" }],
});
assert(leasedResponse?.body, "bounded subscription lease did not create an SSE response");
assert.deepEqual(leasedRegistry.snapshot(authorized.accountId), { activeForAccount: 1, openedForAccount: true },
  "bounded subscription lease did not reserve and mark its account");
const leasedReader = leasedResponse.body.getReader();
await readSseMessages(leasedReader, 2);
const leasedTerminal = leasedReader.read();
assert.equal((await Promise.race([
  leasedTerminal.then(() => "closed"),
  new Promise((resolve) => { setTimeout(() => resolve("leased"), 5); }),
])), "leased", "subscription lease expired before its configured lifetime");
await new Promise((resolve) => { setTimeout(resolve, 25); });
const leaseCancelled = sseJsonMessages(new TextDecoder().decode((await leasedTerminal).value))[0];
assert.equal(leaseCancelled.method, "notifications/cancelled");
assert.equal(leaseCancelled.params.requestId, 72);
assert.equal(leaseCancelled.params._meta["io.modelcontextprotocol/subscriptionId"], 72);
const [leaseComplete] = await readSseMessages(leasedReader, 1);
assert.equal(leaseComplete.id, 72);
assert.equal(leaseComplete.result.resultType, "complete");
assert.equal(leaseComplete.result._meta["io.modelcontextprotocol/subscriptionId"], 72);
assert.equal((await leasedReader.read()).done, true, "subscription lease did not close the stale SSE stream");
assert.deepEqual(leasedRegistry.snapshot(authorized.accountId), { activeForAccount: 0, openedForAccount: true },
  "subscription lease expiration did not release capacity while retaining server-opened evidence");

let resolveStream;
const streamController = new McpController({
  capabilities: { tools: {} }, serverInfo, instructions: "", supportedVersions: [MCP_PROTOCOL_VERSION],
  discoveryTtlMs: 0, toolListTtlMs: 0, tools: () => [serverInfoTool, ...workspaceTools],
  recordError: (code) => errors.push(code), cancelClientRequest: async () => {},
  callTool: ({ signal }) => new Promise((resolve) => {
    resolveStream = () => resolve({ cancelled: signal.aborted });
  }),
});
const streamed = await streamController.handleRequest(input(request("tools/call", {
  name: "list_dir", arguments: { path: "." },
}), { proxyMode: "direct", streamId: STREAM_ID }));
const streamReader = streamed.body.getReader();
assert.equal(new TextDecoder().decode((await streamReader.read()).value), ": connected\n\n");
await streamReader.cancel("client closed");
resolveStream();
await Promise.resolve();

let preCancelledDispatches = 0;
const preCancelledController = new McpController({
  capabilities: { tools: {} }, serverInfo, instructions: "", supportedVersions: [MCP_PROTOCOL_VERSION],
  discoveryTtlMs: 0, toolListTtlMs: 0, tools: () => [serverInfoTool, ...workspaceTools],
  recordError: (code) => errors.push(code), cancelClientRequest: async () => {},
  callTool: async ({ signal }) => {
    if (signal.aborted) throw new WorkerToolError("cancelled", "cancelled before daemon dispatch", false, { side_effects_started: false });
    preCancelledDispatches += 1;
    return {};
  },
});
await preCancelledController.handleControl(controlRequest(STREAM_ID), "cancel");
const preCancelledResponse = await preCancelledController.handleRequest(input(request("tools/call", {
  name: "list_dir", arguments: { path: "." },
}), { proxyMode: "direct", streamId: STREAM_ID }));
await preCancelledResponse.text();
assert.equal(preCancelledDispatches, 0,
  "private cancellation that arrived before direct request ownership still reached the daemon dispatch gate");

const brokenController = new McpController({
  capabilities: { tools: {} }, serverInfo, instructions: "", supportedVersions: [MCP_PROTOCOL_VERSION],
  discoveryTtlMs: 0, toolListTtlMs: 0,
  tools: () => { throw new Error("private dispatcher failure"); },
  recordError: (code) => errors.push(code), cancelClientRequest: async () => {}, callTool: async () => ({}),
});
const broken = await brokenController.handleRequest(input(request("tools/call", {
  name: "list_dir", arguments: { path: "." },
}), { proxyMode: "direct", streamId: STREAM_ID }));
const brokenText = await broken.text();
assert(brokenText.includes('"code":-32603'));
assert(!brokenText.includes("private dispatcher failure"));
assert(errors.includes("mcp_stream_dispatch_failed"));

// notifications/cancelled aborts an in-flight tools/call for the same account/client/requestId.
{
  let observedAbort = false;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const cancellableController = new McpController({
    capabilities: MCP_SERVER_CAPABILITIES, serverInfo, instructions: "Use tools.",
    supportedVersions: [MCP_PROTOCOL_VERSION], discoveryTtlMs: 0, toolListTtlMs: 0,
    tools: () => [serverInfoTool, ...workspaceTools],
    recordError: () => {}, cancelClientRequest: async () => {},
    callTool: async (callInput) => {
      markStarted();
      await new Promise((resolve) => {
        if (callInput.signal.aborted) { observedAbort = true; resolve(); return; }
        callInput.signal.addEventListener("abort", () => { observedAbort = true; resolve(); }, { once: true });
      });
      return { ok: true };
    },
  });
  const inflight = cancellableController.handleRequest({
    ...input(request("tools/call", { name: "server_info", arguments: { detail: "summary" } }, "cancel-me")),
  });
  await started;
  const cancelRes = await cancellableController.handleRequest({
    ...input({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "cancel-me" } }),
  });
  assert.equal(cancelRes.status, 202);
  await inflight;
  assert.equal(observedAbort, true, "notifications/cancelled did not abort an in-flight tools/call");
}

// Flooding notifications/cancelled with arbitrary stream proxy headers must not fail-close legitimate direct calls.
{
  let dispatched = 0;
  let cancelledCallbacks = 0;
  const spamProofController = new McpController({
    capabilities: { tools: {} }, serverInfo, instructions: "", supportedVersions: [MCP_PROTOCOL_VERSION],
    discoveryTtlMs: 0, toolListTtlMs: 0, tools: () => [serverInfoTool],
    recordError: () => {},
    cancelClientRequest: async () => { cancelledCallbacks += 1; },
    callTool: async ({ signal }) => {
      if (signal.aborted) throw new WorkerToolError("cancelled", "aborted by fail-closed registry", false);
      dispatched += 1;
      return { ok: true };
    },
  });
  for (let index = 0; index < 520; index += 1) {
    const spamId = `stream_${String(index).padStart(43, "0")}`;
    const res = await spamProofController.handleRequest(input(
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: `missing-${index}` } },
      { proxyMode: "direct", streamId: spamId },
    ));
    assert.equal(res.status, 202);
  }
  assert.equal(cancelledCallbacks, 0);
  const legitimateRes = await spamProofController.handleRequest(input(
    request("tools/call", { name: "server_info", arguments: { detail: "summary" } }, 901),
    { proxyMode: "direct", streamId: STREAM_ID },
  ));
  const legitimateText = await legitimateRes.text();
  assert.equal(dispatched, 1, "notifications/cancelled flood triggered fail-closed tombstone overflow");
  assert.equal(sseJsonMessages(legitimateText)[0]?.error, undefined);
}

// Role-filtered Code Mode SDK declaration resource returns cacheScope: "private" with concrete output types.
{
  const roleAwareController = new McpController({
    capabilities: MCP_SERVER_CAPABILITIES, serverInfo, instructions: "Use tools.",
    supportedVersions: [MCP_PROTOCOL_VERSION], discoveryTtlMs: 0, toolListTtlMs: 0,
    tools: (currentAuthorized) => currentAuthorized.role === "reviewer"
      ? [serverInfoTool, workspaceTools.find((t) => t.name === "read_file")].filter(Boolean)
      : [serverInfoTool, ...workspaceTools],
    recordError: () => {}, cancelClientRequest: async () => {}, callTool: async () => ({}),
  });
  const reviewerSdk = await jsonResult(await roleAwareController.handleRequest({
    request: new Request("https://example.test/mcp", { method: "POST", headers: { accept: "application/json" }, body: "{}" }),
    body: request("resources/read", { uri: CODE_MODE_SDK_RESOURCE_URI }),
    base: "https://example.test",
    authorized: { ...authorized, role: "reviewer" },
    proxyMode: "",
  }));
  assert.equal(reviewerSdk.result.cacheScope, "private");
  const sdkText = String(reviewerSdk.result.contents?.[0]?.text || "");
  assert(sdkText.includes("function server_info(") && sdkText.includes("function read_file("));
  assert(!sdkText.includes("function write_file("), "reviewer SDK leaked unpermitted write_file signature");
  assert(sdkText.includes("Promise<{ name: string;"), "SDK resource did not project concrete outputSchema return type");
}

// A real authenticated HTTP body must reach cancellation handling on the Gemini route.
{
  const { handleAuthorizedMcpRequest } = await import("../src/worker/mcp/http-request.ts");
  const active = [];
  const routed = new McpController({
    capabilities: MCP_SERVER_CAPABILITIES, serverInfo, instructions: "Use tools.",
    supportedVersions: [MCP_PROTOCOL_VERSION], discoveryTtlMs: 0, toolListTtlMs: 0,
    tools: () => [serverInfoTool], recordError() {}, cancelClientRequest: async () => {},
    callTool: async ({ signal }) => {
      const gate = Promise.withResolvers();
      active.push({ signal, gate });
      signal.addEventListener("abort", () => gate.resolve(), { once: true });
      await gate.promise;
      return { ok: true };
    },
  });
  const route = async (body, identity = authorized, headers = {}) => handleAuthorizedMcpRequest({
    request: new Request("https://example.test/mcp/gemini", { method: "POST",
      headers: { "Content-Type": "application/json", "MCP-Protocol-Version": MCP_2025_PROTOCOL_VERSION, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body) }),
    base: "https://example.test", path: "/mcp/gemini", bodyLimitBytes: 65536,
    proxyMode: "", authorized: identity, controller: routed,
  });
  const native = async (method, params, id = 17, headers = {}) => {
    const body = { jsonrpc: "2.0", id: method.startsWith("notifications/") ? undefined : id, method, params: {
      _meta: { "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} },
      ...params,
    } };
    return handleAuthorizedMcpRequest({
      request: new Request("https://example.test/mcp", { method: "POST",
        headers: { "Content-Type": "application/json", "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
          "Mcp-Method": method, Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify(body) }),
      base: "https://example.test", path: "/mcp", bodyLimitBytes: 65536,
      proxyMode: "", authorized, controller: routed,
    });
  };
  const id = "job_" + "v".repeat(32);
  for (const method of ["tasks/get", "tasks/cancel", "tasks/update"]) {
    const missingCapability = await native(method, { taskId: id }, 17, { "Mcp-Name": id });
    assert.equal(missingCapability.status, 400);
    const failure = await missingCapability.json();
    assert.equal(failure.id, 17);
    assert.equal(failure.error.code, -32021);
    assert.deepEqual(failure.error.data.requiredCapabilities.extensions, { "io.modelcontextprotocol/tasks": {} });
  }
  for (const invalid of [1.25, null, false, Number.MAX_SAFE_INTEGER + 1, ["item"]]) {
    const invalidId = await native("tools/list", {}, invalid);
    assert.equal(invalidId.status, 400);
    assert.equal((await invalidId.json()).error.code, -32600);
  }
  const unexpected = await native("notifications/unsolicited", {});
  assert.equal(unexpected.status, 202);
  assert.equal(await unexpected.text(), "");
  const badNotification = await native("notifications/unsolicited", {}, 17, { "Mcp-Method": "notifications/mismatch" });
  assert.equal(badNotification.status, 400);
  assert.equal(await badNotification.text(), "");
  assert.equal((await native("tools/call", { name: "server_info" }, 17, { "Mcp-Name": "wrong" })).status, 400);
  assert.equal((await native("tools/list", {}, 17, { "Last-Event-ID": "old" })).status, 400);
  const gemini = request("tools/list", {});
  for (const headers of [{ "Mcp-Session-Id": "old" }, { "Last-Event-ID": "old" }, { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION }]) {
    assert.equal((await route(gemini, authorized, headers)).status, 400);
  }
  assert.equal((await route(gemini, authorized, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await (await route("{")).json()).error.code, -32700);
  assert.equal((await route({ jsonrpc: "2.0", id: 42, result: {} })).status, 202);
  const unsupported = await native("tasks/list", {});
  assert.equal(unsupported.status, 404);
  assert.equal((await unsupported.json()).error.code, -32601);
  const hints = (await (await native("prompts/list", {})).json()).result;
  assert.deepEqual([hints.ttlMs, hints.cacheScope], [0, "private"]);
  const invalidToolArguments = await native("tools/call", { name: "server_info", arguments: { detail: "illegal" } },
    17, { "Mcp-Name": "server_info" });
  assert.equal(invalidToolArguments.status, 200);
  assert.equal(sseJsonMessages(await invalidToolArguments.text())[0].result.isError, true);
  assert.equal(active.length, 0);
  const operation = request("tools/call", { name: "server_info" }, "7");
  const notification = (requestId) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
  const first = route(operation);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(active.length, 1);
  for (const diff of [{ familyId: "other" }, { accountVersion: 2 }, { accountId: "other" }, { clientId: "other" }, { role: "reviewer" }]) {
    assert.equal((await route(notification("7"), { ...authorized, ...diff })).status, 202);
  }
  for (const message of [notification(7), notification(["7"]), { ...notification("7"), method: "notifications/unknown" },
    { ...notification("7"), params: { requestId: "7", reason: {} } }]) {
    const ignored = await route(message);
    assert.equal(ignored.status, 202);
    assert.equal(await ignored.text(), "");
  }
  await routed.handleRequest(input(notification("7")));
  assert.equal(active[0].signal.aborted, false);
  assert.equal((await route(notification("7"))).status, 202);
  assert.equal(active[0].signal.aborted, true);
  await first;
  const replay = {
    request: new Request("https://example.test/mcp/gemini", { method: "POST", body: "{}" }),
    body: operation, protocolMode: MCP_2025_PROTOCOL_VERSION, mcpPath: "/mcp/gemini",
    authorized, proxyMode: "", base: "https://example.test",
  };
  const reused = routed.handleRequest(replay);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(active.length, 2);
  const duplicate = await routed.handleRequest(replay);
  assert.equal((await duplicate.json()).error.code, -32600);
  assert.equal(active.length, 2, "same-scope duplicate dispatched");
  active[1].gate.resolve();
  await reused;
  const one = routed.handleRequest(input(operation, { proxyMode: "direct", streamId: STREAM_ID }));
  const two = routed.handleRequest(input(operation, { proxyMode: "direct", streamId: STREAM_ID.slice(0, -1) + "X" }));
  const [left, right] = await Promise.all([one, two]);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(active.length, 4, "independent native streams were blocked by one JSON-RPC id");
  const sameStream = await routed.handleRequest(input(operation, { proxyMode: "direct", streamId: STREAM_ID }));
  assert.equal((await sameStream.json()).error.code, -32600);
  assert.equal(active.length, 4);
  await routed.handleRequest(input(notification("7")));
  assert(!active[2].signal.aborted && !active[3].signal.aborted);
  await left.body.cancel();
  await routed.handleRequest(input(notification("7")));
  assert(active[2].signal.aborted && !active[3].signal.aborted);
  active[3].gate.resolve();
  await right.text();

  const pending = [route(operation), route(operation)];
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(active.length, 6, "independent Gemini requests were blocked by one JSON-RPC id");
  await route(notification("7"));
  assert(!active[4].signal.aborted && !active[5].signal.aborted);
  active[4].gate.resolve();
  await pending[0];
  await route(notification("7"));
  assert(!active[5].signal.aborted);
  active[5].gate.resolve();
  await pending[1];
}

// SDK schema projection must not run for unrelated prompts or resources.
{
  let projections = 0;
  const lazy = new McpController({
    capabilities: MCP_SERVER_CAPABILITIES, serverInfo, instructions: "",
    supportedVersions: [MCP_PROTOCOL_VERSION], discoveryTtlMs: 0, toolListTtlMs: 0,
    tools: () => { projections++; return [serverInfoTool]; },
    recordError() {}, cancelClientRequest: async () => {}, callTool: async () => ({}),
  });
  for (const method of ["private/unimplemented", "resources/list", "resources/templates/list", "prompts/list"]) {
    await lazy.handleRequest(input(request(method, {})));
  }
  assert.equal(projections, 0);
  await lazy.handleRequest(input(request("resources/read", { uri: CODE_MODE_SDK_RESOURCE_URI })));
  assert.equal(projections, 1);
}
// Immutable static definitions, dynamic daemon ceiling and indexed tool lookup.
{
  const { workerCatalogForRole, workerAuthorityContext } = await import("../src/worker/mcp/tool-authority.ts");
  const owners = workerCatalogForRole("owner");
  assert.equal(owners.tools, workerCatalogForRole("owner").tools);
  for (const role of ["constructor", "__proto__", "hasOwnProperty", "toString", "valueOf"]) {
    assert.throws(() => workerCatalogForRole(role));
    assert.equal(owners.has(role), false);
  }
  assert.throws(() => { owners.get("start_job").inputSchema.required.push("foreign"); }, TypeError);
  assert.throws(() => { owners.get("start_job").name = "foreign"; }, TypeError);
  assert(owners.has("render_job_monitor") && !workerCatalogForRole("owner", false).has("render_job_monitor"));
  assert(!workerCatalogForRole("reviewer").has("start_job"));
  for (const tools of [["read_file", "start_job"], ["read_file"], []]) {
    const current = workerAuthorityContext({ authorized, daemonStatus: {}, daemonTools: tools });
    assert.deepEqual(new Set(current.effectiveTools), new Set(["server_info", "render_job_monitor", "claim_job_monitor", "read_job_monitor", ...tools]));
    assert.deepEqual(current.advertisedTools, owners.names);
  }
  const indexed = new McpController({
    capabilities: MCP_SERVER_CAPABILITIES, serverInfo, instructions: "",
    supportedVersions: [MCP_PROTOCOL_VERSION], discoveryTtlMs: 0, toolListTtlMs: 0,
    tools: () => assert.fail("call materialized the full catalog"),
    hasTool: (auth, name, monitor) => workerCatalogForRole(auth.role, monitor).has(name),
    recordError() {}, cancelClientRequest: async () => {}, callTool: async () => ({ ok: true }),
  });
  const response = await indexed.handleRequest(input(request("tools/call", { name: "server_info" }), { accept: "application/json" }));
  assert.equal((await response.json()).result.structuredContent.ok, true);
}
console.log("MCP controller test ok");

async function handle(body, options = {}) {
  return controller.handleRequest(input(body, options));
}

function input(body, options = {}) {
  const headers = new Headers({ accept: options.accept ?? "application/json, text/event-stream" });
  if (options.streamId) {
    headers.set(MCP_STREAM_PROXY_MODE_HEADER, "direct");
    headers.set(MCP_STREAM_PROXY_ID_HEADER, options.streamId);
  }
  return {
    request: new Request("https://example.test/mcp", { method: "POST", headers, body: "{}", signal: options.signal }),
    body,
    base: "https://example.test",
    authorized,
    proxyMode: options.proxyMode ?? "",
  };
}

function request(method, params, id = 1) {
  return { jsonrpc: "2.0", id, method, params };
}

function controlRequest(streamId) {
  return new Request("https://example.test/mcp", {
    method: "POST",
    headers: {
      [MCP_STREAM_PROXY_MODE_HEADER]: "cancel",
      [MCP_STREAM_PROXY_ID_HEADER]: streamId,
    },
  });
}

async function jsonResult(response) {
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  return response.json();
}

function sseJsonMessages(text) {
  return text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
}

async function readSseMessages(reader, count) {
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const messages = sseJsonMessages(text);
    if (messages.length >= count) return messages.slice(0, count);
    const chunk = await reader.read();
    if (chunk.done) return messages;
    text += decoder.decode(chunk.value, { stream: true });
  }
}

function deepSubscriptionFilter(depth) {
  let value = { enabled: true };
  for (let index = 0; index < depth; index += 1) value = { nested: value };
  return value;
}
