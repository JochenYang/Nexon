import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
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
    const onDisk = fs.readFileSync(path.join(sessionDir, "log", "outputs", "call_1.txt"), "utf8");
    assert.equal(onDisk, whole, "the whole output is on disk");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
