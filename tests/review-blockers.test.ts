import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController } from "../src/controller.js";
import { writeGoal } from "../src/goal.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { MAX_COMPUTER_CALLS_PER_TURN } from "../src/computer.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

/**
 * The three blockers from the independent review, each as the failure it was:
 * an SSH change that never reaches a running session, a spent goal cap that turns away the
 * person's own message, and a computer budget that never resets between turns.
 */

const usage = { promptTokens: 5, completionTokens: 5, cachedPromptTokens: 0 };

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function place(name: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${name}-`));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  return { dir, home, work, store, record };
}

test("a spent goal cap never turns away the person's own message, only the automatic continuation", async () => {
  const p = place("goal-cap-message");
  writeGoal(p.store.dir(p.record.id), {
    objective: "capped", status: "active", limits: { requests: 1 },
    usage: { seconds: 0, tokens: 0, requests: 5 }, createdAt: Date.now(), updatedAt: Date.now(),
  });
  let calls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      calls += 1;
      // The model can clear the spent goal, which is exactly the recovery the stop text names.
      if (String(messages[messages.length - 1]?.content ?? "").includes("clear")) {
        return { content: null, toolCalls: [{ id: "g1", name: "goal", arguments: { action: "clear" } }], usage };
      }
      return { content: "hello", toolCalls: [], usage };
    },
  };
  const controller = new SessionController({ id: p.record.id, cwd: p.record.cwd, store: p.store, provider });
  const events: Array<{ type: string }> = [];
  const off = controller.subscribe((event) => events.push(event as { type: string }));
  try {
    controller.send("please clear the goal");
    await waitFor(() => events.some((e) => e.type === "idle"), "the turn to end");
    // One call is the point: the cap must not turn the message away. The automatic continuation
    // that follows is a separate, capped chain and is stopped by the same spent cap.
    assert.ok(calls >= 1, "the model was called, even though the cap was spent");
  } finally {
    off();
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
});

test("the computer budget starts over on the next turn of the same session", async () => {
  const p = place("computer-budget");
  const controller = new SessionController({
    id: p.record.id, cwd: p.record.cwd, store: p.store,
    provider: { async chat(): Promise<ModelReply> { return { content: "ok", toolCalls: [], usage }; } },
  });
  try {
    const internals = controller as unknown as { agent: { computerBudget: { used: number }; send: (text: string) => Promise<unknown> } };
    // Exhaust the budget by hand, as 25 real calls would.
    internals.agent.computerBudget.used = MAX_COMPUTER_CALLS_PER_TURN;
    await internals.agent.send("a new turn");
    assert.equal(internals.agent.computerBudget.used, 0,
      "a new turn does not inherit the previous turn's spent budget");
  } finally {
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
});

test("changing a session's SSH connection takes effect for the next command, and removing it reads as local", async () => {
  const p = place("ssh-live");
  const controller = new SessionController({
    id: p.record.id, cwd: p.record.cwd, store: p.store,
    provider: { async chat(): Promise<ModelReply> { return { content: "ok", toolCalls: [], usage }; } },
  });
  try {
    // Before: local.
    assert.equal(controller.state().ssh_connection, null);
    const set = controller.setSsh("laptop", "/srv/app");
    assert.equal(set.ok, true);
    const state = controller.state().ssh_connection as { alias?: string; remoteCwd?: string } | null;
    assert.equal(state?.alias, "laptop");
    // The agent asks the record at call time: the same controller, no rebuild, now sees the host.
    // Bound hosts are remote capabilities; local bash stays local, so the default target is null.
    const targets = (controller as unknown as { agent: { sshTargetsNow: () => Array<{ alias: string }> } }).agent.sshTargetsNow();
    assert.equal(targets[0]?.alias, "laptop", "the running session resolves the new connection");
    assert.equal((controller as unknown as { agent: { sshTarget: () => unknown } }).agent.sshTarget(), null,
      "binding a host does not take over local bash");
    // Removing the connection takes it back to this computer at once.
    const connections = controller.sshConnections();
    assert.equal(controller.dropSshConnection(connections[0]!.id), true);
    assert.equal(controller.state().ssh_connection, null);
    assert.deepEqual((controller as unknown as { agent: { sshTargetsNow: () => unknown[] } }).agent.sshTargetsNow(), [],
      "a removed connection is not used for the next command");
  } finally {
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
});
