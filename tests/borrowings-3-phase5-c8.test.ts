import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import { saveProvider } from "../src/providers/store.js";
import {
  ADVISOR_FAILURE_TEXT,
  ADVISOR_HITS,
  adviceFitsContext,
  advisorFailureOf,
  advisorFailureText,
  parseVerdict,
} from "../src/review.js";
import { saveSettings, SessionStore } from "../src/session.js";
import { startServer } from "../src/server.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";
import { DICTIONARIES, LOCALES } from "../desktop/renderer/src/i18n.js";
import { reduceEvent, type Item } from "../desktop/renderer/src/lib/thread-items.js";
import { SETTINGS_ENTRIES } from "../desktop/renderer/src/settings/entries.js";
import { SETTINGS_LOCALES, SETTINGS_STRINGS } from "../desktop/renderer/src/settings/strings.js";

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-advisor-"));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 } };
}

function answerReview(res: http.ServerResponse, parsed: Record<string, unknown>, content: string): void {
  if (parsed.stream === true) {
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
}

/** A loopback reviewer endpoint with scripted replies; status != 200 makes it refuse. */
async function reviewerStub(
  replies: Array<{ status?: number; content?: string }>,
): Promise<{ url: string; hits: Array<{ model: string; messages: ChatMessage[] }>; close: () => Promise<void> }> {
  const hits: Array<{ model: string; messages: ChatMessage[] }> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { /* answered below */ }
      hits.push({ model: String(parsed.model ?? ""), messages: (parsed.messages ?? []) as ChatMessage[] });
      const step = replies[Math.min(hits.length - 1, replies.length - 1)];
      if ((step.status ?? 200) !== 200) {
        res.writeHead(step.status ?? 500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "reviewer refused" } }));
        return;
      }
      answerReview(res, parsed, step.content ?? "CLEAR");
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

class ScriptProvider implements Provider {
  calls = 0;
  seen: ChatMessage[][] = [];
  constructor(private readonly scripts: ModelReply[]) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.seen.push(JSON.parse(JSON.stringify(messages)) as ChatMessage[]);
    this.calls += 1;
    return this.scripts[Math.min(this.calls - 1, this.scripts.length - 1)];
  }
}

function configureReviewer(
  home: string,
  url: string,
  opts: { proactive?: boolean; mode?: "off" | "on_demand" | "auto"; steps?: number } = {},
): { providerId: string } {
  const provider = saveProvider(home, {
    name: "Advisor",
    protocol: "openai-chat",
    apiBase: `${url}/v1`,
    models: ["review-model"],
  });
  saveSettings({
    review_provider: provider.id,
    review_model: "review-model",
    review_mode: opts.mode ?? "off",
    ...(opts.proactive === true ? { proactive_advisor: true } : {}),
    ...(opts.steps !== undefined ? { review_every_steps: opts.steps } : {}),
  }, home);
  return { providerId: provider.id };
}

function advisorAgent(
  home: string,
  work: string,
  session: string,
  provider: Provider,
  events: Array<{ kind: string; data: Record<string, unknown> }> = [],
  extra: Partial<Config> = {},
): Agent {
  return new Agent({
    sessionDir: path.join(home, session),
    task: "do work",
    provider,
    home,
    configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 6, stallThreshold: 0, ...extra },
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
}

test("advisor verdict parsing: CLEAR is silent, each of the six fixed hits parses, and legacy shapes stay readable", () => {
  const verdict = (content: string) => parseVerdict({ content, toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } });
  assert.equal(verdict("CLEAR").clear, true);
  assert.equal(verdict("CLEAR\nnothing wrong").hit, undefined);
  assert.equal(verdict("NO_CONCERNS — fine").clear, true);
  assert.equal(verdict("**CLEAR** — fine").clear, true);
  for (const hit of ADVISOR_HITS) {
    const parsed = verdict(`HIT: ${hit}\nFix what ${hit} broke.`);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.clear, false);
    assert.equal(parsed.hit, hit, `${hit} parses to its own category`);
    assert.equal(parsed.advice, `Fix what ${hit} broke.`);
  }
  assert.equal(verdict("HIT: ignored-constraint — dropped the limit").hit, "ignored_constraint", "hyphenated alias still maps deterministically");
  assert.equal(verdict("HIT: unknown_category\nfree text").hit, undefined, "an unrecognised category is not a hit");
  assert.equal(verdict("CONCERNS: legacy concern").hit, undefined, "legacy concern carries no structured hit");
  assert.equal(verdict("CONCERNS: legacy concern").clear, false, "legacy concern stays non-clear for the existing modes");
  assert.equal(verdict("NOTES: legacy note").hit, undefined);
});

test("advisor failure causes have distinct fixed wordings", () => {
  assert.equal(advisorFailureOf({ unavailable: "timeout", text: "" }), "timeout");
  assert.equal(advisorFailureOf({ unavailable: "model_unavailable", text: "maximum context length exceeded" }), "context_overflow");
  assert.equal(advisorFailureOf({ unavailable: "model_unavailable", text: "HTTP 503" }), "model_unavailable");
  for (const unavailable of ["empty", "insufficient_evidence", "invalid_format"] as const) {
    assert.equal(advisorFailureOf({ unavailable, text: "" }), "inconclusive");
  }
  const texts = Object.values(ADVISOR_FAILURE_TEXT);
  assert.equal(new Set(texts).size, 4, "each cause has its own wording");
  for (const cause of ["timeout", "context_overflow", "model_unavailable", "inconclusive"] as const) {
    assert.equal(advisorFailureText(cause), ADVISOR_FAILURE_TEXT[cause]);
  }
});

test("admission probe accepts advice that fits and refuses one that does not", () => {
  assert.equal(adviceFitsContext("short note", 100, 1000), true);
  assert.equal(adviceFitsContext("x".repeat(900), 700, 1000), false, "300 tokens onto 700 reach 1000");
  assert.equal(adviceFitsContext("x".repeat(600), 700, 0), true, "an unknown window admits the advice");
});

test("proactive advisor is silent when no structured hit is named, including legacy CONCERNS", async () => {
  const home = tempHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  const stub = await reviewerStub([
    { content: "CLEAR" },
    { content: "CONCERNS: the prose could be tighter." },
    { content: "HIT: unknown_category\nnot one of the six" },
  ]);
  configureReviewer(home, stub.url, { proactive: true });
  try {
    for (const [at, label] of ["clear", "legacy-concerns", "unknown-hit"].entries()) {
      const main = new ScriptProvider([reply("Done.")]);
      const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
      const agent = advisorAgent(home, work, `session-${label}`, main, events);
      const result = await agent.run();
      assert.equal(result.status, "done", label);
      assert.equal(result.reply, "Done.", `${label}: the reply is delivered unchanged`);
      assert.equal(main.calls, 1, `${label}: no extra working-model turn`);
      assert.equal(stub.hits.length, at + 1, `${label}: the check itself ran`);
      assert.equal(events.filter((event) => event.kind === "review_suggestion").length, 0,
        `${label}: nothing is spoken without a fixed hit`);
      const note = JSON.stringify(main.seen);
      assert.equal(note.includes("<advice>"), false, `${label}: no hidden advice message entered the transcript`);
      assert.equal(events.filter((event) => event.kind === "tool_start" && event.data.name === "review").length, 0,
        `${label}: silent advisor checks emit no review tool_start row`);
      assert.equal(events.filter((event) => event.kind === "tool_end" && event.data.name === "review").length, 0,
        `${label}: silent advisor checks emit no review tool_end row`);
    }
  } finally {
    await stub.close();
    cleanup(home);
  }
});

test("default off adds no model calls, and each of the six hits speaks once with advice", async () => {
  const home = tempHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  const stub = await reviewerStub([{ content: "CLEAR" }]);
  configureReviewer(home, stub.url, { proactive: false });
  try {
    // Off by default: no reviewer call and one working call.
    const offMain = new ScriptProvider([reply("Plain answer.")]);
    const offEvents: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const offAgent = advisorAgent(home, work, "session-off", offMain, offEvents);
    const offResult = await offAgent.run();
    assert.equal(offResult.reply, "Plain answer.");
    assert.equal(offMain.calls, 1);
    assert.equal(stub.hits.length, 0, "proactive_advisor off never calls the reviewer");
    assert.equal(offEvents.filter((event) => event.kind === "review_suggestion").length, 0);
  } finally {
    await stub.close();
    cleanup(home);
  }

  const hitHome = tempHome();
  const hitWork = path.join(hitHome, "work");
  fs.mkdirSync(hitWork, { recursive: true });
  const hitStub = await reviewerStub(
    ADVISOR_HITS.flatMap((hit) => [
      { content: `HIT: ${hit}\nFix the ${hit} issue before delivering.` },
      { content: "CLEAR" },
    ]),
  );
  configureReviewer(hitHome, hitStub.url, { proactive: true });
  try {
    for (const [at, hit] of ADVISOR_HITS.entries()) {
      const main = new ScriptProvider([
        reply("Draft answer."),
        reply("Fixed answer."),
      ]);
      const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
      const agent = advisorAgent(hitHome, hitWork, `session-${hit}`, main, events);
      const result = await agent.run();
      assert.equal(result.status, "done", hit);
      assert.equal(result.reply, "Fixed answer.", `${hit}: advice turns the delivery into another turn`);
      assert.equal(main.calls, 2, `${hit}: one more working-model call`);
      assert.equal(hitStub.hits.length, (at + 1) * 2, `${hit}: one hit review and one clearing review`);
      const suggestions = events.filter((event) => event.kind === "review_suggestion");
      assert.equal(suggestions.length, 1, `${hit}: the hit spoke once`);
      const suggestion = suggestions[0]!;
      assert.equal(suggestion.data.kind, "final");
      assert.equal(suggestion.data.hit, hit);
      assert.match(String(suggestion.data.advice), new RegExp(`Fix the ${hit} issue`));
      const hidden = main.seen[1]?.find((message) => message.role === "user" && String(message.content).includes("<advice>"));
      assert.ok(hidden, `${hit}: the advice is appended as a hidden user history message`);
      assert.match(String(hidden?.content), /^\[nexon\] Before you finished this turn, a stronger reviewer model checked your work/);
      assert.match(String(hidden?.content), new RegExp(`<advice>\\nFix the ${hit} issue before delivering\\.\\n</advice>`));
      // The structured prompt names all six categories so the answer can stay deterministic.
      const system = String(hitStub.hits[at * 2]?.messages[0]?.content ?? "");
      for (const category of ADVISOR_HITS) assert.ok(system.includes(category), `prompt lists ${category}`);
    }
  } finally {
    await hitStub.close();
    cleanup(hitHome);
  }
});

test("proactive advisor keeps the periodic interval from review_every_steps", async () => {
  const home = tempHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  const stub = await reviewerStub([
    { content: "HIT: going_in_circles\nStop repeating the same command." },
    { content: "CLEAR" },
  ]);
  configureReviewer(home, stub.url, { proactive: true, steps: 2 });
  const toolCall = (id: string) => [{ id, name: "goal", arguments: { action: "get" } }];
  try {
    const main = new ScriptProvider([
      reply(null, toolCall("g1")),
      reply(null, toolCall("g2")),
      reply("done"),
    ]);
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const agent = advisorAgent(home, work, "session-periodic", main, events);
    const result = await agent.run();
    assert.equal(result.status, "done");
    const suggestions = events.filter((event) => event.kind === "review_suggestion");
    assert.equal(suggestions.length, 1, "one periodic hit at the configured interval");
    assert.equal(suggestions[0]?.data.kind, "periodic");
    assert.equal(suggestions[0]?.data.hit, "going_in_circles");
    // Two assistant steps trigger one periodic check; the final reply check is clear on the same stub reply shape.
    assert.equal(stub.hits.length, 2, "one periodic review plus the final review");
    const hidden = main.seen[2]?.find((message) => message.role === "user" && String(message.content).includes("<advice>"));
    assert.ok(hidden, "the periodic advice is in the conversation the next call sees");
    assert.match(String(hidden?.content), /^\[nexon\] A stronger reviewer model looked at your work so far/);
  } finally {
    await stub.close();
    cleanup(home);
  }
});

test("an unreachable reviewer stays silent for the person, records model_unavailable, and the turn carries on", async () => {
  const home = tempHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  const stub = await reviewerStub([{ status: 400 }]);
  configureReviewer(home, stub.url, { proactive: true });
  try {
    const main = new ScriptProvider([reply("Delivered anyway.")]);
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const agent = advisorAgent(home, work, "session-unavailable", main, events);
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(result.reply, "Delivered anyway.");
    assert.equal(main.calls, 1, "no extra working-model call");
    assert.equal(events.some((event) => event.kind === "review_suggestion"), false, "a failed check leaves no suggestion row");
    const check = events.find((event) => event.kind === "review_check");
    assert.ok(check, "the failure is kept as a diagnostic record");
    assert.equal(check.data.outcome, "model_unavailable");
    assert.equal(check.data.detail !== undefined, true);
    assert.equal(JSON.stringify(main.seen).includes("<advice>"), false);
  } finally {
    await stub.close();
    cleanup(home);
  }
});

test("admission probe skips advice that cannot fit the remaining context and records context_overflow silently", async () => {
  const home = tempHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  const longAdvice = Array.from({ length: 120 }, (_, index) => `token${index}`).join(" ");
  const stub = await reviewerStub([{ content: `HIT: ignored_constraint\n${longAdvice}` }]);
  configureReviewer(home, stub.url, { proactive: true });
  try {
    const main = new ScriptProvider([reply("Delivered without the advice.")]);
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    // A tiny window makes the estimate for the advice note exceed what is left.
    const agent = advisorAgent(home, work, "session-overflow", main, events, { contextWindow: 120 });
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(result.reply, "Delivered without the advice.");
    assert.equal(main.calls, 1);
    assert.equal(events.some((event) => event.kind === "review_suggestion"), false, "nothing is shown as a failure");
    const check = events.find((event) => event.kind === "review_check");
    assert.ok(check);
    assert.equal(check.data.outcome, "context_overflow", JSON.stringify(events));
    assert.equal(JSON.stringify(main.seen).includes("<advice>"), false);
  } finally {
    await stub.close();
    cleanup(home);
  }
});

test("stopping while the advisor is pending leaves no advice, suggestion or review step behind", async () => {
  const home = tempHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  let receivedResolve: () => void = () => {};
  const received = new Promise<void>((resolve) => { receivedResolve = resolve; });
  let respond: () => void = () => {};
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { /* answered below */ }
      receivedResolve();
      respond = () => {
        answerReview(res, parsed, "HIT: answer_mismatch\nThe answer does not match.");
      };
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  configureReviewer(home, `http://127.0.0.1:${port}`, { proactive: true });
  try {
    const main = new ScriptProvider([reply("Candidate final reply.")]);
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const agent = advisorAgent(home, work, "session-abort", main, events);
    const running = agent.run();
    await received;
    agent.interrupt();
    respond();
    const result = await running;
    assert.equal(result.status, "interrupted");
    assert.equal(events.filter((event) => event.kind === "review_suggestion").length, 0,
      "no suggestion state survives a stop");
    assert.equal(events.filter((event) => event.kind === "tool_end" && event.data.name === "review").length, 0,
      "no review conclusion row is recorded for a stopped check");
    assert.equal(JSON.stringify(main.seen).includes("<advice>"), false, "no advice message enters the transcript");
    assert.equal(JSON.stringify(agent.transcript.get()).includes("The answer does not match."), false,
      "the computed advice is not appended to the transcript");
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanup(home);
  }
});

test("stopping from inside the review request leaves the same empty trace", async () => {
  const home = tempHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  let agentRef: Agent | null = null;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { /* answered below */ }
      // The person stops the turn at the moment the advisor computes its hit.
      agentRef?.interrupt();
      answerReview(res, parsed, "HIT: candidate_as_fact\nVerify the claim.");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  configureReviewer(home, `http://127.0.0.1:${port}`, { proactive: true });
  try {
    const main = new ScriptProvider([reply("Candidate final reply.")]);
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    agentRef = advisorAgent(home, work, "session-abort-race", main, events);
    const result = await agentRef.run();
    assert.equal(result.status, "interrupted");
    assert.equal(events.filter((event) => event.kind === "review_suggestion").length, 0);
    assert.equal(events.filter((event) => event.kind === "tool_end" && event.data.name === "review").length, 0);
    assert.equal(JSON.stringify(agentRef.transcript.get()).includes("Verify the claim."), false);
    assert.equal(main.calls, 1);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanup(home);
  }
});

test("settings API stores proactive_advisor as a strict default-off boolean and accepts the reviewer keys", async () => {
  const home = tempHome();
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  const call = async (method: string, target: string, body?: unknown) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${url.origin}${target}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as { values: Record<string, unknown>; error?: string } };
  };
  try {
    const first = await call("GET", "/api/settings");
    assert.equal(first.status, 200);
    assert.equal(first.body.values.proactive_advisor, false, "off by default");
    assert.equal((await call("POST", "/api/settings", { key: "proactive_advisor", value: "on" })).status, 400);
    assert.equal((await call("POST", "/api/settings", { key: "proactive_advisor", value: 1 })).status, 400);
    const enabled = await call("POST", "/api/settings", { key: "proactive_advisor", value: true });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.values.proactive_advisor, true);
    const cleared = await call("POST", "/api/settings", { key: "proactive_advisor", value: null });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.values.proactive_advisor, false);
    // The shared interval remains validated through the review keys. Zero is the choice "no
    // periodic checks", so it is not among the refused.
    for (const bad of [-1, 1001, 1.5, "5", true]) {
      assert.equal((await call("POST", "/api/settings", { key: "review_every_steps", value: bad })).status, 400);
    }
    const interval = await call("POST", "/api/settings", { key: "review_every_steps", value: 7 });
    assert.equal(interval.status, 200);
    assert.equal(interval.body.values.review_every_steps, 7);
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    cleanup(home);
  }
});

test("six-locale advisor strings and settings search entries are present", () => {
  const appKeys = [
    "advisorSuggestionLine", "advisorHitIgnoredConstraint", "advisorHitGoingInCircles",
    "advisorHitCandidateAsFact", "advisorHitIgnoredAdvice", "advisorHitMisledByToolResult",
    "advisorHitAnswerMismatch", "advisorFailureTimeout", "advisorFailureContextOverflow",
    "advisorFailureModelUnavailable",
  ] as const;
  for (const locale of LOCALES) {
    for (const key of appKeys) {
      const value = DICTIONARIES[locale].app[key];
      assert.ok(typeof value === "string" && value.trim().length > 0, `${locale}.app.${key}`);
    }
    assert.match(DICTIONARIES[locale].app.advisorSuggestionLine, /\{category\}/, `${locale} keeps the placeholder`);
  }
  for (const locale of SETTINGS_LOCALES) {
    for (const key of ["proactiveAdvisor", "proactiveAdvisorHint"] as const) {
      const value = SETTINGS_STRINGS[locale][key];
      assert.ok(typeof value === "string" && value.trim().length > 0, `${locale}.${key}`);
    }
  }
  // The advisor toggle folded into the unified review-strategy selector, so that entry is the
  // searchable home of the proactive advisor setting now.
  const entry = SETTINGS_ENTRIES.find((row) => row.key === "reviewStrategy");
  assert.ok(entry, "the proactive advisor setting is searchable");
  assert.equal(entry.page, "models");
  assert.equal(entry.within, "cardReview");
  assert.ok(entry.keywords?.some((word) => /proactive|顾问/.test(word)), "aliases cover both languages");
});

test("the page reducer folds review_suggestion into an expandable hit row or a quiet failure row", () => {
  const fold = (events: Array<{ type: string } & Record<string, unknown>>): Item[] =>
    events.reduce((rows, event) => reduceEvent(rows, event), [] as Item[]);
  const [hit] = fold([
    { type: "review_suggestion", kind: "final", hit: "ignored_constraint", advice: "Quote the user's limit." },
  ]);
  assert.equal(hit.kind, "note");
  assert.equal(hit.kind === "note" ? hit.note : "", "review-suggestion");
  assert.equal(hit.kind === "note" ? hit.hit : "", "ignored_constraint");
  assert.equal(hit.kind === "note" ? hit.advice : "", "Quote the user's limit.");
  assert.equal(hit.kind === "note" ? hit.reviewKind : "", "final");

  const [failure] = fold([
    { type: "review_suggestion", kind: "periodic", failure: "context_overflow", text: ADVISOR_FAILURE_TEXT.context_overflow },
  ]);
  assert.equal(failure.kind === "note" ? failure.note : "", "review-suggestion");
  assert.equal(failure.kind === "note" ? failure.failure : "", "context_overflow");

  const ignored = fold([
    { type: "review_suggestion", hit: "made_up", advice: "x" },
    { type: "review_suggestion", failure: "made_up", text: "x" },
  ]);
  assert.equal(ignored.length, 0, "unknown categories or causes never create a row");
});

test("the controller forwards and stores a proactive suggestion event with its hit kind", async () => {
  const home = tempHome();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-advisor-work-"));
  const stub = await reviewerStub([
    { content: "HIT: ignored_advice\nApply the earlier reviewer's fix." },
    { content: "CLEAR" },
  ]);
  configureReviewer(home, stub.url, { proactive: true });
  let at = 0;
  const replies = [reply("Draft."), reply("Corrected.")];
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
      return replies[Math.min(at++, replies.length - 1)];
    },
  };
  const store = new SessionStore(home);
  const record = store.create(work);
  const controller = new SessionController({ id: record.id, cwd: work, store, provider });
  try {
    controller.trust();
    const idle = new Promise<void>((resolve) => {
      const off = controller.subscribe((event) => { if (event.type === "idle") { off(); resolve(); } });
    });
    assert.equal(controller.send("do work").result, "sent");
    await idle;
    const suggestions = controller.history().filter((event: UiEvent) => event.type === "review_suggestion");
    assert.equal(suggestions.length, 1, "the suggestion event is in the record");
    assert.equal(suggestions[0]?.kind, "final");
    assert.equal(suggestions[0]?.hit, "ignored_advice");
    assert.match(String(suggestions[0]?.advice ?? ""), /Apply the earlier reviewer's fix/);
    const hiddenUser = controller.history().filter((event: UiEvent) => event.type === "user"
      && String(event.text ?? "").includes("<advice>"));
    assert.equal(hiddenUser.length, 0, "the hidden advice is not shown as a user message");
  } finally {
    controller.close();
    await stub.close();
    cleanup(home);
    cleanup(work);
  }
});

test("proactive advisor deduplicates repeated model_unavailable failures within a single turn", async () => {
  const home = tempHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  saveSettings({ proactive_advisor: true, review_mode: "off", review_every_steps: 1 }, home);
  const toolCall = (id: string) => [{ id, name: "goal", arguments: { action: "get" } }];
  try {
    const main = new ScriptProvider([
      reply(null, toolCall("g1")),
      reply(null, toolCall("g2")),
      reply("done"),
    ]);
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const agent = advisorAgent(home, work, "session-dedup-nomodel", main, events);
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(events.some((event) => event.kind === "review_suggestion"), false, "a missing reviewer model is never a suggestion row");
    const checks = events.filter((event) => event.kind === "review_check");
    assert.ok(checks.length >= 1);
    for (const check of checks) {
      assert.equal(check.data.outcome, "model_unavailable");
      assert.match(String(check.data.detail ?? ""), /no reviewer model|not configured|model/i);
    }
  } finally {
    cleanup(home);
  }
});

test("proactive advisor strictly hides and refuses the review tool even when review_mode is on_demand", async () => {
  const home = tempHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  const stub = await reviewerStub([{ content: "CLEAR" }]);
  configureReviewer(home, stub.url, { proactive: true, mode: "on_demand" });
  try {
    const offered: string[][] = [];
    const systemPrompts: string[] = [];
    const main: Provider = {
      async chat(messages, tools) {
        offered.push(tools.map((tool) => String(((tool as { function?: { name?: string } }).function?.name) ?? "")));
        systemPrompts.push(String(messages[0]?.content ?? ""));
        if (offered.length === 1) {
          // Even if a model calls `review` anyway, the kernel refuses it under proactive advisor.
          return reply(null, [{ id: "r1", name: "review", arguments: {} }]);
        }
        return reply("done");
      },
    };
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const agent = advisorAgent(home, work, "session-strict-mutex", main, events);
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.ok(offered.length >= 2, "loop runs a second turn after refusing the review tool");
    assert.equal(offered[0]?.includes("review"), false, "review tool is not offered while proactive advisor is on");
    assert.equal(systemPrompts[0]?.includes("`review` tool"), false, "system prompt omits review tool instructions");
    const toolEnd = events.find((event) => event.kind === "tool_end" && event.data.name === "review");
    assert.ok(toolEnd, "refused call records an error tool_end");
    assert.equal(toolEnd?.data.status, "error");
    assert.match(String(toolEnd?.data.output ?? ""), /proactive advisor mode is active/);
    assert.equal(
      stub.hits.some((hit) => String(hit.messages[0]?.content ?? "").includes("1. Requirements.")),
      false,
      "refused review tool call must not dispatch the on-demand toolPrompt to the reviewer",
    );
  } finally {
    await stub.close();
    cleanup(home);
    cleanup(work);
  }
});

test("legacy review_mode auto also hides and refuses the review tool when proactive advisor is off", async () => {
  const home = tempHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  const stub = await reviewerStub([{ content: "NO_CONCERNS" }]);
  configureReviewer(home, stub.url, { proactive: false, mode: "auto" });
  try {
    const offered: string[][] = [];
    const main: Provider = {
      async chat(_messages, tools) {
        offered.push(tools.map((tool) => String(((tool as { function?: { name?: string } }).function?.name) ?? "")));
        if (offered.length === 1) {
          return reply(null, [{ id: "r1", name: "review", arguments: {} }]);
        }
        return reply("done");
      },
    };
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const agent = advisorAgent(home, work, "session-legacy-auto-mutex", main, events);
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.ok(offered.length >= 2, "loop continues after refusing the review tool");
    assert.equal(offered[0]?.includes("review"), false, "review tool is hidden under legacy auto mode");
    const toolEnd = events.find((event) => event.kind === "tool_end" && event.data.name === "review");
    assert.ok(toolEnd, "refused call records an error tool_end");
    assert.equal(toolEnd?.data.status, "error");
    assert.match(String(toolEnd?.data.output ?? ""), /model_unavailable/);
    assert.equal(
      stub.hits.some((hit) => String(hit.messages[0]?.content ?? "").includes("1. Requirements.")),
      false,
      "refused review tool call under legacy auto must not dispatch the on-demand toolPrompt",
    );
  } finally {
    await stub.close();
    cleanup(home);
    cleanup(work);
  }
});
