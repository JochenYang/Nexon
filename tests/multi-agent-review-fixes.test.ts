import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore, saveSettings, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

/**
 * Regression checks from the final review: a host delegation grant is per-turn, wait_agents on
 * several targets does not spin the event loop once one finishes, and contextPaths tightening
 * intersects with the existing scope instead of replacing it.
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

interface Internals {
  executeAgentTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  executeSendMessage: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  executeWaitAgents: (tc: { id: string; name: string; arguments: Record<string, unknown> }, signal?: AbortSignal) => Promise<ChatMessage>;
  liveAgents: Map<string, { child: Agent }>;
}

function rootAgent(f: Fixture, provider: Provider): Agent {
  return new Agent({
    sessionDir: f.sessionDir,
    task: "root task",
    provider,
    home: f.home,
    configOverride: { workdir: f.work, stallThreshold: 0, model: "review-fix-model" },
    onBackgroundAgentDone: () => undefined,
  });
}

function parse(content: string): Record<string, unknown> {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  assert.ok(start >= 0 && end > start, `expected JSON: ${content}`);
  return JSON.parse(content.slice(start, end + 1)) as Record<string, unknown>;
}

test("wait_agents all: one finished target does not starve the event loop while another runs", async () => {
  const f = fixture("nexon-ma-fix-wait-all-");
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const joined = messages.map(textOf).join("\n");
      if (joined.includes("SLOW-TARGET")) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { content: "slow done", toolCalls: [], usage };
      }
      return { content: "fast done", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as Internals;
    const one = await internal.executeAgentTool({
      id: "call_fast", name: "agent",
      arguments: { description: "fast", prompt: "FAST-TARGET", subagent_type: "explore", run_in_background: true },
    });
    const fastId = /agentId:\s*([0-9a-f]{12})/.exec(String(one.content))![1];
    const two = await internal.executeAgentTool({
      id: "call_slow", name: "agent",
      arguments: { description: "slow", prompt: "SLOW-TARGET", subagent_type: "explore", run_in_background: true },
    });
    const slowId = /agentId:\s*([0-9a-f]{12})/.exec(String(two.content))![1];
    // Let the fast target finish before waiting, so a stale resolved wake promise would spin.
    await new Promise((resolve) => setTimeout(resolve, 120));
    const started = Date.now();
    const waited = parse(String((await internal.executeWaitAgents({
      id: "w_all", name: "wait_agents", arguments: { agentIds: [fastId, slowId], mode: "all", timeout_s: 1 },
    })).content));
    assert.equal(waited.timed_out, false, "the wait completed when the slow target ended (timers still fired)");
    assert.equal((waited.completed as unknown[]).length, 2);
    assert.ok(Date.now() - started < 900, "the event loop was not starved by a reused resolved wake promise");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("contextPaths tightening intersects the existing scope and an empty list is refused", async () => {
  const f = fixture("nexon-ma-fix-paths-");
  fs.mkdirSync(path.join(f.work, "allowed"), { recursive: true });
  fs.mkdirSync(path.join(f.work, "narrow"), { recursive: true });
  const gate = deferred();
  let calls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) {
        await gate.promise;
        return { content: "first done", toolCalls: [], usage };
      }
      return { content: "second done", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as Internals;
    const launched = await internal.executeAgentTool({
      id: "call_paths", name: "agent",
      arguments: {
        description: "writer", prompt: "write later", subagent_type: "general-purpose",
        requestedAccess: "edit", run_in_background: true,
        context: { paths: ["allowed", "narrow"] },
      },
    });
    const agentId = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content))![1];
    const child = internal.liveAgents.get(agentId)!.child;
    const bad = await internal.executeSendMessage({
      id: "sm_bad_paths", name: "send_message",
      arguments: { agentId, message: "empty scope", contextPaths: [] },
    });
    assert.match(String(bad.content), /invalid-arguments|must name at least one folder/i, "an empty scope cannot widen the scope");
    await internal.executeSendMessage({
      id: "sm_narrow_paths", name: "send_message",
      arguments: { agentId, message: "only narrow now", contextPaths: ["narrow"] },
    });
    const outside = await child.executeTool({ id: "w_outside", name: "write", arguments: { path: "allowed/x.txt", content: "no" } });
    assert.match(String(outside.content), /outside this task's allowed context\.paths/i, "the original wider folder is no longer allowed");
    assert.equal(fs.existsSync(path.join(f.work, "allowed", "x.txt")), false);
    const inside = await child.executeTool({ id: "w_inside", name: "write", arguments: { path: "narrow/y.txt", content: "ok\n" } });
    assert.equal(String(inside.content).includes("outside this task's allowed context.paths"), false, "the intersected folder stays allowed");
    assert.equal(fs.readFileSync(path.join(f.work, "narrow", "y.txt"), "utf8"), "ok\n");
    gate.release();
  } finally {
    gate.release();
    agent.interruptBackground();
    f.cleanup();
  }
});

test("retracting a running writer releases its concurrency slot and workspace write lock", async () => {
  const f = fixture("nexon-ma-fix-retract-leak-");
  const gate = deferred();
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      await gate.promise;
      return { content: "done", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as Internals & {
      subagentScheduler: { runningCount: () => number; currentRun: (agentId: string) => { runId: string } | null };
    };
    const launched = await internal.executeAgentTool({
      id: "call_retract_leak", name: "agent",
      arguments: {
        description: "writer", prompt: "hold the lock", subagent_type: "general-purpose",
        requestedAccess: "edit", run_in_background: true,
      },
    });
    const agentId = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content))![1];
    const runId = internal.subagentScheduler.currentRun(agentId)?.runId;
    assert.ok(runId);
    assert.equal(internal.subagentScheduler.runningCount(), 1, "the writer holds the slot");
    agent.retractSubagent(agentId);
    assert.equal(internal.subagentScheduler.runningCount(), 1, "the slot stays held until the executor actually stops");
    assert.equal(internal.subagentScheduler.currentRun(agentId)?.runId, runId, "the run stays tracked until it settles");
    gate.release();
    for (let i = 0; i < 200 && internal.subagentScheduler.runningCount() !== 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(internal.subagentScheduler.runningCount(), 0, "the slot is released once the executor ends");
    assert.equal(internal.subagentScheduler.currentRun(agentId), null, "the retracted run is forgotten after settling");
  } finally {
    gate.release();
    agent.interruptBackground();
    f.cleanup();
  }
});

test("tightenAccess on an unrestricted installed sub-agent also removes extra tools from its allow-list", async () => {
  const f = fixture("nexon-ma-fix-tighten-null-");
  const gate = deferred();
  let calls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) {
        await gate.promise;
        return { content: "done", toolCalls: [], usage };
      }
      return { content: "done", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as Internals & {
      executeSendMessage: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
    };
    const launched = await internal.executeAgentTool({
      id: "call_tighten_null", name: "agent",
      arguments: { description: "general", prompt: "work", subagent_type: "general-purpose", run_in_background: true },
    });
    const agentId = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content))![1];
    const child = internal.liveAgents.get(agentId)!.child as unknown as { allowedTools: Set<string> | null };
    assert.equal(child.allowedTools, null, "an installed general-purpose run starts unrestricted");
    await internal.executeSendMessage({
      id: "sm_tighten_null", name: "send_message",
      arguments: { agentId, message: "only read now", tightenAccess: "inspect" },
    });
    assert.ok(child.allowedTools !== null, "tightening installs an explicit allow-list");
    assert.equal(child.allowedTools!.has("bash"), false);
    assert.equal(child.allowedTools!.has("mail"), false, "extra tools outside inspect are no longer allowed");
    const denied = await (internal.liveAgents.get(agentId)!.child as unknown as {
      executeTool: (tc: unknown) => Promise<{ content?: string }>;
    }).executeTool({ id: "call_mail", name: "mail", arguments: {} });
    assert.match(String(denied.content), /not run/i, "an extra tool cannot run after tightening");
    gate.release();
  } finally {
    gate.release();
    agent.interruptBackground();
    f.cleanup();
  }
});

test("tightenAccess on an idle sub-agent is refused instead of silently ignored", async () => {
  const f = fixture("nexon-ma-fix-tighten-idle-");
  const agent = rootAgent(f, { async chat(): Promise<ModelReply> { return { content: "done", toolCalls: [], usage }; } });
  try {
    const internal = agent as unknown as Internals & {
      executeSendMessage: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
    };
    const launched = await internal.executeAgentTool({
      id: "call_idle_tighten", name: "agent",
      arguments: {
        description: "writer", prompt: "one task", subagent_type: "general-purpose",
        requestedAccess: "edit", run_in_background: false,
      },
    });
    assert.match(String(launched.content), /status: done/);
    // Find the agentId from the registration folder through a fresh overview lookup.
    const overview = (agent as unknown as { subagentLiveOverview: () => Array<{ agentId: string }> }).subagentLiveOverview();
    const agentId = overview[0].agentId;
    const refused = await internal.executeSendMessage({
      id: "sm_idle_tighten", name: "send_message",
      arguments: { agentId, message: "only read", tightenAccess: "inspect" },
    });
    assert.match(String(refused.content), /invalid-arguments|only apply while the sub-agent is running/i);
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("accept_report works for a sub-agent started without a taskKey", async () => {
  const f = fixture("nexon-ma-fix-accept-nokey-");
  const agent = rootAgent(f, { async chat(): Promise<ModelReply> { return { content: "report ready", toolCalls: [], usage }; } });
  try {
    const internal = agent as unknown as Internals & {
      executeAcceptReport: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => ChatMessage;
      subagentLiveOverview: () => Array<Record<string, unknown>>;
    };
    await internal.executeAgentTool({
      id: "call_nokey", name: "agent",
      arguments: { description: "no key task", prompt: "do it", subagent_type: "ui-perf-reviewer", run_in_background: false },
    });
    const agentId = internal.subagentLiveOverview()[0].agentId as string;
    const verdict = JSON.parse(String(internal.executeAcceptReport({
      id: "acc_nokey", name: "accept_report", arguments: { agentId, verdict: "accepted", note: "evidence checked" },
    }).content)) as { ok: boolean; verdict: string; releases_dependents: boolean };
    assert.equal(verdict.ok, true, "a sub-agent without a taskKey can still be accepted");
    assert.equal(verdict.verdict, "accepted");
    assert.equal(verdict.releases_dependents, true);
    assert.equal(internal.subagentLiveOverview()[0].acceptance_status, "accepted");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("a low recursionMaxDepth does not block a sub-agent's ordinary bash command", async () => {
  const f = fixture("nexon-ma-fix-depth-bash-");
  let childCalls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      childCalls += 1;
      if (childCalls === 1) {
        return {
          content: null,
          toolCalls: [{ id: "d_bash", name: "bash", arguments: { command: "printf ok > depth-ok.txt" } }],
          usage,
        };
      }
      return { content: "command done", toolCalls: [], usage };
    },
  };
  const agent = new Agent({
    sessionDir: f.sessionDir,
    task: "root task",
    provider,
    home: f.home,
    configOverride: { workdir: f.work, stallThreshold: 0, model: "review-fix-model", recursionMaxDepth: 1 },
    onBackgroundAgentDone: () => undefined,
  });
  try {
    const internal = agent as unknown as Internals;
    const result = await internal.executeAgentTool({
      id: "call_depth_bash", name: "agent",
      arguments: {
        description: "run a test", prompt: "run a command", subagent_type: "general-purpose",
        requestedAccess: "edit", run_in_background: false,
      },
    });
    assert.equal(fs.existsSync(path.join(f.work, "depth-ok.txt")), true, "the sub-agent bash ran");
    assert.equal(String(result.content).includes("recursionMaxDepth"), false, "the dispatch depth guard no longer blocks ordinary commands");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("the same taskKey with a different role_prompt conflicts instead of reusing the old report", async () => {
  const f = fixture("nexon-ma-fix-taskkey-role-");
  const agent = rootAgent(f, { async chat(): Promise<ModelReply> { return { content: "role report", toolCalls: [], usage }; } });
  try {
    const internal = agent as unknown as Internals;
    const first = await internal.executeAgentTool({
      id: "call_role_1", name: "agent",
      arguments: {
        description: "review", prompt: "inspect the change", subagent_type: "security-reviewer",
        role_prompt: "You are a security specialist.", run_in_background: false, taskKey: "sec-review",
      },
    });
    assert.match(String(first.content), /status: done/);
    const second = await internal.executeAgentTool({
      id: "call_role_2", name: "agent",
      arguments: {
        description: "review", prompt: "inspect the change", subagent_type: "security-reviewer",
        role_prompt: "You are a performance specialist.", run_in_background: false, taskKey: "sec-review",
      },
    });
    assert.match(String(second.content), /conflict/i, "a different role_prompt under the same taskKey is refused");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("a read-only run does not claim workspace_diff ownership", async () => {
  const f = fixture("nexon-ma-fix-readonly-diff-");
  const agent = rootAgent(f, { async chat(): Promise<ModelReply> { return { content: "read done", toolCalls: [], usage }; } });
  try {
    const internal = agent as unknown as Internals;
    const result = await internal.executeAgentTool({
      id: "call_readonly_diff", name: "agent",
      arguments: {
        description: "static review", prompt: "review only", subagent_type: "ui-perf-reviewer",
        role_prompt: "You are a reviewer.", run_in_background: false,
      },
    });
    assert.match(String(result.content), /not tracked for a read-only run/);
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("sub-agents panel uses tabs and a red stop icon", () => {
  const panel = fs.readFileSync(path.join(process.cwd(), "desktop", "renderer", "src", "panels", "subagents-panel.tsx"), "utf8");
  const components = fs.readFileSync(path.join(process.cwd(), "desktop", "renderer", "src", "components", "subagents.tsx"), "utf8");
  assert.match(panel, /TabsList/, "the sub-agent list is a tab strip");
  assert.match(panel, /TabsTrigger/, "each sub-agent is a tab");
  assert.equal(panel.includes("SubagentList"), false, "the old stacked list is gone");
  assert.match(components, /Square className="size-icon-xs text-pen-pink"/, "the stop icon is red");
});

test("on_request still lets a running sub-agent receive a steer after a plain correction", async () => {
  const f = fixture("nexon-ma-fix-onrequest-steer-");
  saveSettings({ subagent_dispatch_mode: "on_request" }, f.home);
  const gate = deferred();
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      await gate.promise;
      return { content: "done", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as Internals & {
      executeSendMessage: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
      setOnRequestSignal: (value: boolean) => void;
      subagentLiveOverview: () => Array<Record<string, unknown>>;
    };
    internal.setOnRequestSignal(true);
    const launched = await internal.executeAgentTool({
      id: "call_onreq_steer", name: "agent",
      arguments: {
        description: "writer", prompt: "hold", subagent_type: "general-purpose",
        requestedAccess: "edit", run_in_background: true,
      },
    });
    const agentId = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content))![1];
    // A later plain user message clears the grant; steering the already-running child must still work.
    internal.setOnRequestSignal(false);
    const steered = await internal.executeSendMessage({
      id: "sm_onreq_steer", name: "send_message",
      arguments: { agentId, message: "only Windows, do not write", tightenAccess: "inspect" },
    });
    assert.match(String(steered.content), /"status":"queued"/, "a running steer is not blocked by on_request");
    assert.equal(internal.subagentLiveOverview().find((row) => row.agentId === agentId)?.access, "inspect");
    const queued = await internal.executeSendMessage({
      id: "sm_onreq_queue", name: "send_message",
      arguments: { agentId, message: "follow up later", mode: "queue" },
    });
    assert.match(String(queued.content), /not run/i, "a queued continuation still needs delegation authorization");
    gate.release();
  } finally {
    gate.release();
    agent.interruptBackground();
    f.cleanup();
  }
});

test("a short role_prompt is still a one-off role and defaults to read-only inspect", async () => {
  const f = fixture("nexon-ma-fix-short-roleprompt-");
  const agent = rootAgent(f, { async chat(): Promise<ModelReply> { return { content: "done", toolCalls: [], usage }; } });
  try {
    const internal = agent as unknown as Internals;
    await internal.executeAgentTool({
      id: "call_short_role", name: "agent",
      arguments: { description: "short role", prompt: "review", role_prompt: "审查", run_in_background: false },
    });
    const run = (await import("../src/subagent-runs.js")).readRuns(path.join(f.sessionDir, "log", "subagents"))
      .find((row) => row.description === "short role");
    assert.ok(run);
    const tools = run.tools ?? [];
    assert.equal(tools.includes("bash"), false, "a two-character role_prompt does not fall back to general-purpose shell tools");
    assert.equal(tools.includes("write"), false);
    assert.equal(tools.includes("read"), true);
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("on_request: an explicit delegation grant expires on the next plain user message", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ma-fix-onrequest-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  trustFolder(work, home);
  saveSettings({ subagent_dispatch_mode: "on_request" }, home);
  const store = new SessionStore(home);
  const record = store.create(work);
  let childRuns = 0;
  const reply = (content: string): ModelReply => ({ content, toolCalls: [], usage });
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return reply("");
      const joined = messages.map(textOf).join("\n");
      if (joined.includes("CHILD-ONREQUEST")) {
        childRuns += 1;
        return reply("child done");
      }
      const lastUser = messages.map((m, i) => (m.role === "user" && typeof m.content === "string" && !m.content.includes("<nexon:") && !m.content.startsWith("[nexon]") ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
      if (messages.slice(lastUser + 1).some((m) => m.role === "tool")) return reply("main done");
      if (joined.includes("请并行") || joined.includes("普通请求也要派")) {
        return {
          content: null,
          toolCalls: [{ id: "c_on", name: "agent", arguments: { description: "check", prompt: "CHILD-ONREQUEST", subagent_type: "explore", run_in_background: false } }],
          usage,
        };
      }
      return reply("no delegation");
    },
  };
  const controller = new SessionController({ id: record.id, cwd: work, store, provider });
  controller.configure("mode", "full");
  const turn = async (text: string): Promise<UiEvent[]> => {
    const events: UiEvent[] = [];
    const idle = new Promise<void>((resolve) => {
      const off = controller.subscribe((event) => { events.push(event); if (event.type === "idle") { off(); resolve(); } });
    });
    controller.send(text);
    await idle;
    return events;
  };
  try {
    await turn("请并行查这个任务");
    assert.equal(childRuns, 1, "explicit delegation request spawns under on_request");
    await turn("普通请求也要派这个");
    assert.equal(childRuns, 1, "the earlier grant does not authorize a later plain message");
  } finally {
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
