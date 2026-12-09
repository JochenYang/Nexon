import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent, outputFileName } from "../src/agent.js";
import { compactTranscript, JOURNAL_POINTER_PREFIX, SUM_PREFIX } from "../src/compact.js";
import { SessionController } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import { SessionStore } from "../src/session.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

/**
 * What a fold hands over. The summary is a map; the record on disk is the ground it was drawn
 * from, and the person's own words are the part of it that must not come back paraphrased.
 */

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-handoff-"));
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 } };
}

const OVERFLOW = new Error("This model's maximum context length is 8192 tokens");

class ScriptProvider implements Provider {
  i = 0;
  /** Every prompt the provider was asked, in order. */
  prompts: string[] = [];
  constructor(private scripts: (ModelReply | Error)[]) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.prompts.push(messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n"));
    const next = this.scripts[Math.min(this.i++, this.scripts.length - 1)];
    if (next instanceof Error) throw next;
    return next;
  }
}

/** A conversation long enough to be folded: a system prompt, a long message from the person, then filler. */
function longConversation(head: string, tail: string, filler = 12): ChatMessage[] {
  const items: ChatMessage[] = [
    { role: "system", content: "system" },
    { role: "user", content: `${head}${"x".repeat(5_000)}${tail}` },
  ];
  for (let n = 0; n < filler; n += 1) {
    items.push({ role: n % 2 === 0 ? "assistant" : "user", content: `filler ${n}` });
  }
  return items;
}

test("a fold says where the whole record of the conversation is, and a later fold does not stack the note", async () => {
  const dir = tmp();
  try {
    const sessionDir = path.join(dir, "s");
    const agent = new Agent({
      sessionDir,
      task: "t",
      provider: new ScriptProvider([OVERFLOW, reply("Done.")]),
      configOverride: { workdir: dir, stallThreshold: 0 },
    });
    for (const item of longConversation("HEAD-MARK ", " TAIL-MARK").slice(1)) agent.transcript.append(item);
    const result = await agent.run();
    assert.equal(result.status, "done", "the conversation was folded and the call retried");

    const summary = agent.transcript.get()[1];
    assert.equal(summary.role, "user");
    const text = summary.content as string;
    assert.ok(text.startsWith(SUM_PREFIX), "the summary is written as the model's own working notes");
    assert.match(text, /do not redo what it says is done/);
    assert.ok(text.includes(JOURNAL_POINTER_PREFIX), "the summary says where the record is");
    assert.ok(text.includes(path.join(sessionDir, "log", "journal.jsonl")), "and names the journal of this session");
    assert.match(text, /one JSON object per line/);

    // Folding again must leave one note, not two.
    const twice = agent.withJournalPointer(agent.transcript.get());
    assert.equal((twice[1].content as string).split(JOURNAL_POINTER_PREFIX).length - 1, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a mechanical summary keeps the person's own words, and says how much of them it left out", async () => {
  const items = longConversation("HEAD-MARK ", " TAIL-MARK", 6);
  const result = await compactTranscript(items, 4);
  assert.ok(result, "the conversation was folded");
  const text = result.items[1].content as string;
  assert.ok(text.includes("HEAD-MARK"), "the start of the message is kept as it was written");
  assert.ok(text.includes("TAIL-MARK"), "and so is its end");
  assert.match(text, /\[\d+ characters of this message are not repeated here\]/, "the part left out is named");
  assert.ok(!text.includes("x".repeat(3_000)), "the middle really is gone");
});

test("a summary that would not be smaller falls back to the short form rather than refusing the fold", async () => {
  // One message that is almost all there is to fold: kept whole, the summary would be as long as
  // what it replaces, and a fold that does not shrink the conversation is no fold.
  const long = `HEAD-MARK ${"y".repeat(3_100)} TAIL-MARK`;
  const items: ChatMessage[] = [
    { role: "system", content: "system" },
    { role: "user", content: long },
    { role: "assistant", content: "a" },
    { role: "user", content: "b" },
    { role: "assistant", content: "c" },
    { role: "user", content: "d" },
    { role: "assistant", content: "e" },
  ];
  const result = await compactTranscript(items, 4);
  assert.ok(result, "the fold still happens");
  const text = result.items[1].content as string;
  assert.ok(!text.includes("TAIL-MARK"), "the message is carried in the short form instead");
  assert.ok(text.length < long.length / 2, "and the summary is clearly smaller than what it replaced");
});

test("the model-written summary is asked for decisions apart from open questions, for unverified claims, and not to copy the plan", async () => {
  const dir = tmp();
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    const record = store.create(work);
    const provider = new ScriptProvider([
      OVERFLOW,
      // Overflow recovery uses the stand-alone prompt, which writes the summary; the last reply
      // ends the retried call.
      reply("1. Primary request and intent\nBuild the thing.\n8. Next step\nRun it."),
      reply("Done."),
    ]);
    const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
    try {
      for (const item of longConversation("HEAD-MARK ", " TAIL-MARK").slice(1)) controller.agent.transcript.append(item);
      const idle = new Promise<void>((resolve) => {
        const off = controller.subscribe((ev) => { if (ev.type === "idle") { off(); resolve(); } });
      });
      assert.equal(controller.send("go on").result, "sent");
      await idle;

      const prompt = provider.prompts.find((p) => p.startsWith("Summarize the conversation below"));
      assert.ok(prompt, "the model was asked to write the summary");
      assert.match(prompt, /Decisions settled, and questions still open/);
      assert.match(prompt, /an open question is not a decision/);
      assert.match(prompt, /never run or checked goes under an explicit `unverified` mark/);
      assert.match(prompt, /put back from its live source after this summary/);
      assert.ok(!prompt.includes("Do not mention that the conversation was compacted"),
        "the model is no longer told to hide the fold from the person");
      assert.ok(prompt.includes("HEAD-MARK") && prompt.includes("TAIL-MARK"),
        "the person's message reaches the summarizer in their own words");
      assert.ok(prompt.includes("x".repeat(3_000)), "whole, not cut to a line");

      const summary = controller.agent.transcript.get()[1].content as string;
      assert.ok(summary.startsWith(SUM_PREFIX), "the model's summary is used, under the new prefix");
      assert.match(summary, /8\. Next step/);
      assert.ok(summary.includes(JOURNAL_POINTER_PREFIX), "and it says where the record is");
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a tool that is not bash has its long output cut the same way, with the whole of it on disk", async () => {
  const dir = tmp();
  try {
    const sessionDir = path.join(dir, "s");
    const whole = `START ${"z".repeat(120_000)} END`;
    const agent = new Agent({
      sessionDir,
      task: "t",
      provider: new ScriptProvider([
        reply("calling it", [{ id: "call_1", name: "fake_tool", arguments: {} }]),
        reply("Done."),
      ]),
      configOverride: { workdir: dir, stallThreshold: 0, toolOutputMaxChars: 40_000 },
      extraTools: [{ type: "function", function: { name: "fake_tool", description: "test", parameters: { type: "object", properties: {} } } }],
      callTool: async () => ({ ok: true, text: whole }),
    });
    const result = await agent.run();
    assert.equal(result.status, "done");

    const tool = agent.transcript.get().find((m) => m.role === "tool");
    assert.ok(tool, "the tool ran");
    const text = tool.content as string;
    assert.ok(text.length <= 40_000, `the conversation carries ${text.length} characters, not ${whole.length}`);
    assert.match(text, /full output: /, "and is told where the rest is");
    assert.ok(text.includes("START") && text.includes("END"), "the head and the tail are kept");
    const onDisk = fs.readFileSync(path.join(sessionDir, "log", "outputs", outputFileName("call_1")), "utf8");
    assert.equal(onDisk, whole, "the whole output is on disk");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A provider that keeps the request it was sent, so a fold's prefix can be compared with the main one. */
class RecordingProvider implements Provider {
  readonly calls: Array<{ messages: ChatMessage[]; tools: unknown[] }> = [];
  constructor(private readonly scripts: ModelReply[]) {}
  async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
    this.calls.push({ messages: structuredClone(messages), tools: structuredClone(tools) });
    return this.scripts[Math.min(this.calls.length - 1, this.scripts.length - 1)];
  }
}

function historyItems(count: number): ChatMessage[] {
  const items: ChatMessage[] = [{ role: "system", content: "system" }];
  for (let i = 0; i < count; i += 1) items.push({ role: i % 2 ? "assistant" : "user", content: `m${i}` });
  return items;
}

test("a fold asks for its summary on the main request's own prefix, with the control message last", async () => {
  const dir = tmp();
  try {
    const home = path.join(dir, "home");
    const sessionDir = path.join(dir, "s");
    const provider = new RecordingProvider([
      // The call that crosses the fold threshold, then the summary written on the same prefix.
      { ...reply("done"), usage: { promptTokens: 170_000, completionTokens: 5, cachedPromptTokens: 0 } },
      { ...reply("SHARED-PREFIX-SUMMARY: the work so far, and what comes next."), usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } },
    ]);
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const agent = new Agent({
      sessionDir,
      task: "t",
      provider,
      home,
      configOverride: { workdir: dir, stallThreshold: 0, contextWindow: 200_000, compactionKeepRecent: 4 },
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    agent.transcript.replaceAll(historyItems(20));
    const result = await agent.run();
    assert.equal(result.status, "done");

    assert.equal(provider.calls.length, 2, "the main call and the fold's call");
    const [main, fold] = provider.calls;
    assert.ok(fold.messages.length === main.messages.length + 1, "only one message was added");
    assert.deepEqual(
      fold.messages.slice(0, main.messages.length),
      main.messages,
      "the system prompt, the history and their order are byte-for-byte the main request's",
    );
    assert.deepEqual(fold.tools, main.tools, "the tool list is byte-for-byte the main request's");
    const control = fold.messages[fold.messages.length - 1];
    assert.equal(control.role, "user", "the instruction is a user message at the end");
    assert.match(String(control.content), /folded/);
    assert.match(String(control.content), /Write the summary only/);
    assert.match(String(control.content), /last 4 messages are kept exactly as they are/,
      "the request names the tail the fold keeps, so the summary does not repeat it");

    const summary = String(agent.transcript.get()[1]?.content ?? "");
    assert.ok(summary.startsWith(SUM_PREFIX), "the summary keeps the fold's own heading");
    assert.ok(summary.includes("SHARED-PREFIX-SUMMARY"), "the shared-prefix answer is the summary");
    assert.ok(!agent.transcript.get().some((item) => String(item.content ?? "").includes("Write the summary only")),
      "the control message is not written into the conversation");

    const foldCall = events.find((event) => event.kind === "fold_call");
    assert.ok(foldCall, "the summary call is observable on its own");
    assert.equal(foldCall!.data.ok, true);
    assert.ok(!events.some((event) => event.kind === "stream"), "its stream is not reported as an answer");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a fold's shared-prefix attempt that answers with a tool call falls back to the stand-alone summary", async () => {
  const dir = tmp();
  try {
    const home = path.join(dir, "home");
    const sessionDir = path.join(dir, "s");
    const provider = new RecordingProvider([
      { ...reply("done"), usage: { promptTokens: 170_000, completionTokens: 5, cachedPromptTokens: 0 } },
      // Long enough to be a summary the threshold would accept: only the tool call makes it
      // unusable, so the case proves that a tool call is not a summary.
      reply("This sentence is long enough to pass the minimum length check, but it calls a tool.",
        [{ id: "call_1", name: "bash", arguments: { command: "echo hi" } }]),
    ]);
    const agent = new Agent({
      sessionDir,
      task: "t",
      provider,
      home,
      configOverride: { workdir: dir, stallThreshold: 0, contextWindow: 200_000, compactionKeepRecent: 4 },
      summarizer: async () => "OLD-PATH summary: the stand-alone prompt wrote this one.",
    });
    agent.transcript.replaceAll(historyItems(20));
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(provider.calls.length, 2, "no further attempt after the tool call");
    const summary = String(agent.transcript.get()[1]?.content ?? "");
    assert.ok(summary.includes("OLD-PATH summary"), "the stand-alone summary replaced the tool call");
    assert.equal(result.meta.bashCalls, 0, "the fold's tool call was never run");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a fold's shared-prefix answer that was cut at the output limit falls back to the stand-alone summary", async () => {
  const dir = tmp();
  try {
    const home = path.join(dir, "home");
    const sessionDir = path.join(dir, "s");
    const provider = new RecordingProvider([
      { ...reply("done"), usage: { promptTokens: 170_000, completionTokens: 5, cachedPromptTokens: 0 } },
      {
        ...reply("A summary-looking answer long enough to pass the length check, but it stops mid-"),
        cut: "output-limit",
      },
    ]);
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const agent = new Agent({
      sessionDir,
      task: "t",
      provider,
      home,
      configOverride: { workdir: dir, stallThreshold: 0, contextWindow: 200_000, compactionKeepRecent: 4 },
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
      summarizer: async () => "OLD-PATH summary: the stand-alone prompt wrote this one.",
    });
    agent.transcript.replaceAll(historyItems(20));
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(provider.calls.length, 2, "the cut answer was not asked for again");
    const summary = String(agent.transcript.get()[1]?.content ?? "");
    assert.ok(summary.includes("OLD-PATH summary"), "the stand-alone summary replaced the cut answer");
    const foldCall = events.find((event) => event.kind === "fold_call");
    assert.ok(foldCall, "the shared-prefix attempt is still observable");
    assert.equal(foldCall!.data.ok, false, "the cut answer was not accepted");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("overflow recovery does not ask for a shared-prefix summary of the oversized conversation", async () => {
  const dir = tmp();
  try {
    const sessionDir = path.join(dir, "s");
    const provider = new ScriptProvider([OVERFLOW, reply("Done.")]);
    const agent = new Agent({
      sessionDir,
      task: "t",
      provider,
      configOverride: { workdir: dir, stallThreshold: 0 },
    });
    for (const item of longConversation("HEAD-MARK ", " TAIL-MARK").slice(1)) agent.transcript.append(item);
    const result = await agent.run();
    assert.equal(result.status, "done", "the conversation was folded and the call retried");
    assert.equal(provider.i, 2, "only the failed call and its retry reached the model");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
