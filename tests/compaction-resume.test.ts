import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent, autoCompactThreshold } from "../src/agent.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { estimateMessagesTokens } from "../src/context-usage.js";
import { instructionPrompt, listInstructions } from "../src/instructions.js";
import { listSkills, skillPrompt } from "../src/skills.js";
import { SessionStore, saveSettings, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const usage = { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function writeSkill(root: string, name: string, description: string): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${name}.\n`, "utf8");
}

function reply(content: string, toolCalls: ModelReply["toolCalls"] = [], promptTokens = 10): ModelReply {
  return { content, toolCalls, usage: { promptTokens, completionTokens: 4, cachedPromptTokens: 0 } };
}

function counts(text: string): { catalogs: number; instructions: number } {
  return {
    catalogs: (text.match(/<available_skills>/g) ?? []).length,
    instructions: (text.match(/Project instructions:/g) ?? []).length,
  };
}

class CaptureProvider implements Provider {
  seen: ChatMessage[][] = [];
  constructor(private scripts: ModelReply[] = [reply("done")]) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    this.seen.push(JSON.parse(JSON.stringify(messages)) as ChatMessage[]);
    const next = this.scripts.shift() ?? reply("done");
    return next;
  }
}

function systemText(messages: ChatMessage[]): string {
  const first = messages[0];
  return first?.role === "system" && typeof first.content === "string" ? first.content : "";
}

async function turn(controller: SessionController, text: string): Promise<UiEvent[]> {
  const events: UiEvent[] = [];
  const idle = new Promise<void>((resolve) => {
    const off = controller.subscribe((event) => {
      events.push(event);
      if (event.type === "idle") { off(); resolve(); }
    });
  });
  assert.equal(controller.send(text).result, "sent");
  await idle;
  return events;
}

// ---------------------------------------------------------------------------
// W2: reopening a session keeps one skill catalog and one instruction list
// ---------------------------------------------------------------------------

test("W2: a reopened controller keeps one skill catalog and one instruction block in the system prompt", async () => {
  const root = tmp("nexon-w2-controller-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  writeSkill(path.join(home, "skills"), "alpha", "first alpha description");
  fs.writeFileSync(path.join(work, "AGENTS.md"), "# project rules\n", "utf8");
  trustFolder(work, home);
  const store = new SessionStore(home);
  const record = store.create(work);
  try {
    const first = new CaptureProvider([reply("one")]);
    const c1 = new SessionController({ id: record.id, cwd: work, store, provider: first });
    await turn(c1, "first");
    assert.equal(first.seen.length, 1);
    const firstSystem = systemText(first.seen[0]!);
    assert.deepEqual(counts(firstSystem), { catalogs: 1, instructions: 1 }, "the first turn carries each block once");
    c1.close();

    const second = new CaptureProvider([reply("two")]);
    const c2 = new SessionController({ id: record.id, cwd: work, store, provider: second });
    try {
      const savedSystem = String(c2.agent.transcript.get()[0]?.content ?? "");
      assert.deepEqual(counts(savedSystem), { catalogs: 1, instructions: 1 }, "reopening does not append a second copy");
      assert.equal(String(c2.agent.transcript.get()[0]?.content ?? "").includes("first alpha description"), true);
      await turn(c2, "second");
      const reopenedSystem = systemText(second.seen[0]!);
      assert.deepEqual(counts(reopenedSystem), { catalogs: 1, instructions: 1 }, "the reopened turn sends each block once");
      assert.equal((reopenedSystem.match(/Skills: when a request matches/g) ?? []).length, 1, "the skill block text itself appears once");
    } finally {
      c2.close();
    }
  } finally {
    cleanup(root);
  }
});

test("W2: an Agent resumed with an unwrapped suffix does not duplicate the saved catalog and instructions, and still picks up a new skill", () => {
  const root = tmp("nexon-w2-agent-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  writeSkill(path.join(home, "skills"), "alpha", "first alpha description");
  fs.writeFileSync(path.join(work, "AGENTS.md"), "# project rules\n", "utf8");
  const session = path.join(root, "session");
  try {
    const skills = listSkills({ cwd: work, home, trusted: true, includeBuiltin: true });
    const wrappedCatalog = `<available_skills>\n${skillPrompt(skills)}\n</available_skills>`;
    const instructions = instructionPrompt(listInstructions(work, { trustedRoot: work, home }));
    fs.mkdirSync(session, { recursive: true });
    const savedSystem = ["System header.", wrappedCatalog, instructions].join("\n\n");
    fs.writeFileSync(path.join(session, "transcript.json"), JSON.stringify([
      { role: "system", content: savedSystem },
      { role: "user", content: "earlier" },
      { role: "assistant", content: "done" },
    ]), "utf8");

    // The constructor still passes the suffix in its bare shape on this path.
    const unwrapped = `${skillPrompt(skills)}\n\n${instructions}`;
    const provider: Provider = { async chat() { return reply("ok"); } };
    const resumed = new Agent({
      sessionDir: session,
      task: "next",
      resume: true,
      promptSuffix: unwrapped,
      instructionPrompt: instructions,
      instructionFiles: listInstructions(work, { trustedRoot: work, home }).map((file) => file.path),
      home,
      provider,
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0 },
    });
    const system = String(resumed.transcript.get()[0]?.content ?? "");
    assert.deepEqual(counts(system), { catalogs: 1, instructions: 1 }, "saved blocks are not appended again");
    assert.equal((system.match(/Skills: when a request matches/g) ?? []).length, 1, "one skill block text");
    assert.equal(system.includes("first alpha description"), true);

    // A skill added after the transcript was saved still enters the resumed system prompt, once.
    writeSkill(path.join(home, "skills"), "beta", "second beta description");
    const newerSkills = listSkills({ cwd: work, home, trusted: true, includeBuiltin: true });
    const newerInstructions = instructionPrompt(listInstructions(work, { trustedRoot: work, home }));
    const newer = new Agent({
      sessionDir: session,
      task: "next again",
      resume: true,
      promptSuffix: `<available_skills>\n${skillPrompt(newerSkills)}\n</available_skills>\n\n${newerInstructions}`,
      instructionPrompt: newerInstructions,
      instructionFiles: listInstructions(work, { trustedRoot: work, home }).map((file) => file.path),
      home,
      provider,
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0 },
    });
    const newerSystem = String(newer.transcript.get()[0]?.content ?? "");
    assert.deepEqual(counts(newerSystem), { catalogs: 1, instructions: 1 }, "still one of each after the catalog changed");
    assert.equal(newerSystem.includes("second beta description"), true, "the new skill reaches the resumed prompt");
    assert.equal((newerSystem.match(/first alpha description/g) ?? []).length, 1, "the old skill is not repeated");
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// W3: the reopened usage anchor carries the local total, so growth stays local
// ---------------------------------------------------------------------------

test("W3: a reopened usage anchor carries localTotal and the estimate grows by the local increment", async () => {
  const root = tmp("nexon-w3-anchor-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  trustFolder(work, home);
  const store = new SessionStore(home);
  const record = store.create(work);
  const log = path.join(store.dir(record.id), "log");
  fs.mkdirSync(log, { recursive: true });
  try {
    let promptTokens = 0;
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
        promptTokens = 9_000 + estimateMessagesTokens(messages.slice(-1));
        return reply("ok", [], promptTokens);
      },
    };
    // What the local snapshot of this session weighs, so the journal entry records the same
    // figure a live call would have: the anchor then starts with no delta to add.
    let localNow = 0;
    {
      const probe = new SessionController({ id: record.id, cwd: work, store, provider });
      localNow = probe.agent.contextUsage().totalTokens;
      probe.close();
    }
    fs.writeFileSync(path.join(log, "journal.jsonl"), `${JSON.stringify({
      type: "model_call",
      usage: { promptTokens: 9_000, completionTokens: 100, cachedPromptTokens: 8_000 },
      estimateTokens: 10_000,
      localTotal: localNow,
    })}\n`, "utf8");
    const controller = new SessionController({ id: record.id, cwd: work, store, provider });
    try {
      const before = controller.agent.contextUsage();
      assert.equal(before.totalCountSource, "provider_usage_anchored");
      assert.equal(before.anchor?.promptTokens, 9_000);
      assert.equal(before.anchor?.localTotal, localNow, "the reopened anchor carries the local total");
      assert.equal(before.totalTokens, 9_000, "the anchored total is the provider figure, not a scaled guess");

      const added: ChatMessage[] = [{ role: "user", content: "a short added message" }];
      controller.agent.transcript.append(added[0]!);
      const grown = controller.agent.contextUsage();
      assert.equal(grown.totalTokens, 9_000 + estimateMessagesTokens(added), "the estimate grows by the local increment");
      assert.equal(grown.anchor?.localTotal, localNow);

      await turn(controller, "next");
      const after = controller.agent.contextUsage();
      assert.equal(after.totalCountSource, "provider_usage_anchored");
      assert.ok(after.anchor && after.anchor.localTotal && after.anchor.localTotal > localNow, "the next real call re-anchors with a fresh local total");
      assert.equal(after.anchor?.promptTokens, promptTokens, "the re-anchored total is the real measurement");
      // The display is the measurement plus only the local growth of the one checkpoint appended
      // after the call, instead of scaling the whole snapshot by a stale ratio.
      assert.ok(after.totalTokens >= promptTokens, "the display includes the local growth after the call");
      assert.ok(after.totalTokens - promptTokens <= 120, `the display is within one checkpoint of the real promptTokens (was ${after.totalTokens - promptTokens})`);
      const journalCall = fs.readFileSync(path.join(log, "journal.jsonl"), "utf8")
        .trim().split("\n").map((line) => JSON.parse(line) as { type?: string; localTotal?: number })
        .filter((entry) => entry.type === "model_call").at(-1);
      assert.ok(journalCall && typeof journalCall.localTotal === "number" && journalCall.localTotal > 0, "model_call entries record their local total");
    } finally {
      controller.close();
    }
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// W4: threshold validation, first-call pre-check on a long session, isolated summary abort
// ---------------------------------------------------------------------------

test("W4a: a non-integer auto-compact threshold falls back to the default", () => {
  assert.equal(autoCompactThreshold(200_000, undefined, 90.5), 180_000, "non-integer percent falls back to 90%");
  assert.equal(autoCompactThreshold(200_000, undefined, 80.2), 180_000, "any non-integer falls back");
  assert.equal(autoCompactThreshold(200_000, undefined, 80), 160_000, "an integer percent is honoured");
  assert.equal(autoCompactThreshold(200_000, undefined, 50), 100_000);
  assert.equal(autoCompactThreshold(200_000, undefined, 40), 180_000, "out of range falls back");
});

test("W4b: a resumed long session compacts before its first call, while a fresh first message is never compacted", async () => {
  const root = tmp("nexon-w4b-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const baseCfg = {
    workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0,
    compactionEnabled: true, compactionKeepRecent: 4, compactionMaxAttempts: 2,
  };
  try {
    // A long existing history (the shape a resumed session opens with) under a window small enough
    // that the calibrated context is over the threshold before any call is made.
    const longHistory: ChatMessage[] = [{ role: "system", content: "system" }];
    for (let index = 0; index < 40; index += 1) {
      longHistory.push({ role: index % 2 ? "assistant" : "user", content: `history ${index} ${"x".repeat(2000)}` });
    }
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    let firstCallMessages: ChatMessage[] = [];
    let calls = 0;
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        calls += 1;
        if (calls === 1) firstCallMessages = messages;
        return reply("done");
      },
    };
    const longAgent = new Agent({
      sessionDir: path.join(root, "long-session"),
      provider,
      home: path.join(root, "home"),
      configOverride: { ...baseCfg, contextWindow: 20_000 } as Partial<Config>,
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    longAgent.transcript.replaceAll(longHistory);
    assert.equal(longAgent.meta.turn, 0, "the session has not made a call yet");
    // The person's first message in the reopened session.
    const result = await longAgent.send("continue the work");
    assert.equal(result.status, "done");
    assert.ok(events.some((event) => event.kind === "compaction_start"), "a pre-call compaction was started on the first call");
    const startAt = events.findIndex((event) => event.kind === "compaction_start");
    const modelAt = events.findIndex((event) => event.kind === "model_start");
    assert.ok(startAt >= 0 && modelAt > startAt, "the fold happened before the first model call");
    assert.ok(firstCallMessages.length < longHistory.length, "the first call already saw the folded conversation");
    assert.ok(result.meta.compactions >= 1);

    // A brand-new session's first message is not folded even when its prompt is over a tiny window.
    const freshEvents: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const fresh = new Agent({
      sessionDir: path.join(root, "fresh-session"),
      task: "hello",
      provider: { async chat() { return reply("hi"); } },
      home: path.join(root, "home"),
      configOverride: { ...baseCfg, contextWindow: 500 } as Partial<Config>,
      onEvent: (kind, data) => freshEvents.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    const freshResult = await fresh.run();
    assert.equal(freshResult.status, "done");
    assert.equal(fresh.meta.compactions, 0, "the first message of a fresh session is never compacted");
    assert.equal(freshEvents.some((event) => event.kind === "compaction_start"), false);
  } finally {
    cleanup(root);
  }
});

test("W4c: stopping the turn aborts an isolated summary request instead of waiting for its own timeout", async () => {
  const root = tmp("nexon-w4c-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const history: ChatMessage[] = [{ role: "system", content: "system" }];
  for (let index = 0; index < 20; index += 1) {
    history.push({ role: index % 2 ? "assistant" : "user", content: `m${index} ${"y".repeat(400)}` });
  }
  let sawIsolated = false;
  const agentRef: { current?: Agent } = {};
  const provider: Provider = {
    async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config, _onEvent?: unknown, opts?: { signal?: AbortSignal }): Promise<ModelReply> {
      const first = String(messages[0]?.content ?? "");
      if (first.startsWith("Summarize the conversation below")) {
        sawIsolated = true;
        // What a slow summary endpoint does: wait until the caller's signal says the turn is over.
        await new Promise<void>((resolve, reject) => {
          const signal = opts?.signal;
          if (signal?.aborted) { reject(new Error("aborted")); return; }
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        return reply("never");
      }
      const last = String(messages[messages.length - 1]?.content ?? "");
      if (last.startsWith("The conversation above is being folded")) {
        // The shared-prefix summary shape is refused, which sends the fold to the isolated path.
        throw new Error("shared prefix shape refused");
      }
      return reply("done", [], 185_000);
    },
  };
  const agent = new Agent({
    sessionDir: path.join(root, "session"),
    provider,
    home: path.join(root, "home"),
    configOverride: {
      workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0,
      compactionEnabled: true, compactionKeepRecent: 4, compactionMaxAttempts: 2, contextWindow: 200_000,
    } as Partial<Config>,
    // No injected summarizer hook: the isolated request is the only model-written shape left.
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  agentRef.current = agent;
  agent.transcript.replaceAll(history);
  const started = Date.now();
  const running = agent.run();
  const deadline = Date.now() + 5_000;
  while (!sawIsolated && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sawIsolated, true, "the isolated summary request was reached");
  agent.interrupt();
  const result = await running;
  const took = Date.now() - started;
  assert.equal(result.status, "interrupted");
  assert.ok(took < 5_000, `the turn ended in ${took}ms instead of waiting for the summary timeout`);
  cleanup(root);
});
