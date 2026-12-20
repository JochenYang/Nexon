import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createSideSession, forkSession, ForkError, verifyForkBoundary } from "../src/fork.js";
import { repairJournalTail, SessionStore } from "../src/session.js";
import type { ChatMessage } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

function fileMap(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (folder: string, relative: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      const key = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, key);
      else out.set(key, fs.readFileSync(full).toString("base64"));
    }
  };
  walk(dir, "");
  return out;
}

function assertSameFiles(before: Map<string, string>, after: Map<string, string>, label: string): void {
  assert.deepEqual([...after.entries()].sort(), [...before.entries()].sort(), label);
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

interface Fixture {
  store: SessionStore;
  work: string;
  id: string;
  dir: string;
  transcript: ChatMessage[];
  journal: string[];
}

function fixture(root: string, options: { withTurns?: boolean } = {}): Fixture {
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(work);
  const dir = store.dir(record.id);
  const transcript: ChatMessage[] = options.withTurns === false
    ? [{ role: "system", content: "system" }, { role: "user", content: "hello" }, { role: "assistant", content: "hi" }]
    : [
      { role: "system", content: "system" },
      { role: "user", content: "first" },
      { role: "assistant", content: "one" },
      { role: "user", content: "second" },
      { role: "assistant", content: "two" },
    ];
  const events = options.withTurns === false
    ? [
      JSON.stringify({ type: "user", text: "hello", at: 1 }),
      JSON.stringify({ type: "assistant", text: "hi", at: 2 }),
      JSON.stringify({ type: "turn_end", status: "done", at: 3 }),
    ]
    : [
      JSON.stringify({ type: "user", text: "first", at: 1 }),
      JSON.stringify({ type: "assistant", text: "one", at: 2 }),
      JSON.stringify({ type: "turn_end", status: "done", at: 3 }),
      JSON.stringify({ type: "user", text: "second", at: 4 }),
      JSON.stringify({ type: "assistant", text: "two", at: 5 }),
      JSON.stringify({ type: "turn_end", status: "done", at: 6 }),
    ];
  fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify(transcript, null, 1) + "\n", "utf8");
  fs.writeFileSync(path.join(dir, "log", "journal.jsonl"), events.join("\n") + "\n", "utf8");
  return { store, work, id: record.id, dir, transcript, journal: events };
}

test("fork boundary: records and verifies the exact inherited prefix, excluding later live work", () => {
  const root = tmp("nexon-fork-boundary-");
  try {
    const f = fixture(root);
    const forked = forkSession(f.store, f.id, 2);
    const made = f.store.get(forked.id)!;
    const boundary = made.fork_boundary;
    assert.ok(boundary, "the branch carries an explicit inherited boundary");
    const expectedJournal = f.journal.slice(0, 3).join("\n") + "\n"; // before the second user message
    assert.equal(boundary.source, f.id);
    assert.equal(boundary.before_user_message, 2);
    assert.equal(boundary.journal_lines, 3);
    assert.equal(boundary.journal_bytes, Buffer.byteLength(expectedJournal, "utf8"));
    assert.equal(boundary.journal_sha256, sha256(expectedJournal));
    assert.equal(boundary.messages, 3, "system, first user and its answer are inherited");
    assert.ok(Number.isInteger(boundary.captured_at) && boundary.captured_at > 0);

    const forkDir = f.store.dir(forked.id);
    assert.equal(fs.readFileSync(path.join(forkDir, "log", "journal.jsonl"), "utf8"), expectedJournal);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(forkDir, "transcript.json"), "utf8")) as ChatMessage[],
      f.transcript.slice(0, 3),
    );
    const verified = verifyForkBoundary(f.store, forked.id);
    assert.equal(verified.ok, true);
    assert.deepEqual(verified.ok ? verified.boundary : null, boundary);

    // The parent keeps working: those lines are live work of the parent, not inherited by the branch.
    const live = [
      JSON.stringify({ type: "user", text: "live after fork", at: 7 }),
      JSON.stringify({ type: "assistant", text: "live answer", at: 8 }),
      JSON.stringify({ type: "turn_end", status: "done", at: 9 }),
    ];
    fs.appendFileSync(path.join(f.dir, "log", "journal.jsonl"), live.join("\n") + "\n", "utf8");
    assert.equal(fs.readFileSync(path.join(forkDir, "log", "journal.jsonl"), "utf8"), expectedJournal,
      "the branch never picks up the parent's live work");
    assert.equal(fs.readFileSync(path.join(forkDir, "transcript.json"), "utf8").includes("live"), false);
    assert.equal(verifyForkBoundary(f.store, forked.id).ok, true, "the inherited prefix is still intact");

    // Tampering with the inherited prefix is caught by verification.
    fs.writeFileSync(path.join(forkDir, "log", "journal.jsonl"), expectedJournal.replace("first", "FIRST"), "utf8");
    const tampered = verifyForkBoundary(f.store, forked.id);
    assert.equal(tampered.ok, false);
    assert.match(tampered.ok ? "" : tampered.error, /digest|boundary/);
  } finally {
    cleanup(root);
  }
});

test("fork boundary: an unfinished real turn is refused without touching the parent, then repair allows it", () => {
  const root = tmp("nexon-fork-running-");
  try {
    const f = fixture(root, { withTurns: false });
    const running = JSON.stringify({ type: "user", text: "still running", state: { busy: true }, at: 4 }) + "\n";
    fs.writeFileSync(path.join(f.dir, "log", "journal.jsonl"), running, "utf8");
    const before = fileMap(f.dir);
    const sessionsBefore = f.store.list().length;

    assert.throws(
      () => forkSession(f.store, f.id, undefined),
      (err: unknown) => err instanceof ForkError && err.status === 409 && /running/.test(err.message),
    );
    assert.equal(f.store.list().length, sessionsBefore, "a refused fork creates no session");
    assertSameFiles(before, fileMap(f.dir), "the parent's files are byte-identical after refusal");

    const repaired = repairJournalTail(f.dir);
    assert.equal(repaired.repaired, true);
    assert.ok(fs.readFileSync(path.join(f.dir, "log", "journal.jsonl"), "utf8").startsWith(running));
    const forked = forkSession(f.store, f.id, undefined);
    assert.equal(verifyForkBoundary(f.store, forked.id).ok, true);
    const copied = fs.readFileSync(path.join(f.store.dir(forked.id), "log", "journal.jsonl"), "utf8");
    assert.ok(copied.includes("crash-repair"), "the branch inherits the bounded synthetic closing");
  } finally {
    cleanup(root);
  }
});

test("fork boundary: a torn journal tail or an in-flight write refuses; repair or cleanup makes it safe", () => {
  const root = tmp("nexon-fork-torn-");
  try {
    const f = fixture(root, { withTurns: false });
    const journalFile = path.join(f.dir, "log", "journal.jsonl");
    const valid = fs.readFileSync(journalFile, "utf8");
    fs.writeFileSync(journalFile, `${valid}{"type":"assistant","text":"tor`, "utf8");
    const before = fileMap(f.dir);
    const sessionsBefore = f.store.list().length;

    assert.throws(
      () => forkSession(f.store, f.id, undefined),
      (err: unknown) => err instanceof ForkError && err.status === 409 && /incomplete write/.test(err.message),
    );
    assert.equal(f.store.list().length, sessionsBefore);
    assertSameFiles(before, fileMap(f.dir), "refusing a torn tail does not rewrite the parent");

    assert.equal(repairJournalTail(f.dir).partialTail, true);
    const forked = forkSession(f.store, f.id, undefined);
    assert.equal(verifyForkBoundary(f.store, forked.id).ok, true);

    // A lock file from an in-flight record write is likewise an unfinished write.
    const lock = path.join(f.dir, "info.json.lock");
    fs.writeFileSync(lock, String(process.pid), "utf8");
    const snapshot = fileMap(f.dir);
    assert.throws(
      () => forkSession(f.store, f.id, undefined),
      (err: unknown) => err instanceof ForkError && err.status === 409 && /unfinished write/.test(err.message),
    );
    assertSameFiles(snapshot, fileMap(f.dir));
    fs.rmSync(lock, { force: true });
    assert.equal(verifyForkBoundary(f.store, forkSession(f.store, f.id, undefined).id).ok, true);
  } finally {
    cleanup(root);
  }
});

test("fork boundary: drain wait lets a busy parent settle, and an unending writer is refused", () => {
  const root = tmp("nexon-fork-drain-");
  try {
    const f = fixture(root, { withTurns: false });
    let attempts = 0;
    const forked = forkSession(f.store, f.id, undefined, undefined, {
      drainMs: 500,
      isBusy: () => {
        attempts += 1;
        return attempts < 3;
      },
    });
    assert.ok(attempts >= 3, "the fork waited for the parent to stop being busy");
    assert.equal(verifyForkBoundary(f.store, forked.id).ok, true);

    const sessionsBefore = f.store.list().length;
    assert.throws(
      () => forkSession(f.store, f.id, undefined, undefined, { drainMs: 30, isBusy: () => true }),
      (err: unknown) => err instanceof ForkError && err.status === 409 && /running/.test(err.message),
    );
    assert.equal(f.store.list().length, sessionsBefore, "a timed-out drain creates no session");
  } finally {
    cleanup(root);
  }
});

test("fork boundary: a side branch may be cut beside a running parent and still marks its inherited prefix", () => {
  const root = tmp("nexon-fork-side-live-");
  try {
    const f = fixture(root, { withTurns: false });
    const running = JSON.stringify({ type: "user", text: "still running", state: { busy: true }, at: 4 }) + "\n";
    fs.writeFileSync(path.join(f.dir, "log", "journal.jsonl"), running, "utf8");
    const before = fileMap(f.dir);

    const side = createSideSession(f.store, f.id, undefined);
    const sideRecord = f.store.get(side.id)!;
    assert.equal(sideRecord.kind, "side");
    assert.ok(sideRecord.fork_boundary, "the side branch records what it inherited");
    assert.equal(sideRecord.fork_boundary.source, f.id);
    assert.equal(sideRecord.fork_boundary.journal_lines, 1);
    assert.equal(sideRecord.fork_boundary.journal_bytes, Buffer.byteLength(running, "utf8"));
    assert.equal(sideRecord.fork_boundary.journal_sha256, sha256(running));
    assert.equal(verifyForkBoundary(f.store, side.id).ok, true);
    assertSameFiles(before, fileMap(f.dir), "opening a side branch does not write into the parent");

    const live = JSON.stringify({ type: "assistant", text: "parent finished later", at: 5 }) + "\n";
    fs.appendFileSync(path.join(f.dir, "log", "journal.jsonl"), live, "utf8");
    assert.equal(fs.readFileSync(path.join(f.store.dir(side.id), "log", "journal.jsonl"), "utf8"), running);
    assert.equal(verifyForkBoundary(f.store, side.id).ok, true);
  } finally {
    cleanup(root);
  }
});
