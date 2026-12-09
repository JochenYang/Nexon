import assert from "node:assert/strict";
import { test } from "node:test";

import { answerTokens, generationMs, tokensPerSecond } from "../desktop/renderer/src/lib/rate.js";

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

test("the speed is rounded to whole tokens a second", () => {
  assert.equal(tokensPerSecond(1000, 3000), 333);
  assert.equal(tokensPerSecond(41, 1000), 41);
});
