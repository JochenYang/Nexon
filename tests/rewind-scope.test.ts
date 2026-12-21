import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore } from "../src/session.js";
import { startServer } from "../src/server.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

class WritingProvider implements Provider {
  private calls = 0;
  constructor(
    private replies: string[],
    private tools: { name: string; arguments: Record<string, unknown> }[],
  ) {}
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    const index = this.calls++;
    if (index % 2 === 0) {
      const tool = this.tools[Math.floor(index / 2) % this.tools.length];
      return {
        content: null,
        toolCalls: [{ id: `call-${index + 1}`, name: tool.name, arguments: tool.arguments }],
        usage,
      };
    }
    return { content: this.replies.shift() ?? "done", toolCalls: [], usage };
  }
}

class PendingProvider implements Provider {
  private release: ((reply: ModelReply) => void) | null = null;
  readonly pending = new Promise<ModelReply>((resolve) => { this.release = resolve; });
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    return await this.pending;
  }
  finish(text = "done"): void {
    this.release?.({ content: text, toolCalls: [], usage });
  }
}

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-rewind-scope-"));
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const record = store.create(work);
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: new WritingProvider(
      ["wrote a", "wrote b"],
      [
        { name: "write", arguments: { path: "a.txt", content: "alpha\n" } },
        { name: "write", arguments: { path: "b.txt", content: "beta\n" } },
      ],
    ),
  });
  controller.trust();
  controller.configure("mode", "full");
  return { dir, store, work, record, controller };
}

async function runTurn(controller: SessionController, prompt: string): Promise<UiEvent[]> {
  const events: UiEvent[] = [];
  const idle = new Promise<void>((resolve) => {
    const off = controller.subscribe((ev) => {
      events.push(ev);
      if (ev.type === "idle") {
        off();
        resolve();
      }
    });
  });
  assert.equal(controller.send(prompt).result, "sent");
  await idle;
  return events;
}

function cleanup(f: { controller: SessionController; dir: string }): void {
  f.controller.close();
  fs.rmSync(f.dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

test("rewind scope preview: reports conversation impact and file changes for every scope", async (t) => {
  const f = makeFixture();
  t.after(() => cleanup(f));
  await runTurn(f.controller, "Add file alpha");
  await runTurn(f.controller, "Add file beta");

  const overview = f.controller.snapshotOverview();
  const second = overview.snapshots.find((snap) => snap.messageN === 2);
  assert.ok(second, "the second user message has a checkpoint");

  const files = await f.controller.rewindPreview(second.id);
  assert.equal(files.ok, true);
  assert.equal(files.scope, "files");
  assert.deepEqual(files.removed, ["b.txt"]);
  assert.equal(files.conversation.ok, true);
  assert.equal(files.conversation.message_n, 2);
  assert.equal(files.conversation.removed_user_messages, 1);
  assert.ok(files.conversation.removed_messages >= 2);

  const conversation = await f.controller.rewindPreview(second.id, { scope: "conversation" });
  assert.equal(conversation.ok, true);
  assert.equal(conversation.scope, "conversation");
  assert.deepEqual(conversation.removed, ["b.txt"], "file impact is still reported by the preview");
  assert.deepEqual(conversation.conversation, files.conversation);

  const both = await f.controller.rewindPreview(second.id, { scope: "both" });
  assert.equal(both.ok, true);
  assert.equal(both.scope, "both");
  assert.deepEqual(both.removed, ["b.txt"]);
  assert.equal(both.conversation.removed_user_messages, 1);

  const missing = await f.controller.rewindPreview("no-such-snapshot");
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "rewind-missing");

  const invalid = await f.controller.rewindPreview(second.id, { scope: "everything" as never });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "rewind-invalid");
});

test("rewind preview refuses while a turn is working with rewind-busy", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-rewind-busy-"));
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const provider = new PendingProvider();
  const record = store.create(work);
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  t.after(() => {
    provider.finish();
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  controller.trust();
  controller.configure("mode", "full");

  const idle = new Promise<void>((resolve) => {
    const off = controller.subscribe((ev) => {
      if (ev.type === "idle") {
        off();
        resolve();
      }
    });
  });
  assert.equal(controller.send("hold the turn").result, "sent");
  const preview = await controller.rewindPreview("anything", { scope: "conversation" });
  assert.equal(preview.ok, false);
  assert.equal(preview.code, "rewind-busy");
  provider.finish();
  await idle;
});

test("rewind scope conversation rolls back messages only and leaves files untouched", async (t) => {
  const f = makeFixture();
  t.after(() => cleanup(f));
  await runTurn(f.controller, "Add file alpha");
  await runTurn(f.controller, "Add file beta");
  const second = f.controller.snapshotOverview().snapshots.find((snap) => snap.messageN === 2);
  assert.ok(second);

  const result = await f.controller.rewind(second.id, { scope: "conversation" });
  assert.equal(result.ok, true);
  assert.equal(result.scope, "conversation");
  assert.equal(result.retracted, true);
  assert.equal(result.keptFiles, true);
  assert.deepEqual(result.restored, []);
  assert.deepEqual(result.removed, []);
  assert.equal(fs.existsSync(path.join(f.work, "a.txt")), true);
  assert.equal(fs.existsSync(path.join(f.work, "b.txt")), true, "conversation-only rewind never deletes files");
  const userMessages = f.controller.history().filter((ev) => ev.type === "user");
  assert.equal(userMessages.length, 1, "the second user message and its reply were taken back");
});

test("rewind scope both rolls back conversation and files together", async (t) => {
  const f = makeFixture();
  t.after(() => cleanup(f));
  await runTurn(f.controller, "Add file alpha");
  await runTurn(f.controller, "Add file beta");
  const second = f.controller.snapshotOverview().snapshots.find((snap) => snap.messageN === 2);
  assert.ok(second);

  const result = await f.controller.rewind(second.id, { scope: "both" });
  assert.equal(result.ok, true);
  assert.equal(result.scope, "both");
  assert.equal(result.retracted, true);
  assert.equal(fs.existsSync(path.join(f.work, "a.txt")), true);
  assert.equal(fs.existsSync(path.join(f.work, "b.txt")), false);
  assert.equal(f.controller.history().filter((ev) => ev.type === "user").length, 1);
});

test("rewind scope over HTTP: preview/rewind accept scope, validate it, and keep legacy mode", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-rewind-scope-http-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const running = await startServer({
    store: new SessionStore(home),
    mcp: false,
    provider: new WritingProvider(
      ["wrote first", "wrote second"],
      [
        { name: "write", arguments: { path: "one.txt", content: "1\n" } },
        { name: "write", arguments: { path: "two.txt", content: "2\n" } },
      ],
    ),
  });
  t.after(() => {
    running.hub.close();
    running.http.close();
    running.http.closeAllConnections?.();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  const url = new URL(running.url);
  const headers = {
    Authorization: `Bearer ${url.searchParams.get("token")}`,
    "Content-Type": "application/json",
  };
  const made = await (await fetch(`${url.origin}/api/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ cwd: work }),
  })).json() as { id: string };
  const controller = running.hub.controller(made.id);
  assert.ok(controller);
  controller.trust();
  controller.configure("mode", "full");
  await runTurn(controller, "First change");
  await runTurn(controller, "Second change");

  const snapshots = await fetch(`${url.origin}/api/sessions/${made.id}/snapshots`, { headers })
    .then((r) => r.json()) as { snapshots: { id: string; messageN?: number }[] };
  const second = snapshots.snapshots.find((snap) => snap.messageN === 2);
  assert.ok(second);

  const badScope = await fetch(`${url.origin}/api/sessions/${made.id}/rewind-preview`, {
    method: "POST", headers, body: JSON.stringify({ id: second.id, scope: "everything" }),
  });
  assert.equal(badScope.status, 400);
  assert.equal((await badScope.json() as { code: string }).code, "rewind-invalid");

  const preview = await fetch(`${url.origin}/api/sessions/${made.id}/rewind-preview`, {
    method: "POST", headers, body: JSON.stringify({ id: second.id, scope: "conversation" }),
  }).then((r) => r.json()) as {
    ok: boolean; scope: string; removed: string[];
    conversation: { removed_messages: number; removed_user_messages: number };
  };
  assert.equal(preview.ok, true);
  assert.equal(preview.scope, "conversation");
  assert.deepEqual(preview.removed, ["two.txt"]);
  assert.equal(preview.conversation.removed_user_messages, 1);

  const badRewind = await fetch(`${url.origin}/api/sessions/${made.id}/rewind`, {
    method: "POST", headers, body: JSON.stringify({ id: second.id, scope: "everything" }),
  });
  assert.equal(badRewind.status, 400);

  const rewound = await fetch(`${url.origin}/api/sessions/${made.id}/rewind`, {
    method: "POST", headers, body: JSON.stringify({ id: second.id, scope: "conversation" }),
  }).then((r) => r.json()) as { ok: boolean; keptFiles?: boolean; scope?: string };
  assert.equal(rewound.ok, true);
  assert.equal(rewound.scope, "conversation");
  assert.equal(rewound.keptFiles, true);
  assert.equal(fs.existsSync(path.join(work, "one.txt")), true);
  assert.equal(fs.existsSync(path.join(work, "two.txt")), true, "conversation scope leaves files in place");
  assert.equal(controller.history().filter((ev) => ev.type === "user").length, 1);
});
