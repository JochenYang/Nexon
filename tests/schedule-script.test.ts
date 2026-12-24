import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SCRIPT_ALLOWLIST_FILE } from "../src/code-runner.js";
import { runWithAgent, Scheduler, ScheduleError } from "../src/scheduler.js";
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

test("a schedule accepts a saved script instead of a prompt and validates the path", () => {
  const home = tmp("nexon-script-schedule-home-");
  try {
    const scheduler = new Scheduler({ home });
    const saved = scheduler.save({
      prompt: "",
      script: "tools/report.js",
      cron: null,
      everyMinutes: 60,
      cwd: home,
    });
    assert.equal(saved.script, "tools/report.js");
    assert.equal(saved.prompt, "");

    for (const bad of ["../escape.js", "/abs/report.js", "tools/\0bad.js", "x".repeat(500)]) {
      assert.throws(
        () => scheduler.save({ prompt: "", script: bad, cron: null, everyMinutes: 60, cwd: home }),
        ScheduleError,
        `${bad} is refused`,
      );
    }
    assert.throws(() => scheduler.save({ prompt: "", cron: null, everyMinutes: 60, cwd: home }), /prompt or a saved script/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a script schedule round-trips through the schedules file", () => {
  const home = tmp("nexon-script-roundtrip-home-");
  try {
    const first = new Scheduler({ home });
    const saved = first.save({ prompt: "", script: "tools/report.js", cron: null, everyMinutes: 60, cwd: home });
    const second = new Scheduler({ home });
    const read = second.get(saved.id);
    assert.equal(read?.script, "tools/report.js");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("running a script schedule executes the saved script through the code tool path", async () => {
  const home = tmp("nexon-script-run-home-");
  const cwd = tmp("nexon-script-run-cwd-");
  try {
    trustFolder(cwd, home);
    saveSettings({ scheduled_mode: "full" }, home);
    fs.mkdirSync(path.join(home, "scripts"), { recursive: true });
    writeScript(path.join(home, "scripts"), "report.js", "result = \"scheduled-report:\" + (args && args.kind ? args.kind : \"none\");");
    const scheduler = new Scheduler({ home });
    const job = scheduler.save({
      prompt: "",
      script: "report.js",
      cron: null,
      everyMinutes: 60,
      cwd,
    });
    const telemetry = await runWithAgent({ ...job, prompt: "" }, home);
    assert.match(telemetry.reply, /scheduled-report:none/);
    assert.equal(telemetry.error, "");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a script that is not allowlisted fails the scheduled run with a readable reason", async () => {
  const home = tmp("nexon-script-deny-home-");
  const cwd = tmp("nexon-script-deny-cwd-");
  try {
    trustFolder(cwd, home);
    saveSettings({ scheduled_mode: "full" }, home);
    fs.mkdirSync(path.join(home, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(home, "scripts", "loose.js"), "result = 1;", "utf8");
    const job = {
      id: "loose",
      prompt: "",
      script: "loose.js",
      cron: null,
      everyMinutes: 60,
      cwd,
      enabled: true,
      deliver: null,
      lastRun: null,
      nextRun: null,
      lastError: null,
    } as const;
    const telemetry = await runWithAgent({ ...job, script: "loose.js" }, home).catch((err: unknown) => ({
      reply: "",
      error: err instanceof Error ? err.message : String(err),
    }));
    const text = `${telemetry.reply}\n${telemetry.error}`;
    assert.match(text, /allowlist|allowlisted|sha256/i);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
