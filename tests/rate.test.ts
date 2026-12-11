import assert from "node:assert/strict";
import { test } from "node:test";

import { answerTokens, generationMs, rateBasis, tokensPerSecond } from "../desktop/renderer/src/lib/rate.js";

test("the writing window runs from the answer's first piece to its last", () => {
  assert.equal(generationMs(2000, 5000), 3000);
  assert.equal(tokensPerSecond(300, generationMs(2000, 5000)), 100);
});

test("a call that wrote no answer has no window", () => {
  assert.equal(generationMs(null, 5000), 0);
  assert.equal(generationMs(2000, undefined), 0);
  assert.equal(generationMs(2000, null), 0);
  assert.equal(tokensPerSecond(300, generationMs(null, 5000)), null, "no window, no speed");
});

test("a window that is not positive is no window", () => {
  assert.equal(generationMs(2000, 2000), 0);
  assert.equal(generationMs(2000, 1000), 0);
  assert.equal(tokensPerSecond(300, 0), null);
  assert.equal(tokensPerSecond(0, 1000), null, "nothing written has no speed");
  assert.equal(tokensPerSecond(300, Number.NaN), null);
});

test("the answer's tokens are the provider's figure divided by the characters each kind took", () => {
  assert.equal(answerTokens(1000, 400, 0), 1000, "a call that wrote no thought is all answer");
  assert.equal(answerTokens(1000, 300, 100), 750);
  assert.equal(answerTokens(1000, 0, 400), 0, "a call that only thought wrote no answer");
  assert.equal(answerTokens(0, 400, 0), 0);
  assert.equal(answerTokens(1000, Number.NaN, 0), 0);
});

test("a provider's own thought figure is used exactly, not estimated from characters", () => {
  // Same characters as the 750 case, but the wire says the thought was 400 of the 1000 tokens.
  assert.equal(answerTokens(1000, 300, 100, 400), 600);
  assert.equal(answerTokens(1000, 0, 0, 1000), 0, "a call that only thought wrote no answer");
  assert.equal(answerTokens(500, 200, 200, 0), 500, "a reported zero thought is a real answer");
  assert.equal(answerTokens(1000, 300, 100, 5000), 750, "a figure larger than the output is not believed");
});

test("the speed is rounded to whole tokens a second", () => {
  assert.equal(tokensPerSecond(1000, 3000), 333);
  assert.equal(tokensPerSecond(41, 1000), 41);
});

// A gateway can hold an answer and send it whole. The window between the first and last piece is
// then the transfer, not the writing: dividing by it reports several times the real speed.
test("a window that implies an impossible speed falls back to the whole call, tokens and all", () => {
  // 300 answer tokens of 1000 output in 400 ms is 750 a second: a burst, not a model writing.
  assert.deepEqual(rateBasis(1000, 300, 400, 5000, 40), { tokens: 1000, ms: 5000, kind: "call" },
    "the whole output over the call's own time");
  // A believable window is kept: 300 tokens in 4 s is 75 a second.
  assert.deepEqual(rateBasis(1000, 300, 4000, 5000, 40), { tokens: 300, ms: 4000, kind: "stream" });
  // No window at all (a buffered or non-streamed reply): the call's time stands in.
  assert.deepEqual(rateBasis(200, 0, 0, 3000, 1), { tokens: 200, ms: 3000, kind: "call" });
});

test("a window made of one or two pieces is a transfer, not writing", () => {
  // A gateway that holds the reply: the pieces are the whole answer, twice.
  assert.deepEqual(rateBasis(1000, 300, 4000, 5000, 1), { tokens: 1000, ms: 5000, kind: "call" }, "one piece");
  assert.deepEqual(rateBasis(1000, 300, 4000, 5000, 2), { tokens: 1000, ms: 5000, kind: "call" }, "two pieces");
  assert.deepEqual(rateBasis(1000, 300, 4000, 5000, 4), { tokens: 300, ms: 4000, kind: "stream" }, "four pieces are a stream");
  assert.deepEqual(rateBasis(1000, 300, 4000, 5000, 0), { tokens: 1000, ms: 5000, kind: "call" }, "an answer with no piece count is not trusted");
});

test("a call with no time and no tokens has no basis", () => {
  assert.equal(rateBasis(0, 0, 0, 0, 0), null);
  assert.equal(rateBasis(100, 100, 0, 0, 40), null, "a call with no time to divide by has no speed");
  assert.equal(rateBasis(0, 0, 3000, 3000, 40), null, "no tokens, no speed");
  assert.equal(rateBasis(100, 100, Number.NaN, Number.NaN, Number.NaN), null);
});

test("the plausible ceiling is above what the fastest models report", () => {
  assert.deepEqual(rateBasis(1000, 350, 1000, 5000, 40), { tokens: 350, ms: 1000, kind: "stream" }, "350 a second is still believed");
  assert.deepEqual(rateBasis(1000, 351, 1000, 5000, 40), { tokens: 1000, ms: 5000, kind: "call" }, "just above it is a burst");
});
