import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import { startServer } from "../src/server.js";
import { saveSettings, SessionStore, trustFolder } from "../src/session.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

const bigUsage = { promptTokens: 80, completionTokens: 40, cachedPromptTokens: 0 };
const smallUsage = { promptTokens: 5, completionTokens: 2, cachedPromptTokens: 0 };

test("token budget: reaching the budget stops before the next model call and says why", async () => {
  const home = tmp("nexon-budget-home-");
  const cwd = tmp("nexon-budget-cwd-");
  try {
    fs.writeFileSync(path.join(cwd, "a.txt"), "hello\n");
    trustFolder(cwd, home);
    saveSettings({ token_budget: 100 }, home);
    const provider = new ScriptProvider([
      {
        content: null,
        toolCalls: [{ id: "call_1", name: "read", arguments: { path: "a.txt" } }],
        usage: bigUsage,
      },
      { content: "should not be reached", toolCalls: [], usage: smallUsage },
    ]);
    const events: Array<{ kind: string; data: unknown }> = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "work",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => events.push({ kind, data }),
    });
    const result = await agent.run();
    assert.equal(result.status, "token_budget");
    assert.match(result.reply, /token budget reached: this session has used 120 of 100 tokens/);
    assert.equal(provider.i, 1, "the second model call was never made");
    assert.ok(events.some((row) => row.kind === "token_budget"));
    assert.ok(events.some((row) => row.kind === "turn_end" && (row.data as { status?: string }).status === "token_budget"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("token budget: unlimited when unset or invalid, and the session state carries used and limit", async () => {
  const home = tmp("nexon-budget-state-home-");
  const cwd = tmp("nexon-budget-state-cwd-");
  const store = new SessionStore(home);
  const record = store.create(cwd);
  trustFolder(cwd, home);
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: new ScriptProvider([{ content: "ok", toolCalls: [], usage: smallUsage }]),
  });
  try {
    let state = controller.state();
    assert.equal(state.token_budget, null);
    assert.equal(state.tokens_used, 0);
    saveSettings({ token_budget: 5000 }, home);
    state = controller.state();
    assert.equal(state.token_budget, 5000);
    assert.equal(state.tokens_used, 0);
    saveSettings({ token_budget: "nope" }, home);
    assert.equal(controller.state().token_budget, null, "an invalid stored value reads as unlimited");
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("token budget: a controller stops with a readable summary when the budget is reached", async () => {
  const home = tmp("nexon-budget-controller-home-");
  const cwd = tmp("nexon-budget-controller-cwd-");
  try {
    fs.writeFileSync(path.join(cwd, "a.txt"), "hello\n");
    trustFolder(cwd, home);
    saveSettings({ token_budget: 100 }, home);
    const store = new SessionStore(home);
    const record = store.create(cwd);
    const provider = new ScriptProvider([
      {
        content: null,
        toolCalls: [{ id: "c1", name: "read", arguments: { path: "a.txt" } }],
        usage: bigUsage,
      },
      { content: "should not be reached", toolCalls: [], usage: smallUsage },
    ]);
    const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
    try {
      controller.send("go");
      const deadline = Date.now() + 10_000;
      let ended: Record<string, unknown> | null = null;
      while (Date.now() < deadline) {
        ended = controller.history().find((event) => event.type === "turn_end") as Record<string, unknown> | undefined ?? null;
        if (ended) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(ended, "the turn ended");
      assert.equal(ended.status, "stopped_token_budget");
      assert.match(String(ended.summary ?? ""), /token budget reached: this session has used 120 of 100 tokens/);
      assert.equal(provider.i, 1, "no model call past the budget");
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("token budget: the settings route validates, persists, reports and clears it", async () => {
  const home = tmp("nexon-budget-api-home-");
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  const running = await startServer({ store: new SessionStore(home), mcp: false, cwd: work });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const post = async (body: unknown) => {
    const res = await fetch(`${url.origin}/api/settings`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const saved = await post({ key: "token_budget", value: 12_000 });
    assert.equal(saved.status, 200);
    assert.equal((saved.body.values as Record<string, unknown>).token_budget, 12_000);
    const stored = JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8")) as Record<string, unknown>;
    assert.equal(stored.token_budget, 12_000);

    const bad = await post({ key: "token_budget", value: 0 });
    assert.equal(bad.status, 400);
    const clear = await post({ key: "token_budget", value: null });
    assert.equal(clear.status, 200);
    assert.equal((clear.body.values as Record<string, unknown>).token_budget, null);
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
