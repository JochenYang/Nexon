import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { lastPlanIn } from "../src/agent.js";
import { renderHostProjection, SUM_PREFIX } from "../src/compact.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { decideBuiltinTool, hasBuiltinVerdict, isReadOnlyToolCall } from "../src/policy.js";
import type { Provider } from "../src/provider.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { startServer } from "../src/server.js";
import { builtinToolDefinitions, isBuiltinTool } from "../src/tools/index.js";
import { runUpdateSteps, stepCheckReminder, UPDATE_STEPS_CHECK_EVERY } from "../src/tools/steps.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

class ScriptProvider implements Provider {
  seen: ChatMessage[][] = [];
  constructor(private replies: ModelReply[]) {}
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    this.seen.push(structuredClone(messages));
    return this.replies.shift() ?? { content: "done", toolCalls: [], usage };
  }
}

function toolReply(id: string, steps: unknown): ModelReply {
  return {
    content: null,
    toolCalls: [{ id, name: "update_steps", arguments: { steps } }],
    usage,
  };
}

function readReply(id: string): ModelReply {
  return {
    content: null,
    toolCalls: [{ id, name: "read", arguments: { path: "note.txt" } }],
    usage,
  };
}

function textReply(content: string): ModelReply {
  return { content, toolCalls: [], usage };
}

interface Fixture {
  controller: SessionController;
  provider: ScriptProvider;
  dir: string;
  store: SessionStore;
}

function fixture(replies: ModelReply[]): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-update-steps-"));
  const store = new SessionStore(path.join(dir, "home"));
  const record = store.create(path.join(dir, "work"));
  fs.mkdirSync(record.cwd, { recursive: true });
  trustFolder(record.cwd, store.home);
  const provider = new ScriptProvider(replies);
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  return { controller, provider, dir, store };
}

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

test("update_steps is a registered, read-only built-in allowed in every mode", () => {
  assert.equal(isBuiltinTool("update_steps"), true);
  assert.equal(hasBuiltinVerdict("update_steps"), true);
  assert.equal(isReadOnlyToolCall("update_steps"), true);
  const names = builtinToolDefinitions().map(
    (definition) => (definition as { function?: { name?: string } }).function?.name,
  );
  assert.ok(names.includes("update_steps"));
  for (const mode of ["plan", "confirm", "autonomous", "full"] as const) {
    assert.deepEqual(decideBuiltinTool("update_steps", {}, mode), { action: "allow" }, `allowed in ${mode}`);
  }
});

test("update_steps validates the full list and maps the tool statuses", () => {
  const ok = runUpdateSteps({
    steps: [
      { title: "Read the code", status: "in_progress" },
      { title: "Fix the bug", status: "done" },
      { title: "Skip the rest", status: "skipped" },
      { title: "Lost tool", status: "failed" },
      { title: "No status yet" },
    ],
  });
  assert.equal(ok.ok, true);
  assert.match(ok.text, /updated 5 steps: 1 done, 1 in progress, 1 pending, 2 skipped\/failed/);
  assert.deepEqual(ok.steps, [
    { id: "0", title: "Read the code", status: "in-progress" },
    { id: "1", title: "Fix the bug", status: "completed" },
    { id: "2", title: "Skip the rest", status: "cancelled" },
    { id: "3", title: "Lost tool", status: "cancelled" },
    { id: "4", title: "No status yet", status: "pending" },
  ]);

  const cleared = runUpdateSteps({ steps: [] });
  assert.equal(cleared.ok, true);
  assert.deepEqual(cleared.steps, []);
  assert.match(cleared.text, /cleared the step list/);

  assert.equal(runUpdateSteps({}).ok, false, "steps is required");
  assert.equal(runUpdateSteps({ steps: "nope" }).ok, false);
  assert.equal(runUpdateSteps({ steps: [{ status: "pending" }] }).ok, false, "title is required");
  assert.equal(runUpdateSteps({ steps: [{ title: "x", status: "doing" }] }).ok, false, "unknown status is refused");
  const many = Array.from({ length: 25 }, (_, index) => ({ title: `Step ${index}`, status: "pending" }));
  assert.equal(runUpdateSteps({ steps: many }).ok, false, "at most 24 steps fit in one call");
  const roomy = Array.from({ length: 24 }, (_, index) => ({ title: `Step ${index}`, status: "pending" }));
  const accepted = runUpdateSteps({ steps: roomy });
  assert.equal(accepted.ok, true, "a complex request may plan up to 24 phases");
  assert.equal(accepted.steps?.length, 24);
});

test("update_steps updates the plan live as tool calls run, and the last call wins", async () => {
  const f = fixture([
    toolReply("steps-1", [
      { title: "Read the code", status: "in_progress" },
      { title: "Fix the bug", status: "pending" },
      { title: "Run the tests", status: "pending" },
    ]),
    toolReply("steps-2", [
      { title: "Read the code", status: "done" },
      { title: "Fix the bug", status: "in_progress" },
      { title: "Run the tests", status: "pending" },
    ]),
    textReply("Fixed and tested."),
  ]);
  try {
    assert.deepEqual(todosOf(f), []);
    const events = await turn(f, "fix the bug");

    const expected = [
      { id: "0", title: "Read the code", status: "completed" },
      { id: "1", title: "Fix the bug", status: "in-progress" },
      { id: "2", title: "Run the tests", status: "pending" },
    ];
    assert.deepEqual(todosOf(f), expected);
    const emitted = todoEvents(events);
    assert.equal(emitted.length, 2, "one todo event per update_steps call");
    assert.deepEqual(emitted[0].todos, [
      { id: "0", title: "Read the code", status: "in-progress" },
      { id: "1", title: "Fix the bug", status: "pending" },
      { id: "2", title: "Run the tests", status: "pending" },
    ]);
    assert.deepEqual(emitted[1].todos, expected);

    const toolEnds = events.filter((event) => event.type === "tool_end" && (event as { name?: string }).name === "update_steps");
    assert.equal(toolEnds.length, 2);
    assert.equal((toolEnds[0] as { ok?: boolean }).ok, true);
    const transcript = JSON.stringify(f.controller.agent.transcript.get());
    assert.match(transcript, /\[update_steps\] updated 3 steps/);
    assert.match(transcript, /\[nexon\] plan: \[x\] Read the code · \[~\] Fix the bug · \[ \] Run the tests/);
  } finally {
    cleanup(f);
  }
});

test("update_steps refuses malformed calls without changing the previous plan, and [] clears it", async () => {
  const f = fixture([
    toolReply("steps-1", [{ title: "Keep me", status: "pending" }]),
    textReply("ok"),
    textReply("still open"),
    toolReply("steps-bad", Array.from({ length: 25 }, (_, index) => ({ title: `Step ${index}`, status: "pending" }))),
    textReply("still ok"),
    textReply("still open again"),
    toolReply("steps-clear", []),
    textReply("cleared"),
  ]);
  try {
    await turn(f, "one");
    assert.deepEqual(todosOf(f), [{ id: "0", title: "Keep me", status: "pending" }]);

    const badEvents = await turn(f, "too many steps");
    assert.deepEqual(todosOf(f), [{ id: "0", title: "Keep me", status: "pending" }]);
    const failed = badEvents.find((event) => event.type === "tool_end" && (event as { name?: string }).name === "update_steps");
    assert.equal((failed as { ok?: boolean } | undefined)?.ok, false);

    await turn(f, "clear it");
    assert.deepEqual(todosOf(f), []);
  } finally {
    cleanup(f);
  }
});

test("a person can mark steps done or dismiss the list, and the next update_steps replaces it", async () => {
  const f = fixture([
    toolReply("steps-1", [
      { title: "Open the app", status: "in_progress" },
      { title: "Play the song", status: "pending" },
    ]),
    textReply("ready"),
    textReply("holding"),
    toolReply("steps-2", [{ title: "Search the song", status: "pending" }]),
    textReply("done"),
    textReply("waiting"),
  ]);
  try {
    await turn(f, "start");
    assert.deepEqual(todosOf(f), [
      { id: "0", title: "Open the app", status: "in-progress" },
      { id: "1", title: "Play the song", status: "pending" },
    ]);

    const events: UiEvent[] = [];
    const off = f.controller.subscribe((event) => events.push(event));
    try {
      f.controller.setTodosFromPage([
        { id: "0", title: "Open the app", status: "completed" },
        { id: "1", title: "Play the song", status: "cancelled" },
      ]);
      assert.deepEqual(todosOf(f), [
        { id: "0", title: "Open the app", status: "completed" },
        { id: "1", title: "Play the song", status: "cancelled" },
      ]);
      assert.equal(events.filter((event) => event.type === "todo").length, 1, "the page is told at once");
      assert.equal(f.store.get(f.controller.id)?.todos?.length, 2, "the person's edit is kept on the record");

      const reopened = new SessionStore(path.join(f.dir, "home"));
      const reloaded = new SessionController({
        id: f.controller.id, cwd: f.controller.cwd, store: reopened, provider: new ScriptProvider([]),
      });
      try {
        assert.deepEqual(reloaded.state().todos, todosOf(f), "a reopened session shows the person's edit");
      } finally {
        reloaded.close();
      }

      await turn(f, "next");
      assert.deepEqual(todosOf(f), [{ id: "0", title: "Search the song", status: "pending" }], "the model's new list wins");
      assert.equal(f.store.get(f.controller.id)?.todos, undefined, "the override is cleared by the model update");

      f.controller.setTodosFromPage([]);
      assert.deepEqual(todosOf(f), []);
      const afterClear = new SessionController({
        id: f.controller.id, cwd: f.controller.cwd, store: new SessionStore(path.join(f.dir, "home")), provider: new ScriptProvider([]),
      });
      try {
        assert.deepEqual(afterClear.state().todos, [], "a dismissed list stays dismissed after reopening");
      } finally {
        afterClear.close();
      }
    } finally {
      off();
    }
  } finally {
    cleanup(f);
  }
});

test("session todos API accepts a manual edit, persists it and refuses bad shapes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-todos-api-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  trustFolder(work, home);
  const store = new SessionStore(home);
  const record = store.create(work);
  const running = await startServer({ store, cwd: work, mcp: false, provider: new ScriptProvider([]) });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  const call = async (method: string, target: string, body?: unknown) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${url.origin}${target}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, unknown> };
  };
  try {
    const ok = await call("POST", `/api/sessions/${record.id}/todos`, {
      todos: [
        { title: "Open the app", status: "in-progress" },
        { title: "Play the song", status: "completed" },
      ],
    });
    assert.equal(ok.status, 200);
    assert.deepEqual((ok.body.state as { todos: unknown }).todos, [
      { id: "0", title: "Open the app", status: "in-progress" },
      { id: "1", title: "Play the song", status: "completed" },
    ]);
    const read = await call("GET", `/api/sessions/${record.id}`);
    assert.deepEqual((read.body.state as { todos: unknown }).todos, (ok.body.state as { todos: unknown }).todos);

    const cleared = await call("POST", `/api/sessions/${record.id}/todos`, { todos: [] });
    assert.equal(cleared.status, 200);
    assert.deepEqual((cleared.body.state as { todos: unknown }).todos, []);

    for (const bad of [{ todos: "nope" }, { todos: [{ title: "", status: "pending" }] }, { todos: [{ title: "x", status: "doing" }] }]) {
      const refused = await call("POST", `/api/sessions/${record.id}/todos`, bad);
      assert.equal(refused.status, 400, `refused ${JSON.stringify(bad)}`);
    }
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("lastPlanIn reads update_steps calls, ignores failed calls and keeps fence compatibility", () => {
  const assistant = (toolCalls: ChatMessage["tool_calls"], content: string | null = null): ChatMessage => ({
    role: "assistant",
    content,
    ...(toolCalls ? { tool_calls: toolCalls } : {}),
  });
  const result = (id: string, content: string): ChatMessage => ({ role: "tool", tool_call_id: id, content });

  const fromTool = lastPlanIn([
    assistant([{ id: "a", name: "update_steps", arguments: { steps: [{ title: "One", status: "in_progress" }] } }]),
    result("a", "[update_steps] updated 1 step: 0 done, 1 in progress, 0 pending."),
  ]);
  assert.deepEqual(fromTool, [{ id: "0", title: "One", status: "in-progress" }]);

  const failedOnly = lastPlanIn([
    assistant([{ id: "b", name: "update_steps", arguments: { steps: [{ title: "Bad", status: "nope" }] } }]),
    result("b", "[update_steps] steps[0].status must be one of pending, in_progress, done, skipped, failed."),
  ]);
  assert.deepEqual(failedOnly, [], "a refused call leaves no plan");

  const fence = lastPlanIn([
    assistant(null, "Plan:\n\n```todo\n[{\"title\":\"Old\",\"status\":\"pending\"}]\n```"),
    assistant([{ id: "c", name: "update_steps", arguments: { steps: [{ title: "New", status: "done" }] } }]),
    result("c", "[update_steps] updated 1 step: 1 done, 0 in progress, 0 pending."),
  ]);
  assert.deepEqual(fence, [{ id: "0", title: "New", status: "completed" }]);
});

test("hostCheckpointTodos round-trips escaped titles and ignores summaries without a step list", () => {
  const title = "a < b & c &lt; d";
  const projection = renderHostProjection({ todos: [{ title, status: "pending" }] });
  assert.ok(projection);
  const summary: ChatMessage = { role: "user", content: `${SUM_PREFIX}summary\n\n${projection.text}` };
  assert.deepEqual(lastPlanIn([{ role: "system", content: "system" }, summary]), [{ id: "0", title, status: "pending" }]);
  const noTodos = renderHostProjection({ runningWork: ["x"] });
  assert.ok(noTodos);
  assert.deepEqual(lastPlanIn([
    { role: "system", content: "system" },
    { role: "user", content: `${SUM_PREFIX}summary\n\n${noTodos.text}` },
  ]), [], "a summary without a Todos section leaves no plan");
  assert.deepEqual(lastPlanIn([
    { role: "system", content: "system" },
    { role: "user", content: `${SUM_PREFIX}<nexon:checkpoint_host>\nTodos:\n- [ ] unclosed` },
  ]), [], "an unclosed Host Checkpoint is ignored");
});

test("lastPlanIn keeps the plan recorded in a folded summary and replays later updates", () => {
  const todos = Array.from({ length: 24 }, (_, index) => ({
    title: `Step ${index + 1}`, status: index === 0 ? "in-progress" : "pending",
  }));
  const projection = renderHostProjection({ todos });
  assert.ok(projection);
  assert.equal(projection.state.todos?.length, 24, "a compacted checkpoint keeps all 24 steps");
  const summary: ChatMessage = { role: "user", content: `${SUM_PREFIX}summary of the work\n\n${projection.text}` };
  const restored = lastPlanIn([{ role: "system", content: "system" }, summary]);
  assert.equal(restored.length, 24);
  assert.deepEqual(restored[0], { id: "0", title: "Step 1", status: "in-progress" });
  assert.deepEqual(restored[23], { id: "23", title: "Step 24", status: "pending" });
  const next = lastPlanIn([
    { role: "system", content: "system" }, summary,
    { role: "assistant", content: null, tool_calls: [{ id: "u1", name: "update_steps", arguments: { steps: [{ title: "Step 1", status: "done" }] } }] },
    { role: "tool", tool_call_id: "u1", content: "[update_steps] updated 1 step: 1 done, 0 in progress, 0 pending." },
  ]);
  assert.deepEqual(next.map((row) => row.status), ["completed"]);
});

test("lastPlanIn pairs results within the reply that made the call", () => {
  const items: ChatMessage[] = [
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", name: "update_steps", arguments: { steps: [{ title: "Keep", status: "pending" }] } }] },
    { role: "tool", tool_call_id: "call_1", content: "[update_steps] updated 1 step: 0 done, 0 in progress, 1 pending." },
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", name: "update_steps", arguments: { steps: [{ title: "Bad", status: "bad" }] } }] },
    { role: "tool", tool_call_id: "call_1", content: "[update_steps] steps[0].status must be one of pending, in_progress, done, skipped, failed." },
  ];
  assert.deepEqual(lastPlanIn(items).map((row) => row.title), ["Keep"],
    "a reused id on a later failed call does not shadow the earlier success");
});

test("a page edit naming an older list is refused and the current steps stay", async () => {
  const f = fixture([
    toolReply("steps-1", [{ title: "One", status: "in_progress" }, { title: "Two", status: "pending" }]),
    textReply("ok"),
  ]);
  try {
    await turn(f, "start");
    const before = todosOf(f);
    const events: UiEvent[] = [];
    const off = f.controller.subscribe((event) => { if (event.type === "todo") events.push(event); });
    try {
      const stale = f.controller.setTodosFromPage(
        [{ id: "0", title: "One", status: "completed" }],
        [{ id: "0", title: "Old", status: "pending" }],
      );
      assert.equal(stale.ok, false);
      assert.equal(stale.stale, true);
      assert.deepEqual(stale.todos, before);
      assert.deepEqual(todosOf(f), before, "the stale edit changed nothing");
      assert.equal(events.length, 0, "no todo event is sent for a refused edit");
      const ok = f.controller.setTodosFromPage(
        [{ id: "0", title: "One", status: "completed" }, { id: "1", title: "Two", status: "pending" }],
        before.map((row) => ({ ...row })),
      );
      assert.equal(ok.ok, true);
      assert.equal(todosOf(f)[0]?.status, "completed");
      assert.equal(events.length, 1);
    } finally {
      off();
    }
  } finally {
    cleanup(f);
  }
});

test("repeating the same model list does not undo a person's page edit", async () => {
  const f = fixture([
    toolReply("steps-1", [{ title: "Open", status: "in_progress" }, { title: "Play", status: "pending" }]),
    textReply("ready"),
    toolReply("steps-2", [{ title: "Open", status: "in_progress" }, { title: "Play", status: "pending" }]),
    textReply("same"),
  ]);
  try {
    await turn(f, "start");
    f.controller.setTodosFromPage([
      { id: "0", title: "Open", status: "completed" },
      { id: "1", title: "Play", status: "cancelled" },
    ]);
    await turn(f, "again");
    assert.deepEqual(todosOf(f), [
      { id: "0", title: "Open", status: "completed" },
      { id: "1", title: "Play", status: "cancelled" },
    ], "the unchanged model list leaves the person's edit visible");
  } finally {
    cleanup(f);
  }
});

test("update_steps keeps a long task's plan to its remaining phases", async () => {
  const phases = (count: number, done: number) => Array.from({ length: count }, (_, index) => ({
    title: `Phase ${index + 1}`,
    status: index < done ? "done" : index === done ? "in_progress" : "pending",
  }));
  const f = fixture([
    toolReply("steps-1", phases(24, 0)),
    toolReply("steps-2", phases(24, 12)),
    textReply("halfway"),
  ]);
  try {
    await turn(f, "a large migration");
    const full = todosOf(f) as Array<{ status: string }>;
    assert.equal(full.length, 24, "a 24-phase plan is accepted");
    assert.equal(full.filter((row) => row.status === "completed").length, 12);
    assert.equal(full.filter((row) => row.status === "in-progress").length, 1);
  } finally {
    cleanup(f);
  }
});

test("taking a turn back removes a step list that turn created", async () => {
  const f = fixture([
    toolReply("steps-1", [{ title: "First plan", status: "in_progress" }]),
    textReply("first done"),
    textReply("first waiting"),
    toolReply("steps-2", [{ title: "Second plan", status: "pending" }]),
    textReply("second done"),
    textReply("second waiting"),
  ]);
  try {
    await turn(f, "one");
    assert.deepEqual(todosOf(f), [{ id: "0", title: "First plan", status: "in-progress" }]);
    const secondEvents = await turn(f, "two");
    assert.deepEqual(todosOf(f), [{ id: "0", title: "Second plan", status: "pending" }]);
    const userEvent = secondEvents.find((event) => event.type === "user");
    assert.ok(userEvent);
    const answer = await f.controller.retract(userEvent.n as number);
    assert.equal(answer.ok, true, answer.error);
    assert.deepEqual(todosOf(f), [{ id: "0", title: "First plan", status: "in-progress" }]);
  } finally {
    cleanup(f);
  }
});

test("a resumed session restores a plan that came from update_steps", async () => {
  const f = fixture([
    toolReply("steps-1", [
      { title: "Read the code", status: "done" },
      { title: "Fix the bug", status: "in_progress" },
    ]),
    textReply("Working on it."),
  ]);
  try {
    await turn(f, "fix the bug");
    const before = todosOf(f);
    assert.equal((before as unknown[]).length, 2);

    const resumed = new SessionController({
      id: f.controller.id,
      cwd: path.join(f.dir, "work"),
      store: new SessionStore(path.join(f.dir, "home")),
      provider: new ScriptProvider([textReply("nothing new")]),
    });
    try {
      assert.deepEqual(resumed.state().todos, before, "the tool-updated plan survives a resume");
    } finally {
      resumed.close();
    }
  } finally {
    cleanup(f);
  }
});

test("stepCheckReminder names only unfinished work and stays bounded", () => {
  const open = [
    { id: "0", title: "Read the code", status: "in-progress" },
    { id: "1", title: "Fix the bug", status: "pending" },
    { id: "2", title: "Run the tests", status: "completed" },
    { id: "3", title: "Drop the old path", status: "cancelled" },
  ] as const;
  const note = stepCheckReminder(open, UPDATE_STEPS_CHECK_EVERY);
  assert.match(note, /\[nexon\] step check:/);
  assert.match(note, /8 tool calls since the last update_steps/);
  assert.match(note, /2 of 4 steps are unfinished/);
  assert.match(note, /\[~\] Read the code/);
  assert.match(note, /\[x\] Run the tests/);
  assert.match(note, /call update_steps with the full list/);
  assert.equal(stepCheckReminder([
    { id: "0", title: "Done", status: "completed" },
    { id: "1", title: "Skipped", status: "cancelled" },
  ], 8), "", "a finished list never needs a reminder");
  assert.ok(stepCheckReminder(
    Array.from({ length: 24 }, (_, index) => ({ id: String(index), title: `Step ${index} ${"x".repeat(30)}`, status: "pending" })),
    8,
  ).length < 700, "a long list is trimmed to one bounded note");
});

test("a stale open checklist gets one harness step check per eight tool calls, reset by update_steps", async () => {
  const f = fixture([
    toolReply("steps-1", [
      { title: "Read the code", status: "in_progress" },
      { title: "Fix the bug", status: "pending" },
    ]),
    ...Array.from({ length: 5 }, (_, index) => readReply(`early-${index + 1}`)),
    toolReply("steps-2", [
      { title: "Read the code", status: "done" },
      { title: "Fix the bug", status: "in_progress" },
    ]),
    ...Array.from({ length: 7 }, (_, index) => readReply(`after-${index + 1}`)),
    readReply("after-8"),
    textReply("done"),
  ]);
  try {
    fs.writeFileSync(path.join(f.dir, "work", "note.txt"), "hello\n", "utf8");
    await turn(f, "fix the bug");
    const items = f.controller.agent.transcript.get();
    const resultOf = (id: string): string => {
      const message = items.find((item) => item.role === "tool" && item.tool_call_id === id);
      assert.ok(message, `tool result ${id} is in the transcript`);
      return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    };
    for (let index = 1; index <= 5; index += 1) {
      assert.doesNotMatch(resultOf(`early-${index}`), /\[nexon\] step check/, `early-${index} is before the threshold`);
    }
    for (let index = 1; index <= 7; index += 1) {
      assert.doesNotMatch(resultOf(`after-${index}`), /\[nexon\] step check/, `after-${index} follows a fresh update_steps`);
    }
    assert.match(resultOf("after-8"), /\[nexon\] step check:/);
    assert.match(resultOf("after-8"), /8 tool calls since the last update_steps/);
    assert.match(resultOf("after-8"), /\[~\] Fix the bug/);
    assert.match(resultOf("early-1"), /hello/);
  } finally {
    cleanup(f);
  }
});

test("syncTodos resets the step check counter to zero", async () => {
  const f = fixture([
    toolReply("steps-1", [
      { title: "First", status: "done" },
      { title: "Second", status: "in_progress" },
    ]),
    textReply("plan is up"),
  ]);
  try {
    fs.writeFileSync(path.join(f.dir, "work", "note.txt"), "hello\n", "utf8");
    await turn(f, "plan");
    const agent = f.controller.agent as unknown as {
      toolCallsSinceStepUpdate: number;
      noteStepProgress: (tc: { id: string; name: string; arguments: Record<string, unknown> }, result: ChatMessage) => ChatMessage;
    };
    const tc = { id: "unit-1", name: "read", arguments: { path: "note.txt" } };
    for (let i = 0; i < 7; i += 1) {
      agent.noteStepProgress(tc, { role: "tool", tool_call_id: `unit-${i}`, content: "ok" });
    }
    assert.equal(agent.toolCallsSinceStepUpdate, 7, "seven calls counted before syncTodos");
    f.controller.agent.syncTodos();
    assert.equal(agent.toolCallsSinceStepUpdate, 0, "syncTodos resets the staleness counter");
  } finally {
    cleanup(f);
  }
});

test("failed or denied tool results do not carry a step check reminder behind them", async () => {
  const f = fixture([
    toolReply("steps-1", [
      { title: "First", status: "done" },
      { title: "Second", status: "in_progress" },
    ]),
    // 9 calls of read against a nonexistent path: all fail, none may carry a reminder.
    ...Array.from({ length: 9 }, (_, index) => ({
      content: null,
      toolCalls: [{ id: `fail-${index}`, name: "read", arguments: { path: `missing-${index}.txt` } }],
      usage,
    })),
    textReply("done"),
  ]);
  try {
    await turn(f, "go");
    for (const message of f.controller.agent.transcript.get()) {
      if (message.role !== "tool") continue;
      if (!String(message.tool_call_id).startsWith("fail-")) continue;
      assert.doesNotMatch(String(message.content), /\[nexon\] step check/, "failed reads never carry a step reminder");
    }
  } finally {
    cleanup(f);
  }
});

test("finishing with unfinished steps gets one reminder per unchanged list and resets on a new turn", async () => {
  const f = fixture([
    toolReply("steps-1", [
      { title: "Read the code", status: "in_progress" },
      { title: "Fix the bug", status: "pending" },
    ]),
    textReply("stopping early"),
    textReply("still stopping"),
    textReply("new turn"),
    textReply("final"),
  ]);
  try {
    await turn(f, "fix the bug");
    const remindersOf = () =>
      f.controller.agent.transcript.get()
        .filter((message) => message.role === "user" && String(message.content).includes("[nexon] step finish"));
    const firstTurn = remindersOf();
    assert.equal(firstTurn.length, 1, "one reminder in the first turn");
    assert.match(String(firstTurn[0]?.content), /Fix the bug/);

    await turn(f, "again");
    assert.equal(remindersOf().length, 2, "a new turn can remind once more for the same open list");
  } finally {
    cleanup(f);
  }
});

test("finishing with open steps does not remind in plan mode", async () => {
  const f = fixture([
    toolReply("steps-1", [{ title: "Plan the work", status: "in_progress" }]),
    textReply("here is the plan"),
  ]);
  try {
    f.store.patch(f.controller.id, { mode: "plan" });
    await turn(f, "plan it");
    const reminders = f.controller.agent.transcript.get()
      .filter((message) => message.role === "user" && String(message.content).includes("[nexon] step finish"));
    assert.equal(reminders.length, 0, "plan mode does not push the model to continue");
  } finally {
    cleanup(f);
  }
});

function bashReply(id: string, command: string): ModelReply {
  return {
    content: null,
    toolCalls: [{ id, name: "bash", arguments: { command, description: "run a command" } }],
    usage,
  };
}

function codeReply(id: string, code: string): ModelReply {
  return {
    content: null,
    toolCalls: [{ id, name: "code", arguments: { rationale: "batch reads", code } }],
    usage,
  };
}

function finishReminders(f: Fixture): Array<{ content?: unknown }> {
  return f.controller.agent.transcript.get()
    .filter((message) => message.role === "user" && String(message.content).includes("[nexon] step finish")) as Array<{ content?: unknown }>;
}

test("a permission refusal before the reply does not trigger the finish reminder", async () => {
  const f = fixture([
    toolReply("steps-1", [{ title: "Write outside", status: "in_progress" }]),
    bashReply("deny-1", "echo x > ../outside-deny.txt"),
    textReply("The write was refused, so I am stopping here."),
  ]);
  try {
    await turn(f, "write outside");
    const items = f.controller.agent.transcript.get();
    const denied = items.some((message) => message.role === "tool" && String(message.content).includes("not run:"));
    assert.equal(denied, true, "the bash call was refused by policy");
    assert.equal(finishReminders(f).length, 0, "a refused tool round suppresses the reminder");
  } finally {
    cleanup(f);
  }
});

test("an old refusal does not suppress the reminder on a later turn", async () => {
  const f = fixture([
    toolReply("steps-1", [{ title: "Write outside", status: "in_progress" }]),
    bashReply("deny-1", "echo x > ../outside-deny.txt"),
    textReply("refused"),
    textReply("continuing later"),
    textReply("after reminder"),
  ]);
  try {
    await turn(f, "write outside");
    assert.equal(finishReminders(f).length, 0);
    await turn(f, "try another way");
    assert.equal(finishReminders(f).length, 1, "a later text-only turn with no fresh refusal reminds once");
  } finally {
    cleanup(f);
  }
});

test("an ordinary tool failure does not suppress the finish reminder", async () => {
  const f = fixture([
    toolReply("steps-1", [{ title: "Read the file", status: "in_progress" }]),
    readReply("fail-1"),
    textReply("the read failed"),
    textReply("after reminder"),
  ]);
  try {
    await turn(f, "read it");
    assert.equal(finishReminders(f).length, 1, "a normal failure is not a permission refusal");
  } finally {
    cleanup(f);
  }
});

test("code sub-calls do not advance the step-check counter", async () => {
  const f = fixture([
    toolReply("steps-1", [{ title: "Read files", status: "in_progress" }]),
    codeReply("code-1", "const out = await Promise.all(Array.from({ length: 10 }, () => tools.read({ path: 'note.txt' }))); result = out.length;"),
    textReply("still working"),
    textReply("after reminder"),
  ]);
  try {
    f.store.patch(f.controller.id, { mode: "full" });
    fs.writeFileSync(path.join(f.dir, "work", "note.txt"), "hello\n", "utf8");
    await turn(f, "read many times");
    const items = f.controller.agent.transcript.get();
    const codeResult = items.find((message) => message.role === "tool" && message.tool_call_id === "code-1");
    assert.ok(codeResult, "the code call returned a result");
    assert.match(String(codeResult.content), /\[code\] done/);
    assert.match(String(codeResult.content), /\[result\]\n10/);
    assert.doesNotMatch(String(codeResult.content), /\[nexon\] step check/);
    assert.equal(finishReminders(f).length, 1, "the finish reminder still fires at the end");
  } finally {
    cleanup(f);
  }
});
