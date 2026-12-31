import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const EXT_PORT = 47913;
process.env.NEXON_EXTENSION_PORT = String(EXT_PORT);
const { createExtensionBridge, EXTENSION_ID, MAX_WS_MESSAGE_BYTES } = await import("../desktop/browser-extension.js");

const EXT_DIR = path.join(process.cwd(), "desktop", "extension");

interface GuardApi {
  checkNavigationUrl: (url: unknown, options?: { allowlist?: string[] }) => { allowed: boolean; code: string; reason: string };
  createTabSerializer: () => {
    run: <T>(key: string, task: () => Promise<T> | T) => Promise<T>;
    pending: (key: string) => boolean;
  };
  screenshotTargetMatches: (
    expected: { tabId: number | null; documentId?: string | null; url?: string },
    actual: { tabId: number | null; documentId?: string | null; url?: string },
  ) => boolean;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(check: () => T | null | undefined | false, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  throw new Error("timed out waiting for condition");
}

/* ------------------------------------------------------------------ fake extension runtime */

interface FakeTab {
  id: number;
  windowId: number;
  url: string;
  title: string;
  status: string;
  active: boolean;
}

interface HarnessOptions {
  tabs?: Array<{ id: number; url: string; windowId?: number; title?: string; status?: string }>;
  controlledTabId?: number | null;
  pingPorts?: number[];
  storage?: Record<string, unknown>;
  captureVisibleTab?: (windowId: number) => Promise<string>;
  executeScript?: (tabId: number, func: Function, args: unknown[]) => Promise<unknown>;
  documents?: Record<number, string>;
  hello?: (port: number, body: Record<string, unknown>, attempt: number) => { status: number; body: Record<string, unknown> } | undefined;
  /** Optional hook run inside chrome.tabs.get before it answers, to interleave a stop/change. */
  beforeTabGet?: (tabId: number) => Promise<void> | void;
}

interface Harness {
  sockets: FakeSocket[];
  tabs: Map<number, FakeTab>;
  documents: Map<number, string>;
  tabUpdates: Array<{ id: number; props: Record<string, unknown> }>;
  tabCreates: Array<Record<string, unknown>>;
  scriptCalls: Array<{ tabId: number; name: string }>;
  runtimeMessages: Array<{ message: unknown; sendResponse: (value: unknown) => void }>;
  beforeNavigate: Array<(details: Record<string, unknown>) => void>;
  updated: Array<(tabId: number, changeInfo: Record<string, unknown>) => unknown>;
  setExecuteScript: (handler: (tabId: number, func: Function, args: unknown[]) => Promise<unknown>) => void;
  setCapture: (handler: (windowId: number) => Promise<string>) => void;
  setActive: (tabId: number) => void;
  setBeforeTabGet: (handler: ((tabId: number) => Promise<void> | void) | null) => void;
  connectAll: () => Promise<void>;
  command: (socket: FakeSocket, command: Record<string, unknown>) => Promise<Record<string, unknown>>;
  send: (socket: FakeSocket, command: Record<string, unknown>) => string;
  cancel: (socket: FakeSocket, id: string) => void;
  runtime: (message: Record<string, unknown>) => Promise<Record<string, unknown>>;
  resultFor: (socket: FakeSocket, id: string) => Promise<Record<string, unknown>>;
  share: (tabId: number) => Promise<Record<string, unknown>>;
}

interface FakeSocket {
  url: string;
  readyState: number;
  sent: string[];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  onclose?: () => void;
  send: (data: string) => void;
  close: () => void;
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const tabs = new Map<number, FakeTab>();
  const activeByWindow = new Map<number, number>();
  for (const row of options.tabs ?? []) {
    const tab: FakeTab = {
      id: row.id,
      windowId: row.windowId ?? 1,
      url: row.url,
      title: row.title ?? "Example",
      status: row.status ?? "complete",
      active: false,
    };
    tabs.set(tab.id, tab);
    if (!activeByWindow.has(tab.windowId)) activeByWindow.set(tab.windowId, tab.id);
  }
  const documents = new Map<number, string>();
  for (const [id, value] of Object.entries(options.documents ?? {})) documents.set(Number(id), value);
  const storage: Record<string, unknown> = { ...(options.storage ?? {}) };
  if (options.controlledTabId !== undefined) {
    if (options.controlledTabId === null) delete storage.controlledTabId;
    else storage.controlledTabId = options.controlledTabId;
  }
  const sockets: FakeSocket[] = [];
  const tabUpdates: Array<{ id: number; props: Record<string, unknown> }> = [];
  const tabCreates: Array<Record<string, unknown>> = [];
  const scriptCalls: Array<{ tabId: number; name: string }> = [];
  const runtimeMessages: Array<{ message: unknown; sendResponse: (value: unknown) => void }> = [];
  const beforeNavigate: Array<(details: Record<string, unknown>) => void> = [];
  const updated: Array<(tabId: number, changeInfo: Record<string, unknown>) => unknown> = [];
  const helloAttempts = new Map<number, number>();
  let executeScript = options.executeScript ?? (async () => ({ ok: true }));
  let captureVisibleTab = options.captureVisibleTab ?? (async () => "data:image/jpeg;base64,AAAA");
  let beforeTabGet = options.beforeTabGet ?? null;
  let nextTabId = Math.max(0, ...tabs.keys()) + 1;
  const pingPorts = new Set(options.pingPorts ?? [47921]);
  let ctx: vm.Context;

  const activeTabFor = (windowId: number): FakeTab | undefined => {
    const id = activeByWindow.get(windowId);
    return id === undefined ? undefined : tabs.get(id);
  };

  const chrome = {
    runtime: {
      id: EXTENSION_ID,
      getManifest: () => ({ version: "0.4.0" }),
      getPlatformInfo: async () => ({ os: "win" }),
      sendMessage: () => undefined,
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (fn: (message: unknown, sender: unknown, sendResponse: (value: unknown) => void) => unknown) => runtimeMessages.push({ message: fn, sendResponse: () => {} }) },
    },
    storage: {
      local: {
        get: async (keys: unknown) => {
          const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(storage);
          const out: Record<string, unknown> = {};
          for (const key of list) if (key in storage) out[key] = storage[key];
          return out;
        },
        set: async (values: Record<string, unknown>) => { Object.assign(storage, values); },
        remove: async (keys: unknown) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const key of list) delete storage[String(key)];
        },
      },
    },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    tabs: {
      get: async (id: number) => {
        if (beforeTabGet) await beforeTabGet(id);
        const tab = tabs.get(id);
        if (!tab) throw new Error("no tab");
        return { ...tab };
      },
      update: async (id: number, props: Record<string, unknown>) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error("no tab");
        tabUpdates.push({ id, props: { ...props } });
        if (typeof props.url === "string") tab.url = props.url;
        if (props.active === true) { tab.active = true; activeByWindow.set(tab.windowId, id); }
        return { ...tab };
      },
      create: async (props: Record<string, unknown>) => {
        const id = nextTabId++;
        const tab: FakeTab = {
          id, windowId: 1, url: String(props.url ?? "about:blank"), title: "New tab", status: "complete", active: props.active !== false,
        };
        tabCreates.push({ ...props });
        tabs.set(id, tab);
        if (tab.active) activeByWindow.set(tab.windowId, id);
        return { ...tab };
      },
      query: async (query: { active?: boolean; windowId?: number }) => {
        if (query.active) {
          const windowId = query.windowId ?? [...activeByWindow.keys()][0] ?? 1;
          const tab = activeTabFor(windowId);
          return tab ? [{ ...tab }] : [];
        }
        return [...tabs.values()].map((tab) => ({ ...tab }));
      },
      captureVisibleTab: async (windowId: number) => captureVisibleTab(windowId),
      goBack: async () => {},
      goForward: async () => {},
      reload: async () => {},
      onActivated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: (fn: (tabId: number, changeInfo: Record<string, unknown>) => unknown) => updated.push(fn) },
    },
    windows: {
      get: async (id: number) => ({ id, state: "normal" }),
      update: async () => ({}),
      create: async (props: Record<string, unknown>) => {
        const id = nextTabId++;
        const tab: FakeTab = { id, windowId: id, url: String(props.url ?? "about:blank"), title: "New tab", status: "complete", active: true };
        tabs.set(id, tab);
        activeByWindow.set(id, id);
        return { id, tabs: [{ ...tab }] };
      },
    },
    scripting: {
      executeScript: async ({ target, func, args }: { target: { tabId: number }; func: Function; args?: unknown[] }) => {
        scriptCalls.push({ tabId: target.tabId, name: func.name || "anonymous" });
        const result = await executeScript(target.tabId, func, args ?? []);
        return [{ result }];
      },
    },
    webNavigation: {
      getFrame: async ({ tabId, frameId }: { tabId: number; frameId: number }) => ({
        tabId,
        frameId,
        documentId: documents.get(tabId) ?? `doc-${tabId}`,
        url: tabs.get(tabId)?.url ?? "",
      }),
      onBeforeNavigate: { addListener: (fn: (details: Record<string, unknown>) => void) => beforeNavigate.push(fn) },
    },
  };

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    url: string;
    readyState = 0;
    sent: string[] = [];
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onerror?: () => void;
    onclose?: () => void;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
    send(data: string): void { this.sent.push(String(data)); }
    close(): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.();
    }
  }

  const fetchStub = async (input: string, init?: { method?: string; body?: string }) => {
    const url = new URL(input);
    const port = Number(url.port);
    if (url.pathname === "/api/extension/ping") {
      if (!pingPorts.has(port)) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ app: "nexon", version: 1 }) };
    }
    if (url.pathname === "/api/extension/hello") {
      if (!pingPorts.has(port)) return { ok: false, status: 404, json: async () => ({}) };
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (options.hello) {
        const attempt = (helloAttempts.get(port) ?? 0) + 1;
        helloAttempts.set(port, attempt);
        const custom = options.hello(port, body, attempt);
        if (custom) {
          return { ok: custom.status >= 200 && custom.status < 300, status: custom.status, json: async () => custom.body };
        }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, token: `tok-${port}-${String(body.instanceId ?? "x")}` }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const importScripts = (...names: string[]) => {
    for (const name of names) {
      const file = path.join(EXT_DIR, name);
      vm.runInContext(fs.readFileSync(file, "utf8"), ctx, { filename: file });
    }
  };

  // The extension's background page keeps a heartbeat interval alive; its timers are unref'd so
  // the test process can exit once the tests finish (they still fire while tests run).
  const unrefTimer = <T extends { unref?: () => unknown }>(timer: T): T => {
    timer.unref?.();
    return timer;
  };
  const sandbox: Record<string, unknown> = {
    console,
    setTimeout: (...args: Parameters<typeof setTimeout>) => unrefTimer(setTimeout(...args)),
    clearTimeout,
    setInterval: (...args: Parameters<typeof setInterval>) => unrefTimer(setInterval(...args)),
    clearInterval,
    URL,
    AbortSignal,
    crypto: globalThis.crypto,
    navigator: { userAgent: "Mozilla/5.0 Chrome/120.0" },
    fetch: fetchStub,
    WebSocket: FakeWebSocket,
    chrome,
    importScripts,
  };
  sandbox.globalThis = sandbox;
  ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf8"), ctx, { filename: "background.js" });

  const parse = (text: string): Record<string, unknown> | null => {
    try { return JSON.parse(text) as Record<string, unknown>; } catch { return null; }
  };

  const connectAll = async () => {
    const expected = pingPorts.size;
    for (let index = 0; index < expected; index += 1) {
      const socket = await waitFor(() => sockets[index], 5000);
      if (socket.readyState !== 0) continue;
      socket.readyState = 1;
      socket.onopen?.();
      await waitFor(() => socket.sent.map(parse).some((message) => message?.type === "hello"), 3000);
      socket.onmessage?.({ data: JSON.stringify({ type: "hello_ack", browser: "chrome" }) });
      await delay(20);
    }
  };

  const resultFor = async (socket: FakeSocket, id: string): Promise<Record<string, unknown>> => {
    const message = await waitFor(() => socket.sent
      .map(parse)
      .find((item) => item?.type === "result" && item.id === id));
    return (message?.result ?? {}) as Record<string, unknown>;
  };

  const send = (socket: FakeSocket, command: Record<string, unknown>): string => {
    const id = String(command.id ?? `cmd-${crypto.randomUUID()}`);
    socket.onmessage?.({ data: JSON.stringify({ type: "command", command: { ...command, id } }) });
    return id;
  };

  const cancel = (socket: FakeSocket, id: string): void => {
    socket.onmessage?.({ data: JSON.stringify({ type: "cancel", id }) });
  };

  const runtime = async (message: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const listener = runtimeMessages[0]?.message as ((message: unknown, sender: unknown, sendResponse: (value: unknown) => void) => unknown) | undefined;
    if (!listener) throw new Error("no runtime listener");
    return await new Promise((resolve) => {
      listener(message, {}, (value: unknown) => resolve(value as Record<string, unknown>));
    });
  };

  const command = async (socket: FakeSocket, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const id = send(socket, body);
    return resultFor(socket, id);
  };

  return {
    sockets,
    tabs,
    documents,
    tabUpdates,
    tabCreates,
    scriptCalls,
    runtimeMessages,
    beforeNavigate,
    updated,
    setExecuteScript: (handler) => { executeScript = handler; },
    setBeforeTabGet: (handler) => { beforeTabGet = handler; },
    setCapture: (handler) => { captureVisibleTab = handler; },
    setActive: (tabId) => {
      const tab = tabs.get(tabId);
      if (tab) activeByWindow.set(tab.windowId, tabId);
    },
    connectAll,
    command,
    send,
    cancel,
    runtime,
    resultFor,
    share: async (tabId) => {
      return await runtime({ type: "share" });
    },
  };
}

/* ------------------------------------------------------------------ Test plan 16: navigation guard */

test("W12 extension guard: refuses non-http(s), private, link-local and metadata addresses; allows public ones", () => {
  const guard = require("../desktop/extension/guard.js") as GuardApi;
  const blocked = [
    "javascript:alert(1)", "file:///C:/Windows/win.ini", "data:text/html,x", "ftp://example.com/",
    "http://localhost:3000/", "http://127.0.0.1/", "http://127.8.8.8:11434/", "http://10.0.0.5/",
    "http://172.16.0.1/", "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/", "http://[fc00::1]/", "http://[fe80::1]/", "http://[::ffff:127.0.0.1]/",
    "http://metadata.google.internal/computeMetadata/v1/", "http://metadata.goog/",
  ];
  for (const url of blocked) {
    const decision = guard.checkNavigationUrl(url);
    assert.equal(decision.allowed, false, url);
    assert.ok(decision.code && decision.reason, url);
  }
  const allowed = [
    "https://example.com/page", "http://8.8.8.8/", "http://172.32.0.1/", "http://192.169.0.1/",
    "http://[2606:4700::1111]/", "http://[::ffff:8.8.8.8]/",
  ];
  for (const url of allowed) {
    assert.equal(guard.checkNavigationUrl(url).allowed, true, url);
  }
  // Optional allowlist: when set, only listed hosts are allowed.
  assert.equal(guard.checkNavigationUrl("https://docs.example.com/", { allowlist: ["*.example.com"] }).allowed, true);
  assert.equal(guard.checkNavigationUrl("https://other.org/", { allowlist: ["*.example.com"] }).allowed, false);
  assert.equal(guard.checkNavigationUrl("https://example.com/", { allowlist: [] }).allowed, false);
});

test("W12 extension background: open to a blocked address is refused without navigating", async () => {
  const env = await createHarness({
    tabs: [{ id: 7, url: "https://example.com/" }],
    controlledTabId: 7,
    pingPorts: [47921],
  });
  await env.connectAll();
  const socket = env.sockets[0];
  const metadata = await env.command(socket, { action: "open", url: "http://169.254.169.254/latest/meta-data/" });
  assert.equal(metadata.ok, false);
  assert.match(String(metadata.note), /metadata|private|local|not allowed/i);
  assert.equal(env.tabUpdates.length, 0, "a refused open must not call tabs.update");
  assert.equal(env.tabCreates.length, 0, "a refused open must not create a tab");

  const scheme = await env.command(socket, { action: "open", url: "javascript:alert(1)" });
  assert.equal(scheme.ok, false);
  assert.equal(env.tabUpdates.length, 0);

  const ok = await env.command(socket, { action: "open", url: "https://example.org/page" });
  assert.equal(ok.ok, true);
  assert.equal(env.tabUpdates.length, 1);
  assert.equal(env.tabUpdates[0].props.url, "https://example.org/page");
});

test("W12 extension background: execute on a tab sitting on a private address is refused", async () => {
  const env = await createHarness({
    tabs: [{ id: 7, url: "http://192.168.1.10/admin" }],
    controlledTabId: 7,
    pingPorts: [47921],
  });
  await env.connectAll();
  const result = await env.command(env.sockets[0], { action: "read" });
  assert.equal(result.ok, false);
  assert.match(String(result.note), /private|local|metadata|not allowed/i);
  assert.equal(env.scriptCalls.length, 0, "script must not run on a refused page");
});

/* ------------------------------------------------------------------ Test plan 17: pairing and message size */

test("W13 pairing: an unpaired extension hello is refused with 403 and must be confirmed on the desktop", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-pairing-"));
  const requests: Array<{ browser: string; version: string; code: string; instanceId: string }> = [];
  let resolvePair: ((value: boolean) => void) | null = null;
  const bridge = createExtensionBridge({
    userData,
    requestPairing: (info: { browser: string; version: string; code: string; instanceId: string }) => {
      requests.push(info);
      return new Promise<boolean>((resolve) => { resolvePair = resolve; });
    },
  });
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const hello = (body: Record<string, unknown>) => fetch(`${base}/api/extension/hello`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Nexon-Extension": EXTENSION_ID },
      body: JSON.stringify(body),
    });

    // The extension generates the pairing code and shows it in its popup; the desktop dialog
    // echoes it. The server never returns the code in a response.
    const pairingCode = "PAIRCODE9";
    const unpaired = await hello({ browser: "chrome", version: "0.4.0", instanceId: "instance-aaaa-1111", pairingCode });
    assert.equal(unpaired.status, 403, "an unpaired extension is refused");
    const unpairedBody = await unpaired.json() as { ok: boolean; code?: string; pairingCode?: string };
    assert.equal(unpairedBody.ok, false);
    assert.equal(unpairedBody.code, "pairing_required");
    assert.equal(unpairedBody.pairingCode, undefined, "the pairing code is never returned by the server");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].code, pairingCode, "the desktop dialog shows the extension's own code");
    assert.equal(requests[0].instanceId, "instance-aaaa-1111");

    const missingInstance = await hello({ browser: "chrome", version: "0.4.0" });
    assert.equal(missingInstance.status, 403);

    const noCode = await hello({ browser: "chrome", version: "0.4.0", instanceId: "instance-zzzz-9999" });
    assert.equal(noCode.status, 403, "a hello without a code cannot open a pairing");

    const wrongCode = await hello({ browser: "chrome", version: "0.4.0", instanceId: "instance-aaaa-1111", pairingCode: "WRONG1" });
    assert.equal(wrongCode.status, 403);

    const pending = await hello({ browser: "chrome", version: "0.4.0", instanceId: "instance-aaaa-1111", pairingCode });
    assert.equal(pending.status, 403);
    assert.equal((await pending.json() as { code?: string }).code, "pairing_pending");

    resolvePair?.(true);
    await delay(20);
    const paired = await hello({ browser: "chrome", version: "0.4.0", instanceId: "instance-aaaa-1111", pairingCode });
    assert.equal(paired.status, 200);
    const { token } = await paired.json() as { token: string };
    assert.ok(token.length >= 32);

    // Later connections use the same bound token instead of pairing again.
    const resumed = await hello({ browser: "chrome", version: "0.4.0", instanceId: "instance-aaaa-1111", token });
    assert.equal(resumed.status, 200);
    assert.equal((await resumed.json() as { token: string }).token, token);

    // A token bound to one instance does not pair another instance.
    const stolen = await hello({ browser: "chrome", version: "0.4.0", instanceId: "instance-bbbb-2222", token });
    assert.equal(stolen.status, 403);
  } finally {
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("W13 pairing: an oversized WebSocket message is rejected and the socket closed", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-oversize-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true });
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const code = "PAIRCODE8";
    const hello = await fetch(`${base}/api/extension/hello`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Nexon-Extension": EXTENSION_ID },
      body: JSON.stringify({ browser: "chrome", version: "0.4.0", instanceId: "instance-cccc-3333", pairingCode: code }),
    });
    assert.equal(hello.status, 403);
    await delay(10);
    const paired = await fetch(`${base}/api/extension/hello`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Nexon-Extension": EXTENSION_ID },
      body: JSON.stringify({ browser: "chrome", version: "0.4.0", instanceId: "instance-cccc-3333", pairingCode: code }),
    });
    const { token } = await paired.json() as { token: string };

    const received = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(EXT_PORT, "127.0.0.1");
      let shook = false;
      let data = "";
      let buffer = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (!shook && buffer.includes("\r\n\r\n")) {
          shook = true;
          buffer = buffer.subarray(buffer.indexOf("\r\n\r\n") + 4);
          const payload = Buffer.from(JSON.stringify({ type: "hello", token }));
          const mask = crypto.randomBytes(4);
          const masked = Buffer.from(payload);
          for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
          socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
        }
        if (shook) {
          data += buffer.toString("latin1");
          buffer = Buffer.alloc(0);
          if (data.includes("hello_ack") && !socket.destroyed) {
            // Declare a text frame whose payload is over the bridge's single-message limit.
            const header = Buffer.alloc(10);
            header[0] = 0x81;
            header[1] = 0x80 | 127;
            header.writeBigUInt64BE(BigInt(MAX_WS_MESSAGE_BYTES + 16), 2);
            socket.write(header);
          }
        }
      });
      socket.on("close", () => resolve(data));
      socket.on("error", () => resolve(data));
      const key = crypto.randomBytes(16).toString("base64");
      socket.write(
        `GET /api/extension HTTP/1.1\r\nHost: 127.0.0.1:${EXT_PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: nexon-${EXTENSION_ID}\r\n\r\n`,
      );
      setTimeout(() => { socket.destroy(); reject(new Error("socket was not closed after oversized message")); }, 3000).unref();
    });
    assert.match(received, /message_too_large/);
  } finally {
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* ------------------------------------------------------------------ Test plan 18: screenshot target race */

test("W14 screenshot: a tab or document change during capture discards the image and reports the target change", async () => {
  const env = await createHarness({
    tabs: [{ id: 3, url: "https://example.com/", windowId: 1 }],
    controlledTabId: 3,
    pingPorts: [47921],
    documents: { 3: "doc-a" },
  });
  await env.connectAll();
  const socket = env.sockets[0];

  const normal = await env.command(socket, { action: "screenshot" });
  assert.equal(normal.ok, true);
  assert.match(String(normal.image), /^data:image\/jpeg;base64,/);

  env.setCapture(async () => {
    // Another tab becomes active while the visible tab is being captured.
    const other: FakeTab = { id: 9, windowId: 1, url: "https://other.example/", title: "Other", status: "complete", active: true };
    env.tabs.set(9, other);
    env.setActive(9);
    return "data:image/jpeg;base64,BBBB";
  });
  const raced = await env.command(socket, { action: "screenshot" });
  assert.equal(raced.ok, false);
  assert.equal(raced.code, "target_changed");
  assert.equal(raced.image, undefined, "a screenshot of the wrong target is discarded");

  env.setActive(3);
  env.setCapture(async () => {
    env.documents.set(3, "doc-b");
    return "data:image/jpeg;base64,CCCC";
  });
  const docChanged = await env.command(socket, { action: "screenshot" });
  assert.equal(docChanged.ok, false);
  assert.equal(docChanged.code, "target_changed");
  assert.equal(docChanged.image, undefined);

  // The document id was readable before the capture but not after it: the image is still discarded.
  env.documents.set(3, "doc-c");
  env.setCapture(async () => {
    env.documents.set(3, "");
    return "data:image/jpeg;base64,DDDD";
  });
  const afterMissing = await env.command(socket, { action: "screenshot" });
  assert.equal(afterMissing.ok, false);
  assert.equal(afterMissing.code, "target_changed");
  assert.equal(afterMissing.image, undefined);
});

/* ------------------------------------------------------------------ Test plan 19: per-tab serialization and session ownership */

test("W14 serializer: commands on the same tab run in order; different tabs run independently", async () => {
  const guard = require("../desktop/extension/guard.js") as GuardApi;
  const serializer = guard.createTabSerializer();
  const events: string[] = [];
  const first = serializer.run("tab:1", async () => {
    events.push("a:start");
    await delay(40);
    events.push("a:end");
    return "a";
  });
  const second = serializer.run("tab:1", async () => {
    events.push("b:start");
    events.push("b:end");
    return "b";
  });
  const other = serializer.run("tab:2", async () => {
    events.push("c:start");
    events.push("c:end");
    return "c";
  });
  assert.deepEqual(await Promise.all([first, second, other]), ["a", "b", "c"]);
  assert.ok(events.indexOf("a:end") < events.indexOf("b:start"), "the second command on the tab waits for the first");
  assert.ok(events.indexOf("c:end") < events.indexOf("a:end"), "another tab is not blocked");
});

test("W14 serialization: two connections alternating commands on one tab do not interleave", async () => {
  const env = await createHarness({
    tabs: [{ id: 3, url: "https://example.com/", windowId: 1 }],
    controlledTabId: 3,
    pingPorts: [47921, 47922],
    documents: { 3: "doc-a" },
  });
  await env.connectAll();
  const [first, second] = env.sockets;
  assert.ok(first && second && first !== second, "two extension connections are open");
  const events: string[] = [];
  env.setExecuteScript(async (tabId, func) => {
    const name = func.name || "anonymous";
    events.push(`${name}:start:${tabId}`);
    if (name === "clickPage") {
      await delay(60);
      events.push(`${name}:end:${tabId}`);
      return { ok: true };
    }
    events.push(`${name}:end:${tabId}`);
    if (name === "readPage") {
      return { url: "https://example.com/", title: "Example", total: 5, text: "hello", controls: { inputs: [], clickables: [] } };
    }
    return { ok: true };
  });
  const clickId = env.send(first, { action: "click", text: "Next" });
  const readId = env.send(second, { action: "read" });
  const [clickResult, readResult] = await Promise.all([
    env.resultFor(first, clickId),
    env.resultFor(second, readId),
  ]);
  assert.equal(clickResult.ok, true);
  assert.equal(readResult.ok, true);
  assert.deepEqual(events, [
    "clickPage:start:3", "clickPage:end:3", "readPage:start:3", "readPage:end:3",
  ]);
  assert.ok(env.scriptCalls.every((call) => call.tabId === 3), "both connections operate the same bound tab");
});

test("W14 session ownership: a bound session keeps its tab when another tab is shared later", async () => {
  const env = await createHarness({
    tabs: [
      { id: 3, url: "https://first.example/", windowId: 1 },
      { id: 5, url: "https://second.example/", windowId: 1 },
    ],
    controlledTabId: 3,
    pingPorts: [47921, 47922],
  });
  await env.connectAll();
  const [first, second] = env.sockets;
  env.setExecuteScript(async (tabId) => ({
    url: env.tabs.get(tabId)?.url ?? "",
    title: "Example",
    total: 5,
    text: "hello",
    controls: { inputs: [], clickables: [] },
  }));
  await env.command(first, { action: "read" });
  assert.deepEqual(env.scriptCalls.map((call) => call.tabId), [3]);

  // The person shares another tab: new sessions bind to it, the first session stays on its own.
  env.setActive(5);
  await env.share(5);
  env.setExecuteScript(async (tabId) => ({
    url: env.tabs.get(tabId)?.url ?? "",
    title: "Example",
    total: 5,
    text: "hello",
    controls: { inputs: [], clickables: [] },
  }));
  await env.command(first, { action: "read" });
  await env.command(second, { action: "read" });
  assert.deepEqual(env.scriptCalls.map((call) => call.tabId), [3, 3, 5]);
});

test("W13 session identity: the explicit Nexon session binds tabs across connections, not the pairing token", async () => {
  const env = await createHarness({
    tabs: [
      { id: 3, url: "https://first.example/", windowId: 1 },
      { id: 5, url: "https://second.example/", windowId: 1 },
    ],
    controlledTabId: 3,
    pingPorts: [47921, 47922],
  });
  await env.connectAll();
  const [first, second] = env.sockets;
  env.setExecuteScript(async (tabId) => ({
    url: env.tabs.get(tabId)?.url ?? "",
    title: "Example",
    total: 5,
    text: "hello",
    controls: { inputs: [], clickables: [] },
  }));
  await env.command(first, { action: "read", session: "nexon-session-shared" });
  assert.deepEqual(env.scriptCalls.map((call) => call.tabId), [3]);

  // Sharing another tab affects a new session, but the same Nexon session keeps its binding even
  // when the command arrives on a different extension connection.
  env.setActive(5);
  await env.share(5);
  env.setExecuteScript(async (tabId) => ({
    url: env.tabs.get(tabId)?.url ?? "",
    title: "Example",
    total: 5,
    text: "hello",
    controls: { inputs: [], clickables: [] },
  }));
  await env.command(second, { action: "read", session: "nexon-session-shared" });
  await env.command(second, { action: "read", session: "nexon-session-other" });
  assert.deepEqual(env.scriptCalls.map((call) => call.tabId), [3, 3, 5]);
});

test("W13 pairing persistence: each loopback port keeps its own token instead of sharing one", async () => {
  const env = await createHarness({
    tabs: [{ id: 3, url: "https://example.com/", windowId: 1 }],
    controlledTabId: 3,
    pingPorts: [47921, 47922],
  });
  await env.connectAll();
  const helloFor = (socket: FakeSocket) => socket.sent
    .map((text) => { try { return JSON.parse(text) as Record<string, unknown>; } catch { return null; } })
    .find((message) => message?.type === "hello");
  const tokens = env.sockets.map((socket) => String(helloFor(socket)?.token ?? ""));
  assert.equal(tokens.length, 2);
  assert.ok(tokens[0].includes("47921"), tokens[0]);
  assert.ok(tokens[1].includes("47922"), tokens[1]);
  assert.notEqual(tokens[0], tokens[1], "two desktop ports must not share one persisted token");
});

test("W12 navigation guard: onBeforeNavigate refuses a tracked tab synchronously without awaiting storage", async () => {
  const env = await createHarness({
    tabs: [{ id: 7, url: "https://example.com/", windowId: 1 }],
    controlledTabId: 7,
    pingPorts: [47921],
  });
  await env.connectAll();
  await delay(20);
  assert.ok(env.beforeNavigate.length > 0, "the extension registers a navigation listener");
  const listener = env.beforeNavigate[0];
  listener({ frameId: 0, tabId: 7, url: "http://169.254.169.254/latest/meta-data/" });
  // The decision and the tab update happen before any awaited storage read.
  assert.ok(env.tabUpdates.some((update) => update.id === 7 && update.props.url === "about:blank"), "the tracked tab is sent to about:blank at once");

  const before = env.tabUpdates.length;
  listener({ frameId: 0, tabId: 99, url: "http://127.0.0.1/" });
  assert.equal(env.tabUpdates.length, before, "tabs the extension does not drive are left alone");
});

test("W3 page_state: a failed tab read is reported as an error, not a writable state", async () => {
  const env = await createHarness({
    tabs: [],
    controlledTabId: 7,
    pingPorts: [47921],
  });
  await env.connectAll();
  const state = await env.command(env.sockets[0], { action: "page_state" });
  assert.equal(state.ok, false);
  assert.equal(typeof state.error, "string");
  assert.equal(state.dialogSupported, false);
});

test("W14 screenshot: a missing document id on either side discards the image", async () => {
  const env = await createHarness({
    tabs: [{ id: 3, url: "https://example.com/", windowId: 1 }],
    controlledTabId: 3,
    pingPorts: [47921],
    documents: { 3: "" },
  });
  await env.connectAll();
  const result = await env.command(env.sockets[0], { action: "screenshot" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "target_changed");
  assert.equal(result.image, undefined);
});

test("W20 deadline: a command queued behind a slow action rechecks its deadline before sending", async () => {
  const env = await createHarness({
    tabs: [{ id: 3, url: "https://example.com/", windowId: 1 }],
    controlledTabId: 3,
    pingPorts: [47921],
  });
  await env.connectAll();
  const socket = env.sockets[0];
  const events: string[] = [];
  env.setExecuteScript(async (tabId, func) => {
    const name = func.name || "anonymous";
    events.push(name);
    if (name === "clickPage") {
      await delay(120);
      return { ok: true };
    }
    return { url: "https://example.com/", title: "Example", total: 5, text: "hello", controls: { inputs: [], clickables: [] } };
  });
  const clickId = env.send(socket, { action: "click", text: "Next" });
  const readId = env.send(socket, { action: "read", deadline_ms: Date.now() + 40 });
  const readResult = await env.resultFor(socket, readId);
  assert.equal(readResult.ok, false);
  assert.match(String(readResult.note), /deadline/i);
  assert.deepEqual(events, ["clickPage"], "the expired queued read never ran executeScript");
  const clickResult = await env.resultFor(socket, clickId);
  assert.equal(clickResult.ok, true);
});

/* ------------------------------------------------------------------ W3/W14/W20/W12/W13 second-review fixes */

test("W3 page_state: the extension looks up the tab bound to the command session", async () => {
  const env = await createHarness({
    tabs: [
      { id: 3, url: "https://first.example/", windowId: 1, status: "loading" },
      { id: 5, url: "https://second.example/", windowId: 1, status: "complete" },
    ],
    controlledTabId: 3,
    pingPorts: [47921],
  });
  try {
    await env.connectAll();
    const socket = env.sockets[0];
    env.setExecuteScript(async (tabId) => ({
      url: env.tabs.get(tabId)?.url ?? "",
      title: "Example",
      total: 5,
      text: "hello",
      controls: { inputs: [], clickables: [] },
    }));
    await env.command(socket, { action: "read", session: "session-a" });
    env.setActive(5);
    await env.share(5);
    await env.command(socket, { action: "read", session: "session-b" });

    const stateA = await env.command(socket, { action: "page_state", session: "session-a" });
    assert.equal(stateA.ok, true);
    assert.equal(stateA.loading, true, "session-a keeps its own loading tab");
    const stateB = await env.command(socket, { action: "page_state", session: "session-b" });
    assert.equal(stateB.ok, true);
    assert.equal(stateB.loading, false, "session-b reads the tab it is bound to");
    assert.equal(stateA.dialogSupported, false);
  } finally {
    env.sockets.forEach((socket) => socket.close());
  }
});

test("W14 dequeue: a queued command is refused when the tab URL changed while it waited", async () => {
  const env = await createHarness({
    tabs: [{ id: 3, url: "https://example.com/", windowId: 1 }],
    controlledTabId: 3,
    pingPorts: [47921],
  });
  try {
    await env.connectAll();
    const socket = env.sockets[0];
    let release: (() => void) | null = null;
    env.setExecuteScript(async (_tabId, func) => {
      const name = func.name || "anonymous";
      if (name === "clickPage") {
        await new Promise<void>((resolve) => { release = resolve; });
        return { ok: true };
      }
      return { url: "https://example.com/", title: "Example", total: 5, text: "hello", controls: { inputs: [], clickables: [] } };
    });
    const clickId = env.send(socket, { action: "click", text: "Go" });
    await waitFor(() => release);
    const readId = env.send(socket, { action: "read" });
    await delay(30);
    env.tabs.get(3)!.url = "https://other.example/";
    release!();
    await env.resultFor(socket, clickId);
    const readResult = await env.resultFor(socket, readId);
    assert.equal(readResult.ok, false);
    assert.equal(readResult.code, "target_changed");
    assert.match(String(readResult.note), /changed|queued/i);
    assert.equal(env.scriptCalls.some((call) => call.name === "readPage"), false, "the queued read did not run on the new page");
  } finally {
    env.sockets.forEach((socket) => socket.close());
  }
});

test("W14 dequeue: stop sharing invalidates queued commands and marks a queued write not-started", async () => {
  const env = await createHarness({
    tabs: [{ id: 3, url: "https://example.com/", windowId: 1 }],
    controlledTabId: 3,
    pingPorts: [47921],
  });
  try {
    await env.connectAll();
    const socket = env.sockets[0];
    let release: (() => void) | null = null;
    env.setExecuteScript(async (_tabId, func) => {
      const name = func.name || "anonymous";
      if (name === "readPage") {
        await new Promise<void>((resolve) => { release = resolve; });
        return { url: "https://example.com/", title: "Example", total: 5, text: "hello", controls: { inputs: [], clickables: [] } };
      }
      return { ok: true };
    });
    const readId = env.send(socket, { action: "read" });
    await waitFor(() => release);
    const clickId = env.send(socket, { action: "click", text: "Go" });
    await delay(30);
    assert.equal((await env.runtime({ type: "stop" })).ok, true);
    release!();
    const readResult = await env.resultFor(socket, readId);
    assert.equal(readResult.ok, true);
    const clickResult = await env.resultFor(socket, clickId);
    assert.equal(clickResult.ok, false);
    assert.equal(clickResult.phase, "not-started");
    assert.equal(clickResult.uncertain, false);
    assert.match(String(clickResult.note), /changed|queued|released/i);
    assert.equal(env.scriptCalls.some((call) => call.name === "clickPage"), false, "the queued write never ran after stop");
  } finally {
    env.sockets.forEach((socket) => socket.close());
  }
});

test("W14 dequeue: a queued command is refused when the tab is no longer allowed", async () => {
  const env = await createHarness({
    tabs: [{ id: 3, url: "https://example.com/", windowId: 1 }],
    controlledTabId: 3,
    pingPorts: [47921],
  });
  try {
    await env.connectAll();
    const socket = env.sockets[0];
    let release: (() => void) | null = null;
    env.setExecuteScript(async (_tabId, func) => {
      const name = func.name || "anonymous";
      if (name === "readPage") {
        await new Promise<void>((resolve) => { release = resolve; });
        return { url: "https://example.com/", title: "Example", total: 5, text: "hello", controls: { inputs: [], clickables: [] } };
      }
      return { ok: true };
    });
    const firstId = env.send(socket, { action: "read" });
    await waitFor(() => release);
    const secondId = env.send(socket, { action: "read" });
    await delay(30);
    env.tabs.get(3)!.url = "http://192.168.1.10/admin";
    release!();
    const firstResult = await env.resultFor(socket, firstId);
    assert.equal(firstResult.ok, true);
    const secondResult = await env.resultFor(socket, secondId);
    assert.equal(secondResult.ok, false);
    assert.equal(secondResult.code, "private_address");
    assert.match(String(secondResult.note), /private|not allowed/i);
    assert.equal(env.scriptCalls.filter((call) => call.name === "readPage").length, 1, "the queued read never ran");
  } finally {
    env.sockets.forEach((socket) => socket.close());
  }
});

test("W20 extension cancel: a cancelled queued write is discarded before it is sent", async () => {
  const env = await createHarness({
    tabs: [{ id: 3, url: "https://example.com/", windowId: 1 }],
    controlledTabId: 3,
    pingPorts: [47921],
  });
  try {
    await env.connectAll();
    const socket = env.sockets[0];
    let release: (() => void) | null = null;
    env.setExecuteScript(async (_tabId, func) => {
      const name = func.name || "anonymous";
      if (name === "clickPage") {
        await new Promise<void>((resolve) => { release = resolve; });
        return { ok: true };
      }
      return { url: "https://example.com/", title: "Example", total: 5, text: "hello", controls: { inputs: [], clickables: [] } };
    });
    const firstId = env.send(socket, { action: "click", text: "First" });
    await waitFor(() => release);
    const secondId = env.send(socket, { action: "click", text: "Second" });
    env.cancel(socket, secondId);
    release!();
    const firstResult = await env.resultFor(socket, firstId);
    assert.equal(firstResult.ok, true);
    const secondResult = await env.resultFor(socket, secondId);
    assert.equal(secondResult.ok, false);
    assert.equal(secondResult.code, "cancelled");
    assert.equal(secondResult.phase, "not-started");
    assert.equal(secondResult.uncertain, false);
    assert.match(String(secondResult.note), /cancel/i);
    assert.equal(env.scriptCalls.filter((call) => call.name === "clickPage").length, 1, "the cancelled write never ran");
  } finally {
    env.sockets.forEach((socket) => socket.close());
  }
});

test("W12 onUpdated: the guard's own about:blank redirect is exempt and keeps the original refusal reason", async () => {
  const env = await createHarness({
    tabs: [{ id: 7, url: "https://example.com/", windowId: 1 }],
    controlledTabId: 7,
    pingPorts: [47921],
  });
  try {
    await env.connectAll();
    await delay(20);
    assert.ok(env.updated.length > 0, "the extension registers an onUpdated listener");
    env.beforeNavigate[0]({ frameId: 0, tabId: 7, url: "http://169.254.169.254/latest/meta-data/" });
    const updatesAfterRefusal = env.tabUpdates.length;
    assert.ok(updatesAfterRefusal > 0, "the refused navigation sends the tab to about:blank");
    for (const listener of env.updated) listener(7, { url: "about:blank" });
    await delay(30);
    assert.equal(env.tabUpdates.length, updatesAfterRefusal, "the guard's own about:blank does not trigger another redirect");
    // Put the tab back on an allowed page without another guard update: the next action must report
    // the original refusal, not one caused by the guard's own about:blank redirect.
    env.tabs.get(7)!.url = "https://example.com/";
    const result = await env.command(env.sockets[0], { action: "read" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "metadata_address");
  } finally {
    env.sockets.forEach((socket) => socket.close());
  }
});

test("W13 pairing state: two ports keep their own pairing codes across retries", async () => {
  const hellos: Array<{ port: number; body: Record<string, unknown>; attempt: number }> = [];
  const env = await createHarness({
    tabs: [],
    pingPorts: [47921, 47922],
    hello: (port, body, attempt) => {
      hellos.push({ port, body, attempt });
      if (attempt === 1) {
        return { status: 403, body: { ok: false, code: "pairing_required", pairingCode: port === 47921 ? "CODE-A" : "CODE-B", note: "confirm" } };
      }
      return { status: 200, body: { ok: true, token: `tok-${port}-paired` } };
    },
  });
  try {
    await env.connectAll();
    const second = hellos.filter((entry) => entry.attempt === 2);
    const firsts = hellos.filter((entry) => entry.attempt === 1);
    const portA = second.find((entry) => entry.port === 47921);
    const portB = second.find((entry) => entry.port === 47922);
    assert.ok(portA && portB, "both ports retried after pairing was requested");
    const firstA = firsts.find((entry) => entry.port === 47921)?.body.pairingCode;
    const firstB = firsts.find((entry) => entry.port === 47922)?.body.pairingCode;
    assert.equal(typeof firstA, "string");
    assert.equal(typeof firstB, "string");
    assert.notEqual(firstA, firstB, "each port generates its own pairing code");
    assert.equal(portA.body.pairingCode, firstA, "port 47921 retried with its own code");
    assert.equal(portB.body.pairingCode, firstB, "port 47922 retried with its own code");
  } finally {
    env.sockets.forEach((socket) => socket.close());
  }
});

test("W13 pairing retry: a connected port does not cancel another port's pairing retry", async () => {
  const hellos: Array<{ port: number; body: Record<string, unknown>; attempt: number }> = [];
  const env = await createHarness({
    tabs: [],
    pingPorts: [47921, 47922],
    hello: (port, body, attempt) => {
      hellos.push({ port, body, attempt });
      if (port === 47922 && attempt === 1) {
        return { status: 403, body: { ok: false, code: "pairing_required", pairingCode: "CODE-B", note: "confirm" } };
      }
      return { status: 200, body: { ok: true, token: `tok-${port}-paired` } };
    },
  });
  try {
    const parse = (text: string) => { try { return JSON.parse(text) as Record<string, unknown>; } catch { return null; } };
    const first = await waitFor(() => env.sockets[0], 3000);
    first.readyState = 1;
    first.onopen?.();
    await waitFor(() => first.sent.map(parse).some((message) => message?.type === "hello"), 2000);
    first.onmessage?.({ data: JSON.stringify({ type: "hello_ack", browser: "chrome" }) });
    const second = await waitFor(() => env.sockets[1], 4000);
    second.readyState = 1;
    second.onopen?.();
    await waitFor(() => second.sent.map(parse).some((message) => message?.type === "hello"), 2000);
    const retried = hellos.filter((entry) => entry.port === 47922 && entry.attempt === 2);
    assert.equal(retried.length, 1, "port 47922 retried although port 47921 was already connected");
    const firstB = hellos.find((entry) => entry.port === 47922 && entry.attempt === 1)?.body.pairingCode;
    assert.equal(typeof firstB, "string");
    assert.equal(retried[0].body.pairingCode, firstB, "port 47922 kept its own generated code");
  } finally {
    env.sockets.forEach((socket) => socket.close());
  }
});

test("W14 stop: a queued open does not create or rebind a tab after sharing stopped", async () => {
  const env = await createHarness({
    tabs: [{ id: 3, url: "https://example.com/", windowId: 1 }],
    controlledTabId: 3,
    pingPorts: [47921],
  });
  try {
    await env.connectAll();
    const socket = env.sockets[0];
    let release: (() => void) | null = null;
    env.setExecuteScript(async (_tabId, func) => {
      const name = func.name || "anonymous";
      if (name === "readPage") {
        await new Promise<void>((resolve) => { release = resolve; });
        return { url: "https://example.com/", title: "Example", total: 5, text: "hello", controls: { inputs: [], clickables: [] } };
      }
      return { ok: true };
    });
    const readId = env.send(socket, { action: "read" });
    await waitFor(() => release);
    const openId = env.send(socket, { action: "open", url: "https://opened.example/", session: "sess-open" });
    await delay(30);
    assert.equal((await env.runtime({ type: "stop" })).ok, true);
    release!();
    await env.resultFor(socket, readId);
    const openResult = await env.resultFor(socket, openId);
    assert.equal(openResult.ok, false);
    assert.equal(openResult.code, "cancelled");
    assert.equal(openResult.phase, "not-started");
    assert.equal(openResult.uncertain, false);
    assert.equal(env.tabCreates.length, 0, "the stopped queued open created no tab");
    assert.equal(env.tabUpdates.length, 0, "the stopped queued open navigated no tab");
  } finally {
    env.sockets.forEach((socket) => socket.close());
  }
});

test("W14 stop during the final tab read cancels a queued write before it is sent", async () => {
  const env = await createHarness({
    tabs: [{ id: 3, url: "https://example.com/", windowId: 1 }],
    controlledTabId: 3,
    pingPorts: [47921],
  });
  try {
    await env.connectAll();
    const socket = env.sockets[0];
    let release: (() => void) | null = null;
    let armed = false;
    let getsAfterArm = 0;
    let stopped = false;
    env.setExecuteScript(async (_tabId, func) => {
      const name = func.name || "anonymous";
      if (name === "readPage") {
        await new Promise<void>((resolve) => { release = resolve; });
        return { url: "https://example.com/", title: "Example", total: 5, text: "hello", controls: { inputs: [], clickables: [] } };
      }
      return { ok: true };
    });
    env.setBeforeTabGet(async () => {
      if (!armed || stopped) return;
      getsAfterArm += 1;
      // The click reads its tab once when it dequeues, then once more in verifyQueuedTab; the stop
      // lands during that second read so the post-read recheck is what must cancel the write.
      if (getsAfterArm < 2) return;
      stopped = true;
      assert.equal((await env.runtime({ type: "stop" })).ok, true);
    });
    const readId = env.send(socket, { action: "read" });
    await waitFor(() => release);
    armed = true;
    const clickId = env.send(socket, { action: "click", text: "Go" });
    release!();
    await env.resultFor(socket, readId);
    const clickResult = await env.resultFor(socket, clickId);
    assert.equal(stopped, true, "the stop landed during the queued command's final tab read");
    assert.equal(clickResult.ok, false);
    assert.equal(clickResult.code, "cancelled");
    assert.equal(clickResult.phase, "not-started");
    assert.equal(clickResult.uncertain, false);
    assert.equal(env.scriptCalls.some((call) => call.name === "clickPage"), false, "the write never ran");
  } finally {
    env.sockets.forEach((socket) => socket.close());
  }
});
