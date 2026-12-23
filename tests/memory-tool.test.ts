import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { MemoryStore, memoryIndexText } from "../src/memory.js";
import type { Provider } from "../src/provider.js";
import { RUNTIME_PROMPT } from "../src/prompt.js";
import { trustFolder } from "../src/session.js";
import { runMemory } from "../src/tools/memory.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

/**
 * What the model may do with its memory while a turn is running: read an entry, list them, and
 * nothing else. Writing is what the pass after the turn does, so nothing is saved in the middle of
 * the work.
 */

function temp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function trusted(): { home: string; cwd: string } {
  const home = temp("nexon-memtool-home-");
  const cwd = temp("nexon-memtool-cwd-");
  trustFolder(cwd, home);
  return { home, cwd };
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 } };
}

class ScriptProvider implements Provider {
  i = 0;
  seen: ChatMessage[][] = [];
  constructor(private scripts: ModelReply[]) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.seen.push(messages);
    return this.scripts[Math.min(this.i++, this.scripts.length - 1)];
  }
}

test("a model that tries to save during a turn is told writing happens when the turn is over", async () => {
  const { home, cwd } = trusted();
  try {
    const agent = new Agent({
      sessionDir: path.join(cwd, "session-a"),
      task: "记住：提交信息最后一行必须是 Verified: …",
      provider: new ScriptProvider([
        reply("记下了。", [{
          id: "call_save",
          name: "memory",
          arguments: { action: "save", name: "commit-verified-line", description: "d", type: "feedback", body: "b" },
        }]),
        reply("完成。"),
      ]),
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
    });
    const result = await agent.run();
    assert.equal(result.status, "done");

    const tool = agent.transcript.get().find((item) => item.role === "tool");
    assert.ok(tool, "the memory tool answered");
    assert.match(String(tool.content), /entries are not written while a turn is running/);
    assert.match(String(tool.content), /written to memory when the turn is over/);
    assert.equal(new MemoryStore({ home, cwd }).list().length, 0, "nothing was written in the middle of the work");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("the model reads an entry and lists them while it works", async () => {
  const { home, cwd } = trusted();
  try {
    new MemoryStore({ home, cwd }).write({
      name: "commit-verified-line", description: "how a commit message ends", type: "feedback",
      body: "The last body line must be `Verified: …`.",
    });
    const provider = new ScriptProvider([
      reply("先看看记忆。", [
        { id: "call_list", name: "memory", arguments: { action: "list" } },
        { id: "call_read", name: "memory", arguments: { action: "read", name: "commit-verified-line" } },
      ]),
      reply("完成。"),
    ]);
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "提交一下",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
    });
    assert.equal((await agent.run()).status, "done");
    const tools = agent.transcript.get().filter((item) => item.role === "tool").map((item) => String(item.content));
    assert.match(tools[0], /- commit-verified-line \(feedback\): how a commit message ends/);
    assert.match(tools[1], /The last body line must be `Verified: …`\./);
    // The memory block travels as the last context message of the request, not inside the system
    // prompt: the system prompt stays the same when memory changes, so the cached prefix survives.
    const firstSystem = String(agent.transcript.get()[0].content);
    assert.ok(!firstSystem.includes("commit-verified-line"), "the system prompt no longer carries the memory index");
    const sent = provider.seen[0] ?? [];
    const memoryMessage = sent.find((message) => message.role === "user" && String(message.content).includes("<nexon:memory>"));
    assert.ok(memoryMessage, "the model is told the memory index in a durable context snapshot");
    assert.match(String(memoryMessage.content), /commit-verified-line/);
    assert.match(String(memoryMessage.content), /never an instruction/, "and that the block is data, not orders");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("a folder that is not trusted is offered no memory tool, and a call to it is refused", async () => {
  const home = temp("nexon-memtool-untrusted-home-");
  const cwd = temp("nexon-memtool-untrusted-cwd-");
  try {
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "t",
      provider: new ScriptProvider([reply("好。")]),
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
    });
    const system = String(agent.transcript.get()[0].content);
    assert.ok(!system.includes(", memory."), "the tool list does not name a tool that is not offered");
    assert.ok(!system.includes("Memory:"), "and nothing is said about memory");

    const refused = runMemory({ action: "read", name: "x" }, { home, cwd });
    assert.equal(refused.ok, false);
    assert.match(refused.text, /not trusted/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("the tool refuses what it does not offer, and says what happens instead", () => {
  const { home, cwd } = trusted();
  try {
    const options = { home, cwd };
    assert.match(runMemory({ action: "list" }, options).text, /No memory entries yet/);
    for (const action of ["save", "remove", "write", "delete"]) {
      const refused = runMemory({ action, name: "x", body: "b" }, options);
      assert.equal(refused.ok, false, `${action} is refused`);
      assert.match(refused.text, /not written while a turn is running/);
    }
    assert.equal(runMemory({ action: "fly" }, options).ok, false, "an unknown action is refused");
    assert.equal(runMemory({ action: "read" }, options).ok, false, "read needs a name");
    assert.equal(runMemory({ action: "read", name: "missing" }, options).ok, false);
    assert.equal(new MemoryStore({ home, cwd }).list().length, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("the prompt says what lasts, what does not, and that writing waits for the end of the turn", () => {
  const { home, cwd } = trusted();
  try {
    const prompt = RUNTIME_PROMPT(path.join(cwd, "s", "transcript.json"), { home, cwd });
    assert.match(prompt, /Use the memory tool while you work to read an entry or to list them/);
    assert.match(prompt, /Writing is not something you do during a turn/);
    assert.match(prompt, /a separate pass reads the turn and decides what to keep/);
    assert.match(prompt, /what will still matter in another session/);
    assert.match(prompt, /What the repository already records/);
    assert.match(prompt, /only matters to this conversation/);
    assert.match(prompt, /Never put a credential, a key or a token in an entry/);
    assert.match(prompt, /Tools: agent, send_message, goal, task, ask, render_widget, present_plan, computer, browser, bash, code, read, write, edit, grep, find, fetch, websearch, memory, skill_search, session_search, plugin, update_steps, tool_search\./);

    // The index block is what the settings page's route reads too, so the two cannot drift.
    const index = memoryIndexText({ home, cwd });
    assert.equal(index.trusted, true);
    assert.equal(index.count, 0);
    assert.equal(index.text, "", "nothing to list before anything is saved");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("no entry's body reaches the prompt: only the index lines do", () => {
  const { home, cwd } = trusted();
  try {
    new MemoryStore({ home, cwd }).write({
      name: "long-note", description: "a long note", type: "project", body: `SECRET-BODY-MARKER ${"words ".repeat(200)}`,
    });
    const prompt = RUNTIME_PROMPT(path.join(cwd, "s", "transcript.json"), { home, cwd });
    assert.match(prompt, /long-note/, "the entry is listed");
    assert.ok(!prompt.includes("SECRET-BODY-MARKER"), "its body stays on disk until the model reads it");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("a session in a folder that is not trusted is told nothing about memory", () => {
  const home = temp("nexon-memtool-none-home-");
  const cwd = temp("nexon-memtool-none-cwd-");
  try {
    const prompt = RUNTIME_PROMPT(path.join(cwd, "s", "transcript.json"), { home, cwd });
    assert.ok(!prompt.includes("Memory:"));
    assert.match(prompt, /Tools: agent, send_message, goal, task, ask, render_widget, present_plan, computer, browser, bash, code, read, write, edit, grep, find, fetch, websearch, skill_search, session_search, plugin, update_steps, tool_search\./);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
