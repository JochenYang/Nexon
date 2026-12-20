import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import { reduceEvent, type Item } from "../desktop/renderer/src/lib/thread-items.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

const usage = { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 };

class ScriptedProvider implements Provider {
  calls = 0;
  readonly seen: ChatMessage[][] = [];
  constructor(private readonly scripts: ModelReply[]) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.seen.push(structuredClone(messages));
    return this.scripts[Math.min(this.calls++, this.scripts.length - 1)];
  }
}

const cutText = (text: string): ModelReply => ({ content: text, toolCalls: [], usage, cut: "output-limit" });

function workdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-b1-"));
}

test("B1: output-limit continuations are counted for the whole turn, across tool rounds", async () => {
  const dir = workdir();
  try {
    const provider = new ScriptedProvider([
      cutText("one"),
      {
        content: "",
        toolCalls: [{ id: "call_echo", name: "bash", arguments: { command: "echo hi" } }],
        usage,
      },
      cutText("two"),
      cutText("three"),
      cutText("four"),
    ]);
    const agent = new Agent({
      sessionDir: path.join(dir, "s"),
      task: "t",
      provider,
      home: path.join(dir, "home"),
      configOverride: { workdir: dir, stallThreshold: 0, contextWindow: 0, maxTurns: 20 },
    });
    const result = await agent.run();
    assert.equal(result.status, "error", "the fourth cut exceeds the three-per-turn limit");
    assert.equal(provider.calls, 5, "one initial call, one recovery, the tool round, then two more cuts");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("B1: a recovery reaches the transcript as a note saying which kind of cut it was", () => {
  let rows: Item[] = reduceEvent([], { type: "output_limit_recovery", attempt: 1, toolCalls: 0, chars: 10 }, false);
  const continued = rows.at(-1);
  assert.equal(continued?.kind, "note");
  assert.equal(continued?.kind === "note" ? continued.note : null, "output-limit");
  assert.equal(continued?.kind === "note" ? continued.count : null, 0);

  rows = reduceEvent(rows, { type: "output_limit_recovery", attempt: 2, toolCalls: 1, chars: 5 }, false);
  const resent = rows.at(-1);
  assert.equal(resent?.kind, "note");
  assert.equal(resent?.kind === "note" ? resent.note : null, "output-limit");
  assert.equal(resent?.kind === "note" ? resent.count : null, 1, "calls that were dropped are counted apart");
});

test("B5: a retry reaches the transcript with its wait and where the wait came from", () => {
  const rows = reduceEvent([], { type: "retry", reason: "error", attempt: 1, maxRetries: 3, waitMs: 30_000, waitSource: "retry-after" }, false);
  const note = rows.at(-1);
  assert.equal(note?.kind, "note");
  assert.equal(note?.kind === "note" ? note.note : null, "retry");
  assert.equal(note?.kind === "note" ? note.waitMs : null, 30_000);
  assert.equal(note?.kind === "note" ? note.waitSource : null, "retry-after");

  const offline = reduceEvent([], { type: "retry", reason: "offline", attempt: 1, maxRetries: 3, waitMs: 2_000, waitSource: "offline" }, false).at(-1);
  assert.equal(offline?.kind === "note" ? offline.waitSource : null, "offline");
});
