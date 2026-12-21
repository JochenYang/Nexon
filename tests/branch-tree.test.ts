import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createSideSession, forkSession } from "../src/fork.js";
import { SessionStore } from "../src/session.js";
import {
  branchOriginOf, buildSessionTree, parseBranchLabel, setSessionBranchLabel,
} from "../src/branch-tree.js";
import { startServer } from "../src/server.js";
import type { ChatMessage } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

function makeTreeFixture() {
  const root = tmp("nexon-branch-tree-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(home);
  const original = store.create(work);
  const dir = store.dir(original.id);
  const transcript: ChatMessage[] = [
    { role: "system", content: "system" },
    { role: "user", content: "first question" },
    { role: "assistant", content: "first answer" },
    { role: "user", content: "second question" },
    { role: "assistant", content: "second answer" },
  ];
  const journal = [
    JSON.stringify({ type: "user", text: "first question", at: 1 }),
    JSON.stringify({ type: "assistant", text: "first answer", at: 2 }),
    JSON.stringify({ type: "turn_end", status: "done", at: 3 }),
    JSON.stringify({ type: "user", text: "second question", at: 4 }),
    JSON.stringify({ type: "assistant", text: "second answer", at: 5 }),
    JSON.stringify({ type: "turn_end", status: "done", at: 6 }),
  ];
  fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify(transcript, null, 1) + "\n", "utf8");
  fs.writeFileSync(path.join(dir, "log", "journal.jsonl"), journal.join("\n") + "\n", "utf8");
  store.patch(original.id, { title: "Root thread" });
  const forked = forkSession(store, original.id, 2);
  const side = createSideSession(store, original.id, 2);
  return { root, home, work, store, id: original.id, forkId: forked.id, sideId: side.id };
}

test("branch origin labels forks and side branches without changing the store shape", () => {
  const f = makeTreeFixture();
  try {
    const rootRecord = f.store.get(f.id)!;
    const forkRecord = f.store.get(f.forkId)!;
    const sideRecord = f.store.get(f.sideId)!;

    assert.equal(branchOriginOf(rootRecord), null);
    assert.deepEqual(branchOriginOf(forkRecord), {
      source_session_id: f.id, before_user_message: 2, side: false, label: null,
    });
    assert.deepEqual(branchOriginOf(sideRecord), {
      source_session_id: f.id, before_user_message: 2, side: true, label: null,
    });

    assert.deepEqual(parseBranchLabel("  experiment  "), { ok: true, label: "experiment" });
    assert.deepEqual(parseBranchLabel(null), { ok: true, label: null });
    assert.deepEqual(parseBranchLabel("   "), { ok: true, label: null });
    assert.equal(parseBranchLabel(42).ok, false);
    assert.equal(parseBranchLabel("line\nbreak").ok, false);
    assert.equal(parseBranchLabel("x".repeat(81)).ok, false);

    const set = setSessionBranchLabel(f.store, f.forkId, "experiment");
    assert.equal(set.ok, true);
    assert.ok(set.ok && set.record);
    assert.equal(f.store.get(f.forkId)!.branch_label, "experiment");
    assert.equal(branchOriginOf(f.store.get(f.forkId))?.label, "experiment");

    // A rename overwrites the label; clearing removes the stored field entirely.
    assert.equal(setSessionBranchLabel(f.store, f.forkId, "renamed").ok, true);
    assert.equal(branchOriginOf(f.store.get(f.forkId))?.label, "renamed");
    assert.equal(setSessionBranchLabel(f.store, f.forkId, null).ok, true);
    const raw = JSON.parse(fs.readFileSync(path.join(f.store.dir(f.forkId), "info.json"), "utf8")) as Record<string, unknown>;
    assert.equal("branch_label" in raw, false);

    const invalid = setSessionBranchLabel(f.store, f.forkId, "bad\u0000label");
    assert.equal(invalid.ok, false);
    assert.equal(!invalid.ok && invalid.code, "branch-label-invalid");
    const missing = setSessionBranchLabel(f.store, "does-not-exist", "label");
    assert.equal(missing.ok, false);
    assert.equal(!missing.ok && missing.status, 404);
    assert.equal(setSessionBranchLabel(f.store, f.forkId, "kept").ok, true);
  } finally {
    cleanup(f.root);
  }
});

test("session tree projection nests forks and side branches under their roots with labels and previews", () => {
  const f = makeTreeFixture();
  try {
    assert.equal(setSessionBranchLabel(f.store, f.forkId, "experiment").ok, true);
    const tree = buildSessionTree(f.store);
    assert.equal(tree.total, 3);
    assert.equal(tree.roots.length, 1, "the single root conversation sits at the top");
    const root = tree.roots[0];
    assert.equal(root.id, f.id);
    assert.equal(root.kind, "root");
    assert.equal(root.side, false);
    assert.equal(root.preview, "first question");
    assert.equal(root.label, null);
    assert.equal(root.children.length, 2);

    const fork = root.children.find((node) => node.id === f.forkId);
    assert.ok(fork);
    assert.equal(fork.kind, "fork");
    assert.equal(fork.side, false);
    assert.equal(fork.source_session_id, f.id);
    assert.equal(fork.before_user_message, 2);
    assert.equal(fork.label, "experiment");
    assert.equal(fork.preview, "first question");
    assert.deepEqual(fork.children, []);

    const side = root.children.find((node) => node.id === f.sideId);
    assert.ok(side);
    assert.equal(side.kind, "side");
    assert.equal(side.side, true);
    assert.equal(side.source_session_id, f.id);
    assert.equal(side.before_user_message, 2);
    assert.equal(side.preview, "first question");

    assert.deepEqual(tree.labels, [{ id: f.forkId, label: "experiment" }]);

    // The ordinary session list still hides side branches (no duplication).
    const listed = f.store.list().filter((record) => record.kind !== "side").map((record) => record.id);
    assert.ok(listed.includes(f.forkId));
    assert.equal(listed.includes(f.sideId), false);
  } finally {
    cleanup(f.root);
  }
});

test("branch tree and labels are exposed through the service HTTP API", async (t) => {
  const f = makeTreeFixture();
  const running = await startServer({ store: f.store, mcp: false });
  t.after(() => {
    running.hub.close();
    running.http.close();
    running.http.closeAllConnections?.();
    cleanup(f.root);
  });

  const url = new URL(running.url);
  const headers = {
    Authorization: `Bearer ${url.searchParams.get("token")}`,
    "Content-Type": "application/json",
  };

  const labelRes = await fetch(`${url.origin}/api/sessions/${f.forkId}/branch-label`, {
    method: "POST", headers, body: JSON.stringify({ label: "experiment" }),
  });
  assert.equal(labelRes.status, 200);
  const labelled = await labelRes.json() as {
    ok: boolean; branch_origin: { source_session_id: string; before_user_message: number; side: boolean; label: string };
  };
  assert.equal(labelled.ok, true);
  assert.equal(labelled.branch_origin.source_session_id, f.id);
  assert.equal(labelled.branch_origin.before_user_message, 2);
  assert.equal(labelled.branch_origin.side, false);
  assert.equal(labelled.branch_origin.label, "experiment");

  const bad = await fetch(`${url.origin}/api/sessions/${f.forkId}/branch-label`, {
    method: "POST", headers, body: JSON.stringify({ label: 42 }),
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json() as { code: string }).code, "branch-label-invalid");

  const missing = await fetch(`${url.origin}/api/sessions/not-a-session/branch-label`, {
    method: "POST", headers, body: JSON.stringify({ label: "x" }),
  });
  assert.equal(missing.status, 404);

  const tree = await fetch(`${url.origin}/api/session-tree`, { headers }).then((r) => r.json()) as {
    total: number; labels: { id: string; label: string }[];
    roots: { id: string; children: { id: string; kind: string; side: boolean; label: string | null }[] }[];
  };
  assert.equal(tree.total, 3);
  assert.deepEqual(tree.labels, [{ id: f.forkId, label: "experiment" }]);
  assert.equal(tree.roots.length, 1);
  const children = tree.roots[0].children;
  assert.equal(children.find((node) => node.id === f.forkId)?.kind, "fork");
  assert.equal(children.find((node) => node.id === f.sideId)?.side, true);

  const sessionRes = await fetch(`${url.origin}/api/sessions/${f.forkId}`, { headers })
    .then((r) => r.json()) as { branch_origin?: { label: string; side: boolean }; state?: { branch_origin?: { label: string } } };
  assert.equal(sessionRes.branch_origin?.label, "experiment");
  assert.equal(sessionRes.branch_origin?.side, false);
  assert.equal(sessionRes.state?.branch_origin?.label, "experiment");

  const overview = await fetch(`${url.origin}/api/state?cwd=${encodeURIComponent(f.work)}`, { headers })
    .then((r) => r.json()) as {
      sessions: { id: string; branch_origin?: { label: string; side: boolean } }[];
    };
  const listed = overview.sessions.find((row) => row.id === f.forkId);
  assert.equal(listed?.branch_origin?.label, "experiment");
  assert.equal(overview.sessions.some((row) => row.id === f.sideId), false, "side branch stays hidden from the list");
  const ids = overview.sessions.map((row) => row.id);
  assert.equal(new Set(ids).size, ids.length, "listing does not duplicate sessions");
});
