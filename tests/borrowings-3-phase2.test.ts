import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { compactTranscript, SUM_PREFIX } from "../src/compact.js";
import { SessionController } from "../src/controller.js";
import { readArtifact } from "../src/artifacts.js";
import type { Provider } from "../src/provider.js";
import { SessionStore, saveSettings } from "../src/session.js";
import { resolveSubagent, subagentToolCeiling, effectiveSubagentTools, subagentToolsFor } from "../src/subagents.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = [], promptTokens = 10): ModelReply {
  return { content, toolCalls, usage: { ...usage, promptTokens } };
}

function names(tools: unknown[]): string[] {
  return tools
    .map((tool) => (tool as { function?: { name?: unknown } }).function?.name)
    .filter((name): name is string => typeof name === "string");
}

class RecordingProvider implements Provider {
  readonly calls: Array<{ messages: ChatMessage[]; tools: unknown[]; model: string }> = [];
  constructor(private readonly scripts: Array<ModelReply | Error>) {}
  async chat(messages: ChatMessage[], tools: unknown[], cfg: Config): Promise<ModelReply> {
    this.calls.push({ messages: structuredClone(messages), tools: structuredClone(tools), model: cfg.model });
    const next = this.scripts[Math.min(this.calls.length - 1, this.scripts.length - 1)];
    if (next instanceof Error) throw next;
    return next;
  }
}

function agentFor(root: string, provider: Provider, extra: Partial<ConstructorParameters<typeof Agent>[0]> = {}): Agent {
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  return new Agent({
    sessionDir: path.join(root, "session"),
    task: "task",
    provider,
    home: path.join(root, "home"),
    configOverride: {
      workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 10, stallThreshold: 0,
      compactionKeepRecent: 4, contextWindow: 200_000,
    } as Partial<Config>,
    ...extra,
  });
}

test("A2: a loaded tool is declared on the next model call, and the window then stays frozen", async () => {
  const root = tmp("nexon-a2-freeze-");
  try {
    const provider = new RecordingProvider([
      reply(null, [{ id: "s1", name: "tool_search", arguments: { names: ["fetch"] } }]),
      reply("done"),
      reply("next done"),
    ]);
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const agent = agentFor(root, provider, {
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    assert.equal((await agent.run()).status, "done");
    assert.equal(provider.calls.length, 2);
    assert.equal(names(provider.calls[0].tools).includes("fetch"), false, "the first request does not offer what was not loaded yet");
    // The model was told the tool is available from the next model call, so it has to be declared
    // there: a tool the request does not carry could never be called.
    assert.ok(names(provider.calls[1].tools).includes("fetch"), "the request after the load declares the tool");
    const windowEvents = events.filter((event) => event.kind === "tool_window_changed");
    assert.equal(windowEvents.length, 1, "the window changed once, for the one load");
    assert.ok((windowEvents[0].data.available as string[]).includes("fetch"));
    assert.equal(agent.toolWindowInfo().frozen, true);

    assert.equal((await agent.send("continue")).status, "done");
    assert.deepEqual(provider.calls[2].tools, provider.calls[1].tools, "with nothing loaded the next turn sends the same array");
    const nextUser = provider.calls[2].messages.find((m) => m.role === "user" && String(m.content).includes("continue"));
    assert.ok(nextUser, "the next person message is in the request");
    assert.equal(String(nextUser?.content).includes("tool availability changed"), false, "no notice rides in the person's message");
  } finally {
    cleanup(root);
  }
});

test("A2: a disappeared tool keeps its slot and a call returns a readable unavailable result", async () => {
  const root = tmp("nexon-a2-gone-");
  try {
    let runnerCalls = 0;
    const definition = (description: string) => ({
      type: "function",
      function: { name: "fake_tool", description, parameters: { type: "object", properties: {} } },
    });
    const provider = new RecordingProvider([
      reply(null, [{ id: "c1", name: "fake_tool", arguments: {} }]),
      reply("done"),
      reply(null, [{ id: "c2", name: "fake_tool", arguments: {} }]),
      reply("done again"),
    ]);
    const agent = agentFor(root, provider, {
      extraTools: [definition("first")],
      callTool: async () => { runnerCalls += 1; return { ok: true, text: "ran" }; },
    });
    assert.equal((await agent.run()).status, "done");
    assert.equal(runnerCalls, 1);
    agent.setForeignTools([], null);
    assert.equal((await agent.send("again")).status, "done");
    const toolResult = provider.calls[3].messages.find((m) => m.role === "tool" && m.tool_call_id === "c2");
    assert.match(String(toolResult?.content), /currently unavailable/i);
    assert.equal(runnerCalls, 1, "the disappeared tool was not run");
  } finally {
    cleanup(root);
  }
});

test("A2: changing an inline definition resets the window; turning the setting off restores the old behavior", async () => {
  const root = tmp("nexon-a2-reset-");
  try {
    const definition = (description: string) => ({
      type: "function",
      function: { name: "fake_tool", description, parameters: { type: "object", properties: {} } },
    });
    const provider = new RecordingProvider([reply("one"), reply("two")]);
    const agent = agentFor(root, provider, {
      extraTools: [definition("first")],
      callTool: async () => ({ ok: true, text: "ok" }),
    });
    await agent.run();
    const before = agent.toolWindowInfo().id;
    agent.setForeignTools([definition("second")], async () => ({ ok: true, text: "ok" }));
    await agent.send("again");
    assert.notEqual(agent.toolWindowInfo().id, before, "the inline definition change starts a new window");
    assert.match(JSON.stringify(provider.calls[1].tools), /second/);

    const rootOff = path.join(root, "off");
    saveSettings({ tool_window_freeze: false }, path.join(rootOff, "home"));
    const offProvider = new RecordingProvider([
      reply(null, [{ id: "s1", name: "tool_search", arguments: { names: ["fetch"] } }]),
      reply("done"),
    ]);
    const offAgent = agentFor(rootOff, offProvider);
    await offAgent.run();
    assert.ok(names(offProvider.calls[1].tools).includes("fetch"), "freeze off restores per-load tool arrays");
  } finally {
    cleanup(root);
  }
});

test("A4: the summary carries redacted commands, dead ends and only image filenames", async () => {
  const secret = "sk-1234567890abcdef1234567890abcdef";
  const items: ChatMessage[] = [
    { role: "system", content: "system" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", name: "bash", arguments: { command: `curl -H "Authorization: Bearer ${secret}" https://example.com` } }],
    },
    { role: "tool", tool_call_id: "c1", content: "[nexon] tool failed: ENOENT" },
    {
      role: "user",
      content: [
        { type: "text", text: "[read] pics/cat.png (image)" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    },
    { role: "assistant", content: "next" },
    { role: "user", content: "keep 1" },
    { role: "assistant", content: "keep 2" },
  ];
  const result = await compactTranscript(items, 2, async () => "## Commands\n- npm test\n## Dead ends\n- wrong path");
  assert.ok(result);
  const summary = String(result!.items[1].content);
  assert.ok(summary.startsWith(SUM_PREFIX));
  assert.match(summary, /curl/);
  assert.ok(!summary.includes(secret), "credential value is redacted");
  assert.match(summary, /ENOENT/);
  assert.match(summary, /cat\.png/);
  assert.ok(!summary.includes("base64,AAAA"), "image bytes are not in the summary");
  assert.ok(result!.commands.some((line) => line.includes("npm test")));
  assert.ok(result!.commands.some((line) => line.includes("curl")));
  assert.ok(result!.deadEnds.some((line) => line.includes("wrong path")));
  assert.ok(result!.deadEnds.some((line) => line.includes("ENOENT")));
});

test("A4: a shared-prefix shape failure retries the candidate isolated; compact_model is used", async () => {
  const root = tmp("nexon-a4-isolated-");
  try {
    const home = path.join(root, "home");
    saveSettings({ compact_model: "summary-model" }, home);
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const provider = new RecordingProvider([
      { ...reply("done", [], 185_000) },
      new Error("invalid tool_use_id: toolu_1"),
      reply("ISOLATED-SUMMARY: the isolated shape wrote a summary long enough to use."),
    ]);
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "task",
      provider,
      home,
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTokens: 0, stallThreshold: 0, contextWindow: 200_000, compactionKeepRecent: 4 } as Partial<Config>,
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    const history: ChatMessage[] = [{ role: "system", content: "system" }];
    for (let i = 0; i < 20; i += 1) history.push({ role: i % 2 ? "assistant" : "user", content: `m${i}` });
    agent.transcript.replaceAll(history);
    assert.equal((await agent.run()).status, "done");
    assert.equal(provider.calls.length, 3, "main, refused shared, isolated retry");
    assert.equal(provider.calls[1].model, "summary-model");
    assert.equal(provider.calls[2].model, "summary-model");
    assert.equal(provider.calls[2].tools.length, 0, "the isolated shape sends no tools");
    const summary = String(agent.transcript.get()[1]?.content ?? "");
    assert.ok(summary.includes("ISOLATED-SUMMARY"));
    assert.equal(agent.prefixReused(), false);
    const compaction = events.find((event) => event.kind === "compaction");
    assert.ok(compaction);
    assert.equal(compaction!.data.prefixReused, false);
  } finally {
    cleanup(root);
  }
});

test("A4: the summary request reuses the main request's prefix and says so", async () => {
  const root = tmp("nexon-a4-shared-");
  try {
    const home = path.join(root, "home");
    saveSettings({ compact_model: "summary-model" }, home);
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const provider = new RecordingProvider([
      { ...reply("done", [], 185_000) },
      reply("SHARED-SUMMARY: the shared shape wrote a summary long enough to be used as one."),
    ]);
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "task",
      provider,
      home,
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTokens: 0, stallThreshold: 0, contextWindow: 200_000, compactionKeepRecent: 4 } as Partial<Config>,
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    const history: ChatMessage[] = [{ role: "system", content: "system" }];
    for (let i = 0; i < 20; i += 1) history.push({ role: i % 2 ? "assistant" : "user", content: `m${i}` });
    agent.transcript.replaceAll(history);
    assert.equal((await agent.run()).status, "done");
    assert.equal(provider.calls.length, 2, "main, then the summary on the main request's prefix");
    assert.equal(provider.calls[1].model, "summary-model");
    assert.deepEqual(provider.calls[1].tools, provider.calls[0].tools, "the summary request carries the main request's tools");
    const main = provider.calls[0].messages;
    const summary = provider.calls[1].messages;
    assert.equal(summary.length, main.length + 1, "the summary request is the main request plus one control message");
    assert.deepEqual(summary.slice(0, main.length), main, "the prefix is byte-identical to the main request");
    assert.equal(agent.prefixReused(), true);
    const compaction = events.find((event) => event.kind === "compaction");
    assert.ok(compaction);
    assert.equal(compaction!.data.prefixReused, true);
    assert.ok(String(agent.transcript.get()[1]?.content ?? "").includes("SHARED-SUMMARY"));
  } finally {
    cleanup(root);
  }
});

test("manual compact emits a compaction event with a non-empty summary", async () => {
  const root = tmp("nexon-manual-compact-summary-");
  const store = new SessionStore(path.join(root, "home"));
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    const record = store.create(work);
    const controller = new SessionController({ id: record.id, cwd: record.cwd, store });
    try {
      for (let i = 0; i < 20; i += 1) controller.agent.transcript.append({ role: i % 2 ? "assistant" : "user", content: `message ${i}` });
      const events: Array<Record<string, unknown>> = [];
      controller.subscribe((event) => events.push(event as Record<string, unknown>));
      const result = await controller.compact();
      assert.ok(result);
      const compaction = events.find((event) => event.type === "compaction");
      assert.ok(compaction, "a compaction event was emitted");
      assert.equal(typeof compaction!.summary, "string");
      assert.ok(String(compaction!.summary).length > 0, "the manual compaction event carries the summary");
    } finally {
      controller.close();
    }
  } finally {
    cleanup(root);
  }
});

test("B2: oversized tool results become artifacts with an offset-readable receipt", async () => {
  const root = tmp("nexon-b2-artifact-");
  try {
    saveSettings({ tool_inline_limit: 100 }, path.join(root, "home"));
    const whole = `START-${"x".repeat(600)}-END`;
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const provider = new RecordingProvider([
      reply(null, [{ id: "c1", name: "fake_tool", arguments: {} }]),
      reply("done"),
    ]);
    const agent = agentFor(root, provider, {
      extraTools: [{ type: "function", function: { name: "fake_tool", description: "test", parameters: { type: "object", properties: {} } } }],
      callTool: async () => ({ ok: true, text: whole }),
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    assert.equal((await agent.run()).status, "done");
    const tool = agent.transcript.get().find((m) => m.role === "tool");
    const text = String(tool?.content ?? "");
    assert.match(text, /artifact/);
    assert.match(text, /先有界检索、再有界读取，不要一次读完/);
    const id = /art_[a-f0-9]+/.exec(text)?.[0];
    assert.ok(id, "the receipt names an artifact id");
    const read = readArtifact(agent.sessionDir, id!, 0, 25);
    assert.equal(read.content, whole.slice(0, 25));
    assert.equal(read.more, true);
    assert.equal(read.nextOffset, 25);
    const end = readArtifact(agent.sessionDir, id!, 25, 25);
    assert.equal(end.content, whole.slice(25, 50));
    const toolEnd = events.find((event) => event.kind === "tool_end" && event.data.artifact);
    assert.ok(toolEnd, "tool_end carries the artifact receipt");
    const artifact = toolEnd!.data.artifact as Record<string, unknown>;
    assert.equal(artifact.id, id);
    assert.equal(artifact.bytes, Buffer.byteLength(whole, "utf8"));
    assert.match(String(artifact.digest), /^[a-f0-9]{64}$/);
    assert.equal(artifact.path, path.join(agent.sessionDir, "artifacts", `${id}.txt`));
  } finally {
    cleanup(root);
  }
});

test("B2: an artifact write failure degrades to a bounded preview without losing the result", async () => {
  const root = tmp("nexon-b2-fail-");
  try {
    saveSettings({ tool_inline_limit: 100 }, path.join(root, "home"));
    const sessionDir = path.join(root, "session");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "artifacts"), "not a directory", "utf8");
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const whole = `HEAD-${"y".repeat(500)}-TAIL`;
    const provider = new RecordingProvider([
      reply(null, [{ id: "c1", name: "fake_tool", arguments: {} }]),
      reply("done"),
    ]);
    const agent = new Agent({
      sessionDir,
      task: "task",
      provider,
      home: path.join(root, "home"),
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 10, stallThreshold: 0 } as Partial<Config>,
      extraTools: [{ type: "function", function: { name: "fake_tool", description: "test", parameters: { type: "object", properties: {} } } }],
      callTool: async () => ({ ok: true, text: whole }),
    });
    assert.equal((await agent.run()).status, "done");
    const text = String(agent.transcript.get().find((m) => m.role === "tool")?.content ?? "");
    assert.match(text, /artifact write failed/i);
    assert.match(text, /HEAD/);
    assert.match(text, /TAIL/);
  } finally {
    cleanup(root);
  }
});

test("B2: media parts survive externalization beside the receipt", async () => {
  const root = tmp("nexon-b2-media-");
  try {
    saveSettings({ tool_inline_limit: 50 }, path.join(root, "home"));
    const provider = new RecordingProvider([
      reply(null, [{ id: "c1", name: "fake_tool", arguments: {} }]),
      reply("done"),
    ]);
    const agent = agentFor(root, provider, {
      extraTools: [{ type: "function", function: { name: "fake_tool", description: "test", parameters: { type: "object", properties: {} } } }],
      callTool: async () => ({
        ok: true,
        text: `START-${"z".repeat(200)}-END`,
        parts: [{ type: "image_url" as const, image_url: { url: "data:image/png;base64,AAAA" } }],
      }),
    });
    assert.equal((await agent.run()).status, "done");
    const tool = agent.transcript.get().find((m) => m.role === "tool");
    assert.ok(Array.isArray(tool?.content));
    const parts = tool!.content as Array<{ type: string; text?: string; image_url?: { url?: string } }>;
    assert.ok(parts.some((part) => part.type === "image_url" && part.image_url?.url?.includes("base64,AAAA")));
    assert.ok(parts.some((part) => part.type === "text" && /artifact/.test(part.text ?? "")));
  } finally {
    cleanup(root);
  }
});

test("C4: role ceilings are deterministic and shared by both assembly paths", () => {
  const execute = subagentToolCeiling("execute");
  const explore = subagentToolCeiling("explore");
  const verify = subagentToolCeiling("verify");
  assert.ok(!execute.includes("agent") && !execute.includes("send_message"), "execution drops delegation");
  assert.ok(execute.includes("write") && execute.includes("bash"), "execution keeps writing and the shell");
  assert.deepEqual(explore, verify, "exploration and verification share one ceiling");
  for (const name of ["write", "edit", "agent", "send_message", "ask", "computer", "browser"]) {
    assert.ok(!explore.includes(name), `${name} is outside the read-only ceiling`);
  }
  assert.ok(explore.includes("bash"), "exploration still holds the command line");
  assert.deepEqual([...explore].sort(), [
    "bash", "code", "code_index_lookup", "code_index_map", "code_index_status", "fetch", "find", "goal",
    "grep", "memory", "present_plan", "read", "render_widget", "review", "schedule", "session_search",
    "skill_search", "task", "tool_search", "update_steps", "websearch",
  ]);
  const home = tmp("nexon-c4-");
  try {
    const builtInExplore = resolveSubagent(home, "explore");
    assert.ok(builtInExplore);
    assert.deepEqual(builtInExplore!.tools, explore);
    assert.deepEqual(effectiveSubagentTools(builtInExplore!), explore);
    assert.deepEqual(subagentToolsFor(builtInExplore!), explore);
    const general = resolveSubagent(home, "general-purpose");
    assert.ok(general);
    assert.equal(effectiveSubagentTools(general!), null, "execution keeps every non-delegating tool");
    assert.deepEqual(subagentToolsFor(general!), execute);
    assert.deepEqual(subagentToolsFor({ name: "verify-code", description: "verify", tools: null, instructions: "" }), verify);
  } finally {
    cleanup(home);
  }
});
