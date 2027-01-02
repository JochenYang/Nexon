import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { readRuns } from "../src/subagent-runs.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

/**
 * Running-message delivery (W4): steer and queue receipts, delivery state, source isolation,
 * stale runId / invalid mode refusal, retried-call dedupe, and serial queued continuation.
 */

const usage = { promptTokens: 5, completionTokens: 2, cachedPromptTokens: 0 };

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
    dir,
    work,
    sessionDir: path.join(dir, "session"),
    home: path.join(dir, "home"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

interface AgentInternals {
  liveAgents: Map<string, { status: string; child: Agent }>;
  executeAgentTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  executeSendMessage: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  onBackgroundAgentDone: ((text: string, meta?: { agentId: string; status: string; runId?: string }) => void) | null;
}

function rootAgent(
  f: Fixture,
  provider: Provider,
  onBackgroundAgentDone?: (text: string, meta?: { agentId: string; status: string; runId?: string }) => void,
): Agent {
  return new Agent({
    sessionDir: f.sessionDir,
    task: "root task",
    provider,
    home: f.home,
    configOverride: { workdir: f.work, stallThreshold: 0, model: "messages-model" },
    ...(onBackgroundAgentDone ? { onBackgroundAgentDone } : {}),
  });
}

function parseReceipt(content: string): Record<string, unknown> {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  assert.ok(start >= 0 && end > start, `receipt should be JSON: ${content}`);
  return JSON.parse(content.slice(start, end + 1)) as Record<string, unknown>;
}

async function until(ready: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function startBackground(agent: Agent, folder: string, prompt: string): Promise<{ agentId: string; runId: string }> {
  const internal = agent as unknown as AgentInternals;
  const launched = await internal.executeAgentTool({
    id: `call_${Math.random().toString(36).slice(2)}`,
    name: "agent",
    arguments: { description: "investigate", prompt, subagent_type: "general-purpose", run_in_background: true },
  });
  const idMatch = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content));
  assert.ok(idMatch, `launch receipt names the agent: ${launched.content}`);
  const agentId = idMatch[1];
  await until(() => {
    const run = readRuns(folder).find((row) => row.id === agentId);
    return run?.status === "running" && Boolean(run.runId);
  }, "the sub-agent registration to appear");
  const run = readRuns(folder).find((row) => row.id === agentId);
  return { agentId, runId: run?.runId ?? "" };
}

test("steer: receipt queued, delivered once into the next request as external input, retried call reuses messageId", async () => {
  const f = fixture("nexon-ma-msg-steer-");
  const gate = deferred();
  const requests: ChatMessage[][] = [];
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      requests.push(structuredClone(messages));
      if (requests.length === 1) {
        await gate.promise;
        return toolCall("read-1", "read", { path: "note.txt" });
      }
      return reply("child finished");
    },
  };
  const agent = rootAgent(f, provider, () => undefined);
  try {
    const internal = agent as unknown as AgentInternals;
    const folder = path.join(f.sessionDir, "log", "subagents");
    const { agentId, runId } = await startBackground(agent, folder, "child investigation task");
    await until(() => requests.length === 1, "the child's first model request");

    const clue = "CLUE-STEER-9a1";
    const sent = await internal.executeSendMessage({
      id: "sm-steer-1",
      name: "send_message",
      arguments: { agentId, message: `only Windows: ${clue}`, summary: "narrow scope" },
    });
    const receipt = parseReceipt(String(sent.content));
    assert.equal(receipt.status, "queued");
    assert.equal(receipt.agentId, agentId);
    assert.equal(receipt.runId, runId, "the receipt keeps the running run's runId");
    assert.equal(typeof receipt.messageId, "string");
    assert.ok((receipt.messageId as string).length > 0);
    const record = agent.subagentMessage(receipt.messageId as string);
    assert.equal(record?.status, "queued");

    // A retried call with the same tool call id returns the same messageId and does not queue twice.
    const retried = await internal.executeSendMessage({
      id: "sm-steer-1",
      name: "send_message",
      arguments: { agentId, message: `only Windows: ${clue}`, summary: "narrow scope" },
    });
    assert.equal(parseReceipt(String(retried.content)).messageId, receipt.messageId);

    gate.release();
    await until(() => requests.length >= 2, "the child's next model request");
    await until(() => agent.subagentMessage(receipt.messageId as string)?.status === "delivered", "the delivered state");
    const next = requests[1];
    assert.equal(JSON.stringify(next).split(clue).length - 1, 1, "the clue appears once in the next request");
    const clueMessage = next.find((m) => textOf(m).includes(clue));
    assert.equal(clueMessage?.role, "tool", "a steered message enters as external input, never as the person's words");
    await until(() => readRuns(folder).find((row) => row.id === agentId)?.status === "done", "the child to finish");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("running message refuses an invalid mode and a stale runId without queueing anything", async () => {
  const f = fixture("nexon-ma-msg-refuse-");
  const gate = deferred();
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      await gate.promise;
      return reply("done");
    },
  };
  const agent = rootAgent(f, provider, () => undefined);
  try {
    const internal = agent as unknown as AgentInternals;
    const folder = path.join(f.sessionDir, "log", "subagents");
    const { agentId } = await startBackground(agent, folder, "child investigation task");

    const badMode = await internal.executeSendMessage({
      id: "sm-bad-mode",
      name: "send_message",
      arguments: { agentId, message: "hello", mode: "bogus" },
    });
    assert.match(String(badMode.content), /not run.*mode/i, "an unknown mode is refused");
    const stale = await internal.executeSendMessage({
      id: "sm-stale",
      name: "send_message",
      arguments: { agentId, message: "hello", runId: "run_000000000000" },
    });
    assert.match(String(stale.content), /stale_run/i, "a stale runId is refused");
    assert.equal(agent.subagentMessagesFor(agentId).length, 0, "refused messages leave no receipt record");
    gate.release();
    await until(() => readRuns(folder).find((row) => row.id === agentId)?.status === "done", "the child to finish");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("queue: a running sub-agent runs the queued message after its current run ends normally, new runId same agentId", async () => {
  const f = fixture("nexon-ma-msg-queue-");
  const gate = deferred();
  let active = 0;
  let maxActive = 0;
  const reports: Array<{ text: string; meta?: { agentId: string; status: string; runId?: string } }> = [];
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (messagesText(messages).includes("second task")) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return reply("second done");
        }
        await gate.promise;
        return reply("first done");
      } finally {
        active -= 1;
      }
    },
  };
  const agent = rootAgent(f, provider, (text, meta) => { reports.push({ text, meta }); });
  try {
    const internal = agent as unknown as AgentInternals;
    const folder = path.join(f.sessionDir, "log", "subagents");
    const { agentId, runId: runIdOne } = await startBackground(agent, folder, "first task");

    const queued = await internal.executeSendMessage({
      id: "sm-queue-1",
      name: "send_message",
      arguments: { agentId, message: "second task", mode: "queue" },
    });
    const receipt = parseReceipt(String(queued.content));
    assert.equal(receipt.status, "queued");
    assert.equal(receipt.mode, "queue");
    assert.equal(receipt.runId, runIdOne);

    gate.release();
    await until(() => reports.some((row) => row.meta?.runId && row.meta.runId !== runIdOne), "the queued continuation's report");
    const second = reports.find((row) => row.meta?.runId && row.meta.runId !== runIdOne);
    assert.equal(second?.meta?.agentId, agentId, "the queued continuation keeps the agentId");
    assert.match(second?.text ?? "", /second done/);
    const finalRun = readRuns(folder).find((row) => row.id === agentId);
    assert.equal(finalRun?.status, "done");
    assert.equal(finalRun?.runId, second?.meta?.runId, "the registration carries the continuation's runId");
    assert.equal(maxActive, 1, "a queued continuation never runs concurrently with the current run");
    assert.equal(agent.subagentMessage(receipt.messageId as string)?.status, "delivered");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("undelivered: a steer still waiting when the run is stopped is marked undelivered, not delivered", async () => {
  const f = fixture("nexon-ma-msg-undelivered-");
  const gate = deferred();
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      await gate.promise;
      return reply("late result");
    },
  };
  const agent = rootAgent(f, provider, () => undefined);
  try {
    const internal = agent as unknown as AgentInternals;
    const folder = path.join(f.sessionDir, "log", "subagents");
    const { agentId, runId } = await startBackground(agent, folder, "child investigation task");
    const sent = await internal.executeSendMessage({
      id: "sm-undelivered",
      name: "send_message",
      arguments: { agentId, message: "too late clue" },
    });
    const receipt = parseReceipt(String(sent.content));
    assert.equal(agent.subagentMessage(receipt.messageId as string)?.status, "queued");

    assert.equal(agent.stopManagedSubagent(runId), true);
    gate.release();
    await until(() => readRuns(folder).find((row) => row.id === agentId)?.status === "stopped", "the stopped terminal");
    const record = agent.subagentMessage(receipt.messageId as string);
    assert.equal(record?.status, "undelivered", "an unread steer is not reported as delivered");
    assert.ok(record?.reason, "undelivered carries a reason");

    // A stopped target is never resumed automatically by a later message.
    const late = await internal.executeSendMessage({
      id: "sm-after-stop",
      name: "send_message",
      arguments: { agentId, message: "please continue" },
    });
    assert.match(String(late.content), /not run/i, "a stopped sub-agent is not restarted by send_message");
    assert.match(String(late.content), /stopped/i);
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("reviewer P1-3: a steer sent after the loop settled is never left stuck in queued", async () => {
  const f = fixture("nexon-ma-msg-postsettle-");
  const hookGate = deferred();
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      return reply("early done");
    },
  };
  const agent = rootAgent(f, provider, () => undefined);
  // Only the sub-agent's stop hook waits on the gate; the root hook stays default.
  (agent as unknown as { hooks: { subagentStop?: () => Promise<void> } }).hooks.subagentStop = async () => { await hookGate.promise; };
  try {
    const internal = agent as unknown as AgentInternals & {
      subagentScheduler: { currentRun: (id: string) => { runId: string; status: string } | null };
    };
    const folder = path.join(f.sessionDir, "log", "subagents");
    const { agentId } = await startBackground(agent, folder, "child investigation task");
    await until(() => internal.subagentScheduler.currentRun(agentId)?.status !== "running", "the child loop to settle into the hook");
    // Now the message is issued while the stop hook is still pending: the loop is done, so a
    // steer must not be pushed into a finished loop.
    // Send without awaiting before the gate opens: a continuation started here would run its own
    // stop hook and wait on the same gate.
    const sentPromise = internal.executeSendMessage({
      id: "sm-post-settle",
      name: "send_message",
      arguments: { agentId, message: "late steer after loop ended", mode: "steer" },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    hookGate.release();
    const sent = await sentPromise;
    await until(() => readRuns(folder).find((row) => row.id === agentId)?.status !== "running", "the run to reach a terminal status");
    const content = String(sent.content);
    if (content.includes("messageId")) {
      const messageId = parseReceipt(content).messageId as string;
      assert.notEqual(agent.subagentMessage(messageId)?.status, "queued", "never stuck in queued");
    }
  } finally {
    hookGate.release();
    agent.interruptBackground();
    f.cleanup();
  }
});

test("steer keeps the task revision while a queued follow-up starts a new revision", async () => {
  const f = fixture("nexon-ma-msg-revision-");
  const gate = deferred();
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      await gate.promise;
      return reply("done");
    },
  };
  const agent = rootAgent(f, provider, () => undefined);
  try {
    const internal = agent as unknown as AgentInternals;
    const folder = path.join(f.sessionDir, "log", "subagents");
    const { agentId } = await startBackground(agent, folder, "child investigation task");
    const steer = await internal.executeSendMessage({
      id: "sm-rev-steer",
      name: "send_message",
      arguments: { agentId, message: "a clue" },
    });
    const steerReceipt = parseReceipt(String(steer.content));
    assert.equal(steerReceipt.mode, "steer");
    assert.equal(steerReceipt.revision, 1, "a supplement keeps the task revision");
    const queued = await internal.executeSendMessage({
      id: "sm-rev-queue",
      name: "send_message",
      arguments: { agentId, message: "next task", mode: "queue" },
    });
    const queueReceipt = parseReceipt(String(queued.content));
    assert.equal(queueReceipt.mode, "queue");
    assert.equal(queueReceipt.revision, 2, "a queued follow-up is a new task revision");
    gate.release();
    await until(() => readRuns(folder).find((row) => row.id === agentId)?.status === "done", "the run to end");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});
