(() => {
  let parsed;
  try { parsed = new URL(location.href); } catch { return; }
  const pagePort = Number(parsed.port);
  const fragment = parsed.hash.startsWith("#") ? new URLSearchParams(parsed.hash.slice(1)) : null;
  const brokerPort = Number(fragment?.get("broker_port"));
  let grant = String(fragment?.get("grant") || "");
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.pathname !== "/pair"
      || parsed.username || parsed.password || parsed.search || fragment?.size !== 2
      || !Number.isInteger(pagePort) || pagePort < 1024 || pagePort > 65535
      || !Number.isInteger(brokerPort) || brokerPort < 1024 || brokerPort > 65535
      || !/^\d{13}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/.test(grant)) return;
  try { history.replaceState(null, "", parsed.pathname); }
  catch {
    try { location.replace(parsed.pathname); } catch { /* Pairing remains fail-closed if URL cleanup is unavailable. */ }
    return;
  }
  if (location.hash) return;

  const updateStatus = (text) => {
    const apply = () => { const status = document.getElementById("status"); if (status) status.textContent = text; };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", apply, { once: true });
    else apply();
  };
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "machine_bridge_pairing_material") {
      if (grant) {
        const currentGrant = grant;
        grant = "";
        sendResponse({ port: brokerPort, grant: currentGrant });
      }
      return false;
    }
    if (message?.type === "machine_bridge_pairing_status") { updateStatus(String(message.text || "")); return false; }
    return false;
  });

  const pair = (event) => {
    if (!event?.isTrusted || !grant) return;
    const button = document.getElementById("pair");
    if (button) button.disabled = true;
    updateStatus("Pairing...");
    chrome.runtime.sendMessage({ type: "pair_bootstrap", port: brokerPort, grant }, (response) => {
      if (chrome.runtime.lastError || response?.ok !== true) {
        const manualRepair = response?.requires_manual_repair === true;
        if (!manualRepair) grant = "";
        if (button) button.disabled = true;
        updateStatus(manualRepair
          ? "This extension is already paired to different local state. Click the Machine Bridge extension icon while this page is active to confirm re-pairing."
          : "Pairing failed. Run pair_browser_extension with opening enabled again.");
        return;
      }
      grant = "";
      updateStatus("Paired. You may close this tab.");
    });
  };
  const arm = () => {
    const button = document.getElementById("pair");
    if (!button || typeof button.addEventListener !== "function") {
      updateStatus("Pairing requires the Machine Bridge local pairing page; no confirmation control is available.");
      return;
    }
    button.disabled = false;
    button.addEventListener("click", pair);
    updateStatus("Confirm pairing in this page, or click the Machine Bridge extension icon while this page is active.");
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", arm, { once: true });
  else arm();
})();
