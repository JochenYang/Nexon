import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { forkSession } from "../src/fork.js";
import type { Provider } from "../src/provider.js";
import { SessionStore, readLoadedToolsMetadata, trustFolder } from "../src/session.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function toolNames(tools: unknown[]): string[] {
  return tools
    .map((tool) => (tool as { function?: { name?: unknown } }).function?.name)
    .filter((name): name is string => typeof name === "string");
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage };
}

test("Agent persists loaded tools across restart and never advertises unloaded ones", async () => {
  const root = tmp("nexon-tool-persist-agent-");
  const work = path.join(root, "work");
  const home = path.join(root, "home");
  fs.mkdirSync(work, { recursive: true });
  const sessionDir = path.join(root, "session");
  try {
    let step = 0;
    const first: Provider = {
      async chat(_messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
        step += 1;
        if (step === 1) {
          assert.equal(toolNames(tools).includes("fetch"), false);
          return reply(null, [{ id: "t1", name: "tool_search", arguments: { names: ["fetch"] } }]);
        }
        return reply("done");
      },
    };
    const agent = new Agent({
      sessionDir,
      task: "load fetch",
      provider: first,
      home,
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 5, stallThreshold: 0 } as Partial<Config>,
    });
    assert.equal((await agent.run()).status, "done");
    assert.deepEqual(readLoadedToolsMetadata(sessionDir), ["fetch"], "the loaded set is persisted beside the session");

    let resumedTools: string[] = [];
    const second: Provider = {
      async chat(_messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
        resumedTools = toolNames(tools);
        return reply("resumed");
      },
    };
    const resumed = new Agent({
      sessionDir,
      task: "resume",
      resume: true,
      provider: second,
      home,
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 5, stallThreshold: 0 } as Partial<Config>,
    });
    assert.equal((await resumed.run()).status, "done");
    assert.ok(resumedTools.includes("fetch"), "a restarted Agent offers the loaded tool again");
    assert.equal(resumedTools.includes("websearch"), false, "a tool that was never loaded stays out");
    assert.equal(resumedTools.includes("session_search"), false);
  } finally {
    cleanup(root);
  }
});

class ScriptProvider implements Provider {
  readonly seen: ChatMessage[][] = [];
  private readonly scripts: ModelReply[];
  constructor(scripts: ModelReply[]) {
    this.scripts = scripts;
  }
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    this.seen.push(structuredClone(messages));
    return this.scripts.shift() ?? reply("done");
  }
}

async function turn(controller: SessionController, text: string): Promise<UiEvent[]> {
  const events: UiEvent[] = [];
  const idle = new Promise<void>((resolve) => {
    const off = controller.subscribe((ev) => {
      events.push(ev);
      if (ev.type === "idle") { off(); resolve(); }
    });
  });
  assert.equal(controller.send(text).result, "sent");
  await idle;
  return events;
}

test("loaded tools persist in the session record, survive fork and are cleared by a conversation reset", async () => {
  const root = tmp("nexon-tool-persist-controller-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  trustFolder(work, home);
  const store = new SessionStore(home);
  const record = store.create(work);
  try {
    const firstProvider = new ScriptProvider([
      reply(null, [{ id: "t1", name: "tool_search", arguments: { names: ["fetch"] } }]),
      reply("loaded"),
    ]);
    const first = new SessionController({ id: record.id, cwd: record.cwd, store, provider: firstProvider });
    try {
      await turn(first, "load fetch");
    } finally {
      first.close();
    }
    assert.deepEqual(store.get(record.id)?.loaded_tools, ["fetch"], "the session record keeps the loaded tool");

    const secondProvider = new ScriptProvider([reply("again")]);
    const second = new SessionController({ id: record.id, cwd: record.cwd, store, provider: secondProvider });
    let reopenedTools: string[] = [];
    try {
      await turn(second, "again");
      reopenedTools = toolNames(
        // The request's tools are the ones the model saw; read them from the provider snapshot's
        // paired tool list via the controller's current offer.
        (second.agent as unknown as { tools: () => unknown[] }).tools(),
      );
    } finally {
      second.close();
    }
    assert.ok(reopenedTools.includes("fetch"), "reopening the session offers the loaded tool");
    assert.equal(reopenedTools.includes("websearch"), false, "unloaded tools stay hidden after restart");

    const forked = forkSession(store, record.id, undefined);
    assert.deepEqual(store.get(forked.id)?.loaded_tools, ["fetch"], "a fork inherits the parent's loaded tools");
    const forkProvider = new ScriptProvider([reply("forked")]);
    const forkController = new SessionController({ id: forked.id, cwd: work, store, provider: forkProvider });
    try {
      await turn(forkController, "continue");
      const offered = toolNames((forkController.agent as unknown as { tools: () => unknown[] }).tools());
      assert.ok(offered.includes("fetch"), "the fork's first request carries the inherited tool");
    } finally {
      forkController.close();
    }

    const resetProvider = new ScriptProvider([reply("fresh")]);
    const resetController = new SessionController({ id: record.id, cwd: work, store, provider: resetProvider });
    try {
      const reset = resetController.resetConversation();
      assert.equal(reset.ok, true);
      const offeredAfterReset = toolNames((resetController.agent as unknown as { tools: () => unknown[] }).tools());
      assert.equal(offeredAfterReset.includes("fetch"), false, "reset clears the loaded tools");
      assert.equal(store.get(record.id)?.loaded_tools, undefined, "the record no longer lists loaded tools");
      assert.deepEqual(readLoadedToolsMetadata(store.dir(record.id)), [], "the sidecar is cleared too");
      await turn(resetController, "fresh");
      const offeredNextTurn = toolNames((resetController.agent as unknown as { tools: () => unknown[] }).tools());
      assert.equal(offeredNextTurn.includes("fetch"), false, "the next turn after reset does not offer the old tool");
    } finally {
      resetController.close();
    }
  } finally {
    cleanup(root);
  }
});
