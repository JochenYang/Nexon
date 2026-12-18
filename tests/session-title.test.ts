import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebHub } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { SessionController, UiEvent } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

/** The sentence the controller's own naming prompt starts with; a scripted provider keys on it. */
const NAMING = "Give this conversation a short name.";

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

function answer(text: string): ModelReply {
  return { content: text, toolCalls: [], usage };
}

/** A provider that answers every turn and names the conversation when the controller asks. */
class Scripted implements Provider {
  readonly prompts: string[] = [];
  readonly naming: string[] = [];
  readonly namingEfforts: Array<Config["reasoningEffort"]> = [];
  constructor(private name: string) {}
  async chat(messages: ChatMessage[], _tools?: unknown, cfg?: Config): Promise<ModelReply> {
    const prompt = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    this.prompts.push(prompt);
    if (prompt.includes(NAMING)) {
      this.naming.push(prompt);
      this.namingEfforts.push(cfg?.reasoningEffort);
      return answer(this.name);
    }
    return answer("Done.");
  }
}

/** A provider whose turns answer but whose naming call fails. */
class BrokenNaming implements Provider {
  naming = 0;
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    const prompt = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    if (prompt.includes(NAMING)) {
      this.naming += 1;
      throw new Error("upstream is down");
    }
    return answer("Done.");
  }
}

interface Harness {
  home: string;
  cwd: string;
  store: SessionStore;
  hub: WebHub;
  id: string;
  controller: SessionController;
  events: UiEvent[];
}

function installSkill(home: string, name: string): void {
  const dir = path.join(home, "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\ndescription: ${name} helper\n---\nbody\n`, "utf8");
}

function open(provider: Provider, skills: string[] = []): Harness {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-title-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-title-cwd-"));
  for (const name of skills) installSkill(home, name);
  const store = new SessionStore(home);
  const hub = new WebHub({ store, provider });
  const id = store.create(cwd).id;
  const controller = hub.controller(id);
  assert.ok(controller, "the hub opened the session");
  const events: UiEvent[] = [];
  controller.subscribe((ev) => events.push(ev));
  return { home, cwd, store, hub, id, controller, events };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** The private placeholder rule, reached the way a turn reaches it. */
function titleFrom(controller: SessionController, text: string): string {
  return (controller as unknown as { titleFrom(text: string): string }).titleFrom(text);
}

test("the placeholder is a cleaned name, not the prompt", () => {
  const h = open(new Scripted("unused"), ["review"]);
  try {
    const at = (text: string) => titleFrom(h.controller, text);

    // Code is code, not a name.
    assert.equal(at("Fix the bug\n```ts\nconst x = 1;\n```\nThen ship"), "Fix the bug");
    assert.equal(at("Fix the `login` bug"), "Fix the bug");

    // The first sentence only, in either punctuation style.
    assert.equal(at("修复登录问题。然后写测试"), "修复登录问题");
    assert.equal(at("Fix the login bug. Then test it"), "Fix the login bug");

    // A request phrase is how the person asked, not what the conversation is about.
    assert.equal(at("请帮我修复登录问题"), "修复登录问题");
    assert.equal(at("Please fix the login bug"), "fix the login bug");

    // Quotes and trailing punctuation do not reach the title.
    assert.equal(at('  "“Fix the login bug.”"  '), "Fix the login bug");

    // 30 characters, no ellipsis: the page truncates its own display.
    assert.equal(at("a".repeat(80)), "a".repeat(30));

    // The picker's skill and command syntax strips cleanly while file paths stay untouched.
    assert.equal(at("$review"), "review");
    assert.equal(at("$review 请帮我检查这个改动"), "检查这个改动");
    assert.equal(at("/browser 打开谷歌邮箱"), "打开谷歌邮箱");
    assert.equal(at("/browser"), "browser");
    assert.equal(at("/Users/demo/app 检查构建"), "/Users/demo/app 检查构建");

    // A message that cleans down to nothing still leaves the session named.
    assert.equal(at("```ts\nconst x = 1;\n```"), "```ts const x = 1; ```");
  } finally {
    h.hub.close();
  }
});

test("the model names the conversation once, after the first done turn", async () => {
  const provider = new Scripted("Login repair");
  const h = open(provider);
  try {
    h.controller.send("请帮我修复登录问题");
    await until(() => h.store.get(h.id)?.titleNamed === true, "the model's name");

    assert.equal(h.store.get(h.id)?.title, "Login repair");
    const titles = h.events.filter((ev) => ev.type === "title").map((ev) => String(ev.title));
    assert.equal(titles[0], "修复登录问题", "the placeholder is shown before the model answers");
    assert.equal(titles.at(-1), "Login repair", "the page is told the name the model chose");

    assert.equal(provider.naming.length, 1, "the model is asked once");
    assert.ok(provider.naming[0].includes("请帮我修复登录问题"), "the naming prompt carries the person's message");
    assert.ok(provider.naming[0].includes("Done."), "and the assistant's reply");
  } finally {
    h.hub.close();
  }
});

test("a name the person typed is never overwritten and no naming call is made", async () => {
  const provider = new Scripted("Login repair");
  const h = open(provider);
  try {
    h.store.patch(h.id, { title: "My session", titleLocked: true });
    h.controller.send("请帮我修复登录问题");
    await until(() => h.events.some((ev) => ev.type === "idle"), "the turn to end");
    await delay(100);

    assert.equal(h.store.get(h.id)?.title, "My session");
    assert.equal(provider.naming.length, 0, "the model is not asked to rename a session the person named");
  } finally {
    h.hub.close();
  }
});

test("a failing naming call leaves the placeholder and does not throw", async () => {
  const provider = new BrokenNaming();
  const h = open(provider);
  try {
    h.controller.send("请帮我修复登录问题");
    await until(() => provider.naming >= 1, "the failing naming call");
    await until(() => h.events.some((ev) => ev.type === "idle"), "the turn to end");
    await delay(50);

    const record = h.store.get(h.id);
    assert.equal(record?.title, "修复登录问题", "the placeholder still names the session");
    assert.notEqual(record?.titleNamed, true, "the session is not marked as named");
    assert.equal(record?.titleAttempts, 1, "the failed try is counted for a later retry");
  } finally {
    h.hub.close();
  }
});

test("a failing name is retried on later turns, at most three times", async () => {
  const provider = new BrokenNaming();
  const h = open(provider);
  try {
    for (let turn = 1; turn <= 4; turn++) {
      h.controller.send(`task ${turn}`);
      await until(
        () => h.events.filter((ev) => ev.type === "idle").length >= turn,
        `turn ${turn} to end`,
      );
      await until(
        () => provider.naming >= Math.min(turn, 3),
        `naming attempt ${Math.min(turn, 3)}`,
      );
      await delay(30);
    }
    assert.equal(provider.naming, 3, "three tries in total");
    assert.equal(h.store.get(h.id)?.titleAttempts, 3);
  } finally {
    h.hub.close();
  }
});

test("a later message leaves a named title alone", async () => {
  const provider = new Scripted("Login repair");
  const h = open(provider);
  try {
    h.controller.send("请帮我修复登录问题");
    await until(() => h.store.get(h.id)?.titleNamed === true, "the model's name");

    h.controller.send("second   task");
    await until(
      () => h.events.filter((ev) => ev.type === "idle").length >= 2,
      "the second turn to end",
    );
    await delay(100);

    assert.equal(h.store.get(h.id)?.title, "Login repair", "the name stays");
    assert.equal(provider.naming.length, 1, "no second naming call");
  } finally {
    h.hub.close();
  }
});

test("model naming strips <think>/labels, lowers reasoningEffort, and runs even after an interrupted turn", async () => {
  const provider = new Scripted("<think>internal thought</think>\n标题：\n**重构登录验证逻辑**。");
  const h = open(provider);
  try {
    h.controller.configure("reasoning_effort", "high");
    let chatStarted!: () => void;
    const waitChat = new Promise<void>((resolve) => { chatStarted = resolve; });
    // Simulate a slow turn that gets interrupted before returning `done`.
    const slow: Provider = {
      async chat(messages, tools, cfg, _onEvent, callOpts) {
        const prompt = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        if (prompt.includes(NAMING)) return provider.chat(messages, tools, cfg);
        chatStarted();
        if (!callOpts?.signal?.aborted) {
          await new Promise((resolve) => {
            callOpts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
          });
        }
        return answer("");
      },
    };
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-title-int-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-title-int-cwd-"));
    const store = new SessionStore(home);
    const hub = new WebHub({ store, provider: slow });
    const id = store.create(cwd).id;
    const controller = hub.controller(id)!;
    controller.configure("reasoning_effort", "high");
    try {
      controller.send("/browser 请帮我重构登录验证逻辑");
      await waitChat;
      controller.interrupt();
      await until(() => store.get(id)?.titleNamed === true, "interrupted turn still named");
      assert.equal(store.get(id)?.title, "重构登录验证逻辑");
      assert.deepEqual(provider.namingEfforts, ["low"]);
      assert.ok(provider.naming[0].includes("请帮我重构登录验证逻辑"));
    } finally {
      hub.close();
    }
  } finally {
    h.hub.close();
  }
});
