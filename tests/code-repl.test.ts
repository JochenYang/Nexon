import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { CodeWorker } from "../src/code-runner.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 } };
}

class ScriptProvider implements Provider {
  i = 0;
  scripts: ModelReply[];
  constructor(scripts: ModelReply[]) {
    this.scripts = scripts;
  }
  async chat(): Promise<ModelReply> {
    return this.scripts[Math.min(this.i++, this.scripts.length - 1)];
  }
}

const runTool = async () => ({ ok: true, text: "ok" });

test("code worker keeps state and closures across runs and resetState clears them", async () => {
  const workdir = tmp("nexon-repl-state-");
  const worker = new CodeWorker({ workdir });
  try {
    const first = await worker.run(`
      state.count = 1;
      state.inc = (x) => x + 1;
      result = "set";
    `, { workdir, runTool });
    assert.equal(first.ok, true, first.text);
    assert.match(first.text, /\[result\]\nset/);

    const second = await worker.run(`
      state.count += 1;
      result = state.count + ":" + state.inc(2);
    `, { workdir, runTool });
    assert.equal(second.ok, true, second.text);
    assert.match(second.text, /\[result\]\n2:3/);

    const cleared = await worker.run(`
      resetState();
      result = Object.keys(state).length;
    `, { workdir, runTool });
    assert.equal(cleared.ok, true, cleared.text);
    assert.match(cleared.text, /\[result\]\n0/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("each run gets fresh logs, inspections and the tool set its host allows now", async () => {
  const workdir = tmp("nexon-repl-fresh-");
  const worker = new CodeWorker({ workdir });
  try {
    const first = await worker.run(`
      console.log("one");
      inspect("first");
      result = typeof tools.read + "," + typeof tools.write;
    `, { workdir, runTool, allowedTools: ["read", "write"] });
    assert.equal(first.ok, true, first.text);
    assert.match(first.text, /\[console\]\none/);
    assert.match(first.text, /\[inspect\]\nfirst/);
    assert.match(first.text, /\[result\]\nfunction,function/);

    const second = await worker.run(`
      console.log("two");
      result = typeof tools.read + "," + typeof tools.write;
    `, { workdir, runTool, allowedTools: ["read"] });
    assert.equal(second.ok, true, second.text);
    assert.match(second.text, /\[console\]\ntwo/);
    assert.doesNotMatch(second.text, /\none\b/, "logs from the previous run do not leak");
    assert.doesNotMatch(second.text, /\[inspect\]/, "inspections from the previous run do not leak");
    assert.notEqual(second.inspected, true);
    assert.match(second.text, /\[result\]\nfunction,undefined/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("store and load still persist JSON values across runs on one worker", async () => {
  const workdir = tmp("nexon-repl-store-");
  const store = new Map<string, string>();
  const worker = new CodeWorker({ workdir });
  try {
    const first = await worker.run(`await store("k", { a: 1 }); result = "saved";`, { workdir, runTool, store });
    assert.equal(first.ok, true, first.text);
    const second = await worker.run(`result = JSON.stringify(await load("k"));`, { workdir, runTool, store });
    assert.equal(second.ok, true, second.text);
    assert.match(second.text, /\[result\]\n\{"a":1\}/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a timeout restarts the worker and reports that in-memory state was cleared", async () => {
  const workdir = tmp("nexon-repl-timeout-");
  const worker = new CodeWorker({ workdir, stateNotice: true });
  try {
    const first = await worker.run(`state.kept = 1; result = "ok";`, { workdir, runTool });
    assert.equal(first.ok, true, first.text);
    const timeout = await worker.run(`while (true) {}`, { workdir, runTool, timeoutMs: 1000 });
    assert.equal(timeout.ok, false);
    assert.match(timeout.text, /did not finish within 1s and was stopped/);
    assert.match(timeout.text, /in-memory state was cleared/i);
    const after = await worker.run(`result = typeof state.kept;`, { workdir, runTool });
    assert.equal(after.ok, true, after.text);
    assert.match(after.text, /\[result\]\nundefined/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("an idle worker is recycled and the next run is told state was cleared", async () => {
  const workdir = tmp("nexon-repl-idle-");
  const worker = new CodeWorker({ workdir, idleMs: 120, stateNotice: true });
  try {
    const first = await worker.run(`state.kept = 1; result = "ok";`, { workdir, runTool });
    assert.equal(first.ok, true, first.text);
    await new Promise((resolve) => setTimeout(resolve, 320));
    const after = await worker.run(`result = typeof state.kept;`, { workdir, runTool });
    assert.equal(after.ok, true, after.text);
    assert.match(after.text, /idle code worker was recycled/i);
    assert.match(after.text, /\[result\]\nundefined/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("an unawaited failing inner call does not kill the worker or clear state", async () => {
  const workdir = tmp("nexon-repl-unawaited-");
  const worker = new CodeWorker({ workdir, stateNotice: true });
  const runTool = async (name: string, args: unknown) => {
    if (name === "read" && (args as { path?: string })?.path === "slow") {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { ok: true, text: "slow" };
    }
    return { ok: false, text: "fail" };
  };
  try {
    const first = await worker.run(`
      const p = tools.read({ path: "x" });
      await tools.read({ path: "slow" });
      state.kept = 1;
      result = "done";
    `, { workdir, runTool, allowedTools: ["read"] });
    assert.equal(first.ok, true, first.text);
    const second = await worker.run(`result = "kept=" + state.kept;`, { workdir, runTool, allowedTools: ["read"] });
    assert.equal(second.ok, true, second.text);
    assert.match(second.text, /\[result\]\nkept=1/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("an aborted run restarts the worker and clears state", async () => {
  const workdir = tmp("nexon-repl-abort-");
  const worker = new CodeWorker({ workdir, stateNotice: true });
  try {
    const first = await worker.run(`state.kept = 1; result = "ok";`, { workdir, runTool });
    assert.equal(first.ok, true, first.text);
    const controller = new AbortController();
    const pending = worker.run(`while (true) {}`, { workdir, runTool, signal: controller.signal, timeoutMs: 5000 });
    setTimeout(() => controller.abort(), 80);
    const aborted = await pending;
    assert.equal(aborted.ok, false);
    assert.match(aborted.text, /interrupted/);
    assert.match(aborted.text, /in-memory state was cleared/i);
    const after = await worker.run(`result = typeof state.kept;`, { workdir, runTool });
    assert.equal(after.ok, true, after.text);
    assert.match(after.text, /\[result\]\nundefined/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a tool function kept in state is refused when a later run's allowlist no longer has it", async () => {
  const workdir = tmp("nexon-repl-oldref-");
  const worker = new CodeWorker({ workdir });
  try {
    const first = await worker.run(`state.oldRead = tools.read; state.kept = 1; result = "ok";`, {
      workdir, runTool, allowedTools: ["read", "write"],
    });
    assert.equal(first.ok, true, first.text);
    const second = await worker.run(`
      let message = "";
      try { await state.oldRead({ path: "x" }); } catch (err) { message = String(err.message); }
      result = message + "|" + state.kept;
    `, { workdir, runTool, allowedTools: ["write"] });
    assert.equal(second.ok, true, second.text);
    assert.match(second.text, /not available inside code/);
    assert.match(second.text, /\|1/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("Agent keeps code state across separate code tool calls in one turn and clears it on dispose", async () => {
  const home = tmp("nexon-repl-agent-home-");
  const cwd = tmp("nexon-repl-agent-cwd-");
  try {
    const provider = new ScriptProvider([
      reply(null, [{ id: "c1", name: "code", arguments: { code: `state.seen = "yes"; result = "set";` } }]),
      reply(null, [{ id: "c2", name: "code", arguments: { code: `result = String(state.seen);` } }]),
      reply("done"),
    ]);
    const outputs: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "repl state",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => {
        if (kind === "tool_end" && (data as { name?: string }).name === "code") {
          outputs.push(String((data as { output?: unknown }).output ?? ""));
        }
      },
    });
    agent.setGate(async () => "allow");
    assert.equal((await agent.run()).status, "done");
    assert.equal(outputs.length, 2);
    assert.match(outputs[1] ?? "", /\[result\]\nyes/);
    agent.dispose();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
