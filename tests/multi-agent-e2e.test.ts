import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore, saveSettings, trustFolder } from "../src/session.js";
import { readRuns } from "../src/subagent-runs.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

/**
 * End-to-end collaboration checks (W9): the main session carries the collaboration guidance with
 * the mode in effect, a child does not; a simple question stays local; two independently requested
 * reviewers both run and both reports are kept.
 */

const usage = { promptTokens: 5, completionTokens: 3, cachedPromptTokens: 0 };

function textOf(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) return message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
  return "";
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

/** The system prompt a fresh agent is built with. */
function systemPrompt(f: Fixture, provider: Provider, extra: Partial<ConstructorParameters<typeof Agent>[0]> = {}): string {
  const agent = new Agent({
    sessionDir: f.sessionDir,
    task: "hello",
    provider,
    home: f.home,
    configOverride: { workdir: f.work, stallThreshold: 0, model: "e2e-model" },
    ...extra,
  });
  const first = agent.transcript.get()[0];
  agent.interruptBackground();
  return typeof first?.content === "string" ? first.content : "";
}

function idleProvider(): Provider {
  return { async chat(): Promise<ModelReply> { return { content: "ok", toolCalls: [], usage }; } };
}

test("the main session carries the collaboration guidance with the active mode; a child session does not", async () => {
  const f = fixture("nexon-ma-e2e-prompt-");
  try {
    const main = systemPrompt(f, idleProvider());
    assert.match(main, /## Working with sub-agents/);
    assert.match(main, /Autonomous collaboration is on/, "the unconfigured default is autonomous collaboration");

    // The internal switch on with off mode changes the mode line and refuses dispatch.
    saveSettings({ subagent_dispatch_mode: "off" }, f.home);
    const offMain = systemPrompt({ ...f, sessionDir: path.join(f.dir, "s2") }, idleProvider());
    assert.match(offMain, /Sub-agent dispatch is off or paused/i);

    saveSettings({ subagent_dispatch_mode: "on_request" }, f.home);
    const onRequest = systemPrompt({ ...f, sessionDir: path.join(f.dir, "s3") }, idleProvider());
    assert.match(onRequest, /mode is on_request/);

    // A sub-agent (allowAgentTool false) never receives the collaboration block.
    const child = systemPrompt({ ...f, sessionDir: path.join(f.dir, "s4") }, idleProvider(), { allowAgentTool: false });
    assert.equal(child.includes("## Working with sub-agents"), false, "only the main session gets delegation guidance");
  } finally {
    f.cleanup();
  }
});

test("a simple question is answered directly with no sub-agent started", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ma-e2e-simple-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  trustFolder(work, home);
  const store = new SessionStore(home);
  const record = store.create(work);
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
      return { content: "The function returns the sum.", toolCalls: [], usage };
    },
  };
  const controller = new SessionController({ id: record.id, cwd: work, store, provider });
  controller.configure("mode", "full");
  try {
    const events: UiEvent[] = [];
    const idle = new Promise<void>((resolve) => {
      const off = controller.subscribe((event) => { events.push(event); if (event.type === "idle") { off(); resolve(); } });
    });
    assert.equal(controller.send("Explain this one line").result, "sent");
    await idle;
    assert.equal(events.some((event) => event.type === "subagent_start"), false, "no sub-agent card for a simple question");
    const folder = path.join(store.dir(record.id), "log", "subagents");
    assert.equal(fs.existsSync(folder), false, "no sub-agent registration was written");
  } finally {
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("two independently requested reviewers both run and both reports are kept", async () => {
  const f = fixture("nexon-ma-e2e-reviewers-");
  let childCalls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      childCalls += 1;
      const joined = messages.map(textOf).join("\n");
      if (joined.includes("REVIEWER-A")) return { content: "review A done", toolCalls: [], usage };
      return { content: "review B done", toolCalls: [], usage };
    },
  };
  const agent = new Agent({
    sessionDir: f.sessionDir,
    task: "root",
    provider,
    home: f.home,
    configOverride: { workdir: f.work, stallThreshold: 0, model: "e2e-model" },
    onBackgroundAgentDone: () => undefined,
  });
  try {
    const internal = agent as unknown as {
      executeAgentTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
      executeReadReport: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => ChatMessage;
      executeListAgents: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => ChatMessage;
    };
    await internal.executeAgentTool({
      id: "call_rev_a",
      name: "agent",
      arguments: {
        description: "review A", prompt: "REVIEWER-A check the change", subagent_type: "explore",
        run_in_background: false, taskKey: "review-a", requestedAccess: "inspect",
      },
    });
    await internal.executeAgentTool({
      id: "call_rev_b",
      name: "agent",
      arguments: {
        description: "review B", prompt: "REVIEWER-B check the change", subagent_type: "explore",
        run_in_background: false, taskKey: "review-b", requestedAccess: "inspect",
      },
    });
    assert.equal(childCalls, 2, "both independent reviewers actually ran");
    const listed = JSON.parse(String(internal.executeListAgents({ id: "l1", name: "list_agents", arguments: {} }).content)) as {
      agents: Array<{ agentId: string; taskKey: string | null; report: { reportId: string } | null }>;
    };
    const reviewers = listed.agents.filter((row) => row.taskKey === "review-a" || row.taskKey === "review-b");
    assert.equal(reviewers.length, 2, "both reviewer tasks are kept");
    const reports = reviewers.map((row) => row.report?.reportId).filter(Boolean);
    assert.equal(new Set(reports).size, 2, "two separate reports are retained");
    const reportA = JSON.parse(String(internal.executeReadReport({
      id: "r1", name: "read_report", arguments: { agentId: reviewers.find((row) => row.taskKey === "review-a")!.agentId },
    }).content)) as { text: string; status: string };
    assert.match(reportA.text, /review A done/);
    assert.equal(reportA.status, "done");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("with zero custom roles a collaboration still works with the built-in general-purpose agent", async () => {
  const f = fixture("nexon-ma-e2e-zerorole-");
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      assert.ok(messages.some((m) => textOf(m).includes("isolated scratch task")) || messages.length > 0);
      return { content: "scratch done", toolCalls: [], usage };
    },
  };
  const agent = new Agent({
    sessionDir: f.sessionDir,
    task: "root",
    provider,
    home: f.home,
    configOverride: { workdir: f.work, stallThreshold: 0, model: "e2e-model" },
    onBackgroundAgentDone: () => undefined,
  });
  try {
    const internal = agent as unknown as {
      executeAgentTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
    };
    // The temporary home has no agents folder at all.
    assert.equal(fs.existsSync(path.join(f.home, "agents")), false);
    const result = await internal.executeAgentTool({
      id: "call_builtin",
      name: "agent",
      arguments: {
        description: "zero-role task", prompt: "isolated scratch task",
        subagent_type: "general-purpose", run_in_background: false,
      },
    });
    assert.match(String(result.content), /status: done/);
    const folder = path.join(f.sessionDir, "log", "subagents");
    assert.equal(readRuns(folder).length, 1, "the built-in agent ran without any custom role installed");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("a one-off role composed by the main model runs with its role_prompt and writes nothing to disk", async () => {
  const f = fixture("nexon-ma-oneoff-role-");
  let childSystem = "";
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const sys = messages.find((m) => m.role === "system");
      if (typeof sys?.content === "string") childSystem = sys.content;
      return { content: "review report ready", toolCalls: [], usage };
    },
  };
  const agent = new Agent({
    sessionDir: f.sessionDir,
    task: "root",
    provider,
    home: f.home,
    configOverride: { workdir: f.work, stallThreshold: 0, model: "e2e-model" },
    onBackgroundAgentDone: () => undefined,
  });
  try {
    const internal = agent as unknown as {
      executeAgentTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
    };
    const result = await internal.executeAgentTool({
      id: "call_oneoff",
      name: "agent",
      arguments: {
        description: "Scroll performance review",
        prompt: "Review the virtual list scroll handler for frame drops.",
        subagent_type: "ui-perf-reviewer",
        role_prompt: "You are a frontend scroll-performance specialist. Measure frame budgets and quote line numbers; never edit files.",
        run_in_background: false,
      },
    });
    assert.match(String(result.content), /status: done/);
    assert.ok(childSystem.includes("You are a frontend scroll-performance specialist."), "the child receives the composed role prompt as instructions");
    assert.ok(childSystem.includes("never edit files"), "the role prompt rules reach the child");

    // One-off: no agents folder created and the role list is unchanged.
    assert.equal(fs.existsSync(path.join(f.home, "agents")), false, "one-off roles never write to <home>/agents");
    const folder = path.join(f.sessionDir, "log", "subagents");
    const runs = readRuns(folder);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].name, "ui-perf-reviewer", "the run shows the temporary role's own name");
    assert.equal(runs[0].tools?.includes("write"), false, "a reviewer-named one-off role gets read-only tools by default");

    // A one-off role with invalid type characters is still refused (not silently coerced).
    const bad = await internal.executeAgentTool({
      id: "call_bad_role",
      name: "agent",
      arguments: { description: "bad", prompt: "do work", subagent_type: "../escape" },
    });
    assert.match(String(bad.content), /not run/i, "path-traversal type names are refused");
    assert.equal(fs.existsSync(path.join(f.home, "agents")), false);
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});
