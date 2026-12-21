import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Scheduler, scheduleLogFile, schedulesFile, type ScheduleLedgerRow } from "../src/scheduler.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { startServer } from "../src/server.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function until(check: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function ledger(home: string): ScheduleLedgerRow[] {
  return fs.readFileSync(scheduleLogFile(home), "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as ScheduleLedgerRow);
}

test("scheduler: a due job advances its next run before dispatch, so a crash cannot run it twice", async () => {
  const home = tempDir("nexon-schedule-once-");
  const cwd = tempDir("nexon-schedule-once-cwd-");
  const now = 1_800_000_000_000;
  trustFolder(cwd, home);
  try {
    const first = new Scheduler({ home, now: () => now, execute: async () => "" });
    const job = first.save({ prompt: "due now", everyMinutes: 10, cwd });
    // Force the occurrence into the past, as a restart would find it.
    const stored = JSON.parse(fs.readFileSync(schedulesFile(home), "utf8")) as Array<Record<string, unknown>> | { value: Array<Record<string, unknown>> };
    const rows = Array.isArray(stored) ? stored : stored.value;
    for (const row of rows) if (row.id === job.id) row.nextRun = now - 60_000;
    fs.writeFileSync(schedulesFile(home), JSON.stringify(rows), "utf8");

    const gate = deferred<string>();
    let calls = 0;
    const running = new Scheduler({
      home, now: () => now,
      execute: async () => { calls += 1; return gate.promise; },
    });
    const pass = running.tick(now);
    await until(() => calls === 1, "the run to start");

    const readStored = JSON.parse(fs.readFileSync(schedulesFile(home), "utf8")) as
      Array<{ id: string; nextRun: number }> | { value: Array<{ id: string; nextRun: number }> };
    const written = (Array.isArray(readStored) ? readStored : readStored.value)
      .find((row) => row.id === job.id)!;
    assert.ok(written.nextRun > now, "the next occurrence is persisted before the run finishes");

    // A second process reading the file now must not find the same occurrence still due.
    let secondCalls = 0;
    const second = new Scheduler({
      home, now: () => now,
      execute: async () => { secondCalls += 1; return ""; },
    });
    await second.tick(now);
    assert.equal(secondCalls, 0, "a restart does not run the occurrence again");

    gate.resolve("");
    await pass;
    assert.equal(running.get(job.id)?.lastError, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("scheduler: the watchdog stops a silent run and leaves a busy one alone", async () => {
  const home = tempDir("nexon-schedule-watchdog-");
  const cwd = tempDir("nexon-schedule-watchdog-cwd-");
  trustFolder(cwd, home);
  try {
    const silent = new Scheduler({
      home, watchdogMs: 80,
      execute: async (_job, control) => {
        await new Promise<void>((resolve) => control.signal.addEventListener("abort", () => resolve(), { once: true }));
        return { error: "", reply: "partial" };
      },
    });
    const silentJob = silent.save({ prompt: "hang", everyMinutes: 5, cwd });
    silent.runNow(silentJob.id);
    await until(() => !silent.isRunning(silentJob.id), "the silent run to be stopped");
    assert.match(silent.get(silentJob.id)?.lastError ?? "", /no activity for/i);
    assert.equal(ledger(home).at(-1)?.outcome, "stopped");

    const busy = new Scheduler({
      home, watchdogMs: 100,
      execute: async (_job, control) => {
        for (let i = 0; i < 8; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          control.alive();
        }
        return { error: "", reply: "finished" };
      },
    });
    const busyJob = busy.save({ prompt: "long but busy", everyMinutes: 5, cwd });
    busy.runNow(busyJob.id);
    await until(() => !busy.isRunning(busyJob.id), "the busy run to end");
    assert.equal(busy.get(busyJob.id)?.lastError, null, "a run that keeps working is not stopped");
    assert.equal(ledger(home).at(-1)?.outcome, "done");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("scheduler: the ledger records every attempt and redacts credentials", async () => {
  const home = tempDir("nexon-schedule-ledger-");
  const cwd = tempDir("nexon-schedule-ledger-cwd-");
  const untrusted = tempDir("nexon-schedule-ledger-untrusted-");
  trustFolder(cwd, home);
  const secret = "sk-live0123456789abcdefghijklmnop";
  try {
    const scheduler = new Scheduler({
      home,
      execute: async (job) => (job.prompt === "fails" ? `provider said no token=${secret}` : ""),
    });
    const ok = scheduler.save({ prompt: "works", everyMinutes: 5, cwd });
    const bad = scheduler.save({ prompt: "fails", everyMinutes: 5, cwd });
    const skipped = scheduler.save({ prompt: "untrusted", everyMinutes: 5, cwd: untrusted });

    scheduler.runNow(ok.id);
    await until(() => !scheduler.isRunning(ok.id), "the successful run");
    scheduler.runNow(bad.id);
    await until(() => !scheduler.isRunning(bad.id), "the failing run");
    scheduler.runNow(skipped.id);
    await until(() => !scheduler.isRunning(skipped.id), "the skipped run");

    const rows = ledger(home);
    assert.deepEqual(rows.map((row) => row.outcome), ["done", "error", "skipped"]);
    for (const row of rows) {
      assert.equal(typeof row.id, "string");
      assert.equal(typeof row.at, "number");
      assert.equal(typeof row.ms, "number");
    }
    const failure = rows.find((row) => row.id === bad.id)!;
    assert.ok(!(failure.error ?? "").includes(secret), "the ledger hides the credential");
    assert.match(failure.error ?? "", /\[redacted\]/);
    assert.equal(failure.ms >= 0, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(untrusted, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("scheduler: the ledger and lastError hide the shapes a card hides", async () => {
  const home = tempDir("nexon-schedule-shapes-");
  const cwd = tempDir("nexon-schedule-shapes-cwd-");
  trustFolder(cwd, home);
  const secret = "hunter2secret";
  try {
    const scheduler = new Scheduler({
      home,
      execute: async () => `failed: curl -d '{"password":"${secret}"}' -u alice:${secret} https://example.invalid`,
    });
    const job = scheduler.save({ prompt: "shapes", everyMinutes: 5, cwd });
    scheduler.runNow(job.id);
    await until(() => !scheduler.isRunning(job.id), "the failing run");
    const lastError = scheduler.get(job.id)?.lastError ?? "";
    const ledgerError = ledger(home).at(-1)?.error ?? "";
    for (const text of [lastError, ledgerError]) {
      assert.ok(!text.includes(secret), text);
      assert.match(text, /\[redacted\]/);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("scheduler: what a run delivers into the conversation is redacted", async () => {
  const home = tempDir("nexon-schedule-deliver-redact-");
  const cwd = tempDir("nexon-schedule-deliver-redact-cwd-");
  trustFolder(cwd, home);
  const secret = "hunter2secret";
  const token = "ghp_abcdefghijklmnopqrstuvwxyz0123";
  try {
    const deliveries: Array<{ prompt: string; reply: string }> = [];
    const scheduler = new Scheduler({
      home,
      deliver: (event) => deliveries.push(event),
      execute: async () => ({ error: "", reply: `the token is GITHUB_TOKEN=${token}` }),
    });
    const job = scheduler.save({ prompt: `sign in with {"password":"${secret}"}`, everyMinutes: 5, cwd, deliver: "assistant" });
    scheduler.runNow(job.id);
    await until(() => !scheduler.isRunning(job.id), "the run");
    assert.equal(deliveries.length, 1);
    assert.ok(!deliveries[0].prompt.includes(secret), deliveries[0].prompt);
    assert.ok(!deliveries[0].reply.includes(token), deliveries[0].reply);
    assert.match(deliveries[0].reply, /\[redacted\]/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("scheduler: a delivered run carries the prompt and the final reply", async () => {
  const home = tempDir("nexon-schedule-delivery-");
  const cwd = tempDir("nexon-schedule-delivery-cwd-");
  trustFolder(cwd, home);
  try {
    const deliveries: Array<{ scheduleId: string; prompt: string; reply: string; ok: boolean; error?: string }> = [];
    const scheduler = new Scheduler({
      home,
      deliver: (event) => deliveries.push(event),
      execute: async (job) => (job.prompt === "fail" ? { error: "boom" } : { error: "", reply: "the final reply" }),
    });
    const good = scheduler.save({ prompt: "deliver me", everyMinutes: 5, cwd, deliver: "assistant" });
    const bad = scheduler.save({ prompt: "fail", everyMinutes: 5, cwd, deliver: "assistant" });

    scheduler.runNow(good.id);
    await until(() => !scheduler.isRunning(good.id), "the good run");
    scheduler.runNow(bad.id);
    await until(() => !scheduler.isRunning(bad.id), "the failing run");

    assert.equal(deliveries.length, 2);
    assert.equal(deliveries[0].scheduleId, good.id);
    assert.equal(deliveries[0].prompt, "deliver me");
    assert.equal(deliveries[0].reply, "the final reply");
    assert.equal(deliveries[0].ok, true);
    assert.equal(typeof deliveries[0].at, "number");
    assert.equal(deliveries[1].ok, false);
    assert.match(deliveries[1].error ?? "", /boom/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("scheduler delivery: the event reaches the assistant journal and its open stream", async () => {
  const home = tempDir("nexon-schedule-assistant-");
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  try {
    const { id } = running.hub.assistant();
    const controller = running.hub.controller(id);
    assert.ok(controller);
    const streamed: Array<Record<string, unknown>> = [];
    controller.subscribe((event) => { streamed.push(event as Record<string, unknown>); });

    const at = Date.now();
    running.hub.deliverScheduledRun({
      scheduleId: "job-1", prompt: "the scheduled prompt", reply: "the run's reply", ok: true, at,
    });
    const live = streamed.find((event) => event.type === "scheduled_run");
    assert.ok(live, "an open page sees it");
    assert.equal(live.scheduleId, "job-1");
    assert.equal(live.prompt, "the scheduled prompt");
    assert.equal(live.reply, "the run's reply");
    assert.equal(live.ok, true);
    assert.equal(live.at, at);
    assert.equal(typeof live.id, "string");

    const history = controller.history().find((event) => event.type === "scheduled_run");
    assert.ok(history, "a reload still has it");
    assert.equal(history.scheduleId, "job-1");
    const transcript = controller.agent.transcript.get();
    assert.ok(
      transcript.some((msg) => msg.role === "user" && typeof msg.content === "string" && msg.content.includes("job-1") && msg.content.includes("the run's reply")),
      "scheduled run summary is recorded into assistant transcript context",
    );

    const url = new URL(running.url);
    const resetReply = await fetch(`${url.origin}/api/sessions/${encodeURIComponent(id)}/reset`, {
      method: "POST",
      headers: { Authorization: `Bearer ${url.searchParams.get("token")}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(resetReply.status, 200);
    const resetBody = await resetReply.json() as { ok: boolean; state: { items: number } };
    assert.equal(resetBody.ok, true);
    assert.equal(controller.agent.transcript.get().length, 1, "reset keeps only the system prompt");
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("scheduler delivery: with no controller open the event is still written to the journal", async () => {
  const home = tempDir("nexon-schedule-assistant-cold-");
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  try {
    const { id } = running.hub.assistant();
    running.hub.deliverScheduledRun({
      scheduleId: "job-2", prompt: "cold prompt", reply: "", ok: false, error: "it failed", at: 1_800_000_000_000,
    });
    const journal = fs.readFileSync(path.join(new SessionStore(home).dir(id), "log", "journal.jsonl"), "utf8");
    const event = journal.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((row) => row.type === "scheduled_run");
    assert.ok(event);
    assert.equal(event.scheduleId, "job-2");
    assert.equal(event.ok, false);
    assert.equal(event.error, "it failed");
  } finally {
    running.hub.close();
    running.http.close();
  }
});
