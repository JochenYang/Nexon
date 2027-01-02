import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SessionStore } from "../src/session.js";
import { WebHub } from "../src/server.js";

/** Observable stand-in for McpRegistry / PluginRuntimeHost: counts close calls and can fail. */
class FakeCloseable {
  closeCalls = 0;

  constructor(private readonly mode: "ok" | "throw" | "reject" = "ok") {}

  close(): Promise<void> | void {
    this.closeCalls += 1;
    if (this.mode === "throw") throw new Error("close failed synchronously");
    if (this.mode === "reject") return Promise.reject(new Error("close failed asynchronously"));
    return Promise.resolve();
  }
}

class FakeRuntime extends FakeCloseable {
  suspendCalls = 0;

  suspendRestarts(): void {
    this.suspendCalls += 1;
  }
}

interface FakeController {
  busy: boolean;
  hasActiveWork(): boolean;
  setMcp(): void;
  setPluginRuntime(): void;
  close(): void;
}

interface HubInternals {
  retired: FakeCloseable[];
  retiredRuntimes: FakeRuntime[];
  controllers: Map<string, FakeController>;
}

function internals(hub: WebHub): HubInternals {
  return hub as unknown as HubInternals;
}

function makeHub(): { hub: WebHub; cleanup: () => Promise<void> } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-retired-"));
  const hub = new WebHub({ store: new SessionStore(home), cwd: home });
  return {
    hub,
    cleanup: async () => {
      await hub.close();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    },
  };
}

/** Install a controller whose active work can be toggled without starting a real turn. */
function installController(hub: WebHub, id: string): { controller: FakeController; work: { queued: boolean } } {
  const work = { queued: false };
  const controller: FakeController = {
    busy: false,
    hasActiveWork: () => controller.busy || work.queued,
    setMcp() {},
    setPluginRuntime() {},
    close() {},
  };
  internals(hub).controllers.set(id, controller);
  return { controller, work };
}

test("retired runtimes stay while a controller has active work, then close once when idle", async () => {
  const { hub, cleanup } = makeHub();
  try {
    const registry = new FakeCloseable();
    const runtime = new FakeRuntime();
    const internal = internals(hub);
    internal.retired.push(registry);
    internal.retiredRuntimes.push(runtime);
    const { work } = installController(hub, "s1");

    // Not busy, but queued work is still active work: the old instances must stay up.
    work.queued = true;
    assert.equal(await hub.reclaimRetiredRuntimes(), 0);
    assert.equal(registry.closeCalls, 0);
    assert.equal(runtime.closeCalls, 0);
    assert.equal(internal.retired.length, 1);
    assert.equal(internal.retiredRuntimes.length, 1);

    work.queued = false;
    assert.equal(await hub.reclaimRetiredRuntimes(), 2);
    assert.equal(registry.closeCalls, 1);
    assert.equal(runtime.closeCalls, 1);
    assert.equal(internal.retired.length, 0);
    assert.equal(internal.retiredRuntimes.length, 0);

    // A later pass has nothing left to close.
    assert.equal(await hub.reclaimRetiredRuntimes(), 0);
    assert.equal(registry.closeCalls, 1);
    assert.equal(runtime.closeCalls, 1);
  } finally {
    await cleanup();
  }
});

test("stopMcp retires while busy, suspends restarts, and reclaim closes once work ends", async () => {
  const { hub, cleanup } = makeHub();
  try {
    const registry = new FakeCloseable();
    const runtime = new FakeRuntime();
    const { controller } = installController(hub, "s1");
    controller.busy = true;
    hub.mcp = { registry: registry as never, tools: [] };
    hub.pluginRuntime = runtime as never;

    await hub.stopMcp();
    assert.equal(registry.closeCalls, 0);
    assert.equal(runtime.closeCalls, 0);
    assert.equal(runtime.suspendCalls, 1, "a retired runtime never restarts behind its replacement");
    const internal = internals(hub);
    assert.equal(internal.retired.length, 1);
    assert.equal(internal.retiredRuntimes.length, 1);

    assert.equal(await hub.reclaimRetiredRuntimes(), 0);
    assert.equal(registry.closeCalls, 0);
    assert.equal(runtime.closeCalls, 0);

    controller.busy = false;
    assert.equal(await hub.reclaimRetiredRuntimes(), 2);
    assert.equal(registry.closeCalls, 1);
    assert.equal(runtime.closeCalls, 1);
    assert.equal(internal.retired.length, 0);
    assert.equal(internal.retiredRuntimes.length, 0);
  } finally {
    await cleanup();
  }
});

test("a throwing or rejecting close does not block other items or a later reclaim", async () => {
  const { hub, cleanup } = makeHub();
  try {
    const badSync = new FakeCloseable("throw");
    const badAsync = new FakeCloseable("reject");
    const goodRegistry = new FakeCloseable();
    const badRuntime = new FakeRuntime("reject");
    const goodRuntime = new FakeRuntime();
    const internal = internals(hub);
    internal.retired.push(badSync, badAsync, goodRegistry);
    internal.retiredRuntimes.push(badRuntime, goodRuntime);

    assert.equal(await hub.reclaimRetiredRuntimes(), 5);
    assert.equal(badSync.closeCalls, 1);
    assert.equal(badAsync.closeCalls, 1);
    assert.equal(goodRegistry.closeCalls, 1);
    assert.equal(badRuntime.closeCalls, 1);
    assert.equal(goodRuntime.closeCalls, 1);
    assert.equal(internal.retired.length, 0);
    assert.equal(internal.retiredRuntimes.length, 0);

    const later = new FakeCloseable();
    internal.retired.push(later);
    assert.equal(await hub.reclaimRetiredRuntimes(), 1);
    assert.equal(later.closeCalls, 1);
    assert.equal(internal.retired.length, 0);
  } finally {
    await cleanup();
  }
});

test("concurrent reclaim and double close await an in-flight close once and never close twice", async () => {
  const { hub } = makeHub();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let closeCalls = 0;
  const slow = {
    close: async () => {
      closeCalls += 1;
      await gate;
    },
  };
  const internal = internals(hub);
  internal.retired.push(slow);

  const reclaim = hub.reclaimRetiredRuntimes();
  const closeA = hub.close();
  const closeB = hub.close();
  assert.equal(closeCalls, 1, "reclaim already detached the instance before close ran");
  assert.equal(internal.retired.length, 0);

  let closeSettled = false;
  void Promise.all([closeA, closeB]).then(() => { closeSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(closeSettled, false, "close() waits for the reclaim close task");

  release();
  await Promise.all([reclaim, closeA, closeB]);
  assert.equal(closeCalls, 1);
});
test("close() still closes retired instances as a fallback and is idempotent", async () => {
  const { hub, cleanup } = makeHub();
  try {
    const bad = new FakeCloseable("throw");
    const registry = new FakeCloseable();
    const runtime = new FakeRuntime();
    const internal = internals(hub);
    internal.retired.push(bad, registry);
    internal.retiredRuntimes.push(runtime);

    await hub.close();
    assert.equal(bad.closeCalls, 1);
    assert.equal(registry.closeCalls, 1);
    assert.equal(runtime.closeCalls, 1);
    assert.equal(internal.retired.length, 0);
    assert.equal(internal.retiredRuntimes.length, 0);

    await hub.close();
    assert.equal(registry.closeCalls, 1, "a second close does not close again");
    assert.equal(runtime.closeCalls, 1);
    assert.equal(await hub.reclaimRetiredRuntimes(), 0, "nothing to reclaim after close");
  } finally {
    await cleanup();
  }
});
