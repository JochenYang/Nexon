import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  appendDurableLine, flushSession, repairJournalTail, requestSnapshotFromEvents, requestSnapshotFromJournal,
  SessionStore,
} from "../src/session.js";
import type { ChatMessage } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

function readJournal(dir: string): string {
  return fs.readFileSync(path.join(dir, "log", "journal.jsonl"), "utf8");
}

test("durability: SessionStore writes and the explicit flush/barrier fsync records and artifacts", () => {
  const root = tmp("nexon-durable-fsync-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const original = fs.fsyncSync;
  let calls = 0;
  (fs as unknown as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = ((...args: Parameters<typeof fs.fsyncSync>) => {
    calls += 1;
    return original.apply(fs, args);
  }) as typeof fs.fsyncSync;
  try {
    const store = new SessionStore(home);
    const record = store.create(work);
    assert.ok(calls > 0, "creating the record fsyncs its atomic write");
    assert.equal(JSON.parse(fs.readFileSync(path.join(store.dir(record.id), "info.json"), "utf8")).id, record.id);

    calls = 0;
    assert.equal(store.patch(record.id, { title: "durable title" })?.title, "durable title");
    assert.ok(calls > 0, "patching the record fsyncs its atomic write");
    assert.equal(store.get(record.id)?.title, "durable title");

    const dir = store.dir(record.id);
    fs.writeFileSync(path.join(dir, "transcript.json"), "[]\n", "utf8");
    fs.writeFileSync(path.join(dir, "log", "journal.jsonl"), `${JSON.stringify({ type: "user", text: "hi" })}\n`, "utf8");
    calls = 0;
    store.flush(record.id);
    assert.ok(calls >= 3, "flush fsyncs the record, transcript and journal");
    calls = 0;
    store.barrier();
    assert.ok(calls >= 3, "the barrier flushes every session's artifacts");
    calls = 0;
    flushSession(dir);
    assert.ok(calls >= 3, "the standalone flush function syncs the same artifacts");

    appendDurableLine(path.join(dir, "log", "journal.jsonl"), JSON.stringify({ type: "assistant", text: "durable" }));
    const rows = readJournal(dir).trim().split("\n").map((line) => JSON.parse(line) as { type: string });
    assert.deepEqual(rows.map((row) => row.type), ["user", "assistant"]);
  } finally {
    (fs as unknown as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = original;
    cleanup(root);
  }
});

test("crash tail repair: preserves the torn bytes and appends a bounded synthetic close, once", () => {
  const root = tmp("nexon-repair-tail-");
  try {
    const store = new SessionStore(root);
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const record = store.create(work);
    const dir = store.dir(record.id);
    const torn = [
      JSON.stringify({ type: "user", text: "hello", at: 1 }),
      JSON.stringify({ type: "approval_request", id: "approval-1", command: "ls", at: 2 }),
      JSON.stringify({ type: "ask_request", id: "ask-1", questions: [], at: 3 }),
      JSON.stringify({ type: "tool_start", name: "bash", args: { command: "pwd" }, callId: "call-1", at: 4 }),
      "{\"type\":\"assistant\",\"text\":\"half written",
    ].join("\n");
    fs.writeFileSync(path.join(dir, "log", "journal.jsonl"), torn, "utf8");

    const repaired = repairJournalTail(dir);
    assert.equal(repaired.repaired, true);
    assert.equal(repaired.partialTail, true);
    assert.equal(repaired.omitted, 0);
    assert.ok(repaired.appended > 0 && repaired.appended <= 8, "the synthetic close is bounded");
    const after = readJournal(dir);
    assert.ok(after.startsWith(torn), "no already-written byte is changed or truncated");
    const parsed = after.split("\n").map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    }).filter((row): row is Record<string, unknown> => row !== null);
    const synthetic = parsed.filter((row) => row.synthetic === true);
    assert.ok(synthetic.some((row) => row.type === "approval_result" && row.id === "approval-1" && row.allow === false));
    assert.ok(synthetic.some((row) => row.type === "ask_result" && row.id === "ask-1" && row.cancelled === true));
    assert.ok(synthetic.some((row) => row.type === "tool" && row.name === "bash" && row.ok === false));
    assert.ok(synthetic.some((row) => row.type === "turn_end" && row.status === "interrupted"));
    assert.equal(synthetic.at(-1)?.type, "finish", "the repair seals the tail");

    const second = repairJournalTail(dir);
    assert.equal(second.repaired, false);
    assert.equal(second.appended, 0);
    assert.equal(readJournal(dir), after, "a repaired journal is left byte-identical on the next open");

    // A complete JSON record that lost its trailing newline is still separated before the close.
    const noNewline = JSON.stringify({ type: "user", text: "no newline", at: 10 });
    fs.writeFileSync(path.join(dir, "log", "journal.jsonl"), noNewline, "utf8");
    assert.equal(repairJournalTail(dir).repaired, true);
    const closed = readJournal(dir);
    assert.ok(closed.startsWith(noNewline));
    const rows = closed.trim().split("\n").map((line) => JSON.parse(line) as { type: string });
    assert.deepEqual(rows.map((row) => row.type), ["user", "turn_end", "finish"]);
  } finally {
    cleanup(root);
  }
});

test("crash tail repair: a complete turn is untouched and an overflowing tail stays bounded", () => {
  const root = tmp("nexon-repair-bound-");
  try {
    const store = new SessionStore(root);
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const record = store.create(work);
    const dir = store.dir(record.id);
    const file = path.join(dir, "log", "journal.jsonl");
    const complete = [
      { type: "user", text: "hello", at: 1 },
      { type: "assistant", text: "hi", at: 2 },
      { type: "turn_end", status: "done", at: 3 },
      { type: "changes", files: [], at: 4 },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n";
    fs.writeFileSync(file, complete, "utf8");
    const untouched = repairJournalTail(dir);
    assert.deepEqual({ repaired: untouched.repaired, appended: untouched.appended, partialTail: untouched.partialTail }, {
      repaired: false, appended: 0, partialTail: false,
    });
    assert.equal(fs.readFileSync(file, "utf8"), complete);

    const flood = Array.from({ length: 30 }, (_, index) =>
      JSON.stringify({ type: "approval_request", id: `approval-${index}`, command: "ls", at: index }),
    ).join("\n") + "\n";
    fs.writeFileSync(file, flood, "utf8");
    const bounded = repairJournalTail(dir);
    assert.equal(bounded.repaired, true);
    assert.ok(bounded.appended <= 8, "the repair never appends more than the constant bound");
    assert.ok(bounded.omitted > 0, "requests that would exceed the bound are reported as omitted");
    const after = fs.readFileSync(file, "utf8");
    assert.ok(after.startsWith(flood));
    const again = repairJournalTail(dir);
    assert.equal(again.repaired, false, "the seal closes the region even when entries were omitted");
    assert.equal(fs.readFileSync(file, "utf8"), after);
  } finally {
    cleanup(root);
  }
});

test("request snapshot: rebuilt from surface journal events, ignoring log-only rows and a torn tail", () => {
  const root = tmp("nexon-request-snapshot-");
  try {
    const store = new SessionStore(root);
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const record = store.create(work);
    const dir = store.dir(record.id);
    const lines = [
      { type: "user", text: "hello", at: 1 },
      { type: "approval_request", id: "approval-1", command: "pwd", at: 2 },
      { type: "assistant", text: "working", at: 3 },
      { type: "model_call", usage: { promptTokens: 10 }, at: 4 },
      { type: "reasoning", text: "thought", at: 5 },
      { type: "tool", name: "bash", args: { command: "pwd" }, output: "/work", ok: true, callId: "call-1", at: 6 },
      { type: "assistant", text: "done", at: 7 },
      { type: "turn_end", status: "done", at: 8 },
    ];
    fs.writeFileSync(
      path.join(dir, "log", "journal.jsonl"),
      `${lines.map((row) => JSON.stringify(row)).join("\n")}\n{"type":"user","text":"torn`,
      "utf8",
    );

    const snapshot = requestSnapshotFromJournal(dir);
    const expected: ChatMessage[] = [
      { role: "user", content: "hello", line: 0 },
      { role: "assistant", content: "working" },
      { role: "assistant", content: null, tool_calls: [{ id: "call-1", name: "bash", arguments: { command: "pwd" } }] },
      { role: "tool", tool_call_id: "call-1", content: "/work" },
      { role: "assistant", content: "done" },
    ];
    assert.deepEqual(snapshot, expected);
    assert.equal(JSON.stringify(snapshot).includes("approval-1"), false, "log-only events never shape a request");
    assert.equal(JSON.stringify(snapshot).includes("model_call"), false);

    const withSystem = requestSnapshotFromJournal(dir, { system: "system prompt" });
    assert.deepEqual(withSystem[0], { role: "system", content: "system prompt" });
    assert.deepEqual(withSystem.slice(1), expected);
    assert.deepEqual(store.requestSnapshot(record.id), expected);

    const direct = requestSnapshotFromEvents([{ type: "user", content: "from events" }, { type: "model_call" }, 42]);
    assert.deepEqual(direct, [{ role: "user", content: "from events", line: 0 }]);
  } finally {
    cleanup(root);
  }
});
