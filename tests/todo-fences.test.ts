import { test } from "node:test";
import assert from "node:assert/strict";

import { parseTodoBlock } from "../src/agent.js";

/** A top-level fence as the model writes it. */
const fence = (body: string, ticks = "```"): string => `${ticks}todo\n${body}\n${ticks}`;

const plan = (title: string, status = "pending"): string => JSON.stringify([{ title, status }]);

test("todo: a todo fence nested in a four-backtick block is quoted, not adopted", () => {
  const quoted = [
    "Here is the format the prompt uses:",
    "",
    "````markdown",
    "```todo",
    plan("Quoted plan"),
    "```",
    "````",
    "",
    "Nothing has been planned yet.",
  ].join("\n");
  assert.equal(parseTodoBlock(quoted), null);
});

test("todo: a todo fence inside a tilde block is quoted too", () => {
  const quoted = ["~~~", "```todo", plan("Quoted plan"), "```", "~~~"].join("\n");
  assert.equal(parseTodoBlock(quoted), null);
});

test("todo: a top-level fence is still adopted", () => {
  assert.deepEqual(parseTodoBlock(`Plan:\n\n${fence(plan("Fix the parser", "in-progress"))}\n\nGo.`), [
    { id: "0", title: "Fix the parser", status: "in-progress" },
  ]);
});

test("todo: two top-level fences still take the last one", () => {
  const reply = `${fence(plan("Stale plan"))}\n\nActually:\n\n${fence(plan("Current plan", "in-progress"))}`;
  assert.deepEqual(parseTodoBlock(reply), [
    { id: "0", title: "Current plan", status: "in-progress" },
  ]);
});

test("todo: a top-level fence after a closed quoted block is adopted again", () => {
  const reply = [
    "````markdown",
    "```todo",
    plan("Quoted plan"),
    "```",
    "````",
    "",
    fence(plan("Real plan")),
  ].join("\n");
  assert.deepEqual(parseTodoBlock(reply), [{ id: "0", title: "Real plan", status: "pending" }]);
});

test("todo: an unclosed outer fence keeps a following todo block quoted", () => {
  const reply = ["````markdown", "```todo", plan("Quoted plan"), "```"].join("\n");
  assert.equal(parseTodoBlock(reply), null);
});

test("todo: four backticks around a todo fence do not count as a plan", () => {
  // The outer fence is the longer run, so the inner three-backtick line is body.
  const quoted = ["````", "```todo", plan("Quoted plan"), "```", "````"].join("\n");
  assert.equal(parseTodoBlock(quoted), null);
});

test("todo: the existing validation still applies to the last top-level fence", () => {
  // An earlier valid plan and a later broken one: the broken one wins and fails as a whole.
  const reply = `${fence(plan("Good plan"))}\n\n${fence("[{title: 'not json'}]")}`;
  assert.equal(parseTodoBlock(reply), null);
});
