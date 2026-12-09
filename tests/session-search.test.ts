import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionStore } from "../src/session.js";
import { searchSessionsDetailed } from "../src/search.js";
import {
  runSessionSearch, SESSION_SEARCH_MAX_QUERY_CHARS, SESSION_SEARCH_MAX_QUERY_TERMS,
  SESSION_SEARCH_MAX_ROW_CHARS, SESSION_SEARCH_MAX_ROWS,
} from "../src/tools/session-search.js";

function tempHome(prefix = "nexon-session-search-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface Row { type: string; text?: string; name?: string; output?: string; at?: number }

function makeSession(home: string, title: string, rows: Row[], kind?: "assistant"): string {
  const store = new SessionStore(home);
  const record = store.create(path.join(home, "workspaces", "x"), null, kind ? { kind } : {});
  store.patch(record.id, { title });
  const journal = path.join(store.dir(record.id), "log", "journal.jsonl");
  fs.writeFileSync(journal, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
  return record.id;
}

function rowLines(text: string): string[] {
  return text.split("\n").filter((line) => line.startsWith("- "));
}

test("session_search: browse, discover, read, scroll and search-in-session", () => {
  const home = tempHome();
  try {
    const a = makeSession(home, "Release notes", [
      { type: "user", text: "alpha launch checklist", at: 1_700_000_000 },
      { type: "assistant", text: "beta answered alpha", at: 1_700_000_010 },
      { type: "tool", name: "bash", output: "gamma from the tool", at: 1_700_000_020 },
    ]);
    const b = makeSession(home, "Other work", [
      { type: "user", text: "delta alpha question", at: 1_700_000_030 },
      { type: "assistant", text: "epsilon", at: 1_700_000_040 },
    ]);

    const browse = runSessionSearch({}, { home });
    assert.equal(browse.ok, true);
    assert.ok(browse.text.includes(a) && browse.text.includes(b), browse.text);
    assert.ok(browse.text.includes("Release notes") && browse.text.includes("Other work"), browse.text);

    const discover = runSessionSearch({ query: "alpha" }, { home });
    assert.equal(discover.ok, true);
    assert.ok(discover.text.includes(a), discover.text);
    assert.ok(discover.text.includes(b), discover.text);

    const read = runSessionSearch({ sessionId: a }, { home });
    assert.equal(read.ok, true);
    assert.match(read.text, /Session \w+/, read.text);
    assert.ok(read.text.includes("3 messages"), read.text);
    assert.ok(read.text.includes("m1") && read.text.includes("m3"), read.text);
    assert.ok(read.text.includes("alpha launch checklist"));

    const scroll = runSessionSearch({ sessionId: a, aroundMessageId: "m2", window: 1 }, { home });
    assert.equal(scroll.ok, true);
    assert.ok(scroll.text.includes("m1") && scroll.text.includes("m2") && scroll.text.includes("m3"), scroll.text);
    assert.ok(!scroll.text.includes("m4"), "only the window is returned");

    const inside = runSessionSearch({ sessionId: a, query: "alpha" }, { home });
    assert.equal(inside.ok, true);
    assert.ok(inside.text.includes(a), inside.text);
    assert.ok(!inside.text.includes(b), "the other session is not searched");

    const assistantId = makeSession(home, "Assistant", [
      { type: "user", text: "assistant-only-unique-term" },
    ], "assistant");
    const own = runSessionSearch({ query: "assistant-only-unique-term" }, { home });
    assert.ok(own.text.includes(assistantId), "the assistant's own session is included like any other");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("session_search: unknown ids and malformed arguments are readable refusals", () => {
  const home = tempHome();
  try {
    const cases: unknown[] = [
      { sessionId: "no-such-session" },
      { aroundMessageId: "m1" },
      { sessionId: "x", window: "wide" },
      { sessionId: 42 },
      { query: 42 },
      "not an object",
    ];
    for (const args of cases) {
      const result = runSessionSearch(args, { home });
      assert.equal(result.ok, false, JSON.stringify(args));
      assert.match(result.text, /^\[session_search\] /, result.text);
      assert.ok(!/Cannot read|undefined is not/.test(result.text), result.text);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("session_search: every shape is bounded to 20 rows of 400 characters", () => {
  const home = tempHome();
  try {
    const long = "x".repeat(1_000);
    const rows: Row[] = [];
    for (let i = 0; i < 30; i += 1) {
      rows.push({ type: i % 2 === 0 ? "user" : "assistant", text: `bounded ${long}`, at: 1_700_000_000 + i });
    }
    const id = makeSession(home, "Long session", rows);
    const read = runSessionSearch({ sessionId: id }, { home });
    assert.equal(read.ok, true);
    const readRows = rowLines(read.text);
    assert.ok(readRows.length <= SESSION_SEARCH_MAX_ROWS, `read rows: ${readRows.length}`);
    for (const line of readRows) assert.ok(line.length <= SESSION_SEARCH_MAX_ROW_CHARS, `row too long: ${line.length}`);
    assert.ok(read.text.includes("Head:") && read.text.includes("Tail"), "head and tail are both shown");

    const scroll = runSessionSearch({ sessionId: id, aroundMessageId: "m15", window: 10 }, { home });
    assert.equal(scroll.ok, true);
    assert.ok(rowLines(scroll.text).length <= SESSION_SEARCH_MAX_ROWS, "scroll is bounded");

    // More sessions than the browse bound, each with a long title.
    for (let i = 0; i < 25; i += 1) makeSession(home, `Session ${i} ${long}`, [{ type: "user", text: `small ${i}` }]);
    const browse = runSessionSearch({}, { home });
    const browseRows = rowLines(browse.text);
    assert.ok(browseRows.length <= SESSION_SEARCH_MAX_ROWS, `browse rows: ${browseRows.length}`);
    for (const line of browseRows) assert.ok(line.length <= SESSION_SEARCH_MAX_ROW_CHARS);

    const discover = runSessionSearch({ query: "bounded" }, { home });
    assert.ok(rowLines(discover.text).length <= SESSION_SEARCH_MAX_ROWS, "discover is bounded");
    for (const line of rowLines(discover.text)) assert.ok(line.length <= SESSION_SEARCH_MAX_ROW_CHARS);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("session_search: a lookup is a question — an over-long one is refused, and nothing it returns carries a credential", () => {
  const home = tempHome();
  try {
    const tooLong = runSessionSearch({ query: "x".repeat(SESSION_SEARCH_MAX_QUERY_CHARS + 1) }, { home });
    assert.equal(tooLong.ok, false);
    assert.match(tooLong.text, /too long/);
    const tooMany = runSessionSearch({ query: Array.from({ length: SESSION_SEARCH_MAX_QUERY_TERMS + 1 }, (_, at) => `t${at}`).join(" ") }, { home });
    assert.equal(tooMany.ok, false);
    assert.match(tooMany.text, /too many terms/);

    const secret = "hunter2secret";
    const id = makeSession(home, "With a key", [
      { type: "user", text: "run it", at: 1_700_000_000 },
      { type: "tool", name: "bash", output: `GITHUB_TOKEN=${secret}`, at: 1_700_000_010 },
      { type: "approval_request", command: `curl -H "Authorization: Bearer ${secret}" https://example.invalid`, at: 1_700_000_020 },
    ]);
    for (const args of [{ sessionId: id }, { query: secret }, { sessionId: id, query: secret }]) {
      const result = runSessionSearch(args, { home });
      assert.ok(!result.text.includes(secret), `${JSON.stringify(args)} -> ${result.text}`);
    }
    const hits = searchSessionsDetailed(home, secret, { limit: 20 });
    assert.equal(hits.hits.length, 0, "the page's search does not find a credential either");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("session_search: a conversation that must name a session is refused without one", () => {
  const home = tempHome();
  try {
    const id = makeSession(home, "Earlier work", [
      { type: "user", text: "the earlier question", at: 1_700_000_000 },
      { type: "assistant", text: "the earlier answer", at: 1_700_000_010 },
    ]);
    const options = { home, requireSessionId: true };

    const nothing = runSessionSearch({}, options);
    assert.equal(nothing.ok, false);
    assert.match(nothing.text, /one session at a time/, nothing.text);
    assert.match(nothing.text, /sessionId/, "the refusal says what to pass");

    const discover = runSessionSearch({ query: "earlier" }, options);
    assert.equal(discover.ok, false, "searching every conversation is not this conversation's job");
    assert.match(discover.text, /one session at a time/, discover.text);

    const read = runSessionSearch({ sessionId: id }, options);
    assert.equal(read.ok, true);
    assert.ok(read.text.includes("the earlier question"), read.text);

    const inside = runSessionSearch({ sessionId: id, query: "answer" }, options);
    assert.equal(inside.ok, true);
    assert.ok(inside.text.includes("answer"), inside.text);

    const around = runSessionSearch({ sessionId: id, aroundMessageId: "m1" }, options);
    assert.equal(around.ok, true);
    assert.ok(around.text.includes("m1"), around.text);

    // The assistant keeps the whole tool.
    const browse = runSessionSearch({}, { home });
    assert.equal(browse.ok, true);
    assert.ok(browse.text.includes(id), browse.text);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("session_search: a credential a person or the model wrote is hidden in the rows", () => {
  const home = tempHome();
  try {
    const secret = "hunter2secret";
    const id = makeSession(home, "With keys in the text", [
      { type: "user", text: `export GITHUB_TOKEN=${secret} && run it`, at: 1_700_000_000 },
      { type: "assistant", text: `I would run it with --token=${secret}`, at: 1_700_000_010 },
    ]);
    for (const args of [{ sessionId: id }, { sessionId: id, aroundMessageId: "m1" }, { sessionId: id, query: "token" }]) {
      const result = runSessionSearch(args, { home });
      assert.equal(result.ok, true);
      assert.ok(!result.text.includes(secret), `${JSON.stringify(args)} -> ${result.text}`);
      assert.ok(result.text.includes("[redacted]"), `${JSON.stringify(args)} -> ${result.text}`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("session_search: a credential in a session title is hidden in every shape", () => {
  const home = tempHome();
  try {
    // A session's title is the first user message's first line or the model's own name, so a first
    // message that starts with `GITHUB_TOKEN=…` puts the credential in the title verbatim.
    const secret = "hunter2secret";
    const id = makeSession(home, `GITHUB_TOKEN=${secret}`, [
      { type: "user", text: "alpha titled question", at: 1_700_000_000 },
      { type: "assistant", text: "alpha titled answer", at: 1_700_000_010 },
    ]);
    const shapes: Array<{ name: string; args: unknown }> = [
      { name: "browse", args: {} },
      { name: "discover", args: { query: "alpha" } },
      { name: "read", args: { sessionId: id } },
      { name: "search-in-session", args: { sessionId: id, query: "alpha" } },
    ];
    for (const shape of shapes) {
      const result = runSessionSearch(shape.args, { home });
      assert.equal(result.ok, true, shape.name);
      assert.equal(result.text.includes(secret), false, `${shape.name}: ${result.text}`);
    }
    const browse = runSessionSearch({}, { home });
    assert.ok(browse.text.includes("GITHUB_TOKEN=[redacted]"), browse.text);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
