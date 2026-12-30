import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Agent } from "../src/agent.js";
import { Transcript } from "../src/transcript.js";
import { truncateMiddle, filterEnv, runBash } from "../src/bash.js";
import { costOf, statusLine, loadConfig, newMeta } from "../src/config.js";
import { RUNTIME_PROMPT, AGENT_TOOL, BASH_TOOL } from "../src/prompt.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "nexon-test-"));

function reply(text: string | null, toolCalls: ModelReply["toolCalls"] = [], usage: ModelReply["usage"] = {
  promptTokens: 100, completionTokens: 20, cachedPromptTokens: 0,
}): ModelReply {
  return { content: text, toolCalls, usage };
}

/** A scripted provider: returns canned replies in order, records what it saw. */
class ScriptProvider implements Provider {
  replies: ModelReply[];
  seen: ChatMessage[][] = [];
  constructor(replies: ModelReply[]) { this.replies = replies; }
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.seen.push(structuredClone(messages));
    return this.replies.shift() ?? reply("done");
  }
}

test("runtime prompt stays concise and names the tools", () => {
  // A home and a folder that are not trusted, so what is measured is the prompt itself and not
  // whatever memory this machine's own home happens to hold for the folder the tests run in.
  const p = RUNTIME_PROMPT("/x/transcript.json", { home: "/nonexistent-nexon-home", cwd: "/nonexistent-nexon-cwd" });
  const words = p.split(/\s+/).length;
  // The bound is what the prompt is allowed to be, not what it was when it was first written: the
  // Plan paragraph carries the rules of the todo list the page draws (one list per task, statuses
  // that are true, an omitted block that keeps the list, an empty array that takes it off the
  // screen, a fence that is always closed). Shortening it means dropping a rule the page depends on.
  // 680 rather than 450: the Scope / Implementation / Validation / Communication /
  // Independent judgment sections are behaviour rules the model acts on (read-only scope,
  // independent evidence, stop conditions, failure-first reporting, no reflexive agreement).
  // The 450 bound was already exceeded (483) before those sections were added.
  assert.ok(words >= 150 && words <= 680, `prompt words=${words}`);
  assert.match(p, /Tools: agent, send_message, goal, task, ask, render_widget, present_plan, computer, browser, bash, code, read, write, edit, grep, find, fetch, websearch, skill_search, session_search, plugin, update_steps, tool_search\./);
  assert.ok(!p.includes("Memory:"), "a folder that is not trusted is told nothing about memory");
  assert.match(p, /transcript\.json/);
  assert.match(p, /never use mkdir, touch, tee, heredocs or shell redirection/, "files are made with write, not the shell");
  assert.match(String((BASH_TOOL() as { function: { description: string } }).function.description), /use write or edit/,
    "the bash tool says not to create files with the shell");
  assert.equal((BASH_TOOL() as { function: { name: string } }).function.name, "bash");
});

test("the agent tool describes a task for a fresh context and the report it brings back", () => {
  const text = String((AGENT_TOOL([]) as { function: { description: string } }).function.description);
  assert.match(text, /fresh-context sub-agent/);
  assert.match(text, /does not see this conversation/);
  assert.match(text, /what counts as done/);
  assert.match(text, /never invent or predict/);
  // The task itself is a parameter, not a file written to the folder and read back.
  const parameters = (AGENT_TOOL([]) as { function: { parameters: { required: string[] } } }).function.parameters;
  assert.deepEqual(parameters.required, ["description", "prompt"]);
});

test("filterEnv drops secrets by default and honors inherit=core", () => {
  const env = { PATH: "/bin", HOME: "/root", OPENAI_API_KEY: "sk-secret", MY_TOKEN: "t", OTHER: "v" } as NodeJS.ProcessEnv;
  const filtered = filterEnv(env, { ignoreDefaultExcludes: false });
  assert.ok(!("OPENAI_API_KEY" in filtered));
  assert.ok(!("MY_TOKEN" in filtered));
  assert.equal(filtered.OTHER, "v");
  const core = filterEnv(env, { inherit: "core" });
  assert.equal(core.PATH, "/bin");
  assert.ok(!("OTHER" in core));
});

test("truncateMiddle keeps head, tail and a truncation marker", () => {
  const r = truncateMiddle("0123456789".repeat(10), 20, "/tmp/full.txt");
  assert.equal(r.truncated, true);
  assert.ok(r.text.length <= 20, "hard length limit respected");
  assert.ok(r.text.startsWith("0"), "head kept");
  assert.ok(r.text.includes("…") || r.text.includes("trunc"), "a truncation marker is present");
  assert.ok(r.text.endsWith("9"), "tail kept");
});

test("truncateMiddle tells the model how to page through the saved full output", () => {
  const r = truncateMiddle("0123456789".repeat(100), 400, "/tmp/full.txt");
  assert.equal(r.truncated, true);
  assert.match(r.text, /full output: \/tmp\/full\.txt/);
  assert.match(r.text, /grep that file first, then read the range/);
  assert.match(r.text, /do not print the whole file/);
});

test("costOf computes input/output/cached correctly", () => {
  const cost = costOf(2_000_000, 500_000, 1_000_000, { input: 2, output: 8, cachedInput: 0.5 });
  // 1M fresh * $2 + 1M cached * $0.5 + 0.5M out * $8 = 2 + 0.5 + 4 = 6.5
  assert.equal(Number(cost.toFixed(4)), 6.5);
});

test("statusLine carries turn, tokens, cost, elapsed", () => {
  const meta = newMeta();
  meta.turn = 3; meta.inputTokens = 1000; meta.outputTokens = 200;
  const cfg = loadConfig();
  const line = statusLine(meta, 1200, cfg);
  assert.match(line, /turn 3/);
  assert.match(line, /1000/);
  assert.match(line, /\$0/);
});

test("runBash executes a command and reports exit code", async () => {
  const r = await runBash("printf hello; exit 0", process.cwd(), 5, {});
  assert.equal(r.output, "hello");
  assert.equal(r.exitCode, 0);
  const r2 = await runBash("exit 7", process.cwd(), 5, {});
  assert.equal(r2.exitCode, 7);
});

test("Transcript adopts model edits but ignores invalid JSON", () => {
  const dir = tmp();
  const file = path.join(dir, "t.json");
  const t = new Transcript(file, [{ role: "system", content: "s" }, { role: "user", content: "u" }]);
  t.save();
  assert.equal(t.adoptEdit(), false, "no edit yet");
  // A valid edit keeps the system message first.
  fs.writeFileSync(file, JSON.stringify([{ role: "system", content: "s" }, { role: "user", content: "edited" }]));
  assert.equal(t.adoptEdit(), true);
  assert.equal(t.get()[1].content, "edited");
  // Invalid edits are ignored: dropping the system prompt, bad role, and bad JSON.
  fs.writeFileSync(file, JSON.stringify([{ role: "user", content: "no system" }]));
  assert.equal(t.adoptEdit(), false, "edit that drops system message is rejected");
  fs.writeFileSync(file, "not json");
  assert.equal(t.adoptEdit(), false, "invalid edit ignored");
  assert.equal(t.get()[1].content, "edited", "state preserved");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("agent loop: calls bash tool, appends result and status, then finishes", async () => {
  const dir = tmp();
  const work = tmp();
  const tc = { id: "call_1", name: "bash", arguments: { command: "printf OK", description: "Print OK" } };
  const provider = new ScriptProvider([
    reply(null, [tc]), // turn 1: call tool
    reply("Created and verified the file."), // turn 2: finish
  ]);
  const agent = new Agent({
    sessionDir: path.join(dir, "session"),
    task: "print OK",
    provider,
    configOverride: { workdir: work, maxTurns: 10 },
  });
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.match(result.reply, /Created and verified/);
  assert.equal(result.meta.bashCalls, 1);
  assert.equal(provider.seen.length, 2);
  // second call must include the tool result and the status line
  const second = provider.seen[1];
  assert.ok(second.some((m) => m.role === "tool" && String(m.content).includes("OK")));
  assert.ok(second.some((m) => m.role === "user" && String(m.content).includes("[nexon]")));
  // transcript.json on disk has the full conversation
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "session", "transcript.json"), "utf8"));
  assert.ok(saved.length >= 5);
  assert.ok(fs.existsSync(path.join(dir, "session", "log", "result.md")));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

test("agent loop: respects maxTurns when model keeps calling tools", async () => {
  const dir = tmp();
  const tc = { id: "c", name: "bash", arguments: { command: "true", description: "Do nothing" } };
  // 5 identical tool-calling replies
  const provider = new ScriptProvider(Array.from({ length: 5 }, () => reply(null, [tc])));
  const agent = new Agent({
    sessionDir: path.join(dir, "s"),
    task: "loop",
    provider,
    configOverride: { maxTurns: 3, workdir: dir },
  });
  const result = await agent.run();
  assert.equal(result.status, "max_turns");
  assert.equal(result.meta.turn, 3);
  // Three model calls: two tool rounds, then the final tool-less wrap-up step.
  assert.equal(result.meta.bashCalls, 2, "the last allowed call is a wrap-up, not another tool round");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("agent loop: no turn cap by default, so a long task is not stopped by an iteration count", async () => {
  assert.equal(loadConfig().maxTurns, 0, "the default config sets no loop cap");
  const dir = tmp();
  try {
    const call = { id: "g", name: "goal", arguments: { action: "get" } };
    // 70 tool-calling replies: more than the old default cap of 60.
    const provider = new ScriptProvider([
      ...Array.from({ length: 70 }, () => reply(null, [call])),
      reply("finally done"),
    ]);
    const agent = new Agent({
      sessionDir: path.join(dir, "s"),
      task: "long task",
      provider,
      configOverride: { workdir: dir, stallThreshold: 0 },
    });
    const result = await agent.run();
    assert.equal(result.status, "done", "the long task ran to completion");
    assert.equal(result.meta.turn, 71, "every model call ran; none was cut off at 60");
    assert.equal(result.reply, "finally done");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent loop: adopts a transcript edit made via the bash tool (model manages its own context)", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  const tfile = path.join(session, "transcript.json");
  // turn 1: model calls bash to append a note to its own transcript
  const editCmd = `node -e 'const fs=require("fs");const f=process.argv[1];const a=JSON.parse(fs.readFileSync(f));a.push({role:"user",content:"[model-edited note]"});fs.writeFileSync(f,JSON.stringify(a));' "${tfile}"`;
  const tc = { id: "c1", name: "bash", arguments: { command: editCmd, description: "Add a note to context" } };
  const provider = new ScriptProvider([reply(null, [tc]), reply("done")]);
  const agent = new Agent({ sessionDir: session, task: "edit ctx", provider, configOverride: { workdir: dir } });
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.ok(result.meta.transcriptEdits >= 1, "an edit was adopted");
  const saved = JSON.parse(fs.readFileSync(tfile, "utf8"));
  assert.ok(saved.some((m: ChatMessage) => String(m.content).includes("[model-edited note]")));
  fs.rmSync(dir, { recursive: true, force: true });
});
