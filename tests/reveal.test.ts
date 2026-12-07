import assert from "node:assert/strict";
import { test } from "node:test";

import { nextReveal, startReveal, REVEAL_BACKLOG, type Reveal } from "../desktop/renderer/src/lib/reveal.js";

/** Frames every 16 ms, as a display at 60 Hz gives them, from `from` on the frame clock. */
function frames(state: Reveal, total: number, count: number, from = 0): Reveal {
  let now = from;
  for (let at = 0; at < count; at += 1) {
    now += 16;
    state = nextReveal(state, total, now);
  }
  return state;
}

test("a short reply is shown: the clock starts on the first frame and the text follows", () => {
  const total = 41;
  let state = startReveal(0);
  // The first frame only starts the clock; the next one shows something.
  state = nextReveal(state, total, 16);
  assert.equal(state.shown, 0, "the first frame starts the clock");
  state = nextReveal(state, total, 32);
  assert.ok(state.shown > 0, "the second frame shows text");
  const done = frames(state, total, 20);
  assert.equal(done.shown, total, "a short reply is shown in full within a fraction of a second");
});

test("a reply shorter than the backlog is not held back for ever", () => {
  // Every reply of this length used to stay empty: each frame measured "no time since the last
  // one" and little was waiting, so nothing was ever shown.
  for (const total of [1, 12, 41, 239]) {
    const done = frames(startReveal(0), total, 30);
    assert.equal(done.shown, total, `a reply of ${total} characters is shown`);
  }
});

test("a long reply never trails the arrived text by more than the backlog", () => {
  const total = 4000;
  let state = startReveal(0);
  state = nextReveal(state, total, 16);
  state = nextReveal(state, total, 32);
  assert.ok(total - state.shown <= REVEAL_BACKLOG, "the first shown frame catches up to the cap");
  for (let at = 0; at < 40; at += 1) {
    state = nextReveal(state, total, 48 + at * 16);
    assert.ok(total - state.shown <= REVEAL_BACKLOG, "the shown text stays within the cap of what arrived");
  }
});

test("a frame that comes too soon changes nothing while little is waiting", () => {
  const state = frames(startReveal(0), 100, 2);
  assert.ok(state.shown > 0, "something is shown");
  const again = nextReveal(state, 100, state.last + 4);
  assert.equal(again, state, "a frame 4 ms later shows no more");
  const later = nextReveal(state, 100, state.last + 16);
  assert.ok(later.shown > state.shown, "a frame 16 ms later does");
});

test("nothing is left to show once the whole text is shown", () => {
  const done = frames(startReveal(0), 30, 30);
  assert.equal(done.shown, 30);
  const again = nextReveal(done, 30, done.last + 100);
  assert.equal(again.shown, 30);
});

test("text that arrives while the reply is being shown keeps filling in from where it was", () => {
  const state = frames(startReveal(0), 200, 3);
  const grown = frames(state, 260, 3, state.last);
  assert.ok(grown.shown > state.shown, "the tail of the longer reply is shown");
  assert.ok(grown.shown <= 260);
});
