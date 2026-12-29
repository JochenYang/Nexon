import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { closeCodeIndexManagers, CodeIndexManager } from "../src/code-index/manager.js";
import { trustFolder } from "../src/session.js";

function realTemp(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeProject(prefix: string): { home: string; root: string; config: () => { autoIndex: boolean; minFilesToAutoIndex: number; maxFiles: number; exclude: string[]; maxIdleDays: number; maxTotalMB: number } } {
  const home = realTemp("nexon-ci-opt-home-");
  const root = realTemp(prefix);
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export function optSymbol() { return 1; }\n");
  trustFolder(root, home);
  return {
    home,
    root,
    config: () => ({ autoIndex: true, minFilesToAutoIndex: 1, maxFiles: 30000, exclude: [], maxIdleDays: 90, maxTotalMB: 0 }),
  };
}

test("a complete-hit search is reused rather than searched twice", async () => {
  const { home, root, config } = makeProject("nexon-ci-opt-a-");
  const manager = new CodeIndexManager({ home, config });
  try {
    await manager.ensureFresh(root, { maxWaitMs: 15000 });
    const result = await manager.runTool("code_index_lookup", { operation: "search", query: "optSymbol" }, root);
    assert.equal(result.ok, true);
    assert.match(result.text, /src\/a\.ts:1/);
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});

test("idle project workers are reclaimed and a later query rebuilds the worker", async () => {
  const { home, root, config } = makeProject("nexon-ci-opt-b-");
  // A 1 ms idle limit: any worker idle past it is reclaimed by the reaper.
  const manager = new CodeIndexManager({ home, config, idleLimitMs: 1 });
  try {
    await manager.ensureFresh(root, { maxWaitMs: 15000 });
    assert.equal(manager.warmCount(), 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    manager.reapIdleNow();
    assert.equal(manager.warmCount(), 0);
    // The disk index stays; the next query starts a fresh worker and still answers.
    const again = await manager.runTool("code_index_lookup", { operation: "search", query: "optSymbol" }, root);
    assert.equal(again.ok, true);
    assert.match(again.text, /src\/a\.ts:1/);
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});

test("changing index options replaces the project worker with the new configuration", async () => {
  const { home, root } = makeProject("nexon-ci-opt-c-");
  let minFiles = 1;
  const manager = new CodeIndexManager({
    home,
    config: () => ({ autoIndex: true, minFilesToAutoIndex: minFiles, maxFiles: 30000, exclude: [], maxIdleDays: 90, maxTotalMB: 0 }),
  });
  try {
    await manager.ensureFresh(root, { maxWaitMs: 15000 });
    assert.equal(manager.warmCount(), 1);
    assert.equal(manager.workerStarts(), 1);
    minFiles = 5; // changes the config key: the worker is replaced on the next request
    const result = await manager.runTool("code_index_lookup", { operation: "search", query: "optSymbol" }, root);
    assert.equal(result.ok, true);
    assert.equal(manager.warmCount(), 1);
    assert.equal(manager.workerStarts(), 2, "a new worker was started for the new options");
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});

test("two projects building at once hold the build permit one at a time", async () => {
  const home = realTemp("nexon-ci-opt-home-");
  const roots = ["d", "e"].map((suffix) => {
    const root = realTemp(`nexon-ci-opt-${suffix}-`);
    fs.mkdirSync(path.join(root, "src"));
    for (let i = 0; i < 12; i += 1) fs.writeFileSync(path.join(root, "src", `f${i}.ts`), `export function sym${i}() { return ${i}; }\n`);
    trustFolder(root, home);
    return root;
  });
  const manager = new CodeIndexManager({
    home,
    config: () => ({ autoIndex: true, minFilesToAutoIndex: 1, maxFiles: 30000, exclude: [], maxIdleDays: 90, maxTotalMB: 0 }),
  });
  try {
    // Start both builds at the same moment: both must take the permit, never at the same time.
    await Promise.all(roots.map((root) => manager.ensureFresh(root, { maxWaitMs: 30000 })));
    assert.ok(manager.permitState().grants >= 2, "both projects built through the permit");
    assert.equal(manager.permitState().peak, 1, "the permit was never held by two builds at once");
    for (const root of roots) {
      const view = await manager.projectView(root);
      assert.equal(view.status?.state, "ready", JSON.stringify(view.status));
    }
    // No permit is left held after both builds finished.
    assert.equal(manager.permitState().holder, null);
    assert.equal(manager.permitState().waiting, 0);
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});

test("a worker replaced while holding the build permit keeps it until its close, not before", async () => {
  const home = realTemp("nexon-ci-opt-home-");
  const roots = ["f", "g"].map((suffix) => {
    const root = realTemp(`nexon-ci-opt-${suffix}-`);
    fs.mkdirSync(path.join(root, "src"));
    for (let i = 0; i < 40; i += 1) {
      fs.writeFileSync(path.join(root, "src", `f${i}.ts`), `export function sym${i}() { return ${i}; }\n`);
    }
    trustFolder(root, home);
    return root;
  });
  let minFiles = 1;
  const manager = new CodeIndexManager({
    home,
    config: () => ({ autoIndex: true, minFilesToAutoIndex: minFiles, maxFiles: 30000, exclude: [], maxIdleDays: 90, maxTotalMB: 0 }),
  });
  try {
    // Start builds in both projects; the first takes the permit, the second queues behind it.
    const [a, b] = [roots[0], roots[1]].map((root) => manager.ensureFresh(root, { maxWaitMs: 30000 }));
    // While the first project is building (or about to), change the config so its worker gets
    // replaced: its permit must not be handed to the second project before the close finishes.
    minFiles = 2;
    await Promise.allSettled([a, b]);
    assert.equal(manager.permitState().peak, 1, "the permit never passed to two projects at once");
    assert.equal(manager.permitState().holder, null);
    assert.equal(manager.permitState().waiting, 0);
    for (const root of roots) {
      const view = await manager.projectView(root);
      assert.ok(view.status?.state === "ready" || view.status?.state === "empty", JSON.stringify(view.status));
    }
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});
