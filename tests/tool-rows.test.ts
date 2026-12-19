import assert from "node:assert/strict";
import { test } from "node:test";

import { toolRowIndex } from "../desktop/renderer/src/lib/conversation/tool-rows.js";

test("a call that carries its id ends on its own row, however many calls are open", () => {
  const rows = [
    { kind: "tool", callId: "a", status: "running" },
    { kind: "tool", callId: "b", status: "running" },
    { kind: "tool", callId: "c", status: "running" },
  ];
  assert.equal(toolRowIndex(rows, { callId: "a" }), 0, "the first call ends on the first row, not on the last one");
  assert.equal(toolRowIndex(rows, { callId: "c" }), 2);
});

test("an event whose id matches no row has no row: it draws its own", () => {
  const rows = [{ kind: "tool", callId: "a", status: "running" }];
  assert.equal(toolRowIndex(rows, { callId: "zzz" }), -1, "another call's row is never ended by this event");
});

test("an event that carries an id still ends the row whose start was read without one", () => {
  const rows = [
    { kind: "tool", status: "running" },
    { kind: "user" },
    { kind: "tool", callId: "other", status: "running" },
  ];
  assert.equal(toolRowIndex(rows, { callId: "tc_1" }), 0, "a page that read the call while it ran pairs its end with that row");
});

test("an event without an id belongs to the call still running, whatever was drawn after it", () => {
  const rows = [
    { kind: "tool", callId: "a", status: "running" },
    { kind: "user" },
    { kind: "subagent" },
    { kind: "tool", callId: "b", status: "success" },
  ];
  assert.equal(toolRowIndex(rows, {}), 0, "a message or a sub-agent's card drawn after the call is not its row");
  assert.equal(toolRowIndex([{ kind: "tool", status: "success" }], {}), -1, "nothing is running, so nothing is ended");
});
