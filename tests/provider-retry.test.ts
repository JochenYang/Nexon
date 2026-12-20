import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { AnthropicProvider } from "../src/providers/anthropic.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import {
  OpenAIChatProvider,
  createRetryWindow,
  parseRetryAfter,
  parseRetryHint,
  planRetryWait,
  recordRetryWait,
  retryBudgetExceeded,
  retryWindowElapsedMs,
  waitForRetry,
} from "../src/provider.js";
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

/** Responses' stream shape: a text delta, then a completed response. */
const responsesReply = () => streamOf([
  sse({ type: "response.output_text.delta", delta: "hello" }),
  sse({ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 2 } } }),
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

test("Retry wait priority: ms header, Retry-After, body hint, then rate-limit reset only for rate limits", () => {
  const now = 1_700_000_000_000;
  const all = new Headers({
    "retry-after-ms": "250",
    "retry-after": "5",
    "x-ratelimit-reset": "7",
  });
  assert.deepEqual(
    parseRetryHint(all, "try again in 9 seconds", { status: 429, now }),
    { vetoed: false, waitMs: 250, waitSource: "retry-after-ms" },
    "the millisecond header wins over everything else",
  );
  assert.deepEqual(
    parseRetryHint(
      new Headers({ "retry-after": "5", "x-ratelimit-reset": "7" }),
      "try again in 9s",
      { status: 429, now },
    ),
    { vetoed: false, waitMs: 5_000, waitSource: "retry-after" },
    "Retry-After wins over a body hint and reset headers",
  );
  assert.deepEqual(
    parseRetryHint(
      new Headers({ "x-ratelimit-reset": "7" }),
      "too many requests; try again in 20 seconds",
      { status: 429, now },
    ),
    { vetoed: false, waitMs: 20_000, waitSource: "body-hint" },
    "the body hint wins over rate-limit reset headers",
  );
  assert.deepEqual(
    parseRetryHint(new Headers({ "x-ratelimit-reset": "7" }), "slow down", { status: 429, now }),
    { vetoed: false, waitMs: 7_000, waitSource: "rate-limit-reset" },
    "reset headers are read for a rate limit",
  );
  assert.deepEqual(
    parseRetryHint(new Headers({ "x-ratelimit-reset": "7" }), "server error", { status: 500, now }),
    { vetoed: false },
    "reset headers are ignored when the error is not a rate limit",
  );
  assert.deepEqual(
    parseRetryHint(new Headers({ "x-should-retry": "false" }), "try again in 2 seconds", { status: 429, now }),
    { vetoed: true },
    "the deny header vetoes the retry before any wait is considered",
  );
  assert.deepEqual(
    parseRetryHint(new Headers({ "x-should-retry": "true" }), "try again in 2s", { status: 429, now }),
    { vetoed: false, waitMs: 2_000, waitSource: "body-hint" },
    "an explicit allow header does not veto",
  );
  assert.equal(
    parseRetryHint(new Headers({ "retry-after-ms": "999999" }), "", { now }).waitMs,
    60_000,
    "the millisecond header is capped",
  );
  assert.equal(
    parseRetryHint(new Headers({ "retry-after": "3600" }), "", { now }).waitMs,
    60_000,
    "Retry-After is capped",
  );
  assert.equal(
    parseRetryHint(new Headers({ "retry-after": new Date(now + 2_000).toUTCString() }), "", { now }).waitSource,
    "retry-after",
    "an HTTP date is part of the Retry-After source",
  );
  assert.equal(
    parseRetryHint(new Headers({ "x-ratelimit-reset-requests": "6m0s" }), "rate limit", { status: 429, now }).waitMs,
    60_000,
    "a reset duration is parsed and capped",
  );
  assert.equal(
    parseRetryHint(new Headers({ "x-ratelimit-reset-tokens": "1.5s" }), "rate limited", { status: 429, now }).waitMs,
    1_500,
  );
  assert.equal(
    parseRetryHint(
      new Headers({ "x-ratelimit-reset-requests": String(Math.floor(now / 1000) + 3) }),
      "rate limit",
      { status: 429, now },
    ).waitMs,
    3_000,
    "an epoch-seconds reset is turned into a wait",
  );
  assert.equal(
    parseRetryHint(new Headers({ "x-ratelimit-reset-requests": "1s", "x-ratelimit-reset-tokens": "2s" }), "rate limit", { status: 429, now }).waitMs,
    1_000,
    "the earliest reset wins",
  );
  assert.equal(
    parseRetryHint(undefined, "rate limit: retry after 5s", { now }).waitMs,
    5_000,
    "a body hint is readable without headers, as on a stream error",
  );
  assert.equal(parseRetryHint(new Headers(), "no instruction here", { now }).waitMs, undefined);
});

test("planRetryWait turns error metadata, body hints and offline errors into waits", () => {
  const fromHeader = Object.assign(new Error("busy"), {
    retryAfterMs: 40,
    retryWaitSource: "retry-after-ms",
  });
  assert.deepEqual(planRetryWait(0, fromHeader, [1_000]), {
    delayMs: 40,
    waitSource: "retry-after-ms",
    offline: false,
    vetoed: false,
  });
  assert.deepEqual(planRetryWait(0, new Error("rate limited; try again in 3 seconds"), [1_000]), {
    delayMs: 3_000,
    waitSource: "body-hint",
    offline: false,
    vetoed: false,
  });
  assert.equal(
    planRetryWait(0, Object.assign(new Error("busy"), { retryVetoed: true }), [1_000]).vetoed,
    true,
  );
  assert.deepEqual(planRetryWait(0, new TypeError("fetch failed"), [1_000]), {
    delayMs: 1_000,
    waitSource: "offline",
    offline: true,
    vetoed: false,
  });
});

test("Sleep overshoot resets the retry window; offline waits stay outside the budget", async () => {
  let now = 0;
  let fire: (() => void) | undefined;
  const sleptWait = waitForRetry(1_000, undefined, {
    now: () => now,
    setTimer: (fn) => { fire = fn; return 1; },
    clearTimer: () => undefined,
    sleepThresholdMs: 500,
  });
  now = 10_000;
  fire?.();
  const slept = await sleptWait;
  assert.equal(slept.slept, true, "a timer firing long after it was asked to marks a sleep");
  assert.equal(slept.waitedMs, 10_000);

  let normalNow = 0;
  let fireNormal: (() => void) | undefined;
  const normalWait = waitForRetry(1_000, undefined, {
    now: () => normalNow,
    setTimer: (fn) => { fireNormal = fn; return 2; },
    clearTimer: () => undefined,
    sleepThresholdMs: 500,
  });
  normalNow = 1_300;
  fireNormal?.();
  const normal = await normalWait;
  assert.equal(normal.slept, false, "an overshoot below the threshold is ordinary timer jitter");

  const window = createRetryWindow(0);
  recordRetryWait(window, slept, false, 10_000);
  assert.equal(retryWindowElapsedMs(window, 10_500), 500, "sleep resets the window at wake time");
  assert.equal(retryBudgetExceeded(window, 1_000, false, 1_500, 10_500), false);
  assert.equal(retryBudgetExceeded(window, 1_000, false, 1_400, 10_500), true);

  const offlineWindow = createRetryWindow(0);
  recordRetryWait(offlineWindow, { waitedMs: 30_000, slept: false }, true, 30_000);
  assert.equal(retryWindowElapsedMs(offlineWindow, 30_000), 0, "an offline wait is excluded from the budget");
  assert.equal(retryBudgetExceeded(offlineWindow, 1_000, false, 2_000, 30_000), false);
  assert.equal(
    retryBudgetExceeded(createRetryWindow(0), 99_000, true, 1, 0),
    false,
    "an offline wait itself never trips the retry budget",
  );
});

const adapterCases = [
  {
    name: "Chat Completions",
    make: () => new OpenAIChatProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" }),
    success: chatReply,
    maxRetries: 3,
  },
  {
    name: "Anthropic",
    make: () => new AnthropicProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" }),
    success: textReply,
    maxRetries: 2,
  },
  {
    name: "Responses",
    make: () => new OpenAIResponsesProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" }),
    success: responsesReply,
    maxRetries: 2,
  },
] as const;

test("All three adapters honour the four wait sources and emit their source on retry", async (t) => {
  const sources = [
    { source: "retry-after-ms", headers: { "retry-after-ms": "60" }, body: "busy" },
    { source: "retry-after", headers: { "retry-after": "0.06" }, body: "busy" },
    { source: "body-hint", headers: {}, body: "busy, try again in 0.06 seconds" },
    { source: "rate-limit-reset", headers: { "x-ratelimit-reset-requests": "60ms" }, body: "busy" },
  ];
  for (const adapter of adapterCases) {
    for (const busy of sources) {
      const scripted = script(t, [
        () => new Response(busy.body, { status: 429, headers: busy.headers }),
        adapter.success,
      ]);
      const events: unknown[] = [];
      const began = Date.now();
      const reply = await adapter.make().chat(messages, [], baseCfg, (event) => events.push(event));
      const elapsed = Date.now() - began;
      assert.equal(reply.content, "hello", `${adapter.name}/${busy.source}`);
      assert.equal(scripted.calls(), 2, `${adapter.name}/${busy.source}: retried once`);
      const retry = events.find((event) => (event as { type?: string }).type === "retry") as
        | { reason?: string; attempt?: number; maxRetries?: number; waitMs?: number; waitSource?: string }
        | undefined;
      assert.ok(retry, `${adapter.name}/${busy.source}: retry event emitted`);
      assert.equal(retry?.reason, "error");
      assert.equal(retry?.attempt, 1);
      assert.equal(retry?.maxRetries, adapter.maxRetries);
      assert.equal(retry?.waitMs, 60);
      assert.equal(retry?.waitSource, busy.source);
      assert.ok(
        elapsed >= 45 && elapsed < 950,
        `${adapter.name}/${busy.source}: waited ${elapsed}ms, expected the server's 60ms not the base backoff`,
      );
    }
  }
});

test("All three adapters stop retrying when a response carries x-should-retry: false", async (t) => {
  for (const adapter of adapterCases) {
    const scripted = script(t, [
      () => new Response("busy", { status: 429, headers: { "x-should-retry": "false" } }),
      adapter.success,
    ]);
    const events: unknown[] = [];
    await assert.rejects(
      adapter.make().chat(messages, [], baseCfg, (event) => events.push(event)),
      /HTTP 429/,
      `${adapter.name}: the last error is surfaced`,
    );
    assert.equal(scripted.calls(), 1, `${adapter.name}: the deny header vetoes the retry`);
    assert.ok(
      !events.some((event) => (event as { type?: string }).type === "retry"),
      `${adapter.name}: no retry event is emitted for a vetoed retry`,
    );
  }
});

test("All three adapters exclude offline waits from the retry budget", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const adapter of adapterCases) {
    const scripted = script(t, [
      () => { throw new TypeError("fetch failed"); },
      adapter.success,
    ]);
    const events: unknown[] = [];
    const pending = adapter.make().chat(
      messages,
      [],
      baseCfg,
      (event) => events.push(event),
      { retryBudgetMs: 100 },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(10_000);
    const reply = await pending;
    assert.equal(reply.content, "hello", `${adapter.name}: an offline wait does not exhaust the budget`);
    assert.equal(scripted.calls(), 2, `${adapter.name}: retried after the offline error`);
    const retry = events.find((event) => (event as { type?: string }).type === "retry") as
      | { waitSource?: string; waitMs?: number }
      | undefined;
    assert.equal(retry?.waitSource, "offline", `${adapter.name}: the event reports waiting on the network`);
    assert.ok((retry?.waitMs ?? 0) > 0);
  }
});
