import assert from "node:assert/strict";
import { test } from "node:test";
import { rankTools, scoreTool } from "../src/tool-search.js";

const tools = [
  { name: "fetch", description: "Fetch a web page over http(s) and return it as plain text." },
  { name: "websearch", description: "Search the web for a query and return results." },
  { name: "session_search", description: "Search past conversations by a phrase." },
  { name: "schedule", description: "Run a saved task on a timer." },
];

test("a query finds the tool that does the job, by name or by description", () => {
  assert.equal(rankTools("search the web", tools, 3)[0]?.name, "websearch",
    "the description names the job even when the query is not a tool name");
  assert.deepEqual(rankTools("websearch", tools, 3).map((row) => row.name), ["websearch"]);
  assert.deepEqual(rankTools("fetch a page", tools, 3).map((row) => row.name), ["fetch"]);
});

test("a query with no shared word returns nothing rather than an arbitrary list", () => {
  assert.deepEqual(rankTools("deploy kubernetes", tools, 3), []);
  assert.deepEqual(rankTools("", tools, 3), []);
});

test("the name outweighs the description, and the list is capped", () => {
  const named = { name: "websearch", description: "Search the web." };
  const described = { name: "lookup", description: "Search the web." };
  assert.ok(scoreTool(["search"], named) > scoreTool(["search"], described), "a name hit counts more than a description hit");
  assert.equal(rankTools("search", tools, 1).length, 1);
});

test("Chinese text is matched by character pairs, which need no spaces", () => {
  const chinese = [
    { name: "websearch", description: "搜索网页并返回结果。" },
    { name: "schedule", description: "定时运行一个保存的任务。" },
  ];
  assert.deepEqual(rankTools("搜索网页", chinese, 3).map((row) => row.name), ["websearch"]);
  assert.deepEqual(rankTools("定时任务", chinese, 3).map((row) => row.name), ["schedule"]);
});
