import assert from "node:assert/strict";
import { test } from "node:test";

import { generationMs, tokensPerSecond } from "../desktop/renderer/src/lib/rate.js";

test("the writing window starts at the first output, not at the call", () => {
  assert.equal(generationMs(5000, 2000), 3000, "the wait before the first output is not writing");
  assert.equal(generationMs(5000, 0), 5000, "a call that answered at once wrote for all of it");
  assert.equal(tokensPerSecond(300, generationMs(5000, 2000)), 100);
});

test("a call whose first output is not known has no window, and the call's own time is not one", () => {
  assert.equal(generationMs(5000, null), 0);
  assert.equal(generationMs(5000, undefined), 0);
  assert.equal(tokensPerSecond(300, generationMs(5000, null)), null, "no window, no speed");
});

test("a window that is not positive is no window", () => {
  assert.equal(generationMs(2000, 2000), 0);
  assert.equal(generationMs(2000, 3000), 0);
  assert.equal(tokensPerSecond(300, 0), null);
  assert.equal(tokensPerSecond(0, 1000), null, "nothing written has no speed");
  assert.equal(tokensPerSecond(300, Number.NaN), null);
});

test("the speed is rounded to whole tokens a second", () => {
  assert.equal(tokensPerSecond(1000, 3000), 333);
  assert.equal(tokensPerSecond(41, 1000), 41);
});
