import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Agent } from "../src/agent.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";
import { isInjectedContext } from "./fixtures/messages.js";

/**
 * What the person says while the model works is never lost. It is read on the next call; when the
 * answer being written is the last one, the turn goes on with one more call so the model reads it;
 * and when a turn ends without reading it, it runs as the next turn.
 */

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

function reply(content: string): ModelReply {
  return { content, toolCalls: [], usage };
}

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-steer-"));
}

const userTexts = (messages: ChatMessage[]): string[] =>
  messages.filter((m) => m.role === "user" && !isInjectedContext(m)).map((m) => String(m.content ?? ""));

test("a message steered while the last answer is written is read by one more call", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  const seen: string[][] = [];
  let agent!: Agent;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      seen.push(userTexts(messages));
      if (seen.length === 1) {
        // The person speaks while this answer is being written.
        agent.steer("and also check the tests");
        return reply("First answer.");
      }
      return reply("Second answer.");
    },
  };
  agent = new Agent({
    sessionDir: session, task: "do the thing", provider,
    configOverride: { workdir: dir, maxTurns: 6, stallThreshold: 0 },
  });
  const result = await agent.run();

  assert.equal(result.status, "done", `the turn ended well: ${result.reply}`);
  assert.equal(result.reply, "Second answer.", "the answer that ended the turn is the one after the message");
  assert.equal(seen.length, 2, "the turn went on with one more call");
  assert.equal(seen[0].includes("and also check the tests"), false, "the call being written did not have it");
  assert.equal(seen[1].includes("and also check the tests"), true, "the next call read it");
  const saved = JSON.parse(fs.readFileSync(path.join(session, "transcript.json"), "utf8")) as ChatMessage[];
  assert.ok(saved.some((m) => m.role === "user" && m.content === "and also check the tests"),
    "the message is in the saved conversation");
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("a message steered when the turn has no room left stays unread for the caller to pass on", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  const seen: string[][] = [];
  let agent!: Agent;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      seen.push(userTexts(messages));
      agent.steer("one more thing");
      return reply("Only answer.");
    },
  };
  agent = new Agent({
    sessionDir: session, task: "do the thing", provider,
    configOverride: { workdir: dir, maxTurns: 1, stallThreshold: 0 },
  });
  const result = await agent.run();

  assert.equal(result.status, "done", `the turn ended with its answer: ${result.reply}`);
  assert.equal(seen.length, 1, "no call was made for the message: the turn had no room left");
  assert.deepEqual(agent.takeSteer().map((item) => item.text), ["one more thing"], "it is still unread");
  const saved = JSON.parse(fs.readFileSync(path.join(session, "transcript.json"), "utf8")) as ChatMessage[];
  assert.equal(saved.some((m) => m.role === "user" && m.content === "one more thing"), false,
    "and it was not written into a conversation no call would read");
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("a message steered while the last tool batch runs stays unread when no call follows", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  const seen: string[][] = [];
  const kinds: string[] = [];
  let agent!: Agent;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      seen.push(userTexts(messages));
      // The person speaks while this call is being made; its tool call is the turn's last work.
      agent.steer("one more thing");
      return {
        content: "Working.",
        toolCalls: [{ id: "c1", name: "bash", arguments: { command: "echo hello", description: "a first command", timeout_s: 10 } }],
        usage,
      };
    },
  };
  agent = new Agent({
    sessionDir: session, task: "do the thing", provider,
    configOverride: { workdir: dir, maxTurns: 1, stallThreshold: 0 },
    onEvent: (kind) => { kinds.push(kind); },
  });
  const result = await agent.run();

  assert.equal(result.status, "max_turns", `the turn ended at its limit: ${result.reply}`);
  assert.equal(seen.length, 1, "no call was made for the message: the turn had no room left");
  assert.deepEqual(agent.takeSteer().map((item) => item.text), ["one more thing"], "it is still unread");
  assert.equal(kinds.includes("steer_read"), false, "and nothing said it was read");
  const saved = JSON.parse(fs.readFileSync(path.join(session, "transcript.json"), "utf8")) as ChatMessage[];
  assert.equal(saved.some((m) => m.role === "user" && m.content === "one more thing"), false,
    "and it was not written into a conversation no call would read");
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("a message steered when the cost limit is used up stays unread for the caller to pass on", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  const seen: string[][] = [];
  let agent!: Agent;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      seen.push(userTexts(messages));
      agent.steer("one more thing");
      return reply("Only answer.");
    },
  };
  agent = new Agent({
    sessionDir: session, task: "do the thing", provider,
    // One call costs more than the limit allows, and none was made before it: the limit is used
    // up by the answer being written, with turns to spare.
    configOverride: { workdir: dir, maxTurns: 6, maxCostUsd: 0.01, pricing: { input: 1000, output: 1000 }, stallThreshold: 0 },
  });
  const result = await agent.run();

  assert.equal(result.status, "done", `the turn ended with its answer: ${result.reply}`);
  assert.equal(seen.length, 1, "no call was made for the message: the cost limit was used up");
  assert.deepEqual(agent.takeSteer().map((item) => item.text), ["one more thing"], "it is still unread");
  const saved = JSON.parse(fs.readFileSync(path.join(session, "transcript.json"), "utf8")) as ChatMessage[];
  assert.equal(saved.some((m) => m.role === "user" && m.content === "one more thing"), false,
    "and it was not written into a conversation no call would read");
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** A scripted provider whose first turn stays open until the test lets it finish. */
class GateProvider implements Provider {
  seen: ChatMessage[][] = [];
  private open!: () => void;
  private readonly gate = new Promise<void>((resolve) => { this.open = resolve; });
  release(): void { this.open(); }
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    // Naming and the memory extraction are the controller's own calls, not scripted turns.
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    this.seen.push(structuredClone(messages));
    if (this.seen.length === 1) await this.gate;
    return reply(`answer ${this.seen.length}`);
  }
}

interface Fixture {
  controller: SessionController;
  provider: GateProvider;
  dir: string;
}

function fixture(): Fixture {
  const dir = tmp();
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const record = store.create(work);
  const provider = new GateProvider();
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  return { controller, provider, dir };
}

/** Waits until `ready` holds; the turn runs on its own, so the test polls rather than sleeps long. */
async function until(ready: () => boolean, what: string): Promise<void> {
  for (let at = 0; at < 1000; at += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("a steered message is announced as read when the next call takes it", async () => {
  const f = fixture();
  const events: UiEvent[] = [];
  f.controller.subscribe((ev) => { events.push(ev); });

  assert.equal(f.controller.send("first").result, "sent");
  await until(() => f.provider.seen.length === 1, "the first call to be made");
  assert.equal(f.controller.send("second", "steer").result, "steered");
  f.provider.release();
  await until(() => f.provider.seen.length === 2, "the call that reads it");
  await until(() => events.some((ev) => ev.type === "idle"), "the turn to end");

  const steered = events.find((ev) => ev.type === "user" && ev.steer === true);
  const read = events.find((ev) => ev.type === "steer_read");
  assert.ok(steered, "the steer was said in the record");
  assert.ok(read, "and the record says when the model had it");
  assert.equal(read.n, steered.n, "the same message");
  assert.ok(userTexts(f.provider.seen[1]).includes("second"), "the next call was made with it");
  // A conversation opened again replays the record: it must not show the message as still waiting.
  assert.ok(f.controller.history().some((ev) => ev.type === "steer_read" && ev.n === steered.n),
    "the record keeps the notice, so a reopened conversation does not show the message as still waiting");

  f.controller.close();
  fs.rmSync(f.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("a message steered into a turn that is stopped before reading it runs as the next turn", async () => {
  const f = fixture();
  const events: UiEvent[] = [];
  f.controller.subscribe((ev) => { events.push(ev); });

  assert.equal(f.controller.send("first").result, "sent");
  await until(() => f.provider.seen.length === 1, "the first call to be made");
  assert.equal(f.controller.send("second", "steer").result, "steered");
  f.controller.interrupt();
  f.provider.release();

  await until(() => f.provider.seen.length === 2, "the steered message to run as the next turn");
  await until(() => events.filter((ev) => ev.type === "idle").length >= 2, "the second turn to end");

  const users = events.filter((ev) => ev.type === "user");
  const steered = users.find((ev) => ev.steer === true);
  assert.ok(steered, "the steer was said in the record");
  assert.equal(steered.text, "second");
  const next = users[users.length - 1];
  assert.equal(next.text, "second", "the next turn started with the steered words");
  assert.equal(next.replaces, steered.n, "and it names the steer row it takes the place of");
  assert.equal(steered.n, 2, "the steer was the second message the record numbered");
  assert.ok(userTexts(f.provider.seen[1]).includes("second"), "the model was asked with it");
  assert.ok(f.controller.agent.transcript.get().some((m) => m.role === "user" && String(m.content) === "second"),
    "the message is in the conversation");

  f.controller.close();
  fs.rmSync(f.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** A scripted provider whose first two calls stay open until the test lets each one finish. */
class TwoGates implements Provider {
  seen: ChatMessage[][] = [];
  private readonly openers: Array<() => void> = [];
  private readonly gates = [0, 1].map(() => new Promise<void>((resolve) => { this.openers.push(resolve); }));
  release(which: number): void { this.openers[which](); }
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    this.seen.push(structuredClone(messages));
    const gate = this.gates[this.seen.length - 1];
    if (gate) await gate;
    return reply(`answer ${this.seen.length}`);
  }
}

test("a steered message taken back from the queue leaves no row waiting in a reopened conversation", async () => {
  const dir = tmp();
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const record = store.create(work);
  const provider = new TwoGates();
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  const events: UiEvent[] = [];
  controller.subscribe((ev) => { events.push(ev); });

  assert.equal(controller.send("first").result, "sent");
  await until(() => provider.seen.length === 1, "the first call to be made");
  // A message queued before the steer runs first, so the steer that the stopped turn never read
  // waits behind it while that message's turn is running.
  assert.equal(controller.send("before", "queue").result, "queued");
  assert.equal(controller.send("second", "steer").result, "steered");
  controller.interrupt();
  provider.release(0);
  await until(() => provider.seen.length === 2, "the message queued first to run as the next turn");

  const waiting = (controller.state().queued_messages as Array<{ id: string; text: string }>)
    .find((q) => q.text === "second");
  assert.ok(waiting, "the steer the stopped turn never read waits behind the message queued before it");
  const steered = events.find((ev) => ev.type === "user" && ev.steer === true);
  assert.ok(steered, "the steer was said in the record");

  controller.unqueue("", waiting.id);
  const taken = events.find((ev) => ev.type === "unqueued");
  assert.ok(taken, "taking it back is said in the record");
  assert.equal(taken.n, steered.n, "and it names the steer row it takes off the conversation");
  assert.ok(controller.history().some((ev) => ev.type === "steer_withdrawn" && ev.n === steered.n),
    "the record keeps it, so a conversation opened again does not draw a row that waits for ever");
  assert.deepEqual(controller.state().queued, [], "and nothing is left in the queue");

  provider.release(1);
  await until(() => events.filter((ev) => ev.type === "idle").length >= 2, "the second turn to end");
  // The queue is read after the TurnEnd hooks; a moment later is when a message left in it would
  // have started a turn of its own.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(provider.seen.length, 2, "the message taken back never ran");

  controller.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
