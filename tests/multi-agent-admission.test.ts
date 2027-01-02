import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SubagentScheduler } from "../src/subagent-scheduler.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { readRuns } from "../src/subagent-runs.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

/**
 * Admission and arbitration (W7): at most three runs at once, queued runs make no model request
 * until admitted and can be cancelled, duplicate tool calls and taskKeys start once, a task waits
 * for its prerequisites, and write-capable runs take the single workspace write lock.
 */

const usage = { promptTokens: 5, completionTokens: 2, cachedPromptTokens: 0 };

function textOf(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) return message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
  return "";
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

interface Fixture {
  dir: string;
  work: string;
  sessionDir: string;
  home: string;
  cleanup: () => void;
}

function fixture(prefix: string): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, "note.txt"), "hello\n", "utf8");
  return {
    dir, work, sessionDir: path.join(dir, "session"), home: path.join(dir, "home"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

function rootAgent(f: Fixture, provider: Provider): Agent {
  return new Agent({
    sessionDir: f.sessionDir,
    task: "root task",
    provider,
    home: f.home,
    configOverride: { workdir: f.work, stallThreshold: 0, model: "admission-model" },
    onBackgroundAgentDone: () => undefined,
  });
}

interface AgentInternals {
  executeAgentTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  onBackgroundAgentDone: ((text: string, meta?: { agentId: string; status: string; runId?: string }) => void) | null;
}

async function until(ready: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

function callArgs(description: string, prompt: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { description, prompt, subagent_type: "general-purpose", run_in_background: true, ...extra };
}

test("five independent tasks run at most three at once and the rest wait for a slot", async () => {
  const f = fixture("nexon-ma-admit-slots-");
  let active = 0;
  let maxActive = 0;
  const gates = new Map<string, ReturnType<typeof deferred>>();
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const joined = messages.map(textOf).join("\n");
      const key = /TASK-(\d+)/.exec(joined)?.[0] ?? "TASK-0";
      const gate = gates.get(key) ?? deferred();
      gates.set(key, gate);
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await gate.promise;
        return { content: `done ${key}`, toolCalls: [], usage };
      } finally {
        active -= 1;
      }
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as AgentInternals;
    for (let i = 1; i <= 5; i += 1) {
      await internal.executeAgentTool({
        id: `call_slot_${i}`,
        name: "agent",
        arguments: callArgs(`task ${i}`, `TASK-${i}`, { subagent_type: "explore" }),
      });
    }
    await until(() => active === 3, "three runs admitted at once");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(maxActive, 3, "never more than three runs at once");
    for (let i = 1; i <= 5; i += 1) gates.get(`TASK-${i}`)?.release();
    // New tasks get new gates as they are admitted; release in waves until all are done.
    const folder = path.join(f.sessionDir, "log", "subagents");
    await until(() => {
      for (const run of readRuns(folder)) {
        if (run.status === "running") gates.get(`TASK-${run.description.replace(/^task /, "")}`)?.release();
      }
      return readRuns(folder).filter((run) => run.status === "done").length === 5;
    }, "all five runs to finish");
    assert.equal(maxActive, 3, "the concurrency cap held for the whole batch");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("a queued run can be cancelled before it starts and makes no model request", async () => {
  const f = fixture("nexon-ma-admit-cancel-");
  let calls = 0;
  const gates: Array<ReturnType<typeof deferred>> = [];
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      const gate = gates[Math.min(calls - 1, gates.length - 1)] ?? deferred();
      await gate.promise;
      return { content: "done", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as AgentInternals;
    for (let i = 1; i <= 4; i += 1) gates.push(deferred());
    for (let i = 1; i <= 4; i += 1) {
      await internal.executeAgentTool({
        id: `call_cancel_${i}`,
        name: "agent",
        arguments: callArgs(`task ${i}`, `TASK-${i}`, { subagent_type: "explore" }),
      });
    }
    const folder = path.join(f.sessionDir, "log", "subagents");
    await until(() => calls === 3, "three runs admitted");
    const queued = readRuns(folder).find((run) => run.description === "task 4");
    assert.ok(queued, "the fourth run registered while waiting for a slot");
    assert.equal(agent.stopManagedSubagent(queued.runId ?? ""), true, "a queued run can be stopped");
    for (const gate of gates) gate.release();
    await until(() => readRuns(folder).find((run) => run.id === queued.id)?.status === "stopped", "the cancelled run to settle stopped");
    assert.equal(calls, 3, "the cancelled run never made a model request");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("a replayed tool call and a repeated taskKey start one execution; changed content under the same key conflicts", async () => {
  const f = fixture("nexon-ma-admit-dedup-");
  let childCalls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      childCalls += 1;
      return { content: "child report", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as AgentInternals;
    const first = await internal.executeAgentTool({
      id: "call_dedup_1",
      name: "agent",
      arguments: callArgs("dedupe task", "same content", { taskKey: "tk-one", run_in_background: false }),
    });
    const firstId = /agentId:\s*([0-9a-f]{12})/.exec(String(first.content))?.[1];
    assert.ok(firstId);
    assert.equal(childCalls, 1);

    // Same tool call id and same content: the replay returns the first receipt without a new run.
    const replay = await internal.executeAgentTool({
      id: "call_dedup_1",
      name: "agent",
      arguments: callArgs("dedupe task", "same content", { taskKey: "tk-one", run_in_background: false }),
    });
    assert.equal(String(replay.content), String(first.content), "a replayed call returns the first receipt");
    assert.equal(childCalls, 1, "no second execution");

    // A new call id with the same taskKey and content reuses the completed agent.
    const repeat = await internal.executeAgentTool({
      id: "call_dedup_2",
      name: "agent",
      arguments: callArgs("dedupe task", "same content", { taskKey: "tk-one", run_in_background: false }),
    });
    assert.match(String(repeat.content), new RegExp(firstId), "the repeated task points at the same agent");
    assert.match(String(repeat.content), /already completed|reuse/i);
    assert.equal(childCalls, 1, "the repeated taskKey did not start a second run");

    // The same taskKey with different content is refused as a conflict.
    const conflict = await internal.executeAgentTool({
      id: "call_dedup_3",
      name: "agent",
      arguments: callArgs("dedupe task", "different content", { taskKey: "tk-one", run_in_background: false }),
    });
    assert.match(String(conflict.content), /not run.*conflict/i);
    assert.equal(childCalls, 1);
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("a dependent task does not start before its prerequisite completes and is blocked when it fails", async () => {
  const f = fixture("nexon-ma-admit-depends-");
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (messages.map(textOf).join("\n").includes("FAIL-PREREQ")) {
        throw new Error("provider boom");
      }
      return { content: "ok", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as AgentInternals;
    const prereq = await internal.executeAgentTool({
      id: "call_dep_1",
      name: "agent",
      arguments: callArgs("prereq", "FAIL-PREREQ", { taskKey: "tk-prereq", run_in_background: false }),
    });
    assert.match(String(prereq.content), /not finish successfully|status: failed/i);
    const dependent = await internal.executeAgentTool({
      id: "call_dep_2",
      name: "agent",
      arguments: callArgs("dependent", "downstream work", { dependsOn: ["tk-prereq"], run_in_background: false }),
    });
    assert.match(String(dependent.content), /not run/i);
    assert.match(String(dependent.content), /depends on taskKey "tk-prereq"/i);
    const unknown = await internal.executeAgentTool({
      id: "call_dep_3",
      name: "agent",
      arguments: callArgs("dependent", "downstream work", { dependsOn: ["tk-missing"], run_in_background: false }),
    });
    assert.match(String(unknown.content), /never started/i);
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("write-capable runs take the single write lock in turn while read-only runs run beside them", async () => {
  const f = fixture("nexon-ma-admit-write-");
  let activeWrite = 0;
  let maxWrite = 0;
  let activeRead = 0;
  let maxRead = 0;
  const writeGate = deferred();
  const readGate = deferred();
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const joined = messages.map(textOf).join("\n");
      if (joined.includes("WRITER")) {
        activeWrite += 1;
        maxWrite = Math.max(maxWrite, activeWrite);
        try {
          await writeGate.promise;
          return { content: "write done", toolCalls: [], usage };
        } finally {
          activeWrite -= 1;
        }
      }
      activeRead += 1;
      maxRead = Math.max(maxRead, activeRead);
      try {
        await readGate.promise;
        return { content: "read done", toolCalls: [], usage };
      } finally {
        activeRead -= 1;
      }
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as AgentInternals;
    const writerArgs = { description: "writer", subagent_type: "general-purpose", run_in_background: true, requestedAccess: "edit" };
    await internal.executeAgentTool({ id: "call_w1", name: "agent", arguments: { ...writerArgs, prompt: "WRITER one" } });
    await internal.executeAgentTool({ id: "call_w2", name: "agent", arguments: { ...writerArgs, prompt: "WRITER two" } });
    await internal.executeAgentTool({
      id: "call_r1", name: "agent",
      arguments: { description: "reader", subagent_type: "explore", run_in_background: true, prompt: "READER one" },
    });
    await until(() => activeWrite === 1 && activeRead === 1, "one writer and one reader running");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(activeWrite, 1, "only one write-capable run holds the workspace at a time");
    assert.equal(maxWrite, 1);
    assert.equal(maxRead, 1, "a read-only run runs beside the writer");
    writeGate.release();
    readGate.release();
    const folder = path.join(f.sessionDir, "log", "subagents");
    await until(() => readRuns(folder).filter((run) => run.status === "done").length >= 2, "writers and reader to finish");
    assert.equal(maxWrite, 1, "writers never overlapped");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("a provider that reuses call_0 across turns starts a new agent each turn; only a replay within one turn is deduped", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ma-admit-turnscope-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  trustFolder(work, home);
  const store = new SessionStore(home);
  const record = store.create(work);
  let childCalls = 0;
  let rootCalls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
      const joined = messages.map(textOf).join("\n");
      if (joined.includes("same child task")) {
        childCalls += 1;
        return { content: "child done", toolCalls: [], usage };
      }
      rootCalls += 1;
      const lastUser = messages.map((m, i) => (m.role === "user" && typeof m.content === "string" && !m.content.includes("<nexon:") && !m.content.startsWith("[nexon]") ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
      const answered = messages.slice(lastUser + 1).some((m) => m.role === "tool");
      if (answered) return { content: "done", toolCalls: [], usage };
      return {
        content: null,
        toolCalls: [{
          // Providers commonly number tool calls from call_0 in every response.
          id: "call_0", name: "agent",
          arguments: { description: "same task", prompt: "same child task", subagent_type: "explore", run_in_background: false },
        }],
        usage,
      };
    },
  };
  const controller = new SessionController({ id: record.id, cwd: work, store, provider });
  controller.configure("mode", "full");
  const turn = async (text: string): Promise<UiEvent[]> => {
    const events: UiEvent[] = [];
    const idle = new Promise<void>((resolve) => {
      const off = controller.subscribe((event) => { events.push(event); if (event.type === "idle") { off(); resolve(); } });
    });
    assert.equal(controller.send(text).result, "sent");
    await idle;
    return events;
  };
  try {
    await turn("first turn");
    await turn("second turn");
    assert.equal(childCalls, 2, "the same call_0 in a new turn is a new call, not a replay");
    assert.ok(rootCalls >= 4, "both turns ran to completion");
  } finally {
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("requestedAccess narrows the tool set: inspect gets no write or shell tools", async () => {
  const f = fixture("nexon-ma-admit-access-");
  let sawTools: string[] = [];
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      // The tools are not in messages; record that the child ran and check the tool list through the agent.
      void messages;
      return { content: "read done", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as AgentInternals & { liveAgents: Map<string, { child: Agent }> };
    const launched = await internal.executeAgentTool({
      id: "call_access_1",
      name: "agent",
      arguments: { description: "inspect only", prompt: "read only task", subagent_type: "general-purpose", run_in_background: false, requestedAccess: "inspect" },
    });
    const idMatch = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content));
    assert.ok(idMatch);
    const child = internal.liveAgents.get(idMatch[1])?.child as unknown as { allowedTools: Set<string> | null } | undefined;
    assert.ok(child, "the child is kept");
    assert.ok(child.allowedTools instanceof Set, "the inspect tier is a concrete tool set, never null");
    sawTools = [...child.allowedTools];
    for (const forbidden of ["write", "edit", "bash", "code", "agent", "send_message"]) {
      assert.equal(sawTools.includes(forbidden), false, `inspect must not include ${forbidden}`);
    }
    assert.ok(sawTools.includes("read"));
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("reviewer P1-1: a task without an explicit budget does not starve parallel tasks", async () => {
  const f = fixture("nexon-ma-review-budget-");
  const provider: Provider = {
    async chat(): Promise<ModelReply> { return { content: "ok", toolCalls: [], usage }; },
  };
  saveSettingsBudget(f.home, 100);
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as AgentInternals;
    for (let i = 1; i <= 3; i += 1) {
      const launched = await internal.executeAgentTool({
        id: `call_par_${i}`, name: "agent",
        arguments: { description: `task ${i}`, prompt: `investigation ${i}`, subagent_type: "explore", run_in_background: true },
      });
      assert.match(String(launched.content), /Async agent launched successfully/, `parallel task ${i} must not be starved by budget reservation`);
    }
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

function saveSettingsBudget(home: string, requests: number): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ subagent_budget_requests: requests }), "utf8");
}

test("reviewer P1-5: two controllers writing the same workspace take turns on the process write lock", async () => {
  const shared = workspaceLockHarness();
  let active = 0;
  let maxActive = 0;
  const a = new SubagentScheduler({ workspace: shared });
  const b = new SubagentScheduler({ workspace: `${shared}${path.sep}` });
  a.register("aaaa11112222", "run_aaaaaaaaaaa1", () => undefined);
  b.register("bbbb22223333", "run_bbbbbbbbbbb2", () => undefined);
  const run = async (scheduler: SubagentScheduler, runId: string): Promise<void> => {
    const ok = scheduler.tryAcquireWrite(runId) || (await scheduler.acquireWrite(runId)) === "granted";
    assert.equal(ok, true);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 40));
    active -= 1;
    scheduler.settle(runId, "done");
  };
  await Promise.all([run(a, "run_aaaaaaaaaaa1"), run(b, "run_bbbbbbbbbbb2")]);
  assert.equal(maxActive, 1, "two schedulers on the same workspace never write concurrently");
});

function workspaceLockHarness(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ma-shared-lock-"));
  return dir;
}

test("W14: tightenAccess on a running task blocks the next write tool call before the message is read", async () => {
  const f = fixture("nexon-ma-tighten-");
  let calls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      calls += 1;
      const myCall = calls;
      if (myCall === 1) {
        // The first call is long-running; do not block on external tools here, just delay.
        await new Promise((resolve) => setTimeout(resolve, 150));
        return {
          content: null,
          toolCalls: [{ id: "w1", name: "write", arguments: { path: "after-tighten.txt", content: "should not be written" } }],
          usage,
        };
      }
      if (myCall === 2) {
        return {
          content: null,
          toolCalls: [{ id: "w2", name: "write", arguments: { path: "after-tighten.txt", content: "should not be written" } }],
          usage,
        };
      }
      return { content: "reported", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as AgentInternals & {
      executeSendMessage: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
      liveAgents: Map<string, { child: { executeTool: (tc: unknown) => Promise<{ content?: string }> } }>;
    };
    const launched = await internal.executeAgentTool({
      id: "call_tighten",
      name: "agent",
      arguments: { description: "writer task", prompt: "write a file", subagent_type: "general-purpose", run_in_background: true, requestedAccess: "edit" },
    });
    const agentId = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content))![1];

    // Tighten permissions to inspect while the first model call is still in flight.
    const sent = await internal.executeSendMessage({
      id: "sm_tighten",
      name: "send_message",
      arguments: { agentId, message: "do not modify files", tightenAccess: "inspect" },
    });
    assert.match(String(sent.content), /"status":"queued"/);

    // Even before the model has read the steer text, a write tool call is refused by the runtime.
    await until(() => calls >= 1, "the first model call");
    const target = path.join(f.work, "after-tighten.txt");
    const directWrite = await internal.liveAgents.get(agentId)!.child.executeTool({
      id: "forced_w", name: "write", arguments: { path: "after-tighten.txt", content: "no" },
    });
    assert.match(String(directWrite.content), /not run/i, "write is blocked immediately after tightenAccess");
    assert.equal(fs.existsSync(target), false, "no file was written after tightening");

    // The child loop itself also gets its write call refused.
    const folder = path.join(f.sessionDir, "log", "subagents");
    await until(() => readRuns(folder).find((r) => r.id === agentId)?.status !== "running", "the run to end");
    assert.equal(fs.existsSync(target), false, "the child's own write call is blocked too");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("W14: context.paths restricts the sub-agent file tools to the named folders", async () => {
  const f = fixture("nexon-ma-context-paths-");
  fs.mkdirSync(path.join(f.work, "allowed"), { recursive: true });
  fs.mkdirSync(path.join(f.work, "forbidden"), { recursive: true });
  fs.writeFileSync(path.join(f.work, "allowed", "a.txt"), "inside\n", "utf8");
  fs.writeFileSync(path.join(f.work, "forbidden", "b.txt"), "outside\n", "utf8");
  const seen: string[] = [];
  let round = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      round += 1;
      for (const m of messages) if (m.role === "tool") seen.push(String(m.content ?? ""));
      if (round === 1) {
        return {
          content: null,
          toolCalls: [
            { id: "ra", name: "read", arguments: { path: "allowed/a.txt" } },
            { id: "rb", name: "read", arguments: { path: "forbidden/b.txt" } },
          ],
          usage,
        };
      }
      return { content: "done", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as AgentInternals;
    const result = await internal.executeAgentTool({
      id: "call_ctx_paths",
      name: "agent",
      arguments: {
        description: "scoped read", prompt: "read scoped files", subagent_type: "explore",
        run_in_background: false, context: { mode: "brief", paths: ["allowed"] },
      },
    });
    const toolResults = seen.join("\n");
    assert.ok(toolResults.includes("inside"), "the allowed folder is readable");
    assert.equal(toolResults.includes("outside\n"), false, "a file outside context.paths is not readable");
    assert.match(toolResults, /context\.paths/i, "the refusal names context.paths");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("W17: dependsOn waits for a running prerequisite and starts only after it completes cleanly", async () => {
  const f = fixture("nexon-ma-dep-wait-");
  const gate = deferred();
  let order: string[] = [];
  let inChildB = false;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const joined = messages.map(textOf).join("\n");
      if (joined.includes("UPSTREAM-A")) {
        await gate.promise;
        order.push("A-done");
        return { content: "A done", toolCalls: [], usage };
      }
      if (joined.includes("DOWNSTREAM-B")) {
        inChildB = true;
        order.push("B-start");
        return { content: "B done", toolCalls: [], usage };
      }
      return { content: "other", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as AgentInternals;
    const first = await internal.executeAgentTool({
      id: "call_up_a", name: "agent",
      arguments: { description: "upstream", prompt: "UPSTREAM-A", subagent_type: "explore", run_in_background: true, taskKey: "up-a" },
    });
    assert.match(String(first.content), /Async agent launched successfully/);

    // Downstream call waits while upstream is running (not rejected).
    const downstreamPromise = internal.executeAgentTool({
      id: "call_down_b", name: "agent",
      arguments: {
        description: "downstream", prompt: "DOWNSTREAM-B", subagent_type: "explore",
        run_in_background: false, taskKey: "down-b", dependsOn: ["up-a"],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(inChildB, false, "downstream has not started while upstream is running");
    assert.deepEqual(order, [], "neither has completed yet");

    gate.release();
    const downstream = await downstreamPromise;
    assert.match(String(downstream.content), /status: done/, "downstream completes after upstream");
    assert.deepEqual(order, ["A-done", "B-start"], "downstream ran strictly after upstream finished");
  } finally {
    gate.release();
    agent.interruptBackground();
    f.cleanup();
  }
});

test("W17: acceptance verdicts and cycle detection (needs_work blocks, accepted releases)", async () => {
  const f = fixture("nexon-ma-acceptance-");
  const provider: Provider = {
    async chat(): Promise<ModelReply> { return { content: "report ready", toolCalls: [], usage }; },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as AgentInternals & {
      recordAcceptance: (key: string, status: "accepted" | "needs_work", note?: string) => { ok: boolean; reason?: string };
    };
    // Register an upstream task that finishes cleanly.
    await internal.executeAgentTool({
      id: "call_acc_up", name: "agent",
      arguments: { description: "up", prompt: "task upstream acc", subagent_type: "explore", run_in_background: false, taskKey: "acc-up" },
    });
    // Explicitly reject it with needs_work: its dependent must be blocked even though the run completed.
    assert.equal(internal.recordAcceptance("acc-up", "needs_work", "missing edge case").ok, true);
    const blocked = await internal.executeAgentTool({
      id: "call_acc_down", name: "agent",
      arguments: { description: "down", prompt: "task downstream acc", subagent_type: "explore", run_in_background: false, dependsOn: ["acc-up"] },
    });
    assert.match(String(blocked.content), /needs_work/, "a needs_work verdict blocks dependents");

    // Accepting it releases dependents.
    assert.equal(internal.recordAcceptance("acc-up", "accepted").ok, true);
    const allowed = await internal.executeAgentTool({
      id: "call_acc_down2", name: "agent",
      arguments: { description: "down ok", prompt: "task downstream ok", subagent_type: "explore", run_in_background: false, dependsOn: ["acc-up"] },
    });
    assert.match(String(allowed.content), /status: done/);

    // Cycle detection: task X depends on Y, and Y depends on X.
    const slowProvider: Provider = {
      async chat(): Promise<ModelReply> {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { content: "slow done", toolCalls: [], usage };
      },
    };
    const slowAgent = rootAgent({ ...f, sessionDir: path.join(f.dir, "slow-session") }, slowProvider);
    try {
      const slowInternal = slowAgent as unknown as AgentInternals;
      const y = await slowInternal.executeAgentTool({
        id: "call_cyc_y", name: "agent",
        arguments: { description: "Y", prompt: "task Y", subagent_type: "explore", run_in_background: true, taskKey: "cyc-y" },
      });
      assert.match(String(y.content), /Async agent launched successfully/);
      const x = await slowInternal.executeAgentTool({
        id: "call_cyc_x", name: "agent",
        arguments: { description: "X", prompt: "task X", subagent_type: "explore", run_in_background: true, taskKey: "cyc-x", dependsOn: ["cyc-y"] },
      });
      assert.match(String(x.content), /Async agent launched successfully/, "X may be dispatched while Y is running");

      // Now ask Y's agent for a continuation depending on X (direct cycle via task graph).
      const graphCheck = (slowAgent as unknown as { taskGraphHasCycle: (k: string, d: string[]) => string[] | null })
        .taskGraphHasCycle("cyc-y", ["cyc-x"]);
      assert.ok(graphCheck && graphCheck.includes("cyc-y") && graphCheck.includes("cyc-x"), "Y depending on X forms a cycle Y -> X -> Y");
      const selfCycle = await slowInternal.executeAgentTool({
        id: "call_self_cycle", name: "agent",
        arguments: { description: "self", prompt: "self dep", subagent_type: "explore", taskKey: "self-k", dependsOn: ["self-k"] },
      });
      assert.match(String(selfCycle.content), /cycle/i, "a task depending on its own taskKey is refused as a cycle");
    } finally {
      slowAgent.interruptBackground();
    }
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});
