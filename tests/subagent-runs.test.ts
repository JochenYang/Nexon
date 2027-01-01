import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { startServer, type RunningServer } from "../src/server.js";
import { forkSession } from "../src/fork.js";
import { SessionStore, saveSettings } from "../src/session.js";
import { searchSessions } from "../src/search.js";
import { collectStats } from "../src/stats.js";
import {
  alive, readRuns, readTrace, requestStop, RUN_FOLDER_LIMIT, stopPath, traceToUiEvents, TRACE_LINE_LIMIT,
} from "../src/subagent-runs.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply, Usage } from "../src/types.js";
import { lastPersonText } from "./fixtures/messages.js";
import { isControllerCall } from "./fixtures/naming.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
// A child started from a task's workdir cannot resolve `tsx` by name: the workdir has no
// node_modules. The loader is named by its absolute URL so every spawned CLI finds it.
const tsxLoader = pathToFileURL(path.join(repoRoot, "node_modules", "tsx", "dist", "loader.mjs")).href;
const usage: Usage = { promptTokens: 8, completionTokens: 4, cachedPromptTokens: 0 };

function tempDir(prefix = "nexon-subagent-runs-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function id(): string {
  return "0123456789ab";
}

/** The process number of a process that has just ended: nothing alive has it any more. */
function deadPid(): number {
  return spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" }).pid ?? 0;
}

function runFile(folder: string, runId: string, body: Record<string, unknown>): string {
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${runId}.json`);
  fs.writeFileSync(file, JSON.stringify(body), "utf8");
  return file;
}

function validRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: id(), name: "worker", description: "one task", parent: null, pid: 4242,
    startedAt: 1_700_000_000, status: "done", endedAt: 1_700_000_010, durationMs: 10_000,
    toolCalls: 2, modelCalls: 3, ...overrides,
  };
}

// ---------- W2: reading and converting ----------

test("readRuns skips broken files and bounds every field", () => {
  const folder = tempDir();
  try {
    runFile(folder, id(), validRun());
    runFile(folder, "bbbbbbbbbbbb", { ...validRun({ id: "bbbbbbbbbbbb" }), status: "weird" });
    runFile(folder, "cccccccccccc", { ...validRun({ id: "cccccccccccc" }), startedAt: "soon" });
    runFile(folder, "dddddddddddd", {
      ...validRun({ id: "dddddddddddd" }), name: "n".repeat(500), description: "d".repeat(500),
      durationMs: -1, toolCalls: 1e20, modelCalls: -2,
    });
    // Not a registration file at all.
    fs.writeFileSync(path.join(folder, "notes.json"), JSON.stringify(validRun()), "utf8");
    fs.writeFileSync(path.join(folder, "short.json"), JSON.stringify(validRun()), "utf8");
    fs.writeFileSync(path.join(folder, "ABCDEF012345.json"), JSON.stringify(validRun({ id: "ABCDEF012345" })), "utf8");
    fs.writeFileSync(path.join(folder, "eeeeeeeeeeee.json"), "{not json", "utf8");

    const runs = readRuns(folder);
    const ids = runs.map((run) => run.id).sort();
    assert.deepEqual(ids, [id(), "dddddddddddd"]);
    const bounded = runs.find((run) => run.id === "dddddddddddd")!;
    assert.equal(bounded.name.length, 120);
    assert.equal(bounded.description.length, 200);
    assert.equal(bounded.durationMs, null);
    assert.equal(bounded.toolCalls, 1_000_000_000);
    assert.equal(bounded.modelCalls, null);
    assert.deepEqual(readRuns(path.join(folder, "missing")), []);
  } finally {
    cleanup(folder);
  }
});

test("readTrace leaves a half-written last line for later, and converts every event", () => {
  const folder = tempDir();
  const file = path.join(folder, "trace.jsonl");
  try {
    const long = "x".repeat(7_000);
    const lines: Array<Record<string, unknown>> = [
      { k: "task", d: { text: "do it" }, at: 10 },
      { k: "model_start", d: {}, at: 11 },
      { k: "text", d: { delta: "hi" }, at: 12 },
      { k: "reasoning", d: { delta: "think" }, at: 13 },
      { k: "model_call", d: { usage, durationMs: 5, toolCalls: 1, prefix: "first" }, at: 14 },
      { k: "tool_start", d: { name: "bash", args: { command: "echo hi" } } },
      { k: "tool_output", d: { delta: "out" } },
      { k: "tool_end", d: { name: "bash", args: { command: "echo hi" }, output: long, ok: true, status: "exit 0" } },
      { k: "todo", d: { todos: [{ text: "a", status: "completed" }] } },
      { k: "context_edit", d: { tokens: 99 } },
      { k: "compaction", d: { removed: 2, summary: "s", restored: 1, automatic: true, usage: 5, window: 10 } },
      { k: "compaction_start", d: { automatic: true, usage: 5, window: 10 } },
      { k: "compaction_failed", d: { automatic: false, error: "e".repeat(400) } },
      { k: "stall_warning", d: { streak: 2 } },
      { k: "done", d: { status: "done" } },
      { k: "stream", d: { type: "delta" } },
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");

    const read = readTrace(file, {});
    assert.equal(read.records.length, lines.length);
    assert.equal(read.cursor, lines.length);
    const events = traceToUiEvents(read.records);
    assert.deepEqual(events.map((event) => event.type), [
      "user", "thinking", "text", "reasoning_delta", "model_call", "tool_start", "tool_output",
      "tool_end", "todo", "context_edit", "compaction", "compaction_start", "compaction_failed",
      "stall_warning",
    ]);
    assert.equal(events[0].text, "do it");
    assert.equal(events[0].line, 1);
    assert.equal(events[3].delta, "think");
    assert.equal(events[4].turn, 1);
    assert.equal(events[7].output.length, 6_000);
    assert.equal(events[7].truncated, true);
    assert.equal(events[12].error.length, 300);

    // A cursor after a middle line skips what was already read.
    const middle = readTrace(file, { after: 5 });
    assert.equal(middle.records[0].line, 6);
    assert.equal(middle.cursor, lines.length);

    // One line, whole, is the full output.
    const one = readTrace(file, { line: 8 });
    const whole = traceToUiEvents(one.records, { truncate: false });
    assert.equal(whole.length, 1);
    assert.equal(whole[0].output.length, 7_000);
    assert.equal(whole[0].truncated, undefined);

    // A half-written tail is not read; the rest of the line is read once it lands.
    const tail = JSON.stringify({ k: "text", d: { delta: "half" }, at: 20 });
    fs.appendFileSync(file, tail.slice(0, 6), "utf8");
    const partial = readTrace(file, {});
    assert.equal(partial.records.length, lines.length);
    assert.equal(partial.cursor, lines.length);
    fs.appendFileSync(file, tail.slice(6) + "\n", "utf8");
    const complete = readTrace(file, { after: partial.cursor });
    assert.equal(complete.records.length, 1);
    assert.equal(complete.records[0].line, lines.length + 1);
    assert.equal(complete.records[0].k, "text");
  } finally {
    cleanup(folder);
  }
});

// ---------- W1: a run registers itself ----------

interface Body {
  messages?: Array<{ role?: string; content?: unknown }>;
  stream?: boolean;
}

interface ModelServer {
  url: string;
  close: () => Promise<void>;
}

/**
 * A model endpoint that answers with a scripted reply. Replies are streamed when the client asks
 * for it, so the trace carries the model's own `text` events; `thought` is streamed first, in
 * pieces, the way a provider sends what the model is thinking.
 */
async function modelServer(replyFor: (messages: ChatMessage[], call: number) => (ModelReply & { thought?: string }) | "hang"): Promise<ModelServer> {
  let calls = 0;
  const sockets = new Set<import("node:net").Socket>();
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
    req.on("end", () => {
      let body: Body = {};
      try { body = JSON.parse(raw) as Body; } catch { /* answered below */ }
      calls += 1;
      const reply = replyFor((body.messages ?? []) as ChatMessage[], calls);
      if (reply === "hang") return;
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const piece of reply.thought?.match(/.{1,4}/gs) ?? []) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: piece } }] })}\n\n`);
        }
        for (const call of reply.toolCalls) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{
            index: 0, id: call.id, type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
          }] } }] })}\n\n`);
        }
        const content = String(reply.content ?? "");
        for (const piece of content.match(/.{1,4}/gs) ?? []) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: reply.toolCalls.length ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: reply.usage.promptTokens, completion_tokens: reply.usage.completionTokens },
        })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: reply.content, ...(reply.toolCalls.length
          ? { tool_calls: reply.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) }
          : {}) }, finish_reason: reply.toolCalls.length ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: reply.usage.promptTokens, completion_tokens: reply.usage.completionTokens },
      }));
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

test("readTrace hands a long record over in parts, and says when a part was full", () => {
  const folder = tempDir();
  const file = path.join(folder, "trace.jsonl");
  try {
    // Seven events, with a blank line and a broken one among them: those hold nothing and are
    // passed over rather than read forever.
    const rows = [
      JSON.stringify({ k: "model_start", d: {}, at: 1 }),
      "",
      JSON.stringify({ k: "text", d: { delta: "a" }, at: 2 }),
      "{ not json",
      JSON.stringify({ k: "text", d: { delta: "b" }, at: 3 }),
      JSON.stringify({ k: "text", d: { delta: "c" }, at: 4 }),
      JSON.stringify({ k: "text", d: { delta: "d" }, at: 5 }),
      JSON.stringify({ k: "text", d: { delta: "e" }, at: 6 }),
      JSON.stringify({ k: "text", d: { delta: "f" }, at: 7 }),
    ];
    fs.writeFileSync(file, rows.join("\n") + "\n", "utf8");

    // Without a limit the whole record is one part, and nothing is left.
    const all = readTrace(file, {});
    assert.equal(all.records.length, 7);
    assert.equal(all.more, false);

    const seen: string[] = [];
    let after = 0;
    let parts = 0;
    for (;;) {
      const part = readTrace(file, { after, limit: 3 });
      parts += 1;
      assert.ok(parts < 10, "the parts never end");
      seen.push(...part.records.map((record) => (record.k === "text" ? String((record.d as { delta?: string }).delta) : record.k)));
      if (!part.more) break;
      assert.ok(part.cursor > after, "a full part that moves the cursor nowhere would be read forever");
      after = part.cursor;
    }
    assert.deepEqual(seen, ["model_start", "a", "b", "c", "d", "e", "f"]);
    assert.equal(parts, 3);
    assert.equal(after, 8);

    // A part is read from where the last one stopped: the lines before it are not handed over twice.
    const third = readTrace(file, { after: 6, limit: 3 });
    assert.deepEqual(third.records.map((record) => record.line), [7, 8, 9]);
    assert.equal(third.more, false);
    assert.equal(third.cursor, 9);
  } finally {
    cleanup(folder);
  }
});

test("a converted event carries when it happened, so a step read back still says how long it took", () => {
  const folder = tempDir();
  try {
    const file = path.join(folder, "trace.jsonl");
    fs.writeFileSync(file, [
      JSON.stringify({ k: "tool_start", d: { name: "read", args: { path: "a.txt" } }, at: 100.5 }),
      JSON.stringify({ k: "tool_output", d: { delta: "out" }, at: 101 }),
      JSON.stringify({ k: "tool_end", d: { name: "read", args: { path: "a.txt" }, output: "out", ok: true, status: "" }, at: 103.25 }),
      JSON.stringify({ k: "text", d: { delta: "done" }, at: 104 }),
      // A line that says nothing of when it happened makes the page say now, as it would have live.
      JSON.stringify({ k: "text", d: { delta: "!" } }),
    ].join("\n") + "\n", "utf8");
    const events = traceToUiEvents(readTrace(file, {}).records);
    assert.deepEqual(events.map((event) => event.type), ["tool_start", "tool_output", "tool_end", "text", "text"]);
    assert.deepEqual(events.map((event) => event.at), [100.5, 101, 103.25, 104, undefined]);
  } finally {
    cleanup(folder);
  }
});

test("a converted tool event keeps which call it is, so parallel calls end on their own rows", () => {
  const folder = tempDir();
  try {
    const file = path.join(folder, "trace.jsonl");
    fs.writeFileSync(file, [
      JSON.stringify({ k: "tool_start", d: { name: "read", args: { path: "a.md" }, callId: "call_a" }, at: 1 }),
      JSON.stringify({ k: "tool_start", d: { name: "read", args: { path: "b.md" }, callId: "call_b" }, at: 1.1 }),
      JSON.stringify({ k: "tool_output", d: { delta: "out", callId: "call_a" }, at: 1.2 }),
      JSON.stringify({ k: "tool_end", d: { name: "read", args: { path: "a.md" }, callId: "call_a", output: "out", ok: true, status: "" }, at: 2 }),
      // A call that records no id says nothing of one, and the page pairs it as it did before.
      JSON.stringify({ k: "tool_start", d: { name: "bash", args: { command: "ls" } }, at: 3 }),
      JSON.stringify({ k: "tool_end", d: { name: "bash", args: { command: "ls" }, output: "", ok: true, status: "exit 0" }, at: 4 }),
    ].join("\n") + "\n", "utf8");
    const events = traceToUiEvents(readTrace(file, {}).records);
    assert.deepEqual(events.map((event) => event.callId), ["call_a", "call_b", "call_a", "call_a", undefined, undefined]);
  } finally {
    cleanup(folder);
  }
});

test("a long output is cut in the middle: how it ends stays, because that is where an error is", () => {
  const folder = tempDir();
  try {
    const file = path.join(folder, "trace.jsonl");
    const whole = `${"a".repeat(6_900)}\nerror: the build failed at the last step`;
    fs.writeFileSync(file, `${JSON.stringify({ k: "tool_end", d: { name: "bash", args: {}, output: whole, ok: false, status: "exit 1" }, at: 5 })}\n`, "utf8");
    const [cut] = traceToUiEvents(readTrace(file, {}).records);
    assert.equal(cut.truncated, true);
    assert.ok(cut.output.length <= 6_000);
    assert.ok(String(cut.output).endsWith("error: the build failed at the last step"));
    assert.ok(String(cut.output).startsWith("a"));
    // An output that fits is not touched.
    fs.writeFileSync(file, `${JSON.stringify({ k: "tool_end", d: { name: "bash", args: {}, output: "short", ok: true, status: "" }, at: 5 })}\n`, "utf8");
    const [kept] = traceToUiEvents(readTrace(file, {}).records);
    assert.equal(kept.output, "short");
    assert.equal(kept.truncated, undefined);
  } finally {
    cleanup(folder);
  }
});

function writeConfigFile(file: string, url: string): string {
  fs.writeFileSync(file, JSON.stringify({ apiBase: `${url}/v1`, apiKeyEnv: "NEXON_TEST_API", model: "test-model" }), "utf8");
  return file;
}

function writeConfig(home: string, url: string): string {
  return writeConfigFile(path.join(home, "config.json"), url);
}

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], home: string, extraEnv: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", tsxLoader, path.join(repoRoot, "src", "cli.ts"), ...args], {
      cwd: repoRoot,
      env: {
        ...process.env,
        NEXON_HOME: home,
        NEXON_TEST_API: "test-key",
        NEXON_WORKER_MODEL: "",
        NEXON_WORKER_PROVIDER: "",
        NEXON_SUBAGENT_PARENT: "",
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function traceLines(folder: string, runId: string): Array<Record<string, unknown>> {
  const file = path.join(folder, `${runId}.jsonl`);
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

function registrations(folder: string): Array<Record<string, unknown>> {
  return fs.readdirSync(folder)
    .filter((name) => /^[0-9a-f]{12}\.json$/.test(name))
    .map((name) => JSON.parse(fs.readFileSync(path.join(folder, name), "utf8")) as Record<string, unknown>);
}

test("a task with NEXON_SUBAGENTS registers itself and records its steps", async () => {
  const home = tempDir();
  const work = tempDir("nexon-subagent-work-");
  const folder = path.join(home, "registrations");
  const model = await modelServer((messages) => {
    if (messages.some((message) => message.role === "tool")) {
      return { content: "finished", toolCalls: [], usage };
    }
    return {
      content: "working",
      toolCalls: [{ id: "call_1", name: "bash", arguments: { command: "echo hi", description: "say hi" } }],
      usage,
    };
  });
  try {
    const config = writeConfig(home, model.url);
    const sessionDir = path.join(home, "session");
    const run = await runCli(
      ["--task", "say hi", "--workdir", work, "--config", config, "--trust", "--quiet", "--session", sessionDir],
      home,
      { NEXON_SUBAGENTS: folder },
    );
    assert.equal(run.status, 0, run.stderr);

    const runs = readRuns(folder);
    assert.equal(runs.length, 1);
    const [entry] = runs;
    assert.match(entry.id, /^[0-9a-f]{12}$/);
    assert.equal(entry.name, "general-purpose");
    assert.equal(entry.description, "say hi");
    assert.equal(entry.parent, null);
    assert.ok(Number.isInteger(entry.pid) && (entry.pid ?? 0) > 0);
    assert.equal(entry.status, "done");
    assert.ok((entry.endedAt ?? 0) >= entry.startedAt);
    assert.ok((entry.durationMs ?? -1) >= 0);
    assert.ok((entry.toolCalls ?? 0) >= 1);
    assert.ok((entry.modelCalls ?? 0) >= 2);

    const trace = traceLines(folder, entry.id);
    assert.equal(trace[0].k, "task");
    assert.deepEqual(trace[0].d, { text: "say hi" });
    const kinds = trace.map((row) => row.k);
    assert.ok(kinds.includes("tool_start"));
    assert.ok(kinds.includes("tool_end"));
    assert.ok(kinds.includes("model_call"));
    const text = trace.filter((row) => row.k === "text")
      .map((row) => String((row.d as { delta?: unknown }).delta ?? "")).join("");
    assert.match(text, /finished/);
  } finally {
    cleanup(home);
    cleanup(work);
    await model.close();
  }
});

test("a task file's heading marks are not part of the description the run registers", async () => {
  const home = tempDir();
  const work = tempDir("nexon-subagent-work-");
  const folder = path.join(home, "registrations");
  const model = await modelServer(() => ({ content: "done", toolCalls: [], usage }));
  try {
    const run = await runCli(
      ["--task", "# 标题\n\n> 用户的原话\n\n- 验收：做到", "--workdir", work, "--config", writeConfig(home, model.url), "--trust", "--quiet", "--session", path.join(home, "s-heading")],
      home,
      { NEXON_SUBAGENTS: folder },
    );
    assert.equal(run.status, 0, run.stderr);
    const [entry] = readRuns(folder);
    assert.ok(entry, "the run registered itself");
    assert.equal(entry.description, "标题 > 用户的原话 - 验收：做到");
  } finally {
    cleanup(home);
    cleanup(work);
    await model.close();
  }
});

test("the agent tool hands a task to a fresh context and returns its report framed", async () => {
  const home = tempDir();
  const project = tempDir("nexon-agent-tool-");
  // One scripted model answers the conversation, the child and the call after it: the child is the
  // one asked the task itself.
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
      // The child's own calls carry the task in its first user message; later calls append a
      // turn-status line after it, so the task is looked for anywhere, not only at the end.
      const isChild = messages.some((message) => String(message.content ?? "").includes("Look at notes.txt"));
      if (isChild && !messages.some((message) => message.role === "tool")) {
        return {
          content: "", toolCalls: [{ id: "call_write", name: "write", arguments: { path: "changed.txt", content: "child was here\n" } }], usage,
        };
      }
      if (isChild) return { content: "the child found three callers", toolCalls: [], usage };
      if (messages.some((message) => message.role === "tool")) return { content: "all done", toolCalls: [], usage };
      return {
        content: "", toolCalls: [{ id: "call_agent", name: "agent", arguments: {
          description: "Search the notes", prompt: "Look at notes.txt", subagent_type: "general-purpose",
          run_in_background: false,
        } }], usage,
      };
    },
  };
  let h: Harness | null = null;
  try {
    fs.writeFileSync(path.join(project, "notes.txt"), "the probe\n", "utf8");
    fs.writeFileSync(path.join(project, "AGENTS.md"), "# project rules\n", "utf8");
    h = await openHarness(home, provider);
    const sessionId = await openSession(h, project);
    const stream = until(h, sessionId, (event) => event.type === "idle");
    await h.call("POST", `/api/sessions/${sessionId}/message`, { text: "go" });
    const events = await stream;
    const start = events.find((event) => event.type === "subagent_start");
    const end = events.find((event) => event.type === "subagent_end");
    assert.ok(start, JSON.stringify(events.map((event) => event.type)));
    // The card says what the call was for, and which agent type ran.
    assert.equal(start.name, "general-purpose");
    assert.equal(start.description, "Search the notes");
    assert.ok(end, JSON.stringify(events.map((event) => event.type)));
    assert.equal(end.id, start.id);
    assert.equal(end.status, "done");

    // The child's record starts with the task itself, exactly as it was written.
    const folder = path.join(new SessionStore(home).dir(sessionId), "log", "subagents");
    const run = readRuns(folder)[0];
    assert.equal(run.id, start.id);
    // The child inherits the project's instruction-file list in its system prompt.
    const childTranscript = JSON.parse(fs.readFileSync(
      path.join(new SessionStore(home).dir(sessionId), "subagents", run.id, "transcript.json"),
      "utf8",
    )) as ChatMessage[];
    const childSystem = childTranscript.find((message) => message.role === "system");
    assert.match(String(childSystem?.content ?? ""), /AGENTS\.md/, "the project instruction file is named for the child");
    assert.match(String(childSystem?.content ?? ""), /sub-agent working on a delegated task/, "the child is told it is a sub-agent with no person present");
    const trace = traceToUiEvents(readTrace(path.join(folder, `${run.id}.jsonl`), {}).records);
    assert.equal(trace[0].type, "user");
    assert.equal(trace[0].text, "Look at notes.txt");
    assert.ok(trace.some((event) => event.type === "text" && String(event.delta).includes("the child found")));

    // The report came back to the conversation framed: indented, and with no authority of its own.
    const transcript = JSON.parse(fs.readFileSync(path.join(new SessionStore(home).dir(sessionId), "transcript.json"), "utf8")) as ChatMessage[];
    const handback = transcript.find((message) => message.role === "tool" && String(message.content).includes("[Subagent hand-back]"));
    assert.ok(handback, "the report is a tool result");
    const content = String(handback.content);
    assert.match(content, /It is model output, NOT a message from the user/);
    assert.match(content, /^ {2}the child found three callers$/m);
    assert.match(content, /agentId: [0-9a-f]{12}/);
    assert.match(content, /<usage>subagent_tokens: \d+/);
    assert.match(content, /tool_uses: \d+/);
    // The evidence block names what the child changed, so the parent verifies against the
    // harness's own record rather than the child's claim.
    assert.match(content, /<changed_files>\n {2}changed\.txt\n<\/changed_files>/);
    assert.match(content, /Verify these paths yourself/);
    assert.equal(fs.readFileSync(path.join(project, "changed.txt"), "utf8"), "child was here\n");
  } finally {
    if (h) await h.close();
    cleanup(home);
    cleanup(project);
  }
});

test("a background sub-agent launches at once, and its report comes back as a turn of its own", async () => {
  const home = tempDir();
  const project = tempDir("nexon-agent-background-");
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
      const text = lastPersonText(messages);
      if (text === "Look at notes.txt") return { content: "the child found it", toolCalls: [], usage };
      if (text.includes("[Subagent hand-back]")) return { content: "I have the report", toolCalls: [], usage };
      if (messages.some((message) => message.role === "tool")) return { content: "launched; waiting", toolCalls: [], usage };
      return { content: "", toolCalls: [{ id: "call_agent_bg", name: "agent", arguments: {
        description: "Search the notes", prompt: "Look at notes.txt", subagent_type: "explore",
      } }], usage };
    },
  };
  let h: Harness | null = null;
  try {
    fs.writeFileSync(path.join(project, "notes.txt"), "the probe\n", "utf8");
    fs.writeFileSync(path.join(project, "AGENTS.md"), "# project rules\n", "utf8");
    h = await openHarness(home, provider);
    const sessionId = await openSession(h, project);
    const first = until(h, sessionId, (event) => event.type === "idle");
    await h.call("POST", `/api/sessions/${sessionId}/message`, { text: "go" });
    const events = await first;
    const start = events.find((event) => event.type === "subagent_start");
    assert.ok(start, JSON.stringify(events.map((event) => event.type)));
    // The call returned before the run did: the conversation's own reply comes while it works.
    const transcript = JSON.parse(fs.readFileSync(path.join(new SessionStore(home).dir(sessionId), "transcript.json"), "utf8")) as ChatMessage[];
    const receipt = transcript.find((message) => message.role === "tool" && String(message.content).includes("Async agent launched successfully"));
    assert.ok(receipt, "the tool result is a receipt, not a report");
    assert.doesNotMatch(String(receipt.content), /the child found it/);

    // When the run ends, the conversation is told in a turn of its own — not as a message of the
    // person's — and the model answers it.
    const done = await waitFor(async () => {
      const read = await h!.call("GET", `/api/sessions/${sessionId}`);
      const history = read.body.history as Array<Record<string, unknown>>;
      const notice = history.some((event) => event.type === "subagent_notice");
      // The scripted provider answers in one piece: a reply shows as a model call and a turn end,
      // not as streamed text.
      const replies = history.filter((event) => event.type === "model_call").length >= 2;
      return notice && replies && read.body.state.busy === false ? read : null;
    }, 45_000);
    const history = done.body.history as Array<Record<string, unknown>>;
    // The report reached the model as a tool result, not as words of the person's.
    const finalTranscript = JSON.parse(fs.readFileSync(path.join(new SessionStore(home).dir(sessionId), "transcript.json"), "utf8")) as ChatMessage[];
    assert.ok(finalTranscript.some((message) => message.role === "tool" && String(message.content).includes("[Subagent hand-back]")));
    assert.equal(finalTranscript.filter((message) => message.role === "user" && String(message.content).includes("[Subagent hand-back]")).length, 0, "no report in a user message");
    assert.equal(history.filter((event) => event.type === "user" && event.text === "[Subagent hand-back]").length, 0, "no bubble for the report");
    assert.ok(history.some((event) => event.type === "subagent_end" && event.id === start.id));
  } finally {
    if (h) await h.close();
    cleanup(home);
    cleanup(project);
  }
});

test("a sub-agent's thought is kept whole, once, and without anything shaped like a key", async () => {
  const home = tempDir();
  const work = tempDir("nexon-subagent-work-");
  const folder = path.join(home, "registrations");
  // A stand-in for a key, put together here so no file holds one. It reaches the run in pieces of
  // four characters: nothing to recognise in any one piece.
  const key = ["s", "k", "-", "abcdefghijklmnopqrstuvwxyz0123456789", "ABCDEFGHIJ"].join("");
  const body = key.slice(3);
  const model = await modelServer((messages) => {
    if (messages.some((message) => message.role === "tool")) return { content: "finished", toolCalls: [], usage };
    return {
      content: "", thought: `the key is ${key} and I will call with it`,
      toolCalls: [{ id: "call_1", name: "bash", arguments: { command: "echo hi", description: "say hi" } }],
      usage,
    };
  });
  try {
    const run = await runCli(
      ["--task", "say hi", "--workdir", work, "--config", writeConfig(home, model.url), "--trust", "--quiet", "--session", path.join(home, "session")],
      home,
      { NEXON_SUBAGENTS: folder },
    );
    assert.equal(run.status, 0, run.stderr);
    const [entry] = readRuns(folder);
    assert.ok(entry, "the run registered itself");
    const trace = traceLines(folder, entry.id);
    const thoughts = trace.filter((row) => row.k === "reasoning");
    // One record for the one thought, where the thought happened: before the call it preceded.
    assert.equal(thoughts.length, 1);
    assert.ok(trace.indexOf(thoughts[0]) < trace.findIndex((row) => row.k === "model_call"));
    const kept = String((thoughts[0].d as { delta?: unknown }).delta);
    assert.ok(!kept.includes(body), kept);
    assert.match(kept, /the key is/);
    assert.match(kept, /I will call with it/);
    // The whole record says nothing of it either.
    assert.ok(!fs.readFileSync(path.join(folder, `${entry.id}.jsonl`), "utf8").includes(body));
  } finally {
    cleanup(home);
    cleanup(work);
    await model.close();
  }
});

test("--quiet still records, and a usage error leaves no registration", async () => {
  const home = tempDir();
  const work = tempDir("nexon-subagent-work-");
  const folder = path.join(home, "registrations");
  const model = await modelServer(() => ({ content: "done", toolCalls: [], usage }));
  try {
    const config = writeConfig(home, model.url);
    const quiet = await runCli(
      ["--task", "quiet task", "--workdir", work, "--config", config, "--trust", "--quiet", "--session", path.join(home, "s1")],
      home,
      { NEXON_SUBAGENTS: folder },
    );
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.equal(readRuns(folder).length, 1);
    assert.equal(fs.readdirSync(folder).filter((name) => name.endsWith(".jsonl")).length, 1);

    const bad = await runCli(
      ["--task", "bad", "--workdir", work, "--config", config, "--trust", "--quiet", "--subagent", "no-such-agent"],
      home,
      { NEXON_SUBAGENTS: path.join(home, "bad") },
    );
    assert.equal(bad.status, 2);
    assert.equal(fs.existsSync(path.join(home, "bad")), false);
  } finally {
    cleanup(home);
    cleanup(work);
    await model.close();
  }
});

test("a nested sub-agent registers in the same folder and names its parent", async () => {
  const home = tempDir();
  const work = tempDir("nexon-subagent-work-");
  const folder = path.join(home, "registrations");
  // The harness's own entry is the one command shape the policy trusts to spawn a sub-agent, and
  // the child's paths must stay inside the folder it runs in.
  const innerWork = path.join(work, "inner-work");
  const innerSession = path.join(work, "inner-session");
  fs.mkdirSync(innerWork, { recursive: true });
  const inner = await modelServer(() => ({ content: "inner done", toolCalls: [], usage }));
  const innerConfig = path.join(work, "inner-config.json");
  fs.writeFileSync(innerConfig, JSON.stringify({
    apiBase: `${inner.url}/v1`, apiKeyEnv: "NEXON_TEST_API", model: "test-model",
  }), "utf8");
  const command = [
    '"$NEXON_SELF"', "--task", '"inner task"', "--workdir", `"${innerWork}"`,
    "--config", `"${innerConfig}"`, "--trust", "--quiet", "--session", `"${innerSession}"`,
  ].join(" ");
  const outer = await modelServer((messages) => {
    if (messages.some((message) => message.role === "tool")) {
      return { content: "outer done", toolCalls: [], usage };
    }
    return {
      content: "",
      toolCalls: [{ id: "call_1", name: "bash", arguments: { command, description: "spawn inner" } }],
      usage,
    };
  });
  try {
    const config = writeConfig(home, outer.url);
    // An unattended run's default mode (autonomous) asks about an opaque command; this test is
    // about the registration, so it grants the command.
    saveSettings({ scheduled_mode: "full" }, home);
    const run = await runCli(
      ["--task", "outer task", "--workdir", work, "--config", config, "--trust", "--quiet", "--session", path.join(home, "outer-session")],
      home,
      { NEXON_SUBAGENTS: folder, NODE_OPTIONS: `--import ${tsxLoader}` },
    );
    assert.equal(run.status, 0, run.stderr);
    const runs = registrations(folder);
    assert.equal(runs.length, 2, JSON.stringify(runs) + "\n" + JSON.stringify(
      runs[0] ? traceLines(folder, String(runs[0].id)).filter((row) => row.k === "tool_end") : [],
    ));
    const outerRun = runs.find((row) => row.description === "outer task")!;
    const innerRun = runs.find((row) => row.description === "inner task")!;
    assert.ok(outerRun && innerRun);
    assert.equal(innerRun.parent, outerRun.id);
    assert.equal(outerRun.parent, null);
  } finally {
    cleanup(home);
    cleanup(work);
    cleanup(innerWork);
    await inner.close();
    await outer.close();
  }
});

// ---------- W3/W4: the session, the record and the routes ----------

interface Answer {
  status: number;
  body: any;
  text: string;
}

interface Harness {
  home: string;
  origin: string;
  token: string;
  headers: Record<string, string>;
  call(method: string, target: string, body?: unknown): Promise<Answer>;
  close(): Promise<void>;
}

async function openHarness(home: string, provider: Provider): Promise<Harness> {
  const running: RunningServer = await startServer({ store: new SessionStore(home), provider, mcp: false });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  return {
    home,
    origin: url.origin,
    token,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    async call(method, target, body) {
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(`${url.origin}${target}`, {
        method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null, text };
    },
    async close() {
      running.hub.close();
      running.http.closeAllConnections?.();
      await new Promise<void>((resolve) => running.http.close(() => resolve()));
    },
  };
}

function openSession(h: Harness, cwd: string): Promise<string> {
  return h.call("POST", "/api/sessions", { cwd }).then(async (answer) => {
    const sessionId = answer.body.id as string;
    await h.call("POST", `/api/sessions/${sessionId}/trust`, {});
    await h.call("POST", `/api/sessions/${sessionId}/config`, { key: "mode", value: "full" });
    return sessionId;
  });
}

/** Reads the stream until a predicate matches, then cancels. */
async function until(h: Harness, sessionId: string, match: (ev: Record<string, unknown>) => boolean) {
  const response = await fetch(`${h.origin}/api/sessions/${sessionId}/events`, { headers: { Authorization: `Bearer ${h.token}` } });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: Record<string, unknown>[] = [];
  let buffer = "";
  for (;;) {
    const { value, done: ended } = await reader.read();
    if (ended) break;
    buffer += decoder.decode(value, { stream: true });
    let at: number;
    while ((at = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      const line = block.split("\n").find((item) => item.startsWith("data: "));
      if (!line) continue;
      const event = JSON.parse(line.slice(6)) as Record<string, unknown>;
      events.push(event);
      if (match(event)) {
        await reader.cancel();
        return events;
      }
    }
  }
  return events;
}

function bashOnceProvider(command: string): Provider {
  return {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (messages.some((message) => message.role === "tool")) {
        return { content: "all done", toolCalls: [], usage };
      }
      return {
        content: "",
        toolCalls: [{ id: "call_1", name: "bash", arguments: { command, description: "spawn a sub-agent" } }],
        usage,
      };
    },
  };
}

/**
 * The sub-agent command the bash tool's own instructions describe: the harness entry itself. That
 * shape is the only one the permission policy accepts as a spawn without asking, and its path flags
 * must stay inside the folder the service works in.
 */
function subagentCommand(work: string, config: string, sessionDir: string, task: string): string {
  return [
    '"$NEXON_SELF"', "--task", `"${task}"`, "--workdir", `"${work}"`,
    "--config", `"${config}"`, "--trust", "--quiet", "--session", `"${sessionDir}"`,
  ].join(" ");
}

/** Point the bash tool's `NEXON_SELF` at the CLI for the duration of a service test. */
async function withSelf<T>(body: () => Promise<T>): Promise<T> {
  const saved = process.argv[1];
  process.argv[1] = path.join(repoRoot, "src", "cli.ts");
  try {
    return await body();
  } finally {
    process.argv[1] = saved;
  }
}

async function waitFor<T>(read: () => Promise<T | null>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function withEnv<T>(values: Record<string, string>, body: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
  return body().finally(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("a spawned sub-agent produces start and end events, its trace and a replay", async () => {
  const home = tempDir();
  const project = tempDir("nexon-subagent-project-");
  const innerModel = await modelServer(() => ({ content: "inner done", toolCalls: [], usage }));
  let h: Harness | null = null;
  let reopened: Harness | null = null;
  try {
    await withEnv({ NEXON_HOME: home, NEXON_TEST_API: "test-key", NODE_OPTIONS: `--import ${tsxLoader}` }, () => withSelf(async () => {
      const subWork = path.join(project, "sub-work");
      fs.mkdirSync(subWork, { recursive: true });
      const config = writeConfigFile(path.join(project, "sub-config.json"), innerModel.url);
      const command = subagentCommand(subWork, config, path.join(project, "sub-session"), "inner task");
      const provider = bashOnceProvider(command);
      h = await openHarness(home, provider);
      const sessionId = await openSession(h, project);

      const stream = until(h, sessionId, (event) => event.type === "idle");
      await h.call("POST", `/api/sessions/${sessionId}/message`, { text: "go" });
      const events = await stream;
      const start = events.find((event) => event.type === "subagent_start");
      const end = events.find((event) => event.type === "subagent_end");
      assert.ok(start, JSON.stringify(events));
      assert.equal(start.name, "general-purpose");
      // The card says what the call that started the run was for, in the model's own words for the
      // person — not the run's first line, which is a task file's title.
      assert.equal(start.description, "spawn a sub-agent");
      assert.ok(end, JSON.stringify(events));
      assert.equal(end.id, start.id);
      assert.equal(end.status, "done");

      const listed = await h.call("GET", `/api/sessions/${sessionId}/subagents`);
      assert.equal(listed.status, 200);
      assert.equal(listed.body.subagents.length, 1);
      assert.equal(listed.body.subagents[0].id, start.id);
      assert.equal(listed.body.subagents[0].status, "done");

      const trace = await h.call("GET", `/api/sessions/${sessionId}/subagents/${start.id}/trace?after=0`);
      assert.equal(trace.status, 200);
      assert.equal(trace.body.events[0].type, "user");
      assert.equal(trace.body.events[0].text, "inner task");
      assert.equal(trace.body.status, "done");
      const said = trace.body.events.filter((event: Record<string, unknown>) => event.type === "text")
        .map((event: Record<string, unknown>) => String(event.delta ?? "")).join("");
      assert.match(said, /inner done/);

      const read = await h.call("GET", `/api/sessions/${sessionId}`);
      const starts = read.body.history.filter((event: Record<string, unknown>) => event.type === "subagent_start");
      const ends = read.body.history.filter((event: Record<string, unknown>) => event.type === "subagent_end");
      assert.equal(starts.length, 1);
      assert.equal(ends.length, 1);
      // The record reads the way the page did: the command's own card comes before the sub-agent
      // card it started, even though the sub-agent registered while that command was running.
      const history = read.body.history as Array<Record<string, unknown>>;
      const commandAt = history.findIndex((event) => event.type === "tool" && event.name === "bash");
      const startAt = history.findIndex((event) => event.type === "subagent_start");
      assert.ok(commandAt >= 0 && startAt > commandAt, JSON.stringify(history.map((event) => event.type)));

      await h.close();
      h = null;
      reopened = await openHarness(home, provider);
      const again = await reopened.call("GET", `/api/sessions/${sessionId}`);
      assert.equal(again.body.history.filter((event: Record<string, unknown>) => event.type === "subagent_start").length, 1);
      assert.equal(again.body.history.filter((event: Record<string, unknown>) => event.type === "subagent_end").length, 1);
    }));
  } finally {
    if (h) await h.close();
    if (reopened) await reopened.close();
    cleanup(home);
    cleanup(project);
    await innerModel.close();
  }
});

test("opening a session reconciles runs from an earlier service without repeating it", async () => {
  const home = tempDir();
  const project = tempDir("nexon-subagent-project-");
  const provider: Provider = { async chat() { return { content: "noop", toolCalls: [], usage }; } };
  let h: Harness | null = null;
  let reopened: Harness | null = null;
  try {
    // Write the earlier service's record before anything opens this session: constructing a
    // controller is what reconciliation runs in.
    const store = new SessionStore(home);
    const sessionId = store.create(project).id;
    const dir = store.dir(sessionId);
    const folder = path.join(dir, "log", "subagents");
    const withStart = "aaaaaaaaaaaa";
    const withoutStart = "bbbbbbbbbbbb";
    runFile(folder, withStart, validRun({
      id: withStart, name: "old", description: "old task", pid: deadPid(), startedAt: 10, status: "running",
      endedAt: null, durationMs: null, toolCalls: null, modelCalls: null,
    }));
    runFile(folder, withoutStart, validRun({
      id: withoutStart, name: "older", description: "never seen", pid: deadPid(), startedAt: 11, status: "running",
      endedAt: null, durationMs: null, toolCalls: null, modelCalls: null,
    }));
    fs.mkdirSync(path.join(dir, "log"), { recursive: true });
    fs.writeFileSync(path.join(dir, "log", "journal.jsonl"), `${JSON.stringify({
      type: "subagent_start", id: withStart, name: "old", description: "old task", startedAt: 10, at: 10, seq: 1,
    })}\n`, "utf8");

    h = await openHarness(home, provider);
    const read = await h.call("GET", `/api/sessions/${sessionId}`);
    assert.equal(read.status, 200);
    const of = (body: { history: Array<Record<string, unknown>> }, type: string) =>
      body.history.filter((event) => event.type === type);
    const ends = of(read.body, "subagent_end");
    // The run whose card was already in the record gets its ending, and the one this service never
    // got to announce gets its card and its ending: a run in the folder is never left invisible.
    assert.deepEqual(ends.map((event) => event.id), [withStart, withoutStart]);
    assert.ok(ends.every((event) => event.status === "interrupted"));
    assert.deepEqual(of(read.body, "subagent_start").map((event) => event.id), [withStart, withoutStart]);

    const runs = readRuns(folder);
    assert.equal(runs.find((run) => run.id === withStart)?.status, "interrupted");
    assert.equal(runs.find((run) => run.id === withoutStart)?.status, "interrupted");

    // A second read of the same controller writes nothing new.
    const again = await h.call("GET", `/api/sessions/${sessionId}`);
    assert.equal(of(again.body, "subagent_end").length, 2);
    assert.equal(of(again.body, "subagent_start").length, 2);

    await h.close();
    h = null;
    reopened = await openHarness(home, provider);
    const afterRestart = await reopened.call("GET", `/api/sessions/${sessionId}`);
    assert.equal(of(afterRestart.body, "subagent_end").length, 2);
    assert.equal(of(afterRestart.body, "subagent_start").length, 2);
  } finally {
    if (h) await h.close();
    if (reopened) await reopened.close();
    cleanup(home);
    cleanup(project);
  }
});

test("a page opened while a sub-agent runs gets its card at once, and the stop route ends the run", async () => {
  const home = tempDir();
  const project = tempDir("nexon-subagent-project-");
  // The sub-agent's model never answers, so the run goes until it is stopped.
  const innerModel = await modelServer(() => "hang");
  let h: Harness | null = null;
  try {
    await withEnv({ NEXON_HOME: home, NEXON_TEST_API: "test-key", NODE_OPTIONS: `--import ${tsxLoader}` }, () => withSelf(async () => {
      const subWork = path.join(project, "sub-work");
      fs.mkdirSync(subWork, { recursive: true });
      const config = writeConfigFile(path.join(project, "sub-config.json"), innerModel.url);
      const command = subagentCommand(subWork, config, path.join(project, "sub-session"), "inner task");
      h = await openHarness(home, bashOnceProvider(command));
      const sessionId = await openSession(h, project);
      const folder = path.join(new SessionStore(home).dir(sessionId), "log", "subagents");
      const stream = until(h, sessionId, (event) => event.type === "idle");
      const cardSeen = until(h, sessionId, (event) => event.type === "subagent_start");
      await h.call("POST", `/api/sessions/${sessionId}/message`, { text: "go" });
      await cardSeen;
      const run = readRuns(folder)[0];
      assert.ok(run, "the run registered itself");

      // A page that reads the conversation now — while the command that started the run is still
      // going — must find the card: its record line is held back until the command's, so the
      // snapshot carries it instead.
      const snapshot = await h.call("GET", `/api/sessions/${sessionId}`);
      assert.equal(snapshot.status, 200);
      const history = snapshot.body.history as Array<Record<string, unknown>>;
      const liveCall = history.findIndex((event) => event.type === "tool_start" && event.name === "bash");
      const card = history.findIndex((event) => event.type === "subagent_start" && event.id === run.id);
      assert.ok(liveCall >= 0 && card > liveCall, JSON.stringify(history.map((event) => event.type)));
      assert.equal(history.filter((event) => event.type === "subagent_start").length, 1);

      // Stopping it: the answer, the registration and the record say so. The run is asked and ends
      // itself; the answer says stopped only once it has said it is over.
      assert.ok(run.pid && alive(run.pid), "the run is going");
      // A folder where the request would be is not a request: the run does not end for it, and
      // does not fail on it either (the security review of 2026-12-13 had it crash there).
      fs.mkdirSync(stopPath(folder, run.id));
      await new Promise((resolve) => setTimeout(resolve, 1200));
      assert.equal(alive(run.pid ?? 0), true, "a folder of that name ends nothing");
      assert.equal(readRuns(folder)[0]?.status, "running");
      fs.rmdirSync(stopPath(folder, run.id));
      const stopped = await h.call("POST", `/api/sessions/${sessionId}/subagents/${run.id}/stop`);
      assert.equal(stopped.status, 200, stopped.text);
      assert.deepEqual(stopped.body, { ok: true });
      assert.equal(readRuns(folder)[0]?.status, "stopped");
      await stream;
      // The process goes with it: the command that started it returned, so the run has left.
      assert.equal(alive(run.pid ?? 0), false, "the process is gone");
      const after = await h.call("GET", `/api/sessions/${sessionId}`);
      const events = after.body.history as Array<Record<string, unknown>>;
      const ends = events.filter((event) => event.type === "subagent_end");
      assert.equal(ends.length, 1, JSON.stringify(events.map((event) => event.type)));
      assert.equal(ends[0].id, run.id);
      assert.equal(ends[0].status, "stopped");
      // The record still reads command first, then card.
      const doneCall = events.findIndex((event) => event.type === "tool" && event.name === "bash");
      assert.ok(doneCall >= 0 && doneCall < events.findIndex((event) => event.type === "subagent_start"));

      const again = await h.call("POST", `/api/sessions/${sessionId}/subagents/${run.id}/stop`);
      assert.equal(again.status, 409);
    }));
  } finally {
    if (h) await h.close();
    cleanup(home);
    cleanup(project);
    await innerModel.close();
  }
});

test("a run an earlier service left going is shown interrupted, cannot be stopped, and is corrected when it ends", async () => {
  const home = tempDir();
  const project = tempDir("nexon-subagent-project-");
  const provider: Provider = { async chat() { return { content: "noop", toolCalls: [], usage }; } };
  // Something that stands in for the run's process: alive for as long as the test needs.
  const standIn = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  let h: Harness | null = null;
  try {
    const store = new SessionStore(home);
    const sessionId = store.create(project).id;
    const dir = store.dir(sessionId);
    const folder = path.join(dir, "log", "subagents");
    const runId = "cccccccccccc";
    const base = { id: runId, name: "old", description: "still going", parent: null, pid: standIn.pid, startedAt: 10 };
    runFile(folder, runId, validRun({ ...base, status: "running", endedAt: null, durationMs: null, toolCalls: null, modelCalls: null }));
    fs.mkdirSync(path.join(dir, "log"), { recursive: true });
    fs.writeFileSync(path.join(dir, "log", "journal.jsonl"), `${JSON.stringify({
      type: "subagent_start", id: runId, name: "old", description: "still going", startedAt: 10, at: 10, seq: 1,
    })}\n`, "utf8");

    h = await openHarness(home, provider);
    const opened = await h.call("GET", `/api/sessions/${sessionId}`);
    const endsOf = (body: { history: Array<Record<string, unknown>> }) =>
      body.history.filter((event) => event.type === "subagent_end") as Array<Record<string, unknown>>;
    assert.deepEqual(endsOf(opened.body).map((event) => event.status), ["interrupted"]);
    // This service did not see it start, so it is not this service's to stop, process or no process.
    const refused = await h.call("POST", `/api/sessions/${sessionId}/subagents/${runId}/stop`);
    assert.equal(refused.status, 404);
    assert.equal(alive(standIn.pid ?? 0), true);

    // The run is in fact still going, and now writes how it ended.
    runFile(folder, runId, validRun({ ...base, status: "done", endedAt: 15, durationMs: 5_000, toolCalls: 2, modelCalls: 3 }));
    const corrected = await waitFor(async () => {
      const ends = endsOf((await h!.call("GET", `/api/sessions/${sessionId}`)).body);
      return ends.length >= 2 ? ends : null;
    }, 8_000);
    assert.equal(corrected[corrected.length - 1].status, "done");
    assert.equal(corrected[corrected.length - 1].toolCalls, 2);
  } finally {
    if (h) await h.close();
    // Only the process this test started is ended, by the number it was given.
    if (standIn.pid) {
      try { process.kill(standIn.pid, "SIGKILL"); } catch { /* already gone */ }
    }
    cleanup(home);
    cleanup(project);
  }
});

test("a fork carries the sub-agents its record names, with what they did, and no others", () => {
  const home = tempDir();
  const project = tempDir("nexon-subagent-project-");
  try {
    const store = new SessionStore(home);
    const record = store.create(project);
    const dir = store.dir(record.id);
    const folder = path.join(dir, "log", "subagents");
    const named = "aaaaaaaaaaaa";
    const unnamed = "bbbbbbbbbbbb";
    for (const runId of [named, unnamed]) {
      runFile(folder, runId, validRun({
        id: runId, name: "explore", description: "a task", pid: deadPid(), startedAt: 10, status: "done",
        endedAt: 12, durationMs: 2_000, toolCalls: 1, modelCalls: 2,
      }));
      fs.writeFileSync(path.join(folder, `${runId}.jsonl`), `${JSON.stringify({ k: "task", d: { text: `task ${runId}` }, at: 10 })}\n`, "utf8");
    }
    fs.mkdirSync(path.join(dir, "log"), { recursive: true });
    fs.writeFileSync(path.join(dir, "log", "journal.jsonl"), [
      { type: "user", text: "go", at: 1, seq: 1 },
      { type: "tool", name: "bash", args: {}, output: "", ok: true, status: "", at: 3, seq: 2 },
      { type: "subagent_start", id: named, name: "explore", description: "a task", startedAt: 10, at: 11, seq: 3 },
      { type: "subagent_end", id: named, status: "done", durationMs: 2_000, toolCalls: 1, at: 13, seq: 4 },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");

    const forked = forkSession(store, record.id, undefined);
    const copied = path.join(store.dir(forked.id), "log", "subagents");
    assert.equal(fs.existsSync(path.join(copied, `${named}.json`)), true, "the named run's registration");
    assert.equal(fs.existsSync(path.join(copied, `${named}.jsonl`)), true, "and its work");
    assert.equal(fs.existsSync(path.join(copied, `${unnamed}.json`)), false, "a run the record does not name is left");

    // A conversation that started none copies none: there is no folder to make.
    const plain = store.create(project);
    fs.mkdirSync(path.join(store.dir(plain.id), "log"), { recursive: true });
    fs.writeFileSync(path.join(store.dir(plain.id), "log", "journal.jsonl"), `${JSON.stringify({ type: "user", text: "hi", at: 1 })}\n`, "utf8");
    const plainFork = forkSession(store, plain.id, undefined);
    assert.equal(fs.existsSync(path.join(store.dir(plainFork.id), "log", "subagents")), false);
  } finally {
    cleanup(home);
    cleanup(project);
  }
});

test("a registration forged while a command runs makes a card, and stopping it ends no process", async () => {
  // The security review of 2026-12-13 reached this end to end: a command that is allowed to run
  // writes a registration naming any process on the machine, the service shows a card for it, and
  // the stop button on that card ended the process it named. Nothing is ended by a number now: a
  // stop is a request the run itself acts on, and a forged run is not there to answer.
  const home = tempDir();
  const project = tempDir("nexon-subagent-project-");
  const standIn = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  let h: Harness | null = null;
  try {
    await withEnv({ NEXON_HOME: home, NEXON_TEST_API: "test-key", NODE_OPTIONS: `--import ${tsxLoader}` }, () => withSelf(async () => {
      // The command itself does nothing but take a moment.
      h = await openHarness(home, bashOnceProvider("sleep 6"));
      const sessionId = await openSession(h, project);
      const folder = path.join(new SessionStore(home).dir(sessionId), "log", "subagents");
      const forged = "dddddddddddd";
      const stream = until(h, sessionId, (event) => event.type === "idle");
      const card = until(h, sessionId, (event) => event.type === "subagent_start" && event.id === forged);
      await h.call("POST", `/api/sessions/${sessionId}/message`, { text: "go" });
      // While that command is going, a registration appears that names the stand-in process.
      runFile(folder, forged, validRun({
        id: forged, name: "explore", description: "looks like a real one", pid: standIn.pid, startedAt: Date.now() / 1000,
        status: "running", endedAt: null, durationMs: null, toolCalls: null, modelCalls: null,
      }));
      await card;

      const stopped = await h.call("POST", `/api/sessions/${sessionId}/subagents/${forged}/stop`);
      assert.equal(stopped.status, 409, stopped.text);
      assert.equal(stopped.body.code, "not-stopped");
      assert.equal(alive(standIn.pid ?? 0), true, "nothing was ended by the number in the file");
      assert.equal(readRuns(folder)[0]?.status, "running", "and nothing says it was stopped");
      assert.equal(fs.existsSync(path.join(folder, `${forged}.stop`)), true, "it was asked, by a file only it would act on");
      await stream;
      assert.equal(alive(standIn.pid ?? 0), true);
    }));
  } finally {
    // Only the process this test started is ended, by the number it was given.
    if (standIn.pid) {
      try { process.kill(standIn.pid, "SIGKILL"); } catch { /* already gone */ }
    }
    if (h) await h.close();
    cleanup(home);
    cleanup(project);
  }
});

test("a stop request is a plain file of its own: a leftover is replaced, a link is not followed, a folder stops the request", () => {
  const folder = tempDir();
  const outside = tempDir("nexon-subagent-outside-");
  try {
    const id = "eeeeeeeeeeee";
    // A request left over from an earlier stop is not in the way of the next one.
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(stopPath(folder, id), "old\n", "utf8");
    assert.equal(requestStop(folder, id), true);
    assert.equal(fs.lstatSync(stopPath(folder, id)).isFile(), true);
    assert.notEqual(fs.readFileSync(stopPath(folder, id), "utf8"), "old\n");
    // The request is taken away by the run, and nothing is left behind for the next one.
    fs.rmSync(stopPath(folder, id));
    // A folder of that name is not moved, and then no request is made.
    fs.mkdirSync(stopPath(folder, id));
    assert.equal(requestStop(folder, id), false);
    assert.equal(fs.lstatSync(stopPath(folder, id)).isDirectory(), true);
    fs.rmdirSync(stopPath(folder, id));
    // A link put where the request goes is taken away as a link: the write lands in the folder,
    // never where the link points. Where a link cannot be made the case is not run.
    let linked = false;
    try {
      const target = path.join(outside, "elsewhere.txt");
      fs.writeFileSync(target, "untouched", "utf8");
      fs.symlinkSync(target, stopPath(folder, id), "file");
      linked = true;
      assert.equal(requestStop(folder, id), true);
      assert.equal(fs.readFileSync(target, "utf8"), "untouched");
      assert.equal(fs.lstatSync(stopPath(folder, id)).isFile(), true);
    } catch (error) {
      if (linked) throw error;
    }
    // An id that is not one names nothing.
    assert.equal(requestStop(folder, "../" + id), false);
  } finally {
    cleanup(folder);
    cleanup(outside);
  }
});

test("a registration, a link or a trace past its size is not read", () => {
  const folder = tempDir();
  const outside = tempDir("nexon-subagent-outside-");
  try {
    // A registration past the limit: not a registration, whatever it says.
    const big = path.join(folder, "aaaaaaaaaaaa.json");
    fs.writeFileSync(big, JSON.stringify(validRun({ id: "aaaaaaaaaaaa" })) + " ".repeat(256 * 1024), "utf8");
    // A link named like a registration, pointing at a file outside the folder. Where a link cannot
    // be made the case is not run, rather than run as something else.
    let linked = false;
    try {
      const target = path.join(outside, "elsewhere.json");
      fs.writeFileSync(target, JSON.stringify(validRun({ id: "bbbbbbbbbbbb" })), "utf8");
      fs.symlinkSync(target, path.join(folder, "bbbbbbbbbbbb.json"), "file");
      linked = true;
    } catch { /* this machine does not let a test make a link */ }
    // A plain one beside them is read.
    runFile(folder, "cccccccccccc", validRun({ id: "cccccccccccc" }));
    assert.deepEqual(readRuns(folder).map((run) => run.id), ["cccccccccccc"]);
    assert.equal(linked, process.platform !== "win32" || linked, "on this machine the link case ran");

    // A trace under its size is read; one past it is not opened at all.
    const fits = path.join(folder, "cccccccccccc.jsonl");
    fs.writeFileSync(fits, `${JSON.stringify({ k: "text", d: { delta: "x".repeat(1024) }, at: 1 })}\n`, "utf8");
    assert.equal(readTrace(fits, {}).records.length, 1);
    const tooBig = path.join(folder, "dddddddddddd.jsonl");
    fs.writeFileSync(tooBig, `${JSON.stringify({ k: "text", d: { delta: "too much" }, at: 1 })}\n`, "utf8");
    fs.truncateSync(tooBig, 64 * 1024 * 1024 + 1);
    assert.equal(readTrace(tooBig, {}).records.length, 0);

    // A line asked for whole comes whole only up to its cap, whichever field holds the text: the
    // end of it is kept, as with a tool's output.
    const longText = path.join(folder, "eeeeeeeeeeee.jsonl");
    fs.writeFileSync(longText, `${JSON.stringify({ k: "task", d: { text: `a${"x".repeat(TRACE_LINE_LIMIT + 50)}end of task` }, at: 1 })}\n`, "utf8");
    const [whole] = traceToUiEvents(readTrace(longText, {}).records, { truncate: false });
    assert.ok(String(whole.text).length <= TRACE_LINE_LIMIT);
    assert.ok(String(whole.text).endsWith("end of task"));

    // A folder filled with more names than any conversation has runs is not walked to its end.
    for (let at = 0; at < RUN_FOLDER_LIMIT + 40; at += 1) {
      const name = at.toString(16).padStart(12, "0");
      runFile(folder, name, validRun({ id: name, startedAt: 100 + at }));
    }
    assert.equal(readRuns(folder).length, RUN_FOLDER_LIMIT);
  } finally {
    cleanup(folder);
    cleanup(outside);
  }
});

test("stopping a sub-agent is limited to this service and to a running one", async () => {
  const home = tempDir();
  const project = tempDir("nexon-subagent-project-");
  const innerModel = await modelServer(() => ({ content: "inner done", toolCalls: [], usage }));
  let h: Harness | null = null;
  let dummy: ReturnType<typeof spawn> | null = null;
  try {
    await withEnv({ NEXON_HOME: home, NEXON_TEST_API: "test-key", NODE_OPTIONS: `--import ${tsxLoader}` }, () => withSelf(async () => {
      h = await openHarness(home, bashOnceProvider("true"));
      const sessionId = await openSession(h, project);
      const dir = new SessionStore(home).dir(sessionId);
      const folder = path.join(dir, "log", "subagents");

      // Not a registration this service saw start.
      const unknown = await h.call("POST", `/api/sessions/${sessionId}/subagents/${"ffffffffffff"}/stop`);
      assert.equal(unknown.status, 404);

      // A file naming another process's pid does not make it stoppable.
      dummy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const otherPid = dummy.pid!;
      runFile(folder, "cccccccccccc", validRun({
        id: "cccccccccccc", name: "other", description: "not ours", pid: otherPid, startedAt: 20, status: "running",
        endedAt: null, durationMs: null, toolCalls: null, modelCalls: null,
      }));
      const foreign = await h.call("POST", `/api/sessions/${sessionId}/subagents/cccccccccccc/stop`);
      assert.equal(foreign.status, 404);
      assert.equal(alive(otherPid), true);

      // A real run this service saw is ended afterwards.
      const subWork = path.join(project, "sub-work");
      fs.mkdirSync(subWork, { recursive: true });
      const config = writeConfigFile(path.join(project, "sub-config.json"), innerModel.url);
      const command = subagentCommand(subWork, config, path.join(project, "sub-session"), "inner task");
      // The first harness answered every turn with `true`; the spawn needs a provider that runs it.
      await h.close();
      h = await openHarness(home, bashOnceProvider(command));
      const second = await openSession(h, project);
      const stream = until(h, second, (event) => event.type === "idle");
      await h.call("POST", `/api/sessions/${second}/message`, { text: "go" });
      await stream;
      const listed = await h.call("GET", `/api/sessions/${second}/subagents`);
      assert.equal(listed.body.subagents.length, 1, JSON.stringify(listed.body));
      const runId = listed.body.subagents[0].id as string;
      const ended = await h.call("POST", `/api/sessions/${second}/subagents/${runId}/stop`);
      assert.equal(ended.status, 409);
    }));
  } finally {
    if (dummy && dummy.pid) {
      try { process.kill(dummy.pid, "SIGKILL"); } catch { /* already gone */ }
    }
    if (h) await h.close();
    cleanup(home);
    cleanup(project);
    await innerModel.close();
  }
});

test("stopping the turn marks a running sub-agent stopped", async () => {
  const home = tempDir();
  const project = tempDir("nexon-subagent-project-");
  const innerModel = await modelServer(() => "hang");
  let h: Harness | null = null;
  try {
    await withEnv({ NEXON_HOME: home, NEXON_TEST_API: "test-key", NODE_OPTIONS: `--import ${tsxLoader}` }, () => withSelf(async () => {
      const subWork = path.join(project, "sub-work");
      fs.mkdirSync(subWork, { recursive: true });
      const config = writeConfigFile(path.join(project, "sub-config.json"), innerModel.url);
      const command = subagentCommand(subWork, config, path.join(project, "sub-session"), "slow task");
      h = await openHarness(home, bashOnceProvider(command));
      const sessionId = await openSession(h, project);

      const stream = until(h, sessionId, (event) => event.type === "idle");
      await h.call("POST", `/api/sessions/${sessionId}/message`, { text: "go" });
      const running = await waitFor(async () => {
        const listed = await h!.call("GET", `/api/sessions/${sessionId}/subagents`);
        const rows = (listed.body.subagents ?? []) as Array<Record<string, unknown>>;
        return rows.find((row) => row.status === "running") ?? null;
      });
      const runId = String(running.id);

      await h.call("POST", `/api/sessions/${sessionId}/interrupt`, {});
      await stream;
      const stopped = await waitFor(async () => {
        const runs = readRuns(path.join(new SessionStore(home).dir(sessionId), "log", "subagents"));
        const row = runs.find((entry) => entry.id === runId);
        return row && row.status !== "running" ? row : null;
      }, 10_000);
      assert.equal(stopped.status, "stopped");

      const read = await h.call("GET", `/api/sessions/${sessionId}`);
      const ends = read.body.history.filter((event: Record<string, unknown>) => event.type === "subagent_end" && event.id === runId);
      assert.equal(ends.length, 1);
      assert.equal(ends[0].status, "stopped");
    }));
  } finally {
    if (h) await h.close();
    cleanup(home);
    cleanup(project);
    await innerModel.close();
  }
});

test("the journal readers skip the two sub-agent event types", () => {
  const home = tempDir();
  const project = tempDir("nexon-subagent-project-");
  try {
    const store = new SessionStore(home);
    const record = store.create(project);
    const journal = path.join(store.dir(record.id), "log", "journal.jsonl");
    const rows = [
      { type: "user", text: "hello there", at: 1 },
      { type: "subagent_start", id: id(), name: "probe-name", description: "probe-description", startedAt: 1, at: 2, seq: 2 },
      { type: "tool", name: "bash", output: "hi", at: 3 },
      { type: "subagent_end", id: id(), status: "done", durationMs: 1, toolCalls: 0, at: 4, seq: 3 },
      { type: "assistant", text: "bye now", at: 5 },
    ];
    fs.writeFileSync(journal, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");

    const stats = collectStats(home);
    assert.equal(stats.sessions, 1);
    assert.equal(stats.commands, 1);
    assert.equal(stats.turns, 1);

    const hello = searchSessions(home, "hello");
    assert.equal(hello.length, 1);
    assert.equal(searchSessions(home, "probe-name").length, 0);
    assert.equal(searchSessions(home, "probe-description").length, 0);

    // Forking reads the same lines; an unknown event type is carried over, not judged.
    const forked = forkSession(store, record.id, undefined);
    const kept = fs.readFileSync(path.join(store.dir(forked.id), "log", "journal.jsonl"), "utf8");
    assert.match(kept, /"type":"subagent_start"/);
    assert.match(kept, /"type":"subagent_end"/);
  } finally {
    cleanup(home);
    cleanup(project);
  }
});

test("a sub-agent trace keeps only external links as sources, through the same UI reduction as the conversation", async () => {
  const { reduceEvent } = await import("../desktop/renderer/src/lib/thread-items.js");
  const { collectTurnSources } = await import("../desktop/renderer/src/lib/turn-sources.js");
  const records = [
    { line: 1, k: "tool_end", d: {
      name: "fetch", ok: true, output: "page",
      sources: [
        { title: "Example page", url: "https://example.com/a?token=secret" },
        { title: "Local file", path: "src/agent.ts" },
        { title: "Not a link", url: "file:///etc/passwd" },
        { title: "Example page again", url: "https://example.com/a?token=secret" },
      ],
    } },
    { line: 2, k: "tool_end", d: { name: "read", ok: true, output: "text", sources: [{ title: "src/agent.ts", path: "src/agent.ts" }] } },
  ];
  const events = traceToUiEvents(records);
  const toolEnd = events.find((event) => event.type === "tool_end");
  const sources = toolEnd?.sources as Array<{ title: string; url: string }> | undefined;
  assert.deepEqual(sources, [{ title: "Example page", url: "https://example.com/a" }],
    "only an http(s) link survives, sanitized and de-duplicated");
  const items = events.reduce((rows, event) => reduceEvent(rows as never[], event as never, false), [] as unknown[]);
  const turnSources = collectTurnSources(items as Array<{ kind?: string; sources?: unknown[] }>);
  assert.deepEqual(turnSources, [{ title: "Example page", url: "https://example.com/a" }],
    "the sub-agent trace yields the same external source list the conversation shows");
});
