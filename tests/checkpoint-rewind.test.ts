import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore } from "../src/session.js";
import { startServer } from "../src/server.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply, ToolCall } from "../src/types.js";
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
      const tc: ToolCall = { id: `call-${index + 1}`, name: tool.name, arguments: tool.arguments };
      return { content: null, toolCalls: [tc], usage };
    }
    return { content: this.replies.shift() ?? "done", toolCalls: [], usage };
  }
}

interface Fixture {
  controller: SessionController;
  store: SessionStore;
  dir: string;
  work: string;
  id: string;
}

function makeFixture(
  replies: string[],
  tools: { name: string; arguments: Record<string, unknown> }[],
): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ckpt-"));
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const record = store.create(work);
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: new WritingProvider(replies, tools),
  });
  controller.trust();
  controller.configure("mode", "full");
  return { controller, store, dir, work, id: record.id };
}

async function runTurn(f: Fixture, prompt: string): Promise<UiEvent[]> {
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
  assert.equal(f.controller.send(prompt).result, "sent");
  await idle;
  return events;
}

function cleanup(f: Fixture): void {
  f.controller.close();
  fs.rmSync(f.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

test("checkpoint overview lists newest first with message summary, previews changes, guards stale expect, and saves redo safety checkpoint", async (t) => {
  const f = makeFixture(
    ["created a.txt", "created b.txt"],
    [
      { name: "write", arguments: { path: "a.txt", content: "alpha\n" } },
      { name: "write", arguments: { path: "b.txt", content: "beta\n" } },
    ],
  );
  t.after(() => cleanup(f));

  fs.writeFileSync(path.join(f.work, "base.txt"), "initial\n");
  await runTurn(f, "Add file alpha");
  await runTurn(f, "Add file beta");

  const overview = f.controller.snapshotOverview();
  assert.equal(overview.sshRemote, false);
  assert.equal(overview.disabledReason, null);
  assert.equal(overview.snapshots.length, 2);
  assert.equal(overview.snapshots[0].messageN, 2, "newest checkpoint comes first");
  assert.equal(overview.snapshots[0].summary, "Add file beta");
  assert.equal(overview.snapshots[0].kind, "turn");
  assert.equal(overview.snapshots[0].canRetract, true);
  assert.equal(overview.snapshots[1].messageN, 1);
  assert.equal(overview.snapshots[1].summary, "Add file alpha");

  const oldest = overview.snapshots[1];
  const preview = await f.controller.rewindPreview(oldest.id);
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.restored, []);
  assert.deepEqual(preview.removed.sort(), ["a.txt", "b.txt"]);
  assert.equal(preview.changes.length, 2);

  // An unlisted file created after preview must abort with rewind-changed.
  fs.writeFileSync(path.join(f.work, "unlisted.txt"), "keep me\n");
  const refused = await f.controller.rewind(oldest.id, {
    expect: { restored: preview.restored, removed: preview.removed },
    mode: "files",
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "rewind-changed");
  assert.equal(fs.existsSync(path.join(f.work, "unlisted.txt")), true);

  // Re-preview includes unlisted.txt and allows files-only rewind with safety checkpoint + transcript notice.
  const freshPreview = await f.controller.rewindPreview(oldest.id);
  assert.equal(freshPreview.ok, true);
  assert.ok(freshPreview.removed.includes("unlisted.txt"));

  const rewound = await f.controller.rewind(oldest.id, {
    expect: { restored: freshPreview.restored, removed: freshPreview.removed },
    mode: "files",
  });
  assert.equal(rewound.ok, true);
  assert.ok(rewound.safetyId, "files-only rewind creates a redo safety checkpoint");
  assert.equal(fs.existsSync(path.join(f.work, "a.txt")), false);
  assert.equal(fs.existsSync(path.join(f.work, "b.txt")), false);
  assert.equal(fs.existsSync(path.join(f.work, "base.txt")), true);

  // Conversation history is preserved and carries a harness notice.
  const transcript = (f.controller as unknown as { agent: { transcript: { get: () => ChatMessage[] } } }).agent.transcript.get();
  assert.ok(
    transcript.some((m) => m.role === "user" && typeof m.content === "string" && m.content.includes("rewound workspace files")),
  );

  // The safety checkpoint appears at the top and lets the user redo back to before the rewind.
  const after = f.controller.snapshotOverview();
  assert.equal(after.snapshots[0].id, rewound.safetyId);
  assert.equal(after.snapshots[0].kind, "safety");

  const redoPreview = await f.controller.rewindPreview(rewound.safetyId!);
  assert.equal(redoPreview.ok, true);
  const redone = await f.controller.rewind(rewound.safetyId!, {
    expect: { restored: redoPreview.restored, removed: redoPreview.removed },
    mode: "files",
  });
  assert.equal(redone.ok, true);
  assert.equal(fs.existsSync(path.join(f.work, "a.txt")), true);
  assert.equal(fs.existsSync(path.join(f.work, "b.txt")), true);
});

test("checkpoint rewind in retract mode rolls back both files and conversation over HTTP", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ckpt-http-"));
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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

  for (const prompt of ["First change", "Second change"]) {
    const idle = new Promise<void>((resolve) => {
      const off = controller.subscribe((ev) => {
        if (ev.type === "idle") {
          off();
          resolve();
        }
      });
    });
    assert.equal(controller.send(prompt).result, "sent");
    await idle;
  }

  const snapRes = await fetch(`${url.origin}/api/sessions/${made.id}/snapshots`, { headers }).then((r) => r.json()) as {
    snapshots: { id: string; messageN?: number }[];
  };
  const second = snapRes.snapshots.find((s) => s.messageN === 2);
  assert.ok(second);

  const prevRes = await fetch(`${url.origin}/api/sessions/${made.id}/rewind-preview`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: second.id }),
  }).then((r) => r.json()) as { ok: boolean; restored: string[]; removed: string[] };
  assert.equal(prevRes.ok, true);
  assert.deepEqual(prevRes.removed, ["two.txt"]);

  // Invalid mode or malformed expect is rejected 400.
  const badRes = await fetch(`${url.origin}/api/sessions/${made.id}/rewind`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: second.id, mode: "invalid" }),
  });
  assert.equal(badRes.status, 400);

  const execRes = await fetch(`${url.origin}/api/sessions/${made.id}/rewind`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: second.id,
      expect: { restored: prevRes.restored, removed: prevRes.removed },
      mode: "retract",
    }),
  }).then((r) => r.json()) as { ok: boolean; retracted?: boolean; removed: string[] };
  assert.equal(execRes.ok, true);
  assert.equal(execRes.retracted, true);
  assert.equal(fs.existsSync(path.join(work, "one.txt")), true);
  assert.equal(fs.existsSync(path.join(work, "two.txt")), false);

  const userMessages = controller.history().filter((ev) => ev.type === "user");
  assert.equal(userMessages.length, 1, "second user message and reply were retracted with the checkpoint");
});
