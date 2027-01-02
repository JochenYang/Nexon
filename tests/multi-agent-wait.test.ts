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
 * Control tools (W8): list_agents, wait_agents, stop_agent and read_report read and control
 * runs of this conversation without starting one; stale runIds are refused; reports are paged
 * and marked stale when a newer task revision exists.
 */

const usage = { promptTokens: 100, completionTokens: 20, cachedPromptTokens: 0 };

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

interface Internals {
  executeAgentTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  executeSendMessage: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  executeListAgents: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => ChatMessage;
  executeWaitAgents: (tc: { id: string; name: string; arguments: Record<string, unknown> }, signal?: AbortSignal) => Promise<ChatMessage>;
  executeStopAgent: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  executeReadReport: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => ChatMessage;
  liveAgents: Map<string, { status: string; child: Agent }>;
}

function rootAgent(f: Fixture, provider: Provider): Agent {
  return new Agent({
    sessionDir: f.sessionDir,
    task: "root task",
    provider,
    home: f.home,
    configOverride: { workdir: f.work, stallThreshold: 0, model: "wait-model" },
    onBackgroundAgentDone: () => undefined,
  });
}

function parse(content: string): Record<string, unknown> {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  assert.ok(start >= 0 && end > start, `expected JSON: ${content}`);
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

test("list_agents and read_report show status, report text, paging and acceptance without re-running the agent", async () => {
  const f = fixture("nexon-ma-wait-report-");
  let calls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      return { content: `REPORT-BODY ${"x".repeat(200)}`, toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as Internals;
    const launched = await internal.executeAgentTool({
      id: "call_report",
      name: "agent",
      arguments: {
        description: "report task", prompt: "produce a report", subagent_type: "explore",
        run_in_background: true, acceptance: ["name the file", "give one line"],
      },
    });
    const idMatch = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content));
    assert.ok(idMatch);
    const agentId = idMatch[1];
    await until(() => readRuns(path.join(f.sessionDir, "log", "subagents")).find((r) => r.id === agentId)?.status === "done", "the child to finish");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const callsBefore = calls;

    const listed = parse(String(internal.executeListAgents({ id: "list_1", name: "list_agents", arguments: {} }).content));
    const rows = listed.agents as Array<Record<string, unknown>>;
    const row = rows.find((entry) => entry.agentId === agentId);
    assert.ok(row, "list_agents names the agent");
    assert.equal(row.status, "done");
    assert.ok(row.runId);
    const reportInfo = row.report as Record<string, unknown>;
    assert.ok(reportInfo?.reportId, "list_agents carries the report id");

    const first = parse(String(internal.executeReadReport({
      id: "read_1", name: "read_report", arguments: { agentId, limit: 30 },
    }).content));
    assert.equal(first.found, true);
    assert.equal(first.agentId, agentId);
    assert.equal((first.text as string).length, 30);
    assert.equal(first.total_chars, 212);
    assert.ok(typeof first.next_offset === "number");
    assert.deepEqual(first.acceptance, ["name the file", "give one line"]);
    assert.equal(first.stale, false);

    const second = parse(String(internal.executeReadReport({
      id: "read_2", name: "read_report", arguments: { agentId, offset: first.next_offset, limit: 500 },
    }).content));
    assert.equal(second.found, true);
    assert.equal(second.stale, false);
    assert.equal(calls, callsBefore, "reading the report made no model request");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("wait_agents waits for terminal state, wakes when a run finishes during the wait, and times out without changing the run", async () => {
  const f = fixture("nexon-ma-wait-wait-");
  const gate = deferred();
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      await gate.promise;
      return { content: "finished after wait", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as Internals;
    const launched = await internal.executeAgentTool({
      id: "call_wait",
      name: "agent",
      arguments: { description: "wait task", prompt: "do the wait task", subagent_type: "explore", run_in_background: true },
    });
    const agentId = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content))![1];

    // A short timeout ends only the wait; the run is still running.
    const timed = parse(String((await internal.executeWaitAgents({
      id: "w1", name: "wait_agents", arguments: { agentIds: [agentId], mode: "all", timeout_s: 1 },
    })).content));
    assert.equal(timed.timed_out, true);
    assert.equal((timed.running as unknown[]).length, 1);
    assert.equal(readRuns(path.join(f.sessionDir, "log", "subagents")).find((r) => r.id === agentId)?.status, "running",
      "a wait timeout changes nothing about the run");

    // A long wait wakes when the run finishes.
    const started = Date.now();
    const waiting = internal.executeWaitAgents({ id: "w2", name: "wait_agents", arguments: { agentIds: [agentId], mode: "all", timeout_s: 10 } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    gate.release();
    const woke = parse(String((await waiting).content));
    assert.equal(woke.timed_out, false);
    assert.equal((woke.completed as Array<{ agentId: string }>).some((row) => row.agentId === agentId), true);
    assert.ok(Date.now() - started < 8_000, "the wait woke when the run ended, not at the timeout");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("stop_agent refuses a stale runId, stops the current run, and confirms the terminal state", async () => {
  const f = fixture("nexon-ma-wait-stop-");
  const gate = deferred();
  let calls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      await gate.promise;
      return { content: "late result", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as Internals;
    const launched = await internal.executeAgentTool({
      id: "call_stop",
      name: "agent",
      arguments: { description: "stop task", prompt: "do the stop task", subagent_type: "explore", run_in_background: true },
    });
    const agentId = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content))![1];
    const folder = path.join(f.sessionDir, "log", "subagents");
    await until(() => calls === 1, "the child's first model request");
    const runId = readRuns(folder).find((r) => r.id === agentId)?.runId ?? "";
    assert.ok(runId);

    const stale = parse(String((await internal.executeStopAgent({
      id: "stop_stale", name: "stop_agent", arguments: { agentId, runId: "run_000000000000" },
    })).content));
    assert.equal(stale.reason, "stale_run");
    assert.equal(readRuns(folder).find((r) => r.id === agentId)?.status, "running", "a stale stop leaves the run alone");

    // Release after the stop request so the cooperative interrupt settles.
    const stopping = internal.executeStopAgent({ id: "stop_ok", name: "stop_agent", arguments: { agentId, runId } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    gate.release();
    const stopped = parse(String((await stopping).content));
    assert.equal(stopped.confirmed, true);
    assert.equal(stopped.status, "stopped");
    assert.equal(readRuns(folder).find((r) => r.id === agentId)?.status, "stopped");

    const listed = parse(String(internal.executeListAgents({ id: "list_after", name: "list_agents", arguments: { status: "stopped" } }).content));
    assert.equal((listed.agents as Array<{ agentId: string }>).some((row) => row.agentId === agentId), true);
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("a report is marked stale after a newer revision and the agent tool validates its new contract fields", async () => {
  const f = fixture("nexon-ma-wait-stale-");
  const gate = deferred();
  const gate2 = deferred();
  let calls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) {
        await gate.promise;
        return { content: "first report", toolCalls: [], usage };
      }
      await gate2.promise;
      return { content: "second report", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as Internals;
    const invalidAccess = await internal.executeAgentTool({
      id: "call_bad_access",
      name: "agent",
      arguments: { description: "bad", prompt: "task", subagent_type: "explore", requestedAccess: "root" },
    });
    assert.match(String(invalidAccess.content), /requestedAccess must be/i);
    const invalidDeps = await internal.executeAgentTool({
      id: "call_bad_deps",
      name: "agent",
      arguments: { description: "bad", prompt: "task", subagent_type: "explore", dependsOn: "tk-one" },
    });
    assert.match(String(invalidDeps.content), /dependsOn must be a list/i);

    const launched = await internal.executeAgentTool({
      id: "call_stale",
      name: "agent",
      arguments: { description: "stale task", prompt: "do it", subagent_type: "explore", run_in_background: true, acceptance: ["prove it"] },
    });
    const agentId = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content))![1];
    gate.release();
    const folder = path.join(f.sessionDir, "log", "subagents");
    await until(() => readRuns(folder).find((r) => r.id === agentId)?.status === "done", "the first run");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const fresh = parse(String(internal.executeReadReport({ id: "read_fresh", name: "read_report", arguments: { agentId } }).content));
    assert.equal(fresh.stale, false);

    // A new message bumps the task revision while its run is still going: the earlier report is
    // now stale for the newer request.
    const continuing = internal.executeSendMessage({
      id: "sm_rev", name: "send_message", arguments: { agentId, message: "one more thing" },
    });
    await until(() => calls >= 2, "the continuation to ask the model");
    const stale = parse(String(internal.executeReadReport({ id: "read_stale", name: "read_report", arguments: { agentId } }).content));
    assert.equal(stale.stale, true);
    assert.match(String(stale.stale_reason ?? ""), /revision/i);
    gate2.release();
    await continuing;
    const refreshed = parse(String(internal.executeReadReport({ id: "read_new", name: "read_report", arguments: { agentId } }).content));
    assert.equal(refreshed.stale, false, "the new report answers the latest revision");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});
