import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FallbackProvider, OpenAIChatProvider, type Provider } from "../src/provider.js";
import { Agent } from "../src/agent.js";
import { clipMessagesForSummary } from "../src/compact.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import type { ChatMessage, Config } from "../src/types.js";

const cfg: Config = {
  model: "m", apiBase: "http://x/v1", apiKeyEnv: "NO_KEY", workdir: "/tmp",
  bashTimeoutS: 5, toolOutputMaxChars: 1000, contextWindow: 0, maxTurns: 10,
  maxCostUsd: null, stallThreshold: 0, stallHardStop: 1, stallForceFinal: false,
  stallFinalTimeoutMs: 1000, recursionMaxDepth: 0, pricing: { input: 0, output: 0 },
};

function sse(lines: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const l of lines) c.enqueue(enc.encode(`${l}\n`));
      c.close();
    },
  });
}

const data = (o: unknown) => `data: ${JSON.stringify(o)}`;

test("OpenAIChatProvider: prefix-cursor reconnect preserves repeated tokens and ignores empty follow-up call id", async () => {
  const partial = [
    data({ choices: [{ delta: { content: "line\n" } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_real_1", function: { name: "bash", arguments: "{\"cmd\":\"a}" } }] } }] }),
  ];
  // Replays the exact prefix, then appends ANOTHER "\n" and ANOTHER "}" plus an empty id: "".
  const replayed = [
    data({ choices: [{ delta: { content: "line\n" } }] }),
    data({ choices: [{ delta: { content: "\n" } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_real_1", function: { name: "bash", arguments: "{\"cmd\":\"a}" } }] } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "", function: { arguments: "}" } }] } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "", function: { arguments: "\"}" } }] } }] }),
    data({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    "data: [DONE]",
  ];
  const orig = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => new Response(sse(calls++ === 0 ? partial : replayed), { status: 200 })) as typeof fetch;
  try {
    const reply = await new OpenAIChatProvider().chat([], [], cfg);
    assert.equal(calls, 2);
    assert.equal(reply.content, "line\n\n", "repeated newline after reconnect is preserved");
    assert.equal(reply.toolCalls.length, 1);
    assert.equal(reply.toolCalls[0].id, "call_real_1", "empty follow-up id must not wipe real id");
    assert.equal(reply.toolCalls[0].arguments.cmd, "a}}", "repeated closing brace in tool args is preserved");
  } finally {
    globalThis.fetch = orig;
  }
});

test("OpenAIChatProvider and FallbackProvider do not resend after output has already been emitted", async () => {
  const orig = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(sse([
      data({ choices: [{ delta: { content: "partial" } }] }),
      data({ error: { message: "transient upstream hiccup", type: "server_error" } }),
    ]), { status: 200 });
  }) as typeof fetch;
  try {
    const events: unknown[] = [];
    const reply = await new OpenAIChatProvider().chat([], [], cfg, (e) => events.push(e));
    assert.equal(calls, 1, "must not resend whole request after emitting content and throwing");
    assert.equal(reply.content, "partial");
  } finally {
    globalThis.fetch = orig;
  }

  let secondaryCalls = 0;
  const primary: Provider = {
    async chat(_m, _t, _c, onEvent) {
      onEvent?.({ type: "delta", text: "half" });
      throw new Error("socket hang up");
    },
  };
  const secondary: Provider = {
    async chat() {
      secondaryCalls += 1;
      return { content: "duplicate", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 } };
    },
  };
  await assert.rejects(
    () => new FallbackProvider(primary, secondary).chat([], [], cfg, () => undefined),
    /socket hang up/,
  );
  assert.equal(secondaryCalls, 0, "FallbackProvider must not replay secondary after primary emitted output");
});

test("OpenAIResponsesProvider: empty .done arguments keep streamed deltas and completed output emits delta fallback", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => new Response(sse([
    data({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_r1", name: "read" } }),
    data({ type: "response.function_call_arguments.delta", output_index: 0, delta: "{\"path\":\"a.ts\"}" }),
    data({ type: "response.function_call_arguments.done", output_index: 0, arguments: "" }),
    data({
      type: "response.completed",
      response: {
        usage: { input_tokens: 1, output_tokens: 2 },
        output: [
          { type: "message", content: [{ type: "output_text", text: "Done without delta" }] },
        ],
      },
    }),
  ]), { status: 200 })) as typeof fetch;
  try {
    const events: Array<{ type?: string; text?: string }> = [];
    const reply = await new OpenAIResponsesProvider().chat([], [], cfg, (e) => events.push(e as { type?: string; text?: string }));
    assert.equal(reply.toolCalls[0].arguments.path, "a.ts", "empty .done payload must not clear streamed args");
    assert.equal(reply.content, "Done without delta");
    assert.ok(events.some((ev) => ev.type === "delta" && ev.text === "Done without delta"), "completed-only message emits delta");
  } finally {
    globalThis.fetch = orig;
  }
});

test("AnthropicProvider: a plain text reply does not keep signed thinking in native", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => new Response(sse([
    data({ type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 0 } } }),
    data({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "Step 1. " } }),
    data({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 2." } }),
    data({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_abc" } }),
    data({ type: "content_block_stop", index: 0 }),
    data({ type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "opaque_123" } }),
    data({ type: "content_block_stop", index: 1 }),
    data({ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } }),
    data({ type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Answer" } }),
    data({ type: "content_block_stop", index: 2 }),
    data({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }),
  ]), { status: 200 })) as typeof fetch;
  try {
    const reply = await new AnthropicProvider({ apiKey: "k", baseUrl: "http://x/v1" }).chat([], [], cfg, () => undefined);
    assert.equal(reply.content, "Answer");
    assert.equal(reply.native, undefined, "a reply with no tool call keeps no native blocks");
  } finally {
    globalThis.fetch = orig;
  }
});

test("AnthropicProvider: a tool-use reply keeps signed thinking before its tool_use block", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => new Response(sse([
    data({ type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 0 } } }),
    data({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "Step 1. " } }),
    data({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 2." } }),
    data({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_abc" } }),
    data({ type: "content_block_stop", index: 0 }),
    data({ type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "opaque_123" } }),
    data({ type: "content_block_stop", index: 1 }),
    data({ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu1", name: "bash", input: {} } }),
    data({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' } }),
    data({ type: "content_block_stop", index: 2 }),
    data({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } }),
  ]), { status: 200 })) as typeof fetch;
  try {
    const reply = await new AnthropicProvider({ apiKey: "k", baseUrl: "http://x/v1", model: "claude-test" })
      .chat([], [], cfg, () => undefined);
    assert.equal(reply.toolCalls.length, 1);
    assert.ok(Array.isArray(reply.native));
    assert.equal(reply.native?.[0] && (reply.native[0] as { type: string }).type, "thinking");
    assert.deepEqual(reply.native?.[0], { type: "thinking", thinking: "Step 1. Step 2.", signature: "sig_abc" });
    assert.deepEqual(reply.native?.[1], { type: "redacted_thinking", data: "opaque_123" });
    assert.deepEqual(reply.native?.[2], {
      type: "tool_use", id: "tu1", name: "bash", input: { command: "ls" },
    });
    assert.equal(reply.nativeModel, "claude-test");
  } finally {
    globalThis.fetch = orig;
  }
});

test("OpenAIChatProvider: a replayed fragment crossing the old boundary keeps the overlap once", async () => {
  const partial = [
    data({ choices: [{ delta: { content: "hel" } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "bash", arguments: "{\"command\":\"ab" } }] } }] }),
  ];
  const replayed = [
    data({ choices: [{ delta: { content: "hello world" } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "bash", arguments: "{\"command\":\"abc\"}" } }] } }] }),
    data({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    "data: [DONE]",
  ];
  const orig = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => new Response(sse(calls++ === 0 ? partial : replayed), { status: 200 })) as typeof fetch;
  try {
    const reply = await new OpenAIChatProvider().chat([], [], cfg);
    assert.equal(calls, 2);
    assert.equal(reply.content, "hello world", "longer replayed content does not repeat the known prefix");
    assert.equal(reply.toolCalls.length, 1);
    assert.equal(reply.toolCalls[0].arguments.command, "abc", "longer replayed args do not repeat the known prefix");
  } finally {
    globalThis.fetch = orig;
  }
});

test("OpenAIChatProvider: truncated tool arguments never reach the agent as {}", async () => {
  const partial = [
    data({ choices: [{ delta: { content: "working" } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "bash", arguments: "{\"command\":\"rm" } }] } }] }),
    data({ error: { message: "connection reset while streamed", type: "server_error" } }),
  ];
  const orig = globalThis.fetch;
  let hits = 0;
  globalThis.fetch = (async () => {
    hits += 1;
    return new Response(sse(partial), { status: 200 });
  }) as typeof fetch;
  try {
    const reply = await new OpenAIChatProvider().chat([], [], cfg, () => undefined);
    assert.equal(hits, 1, "already emitted output is not retried");
    assert.equal(reply.content, "working");
    assert.equal(reply.toolCalls.length, 0, "a truncated call is not handed over with empty arguments");
  } finally {
    globalThis.fetch = orig;
  }

  const onlyBadCall = [
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c2", function: { name: "bash", arguments: "{\"command\":\"rm" } }] } }] }),
    data({ error: { message: "connection reset before args finished", type: "server_error" } }),
  ];
  globalThis.fetch = (async () => new Response(sse(onlyBadCall), { status: 200 })) as typeof fetch;
  try {
    await assert.rejects(
      () => new OpenAIChatProvider().chat([], [], cfg, () => undefined),
      /connection reset before args finished/,
    );
  } finally {
    globalThis.fetch = orig;
  }
});

test("OpenAIChatProvider: a reasoning-only stream can still retry after a drop", async () => {
  const thoughtOnlyThenError = [
    data({ choices: [{ delta: { reasoning_content: "thinking..." } }] }),
    data({ error: { message: "transient upstream hiccup", type: "server_error" } }),
  ];
  const answered = [
    data({ choices: [{ delta: { content: "done" } }] }),
    data({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    "data: [DONE]",
  ];
  const orig = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => new Response(sse(calls++ === 0 ? thoughtOnlyThenError : answered), { status: 200 })) as typeof fetch;
  try {
    const reply = await new OpenAIChatProvider().chat([], [], cfg, () => undefined);
    assert.equal(calls, 2, "reasoning alone did not lock out the retry");
    assert.equal(reply.content, "done");
  } finally {
    globalThis.fetch = orig;
  }
});

test("thinking-only reply is still an empty reply and is retried", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-thinking-only-"));
  try {
    let calls = 0;
    const provider: Provider = {
      async chat() {
        calls += 1;
        if (calls === 1) {
          return {
            content: null,
            toolCalls: [],
            native: [{ type: "thinking", thinking: "hmm", signature: "sig" }],
            usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 },
          };
        }
        return {
          content: "answer",
          toolCalls: [],
          usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 },
        };
      },
    };
    const agent = new Agent({
      sessionDir: path.join(dir, "s"),
      task: "t",
      provider,
      configOverride: { workdir: dir, stallThreshold: 0 },
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(result.reply, "answer");
    assert.equal(result.meta.modelCalls, 2, "thinking-only reply was retried as empty");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("clipMessagesForSummary drops native from an assistant reply without tool calls", () => {
  const long = "x".repeat(5_000);
  const [clipped] = clipMessagesForSummary([{
    role: "assistant",
    content: long,
    native: [
      { type: "thinking", thinking: long, signature: "sig" },
      { type: "text", text: long },
    ],
  }], 1);
  assert.equal(clipped.role, "assistant");
  assert.ok(String(clipped.content).length < long.length, "the text was clipped for the summary");
  assert.equal(clipped.native, undefined, "unclipped native blocks are not replayed into the summary");
});

test("Anthropic: an internal model switch does not replay old signed thinking", async () => {
  const streamed = [
    data({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } }),
    data({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "Plan" } }),
    data({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_old" } }),
    data({ type: "content_block_stop", index: 0 }),
    data({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu1", name: "bash", input: {} } }),
    data({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' } }),
    data({ type: "content_block_stop", index: 1 }),
    data({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } }),
  ];
  const orig = globalThis.fetch;
  let calls = 0;
  let lastBody: { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> } | null = null;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    if (calls++ === 0) return new Response(sse(streamed), { status: 200 });
    lastBody = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> };
    return new Response(JSON.stringify({
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const first = await new AnthropicProvider({ apiKey: "k", baseUrl: "http://x/v1", model: "claude-old" })
      .chat([{ role: "user", content: "go" }], [], cfg, () => undefined);
    assert.equal(first.nativeModel, "claude-old");
    const history: ChatMessage[] = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: first.content,
        tool_calls: first.toolCalls,
        native: first.native,
        ...(first.nativeModel ? { nativeModel: first.nativeModel } : {}),
      },
      { role: "tool", tool_call_id: "tu1", content: "result" },
    ];

    await new AnthropicProvider({ apiKey: "k", baseUrl: "http://x/v1", model: "claude-new" })
      .chat(history, [], cfg);
    const otherAssistant = lastBody!.messages.find((message) => message.role === "assistant")!;
    assert.equal(
      otherAssistant.content.some((block) => block.type === "thinking" || block.type === "redacted_thinking"),
      false,
      "signed thinking from another model is not echoed",
    );
    assert.equal(otherAssistant.content.some((block) => block.type === "tool_use"), true,
      "the rest of the echoed turn stays");

    await new AnthropicProvider({ apiKey: "k", baseUrl: "http://x/v1", model: "claude-old" })
      .chat(history, [], cfg);
    const sameAssistant = lastBody!.messages.find((message) => message.role === "assistant")!;
    assert.equal(sameAssistant.content.some((block) => block.type === "thinking"), true,
      "the matching model still gets its signed thinking back");
  } finally {
    globalThis.fetch = orig;
  }
});
