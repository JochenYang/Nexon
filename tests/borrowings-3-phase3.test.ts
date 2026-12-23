import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController } from "../src/controller.js";
import { readGoal, writeGoal, type Goal } from "../src/goal.js";
import { MemoryStore } from "../src/memory.js";
import type { Provider } from "../src/provider.js";
import { SessionStore, saveSettings, trustFolder } from "../src/session.js";
import { startServer } from "../src/server.js";
import { BackgroundTaskManager } from "../src/tasks.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = [], promptTokens = 10): ModelReply {
  return { content, toolCalls, usage: { ...usage, promptTokens } };
}

function names(tools: unknown[]): string[] {
  return tools
    .map((tool) => (tool as { function?: { name?: unknown } }).function?.name)
    .filter((name): name is string => typeof name === "string");
}

interface RecordedCall {
  messages: ChatMessage[];
  tools: unknown[];
  model: string;
  opts: Record<string, unknown>;
}

class RecordingProvider implements Provider {
  readonly calls: RecordedCall[] = [];
  constructor(private readonly scripts: Array<ModelReply | Error>) {}
  async chat(
    messages: ChatMessage[],
    tools: unknown[],
    cfg: Config,
    _onEvent?: (e: unknown) => void,
    opts?: Record<string, unknown>,
  ): Promise<ModelReply> {
    this.calls.push({
      messages: structuredClone(messages),
      tools: structuredClone(tools),
      model: cfg.model,
      opts: { ...(opts ?? {}) },
    });
    const next = this.scripts[Math.min(this.calls.length - 1, this.scripts.length - 1)];
    if (next instanceof Error) throw next;
    return next;
  }
}

/** Answers from a script of its own: call `n` gets `make(n)`. */
class ScriptProvider implements Provider {
  calls = 0;
  constructor(private readonly make: (n: number) => ModelReply) {}
  async chat(): Promise<ModelReply> {
    this.calls += 1;
    return this.make(this.calls);
  }
}

async function waitFor(predicate: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function agentFor(root: string, provider: Provider, extra: Partial<ConstructorParameters<typeof Agent>[0]> = {}): Agent {
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  return new Agent({
    sessionDir: path.join(root, "session"),
    task: "task",
    provider,
    home: path.join(root, "home"),
    configOverride: {
      workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 10, stallThreshold: 0,
      compactionKeepRecent: 4, contextWindow: 200_000,
    } as Partial<Config>,
    ...extra,
  });
}

/** A goal that is already at its request cap: the next metered call spends past it. */
function spentGoal(over: Partial<Goal> = {}): Goal {
  const now = Date.now();
  return {
    objective: "finish the report",
    status: "active",
    limits: { requests: 1 },
    usage: { seconds: 0, tokens: 15, requests: 1 },
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

/** A session whose folder is trusted and whose mode runs commands without a card. */
function controllerFor(
  root: string,
  provider: Provider,
  extra: Partial<ConstructorParameters<typeof SessionController>[0]> = {},
): { controller: SessionController; id: string; cwd: string; home: string } {
  const home = path.join(root, "home");
  const store = new SessionStore(home);
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  trustFolder(work, home);
  const record = store.create(work);
  store.patch(record.id, { mode: "full" });
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider, ...extra });
  return { controller, id: record.id, cwd: record.cwd, home };
}

function backgroundBash(id: string, command: string): ModelReply["toolCalls"][number] {
  return { id, name: "bash", arguments: { command, description: `task ${id}`, run_in_background: true } };
}

/* -------------------------------------------------------------------------- */
/* C7: goal budget guardrails                                                  */
/* -------------------------------------------------------------------------- */

test("C7: an exhausted goal budget gets one tool-forbidden wrap-up turn and runs no tool", async () => {
  const root = tmp("nexon-c7-wrap-");
  try {
    let ran = 0;
    const provider = new RecordingProvider([
      // The wrap-up reply asks for a tool anyway: it must never run.
      reply("Completed: the outline. Not completed: the tables. Stopped: the request cap.", [
        { id: "c1", name: "fake_tool", arguments: {} },
      ]),
    ]);
    const agent = agentFor(root, provider, {
      extraTools: [{ type: "function", function: { name: "fake_tool", description: "test", parameters: { type: "object", properties: {} } } }],
      callTool: async () => { ran += 1; return { ok: true, text: "ran" }; },
    });
    writeGoal(agent.sessionDir, spentGoal());

    const result = await agent.send("go on", { continuation: true });

    assert.equal(provider.calls.length, 1, "exactly one wrap-up model call");
    assert.ok(provider.calls[0].tools.length > 0, "the tool definitions stay declared so the cached prefix still matches");
    assert.equal(provider.calls[0].opts.toolChoice, "none", "the wrap-up request forbids tool choice");
    assert.equal(ran, 0, "no tool call of the wrap-up reply was run");
    const note = provider.calls[0].messages[provider.calls[0].messages.length - 1];
    assert.equal(note.role, "user");
    assert.match(String(note.content), /only summarize/i);
    assert.match(result.reply, /Not completed: the tables/);
    assert.equal(result.status, "goal_budget", "the turn ends as a budget stop, not a generic error");

    const goal = readGoal(agent.sessionDir)!;
    assert.equal(goal.usage.requests, 2, "the wrap-up call itself is metered against the goal");
    assert.equal(goal.usage.tokens, 15 + usage.promptTokens + usage.completionTokens);
    assert.equal(goal.limits.requests, 1, "the cap is untouched by the wrap-up");
    assert.ok(goal.stop, "the goal records why it stopped");
    assert.equal(goal.stop!.which, "requests");
    assert.equal(typeof goal.stop!.at, "number");
  } finally {
    cleanup(root);
  }
});

test("C7: a person's message still reaches the model past the cap, and nothing but the person can raise it", async () => {
  const root = tmp("nexon-c7-person-");
  try {
    const provider = new RecordingProvider([
      reply(null, [{ id: "g1", name: "goal", arguments: { action: "edit", requests: 100 } }]),
      reply("understood"),
    ]);
    const agent = agentFor(root, provider);
    writeGoal(agent.sessionDir, spentGoal());

    const result = await agent.send("please continue anyway");

    assert.equal(result.status, "done", "the person's message is answered");
    assert.equal(provider.calls.length, 2);
    assert.ok(names(provider.calls[0].tools).includes("goal"), "the person's turn is a normal turn with tools");
    assert.equal(readGoal(agent.sessionDir)!.limits.requests, 1, "the model's own edit cannot raise the cap");

    // A notice turn (a sub-agent report) is not the person either.
    writeGoal(agent.sessionDir, spentGoal());
    await agent.send("[nexon] a sub-agent reported", { external: true });
    assert.equal(readGoal(agent.sessionDir)!.limits.requests, 1, "a report turn cannot raise the cap");
  } finally {
    cleanup(root);
  }
});

test("C7: an isolated-shape summary is metered against the goal", async () => {
  const root = tmp("nexon-c7-isolated-");
  try {
    const home = path.join(root, "home");
    saveSettings({ compact_model: "summary-model" }, home);
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const provider = new RecordingProvider([
      { ...reply("done", [], 185_000) },
      new Error("invalid tool_use_id: toolu_1"),
      reply("ISOLATED-SUMMARY: the isolated shape wrote a summary long enough to use."),
    ]);
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "task",
      provider,
      home,
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTokens: 0, stallThreshold: 0, contextWindow: 200_000, compactionKeepRecent: 4 } as Partial<Config>,
    });
    writeGoal(agent.sessionDir, { ...spentGoal(), limits: {}, usage: { seconds: 0, tokens: 0, requests: 0 } });
    const history: ChatMessage[] = [{ role: "system", content: "system" }];
    for (let i = 0; i < 20; i += 1) history.push({ role: i % 2 ? "assistant" : "user", content: `m${i}` });
    agent.transcript.replaceAll(history);

    assert.equal((await agent.run()).status, "done");
    assert.equal(provider.calls.length, 3, "main, refused shared, isolated retry");
    const goal = readGoal(agent.sessionDir)!;
    assert.equal(goal.usage.requests, 3, "the isolated summary call is metered too");
  } finally {
    cleanup(root);
  }
});

test("C7: a sub-agent's usage is metered against the parent goal", async () => {
  const root = tmp("nexon-c7-subagent-");
  try {
    const provider = new RecordingProvider([
      reply(null, [{ id: "a1", name: "agent", arguments: { prompt: "do the small thing", description: "small thing" } }]),
      reply("child done"),
      reply("parent done"),
    ]);
    const agent = agentFor(root, provider);
    writeGoal(agent.sessionDir, { ...spentGoal(), limits: {}, usage: { seconds: 0, tokens: 0, requests: 0 } });

    assert.equal((await agent.run()).status, "done");
    assert.equal(provider.calls.length, 3, "parent call, the child's call, the parent's follow-up");
    const goal = readGoal(agent.sessionDir)!;
    assert.equal(goal.usage.requests, provider.calls.length, "the child's requests are the parent goal's");
    assert.ok(goal.usage.tokens > 0, "the child's tokens are the parent goal's");
  } finally {
    cleanup(root);
  }
});

test("C7: state carries goalStop, and the person's budget change clears it", async () => {
  const root = tmp("nexon-c7-state-");
  try {
    const home = path.join(root, "home");
    const store = new SessionStore(home);
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const record = store.create(work);
    const provider = new RecordingProvider([reply("wrap-up summary of the work")]);
    const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
    try {
      writeGoal(controller.agent.sessionDir, spentGoal());
      assert.equal(controller.state().goalStop, null, "nothing stopped yet");

      const result = await controller.agent.send("go on", { continuation: true });
      assert.equal(result.status, "goal_budget");
      const stopped = controller.state().goalStop as { which: string; at: number } | null;
      assert.ok(stopped, "the state says why the goal stopped");
      assert.equal(stopped!.which, "requests");
      assert.equal(typeof stopped!.at, "number");

      const changed = controller.setGoalBudget({ requests: 5 });
      assert.equal(changed.ok, true);
      const state = controller.state();
      assert.equal(state.goalStop, null, "the person's budget change clears the stop");
      const goal = readGoal(controller.agent.sessionDir)!;
      assert.equal(goal.limits.requests, 5, "the person may raise a cap");
      assert.equal(goal.usage.requests, 2, "raising a cap keeps the usage already spent");
    } finally {
      controller.close();
    }
  } finally {
    cleanup(root);
  }
});

test("C7: the budget route is the person's own way to relax or clear a cap", async () => {
  const home = tmp("nexon-c7-budget-route-");
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const post = async (suffix: string, body: unknown = {}) => {
    const res = await fetch(`${url.origin}/api/sessions/${suffix}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const created = await post("", { no_project: true });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = String(created.body.id);
    const sessionDir = path.join(home, "sessions", id);
    writeGoal(sessionDir, spentGoal({ limits: { requests: 1, tokens: 100 }, stop: { which: "requests", at: Date.now() } }));

    const raised = await post(`${id}/goal/budget`, { requests: 10 });
    assert.equal(raised.status, 200, JSON.stringify(raised.body));
    assert.equal((raised.body.state as { goalStop?: unknown }).goalStop, null);
    let goal = readGoal(sessionDir)!;
    assert.equal(goal.limits.requests, 10, "the route raises a cap");
    assert.equal(goal.limits.tokens, 100, "a cap the body leaves out stays as it is");
    assert.equal(goal.usage.requests, 1, "usage is kept");

    const cleared = await post(`${id}/goal/budget`, { tokens: null });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    goal = readGoal(sessionDir)!;
    assert.equal(goal.limits.tokens, undefined, "null clears that cap");
    assert.equal(goal.limits.requests, 10);

    const refused = await post(`${id}/goal/budget`, { requests: -1 });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));

    const none = await post(`${id}/goal/budget`, {});
    assert.equal(none.status, 400, "a body that changes nothing is refused");
  } finally {
    running.hub.close();
    running.http.close();
    cleanup(home);
  }
});

/* -------------------------------------------------------------------------- */
/* C6: background task delivery                                                */
/* -------------------------------------------------------------------------- */

test("C6: an automatic completion never writes the latch; only an explicit read or a foreground wait does", async () => {
  const root = tmp("nexon-c6-latch-");
  try {
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const manager = new BackgroundTaskManager({
      sessionId: "s1", sessionDir: path.join(root, "session"), workdir: work,
    });
    const started = manager.start("exit 0", "quick", {});
    assert.equal(started.ok, true, started.text);
    const id = started.task!.id;
    await waitFor(() => manager.get(id)?.status !== "running", "the task to end");
    assert.equal(manager.get(id)!.delivered, undefined, "an automatic completion does not consume the notice");
    assert.equal(manager.get(id)!.notified, false, "a completion that nobody read owes a notice");

    // The model's own `task` tool read is an explicit read: it writes the latch.
    const provider = new RecordingProvider([
      reply(null, [{ id: "t1", name: "task", arguments: { action: "output", task_id: id } }]),
      reply("read it"),
    ]);
    const agent = agentFor(root, provider, { tasks: manager });
    assert.equal((await agent.run()).status, "done");
    assert.equal(manager.get(id)!.delivered, true, "an explicit output read writes the latch");

    // A second task, consumed by a foreground wait instead.
    const other = manager.start("exit 0", "waited", {});
    const otherId = other.task!.id;
    await manager.wait(otherId, 5_000);
    assert.equal(manager.get(otherId)!.delivered, true, "a foreground wait delivers and writes the latch");

    // Reading the log from the page is not the model reading it: the latch stays unwritten.
    const third = manager.start("exit 0", "page read", {});
    const thirdId = third.task!.id;
    await waitFor(() => manager.get(thirdId)?.status !== "running", "the third task to end");
    manager.output(thirdId);
    assert.equal(manager.get(thirdId)!.delivered, undefined, "reading the log from the page does not consume the notice");
    manager.shutdown();
  } finally {
    cleanup(root);
  }
});

test("C6: reading a running task's output does not consume its completion notice", async () => {
  const root = tmp("nexon-c6-peek-");
  try {
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const manager = new BackgroundTaskManager({
      sessionId: "s1", sessionDir: path.join(root, "session"), workdir: work,
    });
    const started = manager.start("node -e \"setInterval(() => {}, 1000)\"", "still running", {});
    assert.equal(started.ok, true, started.text);
    const id = started.task!.id;
    assert.equal(manager.get(id)?.status, "running");
    const provider = new RecordingProvider([
      reply(null, [{ id: "t1", name: "task", arguments: { action: "output", task_id: id } }]),
      reply("peeked"),
    ]);
    const agent = agentFor(root, provider, { tasks: manager });
    assert.equal((await agent.run()).status, "done");
    try {
      assert.equal(manager.get(id)?.status, "running", "the peek did not wait for the task");
      assert.equal(manager.get(id)!.delivered, undefined, "peeking a running task must not consume its notice");
    } finally {
      await manager.stop(id, "model").catch(() => undefined);
    }
    assert.equal(manager.get(id)!.notified, false, "the completion still owes a notice");
    assert.ok(manager.undelivered().some((row) => row.id === id));
    manager.shutdown();
  } finally {
    cleanup(root);
  }
});

test("C6: a task the person stopped never wakes the session, and its notice stays undelivered", async () => {
  const root = tmp("nexon-c6-stopped-");
  try {
    const provider = new ScriptProvider((n) => (n === 1
      ? reply(null, [backgroundBash("b1", "sleep 30")])
      : reply("ok")));
    const { controller } = controllerFor(root, provider);
    try {
      controller.send("start it", "queue");
      await waitFor(() => controller.taskList().some((row) => row.status === "running"), "the task to start");
      const id = controller.taskList().find((row) => row.status === "running")!.id;
      await waitFor(() => !controller.busy, "the turn to end");
      const before = provider.calls;
      await controller.stopTask(id);
      await waitFor(() => controller.taskList().find((row) => row.id === id)?.status !== "running", "the stop");
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(provider.calls, before, "a stopped task never starts a turn of its own");
      const record = controller.taskList().find((row) => row.id === id)!;
      assert.equal(record.stopReason, "stopped_by_user");
      assert.equal(record.notified, false, "its notice is kept, not dropped");
      assert.equal(record.delivered, undefined);
      const tasks = controller.state().tasks as { running: number; undelivered: number; confirming: boolean };
      assert.equal(tasks.undelivered, 0, "state reports no notice owed for a task the person stopped");
    } finally {
      controller.close();
    }
  } finally {
    cleanup(root);
  }
});

test("C6: deliveries are rate limited, and a cooldown lets the next one through", async () => {
  const root = tmp("nexon-c6-rate-");
  try {
    let clock = 1_000_000;
    const provider = new ScriptProvider((n) => (n === 1
      ? reply(null, [
        backgroundBash("b1", "exit 0"), backgroundBash("b2", "exit 0"), backgroundBash("b3", "exit 0"),
        backgroundBash("b4", "exit 0"), backgroundBash("b5", "exit 0"),
      ])
      : reply("ok")));
    const { controller } = controllerFor(root, provider, {
      taskDelivery: { windowMs: 60_000, maxPerWindow: 3, now: () => clock },
    });
    try {
      controller.send("start them", "queue");
      await waitFor(
        () => controller.taskList().filter((row) => row.status !== "running").length === 5,
        "all five tasks to end",
      );
      await new Promise((resolve) => setTimeout(resolve, 600));
      const delivered = controller.taskList().filter((row) => row.notified === true).length;
      assert.equal(delivered, 3, "no more than three notices are delivered in one window");
      assert.equal(
        controller.taskList().filter((row) => row.notified === false).length, 2,
        "the rest stay undelivered instead of being dropped",
      );

      // The window passes; the next turn that ends opens the pump again.
      clock += 61_000;
      controller.send("again", "queue");
      await waitFor(
        () => controller.taskList().filter((row) => row.notified === true).length > 3,
        "a delivery after the cooldown",
      );
    } finally {
      controller.close();
    }
  } finally {
    cleanup(root);
  }
});

test("C6: the task barrier keeps the list from reading zero right after a turn", async () => {
  const root = tmp("nexon-c6-barrier-");
  try {
    let clock = 5_000_000;
    const provider = new ScriptProvider((n) => (n === 1
      ? reply(null, [backgroundBash("b1", "sleep 5")])
      : reply("ok")));
    const { controller } = controllerFor(root, provider, {
      taskDelivery: { windowMs: 60_000, maxPerWindow: 3, now: () => clock },
    });
    try {
      controller.send("start it", "queue");
      await waitFor(() => !controller.busy && controller.taskList().length > 0, "the turn to end");
      const tasks = controller.state().tasks as { running: number; undelivered: number; confirming: boolean };
      assert.equal(tasks.running, 1);
      assert.equal(tasks.confirming, true, "right after the turn the list is still settling");
      clock += 10_000;
      assert.equal((controller.state().tasks as { confirming: boolean }).confirming, false, "the barrier lifts");
    } finally {
      controller.close();
    }
  } finally {
    cleanup(root);
  }
});

test("C6: the latch and an undelivered notice survive a restart, and old records are not backfilled", async () => {
  const root = tmp("nexon-c6-restart-");
  try {
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const sessionDir = path.join(root, "session");
    const manager = new BackgroundTaskManager({ sessionId: "s1", sessionDir, workdir: work });
    const consumed = manager.start("exit 0", "consumed", {});
    const owed = manager.start("exit 0", "owed", {});
    await waitFor(
      () => manager.get(consumed.task!.id)?.status !== "running" && manager.get(owed.task!.id)?.status !== "running",
      "both tasks to end",
    );
    manager.consume(consumed.task!.id);
    assert.equal(manager.get(consumed.task!.id)!.delivered, true);
    manager.shutdown();

    // A record written before this feature existed: no flags at all.
    const indexFile = path.join(sessionDir, "log", "tasks", "index.json");
    const rows = JSON.parse(fs.readFileSync(indexFile, "utf8")) as Array<Record<string, unknown>>;
    rows.push({
      id: "bg-legacy1", command: "echo old", description: "old", logPath: path.join(sessionDir, "log", "tasks", "bg-legacy1.log"),
      startedAt: Date.now() - 1000, endedAt: Date.now() - 900, exitCode: 0, status: "exited", stopReason: "exited",
    });
    fs.writeFileSync(indexFile, JSON.stringify(rows, null, 2), "utf8");

    const reopened = new BackgroundTaskManager({ sessionId: "s1", sessionDir, workdir: work });
    try {
      assert.equal(reopened.get(consumed.task!.id)!.delivered, true, "the latch is still there after the restart");
      assert.equal(reopened.get(owed.task!.id)!.notified, false, "the undelivered notice is still there after the restart");
      const legacy = reopened.get("bg-legacy1")!;
      assert.equal(legacy.notified, undefined, "an old record is not backfilled as undelivered");
      assert.equal(legacy.delivered, undefined, "an old record is not backfilled as consumed");
      assert.deepEqual(reopened.undelivered().map((row) => row.id), [owed.task!.id], "only this process's own notice is owed");
    } finally {
      reopened.shutdown();
    }
  } finally {
    cleanup(root);
  }
});

/* -------------------------------------------------------------------------- */
/* C2: state injection baseline                                                */
/* -------------------------------------------------------------------------- */

function memoryFor(root: string): MemoryStore {
  return new MemoryStore({ home: path.join(root, "home"), cwd: path.join(root, "work") });
}

function saveMemory(root: string, name: string, description: string): void {
  memoryFor(root).write({ name, description, type: "project", body: `body of ${name}` });
}

/**
 * The memory injection one request carried. Memory travels as a durable context snapshot in the
 * transcript (so it stays inside the cached prefix) rather than in the per-call tail; collect
 * every memory snapshot the request sent.
 */
function tailOf(call: RecordedCall): string {
  return call.messages
    .filter((message) => message.contextSnapshot === "memory")
    .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""))
    .join("\n");
}

test("C2: every turn carries the whole memory index, and the page is told what is new", async () => {
  const root = tmp("nexon-c2-delta-");
  try {
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    trustFolder(work, path.join(root, "home"));
    saveMemory(root, "entry-one", "the first convention");
    saveMemory(root, "entry-two", "the second convention");
    const provider = new RecordingProvider([reply("one"), reply("two"), reply("three")]);
    const agent = agentFor(root, provider);

    await agent.send("first");
    const first = tailOf(provider.calls[0]);
    assert.match(first, /entry-one/, "the first turn carries the whole index");
    assert.match(first, /entry-two/);

    saveMemory(root, "entry-three", "the third convention");
    await agent.send("second");
    const second = tailOf(provider.calls[1]);
    // The block rides on the request and is never written into the history, so sending only the
    // change would leave the earlier entries in no request at all: the model would forget them.
    assert.match(second, /entry-one/, "the whole index is still sent");
    assert.match(second, /entry-three/, "the new entry is delivered");
    assert.equal(agent.injectionInfo().added, 1, "only the new entry counts as new");
    assert.match(agent.injectionInfo().addedEntries[0], /entry-three/);

    await agent.send("third");
    assert.match(tailOf(provider.calls[2]), /entry-one/);
    assert.equal(agent.injectionInfo().added, 0, "nothing changed, so nothing is new");
  } finally {
    cleanup(root);
  }
});

test("C2: the reported baseline only advances once a message of the person's follows the change", async () => {
  const root = tmp("nexon-c2-hold-");
  try {
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    trustFolder(work, path.join(root, "home"));
    saveMemory(root, "entry-one", "the first convention");
    const provider = new RecordingProvider([reply("one"), reply("two"), reply("three")]);
    const agent = agentFor(root, provider);

    await agent.send("first");
    assert.match(tailOf(provider.calls[0]), /entry-one/);
    assert.equal(agent.injectionInfo().added, 1);

    // A sub-agent report is not a message of the person's: nothing user-role entered history after
    // the block, so the baseline has not moved and the entries still count as new.
    await agent.send("[nexon] a sub-agent reported", { external: true });
    assert.equal(agent.injectionInfo().added, 1, "a sub-agent report does not move the baseline");
    assert.match(tailOf(provider.calls[1]), /entry-one/, "and the index is sent all the same");

    // The person's own message does move it.
    await agent.send("third");
    assert.equal(agent.injectionInfo().added, 0, "after a user message the baseline has advanced");
  } finally {
    cleanup(root);
  }
});

test("C2: a compaction or a transcript reset clears the baseline the page is told about", async () => {
  const root = tmp("nexon-c2-compact-");
  try {
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    trustFolder(work, path.join(root, "home"));
    saveMemory(root, "entry-one", "the first convention");
    const provider = new RecordingProvider([reply("one"), reply("two"), reply("three"), reply("four")]);
    const { controller } = controllerFor(root, provider);
    const reported = () => controller.state().injection as { full: boolean };
    try {
      await controller.agent.send("first");
      assert.match(tailOf(provider.calls[0]), /entry-one/);
      assert.equal(reported().full, true, "the first turn has no baseline");
      await controller.agent.send("second");
      assert.match(tailOf(provider.calls[1]), /entry-one/, "the index is sent every turn");
      assert.equal(reported().full, false, "the baseline has moved");

      // Enough history for the fold to really rewrite the conversation.
      for (let i = 0; i < 20; i += 1) {
        controller.agent.transcript.append({ role: i % 2 ? "assistant" : "user", content: `message ${i}` });
      }
      const folded = await controller.compact();
      assert.ok(folded && folded.removed > 0, "the conversation really was folded");
      await controller.agent.send("third");
      assert.match(tailOf(provider.calls[2]), /entry-one/);
      assert.equal(reported().full, true, "a compaction clears the baseline");

      await controller.agent.send("fourth");
      assert.equal(reported().full, false, "and the next turn moves it again");
      controller.agent.resetTranscript();
      await controller.agent.send("fifth");
      assert.match(tailOf(provider.calls[4]), /entry-one/);
      assert.equal(reported().full, true, "a transcript reset clears the baseline");
    } finally {
      controller.close();
    }
  } finally {
    cleanup(root);
  }
});

test("C2: state reports what this turn injected", async () => {
  const root = tmp("nexon-c2-state-");
  try {
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    trustFolder(work, path.join(root, "home"));
    saveMemory(root, "entry-one", "the first convention");
    const provider = new RecordingProvider([reply("one"), reply("two")]);
    const { controller } = controllerFor(root, provider);
    try {
      await controller.agent.send("first");
      const first = controller.state().injection as {
        added: number; total: number; full: boolean; addedEntries: string[]; entries: string[];
      };
      assert.equal(first.full, true, "the first turn sends everything");
      assert.equal(first.total, 1);
      assert.equal(first.added, 1);
      assert.equal(first.addedEntries.length, 1);
      assert.match(first.addedEntries[0], /entry-one/);
      assert.equal(first.entries.length, 1);

      saveMemory(root, "entry-two", "the second convention");
      await controller.agent.send("second");
      const second = controller.state().injection as typeof first;
      assert.equal(second.full, false);
      assert.equal(second.total, 2);
      assert.equal(second.added, 1, "only the new entry is added this turn");
      assert.match(second.addedEntries[0], /entry-two/);
      assert.equal(second.entries.length, 2, "the whole set is still listed");
    } finally {
      controller.close();
    }
  } finally {
    cleanup(root);
  }
});

/* -------------------------------------------------------------------------- */
/* C1: concurrent side questions                                               */
/* -------------------------------------------------------------------------- */

import { createSideSession, ForkError } from "../src/fork.js";
import { REVIEW_NOTE } from "../src/review.js";

/** Holds the parent's call until it is released; the side branch answers at once. */
class HoldingProvider implements Provider {
  released = false;
  readonly seen: string[] = [];
  constructor(private readonly sideMarker: string) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    const text = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    this.seen.push(text);
    if (text.includes(this.sideMarker)) return { content: "side answer", toolCalls: [], usage };
    while (!this.released) await new Promise((resolve) => setTimeout(resolve, 20));
    return { content: "parent answer", toolCalls: [], usage };
  }
}

interface SideServer {
  running: Awaited<ReturnType<typeof startServer>>;
  origin: string;
  headers: Record<string, string>;
  /** The service's home; the session folders live under it. */
  home: string;
  /** The conversation's working folder, kept outside the home. */
  work: string;
}

/** A service whose home and working folder are siblings, so neither overlaps the other. */
async function sideServer(root: string, provider: Provider): Promise<SideServer> {
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  saveSettings({ side_questions: true }, home);
  const running = await startServer({ store: new SessionStore(home), mcp: false, provider });
  const url = new URL(running.url);
  return {
    running,
    origin: url.origin,
    headers: { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" },
    home,
    work,
  };
}

function readTranscript(home: string, id: string): string {
  return fs.readFileSync(path.join(home, "sessions", id, "transcript.json"), "utf8");
}

test("C1: a side question is refused when the pinned prefix is missing, never answered from an older one", async () => {
  const root = tmp("nexon-c1-boundary-");
  try {
    const home = path.join(root, "home");
    const store = new SessionStore(home);
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const record = store.create(work);
    const dir = store.dir(record.id);
    fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify([
      { role: "system", content: "system" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]), "utf8");
    fs.mkdirSync(path.join(dir, "log"), { recursive: true });
    fs.writeFileSync(path.join(dir, "log", "journal.jsonl"), [
      JSON.stringify({ type: "user", text: "hello" }),
      JSON.stringify({ type: "assistant", text: "hi" }),
      // The second message was folded away: it is in the record, not in the context.
      JSON.stringify({ type: "user", text: "second" }),
      "",
    ].join("\n"), "utf8");

    assert.throws(() => createSideSession(store, record.id, 2), ForkError, "a boundary that is not in the context is refused");
    assert.throws(() => createSideSession(store, record.id, 99), ForkError, "a boundary beyond the conversation is refused");
    assert.equal(store.list().filter((row) => row.kind === "side").length, 0, "nothing was created");

    // The one boundary that really is pinned works, and carries exactly that prefix.
    const side = createSideSession(store, record.id, 1);
    const kept = JSON.parse(readTranscript(home, side.id)) as ChatMessage[];
    assert.equal(kept.filter((m) => m.role === "user").length, 0, "the prefix stops before the first user message");
    assert.equal(store.get(side.id)!.kind, "side");
    assert.equal(store.get(side.id)!.side_of, record.id);
  } finally {
    cleanup(root);
  }
});

test("C1: the side turn never enters the parent history, and the parent turn keeps running", async () => {
  const root = tmp("nexon-c1-concurrent-");
  const provider = new HoldingProvider("what does the first step do?");
  const server = await sideServer(root, provider);
  const { origin, headers, home, work } = server;
  try {
    const created = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: work }) })).json() as { id: string };
    const parent = created.id;
    await fetch(`${origin}/api/sessions/${parent}/message`, { method: "POST", headers, body: JSON.stringify({ text: "start the long turn", mode: "queue" }) });
    // The parent is holding inside its model call.
    const stateOf = async (id: string): Promise<{ busy: boolean }> =>
      (await (await fetch(`${origin}/api/sessions/${id}`, { headers })).json() as { state: { busy: boolean } }).state;
    for (let i = 0; i < 200 && !(await stateOf(parent)).busy; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await stateOf(parent)).busy, true, "the parent turn is running");
    const before = readTranscript(home, parent);

    const asked = await fetch(`${origin}/api/sessions/${parent}/side`, {
      method: "POST", headers, body: JSON.stringify({ question: "what does the first step do?" }),
    });
    const askedText = await asked.text();
    assert.equal(asked.status, 200, askedText);
    const side = JSON.parse(askedText) as { id: string; parent: { id: string; busy: boolean } };
    assert.notEqual(side.id, parent);
    assert.equal(side.parent.id, parent);
    assert.equal(side.parent.busy, true, "the side question is asked while the parent works");

    for (let i = 0; i < 200 && (await stateOf(side.id)).busy; i += 1) await new Promise((r) => setTimeout(r, 20));
    const sideTranscript = readTranscript(home, side.id);
    assert.match(sideTranscript, /side answer/, "the side branch answered in its own history");
    assert.equal(readTranscript(home, parent), before, "nothing of the side turn entered the parent history");
    assert.equal((await stateOf(parent)).busy, true, "the parent turn was not interrupted");

    provider.released = true;
    for (let i = 0; i < 200 && (await stateOf(parent)).busy; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.match(readTranscript(home, parent), /parent answer/);
  } finally {
    provider.released = true;
    server.running.hub.close();
    server.running.http.close();
    cleanup(root);
  }
});

test("C1: asking again continues the same branch, and the branch goes with its conversation", async () => {
  const root = tmp("nexon-c1-continue-");
  const server = await sideServer(root, new ScriptProvider(() => reply("ok")));
  const { origin, headers, work } = server;
  const transcriptOf = (id: string): string => {
    try { return readTranscript(server.home, id); } catch { return ""; }
  };
  try {
    const created = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: work }) })).json() as { id: string };
    const parent = created.id;

    const first = await (await fetch(`${origin}/api/sessions/${parent}/side`, {
      method: "POST", headers, body: JSON.stringify({ question: "first question" }),
    })).json() as { id: string };
    const second = await (await fetch(`${origin}/api/sessions/${parent}/side`, {
      method: "POST", headers, body: JSON.stringify({ question: "second question" }),
    })).json() as { id: string };
    assert.equal(second.id, first.id, "a second question is answered on the same branch");

    const read = await (await fetch(`${origin}/api/sessions/${parent}/side`, { headers })).json() as { id: string | null; parent: { id: string } };
    assert.equal(read.id, first.id);
    assert.equal(read.parent.id, parent);

    // Both questions are on the branch, and neither is on the conversation it sits beside. The
    // second turn may still be running, so the record is read until it has both.
    let branchText = "";
    for (let attempt = 0; attempt < 100 && !branchText.includes("second question"); attempt += 1) {
      branchText = transcriptOf(first.id);
      if (!branchText.includes("second question")) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.match(branchText, /first question/, "the branch keeps what was asked before");
    assert.match(branchText, /second question/, "and answers the new question on top of it");
    assert.doesNotMatch(transcriptOf(parent), /first question|second question/, "the conversation beside it is untouched");

    const removed = await fetch(`${origin}/api/sessions/${parent}`, { method: "DELETE", headers });
    assert.equal(removed.status, 200, await removed.text());
    assert.equal(server.running.hub.store.get(first.id), null, "the branch goes with the conversation it was asked beside");
  } finally {
    server.running.hub.close();
    server.running.http.close();
    cleanup(root);
  }
});

test("C1: the side branch does not inherit the reviewer", async () => {
  const root = tmp("nexon-c1-review-");
  try {
    const home = path.join(root, "home");
    saveSettings({ review_mode: "on_demand", review_model: "reviewer-model" }, home);
    const provider = new RecordingProvider([reply("done"), reply("done")]);
    const withReviewer = agentFor(root, provider);
    assert.ok(withReviewer.offeredToolNames().includes("review"), "an ordinary conversation may ask for a review");
    assert.ok(String(withReviewer.transcript.get()[0]?.content ?? "").includes(REVIEW_NOTE));

    const side = agentFor(path.join(root, "side"), provider, { sideBranch: true });
    assert.equal(side.offeredToolNames().includes("review"), false, "a side branch has no reviewer to call");
    assert.equal(String(side.transcript.get()[0]?.content ?? "").includes(REVIEW_NOTE), false, "and its prompt says nothing about one");
  } finally {
    cleanup(root);
  }
});

test("C1: a side session is filtered out of every surface, and the setting switches the route off", async () => {
  const root = tmp("nexon-c1-surfaces-");
  const server = await sideServer(root, new ScriptProvider(() => reply("ok")));
  const { origin, headers, home, work } = server;
  try {
    const created = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: work }) })).json() as { id: string };
    const parent = created.id;
    const side = (await (await fetch(`${origin}/api/sessions/${parent}/side`, {
      method: "POST", headers, body: JSON.stringify({ question: "a question worth searching for" }),
    })).json()) as { id: string };

    const overview = await (await fetch(`${origin}/api/state?cwd=${encodeURIComponent(work)}`, { headers })).json() as {
      sessions: Array<{ id: string }>; projects: Array<{ sessions: Array<{ id: string }> }>; pinned: Array<{ id: string }>;
    };
    const listed = [...overview.sessions, ...overview.projects.flatMap((p) => p.sessions), ...overview.pinned].map((row) => row.id);
    assert.ok(listed.includes(parent));
    assert.equal(listed.includes(side.id), false, "a side branch is not in the session list");

    const archived = await (await fetch(`${origin}/api/archived`, { headers })).json() as { sessions: Array<{ id: string }> };
    assert.equal(archived.sessions.some((row) => row.id === side.id), false, "a side branch is not in the archive");

    const search = await (await fetch(`${origin}/api/search?q=question`, { headers })).json() as { hits: Array<{ sessionId: string }> };
    assert.equal(search.hits.some((hit) => hit.sessionId === side.id), false, "a side branch is not searched");

    const usage = await (await fetch(`${origin}/api/usage`, { headers })).json() as { sessions: Array<{ id: string }> };
    assert.equal(usage.sessions.some((row) => row.id === side.id), false, "a side branch is not in the usage report");

    // With the setting off the route refuses in words the page can show.
    saveSettings({ side_questions: false }, home);
    const refused = await fetch(`${origin}/api/sessions/${parent}/side`, {
      method: "POST", headers, body: JSON.stringify({ question: "another" }),
    });
    const refusedText = await refused.text();
    assert.equal(refused.status, 403, refusedText);
    const body = JSON.parse(refusedText) as { error?: string; code?: string };
    assert.equal(body.code, "side-questions-off");
    assert.match(String(body.error ?? ""), /side question/i);
  } finally {
    server.running.hub.close();
    server.running.http.close();
    cleanup(root);
  }
});

test("C1: the settings the page reads carry the stored side-question switch", async () => {
  // The entry beside the composer and the switch in Settings both read this one value; when it
  // does not travel with the settings payload the entry never shows and the switch reads off
  // however the value was stored.
  const root = tmp("nexon-c1-settings-");
  try {
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    saveSettings({ side_questions: true }, home);
    const running = await startServer({ store: new SessionStore(home), mcp: false });
    const url = new URL(running.url);
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
    try {
      const read = async () => {
        const res = await fetch(`${url.origin}/api/settings`, { headers });
        const body = await res.json() as { values: Record<string, unknown> };
        return body.values.side_questions;
      };
      assert.equal(await read(), true, "the stored switch is what the page reads");
      saveSettings({ side_questions: false }, home);
      assert.equal(await read(), false, "and turning it off is what the page reads too");
    } finally {
      running.hub.close();
      running.http.close();
    }
  } finally {
    cleanup(root);
  }
});
