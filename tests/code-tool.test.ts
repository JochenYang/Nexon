import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { parseCodeArguments, runCodeProgram } from "../src/code-runner.js";
import { decideBuiltinTool } from "../src/policy.js";
import type { Provider } from "../src/provider.js";
import { saveSettings, trustFolder } from "../src/session.js";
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
  scripts: ModelReply[];
  constructor(scripts: ModelReply[]) {
    this.scripts = scripts;
  }
  async chat(_messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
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
