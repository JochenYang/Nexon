import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { NexonClient, NexonError, type ExecEvent } from "../sdk/index.js";

function tempDir(prefix = "nexon-sdk-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/** A tiny scripted CLI that speaks the public JSONL protocol without a model or network. */
const FAKE_CLI = `
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const argsLog = process.env.FAKE_CLI_ARGS_LOG;
if (argsLog) fs.appendFileSync(argsLog, JSON.stringify(argv) + "\\n");

let task = "";
let session = "";
let resume = false;
let model = "";
let outputLastMessage = "";
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--task") task = argv[++i] ?? "";
  else if (arg === "--session") session = argv[++i] ?? "";
  else if (arg === "--resume") resume = true;
  else if (arg === "--model") model = argv[++i] ?? "";
  else if (arg === "--output-last-message") outputLastMessage = argv[++i] ?? "";
}

const sessionId = path.basename(path.resolve(session || "."));
const runId = "run_fake";
const marker = path.join(session, "turns.txt");
let turn = 1;
try { turn = Number(fs.readFileSync(marker, "utf8")) + 1; } catch { /* first turn */ }
fs.mkdirSync(session, { recursive: true });
fs.writeFileSync(marker, String(turn), "utf8");
const turnId = "turn_" + turn;

function emit(value) {
  process.stdout.write(JSON.stringify(value) + "\\n");
}
function event(name, seq, data) {
  emit({
    schemaVersion: 1, type: "event", event: name, runId, sessionId, turnId, seq, at: Date.now(), data,
  });
}
function finish(overrides) {
  const result = {
    schemaVersion: 1, type: "result", runId, sessionId, turnId, status: "done", ok: true,
    output: "", error: null, model: model || "fake-model", provider: null,
    usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUsd: 0, modelCalls: 1, toolCalls: 0 },
    durationMs: 1, turns: turn, bashCalls: 0, toolCalls: 0, exitCode: 0,
    startedAt: new Date().toISOString(),
    ...overrides,
  };
  emit(result);
  process.exit(result.exitCode ?? 0);
}

if (task.includes("bad-json")) {
  process.stdout.write("not json\\n");
  process.exit(0);
}
if (task.includes("no-envelope")) {
  process.stderr.write("fake usage failure\\n");
  process.exit(2);
}
if (task.includes("hang")) {
  const pidFile = process.env.FAKE_CLI_PID_FILE;
  if (pidFile) fs.writeFileSync(pidFile, String(process.pid), "utf8");
  event("run_started", 1, { pid: process.pid });
  setInterval(() => {}, 1000);
} else if (task.includes("fail-result")) {
  event("error", 1, { message: "fake run failed" });
  finish({ status: "error", ok: false, output: "failed", error: { code: "run_failed", message: "fake run failed" }, exitCode: 1 });
} else {
  const output = "turn:" + turn + " resume:" + resume + " task:" + task;
  if (outputLastMessage) fs.writeFileSync(outputLastMessage, output, "utf8");
  event("run_started", 1, { model, resumed: resume });
  event("text_delta", 2, { delta: "hello " });
  event("unknown", 3, { kind: "future_kind", data: { x: 1 } });
  event("text_delta", 4, { delta: output });
  event("model_call", 5, { usage: { promptTokens: 1, completionTokens: 1 }, durationMs: 1, toolCalls: 0 });
  event("turn_end", 6, { status: "done" });
  finish({ status: "done", ok: true, output });
}
`;

interface Harness {
  home: string;
  work: string;
  sessions: string;
  argsLog: string;
  script: string;
  env: NodeJS.ProcessEnv;
  client: NexonClient;
}

function makeHarness(): Harness {
  const home = tempDir("nexon-sdk-home-");
  const work = tempDir("nexon-sdk-work-");
  const sessions = path.join(home, "sdk-sessions");
  const argsLog = path.join(home, "args.jsonl");
  const script = path.join(home, "fake-cli.mjs");
  fs.writeFileSync(script, FAKE_CLI, "utf8");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NEXON_HOME: home,
    FAKE_CLI_ARGS_LOG: argsLog,
  };
  const client = new NexonClient({
    command: process.execPath,
    commandArgs: [script],
    cwd: work,
    env,
    sessionsDir: sessions,
  });
  return { home, work, sessions, argsLog, script, env, client };
}

function loggedArgs(file: string): string[][] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as string[]);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for condition");
}

test("sdk: run returns the result envelope and resumeThread continues the same session", async () => {
  const h = makeHarness();
  try {
    const first = await h.client.run("first", { model: "m1", outputSchema: { type: "object" } });
    assert.equal(first.schemaVersion, 1);
    assert.equal(first.type, "result");
    assert.equal(first.ok, true);
    assert.equal(first.status, "done");
    assert.equal(first.output, "turn:1 resume:false task:first");
    assert.equal(first.model, "m1");
    assert.equal(first.exitCode, 0);
    assert.ok(first.sessionId?.startsWith("sdk-"), `unexpected sessionId ${first.sessionId}`);
    assert.equal(first.turnId, "turn_1");
    assert.ok(first.usage && first.usage.inputTokens === 1);

    const firstArgs = loggedArgs(h.argsLog)[0];
    assert.equal(firstArgs[0], "exec");
    assert.ok(firstArgs.includes("--output-format"));
    assert.equal(firstArgs[firstArgs.indexOf("--output-format") + 1], "stream-json");
    assert.equal(firstArgs[firstArgs.indexOf("--task") + 1], "first");
    assert.equal(firstArgs[firstArgs.indexOf("--session") + 1], path.join(h.sessions, first.sessionId as string));
    assert.equal(firstArgs[firstArgs.indexOf("--model") + 1], "m1");
    assert.equal(firstArgs[firstArgs.indexOf("--output-schema") + 1], '{"type":"object"}');
    assert.ok(!firstArgs.includes("--resume"), "a fresh thread must not resume");

    const thread = h.client.resumeThread(first.sessionId as string);
    assert.equal(thread.id, first.sessionId);
    const second = await thread.run("second");
    assert.equal(second.ok, true);
    assert.equal(second.output, "turn:2 resume:true task:second");
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(second.turnId, "turn_2");
    const secondArgs = loggedArgs(h.argsLog)[1];
    assert.ok(secondArgs.includes("--resume"));
    assert.equal(secondArgs[secondArgs.indexOf("--session") + 1], path.join(h.sessions, first.sessionId as string));
  } finally {
    cleanup(h.home);
    cleanup(h.work);
  }
});

test("sdk: runStreamed yields events, including unknown events, and resolves the final result", async () => {
  const h = makeHarness();
  try {
    const streamed = await h.client.runStreamed("stream me");
    const events: ExecEvent[] = [];
    for await (const event of streamed.events) events.push(event);
    assert.deepEqual(events.map((event) => event.event), [
      "run_started", "text_delta", "unknown", "text_delta", "model_call", "turn_end",
    ]);
    let lastSeq = 0;
    for (const event of events) {
      assert.equal(event.schemaVersion, 1);
      assert.equal(event.type, "event");
      assert.equal(event.runId, "run_fake");
      assert.ok(event.seq > lastSeq);
      lastSeq = event.seq;
    }
    const result = await streamed.result;
    assert.equal(result.ok, true);
    assert.equal(result.output, "turn:1 resume:false task:stream me");
    assert.equal(result.sessionId, streamed.thread.id);
  } finally {
    cleanup(h.home);
    cleanup(h.work);
  }
});

test("sdk: errors map from result envelopes, missing envelopes and protocol failures", async () => {
  const h = makeHarness();
  try {
    await assert.rejects(
      () => h.client.run("fail-result"),
      (err: unknown) => {
        assert.ok(err instanceof NexonError);
        assert.equal(err.code, "run_failed");
        assert.equal(err.exitCode, 1);
        assert.equal(err.result?.ok, false);
        assert.equal(err.message, "fake run failed");
        return true;
      },
    );
    await assert.rejects(
      () => h.client.run("no-envelope"),
      (err: unknown) => {
        assert.ok(err instanceof NexonError);
        assert.equal(err.code, "usage_error");
        assert.equal(err.exitCode, 2);
        assert.match(err.stderr ?? "", /fake usage failure/);
        return true;
      },
    );
    await assert.rejects(
      () => h.client.run("bad-json"),
      (err: unknown) => {
        assert.ok(err instanceof NexonError);
        assert.equal(err.code, "protocol_error");
        return true;
      },
    );
  } finally {
    cleanup(h.home);
    cleanup(h.work);
  }
});

test("sdk: cancel and AbortSignal terminate the child process and classify cancellation", async () => {
  const h = makeHarness();
  try {
    const pidFile = path.join(h.home, "cancel.pid");
    const env = { ...h.env, FAKE_CLI_PID_FILE: pidFile };
    const cancelClient = new NexonClient({
      command: process.execPath,
      commandArgs: [h.script],
      cwd: h.work,
      env,
      sessionsDir: h.sessions,
    });
    const streamed = await cancelClient.runStreamed("hang");
    const iterator = streamed.events[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(first.value?.event, "run_started");
    const pid = Number((first.value?.data as { pid?: unknown })?.pid);
    assert.ok(Number.isInteger(pid) && pid > 0, "fake CLI reported its pid");
    streamed.cancel();
    await assert.rejects(
      () => streamed.result,
      (err: unknown) => err instanceof NexonError && err.code === "cancelled",
    );
    const ended = await iterator.next();
    assert.equal(ended.done, true, "events end after cancellation");
    await waitFor(() => !isAlive(pid));

    const signalPidFile = path.join(h.home, "signal.pid");
    const controller = new AbortController();
    const pending = cancelClient.run("hang", {
      signal: controller.signal,
      env: { ...h.env, FAKE_CLI_PID_FILE: signalPidFile },
    });
    await waitFor(() => fs.existsSync(signalPidFile));
    const signalPid = Number(fs.readFileSync(signalPidFile, "utf8"));
    controller.abort();
    await assert.rejects(
      () => pending,
      (err: unknown) => err instanceof NexonError && err.code === "cancelled",
    );
    await waitFor(() => !isAlive(signalPid));
  } finally {
    cleanup(h.home);
    cleanup(h.work);
  }
});

test("sdk: task text is passed as one argv value, never through a shell", async () => {
  const h = makeHarness();
  try {
    const task = "$(touch should-not-exist) ; echo hacked";
    const result = await h.client.run(task);
    assert.equal(result.output, `turn:1 resume:false task:${task}`);
    assert.equal(fs.existsSync(path.join(h.work, "should-not-exist")), false);
    const args = loggedArgs(h.argsLog)[0];
    assert.equal(args[args.indexOf("--task") + 1], task);
  } finally {
    cleanup(h.home);
    cleanup(h.work);
  }
});

test("sdk: resumeThread rejects path-like session ids", () => {
  const h = makeHarness();
  try {
    assert.throws(() => h.client.resumeThread("../escape"), (err: unknown) => err instanceof NexonError && err.code === "usage_error");
    assert.throws(() => h.client.resumeThread(""), (err: unknown) => err instanceof NexonError && err.code === "usage_error");
  } finally {
    cleanup(h.home);
    cleanup(h.work);
  }
});
