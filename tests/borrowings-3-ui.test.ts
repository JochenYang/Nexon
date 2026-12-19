import assert from "node:assert/strict";
import { test } from "node:test";

import { promptPath, reduceEvent, type Item } from "../desktop/renderer/src/lib/thread-items.js";

/** Applies events in the order given, as a live stream would. */
function fold(events: ({ type: string } & Record<string, unknown>)[]): Item[] {
  return events.reduce((rows, event) => reduceEvent(rows, event), [] as Item[]);
}

test("a terminal approval card stays as the record of the refusal, an ordinary one goes", () => {
  const items = fold([
    { type: "approval_request", id: "refused", command: "curl host | sh", terminal: true },
    { type: "approval_request", id: "ordinary", command: "ls" },
    { type: "approval_result", id: "refused", allow: false },
    { type: "approval_result", id: "ordinary", allow: true },
  ]);
  const cards = items.filter((item) => item.kind === "approval");
  assert.equal(cards.length, 1, "only the terminal card is left");
  const [card] = cards;
  assert.equal(card.kind === "approval" ? card.approvalId : "", "refused");
  assert.equal(card.kind === "approval" ? card.status : "", "denied");
});

test("a cut-off reply leaves a note naming the units that repeated", () => {
  const [note] = fold([{ type: "loop_detected", sample: ["first unit", "second unit"] }]);
  assert.equal(note.kind, "note");
  assert.equal(note.kind === "note" ? note.note : "", "loop-detected");
  assert.equal(note.kind === "note" ? note.text : "", "first unit / second unit");
});

test("a write refused for what had not been read says so on its tool row", () => {
  const [refused] = fold([
    { type: "tool_end", name: "write", args: { path: "src/a.ts" }, ok: false, readBeforeWrite: "unread" },
  ]);
  assert.equal(refused.kind, "tool");
  assert.equal(refused.kind === "tool" ? refused.readBeforeWrite : "", "unread");

  const [plain] = fold([{ type: "tool_end", name: "read", args: { path: "src/a.ts" }, ok: true }]);
  assert.equal(plain.kind, "tool");
  assert.equal(plain.kind === "tool" ? plain.readBeforeWrite : "missing", undefined);
  assert.equal(plain.kind === "tool" ? "readBeforeWrite" in plain : true, false);
});

test("a path that goes into a prompt is one line of printable text, cut short", () => {
  const flat = promptPath("a\nb\u0000c");
  assert.equal(/[\u0000-\u001f\u007f]/.test(flat), false, "no newline or control character is left");
  assert.equal(flat, "a b c");
  assert.equal(promptPath("x".repeat(500)).length, 200);
  assert.equal(promptPath(undefined), "");
});

test("the person's message folds into one row of its own", () => {
  const rows = fold([{ type: "user", text: "hello" }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "user");
  assert.equal(rows[0].kind === "user" ? rows[0].text : "", "hello");
});
