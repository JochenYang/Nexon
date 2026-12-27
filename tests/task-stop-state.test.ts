import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { BackgroundTaskManager } from "../src/tasks.js";

function managerFor(t: TestContext): BackgroundTaskManager {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-task-stop-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }));
  const manager = new BackgroundTaskManager({ sessionId: "s", sessionDir: root, workdir: root });
  t.after(() => manager.shutdown());
  return manager;
}

test("a model stop confirms process exit before reporting stopped, without an invented exit code", async t => {
  const manager = managerFor(t);
  const marker = path.join(os.tmpdir(), `nexon-stop-marker-${process.pid}-${Date.now()}.txt`);
  t.after(() => fs.rmSync(marker, { force: true }));
  const command = `node -e 'setInterval(()=>{},1000)'`;
  const started = manager.start(command, "stop me", process.env);
  assert.ok(started.ok && started.task);
  const id = started.task.id;
  await new Promise(resolve => setTimeout(resolve, 450));
  const runningBefore = manager.get(id);
  assert.equal(runningBefore?.status, "running");
  assert.equal("exitCode" in runningBefore!, false);

  const peek = manager.wait(id, 20_000);
  const stopped = await manager.stop(id, "model");
  assert.equal(stopped.ok, true);
  assert.equal(stopped.task?.status, "stopped");
  assert.equal(stopped.task?.stopReason, "stopped_by_model");
  assert.equal("exitCode" in stopped.task!, false, "a signal-killed process reports no invented exitCode");
  assert.equal(typeof stopped.task?.endedAt, "number");
  assert.equal(manager.get(id)?.status, "stopped");
  const observed = await Promise.race([peek, new Promise(resolve => setTimeout(() => resolve("pending"), 100))]);
  assert.notEqual(observed, "pending", "an existing waiter settles once stop resolves, without polling");
  assert.equal((observed as { status: string }).status, "stopped");
  assert.equal("exitCode" in (observed as object), false);
});

test("a task that exits on its own while stop is requested keeps its real exit result", async t => {
  const manager = managerFor(t);
  const started = manager.start(
    `node -e 'setTimeout(() => process.exit(0), 500)'`,
    "finishes naturally",
    process.env,
  );
  assert.ok(started.task);
  const id = started.task.id;
  await new Promise(resolve => setTimeout(resolve, 150));
  // If the process already exited on its own, its real status and code win over a stop request.
  const [first] = await Promise.all([manager.stop(id, "model")]);
  const record = manager.get(id)!;
  assert.notEqual(record.status, "running");
  if (record.status === "exited") {
    assert.equal(record.exitCode, 0);
  } else {
    assert.equal(first.task?.status, record.status);
  }
});

test("stopping is idempotent and a second caller waits for the same confirmed result", async t => {
  const manager = managerFor(t);
  const started = manager.start("node -e \"setInterval(()=>{},1000)\"", "shared stop", process.env);
  assert.ok(started.task);
  await new Promise(resolve => setTimeout(resolve, 400));
  const [a, b] = await Promise.all([manager.stop(started.task.id, "model"), manager.stop(started.task.id, "user")]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.task?.status, "stopped");
  assert.equal(b.task?.status, "stopped");
  assert.equal(manager.get(started.task.id)?.status, "stopped");
  assert.equal(a.task?.stopReason, b.task?.stopReason);
  const after = await manager.stop(a.task!.id, "model");
  assert.match(after.text, /is not running \(stopped\)/);
});

test("stop rejects gracefully when the task id does not exist", async t => {
  const manager = managerFor(t);
  const result = await manager.stop("bg-missing00", "model");
  assert.equal(result.ok, false);
  assert.match(result.text, /no task with ID/);
});

test("if termination cannot stop the process, stop reports failure instead of a fake terminal state", async t => {
  const manager = managerFor(t);
  const started = manager.start("node -e \"setInterval(()=>{},1000)\"", "unstoppable stub", process.env);
  assert.ok(started.task);
  const id = started.task.id;
  await new Promise(resolve => setTimeout(resolve, 350));
  const internals = manager as unknown as {
    tasks: Map<string, { child: import("node:child_process").ChildProcess | null }>;
  };
  const live = internals.tasks.get(id)!;
  // Simulate a kill request that silently fails to deliver (e.g. Access Denied).
  const realKill = live.child!.kill.bind(live.child!);
  live.child!.kill = () => false;
  Object.defineProperty(live.child!, "pid", { value: undefined, configurable: true });
  const result = await manager.stop(id, "model");
  assert.equal(result.ok, false, "a task still alive after stop must not report ok=true");
  assert.equal(manager.get(id)?.status, "running");
  assert.match(result.text, /could not stop|failed to stop|still running/i);
  // Restore kill capability and end the real child before the temp folder is removed.
  if (live.child && process.platform !== "win32") process.kill(-live.child.pid!, "SIGKILL");
  else realKill("SIGKILL");
  await new Promise(resolve => setTimeout(resolve, 800));
  manager.shutdown();
});
