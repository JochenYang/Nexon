import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController } from "../src/controller.js";
import {
  CONTEXT_COMPONENTS,
  CONTEXT_USAGE_SOURCE,
  anchorContextUsage,
  appendContextUsage,
  estimateContextUsage,
  estimateMessagesTokens,
} from "../src/context-usage.js";
import { SessionStore } from "../src/session.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import type { Provider } from "../src/provider.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function reply(promptTokens: number, content = "done"): ModelReply {
  return { content, toolCalls: [], usage: { promptTokens, completionTokens: 5, cachedPromptTokens: 0 } };
}

function componentSum(snapshot: { components: Record<string, number> }): number {
  return CONTEXT_COMPONENTS.reduce((sum, component) => sum + snapshot.components[component]!, 0);
}

test("context usage: the six components add up to the local total", () => {
  const snapshot = estimateContextUsage({
    systemPrompt: "You are Nexon. Follow the rules. ".repeat(20),
    memory: "memory entry: the project uses tabs. ".repeat(10),
    tools: [{ type: "function", function: { name: "bash", description: "run a command", parameters: { type: "object" } } }],
    skills: "skill catalog: demo — does the demo. ".repeat(10),
    messages: [
      { role: "user", content: "please inspect the repository. ".repeat(20) },
      { role: "assistant", content: "I will read the files. ".repeat(20) },
    ],
    other: "<nexon:environment>\nWorking folder: /tmp\n</nexon:environment>",
  }, { window: 128_000 });

  assert.deepEqual(Object.keys(snapshot.components).sort(), [...CONTEXT_COMPONENTS].sort());
  for (const component of CONTEXT_COMPONENTS) {
    assert.ok(snapshot.components[component] > 0, `${component} has a positive estimate`);
  }
  assert.equal(snapshot.totalTokens, componentSum(snapshot));
  assert.equal(snapshot.window, 128_000);
  assert.equal(snapshot.totalCountSource, CONTEXT_USAGE_SOURCE.LOCAL_ESTIMATE);
  assert.equal(snapshot.estimator.calibrated, false);
  assert.equal(snapshot.anchor, null);
});

test("context usage: a provider measurement anchors the total and later growth is appended", () => {
  const local = estimateContextUsage({
    systemPrompt: "system rules ".repeat(30),
    messages: [{ role: "user", content: "hello ".repeat(30) }],
  }, { window: 8_000 });
  assert.equal(local.totalCountSource, CONTEXT_USAGE_SOURCE.LOCAL_ESTIMATE);

  const anchored = anchorContextUsage(local, { promptTokens: 900, cachedPromptTokens: 600 }, 123);
  assert.equal(anchored.totalCountSource, CONTEXT_USAGE_SOURCE.PROVIDER_USAGE_ANCHORED);
  assert.equal(anchored.totalTokens, 900);
  assert.equal(componentSum(anchored), 900);
  assert.equal(anchored.estimator.calibrated, true);
  assert.equal(anchored.anchor?.promptTokens, 900);
  assert.equal(anchored.anchor?.cachedTokens, 600);
  assert.equal(anchored.anchor?.at, 123);

  const added: ChatMessage[] = [{ role: "assistant", content: "a new reply ".repeat(20) }];
  const grown = appendContextUsage(anchored, { messages: added });
  assert.equal(grown.totalCountSource, CONTEXT_USAGE_SOURCE.PROVIDER_USAGE_ANCHORED);
  assert.ok(grown.totalTokens > anchored.totalTokens, "the anchored total grows with the new message");
  assert.equal(grown.totalTokens, anchored.totalTokens + estimateMessagesTokens(added));
  assert.equal(componentSum(grown), grown.totalTokens);
  assert.ok(grown.components.MESSAGES > anchored.components.MESSAGES);

  const localGrown = appendContextUsage(local, 50);
  assert.equal(localGrown.totalCountSource, CONTEXT_USAGE_SOURCE.LOCAL_ESTIMATE);
  assert.equal(localGrown.totalTokens, local.totalTokens + 50);
  assert.equal(localGrown.components.OTHER, local.components.OTHER + 50);
  assert.equal(componentSum(localGrown), localGrown.totalTokens);
});

test("agent: contextUsage reports six components, anchors on provider usage, and falls back after reset", async () => {
  const root = tmp("nexon-context-usage-agent-");
  try {
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const provider: Provider = {
      async chat(): Promise<ModelReply> {
        return reply(2_000, "Done.");
      },
    };
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "hello",
      provider,
      home: path.join(root, "home"),
      promptSuffix: "skill catalog: demo — runs the demo.\nKeep the answer short.",
      configOverride: {
        workdir: work, apiBase: "http://127.0.0.1:1/v1", contextWindow: 20_000,
        stallThreshold: 0, maxTurns: 5,
      } as Partial<Config>,
    });
    // A durable memory snapshot is part of the request and must be counted apart from messages.
    agent.transcript.append({
      role: "user",
      content: "[nexon] context snapshot (memory; current — replaces earlier memory snapshots):\n"
        + "<nexon:memory>\n- note: the project uses tabs\n</nexon:memory>",
      contextSnapshot: "memory",
    });

    const before = agent.contextUsage();
    assert.equal(before.totalCountSource, CONTEXT_USAGE_SOURCE.LOCAL_ESTIMATE);
    assert.equal(before.totalTokens, componentSum(before));
    assert.ok(before.components.SYSTEM_PROMPT > 0);
    assert.ok(before.components.TOOLS > 0);
    assert.ok(before.components.SKILLS > 0);
    assert.ok(before.components.MEMORY > 0);
    assert.ok(before.components.MESSAGES > 0);

    const result = await agent.run();
    assert.equal(result.status, "done");
    const anchored = agent.contextUsage();
    assert.equal(anchored.totalCountSource, CONTEXT_USAGE_SOURCE.PROVIDER_USAGE_ANCHORED);
    assert.ok(anchored.totalTokens >= 2_000, "the provider measurement anchors the total");
    assert.equal(componentSum(anchored), anchored.totalTokens);
    assert.equal(anchored.anchor?.promptTokens, 2_000);
    assert.equal(anchored.estimator.calibrated, true);

    agent.resetTranscript();
    const reset = agent.contextUsage();
    assert.equal(reset.totalCountSource, CONTEXT_USAGE_SOURCE.LOCAL_ESTIMATE);
    assert.equal(reset.anchor, null);
    assert.equal(reset.totalTokens, componentSum(reset));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("controller: context payload keeps old fields, adds the snapshot, and compaction invalidates the anchor", async () => {
  const root = tmp("nexon-context-usage-controller-");
  try {
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const store = new SessionStore(home);
    const record = store.create(work);
    const provider: Provider = {
      async chat(): Promise<ModelReply> {
        return reply(1_000, "Done.");
      },
    };
    const controller = new SessionController({
      id: record.id, cwd: work, store, provider,
      configOverride: {
        workdir: work, apiBase: "http://127.0.0.1:1/v1", contextWindow: 50_000,
        stallThreshold: 0, maxTurns: 5, compactionKeepRecent: 4,
      } as Partial<Config>,
    });
    try {
      const items: ChatMessage[] = [{ role: "system", content: "system prompt" }];
      for (let i = 0; i < 20; i += 1) {
        items.push({ role: i % 2 ? "assistant" : "user", content: `history ${i} ${"x".repeat(80)}` });
      }
      controller.agent.transcript.replaceAll(items);
      await controller.agent.send("go");

      const beforeContext = controller.context();
      assert.ok(Array.isArray(beforeContext.items), "old items field is kept");
      assert.equal(typeof beforeContext.tokens, "number");
      assert.equal(typeof beforeContext.shown, "number");
      assert.equal(typeof beforeContext.window, "number");
      assert.ok("actual" in beforeContext);
      assert.equal(beforeContext.snapshot.totalCountSource, CONTEXT_USAGE_SOURCE.PROVIDER_USAGE_ANCHORED);
      assert.equal(componentSum(beforeContext.snapshot), beforeContext.snapshot.totalTokens);
      assert.equal(beforeContext.snapshot.window, 50_000);

      const beforeState = controller.state();
      assert.equal(typeof beforeState.context_tokens, "number");
      assert.equal(typeof beforeState.context_window, "number");
      assert.equal((beforeState.context_usage as { totalCountSource: string }).totalCountSource,
        CONTEXT_USAGE_SOURCE.PROVIDER_USAGE_ANCHORED);

      const compacted = await controller.compact();
      assert.ok(compacted && compacted.removed > 0, "manual compaction folded the conversation");
      const afterContext = controller.context();
      assert.equal(afterContext.snapshot.totalCountSource, CONTEXT_USAGE_SOURCE.LOCAL_ESTIMATE);
      assert.equal(afterContext.snapshot.anchor, null);
      assert.equal(afterContext.snapshot.totalTokens, componentSum(afterContext.snapshot));
      assert.equal(afterContext.actual, null, "the stale measurement no longer describes the compacted context");
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
