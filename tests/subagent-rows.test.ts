import assert from "node:assert/strict";
import { test } from "node:test";

import {
  foldSubagentStart,
  subagentEnded,
  subagentFlavours,
  subagentSeconds,
  subagentStarted,
  subagentsInListOrder,
  subagentStatusKey,
  type SubagentRow,
} from "../desktop/renderer/src/lib/subagents";

const ID = "0a1b2c3d4e5f";

function row(agentId: string, status: SubagentRow["status"], startedAt?: number, endedAt?: number): SubagentRow {
  return { id: `sa-${agentId}`, kind: "subagent", agentId, name: "explore", description: "", status, startedAt, endedAt };
}

test("sub-agents: a start event with a service id makes a running row; the task is one cut line and a missing name is the general one", () => {
  const made = subagentStarted("sa-1", { type: "subagent_start", id: ID, name: "explore", description: "  find   every\ncaller\n" }, 50);
  assert.deepEqual(made, {
    id: "sa-1", kind: "subagent", agentId: ID, name: "explore", description: "find every caller", status: "running", startedAt: 50,
  });
  // The event's own start is kept over the moment the page folded it in.
  assert.equal(subagentStarted("sa-2", { type: "subagent_start", id: ID, startedAt: 40 }, 50)?.startedAt, 40);
  assert.equal(subagentStarted("sa-3", { type: "subagent_start", id: ID }, 50)?.name, "general-purpose");
  const long = subagentStarted("sa-4", { type: "subagent_start", id: ID, description: "x".repeat(500) }, 50);
  assert.equal(long?.description.length, 200);
});

test("sub-agents: a start event that names no sub-agent the service could have made adds no row", () => {
  // The id is the only thing a route takes: one shaped differently never reaches the page's rows.
  for (const id of ["", "0a1b", "0a1b2c3d4e5g", "../0a1b2c3d4e", "0A1B2C3D4E5F", 42, undefined]) {
    assert.equal(subagentStarted("sa-1", { type: "subagent_start", id }, 50), null, JSON.stringify(id));
  }
  assert.equal(subagentStarted("sa-1", { type: "tool_start", id: ID }, 50), null);
});

test("sub-agents: an end event says how the one it names ended, and leaves every other row as it was", () => {
  const items = [
    { id: "t1", kind: "tool", command: "nexon --task-file a.md" },
    row(ID, "running", 40),
    row("ffffffffffff", "running", 41),
  ];
  const next = subagentEnded(items, { type: "subagent_end", id: ID, status: "failed" }, 90);
  assert.equal(next[0], items[0]);
  assert.equal(next[2], items[2]);
  assert.deepEqual(next[1], row(ID, "failed", 40, 90));
  // Nothing it says about the call before the card: that row is the call's own to finish.
  assert.equal(next[0].command, "nexon --task-file a.md");
});

test("sub-agents: an end event with no word for how it ended, or for a sub-agent never started, changes nothing", () => {
  const items = [row(ID, "running", 40)];
  for (const status of ["running", "ok", "", undefined, 1]) {
    assert.equal(subagentEnded(items, { type: "subagent_end", id: ID, status }, 90), items, JSON.stringify(status));
  }
  assert.equal(subagentEnded(items, { type: "subagent_end", id: "ffffffffffff", status: "done" }, 90), items);
  assert.equal(subagentEnded(items, { type: "subagent_end", id: "../" + ID, status: "done" }, 90), items);
});

test("sub-agents: a list names what is running first, oldest first, then what ended, latest first", () => {
  const first = row("000000000001", "running", 10);
  const second = row("000000000002", "running", 12);
  const older = row("000000000003", "done", 1, 5);
  const newer = row("000000000004", "stopped", 8, 9);
  const rows = subagentsInListOrder([older, second, newer, first]);
  assert.deepEqual(rows, [first, second, newer, older]);
  // The list it was given is not put in order itself: the thread keeps the rows where they happened.
  const given = [older, second];
  subagentsInListOrder(given);
  assert.equal(given[0], older);
});

test("sub-agents: how long a sub-agent has run counts to now while it runs and to its end once it has", () => {
  assert.equal(subagentSeconds(row(ID, "running", 40), 90.4), 50);
  assert.equal(subagentSeconds(row(ID, "done", 40, 70), 90), 30);
  // A row that never heard when its run began says no time rather than a time counted from the epoch.
  assert.equal(subagentSeconds(row(ID, "running"), 90), 0);
  // A clock that is behind the start is not a negative run.
  assert.equal(subagentSeconds(row(ID, "running", 40), 30), 0);
});

test("sub-agents: each way a run can stand has its own word, and no two share one", () => {
  const keys = (["running", "done", "failed", "interrupted", "stopped"] as const).map(subagentStatusKey);
  assert.deepEqual(keys, ["subagentRunning", "subagentDone", "subagentFailed", "subagentInterrupted", "subagentStopped"]);
});

test("sub-agents: resuming an existing agentId reopens its card in place without duplicating", () => {
  const initial = foldSubagentStart([], "sa-1", { type: "subagent_start", id: ID, name: "explore", description: "first task", startedAt: 40 }, 40);
  assert.equal(initial.length, 1);
  const ended = subagentEnded(initial, { type: "subagent_end", id: ID, status: "done" }, 60);
  assert.equal(ended[0].status, "done");
  assert.equal(ended[0].endedAt, 60);

  const resumed = foldSubagentStart(ended, "sa-2", { type: "subagent_start", id: ID, name: "explore", description: "", startedAt: 40, resumed: true }, 80);
  assert.equal(resumed.length, 1, "does not append a duplicate row for the same agentId");
  assert.equal(resumed[0].id, "sa-1", "keeps the original card identity");
  assert.equal(resumed[0].description, "first task", "preserves existing description when resumed event omits it");
  assert.equal(resumed[0].status, "running");
  assert.equal(resumed[0].startedAt, 40);
  assert.equal(resumed[0].endedAt, undefined);
});

test("sub-agents: each run keeps one mascot flavour, a new run takes another, and runs together never share one", () => {
  const run = (agentId: string, name: string, startedAt = 1): SubagentRow => ({
    id: `sa-${agentId}`, kind: "subagent", agentId, name, description: "", status: "running", startedAt,
  });
  const rows = [
    run("0a1b2c3d4e5f", "advisor"),
    run("1a1b2c3d4e5f", "reviewer"),
    run("2a1b2c3d4e5f", "explore"),
    run("3a1b2c3d4e5f", "advisor"),
    run("4a1b2c3d4e5f", "guard"),
    run("5a1b2c3d4e5f", "detective"),
  ];
  const flavours = subagentFlavours(rows, 5);
  // Runs appearing together spread over the flavours: the first five are all different.
  const firstFive = rows.slice(0, 5).map((row) => flavours.get(row.agentId));
  assert.equal(new Set(firstFive).size, 5, `expected five distinct flavours, got ${firstFive.join(",")}`);
  // A new run of the same role (a new agentId) gets a different flavour from the earlier run.
  assert.notEqual(flavours.get(rows[3].agentId), flavours.get(rows[0].agentId));
  // A resumed run keeps its agentId, so it keeps its flavour, and a prefix gives the same one.
  const resumed = subagentFlavours([rows[0], run(rows[0].agentId, "advisor", 2)], 5);
  assert.equal(resumed.get(rows[0].agentId), flavours.get(rows[0].agentId));
  assert.equal(subagentFlavours(rows.slice(0, 1), 5).get(rows[0].agentId), flavours.get(rows[0].agentId));
  // A flavour is always inside the palette.
  for (const value of flavours.values()) assert.ok(Number.isInteger(value) && value >= 0 && value < 5);
});
