import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController } from "../src/controller.js";
import { startServer } from "../src/server.js";
import { SessionStore, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

class IdleProvider implements Provider {
  async chat(_messages: ChatMessage[]): Promise<ModelReply> {
    return { content: "ok", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
  }
}

function makeFixture(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });
  trustFolder(cwd, home);
  const store = new SessionStore(home);
  return {
    dir,
    home,
    cwd,
    store,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

type ControllerInternals = {
  seq: number;
  asked: number;
  journal: string;
  journalLines: number;
  subagents: Map<string, {
    id: string;
    name: string;
    description: string;
    startedAt: number;
    pid: number | null;
    status: "running" | "done" | "error" | "stopped" | "interrupted";
    startEmitted: boolean;
    endEmitted: boolean;
    stopping: boolean;
  }>;
  knownSubagents: Set<string>;
  detachedSubagents: Map<string, { since: number; shown: "running" | "done" | "error" | "stopped" | "interrupted" }>;
  deferredSubagentJournal: Array<Record<string, unknown>>;
  subagentGraceUntil: number;
  subagentTimer: NodeJS.Timeout | null;
  lastBashCall: { description: string; startedAt: number; endedAt: number } | null;
  backgroundTasks: {
    list: () => Array<{ status: string }>;
  };
};

test("resetConversation refuses when a sub-agent or background task is running and returns 409 over HTTP", async () => {
  const fx = makeFixture("nexon-reset-busy-");
  const running = await startServer({ store: fx.store, provider: new IdleProvider(), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
  try {
    const rec = fx.store.create(fx.cwd);
    const controller = running.hub.controller(rec.id)!;
    const internal = controller as unknown as ControllerInternals;
    internal.seq = 4;
    internal.subagents.set("aaaaaaaaaaaa", {
      id: "aaaaaaaaaaaa",
      name: "worker",
      description: "working",
      startedAt: Date.now() / 1000,
      pid: null,
      status: "running",
      startEmitted: true,
      endEmitted: false,
      stopping: false,
    });

    const subResp = await fetch(`${url.origin}/api/sessions/${rec.id}/reset`, { method: "POST", headers });
    assert.equal(subResp.status, 409);
    const subBody = await subResp.json() as { ok: boolean; reason: string };
    assert.equal(subBody.ok, false);
    assert.equal(subBody.reason, "background_running");
    assert.equal(internal.seq, 4, "seq stays intact when refused");

    // Once the sub-agent ends, a running background task must still block reset.
    internal.subagents.get("aaaaaaaaaaaa")!.status = "done";
    internal.subagents.get("aaaaaaaaaaaa")!.endEmitted = true;
    const originalList = internal.backgroundTasks.list.bind(internal.backgroundTasks);
    internal.backgroundTasks.list = () => [{ status: "running" }];
    try {
      const taskResp = await fetch(`${url.origin}/api/sessions/${rec.id}/reset`, { method: "POST", headers });
      assert.equal(taskResp.status, 409);
      const taskBody = await taskResp.json() as { ok: boolean; reason: string };
      assert.equal(taskBody.ok, false);
      assert.equal(taskBody.reason, "background_running");
    } finally {
      internal.backgroundTasks.list = originalList;
    }
  } finally {
    running.hub.close();
    running.http.close();
    fx.cleanup();
  }
});

test("resetConversation fails cleanly without mutating state when journal cannot be truncated", async () => {
  const fx = makeFixture("nexon-reset-journal-");
  const running = await startServer({ store: fx.store, provider: new IdleProvider(), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
  try {
    const rec = fx.store.create(fx.cwd);
    const controller = running.hub.controller(rec.id)!;
    const internal = controller as unknown as ControllerInternals;
    internal.seq = 7;
    internal.asked = 2;
    internal.journalLines = 5;
    fx.store.patch(rec.id, { asked: 2, turns: 2 });
    const emitted: Array<Record<string, unknown>> = [];
    const off = controller.subscribe((ev) => emitted.push(ev));

    // Replace journal.jsonl with a directory so writeFileSync fails deterministically (EISDIR).
    fs.rmSync(internal.journal, { force: true });
    fs.mkdirSync(internal.journal, { recursive: true });

    const resp = await fetch(`${url.origin}/api/sessions/${rec.id}/reset`, { method: "POST", headers });
    assert.equal(resp.status, 500);
    const body = await resp.json() as { ok: boolean; reason: string; error: string };
    assert.equal(body.ok, false);
    assert.equal(body.reason, "journal_error");
    assert.equal(internal.seq, 7, "seq is preserved when journal truncation fails");
    assert.equal(internal.asked, 2, "asked count is preserved when journal truncation fails");
    assert.equal(internal.journalLines, 5, "journalLines is preserved when journal truncation fails");
    assert.equal(fx.store.get(rec.id)?.turns, 2, "persisted turns count is preserved on failure");
    assert.equal(emitted.filter((ev) => ev.type === "reset").length, 0, "no reset SSE event emitted on failure");
    off();
  } finally {
    running.hub.close();
    running.http.close();
    fx.cleanup();
  }
});

test("resetConversation clears sub-agent tracking, stops timer, keeps seq at 0, and emits reset SSE event", () => {
  const fx = makeFixture("nexon-reset-sse-");
  const rec = fx.store.create(fx.cwd);
  const controller = new SessionController({
    id: rec.id,
    cwd: rec.cwd,
    store: fx.store,
    provider: new IdleProvider(),
  });
  try {
    const internal = controller as unknown as ControllerInternals;
    fs.mkdirSync(path.dirname(internal.journal), { recursive: true });
    fs.writeFileSync(internal.journal, "{\"type\":\"user\",\"text\":\"hi\",\"seq\":1}\n", "utf8");
    internal.seq = 3;
    internal.asked = 1;
    internal.journalLines = 1;
    internal.subagents.set("bbbbbbbbbbbb", {
      id: "bbbbbbbbbbbb",
      name: "done-worker",
      description: "finished",
      startedAt: Date.now() / 1000,
      pid: null,
      status: "done",
      startEmitted: true,
      endEmitted: true,
      stopping: false,
    });
    internal.detachedSubagents.set("cccccccccccc", { since: Date.now(), shown: "interrupted" });
    internal.deferredSubagentJournal.push({ type: "subagent_start", id: "bbbbbbbbbbbb" });
    internal.subagentGraceUntil = Date.now() + 5_000;
    internal.lastBashCall = { description: "echo", startedAt: 1, endedAt: 2 };
    internal.subagentTimer = setInterval(() => undefined, 60_000);
    internal.subagentTimer.unref?.();
    fx.store.patch(rec.id, { asked: 1, turns: 1 });

    const emitted: Array<Record<string, unknown>> = [];
    const off = controller.subscribe((ev) => emitted.push(ev));
    const result = controller.resetConversation();
    off();

    assert.equal(result.ok, true);
    assert.equal(internal.seq, 0);
    assert.equal(internal.asked, 0);
    assert.equal(internal.journalLines, 0);
    assert.equal(internal.subagents.size, 0);
    assert.equal(internal.detachedSubagents.size, 0);
    assert.equal(internal.deferredSubagentJournal.length, 0);
    assert.equal(internal.subagentGraceUntil, 0);
    assert.equal(internal.lastBashCall, null);
    assert.equal(internal.subagentTimer, null);
    assert.ok(internal.knownSubagents.has("bbbbbbbbbbbb"), "cleared sub-agent stays known");
    assert.ok(internal.knownSubagents.has("cccccccccccc"), "cleared detached sub-agent stays known");
    assert.equal(fs.readFileSync(internal.journal, "utf8"), "", "journal is truncated and not rewritten with reset");
    assert.equal(fx.store.get(rec.id)?.turns, 0);

    const resetEvent = emitted.find((ev) => ev.type === "reset");
    assert.ok(resetEvent, "reset SSE event is broadcast");
    assert.equal(resetEvent.seq, 0, "reset SSE event aligns seq to 0");
    assert.ok(resetEvent.state && typeof resetEvent.state === "object", "reset event includes fresh state");
  } finally {
    controller.close();
    fx.cleanup();
  }
});
