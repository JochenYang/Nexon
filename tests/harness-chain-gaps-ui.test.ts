import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { commandChipCounts } from "../desktop/renderer/src/lib/background-work.js";
import { reduceEvent, type Item } from "../desktop/renderer/src/lib/thread-items.js";
import { turnProcessFolds } from "../desktop/renderer/src/lib/thread-rows.js";
import type { BackgroundWorkItem, BackgroundWorkResponse, UiEvent } from "../desktop/renderer/src/api.js";

const ev = (event: Record<string, unknown>): UiEvent => event as UiEvent;
const advising = (items: Item[]): Item[] => items.filter((item) => item.kind === "note" && item.note === "advisor-checking");
const notes = (items: Item[]): string[] => items.flatMap((item) => (item.kind === "note" && item.note ? [item.note] : []));

type Row = { kind: string; name: string; note?: string };
const row = (kind: string, name: string, note?: string): Row => (note ? { kind, name, note } : { kind, name });
const names = (rows: Row[]) => rows.map((item) => item.name).join(" ");

test("a finished turn's fold steps around a sub-agent's card and the line naming its report", () => {
  const rows = [
    row("reasoning", "th1"), row("tool", "bash"), row("subagent", "card"),
    row("note", "report", "subagent-finished"), row("tool", "t2"), row("assistant", "final"),
  ];
  const folds = turnProcessFolds(rows, true);
  assert.deepEqual(folds.map((fold) => names(fold.rows.map((held) => held.item))), ["th1 bash", "t2"]);
  const folded = new Set(folds.flatMap((fold) => fold.rows.map((held) => held.index)));
  assert.equal(folded.has(2), false, "the card stays on the timeline");
  assert.equal(folded.has(3), false, "the line naming the report stays on the timeline");
  assert.equal(turnProcessFolds(rows, false).length, 0, "a running turn folds nothing");
});

test("a background task's result line stays too, while other notes still fold", () => {
  const rows = [
    row("tool", "t1"), row("note", "task", "task-finished"),
    row("note", "goal", "goal-continuation-limit"), row("assistant", "final"),
  ];
  const folds = turnProcessFolds(rows, true);
  assert.deepEqual(folds.map((fold) => names(fold.rows.map((held) => held.item))), ["t1", "goal"]);
});

test("a task notice turn keeps its own stats apart from the previous turn", () => {
  let items: Item[] = [];
  items = reduceEvent(items, ev({ type: "user", text: "ask", n: 1, at: 1 }), false);
  items = reduceEvent(items, ev({ type: "model_call", usage: { promptTokens: 10, completionTokens: 2 }, durationMs: 100, at: 2 }), false);
  items = reduceEvent(items, ev({ type: "text", delta: "first", at: 3 }), false);
  items = reduceEvent(items, ev({ type: "turn_end", status: "done", at: 4 }), false);
  items = reduceEvent(items, ev({ type: "task_notice", taskId: "bg-1", at: 5 }), false);
  items = reduceEvent(items, ev({ type: "model_call", usage: { promptTokens: 20, completionTokens: 3 }, durationMs: 200, at: 6 }), false);
  items = reduceEvent(items, ev({ type: "text", delta: "notice", at: 7 }), false);
  items = reduceEvent(items, ev({ type: "turn_end", status: "done", at: 8 }), false);
  const stats = items.filter((item): item is Extract<Item, { kind: "stats" }> => item.kind === "stats");
  assert.equal(stats.length, 2);
  assert.equal(stats[0].inputTokens, 10);
  assert.equal(stats[0].endedAt, 4);
  assert.equal(stats[1].inputTokens, 20);
  assert.equal(stats[1].endedAt, 8);
});

test("the advisor's working line stands while a check runs and goes when the check ends", () => {
  const started = reduceEvent([], ev({ type: "advisor_check_start", kind: "final", at: 10 }));
  const first = advising(started)[0];
  assert.ok(first && first.kind === "note", "the check is one line in the conversation");
  assert.equal(first.reviewKind, "final");
  assert.equal(first.at, 10);
  // A periodic check gives way to the final one: the new check replaces the open line, it does not
  // put a second one beside it.
  const replaced = reduceEvent(started, ev({ type: "advisor_check_start", kind: "periodic", at: 11 }));
  const open = advising(replaced);
  assert.equal(open.length, 1);
  const second = open[0];
  assert.ok(second && second.kind === "note");
  assert.equal(second.reviewKind, "periodic");
  // A check that stayed silent leaves nothing behind.
  const ended = reduceEvent(replaced, ev({ type: "advisor_check_end", kind: "periodic", outcome: "clear", at: 20 }));
  assert.equal(advising(ended).length, 0);
  assert.deepEqual(notes(reduceEvent(started, ev({ type: "advisor_check_end", kind: "final", outcome: "hit" }))), [],
    "a finished final check leaves no working line either");
});

test("only a sub-agent's report is announced as a sub-agent finishing", () => {
  assert.deepEqual(notes(reduceEvent([], ev({ type: "subagent_notice" }))), ["subagent-finished"]);
  assert.deepEqual(notes(reduceEvent([], ev({ type: "task_notice" }))), ["task-finished"]);
  const before = reduceEvent([], ev({ type: "subagent_notice" }));
  assert.equal(reduceEvent(before, ev({ type: "goal_notice" })), before, "the goal's own continuation adds no line");
});

/**
 * What the service sends for a session: every kind of work in the list, and counts that cover all
 * of them, so a sub-agent or a team worker is inside `counts.running` too.
 */
const work = (items: Partial<BackgroundWorkItem>[]): BackgroundWorkResponse => {
  const rows = items.map((item, index) => ({
    id: `w${index}`, kind: "task", session_id: null, team_id: null, label: "", description: "",
    status: "running", status_priority: 0, raw_status: "running", wait_reason: null, tool_count: null,
    started_at: 0, updated_at: 0, stoppable: false, unread: false, notice_owed: false, ...item,
  }));
  return {
    items: rows,
    counts: {
      total: rows.length, active: 0,
      running: rows.filter((row) => row.status === "running").length,
      waiting: rows.filter((row) => row.status === "waiting").length,
      failed: 0, interrupted: 0, stopped: 0, done: 0, idle: 0, unread: 0,
      undelivered: rows.filter((row) => row.notice_owed).length,
      by_status: {}, by_kind: {},
    },
  };
};

test("the commands chip counts commands, not sub-agents or team workers", () => {
  const mixed = work([
    { kind: "task", status: "running", notice_owed: true },
    { kind: "subagent", status: "running" },
    { kind: "worker", status: "waiting" },
    { kind: "task", status: "done", wait_reason: "notice-owed" },
  ]);
  assert.equal(mixed.counts.running + mixed.counts.waiting, 3, "the service counts every kind of work");
  assert.deepEqual(commandChipCounts(mixed), { running: 1, undelivered: 2 });
  assert.deepEqual(commandChipCounts(work([{ kind: "subagent", status: "running", notice_owed: true }])),
    { running: 0, undelivered: 0 }, "a sub-agent alone puts nothing on the commands chip");
  assert.deepEqual(commandChipCounts(work([])), { running: 0, undelivered: 0 });
  assert.deepEqual(commandChipCounts(null), { running: 0, undelivered: 0 });
  // Without a list the counts are all there is, and they are used as they come.
  assert.deepEqual(commandChipCounts({ items: [], counts: { ...work([]).counts, running: 2, waiting: 1, undelivered: 4 } }),
    { running: 0, undelivered: 0 }, "an empty list is a list: nothing runs");
});

test("the assistant's conversation is never offered the side-question entry", () => {
  const source = fs.readFileSync(path.join(process.cwd(), "desktop", "renderer", "src", "App.tsx"), "utf8");
  const at = source.indexOf('data-testid="side-question-open"');
  assert.ok(at > 0, "the entry still exists for ordinary conversations");
  assert.match(source.slice(Math.max(0, at - 400), at), /!assistantOpen && settings\.side_questions === true/);
});

test("a notice names the assistant's conversation in the page's language, whatever its record says", () => {
  // The service wrote the assistant's conversation with an English name, and an older one still
  // carries "Assistant": a notice reads the name the page shows, so it follows the language.
  const source = fs.readFileSync(path.join(process.cwd(), "desktop", "renderer", "src", "App.tsx"), "utf8");
  const declared = source.indexOf("const sessionTitleRef = useRef(\"\")");
  assert.ok(declared > 0, "the name a notice reads is kept in one place");
  const effect = source.slice(declared, declared + 600);
  assert.match(effect, /assistantOpen \? sessionTitleTRef\.current\("assistantTitle"\) : session\?\.title \?\? ""/,
    "the assistant's name comes from the page's words, a conversation's from its own title");
  // The notice itself is titled from that name and nothing else.
  const sent = source.indexOf("sessionTitleRef.current || t(\"newConversation\"), String(event.summary || \"\")");
  assert.ok(sent > 0, "the notice's title is the name shown on screen");
  // Every language the page ships says the assistant's name in its own words: the East Asian ones
  // are not left with the English name, which is what a notice used to show.
  const words = fs.readFileSync(path.join(process.cwd(), "desktop", "renderer", "src", "i18n.tsx"), "utf8");
  const names = [...words.matchAll(/assistantTitle: "([^"]+)"/g)].map((match) => match[1]);
  assert.equal(names.length, 6, "one name per language");
  assert.deepEqual(names.slice(1, 4), ["Nex精灵", "Nex精霊", "넥스 정령"], names.join(", "));
  assert.ok(!names.includes("Assistant") && !names.includes("AI assistant"), "no language calls it a generic assistant");
});
