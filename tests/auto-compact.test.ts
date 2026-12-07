import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent } from "../src/agent.js";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import type { Provider } from "../src/provider.js";

const sys: ChatMessage = { role: "system", content: "system" };

/** A provider that answers every call with the same reply, and counts the calls. */
class FixedProvider implements Provider {
  calls = 0;
  constructor(private readonly reply: ModelReply) {}
  async chat(): Promise<ModelReply> {
    this.calls += 1;
    return this.reply;
  }
}

function usageReply(promptTokens: number, content = "done"): ModelReply {
  return { content, toolCalls: [], usage: { promptTokens, completionTokens: 5, cachedPromptTokens: 0 } };
}

/** A temp home, with a settings.json written when one is given. */
function freshHome(settings?: Record<string, unknown>): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-autocompact-home-"));
  if (settings) fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify(settings), "utf8");
  return home;
}

/** A long enough conversation for compaction to have something to fold. */
function historyItems(count: number): ChatMessage[] {
  const items: ChatMessage[] = [sys];
  for (let i = 0; i < count; i += 1) items.push({ role: i % 2 ? "assistant" : "user", content: `m${i}` });
  return items;
}

const baseCfg = {
  workdir: "/tmp", stallThreshold: 0, stallHardStop: 1, compactionEnabled: true,
  compactionKeepRecent: 4, compactionMaxAttempts: 2, contextWindow: 100,
};

interface Harness {
  agent: Agent;
  events: Array<{ kind: string; data: Record<string, unknown> }>;
  home: string;
}

function makeAgent(opts: {
  reply: ModelReply;
  home?: string;
  cfg?: Record<string, unknown>;
  items?: ChatMessage[];
}): Harness {
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const home = opts.home ?? freshHome();
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider: new FixedProvider(opts.reply),
    home,
    configOverride: { ...baseCfg, ...(opts.cfg ?? {}) },
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  if (opts.items) agent.transcript.replaceAll(opts.items);
  return { agent, events, home };
}

test("agent: a call over 85% of the window compacts before the next call and marks it automatic", async () => {
  const many = historyItems(20);
  const h = makeAgent({ reply: usageReply(90), items: many });
  const result = await h.agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.compactions, 1, "one automatic compaction");
  assert.ok(h.agent.transcript.get().length < many.length, "the transcript is shorter");

  const events = h.events.filter((e) => e.kind === "compaction");
  assert.equal(events.length, 1, "one compaction event");
  assert.equal(events[0].data.automatic, true);
  assert.equal(events[0].data.usage, 90);
  assert.equal(events[0].data.window, 100);
  assert.ok(Number(events[0].data.removed) > 0);
  assert.ok(String(events[0].data.summary).includes("compacted"), "the summary is carried for the page");
  fs.rmSync(h.home, { recursive: true, force: true });
});

test("agent: a call below the threshold leaves the transcript alone", async () => {
  const many = historyItems(20);
  const h = makeAgent({ reply: usageReply(84), items: many });
  const result = await h.agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.compactions, 0);
  assert.equal(h.events.filter((e) => e.kind === "compaction").length, 0);
  assert.equal(h.agent.transcript.get().length, many.length + 1, "only the reply was appended");
  fs.rmSync(h.home, { recursive: true, force: true });
});

test("agent: auto_compact false in settings turns the early fold off", async () => {
  const many = historyItems(20);
  const home = freshHome({ auto_compact: false });
  const h = makeAgent({ reply: usageReply(90), items: many, home });
  const result = await h.agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.compactions, 0);
  assert.equal(h.events.filter((e) => e.kind === "compaction").length, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: an unknown context window never triggers the early fold", async () => {
  const many = historyItems(20);
  const h = makeAgent({ reply: usageReply(1_000_000), items: many, cfg: { contextWindow: 0 } });
  const result = await h.agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.compactions, 0);
  assert.equal(h.events.filter((e) => e.kind === "compaction").length, 0);
  fs.rmSync(h.home, { recursive: true, force: true });
});

test("agent: a fold that removes nothing is not reported as a compaction", async () => {
  // len 7, keepRecent 4: the safe cut lands before the assistant tool call, so the
  // fold would only replace one older message with a summary (removed === 0).
  const items: ChatMessage[] = [
    sys,
    { role: "user", content: "older" },
    { role: "assistant", content: null, tool_calls: [{ id: "tc1", name: "bash", arguments: { command: "echo hi", description: "x" } }] },
    { role: "tool", tool_call_id: "tc1", content: "hi" },
    { role: "user", content: "u1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "u2" },
  ];
  const h = makeAgent({ reply: usageReply(90), items });
  const result = await h.agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.compactions, 0);
  assert.equal(h.events.filter((e) => e.kind === "compaction").length, 0);
  assert.equal(h.agent.transcript.get()[1].content, "older", "the transcript was left alone");
  fs.rmSync(h.home, { recursive: true, force: true });
});

test("agent: an overflow error is not auto-compacted when overflow recovery is off", async () => {
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const home = freshHome();
  let calls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      throw new Error("400 context length exceeded");
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg, compactionEnabled: false },
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.run();
  assert.equal(result.status, "error");
  assert.equal(calls, 1);
  assert.equal(result.meta.compactions, 0);
  assert.equal(events.filter((e) => e.kind === "compaction").length, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: a stop while the automatic fold writes its summary runs no tool the reply asked for", async () => {
  const home = freshHome();
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let toolRan = false;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      return {
        content: "running it",
        toolCalls: [{ id: "c1", name: "bash", arguments: { command: "echo should-not-run", description: "x" } }],
        usage: { promptTokens: 90, completionTokens: 5, cachedPromptTokens: 0 },
      };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg },
    onEvent: (kind, data) => {
      events.push({ kind, data: (data ?? {}) as Record<string, unknown> });
      if (kind === "tool_start") toolRan = true;
    },
    // Writing the summary is a model call of its own; the person stops the turn while it runs.
    summarizer: async () => {
      agent.interrupt();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return "summary";
    },
  });
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.run();
  assert.equal(result.status, "interrupted");
  assert.equal(toolRan, false, "no tool ran after the stop");
  assert.equal(events.filter((e) => e.kind === "compaction").length, 1, "the fold itself had happened");
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: a turn with several tool rounds folds at most once per model call", async () => {
  const home = freshHome();
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let calls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls <= 2) {
        return {
          content: "",
          toolCalls: [{ id: `tc${calls}`, name: "probe_tool", arguments: {} }],
          usage: { promptTokens: 90, completionTokens: 5, cachedPromptTokens: 0 },
        };
      }
      return usageReply(10);
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg },
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    callTool: async () => ({ ok: true, text: "ok" }),
  });
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.run();
  assert.equal(result.status, "done");
  const folds = events.filter((e) => e.kind === "compaction").length;
  assert.equal(calls, 3, "the turn ended instead of looping");
  assert.ok(folds >= 1, "the first call crossed the threshold");
  assert.ok(folds <= calls, `at most one fold per model call (${folds} folds, ${calls} calls)`);
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: a context edit refused after an automatic fold goes back to the folded conversation", async () => {
  const home = freshHome();
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let calls = 0;
  let file = "";
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          toolCalls: [{ id: "tc1", name: "edit_ctx", arguments: {} }],
          usage: { promptTokens: 90, completionTokens: 5, cachedPromptTokens: 0 },
        };
      }
      // The conversation the model wrote is one the provider refuses.
      if (calls === 2) throw new Error("400 messages[2]: tool_use ids were found without tool_result blocks");
      return usageReply(10);
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg },
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    callTool: async () => {
      const edited: ChatMessage[] = [
        sys,
        { role: "user", content: "model edit" },
        { role: "assistant", content: null, tool_calls: [{ id: "x1", name: "bash", arguments: { command: "ls" } }] },
      ];
      fs.writeFileSync(file, JSON.stringify(edited), "utf8");
      return { ok: true, text: "edited" };
    },
  });
  file = agent.transcript.file;
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.send("go");
  assert.equal(result.status, "done");
  assert.ok(events.some((e) => e.kind === "context_edit_undone"), "the refused edit was undone");
  const items = agent.transcript.get();
  assert.ok(
    String(items[1]?.content ?? "").startsWith("[nexon] earlier conversation (compacted)"),
    "the conversation is still folded after the rollback",
  );
  fs.rmSync(home, { recursive: true, force: true });
});

test("controller: an automatic fold reaches the page with automatic, usage and window", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-autocompact-home-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-autocompact-project-"));
  const provider: Provider = { async chat() { return usageReply(90); } };
  const running = await startServer({
    store: new SessionStore(home),
    provider,
    configOverride: { ...baseCfg, workdir: project },
  });
  try {
    const url = new URL(running.url);
    const headers = {
      Authorization: `Bearer ${url.searchParams.get("token")}`,
      "Content-Type": "application/json",
    };
    const made = await (await fetch(`${url.origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd: project }),
    })).json() as { id: string };
    assert.ok(made.id, "the session exists");
    const controller = running.hub.controller(made.id);
    assert.ok(controller, "the hub opened the session");
    controller.agent.transcript.replaceAll(historyItems(20));
    await controller.agent.send("go");

    const compaction = controller.history().find((event) => event.type === "compaction");
    assert.ok(compaction, "the page was told");
    assert.equal(compaction!.automatic, true);
    assert.equal(compaction!.usage, 90);
    assert.equal(compaction!.window, 100);
    assert.equal(compaction!.removed, 16, "17 older items became one summary");
    assert.ok(String(compaction!.summary).includes("compacted"), "the summary travels with it");
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
