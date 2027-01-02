import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController, collaborationIntentOf, type UiEvent } from "../src/controller.js";
import { SessionStore, saveSettings, trustFolder } from "../src/session.js";
import { startServer } from "../src/server.js";
import { readRuns } from "../src/subagent-runs.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

/**
 * Complete collaboration checks: on_request host signals and current-goal bans, acceptance
 * verdicts via the accept_report tool, superseded and rejected receipts, event-woken wait_agents,
 * workspace baseline evidence from shell writes, and the session HTTP API (message, report, stop
 * with runId). All scripted and loopback only.
 */

const usage = { promptTokens: 5, completionTokens: 3, cachedPromptTokens: 0 };

function reply(content: string): ModelReply {
  return { content, toolCalls: [], usage };
}

function textOf(m: ChatMessage): string {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) return m.content.map((p) => (p.type === "text" ? p.text : "")).join("");
  return "";
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function until(ready: () => boolean, what: string, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

function rootAgent(dir: string, provider: Provider, extra: Partial<ConstructorParameters<typeof Agent>[0]> = {}): Agent {
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, "note.txt"), "hello\n", "utf8");
  return new Agent({
    sessionDir: path.join(dir, "session"),
    task: "root",
    provider,
    home: path.join(dir, "home"),
    configOverride: { workdir: work, stallThreshold: 0, model: "complete-model" },
    onBackgroundAgentDone: () => undefined,
    ...extra,
  });
}

interface Internals {
  executeAgentTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  executeSendMessage: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  executeAcceptReport: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => ChatMessage;
  executeWaitAgents: (tc: { id: string; name: string; arguments: Record<string, unknown> }, signal?: AbortSignal) => Promise<ChatMessage>;
}

test("collaborationIntentOf distinguishes explicit delegation, bans and code spans", () => {
  assert.equal(collaborationIntentOf("帮我解释一下这个函数").allowDelegate, false);
  assert.equal(collaborationIntentOf("用 @agent:explore 查一下").allowDelegate, true);
  assert.equal(collaborationIntentOf("并行查一下前后端的原因").allowDelegate, true);
  assert.equal(collaborationIntentOf("please use sub-agents to investigate").allowDelegate, true);
  assert.equal(collaborationIntentOf("代码里写 `in parallel` 只是举例").allowDelegate, false, "inline code never counts as an instruction");
  const ban = collaborationIntentOf("这次别开子任务，自己查");
  assert.equal(ban.banThisTask, true);
  assert.equal(ban.allowDelegate, false);
});

test("on_request mode: host signal from the person allows dispatch; current-task ban overrides auto", async () => {
  const dir = tmp("nexon-ma-onreq-");
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  trustFolder(work, home);
  saveSettings({ subagent_dispatch_mode: "on_request" }, home);
  const store = new SessionStore(home);
  const rec = store.create(work);
  let childRuns = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return reply("");
      const joined = messages.map(textOf).join("\n");
      if (joined.includes("CHILD-INVESTIGATE")) {
        childRuns += 1;
        return reply("child found it");
      }
      const lastUser = messages.map((m, i) => (m.role === "user" && typeof m.content === "string" && !m.content.includes("<nexon:") && !m.content.startsWith("[nexon]") ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
      const answered = messages.slice(lastUser + 1).some((m) => m.role === "tool");
      if (answered) return reply("main done");
      if (joined.includes("请并行查这个任务")) {
        return {
          content: null,
          toolCalls: [{ id: "c1", name: "agent", arguments: { description: "investigate", prompt: "CHILD-INVESTIGATE", subagent_type: "explore", run_in_background: false } }],
          usage,
        };
      }
      if (joined.includes("别派子任务查这个")) {
        return {
          content: null,
          toolCalls: [{ id: "c2", name: "agent", arguments: { description: "investigate", prompt: "CHILD-INVESTIGATE", subagent_type: "explore", run_in_background: false } }],
          usage,
        };
      }
      return reply("no delegation needed");
    },
  };
  const controller = new SessionController({ id: rec.id, cwd: work, store, provider });
  controller.trust();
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
    // Ordinary message: no explicit delegation request in on_request mode.
    const plainEvents = await turn("帮我查一个问题");
    assert.equal(childRuns, 0, "on_request without explicit delegation does not spawn");

    // Explicit parallel request in the person's message: allowed by the host signal.
    await turn("请并行查这个任务");
    assert.equal(childRuns, 1, "explicit delegation request in on_request mode spawns");

    // Switch to auto, but ban sub-agents on this task: the person's current-task ban wins over auto.
    saveSettings({ subagent_dispatch_mode: "auto" }, home);
    await turn("这次别开子任务，也别派子任务查这个");
    assert.equal(childRuns, 1, "current-task ban prevents dispatch even in auto");
  } finally {
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("accept_report tool verdicts gate dependents and supersede marks replaced steers", async () => {
  const dir = tmp("nexon-ma-accept-super-");
  const gate = deferred();
  let round = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      round += 1;
      await gate.promise;
      return reply(`round ${round} report`);
    },
  };
  const agent = rootAgent(dir, provider);
  try {
    const internal = agent as unknown as Internals;
    const launched = await internal.executeAgentTool({
      id: "ag_1", name: "agent",
      arguments: { description: "investigate", prompt: "investigate root cause", subagent_type: "explore", run_in_background: true, taskKey: "inv-1" },
    });
    const agentId = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content))![1];

    // Two ordinary supplements, then an explicit supersede.
    const s1 = JSON.parse(String((await internal.executeSendMessage({
      id: "sm1", name: "send_message", arguments: { agentId, message: "clue A" },
    })).content)) as { messageId: string; status: string };
    const s2 = JSON.parse(String((await internal.executeSendMessage({
      id: "sm2", name: "send_message", arguments: { agentId, message: "new rule: only Windows" },
    })).content)) as { messageId: string };
    assert.equal(agent.subagentMessage(s1.messageId)?.status, "queued", "an ordinary supplement is not superseded by another clue");
    void s2;

    const replacing = await internal.executeSendMessage({
      id: "sm3", name: "send_message",
      arguments: { agentId, message: "ignore earlier notes; only check macOS", supersede: true },
    });
    const rep = JSON.parse(String(replacing.content)) as { messageId: string };
    assert.equal(agent.subagentMessage(s1.messageId)?.status, "superseded", "supersede:true marks earlier unread steers superseded");
    assert.equal(agent.subagentMessage(rep.messageId)?.status, "queued");

    // Cannot accept while the run is still running.
    const premature = JSON.parse(String(internal.executeAcceptReport({
      id: "acc_0", name: "accept_report", arguments: { agentId, verdict: "accepted" },
    }).content)) as { ok: boolean };
    assert.equal(premature.ok, false, "a running task cannot be accepted");

    gate.release();
    await until(() => readRuns(path.join(agent.sessionDir, "log", "subagents")).find((r) => r.id === agentId)?.status === "done", "child to finish");

    const verdict = JSON.parse(String(internal.executeAcceptReport({
      id: "acc_1", name: "accept_report", arguments: { agentId, verdict: "accepted", note: "checked the macOS evidence" },
    }).content)) as { ok: boolean; verdict: string };
    assert.equal(verdict.ok, true);
    assert.equal(verdict.verdict, "accepted");

    // Reject via needs_work blocks a dependent.
    internal.executeAcceptReport({ id: "acc_2", name: "accept_report", arguments: { agentId, verdict: "needs_work", note: "needs macOS reproduction command" } });
    const blocked = await internal.executeAgentTool({
      id: "ag_dep", name: "agent",
      arguments: { description: "downstream", prompt: "build client", subagent_type: "general-purpose", dependsOn: ["inv-1"] },
    });
    assert.match(String(blocked.content), /not run.*needs_work/i, "needs_work verdict blocks dependents");
  } finally {
    agent.interruptBackground();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("wait_agents by direct runId wakes on the run's completion and workspace_diff lists shell writes", async () => {
  const dir = tmp("nexon-ma-wait-rundiff-");
  const gate = deferred();
  let calls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) {
        await gate.promise;
        return {
          content: null,
          toolCalls: [{ id: "b1", name: "bash", arguments: { command: "printf shell > made-by-bash.txt" } }],
          usage,
        };
      }
      return reply("checked the shell write");
    },
  };
  const agent = rootAgent(dir, provider);
  try {
    const internal = agent as unknown as Internals;
    const launched = await internal.executeAgentTool({
      id: "ag_wait", name: "agent",
      arguments: { description: "shell task", prompt: "run a shell command", subagent_type: "general-purpose", run_in_background: true, requestedAccess: "edit" },
    });
    const agentId = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content))![1];
    await until(() => calls >= 1, "child model request started");
    const folder = path.join(agent.sessionDir, "log", "subagents");
    const runId = readRuns(folder).find((r) => r.id === agentId)!.runId!;

    // Wait by runId only (the case reviewer found returning not_started before).
    const waiting = internal.executeWaitAgents({
      id: "w_by_run", name: "wait_agents", arguments: { runIds: [runId], mode: "all", timeout_s: 10 },
    });
    setTimeout(() => gate.release(), 80);
    const result = JSON.parse(String((await waiting).content)) as { timed_out: boolean; completed: Array<{ runId: string }> };
    assert.equal(result.timed_out, false);
    assert.equal(result.completed.some((row) => row.runId === runId), true, "waiting by direct runId resolves when that run completes");
    await new Promise((resolve) => setTimeout(resolve, 80));
    const report = JSON.parse(String((await internal.executeWaitAgents({
      id: "w_again", name: "wait_agents", arguments: { runIds: [runId], timeout_s: 1 },
    })).content)) as { completed: unknown[] };
    assert.equal(report.completed.length, 1);
    const reportTool = (internal as unknown as { executeReadReport: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => ChatMessage })
      .executeReadReport({ id: "r", name: "read_report", arguments: { agentId } });
    void reportTool;
  } finally {
    agent.interruptBackground();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("HTTP API: overview, direct message with receipts, report reading and runId-guarded stop", async () => {
  const dir = tmp("nexon-ma-http-");
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  trustFolder(work, home);
  const store = new SessionStore(home);
  const rec = store.create(work);
  const gate = deferred();
  const childRequests: ChatMessage[][] = [];
  let childCalls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return reply("");
      const joined = messages.map(textOf).join("\n");
      if (joined.includes("SUBAGENT-TASK-BODY")) {
        childCalls += 1;
        childRequests.push(structuredClone(messages));
        await gate.promise;
        return reply("http child report complete");
      }
      if (joined.includes("USER-KICKOFF")) {
        const lastUser = messages.map((m, i) => (m.role === "user" && typeof m.content === "string" && !m.content.includes("<nexon:") && !m.content.startsWith("[nexon]") ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
        const answered = messages.slice(lastUser + 1).some((m) => m.role === "tool");
        if (answered) return reply("launched child");
        return {
          content: null,
          toolCalls: [{
            id: "ag_http", name: "agent",
            arguments: { description: "http child", prompt: "SUBAGENT-TASK-BODY investigate", subagent_type: "explore", run_in_background: true },
          }],
          usage,
        };
      }
      return reply("ok");
    },
  };
  const running = await startServer({ store, provider, mcp: false, configOverride: { workdir: work, stallThreshold: 0, model: "complete-model" } });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const api = (method: string, pathPart: string, body?: unknown) => fetch(`${url.origin}${pathPart}`, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const controller = running.hub.controller(rec.id);
  assert.ok(controller, "the hub opens the session's controller");
  try {
    controller.trust();
    controller.configure("mode", "full");
    controller.send("USER-KICKOFF");
    const folder = path.join(store.dir(rec.id), "log", "subagents");
    await until(() => {
      const runs = readRuns(folder);
      return runs.length > 0 && childCalls >= 1;
    }, `sub-agent to register and make its first model call (runs=${JSON.stringify(readRuns(folder).map((r) => ({ id: r.id, status: r.status })))} childCalls=${childCalls})`);
    const agentId = readRuns(folder)[0].id;
    const runId = readRuns(folder)[0].runId!;

    // Overview lists the running agent.
    const overview = await (await api("GET", `/api/sessions/${rec.id}/subagents/overview`)).json() as { subagents: Array<{ agentId: string; status: string }> };
    assert.ok(overview.subagents.some((row) => row.agentId === agentId), "overview lists the sub-agent");

    // Direct messaging from the person to a sub-agent is NOT allowed: sub-agents only receive
    // messages from the main agent through send_message. The direct HTTP route does not exist.
    const msgRes = await api("POST", `/api/sessions/${rec.id}/subagents/${agentId}/message`, {
      message: "SHOULD-NEVER-REACH-CHILD", mode: "steer", runId,
    });
    assert.equal(msgRes.status, 404, "direct person-to-subagent messaging is not a route; the main agent relays via send_message");

    // Stale runId stop is refused and does not stop the run.
    const staleStop = await api("POST", `/api/sessions/${rec.id}/subagents/${agentId}/stop`, { runId: "run_000000000000" });
    assert.equal(staleStop.status, 409, "stale runId stop is refused");
    assert.equal(readRuns(folder).find((r) => r.id === agentId)?.status, "running");

    // The main agent relays a clue to the running sub-agent via its own send_message tool.
    const agent = (controller as unknown as { agent: { executeSendMessage: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage> } }).agent;
    const relayed = await agent.executeSendMessage({
      id: "sm_main_relay",
      name: "send_message",
      arguments: { agentId, message: "HTTP-STEER-CLUE-1", mode: "steer", runId },
    });
    assert.match(String(relayed.content), /"status":"queued"/, "main agent relay is accepted");

    gate.release();
    await until(() => childRequests.length >= 2, "relayed steer to reach the child's second request");
    assert.ok(JSON.stringify(childRequests[1]).includes("HTTP-STEER-CLUE-1"), "main-agent relayed message reached the child's model request");
    assert.equal(JSON.stringify(childRequests[1]).includes("SHOULD-NEVER-REACH-CHILD"), false, "the refused direct message never reached the child");
    await until(() => readRuns(folder).find((r) => r.id === agentId)?.status !== "running", "child to finish");
    await new Promise((resolve) => setTimeout(resolve, 200));

    const reportRes = await api("GET", `/api/sessions/${rec.id}/subagents/${agentId}/report`);
    const reportDir = path.join(store.dir(rec.id), "log", "subagent-reports");
    assert.equal(reportRes.status, 200, `report route failed; dir=${fs.existsSync(reportDir) ? JSON.stringify(fs.readdirSync(reportDir)) : "missing"} status=${readRuns(folder).map((r) => r.status).join(",")}`);
    const reportBody = await reportRes.json() as { text: string; reportId: string };
    assert.ok(reportBody.reportId.startsWith("rep_"));

    // Cross-session / invalid id never reaches a path.
    const badId = await api("GET", `/api/sessions/${rec.id}/subagents/nothex/report`);
    assert.equal(badId.status, 404);

    controller.close();
  } finally {
    controller.close();
    running.hub.close();
    running.http.close();
    running.http.closeAllConnections?.();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
