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
