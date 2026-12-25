import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore } from "../src/session.js";
import { startServer, type RunningServer } from "../src/server.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";
import { isInjectedContext } from "./fixtures/messages.js";

/**
 * The queue while a turn runs can be reordered, and one message can be sent into the current turn
 * now. Promotion is the existing steer path, so what the model reads and when is the steer rule.
 */

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A leftover temp folder must not fail the run.
    }
  }
});

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-queue-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function userTexts(messages: ChatMessage[]): string[] {
  return messages.filter((message) => message.role === "user" && !isInjectedContext(message))
    .map((message) => String(message.content ?? ""));
}

/** A provider that holds its first turn until the test has finished arranging the queue. */
class Held implements Provider {
  seen: string[][] = [];
  /** The text of every user message, parts included, by call. */
  contents: string[][] = [];
  release: (() => void) | null = null;
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    this.seen.push(userTexts(messages));
    this.contents.push(messages
      .filter((message) => message.role === "user" && !isInjectedContext(message))
      .map((message) => (Array.isArray(message.content)
        ? message.content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n")
        : String(message.content ?? ""))));
    if (this.seen.length === 1) {
      await new Promise<void>((resolve) => {
        this.release = resolve;
      });
    }
    return { content: `Answer ${this.seen.length}.`, toolCalls: [], usage };
  }
}

async function until(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for the condition");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

interface Setup {
  controller: SessionController;
  provider: Held;
  home: string;
  project: string;
}

function setup(): Setup {
  const home = tmp("home");
  const project = tmp("project");
  const store = new SessionStore(home);
  const record = store.create(project, project);
  const provider = new Held();
  const controller = new SessionController({
    id: record.id,
    cwd: project,
    store,
    provider,
    configOverride: { maxTurns: 8, stallThreshold: 0 },
  });
  return { controller, provider, home, project };
}

function queued(controller: SessionController): Array<{ id: string; text: string; mode: string }> {
  return controller.state().queued_messages as Array<{ id: string; text: string; mode: string }>;
}

test("reordering the queue changes the order the turns run in", async () => {
  const { controller, provider, home, project } = setup();
  const events: UiEvent[] = [];
  controller.subscribe((event) => events.push(event));
  try {
    controller.send("start");
    assert.equal(controller.busy, true, "the first message starts a turn");
    controller.send("one", "queue");
    controller.send("two", "queue");
    controller.send("three", "queue");
    const ids = queued(controller).map((entry) => entry.id);
    assert.deepEqual(queued(controller).map((entry) => entry.text), ["one", "two", "three"]);

    const reordered = controller.reorderQueue([ids[2], ids[0], ids[1]]);
    assert.equal(reordered.ok, true);
    assert.deepEqual(queued(controller).map((entry) => entry.text), ["three", "one", "two"]);
    assert.ok(events.some((event) => event.type === "queue_changed"), "the page is told the order changed");

    await until(() => provider.seen.length === 1);
    provider.release?.();
    await until(() => !controller.busy && queued(controller).length === 0);
    assert.deepEqual(provider.seen.map((texts) => texts[texts.length - 1]), ["start", "three", "one", "two"],
      "the turns run in the order the person put them in");
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("promoting a queued message sends it into the running turn before the rest", async () => {
  const { controller, provider, home, project } = setup();
  const events: UiEvent[] = [];
  controller.subscribe((event) => events.push(event));
  try {
    controller.send("start");
    controller.send("now", "queue");
    controller.send("later", "queue");
    const nowId = queued(controller)[0].id;

    const promoted = controller.promoteQueue(nowId);
    assert.equal(promoted.ok, true);
    assert.deepEqual(queued(controller).map((entry) => entry.text), ["later"], "it left the queue");
    const row = events.find((event) => event.type === "user" && event.promoted === true);
    assert.ok(row, "the page is told this row was promoted");
    assert.equal(row.text, "now");
    assert.equal(row.steer, true, "it is a steer row, the same way Enter sends one");
    assert.equal(row.n, promoted.ok ? promoted.n : -1, "the row carries the number the turn knows it by");

    await until(() => provider.seen.length === 1);
    provider.release?.();
    await until(() => !controller.busy && queued(controller).length === 0);
    assert.ok(provider.seen[1].includes("now"), "the next call of the running turn read it");
    assert.equal(provider.seen.slice(2).map((texts) => texts[texts.length - 1])[0], "later",
      "the message left behind ran as the next turn");
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("a promotion is refused when there is no turn, and carries attachments when there is", async () => {
  const { controller, provider, home, project } = setup();
  try {
    const idle = controller.promoteQueue("anything");
    assert.equal(idle.ok, false);
    assert.equal(idle.ok === false ? idle.code : "", "queue-idle");

    controller.send("start");
    controller.addAttachment("note.txt", Buffer.from("hello").toString("base64"), "text/plain");
    controller.send("with a file", "queue");
    const entry = queued(controller)[0];
    const promoted = controller.promoteQueue(entry.id);
    assert.equal(promoted.ok, true, "a queued message with an attachment can be steered");
    assert.deepEqual(queued(controller).map((item) => item.text), [], "it leaves the queue");
    await until(() => provider.seen.length === 1);
    provider.release?.();
    await until(() => !controller.busy && queued(controller).length === 0);
    const steered = provider.contents.flat().find((text) => text.includes("with a file")) ?? "";
    assert.match(steered, /note\.txt/, "the model reads the attachment with the steered message");
    assert.match(steered, /hello/);
  } finally {
    provider.release?.();
    controller.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("a reorder must name exactly the queued messages", async () => {
  const { controller, provider, home, project } = setup();
  try {
    controller.send("start");
    controller.send("one", "queue");
    controller.send("two", "queue");
    const ids = queued(controller).map((entry) => entry.id);

    const short = controller.reorderQueue([ids[0]]);
    assert.equal(short.ok === false ? short.code : "", "queue-mismatch");
    const repeated = controller.reorderQueue([ids[0], ids[0]]);
    assert.equal(repeated.ok === false ? repeated.code : "", "queue-mismatch");
    const wrongShape = controller.reorderQueue("nope");
    assert.equal(wrongShape.ok === false ? wrongShape.code : "", "queue-invalid");
    assert.deepEqual(queued(controller).map((entry) => entry.text), ["one", "two"], "a refused reorder changes nothing");
    await until(() => provider.seen.length === 1);
    provider.release?.();
    await until(() => !controller.busy);
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("the service routes the queue order and a promotion", async () => {
  const home = tmp("routes-home");
  const project = tmp("routes-project");
  const provider = new Held();
  let running: RunningServer | null = null;
  try {
    running = await startServer({ store: new SessionStore(home), provider, mcp: false, cwd: project });
    const url = new URL(running.url);
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
    const call = async (route: string, body?: unknown) => {
      const res = await fetch(`${url.origin}${route}`, {
        method: "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    const stateOf = async (id: string) =>
      (await (await fetch(`${url.origin}/api/sessions/${id}`, { headers })).json() as { state: { queued_messages: Array<{ id: string; text: string }> } }).state;

    const made = (await call("/api/sessions", { cwd: project })).body as { id: string };
    await call(`/api/sessions/${made.id}/message`, { text: "start" });
    // The controller is busy as soon as the send returns: the turn is held inside its first call.
    await call(`/api/sessions/${made.id}/message`, { text: "one", mode: "queue" });
    await call(`/api/sessions/${made.id}/message`, { text: "two", mode: "queue" });
    const queuedNow = (await stateOf(made.id)).queued_messages;
    assert.deepEqual(queuedNow.map((entry) => entry.text), ["one", "two"]);

    const reordered = await call(`/api/sessions/${made.id}/queue/reorder`, { ids: [queuedNow[1].id, queuedNow[0].id] });
    assert.equal(reordered.status, 200);
    assert.deepEqual((await stateOf(made.id)).queued_messages.map((entry) => entry.text), ["two", "one"]);

    const promoted = await call(`/api/sessions/${made.id}/queue/promote`, { queue_id: queuedNow[1].id });
    assert.equal(promoted.status, 200);
    assert.equal(promoted.body.result, "steered");
    assert.deepEqual((await stateOf(made.id)).queued_messages.map((entry) => entry.text), ["one"]);

    const bad = await call(`/api/sessions/${made.id}/queue/reorder`, { ids: [queuedNow[1].id] });
    assert.equal(bad.status, 400, "a stale order is refused rather than applied to a queue that moved");

    await until(() => provider.seen.length === 1);
    provider.release?.();
    await until(() => provider.seen.length >= 3);
  } finally {
    running?.hub.close();
    if (running) running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 3 });
  }
});
