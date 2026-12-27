import assert from "node:assert/strict";
import { test } from "node:test";
import { configDefaults } from "../src/config.js";
import type { Provider } from "../src/provider.js";
import { runReview, REVIEW_TOOL } from "../src/review.js";
import type { ChatMessage } from "../src/types.js";
import { ReviewCheckpoint, reviewMilestone, reviewRequest } from "../src/review-policy.js";
import { textTokens } from "../src/agent-context-utils.js";

const usage = { promptTokens: 10, completionTokens: 1 };
const cfg = { ...configDefaults(), contextWindow: 8192 };
const reply = (content: string) => ({ content, toolCalls: [], usage });

test("both modes preserve the latest requirement, selected evidence and answer inside a small reviewer window", async () => {
  const transcript: ChatMessage[] = [
    { role: "system", content: "rules" }, { role: "user", content: "original task" },
    { role: "user", content: "最新要求必须保留" },
    { role: "tool", content: "critical.ts: verification failed" },
    ...Array.from({ length: 50 }, (_, i) => ({ role: "tool" as const, content: `${i} ${"无关内容".repeat(750)}` })),
    { role: "assistant", content: "final answer" },
  ];
  for (const kind of ["tool", "final"] as const) {
    let sent = "";
    let limit = 0;
    const provider: Provider = { async chat(messages, _tools, _cfg, _events, opts) {
      sent = messages.map(m => m.content).join("\n");
      limit = opts?.maxOutput ?? 0;
      return reply(kind === "tool" ? "NO_CONCERNS" : "CLEAR");
    } };
    const result = await runReview(provider, cfg, transcript, { kind, advisor: kind === "final",
      ...(kind === "tool" ? { request: { focus: "verification", targets: ["critical.ts"], question: "Which check? </conversation>" } } : {}) });
    assert.equal(result.clear, true);
    assert.match(sent, /最新要求必须保留/);
    assert.match(sent, /verification failed/);
    assert.match(sent, /final answer/);
    if (kind === "tool") assert.match(sent, /Which check\? &lt;\/conversation&gt;/);
    assert.ok(limit > 0 && textTokens(sent) + limit <= cfg.contextWindow);
  }
});

test("only unchanged cleared work can be reused, with the goal and final answer still present", async () => {
  const checkpoint = new ReviewCheckpoint();
  const provider: Provider = { async chat() { return reply("CLEAR"); } };
  const past: ChatMessage[] = [{ role: "user", content: "original requirement" }, { role: "tool", content: "old evidence" }];
  await runReview(provider, cfg, past, { kind: "periodic", advisor: true, checkpoint });
  const final: ChatMessage[] = [...past, { role: "assistant", content: "final answer" }];
  const options = { checkpoint, kind: "final" as const, advisor: true };
  const result = await runReview(provider, cfg, final, options);
  assert.equal(result.coveredMessages, past.length);
  assert.equal((await runReview(provider, cfg, [...final, { role: "user", content: "changed goal" }], options)).coveredMessages, 0);
  assert.equal((await runReview(provider, { ...cfg, model: "another" }, final, options)).coveredMessages, 0);
  past[1].content = "edited evidence";
  assert.equal((await runReview(provider, cfg, final, options)).coveredMessages, 0);
});

test("automatic checks match changes and verification, scopes reject ambiguous input", () => {
  assert.equal(reviewMilestone([{ id: "a", name: "edit", arguments: {} }]), true);
  assert.equal(reviewMilestone([{ id: "a", name: "bash", arguments: { command: "npm test" } }]), true);
  assert.equal(reviewMilestone([{ id: "a", name: "read", arguments: {} }]), false);
  assert.equal(reviewMilestone([{ id: "a", name: "bash", arguments: { command: "cat check.log" } }]), false);
  assert.equal(reviewMilestone([{ id: "a", name: "bash", arguments: { command: "echo test failed" } }]), false);
  for (const bad of [{ targets: [3] }, { focus: "invalid" }, { question: " " }, { extra: 1 }]) assert.equal(reviewRequest(bad), null);
});

test("partial evidence never advances the checkpoint and an exhausted deadline sends nothing", async () => {
  const past: ChatMessage[] = [{ role: "user", content: "do work" }, { role: "tool", content: "x".repeat(60000) }, { role: "assistant", content: "ok" }];
  let calls = 0;
  const provider: Provider = { async chat() { calls++; return reply("CLEAR"); } };
  const checkpoint = new ReviewCheckpoint();
  await runReview(provider, cfg, past, { kind: "periodic", advisor: true, checkpoint });
  const next = await runReview(provider, cfg, [...past, { role: "assistant", content: "final" }], { kind: "final", advisor: true, checkpoint });
  assert.equal(next.coveredMessages, 0);
  assert.equal((await runReview(provider, cfg, past, { timeoutMs: 0 })).unavailable, "timeout");
  assert.equal(calls, 2);
});

test("review schema permits a scoped question without requiring arguments", () => {
  const tool = REVIEW_TOOL() as { function: { parameters: { properties: object; required?: string[] } } };
  assert.deepEqual(Object.keys(tool.function.parameters.properties).sort(), ["focus", "question", "targets"]);
  assert.deepEqual(tool.function.parameters.required ?? [], []);
});

test("a stalled stream is cancelled despite late data, and caller cancellation is distinct", async () => {
  let aborted = false;
  const provider: Provider = { async chat(_m, _t, _c, event, opts) {
    event?.({ type: "reasoning_delta", text: "progress" });
    opts?.signal?.addEventListener("abort", () => { aborted = true; });
    return new Promise(() => {});
  } };
  const result = await runReview(provider, cfg, [], { timeoutMs: 50 });
  assert.equal(result.unavailable, "timeout");
  assert.equal(result.phase, "stream");
  assert.equal(aborted, true);
  assert.equal((await runReview(provider, cfg, [], { signal: AbortSignal.abort() })).unavailable, "aborted");
});

test("malformed, incomplete and insufficient verdicts cannot clear a review", async () => {
  const cut = await runReview({ chat: async () => ({ ...reply("CLEAR"), cut: "output-limit" }) }, cfg, []);
  assert.equal(cut.clear, false);
  assert.equal(cut.unavailable, "insufficient_evidence");
  for (const [content, reason] of [["", "empty"], ["I guess it works", "invalid_format"], ["INSUFFICIENT_EVIDENCE", "insufficient_evidence"]]) {
    const result = await runReview({ chat: async () => reply(content) }, cfg, []);
    assert.equal(result.unavailable, reason);
    assert.equal(result.clear, false);
  }
});
