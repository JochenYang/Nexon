import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { parseCodeArguments, runCodeProgram, SCRIPT_ALLOWLIST_FILE } from "../src/code-runner.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { decideBuiltinTool } from "../src/policy.js";
import { RUNTIME_PROMPT } from "../src/prompt.js";
import type { Provider } from "../src/provider.js";
import { saveSettings, SessionStore, trustFolder } from "../src/session.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 } };
}

class ScriptProvider implements Provider {
  i = 0;
  toolsSeen: unknown[] = [];
  messagesSeen: ChatMessage[][] = [];
  scripts: ModelReply[];
  constructor(scripts: ModelReply[]) {
    this.scripts = scripts;
  }
  async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
    this.messagesSeen.push(messages);
    this.toolsSeen.push(tools);
    return this.scripts[Math.min(this.i++, this.scripts.length - 1)];
  }
}

test("code: parseCodeArguments validates code and rationale", () => {
  assert.equal(parseCodeArguments({}).ok, false);
  assert.equal(parseCodeArguments({ code: "   " }).ok, false);
  assert.equal(parseCodeArguments({ code: "x".repeat(60_001) }).ok, false);
  const ok = parseCodeArguments({ code: "result = 1;", rationale: "  hello  " });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.rationale, "hello");
    assert.equal(ok.code, "result = 1;");
  }
  const script = parseCodeArguments({ path: "tools/double.js", args: { n: 3 }, parallel: 2 });
  assert.equal(script.ok, true);
  if (script.ok) {
    assert.equal(script.code, undefined);
    assert.equal(script.path, "tools/double.js");
    assert.deepEqual(script.args, { n: 3 });
    assert.equal(script.parallel, 2);
  }
  assert.equal(parseCodeArguments({ code: "x", path: "y.js" }).ok, false);
  assert.equal(parseCodeArguments({ path: "x.js", parallel: 0 }).ok, false);
  assert.equal(parseCodeArguments({ path: "x.js", parallel: 17 }).ok, false);
});

test("code: a program calls tools in a loop, logs, and returns its result", async () => {
  const calls: Array<{ name: string; args: unknown }> = [];
  const outcome = await runCodeProgram(`
    const files = ["a.txt", "b.txt", "c.txt"];
    const out = [];
    for (const file of files) {
      const text = await tools.read({ path: file });
      out.push(file + "=" + text.trim());
    }
    console.log("read", files.length, "files");
    result = out.join(",");
  `, {
    workdir: os.tmpdir(),
    runTool: async (name, args) => {
      calls.push({ name, args });
      return { ok: true, text: `content of ${(args as { path: string }).path}` };
    },
  });
  assert.equal(outcome.ok, true, outcome.text);
  assert.match(outcome.text, /^\[code\] done/);
  assert.match(outcome.text, /\[console\]\nread 3 files/);
  assert.match(outcome.text, /\[result\]\na\.txt=content of a\.txt,b\.txt=content of b\.txt,c\.txt=content of c\.txt/);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.name === "read"));
});

test("code: a failed inner tool rejects inside the program and can be caught", async () => {
  const outcome = await runCodeProgram(`
    let caught = "";
    try {
      await tools.write({ path: "x.txt", content: "no" });
    } catch (err) {
      caught = err.message;
    }
    result = "caught:" + caught;
  `, {
    workdir: os.tmpdir(),
    runTool: async () => ({ ok: false, text: "[write] refused: outside the work directory" }),
  });
  assert.equal(outcome.ok, true, outcome.text);
  assert.match(outcome.text, /\[result\]\ncaught:\[write\] refused: outside the work directory/);
});

test("code: the program has no bash or raw filesystem helper on tools", async () => {
  const outcome = await runCodeProgram(`result = typeof tools.bash + "," + typeof tools.read;`, {
    workdir: os.tmpdir(),
    runTool: async () => ({ ok: true, text: "" }),
  });
  assert.equal(outcome.ok, true, outcome.text);
  assert.match(outcome.text, /\[result\]\nundefined,function/);
});

test("code: the program runs in a realm without require, process, fetch, module or dynamic import", async () => {
  const outcome = await runCodeProgram(`
    const blocked = [];
    const probe = (name, fn) => {
      try { const value = fn(); if (value !== undefined) blocked.push(name + ":reached"); }
      catch (err) { /* denied is expected */ }
    };
    probe("require", () => typeof require !== "undefined" ? require : undefined);
    probe("process", () => typeof process !== "undefined" ? process : undefined);
    probe("fetch", () => typeof fetch !== "undefined" ? fetch : undefined);
    probe("module", () => typeof module !== "undefined" ? module : undefined);
    probe("Function", () => new Function("return 1")());
    probe("constructor escape", () => tools.read.constructor.constructor("return typeof process")());
    let imported = "none";
    try { await import("node:fs"); imported = "reached"; } catch (err) { imported = "denied"; }
    result = JSON.stringify({ blocked, imported, processType: typeof process, globals: Object.keys(globalThis).filter((k) => ["process", "require", "fetch"].includes(k)) });
  `, {
    workdir: os.tmpdir(),
    runTool: async () => ({ ok: true, text: "" }),
  });
  assert.equal(outcome.ok, true, outcome.text);
  const line = outcome.text.split("[result]\n")[1] ?? "";
  const parsed = JSON.parse(line.trim()) as { blocked: string[]; imported: string; processType: string; globals: string[] };
  assert.deepEqual(parsed.blocked, []);
  assert.equal(parsed.imported, "denied");
  assert.equal(parsed.processType, "undefined");
  assert.deepEqual(parsed.globals, []);
});

test("code: a runaway program is stopped at the timeout", async () => {
  const started = Date.now();
  const outcome = await runCodeProgram(`await new Promise(() => {});`, {
    workdir: os.tmpdir(),
    runTool: async () => ({ ok: true, text: "" }),
    timeoutMs: 1000,
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.text, /did not finish within 1s and was stopped/);
  assert.ok(Date.now() - started < 8000);
});

test("code: an aborted turn stops the program, and an already-aborted signal never starts it", async () => {
  const pre = new AbortController();
  pre.abort();
  const never = await runCodeProgram(`result = 1;`, {
    workdir: os.tmpdir(),
    runTool: async () => ({ ok: true, text: "" }),
    signal: pre.signal,
  });
  assert.equal(never.ok, false);
  assert.match(never.text, /interrupted before the program started/);

  const controller = new AbortController();
  const pending = runCodeProgram(`await new Promise(() => {});`, {
    workdir: os.tmpdir(),
    runTool: async () => ({ ok: true, text: "" }),
    signal: controller.signal,
    timeoutMs: 30_000,
  });
  setTimeout(() => controller.abort(), 100);
  const aborted = await pending;
  assert.equal(aborted.ok, false);
  assert.match(aborted.text, /interrupted; the program was stopped/);
});

test("code: a huge result is cut to the output cap", async () => {
  const outcome = await runCodeProgram(`result = "x".repeat(70_000);`, {
    workdir: os.tmpdir(),
    runTool: async () => ({ ok: true, text: "" }),
  });
  assert.equal(outcome.ok, true);
  assert.match(outcome.text, /output truncated/);
  assert.ok(outcome.text.length <= 61_000, `output stayed bounded (${outcome.text.length})`);
});

test("code: a timeout aborts an inner tool call that is still running", async () => {
  let aborted = false;
  const outcome = await runCodeProgram(`await tools.write({ path: "x.txt", content: "y" });`, {
    workdir: os.tmpdir(),
    timeoutMs: 1000,
    runTool: (_name, _args, signal) => new Promise((resolve) => {
      signal?.addEventListener("abort", () => {
        aborted = true;
        resolve({ ok: false, text: "aborted" });
      });
    }),
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.text, /did not finish within 1s/);
  assert.equal(aborted, true, "the inner tool's abort signal fired when the program timed out");
});

test("code: reads run concurrently with a cap, while writes run alone and block later reads", async () => {
  let activeReads = 0;
  let maxReads = 0;
  let activeWrites = 0;
  let maxWrites = 0;
  let writesStarted = 0;
  let writesFinished = 0;
  let readDuringWrite = false;
  const outcome = await runCodeProgram(`
    const jobs = [];
    for (let i = 0; i < 6; i++) jobs.push(tools.read({ path: "r" + i }));
    jobs.push(tools.write({ path: "w1", content: "a" }));
    jobs.push(tools.write({ path: "w2", content: "b" }));
    jobs.push(tools.read({ path: "after" }));
    const out = await Promise.all(jobs);
    result = out.length;
  `, {
    workdir: os.tmpdir(),
    timeoutMs: 5000,
    runTool: async (name) => {
      if (name === "read") {
        if (writesStarted > 0 && writesFinished < 2) readDuringWrite = true;
        activeReads += 1;
        maxReads = Math.max(maxReads, activeReads);
        await new Promise((resolve) => setTimeout(resolve, 60));
        activeReads -= 1;
        return { ok: true, text: "read" };
      }
      activeWrites += 1;
      writesStarted += 1;
      maxWrites = Math.max(maxWrites, activeWrites);
      await new Promise((resolve) => setTimeout(resolve, 60));
      activeWrites -= 1;
      writesFinished += 1;
      return { ok: true, text: "written" };
    },
  });
  assert.equal(outcome.ok, true, outcome.text);
  assert.match(outcome.text, /\[result\]\n9/);
  assert.ok(maxReads >= 2, "independent reads overlap");
  assert.ok(maxReads <= 4, `reads stay within the cap (${maxReads})`);
  assert.equal(maxWrites, 1, "writes never overlap");
  assert.equal(readDuringWrite, false, "a write blocks later reads until it ends");
});

test("code: time spent waiting for approval does not count against the program", async () => {
  const outcome = await runCodeProgram(`result = await tools.read({ path: "a.txt" });`, {
    workdir: os.tmpdir(),
    timeoutMs: 1000,
    runTool: async (_name, _args, _signal, control) => {
      const resume = control?.pause();
      // Longer than the program timeout: the wait on the person must not stop the program.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      resume?.();
      return { ok: true, text: "approved" };
    },
  });
  assert.equal(outcome.ok, true, outcome.text);
  assert.match(outcome.text, /\[result\]\napproved/);
});

test("code: store and load keep JSON values across calls and discard writes from a stopped run", async () => {
  const store = new Map<string, string>();
  const runTool = async () => ({ ok: true, text: "" });
  const first = await runCodeProgram(`
    await store("counts", { total: 3, items: ["a", "b"] }, "cached counts");
    const got = await load("counts");
    result = got.total + ":" + got.items.join(",");
  `, { workdir: os.tmpdir(), store, runTool });
  assert.equal(first.ok, true, first.text);
  assert.match(first.text, /\[result\]\n3:a,b/);
  assert.equal(store.has("counts"), true, "values are committed when the program finishes");

  const second = await runCodeProgram(`result = (await load("counts")).total;`, {
    workdir: os.tmpdir(), store, runTool,
  });
  assert.equal(second.ok, true, second.text);
  assert.match(second.text, /\[result\]\n3/);
  const missing = await runCodeProgram(`result = String(await load("missing"));`, {
    workdir: os.tmpdir(), store, runTool,
  });
  assert.match(missing.text, /\[result\]\nundefined/);

  const stopped = await runCodeProgram(`await store("partial", 1); await new Promise(() => {});`, {
    workdir: os.tmpdir(), store, timeoutMs: 1000, runTool,
  });
  assert.equal(stopped.ok, false);
  assert.equal(store.has("partial"), false, "a timed-out program commits nothing");

  const tooBig = await runCodeProgram(`
    let caught = "";
    try { await store("big", "x".repeat(520000)); } catch (err) { caught = err.message; }
    result = caught;
  `, { workdir: os.tmpdir(), store, runTool });
  assert.equal(tooBig.ok, true, tooBig.text);
  assert.match(tooBig.text, /at most 512000 characters/);
  assert.equal(store.has("big"), false);
});

test("code: policy refuses it in plan, asks in confirm, allows in autonomous and full", () => {
  assert.equal(decideBuiltinTool("code", {}, "plan").action, "deny");
  assert.equal(decideBuiltinTool("code", {}, "confirm").action, "ask");
  assert.equal(decideBuiltinTool("code", {}, "autonomous").action, "allow");
  assert.equal(decideBuiltinTool("code", {}, "full").action, "allow");
});

test("code tool: inner calls go through the gate and the file tools' own path rules", async () => {
  const home = tmp("nexon-code-home-");
  const cwd = tmp("nexon-code-cwd-");
  try {
    trustFolder(cwd, home);
    fs.writeFileSync(path.join(cwd, "a.txt"), "alpha\n");
    const seen: Array<{ command: string; tool?: string }> = [];
    const provider = new ScriptProvider([
      reply(null, [{
        id: "call_1",
        name: "code",
        arguments: {
          code: `const text = await tools.read({ path: "a.txt" }); result = text.trim();`,
        },
      }]),
      reply("done"),
    ]);
    const outputs: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "read through code",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => {
        if (kind === "tool_end" && (data as { name?: string }).name === "code") {
          outputs.push(String((data as { output?: unknown }).output ?? ""));
        }
      },
    });
    agent.setGate(async (command, tool) => {
      seen.push({ command, tool: tool?.name });
      return "allow";
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    const tools = provider.toolsSeen[0] as Array<{ function?: { name?: string } }>;
    assert.ok(tools.some((tool) => tool.function?.name === "code"), "code is offered to the model");
    assert.ok(seen.some((row) => row.tool === "code"), "the outer code call reaches the gate");
    assert.ok(seen.some((row) => row.tool === "read"), "the inner read also reaches the gate");
    assert.match(outputs.at(-1) ?? "", /\[result\][\s\S]*alpha/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code tool: a denied inner write does not touch the file and is reported to the program", async () => {
  const home = tmp("nexon-code-gate-home-");
  const cwd = tmp("nexon-code-gate-cwd-");
  try {
    trustFolder(cwd, home);
    fs.writeFileSync(path.join(cwd, "guard.txt"), "original\n");
    const provider = new ScriptProvider([
      reply(null, [{
        id: "call_1",
        name: "code",
        arguments: {
          code: `let note = ""; try { await tools.write({ path: "guard.txt", content: "changed" }); } catch (err) { note = err.message; } result = note;`,
        },
      }]),
      reply("done"),
    ]);
    const outputs: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "write through code",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => {
        if (kind === "tool_end" && (data as { name?: string }).name === "code") {
          outputs.push(String((data as { output?: unknown }).output ?? ""));
        }
      },
    });
    agent.setGate(async (_command, tool) => (tool?.name === "write" ? { deny: "user refused the write" } : "allow"));
    await agent.run();
    assert.equal(fs.readFileSync(path.join(cwd, "guard.txt"), "utf8"), "original\n");
    assert.match(outputs.at(-1) ?? "", /user refused the write/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code tool: store values persist across code calls in the same session", async () => {
  const home = tmp("nexon-code-store-home-");
  const cwd = tmp("nexon-code-store-cwd-");
  try {
    trustFolder(cwd, home);
    const provider = new ScriptProvider([
      reply(null, [{
        id: "call_1",
        name: "code",
        arguments: { code: `await store("answer", { value: 41 }); result = "saved";` },
      }]),
      reply(null, [{
        id: "call_2",
        name: "code",
        arguments: { code: `result = (await load("answer")).value + 1;` },
      }]),
      reply("done"),
    ]);
    const outputs: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "save and reuse state",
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
    assert.match(outputs[1], /\[result\]\n42/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code tool: disabled_tools and a sub-agent's tool list also restrict inner calls", async () => {
  const home = tmp("nexon-code-rules-home-");
  const cwd = tmp("nexon-code-rules-cwd-");
  const script = () => new ScriptProvider([
    reply(null, [{
      id: "call_1",
      name: "code",
      arguments: {
        code: `let note = ""; try { await tools.write({ path: "blocked.txt", content: "nope" }); } catch (err) { note = err.message; } result = note;`,
      },
    }]),
    reply("done"),
  ]);
  try {
    trustFolder(cwd, home);
    saveSettings({ disabled_tools: ["write"] }, home);
    const outputs: string[] = [];
    const disabledAgent = new Agent({
      sessionDir: path.join(cwd, "s1"),
      task: "write through code with write disabled",
      provider: script(),
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => {
        if (kind === "tool_end" && (data as { name?: string }).name === "code") {
          outputs.push(String((data as { output?: unknown }).output ?? ""));
        }
      },
    });
    disabledAgent.setGate(async () => "allow");
    await disabledAgent.run();
    assert.equal(fs.existsSync(path.join(cwd, "blocked.txt")), false, "disabled write cannot run through code");
    assert.match(outputs.at(-1) ?? "", /disabled in settings/);

    saveSettings({ disabled_tools: [] }, home);
    const allowedOutputs: string[] = [];
    const limitedAgent = new Agent({
      sessionDir: path.join(cwd, "s2"),
      task: "write through code outside its tool list",
      provider: script(),
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      allowedTools: ["code", "read", "write"].filter((name) => name !== "write"),
      onEvent: (kind, data) => {
        if (kind === "tool_end" && (data as { name?: string }).name === "code") {
          allowedOutputs.push(String((data as { output?: unknown }).output ?? ""));
        }
      },
    });
    limitedAgent.setGate(async () => "allow");
    await limitedAgent.run();
    assert.equal(fs.existsSync(path.join(cwd, "blocked.txt")), false, "a tool outside a sub-agent's list cannot run through code");
    assert.match(allowedOutputs.at(-1) ?? "", /not in this sub-agent's tool list/);
  } finally {
    saveSettings({ disabled_tools: [] }, home);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code tool: bash and MCP/plugin tools inside code use the same gate and hooks", async () => {
  const home = tmp("nexon-code-ext-home-");
  const cwd = tmp("nexon-code-ext-cwd-");
  try {
    trustFolder(cwd, home);
    const hookTools: string[] = [];
    const gateCalls: Array<{ tool?: string; command: string }> = [];
    const foreignCalls: Array<{ name: string; args: unknown }> = [];
    const mcpTool = {
      type: "function",
      function: {
        name: "mcp__demo__echo",
        description: "[MCP server: demo] Echo text",
        parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
      },
    };
    const provider = new ScriptProvider([
      reply(null, [{
        id: "call_1",
        name: "code",
        arguments: {
          code: `const a = await tools.bash({ command: "echo code-bash" });
const b = await tools["mcp__demo__echo"]({ text: "hi" });
result = (a.includes("code-bash") ? "bash-ok" : a) + "|" + b;`,
        },
      }]),
      reply("done"),
    ]);
    const outputs: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "bash and mcp through code",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0, bashTimeoutS: 20 },
      lazyTools: false,
      extraTools: [mcpTool],
      callTool: async (name, args) => {
        foreignCalls.push({ name, args });
        return { ok: true, text: `echo:${(args as { text?: string }).text ?? ""}` };
      },
      hooks: {
        preTool: async (_command, tool) => {
          hookTools.push(tool);
          return { blocked: false };
        },
      },
      onEvent: (kind, data) => {
        if (kind === "tool_end" && (data as { name?: string }).name === "code") {
          outputs.push(String((data as { output?: unknown }).output ?? ""));
        }
      },
    });
    agent.setGate(async (command, tool) => {
      gateCalls.push({ command, ...(tool ? { tool: tool.name } : {}) });
      return "allow";
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    const output = outputs.at(-1) ?? "";
    assert.match(output, /\[result\]\nbash-ok\|echo:hi/);
    assert.match(output, /"name":"bash"[^}]*"approval":"allowed"/);
    assert.match(output, /"name":"mcp__demo__echo"/);
    assert.deepEqual(foreignCalls, [{ name: "mcp__demo__echo", args: { text: "hi" } }]);
    assert.ok(hookTools.includes("code"), "outer code call reaches hooks");
    assert.ok(hookTools.includes("bash"), "inner bash reaches hooks");
    assert.ok(hookTools.includes("mcp__demo__echo"), "inner MCP tool reaches hooks");
    assert.ok(gateCalls.some((row) => row.tool === "code"), "outer code reaches the gate");
    assert.ok(gateCalls.some((row) => row.tool === undefined && row.command.includes("code-bash")), "inner bash reaches the gate");
    assert.ok(gateCalls.some((row) => row.tool === "mcp__demo__echo"), "inner MCP tool reaches the gate");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code tool: codeExtendedTools off keeps the legacy file-tool-only surface", async () => {
  const home = tmp("nexon-code-legacy-home-");
  const cwd = tmp("nexon-code-legacy-cwd-");
  try {
    trustFolder(cwd, home);
    const provider = new ScriptProvider([
      reply(null, [{
        id: "call_1",
        name: "code",
        arguments: { code: `result = typeof tools.bash + "," + typeof tools.read;` },
      }]),
      reply("done"),
    ]);
    const outputs: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "legacy code tools",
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
    assert.equal((await agent.run()).status, "done");
    assert.match(outputs.at(-1) ?? "", /\[result\]\nundefined,function/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code tool: a saved script runs by path with args and is refused when the hash or location fails", async () => {
  const home = tmp("nexon-code-script-home-");
  const cwd = tmp("nexon-code-script-cwd-");
  const scripts = path.join(home, "scripts");
  const scriptPath = path.join(scripts, "double.js");
  const scriptBody = `result = args && typeof args.n === "number" ? args.n * 2 : 0;`;
  const writeAllowlist = (contents: string): void => {
    fs.writeFileSync(path.join(scripts, SCRIPT_ALLOWLIST_FILE), JSON.stringify({ scripts: { "double.js": contents } }), "utf8");
  };
  try {
    trustFolder(cwd, home);
    fs.mkdirSync(scripts, { recursive: true });
    fs.writeFileSync(scriptPath, scriptBody, "utf8");
    writeAllowlist(crypto.createHash("sha256").update(scriptBody, "utf8").digest("hex"));

    const outputs: string[] = [];
    const makeAgent = (session: string, args: Record<string, unknown>): Agent => new Agent({
      sessionDir: path.join(cwd, session),
      task: "run a saved script",
      provider: new ScriptProvider([
        reply(null, [{ id: "call_1", name: "code", arguments: args }]),
        reply("done"),
      ]),
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => {
        if (kind === "tool_end" && (data as { name?: string }).name === "code") {
          outputs.push(String((data as { output?: unknown }).output ?? ""));
        }
      },
    });

    const okAgent = makeAgent("s1", { path: "double.js", args: { n: 21 } });
    okAgent.setGate(async () => "allow");
    assert.equal((await okAgent.run()).status, "done");
    assert.match(outputs.at(-1) ?? "", /\[result\]\n42/);

    const traversal = makeAgent("s2", { path: "../double.js" });
    traversal.setGate(async () => "allow");
    await traversal.run();
    assert.match(outputs.at(-1) ?? "", /may not contain "\.\."/);

    fs.writeFileSync(scriptPath, `${scriptBody}\n// changed`, "utf8");
    const tampered = makeAgent("s3", { path: "double.js", args: { n: 1 } });
    tampered.setGate(async () => "allow");
    await tampered.run();
    assert.match(outputs.at(-1) ?? "", /failed sha256 verification/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code tool: pictures read inside the program travel with the outer code result and event", async () => {
  const home = tmp("nexon-code-image-home-");
  const cwd = tmp("nexon-code-image-cwd-");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  try {
    trustFolder(cwd, home);
    fs.writeFileSync(path.join(cwd, "pixel.png"), png);
    const provider = new ScriptProvider([
      reply(null, [{
        id: "call_1",
        name: "code",
        arguments: {
          code: `const head = await tools.read({ path: "pixel.png" }); result = head.split("\\n")[0];`,
        },
      }]),
      reply("done"),
    ]);
    let eventImages: string[] | undefined;
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "read a picture through code",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      imageInput: () => true,
      onEvent: (kind, data) => {
        if (kind === "tool_end" && (data as { name?: string }).name === "code") {
          eventImages = (data as { images?: string[] }).images;
        }
      },
    });
    agent.setGate(async () => "allow");
    assert.equal((await agent.run()).status, "done");
    const second = provider.messagesSeen[1] ?? [];
    const toolMessage = second.find((message) => message.role === "tool" && message.tool_call_id === "call_1");
    assert.ok(Array.isArray(toolMessage?.content), "the outer code result keeps the inner image as a part");
    const images = (toolMessage.content as Array<{ type: string }>).filter((part) => part.type === "image_url");
    assert.equal(images.length, 1, "one image part reaches the model");
    assert.ok(eventImages?.[0]?.startsWith("data:image/png;base64,"), "the event carries the image for the tool row");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code: tools.<name>.safe resolves failures instead of throwing and keeps the loop going", async () => {
  const outcome = await runCodeProgram(`
    const paths = ["good", "bad"];
    const out = [];
    for (const name of paths) {
      const r = await tools.read.safe({ path: name });
      out.push(r.ok + ":" + r.text + (r.facts && r.facts.errorCode ? ":" + r.facts.errorCode : ""));
    }
    result = out.join("|");
  `, {
    workdir: os.tmpdir(),
    runTool: async (_name, args) => {
      const where = (args as { path?: string }).path;
      if (where === "bad") return { ok: false, text: "[read] missing", facts: { approval: "not-required", truncated: false, errorCode: "missing" } };
      return { ok: true, text: "fine" };
    },
  });
  assert.equal(outcome.ok, true, outcome.text);
  assert.match(outcome.text, /\[result\]\ntrue:fine\|false:\[read\] missing:missing/);
});

test("code tool: an inner read gets the whole file up to the wide budget, not the model's page", async () => {
  const home = tmp("nexon-code-wide-home-");
  const cwd = tmp("nexon-code-wide-cwd-");
  try {
    trustFolder(cwd, home);
    // 300 KB / 6000 lines: the direct-call read stops at 100 KB / 2000 lines, the program's read does not.
    const lines = Array.from({ length: 6000 }, (_, index) => `line-${String(index).padStart(4, "0")} ${"x".repeat(35)}`);
    fs.writeFileSync(path.join(cwd, "big.txt"), `${lines.join("\n")}\n`);
    const provider = new ScriptProvider([
      reply(null, [{
        id: "call_1",
        name: "code",
        arguments: {
          code: `const text = await tools.read({ path: "big.txt" }); result = text.length + ":" + text.includes("line-5999") + ":" + text.includes("[truncated");`,
        },
      }]),
      reply("done"),
    ]);
    const outputs: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "read a large file through code",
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
    assert.match(outputs.at(-1) ?? "", /\[result\]\n(\d+):true:false/);
    const shown = /\[result\]\n(\d+):/.exec(outputs.at(-1) ?? "");
    assert.ok(Number(shown?.[1] ?? 0) > 200_000, "the full 300 KB file reaches the program");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code tool: captures inner diffs, subcall summaries, readBeforeWrite, and bash exit prefix", async () => {
  const home = tmp("nexon-code-diffs-home-");
  const cwd = tmp("nexon-code-diffs-cwd-");
  fs.writeFileSync(path.join(cwd, "a.txt"), "hello\n", "utf8");
  const toolEnds: Array<Record<string, unknown>> = [];
  const innerToolEvents: string[] = [];
  try {
    const provider = new ScriptProvider([
      reply(null, [{
        id: "c1",
        name: "code",
        arguments: {
          rationale: "edit a.txt and check exit status",
          code: [
            `const r = await tools.read({ path: "a.txt" });`,
            `await tools.edit({ path: "a.txt", edits: [{ oldText: "hello", newText: "world" }] });`,
            `await tools.write({ path: "b.txt", content: "new file\\n" });`,
            `const sh = await tools.bash.safe({ command: "node -e \\"console.log('out'); process.exit(3)\\"", description: "nonzero" });`,
            `return { r: r.slice(0, 20), shOk: sh.ok, shHead: sh.text.slice(0, 30) };`,
          ].join("\n"),
        },
      }]),
      reply("done"),
    ]);
    const agent = new Agent({
      sessionDir: path.join(home, "session"),
      task: "edit and test",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => {
        const row = (data ?? {}) as Record<string, unknown>;
        if (kind === "tool_end") {
          if (row.name === "code") toolEnds.push(row);
          else innerToolEvents.push(String(row.name));
        }
      },
    });
    agent.setGate(async () => "allow");
    assert.equal((await agent.run()).status, "done");
    assert.deepEqual(innerToolEvents, [], "inner sub-calls still do not spam standalone top-level tool events");
    assert.equal(toolEnds.length, 1);
    const ev = toolEnds[0];
    const diffs = ev.diffs as Array<{ path: string; additions: number; deletions: number }>;
    assert.equal(diffs.length, 2, "both edit and write diffs are attached to the outer code event");
    assert.equal(diffs[0]?.path, "a.txt");
    assert.equal(diffs[0]?.additions, 1);
    assert.equal(diffs[0]?.deletions, 1);
    assert.equal(diffs[1]?.path, "b.txt");
    const subcallList = ev.subcallList as Array<{ id?: string; name: string; ok: boolean; status?: string; diffPath?: string }>;
    assert.deepEqual(subcallList.map((row) => row.name), ["read", "edit", "write", "bash"]);
    assert.ok(subcallList.every((row) => /^c1:code:\d+$/.test(row.id ?? "")), "subcall ids follow <parent>:code:<n>");
    assert.equal(subcallList[1]?.diffPath, "a.txt");
    assert.equal(subcallList[3]?.ok, false);
    assert.equal(subcallList[3]?.status, "exit 3");
    assert.match(String(ev.output ?? ""), /\[bash\]\[exit 3\]/, "non-zero bash failure starts with explicit exit tag");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code: throws ToolCallError with toolName, enforces subcall quota, and flags outputTruncated", async () => {
  const cwd = tmp("nexon-code-hardening-");
  try {
    // 1. ToolCallError shape and instanceof inside sandbox.
    const errRun = await runCodeProgram(
      `try { await tools.read({ path: "missing.txt" }); } catch (err) { return { isTce: err instanceof ToolCallError, name: err.name, toolName: err.toolName, code: err.code }; }`,
      {
        workdir: cwd,
        runTool: async () => ({ ok: false, text: "nope", facts: { errorCode: "tool-failed" } }),
      },
    );
    assert.equal(errRun.ok, true, errRun.text);
    assert.match(errRun.text, /"isTce":true/);
    assert.match(errRun.text, /"toolName":"read"/);
    assert.match(errRun.text, /"code":"tool-failed"/);

    // 2. Timeout-scaled sub-call quota stops runaway loops even inside try/catch.
    let calls = 0;
    const quotaRun = await runCodeProgram(
      `for (let i = 0; i < 10; i++) { try { await tools.read({ path: "a" }); } catch {} } return "unreachable";`,
      {
        workdir: cwd,
        timeoutMs: 60_000,
        maxSubCallsPerMinute: 2,
        runTool: async () => {
          calls += 1;
          return { ok: true, text: "ok" };
        },
      },
    );
    assert.equal(quotaRun.ok, false);
    assert.equal(quotaRun.errorCode, "subcall-limit");
    assert.equal(calls, 2, "call 3 was never dispatched");
    assert.match(quotaRun.text, /exceeded its limit of 2 tool calls/);

    // 3. Truncated logs set outputTruncated: true.
    const truncRun = await runCodeProgram(
      `for (let i = 0; i < 250; i++) console.log("line-" + i); return "ok";`,
      { workdir: cwd, runTool: async () => ({ ok: true, text: "ok" }) },
    );
    assert.equal(truncRun.ok, true);
    assert.equal(truncRun.outputTruncated, true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code: confirm-mode approval covers routine inner writes but keeps hard guards prompting", async () => {
  const dir = tmp("nexon-code-approval-");
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  store.patch(record.id, { mode: "confirm" });
  const provider = new ScriptProvider([
    reply(null, [{
      id: "c-app",
      name: "code",
      arguments: {
        rationale: "write two files",
        code: [
          `await tools.write({ path: "one.txt", content: "1\\n" });`,
          `await tools.write({ path: "two.txt", content: "2\\n" });`,
          `return "ok";`,
        ].join("\n"),
      },
    }]),
    reply("done"),
  ]);
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  const events: UiEvent[] = [];
  const approvals: UiEvent[] = [];
  const unsubscribe = controller.subscribe((event) => {
    events.push(event);
    if (event.type === "approval_request") {
      approvals.push(event);
      controller.approve(String(event.id), true);
    }
  });
  try {
    controller.send("go");
    const deadline = Date.now() + 10_000;
    while (!events.some((event) => event.type === "idle") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(events.some((event) => event.type === "idle"), "turn completed");
    assert.equal(approvals.length, 1, "only outer code prompts once; routine inner writes reuse approval");
    assert.equal(fs.readFileSync(path.join(work, "one.txt"), "utf8"), "1\n");
    assert.equal(fs.readFileSync(path.join(work, "two.txt"), "utf8"), "2\n");
  } finally {
    unsubscribe();
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("prompt: code-only surface places rules and example ahead of the tool list", () => {
  const home = tmp("nexon-code-prompt-");
  try {
    const prompt = RUNTIME_PROMPT(
      path.join(home, "transcript.json"),
      { home, cwd: home },
      undefined,
      {},
      true,
      true,
      ["code", "ask"],
      ["read", "bash"],
      false,
      true,
    );
    const ruleAt = prompt.indexOf("Code-only surface:");
    const toolsAt = prompt.indexOf("Tools:");
    assert.ok(ruleAt >= 0 && toolsAt > ruleAt, "code-only rules appear before the Tools list");
    assert.match(prompt, /Example:\s*`code\(\{/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
