import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 } };
}
class SpyProvider implements Provider {
  calls = 0;
  firstMessages: unknown[] = [];
  async chat(messages: unknown[]): Promise<ModelReply> {
    if (this.calls === 0) this.firstMessages = messages;
    this.calls++;
    return reply("done");
  }
}
function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-resume-")); }

test("session: constructing on an existing transcript without resume is refused (no silent clobber)", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  const p1 = new SpyProvider();
  await new Agent({ sessionDir: session, task: "first", provider: p1, configOverride: { workdir: dir } }).run();
  const before = fs.readFileSync(path.join(session, "transcript.json"), "utf8");
  assert.throws(
    () => new Agent({ sessionDir: session, task: "second", provider: new SpyProvider(), configOverride: { workdir: dir } }),
    /already exists/,
  );
  assert.equal(fs.readFileSync(path.join(session, "transcript.json"), "utf8"), before, "history untouched");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("session: resume repairs orphaned tool_calls left by a crash", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  const p1 = new SpyProvider();
  await new Agent({ sessionDir: session, task: "first task", provider: p1, configOverride: { workdir: dir } }).run();
  // Simulate a crash: append an assistant tool_call with no tool result.
  const tp = path.join(session, "transcript.json");
  const items = JSON.parse(fs.readFileSync(tp, "utf8"));
  items.push({ role: "assistant", content: null, tool_calls: [{ id: "orphan1", name: "bash", arguments: { command: "echo x", description: "Echo" } }] });
  fs.writeFileSync(tp, JSON.stringify(items, null, 1));
  const p2 = new SpyProvider();
  await new Agent({ sessionDir: session, task: "resume", provider: p2, configOverride: { workdir: dir }, resume: true }).run();
  const text = JSON.stringify(p2.firstMessages);
  assert.ok(text.includes("orphan1"), "resumed provider saw the repaired transcript");
  assert.ok(text.includes("no result: agent stopped before returning"), "a synthetic tool result was inserted for the orphan");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("session: resume loads the existing transcript rather than starting fresh", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  const p1 = new SpyProvider();
  await new Agent({ sessionDir: session, task: "first task", provider: p1, configOverride: { workdir: dir } }).run();
  const p2 = new SpyProvider();
  await new Agent({ sessionDir: session, task: "second task", provider: p2, configOverride: { workdir: dir }, resume: true }).run();
  const text = JSON.stringify(p2.firstMessages);
  assert.ok(text.includes("first task"), "resumed provider saw the prior task in history");
  fs.rmSync(dir, { recursive: true, force: true });
});
