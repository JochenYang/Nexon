import assert from "node:assert/strict";
import { test } from "node:test";

import {
  SkillDirectoryTracker, approvalOutcomeAllows, classifyToolFailure, estimateTokens,
  fitTextBudget, isSurfaceEvent, normalizeApprovalOutcome, runToolPipeline,
} from "../src/harness-contracts.js";

test("approval outcomes are closed and only explicit allows run", () => {
  for (const value of [true, "allow-once", "allow-scope"]) {
    const outcome = normalizeApprovalOutcome(value);
    assert.equal(approvalOutcomeAllows(outcome), true, String(value));
  }
  for (const value of [false, undefined, null, "deny", "no-answer", "yes", 1]) {
    const outcome = normalizeApprovalOutcome(value);
    assert.equal(approvalOutcomeAllows(outcome), false, String(value));
  }
  assert.equal(normalizeApprovalOutcome("no-answer"), "no-answer");
  assert.equal(normalizeApprovalOutcome(false), "deny");
});

test("tool failures classify by stable code and independent facts", () => {
  const cases: Array<[Parameters<typeof classifyToolFailure>[0], string | null]> = [
    [{ ok: true }, null],
    [{ ok: false, timedOut: true, outcome: "completed" }, "tool-timeout"],
    [{ ok: false, aborted: true, timedOut: false }, "tool-cancelled"],
    [{ ok: false, outcome: "invalid" }, "tool-refused"],
    [{ ok: false, code: "tool-denied", outcome: "timeout" }, "tool-denied"],
    [{ ok: false }, "tool-failed"],
  ];
  for (const [input, expected] of cases) assert.equal(classifyToolFailure(input), expected, JSON.stringify(input));
});

test("surface events are separate from log-only events", () => {
  assert.equal(isSurfaceEvent("user"), true);
  assert.equal(isSurfaceEvent("tool"), true);
  assert.equal(isSurfaceEvent("approval_request"), false);
  assert.equal(isSurfaceEvent("approval_result"), false);
  assert.equal(isSurfaceEvent("model_call"), false);
  assert.equal(isSurfaceEvent("memory_extraction"), false);
});

test("skill directory digest suppresses unchanged and announces an empty directory", () => {
  const tracker = new SkillDirectoryTracker();
  const rows = [{ name: "b", description: "second" }, { name: "a", description: "first" }];
  const first = tracker.update(rows);
  assert.equal(first.changed, true);
  assert.equal(first.empty, false);
  const same = tracker.update([...rows].reverse());
  assert.equal(same.changed, false);
  const changed = tracker.update([{ name: "a", description: "changed" }]);
  assert.equal(changed.changed, true);
  const empty = tracker.update([]);
  assert.equal(empty.changed, true);
  assert.equal(empty.empty, true);
  assert.equal(tracker.update([]).changed, false);
});

test("budget truncation keeps head and tail and names the full text", () => {
  const long = "HEAD-" + "x".repeat(500) + "-TAIL";
  const fitted = fitTextBudget(long, 120, "/tmp/full.txt");
  assert.equal(fitted.truncated, true);
  assert.ok(fitted.text.startsWith("HEAD-"));
  assert.ok(fitted.text.endsWith("-TAIL"));
  assert.ok(fitted.text.includes("/tmp/full.txt"));
  assert.ok(fitted.text.length <= 120);
  assert.equal(fitTextBudget("short", 120).truncated, false);
  assert.equal(estimateTokens("12345"), 2);
});

test("tool pipeline runs stages in order and monotonic guards deny before execute", async () => {
  const order: string[] = [];
  const ok = await runToolPipeline("a", {
    pre: (value) => { order.push("pre"); return `${value}!`; },
    guards: [() => { order.push("guard"); return null; }],
    execute: async (value) => { order.push("execute"); return { text: value }; },
    post: (result) => { order.push("post"); return { text: `${result.text}?` }; },
    finalize: (result) => { order.push("finalize"); return { text: result.text.toUpperCase() }; },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(order, ["pre", "guard", "execute", "post", "finalize"]);
  assert.equal(ok.ok && ok.result.text, "A!?");

  let executed = false;
  const denied = await runToolPipeline("a", {
    pre: (value) => value,
    guards: [() => "credential"],
    execute: async () => { executed = true; return "x"; },
  });
  assert.equal(denied.ok, false);
  assert.equal(!denied.ok && denied.denied, true);
  assert.equal(executed, false);
});
