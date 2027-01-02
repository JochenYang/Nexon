import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Agent } from "../src/agent.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { readRuns, stopPath, writeRun, type SubagentRun } from "../src/subagent-runs.js";
import { reduceEvent, type Item } from "../desktop/renderer/src/lib/thread-items.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

class IdleProvider implements Provider {
  async chat(_messages: ChatMessage[]): Promise<ModelReply> {
    return { content: "ok", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
  }
}

function makeFixture(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });
  trustFolder(cwd, home);
  const store = new SessionStore(home);
  return {
    dir,
    home,
    cwd,
    store,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

type ControllerInternals = {
  subagentFolder: string;
  liveTool: { name: string; args: unknown; callId?: string } | null;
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
  knownSubagents: Set<string>;
  subagentTimer: NodeJS.Timeout | null;
  subagentTimerMs: number | null;
  subagentGraceUntil: number;
  pendingAgentReports: string[];
  agent: Agent;
  onAgentEvent: (kind: string, data: Record<string, unknown>) => void;
  refreshSubagents: () => void;
  ensureSubagentTimer: () => void;
};

test("controller: hasActiveWork only counts running sub-agents, not retained ended entries", () => {
  const fx = makeFixture("nexon-sa-active-");
  const rec = fx.store.create(fx.cwd);
  const controller = new SessionController({ id: rec.id, cwd: rec.cwd, store: fx.store, provider: new IdleProvider() });
  try {
    const internal = controller as unknown as ControllerInternals;
    internal.subagents.set("000000000001", {
      id: "000000000001",
      name: "explore",
      description: "scan",
      startedAt: 100,
      endedAt: null,
      pid: process.pid,
      status: "running",
      startEmitted: true,
      endEmitted: false,
      stopping: false,
    });
    assert.equal(controller.hasActiveWork(), true);

    internal.subagents.get("000000000001")!.status = "done";
    internal.subagents.get("000000000001")!.endEmitted = true;
    internal.subagents.get("000000000001")!.endedAt = 110;
    assert.equal(controller.hasActiveWork(), false, "ended sub-agent retained in map must not pin session active");
  } finally {
    controller.close();
    fx.cleanup();
  }
});

test("controller: mismatched tool_end callId does not clear a newer live agent tool", () => {
  const fx = makeFixture("nexon-sa-callid-");
  const rec = fx.store.create(fx.cwd);
  const controller = new SessionController({ id: rec.id, cwd: rec.cwd, store: fx.store, provider: new IdleProvider() });
  try {
    const internal = controller as unknown as ControllerInternals;
    internal.onAgentEvent("tool_start", { name: "agent", args: { description: "second" }, callId: "call-2" });
    assert.equal(internal.liveTool?.callId, "call-2");

    internal.onAgentEvent("tool_end", { name: "agent", args: { description: "first" }, output: "late", ok: true, status: "done", callId: "call-1" });
    assert.equal(internal.liveTool?.callId, "call-2", "late event from another callId must not clear current liveTool");

    internal.onAgentEvent("tool_end", { name: "agent", args: { description: "second" }, output: "ok", ok: true, status: "launched", callId: "call-2" });
    assert.equal(internal.liveTool, null, "matching callId clears liveTool");
  } finally {
    controller.close();
    fx.cleanup();
  }
});

test("controller: refreshSubagents reopens resumed sub-agents and updates endedAt when a rerun finishes", () => {
  const fx = makeFixture("nexon-sa-resume-");
  const rec = fx.store.create(fx.cwd);
  const controller = new SessionController({ id: rec.id, cwd: rec.cwd, store: fx.store, provider: new IdleProvider() });
  try {
    const internal = controller as unknown as ControllerInternals;
    const id = "abcdef012345";
    const base: SubagentRun = {
      id,
      name: "explore",
      description: "inspect files",
      parent: null,
      pid: process.pid,
      startedAt: 100,
      status: "done",
      endedAt: 110,
      durationMs: 10_000,
      toolCalls: 2,
      modelCalls: 1,
    };
    const emitted: Array<Record<string, unknown>> = [];
    const off = controller.subscribe((ev) => emitted.push(ev));

    writeRun(internal.subagentFolder, base);
    internal.refreshSubagents();
    assert.equal(emitted.filter((ev) => ev.type === "subagent_start").length, 1);
    assert.equal(emitted.filter((ev) => ev.type === "subagent_end").length, 1);

    // Simulate send_message waking the same sub-agent back to running.
    writeRun(internal.subagentFolder, { ...base, status: "running", endedAt: null });
    internal.refreshSubagents();
    const starts = emitted.filter((ev) => ev.type === "subagent_start");
    assert.equal(starts.length, 2, "resumed run re-emits subagent_start");
    assert.equal(starts[1].resumed, true);
    assert.equal(internal.subagents.get(id)?.status, "running");
    assert.equal(internal.subagents.get(id)?.endEmitted, false);
    assert.equal(controller.hasActiveWork(), true, "resumed run marks session active again");

    // Finish the resumed run with a later endedAt.
    writeRun(internal.subagentFolder, { ...base, status: "done", endedAt: 130, durationMs: 30_000, toolCalls: 4 });
    internal.refreshSubagents();
    const ends = emitted.filter((ev) => ev.type === "subagent_end");
    assert.equal(ends.length, 2, "completed rerun emits updated subagent_end");
    assert.equal(ends[1].durationMs, 30_000);
    assert.equal(internal.subagents.get(id)?.endedAt, 130);
    assert.equal(controller.hasActiveWork(), false);

    // Polling again with the same endedAt does not duplicate subagent_end.
    internal.refreshSubagents();
    assert.equal(emitted.filter((ev) => ev.type === "subagent_end").length, 2);

    // Simulate a rerun that started and ended between two polls.
    writeRun(internal.subagentFolder, { ...base, status: "failed", endedAt: 145, durationMs: 45_000, toolCalls: 5 });
    internal.refreshSubagents();
    const finalEnds = emitted.filter((ev) => ev.type === "subagent_end");
    assert.equal(finalEnds.length, 3, "later endedAt emits new terminal status even if running state was missed");
    assert.equal(finalEnds[2].status, "failed");
    assert.equal(internal.subagents.get(id)?.endedAt, 145);
    off();
  } finally {
    controller.close();
    fx.cleanup();
  }
});

test("controller: ensureSubagentTimer upgrades from 2s to 1s when a sub-agent becomes tracked running", () => {
  const fx = makeFixture("nexon-sa-timer-");
  const rec = fx.store.create(fx.cwd);
  const controller = new SessionController({ id: rec.id, cwd: rec.cwd, store: fx.store, provider: new IdleProvider() });
  try {
    const internal = controller as unknown as ControllerInternals;
    internal.subagentGraceUntil = Date.now() + 10_000;
    internal.ensureSubagentTimer();
    assert.equal(internal.subagentTimerMs, 2_000);

    internal.subagents.set("000000000002", {
      id: "000000000002",
      name: "explore",
      description: "scan",
      startedAt: 100,
      endedAt: null,
      pid: process.pid,
      status: "running",
      startEmitted: true,
      endEmitted: false,
      stopping: false,
    });
    internal.ensureSubagentTimer();
    assert.equal(internal.subagentTimerMs, 1_000, "timer speeds up from 2s to 1s once a tracked sub-agent runs");

    internal.subagents.get("000000000002")!.endEmitted = true;
    internal.subagents.get("000000000002")!.status = "done";
    internal.subagentGraceUntil = 0;
    internal.ensureSubagentTimer();
    assert.equal(internal.subagentTimer, null);
    assert.equal(internal.subagentTimerMs, null);
  } finally {
    controller.close();
    fx.cleanup();
  }
});

test("controller: stopped background agent callback refreshes status without delivering a report turn", () => {
  const fx = makeFixture("nexon-sa-stopped-");
  const rec = fx.store.create(fx.cwd);
  const controller = new SessionController({ id: rec.id, cwd: rec.cwd, store: fx.store, provider: new IdleProvider() });
  try {
    const internal = controller as unknown as ControllerInternals;
    const id = "fedcba987654";
    internal.subagents.set(id, {
      id,
      name: "explore",
      description: "stopped task",
      startedAt: 100,
      endedAt: null,
      pid: process.pid,
      status: "running",
      startEmitted: true,
      endEmitted: false,
      stopping: false,
    });
    controller.busy = true;
    const cb = (internal.agent as unknown as {
      onBackgroundAgentDone: ((text: string, meta?: { agentId: string; status: string }) => void) | null;
    }).onBackgroundAgentDone;
    assert.ok(cb, "controller wires onBackgroundAgentDone");

    cb("[Subagent hand-back] stopped", { agentId: id, status: "stopped" });
    assert.equal(internal.pendingAgentReports.length, 0, "stopped status skips report delivery");

    internal.subagents.get(id)!.stopping = true;
    cb("[Subagent hand-back] racing", { agentId: id, status: "done" });
    assert.equal(internal.pendingAgentReports.length, 0, "stopping sub-agent skips report delivery");

    internal.subagents.get(id)!.stopping = false;
    cb("[Subagent hand-back] finished", { agentId: id, status: "done" });
    assert.equal(internal.pendingAgentReports.length, 1, "completed sub-agent delivers report");
  } finally {
    controller.busy = false;
    controller.close();
    fx.cleanup();
  }
});

test("agent: liveAgents eviction skips running entries and background completion drops orphan tool_end", async () => {
  const fx = makeFixture("nexon-sa-evict-");
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let releaseChild!: () => void;
  const childWait = new Promise<void>((resolve) => { releaseChild = resolve; });
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const text = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      if (text.includes("stop me")) {
        await childWait;
        return { content: "child stopped reply", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
      }
      return { content: "ok", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
    },
  };
  let callbackCalls = 0;
  const agent = new Agent({
    sessionDir: path.join(fx.dir, "session"),
    task: "root",
    home: fx.home,
    provider,
    onEvent: (kind, data) => events.push({ kind, data: data as Record<string, unknown> }),
    onBackgroundAgentDone: () => { callbackCalls += 1; },
  });
  try {
    const internal = agent as unknown as {
      liveAgents: Map<string, { status: string; child: { interrupt: () => void } }>;
      executeAgentTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
    };
    const noopChild = { interrupt: () => undefined };
    internal.liveAgents.set("running-keep", { status: "running", child: noopChild });
    for (let i = 0; i < 49; i += 1) {
      internal.liveAgents.set(`ended-${i}`, { status: "done", child: noopChild });
    }
    assert.equal(internal.liveAgents.size, 50);

    const folder = path.join(fx.dir, "session", "log", "subagents");
    const launched = await internal.executeAgentTool({
      id: "call_bg_1",
      name: "agent",
      arguments: { description: "bg test", prompt: "stop me", subagent_type: "explore", run_in_background: true },
    });
    assert.ok(String(launched.content).includes("Async agent launched successfully"));
    assert.ok(internal.liveAgents.has("running-keep"), "running entry is not evicted when ended entries exist");
    assert.equal(internal.liveAgents.has("ended-0"), false, "oldest ended entry is evicted instead");

    const idMatch = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content));
    assert.ok(idMatch, "receipt contains agentId");
    fs.writeFileSync(stopPath(folder, idMatch[1]), "stop\n", "utf8");
    // Wait long enough for the 250ms stop-file watcher to mark askedToStop and interrupt.
    await new Promise((resolve) => setTimeout(resolve, 400));
    releaseChild();
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.equal(callbackCalls, 0, "user-stopped background agent does not fire onBackgroundAgentDone");
    const agentToolEnds = events.filter((ev) => ev.kind === "tool_end" && ev.data.name === "agent");
    assert.equal(agentToolEnds.length, 1, "only the initial launched tool_end is emitted, no orphan late tool_end");
    assert.equal(agentToolEnds[0].data.status, "launched");
  } finally {
    agent.interruptBackground();
    fx.cleanup();
  }
});

test("ui: Checkbox matches upstream rounded square (6px) with align-top and SubagentDetailHeader isolates stop state", () => {
  const checkbox = fs.readFileSync(path.join(REPO_ROOT, "desktop/renderer/src/components/motion/checkbox.tsx"), "utf8");
  assert.match(checkbox, /"inline-flex align-top gap-3"/, "Checkbox root label uses align-top to eliminate baseline height shift");
  assert.match(checkbox, /relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm border-2/, "Checkbox uses 6px rounded-sm and relative positioning");
  assert.match(checkbox, /className="absolute inset-0 m-auto"/, "Checkbox SVG mark is stacked absolutely");

  const subagentsUi = fs.readFileSync(path.join(REPO_ROOT, "desktop/renderer/src/components/subagents.tsx"), "utf8");
  assert.match(subagentsUi, /disabled=\{ending\}/, "stop button disabled state is scoped to the selected sub-agent header");
  assert.match(subagentsUi, /t\(ending \? "stopping" : "stop"\)/, "stopping row shows stopping feedback");
  assert.match(subagentsUi, /useEffect\(\(\) => \{ setRefused\(null\); \}, \[row\.agentId\]\)/, "refusal note clears when selection changes");
  const subagentsPanel = fs.readFileSync(path.join(REPO_ROOT, "desktop/renderer/src/panels/subagents-panel.tsx"), "utf8");
  assert.match(subagentsPanel, /<SubagentDetailHeader key=\{shown\.agentId\} row=\{shown\} \/>/, "the header resets its stop state when the selected tab changes");

  const app = fs.readFileSync(path.join(REPO_ROOT, "desktop/renderer/src/lib/thread-items.ts"), "utf8");
  assert.match(app, /return foldSubagentStart\(items, nextId\("sa"\), ev, at\)/, "the thread reducer folds resumed subagent_start events in place");
  // What that line promises, checked by folding rather than by reading: a resumed run reopens the
  // row its first start made, so one agent never shows two cards.
  const items = [
    { type: "subagent_start", id: "a1b2c3d4e5f6", name: "explore", description: "first" },
    { type: "subagent_start", id: "a1b2c3d4e5f6", name: "explore", description: "resumed" },
  ].reduce((rows, event) => reduceEvent(rows, event), [] as Item[]);
  assert.equal(items.length, 1, "a resumed sub-agent does not append a second card");
  assert.equal(items[0].kind, "subagent");
  assert.equal(items[0].kind === "subagent" ? items[0].description : "", "resumed");
});

test("W12: a failed sub-agent's report frame states the run status and failure reason", async () => {
  const fx = makeFixture("nexon-sa-w12-");
  const work = path.join(fx.dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const text = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      if (text.includes("fail the task")) throw new Error("child blew up");
      if (messages.some((m) => m.role === "tool" && String(m.content).includes("[Subagent hand-back]"))) {
        return { content: "done", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
      }
      return {
        content: null,
        toolCalls: [{
          id: "a1", name: "agent",
          arguments: { description: "fail it", prompt: "fail the task", subagent_type: "general-purpose", run_in_background: false },
        }],
        usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 },
      };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(fx.dir, "session"),
    task: "root",
    home: fx.home,
    provider,
    configOverride: { workdir: work, stallThreshold: 0 },
  });
  try {
    const result = await agent.run();
    assert.equal(result.status, "done");
    const handback = agent.transcript.get().find((m) => m.role === "tool" && String(m.content).includes("[Subagent hand-back]"));
    assert.ok(handback, "the report came back as a tool result");
    const content = String(handback.content);
    assert.match(content, /^status: failed$/m, "the frame says the run failed");
    assert.match(content, /^run_status: error$/m, "the frame carries the child's own end status");
    assert.match(content, /^failure: .*child blew up/m, "the frame carries the failure reason");
    assert.match(content, /did NOT finish successfully/, "the model is told not to treat it as a successful result");
  } finally {
    fx.cleanup();
  }
});

test("W13: notice turns carry their own event and a busy state", async () => {
  const fx = makeFixture("nexon-sa-w13-");
  const rec = fx.store.create(fx.cwd);
  const controller = new SessionController({ id: rec.id, cwd: rec.cwd, store: fx.store, provider: new IdleProvider() });
  const events: UiEvent[] = [];
  const off = controller.subscribe((event) => events.push(event));
  try {
    const internal = controller as unknown as {
      runTurn: (text: string, parts?: undefined, names?: string[], replaces?: number, notice?: boolean, extra?: Record<string, unknown>) => Promise<void>;
    };
    await internal.runTurn("task notice", undefined, [], undefined, true, { noticeSource: "task", taskId: "task-1" });
    await internal.runTurn("", undefined, [], undefined, true, { continuation: true, noticeSource: "goal" });
    await internal.runTurn("sub-agent report", undefined, [], undefined, true, { noticeSource: "subagent" });
    const notice = (type: string) => events.find((event) => event.type === type);
    const task = notice("task_notice");
    assert.ok(task, "a background task notice uses task_notice");
    assert.equal(task.taskId, "task-1");
    assert.equal(typeof task.at, "number");
    assert.equal((task.state as Record<string, unknown>).busy, true, "task notice carries state with busy=true");
    const goal = notice("goal_notice");
    assert.ok(goal, "a goal continuation uses goal_notice");
    assert.equal(typeof goal.at, "number");
    assert.equal((goal.state as Record<string, unknown>).busy, true, "goal notice carries state with busy=true");
    const subagent = notice("subagent_notice");
    assert.ok(subagent, "a sub-agent report still uses subagent_notice");
    assert.equal((subagent.state as Record<string, unknown>).busy, true, "sub-agent notice carries state with busy=true");
    const history = controller.history();
    assert.ok(history.some((event) => event.type === "task_notice"));
    assert.ok(history.some((event) => event.type === "goal_notice"));
    assert.ok(history.some((event) => event.type === "subagent_notice"));
  } finally {
    off();
    controller.close();
    fx.cleanup();
  }
});

test("W15b: clearing a conversation removes sub-agent registrations so reopening does not resurrect cards", () => {
  const fx = makeFixture("nexon-sa-w15b-");
  const rec = fx.store.create(fx.cwd);
  const controller = new SessionController({ id: rec.id, cwd: rec.cwd, store: fx.store, provider: new IdleProvider() });
  try {
    const folder = path.join(fx.store.dir(rec.id), "log", "subagents");
    const runId = "abcdef012345";
    writeRun(folder, {
      id: runId, name: "explore", description: "old task", parent: null, pid: null,
      startedAt: 100, status: "done", endedAt: 110, durationMs: 10_000, toolCalls: 1, modelCalls: 1,
    });
    controller.recordEvent({ type: "subagent_start", id: runId, name: "explore", description: "old task", startedAt: 100, at: 100 });
    controller.recordEvent({ type: "subagent_end", id: runId, status: "done", durationMs: 10_000, toolCalls: 1, at: 110 });
    assert.ok(controller.history().some((event) => event.type === "subagent_start" && event.id === runId));
    const cleared = controller.resetConversation();
    assert.equal(cleared.ok, true);
    assert.equal(fs.existsSync(folder), false, "clearing removes the session's sub-agent registrations");
    controller.close();
    const reopened = new SessionController({ id: rec.id, cwd: rec.cwd, store: fx.store, provider: new IdleProvider() });
    try {
      const history = reopened.history();
      assert.equal(history.some((event) => event.type === "subagent_start"), false, "no old card is reconciled back after a reopen");
      assert.equal(history.some((event) => event.type === "subagent_end"), false);
    } finally {
      reopened.close();
    }
  } finally {
    fx.cleanup();
  }
});

test("W15c: send_message resumes after the tool line, with duration and call counts for this run only", async () => {
  const fx = makeFixture("nexon-sa-w15c-");
  const work = path.join(fx.dir, "work");
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, "note.txt"), "hello\n", "utf8");
  trustFolder(work, fx.home);
  const usage = { promptTokens: 5, completionTokens: 2, cachedPromptTokens: 0 };
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
      const textOf = (message: ChatMessage): string => typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content) ? message.content.map((part) => (part.type === "text" ? part.text : "")).join("") : "";
      const joined = messages.map(textOf).join("\n");
      const childTask = joined.includes("child task two") ? "child task two" : joined.includes("child task one") ? "child task one" : "";
      if (childTask) {
        const at = messages.findIndex((m) => textOf(m).includes(childTask));
        const after = messages.slice(at + 1);
        const toolCalls = after.filter((m) => m.role === "assistant" && m.tool_calls?.length).length;
        const want = childTask === "child task one" ? 1 : 2;
        if (toolCalls < want) {
          return { content: null, toolCalls: [{ id: `${childTask}-${toolCalls + 1}`, name: "read", arguments: { path: "note.txt" } }], usage };
        }
        return { content: childTask === "child task one" ? "child one done" : "child two done", toolCalls: [], usage };
      }
      const lastUser = messages.map((m, index) => (m.role === "user" && typeof m.content === "string"
        && !m.content.includes("<nexon:") && !m.content.startsWith("[nexon]") ? index : -1)).filter((index) => index >= 0).pop() ?? -1;
      const answered = messages.slice(lastUser + 1).some((m) => m.role === "tool");
      if (joined.includes("continue the agent")) {
        if (answered) return { content: "done", toolCalls: [], usage };
        const idMatch = /agentId:\s*([0-9a-f]{12})/.exec(joined);
        return {
          content: null,
          toolCalls: [{ id: "sm1", name: "send_message", arguments: { agentId: idMatch?.[1] ?? "", message: "child task two" } }],
          usage,
        };
      }
      if (answered) return { content: "done", toolCalls: [], usage };
      return {
        content: null,
        toolCalls: [{
          id: "ag1", name: "agent",
          arguments: { description: "child work", prompt: "child task one", subagent_type: "general-purpose", run_in_background: false },
        }],
        usage,
      };
    },
  };
  const rec = fx.store.create(work);
  const controller = new SessionController({ id: rec.id, cwd: work, store: fx.store, provider });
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
    const folder = path.join(fx.store.dir(rec.id), "log", "subagents");
    await turn("start the agent");
    const first = readRuns(folder)[0];
    assert.ok(first, "the first run registered");
    assert.equal(first.status, "done");
    assert.equal(first.toolCalls, 1);
    assert.equal(first.modelCalls, 2);
    await new Promise((resolve) => setTimeout(resolve, 150));

    const events = await turn("continue the agent");
    const second = readRuns(folder)[0];
    assert.ok(second);
    assert.equal(second.status, "done");
    assert.equal(second.toolCalls, 2, "tool calls count this run only, not the earlier run");
    assert.equal(second.modelCalls, 3, "model calls count this run only (two tool calls and the final reply)");
    assert.ok(second.startedAt > first.startedAt, "the registration's start time is this run's");
    assert.ok((second.durationMs ?? 0) <= Math.ceil(((second.endedAt ?? 0) - second.startedAt) * 1000) + 100,
      "durationMs describes this run's own window");
    assert.ok((second.durationMs ?? 0) < Math.round(((second.endedAt ?? 0) - first.startedAt) * 1000) - 50,
      "durationMs does not include the time before this run started");

    const history = controller.history();
    const toolAt = history.map((event, index) => (event.type === "tool" && event.name === "send_message" ? index : -1))
      .filter((index) => index >= 0).pop();
    assert.ok(toolAt !== undefined, "the send_message tool line is in the record");
    const resumedAt = history.map((event, index) => (event.type === "subagent_start" && event.resumed === true ? index : -1))
      .filter((index) => index >= 0);
    assert.equal(resumedAt.length, 1, "the resumed card reopens once");
    assert.ok(toolAt < resumedAt[0]!, "the resumed subagent_start is written after the send_message tool line");
    const ends = history.filter((event) => event.type === "subagent_end");
    assert.equal(ends.at(-1)?.toolCalls, 2, "the ending reports this run's tool calls");
    assert.ok(events.some((event) => event.type === "subagent_start" && event.resumed === true));
  } finally {
    controller.close();
    fx.cleanup();
  }
});