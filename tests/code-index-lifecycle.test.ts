import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { closeCodeIndexManagers, CodeIndexManager, projectKeyFor } from "../src/code-index/manager.js";
import { trustFolder } from "../src/session.js";

function realTemp(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeProject(): { home: string; root: string; config: () => { autoIndex: boolean; minFilesToAutoIndex: number; maxFiles: number; exclude: string[]; maxIdleDays: number; maxTotalMB: number } } {
  const home = realTemp("nexon-ci-life-home-");
  const root = realTemp("nexon-ci-life-proj-");
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export function lifecycle() { return 1; }\n");
  trustFolder(root, home);
  return {
    home,
    root,
    config: () => ({ autoIndex: true, minFilesToAutoIndex: 1, maxFiles: 30000, exclude: [], maxIdleDays: 90, maxTotalMB: 0 }),
  };
}

test("closing the manager while a worker is still starting leaves no worker behind", async () => {
  const { home, root, config } = makeProject();
  const manager = new CodeIndexManager({ home, config });
  const pending = manager.ensureFresh(root, { maxWaitMs: 20000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await manager.close();
  await pending.catch(() => undefined);
  assert.equal(manager.isActive(root), false);
  // A later view reads the disk state only and starts nothing.
  const view = await manager.projectView(root);
  assert.equal(view.active, false);
  await closeCodeIndexManagers();
});

test("removing an index while a refresh is in flight does not recreate it", async () => {
  const { home, root, config } = makeProject();
  const manager = new CodeIndexManager({ home, config });
  try {
    await manager.ensureFresh(root, { maxWaitMs: 15000 });
    const dir = path.join(home, "code-index", "indexes", projectKeyFor(root));
    assert.equal(fs.existsSync(dir), true);
    const inflight = manager.ensureFresh(root, { maxWaitMs: 20000 });
    const removed = await manager.remove(root);
    assert.equal(removed.ok, true, removed.error);
    await inflight.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(fs.existsSync(dir), false, "the removed index directory stays removed");
    const view = await manager.projectView(root);
    assert.equal(view.status, null);
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});

test("a stale write lock left by a crashed worker of this process is reclaimed", async () => {
  const { home, root, config } = makeProject();
  const dir = path.join(home, "code-index", "indexes", projectKeyFor(root));
  fs.mkdirSync(dir, { recursive: true });
  // A lock left behind by a worker of this same process (its pid equals ours) blocks a new worker
  // unless it is reclaimed: the index would stay read-only forever.
  fs.writeFileSync(path.join(dir, "lock"), `${process.pid}\n`);
  const manager = new CodeIndexManager({ home, config });
  try {
    const view = await manager.ensureFresh(root, { maxWaitMs: 15000 });
    assert.equal(view.status?.state, "ready", JSON.stringify(view.status));
    const result = await manager.runTool("code_index_lookup", { operation: "search", query: "lifecycle" }, root);
    assert.equal(result.ok, true);
    assert.match(result.text, /src\/a\.ts/);
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});

test("refresh on a small project builds it once instead of stopping at the auto-index threshold", async () => {
  const { home, root } = makeProject();
  const manager = new CodeIndexManager({
    home,
    config: () => ({ autoIndex: true, minFilesToAutoIndex: 30, maxFiles: 30000, exclude: [], maxIdleDays: 90, maxTotalMB: 0 }),
  });
  try {
    await manager.ensureFresh(root, { maxWaitMs: 15000 });
    const refreshed = await manager.refresh(root);
    assert.equal(refreshed.status?.state, "ready", JSON.stringify(refreshed.status));
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});
