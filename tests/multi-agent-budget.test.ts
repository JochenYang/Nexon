import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AddressInfo } from "node:net";

import { Agent } from "../src/agent.js";
import { saveProvider } from "../src/providers/store.js";
import { saveSettings } from "../src/session.js";
import { readRuns } from "../src/subagent-runs.js";
import { SubagentScheduler } from "../src/subagent-scheduler.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

/**
 * Routing and budget (W6) + dispatch-mode gating (W5): a sub-agent's real request uses the
 * worker defaults from settings, a different model needs its own transport, the child's cost is
 * charged to the conversation once, and off / on_request refuse dispatch at every entry.
 */

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

function textOf(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) return message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
  return "";
}

interface Body {
  model?: string;
  reasoning_effort?: string;
}

async function modelServer(): Promise<{ url: string; bodies: Body[]; close: () => Promise<void> }> {
  const bodies: Body[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      let parsed: Body = {};
      try { parsed = JSON.parse(body) as Body; } catch { /* answered below */ }
      bodies.push(parsed);
      if ((parsed as { stream?: boolean }).stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "child done" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "child done" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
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

function rootAgent(f: Fixture, provider: Provider, extra: Partial<ConstructorParameters<typeof Agent>[0]> = {}): Agent {
  return new Agent({
    sessionDir: f.sessionDir,
    task: "root task",
    provider,
    home: f.home,
    configOverride: { workdir: f.work, stallThreshold: 0, model: "parent-model" },
    ...extra,
  });
}

interface AgentInternals {
  executeAgentTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  executeSendMessage: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  liveAgents: Map<string, { child: Agent }>;
}

test("a general-purpose child in-process uses worker_provider, worker_model and worker_effort from settings", async () => {
  const worker = await modelServer();
  const f = fixture("nexon-ma-budget-route-");
  const parentProvider: Provider = {
    async chat(): Promise<ModelReply> { return { content: "parent done", toolCalls: [], usage }; },
  };
  try {
    process.env.NEXON_TEST_KEY = "test-key";
    saveProvider(f.home, {
      id: "p-parent", name: "Parent", protocol: "openai-chat", apiBase: `${worker.url}/v1`,
      models: [{ id: "parent-model" }],
    });
    saveProvider(f.home, {
      id: "p-worker", name: "Worker", protocol: "openai-chat", apiBase: `${worker.url}/v1`,
      keyRef: "env:NEXON_TEST_KEY", confirmKeyRedirect: true,
      models: [{ id: "worker-model" }],
    });
    saveSettings({ worker_provider: "p-worker", worker_model: "worker-model", worker_effort: "high" }, f.home);
    const agent = rootAgent(f, parentProvider, { providerId: "p-parent" });
    try {
      const internal = agent as unknown as AgentInternals;
      const launched = await internal.executeAgentTool({
        id: "call_route_1",
        name: "agent",
        arguments: {
          description: "worker routing", prompt: "reply with done", subagent_type: "general-purpose", run_in_background: false,
        },
      });
      assert.match(String(launched.content), /status: done/i, `child should finish: ${launched.content}`);
      assert.ok(worker.bodies.length > 0, "the worker endpoint received the child's request");
      assert.equal(worker.bodies[0].model, "worker-model", "the child request names the worker model");
      assert.equal(worker.bodies[0].reasoning_effort, "high", "the child request carries the worker effort");
    } finally {
      agent.interruptBackground();
    }
  } finally {
    await worker.close();
    f.cleanup();
  }
});

test("a child on the same provider but a different model sends its own model, not the parent's", async () => {
  const server = await modelServer();
  const f = fixture("nexon-ma-budget-model-");
  const parentProvider: Provider = {
    async chat(): Promise<ModelReply> { return { content: "parent done", toolCalls: [], usage }; },
  };
  try {
    process.env.NEXON_TEST_KEY = "test-key";
    saveProvider(f.home, {
      id: "p-shared", name: "Shared", protocol: "openai-chat", apiBase: `${server.url}/v1`,
      keyRef: "env:NEXON_TEST_KEY", confirmKeyRedirect: true,
      models: [{ id: "parent-model" }, { id: "worker-model" }],
    });
    saveSettings({ worker_provider: "p-shared", worker_model: "worker-model" }, f.home);
    const agent = rootAgent(f, parentProvider, { providerId: "p-shared" });
    try {
      const internal = agent as unknown as AgentInternals;
      await internal.executeAgentTool({
        id: "call_model_1",
        name: "agent",
        arguments: {
          description: "model routing", prompt: "reply with done", subagent_type: "general-purpose", run_in_background: false,
        },
      });
      assert.ok(server.bodies.length > 0, "the shared endpoint received the child's request");
      assert.equal(server.bodies[0].model, "worker-model", "the child transport is built for its own model");
    } finally {
      agent.interruptBackground();
    }
  } finally {
    await server.close();
    f.cleanup();
  }
});

test("dispatch mode: off refuses agent and send_message, on_request needs a host signal, invalid mode fails closed", async () => {
  const f = fixture("nexon-ma-budget-mode-");
  const provider: Provider = {
    async chat(): Promise<ModelReply> { return { content: "child done", toolCalls: [], usage }; },
  };
  let n = 0;
  const make = (extra: Partial<ConstructorParameters<typeof Agent>[0]> = {}): Agent =>
    rootAgent({ ...f, sessionDir: path.join(f.dir, `sess-${(n += 1)}`) }, provider, extra);
  try {
    // No stored mode: the unconfigured default is autonomous collaboration.
    const legacy = make();
    try {
      const internal = legacy as unknown as AgentInternals;
      const launched = await internal.executeAgentTool({
        id: "call_legacy_1",
        name: "agent",
        arguments: { description: "legacy", prompt: "child task", subagent_type: "general-purpose", run_in_background: false },
      });
      assert.match(String(launched.content), /status: done/i, "the unconfigured default is autonomous collaboration");
    } finally {
      legacy.interruptBackground();
    }

    // An explicit off is the one switch: it refuses new tasks even with nothing else configured.
    saveSettings({ subagent_dispatch_mode: "off" }, f.home);
    const offSwitchOff = make();
    try {
      const internal = offSwitchOff as unknown as AgentInternals;
      const denied = await internal.executeAgentTool({
        id: "call_off_sw0",
        name: "agent",
        arguments: { description: "off", prompt: "child task", subagent_type: "general-purpose", run_in_background: false },
      });
      assert.match(String(denied.content), /not run.*off/i, "an explicit off refuses new tasks");
    } finally {
      offSwitchOff.interruptBackground();
    }
    const offAgent = make();
    try {
      const internal = offAgent as unknown as AgentInternals;
      const denied = await internal.executeAgentTool({
        id: "call_off_1",
        name: "agent",
        arguments: { description: "off", prompt: "child task", subagent_type: "general-purpose", run_in_background: false },
      });
      assert.match(String(denied.content), /not run/i);
      assert.match(String(denied.content), /off/i);
      const continued = await internal.executeSendMessage({
        id: "sm_off_1",
        name: "send_message",
        arguments: { agentId: "000000000000", message: "hello" },
      });
      assert.match(String(continued.content), /not run/i);
    } finally {
      offAgent.interruptBackground();
    }

    // on_request refuses without a host-verifiable request and allows with one.
    saveSettings({ subagent_dispatch_mode: "on_request" }, f.home);
    const noSignal = make();
    try {
      const internal = noSignal as unknown as AgentInternals;
      const denied = await internal.executeAgentTool({
        id: "call_req_1",
        name: "agent",
        arguments: { description: "on request", prompt: "child task", subagent_type: "general-purpose", run_in_background: false },
      });
      assert.match(String(denied.content), /not run/i);
      assert.match(String(denied.content), /on_request/i);
    } finally {
      noSignal.interruptBackground();
    }
    const withSignal = make({ dispatchRequested: () => true });
    try {
      const internal = withSignal as unknown as AgentInternals;
      const allowed = await internal.executeAgentTool({
        id: "call_req_2",
        name: "agent",
        arguments: { description: "on request allowed", prompt: "child task", subagent_type: "general-purpose", run_in_background: false },
      });
      assert.match(String(allowed.content), /status: done/i);
    } finally {
      withSignal.interruptBackground();
    }

    // An invalid stored value fails closed with a diagnostic.
    saveSettings({ subagent_dispatch_mode: "bogus" }, f.home);
    const invalid = make();
    try {
      const internal = invalid as unknown as AgentInternals;
      const denied = await internal.executeAgentTool({
        id: "call_invalid_1",
        name: "agent",
        arguments: { description: "invalid", prompt: "child task", subagent_type: "general-purpose", run_in_background: false },
      });
      assert.match(String(denied.content), /not run/i);
      assert.match(String(denied.content), /settings\.json|bogus/i);
    } finally {
      invalid.interruptBackground();
    }
  } finally {
    f.cleanup();
  }
});

test("a child's cost is charged to the conversation once and a continuation adds only its own delta", async () => {
  const f = fixture("nexon-ma-budget-cost-");
  let calls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      return { content: `child done ${calls}`, toolCalls: [], usage: { promptTokens: 1000, completionTokens: 500, cachedPromptTokens: 0 } };
    },
  };
  try {
    const agent = rootAgent(f, provider, { configOverride: { workdir: f.work, stallThreshold: 0, model: "parent-model", pricing: { input: 2, output: 4 } } });
    try {
      const internal = agent as unknown as AgentInternals;
      const launched = await internal.executeAgentTool({
        id: "call_cost_1",
        name: "agent",
        arguments: { description: "cost", prompt: "child task", subagent_type: "general-purpose", run_in_background: false },
      });
      const idMatch = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content));
      assert.ok(idMatch);
      const agentId = idMatch[1];
      const child = internal.liveAgents.get(agentId)?.child;
      assert.ok(child, "the child is kept for continuation");
      const firstCost = child.meta.costUsd;
      assert.ok(firstCost > 0, "the child's usage has a cost with pricing configured");
      assert.ok(Math.abs(agent.meta.costUsd - firstCost) < 1e-9, "the conversation cost includes the child's cost once");

      await internal.executeSendMessage({
        id: "sm_cost_2",
        name: "send_message",
        arguments: { agentId, message: "more work" },
      });
      const secondCost = child.meta.costUsd;
      assert.ok(secondCost > firstCost, "the continuation added usage");
      assert.ok(Math.abs(agent.meta.costUsd - secondCost) < 1e-9, "only the new delta is charged, not the earlier run again");
    } finally {
      agent.interruptBackground();
    }
  } finally {
    f.cleanup();
  }
});

test("budget: reservations stay within the conversation cap minus the review reserve, and a spent reservation is refused", async () => {
  const f = fixture("nexon-ma-budget-reserve-");
  const provider: Provider = {
    async chat(): Promise<ModelReply> { return { content: "done", toolCalls: [], usage }; },
  };
  try {
    // 10 requests total, 3 reserved for the main session: 7 are dispatchable.
    saveSettings({ subagent_budget_requests: 10 }, f.home);
    const agent = rootAgent(f, provider, { onBackgroundAgentDone: () => undefined });
    try {
      const internal = agent as unknown as AgentInternals & {
        subagentScheduler: SubagentScheduler;
      };
      const folder = path.join(f.sessionDir, "log", "subagents");
      const first = await internal.executeAgentTool({
        id: "call_b1", name: "agent",
        arguments: { description: "budget one", prompt: "task b1", subagent_type: "explore", run_in_background: true, budget: { requests: 4 } },
      });
      assert.match(String(first.content), /Async agent launched successfully/);
      const second = await internal.executeAgentTool({
        id: "call_b2", name: "agent",
        arguments: { description: "budget two", prompt: "task b2", subagent_type: "explore", run_in_background: true, budget: { requests: 4 } },
      });
      assert.match(String(second.content), /Async agent launched successfully/, "a clamped reservation is still admitted");
      const third = await internal.executeAgentTool({
        id: "call_b3", name: "agent",
        arguments: { description: "budget three", prompt: "task b3", subagent_type: "explore", run_in_background: true, budget: { requests: 1 } },
      });
      assert.match(String(third.content), /not run.*budget/i, "with no dispatchable requests left the task is refused");
      assert.equal(readRuns(folder).length, 2, "a budget-refused task leaves no registration");
      const summary = internal.subagentScheduler.budgetSummary();
      assert.ok(summary.reservedRequests <= 7, `total reserved stays within cap minus reserve: ${summary.reservedRequests}`);
      assert.equal(summary.reservedRequests, 7, "4 then 3 reserved from the 7 dispatchable requests");
      await new Promise((resolve) => setTimeout(resolve, 150));
      const settled = internal.subagentScheduler.budgetSummary();
      assert.equal(settled.reservedRequests, 0, "settled runs release their unused reservation");
    } finally {
      agent.interruptBackground();
    }
  } finally {
    f.cleanup();
  }
});

test("budget: a task stops before the model call that would exceed its grant, and settlement counts once", async () => {
  const f = fixture("nexon-ma-budget-callcap-");
  let childCalls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const joined = messages.map(textOf).join("\n");
      if (joined.includes("do the compactions")) {
        childCalls += 1;
        // Every call asks for a tool so the loop wants another model call.
        return {
          content: null, toolCalls: [{ id: `c${childCalls}`, name: "read", arguments: { path: "note.txt" } }], usage,
        };
      }
      return { content: "done", toolCalls: [], usage };
    },
  };
  try {
    const agent = rootAgent(f, provider, { onBackgroundAgentDone: () => undefined });
    try {
      const internal = agent as unknown as AgentInternals;
      const folder = path.join(f.sessionDir, "log", "subagents");
      const launched = await internal.executeAgentTool({
        id: "call_cap", name: "agent",
        arguments: {
          description: "capped task", prompt: "do the compactions", subagent_type: "explore",
          run_in_background: true, budget: { requests: 1 },
        },
      });
      const agentId = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content))![1];
      await new Promise((resolve) => setTimeout(resolve, 300));
      const run = readRuns(folder).find((row) => row.id === agentId);
      assert.ok(run, "the run registered");
      assert.equal(run.status, "failed", "the run stopped when its request grant was spent");
      assert.equal(run.modelCalls, 1, "no model call was made past the one-request grant");
      assert.equal(childCalls, 1, "the provider was asked once");
      const read = (internal as unknown as {
        executeReadReport: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => ChatMessage;
      }).executeReadReport({ id: "r_cap", name: "read_report", arguments: { agentId } });
      assert.match(String(read.content), /budget reached/i, "the report says the run stopped on its budget");
    } finally {
      agent.interruptBackground();
    }
  } finally {
    f.cleanup();
  }

  // Scheduler settlement is idempotent: a duplicate settle changes nothing.
  const scheduler = new SubagentScheduler();
  scheduler.setBudgetLimits({ requests: 10 });
  const grant = scheduler.reserveBudget("run_aaaaaaaaaaaa", { requests: 4 });
  assert.equal(grant.granted, true);
  assert.equal(grant.requests, 4);
  assert.equal(scheduler.checkBudgetCall("run_aaaaaaaaaaaa").allowed, true);
  assert.equal(scheduler.settleBudget("run_aaaaaaaaaaaa", { requests: 1, tokens: 10, costUsd: 0.1 }), true);
  assert.equal(scheduler.settleBudget("run_aaaaaaaaaaaa", { requests: 1, tokens: 10, costUsd: 0.1 }), false, "a duplicate settle is ignored");
  assert.equal(scheduler.budgetSummary().settledRequests, 1, "the settled request count changed only once");
});
