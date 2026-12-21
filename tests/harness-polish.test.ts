import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent, fingerprintRequest } from "../src/agent.js";
import { SessionController } from "../src/controller.js";
import { readGoal, writeGoal } from "../src/goal.js";
import { listHooks, runHooks } from "../src/hooks.js";
import type { Provider } from "../src/provider.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { Transcript } from "../src/transcript.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

/**
 * Harness performance and lifecycle work: tool list caching, incremental fingerprints and token
 * estimates, fold usage accounting, and the added hook lifecycle events.
 */

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = [], promptTokens = 10, completionTokens = 10): ModelReply {
  return { content, toolCalls, usage: { promptTokens, completionTokens, cachedPromptTokens: 0 } };
}

class ScriptProvider implements Provider {
  i = 0;
  seen: ChatMessage[][] = [];
  constructor(private scripts: Array<ModelReply | Error>) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.seen.push(messages);
    const next = this.scripts[Math.min(this.i++, this.scripts.length - 1)];
    if (next instanceof Error) throw next;
    return next;
  }
}

test("tools() reuses one array across calls and rebuilds when a tool is loaded", () => {
  const home = tmp("nexon-harness-tools-home-");
  const cwd = tmp("nexon-harness-tools-cwd-");
  trustFolder(cwd, home);
  try {
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "t",
      provider: new ScriptProvider([reply("ok")]),
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
    });
    type Internals = { tools: () => unknown[]; loadedTools: Set<string> };
    const inner = agent as unknown as Internals;
    const first = inner.tools();
    const second = inner.tools();
    assert.equal(first, second, "the same tool list object is reused until something changes");
    inner.loadedTools.add("fetch");
    const third = inner.tools();
    assert.notEqual(third, first, "loading a tool rebuilds the list");
    // A mid-turn MCP change and switching on-demand loading both rewrite the offered list.
    const foreign = { type: "function", function: { name: "mcp__x__ping", parameters: {} } };
    agent.setForeignTools([foreign], null);
    const withForeign = inner.tools();
    assert.notEqual(withForeign, third, "new MCP tools rebuild the list");
    assert.ok(withForeign.some((tool) => (tool as { function?: { name?: string } }).function?.name === "mcp__x__ping"));
    const beforeLazy = inner.tools().length;
    agent.setLazyTools(false);
    const unlazy = inner.tools();
    assert.ok(unlazy.length > beforeLazy, "turning on-demand loading off offers the full list at once");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("a trailing memory context does not make the transcript prefix look diverged", async () => {
  const home = tmp("nexon-harness-prefix-home-");
  const cwd = tmp("nexon-harness-prefix-cwd-");
  try {
    trustFolder(cwd, home);
    const memory = new (await import("../src/memory.js")).MemoryStore({ home, cwd });
    memory.write({ name: "kept-note", description: "a note", type: "project", body: "remember this" });
    const prefixes: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "first",
      provider: new ScriptProvider([reply("one"), reply("two")]),
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => {
        if (kind === "model_call") prefixes.push(String((data as { prefix?: unknown }).prefix ?? ""));
      },
    });
    assert.equal((await agent.run()).status, "done");
    assert.equal((await agent.send("second")).status, "done");
    assert.deepEqual(prefixes, ["first", "append-only"], "the injected memory message is not part of the transcript prefix");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("fingerprints and token estimates are stable across cached and fresh message objects", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "system prompt" },
    { role: "user", content: "你好 world" },
    { role: "assistant", content: "ok" },
  ];
  const tools = [{ type: "function", function: { name: "read" } }];
  const first = fingerprintRequest(messages, tools);
  const again = fingerprintRequest(messages, tools);
  assert.deepEqual(first, again);
  assert.deepEqual(fingerprintRequest(structuredClone(messages), structuredClone(tools)), first, "cache does not change the hash");

  const cached = new Transcript(path.join(tmp("nexon-harness-tok-"), "t.json"), messages);
  const fresh = new Transcript(path.join(tmp("nexon-harness-tok-"), "t.json"), structuredClone(messages));
  assert.equal(cached.estimateTokens(), fresh.estimateTokens());
  const before = cached.estimateTokens();
  cached.append({ role: "assistant", content: "more words here" });
  assert.ok(cached.estimateTokens() > before);
  assert.equal(cached.estimateTokens(), new Transcript(path.join(tmp("nexon-harness-tok-"), "t.json"), cached.get()).estimateTokens(),
    "incremental counting matches a fresh count");
});

test("a fold summary's model call is counted in the session totals, cost and goal usage", async () => {
  const home = tmp("nexon-harness-sum-home-");
  const cwd = tmp("nexon-harness-sum-cwd-");
  const provider = new ScriptProvider([reply("A summary long enough to be accepted as a real fold summary.", [], 100, 50)]);
  let controller: SessionController | null = null;
  try {
    const store = new SessionStore(home);
    trustFolder(cwd, home);
    const record = store.create(cwd);
    const now = Date.now();
    writeGoal(store.dir(record.id), {
      objective: "ship", status: "active", limits: { tokens: 10_000, requests: 10 },
      usage: { seconds: 0, tokens: 0, requests: 0 }, createdAt: now, updatedAt: now,
    });
    controller = new SessionController({ id: record.id, cwd, store, provider });
    const summary = await (controller as unknown as {
      writeSummary: (older: ChatMessage[], previous: string) => Promise<string>;
    }).writeSummary([
      { role: "user", content: "hi" },
      { role: "user", content: "[nexon] context snapshot (memory; current):\n<nexon:memory>\nSECRET-SNAPSHOT\n</nexon:memory>", contextSnapshot: "memory" },
      { role: "user", content: "[nexon] turn 1 · ctx 10 · 5 in / 3 out · $0 · 1.2s", status: true },
    ], "");
    assert.match(summary, /summary long enough/);
    const summaryPrompt = String(provider.seen[0]?.at(-1)?.content ?? "");
    assert.match(summaryPrompt, /\[user\] hi/);
    assert.ok(!summaryPrompt.includes("SECRET-SNAPSHOT"), "context snapshots do not leak into the fold summary");
    assert.ok(!summaryPrompt.includes("[nexon] context snapshot"));
    assert.ok(!summaryPrompt.includes("[nexon] turn 1"));
    assert.equal(controller.agent.meta.modelCalls, 1, "the summary call is a model call");
    assert.equal(controller.agent.meta.inputTokens, 100);
    assert.equal(controller.agent.meta.outputTokens, 50);
    const goal = readGoal(store.dir(record.id));
    assert.equal(goal?.usage.requests, 1, "the goal counts the summary request");
    assert.equal(goal?.usage.tokens, 150, "and its tokens");
  } finally {
    controller?.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("hooks config accepts the new lifecycle events and runs them", async () => {
  const home = tmp("nexon-harness-hook-home-");
  const cwd = tmp("nexon-harness-hook-cwd-");
  const marker = path.join(home, "events.log");
  try {
    const file = path.join(home, "hooks.json");
    fs.writeFileSync(file, JSON.stringify({
      hooks: [
        { event: "UserPromptSubmit", command: `printf 'UserPromptSubmit\\n' >> "${marker}"` },
        { event: "SubagentStop", command: `printf 'SubagentStop\\n' >> "${marker}"` },
        { event: "PreCompact", command: `printf 'PreCompact\\n' >> "${marker}"` },
        { event: "SessionEnd", command: `printf 'SessionEnd\\n' >> "${marker}"` },
      ],
    }), "utf8");
    const specs = listHooks({ home, cwd });
    assert.deepEqual(specs.map((spec) => spec.event).sort(), ["PreCompact", "SessionEnd", "SubagentStop", "UserPromptSubmit"]);
    await runHooks("PreCompact", { reason: "manual" }, { home, cwd });
    assert.match(fs.readFileSync(marker, "utf8"), /PreCompact/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("controller turns fire UserPromptSubmit and SessionEnd, and an overflow fold fires PreCompact", async () => {
  const home = tmp("nexon-harness-hook2-home-");
  const cwd = tmp("nexon-harness-hook2-cwd-");
  const marker = path.join(home, "events.log");
  const provider = new ScriptProvider([reply("done")]);
  let controller: SessionController | null = null;
  try {
    const store = new SessionStore(home);
    trustFolder(cwd, home);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "hooks.json"), JSON.stringify({
      hooks: [
        { event: "UserPromptSubmit", command: `printf 'UserPromptSubmit\\n' >> "${marker}"` },
        { event: "SessionEnd", command: `printf 'SessionEnd\\n' >> "${marker}"` },
      ],
    }), "utf8");
    const record = store.create(cwd);
    controller = new SessionController({ id: record.id, cwd, store, provider });
    await (controller as unknown as { runTurn: (text: string) => Promise<void> }).runTurn("hello");
    assert.match(fs.readFileSync(marker, "utf8"), /UserPromptSubmit/);
    controller.close();
    controller = null;
    for (let wait = 0; wait < 200; wait += 1) {
      if (fs.existsSync(marker) && fs.readFileSync(marker, "utf8").includes("SessionEnd")) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.match(fs.readFileSync(marker, "utf8"), /SessionEnd/, "closing the session fires SessionEnd");
    // A second close is a no-op: /api/shutdown can reach close through both the hub and the process stop.
    const again = new SessionController({ id: record.id, cwd, store, provider });
    await (again as unknown as { runTurn: (text: string) => Promise<void> }).runTurn("hello");
    const before = (fs.readFileSync(marker, "utf8").match(/SessionEnd/g) ?? []).length;
    again.close();
    again.close();
    for (let wait = 0; wait < 100; wait += 1) {
      if ((fs.readFileSync(marker, "utf8").match(/SessionEnd/g) ?? []).length > before) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal((fs.readFileSync(marker, "utf8").match(/SessionEnd/g) ?? []).length, before + 1,
      "a repeated close fires SessionEnd once");
  } finally {
    controller?.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }

  const home2 = tmp("nexon-harness-hook3-home-");
  const cwd2 = tmp("nexon-harness-hook3-cwd-");
  try {
    trustFolder(cwd2, home2);
    const reasons: string[] = [];
    const overflow = new Error("This model's maximum context length is 8192 tokens");
    const agent = new Agent({
      sessionDir: path.join(cwd2, "s"),
      task: "t",
      provider: new ScriptProvider([overflow, reply("Done.")]),
      home: home2,
      configOverride: { workdir: cwd2, stallThreshold: 0 },
      hooks: { preCompact: (reason) => { reasons.push(reason); } },
    });
    for (let n = 0; n < 12; n += 1) {
      agent.transcript.append({ role: n % 2 === 0 ? "assistant" : "user", content: `filler ${n} ${"x".repeat(500)}` });
    }
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.ok(reasons.includes("overflow"), "the fold's own compactions fire PreCompact");
  } finally {
    fs.rmSync(home2, { recursive: true, force: true });
    fs.rmSync(cwd2, { recursive: true, force: true });
  }
});

test("a finished sub-agent fires SubagentStop", async () => {
  const home = tmp("nexon-harness-sub-home-");
  const cwd = tmp("nexon-harness-sub-cwd-");
  try {
    trustFolder(cwd, home);
    const stops: Array<{ agentId: string; name: string; status: string }> = [];
    const provider = new ScriptProvider([
      reply("", [{ id: "call_agent", name: "agent", arguments: { description: "check", prompt: "say hi", run_in_background: false } }]),
      reply("child answer"),
      reply("parent answer"),
    ]);
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "t",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      hooks: { subagentStop: (info) => { stops.push(info); } },
    });
    const result = await agent.run();
    assert.equal(result.status, "done", result.reply);
    assert.equal(stops.length, 1, "the sub-agent's end is reported once");
    assert.equal(stops[0]?.status, "done");
    assert.ok(stops[0]?.agentId);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
