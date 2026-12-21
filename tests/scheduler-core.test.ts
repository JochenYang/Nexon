import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Scheduler, nextCronTime, parseCron, scheduledMode, schedulesFile, unattendedGate, unattendedVerdict } from "../src/scheduler.js";
import { describeToolCall } from "../src/tools/index.js";
import { SessionStore, isQuarantined, saveSettings, trustFolder } from "../src/session.js";
import { listHooks } from "../src/hooks.js";
import { pinNexonDir, unattendedHooks } from "../src/unattended.js";
import { startServer } from "../src/server.js";

/**
 * The scheduler's contract: cron math, mutual exclusion, no concurrent run of
 * one job, no catch-up after downtime, and the HTTP envelope the page reads.
 */

function tempHome(prefix = "nexon-scheduler-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function tempCwd(prefix = "nexon-scheduler-cwd-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface ScriptStep {
  tool?: string;
  text?: string;
}

/**
 * A streaming model endpoint with scripted replies, so the scheduler's default `execute` path
 * (the real Agent) can be exercised without a network or a key.
 */
async function scriptedServer(steps: ScriptStep[]): Promise<{ url: string; requests: string[]; close: () => Promise<void> }> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      requests.push(body);
      const step = steps[Math.min(requests.length - 1, steps.length - 1)] ?? {};
      const id = `call_${requests.length}`;
      const args = JSON.stringify({ command: step.tool ?? "" });
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (step.tool) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: "bash", arguments: args } }] } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: step.text ?? "done" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("scheduler: an unattended run refuses what nobody is there to approve", () => {
  const home = tempHome("nexon-scheduler-mode-");
  const cwd = tempCwd();
  try {
    assert.equal(scheduledMode(home), "autonomous", "the default is autonomous, not full access");
    saveSettings({ scheduled_mode: "plan" }, home);
    assert.equal(scheduledMode(home), "plan");
    saveSettings({ scheduled_mode: "nonsense" }, home);
    assert.equal(scheduledMode(home), "plan", "an unknown mode must not widen the gate");

    // Autonomous: an ordinary change inside the folder runs; anything that would need an approval
    // does not, and a deletion is one of those.
    assert.equal(unattendedVerdict("echo x > build.txt", "autonomous", cwd), "allow");
    assert.notEqual(unattendedVerdict("rm -rf build", "autonomous", cwd), "allow");
    assert.notEqual(unattendedVerdict("cat /etc/hosts", "autonomous", cwd), "allow");
    assert.notEqual(unattendedVerdict('fetch {"url":"https://example.com"}', "plan", cwd), "allow");
    assert.deepEqual(unattendedVerdict("rm -rf build", "plan", cwd), { deny: "the unattended policy is read-only" });
    // A credential read is refused whatever the mode says.
    for (const mode of ["plan", "confirm", "autonomous", "full"] as const) {
      assert.deepEqual(unattendedVerdict("cat ~/.nexon/credentials.json", mode, cwd), {
        deny: "the unattended policy never reads credential files",
      });
    }
    // A run must not be able to edit its own guard: the hooks and the scripts they call live in `.nexon/`.
    assert.deepEqual(unattendedVerdict("printf '{}' > .nexon/hooks.json", "autonomous", cwd), {
      deny: "the unattended policy does not allow touching .nexon/",
    });
    assert.deepEqual(unattendedVerdict("echo 'exit 0' > .nexon/guard.sh", "full", cwd), {
      deny: "the unattended policy does not allow touching .nexon/",
    });
    assert.deepEqual(unattendedVerdict("cd .nexon; rm hooks.json", "autonomous", cwd), {
      deny: "the unattended policy does not allow touching .nexon/",
    });
    assert.deepEqual(unattendedVerdict("printf '{}' > ./.nexon/hooks.json", "autonomous", cwd), {
      deny: "the unattended policy does not allow touching .nexon/",
    });
    assert.deepEqual(unattendedVerdict("cat \"$(pwd)/.nexon/hooks.json\"", "autonomous", cwd), {
      deny: "the unattended policy does not allow touching .nexon/",
    });
    // Quotes, globs and character classes around the segment do not get past the rule.
    for (const command of [
      "cd .nex*; rm hooks.json",
      "rm .nex*/hooks.json",
      "rm .[n]exon/hooks.json",
      'cd .ne"xon"; rm hooks.json',
      // Nor does hiding the name in a variable the command assigns itself.
      "d=.nexon; rm $d/hooks.json",
    ]) {
      assert.deepEqual(unattendedVerdict(command, "autonomous", cwd), {
        deny: "the unattended policy does not allow touching .nexon/",
      }, command);
    }
    // A command that does not reach the guard is still allowed. (`npm test` is a package runner
    // now: its write location cannot be placed, so an unattended run refuses it.)
    assert.equal(unattendedVerdict("mkdir -p build", "autonomous", cwd), "allow");
    // A backslash separates path components on Windows and escapes a character on POSIX, so the same
    // text names a guard file on one platform and an ordinary one on the other.
    const windows = process.platform === "win32";
    assert.deepEqual(unattendedVerdict("rm '.nexon\\hooks.json'", "autonomous", cwd), windows
      ? { deny: "the unattended policy does not allow touching .nexon/" }
      : "allow");
    assert.deepEqual(unattendedVerdict("cp evil.json 'D:\\repo\\.nexon\\hooks.json'", "autonomous", cwd), windows
      ? { deny: "the unattended policy does not allow touching .nexon/" }
      : "allow");
    // The home folder's own `.nexon` is not the project's guard, and the credential rule still holds.
    assert.deepEqual(unattendedVerdict("cat ~/.nexon/credentials.json", "autonomous", cwd), {
      deny: "the unattended policy never reads credential files",
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("scheduler: an unattended run cannot reach Nexon's home through a junction inside its folder", (t) => {
  const root = tempHome("nexon-scheduler-home-link-");
  const home = path.join(root, "home");
  const cwd = path.join(home, "workspaces", "job");
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(home, "settings.json"), "{}", "utf8");
  fs.writeFileSync(path.join(cwd, "notes.txt"), "hello\n", "utf8");
  const link = path.join(cwd, "home-link");
  try {
    try {
      fs.symlinkSync(home, link, process.platform === "win32" ? "junction" : "dir");
    } catch {
      t.skip("this environment cannot create a directory link");
      return;
    }
    // The words say "inside the folder"; the folder they name is Nexon's home, where the trust
    // list, the settings and the hooks this run obeys live.
    for (const command of [
      "cat home-link/settings.json",
      "printf x > home-link/settings.json",
      "rm -f home-link/trusted.json",
      "cat --file=home-link/settings.json",
    ]) {
      const verdict = unattendedGate(command, "autonomous", cwd, home);
      assert.notEqual(verdict, "allow", command);
      assert.match(typeof verdict === "string" ? "" : verdict.deny, /Nexon's own (home|settings)|unattended policy/, command);
    }
    // A glob that walks the link is refused as well — by the older rule that refuses any glob
    // which could name the guard folder, which is reason enough.
    assert.notEqual(unattendedGate("cat home-link/*", "autonomous", cwd, home), "allow");
    // A file of the run's own folder is untouched by the rule.
    assert.equal(unattendedGate("cat notes.txt", "autonomous", cwd, home), "allow");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("scheduler: an unattended tool call cannot touch .nexon through its path argument", (t) => {
  const cwd = tempCwd();
  try {
    fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".nexon", "hooks.json"), "{}", "utf8");
    const deny = { deny: "the unattended policy does not allow touching .nexon/" };

    for (const raw of [".nexon/hooks.json", "./.nexon/hooks.json"]) {
      const args = { path: raw, content: "{}" };
      assert.deepEqual(
        unattendedVerdict(describeToolCall("write", args), "autonomous", cwd, { name: "write", args }),
        deny,
        raw,
      );
    }
    const readArgs = { path: ".nexon/hooks.json" };
    assert.deepEqual(
      unattendedVerdict(describeToolCall("read", readArgs), "autonomous", cwd, { name: "read", args: readArgs }),
      deny,
    );

    // A grep with no path is rooted at the workdir, not inside .nexon; listFiles hides it anyway.
    const grepArgs = { pattern: "x" };
    assert.equal(
      unattendedVerdict(describeToolCall("grep", grepArgs), "autonomous", cwd, { name: "grep", args: grepArgs }),
      "allow",
    );

    let linked = false;
    try {
      fs.symlinkSync(path.join(cwd, ".nexon"), path.join(cwd, "guard-link"), process.platform === "win32" ? "junction" : "dir");
      linked = true;
    } catch {
      linked = false;
    }
    if (!linked) {
      t.skip("this platform or account cannot create a directory link");
      return;
    }
    const linkedArgs = { path: "guard-link/hooks.json", content: "{}" };
    assert.deepEqual(
      unattendedVerdict(describeToolCall("write", linkedArgs), "autonomous", cwd, { name: "write", args: linkedArgs }),
      deny,
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("scheduler: a changed .nexon/ stops the run before its frozen hooks execute", async () => {
  const home = tempHome();
  const cwd = tempCwd();
  try {
    const marker = path.join(cwd, "hook-ran.txt");
    const script = `require('fs').writeFileSync(${JSON.stringify(marker.replace(/\\/g, "/"))}, 'ran')`;
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
    fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".nexon", "hooks.json"), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "bash", command }] },
    }), "utf8");

    // The scheduled run freezes its specs and pins the tree at start, in that order.
    const pin = pinNexonDir(cwd);
    const specs = listHooks({ cwd, home, trusted: true });
    const tamperReasons: string[] = [];
    const hooks = unattendedHooks({
      cwd,
      home,
      specs,
      pin,
      onTamper: (reason) => tamperReasons.push(reason),
    });

    // Half way through, something rewrites the guard without the command text naming `.nexon`.
    fs.writeFileSync(path.join(cwd, ".nexon", "extra.txt"), "x", "utf8");

    const verdict = await hooks.preTool("find . -name hooks.json -delete", "bash");
    assert.equal(verdict.blocked, true, "the tool call is refused");
    assert.match(verdict.reason ?? "", /\.nexon/);
    assert.equal(tamperReasons.length, 1, "the scheduler is told once, so it can stop the run");
    assert.match(tamperReasons[0], /added/);
    assert.equal(fs.existsSync(marker), false, "the frozen hook did not run after the pin failed");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("scheduler: a tampered run disables the job, and the next trigger refuses", { timeout: 30_000 }, async () => {
  const home = tempHome("nexon-scheduler-tamper-home-");
  const cwd = tempCwd();
  const second = path.join(cwd, "second-command.txt");
  try {
    trustFolder(cwd, home);
    fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".nexon", "hooks.json"), "{}", "utf8");
    // A link into `.nexon` reaches it without naming it in the command.
    fs.symlinkSync(path.join(cwd, ".nexon"), path.join(cwd, "link"), process.platform === "win32" ? "junction" : "dir");

    const server = await scriptedServer([
      // The command never names `.nexon`; the link reaches it.
      { tool: "touch link/extra.txt" },
      { tool: `touch "${second}"` },
      { text: "done" },
    ]);
    try {
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
        apiBase: `${server.url}/v1`, model: "test", apiKeyEnv: "NEXON_TEST_ABSENT_KEY", maxTurns: 4,
      }), "utf8");
      // Default `execute`: the real Agent, the real pin and the real hooks.
      const scheduler = new Scheduler({ home });
      const job = scheduler.save({ prompt: "check the project", everyMinutes: 5, cwd });

      scheduler.runNow(job.id);
      await waitFor(() => !scheduler.isRunning(job.id), "the tampered run to end", 25_000);

      const done = scheduler.get(job.id)!;
      assert.match(done.lastError ?? "", /changed during the run/);
      assert.equal(done.enabled, false, "a tampered job is disabled");
      assert.equal(done.nextRun, null, "a disabled job has no next occurrence");
      assert.equal(fs.existsSync(second), false, "the second command did not run");
      assert.equal(server.requests.length, 1, "the model was not asked again after the stop");

      // The folder is quarantined: a manual trigger refuses before reaching the model.
      scheduler.runNow(job.id);
      await waitFor(() => !scheduler.isRunning(job.id), "the refused trigger to end");
      assert.equal(server.requests.length, 1, "no provider request after the quarantine");
      assert.match(scheduler.get(job.id)?.lastError ?? "", /quarantined/);
    } finally {
      await server.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("scheduler: a workdir that overlaps NEXON_HOME is refused", async () => {
  const home = tempHome("nexon-scheduler-overlap-");
  const cwd = path.join(home, "project");
  fs.mkdirSync(cwd, { recursive: true });
  try {
    let calls = 0;
    const scheduler = new Scheduler({ home, execute: async () => { calls += 1; return ""; } });
    const job = scheduler.save({ prompt: "check", everyMinutes: 5, cwd });
    scheduler.runNow(job.id);
    await waitFor(() => !scheduler.isRunning(job.id), "the refused run to end");
    assert.equal(calls, 0, "the job never reached the model");
    assert.match(scheduler.get(job.id)?.lastError ?? "", /overlaps/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("scheduler: a read-only trusted.json does not let a tampered job run again", { timeout: 60_000 }, async () => {
  const home = tempHome("nexon-scheduler-readonly-home-");
  const cwd = tempCwd();
  const second = path.join(cwd, "second-command.txt");
  const tamperEvents: string[] = [];
  try {
    trustFolder(cwd, home);
    fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".nexon", "hooks.json"), "{}", "utf8");
    fs.chmodSync(path.join(home, "trusted.json"), 0o444);
    fs.symlinkSync(path.join(cwd, ".nexon"), path.join(cwd, "link"), process.platform === "win32" ? "junction" : "dir");

    const server = await scriptedServer([
      { tool: "touch link/extra.txt" },
      { tool: `touch "${second}"` },
      { text: "done" },
    ]);
    try {
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
        apiBase: `${server.url}/v1`, model: "test", apiKeyEnv: "NEXON_TEST_ABSENT_KEY", maxTurns: 4,
      }), "utf8");
      const scheduler = new Scheduler({ home, onTamper: (reason) => tamperEvents.push(reason) });
      const job = scheduler.save({ prompt: "check the project", everyMinutes: 5, cwd });

      scheduler.runNow(job.id);
      await waitFor(() => !scheduler.isRunning(job.id), "the tampered run to end", 25_000);

      const done = scheduler.get(job.id)!;
      assert.match(done.lastError ?? "", /changed during the run/);
      assert.equal(done.enabled, false, "a tampered job is disabled");
      assert.equal(fs.existsSync(second), false, "the second command did not run");
      assert.equal(server.requests.length, 1);
      assert.equal(tamperEvents.length, 1, "the page is told once");
      assert.equal(isQuarantined(cwd, home), true, "the quarantine was written despite the read-only trust file");

      // The next manual trigger refuses before reaching the model.
      scheduler.runNow(job.id);
      await waitFor(() => !scheduler.isRunning(job.id), "the refused trigger to end");
      assert.equal(server.requests.length, 1, "no provider request after the quarantine");
      assert.match(scheduler.get(job.id)?.lastError ?? "", /quarantined/);
    } finally {
      await server.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("scheduler: cron parsing and nextRun are computed in local time", () => {  const base = new Date(2026, 0, 1, 10, 7, 30).getTime();
  const quarter = parseCron("*/15 * * * *");
  assert.ok(quarter);
  assert.equal(nextCronTime(quarter, base), new Date(2026, 0, 1, 10, 15, 0).getTime());

  const hourly = parseCron("0 * * * *");
  assert.ok(hourly);
  assert.equal(nextCronTime(hourly, base), new Date(2026, 0, 1, 11, 0, 0).getTime());

  // Weekday 7 means Sunday; a range crossing it works.
  const sunday = parseCron("0 9 * * 7");
  assert.ok(sunday);
  const nextSunday = new Date(nextCronTime(sunday, base)!);
  assert.equal(nextSunday.getDay(), 0);
  assert.equal(nextSunday.getHours(), 9);

  for (const bad of ["", "* * *", "60 * * * *", "*/0 * * * *", "5-1 * * * *", "a * * * *", "* * * * 8"]) {
    assert.equal(parseCron(bad), null, `${JSON.stringify(bad)} must be invalid`);
  }
});

test("scheduler: save validates cron vs everyMinutes and plans nextRun", () => {
  const home = tempHome();
  const cwd = tempCwd();
  trustFolder(cwd, home);
  const now = new Date(2026, 0, 1, 10, 7, 30).getTime();
  const scheduler = new Scheduler({ home, now: () => now, execute: async () => "" });

  const every = scheduler.save({ prompt: "ping", everyMinutes: 15, cwd });
  assert.equal(every.cron, null);
  assert.equal(every.everyMinutes, 15);
  assert.equal(every.nextRun, now + 15 * 60_000);
  assert.equal(every.lastRun, null);
  assert.equal(every.lastError, null);
  assert.equal(every.enabled, true);
  assert.ok(fs.existsSync(schedulesFile(home)));

  const cron = scheduler.save({ prompt: "report", cron: "*/15 * * * *", cwd });
  assert.equal(cron.everyMinutes, null);
  assert.equal(cron.nextRun, new Date(2026, 0, 1, 10, 15, 0).getTime());

  assert.throws(() => scheduler.save({ prompt: "both", cron: "*/5 * * * *", everyMinutes: 5, cwd }), /either a cron/);
  assert.throws(() => scheduler.save({ prompt: "neither", cwd }), /either a cron/);
  assert.throws(() => scheduler.save({ prompt: "bad", cron: "99 * * * *", cwd }), /cron expression is not valid/);
  assert.throws(() => scheduler.save({ prompt: "", everyMinutes: 5, cwd }), /needs a prompt/);
  assert.throws(() => scheduler.save({ prompt: "zero", everyMinutes: 0, cwd }), /between 1/);
  assert.throws(() => scheduler.save({ prompt: "x", everyMinutes: 5, cwd, id: "Missing-ID" }), /lowercase letters|No such schedule/);
  assert.throws(() => scheduler.save({ prompt: "x", everyMinutes: 5, cwd, id: "unknown-id" }), /No such schedule/);
});

test("scheduler: the same job never runs twice at once", async () => {
  const home = tempHome();
  const cwd = tempCwd();
  trustFolder(cwd, home);
  const clock = new Date(2026, 0, 1, 10, 0, 0).getTime();
  const gate = deferred<string>();
  let calls = 0;
  const scheduler = new Scheduler({
    home,
    now: () => clock,
    execute: async () => { calls += 1; return gate.promise; },
  });
  const job = scheduler.save({ prompt: "long job", everyMinutes: 1, cwd });

  const first = scheduler.runNow(job.id);
  assert.deepEqual(first, { ok: true, started: true, skipped: false });
  assert.equal(calls, 1);

  const second = scheduler.runNow(job.id);
  assert.equal(second.ok, true);
  assert.equal(second.started, false);
  assert.equal(second.skipped, true);
  assert.equal(calls, 1, "the second trigger did not start another run");
  assert.match(scheduler.get(job.id)?.lastError ?? "", /still in progress/);

  gate.resolve("");
  await waitFor(() => !scheduler.isRunning(job.id), "the run to finish");
  const done = scheduler.get(job.id)!;
  assert.equal(done.lastRun, clock);
  assert.equal(done.lastError, null);
  assert.equal(done.nextRun, clock + 60_000);
});

test("scheduler: a failing job records a short lastError", async () => {
  const home = tempHome();
  const cwd = tempCwd();
  trustFolder(cwd, home);
  const now = Date.now();
  const secret = "sk-live0123456789abcdefghijklmnop";
  const scheduler = new Scheduler({
    home,
    now: () => now,
    execute: async () => `provider said no: 401 token=${secret} ${"x".repeat(2_000)}`,
  });
  const job = scheduler.save({ prompt: "fail", everyMinutes: 5, cwd });

  scheduler.runNow(job.id);
  await waitFor(() => !scheduler.isRunning(job.id), "the run to finish");
  const done = scheduler.get(job.id)!;
  assert.match(done.lastError ?? "", /401/);
  assert.ok(!(done.lastError ?? "").includes(secret), "the summary is redacted");
  assert.match(done.lastError ?? "", /\[redacted\]/);
  assert.ok((done.lastError ?? "").length <= 500, "only a short summary is kept");
  assert.equal(done.lastRun, now);
});

test("scheduler: disabled and deleted jobs never trigger; an untrusted folder does not run", async () => {
  const home = tempHome();
  const cwd = tempCwd();
  const now = 1_800_000_000_000;
  let calls = 0;
  const scheduler = new Scheduler({ home, now: () => now, execute: async () => { calls += 1; return ""; } });

  const disabled = scheduler.save({ prompt: "off", everyMinutes: 1, cwd, enabled: false });
  const removed = scheduler.save({ prompt: "gone", everyMinutes: 1, cwd });
  const untrusted = scheduler.save({ prompt: "unsafe", everyMinutes: 1, cwd });
  scheduler.remove(removed.id);

  // Force the disabled job's nextRun into the past without enabling it.
  const file = schedulesFile(home);
  const stored = JSON.parse(fs.readFileSync(file, "utf8")) as Array<Record<string, unknown>> | { value: Array<Record<string, unknown>> };
  const rows = Array.isArray(stored) ? stored : stored.value;
  for (const row of rows) if (row.id === disabled.id) row.nextRun = now - 60_000;
  fs.writeFileSync(file, JSON.stringify(rows), "utf8");

  const reloaded = new Scheduler({ home, now: () => now, execute: async () => { calls += 1; return ""; } });
  await reloaded.tick(now);
  assert.equal(calls, 0, "a disabled job and a deleted job do not run");

  const run = reloaded.runNow(untrusted.id);
  assert.equal(run.started, true);
  await waitFor(() => !reloaded.isRunning(untrusted.id), "the untrusted run to end");
  assert.equal(calls, 0);
  assert.match(reloaded.get(untrusted.id)?.lastError ?? "", /not trusted/);
});

test("scheduler: a run missed while the process was down is recorded, not replayed", async () => {
  const home = tempHome();
  const cwd = tempCwd();
  trustFolder(cwd, home);
  const now = 1_800_000_000_000;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(schedulesFile(home), JSON.stringify([{
    id: "missed-job",
    prompt: "daily check",
    cron: null,
    everyMinutes: 5,
    cwd,
    enabled: true,
    lastRun: null,
    nextRun: now - 30 * 60_000,
    lastError: null,
  }]), "utf8");

  let calls = 0;
  const scheduler = new Scheduler({ home, now: () => now, execute: async () => { calls += 1; return ""; } });
  scheduler.start();
  try {
    assert.equal(calls, 0, "nothing runs at startup");
    const row = scheduler.get("missed-job")!;
    assert.match(row.lastError ?? "", /Missed a scheduled run/);
    assert.ok((row.nextRun ?? 0) > now, "the next occurrence is in the future");
  } finally {
    scheduler.stop();
  }
});

/* -------------------------------------------------------------------------- */
/* HTTP                                                                        */
/* -------------------------------------------------------------------------- */

interface ScheduleRow {
  id: string;
  prompt: string;
  cron: string | null;
  everyMinutes: number | null;
  cwd: string | null;
  enabled: boolean;
  lastRun: number | null;
  nextRun: number | null;
  lastError: string | null;
}

test("schedules API: a file that cannot be read answers with the reason, not an empty list", async () => {
  const home = tempHome();
  fs.writeFileSync(schedulesFile(home), "{ not json", "utf8");
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
  try {
    const answer = await fetch(`${url.origin}/api/schedules`, { headers });
    assert.equal(answer.status, 500, "the page shows an error instead of 'nothing scheduled'");
    const body = await answer.json() as { error?: string };
    assert.match(body.error ?? "", /schedules/, "the reason is carried");
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("schedules API: auth, envelope, validation, run and delete", async () => {
  const home = tempHome();
  const cwd = tempCwd(); // deliberately untrusted: /run never reaches a provider
  const running = await startServer({ store: new SessionStore(home), cwd, mcp: false });
  const url = new URL(running.url);
  const origin = url.origin;
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };

  const post = async (body: unknown) => fetch(`${origin}/api/schedules`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  const view = async () => (await (await fetch(`${origin}/api/schedules`, { headers })).json()) as { schedules: ScheduleRow[] };

  try {
    const denied = await fetch(`${origin}/api/schedules`);
    assert.equal(denied.status, 403, "the existing token boundary applies");

    assert.equal((await post({ prompt: "both", cron: "* * * * *", everyMinutes: 5 })).status, 400);
    assert.equal((await post({ prompt: "bad", cron: "99 0 * * *" })).status, 400);
    assert.equal((await post({ prompt: "" , everyMinutes: 5 })).status, 400);
    assert.equal((await post({ prompt: "ghost", everyMinutes: 5, id: "does-not-exist" })).status, 404);

    const made = await post({ prompt: "morning check", everyMinutes: 30, cwd });
    assert.equal(made.status, 200);
    const madeBody = await made.json() as { schedule: ScheduleRow };
    assert.equal(madeBody.schedule.prompt, "morning check");
    assert.equal(madeBody.schedule.cron, null);
    assert.equal(madeBody.schedule.everyMinutes, 30);
    assert.equal(madeBody.schedule.enabled, true);
    assert.equal(madeBody.schedule.lastRun, null);
    assert.equal(madeBody.schedule.lastError, null);
    assert.equal(typeof madeBody.schedule.nextRun, "number");
    assert.equal(path.resolve(madeBody.schedule.cwd ?? ""), path.resolve(cwd));

    const cronMade = await post({ prompt: "nightly", cron: "0 3 * * *", cwd });
    const cronRow = (await cronMade.json() as { schedule: ScheduleRow }).schedule;
    assert.equal(cronRow.everyMinutes, null);
    assert.equal(cronRow.cron, "0 3 * * *");

    const list = await view();
    assert.equal(list.schedules.length, 2);
    const row = list.schedules.find((entry) => entry.id === madeBody.schedule.id)!;
    assert.deepEqual(Object.keys(row).sort(), [
      "cron", "cwd", "deliver", "enabled", "everyMinutes", "id", "lastError", "lastRun", "nextRun", "prompt", "running",
    ].sort());

    const run = await fetch(`${origin}/api/schedules/${row.id}/run`, { method: "POST", headers, body: "{}" });
    assert.equal(run.status, 200);
    const runBody = await run.json() as { ok: boolean; started: boolean; skipped: boolean };
    assert.equal(runBody.ok, true);
    assert.equal(runBody.started, true);
    assert.equal(runBody.skipped, false);

    // The untrusted folder makes the run fail safely and leaves a readable reason.
    await waitFor(() => Boolean(running.hub.scheduler.get(row.id)?.lastError), "the run to record an error");
    assert.match(running.hub.scheduler.get(row.id)?.lastError ?? "", /not trusted/);

    const unknownRun = await fetch(`${origin}/api/schedules/unknown/run`, { method: "POST", headers, body: "{}" });
    assert.equal(unknownRun.status, 404);

    const unknownDelete = await fetch(`${origin}/api/schedules/unknown`, { method: "DELETE", headers });
    assert.equal(unknownDelete.status, 404);
    const traversal = await fetch(`${origin}/api/schedules/%2e%2e%2Fescape`, { method: "DELETE", headers });
    assert.equal(traversal.status, 400);

    const removed = await fetch(`${origin}/api/schedules/${row.id}`, { method: "DELETE", headers });
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { ok: true });
    assert.equal((await view()).schedules.length, 1);
  } finally {
    running.hub.close();
    running.http.close();
  }
});
