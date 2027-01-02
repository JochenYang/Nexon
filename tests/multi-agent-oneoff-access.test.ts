import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { readRuns } from "../src/subagent-runs.js";
import { accessToolsFor } from "../src/subagents.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

/**
 * One-off temporary roles have no name-based tool heuristics: requestedAccess picks the tier
 * directly (default inspect, strict read-only); only an explicit "edit" grants write or shell
 * tools. The write lock follows the final tool set, and workspace_diff is baselined after the
 * write lock is acquired so a queued writer never inherits another writer's changes.
 */

const usage = { promptTokens: 5, completionTokens: 2, cachedPromptTokens: 0 };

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

interface AgentInternals {
  executeAgentTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
  subagentLiveOverview: () => Array<Record<string, unknown>>;
}

async function until(ready: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

function doneProvider(): Provider {
  return { async chat(): Promise<ModelReply> { return { content: "done", toolCalls: [], usage }; } };
}

function rootAgent(f: Fixture, provider: Provider, onDone?: (text: string, meta?: { agentId: string; status: string; runId?: string }) => void): Agent {
  return new Agent({
    sessionDir: f.sessionDir,
    task: "root task",
    provider,
    home: f.home,
    configOverride: { workdir: f.work, stallThreshold: 0, model: "oneoff-model" },
    onBackgroundAgentDone: onDone ?? (() => undefined),
  });
}

test("one-off role names never choose the tool tier: default is strict inspect for every name", async () => {
  const f = fixture("nexon-ma-oneoff-tier-");
  const agent = rootAgent(f, doneProvider());
  try {
    const internal = agent as unknown as AgentInternals;
    const names = ["verifier", "security-reviewer", "inspector-general", "script-smith"];
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i];
      const result = await internal.executeAgentTool({
        id: `call_${name}`,
        name: "agent",
        arguments: {
          description: `role ${name}`,
          prompt: `ONE-OFF ${name}`,
          subagent_type: name,
          role_prompt: "Work as the named specialist and report evidence.",
          run_in_background: false,
        },
      });
      assert.match(String(result.content), /status: done/);
      const run = readRuns(path.join(f.sessionDir, "log", "subagents")).find((row) => row.name === name);
      assert.ok(run, `${name} run is recorded`);
      const tools = run.tools ?? [];
      assert.deepEqual([...tools].sort(), [...accessToolsFor("inspect")].sort(), `${name} defaults to inspect tools`);
      for (const forbidden of ["bash", "code", "write", "edit"]) {
        assert.equal(tools.includes(forbidden), false, `${name} must not receive ${forbidden} without requestedAccess: "edit"`);
      }
      const overview = internal.subagentLiveOverview().find((row) => row.agentId === run.id);
      assert.equal(overview?.access, "inspect", `${name} is shown as inspect`);
    }
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("a one-off role receives write and shell tools only with an explicit edit tier", async () => {
  const f = fixture("nexon-ma-oneoff-edit-");
  const agent = rootAgent(f, doneProvider());
  try {
    const internal = agent as unknown as AgentInternals;
    const result = await internal.executeAgentTool({
      id: "call_edit",
      name: "agent",
      arguments: {
        description: "script worker",
        prompt: "ONE-OFF edit",
        subagent_type: "security-reviewer",
        role_prompt: "You are a script worker.",
        requestedAccess: "edit",
        run_in_background: false,
      },
    });
    assert.match(String(result.content), /status: done/);
    const run = readRuns(path.join(f.sessionDir, "log", "subagents")).find((row) => row.name === "security-reviewer");
    assert.ok(run);
    const tools = run.tools ?? [];
    for (const needed of ["write", "edit", "bash", "code"]) {
      assert.ok(tools.includes(needed), `edit tier grants ${needed}`);
    }
    assert.equal(tools.includes("agent"), false, "a one-off role can never delegate");
    const overview = internal.subagentLiveOverview().find((row) => row.agentId === run.id);
    assert.equal(overview?.access, "edit", "the receipt/overview reports the edit tier");
    assert.match(String(result.content), /access: edit/, "the hand-back states the effective tier");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("role_prompt without subagent_type is also a one-off role and defaults to inspect", async () => {
  const f = fixture("nexon-ma-oneoff-promptonly-");
  const agent = rootAgent(f, doneProvider());
  try {
    const internal = agent as unknown as AgentInternals;
    await internal.executeAgentTool({
      id: "call_prompt_only",
      name: "agent",
      arguments: {
        description: "prompt only", prompt: "ONE-OFF prompt-only",
        role_prompt: "You are a careful reviewer.", run_in_background: false,
      },
    });
    const readOnlyRun = readRuns(path.join(f.sessionDir, "log", "subagents")).find((row) => row.name === "general-purpose");
    assert.ok(readOnlyRun);
    assert.deepEqual([...(readOnlyRun.tools ?? [])].sort(), [...accessToolsFor("inspect")].sort());
    const overview = internal.subagentLiveOverview().find((row) => row.agentId === readOnlyRun.id);
    assert.equal(overview?.access, "inspect");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});

test("tightenAccess updates the live overview tier and registration tools", async () => {
  const f = fixture("nexon-ma-oneoff-tighten-overview-");
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) {
        await gate;
        return { content: "done", toolCalls: [], usage };
      }
      return { content: "done", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider);
  try {
    const internal = agent as unknown as AgentInternals & {
      executeSendMessage: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
    };
    const launched = await internal.executeAgentTool({
      id: "call_tighten_overview",
      name: "agent",
      arguments: {
        description: "writer", prompt: "write later", subagent_type: "general-purpose",
        requestedAccess: "edit", run_in_background: true,
      },
    });
    const agentId = /agentId:\s*([0-9a-f]{12})/.exec(String(launched.content))![1];
    assert.equal(internal.subagentLiveOverview().find((row) => row.agentId === agentId)?.access, "edit");
    await internal.executeSendMessage({
      id: "sm_tighten_overview", name: "send_message",
      arguments: { agentId, message: "only read now", tightenAccess: "inspect" },
    });
    assert.equal(internal.subagentLiveOverview().find((row) => row.agentId === agentId)?.access, "inspect", "overview reflects the tightened tier");
    const run = readRuns(path.join(f.sessionDir, "log", "subagents")).find((row) => row.id === agentId);
    assert.deepEqual([...(run?.tools ?? [])].sort(), [...accessToolsFor("inspect")].sort(), "registration tools follow the tightening");
    release();
    await until(() => calls >= 2 || readRuns(path.join(f.sessionDir, "log", "subagents")).find((row) => row.id === agentId)?.status !== "running", "run to end");
  } finally {
    release();
    agent.interruptBackground();
    f.cleanup();
  }
});

test("a queued writer's workspace_diff excludes changes made by the writer that held the lock before it", async () => {
  const f = fixture("nexon-ma-oneoff-diff-lock-");
  const reports = new Map<string, string>();
  let writerOneCalls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const joined = messages.map(textOf).join("\n");
      if (joined.includes("WRITER-ONE")) {
        writerOneCalls += 1;
        if (writerOneCalls === 1) {
          return {
            content: null,
            toolCalls: [{ id: "w1", name: "write", arguments: { path: "shared.txt", content: "one\n" } }],
            usage,
          };
        }
        return { content: "writer one done", toolCalls: [], usage };
      }
      return { content: "writer two done", toolCalls: [], usage };
    },
  };
  const agent = rootAgent(f, provider, (text, meta) => {
    if (meta?.agentId) reports.set(meta.agentId, text);
  });
  try {
    const internal = agent as unknown as AgentInternals;
    const args = { subagent_type: "general-purpose", requestedAccess: "edit", run_in_background: true };
    const one = await internal.executeAgentTool({ id: "call_writer_one", name: "agent", arguments: { ...args, description: "writer one", prompt: "WRITER-ONE change shared.txt" } });
    const oneId = /agentId:\s*([0-9a-f]{12})/.exec(String(one.content))![1];
    const two = await internal.executeAgentTool({ id: "call_writer_two", name: "agent", arguments: { ...args, description: "writer two", prompt: "WRITER-TWO read only claim" } });
    const twoId = /agentId:\s*([0-9a-f]{12})/.exec(String(two.content))![1];
    await until(() => reports.has(oneId) && reports.has(twoId), "both writers to report");
    assert.equal(fs.readFileSync(path.join(f.work, "shared.txt"), "utf8"), "one\n");
    assert.match(reports.get(oneId) ?? "", /shared\.txt/, "the first writer's report shows its own change");
    const second = reports.get(twoId) ?? "";
    assert.match(second, /<workspace_diff>none observed since the run started<\/workspace_diff>/, "the queued writer's baseline is taken after it gets the lock");
  } finally {
    agent.interruptBackground();
    f.cleanup();
  }
});
