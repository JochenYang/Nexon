import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { RUNTIME_PROMPT, withLimits } from "../src/prompt.js";
import { Agent, outputFileName } from "../src/agent.js";
import { OpenAIChatProvider, type Provider } from "../src/provider.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import { resolveProvider } from "../src/providers/resolve.js";
import { saveProvider } from "../src/providers/store.js";
import { WebHub } from "../src/server.js";
import { SessionStore, saveSettings } from "../src/session.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { personMessages } from "./fixtures/messages.js";

/**
 * How much one reply may carry. A model whose output limit nothing states used to be sent 8192
 * tokens on the Anthropic wire, which capped a reply at a few hundred lines of code without
 * saying so; and the model was told nothing about any limit, so it had to guess what fits.
 */

const cfg: Config = {
  model: "claude-test",
  apiBase: "http://127.0.0.1:1/v1",
  apiKeyEnv: "NEXON_TEST_LIMITS_NO_KEY",
  workdir: "/tmp",
  bashTimeoutS: 5,
  toolOutputMaxChars: 40_000,
  contextWindow: 0,
  maxTurns: 5,
  maxCostUsd: null,
  stallThreshold: 0,
  stallHardStop: 1,
  stallForceFinal: false,
  stallFinalTimeoutMs: 1000,
  recursionMaxDepth: 0,
  pricing: { input: 0, output: 0 },
};

const messages: ChatMessage[] = [{ role: "user", content: "hi" }];

/** A local endpoint that answers one Anthropic message and keeps the request body. */
async function stub(): Promise<{ url: string; bodies: string[]; close: () => Promise<void> }> {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: "ok" }], usage: {} }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("Anthropic: a model whose output limit nothing states is not capped at a few thousand tokens", async () => {
  const server = await stub();
  try {
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: server.url }).chat(messages, [], cfg);
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: server.url, maxOutput: 262_144 }).chat(messages, [], cfg);

    const unstated = JSON.parse(server.bodies[0]) as Record<string, unknown>;
    const stated = JSON.parse(server.bodies[1]) as Record<string, unknown>;
    assert.equal(unstated.max_tokens, 32_000, "the default is a figure every model accepts, not a cap on the reply");
    assert.equal(stated.max_tokens, 262_144, "the model's own limit is sent when it is known");
  } finally {
    await server.close();
  }
});

test("a model entry without an output limit takes the one the catalog lists", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-limits-"));
  try {
    fs.mkdirSync(path.join(home, "cache"), { recursive: true });
    fs.writeFileSync(path.join(home, "cache", "models-dev.json"), JSON.stringify({
      version: 2,
      fetchedAt: Date.now(),
      models: { "quiet/model": [{ contextWindow: 200_000, maxOutput: 64_000 }] },
    }), "utf8");
    const provider = saveProvider(home, {
      name: "Quiet",
      protocol: "anthropic",
      apiBase: "https://quiet.example.test/v1",
      models: ["quiet/model"],
      defaultModel: "quiet/model",
    });

    const resolved = resolveProvider({ home, env: {}, providerId: provider.id });
    assert.equal(resolved.maxOutput, 64_000, "the catalog's figure is the model's own");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the model is told what one reply may carry, and the block follows the model", () => {
  const transcript = path.join(os.tmpdir(), "nexon-limits-transcript.json");
  const prompt = RUNTIME_PROMPT(transcript, {}, { maxOutput: 262_144, toolOutputMaxChars: 40_000 });
  assert.match(prompt, /at most 262144 tokens/);
  assert.match(prompt, /all come out of that one allowance/);
  assert.match(prompt, /longer than 40000 characters is cut in the middle/);

  // A model whose limit nothing states is told that, not given a number the framework made up.
  const unknown = RUNTIME_PROMPT(transcript, {}, { toolOutputMaxChars: 40_000 });
  assert.match(unknown, /limited by the gateway/);
  assert.ok(!/at most \d+ tokens/.test(unknown));

  // Switching the model replaces the block and leaves the rest of the message alone — the model's
  // own edits included.
  const edited = `${prompt}\n\nMy own note: keep the modules small.`;
  const switched = withLimits(edited, { maxOutput: 8_192, toolOutputMaxChars: 20_000 });
  assert.match(switched, /at most 8192 tokens/);
  assert.match(switched, /longer than 20000 characters/);
  assert.ok(!switched.includes("262144"), "the old limit is gone");
  assert.ok(!switched.includes("40000"), "the old truncation is gone");
  assert.match(switched, /My own note: keep the modules small\./);
  assert.equal((switched.match(/<nexon:limits>/g) ?? []).length, 1, "one block, not two");

  // A message written before the block existed gets it at its end.
  const older = withLimits("An older system message.", { maxOutput: 4_096, toolOutputMaxChars: 1_000 });
  assert.match(older, /^An older system message\.\n\n<nexon:limits>/);
});

test("a session tells the model the limit of the model it is on, and says so again when that changes", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-limits-session-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-limits-cwd-"));
  const provider = saveProvider(home, {
    name: "Two",
    protocol: "anthropic",
    apiBase: "https://two.example.test/v1",
    models: [{ id: "roomy", maxOutput: 262_144 }, { id: "narrow", maxOutput: 8_192 }],
    defaultModel: "roomy",
  });
  saveSettings({ provider: provider.id, model: "roomy" }, home);
  const hub = new WebHub({ store: new SessionStore(home) });
  const controller = hub.controller(hub.store.create(cwd).id);
  assert.ok(controller, "the hub opened the session");
  try {
    const system = (): string => {
      const first = controller.agent.transcript.get()[0];
      return first?.role === "system" && typeof first.content === "string" ? first.content : "";
    };
    assert.match(system(), /at most 262144 tokens/, "the session opens on the model's own limit");

    controller.configure("model", "narrow");
    assert.match(system(), /at most 8192 tokens/, "switching the model states that model's limit");
    assert.ok(!system().includes("262144"), "and not the one it left");
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

/**
 * The three wires say a reply was cut at the output limit in their own way; each is translated to
 * one field so the harness does not have to know which provider answered.
 */

const sseLine = (event: unknown): string => `data: ${JSON.stringify(event)}\n\n`;

function responseStream(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
}

function scriptFetch(t: TestContext, answers: (() => Response)[]): void {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    const answer = answers[Math.min(calls, answers.length - 1)];
    calls += 1;
    return answer();
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
}

test("Chat Completions: finish_reason length is reported as the output limit", async (t) => {
  scriptFetch(t, [() => responseStream([
    sseLine({ choices: [{ index: 0, delta: { content: "half" }, finish_reason: "length" }] }),
    "data: [DONE]\n\n",
  ])]);
  const reply = await new OpenAIChatProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
    .chat(messages, [], cfg, () => undefined);
  assert.equal(reply.content, "half", "what arrived is still the reply");
  assert.equal(reply.cut, "output-limit");
});

test("Anthropic: stop_reason max_tokens is reported as the output limit", async (t) => {
  scriptFetch(t, [() => responseStream([
    sseLine({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } }),
    sseLine({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    sseLine({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "half" } }),
    sseLine({ type: "content_block_stop", index: 0 }),
    sseLine({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 2 } }),
    sseLine({ type: "message_stop" }),
  ])]);
  const reply = await new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
    .chat(messages, [], cfg, () => undefined);
  assert.equal(reply.content, "half");
  assert.equal(reply.cut, "output-limit");
});

test("Responses: incomplete for max_output_tokens is reported as the output limit", async (t) => {
  scriptFetch(t, [() => responseStream([
    sseLine({ type: "response.output_text.delta", delta: "half" }),
    sseLine({
      type: "response.incomplete",
      response: {
        usage: { input_tokens: 1, output_tokens: 2 },
        incomplete_details: { reason: "max_output_tokens" },
      },
    }),
  ])]);
  const reply = await new OpenAIResponsesProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
    .chat(messages, [], cfg, () => undefined);
  assert.equal(reply.content, "half");
  assert.equal(reply.cut, "output-limit");
});

/** A provider that answers with the next scripted reply and keeps each request it was sent. */
class ScriptedProvider implements Provider {
  calls = 0;
  readonly seen: ChatMessage[][] = [];
  constructor(private readonly scripts: ModelReply[]) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.seen.push(structuredClone(messages));
    return this.scripts[Math.min(this.calls++, this.scripts.length - 1)];
  }
}

const turnUsage = { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 };
const cutText = (text: string): ModelReply => ({ content: text, toolCalls: [], usage: turnUsage, cut: "output-limit" });

function recoveryAgent(provider: Provider, dir: string): { agent: Agent; events: Array<{ kind: string; data: Record<string, unknown> }> } {
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const agent = new Agent({
    sessionDir: path.join(dir, "s"), task: "t", provider, home: path.join(dir, "home"),
    configOverride: { workdir: dir, stallThreshold: 0, contextWindow: 0 },
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  return { agent, events };
}

test("agent: a reply cut with no tool call keeps what was written and asks to continue from there", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-output-recovery-"));
  try {
    const provider = new ScriptedProvider([
      cutText("First half."),
      { content: "Second half.", toolCalls: [], usage: turnUsage },
    ]);
    const { agent, events } = recoveryAgent(provider, dir);
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(result.reply, "Second half.");
    assert.equal(provider.calls, 2, "the reply was asked for again once");

    const second = provider.seen[1];
    const assistant = second.find((message) => message.role === "assistant" && message.content === "First half.");
    assert.ok(assistant, "the part that arrived is in the conversation");
    const note = String(personMessages(second).at(-1)?.content ?? "");
    assert.match(note, /cut off at the output limit/);
    assert.match(note, /Continue from exactly where it stopped/);
    assert.match(note, /do not repeat what you already wrote/);

    const recoveries = events.filter((event) => event.kind === "output_limit_recovery");
    assert.equal(recoveries.length, 1);
    assert.equal(recoveries[0].data.toolCalls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent: a truncated tool call is dropped and asked for again in full, never run", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-output-recovery-"));
  try {
    const provider = new ScriptedProvider([
      {
        content: "Starting the command.",
        toolCalls: [{ id: "call_cut", name: "bash", arguments: { command: "echo should-not-run" } }],
        usage: turnUsage,
        cut: "output-limit",
      },
      { content: "Final.", toolCalls: [], usage: turnUsage },
    ]);
    const { agent } = recoveryAgent(provider, dir);
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(result.meta.bashCalls, 0, "a half-written call is not run");
    assert.ok(!agent.transcript.get().some((message) => message.role === "tool"), "the conversation has no orphan result");

    const second = provider.seen[1];
    const assistant = second.find((message) => message.role === "assistant" && message.content === "Starting the command.");
    assert.ok(assistant, "the text that did arrive is kept");
    assert.equal(assistant!.tool_calls, undefined, "the truncated call is not carried");
    const note = String(personMessages(second).at(-1)?.content ?? "");
    assert.match(note, /while writing a tool call/);
    assert.match(note, /dropped/);
    assert.match(note, /send them again in full/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent: a provider-chosen call id cannot put the full output outside log/outputs", async () => {
  for (const tool of ["bash", "fake_tool"] as const) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-output-name-"));
    try {
      const sessionDir = path.join(dir, "s");
      const whole = tool === "bash" ? "x".repeat(5_000) : `START ${"z".repeat(5_000)} END`;
      const provider = new ScriptedProvider([
        {
          content: "",
          toolCalls: [tool === "bash"
            ? { id: "../../../escaped", name: "bash", arguments: { command: "printf '%5000s' | tr ' ' x" } }
            : { id: "../../../escaped", name: "fake_tool", arguments: {} }],
          usage: turnUsage,
        },
        { content: "done", toolCalls: [], usage: turnUsage },
      ]);
      const agent = new Agent({
        sessionDir,
        task: "t",
        provider,
        home: path.join(dir, "home"),
        configOverride: { workdir: dir, stallThreshold: 0, toolOutputMaxChars: 1_000 },
        ...(tool === "fake_tool"
          ? {
              extraTools: [{ type: "function", function: { name: "fake_tool", description: "test", parameters: { type: "object", properties: {} } } }],
              callTool: async () => ({ ok: true, text: whole }),
            }
          : {}),
      });
      const result = await agent.run();
      assert.equal(result.status, "done");

      assert.ok(!fs.existsSync(path.join(dir, "escaped.txt")), "the id did not become a path outside the session");
      const outputs = fs.readdirSync(path.join(sessionDir, "log", "outputs"));
      const written = outputs.filter((name) => name.endsWith(".txt") && name !== "final-reply.txt");
      assert.equal(written.length, 1, `one file holds the whole output (${written.join(", ")})`);
      assert.match(written[0], /^[A-Za-z0-9_-]+\.txt$/, "the name is only the safe characters");
      assert.equal(fs.readFileSync(path.join(sessionDir, "log", "outputs", written[0]), "utf8"), whole);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("agent: the output limit is recovered at most three times, then the turn reports it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-output-recovery-"));
  try {
    const provider = new ScriptedProvider([cutText("partial text")]);
    const { agent, events } = recoveryAgent(provider, dir);
    const result = await agent.run();
    assert.equal(result.status, "error");
    assert.equal(provider.calls, 4, "one call and three recoveries");
    assert.match(result.reply, /partial text/, "what arrived is still reported");
    assert.match(result.reply, /cut off at the output limit 3 times/);
    assert.equal(events.filter((event) => event.kind === "output_limit_recovery").length, 3);
    const notes = agent.transcript.get()
      .filter((message) => message.role === "user" && /cut off at the output limit/.test(String(message.content)));
    assert.equal(notes.length, 3, "each recovery said where it stopped");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("outputFileName: truncated ids stay distinct and Windows device names fall back to the hash", () => {
  // Two provider-chosen ids that share their first 80 safe characters.
  const longA = "a".repeat(90);
  const longB = `${"a".repeat(90)}b`;
  assert.notEqual(outputFileName(longA), outputFileName(longB), "a shared prefix does not make one file");
  assert.match(outputFileName(longA), /^a{80}-[0-9a-f]{8}\.txt$/);
  assert.equal(outputFileName(longA), outputFileName(longA), "the same id names the same file");

  for (const reserved of ["CON", "con", "PRN", "AUX", "NUL", "COM1", "com9", "LPT1", "lpt9"]) {
    assert.match(outputFileName(reserved), /^[0-9a-f]{8}\.txt$/, `${reserved} must not be a device name`);
  }
  assert.match(outputFileName("normal-id"), /^normal-id-[0-9a-f]{8}\.txt$/);
  assert.doesNotMatch(outputFileName("../../escape"), /[\\/]/, "a call id cannot reach another folder");
});
