import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent, autoCompactThreshold } from "../src/agent.js";
import { compactTranscript, foldCutIndex, foldPrefixKey, SUM_PREFIX } from "../src/compact.js";
import { readGoal, writeGoal } from "../src/goal.js";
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
  compactionKeepRecent: 4, compactionMaxAttempts: 2, contextWindow: 200_000,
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

test("agent: a call over the fold threshold compacts before the next call and marks it automatic", async () => {
  const many = historyItems(20);
  const h = makeAgent({ reply: usageReply(185_000), items: many });
  const result = await h.agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.compactions, 1, "one automatic compaction");
  assert.ok(h.agent.transcript.get().length < many.length, "the transcript is shorter");

  const events = h.events.filter((e) => e.kind === "compaction");
  assert.equal(events.length, 1, "one compaction event");
  assert.equal(events[0].data.automatic, true);
  assert.equal(events[0].data.usage, 185_000);
  assert.equal(events[0].data.window, 200_000);
  assert.ok(Number(events[0].data.removed) > 0);
  assert.ok(String(events[0].data.summary).startsWith(SUM_PREFIX), "the summary is carried for the page");
  fs.rmSync(h.home, { recursive: true, force: true });
});

test("agent: a call below the threshold leaves the transcript alone", async () => {
  const many = historyItems(20);
  const h = makeAgent({ reply: usageReply(160_000), items: many });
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
  const h = makeAgent({ reply: usageReply(185_000), items: many, home });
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
  const h = makeAgent({ reply: usageReply(185_000), items });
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
        usage: { promptTokens: 185_000, completionTokens: 5, cachedPromptTokens: 0 },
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
  let toolRuns = 0;
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      // The fold's own summary call shares the main prefix but adds the control instruction; it is
      // not one of the turn's calls and must not consume the script.
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) return usageReply(10);
      calls += 1;
      if (calls <= 2) {
        return {
          content: "",
          toolCalls: [{ id: `tc${calls}`, name: "probe_tool", arguments: {} }],
          usage: { promptTokens: 185_000, completionTokens: 5, cachedPromptTokens: 0 },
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
    callTool: async () => {
      toolRuns += 1;
      return { ok: true, text: "ok" };
    },
  });
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.run();
  assert.equal(result.status, "done");
  const folds = events.filter((e) => e.kind === "compaction").length;
  assert.equal(calls, 3, "the turn ended instead of looping");
  assert.equal(toolRuns, 2, "both scripted tool rounds really ran; the fold's call did not eat one");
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
    async chat(messages): Promise<ModelReply> {
      // The fold's own summary call shares the main prefix but adds the control instruction; it is
      // not one of the turn's calls and must not consume the script.
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) return usageReply(10);
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          toolCalls: [{ id: "tc1", name: "edit_ctx", arguments: {} }],
          usage: { promptTokens: 185_000, completionTokens: 5, cachedPromptTokens: 0 },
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
    String(items[1]?.content ?? "").startsWith(SUM_PREFIX),
    "the conversation is still folded after the rollback",
  );
  fs.rmSync(home, { recursive: true, force: true });
});

test("controller: an automatic fold reaches the page with automatic, usage and window", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-autocompact-home-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-autocompact-project-"));
  const provider: Provider = { async chat() { return usageReply(185_000); } };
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
    assert.equal(compaction!.usage, 185_000);
    assert.equal(compaction!.window, 200_000);
    // The request also carries the memory context snapshot appended to the transcript, so the
    // last four kept messages begin one history item earlier: 18 older messages became one summary.
    assert.equal(compaction!.removed, 17, "18 older items became one summary");
    assert.ok(String(compaction!.summary).startsWith(SUM_PREFIX), "the summary travels with it");
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("autoCompactThreshold: the default is a fixed 85% of the window", () => {
  assert.equal(autoCompactThreshold(0), 0, "an unknown window never folds");
  assert.equal(autoCompactThreshold(200_000), 170_000, "default is 85% of the window");
  assert.equal(autoCompactThreshold(128_000), 108_800);
  assert.equal(autoCompactThreshold(200_000, 8_000), 170_000, "the default ignores the old reserve formula");
  assert.equal(autoCompactThreshold(1_000_000), 850_000, "default 85% on a large window");
  assert.equal(autoCompactThreshold(20_000), 17_000, "a small known window still folds at 85%");
});

test("compactTranscript: a precomputed summary for the same cut is used without a model call", async () => {
  const items: ChatMessage[] = [sys];
  for (let i = 0; i < 20; i += 1) items.push({ role: i % 2 ? "assistant" : "user", content: `m${i}` });
  const estimate = (list: ChatMessage[]) => list.reduce((sum, item) => sum + String(item.content ?? "").length, 0) / 4;
  const cut = foldCutIndex(items, 4, undefined, estimate);
  const key = foldPrefixKey(items, cut);
  let summarizerCalls = 0;
  let prefixCalls = 0;
  const r = await compactTranscript(
    items, 4,
    async () => { summarizerCalls += 1; return "stand-alone should not be asked"; },
    async () => { prefixCalls += 1; return "shared-prefix should not be asked"; },
    { precomputed: { prefixKey: key, cut, text: "PRECOMPUTED summary: the plan and the work so far.", prefixReused: true } },
  );
  assert.ok(r, "compaction happened");
  assert.equal(r!.source, "precomputed");
  assert.equal(r!.prefixReused, true, "a summary written on the shared prefix reports its cache reuse");
  assert.equal(summarizerCalls, 0, "no model summary call at fold time");
  assert.equal(prefixCalls, 0, "no shared-prefix summary call at fold time");
  assert.ok(String(r!.items[1]?.content).includes("PRECOMPUTED summary"));

  // A different prefix key (the conversation before the cut changed) makes the held summary stale.
  let asked = 0;
  const stale = await compactTranscript(
    items, 4,
    async () => { asked += 1; return "FOLD-TIME summary: the conversation had changed."; },
    undefined,
    { precomputed: { prefixKey: "not-the-same-key", cut, text: "STALE precomputed summary that must not be used." } },
  );
  assert.ok(stale);
  assert.equal(stale!.source, "summarizer", "a stale precomputed text is ignored");
  assert.equal(asked, 1);
  assert.ok(!String(stale!.items[1]?.content).includes("STALE precomputed"));

  // Appending after the cut keeps the held summary valid: the committed prefix did not change.
  const grown: ChatMessage[] = [...items, { role: "user", content: "later message" }, { role: "assistant", content: "later answer" }];
  const appended = await compactTranscript(
    grown, 4,
    async () => "stand-alone should not be asked",
    undefined,
    { precomputed: { prefixKey: key, cut, text: "PRECOMPUTED summary: still valid after appends." } },
  );
  assert.ok(appended);
  assert.equal(appended!.source, "precomputed", "an appended tail does not stale the held summary");

  // Editing a message before the cut changes the prefix key and must refuse the held summary.
  const edited = items.map((item, index) => (index === 2 ? { ...item, content: "changed earlier" } : item));
  let editedAsked = 0;
  const rejected = await compactTranscript(
    edited, 4,
    async () => { editedAsked += 1; return "FOLD-TIME summary after the edit."; },
    undefined,
    { precomputed: { prefixKey: key, cut, text: "STALE summary for the edited conversation." } },
  );
  assert.ok(rejected);
  assert.equal(rejected!.source, "summarizer", "an edited prefix refuses the held summary");
  assert.equal(editedAsked, 1);
  assert.ok(!String(rejected!.items[1]?.content).includes("STALE summary"));
});

test("compactTranscript: a precomputed tail past the retention budget is refused", async () => {
  const items: ChatMessage[] = [sys];
  for (let i = 0; i < 20; i += 1) items.push({ role: i % 2 ? "assistant" : "user", content: `m${i}` });
  const cut = foldCutIndex(items, 4, undefined);
  const key = foldPrefixKey(items, cut);
  // A limit below the tail's actual weight refuses the held text even without keepRecentTokens.
  let asked = 0;
  const refused = await compactTranscript(
    items, 4,
    async () => { asked += 1; return "FOLD-TIME summary after the tail outgrew the limit."; },
    undefined,
    { precomputed: { prefixKey: key, cut, text: "PRECOMPUTED summary: too old to keep.", tailLimitTokens: 1 } },
  );
  assert.ok(refused);
  assert.equal(refused!.source, "summarizer", "a tail over its limit refuses the precomputed text");
  assert.equal(asked, 1);

  // With a token budget, the tail is measured against the current budget too.
  let askedBudget = 0;
  const budgeted = await compactTranscript(
    items, 4,
    async () => { askedBudget += 1; return "FOLD-TIME summary under a tighter budget."; },
    undefined,
    {
      keepRecentTokens: 2,
      estimateTokens: (list) => list.reduce((sum, item) => sum + String(item.content ?? "").length, 0) / 4,
      precomputed: { prefixKey: key, cut, text: "PRECOMPUTED summary: the old tail is over budget." },
    },
  );
  assert.ok(budgeted);
  assert.notEqual(budgeted!.source, "precomputed", "a tail over the current budget refuses the precomputed text");
  assert.ok(askedBudget >= 1, "the fold wrote its own summary instead");
});

test("agent: a background summary written before the threshold replaces the fold's own call", async () => {
  const home = freshHome();
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let calls = 0;
  let providerCalls = 0;
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      providerCalls += 1;
      // The background summary shares the main prefix and ends with the fold instruction.
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) {
        return {
          content: "BACKGROUND summary: the work so far, long enough to be accepted as a summary.",
          toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 },
        };
      }
      calls += 1;
      // The first call sits within the lead of the 85% threshold (170K of 200K): below it, but
      // close enough that the next prompt is expected to cross it. The second call crosses it.
      const promptTokens = calls === 1 ? 165_000 : 185_000;
      return {
        content: "more work",
        toolCalls: calls === 2 ? [] : [{ id: `c${calls}`, name: "probe_tool", arguments: {} }],
        usage: { promptTokens, completionTokens: 5, cachedPromptTokens: 0 },
      };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg },
    callTool: async () => ({ ok: true, text: "ok" }),
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.compactions, 1, "the fold happened on the call past the threshold");
  const compaction = events.find((e) => e.kind === "compaction");
  assert.ok(compaction, "the fold is reported");
  assert.equal(compaction!.data.source, "precomputed", "the background summary was swapped in");
  assert.ok(String(compaction!.data.summary).includes("BACKGROUND summary"),
    "the summary text is the one written in the background");
  const backgroundCalls = events.filter((e) => e.kind === "fold_call" && e.data.background === true);
  assert.equal(backgroundCalls.length, 1, "the background summary is observable on its own");

  // The fold did not write a second summary synchronously: one background call, no fold-time call.
  const foldTimeCalls = events.filter((e) => e.kind === "fold_call" && e.data.background !== true);
  assert.equal(foldTimeCalls.length, 0, "the fold used the precomputed summary instead of asking again");
  // Real provider calls: two main calls, one background summary, no fold-time summary call.
  assert.equal(providerCalls, 3, "exactly one summary provider call");
  assert.equal(result.meta.modelCalls, 3, "the summary call is counted once in the totals");
  assert.equal(compaction!.data.prefixReused, true, "a shared-prefix background summary reports prefix reuse");
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: a background summary still in flight is awaited instead of a second summary call", async () => {
  const home = freshHome();
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let mainCalls = 0;
  let summaryCalls = 0;
  let releaseSummary: (() => void) | null = null;
  let summaryStarted: (() => void) | null = null;
  const started = new Promise<void>((resolve) => { summaryStarted = resolve; });
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) {
        summaryCalls += 1;
        summaryStarted?.();
        await new Promise<void>((resolve) => { releaseSummary = resolve; });
        return {
          content: "BACKGROUND summary: a slow answer long enough to be a valid summary.",
          toolCalls: [], usage: { promptTokens: 2, completionTokens: 3, cachedPromptTokens: 0 },
        };
      }
      mainCalls += 1;
      const promptTokens = mainCalls === 1 ? 165_000 : 185_000;
      return {
        content: "more work",
        toolCalls: mainCalls === 2 ? [] : [{ id: `c${mainCalls}`, name: "probe_tool", arguments: {} }],
        usage: { promptTokens, completionTokens: 5, cachedPromptTokens: 0 },
      };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg },
    callTool: async () => ({ ok: true, text: "ok" }),
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  agent.transcript.replaceAll(historyItems(20));
  const run = agent.run();
  await started;
  // Wait until the fold actually begins: that is the point where it waits on the held summary.
  for (let wait = 0; wait < 200 && !events.some((e) => e.kind === "compaction_start"); wait += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(events.some((e) => e.kind === "compaction_start"), "the fold reached its wait point");
  assert.equal(summaryCalls, 1, "the background request is still the only summary request");
  releaseSummary?.();
  const result = await run;
  assert.equal(result.status, "done");
  assert.equal(summaryCalls, 1, "only the background summary was requested");
  assert.equal(mainCalls, 2, "two main calls");
  assert.equal(result.meta.compactions, 1);
  const compaction = events.find((e) => e.kind === "compaction");
  assert.ok(compaction);
  assert.equal(compaction!.data.source, "precomputed", "the awaited background answer was swapped in");
  assert.ok(String(compaction!.data.summary).includes("BACKGROUND summary"));
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: stopping the turn while awaiting a background summary ends without a second summary call", async () => {
  const home = freshHome();
  let mainCalls = 0;
  let summaryCalls = 0;
  let releaseSummary: (() => void) | null = null;
  let summaryStarted: (() => void) | null = null;
  const started = new Promise<void>((resolve) => { summaryStarted = resolve; });
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) {
        summaryCalls += 1;
        summaryStarted?.();
        await new Promise<void>((resolve) => { releaseSummary = resolve; });
        return { content: "BACKGROUND summary: late answer that should not be used.", toolCalls: [], usage: { promptTokens: 2, completionTokens: 3 } };
      }
      mainCalls += 1;
      return {
        content: "more work",
        toolCalls: mainCalls === 2 ? [{ id: "never", name: "probe_tool", arguments: {} }] : [{ id: `c${mainCalls}`, name: "probe_tool", arguments: {} }],
        usage: { promptTokens: mainCalls === 1 ? 165_000 : 185_000, completionTokens: 5 },
      };
    },
  };
  let toolRuns = 0;
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg },
    callTool: async () => { toolRuns += 1; return { ok: true, text: "ok" }; },
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  agent.transcript.replaceAll(historyItems(20));
  const run = agent.run();
  await started;
  for (let wait = 0; wait < 200 && !events.some((e) => e.kind === "compaction_start"); wait += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(events.some((e) => e.kind === "compaction_start"), "the fold reached its wait point");
  agent.interrupt();
  // The background promise is deliberately left pending: the turn must end on its own.
  const result = await Promise.race([
    run,
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("turn did not end while the background summary hung")), 500)),
  ]);
  assert.equal(result.status, "interrupted");
  assert.equal(summaryCalls, 1, "the background request was not repeated after the stop");
  assert.equal(toolRuns, 1, "only the first round's tool ran; the stopped turn ran nothing after the summary wait");
  assert.equal(events.filter((e) => e.kind === "compaction_start").length, 1, "one fold start");
  assert.equal(events.filter((e) => e.kind === "compaction_skipped").length, 1, "the pending compaction line is closed");
  assert.equal(events.filter((e) => e.kind === "interrupted").length, 1, "the interruption is reported once");
  releaseSummary?.();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(events.filter((e) => e.kind === "compaction").length, 0, "the late answer is not applied");
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: a spent cost budget refuses the background pre-summary after the main call", async () => {
  const home = freshHome();
  let mainCalls = 0;
  let summaryCalls = 0;
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) {
        summaryCalls += 1;
        return { content: "BACKGROUND summary: should not have been requested.", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
      }
      mainCalls += 1;
      return {
        content: "more work",
        toolCalls: mainCalls === 1 ? [{ id: "c1", name: "probe_tool", arguments: {} }] : [],
        usage: { promptTokens: mainCalls === 1 ? 165_000 : 10, completionTokens: 5 },
      };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    // The first main call alone costs 165 USD at this pricing, past the 1 USD cap.
    configOverride: { ...baseCfg, maxCostUsd: 1, pricing: { input: 1000, output: 1000, cachedInput: 0 } },
    callTool: async () => ({ ok: true, text: "ok" }),
  });
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.run();
  assert.equal(result.status, "max_cost");
  assert.equal(mainCalls, 1, "the main call ran before the cap stopped the turn");
  assert.equal(summaryCalls, 0, "no paid background summary starts once the turn's cost budget is spent");
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: a spent token budget refuses the background pre-summary after the main call", async () => {
  const home = freshHome({ token_budget: 165_000 });
  let mainCalls = 0;
  let summaryCalls = 0;
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) {
        summaryCalls += 1;
        return { content: "BACKGROUND summary: should not have been requested.", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
      }
      mainCalls += 1;
      return {
        content: "more work",
        toolCalls: mainCalls === 1 ? [{ id: "c1", name: "probe_tool", arguments: {} }] : [],
        usage: { promptTokens: mainCalls === 1 ? 165_000 : 10, completionTokens: 5 },
      };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg },
    callTool: async () => ({ ok: true, text: "ok" }),
  });
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.run();
  assert.equal(result.status, "token_budget");
  assert.equal(mainCalls, 1, "the main call ran before the token budget stopped the turn");
  assert.equal(summaryCalls, 0, "no paid background summary starts once the token budget is spent");
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: a background summary that ignores abort is bounded by its timeout and retry cap", async () => {
  const home = freshHome();
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let mainCalls = 0;
  let summaryCalls = 0;
  let release: (() => void) | null = null;
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) {
        summaryCalls += 1;
        // Ignores the abort signal entirely and never resolves on its own.
        await new Promise<void>((resolve) => { release = resolve; });
        return { content: "LATE summary that should never be used.", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
      }
      mainCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 8));
      return {
        content: "more work",
        toolCalls: mainCalls < 5 ? [{ id: `c${mainCalls}`, name: "probe_tool", arguments: {} }] : [],
        usage: { promptTokens: mainCalls < 5 ? 165_000 : 10, completionTokens: 5 },
      };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg },
    // A short timeout so the test does not wait the production 60 seconds.
    precomputeTimeoutMs: 5,
    callTool: async () => ({ ok: true, text: "ok" }),
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(summaryCalls, 2, "two timed-out attempts at most");
  const timedOut = events.filter((e) => e.kind === "fold_call" && e.data.timedOut === true);
  assert.equal(timedOut.length, 2, "each timeout is reported and counted as a failure");
  release?.();
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: cancelling a hanging background summary does not later count as a timeout or charge the goal", async () => {
  const home = freshHome();
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let mainCalls = 0;
  let summaryCalls = 0;
  let release: (() => void) | null = null;
  let summaryStarted: (() => void) | null = null;
  const started = new Promise<void>((resolve) => { summaryStarted = resolve; });
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) {
        summaryCalls += 1;
        summaryStarted?.();
        await new Promise<void>((resolve) => { release = resolve; });
        return { content: "LATE summary.", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
      }
      mainCalls += 1;
      return {
        content: "work",
        toolCalls: mainCalls === 1 ? [{ id: "c1", name: "probe_tool", arguments: {} }] : [],
        usage: { promptTokens: mainCalls === 1 ? 165_000 : 10, completionTokens: 1 },
      };
    },
  };
  const sessionDir = path.join(home, "session");
  writeGoal(sessionDir, {
    objective: "finish the task", status: "active",
    limits: { tokens: 1_000_000 }, usage: { seconds: 0, tokens: 0, requests: 0 },
    createdAt: 1, updatedAt: 1,
  });
  const agent = new Agent({
    sessionDir,
    provider,
    home,
    configOverride: { ...baseCfg },
    precomputeTimeoutMs: 15,
    callTool: async () => ({ ok: true, text: "ok" }),
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.run();
  assert.equal(result.status, "done");
  await started;
  const goalBefore = readGoal(sessionDir);
  const requestsBefore = goalBefore?.usage.requests ?? 0;
  agent.resetTranscript();
  // Wait past the background timeout: the cancelled task must not be reclassified as a timeout.
  await new Promise((resolve) => setTimeout(resolve, 40));
  const aborted = events.filter((e) => e.kind === "fold_call" && e.data.aborted === true);
  const timedOut = events.filter((e) => e.kind === "fold_call" && e.data.timedOut === true);
  assert.equal(summaryCalls, 1);
  assert.equal(aborted.length, 1, "the cancelled background request is reported as cancelled");
  assert.equal(timedOut.length, 0, "a cancelled request is not counted as a timeout");
  const goalAfter = readGoal(sessionDir);
  assert.equal(goalAfter?.usage.requests ?? 0, requestsBefore, "a cancelled request does not charge the goal");
  release?.();
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: a goal with a request cap never starts a concurrent background summary", async () => {
  const home = freshHome();
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let mainCalls = 0;
  let summaryCalls = 0;
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) {
        summaryCalls += 1;
        return { content: "SUMMARY should not be requested.", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
      }
      mainCalls += 1;
      return {
        content: "more work",
        toolCalls: mainCalls === 1 ? [{ id: "c1", name: "probe_tool", arguments: {} }] : [],
        usage: { promptTokens: mainCalls === 1 ? 165_000 : 10, completionTokens: 5 },
      };
    },
  };
  const sessionDir = path.join(home, "session");
  writeGoal(sessionDir, {
    objective: "finish the task", status: "active",
    limits: { requests: 4 }, usage: { seconds: 0, tokens: 0, requests: 0 },
    createdAt: 1, updatedAt: 1,
  });
  const agent = new Agent({
    sessionDir,
    provider,
    home,
    configOverride: { ...baseCfg },
    callTool: async () => ({ ok: true, text: "ok" }),
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(summaryCalls, 0, "no concurrent summary is started under a request-capped goal");
  assert.equal(events.filter((e) => e.kind === "fold_call" && e.data.background === true).length, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: a token-budget cut skips the background pre-summary and lets the normal fold run", async () => {
  const home = freshHome();
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let mainCalls = 0;
  let summaryCalls = 0;
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) {
        summaryCalls += 1;
        return {
          content: "FOLD-TIME summary: written by the fold itself, long enough to be used.",
          toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 },
        };
      }
      mainCalls += 1;
      return {
        content: "more work",
        toolCalls: mainCalls === 1 ? [{ id: "c1", name: "probe_tool", arguments: {} }] : [],
        usage: { promptTokens: mainCalls === 1 ? 165_000 : 185_000, completionTokens: 5 },
      };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg },
    // A token budget far below the tail's weight moves the cut off the message-count cut.
    compactionKeepRecentTokens: 1,
    callTool: async () => ({ ok: true, text: "ok" }),
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.compactions, 1, "the fold still ran at the threshold");
  assert.equal(events.filter((e) => e.kind === "fold_call" && e.data.background === true).length, 0,
    "no background summary when the token budget picks a different cut");
  const compaction = events.find((e) => e.kind === "compaction");
  assert.ok(compaction && compaction.data.source !== "precomputed", "the normal fold path produced the summary");
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: resetting the conversation cancels an in-flight background summary and drops its late result", async () => {
  const home = freshHome();
  let mainCalls = 0;
  let summaryCalls = 0;
  let releaseSummary: (() => void) | null = null;
  let summaryStarted: (() => void) | null = null;
  const started = new Promise<void>((resolve) => { summaryStarted = resolve; });
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) {
        summaryCalls += 1;
        summaryStarted?.();
        await new Promise<void>((resolve) => { releaseSummary = resolve; });
        return {
          content: "LATE background summary: must not be charged or kept after a reset.",
          toolCalls: [], usage: { promptTokens: 999, completionTokens: 999 },
        };
      }
      mainCalls += 1;
      return {
        content: "work",
        toolCalls: mainCalls === 1 ? [{ id: "c1", name: "probe_tool", arguments: {} }] : [],
        usage: { promptTokens: mainCalls === 1 ? 165_000 : 10, completionTokens: 1 },
      };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg },
    callTool: async () => ({ ok: true, text: "ok" }),
  });
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(summaryCalls, 1);
  // The background request is still in flight when the conversation is reset.
  agent.resetTranscript();
  releaseSummary?.();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(agent.meta.modelCalls, 0, "the late background result is not counted after reset");
  assert.equal(agent.meta.inputTokens, 0, "the late background tokens are not charged");
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: repeated unusable background summaries are bounded", async () => {
  const home = freshHome();
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let mainCalls = 0;
  let summaryCalls = 0;
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) {
        summaryCalls += 1;
        // Too short to be a usable summary: the background attempt fails and may retry.
        return { content: "no", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
      }
      mainCalls += 1;
      return {
        content: "more work",
        toolCalls: mainCalls < 5 ? [{ id: `c${mainCalls}`, name: "probe_tool", arguments: {} }] : [],
        usage: { promptTokens: mainCalls < 5 ? 165_000 : 10, completionTokens: 5 },
      };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg },
    callTool: async () => ({ ok: true, text: "ok" }),
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  agent.transcript.replaceAll(historyItems(20));
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(summaryCalls, 2, "at most two background attempts in one cycle");
  const background = events.filter((e) => e.kind === "fold_call" && e.data.background === true);
  assert.equal(background.length, 2, "each failed attempt is observable");
  fs.rmSync(home, { recursive: true, force: true });
});

test("agent: the page is told when a fold starts and how it ended", async () => {
  const many = historyItems(20);
  const h = makeAgent({ reply: usageReply(185_000), items: many });
  await h.agent.run();
  const kinds = h.events.map((e) => e.kind).filter((kind) => kind.startsWith("compaction"));
  assert.deepEqual(kinds, ["compaction_start", "compaction"]);
  fs.rmSync(h.home, { recursive: true, force: true });
});

test("agent: a fold with nothing to remove says it was skipped", async () => {
  const items: ChatMessage[] = [
    sys,
    { role: "user", content: "older" },
    { role: "assistant", content: null, tool_calls: [{ id: "tc1", name: "bash", arguments: { command: "echo hi", description: "x" } }] },
    { role: "tool", tool_call_id: "tc1", content: "hi" },
    { role: "user", content: "u1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "u2" },
  ];
  const h = makeAgent({ reply: usageReply(185_000), items });
  await h.agent.run();
  const kinds = h.events.map((e) => e.kind).filter((kind) => kind.startsWith("compaction"));
  assert.deepEqual(kinds, ["compaction_start", "compaction_skipped"]);
  fs.rmSync(h.home, { recursive: true, force: true });
});

/** A controller whose provider answers the summary call with `summary`. */
async function foldWithSummary(summary: string): Promise<{ items: ChatMessage[]; events: string[] }> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-autocompact-home-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-autocompact-project-"));
  const events: string[] = [];
  const provider: Provider = {
    async chat(messages) {
      const first = String(messages[0]?.content ?? "");
      if (first.startsWith("Summarize the conversation below")) {
        return { content: summary, toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
      }
      return usageReply(185_000);
    },
  };
  const running = await startServer({
    store: new SessionStore(home), provider, configOverride: { ...baseCfg, workdir: project },
  });
  try {
    const url = new URL(running.url);
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
    const made = await (await fetch(`${url.origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd: project }),
    })).json() as { id: string };
    const controller = running.hub.controller(made.id);
    assert.ok(controller, "the hub opened the session");
    controller.subscribe((event) => events.push(String(event.type)));
    controller.agent.transcript.replaceAll(historyItems(20));
    await controller.agent.send("go");
    return { items: controller.agent.transcript.get(), events };
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("controller: a summary that is only a preamble falls back to the mechanical one", async () => {
  const { items } = await foldWithSummary("Let me read the file first.");
  const summary = String(items[1]?.content ?? "");
  assert.ok(summary.includes("[user]:"), "the mechanical summary was used");
  assert.ok(!summary.includes("Let me read the file first."), "the preamble did not replace the conversation");
});

test("controller: a written summary replaces the mechanical one", async () => {
  const written = "1. Primary request and intent: keep the conversation's state.\n6. Current work: the fold itself.";
  const { items, events } = await foldWithSummary(written);
  const summary = String(items[1]?.content ?? "");
  assert.ok(summary.includes("Primary request and intent"), "the model's summary is in the conversation");
  assert.ok(!summary.includes("[user]:"), "the mechanical lines were not kept");
  assert.ok(events.includes("compaction_start") && events.includes("compaction"), "the page saw the fold start and end");
});

test("controller: a model-written summary leaves the pending event well ahead of the finished one", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-autocompact-home-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-autocompact-project-"));
  const provider: Provider = {
    async chat(messages) {
      const first = String(messages[0]?.content ?? "");
      if (first.startsWith("Summarize the conversation below")) {
        // A model that takes its time: the wait the pending line exists for.
        await new Promise((resolve) => setTimeout(resolve, 400));
        return {
          content: "1. Primary request and intent: a written summary long enough to be used.",
          toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 },
        };
      }
      return usageReply(185_000);
    },
  };
  const running = await startServer({
    store: new SessionStore(home), provider, configOverride: { ...baseCfg, workdir: project },
  });
  try {
    const url = new URL(running.url);
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
    const made = await (await fetch(`${url.origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd: project }),
    })).json() as { id: string };
    const controller = running.hub.controller(made.id);
    assert.ok(controller, "the hub opened the session");
    controller.agent.transcript.replaceAll(historyItems(20));

    // The stream the page reads, with the moment each fold event arrives.
    const stream = await fetch(`${url.origin}/api/sessions/${made.id}/events`, { headers });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    const began = Date.now();
    const seen: Array<{ type: string; ms: number }> = [];
    const reading = (async () => {
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let at: number;
        while ((at = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const line = block.split("\n").find((row) => row.startsWith("data: "));
          if (!line) continue;
          const event = JSON.parse(line.slice(6)) as { type?: string };
          if (event.type?.startsWith("compaction")) seen.push({ type: event.type, ms: Date.now() - began });
        }
      }
    })();

    await new Promise((resolve) => setTimeout(resolve, 200));
    await controller.agent.send("go");
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && seen.length < 2) await new Promise((resolve) => setTimeout(resolve, 50));
    await reader.cancel();
    await reading.catch(() => undefined);

    const pending = seen.find((row) => row.type === "compaction_start");
    const finished = seen.find((row) => row.type === "compaction");
    assert.ok(pending && finished, "the page was told the fold started and that it finished");
    assert.ok(finished.ms - pending.ms >= 200, `the finished event came ${finished.ms - pending.ms}ms after the pending one`);
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("agent: overflow recovery steps down keepRecent when default tail cannot trim oversized items", async () => {
  const home = freshHome();
  let calls = 0;
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      calls += 1;
      const totalChars = JSON.stringify(messages).length;
      if (totalChars > 20_000) throw new Error("400 prompt is too long");
      return usageReply(10);
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg, compactionKeepRecent: 12 },
  });
  // Only 8 messages total (< keepRecent + 2): fixed keepRecent=12 would return null on overflow.
  agent.transcript.replaceAll([
    sys,
    { role: "user", content: "step 1" },
    { role: "assistant", content: "a".repeat(25_000) },
    { role: "user", content: "step 2" },
    { role: "assistant", content: "b".repeat(25_000) },
    { role: "user", content: "step 3" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "continue" },
  ]);
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(calls, 2, "retried once after stepping down keepRecent");
  assert.equal(result.meta.compactions, 1);
  assert.ok(String(agent.transcript.get()[1]?.content ?? "").startsWith(SUM_PREFIX));
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("agent: auto-compaction falls back to estimated contextTokens when provider omits promptTokens", async () => {
  const home = freshHome();
  const many: ChatMessage[] = [sys];
  for (let i = 0; i < 20; i += 1) {
    many.push({ role: i % 2 ? "assistant" : "user", content: `msg ${i} ${"x".repeat(6_000)}` });
  }
  const h = makeAgent({
    reply: usageReply(0),
    items: many,
    home,
    cfg: { contextWindow: 10_000 },
  });
  const result = await h.agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.compactions, 1, "falls back to calibrated character estimate when promptTokens is 0");
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("agent: pre-call auto-compaction folds oversized tool growth before sending the next request", async () => {
  const home = freshHome();
  const calls: number[] = [];
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) return usageReply(10);
      const msgChars = JSON.stringify(messages).length;
      calls.push(msgChars);
      if (calls.length === 1) {
        return {
          content: "",
          toolCalls: [{ id: "tc1", name: "big_read", arguments: {} }],
          usage: { promptTokens: 4_800, completionTokens: 5, cachedPromptTokens: 0 },
        };
      }
      return usageReply(2_000);
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    provider,
    home,
    configOverride: { ...baseCfg, contextWindow: 7_000, compactionKeepRecent: 2 },
    callTool: async () => ({ ok: true, text: "z".repeat(6_000) }),
  });
  // ~18K chars (~4.5K tokens) initially, below the 5.95K threshold; the 6K tool output crosses it before Call 2.
  const seed: ChatMessage[] = [sys];
  for (let i = 0; i < 6; i += 1) {
    seed.push({ role: i % 2 ? "assistant" : "user", content: `turn ${i} ${"w".repeat(3_000)}` });
  }
  agent.transcript.replaceAll(seed);
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(calls.length, 2);
  assert.equal(result.meta.compactions, 1, "pre-call compaction ran once before sending Call 2");
  assert.ok(calls[1] < calls[0], `Call 2 (${calls[1]} chars) arrived smaller than Call 1 (${calls[0]} chars)`);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("autoCompactThreshold and settings: explicit percent overrides the 85% default and validates via API", async () => {
  assert.equal(autoCompactThreshold(200_000, undefined, 80), 160_000);
  assert.equal(autoCompactThreshold(200_000, undefined, 85), 170_000);
  assert.equal(autoCompactThreshold(200_000, undefined, 90), 180_000);
  assert.equal(autoCompactThreshold(200_000, undefined, 95), 190_000);
  assert.equal(autoCompactThreshold(200_000, undefined, null), 170_000, "absent setting uses 85%");

  // At 80% on 200K (160K), 162K triggers compaction even though the default 85% threshold (170K) would not.
  const home80 = freshHome({ auto_compact_threshold: 80 });
  const h80 = makeAgent({ reply: usageReply(162_000), items: historyItems(20), home: home80 });
  const r80 = await h80.agent.run();
  assert.equal(r80.meta.compactions, 1, "80% threshold triggers at 162K on 200K window");
  fs.rmSync(home80, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

  // Settings API validation + persistence
  const homeApi = freshHome();
  const projectApi = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-autocompact-api-"));
  const running = await startServer({
    store: new SessionStore(homeApi),
    provider: new FixedProvider(usageReply(10)),
    configOverride: { ...baseCfg, workdir: projectApi },
  });
  try {
    const url = new URL(running.url);
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
    const set90 = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "auto_compact_threshold", value: 90 }),
    });
    assert.equal(set90.status, 200);
    assert.equal((await set90.json() as { values?: { auto_compact_threshold?: unknown } }).values?.auto_compact_threshold, 90);

    const bad = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "auto_compact_threshold", value: 100 }),
    });
    assert.equal(bad.status, 400);

    const reset = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "auto_compact_threshold", value: null }),
    });
    assert.equal(reset.status, 200);
    assert.equal((await reset.json() as { values?: { auto_compact_threshold?: unknown } }).values?.auto_compact_threshold, 85);

    // model_max_retries validation & persistence
    const setRetries = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "model_max_retries", value: 120 }),
    });
    assert.equal(setRetries.status, 200);
    assert.equal((await setRetries.json() as { values?: { model_max_retries?: unknown } }).values?.model_max_retries, 120);

    const badRetries = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "model_max_retries", value: 1000 }),
    });
    assert.equal(badRetries.status, 400);

    const clearRetries = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "model_max_retries", value: null }),
    });
    assert.equal(clearRetries.status, 200);
    assert.equal((await clearRetries.json() as { values?: { model_max_retries?: unknown } }).values?.model_max_retries, null);

    // model_retry_budget_s validation & persistence
    const setBudget = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "model_retry_budget_s", value: 900 }),
    });
    assert.equal(setBudget.status, 200);
    assert.equal((await setBudget.json() as { values?: { model_retry_budget_s?: unknown } }).values?.model_retry_budget_s, 900);

    const setUnlimited = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "model_retry_budget_s", value: 0 }),
    });
    assert.equal(setUnlimited.status, 200);
    assert.equal((await setUnlimited.json() as { values?: { model_retry_budget_s?: unknown } }).values?.model_retry_budget_s, 0);

    const badBudget = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "model_retry_budget_s", value: 5 }),
    });
    assert.equal(badBudget.status, 400);

    const clearBudget = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "model_retry_budget_s", value: null }),
    });
    assert.equal(clearBudget.status, 200);
    assert.equal((await clearBudget.json() as { values?: { model_retry_budget_s?: unknown } }).values?.model_retry_budget_s, null);
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(homeApi, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(projectApi, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
