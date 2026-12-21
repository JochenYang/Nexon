import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BackgroundTaskManager, formatTaskNotice } from "../src/tasks.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

/** Windows releases the killed process's handle on the working folder a moment later. */
async function removeDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeManager(): { manager: BackgroundTaskManager; dir: string; events: string[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-tasks-"));
  const events: string[] = [];
  const manager = new BackgroundTaskManager({
    sessionId: "test-session",
    sessionDir: dir,
    workdir: dir,
    onEvent: (event) => events.push(`${event.type}:${event.task.status}`),
  });
  return { manager, dir, events };
}

function nodeCommand(source: string): string {
  // Single-quoted shell argument keeps the JS source intact in bash -lc on every platform.
  return `node -e '${source.replace(/'/g, "'\\''")}'`;
}

test("background tasks: start returns at once, run detached, capture output and notify on exit", async () => {
  const { manager, dir, events } = makeManager();
  try {
    const started = manager.start(
      nodeCommand("console.log('hello-task'); setTimeout(() => console.log('bye-task'), 250);"),
      "say hello then bye",
      { ...process.env } as Record<string, string>,
    );
    assert.equal(started.ok, true, started.text);
    assert.ok(started.task);
    assert.equal(started.task?.status, "running");
    assert.match(started.text, new RegExp(started.task!.id));
    assert.match(started.text, /notified when it completes/i);
    assert.equal(manager.list()[0]?.id, started.task?.id);

    // Still running right after the call: the call returned before the command finished.
    assert.equal(manager.get(started.task!.id)?.status, "running");

    const ended = await manager.wait(started.task!.id, 8000);
    assert.equal(ended?.status, "exited");
    assert.equal(ended?.exitCode, 0);
    assert.ok(ended?.endedAt && ended.endedAt >= ended.startedAt);
    assert.ok(fs.existsSync(ended!.logPath), "the log file exists");
    const out = manager.output(started.task!.id);
    assert.equal(out.ok, true);
    assert.match(out.text, /hello-task/);
    assert.match(out.text, /bye-task/);
    assert.deepEqual(events, ["started:running", "ended:exited"]);

    const notice = formatTaskNotice(ended!, out.text);
    assert.match(notice, /background task/);
    assert.match(notice, /exited with code 0/);
    assert.match(notice, /say hello then bye/);
    assert.match(notice, /bye-task/);
  } finally {
    manager.shutdown();
    await removeDir(dir);
  }
});

test("background tasks: stop kills only the task handle and records who stopped it", async () => {
  const { manager, dir } = makeManager();
  try {
    const started = manager.start(nodeCommand("setInterval(() => {}, 1000);"), "stay alive", { ...process.env } as Record<string, string>);
    assert.equal(started.ok, true, started.text);
    const id = started.task!.id;
    const stopped = await manager.stop(id, "model");
    assert.equal(stopped.ok, true);
    assert.equal(stopped.task?.status, "stopped");
    assert.equal(stopped.task?.stopReason, "stopped_by_model");
    assert.equal(manager.get(id)?.status, "stopped");
    // A second stop answers cleanly; an unknown id is refused without touching anything.
    assert.equal((await manager.stop(id, "model")).ok, true);
    assert.equal((await manager.stop("bg-doesnotexist", "model")).ok, false);
    assert.equal(manager.output("bg-doesnotexist").ok, false);
    const notice = formatTaskNotice(manager.get(id)!, "");
    assert.match(notice, /stopped by you/);
  } finally {
    manager.shutdown();
    await removeDir(dir);
  }
});

test("background tasks: shutdown stops running tasks and refuses new starts", async () => {
  const { manager, dir } = makeManager();
  try {
    const started = manager.start(nodeCommand("setInterval(() => {}, 1000);"), "daemon", { ...process.env } as Record<string, string>);
    assert.equal(started.ok, true, started.text);
    manager.shutdown();
    assert.equal(manager.get(started.task!.id)?.status, "stopped");
    assert.equal(manager.get(started.task!.id)?.stopReason, "shutdown");
    const after = manager.start(nodeCommand("console.log('late')"), "late", { ...process.env } as Record<string, string>);
    assert.equal(after.ok, false);
  } finally {
    await removeDir(dir);
  }
});

test("background tasks: persisted running entries become interrupted after a restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-tasks-"));
  try {
    const manager = new BackgroundTaskManager({ sessionId: "s", sessionDir: dir, workdir: dir });
    // Write a record as an earlier service would have left it on disk.
    fs.mkdirSync(path.join(dir, "log", "tasks"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "log", "tasks", "index.json"),
      JSON.stringify([{ id: "bg-abcdef12", command: "x", description: "old", logPath: "log/tasks/bg-abcdef12.log", startedAt: 1, status: "running" }]),
      "utf8",
    );
    const restarted = new BackgroundTaskManager({ sessionId: "s", sessionDir: dir, workdir: dir });
    const rows = restarted.list();
    assert.equal(rows[0]?.status, "interrupted");
    assert.equal(rows[0]?.stopReason, "shutdown");
    manager.shutdown();
  } finally {
    await removeDir(dir);
  }
});

test("notification and exit wiring: session name, task switch, sound, service cleanup", () => {
  const app = read("desktop/renderer/src/App.tsx");
  const main = read("desktop/app-main.js");
  const notice = read("desktop/notice.html");
  const preload = read("desktop/preload.js");
  const controller = read("src/controller.ts");
  const web = read("src/web.ts");
  const server = read("src/server.ts");
  const settings = read("src/settings-schema.ts");

  // The desktop notice is titled by the completed conversation, not the generic placeholder.
  assert.match(app, /sessionTitleRef\.current \|\| t\("newConversation"\)/);
  assert.match(app, /kind: taskNotice \? "task" : "reply"/);
  assert.match(app, /sound: notifySoundRef\.current !== false/);
  assert.match(app, /settings\.notify_tasks/);
  assert.match(app, /settings\.notify_sound/);
  // Notification settings page exists and persists its keys.
  assert.match(read("desktop/renderer/src/settings/pages/notifications.tsx"), /change\("notify_tasks", on\)/);
  assert.match(read("desktop/renderer/src/settings/pages/notifications.tsx"), /change\("notify_sound", on\)/);
  assert.match(settings, /notify: \{/);
  assert.match(settings, /notify_tasks: \{/);
  assert.match(settings, /notify_sound: \{/);
  assert.match(server, /notify_tasks:/);
  assert.match(notice, /note\.kind === "task"/);
  assert.match(preload, /kind: String\(look\?\.kind \|\| "reply"\)/);
  assert.match(main, /kind: String\(look\.kind \|\| "reply"\) === "task"/);

  // Service shutdown closes background tasks and waits for async child closes before exiting.
  assert.match(controller, /this\.backgroundTasks\.shutdown\(\)/);
  assert.match(web, /const closing = Promise\.resolve\(running\.hub\.close\(\)\)/);
  assert.match(server, /close\(\): Promise<void>/);
  // Desktop cleanup: service leads its own POSIX process group, notice window is disposed on quit.
  assert.match(main, /detached: process\.platform !== "win32"/);
  assert.match(main, /notices\.dispose\(\)/);
  assert.match(read("desktop/notice.js"), /dispose\(\)/);
});
