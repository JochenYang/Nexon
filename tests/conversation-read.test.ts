import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";

const usage = { promptTokens: 1, completionTokens: 1 };

interface Read {
  history: { type: string; delta?: string; text?: string; name?: string }[];
  seq: number;
}

async function open(home: string, provider: Provider) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
  const running = await startServer({ store: new SessionStore(home), provider });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const made = await (await fetch(`${url.origin}/api/sessions`, {
    method: "POST", headers, body: JSON.stringify({ cwd: project }),
  })).json() as { id: string };
  const controller = running.hub.controller(made.id);
  assert.ok(controller, "the hub opened the session");
  const read = async (): Promise<Read> =>
    (await (await fetch(`${url.origin}/api/sessions/${made.id}`, { headers })).json()) as Read;
  return { running, origin: url.origin, headers, id: made.id, controller, read };
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let wait = 0; wait < 500 && !check(); wait += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check(), what);
}

test("a read taken while the model is writing holds the thought and the reply so far, and says which event it covers", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-read-"));
  let writing = false;
  let release: (() => void) | null = null;
  const provider: Provider = {
    async chat(_messages, _tools, _cfg, onEvent): Promise<ModelReply> {
      onEvent?.({ type: "reasoning_delta", text: "thinking it through" });
      onEvent?.({ type: "delta", text: "the answer is" });
      writing = true;
      await new Promise<void>((resolve) => { release = resolve; });
      onEvent?.({ type: "delta", text: " 42" });
      return { content: "the answer is 42", toolCalls: [], usage };
    },
  };
  const { running, controller, read } = await open(home, provider);
  try {
    const seen: number[] = [];
    let ended = false;
    controller.subscribe((event) => {
      if (typeof event.seq === "number") seen.push(event.seq);
      if (event.type === "turn_end") ended = true;
    });
    controller.send("what is the answer?");
    await until(() => writing, "the model is writing");

    const now = await read();
    const thought = now.history.filter((event) => event.type === "reasoning_delta").map((event) => event.delta).join("");
    const reply = now.history.filter((event) => event.type === "text").map((event) => event.delta).join("");
    assert.equal(thought, "thinking it through", "the thought being written is in the read");
    assert.equal(reply, "the answer is", "the reply being written is in the read");
    assert.equal(now.history.filter((event) => event.type === "user").length, 1, "the message is in the read");
    assert.ok(!now.history.some((event) => event.type === "assistant"), "nothing is in the journal until the call ends");
    assert.equal(now.seq, Math.max(0, ...seen), "the read says which event it covers: the last one sent");

    release?.();
    await until(() => ended, "the turn ended");
    const after = await read();
    const kinds = after.history.map((event) => event.type).join(", ");
    assert.ok(after.history.some((event) => event.type === "assistant" && event.text === "the answer is 42"),
      `the finished reply is in the journal (${kinds})`);
    assert.ok(!after.history.some((event) => event.type === "text" || event.type === "reasoning_delta"),
      `what was being written is not in the read twice (${kinds})`);
  } finally {
    // A model left waiting would keep the turn, and the server with it, alive after a failure.
    release?.();
    controller.interrupt();
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a model call says when its answer began and ended, and the journal keeps both", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-answer-window-"));
  const provider: Provider = {
    async chat(_messages, _tools, _cfg, onEvent): Promise<ModelReply> {
      // The wait before the answer is what a speed must not count.
      await new Promise((resolve) => setTimeout(resolve, 120));
      onEvent?.({ type: "delta", text: "the answer is" });
      await new Promise((resolve) => setTimeout(resolve, 60));
      onEvent?.({ type: "delta", text: " 42" });
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { content: "the answer is 42", toolCalls: [], usage };
    },
  };
  const { running, controller, read } = await open(home, provider);
  try {
    type Call = { type: string; durationMs?: unknown; answerStartMs?: unknown; answerEndMs?: unknown; answerChars?: unknown; thinkingChars?: unknown };
    const calls: Call[] = [];
    let ended = false;
    controller.subscribe((event) => {
      if (event.type === "model_call") calls.push(event as Call);
      if (event.type === "turn_end") ended = true;
    });
    controller.send("what is the answer?");
    await until(() => ended, "the turn ended");
    assert.equal(calls.length, 1, "one model call");
    const call = calls[0];
    assert.ok((call.answerStartMs as number) >= 100, `the wait before the answer is counted from the call's start (${call.answerStartMs})`);
    assert.ok((call.answerEndMs as number) >= (call.answerStartMs as number) + 40, "the window runs to the answer's last piece");
    assert.ok((call.durationMs as number) >= (call.answerEndMs as number) + 40, "the call ends after its answer");
    assert.equal(call.answerChars, 16, "the answer's characters are counted");
    assert.equal(call.thinkingChars, 0, "this call thought nothing");

    const after = await read();
    const kept = after.history.find((event) => event.type === "model_call") as Call | undefined;
    assert.ok(kept, "the call is in the journal");
    assert.equal(kept.answerStartMs, call.answerStartMs, "a reload still knows where the window starts");
    assert.equal(kept.answerEndMs, call.answerEndMs, "a reload still knows where it ends");
    assert.equal(kept.answerChars, 16, "a reload still knows how much of it was answer");
  } finally {
    controller.interrupt();
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("an empty piece writes nothing, a tool's arguments are answer, and the thought is counted apart", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-answer-parts-"));
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const arguments_ = { path: "notes.txt" };
  let calls = 0;
  const provider: Provider = {
    async chat(_messages, _tools, _cfg, onEvent): Promise<ModelReply> {
      calls += 1;
      // The tool this call asked for has run by the time the second call is made.
      if (calls > 1) return { content: "done", toolCalls: [], usage };
      onEvent?.({ type: "delta", text: "" });
      onEvent?.({ type: "reasoning_delta", text: "thinking" });
      await wait(120);
      onEvent?.({ type: "tool_delta", index: 0 });
      await wait(60);
      onEvent?.({ type: "delta", text: "done" });
      await wait(60);
      return { content: "done", toolCalls: [{ id: "call-1", name: "read", arguments: arguments_ }], usage };
    },
  };
  const { running, controller, read } = await open(home, provider);
  try {
    type Call = { type: string; durationMs?: unknown; answerStartMs?: unknown; answerEndMs?: unknown; answerChars?: unknown; thinkingChars?: unknown };
    const seen: Call[] = [];
    let ended = false;
    controller.subscribe((event) => {
      if (event.type === "model_call") seen.push(event as Call);
      if (event.type === "turn_end") ended = true;
    });
    controller.send("what is the answer?");
    await until(() => ended, "the turn ended");
    const call = seen[0];
    assert.ok(call, "the first call is seen");
    assert.ok((call.answerStartMs as number) >= 100, `the empty piece wrote nothing, so the window opens at the tool's arguments (${call.answerStartMs})`);
    assert.ok((call.answerEndMs as number) >= (call.answerStartMs as number) + 50, `the window runs to the answer's last piece (${call.answerEndMs})`);
    assert.ok((call.durationMs as number) >= (call.answerEndMs as number) + 50, "the call ends after its answer");
    assert.equal(call.thinkingChars, 8, "the thought is counted on its own");
    assert.equal(call.answerChars, 4 + JSON.stringify(arguments_).length, "the answer is the words and the tool's arguments");

    const after = await read();
    const kept = after.history.find((event) => event.type === "model_call") as Call | undefined;
    assert.ok(kept, "the call is in the journal");
    assert.equal(kept.thinkingChars, 8, "a reload still knows how much of it was thought");
    assert.equal(kept.answerChars, call.answerChars, "a reload still knows how much of it was answer");
  } finally {
    controller.interrupt();
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a burst of streamed pieces is coalesced, keeping every sequence number consecutive", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-coalesce-"));
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const provider: Provider = {
    async chat(_messages, _tools, _cfg, onEvent): Promise<ModelReply> {
      onEvent?.({ type: "delta", text: "a" });
      onEvent?.({ type: "delta", text: "b" });
      onEvent?.({ type: "delta", text: "c" });
      await wait(100);
      onEvent?.({ type: "delta", text: "d" });
      onEvent?.({ type: "delta", text: "e" });
      return { content: "abcde", toolCalls: [], usage };
    },
  };
  const { running, controller, read } = await open(home, provider);
  try {
    const events: { type: string; seq?: number; delta?: string }[] = [];
    let ended = false;
    controller.subscribe((event) => {
      events.push({
        type: event.type,
        seq: typeof event.seq === "number" ? event.seq : undefined,
        delta: typeof event.delta === "string" ? event.delta : undefined,
      });
      if (event.type === "turn_end") ended = true;
    });
    controller.send("say the alphabet");
    await until(() => ended, "the turn ended");
    const seqs = events.map((event) => event.seq).filter((seq): seq is number => typeof seq === "number");
    for (let i = 1; i < seqs.length; i += 1) {
      assert.equal(seqs[i], seqs[i - 1] + 1, `the sequence numbers have no gap (${seqs.join(",")})`);
    }
    const pieces = events.filter((event) => event.type === "text").map((event) => event.delta ?? "");
    assert.equal(pieces.join(""), "abcde", "every piece reaches the page");
    assert.ok(pieces.length >= 2 && pieces.length <= 4, `a burst is coalesced into fewer events (${pieces.length})`);
    const after = await read();
    assert.ok(after.history.some((event) => event.type === "assistant" && event.text === "abcde"), "the finished reply is kept whole");
  } finally {
    controller.interrupt();
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("journal lines are written in batches, and every line is on disk once the turn ends", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-journal-batch-"));
  let calls = 0;
  const provider: Provider = {
    async chat(_messages, _tools, _cfg, onEvent): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) {
        return {
          content: null, usage,
          toolCalls: [{ id: "b1", name: "bash", arguments: { command: "echo hi", description: "say hi" } }],
        };
      }
      onEvent?.({ type: "delta", text: "done" });
      return { content: "done", toolCalls: [], usage };
    },
  };
  const { running, origin, headers, id, controller } = await open(home, provider);
  const journal = path.resolve(new SessionStore(home).dir(id), "log", "journal.jsonl");
  const original = fs.appendFileSync;
  let appends = 0;
  (fs as unknown as { appendFileSync: typeof fs.appendFileSync }).appendFileSync = ((file: Parameters<typeof fs.appendFileSync>[0], ...rest: unknown[]) => {
    if (typeof file === "string" && path.resolve(file) === journal) appends += 1;
    return (original as (...args: unknown[]) => void)(file, ...rest);
  }) as typeof fs.appendFileSync;
  try {
    await fetch(`${origin}/api/sessions/${id}/trust`, { method: "POST", headers, body: "{}" });
    await fetch(`${origin}/api/sessions/${id}/config`, {
      method: "POST", headers, body: JSON.stringify({ key: "mode", value: "full" }),
    });
    let ended = false;
    controller.subscribe((event) => { if (event.type === "turn_end") ended = true; });
    controller.send("run it");
    await until(() => ended, "the turn ended");
    const lines = fs.readFileSync(journal, "utf8").split("\n").filter(Boolean);
    assert.ok(lines.length >= 6, `the turn wrote its lines (${lines.length})`);
    assert.ok(appends > 0 && appends < lines.length, `the lines were written in batches (${appends} appends for ${lines.length} lines)`);
    const history = controller.history();
    assert.ok(history.some((event) => event.type === "user"), "the journal reads back complete");
    assert.ok(history.some((event) => event.type === "tool" && event.name === "bash"), "the finished tool is on disk");
    assert.ok(history.some((event) => event.type === "assistant" && String(event.text) === "done"), "the reply is on disk");
  } finally {
    (fs as unknown as { appendFileSync: typeof fs.appendFileSync }).appendFileSync = original;
    controller.interrupt();
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a boundary event is on disk before its listeners are told", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-boundary-flush-"));
  const provider: Provider = {
    async chat(_messages, _tools, _cfg, onEvent): Promise<ModelReply> {
      onEvent?.({ type: "delta", text: "ok" });
      return { content: "ok", toolCalls: [], usage };
    },
  };
  const { running, id, controller } = await open(home, provider);
  const journal = path.join(new SessionStore(home).dir(id), "log", "journal.jsonl");
  try {
    let seen = "";
    let ended = false;
    controller.subscribe((event) => {
      if (event.type !== "turn_end") return;
      try { seen = fs.readFileSync(journal, "utf8"); } catch { seen = ""; }
      ended = true;
    });
    controller.send("hi");
    await until(() => ended, "the turn ended");
    assert.match(seen, /"type":"turn_end"/, "the listener reads the line it was just told about");
  } finally {
    controller.interrupt();
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a listener that emits while handling an event does not deliver events out of order", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-notify-order-"));
  const provider: Provider = {
    async chat(_messages, _tools, _cfg, onEvent): Promise<ModelReply> {
      onEvent?.({ type: "delta", text: "ok" });
      return { content: "ok", toolCalls: [], usage };
    },
  };
  const { running, id, controller } = await open(home, provider);
  const journal = path.resolve(new SessionStore(home).dir(id), "log", "journal.jsonl");
  try {
    const events: Array<{ type: string; seq?: number }> = [];
    let ended = false;
    controller.subscribe((event) => {
      if (event.type === "user") controller.markWorkUnread(["work-1"]);
      if (event.type === "turn_end") ended = true;
    });
    controller.subscribe((event) => {
      if (event.type === "user" || event.type === "background_unread") {
        events.push({ type: event.type, seq: typeof event.seq === "number" ? event.seq : undefined });
      }
    });
    controller.send("hi");
    await until(() => ended, "the turn ended");
    assert.deepEqual(events.map((event) => event.type), ["user", "background_unread"],
      "the nested event follows the one that caused it");
    assert.ok((events[1].seq ?? 0) > (events[0].seq ?? 0), "and carries the next sequence number");
    const lines = fs.readFileSync(journal, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string; text?: string });
    const at = lines.findIndex((row) => row.type === "user" && row.text === "hi");
    assert.ok(at >= 0, "the message is on disk");
    const item = controller.agent.transcript.get()
      .find((message) => message.role === "user" && message.content === "hi") as { line?: number } | undefined;
    assert.equal(item?.line, at, "the message's line is its own, not the one a listener wrote after it");
  } finally {
    controller.interrupt();
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a failed journal batch leaves the line count reconciled with the file", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-journal-fail-"));
  const provider: Provider = {
    async chat(_messages, _tools, _cfg, onEvent): Promise<ModelReply> {
      onEvent?.({ type: "delta", text: "ok" });
      return { content: "ok", toolCalls: [], usage };
    },
  };
  const { running, id, controller } = await open(home, provider);
  const journal = path.resolve(new SessionStore(home).dir(id), "log", "journal.jsonl");
  const original = fs.appendFileSync;
  let failing = true;
  (fs as unknown as { appendFileSync: typeof fs.appendFileSync }).appendFileSync = ((file: Parameters<typeof fs.appendFileSync>[0], ...rest: unknown[]) => {
    if (failing && typeof file === "string" && path.resolve(file) === journal) throw new Error("disk full");
    return (original as (...args: unknown[]) => void)(file, ...rest);
  }) as typeof fs.appendFileSync;
  try {
    let turns = 0;
    controller.subscribe((event) => { if (event.type === "turn_end") turns += 1; });
    controller.send("one");
    await until(() => turns >= 1, "the first turn ended");
    failing = false;
    controller.send("two");
    await until(() => turns >= 2, "the second turn ended");
    const lines = fs.readFileSync(journal, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string; text?: string });
    const at = lines.findIndex((row) => row.type === "user" && row.text === "two");
    assert.ok(at >= 0, "the second turn's message is on disk");
    const item = controller.agent.transcript.get()
      .find((message) => message.role === "user" && message.content === "two") as { line?: number } | undefined;
    assert.equal(item?.line, at, "the recorded line names the line the message is really on");
  } finally {
    (fs as unknown as { appendFileSync: typeof fs.appendFileSync }).appendFileSync = original;
    controller.interrupt();
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("taking a message back leaves line numbers right for the next message", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-journal-retract-"));
  const provider: Provider = {
    async chat(_messages, _tools, _cfg, onEvent): Promise<ModelReply> {
      onEvent?.({ type: "delta", text: "ok" });
      return { content: "ok", toolCalls: [], usage };
    },
  };
  const { running, id, controller } = await open(home, provider);
  const journal = path.join(new SessionStore(home).dir(id), "log", "journal.jsonl");
  try {
    let turns = 0;
    let idle = false;
    controller.subscribe((event) => {
      if (event.type === "turn_end") turns += 1;
      if (event.type === "idle") idle = true;
    });
    const nextTurn = async (text: string, n: number) => {
      idle = false;
      controller.send(text, "queue");
      await until(() => turns >= n && idle, `turn ${n} ended`);
    };
    await nextTurn("A", 1);
    const back = await controller.retract(1, undefined, { files: false });
    assert.equal(back.ok, true, back.error);
    await nextTurn("B", 2);
    await nextTurn("C", 3);
    const lines = fs.readFileSync(journal, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string; text?: string });
    const at = lines.findIndex((row) => row.type === "user" && row.text === "C");
    assert.ok(at >= 0, "the third message is on disk");
    const item = controller.agent.transcript.get()
      .find((message) => message.role === "user" && message.content === "C") as { line?: number } | undefined;
    assert.equal(item?.line, at, "the third message names its own line, not the taken-back message's");
    const cut = await controller.retract(3, undefined, { files: false });
    assert.equal(cut.ok, true, cut.error);
    const kept = controller.history().filter((event) => event.type === "user").map((event) => String(event.text));
    assert.deepEqual(kept, ["B"], "taking the third message back leaves the second one");
    const keptTranscript = controller.agent.transcript.get()
      .filter((message) => message.role === "user").map((message) => String(message.content));
    assert.ok(keptTranscript.includes("B"), "the model's own record keeps the second message");
    assert.ok(!keptTranscript.includes("C"), "and drops the third");
  } finally {
    controller.interrupt();
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a read taken while a tool runs holds the tool, and nothing is left over once the turn is over", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-read-tool-"));
  let calls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) {
        return {
          content: null, usage,
          toolCalls: [{ id: "t1", name: "bash", arguments: { command: "sleep 1", description: "wait a moment" } }],
        };
      }
      return { content: "done", toolCalls: [], usage };
    },
  };
  const { running, origin, headers, id, controller, read } = await open(home, provider);
  try {
    const trusted = await fetch(`${origin}/api/sessions/${id}/trust`, { method: "POST", headers, body: "{}" });
    assert.equal(trusted.status, 200);
    const mode = await fetch(`${origin}/api/sessions/${id}/config`, {
      method: "POST", headers, body: JSON.stringify({ key: "mode", value: "full" }),
    });
    assert.equal(mode.status, 200);

    let started = false;
    let ended = false;
    const seen: string[] = [];
    controller.subscribe((event) => {
      if (event.type === "tool_start") started = true;
      if (event.type === "turn_end") ended = true;
      seen.push(`${event.type}${event.status ? `:${event.status}` : ""}`);
    });
    controller.send("run it");
    await until(() => started, "the tool started");

    const now = await read();
    assert.ok(now.history.some((event) => event.type === "tool_start" && event.name === "bash"),
      "the tool that is running is in the read");

    await until(() => ended, `the turn ended (${seen.join(" ")})`);
    const after = await read();
    const kinds = after.history.map((event) => event.type).join(", ");
    assert.ok(!after.history.some((event) => event.type === "tool_start"),
      `a tool that has ended is not in the read (${kinds} | ${seen.join(" ")})`);
    assert.ok(after.history.some((event) => event.type === "tool"), `the journal holds the finished tool (${kinds})`);
  } finally {
    // A tool left running would keep the turn, and the server with it, alive after a failure.
    controller.interrupt();
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
