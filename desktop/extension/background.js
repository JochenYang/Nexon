// Nexon browser bridge service worker.
// Connects to the local Nexon desktop app on a loopback port over a WebSocket, executes
// browser actions on the tab the person shared or Nexon opened, and sends the results back.
const PORTS = [];
for (let port = 47921; port <= 47960; port += 1) PORTS.push(port);
const EXT_HEADER = "X-Nexon-Extension";
const TOKEN_HEADER = "X-Nexon-Token";

/** Active per-port connections so Chrome stays paired even if multiple Nexon instances run. */
const connections = new Map();
let lastError = "";
let lastErrorCode = "";
/** Pairing codes and retry timers are per loopback port so multiple desktop instances stay independent. */
const pairingCodes = new Map();
const pairingTimers = new Map();
let browserName = navigator.userAgent.includes("Edg/") ? "edge" : "chrome";
let discoverTimer = null;
let heartbeatTimer = null;
let startPromise = null;
/** Tab bound to each Nexon session (session id, never the pairing token): one session cannot drive another's tab. */
const sessionTabs = new Map();
/** Bumped when sharing stops so commands queued before the stop fail at dequeue instead of running. */
let shareEpoch = 0;
/** Commands received from the bridge and not yet answered: id -> { cancelled }. */
const pendingCommands = new Map();
/** Tabs the extension itself sent to about:blank; their own onUpdated event is not a new refusal. */
const guardBlankUntil = new Map();
/** Tabs this extension currently drives, kept in memory so navigation checks can decide synchronously. */
const trackedTabIds = new Set();
function trackTab(tabId) {
  if (Number.isInteger(tabId)) trackedTabIds.add(tabId);
}
function untrackTab(tabId) {
  trackedTabIds.delete(tabId);
}
async function refreshTrackedTabs() {
  const shared = await controlledTabId();
  if (shared !== null) trackTab(shared);
}
/** Read revision per document id, reported with the controls snapshot. */
const snapshotRevisions = new Map();
/** A refused navigation recorded for a tab, reported by the action that caused it. */
const blockedNavigations = new Map();
/** Optional host allowlist (same syntax as NEXON_NETWORK_ALLOWLIST), from extension storage. */
let navigationAllowlist;
let tabSerializer = null;
let guardApi = null;

function errorText(error) {
  return error instanceof Error ? error.message : String(error ?? "");
}

function setLastError(code, message) {
  lastErrorCode = code || "";
  lastError = message ? String(message) : "";
}

function notifyPopup() {
  try {
    const maybe = chrome.runtime.sendMessage({ type: "state_changed" });
    if (maybe && typeof maybe.catch === "function") maybe.catch(() => {});
  } catch {
    // Popup is closed most of the time.
  }
}

function isShareableUrl(url) {
  if (!url) return true;
  return !/^(chrome|edge|devtools|chrome-extension|moz-extension|view-source|about):/i.test(String(url));
}

function bridgeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function probePort(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/extension/ping`, {
      headers: { [EXT_HEADER]: chrome.runtime.id },
      signal: AbortSignal.timeout(400),
    });
    if (!response.ok) return null;
    const body = await response.json().catch(() => null);
    return body && body.app === "nexon" && body.version === 1 ? port : null;
  } catch {
    return null;
  }
}

async function discoverPorts() {
  const foundPorts = [];
  const candidates = PORTS.filter((port) => {
    const existing = connections.get(port);
    return !(existing?.socketOpen && existing.socket?.readyState === WebSocket.OPEN);
  });
  for (let at = 0; at < candidates.length; at += 16) {
    const batch = candidates.slice(at, at + 16);
    const found = await Promise.all(batch.map((port) => probePort(port)));
    for (const port of found) {
      if (port !== null) foundPorts.push(port);
    }
  }
  return foundPorts;
}

async function extensionInstance() {
  const stored = await chrome.storage.local.get(["extensionInstanceId"]);
  let instanceId = typeof stored.extensionInstanceId === "string" ? stored.extensionInstanceId : "";
  if (!instanceId) {
    instanceId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    await chrome.storage.local.set({ extensionInstanceId: instanceId });
  }
  return { instanceId };
}

/** Tokens are stored per loopback port: each desktop instance pairs with its own credential. */
async function tokenForPort(port) {
  const stored = await chrome.storage.local.get(["pairedTokens"]);
  const tokens = stored.pairedTokens && typeof stored.pairedTokens === "object" ? stored.pairedTokens : {};
  return typeof tokens[port] === "string" ? tokens[port] : "";
}

async function setTokenForPort(port, token) {
  const stored = await chrome.storage.local.get(["pairedTokens"]);
  const tokens = stored.pairedTokens && typeof stored.pairedTokens === "object" ? { ...stored.pairedTokens } : {};
  tokens[port] = token;
  await chrome.storage.local.set({ pairedTokens: tokens });
}

async function clearTokenForPort(port) {
  const stored = await chrome.storage.local.get(["pairedTokens"]);
  if (!stored.pairedTokens || typeof stored.pairedTokens !== "object") return;
  const tokens = { ...stored.pairedTokens };
  delete tokens[port];
  await chrome.storage.local.set({ pairedTokens: tokens });
}

/** A one-time pairing code generated by the extension and shown in its popup and the desktop dialog. */
function makePairingCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let code = "";
  for (const byte of bytes) code += alphabet[byte % alphabet.length];
  return code;
}

/** Pairing codes are stored per loopback port; the legacy single code is only read as a fallback. */
async function pairingCodeForPort(port) {
  if (pairingCodes.has(port)) return pairingCodes.get(port);
  const stored = await chrome.storage.local.get(["pairingCodes", "pairingCode"]);
  const codes = stored.pairingCodes && typeof stored.pairingCodes === "object" ? stored.pairingCodes : {};
  let code = typeof codes[port] === "string" ? codes[port] : "";
  if (!code && typeof stored.pairingCode === "string" && Object.keys(codes).length === 0) code = stored.pairingCode;
  if (code) pairingCodes.set(port, code);
  return code;
}

async function setPairingCodeForPort(port, code) {
  if (code) pairingCodes.set(port, code);
  else pairingCodes.delete(port);
  const stored = await chrome.storage.local.get(["pairingCodes"]);
  const codes = stored.pairingCodes && typeof stored.pairingCodes === "object" ? { ...stored.pairingCodes } : {};
  if (code) codes[port] = code;
  else delete codes[port];
  await chrome.storage.local.set({ pairingCodes: codes });
  if (!code) await chrome.storage.local.remove(["pairingCode"]);
}

async function registerPort(port) {
  const instance = await extensionInstance();
  const existingToken = await tokenForPort(port);
  // The extension generates the pairing code itself (the desktop only echoes it in its dialog),
  // so a different local process cannot read the code from a response and pair in its place.
  let code = existingToken ? "" : await pairingCodeForPort(port);
  if (!existingToken && !code) {
    code = makePairingCode();
    await setPairingCodeForPort(port, code);
  }
  const body = {
    browser: browserName,
    version: chrome.runtime.getManifest().version,
    instanceId: instance.instanceId,
  };
  if (existingToken) body.token = existingToken;
  if (code) body.pairingCode = code;
  const response = await fetch(`http://127.0.0.1:${port}/api/extension/hello`, {
    method: "POST",
    headers: { "content-type": "application/json", [EXT_HEADER]: chrome.runtime.id },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    if (response.status === 403 && data?.code === "pairing_required") {
      // Keep the code this extension generated: the desktop dialog shows the same code.
      throw bridgeError("pairing_required", String(data.note || "confirm this extension in the Nexon desktop app"));
    }
    if (response.status === 403 && data?.code === "pairing_pending") {
      throw bridgeError("pairing_pending", String(data.note || "waiting for confirmation in the Nexon desktop app"));
    }
    if (response.status === 403 && data?.code === "pairing_denied") {
      await setPairingCodeForPort(port, "");
      await clearTokenForPort(port);
      throw bridgeError("pairing_denied", String(data.note || "the pairing was denied in the Nexon desktop app"));
    }
    if (response.status === 429 && data?.code === "pairing_busy") {
      throw bridgeError("pairing_busy", String(data.note || "too many pairing requests are waiting; try again shortly"));
    }
    const note = data && typeof data.note === "string" && data.note ? `: ${data.note}` : "";
    throw bridgeError(data?.code === "pairing_persist_failed" ? "pairing_persist_failed" : "bridge_refused", `HTTP ${response.status}${note}`);
  }
  const data = await response.json();
  const token = String(data.token || "");
  if (!token) throw bridgeError("no_token", "Nexon bridge returned no session token");
  await setPairingCodeForPort(port, "");
  try {
    await setTokenForPort(port, token);
  } catch (error) {
    throw bridgeError("token_persist_failed", `could not save the extension token for port ${port}: ${errorText(error)}`);
  }
  const opened = await connectSocket(port, token);
  if (!opened) throw bridgeError(lastErrorCode || "socket_failed", lastError || "Nexon bridge WebSocket did not open");
  return true;
}

async function controlledTabId() {
  const stored = await chrome.storage.local.get(["controlledTabId"]);
  return Number.isInteger(stored.controlledTabId) ? stored.controlledTabId : null;
}

async function setControlledTab(tabId) {
  await chrome.storage.local.set({ controlledTabId: tabId });
}

/**
 * Tab ownership rule: the shared tab is the default; a session binds to the shared tab on its
 * first command, or to the tab it opened itself. An explicit share changes the default for new
 * sessions while already-bound sessions keep their own tab; stop clears every binding.
 */
async function controlledTabIdFor(session, epoch = null) {
  if (session && sessionTabs.has(session)) return sessionTabs.get(session);
  const shared = await controlledTabId();
  if (epoch !== null && epoch !== shareEpoch) return shared;
  if (session && shared !== null) sessionTabs.set(session, shared);
  if (shared !== null) trackTab(shared);
  return shared;
}

async function bindTab(tabId, session, epoch = null) {
  // A stop that landed before this point must not write a new shared tab or rebind the session.
  if (epoch !== null && epoch !== shareEpoch) return false;
  await setControlledTab(tabId);
  if (epoch !== null && epoch !== shareEpoch) {
    // The stop landed during the storage write: withdraw the shared tab and leave the session
    // unbound so a cancelled open cannot claim a tab.
    await chrome.storage.local.remove("controlledTabId");
    return false;
  }
  trackTab(tabId);
  if (session) sessionTabs.set(session, tabId);
  return true;
}

async function controlledTab(action, session, epoch = null) {
  const id = await controlledTabIdFor(session, epoch);
  if (id === null) {
    if (action === "open") return null;
    throw new Error("no tab is shared with Nexon; open one from Nexon or share the current tab from the Nexon extension");
  }
  try {
    return await chrome.tabs.get(id);
  } catch {
    // A stored id whose tab is gone must not be kept: the next read would fail forever. Clear it
    // and say so once, so the model opens a fresh page instead of retrying the dead one.
    await chrome.storage.local.remove("controlledTabId");
    untrackTab(id);
    if (session && sessionTabs.get(session) === id) sessionTabs.delete(session);
    if (action === "open") return null;
    throw new Error("the shared tab was closed; open a page from Nexon or share another tab");
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForTab(tabId, timeoutMs = 20000, deadline = Infinity) {
  const limit = Date.now() + Math.min(timeoutMs, Math.max(0, deadline - Date.now()));
  while (Date.now() < limit) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete") return tab;
    } catch { /* tab may be gone */ }
    await wait(150);
  }
  return await chrome.tabs.get(tabId).catch(() => null);
}

async function runInTab(tabId, func, args = []) {
  // Page helpers run in the isolated content-script world so page scripts cannot see or replace
  // them; they still read and drive the same DOM.
  const results = await chrome.scripting.executeScript({ target: { tabId }, func, args, world: "ISOLATED" });
  return results?.[0]?.result;
}

const readPage = (offset) => {
  const full = String(document.body ? document.body.innerText : "");
  const visible = (el) => {
    if (el.disabled || el.readOnly || el.getAttribute("aria-disabled") === "true") return false;
    // Only elements that can actually take text: native inputs/textareas or contenteditable.
    // A non-editable role="searchbox"/role="textbox" element is not a field type can write.
    if (!(el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable === true)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const nameOf = (el) => {
    const own = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || "").trim();
    if (own) return own;
    if (el.id) {
      const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lab) return String(lab.innerText || "").trim();
    }
    const wrap = el.closest("label");
    if (wrap) return String(wrap.innerText || "").trim();
    return String(el.getAttribute("name") || el.getAttribute("type") || "text field").trim();
  };
  // Same selector and filter as typePage: everything listed here can be typed into, in the same
  // order, so `index` from this list selects the same field in `type`.
  const inputs = [];
  for (const el of document.querySelectorAll('input:not([type]),input[type=text],input[type=search],input[type=email],input[type=url],input[type=tel],input[type=password],input[type=number],textarea,[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"],[role="textbox"],[role="searchbox"]')) {
    if (!visible(el)) continue;
    const name = nameOf(el).replace(/\s+/g, " ").trim().slice(0, 80);
    inputs.push(name);
    if (inputs.length >= 12) break;
  }
  const clickables = [];
  const seenClick = new Set();
  for (const el of document.querySelectorAll('a,button,[role="button"],[role="link"],[role="tab"],[role="menuitem"],input[type="submit"],input[type="button"],summary')) {
    if (!el.disabled && el.getAttribute("aria-disabled") !== "true") {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
    } else continue;
    const txt = String(el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("title") || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (txt && !seenClick.has(txt)) { seenClick.add(txt); clickables.push(txt); }
    if (clickables.length >= 24) break;
  }
  return {
    url: location.href,
    title: document.title,
    total: full.length,
    text: full.slice(offset, offset + 20000),
    controls: { inputs, clickables },
  };
};

const clickPage = (text) => {
  const norm = (s) => String(s || "")
    .replace(/[。．]/g, ".")
    .replace(/[，、]/g, ",")
    .replace(/[：]/g, ":")
    .replace(/[；]/g, ";")
    .replace(/[！]/g, "!")
    .replace(/[？]/g, "?")
    .replace(/[（]/g, "(")
    .replace(/[）]/g, ")")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const compact = (s) => norm(s).replace(/[\s.,:;!?()'"`]+/g, "");
  const wanted = norm(text);
  const wantedCompact = compact(text);
  const name = (el) => String(el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("title") || "").trim();
  const isUsable = (el) => {
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && name(el) !== "";
  };
  const primary = Array.from(document.querySelectorAll('a,button,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"],[role="checkbox"],[role="radio"],input[type="submit"],input[type="button"],summary,label')).filter(isUsable);
  const findHit = (list) =>
    list.find((el) => norm(name(el)) === wanted)
    || list.find((el) => norm(name(el)).includes(wanted))
    || (wantedCompact ? list.find((el) => compact(name(el)) === wantedCompact) || list.find((el) => compact(name(el)).includes(wantedCompact)) : null);
  let hit = findHit(primary);
  if (!hit) {
    const extra = Array.from(document.querySelectorAll('[tabindex]:not([tabindex="-1"]),[data-testid],[onclick],[aria-label]')).filter(isUsable);
    hit = findHit(extra);
  }
  if (!hit) return { ok: false, note: "nothing clickable says that" };
  hit.scrollIntoView({ block: "center", inline: "center" });
  hit.click();
  return { ok: true };
};

const typePage = (value, label, index) => {
  const wanted = String(label || "").trim().toLowerCase();
  const normText = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const fields = Array.from(document.querySelectorAll('input:not([type]),input[type=text],input[type=search],input[type=email],input[type=url],input[type=tel],input[type=password],input[type=number],textarea,[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"],[role="textbox"],[role="searchbox"]')).filter((el) => {
    if (el.disabled || el.readOnly || el.getAttribute("aria-disabled") === "true") return false;
    // Same writable test as readPage: read and type share one candidate set and order.
    if (!(el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable === true)) return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  });
  const nameOf = (el) => {
    const own = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || "").trim();
    if (own) return own;
    if (el.id) {
      const elLabel = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (elLabel) return String(elLabel.innerText || "").trim();
    }
    const wrap = el.closest("label");
    if (wrap) return String(wrap.innerText || "").trim();
    return String(el.getAttribute("name") || el.getAttribute("type") || "text field").trim();
  };
  const normName = (el) => normText(nameOf(el)).toLowerCase();
  let field = null;
  if (index !== null && index !== undefined) {
    if (!Number.isInteger(index) || index < 0 || index >= fields.length) {
      return { ok: false, phase: "not-started", uncertain: false, note: `there is no text field at index ${index}` };
    }
    field = fields[index];
    if (wanted && !normName(field).includes(wanted)) {
      return { ok: false, phase: "not-started", uncertain: false, note: `the text field at index ${index} is not named "${label}"` };
    }
  } else if (wanted) {
    const exact = fields.filter((el) => normName(el) === wanted);
    if (exact.length === 1) field = exact[0];
    else if (exact.length > 1) return { ok: false, phase: "not-started", uncertain: false, note: `more than one text field is named "${label}"; pass index to choose one` };
    else {
      const partial = fields.filter((el) => normName(el).includes(wanted));
      if (partial.length === 1) field = partial[0];
      else if (partial.length > 1) return { ok: false, phase: "not-started", uncertain: false, note: `more than one text field matches "${label}"; use an exact name or pass index` };
      else return { ok: false, phase: "not-started", uncertain: false, note: "no text field is named that" };
    }
  } else {
    const active = document.activeElement;
    field = active && fields.includes(active) ? active : null;
    if (!field) return { ok: false, phase: "not-started", uncertain: false, note: "no text field is focused; name the field or pass index" };
  }
  if (!field) return { ok: false, phase: "not-started", uncertain: false, note: "no text field is visible" };
  field.scrollIntoView({ block: "center", inline: "center" });
  field.focus();
  if (field.isContentEditable || field.getAttribute("role") === "textbox" && field.tagName !== "INPUT" && field.tagName !== "TEXTAREA") {
    const probe = normText(value).slice(0, 24);
    const landed = () => !probe || normText(field.innerText || field.textContent || "").includes(probe);
    const selectWhole = () => {
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.selectNodeContents(field);
      sel.removeAllRanges();
      sel.addRange(range);
    };
    selectWhole();
    document.execCommand("insertText", false, value);
    if (!landed()) {
      selectWhole();
      try {
        field.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data: value, bubbles: true, cancelable: true }));
      } catch { /* unsupported InputEvent init */ }
    }
    if (!landed()) {
      selectWhole();
      try {
        const dt = new DataTransfer();
        dt.setData("text/plain", value);
        field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      } catch { /* clipboard event unsupported */ }
    }
    if (!landed()) {
      return { ok: false, phase: "sent", uncertain: true, note: "the rich text editor did not accept the text" };
    }
  } else {
    const proto = field.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(field, value); else field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
    if (field.value !== value && !(field.type === "number" && field.value !== "")) {
      return { ok: false, phase: "sent", uncertain: true, note: "the field did not take the text" };
    }
  }
  return { ok: true };
};

const scrollPage = (direction) => {
  const step = Math.max(240, Math.round(window.innerHeight * 0.8));
  if (direction === "top") window.scrollTo(0, 0);
  else if (direction === "bottom") window.scrollTo(0, document.documentElement.scrollHeight);
  else if (direction === "up") window.scrollBy(0, -step);
  else window.scrollBy(0, step);
  return { y: Math.round(window.scrollY), max: Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight)) };
};

// Page-side keyboard and touch helpers live in touch.js so they can be tested directly; the
// injected functions are serialized from their source by chrome.scripting.executeScript.
importScripts("touch.js");
importScripts("guard.js");
const pressPage = NexonTouch.pressPage;
const swipePage = NexonTouch.swipePage;
guardApi = NexonGuard;
tabSerializer = NexonGuard.createTabSerializer();

function navigationDecision(url) {
  return guardApi.checkNavigationUrl(url, navigationAllowlist === undefined ? undefined : { allowlist: navigationAllowlist });
}

function refusalResult(decision, prefix) {
  return {
    ok: false,
    code: decision.code,
    note: `${prefix}: ${decision.reason}`,
  };
}

const WRITE_ACTIONS = new Set(["click", "type", "press", "swipe", "stop"]);

/** A write answer with explicit execution phase and certainty. */
function writeResult(fields, phase, uncertain) {
  return { ...fields, phase, uncertain };
}

function notStarted(note) {
  return writeResult({ ok: false, note }, "not-started", false);
}

function sentUncertain(note, extra = {}) {
  return writeResult({ ok: false, note, ...extra }, "sent", true);
}

function committed(extra = {}) {
  return writeResult({ ok: true, ...extra }, "committed", false);
}

function deadlineResult(action, note) {
  return WRITE_ACTIONS.has(action)
    ? { ok: false, phase: "not-started", uncertain: false, note }
    : { ok: false, note };
}

/** A command cancelled by the bridge: nothing was started, and the answer says so explicitly. */
function cancelledResult(action, note) {
  return { ok: false, code: "cancelled", phase: "not-started", uncertain: false, note };
}

function deadlineNote(action) {
  return `${action} did not finish before the request deadline`;
}

/** Send a tracked tab to about:blank and remember that this redirect is the guard's own. */
function guardTabToBlank(tabId, decision) {
  if (decision) blockedNavigations.set(tabId, decision);
  guardBlankUntil.set(tabId, Date.now() + 5000);
  try { void chrome.tabs.update(tabId, { url: "about:blank" }).catch(() => {}); } catch { /* tab closed */ }
}

/** A navigation the webNavigation listener stopped for this tab, consumed by the current action. */
function takeBlockedNavigation(tabId) {
  const decision = blockedNavigations.get(tabId);
  if (decision) blockedNavigations.delete(tabId);
  return decision || null;
}

function actionUrl(tab, fallback) {
  return String((tab && tab.url) || fallback || "").slice(0, 300);
}

function targetChangedResult() {
  return {
    ok: false,
    code: "target_changed",
    note: "the active tab or page changed while the screenshot was captured; the image was discarded",
  };
}

/** The active tab and its main-frame document as the browser sees them right now. */
async function currentTarget(tab) {
  const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => []);
  const activeId = active && Number.isInteger(active.id) ? active.id : null;
  const current = activeId === tab.id ? await chrome.tabs.get(tab.id).catch(() => null) : null;
  let documentId = null;
  if (current) {
    try {
      const frame = await chrome.webNavigation?.getFrame?.({ tabId: tab.id, frameId: 0 });
      documentId = frame && frame.documentId ? String(frame.documentId) : null;
    } catch { documentId = null; }
  }
  return {
    tabId: activeId,
    documentId,
    url: current ? String(current.url || "") : "",
  };
}

/** Hold an action's result to the network rule after a navigation it may have triggered. */
async function guardAfterNavigation(tab, current) {
  const blocked = takeBlockedNavigation(tab.id);
  if (blocked) {
    guardBlankUntil.set(tab.id, Date.now() + 5000);
    try { await chrome.tabs.update(tab.id, { url: "about:blank" }); } catch { /* closed */ }
    return refusalResult(blocked, "navigation refused");
  }
  const url = current && current.url ? String(current.url) : "";
  if (url && url !== "about:blank") {
    const decision = navigationDecision(url);
    if (!decision.allowed) {
      guardBlankUntil.set(tab.id, Date.now() + 5000);
      try { await chrome.tabs.update(tab.id, { url: "about:blank" }); } catch { /* closed */ }
      return refusalResult(decision, "navigation refused");
    }
  }
  return null;
}

function queuedTargetChanged(action, note) {
  return WRITE_ACTIONS.has(action)
    ? { ok: false, code: "target_changed", phase: "not-started", uncertain: false, note }
    : { ok: false, code: "target_changed", note };
}

function queuedCancelled(action, note) {
  return { ok: false, code: "cancelled", phase: "not-started", uncertain: false, note };
}

/**
 * A command took its tab before being queued behind another command on that tab. When it reaches
 * the front, the share generation must be unchanged, the tab must still be bound to the session,
 * on the same URL, and still allowed. All checks run again synchronously after the final tab read
 * so a stop or rebind that lands during that asynchronous read still cancels the command before it
 * navigates or writes.
 */
async function verifyQueuedTab(action, before, session, epoch) {
  if (epoch !== shareEpoch) {
    return queuedCancelled(action, "the shared tab changed while the command was queued; nothing was sent");
  }
  if (session && sessionTabs.get(session) !== before.id) {
    return queuedTargetChanged(action, "the tab bound to this session changed while the command was queued; nothing was sent");
  }
  if (!trackedTabIds.has(before.id)) {
    return queuedTargetChanged(action, "the shared tab was released while the command was queued; nothing was sent");
  }
  let current;
  try {
    current = await chrome.tabs.get(before.id);
  } catch {
    return queuedTargetChanged(action, "the shared tab was closed while the command was queued; nothing was sent");
  }
  // Re-check after the asynchronous read: a stop, rebind or URL change that happened while the tab
  // was being read must still cancel/refuse the queued command before anything is sent.
  if (epoch !== shareEpoch) {
    return queuedCancelled(action, "the shared tab changed while the command was queued; nothing was sent");
  }
  if (session && sessionTabs.get(session) !== before.id) {
    return queuedTargetChanged(action, "the tab bound to this session changed while the command was queued; nothing was sent");
  }
  if (!trackedTabIds.has(before.id)) {
    return queuedTargetChanged(action, "the shared tab was released while the command was queued; nothing was sent");
  }
  if (!current) return queuedTargetChanged(action, "the shared tab was closed while the command was queued; nothing was sent");
  const decision = navigationDecision(current.url);
  if (!decision.allowed) return refusalResult(decision, "navigation refused");
  if (String(current.url || "") !== String(before.url || "")) {
    return queuedTargetChanged(action, "the page changed while the command was queued; nothing was sent");
  }
  return { ok: true, tab: current };
}

async function executeOpen(args, session, deadline = Infinity, cancelled = () => false, epoch = shareEpoch) {
  const stopBeforeSend = () => {
    if (cancelled()) return cancelledResult("open", "the request was cancelled before the action was sent");
    if (Date.now() >= deadline) return deadlineResult("open", deadlineNote("open"));
    return null;
  };
  const early = stopBeforeSend();
  if (early) return early;
  const decision = navigationDecision(args.url);
  if (!decision.allowed) return refusalResult(decision, "navigation refused");
  let tab = await controlledTab("open", session);
  const beforeUrl = tab ? String(tab.url || "") : "";
  const beforeUpdate = stopBeforeSend();
  if (beforeUpdate) return beforeUpdate;
  if (tab && Number.isInteger(tab.id)) {
    try {
      tab = await chrome.tabs.update(tab.id, { url: args.url, active: true });
    } catch {
      tab = null;
    }
  }
  if (!tab || !Number.isInteger(tab.id)) {
    const beforeCreate = stopBeforeSend();
    if (beforeCreate) return beforeCreate;
    try {
      tab = await chrome.tabs.create({ url: args.url, active: true });
    } catch {
      // The tab could not be created (for example, its window closed): a stop or deadline that
      // landed meanwhile must still win over opening a new window.
      const beforeWindow = stopBeforeSend();
      if (beforeWindow) return beforeWindow;
      const win = await chrome.windows.create({ url: args.url, focused: true });
      tab = win?.tabs?.[0] || null;
    }
  }
  if (!tab || !Number.isInteger(tab.id)) throw new Error("failed to create a Chrome/Edge tab");
  // A stop that landed while the update/create was in flight must not re-bind the session or leave
  // the new tab tracked as though the open were still wanted.
  if (cancelled()) {
    untrackTab(tab.id);
    return cancelledResult("open", "the request was cancelled before the action was sent");
  }
  if (Number.isInteger(tab.windowId) && chrome.windows?.get && chrome.windows?.update) {
    const win = await chrome.windows.get(tab.windowId).catch(() => null);
    if (win && win.state === "minimized") {
      await chrome.windows.update(tab.windowId, { state: "normal", focused: true }).catch(() => {});
    } else {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
  }
  if (cancelled()) return cancelledResult("open", "the request was cancelled before the action was sent");
  if (!(await bindTab(tab.id, session, epoch))) {
    untrackTab(tab.id);
    return cancelledResult("open", "the request was cancelled before the action was sent");
  }
  // Give Chrome a short window to commit the new URL so we don't report the previous page's URL
  // back to the model and cause duplicate `open` calls.
  for (let i = 0; i < 15 && Date.now() < deadline && !cancelled(); i += 1) {
    const current = await chrome.tabs.get(tab.id).catch(() => null);
    if (current) {
      tab = current;
      if (current.url && current.url !== beforeUrl && current.url !== "about:blank") break;
      if (current.status === "complete" && current.url !== beforeUrl) break;
    }
    await wait(100);
  }
  const guarded = await guardAfterNavigation(tab, tab);
  if (guarded) return guarded;
  const reportedUrl = tab.url && tab.url !== beforeUrl ? tab.url : args.url;
  const reportedTitle = tab.url && tab.url !== beforeUrl ? String(tab.title || "") : "";
  return { ok: true, url: String(reportedUrl || "").slice(0, 300), title: reportedTitle.slice(0, 300), observed: true };
}

async function executeOnTab(action, args, tab, session, deadline = Infinity, cancelled = () => false) {
  const stopBeforeSend = () => {
    if (cancelled()) return cancelledResult(action, "the request was cancelled before the action was sent");
    if (Date.now() >= deadline) return deadlineResult(action, deadlineNote(action));
    return null;
  };
  const early = stopBeforeSend();
  if (early) return early;
  const currentDecision = navigationDecision(tab.url);
  if (!currentDecision.allowed) return refusalResult(currentDecision, "navigation refused");
  if (action === "stop") {
    const before = stopBeforeSend();
    if (before) return before;
    try {
      await runInTab(tab.id, () => window.stop());
      return committed({ url: actionUrl(tab) });
    } catch (error) {
      return sentUncertain(errorText(error), { url: actionUrl(tab) });
    }
  }
  if (action === "read") {
    const before = stopBeforeSend();
    if (before) return before;
    const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    const data = await runInTab(tab.id, readPage, [offset]);
    const blocked = takeBlockedNavigation(tab.id);
    if (blocked) return refusalResult(blocked, "navigation refused");
    const target = await currentTarget(tab);
    const documentId = String(target.documentId || data?.url || actionUrl(tab)).slice(0, 300);
    const revision = (snapshotRevisions.get(documentId) || 0) + 1;
    snapshotRevisions.set(documentId, revision);
    return {
      ok: true,
      url: String(data?.url || actionUrl(tab)).slice(0, 300),
      title: String(data?.title || "").slice(0, 300),
      text: String(data?.text || ""),
      total: Number.isFinite(data?.total) ? Number(data.total) : undefined,
      controls: data?.controls,
      documentId,
      revision,
    };
  }
  if (action === "screenshot") {
    const beforeActivate = stopBeforeSend();
    if (beforeActivate) return beforeActivate;
    await chrome.tabs.update(tab.id, { active: true });
    await wait(200);
    const beforeCapture = stopBeforeSend();
    if (beforeCapture) return beforeCapture;
    const before = await currentTarget(tab);
    if (!before.documentId || !before.url || before.tabId !== tab.id) return targetChangedResult();
    const image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 82 });
    const after = await currentTarget(tab);
    if (!after.documentId || !after.url || !guardApi.screenshotTargetMatches(before, after)) return targetChangedResult();
    const current = await chrome.tabs.get(tab.id).catch(() => tab);
    return { ok: true, url: actionUrl(current, tab.url), title: String((current && current.title) || "").slice(0, 300), image };
  }
  if (action === "wait") {
    const wanted = typeof args.text === "string" ? args.text.trim() : "";
    const explicitTimeout = typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms);
    const timeoutMs = explicitTimeout ? Math.max(200, Math.min(10000, Math.round(args.timeout_ms))) : (wanted ? 5000 : 1000);
    const waitDeadline = Math.min(Date.now() + timeoutMs, deadline);
    if (wanted) {
      while (Date.now() < waitDeadline && !cancelled()) {
        const found = await runInTab(tab.id, (text) => String(document.body ? document.body.innerText : "").includes(text), [wanted]).catch(() => false);
        if (found) {
          const blocked = takeBlockedNavigation(tab.id);
          if (blocked) return refusalResult(blocked, "navigation refused");
          return { ok: true, url: actionUrl(tab), observed: true };
        }
        await wait(Math.min(150, Math.max(0, waitDeadline - Date.now())));
      }
      const blocked = takeBlockedNavigation(tab.id);
      if (blocked) return refusalResult(blocked, "navigation refused");
      if (cancelled()) return cancelledResult(action, "the request was cancelled while waiting");
      return { ok: false, note: Date.now() >= deadline ? "the request deadline passed while waiting" : `text did not appear within ${timeoutMs} ms` };
    }
    if (explicitTimeout) {
      // Honor explicit wait durations even when the main document status is already "complete"
      // (SPAs, video playback, delayed client rendering).
      await wait(Math.max(0, waitDeadline - Date.now()));
      if (cancelled()) return cancelledResult(action, "the request was cancelled while waiting");
      const current = await chrome.tabs.get(tab.id).catch(() => tab);
      const blocked = takeBlockedNavigation(tab.id);
      if (blocked) return refusalResult(blocked, "navigation refused");
      return { ok: true, url: actionUrl(current, tab.url), observed: true };
    }
    while (Date.now() < waitDeadline && !cancelled()) {
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (current && current.status === "complete" && waitDeadline - Date.now() <= timeoutMs - 200) {
        const blocked = takeBlockedNavigation(tab.id);
        if (blocked) return refusalResult(blocked, "navigation refused");
        return { ok: true, url: actionUrl(current), observed: true };
      }
      await wait(Math.min(150, Math.max(0, waitDeadline - Date.now())));
    }
    const blocked = takeBlockedNavigation(tab.id);
    if (blocked) return refusalResult(blocked, "navigation refused");
    return { ok: true, url: actionUrl(tab), observed: true };
  }
  if (action === "click") {
    const text = typeof args.text === "string" ? args.text.slice(0, 500) : "";
    if (!text.trim()) return notStarted("no text was given to click");
    const beforeClick = stopBeforeSend();
    if (beforeClick) return beforeClick;
    const result = await runInTab(tab.id, clickPage, [text]);
    if (!result || result.ok !== true) return notStarted(String((result && result.note) || "nothing clickable says that"));
    await wait(Math.min(250, Math.max(0, deadline - Date.now())));
    if (Date.now() >= deadline) return sentUncertain("the click was sent but did not finish before the request deadline", { url: actionUrl(tab) });
    const current = await waitForTab(tab.id, 2000, deadline).catch(() => tab);
    const guarded = await guardAfterNavigation(tab, current);
    if (guarded) return { ...guarded, phase: "committed", uncertain: false };
    return committed({ url: actionUrl(current, tab.url) });
  }
  if (action === "type") {
    const value = typeof args.text === "string" ? args.text : "";
    if (!value) return notStarted("no text was given to type");
    const label = typeof args.label === "string" ? args.label.slice(0, 300) : "";
    const index = typeof args.index === "number" && Number.isInteger(args.index) ? args.index : null;
    const beforeType = stopBeforeSend();
    if (beforeType) return beforeType;
    const result = await runInTab(tab.id, typePage, [value, label, index]);
    if (!result || result.ok !== true) {
      const phase = result && result.phase === "sent" ? "sent" : "not-started";
      return { ok: false, note: String((result && result.note) || "no text field is visible"), phase, uncertain: phase === "sent" };
    }
    const blocked = takeBlockedNavigation(tab.id);
    if (blocked) return { ...refusalResult(blocked, "navigation refused"), phase: "committed", uncertain: false };
    if (Date.now() >= deadline) return sentUncertain("the text was sent but did not finish before the request deadline", { url: actionUrl(tab) });
    const current = await chrome.tabs.get(tab.id).catch(() => tab);
    return committed({ url: actionUrl(current, tab.url), note: label ? "" : "into the field in focus" });
  }
  if (action === "scroll") {
    const direction = typeof args.direction === "string" ? args.direction : "down";
    const beforeScroll = stopBeforeSend();
    if (beforeScroll) return beforeScroll;
    const pos = await runInTab(tab.id, scrollPage, [direction]);
    const blocked = takeBlockedNavigation(tab.id);
    if (blocked) return refusalResult(blocked, "navigation refused");
    const note = pos && typeof pos.y === "number" ? `(scroll ${pos.y}/${pos.max}px)` : "";
    return { ok: true, url: actionUrl(tab), note };
  }
  if (action === "swipe") {
    const direction = ["left", "right", "up", "down"].includes(String(args.direction))
      ? String(args.direction)
      : "left";
    const beforeSwipe = stopBeforeSend();
    if (beforeSwipe) return beforeSwipe;
    const result = await runInTab(tab.id, swipePage, [direction]).catch((error) => ({ ok: false, uncertain: true, note: errorText(error) }));
    if (!result || typeof result !== "object" || result.ok !== true) {
      const note = String((result && result.note) || "the touch swipe could not be sent");
      return result && result.uncertain === true ? sentUncertain(note, { url: actionUrl(tab) }) : notStarted(note);
    }
    await wait(Math.min(350, Math.max(0, deadline - Date.now())));
    if (Date.now() >= deadline) return sentUncertain("the touch gesture was sent but did not finish before the request deadline", { url: actionUrl(tab) });
    const current = await waitForTab(tab.id, 2000, deadline).catch(() => tab);
    const guarded = await guardAfterNavigation(tab, current);
    if (guarded) return { ...guarded, phase: "committed", uncertain: false };
    const mode = result.mode === "pointer" ? "synthetic pointer events" : "synthetic touch events";
    // The gesture was dispatched, but the page change was not observed: report sent/uncertain
    // without claiming it was observed, so the service treats a blind retry as uncertain.
    return writeResult({
      ok: true,
      url: actionUrl(current, tab.url),
      note: `(swiped ${direction}; ${mode} - page change not confirmed)`,
    }, "sent", true);
  }
  if (action === "press") {
    const key = String(args.key || "Enter");
    const beforePress = stopBeforeSend();
    if (beforePress) return beforePress;
    const result = await runInTab(tab.id, pressPage, [key]);
    if (!result || typeof result !== "object" || result.ok !== true) {
      return sentUncertain(String((result && result.note) || "the key could not be sent"), { url: actionUrl(tab) });
    }
    await wait(Math.min(250, Math.max(0, deadline - Date.now())));
    if (Date.now() >= deadline) return sentUncertain("the key was sent but did not finish before the request deadline", { url: actionUrl(tab) });
    const current = await waitForTab(tab.id, 2000, deadline).catch(() => tab);
    const guarded = await guardAfterNavigation(tab, current);
    if (guarded) return { ...guarded, phase: "committed", uncertain: false };
    return committed({ url: actionUrl(current, tab.url) });
  }
  if (action === "back" || action === "forward") {
    const beforeHistory = stopBeforeSend();
    if (beforeHistory) return beforeHistory;
    if (action === "back") await chrome.tabs.goBack(tab.id);
    else await chrome.tabs.goForward(tab.id);
    const current = await waitForTab(tab.id, 3000).catch(() => tab);
    const guarded = await guardAfterNavigation(tab, current);
    if (guarded) return guarded;
    return { ok: true, url: actionUrl(current, tab.url) };
  }
  if (action === "reload") {
    const beforeReload = stopBeforeSend();
    if (beforeReload) return beforeReload;
    await chrome.tabs.reload(tab.id);
    const current = await waitForTab(tab.id, 5000).catch(() => tab);
    const guarded = await guardAfterNavigation(tab, current);
    if (guarded) return guarded;
    return { ok: true, url: actionUrl(current, tab.url) };
  }
  return { ok: false, note: `unknown action: ${action}` };
}

async function execute(command, session, isCancelled = () => false) {
  const action = command.action;
  const args = command;
  const deadline = Number.isFinite(command.deadline_ms) ? Number(command.deadline_ms) : Date.now() + 30000;
  // Freeze the share generation before any asynchronous step, so a stop that happens while the
  // command is still being read or queued invalidates it (including a queued open).
  const queuedEpoch = shareEpoch;
  const cancelled = () => {
    if (queuedEpoch !== shareEpoch) return true;
    try { return Boolean(isCancelled()); } catch { return false; }
  };
  const cancelledNow = (fallback) => (queuedEpoch !== shareEpoch
    ? queuedCancelled(action, "the shared tab changed while the command was queued; nothing was sent")
    : cancelledResult(action, fallback));
  if (Date.now() >= deadline) {
    return deadlineResult(action, "the request deadline passed before the action started");
  }
  if (cancelled()) {
    return cancelledNow("the request was cancelled before the action started");
  }
  if (action === "open") {
    const existing = await controlledTabIdFor(session, queuedEpoch);
    if (Date.now() >= deadline) return deadlineResult(action, "the request deadline passed before the action was queued");
    if (cancelled()) return cancelledNow("the request was cancelled before the action was queued");
    return tabSerializer.run(existing !== null ? `tab:${existing}` : "open", () => {
      if (Date.now() >= deadline) return deadlineResult(action, "the request deadline passed before the action started");
      if (cancelled()) return cancelledNow("the request was cancelled before the action started");
      return executeOpen(args, session, deadline, cancelled, queuedEpoch);
    });
  }
  if (action === "page_state") {
    // Loading state of the shared tab; no shared tab reads as "nothing open". The extension cannot
    // observe JavaScript dialogs, so it says so explicitly instead of returning a writable state.
    const id = await controlledTabIdFor(session, queuedEpoch);
    if (id === null) return { ok: true, loading: false, dialog: null, dialogSupported: false };
    let before;
    try {
      before = await chrome.tabs.get(id);
    } catch (error) {
      return { ok: false, error: "the shared tab could not be read", note: `the shared tab could not be read: ${errorText(error)}`, dialogSupported: false };
    }
    if (!before) {
      return { ok: false, error: "the shared tab is gone", note: "the shared tab could not be read", dialogSupported: false };
    }
    return tabSerializer.run(`tab:${id}`, async () => {
      if (Date.now() >= deadline) return { ok: false, note: "the request deadline passed before the page state was read", dialogSupported: false };
      if (cancelled()) return { ...cancelledResult("page_state", "the request was cancelled before the page state was read"), dialogSupported: false };
      const verified = await verifyQueuedTab("page_state", before, session, queuedEpoch);
      if (!verified.ok) return { ...verified, dialogSupported: false };
      return { ok: true, loading: verified.tab.status === "loading", dialog: null, dialogSupported: false };
    });
  }
  let tab;
  try {
    tab = await controlledTab(action, session, queuedEpoch);
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    if (WRITE_ACTIONS.has(action)) return notStarted(message);
    throw error;
  }
  if (Date.now() >= deadline) return deadlineResult(action, "the request deadline passed before the action was queued");
  if (cancelled()) return cancelledNow("the request was cancelled before the action was queued");
  return tabSerializer.run(`tab:${tab.id}`, async () => {
    if (Date.now() >= deadline) return deadlineResult(action, "the request deadline passed before the action started");
    if (cancelled()) return cancelledNow("the request was cancelled before the action started");
    const verified = await verifyQueuedTab(action, tab, session, queuedEpoch);
    if (!verified.ok) return verified;
    // verifyQueuedTab awaited a tab read; check the share generation and cancellation once more
    // right before the action starts, so a stop landing during that read cannot be missed.
    if (cancelled()) return cancelledNow("the request was cancelled before the action started");
    return executeOnTab(action, args, verified.tab, session, deadline, cancelled);
  });
}

function resetWorkerIdleTimer() {
  // Invoking a lightweight extension API resets Chromium's 30 s MV3 service worker idle timer.
  if (typeof chrome.runtime.getPlatformInfo === "function") {
    void chrome.runtime.getPlatformInfo().catch(() => {});
  }
}

function ensureHeartbeat() {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    let anyOpen = false;
    for (const entry of connections.values()) {
      if (entry.socketOpen && entry.socket && entry.socket.readyState === WebSocket.OPEN) {
        anyOpen = true;
        try { entry.socket.send(JSON.stringify({ type: "ping" })); } catch { /* closed */ }
      }
    }
    if (anyOpen) resetWorkerIdleTimer();
  }, 20000);
}

function connectSocket(port, token) {
  const existing = connections.get(port);
  if (existing?.socket && existing.socket.readyState === WebSocket.OPEN) return Promise.resolve(true);
  try { existing?.socket?.close(); } catch { /* closed */ }
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/extension`, [`nexon-${chrome.runtime.id}`]);
  const connectionId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `conn-${port}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const state = { port, token, socket: ws, socketOpen: false, connectionId, cancelled: false };
  connections.set(port, state);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 3000);
    ws.onopen = () => {
      ensureHeartbeat();
      ws.send(JSON.stringify({ type: "hello", token }));
    };
    ws.onmessage = (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message?.type === "hello_ack") {
        clearTimeout(timer);
        state.socketOpen = true;
        setLastError("", "");
        resetWorkerIdleTimer();
        notifyPopup();
        finish(true);
        return;
      }
      if (message?.type === "pong") {
        resetWorkerIdleTimer();
        return;
      }
      if (message?.type === "command" && message.command && message.command.id) {
        const commandId = String(message.command.id);
        const record = { cancelled: false };
        pendingCommands.set(commandId, record);
        void (async () => {
          let result;
          // The Nexon session id travels with the command; a command without one falls back to
          // this connection's own id. The pairing token is never a session identifier.
          const session = typeof message.command.session === "string" && message.command.session
            ? message.command.session
            : state.connectionId;
          try {
            result = await execute(message.command, session, () => record.cancelled || state.cancelled || ws.readyState !== WebSocket.OPEN);
          } catch (error) {
            const write = WRITE_ACTIONS.has(message.command.action);
            result = {
              ok: false,
              note: String(error && error.message ? error.message : error),
              ...(write ? { phase: "sent", uncertain: true } : {}),
            };
          }
          try {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "result", id: message.command.id, result }));
            }
          } finally {
            pendingCommands.delete(commandId);
          }
        })();
        return;
      }
      if (message?.type === "cancel") {
        const id = String(message.id || "");
        const record = pendingCommands.get(id);
        if (record) record.cancelled = true;
        return;
      }
      if (message?.type === "error") {
        clearTimeout(timer);
        setLastError("bridge_refused", String(message.note || "bridge rejected this extension"));
        if (connections.get(port) === state) connections.delete(port);
        ws.close();
        notifyPopup();
        finish(false);
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      state.socketOpen = false;
      state.cancelled = true;
      finish(false);
    };
    ws.onclose = () => {
      clearTimeout(timer);
      state.socketOpen = false;
      state.cancelled = true;
      if (connections.get(port) === state) connections.delete(port);
      notifyPopup();
      finish(false);
      if (state.suppressed || startPromise) return;
      if (discoverTimer) clearTimeout(discoverTimer);
      discoverTimer = setTimeout(() => {
        void start().catch((error) => { setLastError(error?.code || "", errorText(error)); });
      }, 2000);
    };
  });
}

function clearPairingRetry(port) {
  const timer = pairingTimers.get(port);
  if (!timer) return;
  clearTimeout(timer);
  pairingTimers.delete(port);
}

function schedulePairingRetry(port) {
  if (pairingTimers.has(port)) return;
  const timer = setTimeout(() => {
    pairingTimers.delete(port);
    void start().catch((error) => { setLastError(error?.code || "", errorText(error)); });
  }, 2000);
  pairingTimers.set(port, timer);
}

async function loadNavigationAllowlist() {
  try {
    const stored = await chrome.storage.local.get(["navigationAllowlist"]);
    if (stored.navigationAllowlist === undefined || stored.navigationAllowlist === null) return;
    if (Array.isArray(stored.navigationAllowlist)) {
      navigationAllowlist = stored.navigationAllowlist.map((item) => String(item));
      return;
    }
    // A value that is not an array is a misconfigured allowlist: fail closed (allow nothing)
    // instead of silently treating it as "no allowlist set".
    navigationAllowlist = [];
  } catch { /* optional setting */ }
}

async function start() {
  if (discoverTimer) {
    clearTimeout(discoverTimer);
    discoverTimer = null;
  }
  if (startPromise) return startPromise;
  startPromise = (async () => {
    notifyPopup();
    await loadNavigationAllowlist();
    await refreshTrackedTabs().catch(() => {});
    let connectedAny = false;
    for (const entry of connections.values()) {
      if (entry?.socketOpen && entry.socket?.readyState === WebSocket.OPEN) connectedAny = true;
    }
    const ports = await discoverPorts();
    if (ports.length === 0 && !connectedAny) {
      const err = bridgeError("app_not_running", "Nexon desktop app is not running");
      setLastError(err.code, err.message);
      throw err;
    }
    let attemptError = null;
    for (const port of ports) {
      const existing = connections.get(port);
      if (existing?.socketOpen && existing.socket?.readyState === WebSocket.OPEN) {
        connectedAny = true;
        clearPairingRetry(port);
        continue;
      }
      try {
        await registerPort(port);
        connectedAny = true;
        clearPairingRetry(port);
      } catch (error) {
        attemptError = error;
        setLastError(error?.code || "", errorText(error));
        const code = error?.code || "";
        if (code === "pairing_required" || code === "pairing_pending") schedulePairingRetry(port);
      }
    }
    if (!connectedAny) {
      const code = attemptError?.code || lastErrorCode || "bridge_refused";
      const message = attemptError ? errorText(attemptError) : (lastError || "Nexon bridge refused this extension");
      setLastError(code, message);
      throw bridgeError(code, message);
    }
    setLastError("", "");
    return true;
  })().finally(() => {
    startPromise = null;
    notifyPopup();
  });
  return startPromise;
}

chrome.runtime.onInstalled.addListener(() => { void start().catch((error) => { setLastError(error?.code || "", errorText(error)); }); });
chrome.runtime.onStartup.addListener(() => { void start().catch((error) => { setLastError(error?.code || "", errorText(error)); }); });
// Backup wake-up every 30s (Chrome minimum MV3 alarm period) if the worker suspends.
try {
  chrome.alarms.create("nexon-keepalive", { periodInMinutes: 0.5 });
} catch {
  chrome.alarms.create("nexon-keepalive", { periodInMinutes: 1 });
}
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "nexon-keepalive") return;
  for (const entry of connections.values()) {
    if (entry.socketOpen && entry.socket && entry.socket.readyState === WebSocket.OPEN) {
      try { entry.socket.send(JSON.stringify({ type: "ping" })); } catch { /* closed */ }
    }
  }
  resetWorkerIdleTimer();
  void start().catch((error) => { setLastError(error?.code || "", errorText(error)); });
});
chrome.tabs.onActivated.addListener(() => {
  if (connections.size === 0 && !startPromise) void start().catch(() => {});
});
chrome.windows?.onFocusChanged?.addListener(() => {
  if (connections.size === 0 && !startPromise) void start().catch(() => {});
});
void start().catch((error) => { setLastError(error?.code || "", errorText(error)); });

chrome.tabs.onRemoved.addListener(async (tabId) => {
  for (const [session, bound] of [...sessionTabs.entries()]) {
    if (bound === tabId) sessionTabs.delete(session);
  }
  untrackTab(tabId);
  blockedNavigations.delete(tabId);
  guardBlankUntil.delete(tabId);
  const current = await controlledTabId();
  if (current === tabId) {
    await chrome.storage.local.remove("controlledTabId");
    notifyPopup();
  }
});
chrome.tabs.onUpdated?.addListener(async (tabId, changeInfo) => {
  // Backup boundary: onUpdated runs after a navigation commits, so it cannot stop the request
  // itself, but it still sends a tracked tab back to about:blank if onBeforeNavigate was missed.
  if (changeInfo.url && trackedTabIds.has(tabId)) {
    const blankUntil = guardBlankUntil.get(tabId);
    if (blankUntil && blankUntil <= Date.now()) guardBlankUntil.delete(tabId);
    if (changeInfo.url === "about:blank" && blankUntil && blankUntil > Date.now()) {
      // The guard itself sent this tab to about:blank: that is not another refused navigation and
      // must not overwrite the reason the action reports or trigger another redirect.
      guardBlankUntil.delete(tabId);
    } else {
      if (blankUntil) guardBlankUntil.delete(tabId);
      const decision = navigationDecision(changeInfo.url);
      if (!decision.allowed) guardTabToBlank(tabId, decision);
    }
  }
  if (!changeInfo.title && !changeInfo.url) return;
  const current = await controlledTabId();
  if (current === tabId) notifyPopup();
});

// Any navigation in a tab this extension drives is held to the same rule as the actions: a click,
// a script, an iframe or a history step can start one the action itself never saw. The refused
// navigation is stopped and its reason kept for the action that caused it.
//
// MV3 cannot block a request (blocking webRequest is unavailable) and webNavigation fires before
// the request starts but asynchronously; the best available boundary is to decide synchronously
// from the in-memory tracked tab set and immediately send the tab to about:blank. A subframe is
// held the same way (the whole tab goes to about:blank) because the frame's own request would
// otherwise reach this machine or a metadata service. A name that resolves into a private range
// (DNS rebinding) and a request started before the update lands remain outside what the extension
// can guarantee; the service resolves model-requested opens before navigation and the desktop
// bridge holds the same host rules.
chrome.webNavigation?.onBeforeNavigate?.addListener((details) => {
  if (!details) return;
  const url = String(details.url || "");
  if (!url || /^about:|^chrome-extension:|^edge-extension:/i.test(url)) return;
  // Only tabs this extension drives are held; the person's other tabs are not touched.
  if (!trackedTabIds.has(details.tabId)) return;
  const decision = navigationDecision(url);
  if (decision.allowed) return;
  guardTabToBlank(details.tabId, decision);
});
void refreshTrackedTabs().catch(() => {});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === "status") {
      let tab = null;
      const id = await controlledTabId();
      if (id !== null) {
        tab = await chrome.tabs.get(id).catch(() => null);
        if (!tab) await chrome.storage.local.remove("controlledTabId");
      }
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
      const activePorts = [...connections.values()].filter((c) => c.socketOpen).map((c) => c.port);
      sendResponse({
        connected: activePorts.length > 0,
        connecting: Boolean(startPromise),
        port: activePorts[0] ?? null,
        ports: activePorts,
        browser: browserName,
        controlledTab: tab ? { id: tab.id, title: tab.title, url: tab.url } : null,
        activeTab: active && Number.isInteger(active.id)
          ? { id: active.id, shareable: isShareableUrl(active.url) }
          : null,
        error: lastError,
        errorCode: lastErrorCode,
        pairingCode: [...pairingCodes.values()].find((code) => typeof code === "string" && code) || "",
      });
      return;
    }
    if (message?.type === "share") {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!active || !Number.isInteger(active.id)) {
        sendResponse({ ok: false, errorCode: "no_active_tab", note: "no active tab" });
        return;
      }
      if (!isShareableUrl(active.url)) {
        sendResponse({ ok: false, errorCode: "restricted_tab", note: "browser internal pages cannot be shared" });
        return;
      }
      // The newly shared tab is the one the guard holds; the previously shared tab is released
      // (still tracked while other sessions are bound to it).
      for (const id of [...trackedTabIds]) {
        if (id !== active.id && ![...sessionTabs.values()].includes(id)) untrackTab(id);
      }
      await setControlledTab(active.id);
      trackTab(active.id);
      notifyPopup();
      sendResponse({ ok: true, tab: { id: active.id, title: active.title, url: active.url } });
      return;
    }
    if (message?.type === "stop") {
      shareEpoch += 1;
      await chrome.storage.local.remove("controlledTabId");
      sessionTabs.clear();
      trackedTabIds.clear();
      guardBlankUntil.clear();
      notifyPopup();
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "reconnect") {
      if (startPromise) { try { await startPromise; } catch { /* settled */ } }
      for (const entry of connections.values()) {
        entry.suppressed = true;
        try { entry.socket?.close(); } catch { /* closed */ }
      }
      connections.clear();
      try {
        await start();
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, errorCode: error?.code || lastErrorCode || "", note: errorText(error) });
      }
      return;
    }
    sendResponse({ ok: false, note: "unknown message" });
  })().catch((error) => sendResponse({ ok: false, errorCode: error?.code || "", note: errorText(error) }));
  return true;
});
