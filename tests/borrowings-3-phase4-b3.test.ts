import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { runCodeProgram } from "../src/code-runner.js";
import type { Provider } from "../src/provider.js";
import { trustFolder } from "../src/session.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

const usage = { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 };
const reply = (content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply => ({ content, toolCalls, usage });

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

class ScriptProvider implements Provider {
  i = 0;
  seen: ChatMessage[][] = [];
  constructor(private readonly scripts: ModelReply[]) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.seen.push(structuredClone(messages));
    return this.scripts[Math.min(this.i++, this.scripts.length - 1)];
  }
}

test("B3: a failed program lists the sub-calls that already completed, so they need no redo", async () => {
  const cwd = tmp("nexon-b3-completed-");
  try {
    const outcome = await runCodeProgram(
      `await tools.read({ path: "a.txt" });\nawait tools.grep({ pattern: "alpha", path: "." });\nthrow new Error("stop here");`,
      {
        workdir: cwd,
        runTool: async (name, args) => ({ ok: true, text: `${name}:${JSON.stringify(args)}` }),
      },
    );
    assert.equal(outcome.ok, false);
    assert.match(outcome.text, /\[code\] failed: .*stop here/);
    assert.match(outcome.text, /\[completed\] 2 sub-call\(s\) already done; do not redo them/);
    assert.match(outcome.text, /- read\(\{"path":"a\.txt"\}\)/);
    assert.match(outcome.text, /- grep\(/);
    assert.equal(outcome.completed?.length, 2);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("B3: a result over the output cap is shortened by shape, keeping the full value for an artifact", async () => {
  const outcome = await runCodeProgram(
    `result = {
      head: { id: 1, text: "a".repeat(40000) },
      items: Array.from({ length: 100 }, (_, i) => ({ id: i, text: "y".repeat(300) })),
      tail: "last value",
    };`,
    { workdir: os.tmpdir(), runTool: async () => ({ ok: true, text: "" }) },
  );
  assert.equal(outcome.ok, true);
  assert.ok(outcome.text.length <= 61_000, `kept bounded (${outcome.text.length})`);
  assert.match(outcome.text, /items omitted/, "the array keeps its ends and says how many items went");
  assert.match(outcome.text, /chars omitted/, "a long string keeps its ends and says how many characters went");
  assert.ok(outcome.full && outcome.full.length > outcome.text.length, "the full value stayed available for the artifact");
  assert.match(outcome.full, /last value/);
});

test("B3: a large code result goes through the artifact path and the card knows calls already done", async () => {
  const cwd = tmp("nexon-b3-artifact-cwd-");
  const home = tmp("nexon-b3-artifact-home-");
  try {
    trustFolder(cwd, home);
    const provider = new ScriptProvider([
      reply(null, [{
        id: "call_code",
        name: "code",
        arguments: { code: `result = { items: Array.from({ length: 300 }, (_, i) => ({ i, s: "z".repeat(400) })) };` },
      }]),
      reply("done"),
    ]);
    const ended: Array<Record<string, unknown>> = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "large code result",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => {
        if (kind === "tool_end" && (data as { name?: string }).name === "code") ended.push(data as Record<string, unknown>);
      },
    });
    agent.setGate(async () => "allow");
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(ended.length, 1);
    assert.ok(ended[0].artifact, "the large result was stored as an artifact");
    const toolMessage = provider.seen[1].find((message) => message.role === "tool");
    assert.match(String(toolMessage?.content ?? ""), /stored as artifact/);
    assert.match(String(toolMessage?.content ?? ""), /shortened result/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
