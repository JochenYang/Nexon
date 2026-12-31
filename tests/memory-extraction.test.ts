import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { GLOBAL_MEMORY_EXTRACTION_PROMPT, SessionController } from "../src/controller.js";
import { MemoryStore } from "../src/memory.js";
import type { Provider } from "../src/provider.js";
import { RUNTIME_PROMPT } from "../src/prompt.js";
import { SessionStore, trustFolder } from "../src/session.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

/**
 * What happens after a finished turn: one call asks the model what is worth keeping, and what it
 * names goes through the memory store. It runs beside the conversation — the turn is over before
 * the call is made, the transcript is not touched, and a bad answer keeps nothing.
 */

const EXTRACTION_PREFIX = "You are deciding what to keep";

function temp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function usage(): ModelReply["usage"] {
  return { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 };
}

/** Answers the turn with `turn`, and the extraction with whatever `extraction` returns. */
class TurnProvider implements Provider {
  prompts: string[] = [];
  extractionEfforts: Array<Config["reasoningEffort"]> = [];
  extractionCalls = 0;
  constructor(private turn: () => ModelReply, private extraction: () => Promise<ModelReply> | ModelReply) {}
  async chat(messages: ChatMessage[], _tools?: unknown, cfg?: Config): Promise<ModelReply> {
    const text = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    this.prompts.push(text);
    if (text.startsWith(EXTRACTION_PREFIX)) {
      this.extractionCalls += 1;
      this.extractionEfforts.push(cfg?.reasoningEffort);
      return this.extraction();
    }
    return this.turn();
  }
}

function json(value: unknown): ModelReply {
  return { content: JSON.stringify(value), toolCalls: [], usage: usage() };
}

function fixture(trusted: boolean, provider: Provider): {
  controller: SessionController;
  home: string;
  cwd: string;
  store: MemoryStore;
  cleanup: () => void;
} {
  const dir = temp("nexon-memext-");
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });
  if (trusted) trustFolder(cwd, home);
  const session = new SessionStore(home);
  const record = session.create(cwd);
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store: session, provider });
  return {
    controller,
    home,
    cwd,
    store: new MemoryStore({ home, cwd }),
    cleanup: () => {
      controller.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

/** Send one message and wait until the turn is over. */
async function turn(controller: SessionController, text: string): Promise<void> {
  const idle = new Promise<void>((resolve) => {
    const off = controller.subscribe((event) => { if (event.type === "idle") { off(); resolve(); } });
  });
  assert.equal(controller.send(text).result, "sent");
  await idle;
}

async function untilSaved(store: MemoryStore, name: string, ms = 8_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (store.list().some((entry) => entry.name === name)) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("a finished turn is followed by one extraction, and what it names is kept for the next session", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const provider = new TurnProvider(
    () => ({ content: "好的，我记住了。", toolCalls: [], usage: usage() }),
    async () => { await gate; return json({ save: [{ name: "commit-verified-line", description: "how a commit message ends", type: "feedback", body: "The last body line must be `Verified: …`." }], remove: [] }); },
  );
  const f = fixture(true, provider);
  try {
    await turn(f.controller, "记住：提交信息最后一行必须是 Verified: …");
    const lengthAtIdle = f.controller.agent.transcript.get().length;
    assert.equal(f.controller.busy, false, "the turn is over");
    assert.equal(provider.extractionCalls, 1, "the extraction was started");
    assert.equal(f.store.list().length, 0, "and the turn did not wait for it");

    release();
    assert.ok(await untilSaved(f.store, "commit-verified-line"), "the entry is written once the call answers");
    assert.equal(f.controller.agent.transcript.get().length, lengthAtIdle, "the transcript was not touched");
    assert.match(String(f.store.read("commit-verified-line")?.body), /Verified:/);

    // The next session in this folder is told about it.
    const prompt = RUNTIME_PROMPT(path.join(f.cwd, "next", "transcript.json"), { home: f.home, cwd: f.cwd });
    assert.match(prompt, /commit-verified-line/);
    assert.match(prompt, /how a commit message ends/);

    const extraction = provider.prompts.find((p) => p.startsWith(EXTRACTION_PREFIX)) ?? "";
    assert.match(extraction, /When the person asked you to remember something, keep it/);
    assert.match(extraction, /If you are not sure it will matter later, leave it out/);
    assert.match(extraction, /Never keep a credential, a key or a token/);
    assert.match(extraction, /No entries are saved yet/);
    assert.match(extraction, /\[user\] 记住：提交信息最后一行必须是 Verified: …/);
  } finally {
    f.cleanup();
  }
});

test("memory extraction ignores framework context snapshots", async () => {
  const provider = new TurnProvider(
    () => ({ content: "好。", toolCalls: [], usage: usage() }),
    () => json({ save: [], remove: [] }),
  );
  const f = fixture(true, provider);
  try {
    f.store.write({ name: "seed-note", description: "seed", type: "project", body: "seed body" });
    await turn(f.controller, "普通对话");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const extraction = provider.prompts.find((p) => p.startsWith(EXTRACTION_PREFIX)) ?? "";
    assert.match(extraction, /\[user\] 普通对话/);
    assert.ok(!extraction.includes("[nexon] context snapshot"), "framework snapshots are not conversation text");
    assert.ok(!extraction.includes("<nexon:memory>"), "the memory index is not fed back into memory extraction");
  } finally {
    f.cleanup();
  }
});

test("the extraction sees the entries already saved, and may update or remove one", async () => {
  const provider = new TurnProvider(
    () => ({ content: "好。", toolCalls: [], usage: usage() }),
    () => json({
      save: [{ name: "user-role", description: "who the person is", type: "user", body: "They write in Chinese and read diffs." }],
      remove: ["stale-note"],
    }),
  );
  const f = fixture(true, provider);
  try {
    f.store.write({ name: "user-role", description: "who the person is", type: "user", body: "They write in Chinese." });
    f.store.write({ name: "stale-note", description: "an old note", type: "project", body: "It was wrong." });
    await turn(f.controller, "顺便说一下，我也会看 diff");
    assert.ok(await untilSaved(f.store, "user-role"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.match(String(f.store.read("user-role")?.body), /read diffs/, "the existing entry was updated, not doubled");
    assert.equal(f.store.list().length, 1, "the wrong entry was removed");
    const extraction = provider.prompts.find((p) => p.startsWith(EXTRACTION_PREFIX)) ?? "";
    assert.match(extraction, /- user-role \(user\): who the person is/);
    assert.match(extraction, /- stale-note \(project\): an old note/);
    // Existing bodies ride along so an update keeps details the new text does not repeat.
    assert.match(extraction, /Current text: They write in Chinese\./);
    assert.match(extraction, /Current text: It was wrong\./);
    assert.match(extraction, /keep every detail from its current text that is still true/);
  } finally {
    f.cleanup();
  }
});

test("an extracted entry records its source anchor and resolves relative dates", async () => {
  const provider = new TurnProvider(
    () => ({ content: "好。", toolCalls: [], usage: usage() }),
    () => json({
      save: [{
        name: "deploy-day",
        description: "when the release goes out",
        type: "project",
        source: "user",
        confirmed: true,
        evidence: "下周三发布",
        body: "The release ships next Wednesday.",
      }],
      remove: [],
    }),
  );
  const f = fixture(true, provider);
  try {
    await turn(f.controller, "记住：下周三发布");
    assert.ok(await untilSaved(f.store, "deploy-day"));
    const entry = f.store.list().find((row) => row.name === "deploy-day");
    assert.equal(entry?.source, "user");
    assert.equal(entry?.confirmed, true);
    assert.ok(entry?.anchor, "the entry records where it came from");
    assert.equal(entry?.anchor?.sessionId, f.controller.id);
    assert.match(entry?.anchor?.excerpt ?? "", /下周三发布/);
    const prompt = provider.prompts.find((p) => p.startsWith(EXTRACTION_PREFIX)) ?? "";
    assert.match(prompt, /Today is \d{4}-\d{2}-\d{2}\./);
    assert.match(prompt, /Write every date as an absolute YYYY-MM-DD/);
    assert.match(prompt, /quote the person's words in evidence/i);
  } finally {
    f.cleanup();
  }
});

test("a fact only a tool or the assistant produced is not kept as the person's words", async () => {
  const provider = new TurnProvider(
    () => ({ content: "工具输出显示端口是 4312。", toolCalls: [], usage: usage() }),
    () => json({
      save: [{
        name: "service-port",
        description: "the service listens on 4312",
        type: "project",
        source: "user",
        confirmed: true,
        body: "Tool output says the service port is 4312.",
      }],
      remove: [],
    }),
  );
  const f = fixture(true, provider);
  try {
    await turn(f.controller, "看一下服务是怎么启动的");
    assert.ok(await untilSaved(f.store, "service-port"));
    const entry = f.store.list().find((row) => row.name === "service-port");
    assert.equal(entry?.source, "assistant", "no overlap with the person's words downgrades the source");
    assert.equal(entry?.confirmed, false, "unconfirmed when the person never said it");
  } finally {
    f.cleanup();
  }
});

test("a turn that did not finish schedules nothing", async () => {
  const provider = new TurnProvider(
    () => { throw new Error("upstream is unwell"); },
    () => json({ save: [{ name: "x", description: "d", type: "user", body: "b" }], remove: [] }),
  );
  const f = fixture(true, provider);
  try {
    await turn(f.controller, "做点事");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(provider.extractionCalls, 0, "nothing is kept from a turn that failed");
    assert.equal(f.store.list().length, 0);
  } finally {
    f.cleanup();
  }
});

test("an answer that is not JSON keeps nothing, and a bad entry does not stop the good one", async () => {
  const provider = new TurnProvider(
    () => ({ content: "好。", toolCalls: [], usage: usage() }),
    () => ({
      content: "I think the person prefers Chinese, but I am not sure.\n```json\n{\"save\": [{\"name\": \"Bad Name!\", \"body\": \"x\"}, {\"name\": \"user-language\", \"description\": \"the language they write in\", \"type\": \"user\", \"body\": \"They write in Chinese.\"}], \"remove\": []}\n```",
      toolCalls: [],
      usage: usage(),
    }),
  );
  const f = fixture(true, provider);
  try {
    await turn(f.controller, "我一般用中文");
    assert.ok(await untilSaved(f.store, "user-language"), "the valid entry behind the prose and the fence is kept");
    assert.equal(f.store.list().length, 1, "the entry the store refuses is not");
    assert.equal(f.controller.busy, false, "and the session is as it was");
  } finally {
    f.cleanup();
  }
});

test("an entry that carries a credential is refused by the store", async () => {
  const provider = new TurnProvider(
    () => ({ content: "好。", toolCalls: [], usage: usage() }),
    () => json({
      save: [{ name: "api-access", description: "how to reach the service", type: "reference", body: "Authorization: Bearer sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }],
      remove: [],
    }),
  );
  const f = fixture(true, provider);
  try {
    await turn(f.controller, "这是访问方式");
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(f.store.list().length, 0);
  } finally {
    f.cleanup();
  }
});

test("a folder that is not trusted is asked nothing", async () => {
  const provider = new TurnProvider(
    () => ({ content: "好。", toolCalls: [], usage: usage() }),
    () => json({ save: [{ name: "x", description: "d", type: "user", body: "b" }], remove: [] }),
  );
  const f = fixture(false, provider);
  try {
    await turn(f.controller, "记住这个");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(provider.extractionCalls, 0);
    assert.equal(f.store.list().length, 0);
  } finally {
    f.cleanup();
  }
});

test("a turn that ends while an extraction runs leaves the newer turn to the next one", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  const provider = new TurnProvider(
    () => ({ content: "好。", toolCalls: [], usage: usage() }),
    async () => {
      if (first) { first = false; await gate; }
      return json({ save: [{ name: "second-turn", description: "from the newer turn", type: "project", body: "The newer turn said this." }], remove: [] });
    },
  );
  const f = fixture(true, provider);
  try {
    await turn(f.controller, "第一件事");
    await turn(f.controller, "第二件事");
    assert.equal(provider.extractionCalls, 1, "one extraction at a time");
    release();
    assert.ok(await untilSaved(f.store, "second-turn"), "the newer turn was not dropped");
  } finally {
    f.cleanup();
  }
});

test("a third turn ending while the second extraction runs still drains cleanly", async () => {
  let release1!: () => void;
  let release2!: () => void;
  let secondStarted!: () => void;
  const gate1 = new Promise<void>((resolve) => { release1 = resolve; });
  const gate2 = new Promise<void>((resolve) => { release2 = resolve; });
  const waitSecond = new Promise<void>((resolve) => { secondStarted = resolve; });
  let call = 0;
  const provider = new TurnProvider(
    () => ({ content: "好。", toolCalls: [], usage: usage() }),
    async () => {
      call += 1;
      if (call === 1) { await gate1; return json({ save: [], remove: [] }); }
      if (call === 2) { secondStarted(); await gate2; return json({ save: [], remove: [] }); }
      return json({ save: [{ name: "third-turn", description: "from the third turn", type: "project", body: "Third turn fact." }], remove: [] });
    },
  );
  const f = fixture(true, provider);
  try {
    await turn(f.controller, "第一轮");
    await turn(f.controller, "第二轮");
    release1();
    await waitSecond;
    await turn(f.controller, "第三轮");
    release2();
    assert.ok(await untilSaved(f.store, "third-turn"), "the third turn was not dropped while the second ran");
    assert.equal(provider.extractionCalls, 3);
  } finally {
    f.cleanup();
  }
});

test("global assistant extraction uses the global prompt, dedup rule, and lowered reasoning effort", async () => {
  const dir = temp("nexon-memext-global-");
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const session = new SessionStore(home);
  const record = session.create(cwd, null, { kind: "assistant" });
  const provider = new TurnProvider(
    () => ({ content: "记住啦。", toolCalls: [], usage: usage() }),
    () => json({
      save: [{ name: "user-city", description: "user city", type: "user", body: "Lives in Shenzhen." }],
      remove: [],
    }),
  );
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store: session,
    provider,
    configOverride: { reasoningEffort: "high" },
  });
  const store = new MemoryStore({ home, scope: "global" });
  try {
    await turn(controller, "我在深圳");
    assert.ok(await untilSaved(store, "user-city"));
    const prompt = provider.prompts.find((text) => text.startsWith(EXTRACTION_PREFIX)) ?? "";
    assert.ok(prompt.startsWith(GLOBAL_MEMORY_EXTRACTION_PROMPT));
    assert.doesNotMatch(prompt, /repository already records/);
    assert.match(prompt, /do not re-emit unchanged entries/);
    assert.deepEqual(provider.extractionEfforts, ["low"]);
  } finally {
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
