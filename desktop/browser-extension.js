// Optional Chrome / Edge extension bridge. Nothing here runs or writes anything until the person
// installs the extension from Settings; the extension itself connects back over loopback only.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

// The extension connects over WebSocket on the same loopback port as its HTTP ping. The wire is
// plain JSON: { type: "hello", token } then { type: "command", command } / { type: "result", id, result }.
// A small RFC6455 implementation keeps us off a dependency the desktop build does not have.
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function wsAccept(key) {
  return crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
}

function wsParse(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (cursor + 2 > buffer.length) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (cursor + 8 > buffer.length) break;
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskOffset = cursor;
    if (masked) cursor += 4;
    if (cursor + length > buffer.length) break;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
    if (masked) {
      const mask = buffer.subarray(maskOffset, maskOffset + 4);
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    }
    messages.push({ fin, opcode, payload });
    offset = cursor + length;
  }
  return { messages, rest: buffer.subarray(offset) };
}

function wsFrame(opcode, payload, mask) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const length = data.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, mask ? 0x80 | length : length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = mask ? 0x80 | 126 : 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = mask ? 0x80 | 127 : 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  if (!mask) return Buffer.concat([header, data]);
  const masked = Buffer.from(data);
  for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

const EXTENSION_ID = "efebnhhhiodmhcchalbfmfjcfgaecdlc";
const EXTENSION_HEADER = "x-nexon-extension";
const TOKEN_HEADER = "x-nexon-token";
const PORT_START = Number(process.env.NEXON_EXTENSION_PORT) || 47921;
const PORT_COUNT = 40;
const COMMAND_TIMEOUT_MS = 30000;
/** A client that has not polled for this long is treated as disconnected (browser closed/reloaded). */
const ACTIVE_MS = 6000;

const BROWSERS = {
  chrome: { id: "chrome", name: "Chrome" },
  edge: { id: "edge", name: "Edge" },
};

/** The extension version that first handles swipe correctly (0.3.0 was never shipped). */
const MIN_TOUCH_VERSION = [0, 3, 1];

function extensionVersion(version) {
  const parts = String(version || "").split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length === 0 || parts.some((part) => !Number.isFinite(part))) return [0, 0, 0];
  while (parts.length < 3) parts.push(0);
  return parts.slice(0, 3);
}

function versionAtLeast(version, minimum) {
  const have = extensionVersion(version);
  for (let index = 0; index < minimum.length; index += 1) {
    if (have[index] !== minimum[index]) return have[index] > minimum[index];
  }
  return true;
}

function extensionSourceDir() {
  const local = path.join(__dirname, "extension");
  if (fs.existsSync(path.join(local, "manifest.json"))) return local;
  const packaged = path.join(process.resourcesPath || "", "extension");
  return fs.existsSync(path.join(packaged, "manifest.json")) ? packaged : local;
}

function installedDir(userData, browser) {
  return path.join(userData, "browser-extension", browser);
}

function candidatePaths(browser) {
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    if (browser === "chrome") {
      return [
        path.join(process.env.PROGRAMFILES || "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
        path.join(process.env["PROGRAMFILES(X86)"] || "C:/Program Files (x86)", "Google/Chrome/Application/chrome.exe"),
        path.join(local, "Google/Chrome/Application/chrome.exe"),
      ];
    }
    return [
      path.join(process.env["PROGRAMFILES(X86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
      path.join(process.env.PROGRAMFILES || "C:/Program Files", "Microsoft/Edge/Application/msedge.exe"),
      path.join(local, "Microsoft/Edge/Application/msedge.exe"),
    ];
  }
  if (process.platform === "darwin") {
    return browser === "chrome"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
      : ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"];
  }
  return browser === "chrome" ? ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"] : ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"];
}

function browserExecutable(browser) {
  for (const file of candidatePaths(browser)) {
    try { if (fs.existsSync(file)) return file; } catch { /* keep looking */ }
  }
  return null;
}

function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(source, target);
    // Read and write rather than copyFile: the source can live inside the packaged asar archive.
    else fs.writeFileSync(target, fs.readFileSync(source));
  }
}

function browserState(userData, browser) {
  const exe = browserExecutable(browser);
  const installed = path.join(userData, "browser-extension", browser);
  return {
    id: browser,
    name: BROWSERS[browser].name,
    installed: Boolean(exe),
    executable: exe || "",
    extensionInstalled: fs.existsSync(path.join(installed, "manifest.json")),
    extensionPath: installed,
  };
}

/**
 * Start the loopback bridge the extension talks to. The extension knows a fixed port range and
 * probes `/api/extension/ping`; the first free port wins. A running desktop app owns one server.
 */
function createExtensionBridge({ userData, onChange = () => {}, log = () => {} }) {
  let server = null;
  let port = 0;
  const clients = new Map();
  const sockets = new Map();
  const queue = [];
  const pending = new Map();

  const notify = () => { try { onChange(status()); } catch { /* listener */ } };

  const prune = () => {
    const cutoff = Date.now() - ACTIVE_MS;
    for (const [token, client] of [...clients.entries()]) {
      const sock = sockets.get(token);
      if (sock && !sock.destroyed && sock.writable) {
        client.lastSeen = Date.now();
        continue;
      }
      if (client.lastSeen < cutoff) {
        clients.delete(token);
        sockets.delete(token);
      }
    }
  };
  const isLiveSocket = (token) => {
    const sock = sockets.get(token);
    return Boolean(sock && !sock.destroyed && sock.writable);
  };
  const activeClient = (browser) => {
    prune();
    const matches = (client) => !browser || browser === "auto" || client.browser === browser;
    for (const [token, client] of clients.entries()) {
      if (matches(client) && isLiveSocket(token)) return client;
    }
    return [...clients.values()].find(matches) || null;
  };

  function status() {
    const rows = Object.keys(BROWSERS).map((id) => {
      const row = browserState(userData, id);
      const client = activeClient(id);
      return { ...row, connected: Boolean(client), version: client?.version || "", connectedAt: client?.connectedAt || 0 };
    });
    return { port, extensionId: EXTENSION_ID, source: extensionSourceDir(), browsers: rows };
  }

  function nextCommandFor(browser) {
    const index = queue.findIndex((item) => !item.target || item.target === "auto" || item.target === browser);
    return index >= 0 ? queue.splice(index, 1)[0] : null;
  }

  function deliver() {
    for (const [token, client] of clients.entries()) {
      const socket = sockets.get(token);
      if (!socket || socket.destroyed || !socket.writable) continue;
      while (true) {
        const command = nextCommandFor(client.browser);
        if (!command) break;
        try { socket.write(wsFrame(1, JSON.stringify({ type: "command", command }))); } catch { break; }
      }
    }
  }

  function readJson(req, limit = 65536) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > limit) { reject(new Error("body too large")); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on("end", () => {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); }
        catch (error) { reject(error); }
      });
      req.on("error", reject);
    });
  }

  function reply(res, statusCode, body) {
    if (res.writableEnded) return;
    if (statusCode === 204) { res.writeHead(204); res.end(); return; }
    res.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  }

  async function handle(req, res) {
    const route = req.url?.split("?")[0] || "";
    if (route === "/api/extension/ping" && req.method === "GET") {
      // A foreign service on one of our probe ports must never look like ours: the extension and
      // a stale port record both check this exact body shape before talking further.
      return reply(res, 200, { app: "nexon", version: 1, pid: process.pid });
    }
    if (route === "/api/extension/hello" && req.method === "POST") {
      if (String(req.headers[EXTENSION_HEADER] || "") !== EXTENSION_ID) return reply(res, 403, { ok: false });
      let body = {};
      try { body = await readJson(req); } catch { return reply(res, 400, { ok: false }); }
      const browser = body.browser === "edge" ? "edge" : body.browser === "chrome" ? "chrome" : "";
      if (!browser) return reply(res, 400, { ok: false });
      // A reloaded extension registers again; the previous token for the same browser is retired.
      for (const [oldToken, client] of [...clients.entries()]) {
        if (client.browser === browser) {
          clients.delete(oldToken);
          const oldSocket = sockets.get(oldToken);
          if (oldSocket) {
            sockets.delete(oldToken);
            try { oldSocket.destroy(); } catch { /* closed */ }
          }
        }
      }
      const token = crypto.randomBytes(24).toString("hex");
      clients.set(token, { browser, version: String(body.version || ""), connectedAt: Date.now(), lastSeen: Date.now() });
      notify();
      return reply(res, 200, { ok: true, token, extensionId: EXTENSION_ID });
    }
    return reply(res, 404, { ok: false });
  }

  function attachWebSocket(req, socket) {
    socket.setTimeout(0);
    socket.setNoDelay(true);
    const key = req.headers["sec-websocket-key"];
    if (!key) { socket.destroy(); return; }
    // The browser WebSocket API cannot set custom headers, so the extension identifies itself
    // through the subprotocol it selects; the token in the first `hello` frame is what actually
    // authorises commands (issued only to a caller with the fixed extension header).
    const protocols = String(req.headers["sec-websocket-protocol"] || "").split(",").map((part) => part.trim()).filter(Boolean);
    const claimed = protocols.find((part) => part === `nexon-${EXTENSION_ID}`);
    if (!claimed) { socket.destroy(); return; }
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
      + `Sec-WebSocket-Accept: ${wsAccept(String(key))}\r\n`
      + `Sec-WebSocket-Protocol: ${claimed}\r\n`
      + "\r\n");
    let token = null;
    let buffer = Buffer.alloc(0);
    let fragmented = null;
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const { messages, rest } = wsParse(buffer);
      buffer = rest;
      for (const { fin, opcode, payload } of messages) {
        if (opcode === 8) { socket.end(); return; }
        if (opcode === 9) { socket.write(wsFrame(10, payload)); continue; }
        if (opcode === 10) {
          if (token && clients.has(token)) clients.get(token).lastSeen = Date.now();
          continue;
        }
        let fullPayload = null;
        if (opcode === 1) {
          if (fin) {
            fullPayload = payload;
          } else {
            fragmented = [payload];
            continue;
          }
        } else if (opcode === 0 && fragmented) {
          fragmented.push(payload);
          if (!fin) continue;
          fullPayload = Buffer.concat(fragmented);
          fragmented = null;
        } else {
          continue;
        }
        let message;
        try { message = JSON.parse(fullPayload.toString("utf8")); } catch { continue; }
        if (message?.type === "hello" && token === null) {
          const claimed = String(message.token || "");
          if (!clients.has(claimed)) { socket.write(wsFrame(1, JSON.stringify({ type: "error", note: "unknown token" }))); socket.end(); return; }
          token = claimed;
          clients.get(token).lastSeen = Date.now();
          sockets.set(token, socket);
          log(`browser extension ws connected (${clients.get(token)?.browser || "unknown"})`);
          try { socket.write(wsFrame(1, JSON.stringify({ type: "hello_ack", browser: clients.get(token)?.browser || "" }))); } catch { /* closed */ }
          notify();
          deliver();
          continue;
        }
        if (!token) continue;
        if (clients.has(token)) clients.get(token).lastSeen = Date.now();
        if (message?.type === "ping") {
          try { socket.write(wsFrame(1, JSON.stringify({ type: "pong" }))); } catch { /* closed */ }
          continue;
        }
        if (message?.type === "result") {
          const entry = pending.get(String(message.id || ""));
          if (!entry) continue;
          pending.delete(String(message.id));
          clearTimeout(entry.timer);
          entry.resolve(message.result && typeof message.result === "object" ? message.result : { ok: false, note: "empty result" });
        }
      }
    });
    const dropSocket = () => {
      if (!token) return;
      if (sockets.get(token) === socket) {
        sockets.delete(token);
        clients.delete(token);
        notify();
      }
    };
    socket.on("close", dropSocket);
    socket.on("error", dropSocket);
  }

  async function portTaken(candidate) {
    // A port that answers our own ping with our own shape is a leftover of a crashed run, not a
    // live bridge: killing the process that records it is another app's job, not ours, but it is
    // no reason to move on either. Anything else on the port means it is not ours.
    try {
      const res = await fetch(`http://127.0.0.1:${candidate}/api/extension/ping`, { signal: AbortSignal.timeout(300) });
      if (res.status === 404) return true; // some other app's listener
      const body = await res.json().catch(() => null);
      if (body && body.app === "nexon" && body.version === 1) return true;
    } catch { /* no listener: the port is free */ }
    return false;
  }

  async function listen(attempt = 0) {
    if (attempt >= PORT_COUNT) {
      log("no free loopback port for the browser extension bridge");
      return false;
    }
    const candidate = PORT_START + attempt;
    if (await portTaken(candidate)) {
      log(`browser extension bridge: 127.0.0.1:${candidate} is already in use by another app, skipping`);
      return listen(attempt + 1);
    }
    return new Promise((resolve) => {
      const candidateServer = http.createServer((req, res) => {
        req.on("error", () => { if (!res.writableEnded) res.destroy(); });
        void handle(req, res).catch((error) => reply(res, 500, { ok: false, note: String(error?.message || error) }));
      });
      candidateServer.on("upgrade", (req, socket) => attachWebSocket(req, socket));
      candidateServer.once("error", () => {
        try { candidateServer.close(); } catch { /* not listening */ }
        resolve(listen(attempt + 1));
      });
      candidateServer.listen(candidate, "127.0.0.1", () => {
        server = candidateServer;
        port = candidate;
        server.requestTimeout = 40000;
        server.headersTimeout = 10000;
        server.on("close", () => { if (server === candidateServer) { server = null; port = 0; } });
        notify();
        resolve(true);
      });
    });
  }

  function request(action, target) {
    if (!server) return Promise.resolve({ ok: false, note: "the browser extension bridge is not running" });
    // A command targets a browser family or any active/connected extension.
    const client = activeClient(target);
    if (!client) {
      return Promise.resolve({
        ok: false,
        note: target === "chrome" || target === "edge"
          ? `no ${target} extension is connected`
          : "no browser extension is connected",
      });
    }
    // The copied extension folder is synced at start, but a browser keeps the old service worker
    // until the person reloads the extension. Say so instead of sending a command it cannot handle.
    if (action.action === "swipe" && !versionAtLeast(client.version, MIN_TOUCH_VERSION)) {
      return Promise.resolve({
        ok: false,
        note: `the ${client.browser} extension is version ${client.version || "unknown"}; reload the unpacked extension on the browser's extensions page so swipe uses the current build`,
      });
    }
    const id = crypto.randomUUID();
    const chosenTarget = target === "chrome" || target === "edge" ? target : undefined;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const at = queue.findIndex((item) => item.id === id);
        if (at >= 0) queue.splice(at, 1);
        log(`browser extension request timed out (${action.action}, clients=${clients.size}, sockets=${sockets.size})`);
        resolve({ ok: false, note: "the browser extension did not answer in time; check that the browser window and Nexon extension are still open" });
      }, COMMAND_TIMEOUT_MS);
      pending.set(id, { resolve, timer });
      queue.push({ id, ...action, target: chosenTarget });
      deliver();
    });
  }

  function install(browser) {
    if (!BROWSERS[browser]) return { ok: false, note: "unknown browser" };
    const exe = browserExecutable(browser);
    if (!exe) return { ok: false, note: `${BROWSERS[browser].name} is not installed on this computer` };
    const source = extensionSourceDir();
    if (!fs.existsSync(path.join(source, "manifest.json"))) return { ok: false, note: "the extension files are missing from this Nexon build" };
    const target = installedDir(userData, browser);
    try {
      fs.rmSync(target, { recursive: true, force: true });
      copyTree(source, target);
    } catch (error) {
      return { ok: false, note: `could not copy the extension files: ${error?.message || error}` };
    }
    // Loading an unpacked extension must be a one-time step in the browser's own extensions page:
    // the temporary --load-extension flag disappears on restart, and Chrome ignores it outright.
    // Opening the page reuses an already running browser; nothing is written to its profile.
    const page = browser === "chrome" ? "chrome://extensions/" : "edge://extensions/";
    try {
      const child = spawn(exe, [page], { detached: true, stdio: "ignore", windowsHide: false });
      child.unref();
    } catch { /* the guide and path still let the person install by hand */ }
    notify();
    return { ok: true, browser, path: target, extensionId: EXTENSION_ID, source, guide: "extensions" };
  }

  function uninstall(browser) {
    if (!BROWSERS[browser]) return { ok: false, note: "unknown browser" };
    for (const [token, client] of [...clients.entries()]) {
      if (client.browser === browser) {
        clients.delete(token);
        const socket = sockets.get(token);
        if (socket) {
          sockets.delete(token);
          try { socket.destroy(); } catch { /* closed */ }
        }
      }
    }
    const target = installedDir(userData, browser);
    try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* already gone */ }
    notify();
    return { ok: true, browser };
  }

  function openExtensionsPage(browser) {
    if (!BROWSERS[browser]) return { ok: false, note: "unknown browser" };
    const exe = browserExecutable(browser);
    if (!exe) return { ok: false, note: `${BROWSERS[browser].name} is not installed on this computer` };
    const page = browser === "chrome" ? "chrome://extensions/" : "edge://extensions/";
    try {
      const child = spawn(exe, [page], { detached: true, stdio: "ignore", windowsHide: false });
      child.unref();
      return { ok: true };
    } catch (error) {
      return { ok: false, note: String(error?.message || error) };
    }
  }

  /** Keep previously copied extension folders in step with this build's extension version. A
   * folder whose manifest carries the same version is left alone, and a different one is replaced
   * via a temporary swap so a running browser never sees a half-written extension. */
  function syncInstalled() {
    const source = extensionSourceDir();
    if (!fs.existsSync(path.join(source, "manifest.json"))) return;
    let sourceVersion = "";
    try { sourceVersion = JSON.parse(fs.readFileSync(path.join(source, "manifest.json"), "utf8")).version || ""; } catch { /* no version */ }
    for (const browser of Object.keys(BROWSERS)) {
      const target = installedDir(userData, browser);
      const targetManifest = path.join(target, "manifest.json");
      if (!fs.existsSync(targetManifest)) continue;
      let targetVersion = "";
      try { targetVersion = JSON.parse(fs.readFileSync(targetManifest, "utf8")).version || ""; } catch { /* unreadable: refresh it */ }
      if (targetVersion === sourceVersion) continue;
      const temp = `${target}.tmp`;
      try {
        fs.rmSync(temp, { recursive: true, force: true });
        copyTree(source, temp);
        fs.rmSync(target, { recursive: true, force: true });
        fs.renameSync(temp, target);
      } catch { /* a folder in use stays as it was */ }
    }
  }

  const heartbeatTimer = setInterval(() => {
    for (const [token, socket] of [...sockets.entries()]) {
      if (!socket || socket.destroyed || !socket.writable) {
        sockets.delete(token);
        clients.delete(token);
        continue;
      }
      try { socket.write(wsFrame(9, Buffer.alloc(0))); } catch { /* closed */ }
    }
  }, 20_000);
  heartbeatTimer.unref?.();

  return {
    start: () => { syncInstalled(); return listen(); },
    stop: () => {
      clearInterval(heartbeatTimer);
      for (const socket of sockets.values()) { try { socket.destroy(); } catch { /* closed */ } }
      sockets.clear();
      clients.clear();
      server?.close();
      server = null;
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
      queue.length = 0;
    },
    status,
    request,
    install,
    uninstall,
    openExtensionsPage,
    hasClient: (target) => Boolean(activeClient(target)),
  };
}

module.exports = { createExtensionBridge, EXTENSION_ID, installedDir, extensionSourceDir, browserExecutable, versionAtLeast };
