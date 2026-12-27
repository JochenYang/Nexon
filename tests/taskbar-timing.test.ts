import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebHub } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import { attentionCounts, emptyLedger, forget, markFinished, settleLedger } from "../desktop/renderer/src/lib/taskbar-badge.js";

test("a busy snapshot after turn_end cannot erase or recreate a seen result", () => {
  const finishing = [{ id: "a", busy: true, turn_outcome: "error" as const }];
  const ended = markFinished(emptyLedger(), "a", "error");
  const ledger = settleLedger(ended, finishing, null);
  assert.deepEqual(ledger, ended);
  const seen = settleLedger(forget(ledger, "a"), finishing, "a");
  assert.deepEqual(settleLedger(seen, [{ id: "a", busy: false }], null), emptyLedger());
  assert.equal(attentionCounts(settleLedger(ledger, [{ id: "a", busy: true }], null), []).error, 0);
});

test("a short turn publishes only attention facts before idle, even without an open session stream", { timeout: 15000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-badge-"));
  const cwd = fs.mkdtempSync(path.join(root, "project-"));
  const store = new SessionStore(path.join(root, "home"));
  const hub = new WebHub({ store, cwd, userHome: root, provider: { async chat(messages) {
    const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };
    if (!messages.some((message) => message.role === "tool")) {
      return { content: "", toolCalls: [{ id: "pick", name: "ask", arguments: {
        questions: [{ id: "style", question: "Choose", options: [{ label: "A" }, { label: "B" }] }],
      } }], usage };
    }
    return { content: "finished", toolCalls: [], usage };
  } } });
  t.after(async () => { await hub.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { id } = hub.create(cwd);
  store.patch(id, { mode: "confirm" });
  const controller = hub.controller(id);
  const events: unknown[] = [];
  hub.subscribeGlobal((event) => events.push(event));
  let finishing: ReturnType<WebHub["row"]> | undefined;
  const idle = new Promise<void>((resolve) => controller.subscribe((ev) => {
    if (ev.type === "ask_request") controller.answerAsk(String(ev.id), [], true);
    if (ev.type === "turn_end") finishing = hub.row(store.get(id)!);
    if (ev.type === "idle") resolve();
  }));
  controller.send("hello", "queue");
  await idle;
  assert.deepEqual(events, [
    { type: "session_attention", id, busy: true, pending_approvals: 0 },
    { type: "session_attention", id, busy: true, pending_approvals: 1 },
    { type: "session_attention", id, busy: true, pending_approvals: 0 },
    { type: "session_attention", id, busy: true, pending_approvals: 0, turn_outcome: "done" },
  ]);
  assert.equal(finishing?.busy, true);
  assert.equal(finishing?.turn_outcome, "done");

  // A standalone approval must never announce the previous reply a second time.
  events.length = 0;
  controller.subscribe((ev) => {
    if (ev.type === "approval_request") controller.approve(String(ev.id), false);
  });
  await controller.shell("mkdir -p target-dir");
  assert.deepEqual(events, [
    { type: "session_attention", id, busy: false, pending_approvals: 1 },
    { type: "session_attention", id, busy: false, pending_approvals: 0 },
  ]);
});
