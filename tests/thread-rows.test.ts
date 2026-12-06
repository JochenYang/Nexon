import assert from "node:assert/strict";
import { test } from "node:test";

import { orderThreadRows, threadTurns } from "../desktop/renderer/src/lib/thread-rows.js";

type Row = { kind: string; name: string };
const row = (kind: string, name: string): Row => ({ kind, name });
const names = (rows: Row[]) => rows.map((item) => item.name).join(" ");

// The conversation shows a turn's activity card as the last row of its turn, in every state.
test("a turn's activity card is the last row of its turn, while it runs and after it ends", () => {
  const user = row("user", "u");
  const reply = row("reply", "r");
  const card = row("activity", "a");
  const note = row("note", "n");
  const receipt = row("receipt", "end");
  const changes = row("changes", "files");

  // While the turn runs the reply streams above the card.
  assert.equal(names(orderThreadRows([user, card, reply])), "u r a");
  // Once it is over, the card follows the reply and every note the turn ended with.
  assert.equal(names(orderThreadRows([user, card, reply, receipt])), "u r end a");
  assert.equal(names(orderThreadRows([user, card, reply, changes, note])), "u r files n a");
  // A card that is already last is left where it is.
  assert.equal(names(orderThreadRows([user, card])), "u a");
});

test("only the person's next message comes below a finished turn's card", () => {
  const first = [row("user", "u1"), row("activity", "a1"), row("reply", "r1")];
  const second = [row("user", "u2"), row("activity", "a2"), row("reply", "r2"), row("receipt", "end2")];
  assert.equal(names(orderThreadRows([...first, ...second])), "u1 r1 a1 u2 r2 end2 a2");
  // Three turns, the last one still running.
  const third = [row("user", "u3"), row("activity", "a3")];
  assert.equal(names(orderThreadRows([...first, ...second, ...third])), "u1 r1 a1 u2 r2 end2 a2 u3 a3");
});

test("two cards in one turn keep the order they arrived in", () => {
  // A late event after the turn ended opens a second card for the same turn.
  const rows = [row("user", "u"), row("activity", "a1"), row("reply", "r"), row("activity", "a2"), row("note", "n")];
  assert.equal(names(orderThreadRows(rows)), "u r n a1 a2");
});

test("the rows given are not changed, and a card before the first message stays first", () => {
  const rows = [row("activity", "a0"), row("user", "u"), row("activity", "a1"), row("reply", "r")];
  const copy = rows.slice();
  assert.equal(names(orderThreadRows(rows)), "a0 u r a1");
  assert.deepEqual(rows, copy, "the input keeps its order");
});

test("a turn is the person's message and the rows after it, up to the next message", () => {
  const rows = [
    row("user", "u1"), row("activity", "a1"), row("reply", "r1"),
    row("user", "u2"), row("activity", "a2"), row("receipt", "end2"),
  ];
  const turns = threadTurns(rows);
  assert.deepEqual(turns.map((turn) => [turn.user?.name ?? null, names(turn.rows)]), [
    ["u1", "r1 a1"],
    ["u2", "end2 a2"],
  ], "each turn holds its own rows only, with the activity card last");
});

test("rows before the first message form a turn of their own, with no message", () => {
  const turns = threadTurns([row("activity", "a0"), row("user", "u"), row("reply", "r")]);
  assert.deepEqual(turns.map((turn) => [turn.user?.name ?? null, names(turn.rows)]), [[null, "a0"], ["u", "r"]]);
  assert.deepEqual(threadTurns([]), []);
});
