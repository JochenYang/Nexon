import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply, ToolCall } from "../src/types.js";
import { isNamingCall } from "./fixtures/naming.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

/** One step of a scripted turn: a tool call, or the words that end it. */
type Step = { tool: { name: string; arguments: Record<string, unknown> } } | { content: string };

/** A scripted provider that asks for tools in the order it was given, then answers. */
class ToolProvider implements Provider {
  seen: ChatMessage[][] = [];
  private calls = 0;
  constructor(private readonly steps: Step[]) {}
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    if (isNamingCall(messages)) return { content: "", toolCalls: [], usage };
    this.seen.push(structuredClone(messages));
    const step = this.steps.shift() ?? { content: "done" };
    if ("content" in step) return { content: step.content, toolCalls: [], usage };
    const call: ToolCall = { id: `call-${++this.calls}`, name: step.tool.name, arguments: step.tool.arguments };
    return { content: null, toolCalls: [call], usage };
  }
}

interface Fixture {
  controller: SessionController;
  dir: string;
  work: string;
}

function fixture(steps: Step[], mode = "full"): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-lazy-"));
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const record = store.create(work);
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider: new ToolProvider(steps) });
  // The folder is the person's; in full access a write needs no answer, in confirm it is asked about.
  controller.trust();
  controller.configure("mode", mode);
  return { controller, dir, work };
}

/** Send one message and collect the events until the turn is idle again. */
async function turn(f: Fixture, text: string): Promise<UiEvent[]> {
  const events: UiEvent[] = [];
  const idle = new Promise<void>((resolve) => {
    const off = f.controller.subscribe((ev) => {
      events.push(ev);
      if (ev.type === "idle") { off(); resolve(); }
    });
  });
  assert.equal(f.controller.send(text).result, "sent");
  await idle;
  return events;
}

function cleanup(f: Fixture): void {
  f.controller.close();
  fs.rmSync(f.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

const snapshotsIn = (events: UiEvent[]): UiEvent[] => events.filter((ev) => ev.type === "snapshot");

test("a turn that only answers takes no checkpoint", async () => {
  const f = fixture([{ content: "只是回答" }]);
  const events = await turn(f, "你好");
  assert.equal(snapshotsIn(events).length, 0, "nothing reached for the folder, so nothing was snapshotted");
  assert.deepEqual(f.controller.changes().files, [], "and there is no change card");
  cleanup(f);
});

test("a turn that writes takes its checkpoint before the first write, and the write can be undone", async () => {
  const f = fixture([
    { tool: { name: "write", arguments: { path: "note.txt", content: "made by the turn\n" } } },
    { content: "写好了" },
  ]);
  const events = await turn(f, "写一个文件");
  assert.equal(snapshotsIn(events).length, 1, "one checkpoint for the turn");
  const file = path.join(f.work, "note.txt");
  assert.equal(fs.readFileSync(file, "utf8"), "made by the turn\n");
  assert.deepEqual(f.controller.changes().files.map((row) => row.path), ["note.txt"], "the change card shows what the turn wrote");

  const user = events.find((ev) => ev.type === "user");
  const result = await f.controller.retract(user!.n as number);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.files, "restored");
  assert.equal(fs.existsSync(file), false, "the file the turn created is gone again: the checkpoint was taken before the write");
  cleanup(f);
});

test("a turn that only reads takes no checkpoint until it writes", async () => {
  const f = fixture([
    { tool: { name: "read", arguments: { path: "a.txt" } } },
    { tool: { name: "edit", arguments: { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] } } },
    { content: "改好了" },
  ]);
  fs.writeFileSync(path.join(f.work, "a.txt"), "one\n");
  const events = await turn(f, "先看再改");
  assert.equal(snapshotsIn(events).length, 1, "the read took none; the edit took one");
  const starts = events.filter((ev) => ev.type === "tool_start");
  assert.deepEqual(starts.map((ev) => (ev as { name?: string }).name), ["read", "edit"], "both tools ran");
  const snapshot = snapshotsIn(events)[0] as { at: number };
  const edit = starts[1] as { at?: number };
  assert.ok(snapshot.at <= (edit.at ?? Number.MAX_SAFE_INTEGER), "the checkpoint is there before the edit runs, not before the read");
  assert.equal(fs.readFileSync(path.join(f.work, "a.txt"), "utf8"), "two\n");
  cleanup(f);
});

test("a command counts as able to change the folder, so it takes the checkpoint too", async () => {
  const f = fixture([
    { tool: { name: "bash", arguments: { command: "echo made > made.txt", description: "make a file" } } },
    { content: "好了" },
  ]);
  const events = await turn(f, "跑个命令");
  assert.equal(snapshotsIn(events).length, 1);
  assert.equal(fs.existsSync(path.join(f.work, "made.txt")), true);
  cleanup(f);
});

/** A model that waits to be let go, then writes a file and answers. */
class GatedWriter implements Provider {
  private open!: () => void;
  private readonly gate = new Promise<void>((resolve) => { this.open = resolve; });
  private calls = 0;
  release(): void { this.open(); }
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    if (isNamingCall(messages)) return { content: "", toolCalls: [], usage };
    const index = this.calls++;
    if (index === 0) {
      await this.gate;
      return {
        content: null,
        toolCalls: [{ id: "call-1", name: "write", arguments: { path: "note.txt", content: "made\n" } }],
        usage,
      };
    }
    return { content: "写好了", toolCalls: [], usage };
  }
}

test("a checkpoint belongs to the message the turn started with, even when more was sent during it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-lazy-steer-"));
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const record = store.create(work);
  const provider = new GatedWriter();
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  controller.trust();
  controller.configure("mode", "full");
  try {
    const idle = new Promise<void>((resolve) => {
      const off = controller.subscribe((ev) => { if (ev.type === "idle") { off(); resolve(); } });
    });
    assert.equal(controller.send("写一个文件").result, "sent");
    await new Promise((resolve) => setTimeout(resolve, 60));
    // Said while the model works: it belongs to this turn and takes a number of its own.
    assert.equal(controller.send("再加一句").result, "steered");
    provider.release();
    await idle;
    assert.equal(fs.existsSync(path.join(work, "note.txt")), true, "the turn wrote the file");

    // Taking the message the turn started with back must find the turn's checkpoint.
    const result = await controller.retract(1);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.files, "restored", "the checkpoint is the one this message's turn took");
    assert.equal(fs.existsSync(path.join(work, "note.txt")), false);
  } finally {
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a turn that writes twice still takes one checkpoint", async () => {
  const f = fixture([
    { tool: { name: "write", arguments: { path: "one.txt", content: "1\n" } } },
    { tool: { name: "write", arguments: { path: "two.txt", content: "2\n" } } },
    { content: "都写好了" },
  ]);
  const events = await turn(f, "写两个文件");
  assert.equal(snapshotsIn(events).length, 1, "the folder is checkpointed once, before the first write");
  assert.deepEqual(f.controller.changes().files.map((row) => row.path).sort(), ["one.txt", "two.txt"]);
  cleanup(f);
});

test("a call that is asked about starts the checkpoint while the card is up", async () => {
  const f = fixture([
    { tool: { name: "write", arguments: { path: "note.txt", content: "made by the turn\n" } } },
    { content: "写好了" },
  ], "confirm");
  const events: UiEvent[] = [];
  let asked: UiEvent | null = null;
  const idle = new Promise<void>((resolve) => {
    const off = f.controller.subscribe((ev) => {
      events.push(ev);
      if (ev.type === "approval_request" && !asked) asked = ev;
      if (ev.type === "idle") { off(); resolve(); }
    });
  });
  assert.equal(f.controller.send("写一个文件").result, "sent");
  // The card is up and nothing has been written. The folder has been checkpointed all the same: the
  // snapshot belongs to the call that arrived, not to the answer.
  const deadline = Date.now() + 10_000;
  while ((!asked || f.controller.snapshotList().length === 0) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const file = path.join(f.work, "note.txt");
  assert.equal(fs.existsSync(file), false, "nothing is written while the card is up");
  assert.equal(f.controller.snapshotList().length, 1, "the folder was checkpointed before the card was answered");
  assert.equal(snapshotsIn(events).length, 0, "and nothing says yet that the turn reached for the folder");
  const request = asked as UiEvent | null;
  assert.ok(request, "the write was asked about");
  assert.equal(f.controller.approve(String(request.id), true), true);
  await idle;
  assert.equal(fs.readFileSync(file, "utf8"), "made by the turn\n");
  assert.equal(snapshotsIn(events).length, 1, "the answer is what records it");
  const user = events.find((ev) => ev.type === "user");
  const result = await f.controller.retract(user!.n as number);
  assert.equal(result.ok, true, result.error);
  assert.equal(fs.existsSync(file), false, "the write can still be undone");
  cleanup(f);
});

test("a call that is refused leaves no checkpoint in the record", async () => {
  const f = fixture([
    { tool: { name: "write", arguments: { path: "note.txt", content: "made by the turn\n" } } },
    { content: "没写" },
  ], "confirm");
  const events: UiEvent[] = [];
  let asked: UiEvent | null = null;
  const idle = new Promise<void>((resolve) => {
    const off = f.controller.subscribe((ev) => {
      events.push(ev);
      if (ev.type === "approval_request" && !asked) asked = ev;
      if (ev.type === "idle") { off(); resolve(); }
    });
  });
  assert.equal(f.controller.send("写一个文件").result, "sent");
  const deadline = Date.now() + 10_000;
  while (!asked && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const request = asked as UiEvent | null;
  assert.ok(request, "the write was asked about");
  assert.equal(f.controller.approve(String(request.id), false), true);
  await idle;
  assert.equal(fs.existsSync(path.join(f.work, "note.txt")), false, "nothing was written");
  // The folder was looked at while the card was up, but the turn never reached for it: nothing
  // says it did, so taking the message back will not report files that were never changed.
  assert.equal(snapshotsIn(events).length, 0, "a refused call records no checkpoint");
  const user = events.find((ev) => ev.type === "user");
  const result = await f.controller.retract(user!.n as number);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.wrote, false, "and the record does not say the turn reached for the folder");
  cleanup(f);
});
