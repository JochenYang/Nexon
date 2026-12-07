import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isNamingCall } from "./fixtures/naming.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

/** A scripted provider: one canned reply per call, in order. */
class ScriptProvider implements Provider {
  seen: ChatMessage[][] = [];
  constructor(private replies: string[]) {}
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    // Naming is the controller's own call, not a scripted turn: it must not consume a reply.
    if (isNamingCall(messages)) return { content: "", toolCalls: [], usage };
    this.seen.push(structuredClone(messages));
    return { content: this.replies.shift() ?? "done", toolCalls: [], usage };
  }
}

/** The fenced block as the model writes it, around whatever body the test needs. */
const block = (body: string): string => "```todo\n" + body + "\n```";

interface Fixture {
  controller: SessionController;
  provider: ScriptProvider;
  dir: string;
}

/** A session in a throwaway home; every turn runs to its end before the next one. */
function fixture(replies: string[]): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-todo-"));
  const store = new SessionStore(path.join(dir, "home"));
  const record = store.create(path.join(dir, "work"));
  fs.mkdirSync(record.cwd, { recursive: true });
  const provider = new ScriptProvider(replies);
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  return { controller, provider, dir };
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

const todosOf = (f: Fixture): unknown => f.controller.state().todos;
const todoEvents = (events: UiEvent[]): UiEvent[] => events.filter((ev) => ev.type === "todo");

function cleanup(f: Fixture): void {
  f.controller.close();
  fs.rmSync(f.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

test("todo: a valid block becomes state().todos and one todo event", async () => {
  const plan = [
    { title: "Read the failing test", status: "completed" },
    { title: "Fix the parser", status: "in-progress" },
    { title: "Run the suite", status: "pending" },
  ];
  const f = fixture([`Here is the plan.\n\n${block(JSON.stringify(plan))}\n\nStarting.`]);
  try {
    assert.deepEqual(todosOf(f), [], "no plan before the first reply");

    const events = await turn(f, "fix the parser");
    const expected = [
      { id: "0", title: "Read the failing test", status: "completed" },
      { id: "1", title: "Fix the parser", status: "in-progress" },
      { id: "2", title: "Run the suite", status: "pending" },
    ];
    assert.deepEqual(todosOf(f), expected);

    const emitted = todoEvents(events);
    assert.equal(emitted.length, 1, "exactly one todo event");
    assert.deepEqual(emitted[0].todos, expected);
  } finally {
    cleanup(f);
  }
});

test("todo: a reply without a block leaves the plan and emits nothing", async () => {
  const f = fixture([
    `Plan:\n\n${block('[{"title":"Fix the parser","status":"in-progress"}]')}`,
    "Nothing to report.",
  ]);
  try {
    await turn(f, "fix the parser");
    const before = todosOf(f);
    assert.equal((before as unknown[]).length, 1);

    const events = await turn(f, "anything else?");
    assert.deepEqual(todoEvents(events), [], "no todo event without a block");
    assert.deepEqual(todosOf(f), before, "the plan survives a turn that carries none");
  } finally {
    cleanup(f);
  }
});

test("todo: a block that does not parse is ignored and the previous plan stands", async () => {
  const good = `[{"title":"Fix the parser","status":"pending"}]`;
  const broken = [
    "[{title: 'not json'}]",          // invalid JSON
    '{"title":"an object, not a list"}', // not an array
    '[{"title":"no status field is fine"},{"status":"pending"}]', // an entry without a title
    '["just a string"]',               // an entry that is not an object
  ];
  const f = fixture([`Plan:\n\n${block(good)}`, ...broken.map((body) => `Still working.\n\n${block(body)}`)]);
  try {
    await turn(f, "fix the parser");
    const before = todosOf(f);
    assert.deepEqual(before, [{ id: "0", title: "Fix the parser", status: "pending" }]);

    for (const body of broken) {
      const events = await turn(f, `again: ${body.slice(0, 12)}`);
      assert.deepEqual(todoEvents(events), [], `no event for ${body}`);
      assert.deepEqual(todosOf(f), before, `the plan is untouched by ${body}`);
    }
  } finally {
    cleanup(f);
  }
});

test("todo: an unknown status becomes pending and unknown fields are dropped", async () => {
  const body = JSON.stringify([
    { title: "Fix the parser", status: "doing", owner: "me", extra: 1 },
    { title: "Run the suite", status: "cancelled" },
    { title: "Write the note" },
  ]);
  const f = fixture([`Plan:\n\n${block(body)}`]);
  try {
    const events = await turn(f, "fix the parser");
    const expected = [
      { id: "0", title: "Fix the parser", status: "pending" },
      { id: "1", title: "Run the suite", status: "cancelled" },
      { id: "2", title: "Write the note", status: "pending" },
    ];
    assert.deepEqual(todosOf(f), expected);
    assert.deepEqual(todoEvents(events)[0].todos, expected);
  } finally {
    cleanup(f);
  }
});

test("todo: the list is capped at 50 items", async () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ title: `Step ${i}`, status: "pending" }));
  const f = fixture([`Plan:\n\n${block(JSON.stringify(many))}`]);
  try {
    await turn(f, "do everything");
    const todos = todosOf(f) as { id: string; title: string; status: string }[];
    assert.equal(todos.length, 50, "60 entries are capped to 50");
    assert.equal(todos[0].id, "0");
    assert.equal(todos[0].title, "Step 0");
    assert.equal(todos[49].id, "49");
    assert.equal(todos[49].title, "Step 49");
  } finally {
    cleanup(f);
  }
});

test("todo: a 500-character title is truncated to 200", async () => {
  const f = fixture([`Plan:\n\n${block(JSON.stringify([{ title: "x".repeat(500), status: "in-progress" }]))}`]);
  try {
    await turn(f, "one long step");
    const todos = todosOf(f) as { id: string; title: string; status: string }[];
    assert.equal(todos.length, 1);
    assert.equal(todos[0].title.length, 200);
    assert.equal(todos[0].status, "in-progress");
  } finally {
    cleanup(f);
  }
});

test("todo: the last block of a reply is the one that counts", async () => {
  const first = block('[{"title":"Stale plan","status":"pending"}]');
  const last = block('[{"title":"Current plan","status":"in-progress"}]');
  const f = fixture([`${first}\n\nActually:\n\n${last}`]);
  try {
    await turn(f, "plan it");
    assert.deepEqual(todosOf(f), [{ id: "0", title: "Current plan", status: "in-progress" }]);
  } finally {
    cleanup(f);
  }
});

test("todo: a resumed session recovers the plan its transcript still carries", async () => {
  const f = fixture([
    `Plan:\n\n${block('[{"title":"Read the failing test","status":"completed"},{"title":"Fix the parser","status":"in-progress"}]')}`,
    "Working on it.",
  ]);
  try {
    await turn(f, "fix the parser");
    const before = todosOf(f);
    assert.equal((before as unknown[]).length, 2);

    // A second controller over the same session resumes it; the plan must not vanish.
    const store = new SessionStore(path.join(f.dir, "home"));
    const record = store.get(f.controller.id);
    assert.ok(record);
    const resumed = new SessionController({
      id: record.id,
      cwd: record.cwd,
      store,
      provider: new ScriptProvider(["nothing to add"]),
    });
    try {
      assert.deepEqual(resumed.state().todos, before, "the plan survives a resume");
    } finally {
      resumed.close();
    }
  } finally {
    cleanup(f);
  }
});

test("todo: the plan survives a second turn that carries no block", async () => {
  const f = fixture([
    `Plan:\n\n${block('[{"title":"Read the failing test","status":"completed"},{"title":"Fix the parser","status":"in-progress"}]')}`,
    "Read it; now fixing.",
    "Fixed and verified.",
  ]);
  try {
    await turn(f, "fix the parser");
    const after = todosOf(f);
    assert.equal((after as unknown[]).length, 2);

    const second = await turn(f, "go on");
    assert.deepEqual(todoEvents(second), []);
    assert.deepEqual(todosOf(f), after);

    const third = await turn(f, "and now?");
    assert.deepEqual(todoEvents(third), []);
    assert.deepEqual(todosOf(f), after, "still the same plan after two blockless turns");
  } finally {
    cleanup(f);
  }
});
