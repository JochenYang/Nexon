import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { Agent, stripUnmarkedSecrets } from "../src/agent.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { saveProvider, type ProviderModel } from "../src/providers/store.js";
import { saveSettings, SessionStore, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { configDefaults } from "../src/config.js";
import { reviewApproval, runReview } from "../src/review.js";
import { isControllerCall } from "./fixtures/naming.js";

test("reviews disable provider-native search even when enabled on the model", async () => {
  const disabled: boolean[] = [];
  const provider: Provider = { chat: async (_messages, _tools, _cfg, _stream, opts) => {
    disabled.push(opts?.disableNativeSearch === true);
    return reply("NO_CONCERNS");
  } };
  await runReview(provider, configDefaults(), [], { kind: "final", advisor: true });
  await reviewApproval(provider, configDefaults(), { tool: "read", command: "README.md" });
  assert.deepEqual(disabled, [true, true]);
});

const usage = { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function reply(content: string, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage };
}

interface ReviewHit {
  body: Record<string, unknown>;
  messages: ChatMessage[];
  at: number;
  mainCalls?: number;
}

interface StubStep {
  status?: number;
  content?: string;
  errorMessage?: string;
}

async function reviewerServer(
  reply: (hit: ReviewHit, index: number) => StubStep | Promise<StubStep>,
): Promise<{ url: string; hits: ReviewHit[]; close: () => Promise<void> }> {
  const hits: ReviewHit[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* answered below */ }
      const hit: ReviewHit = { body, messages: (body.messages ?? []) as ChatMessage[], at: Date.now() };
      hits.push(hit);
      const index = hits.length - 1;
      void Promise.resolve(reply(hit, index)).then((step) => {
        if (res.writableEnded || res.destroyed) return;
        try {
          if ((step.status ?? 200) !== 200) {
            res.writeHead(step.status ?? 500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: step.errorMessage ?? "reviewer refused" } }));
            return;
          }
          const content = step.content ?? "CLEAR";
          if (body.stream === true) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 12, completion_tokens: 3 },
            })}\n\n`);
            res.end("data: [DONE]\n\n");
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 3 },
          }));
        } catch {
          // The client aborted the request; there is nobody left to answer.
        }
      }, () => {
        if (res.writableEnded || res.destroyed) return;
        try {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "stub failed" } }));
        } catch { /* aborted */ }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function configureReviewer(
  home: string,
  url: string,
  models: Array<string | ProviderModel> = ["review-model"],
): void {
  const provider = saveProvider(home, {
    name: "Advisor",
    protocol: "openai-chat",
    apiBase: `${url}/v1`,
    models,
  });
  saveSettings({
    review_provider: provider.id,
    review_model: "review-model",
    review_mode: "off",
    proactive_advisor: true,
  }, home);
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function goalCall(id: string): ModelReply["toolCalls"] {
  return [{ id, name: "goal", arguments: { action: "get" } }];
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function tempWork(root: string): string {
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  return work;
}

// ---------------------------------------------------------------------------
// W5: non-blocking periodic checks with a short grace window
// ---------------------------------------------------------------------------

test("W5: a reviewer slower than the grace window does not hold the next model call; its advice is injected at the first boundary after it returns", async () => {
  const root = tmp("nexon-advisor-grace-");
  const home = path.join(root, "home");
  const work = tempWork(root);
  const gate = deferred<StubStep>();
  const released = deferred<number>();
  const stub = await reviewerServer(async (hit, index) => {
    if (index === 0) {
      const step = await gate.promise;
      released.resolve(Date.now());
      return step;
    }
    return { content: "CLEAR" };
  });
  configureReviewer(home, stub.url);
  saveSettings({ review_every_steps: 2 }, home);
  const callTimes: number[] = [];
  const seen: ChatMessage[][] = [];
  const thirdStarted = deferred<void>();
  let calls = 0;
  const main: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      seen.push(JSON.parse(JSON.stringify(messages)) as ChatMessage[]);
      calls += 1;
      callTimes.push(Date.now());
      if (calls === 3) thirdStarted.resolve();
      // A real model call takes time; yield so the reviewer's answer can arrive between rounds.
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (calls <= 5) return reply("working", goalCall(`g${calls}`));
      return reply("done");
    },
  };
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const agent = new Agent({
    sessionDir: path.join(root, "session"),
    task: "do work",
    provider: main,
    home,
    configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0, maxTurns: 10 } as Partial<Config>,
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  try {
    const running = agent.run();
    await thirdStarted.promise;
    await waitFor(() => stub.hits.length >= 1, "the periodic review request");
    const releaseAt = Date.now();
    assert.ok(callTimes[1]! <= releaseAt, "the second working-model call did not wait for the slow reviewer");
    assert.ok(callTimes[2]! <= releaseAt, "the third working-model call did not wait for the slow reviewer");
    assert.equal(agent.transcript.get().some((m) => String(m.content ?? "").includes("<advice>")), false,
      "nothing was injected while the check was still running");
    gate.resolve({ content: "HIT: going_in_circles\nFix the loop before continuing." });
    const result = await running;
    assert.equal(result.status, "done");
    assert.equal(calls, 6, "the working model kept its own calls");
    const firstWithAdvice = seen.findIndex((messages) =>
      messages.some((m) => m.role === "user" && String(m.content ?? "").includes("<advice>")));
    assert.ok(firstWithAdvice >= 3 && firstWithAdvice <= 4, `advice is injected at the first boundary after the check returns (call ${firstWithAdvice + 1})`);
    assert.ok(seen[5]!.some((m) => m.role === "user" && String(m.content ?? "").includes("<advice>")),
      "the next model call after the boundary sees the advice");
    assert.match(String(seen[5]!.find((m) => String(m.content ?? "").includes("<advice>"))?.content), /Fix the loop before continuing/);
    const suggestions = events.filter((event) => event.kind === "review_suggestion");
    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0]!.data.kind, "periodic");
    assert.equal(suggestions[0]!.data.hit, "going_in_circles");
    const checks = events.filter((event) => event.kind === "review_check");
    assert.equal(checks.length, 3, "one diagnostic per check: the slow periodic one, a later periodic clear and the final one");
    const periodic = checks[0]!.data;
    assert.equal(periodic.kind, "periodic");
    assert.equal(periodic.outcome, "hit");
    assert.equal(typeof periodic.durationMs, "number");
    assert.ok(Number(periodic.durationMs) >= 700, `the periodic check waited for the slow reviewer (${periodic.durationMs}ms)`);
    assert.equal(periodic.model, "review-model");
    assert.equal(periodic.images, 0);
    assert.ok(Number(periodic.inputChars) > 0);
    assert.equal((periodic.usage as Record<string, unknown>).promptTokens, 12);
    assert.equal(checks[1]!.data.kind, "periodic");
    assert.equal(checks[1]!.data.outcome, "clear");
    assert.equal(checks[2]!.data.kind, "final");
    assert.equal(checks[2]!.data.outcome, "clear");
  } finally {
    gate.resolve({ content: "CLEAR" });
    await stub.close();
    cleanup(root);
  }
});

test("W5: a turn that ends while a periodic check is still running aborts it without injecting anything", async () => {
  const root = tmp("nexon-advisor-abort-");
  const home = path.join(root, "home");
  const work = tempWork(root);
  const gate = deferred<StubStep>();
  const stub = await reviewerServer(async (_hit, index) => {
    if (index === 0) return gate.promise;
    return { content: "CLEAR" };
  });
  configureReviewer(home, stub.url);
  saveSettings({ review_every_steps: 1 }, home);
  let calls = 0;
  const main: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) return reply("working", goalCall("g1"));
      return reply("done");
    },
  };
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const agent = new Agent({
    sessionDir: path.join(root, "session"),
    task: "do work",
    provider: main,
    home,
    configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0, maxTurns: 10 } as Partial<Config>,
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  try {
    const started = Date.now();
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.ok(Date.now() - started < 5_000, "the slow check did not hold the turn");
    assert.equal(events.filter((event) => event.kind === "review_suggestion").length, 0, "an aborted check speaks nothing");
    assert.equal(JSON.stringify(agent.transcript.get()).includes("<advice>"), false, "no advice entered the transcript");
    const checks = events.filter((event) => event.kind === "review_check");
    assert.equal(checks.length, 2, "the aborted periodic check and the final check are both recorded");
    assert.equal(checks[0]!.data.kind, "periodic");
    assert.equal(checks[0]!.data.outcome, "aborted");
    assert.equal(checks[1]!.data.kind, "final");
    assert.equal(checks[1]!.data.outcome, "clear");
    assert.ok(stub.hits.length >= 1);
  } finally {
    gate.resolve({ content: "HIT: ignored_advice\nNever injected." });
    await stub.close();
    cleanup(root);
  }
});

test("W5: stopping while the final check is out leaves no advice in the conversation", async () => {
  // The final check answers with a hit, and the person stops the turn as the answer is on its way.
  // Whichever side of the answer the stop lands on, nothing is written from the stop on: before
  // it, the check is aborted and its advice never enters; after it, the advice was applied before
  // the stop and the turn ends as interrupted. In practice the stop lands first: the answer has
  // to travel back and be read, and the turn yields until it is.
  const root = tmp("nexon-advisor-stop-race-");
  const home = path.join(root, "home");
  const work = tempWork(root);
  const answered = deferred<void>();
  const stub = await reviewerServer((_hit, index) => {
    if (index === 0) return { content: "CLEAR" };
    // The final check answers at once; the stop is asked for once its answer is on its way.
    setImmediate(() => answered.resolve());
    return { content: "HIT: answer_mismatch\nThe reply claims something the work did not do." };
  });
  configureReviewer(home, stub.url);
  saveSettings({ review_every_steps: 1 }, home);
  let calls = 0;
  const main: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) return reply("working", goalCall("g1"));
      return reply("done");
    },
  };
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const agent = new Agent({
    sessionDir: path.join(root, "session"),
    task: "do work",
    provider: main,
    home,
    configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0, maxTurns: 10 } as Partial<Config>,
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  const transcriptWhenStopped = { text: "" };
  try {
    const running = agent.run();
    await answered.promise;
    agent.interrupt();
    transcriptWhenStopped.text = JSON.stringify(agent.transcript.get());
    const result = await running;
    // Whatever the order turned out to be, the turn ends as interrupted, nothing speaks after the
    // stop, and the conversation is not written to from the stop on.
    assert.equal(result.status, "interrupted");
    assert.equal(events.filter((event) => event.kind === "review_suggestion").length, 0, "a stopped turn speaks nothing");
    const finals = events.filter((event) => event.kind === "review_check" && event.data.kind === "final");
    assert.equal(finals.length, 1, "the final check is recorded either way");
    const injectedBeforeStop = transcriptWhenStopped.text.includes("<advice>");
    const after = JSON.stringify(agent.transcript.get());
    if (!injectedBeforeStop) {
      assert.equal(finals[0]!.data.outcome, "aborted", "stopped before the answer: the check is aborted");
      assert.equal(after.includes("<advice>"), false, "and its advice is never injected");
    } else {
      assert.equal(finals[0]!.data.outcome, "hit", "stopped after the answer: the advice was applied first");
    }
    // And in neither case does the stop leave a later write behind.
    assert.equal(after.includes("The reply claims something"), injectedBeforeStop);
  } finally {
    await stub.close();
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// The final check alone: no periodic check unless the person asks for one
// ---------------------------------------------------------------------------

test("advisor: by default the advisor checks only before the final reply, with no periodic checks", async () => {
  // A turn of many tool rounds. With nothing saved, the reviewer is asked once, for the final reply:
  // what a periodic check costs on every interval was most of the waiting the person saw, and the
  // final check reads the same conversation and finds the same things.
  const root = tmp("nexon-advisor-default-");
  const home = path.join(root, "home");
  const work = tempWork(root);
  const stub = await reviewerServer(() => ({ content: "CLEAR" }));
  configureReviewer(home, stub.url);
  let calls = 0;
  // Thirty tool rounds: well past what the old default of one check every ten rounds would have
  // asked for, so a periodic check that still ran could not hide behind a turn too short to reach it.
  const rounds = 30;
  const main: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls <= rounds) return reply("working", goalCall(`g${calls}`));
      return reply("done");
    },
  };
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const agent = new Agent({
    sessionDir: path.join(root, "session"),
    task: "do a long job",
    provider: main,
    home,
    configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0, maxTurns: 80 } as Partial<Config>,
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  try {
    const result = await agent.run();
    assert.equal(result.status, "done", result.reply);
    assert.equal(calls, rounds + 1, "the turn really ran its thirty tool rounds");
    const checks = events.filter((event) => event.kind === "review_check");
    assert.equal(stub.hits.length, 1, `the reviewer was asked once in a turn of ${rounds} tool rounds, not ${stub.hits.length} times`);
    assert.deepEqual(checks.map((event) => event.data.kind), ["final"], "and it was the final check: no periodic check ran");
  } finally {
    await stub.close();
    cleanup(root);
  }
});

test("advisor: a saved interval brings the periodic checks back", async () => {
  const root = tmp("nexon-advisor-interval-");
  const home = path.join(root, "home");
  const work = tempWork(root);
  const stub = await reviewerServer((_hit, index) => ({ content: index === 0 ? "HIT: going_in_circles\nYou already read this file." : "CLEAR" }));
  configureReviewer(home, stub.url);
  saveSettings({ review_every_steps: 2 }, home);
  let calls = 0;
  const main: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls <= 6) return reply("working", goalCall(`g${calls}`));
      return reply("done");
    },
  };
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const agent = new Agent({
    sessionDir: path.join(root, "session"),
    task: "do a long job",
    provider: main,
    home,
    configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0, maxTurns: 40 } as Partial<Config>,
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  try {
    const result = await agent.run();
    assert.equal(result.status, "done", result.reply);
    const checks = events.filter((event) => event.kind === "review_check");
    assert.ok(checks.some((event) => event.data.kind === "periodic"), "a periodic check ran");
    assert.ok(checks.some((event) => event.data.kind === "final"), "and the final one");
  } finally {
    await stub.close();
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// W6: review_timeout_s bounds the final check
// ---------------------------------------------------------------------------

test("W6: the final check gives up after review_timeout_s and the reply is delivered", async () => {
  const root = tmp("nexon-advisor-timeout-");
  const home = path.join(root, "home");
  const work = tempWork(root);
  const stub = await reviewerServer(() => new Promise<StubStep>(() => { /* hangs until the client gives up */ }));
  configureReviewer(home, stub.url);
  saveSettings({ review_timeout_s: 10 }, home);
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const main: Provider = { async chat() { return reply("Delivered anyway."); } };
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
    assert.ok(took >= 9_500 && took < 20_000, `the final check waited its configured limit (${took}ms)`);
    const suggestion = events.find((event) => event.kind === "review_suggestion");
    assert.ok(suggestion, "the timeout is reported");
    assert.equal(suggestion.data.failure, "timeout");
    assert.ok(typeof suggestion.data.durationMs === "number" && Number(suggestion.data.durationMs) >= 9_500);
    const check = events.find((event) => event.kind === "review_check");
    assert.ok(check);
    assert.equal(check.data.kind, "final");
    assert.equal(check.data.outcome, "timeout");
  } finally {
    await stub.close();
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// W7: backoff after a failed periodic check
// ---------------------------------------------------------------------------

test("W7: a failed periodic check doubles the next interval and a clear check restores it", async () => {
  const root = tmp("nexon-advisor-backoff-");
  const home = path.join(root, "home");
  const work = tempWork(root);
  const stub = await reviewerServer((_hit, index) => {
    if (index === 0) return { status: 400, errorMessage: "upstream boom sk-secret-1234567890" };
    return { content: "CLEAR" };
  });
  configureReviewer(home, stub.url);
  saveSettings({ review_every_steps: 2 }, home);
  let mainCalls = 0;
  const hitMainCalls: number[] = [];
  const main: Provider = {
    async chat(): Promise<ModelReply> {
      mainCalls += 1;
      if (mainCalls <= 8) return reply("working", goalCall(`g${mainCalls}`));
      return reply("done");
    },
  };
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const agent = new Agent({
    sessionDir: path.join(root, "session"),
    task: "do work",
    provider: main,
    home,
    configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0, maxTurns: 20 } as Partial<Config>,
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  try {
    // Record which working-model call was in progress when each reviewer request arrived.
    const originalPush = stub.hits.push.bind(stub.hits);
    stub.hits.push = (hit: ReviewHit): number => {
      hitMainCalls.push(mainCalls);
      return originalPush(hit);
    };
    const result = await agent.run();
    assert.equal(result.status, "done");
    // review_every_steps=2: check after call 2 (fails, backoff x2), next due 4 rounds later (call 6),
    // success restores x1, next due 2 rounds later (call 8), final check after call 9.
    assert.deepEqual(hitMainCalls, [2, 6, 8, 9], `periodic checks at doubled then restored intervals: ${JSON.stringify(hitMainCalls)}`);
    const checks = events.filter((event) => event.kind === "review_check");
    assert.deepEqual(checks.map((event) => event.data.outcome), ["model_unavailable", "clear", "clear", "clear"]);
    const suggestions = events.filter((event) => event.kind === "review_suggestion");
    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0]!.data.failure, "model_unavailable");
    assert.equal(suggestions[0]!.data.text, "The advisor model could not be reached; the turn continued without it.");
    const detail = String(suggestions[0]!.data.detail ?? "");
    assert.match(detail, /boom/);
    assert.equal(detail.includes("sk-secret"), false, "the diagnostic detail redacts key-shaped tokens");
    assert.equal(detail.includes("\n"), false, "the detail is a single line");
    assert.ok(detail.length <= 500);
  } finally {
    await stub.close();
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// W8: diagnostics and the page contract
// ---------------------------------------------------------------------------

test("W8: the controller forwards advisor status events, keeps review_check in history and enriches failures", async () => {
  const root = tmp("nexon-advisor-controller-");
  const home = path.join(root, "home");
  const work = tempWork(root);
  trustFolder(work, home);
  const gate = deferred<StubStep>();
  const stub = await reviewerServer(async (hit, index) => {
    if (index === 0) return gate.promise;
    return { content: "CLEAR" };
  });
  configureReviewer(home, stub.url);
  saveSettings({ review_every_steps: 1 }, home);
  let calls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
      calls += 1;
      if (calls === 1) return reply("working", goalCall("g1"));
      return reply("done");
    },
  };
  const store = new SessionStore(home);
  const record = store.create(work);
  const controller = new SessionController({ id: record.id, cwd: work, store, provider });
  const events: UiEvent[] = [];
  const unsubscribe = controller.subscribe((event) => events.push(event));
  try {
    const idle = new Promise<void>((resolve) => {
      const off = controller.subscribe((event) => { if (event.type === "idle") { off(); resolve(); } });
    });
    assert.equal(controller.send("go").result, "sent");
    await waitFor(() => stub.hits.length >= 1, "the periodic review request");
    const midState = controller.state();
    assert.deepEqual(midState.advisor_check, { kind: "periodic" }, "state() reports the running check");
    gate.resolve({ status: 400, errorMessage: "gateway said no sk-secret-1234567890" });
    await idle;
    assert.equal(controller.state().advisor_check, null, "the status clears once the check ended");
    assert.ok(events.some((event) => event.type === "advisor_check_start" && event.kind === "periodic"));
    assert.ok(events.some((event) => event.type === "advisor_check_end" && event.kind === "periodic"));
    const history = controller.history();
    const checks = history.filter((event) => event.type === "review_check");
    assert.equal(checks.length, 2, "the periodic failure and the final clear check are both kept");
    assert.equal(checks[0]!.outcome, "model_unavailable");
    assert.equal(checks[0]!.model, "review-model");
    const suggestion = history.find((event) => event.type === "review_suggestion");
    assert.ok(suggestion, "the failure is in the record");
    assert.equal(suggestion!.failure, "model_unavailable");
    assert.equal(typeof suggestion!.durationMs, "number");
    const detail = String(suggestion!.detail ?? "");
    assert.match(detail, /gateway said no/);
    assert.equal(detail.includes("sk-secret"), false);
    assert.equal(detail.includes("\n"), false);
    assert.ok(detail.length <= 500);
    assert.equal(history.some((event) => event.type === "advisor_check_start"), false, "status events are not history");
  } finally {
    unsubscribe();
    controller.close();
    gate.resolve({ content: "CLEAR" });
    await stub.close();
    cleanup(root);
  }
});

test("W8: a failure line keeps its category and loses every shape a key can take", () => {
  // An upstream error quotes the key it refused with no name to find it by: bare in a sentence,
  // in a query parameter, in a path segment. What the line is kept for is what went wrong, and
  // that is what has to survive. Every "key" here is one repeated character, a placeholder.
  const key = "a".repeat(32);
  const long = "b".repeat(40);
  const cases: Array<[string, RegExp, string]> = [
    [`401 Incorrect API key provided: ${key}`, /^401 Incorrect API key provided: \[redacted\]$/, "a key quoted bare"],
    [`token ${long} is expired`, /^token \[redacted\] is expired$/, "a key after the word token"],
    [`https://gateway.example/v1/chat/completions?credential=${long} returned 403`, /^https:\/\/gateway\.example\/… returned 403$/, "a key in a query parameter"],
    [`Post https://gw.example/v1/${long}/messages: dial tcp: i/o timeout`, /^Post https:\/\/gw\.example\/… dial tcp: i\/o timeout$/, "a key in a path segment"],
    ["429 Rate limit reached for model some-model: requests per minute exceeded", /^429 Rate limit reached for model some-model: requests per minute exceeded$/, "a rate limit, with its model"],
    ['404 model "some-model-name" is not found', /^404 model "some-model-name" is not found$/, "an unknown model, with its name"],
    ["Request body too large: 250000 tokens > 200000 limit", /^Request body too large: 250000 tokens > 200000 limit$/, "a size limit, with its numbers"],
    ["upstream request failed: 502 Bad Gateway", /^upstream request failed: 502 Bad Gateway$/, "a gateway failure"],
    [`Bearer ${long}`, /^Bearer \[redacted\]$/, "a bearer token, as before"],
    ["", /^$/, "nothing"],
  ];
  for (const [line, expected, label] of cases) {
    assert.match(stripUnmarkedSecrets(line), expected, label);
  }
  // Short words and ids are not keys: a model's name, a request id, a version.
  assert.equal(stripUnmarkedSecrets("model glm-5.4 request req_12345abcd version 2026-12-26"), "model glm-5.4 request req_12345abcd version 2026-12-26");
  // An address that does not parse is taken off whole rather than left in the line or thrown on.
  assert.equal(stripUnmarkedSecrets("reached http://[broken/?x=1 then failed"), "reached [address] then failed");
});

// ---------------------------------------------------------------------------
// W9: reviewer effort, screenshots and timeout apply to the reviewer only
// ---------------------------------------------------------------------------

test("W9: review_effort is sent on the reviewer request independently from the working model", async () => {
  const root = tmp("nexon-advisor-effort-");
  const home = path.join(root, "home");
  const work = tempWork(root);
  const stub = await reviewerServer(() => ({ content: "CLEAR" }));
  configureReviewer(home, stub.url, [{ id: "review-model", efforts: ["low", "medium", "high"] }]);
  const run = async (session: string, reviewEffort: string | null | undefined, workingEffort?: string): Promise<Record<string, unknown>> => {
    const settings: Record<string, unknown> = {};
    if (reviewEffort !== undefined) settings.review_effort = reviewEffort;
    else saveSettings({ review_effort: null }, home);
    if (reviewEffort !== undefined) saveSettings(settings, home);
    const before = stub.hits.length;
    const agent = new Agent({
      sessionDir: path.join(root, session),
      task: "do work",
      provider: { async chat() { return reply("done"); } },
      home,
      configOverride: {
        workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0,
        ...(workingEffort ? { reasoningEffort: workingEffort } : {}),
      } as Partial<Config>,
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(stub.hits.length, before + 1, "one final check");
    return stub.hits[stub.hits.length - 1]!.body;
  };
  try {
    const defaultBody = await run("s-default", undefined, "high");
    assert.equal(defaultBody.reasoning_effort, "low", "default is low, not the working session's high");
    const highBody = await run("s-high", "high", "low");
    assert.equal(highBody.reasoning_effort, "high");
    const emptyBody = await run("s-empty", "");
    assert.equal(Object.hasOwn(emptyBody, "reasoning_effort"), false, "an empty choice sends the model's own default");
    const offBody = await run("s-off", "off");
    assert.equal(offBody.reasoning_effort, "none", "off maps to the reasoning-off wire value");
  } finally {
    await stub.close();
    cleanup(root);
  }
});

test("W9: an effort the reviewer model's entry does not declare is not sent and is noted in review_check", async () => {
  const root = tmp("nexon-advisor-effort-skip-");
  const home = path.join(root, "home");
  const work = tempWork(root);
  const stub = await reviewerServer(() => ({ content: "CLEAR" }));
  configureReviewer(home, stub.url, [{ id: "review-model", efforts: ["low"] }]);
  saveSettings({ review_effort: "high" }, home);
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const agent = new Agent({
    sessionDir: path.join(root, "session"),
    task: "do work",
    provider: { async chat() { return reply("done"); } },
    home,
    configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0 } as Partial<Config>,
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  try {
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(Object.hasOwn(stub.hits[0]!.body, "reasoning_effort"), false, "an undeclared level is not sent");
    const check = events.find((event) => event.kind === "review_check");
    assert.ok(check);
    assert.equal(check.data.effortSkipped, true);
  } finally {
    await stub.close();
    cleanup(root);
  }
});

test("W9: review_images is off by default and attaches screenshots only when on and the model takes images", async () => {
  const root = tmp("nexon-advisor-images-");
  const home = path.join(root, "home");
  const work = tempWork(root);
  const stub = await reviewerServer(() => ({ content: "CLEAR" }));
  configureReviewer(home, stub.url, [{ id: "review-model", inputs: ["text", "image"] }]);
  const runWithImage = async (session: string): Promise<Record<string, unknown>> => {
    const agent = new Agent({
      sessionDir: path.join(root, session),
      task: "do work",
      provider: { async chat() { return reply("done"); } },
      home,
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0 } as Partial<Config>,
    });
    const items = agent.transcript.get();
    agent.transcript.replaceAll([
      items[0]!,
      {
        role: "user",
        content: [
          { type: "text", text: "look at this screenshot" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
    ]);
    const result = await agent.run();
    assert.equal(result.status, "done");
    return stub.hits[stub.hits.length - 1]!.body;
  };
  try {
    const offBody = await runWithImage("s-off");
    const offUser = ((offBody.messages as ChatMessage[]) ?? [])[1];
    assert.equal(typeof offUser?.content, "string", "default review_images=false sends no image parts");
    saveSettings({ review_images: true }, home);
    const onBody = await runWithImage("s-on");
    const onUser = ((onBody.messages as ChatMessage[]) ?? [])[1];
    assert.ok(Array.isArray(onUser?.content), "review_images=true attaches the screenshot when the model takes images");
    assert.ok((onUser?.content as Array<{ type?: string }>).some((part) => part.type === "image_url"));
  } finally {
    await stub.close();
    cleanup(root);
  }
});
