import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  DEFAULT_SNAPSHOT_REVISION,
  createBrowserSnapshot,
  pageIsBlocked,
  parseBrowserDialog,
  readPageState,
  selectControl,
  type BrowserPageProbe,
  type BrowserTransport,
  type BrowserTransportReply,
  type BrowserTransportRequest,
} from "../src/browser-core.js";
import { BrowserWriteLedger, classifyWriteOutcome } from "../src/browser-write-ledger.js";
import { runBrowser } from "../src/tools/browser.js";

const EXT_PORT = 47915;
process.env.NEXON_EXTENSION_PORT = String(EXT_PORT);
const { createExtensionBridge, EXTENSION_ID } = await import("../desktop/browser-extension.js");

const EXT_DIR = path.join(process.cwd(), "desktop", "extension");
const BRIDGE = { url: "http://127.0.0.1:5555", token: "secret-token" };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

interface WsClient {
  socket: net.Socket;
  messages: Array<Record<string, unknown>>;
  waitFor: (predicate: (message: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  respond: (id: string, result: Record<string, unknown>) => void;
  close: () => void;
}

/** Connect a fake extension WebSocket and complete its hello handshake. */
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
      respond: (id, result) => {
        if (socket.destroyed) return;
        socket.write(maskedFrame(JSON.stringify({ type: "result", id, result })));
      },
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
  // The extension generates the pairing code; the desktop dialog echoes it and the server never
  // returns it in a response.
  const pairingCode = "PAIRCODE4";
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

function settleWithin<T>(promise: Promise<T>, timeoutMs = 1000): Promise<T> {
  return Promise.race([
    promise,
    delay(timeoutMs).then(() => { throw new Error(`promise did not settle within ${timeoutMs} ms`); }),
  ]);
}

/* ------------------------------------------------------------------ W17 strict parameters */

test("W17 browser parameters: each action accepts only its own fields, with type and length checks", async () => {
  let calls = 0;
  const seen: Array<Record<string, unknown>> = [];
  const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    seen.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return Response.json({ ok: true, url: "https://example.com/", phase: "committed", uncertain: false });
  }) as typeof fetch;

  const refused: Array<[unknown, RegExp]> = [
    [{ action: "read", text: "x" }, /"text" is not used with "read"/],
    [{ action: "click", text: "Go", label: "x" }, /"label" is not used with "click"/],
    [{ action: "open", url: "https://example.com/", offset: 1 }, /"offset" is not used with "open"/],
    [{ action: "type", text: "x", label: "Name", selector: "#a" }, /"selector" is not used with "type"/],
    [{ action: "click", text: "Go", index: 0 }, /"index" is not used with "click"/],
    [{ action: "open", url: 42 }, /needs a url/],
    [{ action: "click", text: ["Go"] }, /visible text/],
    [{ action: "press", key: 42 }, /needs a key/],
    [{ action: "read", offset: "1" }, /non-negative integer/],
    [{ action: "wait", timeout_ms: "1000" }, /between 200 and 10000/],
    [{ action: "scroll", direction: 5 }, /direction must be one of/],
    [{ action: "open", url: `https://example.com/${"a".repeat(4100)}` }, /longer than 4096/],
    [{ action: "click", text: "a".repeat(501) }, /longer than 500/],
    [{ action: "type", text: "a".repeat(10_001) }, /longer than 10000/],
    [{ action: "type", text: "x", label: "a".repeat(301) }, /longer than 300/],
    [{ action: "press", key: "a".repeat(41) }, /longer than 40/],
    [{ action: "wait", text: "a".repeat(501) }, /longer than 500/],
    [{ action: "type", text: "x", index: 12 }, /integer from 0 to 11/],
    [{ action: "hover" }, /unknown action/],
  ];
  for (const [args, pattern] of refused) {
    const result = await runBrowser(args, { bridge: BRIDGE, fetch: fakeFetch });
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.match(result.text, pattern, `${JSON.stringify(args)}: ${result.text}`);
  }
  assert.equal(calls, 0, "no malformed call reached the bridge");

  const typed = await runBrowser({ action: "type", text: "Ada", label: "Name", index: 1 }, { bridge: BRIDGE, fetch: fakeFetch });
  assert.equal(typed.ok, true, typed.text);
  assert.equal(calls, 1);
  assert.equal(seen[0].index, 1, "a valid index travels to the backend");
  assert.equal(seen[0].text, "Ada");
});

/* ------------------------------------------------------------------ W18 ledger identity */

test("W18 write ledger: different pages, documents, targets and sessions do not block each other", async () => {
  let sends = 0;
  const transport: BrowserTransport = {
    async send({ payload }): Promise<BrowserTransportReply> {
      sends += 1;
      if (sends === 1) throw new Error("socket hang up");
      return { status: 200, body: { ok: true, url: "https://b.example/", phase: "committed", uncertain: false } };
    },
  };

  // Same action, same label: page A's uncertain write does not block page B.
  const ledger = new BrowserWriteLedger({ now: () => 1000 });
  ledger.observePage({ url: "https://a.example/" });
  const first = await runBrowser({ action: "type", text: "x", label: "Name" }, { bridge: null, transport, writeLedger: ledger });
  assert.equal(first.ok, false);
  const blocked = await runBrowser({ action: "type", text: "x", label: "Name" }, { bridge: null, transport, writeLedger: ledger });
  assert.equal(blocked.ok, false);
  assert.match(blocked.text, /may already have happened/);
  assert.equal(sends, 1, "page A retry was blocked before sending");
  ledger.observePage({ url: "https://b.example/" });
  const allowed = await runBrowser({ action: "type", text: "x", label: "Name" }, { bridge: null, transport, writeLedger: ledger });
  assert.equal(allowed.ok, true, allowed.text);
  assert.equal(sends, 2);

  // Different document ids on the same page URL are separate keys.
  let docSends = 0;
  const docTransport: BrowserTransport = {
    async send(): Promise<BrowserTransportReply> {
      docSends += 1;
      if (docSends === 1) throw new Error("socket hang up");
      return { status: 200, body: { ok: true, url: "https://a.example/", phase: "committed", uncertain: false } };
    },
  };
  const docLedger = new BrowserWriteLedger();
  docLedger.observePage({ documentId: "doc-1" });
  await runBrowser({ action: "click", text: "Send" }, { bridge: null, transport: docTransport, writeLedger: docLedger });
  docLedger.observePage({ documentId: "doc-2" });
  const docAllowed = await runBrowser({ action: "click", text: "Send" }, { bridge: null, transport: docTransport, writeLedger: docLedger });
  assert.equal(docAllowed.ok, true, docAllowed.text);
  assert.equal(docSends, 2);

  // Another target and another bridge identity are separate keys.
  let targetSends = 0;
  const targetTransport: BrowserTransport = {
    async send(): Promise<BrowserTransportReply> {
      targetSends += 1;
      if (targetSends === 1) throw new Error("socket hang up");
      return { status: 200, body: { ok: true, url: "https://a.example/", phase: "committed", uncertain: false } };
    },
  };
  const targetLedger = new BrowserWriteLedger();
  targetLedger.observePage({ url: "https://a.example/" });
  await runBrowser({ action: "click", text: "Send" }, { bridge: null, transport: targetTransport, writeLedger: targetLedger, target: "builtin" });
  const otherTarget = await runBrowser(
    { action: "click", text: "Send" },
    { bridge: null, transport: targetTransport, writeLedger: targetLedger, target: "chrome" },
  );
  assert.equal(otherTarget.ok, true, otherTarget.text);
  assert.equal(targetSends, 2);

  let otherBackendSends = 0;
  const backendTransport: BrowserTransport = {
    async send(): Promise<BrowserTransportReply> {
      otherBackendSends += 1;
      if (otherBackendSends === 1) throw new Error("socket hang up");
      return { status: 200, body: { ok: true, url: "https://a.example/", phase: "committed", uncertain: false } };
    },
  };
  const backendLedger = new BrowserWriteLedger();
  backendLedger.observePage({ url: "https://a.example/" });
  await runBrowser(
    { action: "click", text: "Send" },
    { bridge: { url: "http://127.0.0.1:1111", token: "a" }, transport: backendTransport, writeLedger: backendLedger },
  );
  const differentBridge = await runBrowser(
    { action: "click", text: "Send" },
    { bridge: { url: "http://127.0.0.1:2222", token: "b" }, transport: backendTransport, writeLedger: backendLedger },
  );
  assert.equal(differentBridge.ok, true, differentBridge.text);
  assert.equal(otherBackendSends, 2);
});

test("W18 write ledger: an in-flight write holds its key and two sessions do not share entries", async () => {
  let resolveSend: ((reply: BrowserTransportReply) => void) | null = null;
  const transports: Array<Record<string, unknown>> = [];
  const slow: BrowserTransport = {
    send({ payload }) {
      transports.push(payload);
      return new Promise((resolve) => { resolveSend = resolve; });
    },
  };
  const ledger = new BrowserWriteLedger();
  ledger.observePage({ url: "https://a.example/" });
  const first = runBrowser({ action: "click", text: "Send" }, { bridge: null, transport: slow, writeLedger: ledger });
  while (transports.length === 0) await delay(1);
  const second = await runBrowser({ action: "click", text: "Send" }, { bridge: null, transport: slow, writeLedger: ledger });
  assert.equal(second.ok, false);
  assert.match(second.text, /already in progress/i);
  assert.equal(transports.length, 1, "the concurrent duplicate never reached the transport");
  resolveSend?.({ status: 200, body: { ok: true, url: "https://a.example/", phase: "committed", uncertain: false } });
  const firstOutcome = await first;
  assert.equal(firstOutcome.ok, true, firstOutcome.text);

  // A second Agent/session ledger has its own entries.
  let sessionSends = 0;
  const sessionTransport: BrowserTransport = {
    async send(): Promise<BrowserTransportReply> {
      sessionSends += 1;
      if (sessionSends === 1) throw new Error("socket hang up");
      return { status: 200, body: { ok: true, url: "https://a.example/", phase: "committed", uncertain: false } };
    },
  };
  const sessionA = new BrowserWriteLedger();
  const sessionB = new BrowserWriteLedger();
  sessionA.observePage({ url: "https://a.example/" });
  sessionB.observePage({ url: "https://a.example/" });
  const failed = await runBrowser({ action: "type", text: "x", label: "Name" }, { bridge: null, transport: sessionTransport, writeLedger: sessionA });
  assert.equal(failed.ok, false);
  const independent = await runBrowser({ action: "type", text: "x", label: "Name" }, { bridge: null, transport: sessionTransport, writeLedger: sessionB });
  assert.equal(independent.ok, true, "session B is not blocked by session A");
});

/* ------------------------------------------------------------------ W19 explicit phase/uncertain */

test("W19 write classification: explicit uncertain/phase only, never an English-note regex", async () => {
  const uncertain = classifyWriteOutcome({ sent: true, ok: false, uncertain: true, note: "nothing clickable says that" });
  assert.equal(uncertain.outcome, "uncertain");
  assert.equal(uncertain.retryable, false);

  // The same alarming wording stays a certain refusal when the backend says not-started and certain.
  const definite = classifyWriteOutcome({
    sent: true, ok: false, phase: "not-started", uncertain: false,
    note: "the browser did not answer in time; connection lost",
  });
  assert.equal(definite.outcome, "refused");
  assert.equal(definite.retryable, true);

  // Missing fields on a write answer are uncertain, even when ok is true.
  assert.equal(classifyWriteOutcome({ sent: true, ok: true }).outcome, "uncertain");
  assert.equal(classifyWriteOutcome({ sent: true, ok: true, phase: "sent", uncertain: false }).outcome, "uncertain");
  assert.equal(classifyWriteOutcome({ sent: true, ok: true, phase: "committed", uncertain: false }).outcome, "succeeded");

  const ledger = new BrowserWriteLedger();
  let sends = 0;
  const transport: BrowserTransport = {
    async send(): Promise<BrowserTransportReply> {
      sends += 1;
      return { status: 200, body: { ok: false, uncertain: true, note: "nothing clickable says that" } };
    },
  };
  const first = await runBrowser({ action: "click", text: "Send" }, { bridge: null, transport, writeLedger: ledger });
  assert.equal(first.ok, false);
  assert.equal(ledger.entries()[0]?.outcome, "uncertain");
  const retry = await runBrowser({ action: "click", text: "Send" }, { bridge: null, transport, writeLedger: ledger });
  assert.equal(retry.ok, false);
  assert.match(retry.text, /may already have happened/);
  assert.equal(sends, 1, "the retry was blocked without needing words in the note");

  const missingLedger = new BrowserWriteLedger();
  let missingSends = 0;
  const missingTransport: BrowserTransport = {
    async send(): Promise<BrowserTransportReply> {
      missingSends += 1;
      return { status: 200, body: { ok: true, url: "https://example.com/" } };
    },
  };
  await runBrowser({ action: "click", text: "Send" }, { bridge: null, transport: missingTransport, writeLedger: missingLedger });
  assert.equal(missingLedger.entries()[0]?.outcome, "uncertain", "a missing phase/uncertain is uncertain");
  const recheck = await runBrowser({ action: "click", text: "Send" }, { bridge: null, transport: missingTransport, writeLedger: missingLedger });
  assert.equal(recheck.ok, false);
  assert.equal(missingSends, 1);
});

/* ------------------------------------------------------------------ W20 deadlines and cancellation */

test("W20 deadline: the tool passes one shared deadline to the transport and bridge", async () => {
  let request: BrowserTransportRequest | null = null;
  const transport: BrowserTransport = {
    async send(input) {
      request = input;
      return { status: 200, body: { ok: true, url: "https://example.com/", title: "Example", text: "hi" } };
    },
  };
  await runBrowser({ action: "read" }, { bridge: null, transport });
  assert.equal(typeof request?.deadlineMs, "number");
  assert.ok((request?.deadlineMs as number) > Date.now() - 1000);

  let body: Record<string, unknown> | null = null;
  const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return Response.json({ ok: true, url: "https://example.com/", title: "Example", text: "hi" });
  }) as typeof fetch;
  await runBrowser({ action: "read" }, { bridge: BRIDGE, fetch: fakeFetch });
  assert.equal(typeof body?.deadline_ms, "number", "the bridge payload carries the shared deadline");

  const background = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf8");
  assert.match(background, /command\.deadline_ms/, "the extension honors the command deadline");
});

test("W20 cancellation: a disconnected or stopped extension bridge settles pending requests at once", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-p2-w20-"));
  const bridge = createExtensionBridge({ userData, requestPairing: async () => true });
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const token = await pairExtension(base, "chrome", "0.4.0", "instance-p2-w20-1111");
    let client = await connectExtension(EXT_PORT, token);
    try {
      // Socket disconnect settles the pending command rather than waiting for the timeout.
      const pending = bridge.request({ action: "click", text: "Send" }, "chrome") as Promise<Record<string, unknown>>;
      await client.waitFor((message) => message.type === "command");
      client.close();
      const outcome = await settleWithin(pending);
      assert.equal(outcome.ok, false);
      assert.equal(outcome.phase, "sent");
      assert.equal(outcome.uncertain, true);

      client = await connectExtension(EXT_PORT, token);
      const late = await bridge.request({ action: "read", deadline_ms: Date.now() - 1000 }, "chrome") as Record<string, unknown>;
      assert.equal(late.ok, false);
      assert.equal(late.phase, "not-started");
      assert.equal(late.uncertain, false);

      // stop() settles every pending request synchronously.
      const stopped = bridge.request({ action: "click", text: "Send" }, "chrome") as Promise<Record<string, unknown>>;
      await client.waitFor((message) => message.type === "command");
      const started = Date.now();
      bridge.stop();
      const settled = await settleWithin(stopped);
      assert.ok(Date.now() - started < 500, "stop() settled the pending request without a timeout");
      assert.equal(settled.ok, false);
      assert.equal(settled.phase, "sent");
      assert.equal(settled.uncertain, true);
    } finally {
      client.close();
    }
  } finally {
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* ------------------------------------------------------------------ W21 three states and fixed backend */

test("W21 extension bridge: registered is not ready, the chosen backend is fixed, and stale clients are pruned", async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-p2-w21-"));
  const bridge = createExtensionBridge({
    userData,
    requestPairing: async () => true,
    heartbeatMs: 25,
    heartbeatDeadlineMs: 400,
  });
  let chrome: WsClient | null = null;
  let edge: WsClient | null = null;
  try {
    assert.equal(await bridge.start(), true);
    const base = `http://127.0.0.1:${EXT_PORT}`;
    const chromeToken = await pairExtension(base, "chrome", "0.4.0", "instance-p2-w21-chrome");
    let status = bridge.status() as { browsers: Array<Record<string, unknown>> };
    const chromeRow = () => status.browsers.find((row) => row.id === "chrome")!;
    assert.equal(chromeRow().registered, true);
    assert.equal(chromeRow().connected, false);
    assert.equal(chromeRow().state, "registered");
    assert.equal(bridge.hasClient("chrome"), false, "HTTP registration alone is not usable");
    const unready = await bridge.request({ action: "read" }, "chrome") as Record<string, unknown>;
    assert.equal(unready.ok, false);
    assert.equal(unready.phase, "not-started");
    assert.equal(unready.uncertain, false);
    assert.match(String(unready.note), /no chrome extension is connected/);

    const edgeToken = await pairExtension(base, "edge", "0.4.0", "instance-p2-w21-edge");
    chrome = await connectExtension(EXT_PORT, chromeToken);
    edge = await connectExtension(EXT_PORT, edgeToken);
    status = bridge.status() as { browsers: Array<Record<string, unknown>> };
    assert.equal(status.browsers.find((row) => row.id === "chrome")?.state, "ready");
    assert.equal(bridge.hasClient("auto"), true);

    const late = await bridge.request({ action: "read", deadline_ms: Date.now() - 1000 }, "auto") as Record<string, unknown>;
    assert.equal(late.ok, false);
    assert.equal(late.phase, "not-started");
    assert.equal(late.uncertain, false);

    // Target auto chooses one ready client and keeps it for the whole request.
    const pending = bridge.request({ action: "click", text: "Go" }, "auto") as Promise<Record<string, unknown>>;
    const command = await chrome.waitFor((message) => message.type === "command");
    assert.equal((command.command as Record<string, unknown>).action, "click");
    await delay(30);
    assert.equal(edge.messages.some((message) => message.type === "command"), false, "the other ready client got no copy");
    chrome.close();
    const outcome = await settleWithin(pending);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.phase, "sent");
    assert.equal(outcome.uncertain, true);
    await delay(30);
    assert.equal(edge.messages.some((message) => message.type === "command"), false, "a dropped request is not rerouted");
    assert.equal(edge.messages.some((message) => message.type === "result"), false);

    // No heartbeats from the client: past the deadline the registration is removed.
    await delay(560);
    status = bridge.status() as { browsers: Array<Record<string, unknown>> };
    for (const row of status.browsers) {
      assert.equal(row.connected, false, `${String(row.id)} is not ready after the heartbeat deadline`);
      assert.equal(row.registered, false, `${String(row.id)} registration is removed after the deadline`);
      assert.equal(row.state, "disconnected");
    }
    assert.equal(bridge.hasClient("auto"), false);
  } finally {
    chrome?.close();
    edge?.close();
    bridge.stop();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* ------------------------------------------------------------------ W22 control list and type rules */

test("W22 controls: read lists exactly the typable fields, and duplicates require exact name or index", () => {
  assert.deepEqual(selectControl(["Email", "Password"], { label: "Email" }), { ok: true, index: 0 });
  // An exact name wins over a partial match of another field.
  assert.deepEqual(selectControl(["Work Email", "Email"], { label: "Email" }), { ok: true, index: 1 });
  const duplicate = selectControl(["Email", "Email"], { label: "Email" });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.ok ? "" : duplicate.code, "ambiguous");
  assert.match(duplicate.ok ? "" : duplicate.reason, /index/);
  assert.deepEqual(selectControl(["Email", "Email"], { label: "Email", index: 1 }), { ok: true, index: 1 });
  const partial = selectControl(["Work Email", "Home Email"], { label: "Email" });
  assert.equal(partial.ok, false);
  assert.equal(partial.ok ? "" : partial.code, "ambiguous");
  assert.match(partial.ok ? "" : partial.reason, /exact name|index/);
  const noFocus = selectControl(["Email", "Password"], {});
  assert.equal(noFocus.ok, false);
  assert.equal(noFocus.ok ? "" : noFocus.code, "no-focus");
  assert.match(noFocus.ok ? "" : noFocus.reason, /no text field is focused/);
  assert.deepEqual(selectControl(["Email", "Password"], { focusedIndex: 1 }), { ok: true, index: 1 });
  const missingIndex = selectControl(["Email"], { index: 2 });
  assert.equal(missingIndex.ok, false);
  assert.equal(missingIndex.ok ? "" : missingIndex.code, "no-index");

  // The read list and type matcher share one selector and naming rule.
  const background = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf8");
  const selector = 'input:not([type]),input[type=text],input[type=search],input[type=email],input[type=url],input[type=tel],input[type=password],input[type=number],textarea';
  assert.ok(background.split(selector).length - 1 >= 2, "readPage and typePage use the same field selector");
  assert.doesNotMatch(background, /input:not\(\[type=hidden\]\)/, "the old broader read selector is gone");
  assert.match(background, /no text field is focused; name the field or pass index/);
  assert.match(background, /more than one text field is named/);
  assert.match(background, /there is no text field at index/);

  // Duplicate names stay separate in the snapshot so an index can address them.
  const snapshot = createBrowserSnapshot({ controls: { inputs: ["Email", "Email"], clickables: [] } });
  assert.deepEqual(snapshot.elements.map((element) => element.name), ["Email", "Email"]);
  assert.deepEqual(snapshot.elements.map((element) => element.ref), ["e1", "e2"]);
});

/* ------------------------------------------------------------------ W23 snapshot and dialog data */

test("W23 snapshot defaults and plumbing, and an unexpected dialog shape blocks writes", async () => {
  assert.equal(DEFAULT_SNAPSHOT_REVISION, 1);
  assert.deepEqual(createBrowserSnapshot({}), {
    url: "",
    documentId: "",
    revision: DEFAULT_SNAPSHOT_REVISION,
    elements: [],
  });

  const fakeFetch = (async () => Response.json({
    ok: true,
    url: "https://example.com/",
    title: "Example",
    text: "hello",
    documentId: "doc-9",
    revision: 3,
    controls: { inputs: ["Email"], clickables: [] },
  })) as typeof fetch;
  const read = await runBrowser({ action: "read" }, { bridge: BRIDGE, fetch: fakeFetch });
  assert.equal(read.ok, true);
  assert.equal(read.snapshot?.documentId, "doc-9");
  assert.equal(read.snapshot?.revision, 3);

  for (const raw of [42, true, [], ["alert"]]) {
    assert.notEqual(parseBrowserDialog(raw), null, `malformed dialog ${JSON.stringify(raw)} blocks`);
  }
  assert.equal(parseBrowserDialog(undefined), null);
  assert.equal(parseBrowserDialog(null), null);
  assert.equal(parseBrowserDialog(false), null);
  const probe: BrowserPageProbe = { async readPageState() { return { dialog: 42 }; } };
  const state = await readPageState(probe);
  assert.equal(pageIsBlocked(state), true);

  const background = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf8");
  assert.match(background, /snapshotRevisions/, "the extension reports a document id and revision");
  assert.match(background, /documentId/);
  const main = fs.readFileSync(path.join(process.cwd(), "desktop", "app-main.js"), "utf8");
  assert.match(main, /browserReadRevision/, "the built-in browser reports a document id and revision");
});

/* ------------------------------------------------------------------ W24 isolated injection and report fields */

test("W24 extension injection: executeScript runs in ISOLATED world and write answers separate sent/committed/observed", () => {
  const background = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf8");
  assert.match(background, /executeScript\([^)]*world:\s*"ISOLATED"/);
  assert.doesNotMatch(background, /world\s*[:=]\s*"MAIN"/, "page scripts never run in the page's main world");
  assert.match(background, /"committed",\s*false/);
  assert.match(background, /"not-started",\s*false/);
  assert.match(background, /phase:\s*"sent",\s*uncertain:\s*true/);
  assert.match(background, /observed:\s*true/);

  // The built-in desktop bridge reports the same explicit phase fields.
  const main = fs.readFileSync(path.join(process.cwd(), "desktop", "app-main.js"), "utf8");
  assert.match(main, /phase:\s*"committed"/);
  assert.match(main, /phase:\s*"not-started"/);
  assert.match(main, /normalizeWriteResult/);
});
