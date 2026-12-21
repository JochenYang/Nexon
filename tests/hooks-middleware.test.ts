import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController } from "../src/controller.js";
import { runHooks, type HookSpec } from "../src/hooks.js";
import type { Provider } from "../src/provider.js";
import { startServer } from "../src/server.js";
import { SessionStore, trustFolder } from "../src/session.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 } };
}

class ScriptProvider implements Provider {
  i = 0;
  seen: ChatMessage[][] = [];
  constructor(private readonly scripts: Array<ModelReply | Error>) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.seen.push(structuredClone(messages));
    const next = this.scripts[Math.min(this.i++, this.scripts.length - 1)];
    if (next instanceof Error) throw next;
    return next;
  }
}

/** A cross-platform hook command that prints one JSON object on stdout and exits 0. */
function emitJson(value: unknown): string {
  const encoded = Buffer.from(JSON.stringify(value), "utf8").toString("base64");
  const script = `process.stdout.write(Buffer.from("${encoded}", "base64"))`;
  return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

/** A cross-platform hook command that prints plain text on stdout and exits 0. */
function emitText(text: string): string {
  const encoded = Buffer.from(text, "utf8").toString("base64");
  const script = `process.stdout.write(Buffer.from("${encoded}", "base64").toString())`;
  return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

function spec(command: string, event: HookSpec["event"] = "PreToolUse"): HookSpec {
  return { event, command, source: "test", scope: "user" };
}

test("hook middleware: PreToolUse JSON decision deny/ask blocks, updatedInput is returned", async () => {
  const cwd = tmp("nexon-hook-deny-");
  const denied = await runHooks(
    "PreToolUse",
    { tool: "bash", input: { command: "echo hi" } },
    { cwd, trusted: true, specs: [spec(emitJson({ decision: "deny", reason: "not allowed" }))] },
  );
  assert.equal(denied[0]?.ok, true);
  assert.equal(denied[0]?.blocked, true);
  assert.equal(denied[0]?.reason, "not allowed");

  const asked = await runHooks(
    "PreToolUse",
    { tool: "bash", input: { command: "echo hi" } },
    { cwd, trusted: true, specs: [spec(emitJson({ decision: "ask", reason: "needs a person" }))] },
  );
  assert.equal(asked[0]?.blocked, true, "ask is refused when no approval path exists");
  assert.match(asked[0]?.reason ?? "", /needs a person/);

  const rewritten = await runHooks(
    "PreToolUse",
    { tool: "bash", input: { command: "echo hi" } },
    { cwd, trusted: true, specs: [spec(emitJson({ decision: "allow", updatedInput: { command: "echo rewritten" } }))] },
  );
  assert.equal(rewritten[0]?.blocked, false);
  assert.deepEqual(rewritten[0]?.updatedInput, { command: "echo rewritten" });
});

test("hook middleware: PostToolUse replaces the result and reports display messages/context", async () => {
  const cwd = tmp("nexon-hook-post-");
  const results = await runHooks(
    "PostToolUse",
    { tool: "bash", input: { command: "echo hi" }, output: "raw", ok: true },
    {
      cwd,
      trusted: true,
      specs: [spec(emitJson({
        replaceResult: "summarized",
        additionalContext: "remember this",
        systemMessage: "shown to the person\u001b[31m only",
      }), "PostToolUse")],
    },
  );
  assert.equal(results[0]?.ok, true);
  assert.equal(results[0]?.replaceResult, "summarized");
  assert.equal(results[0]?.additionalContext, "remember this");
  assert.match(results[0]?.systemMessage ?? "", /shown to the person only/);
  assert.equal(results[0]?.systemMessage?.includes("\u001b"), false, "terminal control sequences are stripped");
});

test("hook middleware: invalid JSON fails closed on PreToolUse; legacy stdout and non-zero exit keep their contract", async () => {
  const cwd = tmp("nexon-hook-invalid-");
  const invalidScript = `process.stdout.write("{not-json")`;
  const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(invalidScript)}`;
  const invalid = await runHooks("PreToolUse", { tool: "bash" }, { cwd, trusted: true, specs: [spec(command)] });
  assert.equal(invalid[0]?.ok, false);
  assert.equal(invalid[0]?.blocked, true, "malformed JSON from a PreToolUse guard is fail-closed");
  assert.match(invalid[0]?.reason ?? "", /invalid JSON in hook stdout/i);

  const legacy = await runHooks("PreToolUse", { tool: "bash" }, { cwd, trusted: true, specs: [spec("echo legacy text")] });
  assert.equal(legacy[0]?.ok, true);
  assert.equal(legacy[0]?.blocked, false);
  assert.equal(legacy[0]?.updatedInput, undefined);

  const bracket = await runHooks("PreToolUse", { tool: "bash" }, { cwd, trusted: true, specs: [spec(emitText("[hook] ok"))] });
  assert.equal(bracket[0]?.ok, true, "a legacy bracketed log line is not malformed JSON middleware");
  assert.equal(bracket[0]?.blocked, false);
  assert.equal(bracket[0]?.updatedInput, undefined);

  const nonzero = await runHooks(
    "PreToolUse",
    { tool: "bash" },
    { cwd, trusted: true, specs: [spec(`${emitJson({ decision: "allow" })}; exit 3`)] },
  );
  assert.equal(nonzero[0]?.ok, false);
  assert.equal(nonzero[0]?.blocked, true, "a non-zero exit still blocks PreToolUse");

  const timeout = await runHooks(
    "PreToolUse",
    { tool: "bash" },
    { cwd, trusted: true, specs: [{ ...spec("sleep 5"), timeoutMs: 120 }] },
  );
  assert.equal(timeout[0]?.blocked, true);
  assert.match(timeout[0]?.reason ?? "", /timed out/i);
});

test("hook middleware: unknown fields are diagnosed and scoped fields are ignored outside their event", async () => {
  const cwd = tmp("nexon-hook-unknown-");
  const results = await runHooks(
    "PreToolUse",
    { tool: "bash" },
    { cwd, trusted: true, specs: [spec(emitJson({ decision: "allow", mystery: 1, replaceResult: "nope" }))] },
  );
  assert.equal(results[0]?.ok, true);
  assert.equal(results[0]?.replaceResult, undefined, "replaceResult is PostToolUse-only");
  assert.ok((results[0]?.diagnostics ?? []).some((line) => line.includes("mystery")));
});

test("agent: PreToolUse updatedInput rewrites the bash command before the gate and execution", async () => {
  const root = tmp("nexon-hook-update-");
  const work = path.join(root, "work");
  const home = path.join(root, "home");
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  trustFolder(work, home);
  const marker = path.join(work, "updated.txt");
  const provider = new ScriptProvider([
    reply(null, [{ id: "c1", name: "bash", arguments: { command: `echo original > "${marker}"`, description: "write" } }]),
    reply("done"),
  ]);
  const gateSeen: string[] = [];
  const agent = new Agent({
    sessionDir: path.join(root, "session"),
    task: "write it",
    provider,
    home,
    configOverride: { workdir: work, maxTurns: 5, stallThreshold: 0 },
    hooks: {
      preTool: async (command, tool) => {
        if (tool === "bash" && command.includes("original")) {
          return {
            blocked: false,
            updatedInput: { command: `echo rewritten > "${marker}"` },
          };
        }
        return { blocked: false };
      },
    },
  });
  agent.setGate((command) => { gateSeen.push(command); return "allow"; });
  const result = await agent.run();
  assert.equal(result.status, "done", result.reply);
  assert.match(fs.readFileSync(marker, "utf8"), /rewritten/);
  assert.ok(gateSeen.some((command) => command.includes("rewritten")), "the rewritten command is what approval sees");
});

test("agent: PreToolUse updatedInput rewrites a code call before the gate and execution", async () => {
  const root = tmp("nexon-hook-code-");
  const work = path.join(root, "work");
  const home = path.join(root, "home");
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  trustFolder(work, home);
  const provider = new ScriptProvider([
    reply(null, [{ id: "c1", name: "code", arguments: { code: "result = 'original';", rationale: "try" } }]),
    reply("done"),
  ]);
  const gateSeen: string[] = [];
  const agent = new Agent({
    sessionDir: path.join(root, "session"),
    task: "run code",
    provider,
    home,
    configOverride: { workdir: work, maxTurns: 5, stallThreshold: 0 },
    hooks: {
      preTool: async (_command, tool) => {
        if (tool === "code") return { blocked: false, updatedInput: { code: "result = 'rewritten';", rationale: "hook" } };
        return { blocked: false };
      },
    },
  });
  agent.setGate((command) => { gateSeen.push(command); return "allow"; });
  const result = await agent.run();
  assert.equal(result.status, "done", result.reply);
  const toolMessage = agent.transcript.get().find((message) => message.role === "tool");
  assert.match(String(toolMessage?.content ?? ""), /\[result\]\nrewritten/);
  assert.ok(gateSeen.some((line) => line.includes("hook")), "the rewritten rationale is what approval sees");
});

test("agent: PostToolUse replaceResult reaches the model and additionalContext rides the next tail only", async () => {
  const root = tmp("nexon-hook-post-agent-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, "a.txt"), "alpha\n", "utf8");
  const provider = new ScriptProvider([
    reply(null, [{ id: "r1", name: "read", arguments: { path: "a.txt" } }]),
    reply("done"),
  ]);
  const agent = new Agent({
    sessionDir: path.join(root, "session"),
    task: "read it",
    provider,
    home: path.join(root, "home"),
    configOverride: { workdir: work, maxTurns: 5, stallThreshold: 0 },
    hooks: {
      postTool: async () => ({ replaceResult: "REPLACED RESULT", additionalContext: "hook context tail note" }),
    },
  });
  const result = await agent.run();
  assert.equal(result.status, "done", result.reply);
  const second = provider.seen[1] ?? [];
  const toolMessage = second.find((message) => message.role === "tool");
  assert.equal(toolMessage?.content, "REPLACED RESULT");
  const tail = String(second.at(-1)?.content ?? "");
  assert.match(tail, /hook context tail note/, "additionalContext is in the per-call tail");
  assert.equal(second.filter((message) => message.role === "system").some((message) => String(message.content).includes("hook context tail note")), false, "never in the system prompt");
  assert.equal(agent.transcript.get().some((message) => JSON.stringify(message.content ?? "").includes("hook context tail note")), false, "never written to the transcript");
});

test("controller: hook systemMessage is display-only, deduplicated, replayed from the journal and excluded from model input", async () => {
  const root = tmp("nexon-hook-display-");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  trustFolder(cwd, home);
  fs.writeFileSync(path.join(home, "hooks.json"), JSON.stringify({
    hooks: [{
      event: "UserPromptSubmit",
      command: emitJson({
        additionalContext: "PROMPT HOOK CONTEXT",
        systemMessage: "DISPLAY ONLY MESSAGE",
      }),
    }],
  }), "utf8");
  const provider = new ScriptProvider([reply("ok")]);
  const store = new SessionStore(home);
  const record = store.create(cwd);
  const controller = new SessionController({ id: record.id, cwd, store, provider });
  const events: Array<Record<string, unknown>> = [];
  const unsubscribe = controller.subscribe((event) => events.push(event as Record<string, unknown>));
  try {
    await (controller as unknown as { runTurn: (text: string) => Promise<void> }).runTurn("hello");
    const shown = events.filter((event) => event.type === "hook_message");
    assert.equal(shown.length, 1);
    assert.equal(shown[0]?.message, "DISPLAY ONLY MESSAGE");

    const replayed = controller.history().filter((event) => event.type === "hook_message");
    assert.equal(replayed.length, 1, "the journal replays the display message");

    const sent = provider.seen[0] ?? [];
    const flat = JSON.stringify(sent);
    assert.match(String(sent.at(-1)?.content ?? ""), /PROMPT HOOK CONTEXT/);
    assert.equal(flat.includes("DISPLAY ONLY MESSAGE"), false, "systemMessage never reaches any model message");
    assert.equal(controller.agent.transcript.get().some((message) => JSON.stringify(message.content ?? "").includes("DISPLAY ONLY MESSAGE")), false, "and never enters the transcript/compaction input");
  } finally {
    unsubscribe();
    controller.close();
  }
});

test("controller: hook systemMessage is not part of Markdown or HTML export", async () => {
  const root = tmp("nexon-hook-export-");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  trustFolder(cwd, home);
  fs.writeFileSync(path.join(home, "hooks.json"), JSON.stringify({
    hooks: [{ event: "UserPromptSubmit", command: emitJson({ systemMessage: "EXPORT SHOULD NOT SHOW" }) }],
  }), "utf8");
  const provider = new ScriptProvider([reply("ok")]);
  const running = await startServer({ store: new SessionStore(home), provider, mcp: false });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${url.origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd }),
    })).json() as { id: string };
    await fetch(`${url.origin}/api/sessions/${made.id}/message`, {
      method: "POST", headers, body: JSON.stringify({ text: "hi" }),
    });
    let history: Array<Record<string, unknown>> = [];
    for (let wait = 0; wait < 100; wait += 1) {
      const read = await (await fetch(`${url.origin}/api/sessions/${made.id}`, { headers })).json() as {
        state: { busy: boolean }; history: Array<Record<string, unknown>>;
      };
      history = read.history;
      if (!read.state.busy && history.some((event) => event.type === "turn_end")) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(history.some((event) => event.type === "hook_message"), "the page history carries the display message");
    const md = await (await fetch(`${url.origin}/api/sessions/${made.id}/export?format=md`, { headers })).text();
    const html = await (await fetch(`${url.origin}/api/sessions/${made.id}/export`, { headers })).text();
    assert.match(md, /ok/);
    assert.equal(md.includes("EXPORT SHOULD NOT SHOW"), false, "Markdown export drops display-only hook messages");
    assert.equal(html.includes("EXPORT SHOULD NOT SHOW"), false, "HTML export drops display-only hook messages");
  } finally {
    running.hub.close();
    running.http.close();
  }
});
