import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { MAX_SCHEDULES, Scheduler } from "../src/scheduler.js";
import { trustFolder } from "../src/session.js";
import { runScheduleTool } from "../src/tools/schedule.js";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function until(check: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("schedule tool: list, create and run; the folder rule is trusted or scratch, never overlapping home", async () => {
  const home = tempDir("nexon-schedule-tool-");
  const trusted = tempDir("nexon-schedule-trusted-");
  const untrusted = tempDir("nexon-schedule-untrusted-");
  const scratch = path.join(home, "workspaces", "assistant");
  fs.mkdirSync(scratch, { recursive: true });
  trustFolder(trusted, home);
  const now = new Date(2026, 0, 1, 10, 0, 0).getTime();
  let calls = 0;
  const scheduler = new Scheduler({ home, now: () => now, execute: async () => { calls += 1; return ""; } });
  const options = { scheduler, home, defaultWorkdir: scratch };
  try {
    assert.match(runScheduleTool({ action: "list" }, options).text, /No scheduled prompts/);

    const created = runScheduleTool({ action: "create", prompt: "check disk", everyMinutes: 30 }, options);
    assert.equal(created.ok, true, created.text);
    assert.match(created.text, /Created schedule [a-z0-9-]+/);
    assert.match(created.text, /next run \d{4}-\d\d-\d\dT/);
    const jobId = created.text.match(/Created schedule ([a-z0-9-]+)/)![1];
    const stored = scheduler.get(jobId)!;
    assert.equal(stored.cwd, scratch, "the default workdir is the assistant's own scratch folder");
    assert.equal(stored.deliver, null);

    const trustedJob = runScheduleTool({
      action: "create", prompt: "nightly", cron: "0 3 * * *", workdir: trusted,
    }, options);
    assert.equal(trustedJob.ok, true, trustedJob.text);
    assert.equal(scheduler.get(trustedJob.text.match(/Created schedule ([a-z0-9-]+)/)![1])?.cwd, trusted);

    const scratchJob = runScheduleTool({
      action: "create", prompt: "in scratch", everyMinutes: 5, workdir: scratch, deliver: "assistant",
    }, options);
    assert.equal(scratchJob.ok, true, scratchJob.text);
    assert.equal(scheduler.get(scratchJob.text.match(/Created schedule ([a-z0-9-]+)/)![1])?.deliver, "assistant");

    const list = runScheduleTool({ action: "list" }, options);
    assert.ok(list.text.includes(jobId));

    for (const args of [
      { action: "create", prompt: "both", cron: "*/5 * * * *", everyMinutes: 5 },
      { action: "create", prompt: "neither" },
      { action: "create", prompt: "untrusted", everyMinutes: 5, workdir: untrusted },
      { action: "create", prompt: "overlap", everyMinutes: 5, workdir: home },
      { action: "create", prompt: "bad deliver", everyMinutes: 5, deliver: "inbox" },
      { action: "run" },
      { action: "run", id: "missing-id" },
      { action: "delete", id: "x" },
    ]) {
      const refused = runScheduleTool(args, options);
      assert.equal(refused.ok, false, JSON.stringify(args));
      assert.match(refused.text, /^\[schedule\] /, refused.text);
    }
    assert.match(runScheduleTool({ action: "create", prompt: "u", everyMinutes: 5, workdir: untrusted }, options).text,
      /trusted folder or a scratch workspace/);
    assert.match(runScheduleTool({ action: "create", prompt: "o", everyMinutes: 5, workdir: home }, options).text,
      /overlaps Nexon's home/);

    const ran = runScheduleTool({ action: "run", id: scratchJob.text.match(/Created schedule ([a-z0-9-]+)/)![1] }, options);
    assert.equal(ran.ok, true, ran.text);
    assert.match(ran.text, /Started schedule/);
    assert.match(ran.text, /next run \d{4}-\d\d-\d\dT/);
    await until(() => !scheduler.isRunning(scratchJob.text.match(/Created schedule ([a-z0-9-]+)/)![1]), "the run to end");
    assert.equal(calls, 1, "a scratch folder runs without a trust prompt");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("schedule tool: a schedule the model creates runs at most every five minutes, and the list is bounded", async () => {
  const home = tempDir("nexon-schedule-tool-bounds-");
  const scratch = path.join(home, "workspaces", "assistant");
  fs.mkdirSync(scratch, { recursive: true });
  const scheduler = new Scheduler({ home, execute: async () => "" });
  const options = { scheduler, home, defaultWorkdir: scratch };
  try {
    for (const args of [
      { action: "create", prompt: "too often", everyMinutes: 1 },
      { action: "create", prompt: "too often", cron: "* * * * *" },
      { action: "create", prompt: "too often", cron: "*/2 * * * *" },
    ]) {
      const refused = runScheduleTool(args, options);
      assert.equal(refused.ok, false, JSON.stringify(args));
      assert.match(refused.text, /at most every 5 minutes/, refused.text);
    }
    const badCron = runScheduleTool({ action: "create", prompt: "bad", cron: "not a cron" }, options);
    assert.equal(badCron.ok, false);
    assert.match(badCron.text, /not valid/);
    // The root of the scratch tree is not a scratch folder: it holds every other one, and it sits
    // inside Nexon's home, so a run there is refused outright.
    const root = runScheduleTool({ action: "create", prompt: "the root", everyMinutes: 60, workdir: path.join(home, "workspaces") }, options);
    assert.equal(root.ok, false);
    assert.match(root.text, /overlaps Nexon's home|trusted folder or a scratch workspace/);
    assert.equal(scheduler.list().length, 0, "nothing was stored");

    // A person may still schedule something every minute on the settings page; only the tool is
    // held to the interval, and the list as a whole is bounded.
    assert.equal(scheduler.save({ prompt: "the person's own", everyMinutes: 1, cwd: scratch }).everyMinutes, 1);
    for (let at = 1; at < MAX_SCHEDULES; at += 1) {
      assert.equal(runScheduleTool({ action: "create", prompt: `job ${at}`, everyMinutes: 60 }, options).ok, true);
    }
    const extra = runScheduleTool({ action: "create", prompt: "one too many", everyMinutes: 60 }, options);
    assert.equal(extra.ok, false);
    assert.match(extra.text, new RegExp(`At most ${MAX_SCHEDULES} schedules`));
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("schedules API: deliver is accepted and stored", async () => {
  const home = tempDir("nexon-schedule-deliver-");
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const made = await fetch(`${url.origin}/api/schedules`, {
      method: "POST", headers, body: JSON.stringify({ prompt: "daily", everyMinutes: 60, deliver: "assistant" }),
    });
    assert.equal(made.status, 200);
    const body = await made.json() as { schedule: { id: string; deliver: string | null } };
    assert.equal(body.schedule.deliver, "assistant");
    const list = await (await fetch(`${url.origin}/api/schedules`, { headers })).json() as {
      schedules: Array<{ id: string; deliver: string | null }>;
    };
    assert.equal(list.schedules.find((row) => row.id === body.schedule.id)?.deliver, "assistant");
  } finally {
    running.hub.close();
    running.http.close();
  }
});
