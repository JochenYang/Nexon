import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AutomationManager, compileAutomationPrompt } from "../src/automations.js";
import { Scheduler } from "../src/scheduler.js";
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
