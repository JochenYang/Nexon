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
let browserName = navigator.userAgent.includes("Edg/") ? "edge" : "chrome";
let discoverTimer = null;
let heartbeatTimer = null;
let startPromise = null;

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

async function registerPort(port) {
  const response = await fetch(`http://127.0.0.1:${port}/api/extension/hello`, {
    method: "POST",
    headers: { "content-type": "application/json", [EXT_HEADER]: chrome.runtime.id },
    body: JSON.stringify({ browser: browserName, version: chrome.runtime.getManifest().version }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw bridgeError("bridge_refused", `HTTP ${response.status}`);
  const data = await response.json();
  const token = String(data.token || "");
  if (!token) throw bridgeError("no_token", "Nexon bridge returned no session token");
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

async function controlledTab(action) {
  const id = await controlledTabId();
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
    if (action === "open") return null;
    throw new Error("the shared tab was closed; open a page from Nexon or share another tab");
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForTab(tabId, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete") return tab;
    } catch { /* tab may be gone */ }
    await wait(150);
  }
  return await chrome.tabs.get(tabId).catch(() => null);
}

async function runInTab(tabId, func, args = [], world = "MAIN") {
  const results = await chrome.scripting.executeScript({ target: { tabId }, func, args, world });
  return results?.[0]?.result;
}

const readPage = (offset) => {
  const full = String(document.body ? document.body.innerText : "");
  const visible = (el) => {
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const labelOf = (el) => {
    const own = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || "").trim();
    if (own) return own;
    if (el.id) {
      const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lab) return String(lab.innerText || "").trim();
    }
    const wrap = el.closest("label");
    return wrap ? String(wrap.innerText || "").trim() : "";
  };
  const inputs = [];
  const seenIn = new Set();
  for (const el of document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]),textarea,[contenteditable="true"],[role="textbox"],[role="searchbox"]')) {
    if (!visible(el)) continue;
    const name = (labelOf(el) || el.getAttribute("name") || el.getAttribute("type") || "text field").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!seenIn.has(name)) { seenIn.add(name); inputs.push(name); }
    if (inputs.length >= 12) break;
  }
  const clickables = [];
  const seenClick = new Set();
  for (const el of document.querySelectorAll('a,button,[role="button"],[role="link"],[role="tab"],[role="menuitem"],input[type="submit"],input[type="button"],summary')) {
    if (!visible(el)) continue;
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

const typePage = (value, label) => {
  const wanted = String(label || "").trim().toLowerCase();
  const normText = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const fields = Array.from(document.querySelectorAll('input:not([type]),input[type=text],input[type=search],input[type=email],input[type=url],input[type=tel],input[type=password],input[type=number],textarea,[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"],[role="textbox"],[role="searchbox"]')).filter((el) => {
    if (el.disabled || el.readOnly || el.getAttribute("aria-disabled") === "true") return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  });
  const nameOf = (el) => {
    const own = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || "").trim();
    if (own) return own;
    if (el.id) {
      const elLabel = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (elLabel) return String(elLabel.innerText || "").trim();
    }
    const wrap = el.closest("label");
    return wrap ? String(wrap.innerText || "").trim() : "";
  };
  let field = null;
  if (wanted) {
    field = fields.find((el) => nameOf(el).toLowerCase().includes(wanted)) || null;
    if (!field) return { ok: false, note: "no text field is named that" };
  } else {
    const active = document.activeElement;
    field = (active && fields.includes(active) ? active : fields[0]) || null;
  }
  if (!field) return { ok: false, note: "no text field is visible" };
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
      return { ok: false, note: "the rich text editor did not accept the text" };
    }
  } else {
    const proto = field.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(field, value); else field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
    if (field.value !== value && !(field.type === "number" && field.value !== "")) {
      return { ok: false, note: "the field did not take the text" };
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
const pressPage = NexonTouch.pressPage;
const swipePage = NexonTouch.swipePage;

function actionUrl(tab, fallback) {
  return String((tab && tab.url) || fallback || "").slice(0, 300);
}

async function execute(command) {
  const action = command.action;
  const args = command;
  if (action === "open") {
    let tab = await controlledTab("open");
    const beforeUrl = tab ? String(tab.url || "") : "";
    if (tab && Number.isInteger(tab.id)) {
      try {
        tab = await chrome.tabs.update(tab.id, { url: args.url, active: true });
      } catch {
        tab = null;
      }
    }
    if (!tab || !Number.isInteger(tab.id)) {
      try {
        tab = await chrome.tabs.create({ url: args.url, active: true });
      } catch {
        const win = await chrome.windows.create({ url: args.url, focused: true });
        tab = win?.tabs?.[0] || null;
      }
    }
    if (!tab || !Number.isInteger(tab.id)) throw new Error("failed to create a Chrome/Edge tab");
    if (Number.isInteger(tab.windowId) && chrome.windows?.get && chrome.windows?.update) {
      const win = await chrome.windows.get(tab.windowId).catch(() => null);
      if (win && win.state === "minimized") {
        await chrome.windows.update(tab.windowId, { state: "normal", focused: true }).catch(() => {});
      } else {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
    }
    await setControlledTab(tab.id);
    // Give Chrome a short window to commit the new URL so we don't report the previous page's URL
    // back to the model and cause duplicate `open` calls.
    for (let i = 0; i < 15; i += 1) {
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (current) {
        tab = current;
        if (current.url && current.url !== beforeUrl && current.url !== "about:blank") break;
        if (current.status === "complete" && current.url !== beforeUrl) break;
      }
      await wait(100);
    }
    const reportedUrl = tab.url && tab.url !== beforeUrl ? tab.url : args.url;
    const reportedTitle = tab.url && tab.url !== beforeUrl ? String(tab.title || "") : "";
    return { ok: true, url: String(reportedUrl || "").slice(0, 300), title: reportedTitle.slice(0, 300) };
  }
  if (action === "stop") {
    const tab = await controlledTab();
    await runInTab(tab.id, () => window.stop());
    return { ok: true, url: actionUrl(tab) };
  }
  const tab = await controlledTab();
  if (action === "read") {
    const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    const data = await runInTab(tab.id, readPage, [offset]);
    return {
      ok: true,
      url: String(data?.url || actionUrl(tab)).slice(0, 300),
      title: String(data?.title || "").slice(0, 300),
      text: String(data?.text || ""),
      total: Number.isFinite(data?.total) ? Number(data.total) : undefined,
      controls: data?.controls,
    };
  }
  if (action === "screenshot") {
    await chrome.tabs.update(tab.id, { active: true });
    await wait(200);
    const image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 82 });
    const current = await chrome.tabs.get(tab.id).catch(() => tab);
    return { ok: true, url: actionUrl(current, tab.url), title: String((current && current.title) || "").slice(0, 300), image };
  }
  if (action === "wait") {
    const wanted = typeof args.text === "string" ? args.text.trim() : "";
    const explicitTimeout = typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms);
    const timeoutMs = explicitTimeout ? Math.max(200, Math.min(10000, Math.round(args.timeout_ms))) : (wanted ? 5000 : 1000);
    const deadline = Date.now() + timeoutMs;
    if (wanted) {
      while (Date.now() < deadline) {
        const found = await runInTab(tab.id, (text) => String(document.body ? document.body.innerText : "").includes(text), [wanted]).catch(() => false);
        if (found) return { ok: true, url: actionUrl(tab) };
        await wait(150);
      }
      return { ok: false, note: `text did not appear within ${timeoutMs} ms` };
    }
    if (explicitTimeout) {
      // Honor explicit wait durations even when the main document status is already "complete"
      // (SPAs, video playback, delayed client rendering).
      await wait(timeoutMs);
      const current = await chrome.tabs.get(tab.id).catch(() => tab);
      return { ok: true, url: actionUrl(current, tab.url) };
    }
    while (Date.now() < deadline) {
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (current && current.status === "complete" && deadline - Date.now() <= timeoutMs - 200) return { ok: true, url: actionUrl(current) };
      await wait(150);
    }
    return { ok: true, url: actionUrl(tab) };
  }
  if (action === "click") {
    const text = typeof args.text === "string" ? args.text.slice(0, 500) : "";
    if (!text.trim()) return { ok: false, note: "no text was given to click" };
    const result = await runInTab(tab.id, clickPage, [text]);
    if (!result || result.ok !== true) return { ok: false, note: String((result && result.note) || "nothing clickable says that") };
    await wait(250);
    const current = await waitForTab(tab.id, 2000).catch(() => tab);
    return { ok: true, url: actionUrl(current, tab.url) };
  }
  if (action === "type") {
    const value = typeof args.text === "string" ? args.text : "";
    if (!value) return { ok: false, note: "no text was given to type" };
    const label = typeof args.label === "string" ? args.label.slice(0, 300) : "";
    const result = await runInTab(tab.id, typePage, [value, label]);
    if (!result || result.ok !== true) return { ok: false, note: String((result && result.note) || "no text field is visible") };
    return { ok: true, url: actionUrl(tab), note: label ? "" : "into the field in focus" };
  }
  if (action === "scroll") {
    const direction = typeof args.direction === "string" ? args.direction : "down";
    const pos = await runInTab(tab.id, scrollPage, [direction]);
    const note = pos && typeof pos.y === "number" ? `(scroll ${pos.y}/${pos.max}px)` : "";
    return { ok: true, url: actionUrl(tab), note };
  }
  if (action === "swipe") {
    const direction = ["left", "right", "up", "down"].includes(String(args.direction))
      ? String(args.direction)
      : "left";
    const result = await runInTab(tab.id, swipePage, [direction]).catch((error) => ({ ok: false, note: errorText(error) }));
    if (!result || typeof result !== "object" || result.ok !== true) {
      return {
        ok: false,
        ...(result && result.uncertain === true ? { uncertain: true } : {}),
        note: String((result && result.note) || "the touch swipe could not be sent"),
      };
    }
    await wait(350);
    const current = await waitForTab(tab.id, 2000).catch(() => tab);
    const mode = result.mode === "pointer" ? "synthetic pointer events" : "synthetic touch events";
    return {
      ok: true,
      url: actionUrl(current, tab.url),
      note: `(swiped ${direction}; ${mode} - page change not confirmed)`,
    };
  }
  if (action === "press") {
    const key = String(args.key || "Enter");
    const result = await runInTab(tab.id, pressPage, [key]);
    if (!result || typeof result !== "object" || result.ok !== true) {
      return { ok: false, note: String((result && result.note) || "the key could not be sent") };
    }
    await wait(250);
    const current = await waitForTab(tab.id, 2000).catch(() => tab);
    return { ok: true, url: actionUrl(current, tab.url) };
  }
  if (action === "back" || action === "forward") {
    if (action === "back") await chrome.tabs.goBack(tab.id);
    else await chrome.tabs.goForward(tab.id);
    const current = await waitForTab(tab.id, 3000).catch(() => tab);
    return { ok: true, url: actionUrl(current, tab.url) };
  }
  if (action === "reload") {
    await chrome.tabs.reload(tab.id);
    const current = await waitForTab(tab.id, 5000).catch(() => tab);
    return { ok: true, url: actionUrl(current, tab.url) };
  }
  return { ok: false, note: `unknown action: ${action}` };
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
  const state = { port, token, socket: ws, socketOpen: false };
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
        void (async () => {
          let result;
          try {
            result = await execute(message.command);
          } catch (error) {
            result = { ok: false, note: String(error && error.message ? error.message : error) };
          }
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "result", id: message.command.id, result }));
          }
        })();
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
      finish(false);
    };
    ws.onclose = () => {
      clearTimeout(timer);
      state.socketOpen = false;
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

async function start() {
  if (discoverTimer) {
    clearTimeout(discoverTimer);
    discoverTimer = null;
  }
  if (startPromise) return startPromise;
  startPromise = (async () => {
    notifyPopup();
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
      if (existing?.socketOpen && existing.socket?.readyState === WebSocket.OPEN) { connectedAny = true; continue; }
      try {
        await registerPort(port);
        connectedAny = true;
      } catch (error) {
        attemptError = error;
        setLastError(error?.code || "", errorText(error));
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
  const current = await controlledTabId();
  if (current === tabId) {
    await chrome.storage.local.remove("controlledTabId");
    notifyPopup();
  }
});
chrome.tabs.onUpdated?.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.title && !changeInfo.url) return;
  const current = await controlledTabId();
  if (current === tabId) notifyPopup();
});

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
      await setControlledTab(active.id);
      notifyPopup();
      sendResponse({ ok: true, tab: { id: active.id, title: active.title, url: active.url } });
      return;
    }
    if (message?.type === "stop") {
      await chrome.storage.local.remove("controlledTabId");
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
