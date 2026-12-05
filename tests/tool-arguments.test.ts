import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Agent } from "../src/agent.js";
import { OpenAIChatProvider, OpenAIJsonProvider } from "../src/provider.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import type { Config } from "../src/types.js";

/**
 * Regression: providers used to project tool arguments down to the bash fields
 * (`command` / `timeout_s` / `description`), so every MCP call reached its server
 * with an empty argument object. Arguments must survive verbatim on every path.
 */

const cfg: Config = {
  model: "m", apiBase: "http://x/v1", apiKeyEnv: "NEXON_TEST_NO_KEY", workdir: "/tmp",
  bashTimeoutS: 5, toolOutputMaxChars: 1000, contextWindow: 0, maxTurns: 10,
  maxCostUsd: null, stallThreshold: 0, stallHardStop: 1, stallForceFinal: false,
  stallFinalTimeoutMs: 1000, recursionMaxDepth: 0, pricing: { input: 0, output: 0 },
};

/** An MCP tool's arguments: not one of them is a bash field. */
const MCP_ARGS = {
  query: "release notes",
  limit: 5,
  deep: true,
  filters: { tags: ["a", "b"], since: null },
};

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "nexon-args-"));

function sse(lines: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const l of lines) c.enqueue(enc.encode(l + "\n"));
      c.close();
    },
  });
}
const data = (o: unknown) => `data: ${JSON.stringify(o)}`;

/** Answer every request with the next canned response; restores fetch on return. */
function queueFetch(bodies: Array<() => Response>): () => void {
  const orig = globalThis.fetch;
  let i = 0;
  globalThis.fetch = (async () => bodies[Math.min(i++, bodies.length - 1)]()) as typeof fetch;
  return () => { globalThis.fetch = orig; };
}

const sseResponse = (lines: string[]) => () =>
  new Response(sse(lines), { status: 200, headers: { "content-type": "text/event-stream" } });
const jsonResponse = (payload: unknown) => () =>
  new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });

/** Split a JSON string in two so the stream has to reassemble it. */
function halves(json: string): [string, string] {
  const cut = Math.floor(json.length / 2);
  return [json.slice(0, cut), json.slice(cut)];
}

test("OpenAI streaming keeps an MCP tool's arguments whole", async () => {
  const [a, b] = halves(JSON.stringify(MCP_ARGS));
  const restore = queueFetch([sseResponse([
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "mcp__demo__search", arguments: a } }] } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: b } }] } }] }),
    data({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    "data: [DONE]",
  ])]);
  try {
    const r = await new OpenAIChatProvider().chat([], [], cfg);
    assert.equal(r.toolCalls.length, 1);
    assert.equal(r.toolCalls[0].name, "mcp__demo__search");
    assert.deepEqual(r.toolCalls[0].arguments, MCP_ARGS);
  } finally { restore(); }
});

test("OpenAI non-streaming keeps an MCP tool's arguments whole", async () => {
  const restore = queueFetch([jsonResponse({
    choices: [{
      message: {
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "mcp__demo__search", arguments: JSON.stringify(MCP_ARGS) } }],
      },
    }],
    usage: {},
  })]);
  try {
    const r = await new OpenAIJsonProvider().chat([], [], cfg);
    assert.equal(r.toolCalls.length, 1);
    assert.deepEqual(r.toolCalls[0].arguments, MCP_ARGS);
  } finally { restore(); }
});

test("Anthropic non-streaming keeps tool_use.input whole", async () => {
  const restore = queueFetch([jsonResponse({
    content: [{ type: "tool_use", id: "tu1", name: "mcp__demo__search", input: MCP_ARGS }],
    usage: {},
  })]);
  try {
    const provider = new AnthropicProvider({ apiKeyEnv: "", baseUrl: "http://x/v1" });
    const r = await provider.chat([], [], cfg);
    assert.equal(r.toolCalls.length, 1);
    assert.equal(r.toolCalls[0].name, "mcp__demo__search");
    assert.deepEqual(r.toolCalls[0].arguments, MCP_ARGS);
  } finally { restore(); }
});

test("Anthropic streaming keeps partial tool JSON whole", async () => {
  const [a, b] = halves(JSON.stringify(MCP_ARGS));
  const restore = queueFetch([sseResponse([
    data({ type: "message_start", message: { usage: { input_tokens: 3, output_tokens: 0 } } }),
    data({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu2", name: "mcp__demo__search" } }),
    data({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: a } }),
    data({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: b } }),
    data({ type: "content_block_stop", index: 0 }),
    data({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } }),
    data({ type: "message_stop" }),
  ])]);
  try {
    const provider = new AnthropicProvider({ apiKeyEnv: "", baseUrl: "http://x/v1" });
    const r = await provider.chat([], [], cfg, () => {});
    assert.equal(r.toolCalls.length, 1);
    assert.deepEqual(r.toolCalls[0].arguments, MCP_ARGS);
  } finally { restore(); }
});

test("bash fields still arrive as before", async () => {
  const restore = queueFetch([jsonResponse({
    choices: [{
      message: {
        content: null,
        tool_calls: [{ id: "c1", function: { name: "bash", arguments: JSON.stringify({ command: "pwd", timeout_s: 5, description: "where am I" }) } }],
      },
    }],
    usage: {},
  })]);
  try {
    const r = await new OpenAIJsonProvider().chat([], [], cfg);
    assert.equal(r.toolCalls[0].arguments.command, "pwd");
    assert.equal(r.toolCalls[0].arguments.timeout_s, 5);
    assert.equal(r.toolCalls[0].arguments.description, "where am I");
  } finally { restore(); }
});

test("an arguments string that is not JSON yields no arguments", async () => {
  const restore = queueFetch([jsonResponse({
    choices: [{ message: { content: null, tool_calls: [{ id: "c1", function: { name: "bash", arguments: "{not json" } }] } }],
    usage: {},
  })]);
  try {
    const r = await new OpenAIJsonProvider().chat([], [], cfg);
    assert.deepEqual(r.toolCalls[0].arguments, {}, "nothing is invented for an unparsable payload");
  } finally { restore(); }
});

test("agent hands the model's full arguments to an MCP tool", async () => {
  const dir = tmp();
  const work = tmp();
  const seen: Array<{ name: string; args: unknown }> = [];
  const restore = queueFetch([
    sseResponse([
      data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "mcp__demo__search", arguments: JSON.stringify(MCP_ARGS) } }] } }] }),
      data({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]",
    ]),
    sseResponse([
      data({ choices: [{ delta: { content: "found three notes" } }] }),
      data({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]",
    ]),
  ]);
  try {
    const agent = new Agent({
      sessionDir: path.join(dir, "session"),
      task: "search the release notes",
      provider: new OpenAIChatProvider(),
      configOverride: { workdir: work, maxTurns: 6, apiBase: "http://x/v1" },
      extraTools: [{
        type: "function",
        function: { name: "mcp__demo__search", description: "search", parameters: { type: "object", properties: { query: { type: "string" } } } },
      }],
      callTool: async (name, args) => {
        seen.push({ name, args });
        return { ok: true, text: "3 hits" };
      },
    });
    const result = await agent.run();

    assert.equal(seen.length, 1, "the MCP tool ran once");
    assert.equal(seen[0].name, "mcp__demo__search");
    assert.deepEqual(seen[0].args, MCP_ARGS, "the server receives every argument the model sent");
    assert.match(result.reply, /found three notes/);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("bash with unusable arguments runs nothing and says so", async () => {
  const dir = tmp();
  const work = tmp();
  const restore = queueFetch([
    sseResponse([
      data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "bash", arguments: "{oops" } }] } }] }),
      data({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]",
    ]),
    sseResponse([
      data({ choices: [{ delta: { content: "stopped" } }] }),
      data({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]",
    ]),
  ]);
  try {
    const agent = new Agent({
      sessionDir: path.join(dir, "session"),
      task: "do something",
      provider: new OpenAIChatProvider(),
      configOverride: { workdir: work, maxTurns: 6, apiBase: "http://x/v1" },
    });
    await agent.run();
    const toolMessages = agent.transcript.get().filter((m) => m.role === "tool");
    assert.equal(toolMessages.length, 1);
    assert.match(String(toolMessages[0].content), /missing command/);
    assert.deepEqual(fs.readdirSync(work), [], "nothing ran in the work directory");
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});
