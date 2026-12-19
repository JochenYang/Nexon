import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Agent } from "../src/agent.js";
import { SessionController } from "../src/controller.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { stopPath, writeRun, type SubagentRun } from "../src/subagent-runs.js";
import { reduceEvent, type Item } from "../desktop/renderer/src/lib/thread-items.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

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

test("ui: Checkbox matches upstream rounded square (6px) with align-top and SubagentList isolates stop state", () => {
  const checkbox = fs.readFileSync(path.join(REPO_ROOT, "desktop/renderer/src/components/motion/checkbox.tsx"), "utf8");
  assert.match(checkbox, /"inline-flex align-top gap-3"/, "Checkbox root label uses align-top to eliminate baseline height shift");
  assert.match(checkbox, /relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm border-2/, "Checkbox uses 6px rounded-sm and relative positioning");
  assert.match(checkbox, /className="absolute inset-0 m-auto"/, "Checkbox SVG mark is stacked absolutely");

  const subagentsUi = fs.readFileSync(path.join(REPO_ROOT, "desktop/renderer/src/components/subagents.tsx"), "utf8");
  assert.match(subagentsUi, /endingIds\.has\(row\.agentId\)/, "stop button disabled state is scoped per row");
  assert.match(subagentsUi, /t\(endingIds\.has\(row\.agentId\) \? "stopping" : "stop"\)/, "stopping row shows stopping feedback");
  assert.match(subagentsUi, /useEffect\(\(\) => \{ setRefused\(null\); \}, \[selectedId\]\)/, "refusal note clears when selection changes");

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
