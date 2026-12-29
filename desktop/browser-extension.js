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
/** The largest single message the bridge accepts from an extension (screenshots fit comfortably). */
const MAX_WS_MESSAGE_BYTES = 4 * 1024 * 1024;
/** How long a one-time pairing code stays usable. */
const PAIRING_TTL_MS = 5 * 60 * 1000;

function wsAccept(key) {
  return crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
}

function wsParse(buffer, maxBytes = MAX_WS_MESSAGE_BYTES) {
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
    // RFC 6455 client-to-server frames must be masked; control frames must be unfragmented and
    // carry at most 125 bytes. A frame that breaks either rule is a protocol error, not data.
    if (opcode >= 8 && (!fin || length > 125)) {
      return { messages, rest: buffer.subarray(offset), tooLarge: false, error: "invalid control frame" };
    }
    if (!masked) {
      return { messages, rest: buffer.subarray(offset), tooLarge: false, error: "client frame is not masked" };
    }
    if (length > maxBytes) return { messages, rest: buffer.subarray(offset), tooLarge: true };
    const maskOffset = cursor;
    cursor += 4;
    if (cursor + length > buffer.length) break;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
    const mask = buffer.subarray(maskOffset, maskOffset + 4);
    for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    messages.push({ fin, opcode, payload });
    offset = cursor + length;
  }
  return { messages, rest: buffer.subarray(offset), tooLarge: false, error: null };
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
/** How often the bridge pings connected extensions and checks stale clients. */
const DEFAULT_HEARTBEAT_MS = 20_000;
/** A client silent for longer than this since its last message is treated as disconnected. */
const DEFAULT_HEARTBEAT_DEADLINE_MS = 60_000;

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
function createExtensionBridge({
  userData,
  onChange = () => {},
  log = () => {},
  requestPairing = null,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  heartbeatDeadlineMs = DEFAULT_HEARTBEAT_DEADLINE_MS,
  helloTimeoutMs = 10_000,
  maxMessageBytes = MAX_WS_MESSAGE_BYTES,
  now = Date.now,
}) {
  let server = null;
  let port = 0;
  /** Registered extension instances: token -> { browser, version, instanceId, registeredAt, connectedAt, lastSeen }. */
  const clients = new Map();
  /** Live WebSocket per token; a registered client without an entry here is not ready. */
  const sockets = new Map();
  /** Commands bound to one chosen client token: { id, token, command }. */
  const queue = [];
  /** Pending answers: id -> { resolve, timer, token, socket, delivered }. */
  const pending = new Map();
  /** Paired extension instances: instanceId -> { token, browser, version, pairedAt }. */
  let paired = new Map();
  /** Pairing attempts waiting for the person: instanceId -> { code, browser, version, status, createdAt }. */
  const pendingPairings = new Map();
  /** How many pairing dialogs may be open at once; a caller cycling instance ids cannot flood them. */
  const MAX_PENDING_PAIRINGS = 4;
  let pairedLoaded = false;

  const notify = () => { try { onChange(status()); } catch { /* listener */ } };

  const pairingFile = () => path.join(userData, "extension-pairing.json");
  const loadPaired = () => {
    if (pairedLoaded) return;
    pairedLoaded = true;
    const file = pairingFile();
    try {
      // The pairing file holds bearer tokens: refuse a file other local accounts can read, and
      // tighten it when the filesystem supports POSIX modes (Windows has no such bits).
      if (process.platform !== "win32" && fs.existsSync(file)) {
        const stat = fs.statSync(file);
        if ((stat.mode & 0o077) !== 0) {
          log(`browser extension pairing file has permissions ${(stat.mode & 0o777).toString(8)}; tightening to 0600`);
          try { fs.chmodSync(file, 0o600); } catch (error) {
            log(`browser extension pairing file could not be tightened: ${error?.message || error}`);
            return;
          }
        }
      }
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (raw && typeof raw === "object") {
        for (const [instanceId, entry] of Object.entries(raw)) {
          if (!entry || typeof entry !== "object") continue;
          const token = String(entry.token || "");
          const browser = entry.browser === "edge" ? "edge" : entry.browser === "chrome" ? "chrome" : "";
          if (!instanceId || token.length < 32 || !browser) continue;
          paired.set(instanceId, {
            token,
            browser,
            version: String(entry.version || ""),
            pairedAt: Number(entry.pairedAt) || 0,
          });
        }
      }
    } catch { /* no pairing file yet */ }
  };
  /** Write the given pairing map with 0600 permissions; false (and a log line) when it fails. */
  const savePaired = (entries = paired) => {
    const file = pairingFile();
    try {
      fs.mkdirSync(userData, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
      try { fs.chmodSync(file, 0o600); } catch { /* Windows has no POSIX mode bits */ }
      if (process.platform !== "win32") {
        const mode = fs.statSync(file).mode & 0o777;
        if ((mode & 0o077) !== 0) {
          log(`browser extension pairing file is not private (mode ${mode.toString(8)})`);
          return false;
        }
      }
      return true;
    } catch (error) {
      log(`could not save browser extension pairing: ${error?.message || error}`);
      return false;
    }
  };
  const revokedResult = (note) => ({
    ok: false,
    phase: "sent",
    uncertain: true,
    note: note || "the browser extension pairing was revoked before answering; the command may have reached it",
  });
  /** Settle every pending command bound to one socket, whatever token currently maps to it. */
  const settleSocket = (socket, result) => {
    for (const [id, entry] of [...pending.entries()]) {
      if (entry.socket !== socket) continue;
      pending.delete(id);
      clearTimeout(entry.timer);
      const at = queue.findIndex((item) => item.id === id);
      if (at >= 0) queue.splice(at, 1);
      entry.resolve(entry.delivered
        ? result
        : { ok: false, phase: "not-started", uncertain: false, note: "the browser extension disconnected before the command was sent" });
    }
  };
  /** Settle every pending command for a token (used when its socket mapping is already gone). */
  const settleToken = (token, result) => {
    for (const [id, entry] of [...pending.entries()]) {
      if (entry.token !== token) continue;
      pending.delete(id);
      clearTimeout(entry.timer);
      const at = queue.findIndex((item) => item.id === id);
      if (at >= 0) queue.splice(at, 1);
      entry.resolve(entry.delivered
        ? result
        : { ok: false, phase: "not-started", uncertain: false, note: "the browser extension disconnected before the command was sent" });
    }
  };
  const dropClientToken = (token, note) => {
    const socket = sockets.get(token);
    if (socket) {
      // Settle the pending commands before the socket mapping is removed so nothing waits for a
      // timeout or leaks to a later connection.
      settleSocket(socket, revokedResult(note));
      sockets.delete(token);
      try { socket.destroy(); } catch { /* closed */ }
    } else {
      settleToken(token, revokedResult(note));
    }
    clients.delete(token);
  };
  const registerClient = (token, browser, version, instanceId) => {
    const at = now();
    const existing = clients.get(token);
    clients.set(token, {
      browser,
      version: String(version || ""),
      instanceId,
      registeredAt: existing?.registeredAt ?? at,
      connectedAt: existing?.connectedAt ?? 0,
      lastSeen: at,
    });
  };
  const pairedByToken = (token) => {
    if (!token) return null;
    for (const [instanceId, entry] of paired.entries()) {
      if (entry.token === token) return { instanceId, ...entry };
    }
    return null;
  };
  const pairInstance = (instanceId, browser, version) => {
    // Build the next pairing map first: a failed write must not leave a token issued in memory.
    const next = new Map(paired);
    const dropped = new Set();
    const previous = paired.get(instanceId);
    if (previous && previous.token) dropped.add(previous.token);
    for (const [otherId, entry] of [...next.entries()]) {
      if (entry.browser === browser && otherId !== instanceId) {
        next.delete(otherId);
        dropped.add(entry.token);
      }
    }
    const token = crypto.randomBytes(24).toString("hex");
    next.set(instanceId, { token, browser, version: String(version || ""), pairedAt: Date.now() });
    if (!savePaired(next)) return null;
    paired = next;
    for (const oldToken of dropped) dropClientToken(oldToken);
    pendingPairings.delete(instanceId);
    registerClient(token, browser, version, instanceId);
    return token;
  };
  const prunePendingPairings = () => {
    const cutoff = Date.now() - PAIRING_TTL_MS;
    for (const [instanceId, entry] of [...pendingPairings.entries()]) {
      if (entry.createdAt < cutoff) pendingPairings.delete(instanceId);
    }
  };

  const isLiveSocket = (token) => {
    const sock = sockets.get(token);
    return Boolean(sock && !sock.destroyed && sock.writable);
  };
  const prune = () => {
    const cutoff = now() - heartbeatDeadlineMs;
    for (const [token, client] of [...clients.entries()]) {
      if (client.lastSeen >= cutoff) continue;
      const sock = sockets.get(token);
      // Settle before dropping the mapping so no pending request waits for its timeout.
      settleToken(token, {
        ok: false,
        phase: "sent",
        uncertain: true,
        note: "the browser extension stopped responding; the command may have reached it",
      });
      if (sock) {
        sockets.delete(token);
        try { sock.destroy(); } catch { /* closed */ }
      }
      clients.delete(token);
      notify();
    }
    for (const [token, socket] of [...sockets.entries()]) {
      if (!clients.has(token) || !isLiveSocket(token)) {
        settleSocket(socket, {
          ok: false,
          phase: "sent",
          uncertain: true,
          note: "the browser extension connection was lost; the command may have reached it",
        });
        sockets.delete(token);
      }
    }
  };
  /** The one ready client chosen for a request; registered-only or stale clients are not ready. */
  const activeClient = (browser) => {
    prune();
    const matches = (client) => !browser || browser === "auto" || client.browser === browser;
    for (const [token, client] of clients.entries()) {
      if (matches(client) && isLiveSocket(token)) return { token, ...client };
    }
    return null;
  };
  const registeredClient = (browser) =>
    [...clients.values()].find((client) => !browser || browser === "auto" || client.browser === browser) || null;

  function status() {
    prune();
    const rows = Object.keys(BROWSERS).map((id) => {
      const row = browserState(userData, id);
      const client = activeClient(id);
      const registered = Boolean(registeredClient(id));
      return {
        ...row,
        registered,
        connected: Boolean(client),
        state: client ? "ready" : registered ? "registered" : "disconnected",
        version: client?.version || "",
        connectedAt: client?.connectedAt || 0,
      };
    });
    return { port, extensionId: EXTENSION_ID, source: extensionSourceDir(), browsers: rows };
  }

  function deliver() {
    for (const token of clients.keys()) {
      const socket = sockets.get(token);
      if (!socket || socket.destroyed || !socket.writable) continue;
      while (true) {
        const index = queue.findIndex((item) => item.token === token);
        if (index < 0) break;
        const [item] = queue.splice(index, 1);
        try {
          socket.write(wsFrame(1, JSON.stringify({ type: "command", command: item.command })));
          const entry = pending.get(item.id);
          if (entry) entry.delivered = true;
        } catch { break; }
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
      // a stale port record both check this exact body shape before talking further. The pid is
      // not part of that check (it told any local page which process to look for), so it is left out.
      return reply(res, 200, { app: "nexon", version: 1 });
    }
    if (route === "/api/extension/hello" && req.method === "POST") {
      if (String(req.headers[EXTENSION_HEADER] || "") !== EXTENSION_ID) return reply(res, 403, { ok: false });
      // Pairing hello attempts are rate limited: a local caller cycling instance ids cannot
      // flood the pairing table or the desktop dialogs.
      if (Date.now() - helloWindowStart > 60_000) {
        helloWindowStart = Date.now();
        helloAttempts = 0;
      }
      helloAttempts += 1;
      if (helloAttempts > MAX_HELLO_ATTEMPTS * 10) {
        return reply(res, 429, { ok: false, code: "pairing_busy", note: "too many pairing requests; try again shortly" });
      }
      let body = {};
      try { body = await readJson(req); } catch { return reply(res, 400, { ok: false }); }
      const browser = body.browser === "edge" ? "edge" : body.browser === "chrome" ? "chrome" : "";
      if (!browser) return reply(res, 400, { ok: false });
      const version = String(body.version || "");
      const instanceId = typeof body.instanceId === "string" && body.instanceId.length >= 8 && body.instanceId.length <= 200
        ? body.instanceId
        : "";
      const token = typeof body.token === "string" ? body.token : "";
      // A paired extension comes back with the token it was given; the token is the credential and
      // stays bound to the instance it was paired with. The instance id is required and must match:
      // a caller without it cannot prove which extension instance it is.
      const known = pairedByToken(token);
      if (known) {
        if (!instanceId || instanceId !== known.instanceId) {
          return reply(res, 403, { ok: false, code: "pairing_denied", note: "this token belongs to another extension instance" });
        }
        if (known.browser !== browser) {
          return reply(res, 403, { ok: false, code: "pairing_denied", note: "this token belongs to another browser" });
        }
        registerClient(token, browser, version || known.version, known.instanceId);
        notify();
        return reply(res, 200, { ok: true, token, extensionId: EXTENSION_ID, paired: true });
      }
      // First connection: the extension generates the one-time code and shows it in its popup;
      // the desktop dialog shows the same code so the person can check they match. The code is
      // never returned in a response — a caller that did not generate it cannot read it back.
      if (!instanceId) {
        return reply(res, 403, { ok: false, code: "pairing_required", note: "update the extension and confirm the pairing in the Nexon desktop app" });
      }
      prunePendingPairings();
      const existing = pendingPairings.get(instanceId);
      const givenCode = typeof body.pairingCode === "string" ? body.pairingCode.trim().toUpperCase() : "";
      if (existing) {
        if (existing.browser !== browser) {
          pendingPairings.delete(instanceId);
          return reply(res, 403, { ok: false, code: "pairing_denied", note: "this pairing belongs to another browser" });
        }
        if (!givenCode || givenCode !== existing.code) {
          return reply(res, 403, { ok: false, code: "pairing_denied", note: "this pairing code does not match the extension that started the pairing" });
        }
        if (existing.status === "approved") {
          const issued = pairInstance(instanceId, browser, version);
          if (!issued) {
            return reply(res, 500, { ok: false, code: "pairing_persist_failed", note: "the pairing could not be saved on this computer; no token was issued" });
          }
          notify();
          return reply(res, 200, { ok: true, token: issued, extensionId: EXTENSION_ID, paired: true });
        }
        if (existing.status === "denied") {
          pendingPairings.delete(instanceId);
          return reply(res, 403, { ok: false, code: "pairing_denied", note: "the pairing was denied in the Nexon desktop app" });
        }
        return reply(res, 403, { ok: false, code: "pairing_pending", note: "waiting for confirmation in the Nexon desktop app" });
      }
      if (!/^[A-Z0-9]{6,16}$/.test(givenCode)) {
        return reply(res, 403, { ok: false, code: "pairing_required", note: "the extension did not send a pairing code; update the extension and confirm the pairing in the Nexon desktop app" });
      }
      // A bounded number of pending pairings: a caller cycling instance ids cannot flood the dialog.
      if (pendingPairings.size >= MAX_PENDING_PAIRINGS) {
        return reply(res, 429, { ok: false, code: "pairing_busy", note: "too many pairing requests are waiting; confirm or close the open pairing dialogs first" });
      }
      const entry = { code: givenCode, browser, version, status: "pending", createdAt: Date.now() };
      pendingPairings.set(instanceId, entry);
      const ask = typeof requestPairing === "function"
        ? requestPairing({ browser, version, code: entry.code, instanceId })
        : Promise.resolve(false);
      Promise.resolve(ask).then((ok) => {
        if (pendingPairings.get(instanceId) === entry) entry.status = ok ? "approved" : "denied";
      }, () => {
        if (pendingPairings.get(instanceId) === entry) entry.status = "denied";
      });
      notify();
      return reply(res, 403, { ok: false, code: "pairing_required", note: "confirm this extension in the Nexon desktop app" });
    }
    return reply(res, 404, { ok: false });
  }

  /** Open sockets that have not authenticated yet: bounded so a local page cannot exhaust sockets. */
  let pendingSocketCount = 0;
  const MAX_PENDING_SOCKETS = 8;
  const MAX_HELLO_ATTEMPTS = 5;
  let helloAttempts = 0;
  let helloWindowStart = Date.now();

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
    if (pendingSocketCount >= MAX_PENDING_SOCKETS) { socket.destroy(); return; }
    pendingSocketCount += 1;
    socket.connectionId = crypto.randomUUID();
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
      + `Sec-WebSocket-Accept: ${wsAccept(String(key))}\r\n`
      + `Sec-WebSocket-Protocol: ${claimed}\r\n`
      + "\r\n");
    let token = null;
    let buffer = Buffer.alloc(0);
    let fragmented = null;
    let fragmentedBytes = 0;
    let closedForSize = false;
    let closed = false;
    let helloTimer = null;
    const endSocket = () => {
      try { socket.end(); } catch { /* closed */ }
    };
    function dropSocket() {
      if (closed) return;
      closed = true;
      if (!token) pendingSocketCount = Math.max(0, pendingSocketCount - 1);
      if (helloTimer) { clearTimeout(helloTimer); helloTimer = null; }
      if (!token) return;
      const mapped = sockets.get(token) === socket;
      // Settle by socket identity, never only by token: after a reconnect the token maps to the
      // new socket, and this old socket's commands must still be settled exactly once.
      settleSocket(socket, {
        ok: false,
        phase: "sent",
        uncertain: true,
        note: "the browser extension disconnected before answering; the command may have reached it",
      });
      if (mapped) {
        sockets.delete(token);
        // The registration stays visible until the heartbeat deadline, but it is no longer ready.
        const client = clients.get(token);
        if (client) client.lastSeen = now();
        notify();
      }
    }
    const rejectProtocol = (reason) => {
      if (closedForSize) return;
      closedForSize = true;
      dropSocket();
      log(`browser extension ws protocol error: ${reason}`);
      try { socket.write(wsFrame(8, Buffer.from([0x03, 0xea]))); } catch { /* closed */ }
      endSocket();
    };
    const rejectTooLarge = () => {
      if (closedForSize) return;
      closedForSize = true;
      try { socket.write(wsFrame(1, JSON.stringify({ type: "error", code: "message_too_large", note: "message exceeds the bridge limit" }))); } catch { /* closed */ }
      try { socket.write(wsFrame(8, Buffer.alloc(0))); } catch { /* closed */ }
      endSocket();
      if (token) {
        const mapped = sockets.get(token) === socket;
        if (mapped) sockets.delete(token);
        clients.delete(token);
        settleSocket(socket, {
          ok: false,
          phase: "sent",
          uncertain: true,
          note: "the browser extension connection was closed because a message exceeded the limit",
        });
        notify();
      }
    };
    helloTimer = setTimeout(() => {
      if (token !== null || closed) return;
      log("browser extension ws closed: no hello before the authentication deadline");
      try { socket.write(wsFrame(8, Buffer.from([0x03, 0xf0]))); } catch { /* closed */ }
      endSocket();
    }, helloTimeoutMs);
    helloTimer.unref?.();
    socket.on("data", (chunk) => {
      if (closedForSize) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > maxMessageBytes * 2) {
        rejectTooLarge();
        return;
      }
      const parsed = wsParse(buffer, maxMessageBytes);
      if (parsed.error) {
        rejectProtocol(parsed.error);
        return;
      }
      if (parsed.tooLarge) {
        rejectTooLarge();
        return;
      }
      const { messages, rest } = parsed;
      buffer = rest;
      for (const { fin, opcode, payload } of messages) {
        if (closedForSize) return;
        if (opcode === 8) { dropSocket(); endSocket(); return; }
        if (opcode === 9) { socket.write(wsFrame(10, payload)); continue; }
        if (opcode === 10) {
          if (token && clients.has(token)) clients.get(token).lastSeen = now();
          continue;
        }
        let fullPayload = null;
        if (opcode === 0) {
          if (!fragmented) { rejectProtocol("continuation frame without a started message"); return; }
          fragmentedBytes += payload.length;
          if (fragmentedBytes > maxMessageBytes) {
            rejectTooLarge();
            return;
          }
          fragmented.push(payload);
          if (!fin) continue;
          fullPayload = Buffer.concat(fragmented);
          fragmented = null;
          fragmentedBytes = 0;
        } else if (opcode === 1) {
          if (fragmented) { rejectProtocol("new data frame while a fragmented message is open"); return; }
          if (fin) {
            fullPayload = payload;
          } else {
            fragmented = [payload];
            fragmentedBytes = payload.length;
            continue;
          }
        } else {
          rejectProtocol(`unsupported opcode ${opcode}`);
          return;
        }
        if (fullPayload.length > maxMessageBytes) {
          rejectTooLarge();
          return;
        }
        let message;
        try { message = JSON.parse(fullPayload.toString("utf8")); } catch { continue; }
        if (message?.type === "hello" && token === null) {
          const claimedToken = String(message.token || "");
          if (!clients.has(claimedToken)) { socket.write(wsFrame(1, JSON.stringify({ type: "error", note: "unknown token" }))); endSocket(); return; }
          token = claimedToken;
          pendingSocketCount = Math.max(0, pendingSocketCount - 1);
          if (helloTimer) { clearTimeout(helloTimer); helloTimer = null; }
          const client = clients.get(token);
          client.lastSeen = now();
          client.connectedAt = now();
          const previousSocket = sockets.get(token);
          if (previousSocket && previousSocket !== socket) {
            // Replacing a live connection settles the old connection's pending commands before the
            // mapping moves, so nothing waits for a timeout or leaks to the new socket.
            settleSocket(previousSocket, {
              ok: false,
              phase: "sent",
              uncertain: true,
              note: "the browser extension reconnected before answering; the command may have reached it",
            });
            try { previousSocket.destroy(); } catch { /* closed */ }
          }
          sockets.set(token, socket);
          log(`browser extension ws connected (${client.browser || "unknown"})`);
          try { socket.write(wsFrame(1, JSON.stringify({ type: "hello_ack", browser: client.browser || "" }))); } catch { /* closed */ }
          notify();
          deliver();
          continue;
        }
        if (!token) continue;
        if (clients.has(token)) clients.get(token).lastSeen = now();
        if (message?.type === "ping") {
          try { socket.write(wsFrame(1, JSON.stringify({ type: "pong" }))); } catch { /* closed */ }
          continue;
        }
        if (message?.type === "result") {
          const id = String(message.id || "");
          const entry = pending.get(id);
          if (!entry || entry.token !== token || entry.socket !== socket) continue;
          pending.delete(id);
          clearTimeout(entry.timer);
          const result = message.result && typeof message.result === "object" ? message.result : { ok: false, note: "empty result" };
          // Every extension answer names the backend that actually answered it, so page_state and
          // the write ledger can bind to the same backend and refuse a switch.
          entry.resolve({ ...result, backendIdentity: entry.backendIdentity });
        }
      }
    });
    socket.on("end", dropSocket);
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

  function request(action, target, options = {}) {
    if (!server) {
      return Promise.resolve({ ok: false, phase: "not-started", uncertain: false, note: "the browser extension bridge is not running" });
    }
    // A command targets a browser family or any ready extension. The chosen client is fixed for
    // this request: a reconnect or another browser never takes the command over midway.
    const client = activeClient(target);
    if (!client) {
      const expectedBackend = typeof action.expectBackend === "string" && action.expectBackend ? action.expectBackend : "";
      // The caller checked the page on an extension, but no extension answers now: the backend
      // changed, so the write must be refused rather than fall through to another browser.
      if (expectedBackend && expectedBackend !== "builtin") {
        return Promise.resolve({
          ok: false,
          phase: "not-started",
          uncertain: false,
          note: "the browser changed since the page was checked; check the page again before retrying",
        });
      }
      return Promise.resolve({
        ok: false,
        phase: "not-started",
        uncertain: false,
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
        phase: "not-started",
        uncertain: false,
        note: `the ${client.browser} extension is version ${client.version || "unknown"}; reload the unpacked extension on the browser's extensions page so swipe uses the current build`,
      });
    }
    const id = crypto.randomUUID();
    const chosenTarget = target === "chrome" || target === "edge" ? target : undefined;
    const requestedDeadline = Number.isFinite(action.deadline_ms) ? Number(action.deadline_ms) : 0;
    if (requestedDeadline && requestedDeadline <= now()) {
      return Promise.resolve({
        ok: false,
        phase: "not-started",
        uncertain: false,
        note: "the request deadline passed before the command was sent",
      });
    }
    const socket = sockets.get(client.token);
    if (!socket || socket.destroyed) {
      return Promise.resolve({
        ok: false,
        phase: "not-started",
        uncertain: false,
        note: "the browser extension connection closed before the command was sent",
      });
    }
    // The stable identity of the client this request will drive: the paired instance id when the
    // extension proved one, else the connection's fixed id. The pairing token is never part of it.
    const backendIdentity = `extension:${client.instanceId || socket.connectionId || ""}`;
    const expectedBackend = typeof action.expectBackend === "string" && action.expectBackend ? action.expectBackend : "";
    if (expectedBackend && expectedBackend !== backendIdentity) {
      return Promise.resolve({
        ok: false,
        phase: "not-started",
        uncertain: false,
        note: "the browser changed since the page was checked; check the page again before retrying",
      });
    }
    // The caller's Nexon session identifies the tab binding; a caller that has not sent one yet
    // gets this connection's own id. The pairing token is a credential and is never used as a
    // session identifier.
    const session = typeof action.session === "string" && action.session
      ? action.session
      : socket.connectionId;
    const startedAt = now();
    // The extension must use the earliest deadline in play: the caller's deadline, or the bridge's
    // own timeout when it is shorter. That way an extension that receives a deadline never keeps
    // working on a queued write after the bridge has already answered its caller.
    const effectiveDeadline = requestedDeadline
      ? Math.min(requestedDeadline, startedAt + COMMAND_TIMEOUT_MS)
      : startedAt + COMMAND_TIMEOUT_MS;
    const timeoutMs = Math.max(1, effectiveDeadline - startedAt);
    const command = { ...action, id, session, deadline_ms: effectiveDeadline, ...(chosenTarget ? { target: chosenTarget } : {}) };
    const signal = options && typeof options === "object" ? options.signal : undefined;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const sendCancelFor = (commandId, token, delivered) => {
        if (!delivered) return;
        const sock = sockets.get(token);
        if (!sock || sock.destroyed || !sock.writable) return;
        try { sock.write(wsFrame(1, JSON.stringify({ type: "cancel", id: commandId }))); } catch { /* closed */ }
      };
      const removeQueued = () => {
        const at = queue.findIndex((item) => item.id === id);
        if (at >= 0) queue.splice(at, 1);
      };
      const onAbort = () => {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        removeQueued();
        const delivered = Boolean(entry.delivered);
        sendCancelFor(id, client.token, delivered);
        finish({
          ok: false,
          code: "cancelled",
          phase: delivered ? "sent" : "not-started",
          uncertain: delivered,
          note: delivered
            ? "the browser call was cancelled after the command was sent; the extension was asked to cancel it"
            : "the browser call was cancelled before the command was sent",
        });
      };
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal) { try { signal.removeEventListener("abort", onAbort); } catch { /* not removable */ } }
        resolve(result);
      };
      timer = setTimeout(() => {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        removeQueued();
        const delivered = Boolean(entry.delivered);
        sendCancelFor(id, client.token, delivered);
        log(`browser extension request timed out (${action.action}, clients=${clients.size}, sockets=${sockets.size})`);
        finish({
          ok: false,
          phase: delivered ? "sent" : "not-started",
          uncertain: delivered,
          note: delivered
            ? "the browser extension did not answer in time; the command was cancelled, but it may already have reached the extension"
            : "the browser extension did not receive the command in time; check that the browser window and Nexon extension are still open",
        });
      }, timeoutMs);
      pending.set(id, {
        resolve: finish,
        timer,
        token: client.token,
        socket,
        delivered: false,
        pageState: action.action === "page_state",
        backendIdentity,
      });
      queue.push({ id, token: client.token, command });
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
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
    const nextPaired = new Map(paired);
    for (const [instanceId, entry] of [...nextPaired.entries()]) {
      if (entry.browser === browser) nextPaired.delete(instanceId);
    }
    if (nextPaired.size !== paired.size) {
      if (!savePaired(nextPaired)) return { ok: false, note: "could not save the pairing removal on this computer" };
      paired = nextPaired;
    }
    for (const [token, client] of [...clients.entries()]) {
      if (client.browser === browser) {
        dropClientToken(token, "the browser extension was uninstalled before answering; the command may have reached it");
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
    prune();
    for (const [token, socket] of [...sockets.entries()]) {
      if (!isLiveSocket(token)) continue;
      try { socket.write(wsFrame(9, Buffer.alloc(0))); } catch { /* closed */ }
    }
  }, heartbeatMs);
  heartbeatTimer.unref?.();

  return {
    start: () => { loadPaired(); syncInstalled(); return listen(); },
    stop: () => {
      clearInterval(heartbeatTimer);
      for (const [id, entry] of [...pending.entries()]) {
        if (entry.delivered && entry.socket && !entry.socket.destroyed && entry.socket.writable) {
          try { entry.socket.write(wsFrame(1, JSON.stringify({ type: "cancel", id }))); } catch { /* closed */ }
        }
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.resolve(entry.delivered
          ? { ok: false, phase: "sent", uncertain: true, note: "the browser extension bridge stopped before an answer came back" }
          : { ok: false, phase: "not-started", uncertain: false, note: "the browser extension bridge stopped before the command was sent" });
      }
      queue.length = 0;
      for (const socket of sockets.values()) { try { socket.destroy(); } catch { /* closed */ } }
      sockets.clear();
      clients.clear();
      server?.close();
      server = null;
    },
    status,
    request,
    install,
    uninstall,
    openExtensionsPage,
    hasClient: (target) => Boolean(activeClient(target)),
  };
}

module.exports = {
  createExtensionBridge, EXTENSION_ID, MAX_WS_MESSAGE_BYTES,
  installedDir, extensionSourceDir, browserExecutable, versionAtLeast,
};
