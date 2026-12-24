import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SCRIPT_ALLOWLIST_FILE } from "../src/code-runner.js";
import { Scheduler, ScheduleError } from "../src/scheduler.js";
import { saveSettings, trustFolder } from "../src/session.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeScript(root: string, name: string, body: string): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, name), body, "utf8");
  const allow = path.join(root, SCRIPT_ALLOWLIST_FILE);
  const existing = fs.existsSync(allow)
    ? JSON.parse(fs.readFileSync(allow, "utf8")) as { scripts?: Record<string, string> }
    : {};
  const scripts = { ...(existing.scripts ?? {}), [name]: crypto.createHash("sha256").update(body, "utf8").digest("hex") };
  fs.writeFileSync(allow, JSON.stringify({ scripts }), "utf8");
}

const crons = { cron: null, everyMinutes: 60 } as const;

test("a script target and a prompt are one target: saving a script clears the prompt", () => {
  const home = tmp("nexon-w23-one-home-");
  try {
    const scheduler = new Scheduler({ home });
    const withPrompt = scheduler.save({ prompt: "say hello", script: "tools/report.js", cwd: home, ...crons });
    assert.equal(withPrompt.prompt, "", "a script target stores no stale prompt");
    assert.equal(withPrompt.script, "tools/report.js");

    const backToPrompt = scheduler.save({ id: withPrompt.id, prompt: "say hello", cwd: home, ...crons });
    assert.equal(backToPrompt.prompt, "say hello");
    assert.equal(backToPrompt.script, undefined, "clearing the script switches the target back to the prompt");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a script path that names another folder is refused without rejecting a dotted name", () => {
  const home = tmp("nexon-w23-path-home-");
  try {
    const scheduler = new Scheduler({ home });
    for (const bad of ["../escape.js", "tools/../../escape.js", "/abs/report.js", "tools/\0bad.js", "C:\\abs.js"]) {
      assert.throws(() => scheduler.save({ prompt: "", script: bad, cwd: home, ...crons }), ScheduleError, bad);
    }
    // A real file name may contain two dots; only a whole `..` segment is a parent.
    const ok = scheduler.save({ prompt: "", script: "tools/foo..bar.js", cwd: home, ...crons });
    assert.equal(ok.script, "tools/foo..bar.js");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a hand-edited schedules file cannot load a script with a parent or absolute path", () => {
  const home = tmp("nexon-w23-normalize-home-");
  try {
    const first = new Scheduler({ home });
    const saved = first.save({ prompt: "", script: "tools/report.js", cwd: home, ...crons });
    const file = path.join(home, "schedules.json");
    const read = JSON.parse(fs.readFileSync(file, "utf8")) as { value: Array<Record<string, unknown>> };
    const target = read.value.find((row) => row.id === saved.id)!;
    target.script = "../escape.js";
    fs.writeFileSync(file, JSON.stringify(read), "utf8");
    const second = new Scheduler({ home });
    assert.equal(second.get(saved.id), null, "the invalid row is dropped rather than loaded");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a failing script records its reason once in the ledger", async () => {
  const home = tmp("nexon-w23-ledger-home-");
  const cwd = tmp("nexon-w23-ledger-cwd-");
  try {
    trustFolder(cwd, home);
    saveSettings({ scheduled_mode: "full" }, home);
    const scheduler = new Scheduler({ home, tickMs: 50 });
    const job = scheduler.save({ prompt: "", script: "missing.js", cwd, ...crons, enabled: true });
    scheduler.runNow(job.id);
    const deadline = Date.now() + 15_000;
    let row: { outcome?: string; error?: string } | undefined;
    while (Date.now() < deadline) {
      row = scheduler.history(job.id, 5)[0] as { outcome?: string; error?: string } | undefined;
      if (row) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(row, "the run reached the ledger");
    assert.equal(row?.outcome, "error");
    const detail = String(row?.error ?? "");
    assert.match(detail, /allowlist|allowlisted|sha256/i);
    // The reason is one sentence: a duplicated copy would repeat the whole detail.
    const sentence = detail.split("; ")[0] ?? detail;
    assert.equal(detail.split(sentence).length - 1, 1, `the reason appears once: ${detail}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("stopping a running script ends it promptly", async () => {
  const home = tmp("nexon-w23-stop-home-");
  const cwd = tmp("nexon-w23-stop-cwd-");
  try {
    trustFolder(cwd, home);
    saveSettings({ scheduled_mode: "full" }, home);
    writeScript(path.join(home, "scripts"), "slow.js", "await new Promise((resolve) => { const end = Date.now() + 20000; while (Date.now() < end) {} }); result = \"finished\";");
    const scheduler = new Scheduler({ home, tickMs: 50 });
    const job = scheduler.save({ prompt: "", script: "slow.js", cwd, ...crons, enabled: true });
    scheduler.runNow(job.id);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const startedStop = Date.now();
    assert.equal(scheduler.cancel(job.id), true, "the run is in flight and can be cancelled");
    const deadline = Date.now() + 10_000;
    while (scheduler.isRunning(job.id) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(scheduler.isRunning(job.id), false, "the run released its slot");
    assert.ok(Date.now() - startedStop < 8_000, `the run stopped in ${Date.now() - startedStop}ms, not the script's 20s`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
