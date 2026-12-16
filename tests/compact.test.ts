import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compactTranscript, RESTORE_PREFIX, SUM_PREFIX } from "../src/compact.js";
import { isOverflow } from "../src/provider.js";
import { Agent } from "../src/agent.js";
import type { ChatMessage } from "../src/types.js";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";

const sys: ChatMessage = { role: "system", content: "system" };

test("compactTranscript: keeps system + recent, summarizes the middle", async () => {
  const items: ChatMessage[] = [sys];
  for (let i = 0; i < 30; i++) items.push({ role: i % 2 ? "assistant" : "user", content: `message ${i}` });
  const r = await compactTranscript(items, 6);
  assert.ok(r, "compaction happened");
  assert.equal(r!.items[0].role, "system");
  assert.equal(r!.items[1].role, "user");
  assert.ok(String(r!.items[1].content).startsWith(SUM_PREFIX), "the summary is the model's own working notes");
  assert.ok(String(r!.items[1].content).includes("message 0"));
  assert.equal(r!.items.length, 8); // system + summary + 6 recent
  assert.ok(r!.removed > 0);
});

test("compactTranscript: never splits an assistant tool_call from its tool result", async () => {
  const items: ChatMessage[] = [sys];
  for (let i = 0; i < 10; i++) items.push({ role: "user", content: `u${i}` });
  items.push({ role: "assistant", content: null, tool_calls: [{ id: "tc1", name: "bash", arguments: { command: "x", description: "x" } }] });
  items.push({ role: "tool", tool_call_id: "tc1", content: "result" });
  items.push({ role: "assistant", content: "final" });
  const r = await compactTranscript(items, 3);
  assert.ok(r);
  const s = JSON.stringify(r!.items);
  if (s.includes('"id":"tc1"')) assert.ok(s.includes("result"), "tool call and result stay together");
});

test("compactTranscript: the mechanical summary leaves out what an earlier fold put back", async () => {
  const items: ChatMessage[] = [
    sys,
    { role: "user", content: `${RESTORE_PREFIX} re-read from disk after compacting the conversation. They replace earlier versions, including any the summary above kept.\n\n[nexon] file: a.txt\nold body` },
  ];
  for (let i = 0; i < 20; i += 1) items.push({ role: i % 2 ? "assistant" : "user", content: `m${i}` });
  const r = await compactTranscript(items, 4);
  assert.ok(r, "the conversation folded");
  const summary = String(r!.items[1].content);
  assert.ok(summary.includes("m0"), "what was said is in the summary");
  assert.ok(!summary.includes("old body"), "the old copy of the files is not");
  assert.ok(!summary.includes("re-read from disk"), "and neither is its wording");
});

test("compactTranscript: keeps only the newest two images in the kept tail and replaces older ones", async () => {
  const image = (url: string) => ({ type: "image_url" as const, image_url: { url } });
  const items: ChatMessage[] = [sys];
  for (let i = 0; i < 10; i++) items.push({ role: i % 2 ? "assistant" : "user", content: `older ${i}` });
  items.push({ role: "user", content: [{ type: "text", text: "first" }, image("img-1")] });
  items.push({ role: "assistant", content: [image("img-2")] });
  items.push({ role: "user", content: [{ type: "text", text: "third" }, image("img-3"), image("img-4")] });
  items.push({ role: "assistant", content: [image("img-5")] });
  const snapshot = JSON.parse(JSON.stringify(items)) as ChatMessage[];
  const r = await compactTranscript(items, 5, async () => "A short summary.");
  assert.ok(r, "compaction happened");
  assert.deepEqual(items, snapshot, "the input items are not mutated");
  const kept = r!.items.slice(2);
  const images = kept.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((p) => p.type === "image_url") : []));
  assert.equal(images.length, 2, "at most two images stay in the kept tail");
  assert.deepEqual(
    images.map((p) => (p.type === "image_url" ? p.image_url.url : "")),
    ["img-4", "img-5"],
    "the newest images are the ones kept",
  );
  const placeholders = kept.flatMap((m) => (Array.isArray(m.content)
    ? m.content.filter((p) => p.type === "text" && p.text === "[image omitted during compaction]")
    : []));
  assert.equal(placeholders.length, 3, "the three older images became text placeholders");
  const serialized = JSON.stringify(kept);
  for (const old of ["img-1", "img-2", "img-3"]) assert.ok(!serialized.includes(old), `${old} is gone`);
});

test("compactTranscript: returns null when nothing to compact", async () => {
  const items: ChatMessage[] = [sys, { role: "user", content: "hi" }];
  assert.equal(await compactTranscript(items, 12), null);
});

test("compactTranscript: a summary that is not smaller than what it replaced folds nothing", async () => {
  const items: ChatMessage[] = [sys];
  for (let i = 0; i < 20; i++) items.push({ role: "user", content: `m${i}` });
  // A model that writes more than it was given has not summarized anything.
  const r = await compactTranscript(items, 4, async () => "x".repeat(50_000));
  assert.equal(r, null, "the conversation is left alone");
  const short = await compactTranscript(items, 4, async () => "A short, real summary of the work.");
  assert.ok(short, "a shorter summary still folds");
});

test("compactTranscript: a summarizer hook can replace the mechanical summary", async () => {
  const items: ChatMessage[] = [sys];
  for (let i = 0; i < 20; i++) items.push({ role: "user", content: `m${i}` });
  const r = await compactTranscript(items, 4, async () => "LLM-written summary");
  assert.ok(String(r!.items[1].content).includes("LLM-written summary"));
});

test("isOverflow: recognizes context-limit errors only", () => {
  assert.equal(isOverflow(new Error("400 prompt is too long")), true);
  assert.equal(isOverflow(new Error("context length exceeded")), true);
  assert.equal(isOverflow({ body: "input token count exceeds limit" }), true);
  assert.equal(isOverflow(new Error("HTTP 500 internal error")), false);
  assert.equal(isOverflow(new Error("rate limit")), false);
});

test("compactTranscript: the short-form fallback does not reuse the shared-prefix request", async () => {
  const items: ChatMessage[] = [sys];
  for (let i = 0; i < 20; i++) items.push({ role: "user", content: `m${i}` });
  let prefixCalls = 0;
  let summarizerCalls = 0;
  const r = await compactTranscript(
    items,
    4,
    async () => {
      summarizerCalls += 1;
      return "A short summary of the work.";
    },
    async () => {
      prefixCalls += 1;
      // Longer than what it replaces on the first, verbatim pass: it cannot fold. A second call
      // would answer something short — which is exactly what the short-form path must not do.
      return prefixCalls === 1 ? "x".repeat(50_000) : "A shared-prefix summary.";
    },
  );
  assert.ok(r, "the short form still folded the conversation");
  assert.equal(prefixCalls, 1, "only the verbatim pass asks on the shared prefix");
  assert.equal(summarizerCalls, 1, "the short form asks the older-message summarizer");
});

function rep(content: string | null): ModelReply {
  return { content, toolCalls: [], usage: { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 } };
}
class OverflowOnceProvider implements Provider {
  calls = 0;
  seenLengths: number[] = [];
  async chat(messages: unknown[]): Promise<ModelReply> {
    this.seenLengths.push((messages as ChatMessage[]).length);
    if (this.calls++ === 0) throw new Error("400 context length exceeded");
    return rep("Recovered after compaction.");
  }
}
const baseCfg = {
  workdir: "/tmp", stallThreshold: 0, stallHardStop: 1, compactionEnabled: true,
  compactionKeepRecent: 4, compactionMaxAttempts: 2,
};

test("agent: a context-overflow error compacts the transcript and retries successfully", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-compact-"));
  const p = new OverflowOnceProvider();
  const agent = new Agent({
    sessionDir: path.join(dir, "s"), task: "t", provider: p,
    configOverride: { ...baseCfg, compactionKeepRecent: 4 },
  });
  const many: ChatMessage[] = [sys];
  for (let i = 0; i < 20; i++) many.push({ role: "user", content: `u${i}` });
  agent.transcript.replaceAll(many);
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.reply, "Recovered after compaction.");
  assert.equal(result.meta.compactions, 1, "one compaction happened");
  // The overflow error, then the retry. Overflow recovery uses no shared-prefix request: that
  // would send the same oversized conversation again. With no summarizer configured here the
  // mechanical summary is used, so the fold asks the model nothing.
  assert.equal(p.calls, 2, "the failed call and its retry; the fold did not call the model");
  assert.ok(p.seenLengths.at(-1)! < p.seenLengths[0], "the retried call had a smaller transcript");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("agent: compaction disabled surfaces the overflow error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-compact-"));
  const p = new OverflowOnceProvider();
  const agent = new Agent({
    sessionDir: path.join(dir, "s"), task: "t", provider: p,
    configOverride: { ...baseCfg, compactionEnabled: false },
  });
  const result = await agent.run();
  assert.equal(result.status, "error");
  assert.equal(result.meta.compactions, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
