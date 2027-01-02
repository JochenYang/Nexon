import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore, saveSettings } from "../src/session.js";
import { SnapshotStore } from "../src/snapshots.js";
import { startServer } from "../src/server.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";
import { isInjectedContext } from "./fixtures/messages.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

/** A scripted provider: one canned reply per call, in order. */
class ScriptProvider implements Provider {
  seen: ChatMessage[][] = [];
  constructor(private replies: string[]) {}
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    // Naming and the memory extraction are the controller's own calls, not scripted turns: they
    // must not consume a reply.
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    this.seen.push(structuredClone(messages));
    return { content: this.replies.shift() ?? "done", toolCalls: [], usage };
  }
}

/** A provider whose first turn stays open until the test lets it finish. */
class BlockingProvider implements Provider {
  private open!: () => void;
  private readonly gate = new Promise<void>((resolve) => { this.open = resolve; });
  release(): void { this.open(); }
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    await this.gate;
    return { content: "ok", toolCalls: [], usage };
  }
}

/** A turn that really reaches for the folder: one tool call, then the next canned reply. */
class WritingProvider implements Provider {
  seen: ChatMessage[][] = [];
  private calls = 0;
  constructor(
    private replies: string[],
    private tools: { name: string; arguments: Record<string, unknown> }[],
  ) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    // Naming and the memory extraction are the controller's own calls, not scripted turns: they
    // must not consume a reply.
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    this.seen.push(structuredClone(messages));
    const index = this.calls++;
    // Every turn asks for a tool first and answers after its result, so each turn has a
    // checkpoint of its own — which is what taking a message back needs.
    if (index % 2 === 0) {
      const tool = this.tools[Math.floor(index / 2) % this.tools.length];
      return { content: null, toolCalls: [{ id: `call-${index + 1}`, name: tool.name, arguments: tool.arguments }], usage };
    }
    return { content: this.replies.shift() ?? "done", toolCalls: [], usage };
  }
}

interface Fixture {
  controller: SessionController;
  provider: ScriptProvider;
  store: SessionStore;
  id: string;
  dir: string;
  work: string;
}

/** A session in a throwaway home, in a working folder of its own. */
function fixture(replies: string[]): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-retract-"));
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const record = store.create(work);
  const provider = new ScriptProvider(replies);
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  return { controller, provider, store, id: record.id, dir, work };
}

/**
 * The same, with a model that writes: a turn takes its checkpoint only when it reaches for the
 * folder, so a test about files has to have the turn really write. The folder is the person's and
 * the mode is full access, so a write needs no answer from anyone.
 */
function writingFixture(
  replies: string[],
  tools: { name: string; arguments: Record<string, unknown> }[],
): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-retract-write-"));
  const store = new SessionStore(path.join(dir, "home"));
  // These tests exercise retraction, not the read-before-write guard: their scripted turns edit
  // files without a read step, so the guard is switched off for this fixture only.
  saveSettings({ read_before_write: false }, path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const record = store.create(work);
  const provider = new WritingProvider(replies, tools) as unknown as ScriptProvider;
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  controller.trust();
  controller.configure("mode", "full");
  return { controller, provider, store, id: record.id, dir, work };
}

/** Send one message and collect the events until the turn is idle again. */
async function turn(f: Fixture, text: string): Promise<UiEvent[]> {
  const events: UiEvent[] = [];
  const idle = new Promise<void>((resolve) => {
    const off = f.controller.subscribe((ev) => {
      events.push(ev);
      if (ev.type === "idle") {
        off();
        resolve();
      }
    });
  });
  assert.equal(f.controller.send(text).result, "sent");
  await idle;
  return events;
}

/** The number the service gave the message a turn started with. */
function askedIn(events: UiEvent[]): number {
  const user = events.find((ev) => ev.type === "user");
  assert.ok(user, "the turn wrote a user event");
  return user.n as number;
}

const texts = (f: Fixture, type: string): unknown[] =>
  f.controller.history().filter((ev) => ev.type === type).map((ev) => ev.text);

/** What the model's context holds, by role. */
const inContext = (f: Fixture, role: string): string[] =>
  f.controller.agent.transcript.get().filter((m) => m.role === role).map((m) => String(m.content ?? ""));

function cleanup(f: Fixture): void {
  f.controller.close();
  fs.rmSync(f.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

test("retract: the message and its answer leave the conversation", async () => {
  const f = fixture(["first answer", "second answer"]);
  await turn(f, "one");
  const n = askedIn(await turn(f, "two"));

  const result = await f.controller.retract(n);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(texts(f, "user"), ["one"], "the taken-back message is gone from the record");
  assert.deepEqual(inContext(f, "user"), ["one"], "and from the model's context");
  assert.deepEqual(inContext(f, "assistant"), ["first answer"], "so is the answer it got");
  assert.equal(f.controller.history().filter((ev) => ev.type === "retract").length, 1, "one line says it happened");
  cleanup(f);
});

test("retract: a sub-agent's ending cut away with the message is given back to its card", async () => {
  const f = fixture(["first answer", "second answer"]);
  const runId = "abcdef012345";
  await turn(f, "one");
  // A sub-agent the first turn started is still going when the second message arrives.
  f.controller.recordEvent({ type: "subagent_start", id: runId, name: "explore", description: "a task", startedAt: 1, at: 1 });
  const n = askedIn(await turn(f, "two"));
  // It ends after that message, so its ending is written after the message it does not belong to.
  f.controller.recordEvent({ type: "subagent_end", id: runId, status: "done", durationMs: 5, toolCalls: 1, at: 2 });
  const folder = path.join(f.store.dir(f.id), "log", "subagents");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${runId}.json`), JSON.stringify({
    id: runId, name: "explore", description: "a task", parent: null, pid: null, startedAt: 1,
    status: "done", endedAt: 2, durationMs: 5_000, toolCalls: 1, modelCalls: 1,
  }), "utf8");

  const result = await f.controller.retract(n);
  assert.equal(result.ok, true, result.error);
  const ends = f.controller.history().filter((ev) => ev.type === "subagent_end");
  assert.equal(ends.length, 1, "the card does not stay saying running once its ending is cut away");
  assert.equal(ends[0].status, "done");
  assert.equal(f.controller.history().filter((ev) => ev.type === "subagent_start").length, 1);
  cleanup(f);
});

test("retract: everything sent after the message goes with it", async () => {
  const f = fixture(["a1", "a2", "a3"]);
  const n = askedIn(await turn(f, "one"));
  await turn(f, "two");
  await turn(f, "three");

  const result = await f.controller.retract(n);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(texts(f, "user"), [], "the first message and both later ones are gone");
  assert.deepEqual(inContext(f, "assistant"), [], "and so are their answers");
  const items = f.controller.agent.transcript.get();
  assert.equal(items.length, 1, "only the system prompt is left");
  assert.equal(items[0].role, "system");
  cleanup(f);
});

test("retract: the next message does not see what was taken back", async () => {
  const f = fixture(["a1", "a2", "a3"]);
  const n = askedIn(await turn(f, "one"));
  await turn(f, "two");

  assert.equal((await f.controller.retract(n)).ok, true);
  const events = await turn(f, "three");
  const last = f.provider.seen.at(-1) ?? [];
  assert.deepEqual(last.filter((m) => m.role === "user" && !isInjectedContext(m)).map((m) => String(m.content ?? "")), ["three"],
    "the taken-back messages are not in the next call");
  assert.ok(askedIn(events) > n, "the next message gets a number of its own");
  cleanup(f);
});

test("retract: the files the message changed are put back", async () => {
  const f = writingFixture(["ok"], [{ name: "edit", arguments: { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] } }]);
  const file = path.join(f.work, "a.txt");
  fs.writeFileSync(file, "one\n");
  const n = askedIn(await turn(f, "change it"));
  assert.equal(fs.readFileSync(file, "utf8"), "two\n", "the turn really changed the file");

  const result = await f.controller.retract(n);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.files, "restored");
  assert.equal(fs.readFileSync(file, "utf8"), "one\n", "the file is as it was before the message");
  cleanup(f);
});

test("retract: a file the message created is removed again", async () => {
  const f = writingFixture(["ok"], [{ name: "write", arguments: { path: "new.txt", content: "made by the turn\n" } }]);
  const n = askedIn(await turn(f, "add a file"));
  const file = path.join(f.work, "new.txt");
  assert.equal(fs.existsSync(file), true, "the turn really created the file");

  const result = await f.controller.retract(n);
  assert.equal(result.ok, true, result.error);
  assert.equal(fs.existsSync(file), false, "the file the turn created is gone");
  cleanup(f);
});

test("retract: a message whose turn wrote nothing leaves the folder alone", async () => {
  const f = fixture(["ok"]);
  const file = path.join(f.work, "a.txt");
  fs.writeFileSync(file, "one\n");
  const n = askedIn(await turn(f, "just talk"));
  fs.writeFileSync(file, "two\n"); // what the person did afterwards

  const result = await f.controller.retract(n);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.files, "none", "a turn that never reached for the folder has nothing to put back");
  assert.equal(result.wrote, false, "and the record says the turn wrote nothing");
  assert.equal(fs.readFileSync(file, "utf8"), "two\n", "and the person's own edit stays");
  cleanup(f);
});

test("retract: nothing happens while a turn is working", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-retract-busy-"));
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const record = store.create(work);
  const provider = new BlockingProvider();
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  const events: UiEvent[] = [];
  const idle = new Promise<void>((resolve) => {
    const off = controller.subscribe((ev) => {
      events.push(ev);
      if (ev.type === "idle") { off(); resolve(); }
    });
  });
  assert.equal(controller.send("one").result, "sent");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(controller.state().busy, true);

  const result = await controller.retract(1);
  assert.equal(result.ok, false);
  assert.match(String(result.error), /Stop the turn first/);
  assert.equal(controller.agent.transcript.get().length, 2, "the running turn's message is still there");

  provider.release();
  await idle;
  controller.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("retract: a message added while the model worked cannot be taken back on its own", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-retract-steer-"));
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const record = store.create(work);
  const provider = new BlockingProvider();
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  const events: UiEvent[] = [];
  const idle = new Promise<void>((resolve) => {
    const off = controller.subscribe((ev) => {
      events.push(ev);
      if (ev.type === "idle") { off(); resolve(); }
    });
  });
  assert.equal(controller.send("one").result, "sent");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(controller.send("also this", "steer").result, "steered");
  provider.release();
  await idle;

  const steered = events.find((ev) => ev.type === "user" && ev.steer === true);
  assert.ok(steered, "the added message is in the record");
  const result = await controller.retract(steered.n as number);
  assert.equal(result.ok, false);
  assert.match(String(result.error), /while the model was working/);
  controller.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("retract: a number that is not a message of this conversation is refused", async () => {
  const f = fixture(["a1"]);
  await turn(f, "one");

  for (const n of [0, -1, 1.5, 99, Number.NaN]) {
    const result = await f.controller.retract(n);
    assert.equal(result.ok, false, `n=${n} is refused`);
    assert.match(String(result.error), /message number|not in this conversation/);
  }
  assert.deepEqual(texts(f, "user"), ["one"], "nothing was taken back");
  cleanup(f);
});

test("retract: a message the model's context no longer holds cannot be taken back", async () => {
  const f = fixture(["a1"]);
  const n = askedIn(await turn(f, "one"));
  // What a fold or the model's own edit leaves behind: the message is not in the context any more.
  const items = f.controller.agent.transcript.get();
  f.controller.agent.transcript.replaceAll([items[0], { role: "assistant", content: "summary" }]);

  const result = await f.controller.retract(n);
  assert.equal(result.ok, false);
  assert.match(String(result.error), /no longer in the model's context/);
  assert.deepEqual(texts(f, "user"), ["one"], "the record is left alone");
  cleanup(f);
});

test("retractPreview: says what the folder would lose, and changes nothing", async () => {
  const f = writingFixture(["ok"], [{ name: "edit", arguments: { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] } }]);
  const file = path.join(f.work, "a.txt");
  const made = path.join(f.work, "new.txt");
  fs.writeFileSync(file, "one\n");
  const n = askedIn(await turn(f, "change it"));
  fs.writeFileSync(made, "made after the message\n");

  const preview = await f.controller.retractPreview(n);
  assert.equal(preview.ok, true);
  assert.equal(preview.files, "restored");
  assert.deepEqual(preview.restored, ["a.txt"], "the file that changed would be written back");
  assert.deepEqual(preview.removed, ["new.txt"], "the file that was created would be deleted");
  assert.equal(fs.readFileSync(file, "utf8"), "two\n", "the preview wrote nothing");
  assert.equal(fs.existsSync(made), true, "and deleted nothing");
  assert.deepEqual(texts(f, "user"), ["change it"], "the conversation is untouched");

  const result = await f.controller.retract(n);
  assert.equal(result.ok, true);
  assert.deepEqual(result.restored, preview.restored, "the retraction does what the preview said");
  assert.deepEqual(result.removed, preview.removed);
  cleanup(f);
});

test("retract: a folder that changed since the list was shown is refused until the list is seen again", async () => {
  const f = writingFixture(["ok"], [{ name: "edit", arguments: { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] } }]);
  const file = path.join(f.work, "a.txt");
  const late = path.join(f.work, "late.txt");
  fs.writeFileSync(file, "one\n");
  const n = askedIn(await turn(f, "change it"));
  const shown = await f.controller.retractPreview(n);
  assert.equal(shown.ok, true);

  // A file made after the list was shown would be deleted without ever having been named.
  fs.writeFileSync(late, "made later\n");
  const refused = await f.controller.retract(n, { restored: shown.restored, removed: shown.removed });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "retract-changed");
  assert.equal(fs.existsSync(late), true, "nothing was deleted");
  assert.deepEqual(texts(f, "user"), ["change it"], "and the conversation is untouched");

  // The list as it stands now is what happens.
  const again = await f.controller.retractPreview(n);
  assert.deepEqual(again.removed, ["late.txt"], "the new file is in the list the second time");
  const done = await f.controller.retract(n, { restored: again.restored, removed: again.removed });
  assert.equal(done.ok, true, done.error);
  assert.equal(fs.existsSync(late), false);
  assert.equal(fs.readFileSync(file, "utf8"), "one\n");
  cleanup(f);
});

test("retractPreview: refuses what a retraction would refuse", async () => {
  const f = fixture(["a1"]);
  await turn(f, "one");
  const missing = await f.controller.retractPreview(99);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "retract-not-found");
  cleanup(f);
});

test("retract: the checkpoints of the messages that are gone go with them", async () => {
  const f = writingFixture(["a1", "a2"], [{ name: "write", arguments: { path: "note.txt", content: "made\n" } }]);
  const n = askedIn(await turn(f, "one"));
  await turn(f, "two");
  assert.ok(f.controller.snapshotList().some((row) => Number(row.messageId) > n), "the later message has a checkpoint");

  assert.equal((await f.controller.retract(n)).ok, true);
  const left = f.controller.snapshotList();
  assert.ok(!left.some((row) => Number(row.messageId) > n), "no checkpoint is left for a message that is gone");
  assert.ok(left.some((row) => row.messageId === String(n)), "the one the conversation went back to stays");
  assert.ok(!left.some((row) => row.label.startsWith("before taking back")), "the checkpoint taken for the retraction itself is gone");
  cleanup(f);
});

test("retract: a message sent before a fold cannot be taken back, one sent after it can", async () => {
  const f = fixture(["a1", "a2"]);
  const first = askedIn(await turn(f, "one"));
  // A fold of the conversation, as the service records it.
  const items = f.controller.agent.transcript.get();
  const filler: ChatMessage[] = Array.from({ length: 24 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }));
  f.controller.agent.transcript.replaceAll([items[0], ...filler, ...items.slice(1)]);
  assert.ok(await f.controller.compact(), "the conversation folded");
  const later = askedIn(await turn(f, "two"));

  const refused = await f.controller.retract(first);
  assert.equal(refused.ok, false, "what a fold moved cannot be taken back");
  assert.equal(refused.code, "retract-folded");

  // A new controller over the same session: the record says what was folded, not a counter in
  // memory, so the message sent after the fold can still be taken back.
  f.controller.close();
  const reopened = new SessionController({ id: f.id, cwd: f.work, store: f.store, provider: new ScriptProvider([]) });
  try {
    const result = await reopened.retract(later);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(reopened.history().filter((ev) => ev.type === "user").map((ev) => ev.text), ["one"]);
  } finally {
    reopened.close();
    fs.rmSync(f.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("retract: the same words sent twice are told apart by their order", async () => {
  const f = fixture(["a1", "a2", "a3"]);
  const first = askedIn(await turn(f, "same words"));
  const second = askedIn(await turn(f, "same words"));

  const result = await f.controller.retract(second);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(texts(f, "user"), ["same words"], "the first one is still there");
  assert.deepEqual(inContext(f, "user"), ["same words"]);
  assert.equal(first < second, true);
  cleanup(f);
});

test("retract: taking the first of two identical messages back takes the second with it", async () => {
  const f = fixture(["a1", "a2"]);
  const first = askedIn(await turn(f, "same words"));
  await turn(f, "same words");

  const result = await f.controller.retract(first);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(texts(f, "user"), [], "both are gone, as everything after the first one is");
  cleanup(f);
});

test("retract: identical words are told apart by the message's own line", async () => {
  const f = fixture(["a1", "a2"]);
  await turn(f, "same words");
  const second = askedIn(await turn(f, "same words"));
  // The model's own edit took one of them out of its context; the second one still knows its line.
  const items = f.controller.agent.transcript.get();
  const at = items.findIndex((m) => m.role === "user" && m.content === "same words");
  f.controller.agent.transcript.replaceAll([...items.slice(0, at), ...items.slice(at + 1)]);

  const result = await f.controller.retract(second);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(texts(f, "user"), ["same words"], "the second message is gone, the first stays");
  cleanup(f);
});

test("retract: a folder that overlaps Nexon's own home is refused", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-retract-overlap-"));
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(home); // the working folder is Nexon's home itself
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider: new ScriptProvider([]) });
  try {
    const result = await controller.retract(1);
    assert.equal(result.ok, false);
    assert.equal(result.code, "retract-overlap");
  } finally {
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("retract: what was said while the model worked does not steer the turn after it", async () => {
  const f = fixture(["a1", "a2"]);
  const n = askedIn(await turn(f, "one"));
  // Said during a turn that was stopped before the model read it: it belongs to the turn going back.
  f.controller.agent.steer("also this");

  assert.equal((await f.controller.retract(n)).ok, true);
  await turn(f, "three");
  const last = f.provider.seen.at(-1) ?? [];
  assert.ok(!last.some((m) => String(m.content ?? "").includes("also this")), "the taken-back turn's steering is gone");
  cleanup(f);
});

test("retract over HTTP: a message number is a number, and a message can be taken back", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-retract-http-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  const running = await startServer({
    store: new SessionStore(home),
    mcp: false,
    provider: new WritingProvider(["a1"], [{ name: "write", arguments: { path: "note.txt", content: "made\n" } }]),
  });
  try {
    const url = new URL(running.url);
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
    const made = await (await fetch(`${url.origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd: work }),
    })).json() as { id: string };
    const controller = running.hub.controller(made.id);
    assert.ok(controller, "the hub opened the session");
    controller.trust();
    controller.configure("mode", "full");
    const idle = new Promise<void>((resolve) => {
      const off = controller.subscribe((ev) => {
        if (ev.type === "idle") { off(); resolve(); }
      });
    });
    assert.equal(controller.send("one").result, "sent");
    await idle;

    // Nothing but a whole number is a message number: no strings, arrays, booleans or fractions.
    for (const body of [{ n: [1] }, { n: "1" }, { n: true }, { n: 1.5 }, {}]) {
      const answer = await fetch(`${url.origin}/api/sessions/${made.id}/retract`, {
        method: "POST", headers, body: JSON.stringify(body),
      });
      assert.equal(answer.status, 400, `${JSON.stringify(body)} is refused`);
      const result = await answer.json() as { ok?: boolean; code?: string };
      assert.equal(result.ok, false);
      assert.equal(result.code, "retract-invalid");
    }
    assert.equal(controller.history().filter((ev) => ev.type === "user").length, 1, "nothing was taken back");

    // The list the person was shown is two lists of names: anything else is refused, not read as empty.
    for (const expect of [{ restored: "a.txt" }, { restored: [1] }, { removed: null }, null, "a.txt"]) {
      const answer = await fetch(`${url.origin}/api/sessions/${made.id}/retract`, {
        method: "POST", headers, body: JSON.stringify({ n: 1, expect }),
      });
      assert.equal(answer.status, 400, `${JSON.stringify(expect)} is refused`);
      const result = await answer.json() as { code?: string };
      assert.equal(result.code, "retract-invalid");
    }
    assert.equal(controller.history().filter((ev) => ev.type === "user").length, 1, "still nothing was taken back");

    // What it would do comes first, and does nothing.
    const preview = await fetch(`${url.origin}/api/sessions/${made.id}/retract-preview`, {
      method: "POST", headers, body: JSON.stringify({ n: 1 }),
    });
    assert.equal(preview.status, 200);
    const looked = await preview.json() as { ok: boolean; files: string; restored: string[]; removed: string[] };
    assert.equal(looked.ok, true);
    assert.equal(looked.files, "restored", "the message has a checkpoint to go back to");
    assert.deepEqual(looked.restored, [], "nothing that was there before changed, so nothing would be written back");
    assert.deepEqual(looked.removed, ["note.txt"], "and the file the turn created would be deleted");
    assert.equal(controller.history().filter((ev) => ev.type === "user").length, 1, "the preview changed nothing");

    const ok = await fetch(`${url.origin}/api/sessions/${made.id}/retract`, {
      method: "POST", headers, body: JSON.stringify({ n: 1 }),
    });
    assert.equal(ok.status, 200);
    const result = await ok.json() as { ok: boolean; files: string };
    assert.equal(result.ok, true);
    assert.equal(fs.existsSync(path.join(work, "note.txt")), false, "the file the turn created is gone");
    assert.deepEqual(controller.history().filter((ev) => ev.type === "user"), [], "the message is gone from the record");
  } finally {
    running.hub.close();
    running.http.close();
    running.http.closeAllConnections?.();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("retract: the plan a taken-back turn left does not outlive it", async () => {
  const f = fixture(["```todo\n[{\"title\":\"Step one\",\"status\":\"in-progress\"}]\n```", "done"]);
  const n = askedIn(await turn(f, "one"));
  assert.equal((f.controller.state().todos as unknown[]).length, 1, "the turn left a plan");
  await turn(f, "two");

  assert.equal((await f.controller.retract(n)).ok, true);
  assert.deepEqual(f.controller.state().todos, [], "the plan of the removed turn is gone");
  cleanup(f);
});

test("retractPreview: every file is named with its action and the diff a restore would undo", async () => {
  const f = writingFixture(["ok"], [{ name: "edit", arguments: { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] } }]);
  fs.writeFileSync(path.join(f.work, "a.txt"), "one\n");
  fs.writeFileSync(path.join(f.work, "gone.txt"), "remember me\n");
  const n = askedIn(await turn(f, "change it"));
  // What the person did after the turn: remove a file the checkpoint had and make a new one.
  fs.rmSync(path.join(f.work, "gone.txt"));
  fs.writeFileSync(path.join(f.work, "new.txt"), "made after\n");

  const preview = await f.controller.retractPreview(n);
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.restored, ["a.txt", "gone.txt"]);
  assert.deepEqual(preview.removed, ["new.txt"]);
  assert.deepEqual(
    preview.changes.map((row) => `${row.path} ${row.action}`),
    ["a.txt modify", "gone.txt create", "new.txt delete"],
    "restored files come first, then removed ones, each in path order",
  );
  const byPath = new Map(preview.changes.map((row) => [row.path, row]));
  // The diff is the checkpoint against the folder as it is now: putting "one" back undoes "two".
  assert.match(String(byPath.get("a.txt")?.diff), /-one/);
  assert.match(String(byPath.get("a.txt")?.diff), /\+two/);
  assert.equal(byPath.get("a.txt")?.added, 1, "the diff shows the line the folder holds now as added");
  assert.equal(byPath.get("a.txt")?.removed, 1, "and the line the checkpoint holds as removed");
  assert.match(String(byPath.get("gone.txt")?.diff), /-remember me/);
  assert.equal(byPath.get("gone.txt")?.removed, 1);
  assert.equal(byPath.get("new.txt")?.diff, undefined, "a file the retraction deletes has no diff");
  assert.equal(preview.changes.length, preview.restored.length + preview.removed.length, "every file is listed");
  // The preview still wrote nothing.
  assert.equal(fs.readFileSync(path.join(f.work, "a.txt"), "utf8"), "two\n");
  assert.equal(fs.existsSync(path.join(f.work, "gone.txt")), false);
  cleanup(f);
});

test("retract: a conversation-only retraction leaves the folder as it is and the record says so", async () => {
  const f = writingFixture(["ok"], [{ name: "write", arguments: { path: "note.txt", content: "made\n" } }]);
  const n = askedIn(await turn(f, "write a file"));
  const kept = path.join(f.work, "note.txt");
  assert.equal(fs.readFileSync(kept, "utf8"), "made\n");

  const store = (f.controller as unknown as { snapshots: SnapshotStore }).snapshots;
  const originalPreview = store.preview.bind(store);
  let previews = 0;
  store.preview = ((...args: Parameters<SnapshotStore["preview"]>) => {
    previews += 1;
    return originalPreview(...args);
  }) as SnapshotStore["preview"];
  let result;
  try {
    result = await f.controller.retract(n, undefined, { files: false });
  } finally {
    store.preview = originalPreview as SnapshotStore["preview"];
  }
  assert.equal(result.ok, true, result.error);
  assert.equal(result.files, "none", "no files were put back");
  assert.equal(result.wrote, false, "and the retraction did not write");
  assert.equal(result.keptFiles, true, "the answer says the folder was kept on purpose");
  assert.equal(previews, 0, "the folder was not even looked at");
  assert.deepEqual(result.restored, []);
  assert.deepEqual(result.removed, []);
  assert.equal(fs.readFileSync(kept, "utf8"), "made\n", "the folder is untouched");

  const record = f.controller.history().filter((ev) => ev.type === "retract").at(-1);
  assert.match(String(record?.note ?? ""), /folder was left as it is/i, "the record says the folder stayed");
  assert.equal(record?.keptFiles, true, "and says so in a way a page can read");
  assert.deepEqual(texts(f, "user"), [], "but the conversation did go back");
  cleanup(f);
});

test("retract: an unchanged folder takes no safety snapshot", async () => {
  // The turn writes the same content the file already had, so its checkpoint and the folder agree.
  const f = writingFixture(["ok"], [{ name: "write", arguments: { path: "a.txt", content: "same\n" } }]);
  fs.writeFileSync(path.join(f.work, "a.txt"), "same\n");
  const n = askedIn(await turn(f, "write the same thing"));

  const store = (f.controller as unknown as { snapshots: SnapshotStore }).snapshots;
  const original = store.create.bind(store);
  let created = 0;
  store.create = ((...args: Parameters<SnapshotStore["create"]>) => {
    created += 1;
    return original(...args);
  }) as SnapshotStore["create"];
  try {
    const result = await f.controller.retract(n);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.files, "restored");
    assert.deepEqual(result.restored, [], "nothing needed writing back");
    assert.deepEqual(result.removed, [], "and nothing needed deleting");
    assert.equal(created, 0, "an unchanged folder is not snapshotted and restored for no change");
  } finally {
    store.create = original as SnapshotStore["create"];
    cleanup(f);
  }
});

test("retract: a sub-agent started by the taken-back message does not get its card back", async () => {
  const f = fixture(["first answer", "second answer"]);
  const runId = "abcdef012345";
  const n = askedIn(await turn(f, "one"));
  // A sub-agent started during that message's turn: its journal lines sit after the message.
  f.controller.recordEvent({ type: "subagent_start", id: runId, name: "explore", description: "started in one", startedAt: 1, at: 1 });
  f.controller.recordEvent({ type: "subagent_end", id: runId, status: "done", durationMs: 5, toolCalls: 1, at: 2 });
  const folder = path.join(f.store.dir(f.id), "log", "subagents");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${runId}.json`), JSON.stringify({
    id: runId, name: "explore", description: "started in one", parent: null, pid: null, startedAt: 1,
    status: "done", endedAt: 2, durationMs: 5_000, toolCalls: 1, modelCalls: 1,
  }), "utf8");

  const result = await f.controller.retract(n);
  assert.equal(result.ok, true, result.error);
  assert.equal(
    f.controller.history().some((ev) => ev.type === "subagent_start" && ev.id === runId), false,
    "the card of the taken-back message is not restored by reconciliation",
  );
  assert.equal(fs.existsSync(path.join(folder, `${runId}.json`)), false, "the registration went with the message");
  const reopened = new SessionController({ id: f.id, cwd: f.work, store: f.store, provider: new ScriptProvider([]) });
  try {
    assert.equal(
      reopened.history().some((ev) => ev.type === "subagent_start" && ev.id === runId), false,
      "reopening the session does not bring the card back either",
    );
  } finally {
    reopened.close();
  }
  cleanup(f);
});

test("retract: a sub-agent still running for the taken-back message is stopped, and nothing of it comes back", async () => {
  // The message's own turn ends while the sub-agent it started goes on in the background. Taking
  // the message back asks that run to stop, as the person's own stop does: its registration is
  // removed once it has stopped, its report is not delivered, and its card does not return when
  // the session is reopened. Removed while it was still going, it wrote its registration again
  // when it ended, delivered its report into the conversation and got its card back.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-retract-running-"));
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const record = store.create(work);
  const mainUsage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };
  let childRelease!: () => void;
  const childGate = new Promise<void>((resolve) => { childRelease = resolve; });
  let childAsked = 0;
  let mainCalls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage: mainUsage };
      if (messages.some((message) => String(message.content ?? "").includes("look into the notes"))) {
        childAsked += 1;
        // The child keeps working until the test lets it go, longer than a stop's wait.
        await childGate;
        return { content: "the child's report", toolCalls: [], usage: mainUsage };
      }
      mainCalls += 1;
      if (mainCalls === 1) {
        return {
          content: null,
          toolCalls: [{ id: "call_agent", name: "agent", arguments: {
            description: "Look into the notes", prompt: "look into the notes", subagent_type: "general-purpose",
            run_in_background: true,
          } }],
          usage: mainUsage,
        };
      }
      return { content: "started it in the background", toolCalls: [], usage: mainUsage };
    },
  };
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  controller.trust();
  controller.configure("mode", "full");
  const idle = new Promise<UiEvent[]>((resolve) => {
    const events: UiEvent[] = [];
    const off = controller.subscribe((ev) => {
      events.push(ev);
      if (ev.type === "idle") { off(); resolve(events); }
    });
  });
  try {
    assert.equal(controller.send("go on").result, "sent");
    const events = await idle;
    const n = askedIn(events);
    const start = events.find((ev) => ev.type === "subagent_start");
    assert.ok(start, "the message's turn started a sub-agent");
    const runId = (start as { id: string }).id;
    const folder = path.join(store.dir(record.id), "log", "subagents");
    assert.equal(fs.existsSync(path.join(folder, `${runId}.json`)), true, "its registration is on disk");
    // Wait for the child's first model request so the counts below are exact, not a race with a
    // run stopped before its first request.
    for (let i = 0; i < 200 && childAsked === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(childAsked, 1, "the child started exactly one model request before the retraction");

    // The child has not answered when the wait for a stop runs out, so the retraction does not
    // hang on it: the message is taken back at once and the run is dropped when it ends.
    const result = await controller.retract(n, undefined, { files: false });
    assert.equal(result.ok, true, result.error);
    assert.equal(fs.existsSync(path.join(folder, `${runId}.json`)), false, "the registration went with the message");
    assert.equal(
      controller.history().some((ev) => ev.type === "subagent_start" && ev.id === runId), false,
      "the card is not put back into the conversation",
    );

    // The run ends now, well after the message was taken back: what it writes is removed and its
    // report never reaches the conversation.
    childRelease();
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const types = controller.history().map((ev) => ev.type);
    assert.equal(types.includes("subagent_notice"), false, `no report turn: ${types.join(", ")}`);
    assert.equal(
      JSON.stringify(controller.agent.transcript.get()).includes("the child's report"), false,
      "the report of the taken-back message's sub-agent is not in the conversation",
    );
    // The controller asks again a moment later; by then nothing of the run is on disk any more.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    assert.deepEqual(fs.readdirSync(folder), [], "what the run wrote after it ended is removed");
    assert.equal(childAsked, 1, "the child was not asked anything more");

    const reopened = new SessionController({ id: record.id, cwd: work, store, provider: new ScriptProvider([]) });
    try {
      assert.equal(
        reopened.history().filter((ev) => ev.type === "subagent_start" && ev.id === runId).length, 0,
        "reopening the session does not bring the card back",
      );
    } finally {
      reopened.close();
    }
  } finally {
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
