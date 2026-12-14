// Test-only CDP over inherited pipes. Never attach to a running browser, open
// a debugging port, navigate to a real server, or disable the browser sandbox.
import { spawn } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

const fixture = "https://example.test/fixture";
const allowed = new Set([
  "Runtime.evaluate", "Page.getLayoutMetrics", "Page.captureScreenshot",
  "Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Input.dispatchTouchEvent",
  "Emulation.setTouchEmulationEnabled",
  "Emulation.setDeviceMetricsOverride", "Emulation.setEmulatedMedia",
]);
const timeout = 15_000;
const startupTimeout = 40_000;
const maxReportBytes = 4096;

function executable() {
  const paths = {
    darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"],
    linux: ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"],
    win32: ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"],
  };
  return paths[process.platform]?.find(path => existsSync(path));
}

function pipe(child, onEvent) {
  const [input, output] = child.stdio.slice(3);
  const decoder = new StringDecoder();
  const pending = new Map();
  let sequence = 0;
  let buffer = "";
  let failure;

  function fail() {
    failure = new Error("isolated browser pipe failed");
    for (const request of pending.values()) request.reject(failure);
  }
  child.once("error", fail);
  child.once("exit", fail);
  input.on("error", fail);
  output.on("error", fail);
  output.on("data", chunk => {
    buffer += decoder.write(chunk);
    if (buffer.length > 32 * 1024 * 1024) {
      buffer = "";
      fail();
      return;
    }
    let end;
    while ((end = buffer.indexOf("\0")) !== -1) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { fail(); return; }
      if (!message.id) {
        onEvent(message);
        continue;
      }
      const request = pending.get(message.id);
      if (message.error) request?.reject(new Error("isolated browser command failed: " + request.method));
      else request?.resolve(message.result);
    }
  });
  return async function command(method, params = {}, sessionId) {
    if (failure) throw failure;
    const id = ++sequence;
    const request = Promise.withResolvers();
    const timer = setTimeout(() => request.reject(new Error("isolated browser timeout: " + method)), method === "Browser.getVersion" ? startupTimeout : timeout);
    pending.set(id, { ...request, method });
    try {
      input.write(JSON.stringify({ id, sessionId, method, params }) + "\0");
      return await request.promise;
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  };
}

// Only one fixed synthetic report may be saved, under this run's fresh
// profile. Do not accept caller-supplied names, destinations or URLs.
function reportDownload(dir, command, errors) {
  let pending;
  function event({ method, params }) {
    if (!pending) return;
    if (method === "Browser.downloadWillBegin") {
      if (pending.guid || params.suggestedFilename !== "report.csv"
          || !/^blob:https:\/\/example\.test\/[\da-f-]+$/iu.test(params.url)
          || !/^[\da-f-]{36}$/iu.test(params.guid)) {
        errors.push("unexpected report download");
        pending.resolve(false);
      } else pending.guid = params.guid;
    }
    if (method === "Browser.downloadProgress" && params.guid === pending.guid && params.state !== "inProgress") {
      pending.resolve(params.state === "completed");
    }
  }

  async function capture(run) {
    if (arguments.length !== 1 || typeof run !== "function") throw new Error("only a fixed report callback is accepted");
    if (pending) throw new Error("report already pending");
    const downloadPath = await mkdtemp(join(dir, "report-"));
    pending = Promise.withResolvers();
    const timer = setTimeout(() => pending.resolve(false), timeout);
    try {
      await command("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath, eventsEnabled: true });
      await run();
      if (!await pending.promise) throw new Error("offline report was not completed");
      const files = await readdir(downloadPath);
      if (files.length !== 1 || files[0] !== pending.guid) throw new Error("unexpected report files");
      const file = await open(join(downloadPath, pending.guid),
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const info = await file.stat();
        if (!info.isFile() || !info.size || info.size > maxReportBytes) throw new Error("unexpected report size or type");
        const buffer = Buffer.alloc(maxReportBytes + 1);
        let size = 0;
        while (size < buffer.length) {
          const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
          if (!bytesRead) break;
          size += bytesRead;
        }
        if (size !== info.size) throw new Error("unexpected report size or type");
        return buffer.subarray(0, size);
      } finally {
        await file.close();
      }
    } finally {
      clearTimeout(timer);
      pending = undefined;
      await command("Browser.setDownloadBehavior", { behavior: "deny" });
    }
  }
  return { capture, event };
}

export async function withIsolatedChromium(run) {
  const binary = executable();
  if (!binary) return false;
  const dir = await mkdtemp(join(tmpdir(), "bridge-offline-"));
  // Keep Chrome sandboxed; avoid the small shared-memory mount on Linux runners.
  const platformFlags = process.platform === "linux" ? ["--disable-dev-shm-usage"] : [];
  const child = spawn(binary, [
    ...platformFlags,
    "--headless=new", "--remote-debugging-pipe", "--user-data-dir=" + dir, "--no-first-run",
    "--no-default-browser-check", "--disable-sync", "--disable-extensions", "--disable-background-networking",
    "--disable-component-update", "--host-resolver-rules=MAP * ~NOTFOUND", "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true });
  const closed = new Promise(resolve => { child.once("close", resolve); });
  const requests = [];
  const errors = [];
  let session;
  let html;
  let loaded;
  let frame;
  const command = pipe(child, message => {
    report.event(message);
    if (!session || message.sessionId !== session) return;
    const { method, params } = message;
    if (method === "Runtime.exceptionThrown" ||
        (method === "Runtime.consoleAPICalled" && params.type === "error")) errors.push(method);
    if (method === "Page.loadEventFired" && html === null) loaded?.resolve();
    if (method !== "Fetch.requestPaused") return;
    const { requestId, resourceType, request } = params;
    // Only our exact main document is served. Fail all ancillary traffic
    // before it can leave this profile; ignore Chromium's default favicon.
    let reply;
    if (request.url === fixture && resourceType === "Document" && typeof html === "string") {
      reply = command("Fetch.fulfillRequest", {
        requestId, responseCode: 200, body: Buffer.from(html).toString("base64"),
        responseHeaders: [{ name: "Content-Type", value: "text/html;charset=utf-8" }, { name: "Cache-Control", value: "no-store" }],
      }, session);
      html = null;
    } else {
      if (request.url !== "https://example.test/favicon.ico") requests.push(resourceType);
      reply = command("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, session);
    }
    reply.catch(() => errors.push("fixture interception failed"));
  });

  const report = reportDownload(dir, command, errors);
  async function rendererWorld() {
    const world = await command("Page.createIsolatedWorld", { frameId: frame, worldName: "fixture-renderer" }, session);
    return world.executionContextId;
  }
  async function setContent(content) {
    html = content;
    loaded = Promise.withResolvers();
    const navigation = await command("Page.navigate", { url: fixture }, session);
    if (navigation.errorText) throw new Error("offline fixture navigation failed");
    frame = navigation.frameId;
    const timer = setTimeout(() => loaded.reject(new Error("offline fixture did not load")), timeout);
    try { await loaded.promise; } finally { clearTimeout(timer); }
  }
  function send(method, params) {
    if (!allowed.has(method)) throw new Error("not a supported fixture command");
    return command(method, params, session);
  }

  try {
    const { product: version } = await command("Browser.getVersion");
    const { targetId } = await command("Target.createTarget", { url: "about:blank" });
    session = (await command("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    await command("Page.enable", {}, session);
    await command("Runtime.enable", {}, session);
    await command("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, session);
    await command("Browser.setDownloadBehavior", { behavior: "deny" });
    await run({ send, version, requests, errors, setContent, rendererWorld, captureReport: report.capture });
    return true;
  } finally {
    const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
    try {
      await command("Browser.close").catch(() => {});
      await closed;
    } finally {
      clearTimeout(timer);
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
