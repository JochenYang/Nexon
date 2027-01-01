import assert from "node:assert/strict";
import { test } from "node:test";

import { forkHostIndexes, stepRuns, threadTurns, turnProcessFold, turnProcessFolds } from "../desktop/renderer/src/lib/thread-rows.js";

type Row = { kind: string; name: string; note?: string };
const row = (kind: string, name: string, note?: string): Row => (note ? { kind, name, note } : { kind, name });
const names = (rows: Row[]) => rows.map((item) => item.name).join(" ");

// A turn shows what happened in the order it happened; nothing is moved to the end of the turn.
test("every row stays where it happened, whatever kind it is", () => {
  const rows = [
    row("user", "u"), row("tool", "t1"), row("activity", "a"), row("reply", "r"),
    row("changes", "files"), row("note", "n"), row("receipt", "end"),
  ];
  const copy = rows.slice();
  const turns = threadTurns(rows);
  assert.deepEqual(turns.map((turn) => [turn.user?.name ?? null, names(turn.rows)]), [
    ["u", "t1 a r files n end"],
  ]);
  assert.deepEqual(rows, copy, "the input keeps its order");
});

test("a turn is the person's message and the rows after it, up to the next message", () => {
  const rows = [
    row("user", "u1"), row("tool", "t1"), row("reply", "r1"),
    row("user", "u2"), row("tool", "t2"), row("receipt", "end2"),
  ];
  const turns = threadTurns(rows);
  assert.deepEqual(turns.map((turn) => [turn.user?.name ?? null, names(turn.rows)]), [
    ["u1", "t1 r1"],
    ["u2", "t2 end2"],
  ], "each turn holds its own rows only, in order");
});

test("a message steered into a running turn stays in that turn and does not start another", () => {
  const rows = [
    row("user", "u1"), row("tool", "t1"),
    { kind: "user", name: "u2", steer: true },
    row("tool", "t2"), row("changes", "files"), row("reply", "r1"),
  ];
  const turns = threadTurns(rows);
  assert.deepEqual(turns.map((turn) => [turn.user?.name ?? null, names(turn.rows)]), [
    ["u1", "t1 u2 t2 files r1"],
  ], "the steered message is a row of the turn it was sent into");
  assert.equal(turns[0]!.rows.some((item) => (item as { steer?: boolean }).steer === true), true);
});

test("rows before the first message form a turn of their own, with no message", () => {
  const turns = threadTurns([row("tool", "t0"), row("user", "u"), row("reply", "r")]);
  assert.deepEqual(turns.map((turn) => [turn.user?.name ?? null, names(turn.rows)]), [[null, "t0"], ["u", "r"]]);
  assert.deepEqual(threadTurns([]), []);
});

// The page memoizes a turn on its own identity, so a cut that only grew at the end has to hand
// back the turns above it unchanged.
test("a turn that did not change is the same object as in the cut before", () => {
  const u1 = row("user", "u1");
  const t1 = row("tool", "t1");
  const r1 = row("reply", "r1");
  const u2 = row("user", "u2");
  const t2 = row("tool", "t2");
  const first = threadTurns([u1, t1, r1, u2, t2]);
  const second = threadTurns([u1, t1, r1, u2, t2, row("reply", "r2")], first);

  assert.equal(second[0], first[0], "the finished turn is the same object");
  assert.notEqual(second[1], first[1], "the turn that grew is a new object");
  assert.equal(names(second[1].rows), "t2 r2", "and it holds the new row");
  // Without the previous cut there is nothing to reuse, and every turn is new.
  assert.notEqual(threadTurns([u1, t1, r1, u2, t2])[0], first[0]);
});

test("a turn whose row was replaced is a new object, and one with a new message is not matched", () => {
  const u1 = row("user", "u1");
  const t1 = row("tool", "t1");
  const first = threadTurns([u1, t1]);
  const replaced = threadTurns([u1, row("tool", "t1 again")], first);
  assert.notEqual(replaced[0], first[0], "a row that changed makes a new turn");

  const withMessage = threadTurns([u1, t1, row("user", "u2")], first);
  assert.equal(withMessage[0], first[0], "the turn before the new message is unchanged");
  assert.equal(withMessage.length, 2);
});

// A thought between two calls does not cut the work into two summary lines: it happened while the
// model was working, and with thoughts hidden the person would see two folds where there was one run.
test("a thought between two calls keeps them in one stretch of work", () => {
  const rows = [row("user", "u"), row("tool", "t1"), row("reasoning", "th"), row("tool", "t2"), row("reply", "r")];
  const runs = stepRuns(rows);
  assert.equal(runs.length, 1, "one run across the thought");
  assert.equal(runs[0].at, 1, "it starts at the first call");
  assert.equal(runs[0].tools, 2, "two calls in it");
  assert.equal(names(runs[0].rows.map((held) => held.item)), "t1 th t2", "the thought sits between them");
});

test("an answer ends the stretch, and a run that holds no call is not a fold", () => {
  const rows = [row("user", "u"), row("tool", "t1"), row("reply", "r"), row("tool", "t2")];
  const runs = stepRuns(rows);
  assert.deepEqual(runs.map((run) => [run.at, run.tools]), [[1, 1], [3, 1]], "a reply separates two runs");
  const thoughtOnly = stepRuns([row("reasoning", "th"), row("user", "u")]);
  assert.equal(thoughtOnly[0].tools, 0, "a thought alone is not a run of calls");
});

// At the end of a turn only its summary line and final reply stand out: every step, thought,
// intermediate reply and note before that reply belongs to one fold and opens together.
test("a finished turn folds everything before its final reply into one process stretch", () => {
  const rows = [
    row("reasoning", "th"), row("tool", "t1"), row("assistant", "draft"),
    row("stats", "s"), row("note", "n"), row("tool", "t2"), row("assistant", "final"),
    row("changes", "files"), row("stats", "s2"),
  ];
  const fold = turnProcessFold(rows, true);
  assert.ok(fold);
  assert.equal(fold.at, 0);
  assert.equal(fold.replyAt, 6);
  assert.equal(names(fold.rows.map((held) => held.item)), "th t1 draft n t2",
    "every pre-reply row except totals is in the fold, in order");
  assert.deepEqual(fold.rows.map((held) => held.index), [0, 1, 2, 4, 5], "indices stay original");
});

test("a running or replyless turn is not folded, and nothing after the reply joins the fold", () => {
  const rows = [row("tool", "t1"), row("assistant", "final"), row("changes", "files")];
  assert.equal(turnProcessFold(rows, false), null, "a running turn keeps its live steps");
  assert.equal(turnProcessFold([row("tool", "t1")], true), null, "no final reply, nothing to fold");
  assert.equal(turnProcessFold([row("stats", "s"), row("assistant", "final")], true), null,
    "only invisible totals precede the reply");
  const fold = turnProcessFold(rows, true)!;
  assert.equal(names(fold.rows.map((held) => held.item)), "t1", "rows after the final reply stay outside");
  assert.equal(fold.replyAt, 1);
});

test("invisible stats after the first thought keep that leading thought inside the stretch", () => {
  const rows = [row("user", "u"), row("reasoning", "th1"), row("stats", "s"), row("tool", "t1"), row("reasoning", "th2"), row("tool", "t2")];
  const runs = stepRuns(rows);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].at, 1);
  assert.equal(runs[0].tools, 2);
  assert.equal(names(runs[0].rows.map((held) => held.item)), "th1 t1 th2 t2");
});

test("turnProcessFolds keeps steered user messages visible on the main timeline", () => {
  const rows = [
    row("reasoning", "th1"), row("tool", "t1"),
    row("user", "steer1"),
    row("stats", "s"), row("tool", "t2"), row("assistant", "draft"),
    row("assistant", "final"), row("changes", "files"),
  ];
  const folds = turnProcessFolds(rows, true);
  assert.equal(folds.length, 2);
  assert.equal(folds[0].at, 0);
  assert.equal(folds[0].end, 2);
  assert.equal(names(folds[0].rows.map((held) => held.item)), "th1 t1");
  assert.equal(folds[1].at, 4);
  assert.equal(folds[1].end, 6);
  assert.equal(names(folds[1].rows.map((held) => held.item)), "t2 draft");
  assert.equal(turnProcessFolds(rows, false).length, 0);

  const plain = [row("reasoning", "th"), row("tool", "t1"), row("assistant", "final")];
  const single = turnProcessFold(plain, true);
  const list = turnProcessFolds(plain, true);
  assert.equal(list.length, 1);
  assert.deepEqual(list[0].rows, single?.rows);
});

test("a background task notice starts a new turn without folding the previous final reply", () => {
  const rows = [
    row("user", "u1"), row("tool", "t1"), row("assistant", "final-1"),
    row("note", "task", "task-finished"), row("assistant", "notice-reply"),
  ];
  const turns = threadTurns(rows);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].user?.name, "u1");
  assert.equal(names(turns[0].rows), "t1 final-1");
  assert.equal(turns[1].user, null);
  assert.equal(names(turns[1].rows), "task notice-reply");

  const folds = turnProcessFolds(turns[0].rows, true);
  assert.deepEqual(folds.map((fold) => fold.rows.map((held) => held.item.name)), [["t1"]]);
  assert.equal(folds.some((fold) => fold.rows.some((held) => held.item.name === "final-1")), false,
    "the previous final reply stays outside the process fold");
});

test("a notice turn keeps every reply on the timeline while its work still folds", () => {
  // The reported conversation: after a background task ended, the model listed the choices in one
  // reply and asked again in a second one; the first reply was swallowed into the process fold.
  const rows = [
    row("note", "task", "task-finished"),
    row("reasoning", "th1"), row("tool", "t1"),
    row("assistant", "choices"),
    row("reasoning", "th2"), row("tool", "t2"),
    row("assistant", "second"),
  ];
  const folds = turnProcessFolds(rows, true);
  assert.deepEqual(folds.map((fold) => names(fold.rows.map((held) => held.item))), ["th1 t1", "th2 t2"]);
  const folded = new Set(folds.flatMap((fold) => fold.rows.map((held) => held.index)));
  assert.equal(folded.has(3), false, "the earlier reply with the choices stays on the timeline");
  assert.equal(folded.has(6), false, "the final reply stays on the timeline");
  assert.equal(folded.has(1), true, "the work before the first reply still folds");

  // An ordinary turn keeps folding its earlier draft replies: only a notice turn answers with
  // every reply it wrote.
  const ordinary = [row("tool", "t1"), row("assistant", "draft"), row("assistant", "final")];
  assert.deepEqual(turnProcessFolds(ordinary, true).map((fold) => names(fold.rows.map((held) => held.item))), ["t1 draft"]);
});

test("a sub-agent report notice starts a new turn too", () => {
  const rows = [
    row("user", "u1"), row("tool", "t1"), row("assistant", "final-1"),
    row("note", "report", "subagent-finished"), row("assistant", "report-reply"),
  ];
  const turns = threadTurns(rows);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].user, null);
  assert.equal(names(turns[1].rows), "report report-reply");
  assert.equal(turns[0].rows.some((item) => item.name === "report"), false);
});

test("consecutive task notices each open their own turn", () => {
  const rows = [
    row("user", "u1"), row("assistant", "final-1"),
    row("note", "n1", "task-finished"), row("assistant", "reply-1"),
    row("note", "n2", "task-finished"), row("assistant", "reply-2"),
  ];
  const turns = threadTurns(rows);
  assert.deepEqual(turns.map((turn) => names(turn.rows)), [
    "final-1", "n1 reply-1", "n2 reply-2",
  ]);
  assert.equal(turns[0].rows.some((item) => item.name === "reply-1"), false);
});

test("previous turns are reused when a notice turn grows", () => {
  const user = row("user", "u1");
  const tool = row("tool", "t1");
  const final = row("assistant", "final-1");
  const n1 = row("note", "n1", "task-finished");
  const reply1 = row("assistant", "reply-1");
  const n2 = row("note", "n2", "task-finished");
  const reply2 = row("assistant", "reply-2");
  const first = threadTurns([user, tool, final, n1, reply1]);
  const second = threadTurns([user, tool, final, n1, reply1, n2, reply2], first);
  assert.equal(second[0], first[0]);
  assert.equal(second[1], first[1]);
  assert.equal(names(second[2].rows), "n2 reply-2");
});

test("adjacent task notices keep separate turns even when only the last has a reply", () => {
  const turns = threadTurns([
    row("user", "u1"), row("assistant", "final-1"),
    row("note", "n1", "task-finished"), row("note", "n2", "task-finished"),
    row("assistant", "reply-2"),
  ]);
  assert.deepEqual(turns.map((turn) => names(turn.rows)), ["final-1", "n1", "n2 reply-2"]);
  assert.equal(turns[1].user, null);
  assert.equal(turns[1].rows.some((item) => item.name === "final-1"), false);
});

test("a notice turn folds only its own work before its final reply", () => {
  const turns = threadTurns([
    row("user", "u1"), row("assistant", "final-1"),
    row("note", "n1", "task-finished"), row("tool", "t1"),
    row("assistant", "mid"), row("assistant", "reply"),
  ]);
  assert.equal(turns.length, 2);
  const folds = turnProcessFolds(turns[1].rows, true);
  // A reply written in a notice turn is part of the answer to the notice: it stays readable, and
  // only the work between the replies folds.
  assert.deepEqual(folds.map((fold) => fold.rows.map((held) => held.item.name)), [["t1"]]);
  assert.equal(folds.some((fold) => fold.rows.some((held) => held.item.name === "final-1")), false);
  assert.equal(folds.some((fold) => fold.rows.some((held) => held.item.name === "mid")), false);
});

test("a notice turn that grows is a new object while the turn before it is reused", () => {
  const user = row("user", "u1");
  const final = row("assistant", "final-1");
  const note = row("note", "n1", "task-finished");
  const reply = row("assistant", "reply-1");
  const first = threadTurns([user, final, note]);
  const second = threadTurns([user, final, note, reply], first);
  assert.equal(second[0], first[0]);
  assert.notEqual(second[1], first[1]);
  assert.equal(names(second[1].rows), "n1 reply-1");
});

test("fork action moves to the last reply of a user message's notice sequence", () => {
  const turns = threadTurns([
    { ...row("user", "u1"), n: 1 }, row("assistant", "final-1"),
    row("note", "n1", "task-finished"), row("assistant", "reply-1"),
    row("note", "n2", "task-finished"), row("assistant", "reply-2"),
    { ...row("user", "u2"), n: 2 }, row("assistant", "final-2"),
  ]);
  const hosts = forkHostIndexes(turns);
  assert.deepEqual([...hosts.entries()], [[2, 1], [3, 2]]);

  const noReply = forkHostIndexes(threadTurns([
    { ...row("user", "u1"), n: 1 }, row("assistant", "final-1"),
    row("note", "n1", "task-finished"), row("note", "n2", "task-finished"),
  ]));
  assert.equal(noReply.get(0), 1);

  const team = forkHostIndexes(threadTurns([
    { ...row("user", "u1"), n: 1 }, row("assistant", "A"),
    { ...row("user", "team"), from: "worker" }, row("assistant", "B"),
    row("note", "n1", "task-finished"), row("assistant", "C"),
    { ...row("user", "u2"), n: 2 }, row("assistant", "D"),
  ]));
  assert.deepEqual([...team.entries()], [[0, 1], [3, 2]]);

  const replyless = forkHostIndexes(threadTurns([
    { ...row("user", "u1"), n: 1 }, row("note", "n1", "task-finished"),
  ]));
  assert.equal(replyless.size, 0);
});
