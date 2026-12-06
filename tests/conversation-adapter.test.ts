import assert from "node:assert/strict";
import { test } from "node:test";

import { endsThought, newTrack, place, type Track, type WireEvent } from "../desktop/renderer/src/lib/conversation/adapter.js";

/** Applies events in the order given and returns what each one was placed as. */
function run(events: WireEvent[], start: Track = newTrack()) {
  let track = start;
  return events.map((event) => {
    const placed = place(event, track);
    track = placed.next;
    return placed;
  });
}

test("a replayed event is dropped, and a number that skips means one was missed", () => {
  const [first, replay, next, missed] = run([
    { type: "text", seq: 3 },
    { type: "text", seq: 3 },
    { type: "text", seq: 4 },
    { type: "text", seq: 6 },
  ]);
  assert.equal(first.keep, true);
  assert.equal(replay.keep, false, "the same number again is the same event");
  assert.equal(next.keep, true);
  assert.equal(next.gap, false);
  assert.equal(missed.gap, true, "5 never arrived");
  assert.equal(missed.keep, true, "the event itself is still placed");
});

test("an event without a number, as the journal sends them, is always kept", () => {
  const [a, b] = run([{ type: "assistant" }, { type: "assistant" }]);
  assert.deepEqual([a.keep, b.keep], [true, true]);
  assert.equal(b.gap, false);
});

test("the person's message starts a turn; what the agent does belongs to that turn", () => {
  const placed = run([
    { type: "text", seq: 1 },
    { type: "user", seq: 2 },
    { type: "tool_start", seq: 3 },
    { type: "tool_output", seq: 4 },
    { type: "tool_end", seq: 5 },
    { type: "user", seq: 6 },
    { type: "text", seq: 7 },
  ]);
  assert.deepEqual(placed.map((row) => row.turn), [0, 1, 1, 1, 1, 2, 2]);
});

test("a tool call has one identity from its start to its end, and the next call another", () => {
  const placed = run([
    { type: "user", seq: 1 },
    { type: "tool_start", seq: 2 },
    { type: "tool_output", seq: 3 },
    { type: "tool_end", seq: 4 },
    { type: "tool_start", seq: 5 },
    { type: "tool_end", seq: 6 },
    { type: "text", seq: 7 },
  ]);
  assert.deepEqual(placed.slice(1, 4).map((row) => row.toolCall), ["1:1", "1:1", "1:1"]);
  assert.equal(placed[1].toolOpened, true);
  assert.equal(placed[3].toolClosed, true);
  assert.deepEqual(placed.slice(4, 6).map((row) => row.toolCall), ["1:2", "1:2"]);
  assert.equal(placed[6].toolCall, null, "text after the calls belongs to no call");
});

test("a turn that ends while a tool is still open closes it; a new message starts the calls again", () => {
  const placed = run([
    { type: "user", seq: 1 },
    { type: "tool_start", seq: 2 },
    { type: "turn_end", seq: 3 },
    { type: "user", seq: 4 },
    { type: "tool_start", seq: 5 },
  ]);
  assert.equal(placed[2].toolCall, "1:1");
  assert.equal(placed[3].toolCall, null);
  assert.equal(placed[4].toolCall, "2:1", "the count starts again with the turn");
});

test("what the model and the turn do next ends the thought being streamed; what the person does meanwhile does not", () => {
  // The pieces of one thought, with a message queued and a setting changed between them: one thought.
  assert.deepEqual(
    ["queue_changed", "unqueued", "state", "attachments_changed", "todo", "title", "snapshot", "changes", "hello", "idle", "something-new"].map(endsThought),
    [false, false, false, false, false, false, false, false, false, false, false],
  );
  assert.deepEqual(
    ["reasoning_delta", "text", "assistant", "reasoning", "tool_start", "tool_end", "tool", "model_call", "approval_request", "turn_end", "interrupt", "stopping", "error", "user"].map(endsThought),
    [false, true, true, true, true, true, true, true, true, true, true, true, true, true],
  );
});
