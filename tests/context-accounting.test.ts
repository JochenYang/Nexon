import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { OpenAIChatProvider, type Provider } from "../src/provider.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { WebHub } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

/**
 * The size of the context, and what a long task keeps between calls. The figure the meter shows
 * has to be the size of the request that was really sent — a transcript of characters can only be
 * estimated — and a call that ended badly must leave something to resume from.
 */

const cfg: Config = {
  model: "claude-test",
  apiBase: "http://127.0.0.1:1/v1",
  apiKeyEnv: "NEXON_TEST_ACCOUNTING_NO_KEY",
  workdir: "/tmp",
  bashTimeoutS: 5,
  toolOutputMaxChars: 40_000,
  contextWindow: 200_000,
  maxTurns: 5,
  maxCostUsd: null,
  stallThreshold: 0,
  stallHardStop: 1,
  stallForceFinal: false,
  stallFinalTimeoutMs: 1000,
  recursionMaxDepth: 0,
  pricing: { input: 0, output: 0 },
};

const messages: ChatMessage[] = [{ role: "user", content: "hi" }];

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = [], promptTokens = 10): ModelReply {
  return { content, toolCalls, usage: { promptTokens, completionTokens: 10, cachedPromptTokens: 0 } };
}

class ScriptProvider implements Provider {
  i = 0;
  constructor(private scripts: (ModelReply | Error)[]) {}
  async chat(): Promise<ModelReply> {
    const next = this.scripts[Math.min(this.i++, this.scripts.length - 1)];
    if (next instanceof Error) throw next;
    return next;
  }
}

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-accounting-"));
}

const bashCall = (command: string): ModelReply["toolCalls"][number] => ({
  id: `call_${command.length}`,
  name: "bash",
  arguments: { command, description: "run a command" },
});

test("Anthropic: the request's size counts the cached part beside the fresh tokens", async () => {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 50, output_tokens: 7 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const result = await new AnthropicProvider({ apiKeyEnv: "", baseUrl: `http://127.0.0.1:${port}/v1` })
      .chat(messages, [], cfg);
    assert.equal(result.usage.promptTokens, 1050, "the whole request, cache reads and writes included");
    assert.equal(result.usage.cachedPromptTokens, 900, "and the part of it that was read from cache");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Chat Completions: the request's size is prompt_tokens, and the cached part is found wherever the gateway reports it", async () => {
  const usageCases = [
    { prompt_tokens: 5000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 4000 } },
    { prompt_tokens: 5000, completion_tokens: 20, prompt_cache_hit_tokens: 4000 },
    { prompt_tokens: 5000, completion_tokens: 20, cached_tokens: 4000 },
  ];
  for (const usage of usageCases) {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const result = await new OpenAIChatProvider({ apiKey: "", baseUrl: `http://127.0.0.1:${port}/v1` })
        .chat(messages, [], cfg, () => undefined);
      assert.equal(result.usage.promptTokens, 5000, "prompt_tokens is the whole request on this wire");
      assert.equal(result.usage.cachedPromptTokens, 4000, `the cached part of ${JSON.stringify(usage)}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

test("the size shown is the transcript's estimate, calibrated by what the last call really weighed", async () => {
  const dir = tmp();
  try {
    // The provider says the request weighed three times what the transcript's characters suggest:
    // tool schemas and the wire's own framing are in the request and not in the file.
    let agent!: Agent;
    const provider: Provider = {
      async chat(): Promise<ModelReply> {
        return reply("Done.", [], agent.contextTokens() * 3);
      },
    };
    agent = new Agent({
      sessionDir: path.join(dir, "s"),
      task: "t",
      provider,
      configOverride: { workdir: dir, stallThreshold: 0 },
    });
    assert.equal(agent.lastRequestTokens(), null, "nothing has been sent yet");
    const before = agent.contextTokens();
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(agent.lastRequestTokens(), before * 3, "what the provider said the request weighed");
    // The conversation has grown since that call (the reply is in it), and the figure follows it.
    assert.ok(agent.contextTokens() > before, "the estimate is scaled, not replaced by a fixed number");
    assert.ok(agent.contextTokens() >= before * 3, "and it no longer understates what was sent");
    assert.ok(agent.contextTokens() < before * 6, "the scale is the measured ratio, not a multiplier of its own");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the context-edited line reports the calibrated size, the same figure the context meter shows", async () => {
  const dir = tmp();
  try {
    // The provider weighs the request at three times the transcript's characters, so the raw
    // estimate and the calibrated figure differ. The model trims its own context on disk while the
    // turn runs; the line the page draws for that must use the calibrated figure, or the person
    // reads "609543 tokens" beside a meter that says 31% of a million and cannot reconcile them.
    let agent!: Agent;
    let calls = 0;
    const edits: Array<{ reported: number; estimate: number; calibrated: number }> = [];
    const provider: Provider = {
      async chat(): Promise<ModelReply> {
        calls += 1;
        const estimate = agent.transcript.estimateTokens();
        if (calls === 1) {
          const file = path.join(dir, "s", "transcript.json");
          const items = JSON.parse(fs.readFileSync(file, "utf8")) as ChatMessage[];
          fs.writeFileSync(file, JSON.stringify(items.filter((m) => m.role !== "user")), "utf8");
          return reply("", [bashCall("echo one")], estimate * 3);
        }
        return reply("Done.", [], agent.transcript.estimateTokens() * 3);
      },
    };
    agent = new Agent({
      sessionDir: path.join(dir, "s"),
      task: "t",
      provider,
      configOverride: { workdir: dir, stallThreshold: 0 },
      onEvent: (kind, data) => {
        if (kind !== "context_edit") return;
        edits.push({
          reported: Number((data as { tokens?: unknown }).tokens ?? 0),
          estimate: agent.transcript.estimateTokens(),
          calibrated: agent.contextTokens(),
        });
      },
    });
    agent.setGate(async () => "allow");
    assert.equal((await agent.run()).status, "done");
    assert.equal(edits.length, 1, "the trimmed context is reported once");
    assert.notEqual(edits[0]!.calibrated, edits[0]!.estimate, "the calibration really differs from the raw estimate here");
    assert.equal(edits[0]!.reported, edits[0]!.calibrated, "the line carries the calibrated size the meter shows");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the status line replaces the one before it and carries the plan", async () => {
  const dir = tmp();
  try {
    const plan = "```todo\n[{\"title\": \"read the file\", \"status\": \"in-progress\"}, {\"title\": \"write the game\", \"status\": \"pending\"}]\n```";
    const agent = new Agent({
      sessionDir: path.join(dir, "s"),
      task: "t",
      provider: new ScriptProvider([
        reply(`${plan}\n先读文件。`, [bashCall("echo one")]),
        reply("还在做。", [bashCall("echo two")]),
        reply("完成了。"),
      ]),
      configOverride: { workdir: dir, stallThreshold: 0 },
    });
    const result = await agent.run();
    assert.equal(result.status, "done");

    const items = agent.transcript.get();
    const lines = items.filter((item) => item.role === "user" && typeof item.content === "string" && item.content.startsWith("[nexon] turn "));
    assert.equal(lines.length, 1, "two turns left one status line, not two");
    const line = lines[0].content as string;
    assert.match(line, /\[nexon\] plan: \[~\] read the file · \[ \] write the game/, "the plan travels with the status");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a call that ended badly leaves a note to resume from, and the next turn replaces it", async () => {  const dir = tmp();
  try {
    const failing = new Agent({
      sessionDir: path.join(dir, "s"),
      task: "t",
      provider: new ScriptProvider([
        reply("先读文件。", [bashCall("echo one")]),
        new Error("Anthropic stream interrupted: unknown error, 100 (1000)"),
      ]),
      configOverride: { workdir: dir, stallThreshold: 0 },
    });
    const result = await failing.run();
    assert.equal(result.status, "error");

    const notes = failing.transcript.get().filter(
      (item) => item.role === "user" && typeof item.content === "string" && item.content.startsWith("[nexon] the last call ended before it finished:"),
    );
    assert.equal(notes.length, 1, "the failure is in the conversation, not only in the reply");
    assert.match(notes[0].content as string, /unknown error, 100 \(1000\)/);
    assert.match(notes[0].content as string, /Continue from it: do not start the task again/);

    // A second failure does not stack a second note: the latest one replaces it.
    const again = new Agent({
      sessionDir: path.join(dir, "s"),
      task: "继续",
      resume: true,
      provider: new ScriptProvider([new Error("upstream is unwell")]),
      configOverride: { workdir: dir, stallThreshold: 0 },
    });
    await again.run();
    const after = again.transcript.get().filter(
      (item) => item.role === "user" && typeof item.content === "string" && item.content.startsWith("[nexon] the last call ended before it finished:"),
    );
    assert.equal(after.length, 1, "one note, the latest");
    assert.match(after[0].content as string, /upstream is unwell/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a reopened session still knows what its last call weighed", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-accounting-reopen-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-accounting-reopen-cwd-"));
  try {
    const hub = new WebHub({ store: new SessionStore(home) });
    const record = hub.store.create(cwd);
    // What an earlier run left behind: one call that really weighed 30,000 tokens for a
    // conversation this harness estimated at 10,000.
    const log = path.join(home, "sessions", record.id, "log");
    fs.mkdirSync(log, { recursive: true });
    fs.writeFileSync(path.join(log, "journal.jsonl"), `${JSON.stringify({
      type: "model_call",
      usage: { promptTokens: 30_000, completionTokens: 100, cachedPromptTokens: 29_700 },
      estimateTokens: 10_000,
    })}\n`, "utf8");

    const controller = hub.controller(record.id);
    assert.ok(controller, "the hub opened the session");
    try {
      assert.equal(controller.state().context_actual, 30_000, "the measurement survives the reopen");
      assert.deepEqual(controller.state().context_cache, { cached: 29_700, input: 30_000 });
      assert.equal(controller.state().input_tokens, 30_000, "session-wide input is restored from the journal");
      assert.equal(controller.state().cached_tokens, 29_700, "session-wide cached tokens are restored too");
      assert.equal(controller.agent.lastRequestTokens(), 30_000);
      // The ratio that measurement gives is applied to the conversation as it is now.
      const estimate = controller.agent.transcript.estimateTokens();
      assert.equal(controller.agent.contextTokens(), Math.round(estimate * 3), "the size shown is still calibrated");
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("a call that dies mid-thought leaves the end of that thought behind", async () => {
  const dir = tmp();
  try {
    // A provider that thinks for a while and then drops, the way the gateway did.
    const provider: Provider = {
      async chat(_messages, _tools, _cfg, onEvent): Promise<ModelReply> {
        onEvent?.({ type: "reasoning_delta", text: `START-MARKER ${"filler ".repeat(400)}` });
        onEvent?.({ type: "reasoning_delta", text: "Then the plan is: build.mjs, then nine modules." });
        throw new Error("Anthropic stream interrupted: unknown error, 100 (1000)");
      },
    };
    const agent = new Agent({
      sessionDir: path.join(dir, "s"),
      task: "t",
      provider,
      configOverride: { workdir: dir, stallThreshold: 0 },
    });
    await agent.run();
    const note = agent.transcript.get().find(
      (item) => item.role === "user" && typeof item.content === "string" && item.content.startsWith("[nexon] the last call ended before it finished:"),
    );
    assert.ok(note, "the failure is in the conversation");
    const text = note.content as string;
    assert.match(text, /The last words you had been thinking/);
    assert.match(text, /Then the plan is: build\.mjs, then nine modules\./, "the end of the thought is kept");
    assert.ok(!text.includes("START-MARKER"), "only its end: the note is bounded");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a refusal for the request's own shape is not tried again on the non-streaming path either", async () => {
  // A gateway can answer 200 with an error body where a Messages reply belongs; a refusal for the
  // request's shape would come again, so it must not be retried.
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad tool schema" } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      new AnthropicProvider({ apiKeyEnv: "", baseUrl: `http://127.0.0.1:${port}/v1` }).chat(messages, [], cfg),
      /invalid_request_error|bad tool schema/,
    );
    assert.equal(bodies.length, 1, "the same request would be refused the same way");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("an upstream error that is a plain string still carries the id beside it", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ type: "error", error: "plain words", request_id: "req_beside" })}\n\n`);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const reason = await new AnthropicProvider({ apiKeyEnv: "", baseUrl: `http://127.0.0.1:${port}/v1` })
      .chat(messages, [], cfg, () => undefined)
      .then(() => "", (err: unknown) => (err instanceof Error ? err.message : String(err)));
    assert.match(reason, /plain words/);
    assert.match(reason, /request_id=req_beside/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("manual compaction reports calibrated context_tokens and emits them on the event", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-accounting-compact-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-accounting-compact-cwd-"));
  try {
    const hub = new WebHub({ store: new SessionStore(home) });
    const record = hub.store.create(cwd);
    const controller = hub.controller(record.id);
    assert.ok(controller, "the hub opened the session");
    try {
      const items: ChatMessage[] = [{ role: "system", content: "sys" }];
      for (let i = 0; i < 20; i += 1) {
        items.push({ role: i % 2 ? "assistant" : "user", content: `turn ${i} ${"x".repeat(400)}` });
      }
      controller.agent.transcript.replaceAll(items);
      const compactResult = await controller.compact();
      assert.ok(compactResult && compactResult.removed > 0, "older turns were folded");
      assert.equal(compactResult.tokens, controller.agent.contextTokens(), "returns calibrated contextTokens");
      const compactionEvent = [...controller.history()].reverse().find((ev) => ev.type === "compaction");
      assert.ok(compactionEvent, "compaction event was emitted");
      assert.equal(compactionEvent.context_tokens, compactResult.tokens);
      assert.equal(compactionEvent.context_window, controller.agent.cfg.contextWindow);
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("appendStatus moves the status line to the tail so earlier tool turns stay prefix-cacheable", async () => {
  const dir = tmp();
  try {
    const agent = new Agent({
      sessionDir: path.join(dir, "s"),
      task: "t",
      provider: new ScriptProvider([
        reply("step 1", [bashCall("echo 1")]),
        reply("step 2", [bashCall("echo 2")]),
        reply("done"),
      ]),
      configOverride: { workdir: dir, stallThreshold: 0 },
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    const items = agent.transcript.get();
    const statusIdx = items.findIndex(
      (item) => item.role === "user" && typeof item.content === "string" && item.content.startsWith("[nexon] turn "),
    );
    assert.equal(statusIdx, items.length - 2, "status line moved to the tail right before the final reply");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reopening a session restores calibration from estimateTokens and skips zero-usage model_call entries", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-accounting-skipzero-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-accounting-skipzero-cwd-"));
  try {
    const hub = new WebHub({ store: new SessionStore(home) });
    const record = hub.store.create(cwd);
    const log = path.join(home, "sessions", record.id, "log");
    fs.mkdirSync(log, { recursive: true });
    fs.writeFileSync(path.join(log, "journal.jsonl"), [
      JSON.stringify({
        type: "model_call",
        usage: { promptTokens: 40_000, completionTokens: 100, cachedPromptTokens: 32_000 },
        estimateTokens: 10_000,
      }),
      JSON.stringify({
        type: "model_call",
        usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 },
        estimateTokens: 0,
      }),
    ].join("\n") + "\n", "utf8");

    const controller = hub.controller(record.id);
    assert.ok(controller, "the hub opened the session");
    try {
      assert.equal(controller.state().context_actual, 40_000);
      assert.deepEqual(controller.state().context_cache, { cached: 32_000, input: 40_000 });
      assert.equal(controller.state().input_tokens, 40_000, "the zero-usage entry adds nothing to the totals");
      assert.equal(controller.state().cached_tokens, 32_000);
      const estimate = controller.agent.transcript.estimateTokens();
      assert.equal(controller.agent.contextTokens(), Math.round(estimate * 4));
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the context meter's cache-hit rate is the session-wide average, reported after each call", async () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "cwd");
  fs.mkdirSync(cwd, { recursive: true });
  try {
    const store = new SessionStore(home);
    const record = store.create(cwd);
    // Call 1: 90% cached. Call 2: 40% cached. The session average is 2,100 / 4,000 = 52.5% —
    // neither the latest request's rate (40%) nor the first call's (90%).
    const replies: ModelReply[] = [
      {
        content: "checking", toolCalls: [{ id: "g1", name: "goal", arguments: { action: "get" } }],
        usage: { promptTokens: 1_000, completionTokens: 10, cachedPromptTokens: 900 },
      },
      {
        content: "done", toolCalls: [],
        usage: { promptTokens: 3_000, completionTokens: 20, cachedPromptTokens: 1_200 },
      },
    ];
    let at = 0;
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        if (isControllerCall(messages)) return { content: "", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
        return replies[Math.min(at++, replies.length - 1)];
      },
    };
    const controller = new SessionController({ id: record.id, cwd, store, provider });
    try {
      const calls: UiEvent[] = [];
      const idle = new Promise<void>((resolve) => {
        const off = controller.subscribe((event) => {
          if (event.type === "model_call") calls.push(event);
          if (event.type === "idle") { off(); resolve(); }
        });
      });
      assert.equal(controller.send("go").result, "sent");
      await idle;
      assert.equal(calls.length, 2, "two model calls in the turn");
      assert.deepEqual(
        calls.map((call) => [call.session_input_tokens, call.session_cached_tokens]),
        [[1_000, 900], [4_000, 2_100]],
        "each call event carries the session totals after that call was counted",
      );
      const state = controller.state();
      assert.equal(state.input_tokens, 4_000, "the session's input is the sum of every call");
      assert.equal(state.cached_tokens, 2_100, "the session's cached tokens are the sum of every call");
      assert.deepEqual(state.context_cache, { cached: 1_200, input: 3_000 }, "the latest call keeps its own pair");
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
