import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { searchSessions, searchSessionsDetailed } from "../src/search.js";
import type { SearchHit } from "../src/search.js";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-search-"));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

interface SessionOptions {
  title?: string;
  updated?: number;
  archived?: boolean;
  transcript?: unknown;
  journal?: Array<Record<string, unknown>>;
}

function session(home: string, id: string, opts: SessionOptions = {}): string {
  const dir = path.join(home, "sessions", id);
  fs.mkdirSync(path.join(dir, "log"), { recursive: true });
  const record = {
    id,
    title: opts.title ?? id,
    cwd: "/work",
    project: null,
    created: opts.updated ?? 1000,
    updated: opts.updated ?? 1000,
    asked: 0,
    turns: 0,
    pinned: false,
    archived: opts.archived === true,
  };
  fs.writeFileSync(path.join(dir, "info.json"), JSON.stringify(record, null, 1));
  if (opts.transcript !== undefined) {
    fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify(opts.transcript, null, 1));
  }
  if (opts.journal) {
    fs.writeFileSync(
      path.join(dir, "log", "journal.jsonl"),
      opts.journal.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    );
  }
  return dir;
}

function kinds(hits: SearchHit[]): string[] {
  return hits.map((hit) => hit.kind);
}

test("search: single term, multi-term, case-insensitive, snippet markers and empty query", () => {
  const home = tmp();
  try {
    session(home, "s1", {
      title: "First session",
      updated: 1000,
      transcript: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "Hello World, how are you?" },
        { role: "assistant", content: "I can see the World from here." },
      ],
    });

    const hello = searchSessions(home, "hello");
    assert.equal(hello.length, 1);
    assert.equal(hello[0].sessionId, "s1");
    assert.equal(hello[0].title, "First session");
    assert.equal(hello[0].kind, "user");
    assert.ok(hello[0].snippet.includes("⟦Hello⟧"), `snippet=${hello[0].snippet}`);

    const both = searchSessions(home, "hello world");
    assert.equal(both.length, 1, "both words must be in the same record");

    const world = searchSessions(home, "WORLD");
    assert.equal(world.length, 2, "case-insensitive across two messages");
    assert.deepEqual(new Set(kinds(world)), new Set(["user", "assistant"]));
    for (const hit of world) {
      assert.ok(hit.snippet.includes("⟦"), "every hit is highlighted");
      assert.ok(hit.snippet.includes("⟧"));
    }

    assert.deepEqual(searchSessions(home, "   "), []);
    assert.deepEqual(searchSessions(home, "absent"), []);
  } finally {
    cleanup(home);
  }
});

test("search: archived sessions are hidden unless requested", () => {
  const home = tmp();
  try {
    session(home, "active", {
      updated: 2000,
      transcript: [{ role: "user", content: "needle in the active session" }],
    });
    session(home, "archived", {
      updated: 3000,
      archived: true,
      transcript: [{ role: "user", content: "needle in the archived session" }],
    });

    const visible = searchSessions(home, "needle");
    assert.equal(visible.length, 1);
    assert.equal(visible[0].sessionId, "active");

    const all = searchSessions(home, "needle", { includeArchived: true });
    assert.equal(all.length, 2);
    assert.deepEqual(new Set(all.map((hit) => hit.sessionId)), new Set(["active", "archived"]));
    assert.equal(all[0].sessionId, "archived", "newest first");
  } finally {
    cleanup(home);
  }
});

test("search: corrupt sessions are skipped, limit works, order is newest first", () => {
  const home = tmp();
  try {
    session(home, "newest", { updated: 3000, transcript: [{ role: "user", content: "alpha one" }] });
    session(home, "middle", { updated: 2000, transcript: [{ role: "assistant", content: "alpha two" }] });
    session(home, "oldest", { updated: 1000, transcript: [{ role: "user", content: "alpha three" }] });

    // A folder whose info.json is not JSON.
    const brokenInfo = path.join(home, "sessions", "broken-info");
    fs.mkdirSync(brokenInfo, { recursive: true });
    fs.writeFileSync(path.join(brokenInfo, "info.json"), "{not json");

    // A valid session id whose transcript is not JSON.
    session(home, "broken-transcript", { updated: 4000 });
    fs.writeFileSync(path.join(home, "sessions", "broken-transcript", "transcript.json"), "{not an array");

    const all = searchSessions(home, "alpha");
    assert.equal(all.length, 3);
    assert.deepEqual(all.map((hit) => hit.sessionId), ["newest", "middle", "oldest"]);
    assert.ok(all[0].at >= all[1].at && all[1].at >= all[2].at);

    const limited = searchSessions(home, "alpha", { limit: 2 });
    assert.equal(limited.length, 2);
    assert.deepEqual(limited.map((hit) => hit.sessionId), ["newest", "middle"]);

    const detailed = searchSessionsDetailed(home, "alpha");
    assert.ok(detailed.stats.skippedSessions >= 2, `stats=${JSON.stringify(detailed.stats)}`);
  } finally {
    cleanup(home);
  }
});

test("search: journal timestamps, note kind and per-message ordering", () => {
  const home = tmp();
  try {
    session(home, "journaled", {
      title: "Journaled",
      updated: 5000,
      // A transcript exists, but the journal is the preferred source.
      transcript: [{ role: "user", content: "transcript only needle" }],
      journal: [
        { type: "user", text: "one needle", at: 100 },
        { type: "tool", name: "bash", args: { command: "grep needle" }, output: "needle found", at: 200 },
        { type: "assistant", text: "needle answer", at: 300 },
        { type: "compaction", note: "context compacted" },
        { type: "turn_end", status: "done", at: 500 },
      ],
    });

    const hits = searchSessions(home, "needle");
    assert.equal(hits.length, 3, "journal only, transcript not double-counted");
    assert.deepEqual(kinds(hits), ["assistant", "tool", "user"]);
    assert.deepEqual(hits.map((hit) => hit.at), [300_000, 200_000, 100_000], "seconds normalized to ms");
    assert.equal(hits[0].title, "Journaled");

    const note = searchSessions(home, "compacted");
    assert.equal(note.length, 1);
    assert.equal(note[0].kind, "note");
    assert.ok(note[0].snippet.includes("⟦compacted⟧"));
    assert.equal(note[0].at, 5000,
      "journal entries without their own `at` fall back to the session's updated time");
  } finally {
    cleanup(home);
  }
});

test("search: files over 5 MB are skipped without throwing", () => {
  const home = tmp();
  try {
    session(home, "huge", { updated: 1000 });
    const journal = path.join(home, "sessions", "huge", "log", "journal.jsonl");
    const padding = "x".repeat(5 * 1024 * 1024 + 512);
    fs.writeFileSync(
      journal,
      JSON.stringify({ type: "user", text: `needle ${padding}`, at: 1 }) + "\n",
    );

    assert.ok(fs.statSync(journal).size > 5 * 1024 * 1024);

    const hits = searchSessions(home, "needle");
    assert.deepEqual(hits, []);

    const detailed = searchSessionsDetailed(home, "needle");
    assert.ok(detailed.stats.skippedFiles >= 1, `stats=${JSON.stringify(detailed.stats)}`);
  } finally {
    cleanup(home);
  }
});

test("search: control characters in snippets are escaped", () => {
  const home = tmp();
  try {
    session(home, "controls", {
      transcript: [{ role: "user", content: "before\u0000after needle line\nnext" }],
    });
    const [hit] = searchSessions(home, "needle");
    assert.ok(hit);
    assert.equal(hit.snippet.includes("\u0000"), false, "raw NUL never reaches the UI");
    assert.ok(hit.snippet.includes("\\u0000"));
    assert.ok(hit.snippet.includes("\\n"));
  } finally {
    cleanup(home);
  }
});

test("search: the snippet window is cut from the string the index was found in", () => {
  const home = tmp();
  try {
    // "İ".toLowerCase() is two code units, so an index taken from the folded copy
    // is one past the real match in the original text.
    const needle = "İSTANBUL";
    const text = `${"x".repeat(100)}İ${"z".repeat(20)}${needle}${"y".repeat(100)}`;
    session(home, "folded", { transcript: [{ role: "user", content: text }] });

    const [hit] = searchSessions(home, needle);
    assert.ok(hit, "the record matches");
    // Exactly 60 characters of context on each side of the match (SNIPPET_RADIUS).
    assert.equal(hit.snippet, `…${"x".repeat(39)}İ${"z".repeat(20)}⟦${needle}⟧${"y".repeat(60)}…`);
  } finally {
    cleanup(home);
  }
});
