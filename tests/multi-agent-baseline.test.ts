import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { readRuns, stopPath, writeRun } from "../src/subagent-runs.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

/**
 * W1 baseline acceptance checks for multi-agent collaboration.
 *
 * These tests state the expected behaviour of the finished work items. Checks for known gaps are
 * expected to fail on the unmodified baseline; compatibility checks pass on both sides. The test
 * never inspects the implementation's private storage unless the behaviour can only be reached
 * through the existing internal entry points (as the other sub-agent tests do).
 */

const usage = { promptTokens: 5, completionTokens: 5, cachedPromptTokens: 0 };

function reply(content: string): ModelReply {
  return { content, toolCalls: [], usage };
}

function toolCall(id: string, name: string, args: Record<string, unknown>): ModelReply {
  return { content: null, toolCalls: [{ id, name, arguments: args }], usage };
}

function textOf(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  }
  return "";
}

function messagesText(messages: ChatMessage[]): string {
  return messages.map(textOf).join("\n");
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const candidates = [trimmed];
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // Not JSON; the receipt may be plain text.
    }
  }
  return null;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(ready: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ready()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Waits for a condition without throwing, so a gap can fail on its own assertion afterwards. */
async function waitFor(ready: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ready()) return true;
    await sleep(10);
  }
  return ready();
}

async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${what}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface AgentFixture {
  dir: string;
  work: string;
  sessionDir: string;
  home: string;
  cleanup: () => void;
}

function agentFixture(prefix: string): AgentFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, "note.txt"), "hello\n", "utf8");
  return {
    dir,
    work,
    sessionDir: path.join(dir, "session"),
    home: path.join(dir, "home"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

interface AgentInternals {
  liveAgents: Map<string, {
    status: string;
    child: Agent & { abort?: AbortController };
  }>;
  executeAgentTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  executeSendMessage: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  onBackgroundAgentDone: ((text: string, meta?: { agentId: string; status: string }) => void) | null;
}

interface ControllerInternals {
  subagentFolder: string;
  subagents: Map<string, {
    id: string;
    name: string;
    description: string;
    startedAt: number;
    endedAt: number | null;
    pid: number | null;
    status: "running" | "done" | "failed" | "stopped" | "interrupted";
    startEmitted: boolean;
    endEmitted: boolean;
    stopping: boolean;
  }>;
  pendingAgentReports: string[];
  agent: Agent;
  refreshSubagents: () => void;
}

function newRootAgent(
  f: AgentFixture,
  provider: Provider,
  onBackgroundAgentDone?: (text: string, meta?: { agentId: string; status: string }) => void,
): Agent {
  return new Agent({
    sessionDir: f.sessionDir,
    task: "root task",
    provider,
    home: f.home,
    configOverride: { workdir: f.work, stallThreshold: 0, model: "baseline-model" },
    ...(onBackgroundAgentDone ? { onBackgroundAgentDone } : {}),
  });
}

function makeControllerFixture(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });
  trustFolder(cwd, home);
  const store = new SessionStore(home);
  const record = store.create(cwd);
  return {
    dir,
    home,
    cwd,
    store,
    record,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

function assertQueuedReceipt(content: string, agentId: string): { messageId: string; parsed: Record<string, unknown> | null } {
  assert.ok(
    !/not run|still working|denied/i.test(content),
    `send_message was rejected instead of queued: ${content}`,
  );
  assert.match(content, /queued/i, `receipt should say the message was queued: ${content}`);
  assert.match(content, /messageId/i, `receipt should carry a messageId: ${content}`);
  const parsed = parseJsonObject(content);
  if (parsed) {
    assert.equal(parsed.status, "queued", `receipt status should be queued: ${content}`);
    assert.equal(typeof parsed.messageId, "string", `receipt messageId should be a string: ${content}`);
    assert.ok(String(parsed.messageId).length > 0, "receipt messageId should not be empty");
    if (parsed.agentId !== undefined) assert.equal(parsed.agentId, agentId, "receipt keeps the same agentId");
  }
  const match = /messageId"?\s*[:=]\s*"?([A-Za-z0-9_\-]+)/i.exec(content);
  assert.ok(match && match[1], `receipt should carry a non-empty messageId: ${content}`);
  return { messageId: match[1], parsed };
}

// T1 (W1): a message sent while a sub-agent runs is queued, not rejected, and reaches the next
// model request exactly once without changing agentId or runId.
test("T1: send_message to a running background sub-agent queues and is read once on the next request", async () => {
  const f = agentFixture("nexon-ma-t1-");
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const childRequests: ChatMessage[][] = [];
  let childCalls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      childCalls += 1;
      childRequests.push(structuredClone(messages));
      if (childCalls === 1) {
        await firstGate;
        return toolCall("read-1", "read", { path: "note.txt" });
      }
      return reply("child finished");
    },
  };
  const agent = newRootAgent(f, provider, () => undefined);
  try {
    const internal = agent as unknown as AgentInternals;
    const folder = path.join(f.sessionDir, "log", "subagents");
    const launched = await internal.executeAgentTool({
      id: "call_bg_1",
      name: "agent",
      arguments: {
        description: "investigate",
        prompt: "child investigation task",
        subagent_type: "general-purpose",
        run_in_background: true,
      },
    });
    const idMatch = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content));
    assert.ok(idMatch, `launch receipt names the agent: ${launched.content}`);
    const agentId = idMatch[1];

    await until(() => childCalls === 1, "the child's first model request to start");
    const running = readRuns(folder).find((run) => run.id === agentId);
    assert.ok(running, "the running sub-agent has a registration");
    assert.equal(running.status, "running");
    assert.ok(running.runId, "the running registration carries a runId");
    const runId = running.runId;

    const clue = "CLUE-ONLY-ONCE-7f3a";
    const sent = await within(
      internal.executeSendMessage({
        id: "sm-1",
        name: "send_message",
        arguments: { agentId, message: `补充线索：${clue}`, summary: "narrow the investigation" },
      }),
      2_000,
      "send_message while the sub-agent is running",
    );
    const content = String(sent.content ?? "");
    const { parsed } = assertQueuedReceipt(content, agentId);
    if (parsed?.runId !== undefined) {
      assert.equal(parsed.runId, runId, "receipt runId stays the running execution's runId");
    }
    assert.equal(childCalls, 1, "send_message returns while the child is still on its first request");

    releaseFirst();
    await until(() => {
      const current = readRuns(folder).find((run) => run.id === agentId);
      return childCalls >= 2 && current !== undefined && current.status !== "running";
    }, "the child to finish after reading the clue");

    assert.equal(childCalls, 2, "the child made exactly one more model request");
    const nextRequest = childRequests[1];
    const occurrences = JSON.stringify(nextRequest).split(clue).length - 1;
    assert.equal(occurrences, 1, `the clue must appear exactly once in the next model request: ${JSON.stringify(nextRequest)}`);
    assert.ok(messagesText(nextRequest).includes("child investigation task"), "the original investigation context is kept");

    const finished = readRuns(folder).find((run) => run.id === agentId);
    assert.ok(finished, "the sub-agent registration is still there");
    assert.equal(finished.id, agentId, "agentId is unchanged by the message");
    assert.equal(finished.runId, runId, "runId is unchanged by the message");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

// T2 (W1): a stop request reaches a follow-up run, and a natural completion that lands first keeps
// its own terminal state instead of being relabelled stopped.
test("T2: stop interrupts a follow-up run and ends it as stopped", async () => {
  const f = agentFixture("nexon-ma-t2a-");
  let releaseResume!: () => void;
  const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve; });
  let childCalls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return reply("");
      childCalls += 1;
      if (childCalls === 1) return reply("first round done");
      await resumeGate;
      return reply("second round done");
    },
  };
  const agent = newRootAgent(f, provider, () => undefined);
  try {
    const internal = agent as unknown as AgentInternals;
    const folder = path.join(f.sessionDir, "log", "subagents");
    const launched = await internal.executeAgentTool({
      id: "call_bg_2",
      name: "agent",
      arguments: {
        description: "first round",
        prompt: "first round task",
        subagent_type: "general-purpose",
        run_in_background: true,
      },
    });
    const idMatch = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content));
    assert.ok(idMatch, `launch receipt names the agent: ${launched.content}`);
    const agentId = idMatch[1];
    await until(() => readRuns(folder).find((run) => run.id === agentId)?.status === "done", "the first round to finish");

    const resumed = internal.executeSendMessage({
      id: "sm-2",
      name: "send_message",
      arguments: { agentId, message: "second round task", summary: "follow up" },
    });
    await until(() => childCalls === 2, "the follow-up model request to start");
    assert.equal(readRuns(folder).find((run) => run.id === agentId)?.status, "running", "the follow-up is running");

    fs.writeFileSync(stopPath(folder, agentId), "stop\n", "utf8");
    const interrupted = await waitFor(
      () => Boolean(internal.liveAgents.get(agentId)?.child.abort?.signal.aborted),
      1_000,
    );
    releaseResume();
    const result = await within(resumed, 3_000, "the stopped follow-up to finish");
    assert.ok(interrupted, "the stop request interrupted the follow-up execution");
    assert.match(String(result.content), /status:\s*stopped/i, `the follow-up reports stopped: ${result.content}`);
    const after = readRuns(folder).find((run) => run.id === agentId);
    assert.equal(after?.status, "stopped", "the terminal registration state is stopped");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("T2: a natural completion that lands before the stop request keeps its done state", async () => {
  const fx = makeControllerFixture("nexon-ma-t2b-");
  const controller = new SessionController({
    id: fx.record.id,
    cwd: fx.record.cwd,
    store: fx.store,
    provider: {
      async chat(): Promise<ModelReply> {
        return reply("idle");
      },
    },
  });
  try {
    const internal = controller as unknown as ControllerInternals;
    const id = "abcdef012345";
    writeRun(internal.subagentFolder, {
      id,
      name: "explore",
      description: "finished before the stop arrived",
      parent: null,
      pid: null,
      startedAt: 100,
      status: "done",
      endedAt: 110,
      durationMs: 10_000,
      toolCalls: 1,
      modelCalls: 1,
    });
    // The controller has not polled the finished registration yet, so it still thinks it runs.
    internal.subagents.set(id, {
      id,
      name: "explore",
      description: "finished before the stop arrived",
      startedAt: 100,
      endedAt: null,
      pid: process.pid,
      status: "running",
      startEmitted: true,
      endEmitted: false,
      stopping: false,
    });

    const stopped = await controller.stopSubagent(id);
    assert.equal(stopped.ok, false, "stopping an already finished run is not reported as stopped");
    const registration = readRuns(internal.subagentFolder).find((run) => run.id === id);
    assert.equal(registration?.status, "done", "a natural completion is not rewritten to stopped");
  } finally {
    controller.close();
    fx.cleanup();
  }
});

// T3 (W1): reports that arrive while the main session is busy are all kept and later delivered,
// never dropping the oldest ones.
test("T3: 25 reports delivered while the session is busy are all kept and traceable", async () => {
  const fx = makeControllerFixture("nexon-ma-t3-");
  class BlockingProvider implements Provider {
    seen: ChatMessage[][] = [];
    private readonly open: () => void;
    private readonly gate: Promise<void>;
    constructor() {
      let release!: () => void;
      this.gate = new Promise<void>((resolve) => { release = resolve; });
      this.open = release;
    }
    release(): void { this.open(); }
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
      this.seen.push(structuredClone(messages));
      if (this.seen.length === 1) await this.gate;
      return reply(`ack ${this.seen.length}`);
    }
  }
  const provider = new BlockingProvider();
  const controller = new SessionController({
    id: fx.record.id,
    cwd: fx.record.cwd,
    store: fx.store,
    provider,
  });
  const events: UiEvent[] = [];
  controller.subscribe((event) => { events.push(event); });
  try {
    assert.equal(controller.send("first").result, "sent");
    await until(() => provider.seen.length === 1, "the first model call to block");
    const internal = controller as unknown as ControllerInternals;
    const callback = (internal.agent as unknown as AgentInternals).onBackgroundAgentDone;
    assert.ok(callback, "the controller wires onBackgroundAgentDone");

    const tokens: string[] = [];
    for (let i = 1; i <= 25; i += 1) {
      const token = `REPORT-TOKEN-${String(i).padStart(2, "0")}`;
      tokens.push(token);
      const agentId = `0000000000${String(i).padStart(2, "0")}`;
      callback(`[Subagent hand-back] status: done\n  ${token}`, { agentId, status: "done" });
    }

    provider.release();
    await waitFor(() => {
      const all = provider.seen.map((messages) => messagesText(messages)).join("\n");
      return tokens.every((token) => all.includes(token));
    }, 3_000);
    const all = provider.seen.map((messages) => messagesText(messages)).join("\n");
    const missing = tokens.filter((token) => !all.includes(token));
    assert.deepEqual(missing, [], `missing ${missing.length} report(s) delivered while busy: ${missing.join(", ")}`);
    assert.ok(events.some((event) => event.type === "idle"), "the busy turn ended");
  } finally {
    controller.close();
    fx.cleanup();
  }
});

// T5 (W1): clearing a conversation invalidates old sub-agent handles and removes registrations.
test("T5: clearing a conversation leaves no live sub-agent handle to continue or stop", async () => {
  const fx = makeControllerFixture("nexon-ma-t5-");
  let releaseChild!: () => void;
  const childGate = new Promise<void>((resolve) => { releaseChild = resolve; });
  let childCalls = 0;
  let parentCalls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
      const text = messagesText(messages);
      if (text.includes("child work task")) {
        childCalls += 1;
        if (childCalls === 1) await childGate;
        return reply("child done");
      }
      parentCalls += 1;
      if (parentCalls === 1) {
        return toolCall("ag-1", "agent", {
          description: "background child",
          prompt: "child work task",
          subagent_type: "general-purpose",
          run_in_background: true,
        });
      }
      return reply("parent done");
    },
  };
  const controller = new SessionController({
    id: fx.record.id,
    cwd: fx.record.cwd,
    store: fx.store,
    provider,
  });
  controller.configure("mode", "full");
  const events: UiEvent[] = [];
  controller.subscribe((event) => { events.push(event); });
  try {
    const internal = controller as unknown as ControllerInternals;
    const folder = internal.subagentFolder;
    assert.equal(controller.send("launch the child").result, "sent");
    await until(() => events.some((event) => event.type === "idle"), "the launching turn to end");
    await until(() => {
      internal.refreshSubagents();
      return readRuns(folder).some((run) => run.status === "running")
        && [...internal.subagents.values()].some((tracked) => tracked.status === "running" && tracked.startEmitted);
    }, "the controller to track the running sub-agent");

    const agentId = readRuns(folder).find((run) => run.status === "running")!.id;
    const refused = controller.resetConversation();
    assert.equal(refused.ok, false, "clearing is refused while the sub-agent is still running");
    if (!refused.ok) assert.equal(refused.reason, "background_running");

    const stopping = controller.stopSubagent(agentId);
    releaseChild();
    await within(stopping, 5_000, "the running sub-agent to stop before clearing");
    await until(() => {
      internal.refreshSubagents();
      return readRuns(folder).every((run) => run.status !== "running");
    }, "no running sub-agent registration before clearing");

    const cleared = controller.resetConversation();
    assert.equal(cleared.ok, true, "the conversation clears once no sub-agent is running");
    assert.equal(readRuns(folder).length, 0, "clearing removes the sub-agent registrations");
    assert.equal(fs.existsSync(folder), false, "clearing removes the sub-agent folder");

    const agentInternal = internal.agent as unknown as AgentInternals;
    assert.equal(agentInternal.liveAgents.has(agentId), false, "clearing drops the old live sub-agent handle");
    assert.equal(
      [...agentInternal.liveAgents.values()].filter((entry) => entry.status === "running").length,
      0,
      "no running live sub-agent handle remains after clearing",
    );

    const oldStop = await controller.stopSubagent(agentId);
    assert.equal(oldStop.ok, false, "the old agentId can no longer be stopped after clearing");

    const beforeCalls = childCalls;
    const resumed = await within(
      agentInternal.executeSendMessage({
        id: "sm-old",
        name: "send_message",
        arguments: { agentId, message: "continue after clear" },
      }),
      2_000,
      "send_message to the cleared sub-agent",
    );
    assert.match(
      String(resumed.content),
      /not run|no sub-agent/i,
      `the old handle must not be continuable after clearing: ${resumed.content}`,
    );
    assert.equal(childCalls, beforeCalls, "no model request is made for the cleared sub-agent");
  } finally {
    controller.close();
    fx.cleanup();
  }
});
