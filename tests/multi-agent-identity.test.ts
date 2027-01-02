import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { readRuns } from "../src/subagent-runs.js";
import { SubagentScheduler } from "../src/subagent-scheduler.js";
import type { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

/**
 * Run identity and ownership: every execution of a sub-agent gets its own runId under the same
 * agentId; the scheduler is the only terminal authority; a stale runId cannot stop a newer run;
 * and clearing a conversation drops its handles.
 */

const usage = { promptTokens: 5, completionTokens: 2, cachedPromptTokens: 0 };

function textOf(message: ChatMessage): string {
  return typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content) ? message.content.map((part) => (part.type === "text" ? part.text : "")).join("") : "";
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

interface Fixture {
  dir: string;
  home: string;
  work: string;
  store: SessionStore;
  cleanup: () => void;
}

function fixture(): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ma-identity-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, "note.txt"), "hello\n", "utf8");
  trustFolder(work, home);
  return {
    dir, home, work, store: new SessionStore(home),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

/** A provider where the child waits on a gate per task and the root drives agent/send_message. */
function scriptedProvider(gates: { one: { promise: Promise<void> }; two: { promise: Promise<void> } }): Provider {
  return {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
      const joined = messages.map(textOf).join("\n");
      if (joined.includes("child task two")) {
        await gates.two.promise;
        return { content: "child two done", toolCalls: [], usage };
      }
      if (joined.includes("child task one")) {
        await gates.one.promise;
        return { content: "child one done", toolCalls: [], usage };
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
}

async function waitFor<T>(probe: () => T | null | undefined | false, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function startTurn(controller: SessionController, text: string): Promise<UiEvent[]> {
  const events: UiEvent[] = [];
  const idle = new Promise<void>((resolve) => {
    const off = controller.subscribe((event) => { events.push(event); if (event.type === "idle") { off(); resolve(); } });
  });
  assert.equal(controller.send(text).result, "sent");
  return idle.then(() => events);
}

test("scheduler: the first terminal state wins and a late stop cannot relabel it", () => {
  const scheduler = new SubagentScheduler();
  let interrupted = 0;
  scheduler.register("abcdef012345", "run_111111111111", () => { interrupted += 1; });
  assert.equal(scheduler.settle("run_111111111111", "done"), true);
  assert.equal(scheduler.stop("run_111111111111"), false, "a settled run is not stopped again");
  assert.equal(interrupted, 0);
  assert.equal(scheduler.settle("run_111111111111", "stopped"), false, "a second terminal state is refused");
  assert.equal(scheduler.statusOf("run_111111111111"), "done");
  assert.equal(scheduler.currentRun("abcdef012345"), null, "a settled run is no longer current");
});

test("each execution gets a new runId under the same agentId, and a stale runId cannot stop the newer run", async () => {
  const fx = fixture();
  const gateOne = deferred();
  const gateTwo = deferred();
  const gates = { one: gateOne, two: gateTwo };
  const rec = fx.store.create(fx.work);
  const controller = new SessionController({
    id: rec.id, cwd: fx.work, store: fx.store, provider: scriptedProvider(gates),
  });
  controller.configure("mode", "full");
  const folder = path.join(fx.store.dir(rec.id), "log", "subagents");
  try {
    const firstTurn = startTurn(controller, "start the agent");
    const firstRunning = await waitFor(() => {
      const run = readRuns(folder).find((row) => row.status === "running");
      return run && run.runId ? run : null;
    });
    assert.match(firstRunning.id, /^[0-9a-f]{12}$/, "agentId keeps the 12-hex shape");
    assert.match(firstRunning.runId ?? "", /^run_[0-9a-f]{12}$/, "the first run carries a runId");
    assert.match(firstRunning.hostId ?? "", /^[0-9a-f]{16}$/, "the registration carries its host");
    gateOne.release();
    await firstTurn;
    const runOne = readRuns(folder).find((row) => row.id === firstRunning.id);
    assert.equal(runOne?.status, "done");
    const runIdOne = runOne?.runId ?? "";

    await new Promise((resolve) => setTimeout(resolve, 150));
    const secondTurn = startTurn(controller, "continue the agent");
    const secondRunning = await waitFor(() => {
      const run = readRuns(folder).find((row) => row.id === firstRunning.id && row.status === "running");
      return run && run.runId && run.runId !== runIdOne ? run : null;
    });
    assert.equal(secondRunning.id, firstRunning.id, "the agentId stays the same across runs");
    assert.notEqual(secondRunning.runId, runIdOne, "a continuation has its own runId");

    const agent = (controller as unknown as { agent: Agent }).agent;
    assert.equal(agent.stopManagedSubagent(runIdOne), false, "a stale runId cannot stop the newer run");
    assert.equal(readRuns(folder).find((row) => row.id === firstRunning.id)?.status, "running");
    assert.equal(agent.stopManagedSubagent(secondRunning.runId ?? ""), true, "the current runId stops the running execution");
    // The interrupt is cooperative: the blocked model call settles after the gate is released.
    gateTwo.release();
    const stopped = await waitFor(() => {
      const run = readRuns(folder).find((row) => row.id === firstRunning.id);
      return run?.status === "stopped" ? run : null;
    });
    assert.equal(stopped.runId, secondRunning.runId, "the terminal record keeps the runId it stopped");
    await secondTurn;
    assert.equal(readRuns(folder).find((row) => row.id === firstRunning.id)?.status, "stopped",
      "the stopped terminal state is not relabelled by the late result");
    assert.equal(agent.stopManagedSubagent(secondRunning.runId ?? ""), false, "a settled run cannot be stopped again");
  } finally {
    controller.close();
    fx.cleanup();
  }
});

test("clearing the conversation drops sub-agent handles and a cleared run writes nothing back", async () => {
  const fx = fixture();
  const gateOne = deferred();
  const gateTwo = deferred();
  const gates = { one: gateOne, two: gateTwo };
  const rec = fx.store.create(fx.work);
  const controller = new SessionController({
    id: rec.id, cwd: fx.work, store: fx.store, provider: scriptedProvider(gates),
  });
  controller.configure("mode", "full");
  const folder = path.join(fx.store.dir(rec.id), "log", "subagents");
  try {
    const agent = (controller as unknown as { agent: Agent }).agent;
    const firstTurn = startTurn(controller, "start the agent");
    const running = await waitFor(() => {
      const run = readRuns(folder).find((row) => row.status === "running");
      return run && run.runId ? run : null;
    });
    assert.ok(agent.currentManagedRun(running.id), "the run is managed before the stop");
    // A running conversation cannot be cleared; the run is stopped first, the way a person does.
    const refused = controller.resetConversation();
    assert.equal(refused.ok, false);
    assert.equal(agent.stopManagedSubagent(running.runId ?? ""), true);
    gateOne.release();
    await waitFor(() => readRuns(folder).find((row) => row.id === running.id && row.status === "stopped"));
    await firstTurn;

    const cleared = controller.resetConversation();
    assert.equal(cleared.ok, true);
    assert.equal(agent.currentManagedRun(running.id), null, "no managed handle survives the clear");
    assert.equal(agent.stopManagedSubagent(running.runId ?? ""), false, "an old runId cannot stop anything after the clear");
    assert.equal(fs.existsSync(folder), false, "clearing removes the session's sub-agent folder");

    // A run still going when the handles are dropped ends without writing a registration back.
    gates.one = deferred();
    const secondTurn = startTurn(controller, "start the agent");
    secondTurn.catch(() => undefined);
    const second = await waitFor(() => {
      const run = readRuns(folder).find((row) => row.status === "running");
      return run && run.runId ? run : null;
    });
    agent.clearSubagents();
    assert.equal(agent.currentManagedRun(second.id), null, "the handle is gone");
    assert.equal(agent.stopManagedSubagent(second.runId ?? ""), false, "the old runId is inert");
    // The controller removes the folder right after dropping the handles; a cleared run must not
    // recreate it when its interrupted execution settles.
    fs.rmSync(folder, { recursive: true, force: true });
    gates.one.release();
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(readRuns(folder).some((row) => row.id === second.id), false,
      "a run cleared from its host writes no registration back");
  } finally {
    controller.close();
    fx.cleanup();
  }
});
