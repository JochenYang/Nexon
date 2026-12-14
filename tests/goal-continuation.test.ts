import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController, type UiEvent } from "../src/controller.js";
import { writeGoal } from "../src/goal.js";
import { SessionStore, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

const usage = { promptTokens: 8, completionTokens: 4, cachedPromptTokens: 0 };

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("controller: an active goal continues itself after a finished turn, until marked complete", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-goal-cont-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  writeGoal(store.dir(record.id), {
    objective: "count to three", status: "active", limits: {},
    usage: { seconds: 0, tokens: 0, requests: 0 }, createdAt: Date.now(), updatedAt: Date.now(),
  });

  let calls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) {
        return {
          content: null,
          toolCalls: [{ id: "g1", name: "goal", arguments: { action: "status", status: "complete", note: "counted" } }],
          usage,
        };
      }
      return { content: "done", toolCalls: [], usage };
    },
  };
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  const events: UiEvent[] = [];
  const unsubscribe = controller.subscribe((event) => events.push(event));
  try {
    const idles = () => events.filter((event) => event.type === "idle").length;
    controller.send("start counting");
    await waitFor(() => idles() >= 1, "the first turn to end");
    // The model completes the goal inside the first turn, so nothing continues afterwards.
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(idles(), 1, "a completed goal does not continue");
  } finally {
    unsubscribe();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("controller: an unfinished goal starts its own next turn when the queue is empty", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-goal-cont2-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  writeGoal(store.dir(record.id), {
    objective: "keep going", status: "active", limits: {},
    usage: { seconds: 0, tokens: 0, requests: 0 }, createdAt: Date.now(), updatedAt: Date.now(),
  });

  let calls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) return { content: "first part done", toolCalls: [], usage };
      // The continuation arrives as an external tool result, never as the person's words.
      const external = messages.some((m) => m.role === "tool" && String(m.content).includes("still active and unfinished"));
      assert.equal(external, true, "the continuation is external, not a user message");
      return {
        content: null,
        toolCalls: [{ id: "g2", name: "goal", arguments: { action: "status", status: "complete" } }],
        usage,
      };
    },
  };
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  const events: UiEvent[] = [];
  const unsubscribe = controller.subscribe((event) => events.push(event));
  try {
    const idles = () => events.filter((event) => event.type === "idle").length;
    controller.send("begin");
    await waitFor(() => idles() >= 2, "the continuation turn to end");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(idles(), 2, "once complete, the chain stops");
  } finally {
    unsubscribe();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
