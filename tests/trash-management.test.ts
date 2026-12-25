import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionStore, loadSettings } from "../src/session.js";
import * as gcModule from "../src/gc.js";

async function maybeAutoCleanTrash(home: string): Promise<{ removed: number }> {
  const fn = (gcModule as unknown as { maybeAutoCleanTrash?: (h: string) => Promise<{ removed: number }> }).maybeAutoCleanTrash;
  assert.equal(typeof fn, "function", "gc.ts must export maybeAutoCleanTrash");
  return await fn!(home);
}
import { startServer } from "../src/server.js";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };
const fakeProvider: Provider = {
  async chat(): Promise<ModelReply> {
    return { content: "ok", toolCalls: [], usage };
  },
};

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startTrashServer(home: string, work: string) {
  process.env.NEXON_HOME = home;
  const store = new SessionStore(home);
  const running = await startServer({ cwd: work, store, provider: fakeProvider, mcp: false, port: 0 });
  const origin = new URL(running.url).origin;
  const headers = { Authorization: `Bearer ${running.hub.token}`, "Content-Type": "application/json" };
  const stop = async () => {
    running.hub.close();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    running.http.closeAllConnections?.();
  };
  return { store, origin, headers, stop, running };
}

test("trash management: deleted sessions can be listed, restored and permanently purged via HTTP", async () => {
  const home = tmp("nexon-trash-home-");
  const work = tmp("nexon-trash-work-");
  const { store, origin, headers, stop } = await startTrashServer(home, work);
  try {
    const created = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: work }) })).json() as { id: string };
    store.patch(created.id, { title: "要找回的对话" });
    const tf = path.join(store.dir(created.id), "transcript.json");
    fs.writeFileSync(tf, JSON.stringify([{ role: "system", content: "sys" }, { role: "user", content: "重要内容" }]), "utf8");
    store.remove(created.id);
    assert.equal(store.get(created.id), null, "deleted session leaves sessions/");

    const listRes = await fetch(`${origin}/api/trash`, { headers });
    assert.equal(listRes.status, 200, "GET /api/trash exists and answers 200");
    const listed = await listRes.json() as { items: Array<{ id: string; title: string; bytes: number }>; totalBytes: number };
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0]!.title, "要找回的对话");
    assert.ok(listed.items[0]!.bytes > 0);
    const trashId = listed.items[0]!.id;

    // Restore it:
    const restoreRes = await fetch(`${origin}/api/trash/restore`, { method: "POST", headers, body: JSON.stringify({ id: trashId }) });
    assert.equal(restoreRes.status, 200);
    const restored = await restoreRes.json() as { ok: boolean; id: string };
    assert.equal(restored.ok, true);
    assert.equal(store.get(restored.id)?.title, "要找回的对话", "restored session is back in store");
    assert.ok(fs.existsSync(path.join(store.dir(restored.id), "transcript.json")), "restored transcript file intact");
    const afterRestore = await (await fetch(`${origin}/api/trash`, { headers })).json() as { items: unknown[] };
    assert.equal(afterRestore.items.length, 0, "trash is empty after restore");

    // Delete two sessions and test single purge and full purge:
    const d1 = store.create(work, work, { title: "删1" });
    const d2 = store.create(work, work, { title: "删2" });
    store.remove(d1.id);
    store.remove(d2.id);
    const one = (await (await fetch(`${origin}/api/trash`, { headers })).json() as { items: Array<{ id: string; title: string }> }).items;
    assert.equal(one.length, 2);
    const victim = one.find((x) => x.title === "删1")!;
    const purgeOne = await fetch(`${origin}/api/trash/purge`, { method: "POST", headers, body: JSON.stringify({ id: victim.id }) });
    assert.equal(purgeOne.status, 200);
    const afterOne = (await (await fetch(`${origin}/api/trash`, { headers })).json() as { items: Array<{ title: string }> }).items;
    assert.deepEqual(afterOne.map((x) => x.title), ["删2"], "only the chosen trash item is purged");

    const purgeAll = await fetch(`${origin}/api/trash/purge`, { method: "POST", headers, body: JSON.stringify({}) });
    assert.equal(purgeAll.status, 200);
    const afterAll = (await (await fetch(`${origin}/api/trash`, { headers })).json() as { items: unknown[] }).items;
    assert.equal(afterAll.length, 0);
  } finally {
    await stop();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("trash safety: restoring never overwrites an existing session with the same id and purge never follows symlinks", async () => {
  const home = tmp("nexon-trash-safe-");
  const work = tmp("nexon-trash-safew-");
  const outside = tmp("nexon-trash-outside-");
  fs.writeFileSync(path.join(outside, "keep.txt"), "must survive", "utf8");
  const { store, origin, headers, stop } = await startTrashServer(home, work);
  try {
    const rec = store.create(work, work, { title: "原会话" });
    store.remove(rec.id);
    // Recreate a session with the SAME id in sessions/ to simulate id collision:
    const sameIdDir = store.dir(rec.id);
    fs.mkdirSync(sameIdDir, { recursive: true });
    fs.writeFileSync(path.join(sameIdDir, "info.json"), JSON.stringify({ ...rec, title: "后来新建的同名ID会话" }), "utf8");

    const listed = (await (await fetch(`${origin}/api/trash`, { headers })).json() as { items: Array<{ id: string }> }).items;
    const res = await fetch(`${origin}/api/trash/restore`, { method: "POST", headers, body: JSON.stringify({ id: listed[0]!.id }) });
    assert.equal(res.status, 200);
    assert.equal(store.get(rec.id)?.title, "后来新建的同名ID会话", "existing session on disk is never overwritten on restore");

    // Symlink inside trash pointing outside: purge all must not touch outside content and never follow link.
    const linkPath = path.join(home, "trash", "evil-link-mxy9dg50");
    fs.symlinkSync(outside, linkPath, "junction");
    const purge = await fetch(`${origin}/api/trash/purge`, { method: "POST", headers, body: JSON.stringify({}) });
    assert.equal(purge.status, 200);
    assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "must survive", "outside target of junction is untouched");
    assert.ok(!fs.existsSync(path.join(home, "trash", "evil-link-mxy9dg50")) || fs.lstatSync(path.join(home, "trash", "evil-link-mxy9dg50")).isSymbolicLink());

    // Invalid id in purge request is refused with 400, never reaches outside:
    const badPurge = await fetch(`${origin}/api/trash/purge`, { method: "POST", headers, body: JSON.stringify({ id: "../../../outside" }) });
    assert.equal(badPurge.status, 400);
    assert.equal(fs.existsSync(path.join(outside, "keep.txt")), true);
  } finally {
    await stop();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("trash auto-clean: settings persist and maybeAutoCleanTrash removes only expired trash entries when enabled", async () => {
  const home = tmp("nexon-trash-auto-");
  const work = tmp("nexon-trash-autow-");
  const { store, origin, headers, stop } = await startTrashServer(home, work);
  try {
    const s1 = store.create(work, work, { title: "正常会话" });
    const old = store.create(work, work, { title: "很久前的删除" });
    store.remove(old.id);
    const fresh = store.create(work, work, { title: "刚删的" });
    store.remove(fresh.id);
    const trashDir = path.join(home, "trash");
    const dirs = fs.readdirSync(trashDir);
    const oldTrashName = dirs.find((d) => d.startsWith(old.id))!;
    // Backdate the old trash folder's mtime to 40 days ago:
    const past = new Date(Date.now() - 40 * 86_400_000);
    fs.utimesSync(path.join(trashDir, oldTrashName), past, past);

    // Default off: does not clean even when trash is older than retention:
    const off = await maybeAutoCleanTrash(home);
    assert.equal(off.removed, 0);
    assert.equal(fs.existsSync(path.join(trashDir, oldTrashName)), true);

    // Enable via settings API with retention days = 30:
    const putOn = await fetch(`${origin}/api/settings`, { method: "POST", headers, body: JSON.stringify({ key: "trash_auto_clean", value: true }) });
    assert.equal(putOn.status, 200);
    const putDays = await fetch(`${origin}/api/settings`, { method: "POST", headers, body: JSON.stringify({ key: "trash_retention_days", value: 30 }) });
    assert.equal(putDays.status, 200);
    assert.equal(loadSettings(home).trash_auto_clean, true);
    assert.equal(loadSettings(home).trash_retention_days, 30);

    // Bad days value refused:
    const bad = await fetch(`${origin}/api/settings`, { method: "POST", headers, body: JSON.stringify({ key: "trash_retention_days", value: 0 }) });
    assert.equal(bad.status, 400);

    const run = await maybeAutoCleanTrash(home);
    assert.equal(run.removed, 1, "only the 40-day-old trash entry is removed");
    assert.equal(fs.existsSync(path.join(trashDir, oldTrashName)), false);
    assert.ok(dirs.filter((d) => d !== oldTrashName).every((d) => fs.existsSync(path.join(trashDir, d))), "fresh trash survives");
    assert.notEqual(store.get(s1.id), null, "normal active sessions are never touched by trash auto-clean");
  } finally {
    await stop();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});
