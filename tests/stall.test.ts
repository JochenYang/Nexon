import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";

function reply(text: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content: text, toolCalls, usage: { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 } };
}
class ScriptProvider implements Provider {
  i = 0;
  seenToolChoice: (string | undefined)[] = [];
  constructor(private scripts: ModelReply[], private finalReply?: ModelReply) {}
  async chat(_m: unknown, _t: unknown, _c: unknown, _e?: unknown, opts?: { toolChoice?: string }): Promise<ModelReply> {
    this.seenToolChoice.push(opts?.toolChoice);
    if (opts?.toolChoice === "none" && this.finalReply) return this.finalReply;
    return this.scripts[Math.min(this.i++, this.scripts.length - 1)];
  }
}
function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-stall-")); }
const readCmd = (command: string, id: string) => ({ id, name: "bash", arguments: { command, description: "Inspect a file" } });

test("stall: repeated read-only commands force a final answer and stop cleanly", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  fs.writeFileSync(path.join(dir, "note.txt"), "x\n", "utf8");
  // 10 identical read commands, then a final answer used by forceFinalAnswer.
  const scripts: ModelReply[] = Array.from({ length: 10 }, (_, i) =>
    reply(null, [readCmd("cat note.txt", `c${i}`)]));
  const provider = new ScriptProvider(scripts, reply("Wrote note.txt (already present)."));
  const events: string[] = [];
  const agent = new Agent({
    sessionDir: session, task: "make something", provider,
    configOverride: { workdir: dir, maxTurns: 50, stallThreshold: 2, stallHardStop: 4, stallFinalTimeoutMs: 5000 },
    onEvent: (kind) => { if (kind === "stall_warning" || kind === "stall_stop") events.push(kind); },
  });
  const result = await agent.run();
  assert.equal(result.status, "stalled");
  assert.ok(result.reply.includes("Wrote note.txt (already present)."), "forced final answer is returned");
  assert.ok(result.reply.startsWith("[nexon/stalled"), "reply is clearly marked as guard-wrapped");
  assert.ok(result.meta.stallWarnings >= 1);
  assert.ok(events.includes("stall_warning") && events.includes("stall_stop"));
  assert.equal(provider.seenToolChoice.at(-1), "none", "final call used tool_choice=none");
  assert.ok(fs.readFileSync(path.join(session, "log", "result.md"), "utf8").includes("Wrote note.txt"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("stall: increasing sed line ranges (novelty churn) still force a final answer", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  fs.writeFileSync(path.join(dir, "out.html"), "x\n".repeat(200), "utf8");
  const scripts: ModelReply[] = Array.from({ length: 10 }, (_, i) =>
    reply(null, [readCmd(`sed -n '${i * 10 + 1},${i * 10 + 10}p' out.html`, `c${i}`)]));
  const provider = new ScriptProvider(scripts, reply("Read enough of out.html."));
  const agent = new Agent({
    sessionDir: session, task: "review out.html", provider,
    configOverride: { workdir: dir, maxTurns: 50, stallThreshold: 2, stallHardStop: 4, stallFinalTimeoutMs: 5000 },
  });
  const result = await agent.run();
  assert.equal(result.status, "stalled", "changing line numbers do not defeat the guard");
  assert.ok(result.reply.includes("Read enough of out.html."));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("stall: does NOT trigger for a legitimate read-only analysis task that finishes", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  fs.writeFileSync(path.join(dir, "note.txt"), "x\n", "utf8");
  const provider = new ScriptProvider([reply(null, [readCmd("cat note.txt", "a")]), reply("The file contains one line.")]);
  const agent = new Agent({
    sessionDir: session, task: "analyze note.txt", provider,
    configOverride: { workdir: dir, maxTurns: 50, stallThreshold: 3 },
  });
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.stallWarnings, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("stall: disabled by default when config does not set stallThreshold", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  fs.writeFileSync(path.join(dir, "note.txt"), "x\n", "utf8");
  const scripts: ModelReply[] = [
    ...Array.from({ length: 8 }, (_, i) => reply(null, [readCmd("cat note.txt", `d${i}`)])),
    reply("finished normally"),
  ];
  const provider = new ScriptProvider(scripts);
  const agent = new Agent({
    sessionDir: session, task: "repeat reads", provider,
    configOverride: { workdir: dir, maxTurns: 20 },
  });
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.stallWarnings, 0);
  assert.equal(result.reply, "finished normally");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("stall: writing commands reset the counter (a working agent is never stalled)", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  const write = readCmd("echo hello >> out.txt", "w");
  const scripts = [
    reply(null, [write]), reply(null, [write]), reply(null, [write]),
    reply(null, [write]), reply("done"),
  ];
  const provider = new ScriptProvider(scripts);
  const agent = new Agent({
    sessionDir: session, task: "write files", provider,
    configOverride: { workdir: dir, maxTurns: 50, stallThreshold: 2, stallHardStop: 4 },
  });
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.stallWarnings, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("interrupt: tool calls that never ran each get a result, so the conversation stays well-formed", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  const second = path.join(dir, "second.txt");
  // The model asks for two commands at once. The first takes a moment, and the turn is stopped
  // while it runs: the second is then never executed.
  // `/dev/null`, not `nul`: Git Bash treats `nul` as an ordinary file name, and Windows cannot
  // delete a folder holding a file with that reserved name, so this test's cleanup would fail.
  const slow = process.platform === "win32" ? "ping -n 4 127.0.0.1 > /dev/null" : "sleep 3";
  const provider = new ScriptProvider([
    reply(null, [readCmd(slow, "c1"), readCmd(`echo x > "${second}"`, "c2")]),
  ]);
  let firstStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => { firstStarted = resolve; });
  const agent = new Agent({
    sessionDir: session, task: "two things at once", provider,
    configOverride: { workdir: dir, maxTurns: 5, stallThreshold: 0 },
    onEvent: (kind) => { if (kind === "tool") firstStarted(); },
  });
  const run = agent.run();
  await Promise.race([started, new Promise<never>((_resolve, reject) => {
    setTimeout(() => reject(new Error("the first command never started")), 10000);
  })]);
  await new Promise((resolve) => setTimeout(resolve, 200));
  agent.interrupt();
  const result = await run;
  assert.equal(result.status, "interrupted");
  assert.equal(fs.existsSync(second), false, "the second command was not run after the stop");
  // Every call the model made has a result of its own: a conversation with a call and no result
  // is one that providers refuse to take.
  const saved = JSON.parse(fs.readFileSync(path.join(session, "transcript.json"), "utf8")) as Array<Record<string, unknown>>;
  const calls = (saved.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls))?.tool_calls as { id: string }[])
    .map((tc) => tc.id);
  assert.deepEqual(calls, ["c1", "c2"]);
  const results = saved.filter((m) => m.role === "tool").map((m) => String(m.tool_call_id));
  assert.deepEqual([...results].sort(), ["c1", "c2"], "both calls have a result");
  const late = saved.find((m) => m.role === "tool" && m.tool_call_id === "c2");
  assert.match(String(late?.content), /not run/i, "the result that was never run says so");
  // The headless conhost Windows gave the stopped command can hold the folder for a moment after
  // everything the command started is gone; the deletion waits that out.
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 });
});
