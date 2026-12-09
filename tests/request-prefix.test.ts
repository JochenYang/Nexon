import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent, classifyRequestPrefix, fingerprintRequest } from "../src/agent.js";
import { SessionController } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import { SessionStore } from "../src/session.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

/**
 * How a request's prefix relates to the one before it. The point is to see from the record whether
 * a provider could reuse the prefix it already worked on, and to name the first thing that broke it.
 */

class ScriptedProvider implements Provider {
  calls = 0;
  constructor(private readonly replies: string[]) {}
  async chat(): Promise<ModelReply> {
    const text = this.replies[Math.min(this.calls++, this.replies.length - 1)];
    return { content: text, toolCalls: [], usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 } };
  }
}

test("a model call's prefix is classified as first, identical, append-only or diverged with the first difference", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-prefix-"));
  try {
    const seen: Array<{ prefix: unknown; prefixDiff: unknown }> = [];
    const agent = new Agent({
      sessionDir: path.join(dir, "s"),
      task: "first",
      provider: new ScriptedProvider(["one", "two", "three", "four"]),
      home: path.join(dir, "home"),
      configOverride: { workdir: dir, stallThreshold: 0, contextWindow: 0 },
      onEvent: (kind, data) => {
        if (kind !== "model_call") return;
        const event = (data ?? {}) as Record<string, unknown>;
        seen.push({ prefix: event.prefix, prefixDiff: event.prefixDiff });
      },
    });

    await agent.run();
    await agent.send("second");

    const items = agent.transcript.get();
    agent.transcript.replaceAll([{ ...items[0], content: "a changed system prompt" }, ...items.slice(1)]);
    await agent.send("third");

    const afterSystem = agent.transcript.get();
    agent.transcript.replaceAll([
      ...afterSystem.slice(0, 2),
      { ...afterSystem[2], content: "the first answer, rewritten" },
      ...afterSystem.slice(3),
    ]);
    await agent.send("fourth");

    assert.equal(seen.length, 4);
    assert.deepEqual(seen[0], { prefix: "first", prefixDiff: null }, "the session's first call");
    assert.deepEqual(seen[1], { prefix: "append-only", prefixDiff: null }, "the second call only added a message");
    assert.deepEqual(seen[2], { prefix: "diverged", prefixDiff: "system" }, "the system prompt changed");
    assert.deepEqual(seen[3], { prefix: "diverged", prefixDiff: "message 2" }, "a message in the shared part was rewritten");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the same request twice is identical, and another tool list diverges on tools", () => {
  const messages: ChatMessage[] = [{ role: "system", content: "system" }, { role: "user", content: "hi" }];
  const tools = [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }];
  const first = fingerprintRequest(messages, tools);
  const again = fingerprintRequest(structuredClone(messages), structuredClone(tools));
  assert.deepEqual(classifyRequestPrefix(first, again), { prefix: "identical", prefixDiff: null });
  const otherTools = fingerprintRequest(messages, [{ type: "function", function: { name: "read", parameters: {} } }]);
  assert.deepEqual(classifyRequestPrefix(first, otherTools), { prefix: "diverged", prefixDiff: "tools" });
});

test("the session's record carries the prefix and its first difference with the model call", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-prefix-session-"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    const store = new SessionStore(path.join(dir, "home"));
    const record = store.create(work);
    const provider: Provider = {
      async chat(): Promise<ModelReply> {
        return { content: "ok", toolCalls: [], usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 } };
      },
    };
    const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
    try {
      const idle = new Promise<void>((resolve) => {
        const off = controller.subscribe((event) => {
          if (event.type === "idle") {
            off();
            resolve();
          }
        });
      });
      controller.send("first");
      await idle;
      const secondIdle = new Promise<void>((resolve) => {
        const off = controller.subscribe((event) => {
          if (event.type === "idle") {
            off();
            resolve();
          }
        });
      });
      controller.send("second");
      await secondIdle;

      const calls = controller.history().filter((event) => event.type === "model_call");
      assert.equal(calls.length, 2);
      assert.equal(calls[0].prefix, "first", "the record says this was the session's first call");
      assert.equal(calls[0].prefixDiff, null);
      assert.equal(calls[1].prefix, "append-only", "the second call only added the person's message");
      assert.equal(calls[1].prefixDiff, null);
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
