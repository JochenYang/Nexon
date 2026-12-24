import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { CodeWorker } from "../src/code-runner.js";
import { toolsSdkText } from "../src/code-sdk.js";
import type { Provider } from "../src/provider.js";
import { trustFolder } from "../src/session.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const runTool = async (name: string, args: unknown) => ({ ok: true, text: `${name}:${JSON.stringify(args ?? {})}` });

function def(name: string, description = `${name} tool`): unknown {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  };
}

test("mcp namespace: tools.<server>.<tool> and the flat name reach the same tool", async () => {
  const workdir = tmp("nexon-erg-ns-");
  const worker = new CodeWorker({ workdir });
  try {
    const outcome = await worker.run(`
      const flat = await tools["mcp__demo__ping"]({ path: "a" });
      const dotted = await tools.demo.ping({ path: "b" });
      result = flat + "|" + dotted + "|" + typeof tools.other;
    `, { workdir, runTool, allowedTools: ["mcp__demo__ping"] });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /\[result\]\nmcp__demo__ping:\{"path":"a"\}\|mcp__demo__ping:\{"path":"b"\}\|undefined/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("mcp namespace: a tool outside the allowlist is neither mounted flat nor by namespace", async () => {
  const workdir = tmp("nexon-erg-ns-deny-");
  const worker = new CodeWorker({ workdir });
  try {
    const outcome = await worker.run(`
      result = typeof tools["mcp__demo__ping"] + "|" + typeof tools.demo;
    `, { workdir, runTool, allowedTools: ["read"] });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /\[result\]\nundefined\|undefined/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("arguments: promises inside the arguments are awaited before the tool sees them", async () => {
  const workdir = tmp("nexon-erg-await-");
  const worker = new CodeWorker({ workdir });
  try {
    const outcome = await worker.run(`
      const nested = { list: [Promise.resolve(2)], deep: { value: Promise.resolve("x") } };
      result = await tools.read({ path: Promise.resolve("file.txt"), nested });
    `, { workdir, runTool, allowedTools: ["read"] });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /read:\{"path":"file.txt","nested":\{"list":\[2\],"deep":\{"value":"x"\}\}\}/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("arguments: an unresolvable argument reports an error instead of hanging", async () => {
  const workdir = tmp("nexon-erg-cycle-");
  const worker = new CodeWorker({ workdir });
  try {
    const outcome = await worker.run(`
      const loop = {};
      loop.self = loop;
      let message = "";
      try { await tools.read({ path: loop }); } catch (err) { message = String(err.message); }
      result = message;
    `, { workdir, runTool, allowedTools: ["read"] });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /arguments/i);
    const after = await worker.run(`result = "alive";`, { workdir, runTool, allowedTools: ["read"] });
    assert.equal(after.ok, true, after.text);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("sdk: mcp tools collapse into one line per server while built-ins keep full signatures", () => {
  const text = toolsSdkText([
    def("read"),
    def("mcp__demo__ping"),
    def("mcp__demo__echo"),
    def("mcp__demo__sum"),
    def("mcp__other__run"),
  ]);
  assert.match(text, /### tools\.read — read tool\n```ts\ntools\.read: /);
  assert.match(text, /tools\.demo — /);
  assert.match(text, /ping: \(args: \{ path: string \}\)/, "the summary lists the server's tools with their argument shapes");
  assert.match(text, /echo: \(args: \{ path: string \}\)/);
  assert.match(text, /tools\["mcp__<server>__<tool>"\]/, "the general flat-name rule stays documented");
  assert.doesNotMatch(text, /### tools\.mcp__demo__ping/, "mcp tools are not repeated as their own sections");
  assert.match(text, /tools\.other — /);
});

test("a call to an unknown tool suggests the closest available names", async () => {
  const workdir = tmp("nexon-erg-suggest-");
  const worker = new CodeWorker({ workdir });
  try {
    const outcome = await worker.run(`
      await tools.readd({ path: "x" });
    `, { workdir, runTool, allowedTools: ["read", "write"] });
    assert.equal(outcome.ok, false);
    assert.match(outcome.text, /not a function/i);
    assert.match(outcome.text, /tools\.read/);
    assert.match(outcome.text, /Did you mean/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("mcp namespace: a server named like Object.prototype does not pollute the sandbox", async () => {
  const workdir = tmp("nexon-erg-proto-");
  const worker = new CodeWorker({ workdir });
  try {
    const outcome = await worker.run(`
      const flat = await tools["mcp____proto____zap"]({ path: "x" });
      result = typeof ({}).zap + "|" + flat;
    `, { workdir, runTool, allowedTools: ["read", "mcp____proto____zap"] });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /\[result\]\nundefined\|mcp____proto____zap:/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("sdk: an MCP server whose name matches a direct tool is not declared as a namespace", () => {
  const text = toolsSdkText([def("read"), def("mcp__read__ping")]);
  assert.doesNotMatch(text, /### tools\.read — MCP server/);
  assert.match(text, /### tools\.mcp__read__ping/);
});

test("a program error keeps its stack; the hint is appended only for a missing tool name", async () => {
  const workdir = tmp("nexon-erg-stack-");
  const worker = new CodeWorker({ workdir });
  try {
    const plain = await worker.run(`throw new Error("boom-xyz");`, { workdir, runTool });
    assert.equal(plain.ok, false);
    assert.match(plain.text, /boom-xyz/);
    assert.match(plain.text, /\n\s+at /, "the stack trace is kept");
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("legacy code mode without extended tools cannot load tools through search", async () => {
  const home = tmp("nexon-erg-legacy-home-");
  const cwd = tmp("nexon-erg-legacy-cwd-");
  try {
    trustFolder(cwd, home);
    let replies = 2;
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        void messages;
        if (replies-- > 0) {
          const call = replies === 1
            ? { id: "c1", name: "code", arguments: { code: `let msg = ""; try { await search("fetch"); } catch (err) { msg = String(err.message); } result = msg + "|" + typeof tools.fetch;` } }
            : null;
          if (call) return { content: null, toolCalls: [call], usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 } };
        }
        return { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 } };
      },
    };
    const outputs: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "legacy search",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      codeExtendedTools: false,
      onEvent: (kind, data) => {
        if (kind === "tool_end" && (data as { name?: string }).name === "code") {
          outputs.push(String((data as { output?: unknown }).output ?? ""));
        }
      },
    });
    agent.setGate(async () => "allow");
    await agent.run();
    agent.dispose();
    assert.match(outputs[0] ?? "", /search is not available in this session/);
    assert.match(outputs[0] ?? "", /\|undefined/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("standard extended code mode can load a lazy tool through search and call it in the same run", async () => {
  const home = tmp("nexon-erg-lazy-home-");
  const cwd = tmp("nexon-erg-lazy-cwd-");
  try {
    trustFolder(cwd, home);
    let step = 0;
    const provider: Provider = {
      async chat(): Promise<ModelReply> {
        step += 1;
        if (step === 1) {
          return {
            content: null,
            toolCalls: [{
              id: "c1",
              name: "code",
              arguments: {
                code: `const found = await search("fetch"); result = found.join(",") + "|" + typeof tools.fetch;`,
              },
            }],
            usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 },
          };
        }
        return { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 } };
      },
    };
    const outputs: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "lazy search",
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
    await agent.run();
    assert.match(outputs[0] ?? "", /\[search\]\nfetch -> fetch/);
    assert.match(outputs[0] ?? "", /\[result\]\n[^\n]*fetch[^\n]*\|function/);
    assert.ok(agent.loadedToolNames().includes("fetch"), "the loaded tool is persisted for later calls");
    agent.dispose();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("self-resolving thenables are rejected without waiting for the run timeout", async () => {
  const workdir = tmp("nexon-erg-thenable-");
  const worker = new CodeWorker({ workdir });
  try {
    const outcome = await worker.run(`
      const loop = { then(res) { res(loop); } };
      let message = "";
      try { await tools.read({ path: loop }); } catch (err) { message = String(err.message); }
      result = message;
    `, { workdir, runTool, allowedTools: ["read"] });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /unresolvable thenable/);
    const after = await worker.run(`result = "alive";`, { workdir, runTool, allowedTools: ["read"] });
    assert.equal(after.ok, true, after.text);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("mutually resolving thenables are rejected without waiting for the run timeout", async () => {
  const workdir = tmp("nexon-erg-thenable2-");
  const worker = new CodeWorker({ workdir });
  try {
    const outcome = await worker.run(`
      let a;
      let b;
      a = { then(res) { res(b); } };
      b = { then(res) { res(a); } };
      let message = "";
      try { await tools.read({ path: a }); } catch (err) { message = String(err.message); }
      result = message;
    `, { workdir, runTool, allowedTools: ["read"] });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /unresolvable thenable/);
    const after = await worker.run(`result = "alive";`, { workdir, runTool, allowedTools: ["read"] });
    assert.equal(after.ok, true, after.text);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("code helpers: agent() and llm() return text, enforce limits and share a rate-limit breaker", async () => {
  const workdir = tmp("nexon-erg-helpers-");
  const worker = new CodeWorker({ workdir });
  try {
    const outcome = await worker.run(`
      const a1 = await agent("first");
      const a2 = await agent("second");
      let a3 = "";
      try { await agent("third"); } catch (err) { a3 = String(err.message); }
      const l = [];
      for (let i = 0; i < 8; i += 1) l.push(await llm("call " + i));
      let l9 = "";
      try { await llm("ninth"); } catch (err) { l9 = String(err.message); }
      result = a1 + "|" + a2 + "|" + /at most 2/.test(a3) + "|" + l.length + "|" + /at most 8/.test(l9);
    `, {
      workdir,
      runTool,
      codeAgent: async (prompt) => `A:${prompt}`,
      codeLlm: async (prompt) => `L:${prompt}`,
    });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /\[result\]\nA:first\|A:second\|true\|8\|true/);

    const broken = await worker.run(`
      let first = "";
      let second = "";
      try { await agent("one"); } catch (err) { first = String(err.message); }
      try { await llm("two"); } catch (err) { second = String(err.message); }
      result = first + "|" + second;
    `, {
      workdir,
      runTool,
      codeAgent: async () => { throw new Error("429 rate limit exceeded"); },
      codeLlm: async () => "should not run",
    });
    assert.equal(broken.ok, true, broken.text);
    assert.match(broken.text, /was not started: an earlier call hit a limit/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("Agent exposes llm() inside code and accounts the model call", async () => {
  const home = tmp("nexon-erg-llm-home-");
  const cwd = tmp("nexon-erg-llm-cwd-");
  try {
    trustFolder(cwd, home);
    let step = 0;
    const provider: Provider = {
      async chat(): Promise<ModelReply> {
        step += 1;
        if (step === 1) {
          return {
            content: null,
            toolCalls: [{ id: "c1", name: "code", arguments: { code: `result = await llm("hello");` } }],
            usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 },
          };
        }
        if (step === 2) {
          return { content: "reply-from-llm", toolCalls: [], usage: { promptTokens: 2, completionTokens: 3, cachedPromptTokens: 0 } };
        }
        return { content: "done", toolCalls: [], usage: { promptTokens: 5, completionTokens: 1, cachedPromptTokens: 0 } };
      },
    };
    const outputs: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "llm helper",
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
    await agent.run();
    assert.match(outputs[0] ?? "", /\[result\]\nreply-from-llm/);
    assert.ok(agent.meta.modelCalls >= 3, "the llm helper call is counted with the turn's model calls");
    agent.dispose();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("sub-agents do not receive agent()/llm() helpers", async () => {
  const workdir = tmp("nexon-erg-helpers-sub-");
  const worker = new CodeWorker({ workdir });
  try {
    const outcome = await worker.run(`
      let a = "";
      let l = "";
      try { await agent("x"); } catch (err) { a = String(err.message); }
      try { await llm("y"); } catch (err) { l = String(err.message); }
      result = a + "|" + l;
    `, { workdir, runTool });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /agent\(\) is not available in this session\|llm\(\) is not available in this session/);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("search inside a script extends the running tool set", async () => {
  const workdir = tmp("nexon-erg-search-");
  const worker = new CodeWorker({ workdir });
  const loaded: string[] = [];
  try {
    const outcome = await worker.run(`
      const found = await search("fetch");
      const text = await tools.fetch({ path: "https://example.com" });
      result = found.join(",") + "|" + text;
    `, {
      workdir,
      runTool,
      allowedTools: ["read"],
      resolveTools: async ({ query, names }) => {
        if (names) { loaded.push(...names); return names; }
        if (!query || !query.includes("fetch")) return [];
        loaded.push("fetch");
        return ["fetch"];
      },
    });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /\[search\]\nfetch/);
    assert.match(outcome.text, /fetch\|fetch:/);
    assert.deepEqual(loaded, ["fetch"]);
  } finally {
    worker.close();
    fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
