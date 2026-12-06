import assert from "node:assert/strict";
import { test } from "node:test";

import { stepDurationMs, traceTurns, type TraceEvent } from "../desktop/renderer/src/lib/conversation/trace-steps.js";

test("a turn lists its steps in order: the model's calls with what they used, the tools, the answers asked of the person", () => {
  const turns = traceTurns([
    { type: "user", text: "look at the folder", at: 100 },
    { type: "reasoning", text: "I should list it.", startedAt: 100.5, at: 101 },
    { type: "assistant", text: "Listing it.", at: 101.5 },
    { type: "model_call", at: 101.6, durationMs: 1100, toolCalls: 1, usage: { promptTokens: 1200, completionTokens: 30, cachedPromptTokens: 800 } },
    { type: "approval_request", at: 101.7, command: "ls", id: "a1" },
    { type: "approval_result", at: 104, allow: true, id: "a1" },
    { type: "tool", at: 104.4, startedAt: 104.1, name: "bash", args: { command: "ls" }, ok: true, status: "0", output: "one.txt" },
    { type: "reasoning", text: "One file.", startedAt: 104.5, at: 104.6 },
    { type: "assistant", text: "There is one file.", at: 104.9 },
    { type: "model_call", at: 105, durationMs: 500, toolCalls: 0, usage: { promptTokens: 1300, completionTokens: 8, cachedPromptTokens: 0 } },
    { type: "turn_end", at: 105.1, status: "done" },
  ]);
  assert.equal(turns.length, 1);
  const [turn] = turns;
  assert.equal(turn.text, "look at the folder");
  assert.deepEqual(turn.end, { status: "done", at: 105.1 });
  assert.deepEqual(turn.steps.map((step) => step.kind), ["model", "approval", "tool", "model"]);

  const [first, approval, tool, last] = turn.steps;
  assert.equal(first.kind, "model");
  if (first.kind === "model") {
    assert.deepEqual(
      [first.durationMs, first.promptTokens, first.completionTokens, first.cachedPromptTokens, first.thoughtChars, first.replyChars, first.toolCalls],
      [1100, 1200, 30, 800, "I should list it.".length, "Listing it.".length, 1],
    );
  }
  assert.deepEqual(approval, { kind: "approval", at: 101.7, command: "ls", allowed: true }, "the answer completes the question it was for");
  assert.deepEqual(tool, {
    kind: "tool", at: 104.4, name: "bash", command: "ls", ok: true, status: "0", startedAt: 104.1, output: "one.txt",
  });
  assert.equal(stepDurationMs(tool), 300);
  if (last.kind === "model") {
    assert.deepEqual([last.toolCalls, last.thoughtChars, last.replyChars], [0, "One file.".length, "There is one file.".length]);
  }
});

test("each message of the person's starts a turn; what came before the first is not a step of any", () => {
  const turns = traceTurns([
    { type: "compaction", at: 10, removed: 4 },
    { type: "reasoning", text: "before anyone spoke", at: 11 },
    { type: "user", text: "first", at: 20 },
    { type: "turn_end", at: 21, status: "interrupted" },
    { type: "user", text: "second", at: 30 },
  ]);
  assert.deepEqual(turns.map((turn) => turn.text), ["first", "second"]);
  assert.deepEqual(turns[0].steps, []);
  assert.deepEqual(turns[0].end, { status: "interrupted", at: 21 });
  assert.deepEqual(turns[1].steps, [], "the thought before the first message belongs to no turn");
  assert.equal(turns[1].end, null, "a turn still running has not ended");
});

test("a message that steers the turn still running belongs to that turn, and does not start another", () => {
  const [turn, extra] = traceTurns([
    { type: "user", text: "build it", at: 200 },
    { type: "assistant", text: "Building.", at: 201 },
    { type: "model_call", at: 201.1, durationMs: 800, toolCalls: 1, usage: {} },
    { type: "tool", at: 202, name: "bash", args: { command: "make" }, ok: true, output: "" },
    { type: "user", text: "and tidy up after", at: 202.2, steer: true },
    { type: "assistant", text: "Done, and tidied.", at: 203 },
    { type: "model_call", at: 203.1, durationMs: 600, toolCalls: 0, usage: {} },
    { type: "turn_end", at: 203.2, status: "done" },
  ]);
  assert.equal(extra, undefined, "the steered turn is the same turn");
  assert.equal(turn.text, "build it");
  assert.deepEqual(turn.steps.map((step) => step.kind), ["model", "tool", "model"]);
  assert.deepEqual(turn.end, { status: "done", at: 203.2 });
});

test("a record from before calls were kept still shows what the model thought and wrote, without what it used", () => {
  const turns = traceTurns([
    { type: "user", text: "older record", at: 50 },
    { type: "reasoning", text: "thinking", at: 51 },
    { type: "assistant", text: "an answer", at: 52 },
    { type: "turn_end", at: 53, status: "done" },
  ]);
  const [turn] = turns;
  assert.equal(turn.steps.length, 1);
  const [step] = turn.steps;
  assert.equal(step.kind, "model");
  if (step.kind === "model") {
    assert.equal(step.durationMs, null);
    assert.equal(stepDurationMs(step), null);
    assert.deepEqual([step.thoughtChars, step.replyChars], ["thinking".length, "an answer".length]);
  }
});

test("an answer asked of the person that never came stays waiting", () => {
  const [turn] = traceTurns([
    { type: "user", text: "run it", at: 60 },
    { type: "approval_request", at: 61, command: "rm -rf build" },
    { type: "approval_result", at: 62, allow: false },
  ]);
  assert.deepEqual(turn.steps, [{ kind: "approval", at: 61, command: "rm -rf build", allowed: false }]);
  const [waiting] = traceTurns([{ type: "user", text: "run it", at: 70 }, { type: "approval_request", at: 71, command: "ls" }] as TraceEvent[]);
  assert.equal(waiting.steps[0].kind === "approval" && waiting.steps[0].allowed, null);
});
