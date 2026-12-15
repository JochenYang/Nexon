import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { AnthropicProvider } from "../src/providers/anthropic.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import { OpenAIChatProvider, parseRetryAfter } from "../src/provider.js";
import type { ChatMessage, Config } from "../src/types.js";

/**
 * A call that failed before the model said anything is tried again; one that failed after it has
 * spoken is not, because nothing the model said may reach the caller twice. An upstream error is
 * reported with the fields the provider's own log is keyed by.
 */

const baseCfg: Config = {
  model: "m",
  apiBase: "http://127.0.0.1:1/v1",
  apiKeyEnv: "NEXON_TEST_RETRY_NO_KEY",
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

const sse = (event: Record<string, unknown>) => `data: ${JSON.stringify(event)}\n\n`;

function streamOf(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Answers each call with the next of `answers`, the last one repeating. */
function script(t: TestContext, answers: (() => Response)[]): { calls: () => number } {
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
  return { calls: () => calls };
}

const textReply = () => streamOf([
  sse({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } }),
  sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } }),
  sse({ type: "content_block_stop", index: 0 }),
  sse({ type: "message_stop" }),
]);

/** Chat Completions' stream shape: a text delta, then the finish reason. */
const chatReply = () => streamOf([
  `data: ${JSON.stringify({ choices: [{ delta: { content: "hello" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
  "data: [DONE]\n\n",
]);

test("Anthropic: a stream that fails before the model says anything is tried again", async (t) => {
  const scripted = script(t, [
    () => streamOf([sse({ type: "error", error: { type: "unknown error", code: 100, message: "unknown error, 100 (1000)" } })]),
    textReply,
  ]);
  const events: unknown[] = [];
  const reply = await new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
    .chat(messages, [], baseCfg, (event) => events.push(event));
  assert.equal(reply.content, "hello");
  assert.equal(scripted.calls(), 2, "the failed call was made again");
});

test("Anthropic: a stream that fails after the model has spoken is not tried again", async (t) => {
  const scripted = script(t, [
    () => streamOf([
      sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "par" } }),
      sse({ type: "error", error: { message: "boom" } }),
    ]),
    textReply,
  ]);
  const events: unknown[] = [];
  await assert.rejects(
    new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
      .chat(messages, [], baseCfg, (event) => events.push(event)),
    /stream error/,
  );
  assert.equal(scripted.calls(), 1, "what the model already said must not be said twice");
  assert.ok(events.some((event) => (event as { type?: string }).type === "delta"));
});

test("Anthropic: a request the upstream refuses for its shape is not tried again", async (t) => {
  const scripted = script(t, [() => new Response("bad request", { status: 400 })]);
  await assert.rejects(
    new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" }).chat(messages, [], baseCfg, () => undefined),
    /HTTP 400/,
  );
  assert.equal(scripted.calls(), 1);
});

test("Anthropic: an upstream error is reported with its fields and never the key", async (t) => {
  const secret = "sk-test-anthropic-retry-secret";
  script(t, [
    () => streamOf([sse({
      type: "error",
      error: {
        type: "unknown error",
        code: 100,
        message: "unknown error, 100 (1000)",
        request_id: "req_abc",
        echoed: secret,
      },
    })]),
  ]);
  const reason = await new AnthropicProvider({ apiKey: secret, baseUrl: "http://127.0.0.1:1/v1" })
    .chat(messages, [], baseCfg, () => undefined)
    .then(() => "", (err: unknown) => (err instanceof Error ? err.message : String(err)));
  assert.match(reason, /type=unknown error/);
  assert.match(reason, /code=100/);
  assert.match(reason, /request_id=req_abc/, "the id the provider's log is keyed by is kept");
  assert.ok(!reason.includes(secret), "the key must not appear in the error");
});

test("Responses: a stream that fails before the model says anything is tried again", async (t) => {
  const scripted = script(t, [
    () => streamOf([sse({ type: "error", error: { type: "server_error", code: "x", message: "boom", request_id: "req_2" } })]),
    () => streamOf([
      sse({ type: "response.output_text.delta", delta: "hello" }),
      sse({ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 2 } } }),
    ]),
  ]);
  const reply = await new OpenAIResponsesProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
    .chat(messages, [], baseCfg, () => undefined);
  assert.equal(reply.content, "hello");
  assert.equal(scripted.calls(), 2);
});

test("Responses: a stream that fails after the model has spoken is not tried again", async (t) => {
  const scripted = script(t, [
    () => streamOf([
      sse({ type: "response.output_text.delta", delta: "par" }),
      sse({ type: "error", error: { message: "boom" } }),
    ]),
  ]);
  await assert.rejects(
    new OpenAIResponsesProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
      .chat(messages, [], baseCfg, () => undefined),
    /stream error/,
  );
  assert.equal(scripted.calls(), 1);
});

test("Responses: a refusal for the request's own shape is not tried again", async (t) => {
  const scripted = script(t, [
    () => streamOf([sse({ type: "error", error: { code: "invalid_request", message: "bad tool schema" } })]),
    () => streamOf([
      sse({ type: "response.output_text.delta", delta: "hello" }),
      sse({ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 2 } } }),
    ]),
  ]);
  await assert.rejects(
    new OpenAIResponsesProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" }).chat(messages, [], baseCfg, () => undefined),
    /invalid_request/,
  );
  assert.equal(scripted.calls(), 1, "the same request would be refused the same way");
});

test("Anthropic: a rate limit and a server error are tried again", async (t) => {
  for (const status of [429, 503]) {
    const scripted = script(t, [() => new Response("busy", { status }), textReply]);
    const reply = await new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
      .chat(messages, [], baseCfg, () => undefined);
    assert.equal(reply.content, "hello", `status ${status} is tried again`);
    assert.equal(scripted.calls(), 2);
  }
});

test("Anthropic: a connection that never opened is tried again", async (t) => {
  const scripted = script(t, [
    () => { throw new TypeError("fetch failed"); },
    textReply,
  ]);
  const reply = await new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
    .chat(messages, [], baseCfg, () => undefined);
  assert.equal(reply.content, "hello");
  assert.equal(scripted.calls(), 2);
});

test("Anthropic: a refusal for the request's own shape is not tried again", async (t) => {
  const scripted = script(t, [
    () => streamOf([sse({ type: "error", error: { type: "invalid_request_error", message: "bad tool schema" } })]),
    textReply,
  ]);
  await assert.rejects(
    new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" }).chat(messages, [], baseCfg, () => undefined),
    /invalid_request_error/,
  );
  assert.equal(scripted.calls(), 1, "the same request would be refused the same way");
});

test("Anthropic: a call the person stopped is not tried again", async (t) => {
  const scripted = script(t, [
    () => { throw Object.assign(new Error("stopped"), { name: "AbortError" }); },
    textReply,
  ]);
  await assert.rejects(
    new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" }).chat(messages, [], baseCfg, () => undefined),
    /stopped/,
  );
  assert.equal(scripted.calls(), 1);
});

test("Anthropic: our own idle timeout is not tried again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    calls += 1;
    // A stream that opens and then says nothing, ever; an abort errors it the way a real
    // connection does, so the abort reaches the reader.
    const signal = init?.signal ?? undefined;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener("abort", () => controller.error(signal.reason ?? new Error("aborted")), { once: true });
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  const pending = new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
    .chat(messages, [], baseCfg, () => undefined);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(300_000 + 1_000);
  await assert.rejects(pending, /timed out after 300s without data/);
  assert.equal(calls, 1, "five minutes of silence is not a blip worth another five");
});

test("Anthropic: an id beside the error, and an error that is a string, are both reported", async (t) => {
  script(t, [
    () => streamOf([sse({ type: "error", error: { type: "unknown error", message: "boom" }, request_id: "req_root" })]),
  ]);
  const beside = await new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
    .chat(messages, [], baseCfg, () => undefined)
    .then(() => "", (err: unknown) => (err instanceof Error ? err.message : String(err)));
  assert.match(beside, /request_id=req_root/);
  script(t, [() => streamOf([sse({ type: "error", error: "plain words" })])]);
  const plain = await new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
    .chat(messages, [], baseCfg, () => undefined)
    .then(() => "", (err: unknown) => (err instanceof Error ? err.message : String(err)));
  assert.match(plain, /plain words/);
});

test("Retry-After: seconds and HTTP dates are read, anything else yields no instruction, and it is capped", () => {
  assert.equal(parseRetryAfter(new Headers({ "retry-after": "1" })), 1_000);
  assert.equal(parseRetryAfter(new Headers({ "retry-after": "0.5" })), 500);
  assert.equal(parseRetryAfter(new Headers({ "retry-after": "3600" })), 60_000, "a huge value is capped at a minute");
  assert.equal(parseRetryAfter(new Headers({ "retry-after": "later, maybe" })), undefined, "unparseable is no instruction");
  assert.equal(parseRetryAfter(new Headers()), undefined, "a response without the header asks for nothing");

  const at = Date.now() + 2_000;
  const fromDate = parseRetryAfter(new Headers({ "retry-after": new Date(at).toUTCString() }));
  assert.ok(fromDate !== undefined, "an HTTP date is accepted");
  // The date carries whole seconds, so the value is between the two second boundaries around it.
  assert.ok(fromDate! >= 1_000 && fromDate! <= 2_000, `the date's wait is honoured (${fromDate})`);
});

test("Anthropic: a Retry-After longer than the fixed backoff is what the next attempt waits", async (t) => {
  const scripted = script(t, [
    () => new Response("busy", { status: 429, headers: { "retry-after": "2" } }),
    textReply,
  ]);
  const began = Date.now();
  const reply = await new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
    .chat(messages, [], baseCfg, () => undefined);
  assert.equal(reply.content, "hello");
  assert.equal(scripted.calls(), 2);
  assert.ok(Date.now() - began >= 1_900, "the upstream's two seconds were waited, not the fixed one");
});

test("Chat Completions: a Retry-After wait stops when the person stops the call", async (t) => {
  const scripted = script(t, [
    () => new Response("busy", { status: 429, headers: { "retry-after": "2" } }),
    chatReply,
  ]);
  const controller = new AbortController();
  const stopper = setTimeout(() => controller.abort(), 50);
  const began = Date.now();
  await assert.rejects(
    new OpenAIChatProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
      .chat(messages, [], baseCfg, () => undefined, { signal: controller.signal }),
    /HTTP 429/,
  );
  const waited = Date.now() - began;
  clearTimeout(stopper);
  assert.ok(waited < 1_500, `the wait ended with the stop (${waited}ms), not the upstream's two seconds`);
  assert.equal(scripted.calls(), 1, "no further attempt was made after the stop");
});

test("Anthropic: a spent retry budget stops the call with the last error", async (t) => {
  const scripted = script(t, [() => new Response("busy", { status: 429 })]);
  await assert.rejects(
    new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
      .chat(messages, [], baseCfg, () => undefined, { retryBudgetMs: 0 }),
    /HTTP 429/,
  );
  assert.equal(scripted.calls(), 1, "a budget with no room left makes no further attempt");
});

test("Chat Completions: a spent retry budget stops the call with the last error", async (t) => {
  const scripted = script(t, [() => new Response("busy", { status: 429 })]);
  await assert.rejects(
    new OpenAIChatProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
      .chat(messages, [], baseCfg, () => undefined, { retryBudgetMs: 0 }),
    /HTTP 429/,
  );
  assert.equal(scripted.calls(), 1, "the streaming line honours the same budget");
});

test("maxRetries overrides retry count across Chat, Anthropic, and Responses (including 0)", async (t) => {
  const anthropicZero = script(t, [() => new Response("down", { status: 503 })]);
  await assert.rejects(
    new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
      .chat(messages, [], baseCfg, () => undefined, { maxRetries: 0 }),
    /HTTP 503/,
  );
  assert.equal(anthropicZero.calls(), 1);

  const responsesZero = script(t, [() => new Response("down", { status: 503 })]);
  await assert.rejects(
    new OpenAIResponsesProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
      .chat(messages, [], baseCfg, () => undefined, { maxRetries: 0 }),
    /HTTP 503/,
  );
  assert.equal(responsesZero.calls(), 1);

  const chatZero = script(t, [() => new Response("down", { status: 503 })]);
  await assert.rejects(
    new OpenAIChatProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" })
      .chat(messages, [], baseCfg, () => undefined, { maxRetries: 0 }),
    /HTTP 503/,
  );
  assert.equal(chatZero.calls(), 1);
});
