import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { BRANCH_SUMMARY_FILE, HANDOFF_SUMMARY_PREFIX, SUM_PREFIX } from "../src/compact.js";
import { handoffTranscriptLines } from "../src/handoff.js";
import type { Provider } from "../src/provider.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { startServer } from "../src/server.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

function temp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function usage(): ModelReply["usage"] {
  return { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 };
}

const HANDOFF_PREFIX = "Summarize this conversation so a new conversation can continue";
const EXTRACTION_PREFIX = "You are deciding what to keep";

/** Answers the handoff brief, ordinary turns, naming and memory extraction with fixed replies. */
class HandoffProvider implements Provider {
  seen: ChatMessage[][] = [];
  failHandoff = false;
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.seen.push(messages);
    const text = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    if (text.startsWith(HANDOFF_PREFIX)) {
      if (this.failHandoff) throw new Error("upstream unavailable");
      return { content: "## Goal\nBuild the widget.\n## Next Steps\n- finish the tests", toolCalls: [], usage: usage() };
    }
    if (text.startsWith(EXTRACTION_PREFIX)) {
      return { content: JSON.stringify({ save: [], remove: [] }), toolCalls: [], usage: usage() };
    }
    if (text.includes("Give this conversation a short name.")) {
      return { content: "Widget work", toolCalls: [], usage: usage() };
    }
    return { content: "Working on the widget.", toolCalls: [], usage: usage() };
  }
}

async function until(check: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function readyTurn(
  running: Awaited<ReturnType<typeof startServer>>,
  headers: Record<string, string>,
  cwd: string | null,
  text: string,
): Promise<string> {
  const origin = new URL(running.url).origin;
  const created = await (await fetch(`${origin}/api/sessions`, {
    method: "POST", headers, body: JSON.stringify(cwd === null ? { no_project: true } : { cwd }),
  })).json() as { id: string };
  const sent = await fetch(`${origin}/api/sessions/${created.id}/message`, {
    method: "POST", headers, body: JSON.stringify({ text, mode: "queue" }),
  });
  assert.equal(sent.status, 200);
  await until(() => {
    const controller = running.hub.controller(created.id);
    return controller !== null && !running.hub.isBusy(created.id)
      && controller.agent.transcript.get().some((item) => item.role === "assistant");
  }, "the source turn to finish");
  return created.id;
}

test("handoff transcript lines keep the person's words and earlier summaries but drop status and media", () => {
  const lines = handoffTranscriptLines([
    { role: "system", content: "system prompt" },
    { role: "user", content: "[nexon] turn 1 · ctx 10 tokens" },
    { role: "user", content: "Build the widget with tests" },
    { role: "assistant", content: "I read the files.", tool_calls: [{ id: "1", name: "read_file", arguments: { path: "a.ts" } }] },
    { role: "tool", tool_call_id: "1", content: "secret sk-abcdefghijklmnopqrstuvwxyz" },
    { role: "user", content: "[nexon] earlier conversation (compacted):\nOld decision: keep the API." },
    { role: "user", content: `${SUM_PREFIX}1. Goal\nKeep the current summary format too.` },
    { role: "user", content: "Finish the tests" },
  ]);
  assert.ok(lines.some((line) => line.includes("Keep the current summary format too.")), "the current fold summary is carried");
  assert.ok(lines.some((line) => line.includes("Build the widget with tests")));
  assert.ok(lines.some((line) => line.includes("called read_file")));
  assert.ok(lines.some((line) => line.includes("Old decision: keep the API.")));
  assert.ok(lines.some((line) => line.includes("Finish the tests")));
  assert.equal(lines.some((line) => line.includes("turn 1 · ctx")), false, "status lines are dropped");
  assert.equal(lines.some((line) => line.includes("sk-abcdefghijklmnopqrstuvwxyz")), false, "secrets are redacted");
});

test("handoff API: one call writes a brief, creates a new conversation in the same workspace and starts it", async () => {
  const root = temp("nexon-handoff-");
  const home = path.join(root, "home");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });
  trustFolder(cwd, home);
  const provider = new HandoffProvider();
  const running = await startServer({ store: new SessionStore(home), provider, mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const sourceId = await readyTurn(running, headers, cwd, "Build the widget with tests");
    const source = running.hub.controller(sourceId)!;
    const beforeTranscript = source.agent.transcript.get().length;
    const beforeTitle = running.hub.store.get(sourceId)?.title;
    const beforeCount = running.hub.store.list().length;

    const response = await fetch(`${url.origin}/api/sessions/${sourceId}/handoff`, {
      method: "POST", headers, body: JSON.stringify({ instruction: "Finish the remaining tests", operationId: "op-1" }),
    });
    assert.equal(response.status, 200);
    const made = await response.json() as { id: string; cwd: string };
    assert.notEqual(made.id, sourceId);
    assert.equal(made.cwd, cwd);
    assert.equal(running.hub.store.list().length, beforeCount + 1, "exactly one new conversation is created");

    // The old conversation is untouched: same transcript, same title, no extra user message.
    assert.equal(source.agent.transcript.get().length, beforeTranscript);
    assert.equal(running.hub.store.get(sourceId)?.title, beforeTitle);

    const record = running.hub.store.get(made.id)!;
    assert.equal(record.project, cwd);
    assert.equal(record.title, `(continued) ${beforeTitle}`, "the new conversation keeps the topic name and marks the continuation at its start");
    assert.equal(record.titleNamed, true);
    const stored = JSON.parse(fs.readFileSync(path.join(running.hub.store.dir(made.id), BRANCH_SUMMARY_FILE), "utf8")) as {
      reason: string; source: string; summary: string;
    };
    assert.equal(stored.reason, "handoff");
    assert.equal(stored.source, sourceId);
    assert.match(stored.summary, /Build the widget/);

    // The brief prompt read the old conversation; the new conversation's first turn carries the
    // handoff background and the person's added instruction.
    const brief = provider.seen.find((messages) => messages.some((m) => typeof m.content === "string" && m.content.startsWith(HANDOFF_PREFIX)));
    assert.ok(brief);
    assert.ok(brief.some((m) => typeof m.content === "string" && m.content.includes("Build the widget with tests")));
    await until(() => provider.seen.some((messages) => messages.some((m) =>
      typeof m.content === "string" && m.content.includes(HANDOFF_SUMMARY_PREFIX) && m.content.includes("finish the tests"))),
    "the new conversation's first request to carry the handoff background");
    await until(() => !running.hub.isBusy(made.id), "the new conversation's first turn to finish");

    // Retrying with the same operation id returns the same conversation instead of creating another.
    const retry = await fetch(`${url.origin}/api/sessions/${sourceId}/handoff`, {
      method: "POST", headers, body: JSON.stringify({ instruction: "Finish the remaining tests", operationId: "op-1" }),
    });
    assert.equal(retry.status, 200);
    assert.equal((await retry.json() as { id: string }).id, made.id);

    // A conversation with no history has nothing to hand off.
    const blank = await (await fetch(`${url.origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd }),
    })).json() as { id: string };
    const empty = await fetch(`${url.origin}/api/sessions/${blank.id}/handoff`, {
      method: "POST", headers, body: JSON.stringify({}),
    });
    assert.equal(empty.status, 400);

    // A second handoff carries the first brief's background into its own brief instead of
    // starting from the empty history of the new conversation.
    const second = await fetch(`${url.origin}/api/sessions/${made.id}/handoff`, {
      method: "POST", headers, body: JSON.stringify({}),
    });
    assert.equal(second.status, 200);
    const secondBrief = provider.seen
      .filter((messages) => messages.some((m) => typeof m.content === "string" && m.content.startsWith(HANDOFF_PREFIX)))
      .pop();
    const secondPrompt = (secondBrief ?? []).map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    assert.match(secondPrompt, /\[earlier handoff summary\]/);
    assert.match(secondPrompt, /Build the widget/, "the previous brief is read again");

    // Discarding a conversation that never started removes its folder without sending it to trash.
    const stray = running.hub.store.create(cwd, cwd);
    const strayDir = running.hub.store.dir(stray.id);
    assert.equal(fs.existsSync(strayDir), true);
    running.hub.discardSession(stray.id);
    assert.equal(fs.existsSync(strayDir), false, "the failed target is removed outright");
    assert.equal(running.hub.store.listTrash().some((row) => row.id === stray.id), false, "nothing lands in the trash");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("handoff API: special conversations are refused and a failed brief leaves no new conversation", async () => {
  const root = temp("nexon-handoff-fail-");
  const home = path.join(root, "home");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });
  trustFolder(cwd, home);
  const provider = new HandoffProvider();
  const running = await startServer({ store: new SessionStore(home), provider, mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const sourceId = await readyTurn(running, headers, cwd, "Build the widget");
    const before = running.hub.store.list().length;

    provider.failHandoff = true;
    const failed = await fetch(`${url.origin}/api/sessions/${sourceId}/handoff`, {
      method: "POST", headers, body: JSON.stringify({}),
    });
    assert.equal(failed.status, 502);
    assert.equal(running.hub.store.list().length, before, "a failed brief creates no conversation");
    provider.failHandoff = false;

    // The assistant is not a project conversation.
    const assistantId = running.hub.assistant().id;
    const assistant = await fetch(`${url.origin}/api/sessions/${assistantId}/handoff`, {
      method: "POST", headers, body: JSON.stringify({}),
    });
    assert.equal(assistant.status, 400);

    // A standalone no-project conversation hands off into the same scratch workspace, and the
    // page's language decides the default continuation line when no instruction was written.
    const scratchId = await readyTurn(running, headers, null, "Scratch task");
    const scratchSource = running.hub.store.get(scratchId)!;
    const scratchHandoff = await fetch(`${url.origin}/api/sessions/${scratchId}/handoff`, {
      method: "POST", headers, body: JSON.stringify({ language: "zh-CN" }),
    });
    assert.equal(scratchHandoff.status, 200);
    const scratchMade = await scratchHandoff.json() as { id: string };
    const scratchNew = running.hub.store.get(scratchMade.id)!;
    assert.equal(scratchNew.project, null);
    assert.equal(scratchNew.cwd, scratchSource.cwd, "the scratch workspace is reused");
    await until(() => provider.seen.some((messages) => {
      const text = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      return text.includes(HANDOFF_SUMMARY_PREFIX) && text.includes("请从上一会话的进度继续。");
    }), "the scratch handoff to start in the page's language");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
