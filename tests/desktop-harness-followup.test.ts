import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Agent } from "../src/agent.js";
import { SessionController } from "../src/controller.js";
import { createSideSession, forkSession, ForkError } from "../src/fork.js";
import { writeGoal } from "../src/goal.js";
import { MemoryStore } from "../src/memory.js";
import { buildCustomOpenSpec, startServer, validCustomApplicationPath, WebHub } from "../src/server.js";
import { SessionStore, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function toolNames(tools: unknown[]): string[] {
  return tools.map((definition) => {
    const row = definition as { function?: { name?: unknown }; name?: unknown };
    return String(row.function?.name ?? row.name ?? "");
  }).filter(Boolean);
}

test("side question: offers only read/grep/find and refuses a write command at execution", async () => {
  const root = tmp("nexon-side-readonly-");
  try {
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, "note.txt"), "side read works\n", "utf8");
    let offered: string[] = [];
    let system = "";
    let calls = 0;
    const callOpts: Array<{ disableNativeSearch?: boolean } | undefined> = [];
    const provider: Provider = {
      async chat(messages: ChatMessage[], tools: unknown[], _cfg, _onEvent, opts): Promise<ModelReply> {
        calls += 1;
        callOpts.push(opts);
        if (calls === 1) {
          offered = toolNames(tools);
          system = String(messages[0]?.content ?? "");
          return {
            content: null,
            toolCalls: [
              { id: "b1", name: "bash", arguments: { command: "echo nope > side-write.txt", description: "attempt write" } },
              { id: "r1", name: "read", arguments: { path: "note.txt" } },
            ],
            usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 },
          };
        }
        return { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 } };
      },
    };
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "what is in note.txt?",
      provider,
      home: path.join(root, "home"),
      sideBranch: true,
      permissionMode: () => "full",
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0 } as Partial<Config>,
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.deepEqual([...offered].sort(), ["find", "grep", "read"]);
    assert.ok(callOpts.length > 0 && callOpts.every((opts) => opts?.disableNativeSearch === true),
      "every side-question call suppresses provider-side native search");
    assert.match(system, /side question/i);
    const transcript = agent.transcript.get();
    const denied = transcript.find((item) => item.role === "tool" && item.tool_call_id === "b1");
    assert.ok(denied && String(denied.content).includes("read-only"), "bash is refused before running");
    assert.equal(fs.existsSync(path.join(work, "side-write.txt")), false, "the denied command had no side effect");
    const read = transcript.find((item) => item.role === "tool" && item.tool_call_id === "r1");
    assert.ok(read && String(read.content).includes("side read works"), "the read result reaches the side branch");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("side question: inherited parent history is context for the model only, not shown by the branch controller", async () => {
  const root = tmp("nexon-side-history-");
  try {
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const store = new SessionStore(home);
    const parent = store.create(work, null, { title: "parent" });
    const parentDir = store.dir(parent.id);
    fs.writeFileSync(path.join(parentDir, "transcript.json"), JSON.stringify([
      { role: "system", content: "system" },
      { role: "user", content: "parent question" },
      { role: "assistant", content: "parent answer" },
    ]), "utf8");
    fs.mkdirSync(path.join(parentDir, "log"), { recursive: true });
    fs.writeFileSync(path.join(parentDir, "log", "journal.jsonl"), [
      JSON.stringify({ type: "user", text: "parent question", at: 1 }),
      JSON.stringify({ type: "assistant", text: "parent answer", at: 2 }),
      "",
    ].join("\n"), "utf8");

    const side = createSideSession(store, parent.id, undefined);
    const hub = new WebHub({ store: new SessionStore(home) });
    try {
      const controller = hub.controller(side.id);
      assert.ok(controller, "the side controller opens");
      assert.deepEqual(controller.history(), [], "the inherited parent prefix stays out of the side history");
      assert.deepEqual(controller.context().items, [], "the context view does not expose the inherited parent prefix");
      assert.throws(() => forkSession(store, side.id, undefined), ForkError, "a side branch cannot be forked into a visible conversation");
      fs.appendFileSync(path.join(store.dir(side.id), "log", "journal.jsonl"),
        JSON.stringify({ type: "user", text: "my side question", at: 3 }) + "\n", "utf8");
      const rows = controller.history();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].type, "user");
      assert.equal(rows[0].text, "my side question");
      controller.close();
    } finally {
      hub.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("side question: controller direct calls stay read-only and do not name or extract memory", async () => {
  const root = tmp("nexon-side-controller-");
  try {
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const store = new SessionStore(home);
    const parent = store.create(work, null, { title: "parent" });
    const parentDir = store.dir(parent.id);
    fs.writeFileSync(path.join(parentDir, "transcript.json"), JSON.stringify([
      { role: "system", content: "system" },
      { role: "user", content: "parent question" },
      { role: "assistant", content: "parent answer" },
    ]), "utf8");
    fs.mkdirSync(path.join(parentDir, "log"), { recursive: true });
    fs.writeFileSync(path.join(parentDir, "log", "journal.jsonl"), [
      JSON.stringify({ type: "user", text: "parent question", at: 1 }),
      JSON.stringify({ type: "assistant", text: "parent answer", at: 2 }),
      "",
    ].join("\n"), "utf8");
    const side = createSideSession(store, parent.id, undefined);
    const calls: Array<{ prompt: string; opts: { disableNativeSearch?: boolean } | undefined }> = [];
    const provider: Provider = {
      async chat(messages: ChatMessage[], _tools, _cfg, _onEvent, opts): Promise<ModelReply> {
        calls.push({ prompt: String(messages.at(-1)?.content ?? ""), opts });
        return { content: "side answer", toolCalls: [], usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 } };
      },
    };
    const controller = new SessionController({
      id: side.id,
      cwd: work,
      store,
      provider,
      configOverride: { maxTurns: 4, stallThreshold: 0 },
    });
    try {
      controller.send("side question?");
      const started = Date.now();
      while (controller.busy && Date.now() - started < 5_000) await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(calls.length, 1, "only the main answer call runs; no naming or memory extraction");
      assert.ok(calls.every((call) => call.opts?.disableNativeSearch === true),
        "every side controller call suppresses provider-side native search");
      assert.equal(controller.context().actual, null);
      assert.equal(controller.context().items.length > 0, true);
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("goal and environment context share one trailing message so the cached prefix never shifts", async () => {
  const root = tmp("nexon-goal-tail-");
  try {
    const work = path.join(root, "work");
    const sessionDir = path.join(root, "session");
    fs.mkdirSync(work, { recursive: true });
    const now = Date.now();
    writeGoal(sessionDir, {
      objective: "ship the follow-up",
      status: "active",
      limits: {},
      usage: { seconds: 0, tokens: 0, requests: 0 },
      createdAt: now,
      updatedAt: now,
    });
    let seen: ChatMessage[] = [];
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        seen = messages;
        return { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 } };
      },
    };
    const agent = new Agent({
      sessionDir,
      task: "hello",
      provider,
      home: path.join(root, "home"),
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0 } as Partial<Config>,
    });
    assert.equal((await agent.run()).status, "done");
    const tails = seen.filter((message) => typeof message.content === "string"
      && message.content.includes("<nexon:goal>") && message.content.includes("<nexon:environment>"));
    assert.equal(tails.length, 1, "goal and environment are in the same trailing message");
    assert.equal(seen.at(-1)?.role, "user");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("context snapshots stay durable and are appended only when their section changes", async () => {
  const root = tmp("nexon-context-snapshots-");
  try {
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    trustFolder(work, home);
    new MemoryStore({ home, cwd: work }).write({
      name: "note", description: "project note", type: "project", body: "remember this",
    });
    fs.writeFileSync(path.join(work, "a.txt"), "hello\n", "utf8");
    const calls: ChatMessage[][] = [];
    let count = 0;
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        calls.push(messages.map((message) => ({ ...message })));
        count += 1;
        if (count === 1) {
          return {
            content: "```todo\n[{\"title\": \"read the file\", \"status\": \"in-progress\"}]\n```",
            toolCalls: [{ id: "r1", name: "read", arguments: { path: "a.txt" } }],
            usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 },
          };
        }
        if (count === 2) {
          return {
            content: null,
            toolCalls: [{ id: "r2", name: "read", arguments: { path: "a.txt" } }],
            usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 },
          };
        }
        return { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 } };
      },
    };
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "read twice",
      provider,
      home,
      configOverride: { workdir: work, stallThreshold: 0 },
    });
    assert.equal((await agent.run()).status, "done");
    // Three conversation turns plus one step-finish reminder turn because the todo block still
    // holds an in-progress item at the final reply.
    assert.equal(calls.length, 4);
    assert.ok(calls[3]!.some((message) => String(message.content).includes("unfinished step")));
    for (const sent of calls) {
      const memories = sent.filter((message) => message.contextSnapshot === "memory");
      assert.equal(memories.length, 1, "the memory snapshot is appended once and never re-sent as a duplicate");
      assert.match(String(memories[0]?.content), /<nexon:memory>/);
      assert.equal(String(sent.at(-1)?.content).includes("<nexon:memory>"), false, "the live tail carries no memory block");
    }
    const memoryAt = calls[0].findIndex((message) => message.contextSnapshot === "memory");
    assert.ok(memoryAt >= 0);
    assert.equal(calls[2][memoryAt]?.content, calls[0][memoryAt]?.content, "the snapshot keeps its bytes and position");
    // The plan changed after the first reply: exactly one plan snapshot is appended and then reused.
    assert.equal(calls[0].filter((message) => message.contextSnapshot === "plan").length, 0);
    for (const sent of calls.slice(1)) {
      const plans = sent.filter((message) => message.contextSnapshot === "plan");
      assert.equal(plans.length, 1);
      assert.match(String(plans[0]?.content), /\[nexon\] plan: \[~\] read the file/);
    }
    assert.equal(
      calls[1].find((message) => message.contextSnapshot === "plan")?.content,
      calls[2].find((message) => message.contextSnapshot === "plan")?.content,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a legacy status line without the marker is replaced and a lookalike user message is kept", async () => {
  const root = tmp("nexon-legacy-status-");
  try {
    const work = path.join(root, "work");
    const sessionDir = path.join(root, "session");
    fs.mkdirSync(work, { recursive: true });
    fs.mkdirSync(sessionDir, { recursive: true });
    const oldStatus = "[nexon] turn 1 · ctx 120 · 5 in / 3 out · $0 · 1.2s\n[nexon] plan: [x] shipped";
    fs.writeFileSync(path.join(sessionDir, "transcript.json"), JSON.stringify([
      { role: "system", content: "system" },
      { role: "user", content: "earlier question" },
      { role: "assistant", content: "earlier answer" },
      { role: "user", content: oldStatus },
      { role: "user", content: "[nexon] turn 2 is a question I typed" },
    ]), "utf8");
    let seen: ChatMessage[] = [];
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        seen = messages;
        return { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 } };
      },
    };
    const agent = new Agent({
      sessionDir,
      task: "new question",
      resume: true,
      provider,
      home: path.join(root, "home"),
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0 } as Partial<Config>,
    });
    assert.equal((await agent.run()).status, "done");
    assert.equal(seen.some((message) => typeof message.content === "string" && message.content.includes("1.2s")), false,
      "the legacy status line is stripped from the request prefix");
    assert.equal(seen.some((message) => message.content === "[nexon] turn 2 is a question I typed"), true,
      "a user message that merely starts like a status line stays");
    const tail = seen.at(-1);
    assert.equal(tail?.role, "user");
    assert.match(String(tail?.content), /\[nexon\] turn /, "a current status line is added to the tail");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("custom file opener validates absolute application paths and builds direct launches", () => {
  if (process.platform === "win32") assert.equal(validCustomApplicationPath("C:\\Program Files\\Editor\\editor.exe"), true);
  assert.equal(validCustomApplicationPath(path.resolve("Applications", "Editor.app")), true);
  assert.equal(validCustomApplicationPath("editor.exe"), false, "a relative name is refused");
  assert.equal(validCustomApplicationPath("C:\\bad\npath.exe"), false, "newlines are refused");
  assert.equal(validCustomApplicationPath("C:\\bad\tpath.exe"), false, "tabs are refused");
  assert.equal(validCustomApplicationPath("/Applications/Editor\u001b.app"), false, "escape characters are refused");
  assert.equal(validCustomApplicationPath("\\\\server\\share\\editor.exe"), false, "UNC paths are refused");
  assert.equal(validCustomApplicationPath("//server/share/editor"), false, "shared device paths are refused");
  assert.equal(validCustomApplicationPath("\\\\?\\C:\\editor.exe"), false, "device prefixes are refused");
  assert.equal(validCustomApplicationPath("/Applications/Editor\u200e.app"), false, "bidi marks are refused");
  assert.equal(validCustomApplicationPath("/Applications/Editor\u009b.app"), false, "C1 controls are refused");
  assert.equal(validCustomApplicationPath(42), false);

  const win = buildCustomOpenSpec("win32", "C:\\Program Files\\Editor\\editor.exe", "C:\\work\\a b.ts");
  assert.deepEqual(win, {
    command: "C:\\Program Files\\Editor\\editor.exe",
    args: ["C:\\work\\a b.ts"],
    windowsVerbatimArguments: false,
    windowsHide: true,
  });
  assert.equal(buildCustomOpenSpec("win32", "C:\\bad.cmd", "C:\\work\\a.ts"), null, "Windows custom opener must be an exe");
  const mac = buildCustomOpenSpec("darwin", "/Applications/Editor.app", "/work/a.ts");
  assert.equal(mac?.command, "open");
  assert.deepEqual(mac?.args, ["-a", "/Applications/Editor.app", "/work/a.ts"]);
  const dir = buildCustomOpenSpec("darwin", "/Applications/Editor.app", "/work/dir", true);
  assert.deepEqual(dir?.args, ["-a", "/Applications/Editor.app", "/work/dir"]);
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const app = fs.readFileSync(path.join(root, "desktop", "renderer", "src", "App.tsx"), "utf8");
  assert.match(app, /type TurnPhase = "thinking" \| "executing" \| "approval" \| "writing" \| "compacting"/);
  assert.match(app, /compacting: "phaseCompacting"/);
  assert.match(app, /text-sm italic/);
  const scroller = fs.readFileSync(path.join(root, "desktop", "renderer", "src", "components", "agents", "message-scroller.tsx"), "utf8");
  assert.match(scroller, /railPreviewRef/);
  assert.match(scroller, /busy \? 360 : 180/);
  const code = fs.readFileSync(path.join(root, "desktop", "renderer", "src", "components", "agents", "agent-code.tsx"), "utf8");
  assert.match(code, /TOKEN_CACHE_CHAR_LIMIT/);
});

test("settings API accepts only an absolute custom application path and clears it to empty", async () => {
  const home = tmp("nexon-opener-settings-");
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  try {
    const url = new URL(running.url);
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
    const post = (value: unknown) => fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "file_opener_custom_app", value }),
    });
    const relative = await post("editor.exe");
    assert.equal(relative.status, 400);
    assert.equal((await post(path.join(home, "bad\tname.exe"))).status, 400, "control characters are refused");
    assert.equal((await post("\\\\server\\share\\editor.exe")).status, 400, "UNC paths are refused");
    const absolute = await post(path.join(home, "Editor", "editor.exe"));
    assert.equal(absolute.status, 200);
    const saved = await absolute.json() as { values?: { file_opener_custom_app?: unknown } };
    assert.equal(saved.values?.file_opener_custom_app, path.join(home, "Editor", "editor.exe"));
    const cleared = await post(null);
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json() as { values?: { file_opener_custom_app?: unknown } }).values?.file_opener_custom_app, "");
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
