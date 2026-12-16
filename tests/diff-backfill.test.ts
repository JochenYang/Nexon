import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  backfillFileDiffs, diffCachePath, loadDiffCache, replayFileDiffs, saveDiffCache, transcriptFileCalls,
} from "../src/diff-backfill.js";
import { SessionStore } from "../src/session.js";
import { WebHub } from "../src/server.js";
import type { ChatMessage } from "../src/types.js";

function hunksText(diff: { hunks: Array<{ lines: string[] }> } | undefined): string[] {
  return (diff?.hunks ?? []).flatMap((hunk) => hunk.lines);
}

function call(id: string, name: string, args: Record<string, unknown>): ChatMessage["tool_calls"] {
  return [{ id, name, arguments: args }];
}

test("replayFileDiffs: a write then an edit shows the edit on the file the session itself wrote", () => {
  const content = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
  const after = content.replace("line 6", "LINE 6!");
  const messages: ChatMessage[] = [
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: call("c1", "write", { path: "a.txt", content }) },
    { role: "tool", tool_call_id: "c1", content: `[write] a.txt: wrote ${Buffer.byteLength(content)} bytes.` },
    { role: "assistant", content: null, tool_calls: call("c2", "edit", {
      path: "a.txt", edits: [{ oldText: "line 6", newText: "LINE 6!" }],
    }) },
    { role: "tool", tool_call_id: "c2", content: `[edit] a.txt: 1 replacement(s), ${Buffer.byteLength(after)} bytes.` },
  ];
  const calls = transcriptFileCalls(messages);
  assert.equal(calls.length, 2);
  const diffs = replayFileDiffs(calls);
  assert.equal(diffs[0]?.additions, 10);
  assert.equal(diffs[0]?.deletions, 0);
  const edit = diffs[1];
  assert.ok(edit);
  assert.equal(edit.path, "a.txt");
  assert.equal(edit.additions, 1);
  assert.equal(edit.deletions, 1);
  // Context lines keep the real line numbers in the file.
  assert.deepEqual(hunksText(edit), [" line 3", " line 4", " line 5", "-line 6", "+LINE 6!", " line 7", " line 8", " line 9"]);
  assert.equal(edit.hunks[0]!.oldStart, 3);
  assert.equal(edit.hunks[0]!.newStart, 3);
});

test("replayFileDiffs: failed calls change nothing, and an edit over unknown content shows its replacements", () => {
  const messages: ChatMessage[] = [
    { role: "assistant", content: null, tool_calls: call("c1", "edit", {
      path: "pre-existing.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }],
    }) },
    { role: "tool", tool_call_id: "c1", content: "[edit] pre-existing.txt: 1 replacement(s), 12 bytes." },
    { role: "assistant", content: null, tool_calls: call("c2", "edit", {
      path: "pre-existing.txt", edits: [{ oldText: "x", newText: "x" }],
    }) },
    { role: "tool", tool_call_id: "c2", content: "[edit] pre-existing.txt: edit #1: oldText and newText are identical; nothing was written." },
  ];
  const diffs = replayFileDiffs(transcriptFileCalls(messages));
  assert.ok(diffs[0]);
  assert.deepEqual(hunksText(diffs[0]), ["-alpha", "+ALPHA"]);
  assert.equal(diffs[0]!.additions, 1);
  assert.equal(diffs[0]!.deletions, 1);
  assert.equal(diffs[1], undefined, "a refused edit wrote nothing");
});

test("backfillFileDiffs: old journal rows get diffs, existing diffs stay, cache answers the next read", () => {
  const transcript: ChatMessage[] = [
    { role: "assistant", content: null, tool_calls: call("c1", "write", { path: "a.txt", content: "one\ntwo\n" }) },
    { role: "tool", tool_call_id: "c1", content: "[write] a.txt: wrote 8 bytes." },
    { role: "assistant", content: null, tool_calls: call("c2", "edit", {
      path: "a.txt", edits: [{ oldText: "two", newText: "TWO" }],
    }) },
    { role: "tool", tool_call_id: "c2", content: "[edit] a.txt: 1 replacement(s), 8 bytes." },
  ];
  const ownDiff = { path: "a.txt", additions: 9, deletions: 9, truncated: false, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-x", "+y"] }] };
  const events: Array<Record<string, unknown>> = [
    { type: "tool", name: "write", args: { path: "a.txt" }, output: "[write] a.txt: wrote 8 bytes.", ok: true, at: 1 },
    { type: "tool", name: "edit", args: { path: "a.txt" }, output: "[edit] a.txt: 1 replacement(s), 8 bytes.", ok: true, at: 2 },
    { type: "tool", name: "edit", args: { path: "a.txt" }, output: "[edit] a.txt: 1 replacement(s), 8 bytes.", ok: true, at: 3, diff: ownDiff },
    { type: "tool", name: "write", args: { path: ".env" }, output: "[write] .env: wrote 8 bytes.", ok: true, at: 4 },
    { type: "tool", name: "edit", args: { path: "a.txt" }, output: "[edit] a.txt: failed.", ok: false, at: 5 },
  ];
  const cache = new Map();
  assert.equal(backfillFileDiffs(events, transcript, cache), true);
  assert.equal(cache.size, 2);
  assert.equal((events[0]!.diff as { additions: number }).additions, 2);
  assert.deepEqual(hunksText(events[1]!.diff as { hunks: Array<{ lines: string[] }> }), [" one", "-two", "+TWO"]);
  assert.equal(events[2]!.diff, ownDiff, "a row that already had a diff is left alone");
  assert.equal(events[3]!.diff, undefined, "a credential file never gets a diff");
  assert.equal(events[4]!.diff, undefined);

  // A second read has no transcript to rebuild from, yet the cache restores the same rows.
  const again: Array<Record<string, unknown>> = [
    { type: "tool", name: "write", args: { path: "a.txt" }, output: "[write] a.txt: wrote 8 bytes.", ok: true, at: 1 },
    { type: "tool", name: "edit", args: { path: "a.txt" }, output: "[edit] a.txt: 1 replacement(s), 8 bytes.", ok: true, at: 2 },
  ];
  assert.equal(backfillFileDiffs(again, [], cache), false);
  assert.equal((again[0]!.diff as { additions: number }).additions, 2);
  assert.equal((again[1]!.diff as { additions: number }).additions, 1);
});

test("the diff cache round-trips and ignores a damaged or older file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-diff-cache-"));
  try {
    const file = path.join(dir, "tool-diffs.json");
    const cache = new Map([["write|1|a.txt", {
      path: "a.txt", additions: 1, deletions: 0, truncated: false,
      hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ["+x"] }],
    }]]);
    saveDiffCache(file, cache);
    const loaded = loadDiffCache(file);
    assert.equal(loaded.size, 1);
    assert.deepEqual(loaded.get("write|1|a.txt"), cache.get("write|1|a.txt"));
    fs.writeFileSync(file, JSON.stringify({ version: 0, entries: { old: { path: "x" } } }), "utf8");
    assert.equal(loadDiffCache(file).size, 0, "an older version is rebuilt instead of trusted");
    fs.writeFileSync(file, "{not json", "utf8");
    assert.equal(loadDiffCache(file).size, 0);
    assert.equal(diffCachePath("/s/log/journal.jsonl").replace(/\\/g, "/"), "/s/log/tool-diffs.json");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("history() fills a diff on an old write/edit row from the transcript and keeps it beside the journal", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-legacy-diff-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-legacy-diff-cwd-"));
  try {
    const store = new SessionStore(home);
    const record = store.create(cwd);
    const dir = store.dir(record.id);
    fs.mkdirSync(path.join(dir, "log"), { recursive: true });
    const transcript: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "change the file" },
      { role: "assistant", content: null, tool_calls: [
        { id: "c1", name: "write", arguments: { path: "a.txt", content: "one\ntwo\nthree\nfour\nfive\n" } },
        { id: "c2", name: "edit", arguments: { path: "a.txt", edits: [{ oldText: "three", newText: "THREE" }] } },
      ] },
      { role: "tool", tool_call_id: "c1", content: "[write] a.txt: wrote 24 bytes." },
      { role: "tool", tool_call_id: "c2", content: "[edit] a.txt: 1 replacement(s), 24 bytes." },
    ];
    fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify(transcript), "utf8");
    fs.writeFileSync(path.join(dir, "log", "journal.jsonl"), [
      JSON.stringify({ type: "user", text: "change the file", n: 1, at: 900 }),
      JSON.stringify({
        type: "tool", name: "write", args: { command: 'write {"path":"a.txt","bytes":24}', path: "a.txt" },
        done: true, ok: true, status: "", output: "[write] a.txt: wrote 24 bytes.", at: 1000.25,
      }),
      JSON.stringify({
        type: "tool", name: "edit", args: { command: 'edit {"path":"a.txt","edits":1}', path: "a.txt" },
        done: true, ok: true, status: "", output: "[edit] a.txt: 1 replacement(s), 24 bytes.", at: 1001.5,
      }),
    ].join("\n") + "\n", "utf8");

    const hub = new WebHub({ store });
    const controller = hub.controller(record.id);
    assert.ok(controller);
    try {
      const rows = controller.history().filter((event) => event.type === "tool");
      assert.equal(rows.length, 2);
      assert.equal((rows[0]!.diff as { additions: number }).additions, 5);
      assert.deepEqual(hunksText(rows[1]!.diff as { hunks: Array<{ lines: string[] }> }), [" one", " two", "-three", "+THREE", " four", " five"]);
    } finally {
      controller.close();
    }
    assert.equal(fs.existsSync(diffCachePath(path.join(dir, "log", "journal.jsonl"))), true, "the rebuilt diffs are cached");

    // Without the transcript's calls, the cache alone still answers a reopened conversation.
    fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify([{ role: "system", content: "sys" }]), "utf8");
    const reopened = new WebHub({ store }).controller(record.id);
    assert.ok(reopened);
    try {
      const rows = reopened.history().filter((event) => event.type === "tool");
      assert.equal((rows[0]!.diff as { additions: number }).additions, 5);
      assert.equal((rows[1]!.diff as { deletions: number }).deletions, 1);
    } finally {
      reopened.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
