const FALLBACK_MESSAGES = {
  statusConnecting: "Connecting…",
  statusConnected: "Connected",
  statusDisconnected: "Not connected",
  statusUnavailable: "Extension error",
  sharedTabLabel: "Shared tab",
  noSharedTab: "No tab is shared with Nexon.",
  sharedTabFallback: "Shared tab",
  shareCurrentTab: "Share current tab",
  alreadySharedTab: "Current tab shared",
  stopSharing: "Stop sharing",
  reconnect: "Reconnect",
  reconnecting: "Connecting…",
  errAppNotRunning: "Nexon desktop app is not running.",
  errBridgeRefused: "Nexon refused this extension ($1).",
  errNoToken: "Nexon returned no session token.",
  errSocketFailed: "Could not open connection to Nexon.",
  errNoActiveTab: "No active tab found in this window.",
  errRestrictedTab: "Browser internal pages cannot be shared.",
  errShareFailed: "Could not share this tab.",
  errReconnectFailed: "Reconnect failed.",
  errWorkerUnavailable: "Could not reach the extension background worker.",
  errPairingRequired: "Confirm this extension in the Nexon desktop app to finish pairing.",
  errPairingPending: "Waiting for confirmation in the Nexon desktop app.",
  errPairingDenied: "Pairing was denied in the Nexon desktop app.",
  pairingLabel: "Pairing",
  pairingHint: "Check that the Nexon desktop dialog shows this same code, then click Allow there.",
};

function t(key, substitutions) {
  try {
    const value = chrome.i18n?.getMessage?.(key, substitutions);
    if (value) return value;
  } catch {
    // Fallback below keeps the popup readable even if i18n lookup fails.
  }
  const raw = FALLBACK_MESSAGES[key] || key;
  if (Array.isArray(substitutions)) {
    return raw.replace(/\$(\d+)/g, (_m, idx) => String(substitutions[Number(idx) - 1] ?? ""));
  }
  return typeof substitutions === "string" ? raw.replace("$1", substitutions) : raw;
}

function applyLocale() {
  try {
    const uiLang = chrome.i18n?.getUILanguage?.();
    if (uiLang) document.documentElement.lang = uiLang;
  } catch { /* keep default lang */ }
  for (const el of document.querySelectorAll("[data-i18n]")) {
    const key = el.getAttribute("data-i18n");
    if (key) el.textContent = t(key);
  }
}

function formatError(code, note, fallbackKey) {
  switch (code) {
    case "app_not_running": return t("errAppNotRunning");
    case "bridge_refused": return t("errBridgeRefused", [note || "error"]);
    case "no_token": return t("errNoToken");
    case "socket_failed": return t("errSocketFailed");
    case "no_active_tab": return t("errNoActiveTab");
    case "restricted_tab": return t("errRestrictedTab");
    case "worker_unavailable": return t("errWorkerUnavailable");
    case "pairing_required": return t("errPairingRequired");
    case "pairing_pending": return t("errPairingPending");
    case "pairing_denied": return t("errPairingDenied");
    default:
      return note || (fallbackKey ? t(fallbackKey) : "");
  }
}

async function send(message) {
  return await chrome.runtime.sendMessage(message);
}

const statusEl = document.getElementById("status");
const statusTextEl = document.getElementById("status-text");
const metaEl = document.getElementById("bridge-meta");
const titleEl = document.getElementById("tab-title");
const urlEl = document.getElementById("tab-url");
const shareBtn = document.getElementById("share");
const stopBtn = document.getElementById("stop");
const reconnectBtn = document.getElementById("reconnect");
const errorEl = document.getElementById("error");
const pairingEl = document.getElementById("pairing");
const pairingCodeEl = document.getElementById("pairing-code");

let busy = false;
let lastStatus = null;
let actionError = "";

function setError(message) {
  const clean = String(message || "").trim();
  errorEl.textContent = clean;
  errorEl.hidden = !clean;
}

function render(status, workerFailed = false) {
  if (workerFailed) {
    statusEl.dataset.state = "error";
    statusTextEl.textContent = t("statusUnavailable");
    metaEl.textContent = "";
    metaEl.hidden = true;
    pairingEl.hidden = true;
    pairingCodeEl.textContent = "";
    shareBtn.disabled = true;
    stopBtn.disabled = true;
    reconnectBtn.disabled = busy;
    setError(t("errWorkerUnavailable"));
    return;
  }

  const connected = Boolean(status?.connected);
  const connecting = Boolean(status?.connecting);
  const state = connected ? "connected" : connecting ? "connecting" : "disconnected";
  statusEl.dataset.state = state;
  statusTextEl.textContent = connected
    ? t("statusConnected")
    : connecting
      ? t("statusConnecting")
      : t("statusDisconnected");

  if (connected && Array.isArray(status?.ports) && status.ports.length > 0) {
    metaEl.textContent = status.ports.length === 1
      ? `:${status.ports[0]}`
      : `:${status.ports[0]} +${status.ports.length - 1}`;
    metaEl.hidden = false;
  } else {
    metaEl.textContent = "";
    metaEl.hidden = true;
  }

  const pairingCode = String(status?.pairingCode || "");
  pairingEl.hidden = !pairingCode;
  pairingCodeEl.textContent = pairingCode;

  const controlled = status?.controlledTab || null;
  if (controlled) {
    titleEl.textContent = controlled.title || t("sharedTabFallback");
    const tabUrl = String(controlled.url || "");
    urlEl.textContent = tabUrl;
    urlEl.hidden = !tabUrl;
  } else {
    titleEl.textContent = t("noSharedTab");
    urlEl.textContent = "";
    urlEl.hidden = true;
  }

  const active = status?.activeTab || null;
  const alreadyShared = Boolean(controlled && active && controlled.id === active.id);
  const restrictedActive = Boolean(active && active.shareable === false);
  shareBtn.textContent = alreadyShared ? t("alreadySharedTab") : t("shareCurrentTab");
  shareBtn.disabled = busy || alreadyShared || restrictedActive;
  stopBtn.disabled = busy || !controlled;
  reconnectBtn.textContent = busy || connecting ? t("reconnecting") : t("reconnect");
  reconnectBtn.disabled = busy || connecting;

  if (actionError) {
    setError(actionError);
  } else if (restrictedActive && !alreadyShared) {
    setError(t("errRestrictedTab"));
  } else if (!connected && !connecting && (status?.errorCode || status?.error)) {
    setError(formatError(status.errorCode, status.error, ""));
  } else {
    setError("");
  }
}

async function refresh() {
  try {
    const status = await send({ type: "status" });
    lastStatus = status || null;
    render(lastStatus, false);
  } catch {
    render(null, true);
  }
}

async function runAction(action, fallbackKey) {
  if (busy) return;
  busy = true;
  actionError = "";
  render(lastStatus, false);
  try {
    const result = await send({ type: action });
    if (!result?.ok) {
      actionError = formatError(result?.errorCode, result?.note, fallbackKey);
    }
  } catch {
    actionError = t("errWorkerUnavailable");
  } finally {
    busy = false;
    await refresh();
  }
}

shareBtn.addEventListener("click", () => void runAction("share", "errShareFailed"));
stopBtn.addEventListener("click", () => void runAction("stop", ""));
reconnectBtn.addEventListener("click", () => void runAction("reconnect", "errReconnectFailed"));

chrome.runtime?.onMessage?.addListener((message) => {
  if (message?.type === "state_changed") {
    actionError = "";
    void refresh();
  }
});

applyLocale();
void refresh();
