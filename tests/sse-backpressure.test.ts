import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SSE_MAX_QUEUED_BYTES, SseSender } from "../src/sse-send.js";
import { sse, startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

/** Sink whose write result can be made to report a full buffer from a chosen call onwards. */
class FakeSink {
  chunks: string[] = [];
  /** 1-based call number that returns false; null means every write succeeds. */
  blockAt: number | null = null;
  private calls = 0;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    this.calls += 1;
    return this.blockAt === null || this.calls < this.blockAt;
  }
}

test("SSE sender writes directly until blocked, then queues in order and flushes on drain", () => {
  const sink = new FakeSink();
  const sender = new SseSender(sink);
  sender.send("a");
  assert.deepEqual(sink.chunks, ["a"]);
  assert.equal(sender.isBlocked, false);

  sink.blockAt = 2;
  sender.send("b");
  assert.deepEqual(sink.chunks, ["a", "b"], "the frame that returned false was accepted by the sink");
  assert.equal(sender.isBlocked, true);

  sender.send("c");
  sender.send("d");
  assert.deepEqual(sink.chunks, ["a", "b"], "frames after the block are held, not written");
  assert.equal(sender.pendingCount, 2);
  assert.equal(sender.pendingBytes, 2);

  sink.blockAt = null;
  sender.drain();
  assert.deepEqual(sink.chunks, ["a", "b", "c", "d"], "held frames flush in order");
  assert.equal(sender.isBlocked, false);
  assert.equal(sender.pendingCount, 0);
  assert.equal(sender.pendingBytes, 0);

  sender.send("e");
  assert.deepEqual(sink.chunks, ["a", "b", "c", "d", "e"], "normal writes resume after draining");
});

test("SSE sender stops a drain when the sink blocks again and keeps the rest queued", () => {
  const sink = new FakeSink();
  const sender = new SseSender(sink);
  sink.blockAt = 2;
  sender.send("a"); // call 1 true
  sender.send("b"); // call 2 false -> blocked
  sender.send("c");
  sender.send("d");
  sender.send("e");
  assert.equal(sender.pendingCount, 3);

  sink.blockAt = 4; // call 3 (c) succeeds, call 4 (d) reports full
  sender.drain();
  assert.deepEqual(sink.chunks, ["a", "b", "c", "d"]);
  assert.equal(sender.isBlocked, true);
  assert.equal(sender.pendingCount, 1, "e stays queued until the next drain");

  sink.blockAt = null;
  sender.drain();
  assert.deepEqual(sink.chunks, ["a", "b", "c", "d", "e"]);
  assert.equal(sender.isBlocked, false);
  assert.equal(sender.pendingCount, 0);
});

test("SSE sender overflow closes once, drops the overflowing frame, and ignores later sends", () => {
  const sink = new FakeSink();
  let overflows = 0;
  const sender = new SseSender(sink, { maxQueuedBytes: 8, onOverflow: () => { overflows += 1; } });
  assert.equal(SSE_MAX_QUEUED_BYTES, 2 * 1024 * 1024);

  sink.blockAt = 1;
  sender.send("a"); // call 1 false -> blocked
  sender.send("bb"); // 2 bytes queued
  sender.send("ccc"); // 5 bytes queued
  assert.equal(sender.pendingBytes, 5);

  sender.send("dddd"); // 5 + 4 > 8 -> overflow
  assert.equal(overflows, 1);
  assert.equal(sender.isClosed, true);
  assert.equal(sender.pendingCount, 0);
  assert.equal(sender.pendingBytes, 0);
  assert.deepEqual(sink.chunks, ["a"], "the overflowing frame is never written");

  sender.send("ee");
  sender.drain();
  sender.close();
  assert.equal(overflows, 1, "overflow fires exactly once");
  assert.deepEqual(sink.chunks, ["a"]);
});

test("SSE sender close drops the queue and stops all later writes", () => {
  const sink = new FakeSink();
  const sender = new SseSender(sink);
  sink.blockAt = 1;
  sender.send("a");
  sender.send("b");
  sender.send("c");
  assert.equal(sender.pendingCount, 2);

  sender.close();
  assert.equal(sender.isClosed, true);
  assert.equal(sender.isBlocked, false);
  assert.equal(sender.pendingCount, 0);
  assert.equal(sender.pendingBytes, 0);

  sink.blockAt = null;
  sender.drain();
  sender.send("d");
  assert.deepEqual(sink.chunks, ["a"], "nothing is written after close");
});

test("sse() is wired to the bounded sender with drain and overflow cleanup", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/server.ts", import.meta.url)), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf("function sse(");
  assert.ok(start >= 0, "sse() exists");
  const end = source.indexOf("\n}\n", start);
  assert.ok(end > start, "sse() has an end");
  const body = source.slice(start, end);
  assert.match(body, /new SseSender\(/);
  assert.match(body, /res\.on\("drain", onDrain\)/);
  assert.match(body, /res\.removeListener\("drain", onDrain\)/);
  assert.match(body, /onOverflow:\s*\(\)\s*=>\s*close\(true\)/);
  assert.match(body, /res\.end\(\)/);
  assert.match(body, /onClose\?\.\(\)/);
  // The terminal stream has its own backpressure path and must not be routed through sse().
  const terminalStart = source.indexOf("function terminalStream(");
  assert.ok(terminalStart > start, "terminalStream remains separate");
});

class FakeSseResponse extends EventEmitter {
  writes: string[] = [];
  allowWrite = true;
  writableEnded = false;
  destroyed = false;
  ended = 0;
  status = 0;
  /** 1-based write call that throws; also blocks drains if used on drain. */
  throwAtCall: number | null = null;
  calls = 0;
  writeHead(status: number): this {
    this.status = status;
    return this;
  }
  write(chunk: string): boolean {
    this.calls += 1;
    if (this.throwAtCall === this.calls) throw new Error("simulated socket write failure");
    if (this.writableEnded || this.destroyed) return false;
    this.writes.push(chunk);
    return this.allowWrite;
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
  end(): this {
    this.ended += 1;
    this.writableEnded = true;
    this.emit("close");
    return this;
  }
}

function fakeSse() {
  const req = new EventEmitter();
  const res = new FakeSseResponse();
  let listener: ((ev: Record<string, unknown>) => void) | undefined;
  let unsubscribed = 0;
  let closed = 0;
  const controller = {
    state: () => ({ id: "probe", busy: false }),
    subscribe: (fn: (ev: Record<string, unknown>) => void) => {
      listener = fn;
      return () => { unsubscribed += 1; };
    },
  };
  sse(req as never, res as never, controller as never, () => { closed += 1; });
  return { req, res, emit: (ev: Record<string, unknown>) => listener?.(ev), counts: () => ({ unsubscribed, closed }) };
}

test("sse() queues while blocked, flushes in order on drain and cleans up on close", () => {
  const fake = fakeSse();
  assert.equal(fake.res.status, 200);
  assert.equal(fake.res.writes.length, 1);
  assert.match(fake.res.writes[0], /"type":"hello"/);

  fake.res.allowWrite = false;
  fake.emit({ type: "user", text: "one" });
  assert.equal(fake.res.writes.length, 2, "the frame that returned false was accepted by the response");
  fake.emit({ type: "user", text: "two" });
  assert.equal(fake.res.writes.length, 2, "later frames wait while the response is full");

  fake.res.allowWrite = true;
  fake.res.emit("drain");
  assert.equal(fake.res.writes.length, 3);
  assert.match(fake.res.writes[2], /"text":"two"/, "queued frame flushed after drain");

  fake.req.emit("close");
  assert.deepEqual(fake.counts(), { unsubscribed: 1, closed: 1 });
  fake.emit({ type: "user", text: "after-close" });
  assert.equal(fake.res.writes.length, 3, "no frame is written after close");
  fake.req.emit("close");
  assert.deepEqual(fake.counts(), { unsubscribed: 1, closed: 1 }, "close is idempotent");
});

test("sse() overflow ends the response, unsubscribes and calls onClose exactly once", () => {
  const fake = fakeSse();
  fake.res.allowWrite = false;
  fake.emit({ type: "user", text: "first" });
  fake.emit({ type: "user", text: "a".repeat(1_500_000) });
  assert.equal(fake.res.ended, 0, "still under the 2MB queue cap");
  fake.emit({ type: "user", text: "b".repeat(1_500_000) });
  assert.equal(fake.res.ended, 1, "overflow ends the response for reconnect");
  assert.equal(fake.res.writableEnded, true);
  assert.deepEqual(fake.counts(), { unsubscribed: 1, closed: 1 });
  const writesAfterOverflow = fake.res.writes.length;
  fake.emit({ type: "user", text: "after-overflow" });
  assert.equal(fake.res.writes.length, writesAfterOverflow, "no event is written after overflow");
  fake.res.emit("close");
  assert.deepEqual(fake.counts(), { unsubscribed: 1, closed: 1 }, "cleanup runs only once");
});

test("sse() cleans up on write exceptions: hello, normal event, and during drain", () => {
  // 1) hello write throws before subscribe: close/onClose run without leaking.
  const req1 = new EventEmitter();
  const res1 = new FakeSseResponse();
  res1.throwAtCall = 1;
  let unsub1 = 0;
  let close1 = 0;
  sse(req1 as never, res1 as never, {
    state: () => ({}),
    subscribe: () => () => { unsub1 += 1; },
  } as never, () => { close1 += 1; });
  assert.equal(close1, 1);
  assert.equal(unsub1, 0, "never subscribed when hello write fails");
  assert.equal(res1.listenerCount("drain"), 0);
  assert.equal(res1.listenerCount("error"), 0);

  // 2) normal event write throws: unsubscribes and calls onClose once without needing a close event.
  const normalThrow = fakeSse();
  normalThrow.res.throwAtCall = 2;
  normalThrow.emit({ type: "user", text: "boom" });
  assert.equal(normalThrow.res.writableEnded, true);
  assert.equal(normalThrow.res.listenerCount("drain"), 0);
  assert.deepEqual(normalThrow.counts(), { unsubscribed: 1, closed: 1 });
  normalThrow.emit({ type: "user", text: "after" });
  assert.equal(normalThrow.res.listenerCount("drain"), 0);

  // 3) write returned false, then drain write throws: closes and flushes queue, no dangling drain.
  const drainThrow = fakeSse();
  drainThrow.res.allowWrite = false;
  drainThrow.emit({ type: "user", text: "queued" });
  drainThrow.emit({ type: "user", text: "two" }); // goes into the sender queue
  drainThrow.res.allowWrite = true;
  drainThrow.res.throwAtCall = 3; // next write (drain of queued frame "two")
  drainThrow.res.emit("drain");
  assert.equal(drainThrow.res.writableEnded, true);
  assert.equal(drainThrow.res.listenerCount("drain"), 0);
  assert.equal(drainThrow.res.listenerCount("error"), 0);
  assert.deepEqual(drainThrow.counts(), { unsubscribed: 1, closed: 1 });

  // 4) response 'error' event cleans up.
  const errorEvent = fakeSse();
  errorEvent.res.emit("error", new Error("socket closed"));
  assert.deepEqual(errorEvent.counts(), { unsubscribed: 1, closed: 1 });
  assert.equal(errorEvent.res.listenerCount("drain"), 0);
});

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

class ScriptedProvider implements Provider {
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: unknown, onEvent?: (e: unknown) => void): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    onEvent?.({ type: "delta", text: "pong" });
    return { content: "pong", toolCalls: [], usage };
  }
}

async function sseUntil(
  url: string,
  token: string,
  done: (ev: Record<string, unknown>) => boolean,
  timeoutMs = 15_000,
): Promise<Record<string, unknown>[]> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: Record<string, unknown>[] = [];
  const timer = setTimeout(() => { void reader.cancel().catch(() => undefined); }, timeoutMs);
  let buf = "";
  try {
    for (;;) {
      const { value, done: ended } = await reader.read();
      if (ended) break;
      buf += decoder.decode(value, { stream: true });
      let at: number;
      while ((at = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        const line = block.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        const ev = JSON.parse(line.slice(6)) as Record<string, unknown>;
        events.push(ev);
        if (done(ev)) {
          await reader.cancel();
          return events;
        }
      }
    }
    return events;
  } finally {
    clearTimeout(timer);
  }
}

test("session SSE still delivers hello and normal events end to end", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-sse-home-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-sse-project-"));
  const store = new SessionStore(home);
  const running = await startServer({ store, provider: new ScriptedProvider(), mcp: false });
  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${origin}/api/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cwd: project }),
    })).json() as { id: string };
    assert.ok(made.id);

    const events = sseUntil(`${origin}/api/sessions/${made.id}/events`, token, (ev) => ev.type === "idle");
    await new Promise((resolve) => setTimeout(resolve, 150));
    const sent = await (await fetch(`${origin}/api/sessions/${made.id}/message`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "ping" }),
    })).json() as { result: string };
    assert.equal(sent.result, "sent");
    const got = await events;
    const types = got.map((ev) => ev.type);
    assert.ok(types.includes("hello"), "the stream starts with the session's state");
    assert.ok(types.includes("user"), "the message is echoed");
    assert.ok(types.includes("text"), "the reply streams");
    assert.ok(types.includes("turn_end"), "the turn ends");
  } finally {
    await running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
