import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { AnthropicProvider } from "../src/providers/anthropic.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import type { ChatMessage, Config } from "../src/types.js";

/**
 * The request timeout is on silence, not on the whole call: a turn that keeps receiving bytes for
 * ten minutes must not be cut off at five. These tests move the clock past the limit between the
 * chunks of one stream; a timeout counted from the start of the request fails them.
 */

const baseCfg: Config = {
  model: "m",
  apiBase: "http://127.0.0.1:1/v1",
  apiKeyEnv: "NEXON_TEST_IDLE_TIMEOUT_NO_KEY",
  workdir: "/tmp",
  bashTimeoutS: 5,
  toolOutputMaxChars: 1000,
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

/** How long a call may go without a byte, as both providers set it. */
const LIMIT_MS = 300_000;
/** Each gap between two chunks: under the limit, while the whole call runs past it. */
const GAP_MS = 200_000;

interface Chunked {
  push: (chunk: string) => void;
  finish: () => void;
}

/**
 * A fetch that answers with a stream this test feeds chunk by chunk, and that errors the stream
 * when the request is aborted — the way a real connection does, so an abort reaches the reader.
 */
function chunkedFetch(t: TestContext): Chunked {
  const stream: Chunked = { push: () => undefined, finish: () => undefined };
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const signal = init?.signal ?? undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        stream.push = (chunk) => controller.enqueue(encoder.encode(chunk));
        stream.finish = () => controller.close();
        signal?.addEventListener("abort", () => controller.error(signal.reason ?? new Error("aborted")), { once: true });
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  return stream;
}

/** Lets the reader take the chunk that was just pushed, so the clock it re-arms is the right one. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

const sse = (event: Record<string, unknown>) => `data: ${JSON.stringify(event)}\n\n`;

test("Anthropic: a stream that keeps sending outlives the request timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stream = chunkedFetch(t);
  const provider = new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" });

  const events: unknown[] = [];
  const pending = provider.chat(messages, [], baseCfg, (event) => events.push(event));

  stream.push(sse({ type: "message_start", message: { usage: { input_tokens: 3, output_tokens: 0 } } }));
  await settle();
  t.mock.timers.tick(GAP_MS);

  stream.push(sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
  stream.push(sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hel" } }));
  await settle();
  t.mock.timers.tick(GAP_MS);

  stream.push(sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }));
  stream.push(sse({ type: "content_block_stop", index: 0 }));
  await settle();
  t.mock.timers.tick(GAP_MS);

  stream.push(sse({ type: "message_delta", usage: { output_tokens: 2 } }));
  stream.push(sse({ type: "message_stop" }));
  stream.finish();

  const reply = await pending;
  assert.equal(reply.content, "hello");
  assert.equal(reply.usage.completionTokens, 2);
});

test("Anthropic: a stream that goes silent past the limit is given up on", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stream = chunkedFetch(t);
  const provider = new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" });

  const pending = provider.chat(messages, [], baseCfg, () => undefined);
  stream.push(sse({ type: "message_start", message: { usage: { input_tokens: 3, output_tokens: 0 } } }));
  await settle();
  t.mock.timers.tick(LIMIT_MS + 1000);

  await assert.rejects(pending, /timed out after 300s without data/);
});

test("Responses: a stream that keeps sending outlives the request timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stream = chunkedFetch(t);
  const provider = new OpenAIResponsesProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" });

  const events: unknown[] = [];
  const pending = provider.chat(messages, [], baseCfg, (event) => events.push(event));

  stream.push(sse({ type: "response.output_text.delta", delta: "hel" }));
  await settle();
  t.mock.timers.tick(GAP_MS);

  stream.push(sse({ type: "response.output_text.delta", delta: "lo" }));
  await settle();
  t.mock.timers.tick(GAP_MS);

  stream.push(sse({ type: "response.completed", response: { usage: { input_tokens: 3, output_tokens: 2 } } }));
  stream.finish();

  const reply = await pending;
  assert.equal(reply.content, "hello");
});
