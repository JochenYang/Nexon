import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { configDefaults } from "../src/config.js";
import type { Provider } from "../src/provider.js";
import { saveProvider } from "../src/providers/store.js";
import { CLEAR, runReview } from "../src/review.js";
import { saveSettings } from "../src/session.js";
import { reviewSeconds } from "../src/settings-schema.js";
import type { Config, ModelReply } from "../src/types.js";

const usage = { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 };

function reply(content: string): ModelReply {
  return { content, toolCalls: [], usage };
}

/** The effective ceiling a final advisor check gets: the smaller of both configured limits. */
function defaultFinalBudgetMs(): number {
  return 1000 * Math.min(
    reviewSeconds("review_timeout_s", undefined),
    reviewSeconds("review_final_wait_s", undefined),
  );
}

interface StubHooks {
  onResponse?: () => void;
  progress: (event: unknown) => void;
  signal?: AbortSignal;
}

/** A local provider stub driven by the test clock; no network and no model endpoint. */
function fakeProvider(
  step: (hooks: StubHooks) => Promise<ModelReply>,
): Provider {
  return {
    chat(_messages, _tools, _cfg, onEvent, opts): Promise<ModelReply> {
      return step({
        ...(opts?.onResponse ? { onResponse: opts.onResponse } : {}),
        progress: (event) => onEvent?.(event),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
    },
  };
}

test("W7/W9: review_final_wait_s defaults to 120 seconds and keeps explicit smaller budgets", () => {
  assert.equal(reviewSeconds("review_final_wait_s", undefined), 120);
  assert.equal(reviewSeconds("review_timeout_s", undefined), 120);
  assert.equal(reviewSeconds("review_final_wait_s", 30), 30);
  assert.equal(reviewSeconds("review_final_wait_s", 9999), 120, "an out-of-range value falls back to the default");
});

test("W7/W9: a 42-second final advisor reply completes under the default budget", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let answeredAt = 0;
  const provider = fakeProvider(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 42_000));
    answeredAt = Date.now();
    return reply(CLEAR);
  });
  const pending = runReview(provider, configDefaults(), [], {
    kind: "final", advisor: true, timeoutMs: defaultFinalBudgetMs(),
  });
  t.mock.timers.tick(42_000);
  const result = await pending;
  assert.equal(result.unavailable, undefined, `a 42s reply fits the default budget: ${result.text}`);
  assert.equal(result.ok, true);
  assert.equal(result.clear, true);
  assert.equal(result.phase, "complete");
  assert.equal(answeredAt, 42_000);
});

test("W8/W9: long pauses after response headers or after the first delta do not abort the advisor", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  // The 120-second budget the defaults now give a final check, isolated from the old 30s schema
  // default so only the stage idle clocks are under test here.
  const budget = 120_000;

  // Headers only, then 70 seconds without content: the old first-token idle clock aborted at 60.
  const headerStall = fakeProvider(async ({ onResponse }) => {
    onResponse?.();
    await new Promise<void>((resolve) => setTimeout(resolve, 70_000));
    return reply(CLEAR);
  });
  const first = runReview(headerStall, configDefaults(), [], { kind: "final", advisor: true, timeoutMs: budget });
  t.mock.timers.tick(70_000);
  const firstResult = await first;
  assert.equal(firstResult.unavailable, undefined, `headers may wait without an early abort: ${firstResult.text}`);
  assert.equal(firstResult.clear, true);
  assert.equal(firstResult.phase, "complete");
  assert.equal(typeof firstResult.responseMs, "number");
  assert.equal(firstResult.firstTokenMs, undefined);

  // Response plus first delta, then 40 seconds of silence: the old stream idle clock aborted at 30.
  const streamStall = fakeProvider(async ({ onResponse, progress }) => {
    onResponse?.();
    progress({ type: "delta", text: CLEAR });
    await new Promise<void>((resolve) => setTimeout(resolve, 40_000));
    return reply(CLEAR);
  });
  const second = runReview(streamStall, configDefaults(), [], { kind: "final", advisor: true, timeoutMs: budget });
  t.mock.timers.tick(40_000);
  const secondResult = await second;
  assert.equal(secondResult.unavailable, undefined, `a long stream pause is not an abort: ${secondResult.text}`);
  assert.equal(secondResult.clear, true);
  assert.equal(secondResult.phase, "complete");
  assert.equal(typeof secondResult.responseMs, "number");
  assert.equal(typeof secondResult.firstTokenMs, "number");
});

test("W8: an external stop still aborts the advisor immediately during a pause", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const started = Date.now();
  const controller = new AbortController();
  const provider = fakeProvider(async ({ onResponse, progress, signal }) => {
    onResponse?.();
    progress({ type: "delta", text: CLEAR });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 1_000_000);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("provider aborted"));
      }, { once: true });
    });
    return reply(CLEAR);
  });
  const pending = runReview(provider, configDefaults(), [], {
    kind: "final", advisor: true, timeoutMs: 120_000, signal: controller.signal,
  });
  controller.abort();
  const result = await pending;
  assert.equal(result.unavailable, "aborted");
  assert.equal(result.ok, false);
  assert.equal(Date.now() - started, 0, "the stop settles without waiting for a timer");
});

test("W8/W9: explicit small budgets time out near the budget with phase=response", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const seconds of [5, 30]) {
    const budget = seconds * 1000;
    const started = Date.now();
    // The advisor never responds and ignores cancellation, like a stalled transport.
    const provider = fakeProvider(() => new Promise<ModelReply>(() => {}));
    const pending = runReview(provider, configDefaults(), [], {
      kind: "final", advisor: true, timeoutMs: budget,
    });
    t.mock.timers.tick(budget);
    const result = await pending;
    const elapsed = Date.now() - started;
    assert.equal(result.ok, false, `budget ${seconds}s`);
    assert.equal(result.unavailable, "timeout", `budget ${seconds}s: ${result.text}`);
    assert.equal(result.phase, "response");
    assert.match(result.text, /timed out/i);
    assert.ok(elapsed >= budget - 100 && elapsed <= budget + 100, `returned near the ${seconds}s budget (${elapsed}ms)`);
  }
});

async function hangingReviewerServer(): Promise<{ url: string; hits: () => number; close: () => Promise<void> }> {
  let requests = 0;
  const server = http.createServer((req, _res) => {
    requests += 1;
    req.resume();
    // Hold the response open until the client gives up; never send headers or content.
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    hits: () => requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("W7/W8/W9: a small explicit final wait returns timeout with diagnostics and delivery continues without retry", { timeout: 15000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-advisor-small-budget-"));
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const stub = await hangingReviewerServer();
  const provider = saveProvider(home, {
    name: "Advisor",
    protocol: "openai-chat",
    apiBase: `${stub.url}/v1`,
    models: ["review-model"],
  });
  saveSettings({
    review_provider: provider.id,
    review_model: "review-model",
    review_mode: "off",
    proactive_advisor: true,
    review_final_wait_s: 5,
    review_timeout_s: 60,
  }, home);
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let mainCalls = 0;
  const main: Provider = {
    async chat(): Promise<ModelReply> {
      mainCalls += 1;
      return reply("Delivered anyway.");
    },
  };
  const agent = new Agent({
    sessionDir: path.join(root, "session"),
    task: "do work",
    provider: main,
    home,
    configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0 } as Partial<Config>,
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  try {
    const started = Date.now();
    const result = await agent.run();
    const took = Date.now() - started;
    assert.equal(result.status, "done");
    assert.equal(result.reply, "Delivered anyway.");
    assert.equal(mainCalls, 1, "the working model is not asked again after the advisor timeout");
    assert.equal(stub.hits(), 1, "the final check is requested once; a timeout is not retried");
    assert.ok(took >= 4_500 && took < 12_000, `the final check waited its configured 5s limit (${took}ms)`);
    const check = events.find((event) => event.kind === "review_check" && event.data.kind === "final");
    assert.ok(check, "the final check leaves a diagnostic record");
    assert.equal(check.data.outcome, "timeout");
    assert.equal(check.data.phase, "response");
    assert.ok(typeof check.data.durationMs === "number" && Number(check.data.durationMs) >= 4_500,
      `durationMs reflects the wait (${String(check.data.durationMs)})`);
    assert.match(String(check.data.detail ?? ""), /timed? ?out/i, "the diagnostic detail says why it timed out");
    assert.equal(events.some((event) => event.kind === "review_suggestion"), false, "a timeout is not shown as a suggestion");
  } finally {
    await stub.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
