import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const EXT_PORT = 47911;
process.env.NEXON_EXTENSION_PORT = String(EXT_PORT);
const { createExtensionBridge, EXTENSION_ID, versionAtLeast } = await import("../desktop/browser-extension.js");
const { runBrowser } = await import("../src/tools/browser.js");

interface BridgeStatus {
  port: number;
  extensionId: string;
  browsers: Array<{ id: string; connected: boolean; extensionInstalled: boolean }>;
}

/** Pair an extension instance through the desktop confirmation flow and return its token. */
async function pairExtension(base: string, browser: string, version: string, instanceId: string): Promise<string> {
  const headers = { "content-type": "application/json", "X-Nexon-Extension": EXTENSION_ID };
  // The extension generates the pairing code itself and shows it in its popup; the desktop dialog
  // echoes it. The server never returns the code, so a caller cannot read it back from a response.
  const pairingCode = "PAIRCODE1";
  const first = await fetch(`${base}/api/extension/hello`, {
    method: "POST", headers, body: JSON.stringify({ browser, version, instanceId, pairingCode }),
  });
  assert.equal(first.status, 403, "a first connection must be paired");
  const challenge = await first.json() as { code?: string; pairingCode?: string };
  assert.equal(challenge.code, "pairing_required");
  assert.equal(challenge.pairingCode, undefined, "the server never returns the pairing code");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const paired = await fetch(`${base}/api/extension/hello`, {
    method: "POST", headers, body: JSON.stringify({ browser, version, instanceId, pairingCode }),
  });
  assert.equal(paired.status, 200);
  return (await paired.json() as { token: string }).token;
}

test("extension bridge: starts off clean, requires the extension header, and routes commands", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-extension-bridge-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true });
  try {
    assert.equal(await bridge.start(), true);
    const status = bridge.status() as BridgeStatus;
    assert.equal(status.port, EXT_PORT);
    assert.equal(status.extensionId, EXTENSION_ID);
    assert.equal(status.browsers.length, 2);
    assert.ok(status.browsers.every((row) => row.extensionInstalled === false && row.connected === false), "nothing is installed or connected before the person installs");
    assert.equal(fs.existsSync(path.join(userData, "browser-extension")), false, "starting the bridge writes nothing");

    const base = `http://127.0.0.1:${EXT_PORT}`;
    const ping = await fetch(`${base}/api/extension/ping`);
    assert.equal(ping.status, 200);
    assert.equal((await ping.json() as { app: string }).app, "nexon");

    const refused = await fetch(`${base}/api/extension/hello`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ browser: "chrome" }),
    });
    assert.equal(refused.status, 403, "an extension call without the fixed id header is refused");

    const token = await pairExtension(base, "chrome", "0.1.0", "instance-bridge-1111");
    assert.ok(token.length >= 32);
    // Registered by HTTP hello but not yet connected over WebSocket: not ready for commands.
    assert.equal(bridge.hasClient("chrome"), false);
    assert.equal((bridge.status() as BridgeStatus).browsers.find((row) => row.id === "chrome")?.connected, false);
    const notReady = await bridge.request({ action: "read" }, "chrome");
    assert.equal(notReady.ok, false);
    assert.equal(notReady.phase, "not-started");
    assert.equal(notReady.uncertain, false);

    // A command is delivered over WebSocket right after the token registers, and its result comes
    // back on the same socket. Client frames are masked with the RFC 6455 length forms.
    const maskedFrame = (text: string): Buffer => {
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
    };
    let pending: Promise<{ ok: boolean; text: string }> | null = null;
    const wsKey = crypto.randomBytes(16).toString("base64");
    const command = await new Promise<{ command: { id: string; action: string } }>((resolve, reject) => {
      const socket = net.connect(EXT_PORT, "127.0.0.1");
      let shook = false;
      let buffer = Buffer.alloc(0);
      let outcome: { ok: boolean; text: string } | null = null;
      const finish = () => { try { socket.destroy(); } catch { /* closed */ } };
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (!shook && buffer.includes("\r\n\r\n")) {
          shook = true;
          buffer = buffer.subarray(buffer.indexOf("\r\n\r\n") + 4);
          socket.write(maskedFrame(JSON.stringify({ type: "hello", token })));
        }
        if (!shook) return;
        while (buffer.length >= 2) {
          const len = buffer[1] & 0x7f;
          const offset = len < 126 ? 2 : len === 126 ? 4 : 10;
          const size = len < 126 ? len : len === 126 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
          if (buffer.length < offset + size) return;
          const text = buffer.subarray(offset, offset + size).toString("utf8");
          buffer = buffer.subarray(offset + size);
          const message = JSON.parse(text);
          if (message.type === "hello_ack" && pending === null) {
            pending = bridge.request({ action: "read" }, "chrome") as Promise<{ ok: boolean; text: string }>;
            void pending.then((result) => { outcome = result; finish(); }, reject);
          }
          if (message.type === "command" && pending !== null) {
            socket.write(maskedFrame(JSON.stringify({
              type: "result",
              id: message.command.id,
              result: { ok: true, url: "https://example.com", title: "Example", text: "hello" },
            })));
            resolve(message);
            return;
          }
          if (outcome) return;
        }
      });
      socket.on("error", reject);
      socket.write(
        `GET /api/extension HTTP/1.1\r\nHost: 127.0.0.1:${EXT_PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: nexon-${EXTENSION_ID}\r\n\r\n`,
      );
      setTimeout(() => reject(new Error("no command frame")), 5000).unref();
    });
    assert.equal(command.command.action, "read");
    assert.equal(bridge.hasClient("chrome"), true);
    assert.equal((bridge.status() as BridgeStatus).browsers.find((row) => row.id === "chrome")?.connected, true);
    const outcome = await pending! as { ok: boolean; text: string };
    assert.equal(outcome.ok, true);
    assert.equal(outcome.text, "hello");

    const missing = await bridge.request({ action: "read" }, "edge");
    assert.equal(missing.ok, false);
    assert.match(missing.note, /no edge extension is connected/);

    // Re-register and connect over WebSocket: `auto` must route to the live client and
    // reassemble fragmented RFC 6455 continuation frames (`FIN=0` + `opcode=0`).
    const autoToken = await pairExtension(base, "chrome", "0.2.5", "instance-bridge-2222");
    const maskedRaw = (firstByte: number, payload: Buffer): Buffer => {
      const mask = crypto.randomBytes(4);
      const masked = Buffer.from(payload);
      for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
      const header = Buffer.from([firstByte, 0x80 | payload.length]);
      return Buffer.concat([header, mask, masked]);
    };
    const autoOutcome = await new Promise<{ ok: boolean; text: string }>((resolve, reject) => {
      const wsKey2 = crypto.randomBytes(16).toString("base64");
      const socket = net.connect(EXT_PORT, "127.0.0.1");
      let shook = false;
      let sawAck = false;
      let buffer = Buffer.alloc(0);
      let reqPending: Promise<unknown> | null = null;
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (!shook && buffer.includes("\r\n\r\n")) {
          shook = true;
          buffer = buffer.subarray(buffer.indexOf("\r\n\r\n") + 4);
          socket.write(maskedFrame(JSON.stringify({ type: "hello", token: autoToken })));
        }
        if (!shook) return;
        while (buffer.length >= 2) {
          const len = buffer[1] & 0x7f;
          const offset = len < 126 ? 2 : len === 126 ? 4 : 10;
          const size = len < 126 ? len : len === 126 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
          if (buffer.length < offset + size) return;
          const text = buffer.subarray(offset, offset + size).toString("utf8");
          buffer = buffer.subarray(offset + size);
          const message = JSON.parse(text);
          if (message.type === "hello_ack") {
            sawAck = true;
            assert.equal(bridge.hasClient("auto"), true);
            reqPending = bridge.request({ action: "read", target: "auto" }, "auto");
          } else if (message.type === "command") {
            const body = JSON.stringify({
              type: "result",
              id: message.command.id,
              result: { ok: true, url: "https://example.com", title: "Example", text: "fragmented-auto" },
            });
            const split = Math.floor(body.length / 2);
            socket.write(maskedRaw(0x01, Buffer.from(body.slice(0, split))));
            socket.write(maskedRaw(0x80, Buffer.from(body.slice(split))));
            void reqPending!.then((res) => {
              try { socket.destroy(); } catch { /* closed */ }
              resolve(res as { ok: boolean; text: string });
            }, reject);
            return;
          }
        }
      });
      socket.on("error", reject);
      socket.write(
        `GET /api/extension HTTP/1.1\r\nHost: 127.0.0.1:${EXT_PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${wsKey2}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: nexon-${EXTENSION_ID}\r\n\r\n`,
      );
      setTimeout(() => reject(new Error(`auto request timeout (sawAck=${sawAck})`)), 5000).unref();
    });
    assert.equal(autoOutcome.ok, true);
    assert.equal(autoOutcome.text, "fragmented-auto");

    // Uninstall removes the copied folder and disconnects that browser.
    fs.mkdirSync(path.join(userData, "browser-extension", "chrome"), { recursive: true });
    fs.writeFileSync(path.join(userData, "browser-extension", "chrome", "manifest.json"), "{}");
    assert.equal(bridge.uninstall("chrome").ok, true);
    assert.equal(fs.existsSync(path.join(userData, "browser-extension", "chrome")), false);
    assert.equal(bridge.hasClient("chrome"), false);
  } finally {
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("extension bridge: an old extension that predates swipe is told to reload", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-extension-old-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true });
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const token = await pairExtension(base, "chrome", "0.2.9", "instance-old-1111");
    let openSocket: net.Socket | null = null;
    await new Promise<void>((resolve, reject) => {
      const wsKey = crypto.randomBytes(16).toString("base64");
      const socket = net.connect(EXT_PORT, "127.0.0.1");
      openSocket = socket;
      let shook = false;
      let buffer = Buffer.alloc(0);
      const finish = () => { try { socket.destroy(); } catch { /* closed */ } };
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
        if (buffer.includes("hello_ack")) resolve();
      });
      socket.on("error", reject);
      socket.write(
        `GET /api/extension HTTP/1.1\r\nHost: 127.0.0.1:${EXT_PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: nexon-${EXTENSION_ID}\r\n\r\n`,
      );
      setTimeout(() => { finish(); reject(new Error("hello_ack timeout")); }, 3000).unref();
    });
    assert.equal(versionAtLeast("0.2.9", [0, 3, 1]), false);
    assert.equal(versionAtLeast("0.3.0", [0, 3, 1]), false, "0.3.0 never shipped the fixed swipe");
    assert.equal(versionAtLeast("0.3.1", [0, 3, 1]), true);
    assert.equal(versionAtLeast("1.0.0", [0, 3, 1]), true);
    const refusal = await bridge.request({ action: "swipe", direction: "left" }, "chrome");
    assert.equal(refusal.ok, false);
    assert.match(String(refusal.note), /version 0\.2\.9.*reload the unpacked extension/);
    try { openSocket?.destroy(); } catch { /* closed */ }
  } finally {
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("browser tool: target selects the extension and rejects unknown names", async () => {
  let seen: Record<string, unknown> | null = null;
  const fakeFetch = (async (_url: string, init?: RequestInit) => {
    seen = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(JSON.stringify({ ok: true, url: "https://example.com", title: "Example", text: "hi" }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const bridge = { url: "http://127.0.0.1:1", token: "t" };
  const bad = await runBrowser({ action: "read", target: "safari" }, { bridge, fetch: fakeFetch });
  assert.equal(bad.ok, false);
  assert.match(bad.text, /target/);
  assert.equal(seen, null);

  const explicit = await runBrowser({ action: "open", url: "https://example.com", target: "chrome" }, { bridge, fetch: fakeFetch });
  assert.equal(explicit.ok, true);
  assert.equal(seen?.target, "chrome", "an explicit target travels to the desktop bridge");

  const byDefault = await runBrowser({ action: "read" }, { bridge, fetch: fakeFetch, target: "edge" });
  assert.equal(byDefault.ok, true);
  assert.equal(seen?.target, "edge", "the setting's default target is sent when the call names none");
  assert.equal(seen?.action, "read");
});

test("extension package: keeps fixed key, enables browser i18n across 6 locales, and stays in sync", () => {
  const extDir = path.join(process.cwd(), "desktop", "extension");
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, "manifest.json"), "utf8")) as {
    default_locale?: string;
    key?: string;
    description?: string;
    action?: { default_title?: string };
    version?: string;
  };
  assert.equal(manifest.default_locale, "en");
  assert.ok(manifest.key && manifest.key.length > 100, "extension public key must remain set so EXTENSION_ID stays stable");
  assert.equal(manifest.description, "__MSG_extDescription__");
  assert.equal(manifest.action?.default_title, "__MSG_extTitle__");
  assert.equal(manifest.version, "0.4.0");

  const locales = ["en", "zh_CN", "ja", "ko", "fr", "es"];
  const readMessages = (locale: string) =>
    JSON.parse(fs.readFileSync(path.join(extDir, "_locales", locale, "messages.json"), "utf8")) as Record<string, { message?: string }>;
  const base = readMessages("en");
  const baseKeys = Object.keys(base).sort();
  assert.ok(baseKeys.length > 0);
  for (const locale of locales) {
    const messages = readMessages(locale);
    assert.deepEqual(Object.keys(messages).sort(), baseKeys, `${locale} locale must match en keys`);
    for (const key of baseKeys) {
      assert.equal(typeof messages[key]?.message, "string", `${locale}.${key} has message`);
      assert.ok((messages[key]?.message ?? "").trim().length > 0, `${locale}.${key} is non-empty`);
    }
  }

  const popupHtml = fs.readFileSync(path.join(extDir, "popup.html"), "utf8");
  const popupJs = fs.readFileSync(path.join(extDir, "popup.js"), "utf8");
  for (const match of popupHtml.matchAll(/data-i18n="([^"]+)"/g)) {
    assert.ok(base[match[1]], `popup.html key missing in en/messages.json: ${match[1]}`);
  }
  for (const match of popupJs.matchAll(/\bt\("([^"]+)"/g)) {
    assert.ok(base[match[1]], `popup.js key missing in en/messages.json: ${match[1]}`);
  }
  // Ensure FALLBACK_MESSAGES keys align with the catalog too.
  assert.match(popupJs, /chrome\.i18n\?\.getUILanguage/);
  assert.match(popupJs, /chrome\.runtime\?\.onMessage\?\.addListener/);
  assert.match(popupJs, /stopBtn\.disabled = busy \|\| !controlled/);

  const bgJs = fs.readFileSync(path.join(extDir, "background.js"), "utf8");
  assert.match(bgJs, /connecting: Boolean\(startPromise\)/);
  assert.match(bgJs, /isShareableUrl/);
  assert.match(bgJs, /entry\.suppressed = true/);
});

test("extension bridge: uninstall destroys live WebSocket for that browser", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-extension-uninstall-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true });
  let closed = false;
  try {
    assert.equal(await bridge.start(), true);
    const token = await pairExtension(`http://127.0.0.1:${EXT_PORT}`, "edge", "0.2.9", "instance-uninstall-1111");
    await new Promise<void>((resolve, reject) => {
      const wsKey = crypto.randomBytes(16).toString("base64");
      const socket = net.connect(EXT_PORT, "127.0.0.1");
      let shook = false;
      let buffer = Buffer.alloc(0);
      socket.on("close", () => { closed = true; });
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
        if (buffer.includes("hello_ack")) resolve();
      });
      socket.on("error", reject);
      socket.write(
        `GET /api/extension HTTP/1.1\r\nHost: 127.0.0.1:${EXT_PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: nexon-${EXTENSION_ID}\r\n\r\n`,
      );
      setTimeout(() => reject(new Error("hello_ack timeout")), 3000).unref();
    });
    assert.equal(bridge.uninstall("edge").ok, true);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(closed, true, "uninstall must close the browser's active WebSocket");
    assert.equal(bridge.hasClient("edge"), false);
  } finally {
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
