import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const EXT_PORT = 47917;
process.env.NEXON_EXTENSION_PORT = String(EXT_PORT);
const { createExtensionBridge, EXTENSION_ID } = await import("../desktop/browser-extension.js");
const guard = require("../desktop/browser-guard.js") as {
  pageNavigationRefused: (value: unknown, inFrame?: boolean, options?: { allowlist?: string[]; env?: Record<string, string | undefined> }) => boolean;
  navigationRefusalReason: (value: unknown, inFrame?: boolean, options?: { allowlist?: string[]; env?: Record<string, string | undefined> }) => string | null;
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function settleWithin<T>(promise: Promise<T>, timeoutMs = 1500): Promise<T> {
  return Promise.race([
    promise,
    delay(timeoutMs).then(() => { throw new Error(`promise did not settle within ${timeoutMs} ms`); }),
  ]);
}

function maskedFrame(text: string): Buffer {
  const payload = Buffer.from(text);
  const mask = crypto.randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, mask, masked]);
}

function rawFrame(firstByte: number, payload: Buffer, masked = true): Buffer {
  if (!masked) return Buffer.concat([Buffer.from([firstByte, payload.length]), payload]);
  const mask = crypto.randomBytes(4);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4];
  return Buffer.concat([Buffer.from([firstByte, 0x80 | payload.length]), mask, body]);
}

interface WsClient {
  socket: net.Socket;
  messages: Array<Record<string, unknown>>;
  waitFor: (predicate: (message: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  close: () => void;
}

function connectExtension(port: number, token: string): Promise<WsClient> {
  return new Promise<WsClient>((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const messages: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (message: Record<string, unknown>) => boolean;
      resolve: (message: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }> = [];
    let shook = false;
    let buffer = Buffer.alloc(0);
    let readyResolved = false;

    const flush = (message: Record<string, unknown>) => {
      messages.push(message);
      for (const waiter of [...waiters]) {
        if (!waiter.predicate(message)) continue;
        clearTimeout(waiter.timer);
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    };
    const waitFor = (predicate: (message: Record<string, unknown>) => boolean, timeoutMs = 3000) => {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<Record<string, unknown>>((resolveWait, rejectWait) => {
        const waiter = {
          predicate,
          resolve: resolveWait,
          reject: rejectWait,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            rejectWait(new Error("timed out waiting for a WebSocket message"));
          }, timeoutMs),
        };
        waiter.timer.unref?.();
        waiters.push(waiter);
      });
    };
    const client: WsClient = {
      socket,
      messages,
      waitFor,
      close: () => { try { socket.destroy(); } catch { /* closed */ } },
    };
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!shook && buffer.includes("\r\n\r\n")) {
        shook = true;
        buffer = buffer.subarray(buffer.indexOf("\r\n\r\n") + 4);
        socket.write(maskedFrame(JSON.stringify({ type: "hello", token })));
      }
      if (!shook) return;
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        const short = buffer[1] & 0x7f;
        let offset = 2;
        let size = short;
        if (short === 126) {
          if (buffer.length < 4) return;
          size = buffer.readUInt16BE(2);
          offset = 4;
        } else if (short === 127) {
          if (buffer.length < 10) return;
          size = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        if (buffer.length < offset + size) return;
        const payload = buffer.subarray(offset, offset + size);
        buffer = buffer.subarray(offset + size);
        if (opcode !== 1) continue;
        try { flush(JSON.parse(payload.toString("utf8")) as Record<string, unknown>); } catch { /* ignore */ }
      }
    });
    socket.on("error", (error) => { if (!readyResolved) reject(error); });
    socket.write(
      `GET /api/extension HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n`
      + `Sec-WebSocket-Protocol: nexon-${EXTENSION_ID}\r\n\r\n`,
    );
    waitFor((message) => message.type === "hello_ack").then(() => {
      readyResolved = true;
      resolve(client);
    }, reject);
  });
}

async function pairExtension(base: string, browser: string, version: string, instanceId: string): Promise<string> {
  const headers = { "content-type": "application/json", "X-Nexon-Extension": EXTENSION_ID };
  const pairingCode = "PAIRCODE2";
  const first = await fetch(`${base}/api/extension/hello`, {
    method: "POST", headers, body: JSON.stringify({ browser, version, instanceId, pairingCode }),
  });
  assert.equal(first.status, 403);
  await delay(20);
  const paired = await fetch(`${base}/api/extension/hello`, {
    method: "POST", headers, body: JSON.stringify({ browser, version, instanceId, pairingCode }),
  });
  assert.equal(paired.status, 200);
  return (await paired.json() as { token: string }).token;
}

/** Open a raw WebSocket upgrade, run `onShake` once the handshake arrived, collect close. */
function rawUpgrade(port: number, onShake: (socket: net.Socket, buffer: () => Buffer) => void): Promise<{ closed: boolean; data: () => Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let shook = false;
    let buffer = Buffer.alloc(0);
    let closed = false;
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!shook && buffer.includes("\r\n\r\n")) {
        shook = true;
        buffer = buffer.subarray(buffer.indexOf("\r\n\r\n") + 4);
        onShake(socket, () => buffer);
      }
    });
    socket.on("close", () => { closed = true; resolve({ closed, data: () => buffer }); });
    socket.on("error", () => { if (!closed) reject(new Error("socket error before close")); });
    socket.write(
      `GET /api/extension HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n`
      + `Sec-WebSocket-Protocol: nexon-${EXTENSION_ID}\r\n\r\n`,
    );
    setTimeout(() => { try { socket.destroy(); } catch { /* closed */ } reject(new Error("socket did not close")); }, 3000).unref();
  });
}

/* ------------------------------------------------------------------ W12 builtin allowlist */

test("W12 builtin guard: NEXON_NETWORK_ALLOWLIST restricts page navigations and opens consistently", () => {
  const env = { NEXON_NETWORK_ALLOWLIST: "*.example.com, docs.example.org" };
  assert.equal(guard.pageNavigationRefused("https://docs.example.com/", false, { env }), false);
  assert.equal(guard.pageNavigationRefused("https://example.com/", false, { env }), false, "a wildcard covers the bare domain");
  assert.equal(guard.pageNavigationRefused("https://other.org/", false, { env }), true);
  assert.match(String(guard.navigationRefusalReason("https://other.org/", false, { env })), /NEXON_NETWORK_ALLOWLIST/);
  assert.equal(guard.pageNavigationRefused("https://docs.example.com/", false, { env: { NEXON_NETWORK_ALLOWLIST: "" } }), true, "an empty allowlist refuses every host");
  assert.equal(guard.pageNavigationRefused("https://example.com/", false, { env: {} }), false, "unset allowlist does not restrict");
  // The same rule is applied to frames as well.
  assert.equal(guard.pageNavigationRefused("https://other.org/", true, { env }), true);
});

/* ------------------------------------------------------------------ W13 pairing identity */

test("W13 pairing: a token without the paired instance id is refused; persistence failure issues no token", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-pairing-identity-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true });
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const token = await pairExtension(base, "chrome", "0.4.0", "instance-identity-1111");
    const headers = { "content-type": "application/json", "X-Nexon-Extension": EXTENSION_ID };
    const missingInstance = await fetch(`${base}/api/extension/hello`, {
      method: "POST", headers, body: JSON.stringify({ browser: "chrome", version: "0.4.0", token }),
    });
    assert.equal(missingInstance.status, 403, "a paired token must also prove its instance id");
    const wrongInstance = await fetch(`${base}/api/extension/hello`, {
      method: "POST", headers, body: JSON.stringify({ browser: "chrome", version: "0.4.0", token, instanceId: "instance-identity-2222" }),
    });
    assert.equal(wrongInstance.status, 403);
    if (process.platform !== "win32") {
      const mode = fs.statSync(path.join(userData, "extension-pairing.json")).mode & 0o777;
      assert.equal(mode & 0o077, 0, "the pairing file must not be readable by other accounts");
    }
  } finally {
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  // A pairing file that cannot be written must fail loudly and issue no token.
  const blockedDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-pairing-blocked-"));
  fs.mkdirSync(path.join(blockedDir, "extension-pairing.json"));
  const logs: string[] = [];
  const blocked = createExtensionBridge({
    userData: blockedDir,
    requestPairing: async () => true,
    log: (message: string) => logs.push(message),
  });
  try {
    assert.equal(await blocked.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const headers = { "content-type": "application/json", "X-Nexon-Extension": EXTENSION_ID };
    const first = await fetch(`${base}/api/extension/hello`, {
      method: "POST", headers, body: JSON.stringify({ browser: "chrome", version: "0.4.0", instanceId: "instance-blocked-1111", pairingCode: "PAIRCODE3" }),
    });
    assert.equal(first.status, 403);
    await delay(20);
    const failed = await fetch(`${base}/api/extension/hello`, {
      method: "POST", headers, body: JSON.stringify({ browser: "chrome", version: "0.4.0", instanceId: "instance-blocked-1111", pairingCode: "PAIRCODE3" }),
    });
    assert.equal(failed.status, 500);
    const body = await failed.json() as { ok: boolean; token?: string; code?: string; note?: string };
    assert.equal(body.ok, false);
    assert.equal(body.token, undefined, "no token may be issued when the pairing cannot be saved");
    assert.equal(body.code, "pairing_persist_failed");
    assert.match(String(body.note), /could not be saved/i);
    assert.ok(logs.some((line) => /could not save browser extension pairing/.test(line)));
  } finally {
    blocked.stop();
    fs.rmSync(blockedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* ------------------------------------------------------------------ W13 WebSocket protocol */

test("W13 WebSocket: unmasked, malformed control, bad continuation and unauthenticated sockets are closed", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ws-protocol-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true, helloTimeoutMs: 100 });
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const token = await pairExtension(base, "chrome", "0.4.0", "instance-ws-1111");

    // Unmasked client frame.
    const unmasked = await rawUpgrade(EXT_PORT, (socket) => {
      socket.write(rawFrame(0x81, Buffer.from(JSON.stringify({ type: "hello", token })), false));
    });
    assert.equal(unmasked.closed, true, "an unmasked client frame must close the socket");

    // Fragmented control frame (FIN=0 on ping).
    const badControl = await rawUpgrade(EXT_PORT, (socket) => {
      socket.write(rawFrame(0x09, Buffer.from("x"), true));
    });
    assert.equal(badControl.closed, true, "a fragmented control frame must close the socket");

    // Continuation frame without a started message.
    const badContinuation = await rawUpgrade(EXT_PORT, (socket) => {
      socket.write(rawFrame(0x80, Buffer.from("x"), true));
    });
    assert.equal(badContinuation.closed, true, "a stray continuation frame must close the socket");

    // No hello before the authentication deadline.
    const timedOut = await rawUpgrade(EXT_PORT, () => {});
    assert.equal(timedOut.closed, true, "an unauthenticated socket must be closed at the deadline");
  } finally {
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("W13 WebSocket: a fragmented message over the bridge limit is rejected", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ws-fragment-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true, maxMessageBytes: 128 });
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const token = await pairExtension(base, "chrome", "0.4.0", "instance-fragment-1111");
    let sawError = false;
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(EXT_PORT, "127.0.0.1");
      let shook = false;
      let buffer = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (!shook && buffer.includes("\r\n\r\n")) {
          shook = true;
          buffer = buffer.subarray(buffer.indexOf("\r\n\r\n") + 4);
          socket.write(maskedFrame(JSON.stringify({ type: "hello", token })));
          // Wait for hello_ack, then send two fragments whose combined size exceeds the limit.
          setTimeout(() => {
            socket.write(rawFrame(0x01, Buffer.alloc(100, 0x61), true));
            socket.write(rawFrame(0x80, Buffer.alloc(100, 0x62), true));
          }, 30);
        }
        if (buffer.toString("latin1").includes("message_too_large")) sawError = true;
      });
      socket.on("close", () => resolve());
      socket.on("error", () => resolve());
      socket.write(
        `GET /api/extension HTTP/1.1\r\nHost: 127.0.0.1:${EXT_PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n`
        + `Sec-WebSocket-Protocol: nexon-${EXTENSION_ID}\r\n\r\n`,
      );
      setTimeout(() => { socket.destroy(); reject(new Error("socket was not closed after an oversized fragmented message")); }, 3000).unref();
    });
    assert.equal(sawError, true, "the bridge reports message_too_large before closing");
  } finally {
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* ------------------------------------------------------------------ W20 connection settlement */

test("W20 settlement: replacing a connection or uninstalling settles its pending command", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ws-settle-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true });
  let first: WsClient | null = null;
  let second: WsClient | null = null;
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const token = await pairExtension(base, "chrome", "0.4.0", "instance-settle-1111");
    first = await connectExtension(EXT_PORT, token);
    const pending = bridge.request({ action: "click", text: "Go" }, "chrome") as Promise<Record<string, unknown>>;
    await first.waitFor((message) => message.type === "command");
    second = await connectExtension(EXT_PORT, token);
    const replaced = await settleWithin(pending);
    assert.equal(replaced.ok, false);
    assert.equal(replaced.phase, "sent");
    assert.equal(replaced.uncertain, true);
    await delay(30);
    assert.equal(second.messages.some((message) => message.type === "command"), false, "the old command is not replayed to the new connection");

    const uninstallPending = bridge.request({ action: "type", text: "x", label: "Name" }, "chrome") as Promise<Record<string, unknown>>;
    await second.waitFor((message) => message.type === "command");
    assert.equal(bridge.uninstall("chrome").ok, true);
    const uninstalled = await settleWithin(uninstallPending);
    assert.equal(uninstalled.ok, false);
    assert.equal(uninstalled.phase, "sent");
    assert.equal(uninstalled.uncertain, true);
  } finally {
    first?.close();
    second?.close();
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* ------------------------------------------------------------------ source shape checks for desktop shell */

test("hardening: built-in page state and phase fields stay conservative; gesture observations are not fabricated", () => {
  const extDir = path.join(process.cwd(), "desktop", "extension");
  const background = fs.readFileSync(path.join(extDir, "background.js"), "utf8");
  const main = fs.readFileSync(path.join(process.cwd(), "desktop", "app-main.js"), "utf8");

  assert.match(background, /dialogSupported: false/);
  assert.match(main, /dialogSupported: false/);
  assert.match(background, /error: "the shared tab could not be read"/);
  assert.match(main, /error: "the browser page could not be read"/);

  // A successful answer missing phase/uncertain must not be turned into committed.
  assert.doesNotMatch(main, /result\.ok === true\) return \{ \.\.\.result, phase: "committed"/);
  assert.match(main, /if \(result\.uncertain === true && typeof result\.phase !== "string"\) return \{ \.\.\.result, phase: "sent" \}/);

  // The swipe result says the page change was not confirmed, so it must not also say observed.
  const swipeAt = background.indexOf("page change not confirmed");
  assert.ok(swipeAt > 0);
  assert.doesNotMatch(background.slice(swipeAt - 300, swipeAt + 200), /observed:\s*true/);
  const mainSwipeAt = main.indexOf("swiped.note");
  assert.ok(mainSwipeAt > 0);
  assert.doesNotMatch(main.slice(mainSwipeAt - 200, mainSwipeAt + 200), /observed:\s*true/);

  // Both backends hold read/type to actually writable elements (native fields or contenteditable).
  assert.ok((background.match(/el\.isContentEditable === true/g) ?? []).length >= 2, "readPage and typePage share the writable filter");
  assert.ok((main.match(/el\.isContentEditable === true/g) ?? []).length >= 2, "built-in read and type share the writable filter");

  // The built-in browser holds every navigation (main frame and frames) through will-frame-navigate.
  assert.match(main, /contents\.on\("will-frame-navigate", guardPageNavigation\)/);
  assert.match(main, /contents\.on\("will-redirect", guardPageNavigation\)/);

  // The extension navigation listener decides synchronously from tracked tabs.
  const listenerAt = background.indexOf("chrome.webNavigation?.onBeforeNavigate?.addListener");
  assert.ok(listenerAt > 0);
  const listenerEnd = background.indexOf("void refreshTrackedTabs", listenerAt);
  assert.ok(listenerEnd > listenerAt);
  const listener = background.slice(listenerAt, listenerEnd);
  assert.match(listener, /trackedTabIds\.has\(details\.tabId\)/);
  assert.doesNotMatch(listener, /await /);

  // The built-in auto target selects one backend for the request and passes HTTP cancellation through.
  assert.match(main, /extensionBridge\.request\(args,\s*"auto",\s*\{\s*signal:/);
  assert.doesNotMatch(main, /extensionBridge\?\.hasClient\(\)\)\s*\{\s*const answer = await extensionBridge\.request\(args,\s*"auto"\)/);
  assert.match(main, /controller\.abort\(\)/);
  // The extension bridge sends cancel messages and the service worker keeps pending command state.
  assert.match(background, /message\?\.type === "cancel"/);
  assert.match(background, /pendingCommands/);
});

/* ------------------------------------------------------------------ second-review fixes */

test("W3 bridge: page_state forwards the Nexon session and falls back to the connection id", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-page-state-session-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true });
  let client: WsClient | null = null;
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const token = await pairExtension(base, "chrome", "0.4.0", "instance-page-state-1111");
    client = await connectExtension(EXT_PORT, token);

    const withSession = bridge.request({ action: "page_state", session: "nexon-session-7" }, "chrome") as Promise<Record<string, unknown>>;
    const first = await client.waitFor((message) => message.type === "command");
    const firstCommand = first.command as Record<string, unknown>;
    assert.equal(firstCommand.action, "page_state");
    assert.equal(firstCommand.session, "nexon-session-7");
    client.socket.write(maskedFrame(JSON.stringify({
      type: "result",
      id: firstCommand.id,
      result: { ok: true, loading: false, dialog: null, dialogSupported: false },
    })));
    assert.equal((await settleWithin(withSession)).ok, true);

    const withoutSession = bridge.request({ action: "page_state" }, "chrome") as Promise<Record<string, unknown>>;
    const second = await client.waitFor((message) => message.type === "command" && message !== first);
    const secondCommand = second.command as Record<string, unknown>;
    assert.equal(typeof secondCommand.session, "string");
    assert.ok(String(secondCommand.session).length > 0, "a command without a session falls back to the connection id");
    assert.notEqual(secondCommand.session, token, "the pairing token is never used as a session id");
    client.socket.write(maskedFrame(JSON.stringify({
      type: "result",
      id: secondCommand.id,
      result: { ok: true, loading: true, dialog: null, dialogSupported: false },
    })));
    assert.equal((await settleWithin(withoutSession)).ok, true);
  } finally {
    client?.close();
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("W20 bridge: the command carries the earliest deadline and a timeout sends cancel to the extension", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-bridge-deadline-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true });
  let client: WsClient | null = null;
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const token = await pairExtension(base, "chrome", "0.4.0", "instance-deadline-1111");
    client = await connectExtension(EXT_PORT, token);
    const requestedDeadline = Date.now() + 150;
    const pending = bridge.request({ action: "click", text: "Go", deadline_ms: requestedDeadline }, "chrome") as Promise<Record<string, unknown>>;
    const message = await client.waitFor((entry) => entry.type === "command");
    const command = message.command as Record<string, unknown>;
    const deadline = Number(command.deadline_ms);
    assert.ok(Number.isFinite(deadline), "the extension command always carries a deadline");
    assert.ok(deadline <= requestedDeadline, "the bridge uses the earlier of the request deadline and its own timeout");
    const cancel = await client.waitFor((entry) => entry.type === "cancel" && entry.id === command.id, 2000);
    assert.equal(cancel.id, command.id);
    const outcome = await settleWithin(pending, 1500);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.phase, "sent");
    assert.equal(outcome.uncertain, true);
  } finally {
    client?.close();
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("W20 bridge: cancelling the HTTP call sends cancel for the command id", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-bridge-abort-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true });
  let client: WsClient | null = null;
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const token = await pairExtension(base, "chrome", "0.4.0", "instance-abort-1111");
    client = await connectExtension(EXT_PORT, token);
    const controller = new AbortController();
    const pending = bridge.request({ action: "click", text: "Go" }, "chrome", { signal: controller.signal }) as Promise<Record<string, unknown>>;
    const message = await client.waitFor((entry) => entry.type === "command");
    const command = message.command as Record<string, unknown>;
    controller.abort();
    const outcome = await settleWithin(pending);
    assert.equal(outcome.ok, false);
    assert.match(String(outcome.note), /cancel/i);
    assert.equal(outcome.phase, "sent");
    assert.equal(outcome.uncertain, true);
    const cancel = await client.waitFor((entry) => entry.type === "cancel" && entry.id === command.id, 2000);
    assert.equal(cancel.id, command.id);
  } finally {
    client?.close();
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("W13 re-pair: pairing the same instance again revokes its old token and settles its pending command", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-bridge-repair-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true });
  let first: WsClient | null = null;
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const token1 = await pairExtension(base, "chrome", "0.4.0", "instance-repair-1111");
    first = await connectExtension(EXT_PORT, token1);
    const pending = bridge.request({ action: "click", text: "Go" }, "chrome") as Promise<Record<string, unknown>>;
    await first.waitFor((message) => message.type === "command");
    const token2 = await pairExtension(base, "chrome", "0.4.0", "instance-repair-1111");
    assert.notEqual(token2, token1, "re-pairing issues a new token");
    const settled = await settleWithin(pending);
    assert.equal(settled.ok, false);
    assert.equal(settled.phase, "sent");
    assert.equal(settled.uncertain, true);
    const headers = { "content-type": "application/json", "X-Nexon-Extension": EXTENSION_ID };
    const oldHello = await fetch(`${base}/api/extension/hello`, {
      method: "POST", headers, body: JSON.stringify({ browser: "chrome", version: "0.4.0", instanceId: "instance-repair-1111", token: token1 }),
    });
    assert.equal(oldHello.status, 403, "the revoked token is refused");
    const newHello = await fetch(`${base}/api/extension/hello`, {
      method: "POST", headers, body: JSON.stringify({ browser: "chrome", version: "0.4.0", instanceId: "instance-repair-1111", token: token2 }),
    });
    assert.equal(newHello.status, 200);
  } finally {
    first?.close();
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("W3/W21 page_state: the answer names the extension backend and a write after disconnect is refused", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-page-state-identity-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true });
  let client: WsClient | null = null;
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const token = await pairExtension(base, "chrome", "0.4.0", "instance-identity-1111");
    client = await connectExtension(EXT_PORT, token);

    const probe = bridge.request({ action: "page_state", session: "nexon-session-9" }, "chrome") as Promise<Record<string, unknown>>;
    const command = await client.waitFor((message) => message.type === "command");
    const commandId = String((command.command as Record<string, unknown>).id);
    client.socket.write(maskedFrame(JSON.stringify({
      type: "result",
      id: commandId,
      result: { ok: true, loading: false, dialog: null, dialogSupported: false },
    })));
    const state = await settleWithin(probe);
    assert.equal(state.ok, true);
    assert.equal(state.backendIdentity, "extension:instance-identity-1111");
    assert.doesNotMatch(String(state.backendIdentity), new RegExp(token), "the pairing token is not part of the identity");

    client.close();
    client = null;
    await delay(40);
    const refused = await bridge.request({
      action: "click",
      text: "Go",
      expectBackend: "extension:instance-identity-1111",
    }, "auto") as Record<string, unknown>;
    assert.equal(refused.ok, false);
    assert.equal(refused.phase, "not-started");
    assert.equal(refused.uncertain, false);
    assert.match(String(refused.note), /changed|check the page/i);
  } finally {
    client?.close();
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("W3/W21 expectBackend: a write checked on the builtin browser is refused once an extension answers", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-page-state-switch-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true });
  let client: WsClient | null = null;
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const token = await pairExtension(base, "chrome", "0.4.0", "instance-switch-1111");
    client = await connectExtension(EXT_PORT, token);
    const refused = await bridge.request({
      action: "click",
      text: "Go",
      expectBackend: "builtin",
    }, "auto") as Record<string, unknown>;
    assert.equal(refused.ok, false);
    assert.equal(refused.phase, "not-started");
    assert.equal(refused.uncertain, false);
    assert.equal(refused.code, undefined);
    await delay(30);
    assert.equal(client.messages.some((message) => message.type === "command"), false, "no command reached the extension");

    // Without expectBackend the same auto write still routes to the extension.
    const allowed = bridge.request({ action: "read", target: "auto" }, "auto") as Promise<Record<string, unknown>>;
    const command = await client.waitFor((message) => message.type === "command");
    const id = String((command.command as Record<string, unknown>).id);
    client.socket.write(maskedFrame(JSON.stringify({ type: "result", id, result: { ok: true, text: "hi" } })));
    assert.equal((await settleWithin(allowed)).ok, true);
  } finally {
    client?.close();
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("W3/W21 builtin page_state: the builtin answer names the builtin backend", () => {
  const main = fs.readFileSync(path.join(process.cwd(), "desktop", "app-main.js"), "utf8");
  assert.match(main, /const BUILTIN_BACKEND_IDENTITY = "builtin"/);
  assert.match(main, /backendIdentity: BUILTIN_BACKEND_IDENTITY/);
  assert.match(main, /expectBackend !== BUILTIN_BACKEND_IDENTITY/);
});
