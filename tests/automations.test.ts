import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AutomationManager, automationDefaultCwd, compileAutomationPrompt } from "../src/automations.js";
import { Scheduler, scheduleDefaultCwd } from "../src/scheduler.js";
import { trustFolder } from "../src/session.js";

function withTempHome(run: (home: string, workdir: string) => Promise<void> | void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-auto-test-"));
  const home = path.join(root, "home");
  const workdir = path.join(root, "repo");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workdir, { recursive: true });
  trustFolder(workdir, home);
  return Promise.resolve(run(home, workdir)).finally(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function failRenameFor(target: string): () => void {
  const original = fs.renameSync;
  fs.renameSync = ((...args: Parameters<typeof fs.renameSync>) => {
    if (String(args[1]) === target) throw new Error("simulated disk failure");
    return original(...args);
  }) as typeof fs.renameSync;
  return () => {
    fs.renameSync = original;
  };
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("scheduler clears nextRun when disabled, records name, supports cancel and history", async () => {
  await withTempHome(async (home, workdir) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let aborted = false;

    const scheduler = new Scheduler({
      home,
      execute: async (_job, control) => {
        control.signal.addEventListener("abort", () => {
          aborted = true;
          release();
        }, { once: true });
        await gate;
        return { error: "", reply: "ok" };
      },
    });

    const job = scheduler.save({
      name: "Nightly check",
      prompt: "Check repo",
      everyMinutes: 60,
      cwd: workdir,
      enabled: true,
    });
    assert.equal(job.name, "Nightly check");
    assert.ok(job.nextRun !== null);

    const disabled = scheduler.save({
      id: job.id,
      name: "Nightly check",
      prompt: "Check repo",
      everyMinutes: 60,
      cwd: workdir,
      enabled: false,
    });
    assert.equal(disabled.nextRun, null);

    const started = scheduler.runNow(job.id);
    assert.equal(started.started, true);
    assert.equal(scheduler.isRunning(job.id), true);
    assert.equal(scheduler.cancel(job.id), true);

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(aborted, true);
    assert.equal(scheduler.isRunning(job.id), false);

    const rows = scheduler.history(job.id, 10);
    assert.ok(rows.length >= 1);
    assert.equal(rows[0].outcome, "stopped");
  });
});

test("automations compile multi-step prompts, trigger on session_end, and log history", async () => {
  await withTempHome(async (home, workdir) => {
    const prompts: string[] = [];
    const deliveries: string[] = [];
    const manager = new AutomationManager({
      home,
      execute: async (job) => {
        prompts.push(job.prompt);
        return { error: "", reply: "Recap ready" };
      },
      deliver: (event) => { deliveries.push(event.reply); },
    });

    const created = manager.save({
      name: "Post-turn recap",
      description: "Summarize after foreground turn finishes",
      trigger: "session_end",
      cwd: workdir,
      deliver: "assistant",
      steps: [
        { title: "Inspect", prompt: "Inspect git diff." },
        { title: "Summarize", prompt: "Write a 3-bullet recap." },
      ],
    });
    assert.equal(created.trigger, "session_end");
    assert.equal(created.nextRun, null);
    assert.match(compileAutomationPrompt(created), /Step 1: Inspect/);
    assert.match(compileAutomationPrompt(created), /Step 2: Summarize/);

    manager.onSessionTurnEnd(workdir);
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(prompts.length, 1);
    assert.deepEqual(deliveries, ["Recap ready"]);
    const updated = manager.get(created.id);
    assert.equal(updated?.runCount, 1);
    assert.equal(updated?.lastOutcome, "done");

    const history = manager.history(created.id, 10);
    assert.equal(history.length, 1);
    assert.equal(history[0].trigger, "session_end");
    assert.equal(history[0].outcome, "done");
  });
});

test("automations: a failed write leaves memory and the stored file unchanged", async () => {
  await withTempHome((home, workdir) => {
    const now = 1_800_000_000_000;
    const manager = new AutomationManager({ home, now: () => now });
    const created = manager.save({
      name: "Original",
      trigger: "schedule",
      everyMinutes: 10,
      cwd: workdir,
      steps: [{ title: "Check", prompt: "Check the build." }],
    });
    const before = manager.list();
    const bytes = fs.readFileSync(manager.file, "utf8");
    const restore = failRenameFor(manager.file);
    try {
      assert.throws(() => manager.save({
        id: created.id,
        name: "Renamed",
        trigger: "schedule",
        everyMinutes: 20,
        cwd: workdir,
        steps: [{ title: "Check", prompt: "Something else." }],
      }), /simulated disk failure/);
      assert.deepEqual(manager.list(), before, "a failed save does not change the in-memory list");
      assert.equal(fs.readFileSync(manager.file, "utf8"), bytes, "a failed save does not touch the file");

      assert.throws(() => manager.remove(created.id), /simulated disk failure/);
      assert.deepEqual(manager.list(), before, "a failed remove keeps the automation");
      assert.equal(fs.readFileSync(manager.file, "utf8"), bytes, "a failed remove does not touch the file");

      const patch = (manager as unknown as { patch: (id: string, changes: Record<string, unknown>) => void }).patch;
      assert.throws(() => patch.call(manager, created.id, { runCount: 99 }), /simulated disk failure/);
      assert.deepEqual(manager.list(), before, "a failed patch does not change the in-memory object");
    } finally {
      restore();
    }
  });
});

test("scheduler: a failed write leaves memory and the stored file unchanged", async () => {
  await withTempHome(async (home, workdir) => {
    const now = 1_800_000_000_000;
    const scheduler = new Scheduler({ home, now: () => now, execute: async () => "" });
    const job = scheduler.save({ prompt: "Check repo", everyMinutes: 10, cwd: workdir });
    const before = scheduler.list();
    const bytes = fs.readFileSync(scheduler.file, "utf8");
    const restore = failRenameFor(scheduler.file);
    try {
      assert.throws(() => scheduler.save({ id: job.id, prompt: "Changed", everyMinutes: 20, cwd: workdir }), /simulated disk failure/);
      assert.deepEqual(scheduler.list(), before, "a failed save does not change the in-memory list");
      assert.equal(fs.readFileSync(scheduler.file, "utf8"), bytes, "a failed save does not touch the file");

      assert.throws(() => scheduler.remove(job.id), /simulated disk failure/);
      assert.deepEqual(scheduler.list(), before, "a failed remove keeps the schedule");
      assert.equal(fs.readFileSync(scheduler.file, "utf8"), bytes, "a failed remove does not touch the file");

      const patch = (scheduler as unknown as { patch: (id: string, changes: Record<string, unknown>) => void }).patch;
      assert.throws(() => patch.call(scheduler, job.id, { lastError: "patched" }), /simulated disk failure/);
      assert.deepEqual(scheduler.list(), before, "a failed patch does not change the in-memory object");
    } finally {
      restore();
    }
  });
});

test("automations: session_end without a cwd runs in the triggering session folder", async () => {
  await withTempHome(async (home, workdir) => {
    const seen: string[] = [];
    const manager = new AutomationManager({
      home,
      execute: async (job) => {
        seen.push(job.cwd ?? "");
        return { error: "", reply: "" };
      },
    });
    const created = manager.save({
      name: "Global recap",
      trigger: "session_end",
      steps: [{ title: "Recap", prompt: "Summarize the turn." }],
    });
    manager.onSessionTurnEnd(workdir);
    await waitFor(() => seen.length === 1, "the session_end automation to run");
    assert.equal(seen[0], path.resolve(workdir));
    assert.equal(manager.history(created.id, 10)[0]?.cwd, path.resolve(workdir));
  });
});

test("automations: schedule/manual without a cwd use the default scratch folder, explicit cwd is kept", async () => {
  await withTempHome(async (home, workdir) => {
    const seen: string[] = [];
    const manager = new AutomationManager({
      home,
      execute: async (job) => {
        seen.push(job.cwd ?? "");
        return { error: "", reply: "" };
      },
    });
    const def = automationDefaultCwd(home);

    const manual = manager.save({
      name: "Manual run",
      trigger: "manual",
      steps: [{ title: "Run", prompt: "Do the manual work." }],
    });
    manager.runNow(manual.id);
    await waitFor(() => seen.length === 1, "the manual automation to run");
    assert.equal(seen[0], def);
    assert.notEqual(path.resolve(seen[0]), path.resolve(process.cwd()));
    assert.ok(fs.existsSync(def), "the default scratch folder is created before the run");

    const scheduled = manager.save({
      name: "Scheduled run",
      trigger: "schedule",
      everyMinutes: 5,
      steps: [{ title: "Run", prompt: "Do the scheduled work." }],
    });
    manager.runNow(scheduled.id);
    await waitFor(() => seen.length === 2, "the scheduled automation to run");
    assert.equal(seen[1], def);

    const explicit = manager.save({
      name: "Explicit run",
      trigger: "manual",
      cwd: workdir,
      steps: [{ title: "Run", prompt: "Do the explicit work." }],
    });
    manager.runNow(explicit.id);
    await waitFor(() => seen.length === 3, "the explicit automation to run");
    assert.equal(seen[2], path.resolve(workdir));
  });
});

test("scheduler: a schedule without a cwd uses the default scratch folder", async () => {
  await withTempHome(async (home) => {
    const seen: string[] = [];
    const scheduler = new Scheduler({
      home,
      execute: async (job) => {
        seen.push(job.cwd ?? "");
        return "";
      },
    });
    const job = scheduler.save({ prompt: "Check the default folder", everyMinutes: 5 });
    const def = scheduleDefaultCwd(home);
    assert.equal(job.cwd, def);
    assert.notEqual(path.resolve(job.cwd), path.resolve(process.cwd()));

    const started = scheduler.runNow(job.id);
    assert.equal(started.started, true);
    await waitFor(() => seen.length === 1 && !scheduler.isRunning(job.id), "the schedule to run");
    assert.equal(seen[0], def);
    assert.ok(fs.existsSync(def), "the default scratch folder is created before the run");
  });
});
