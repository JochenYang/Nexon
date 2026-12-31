import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { storedApprovalGrants } from "../src/approval-grants.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

const usage = { promptTokens: 8, completionTokens: 4, cachedPromptTokens: 0 };

/** Calls the one bash command on every user turn, then answers once its result is back. */
function providerFor(command: string): Provider {
  return {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
      const answered = lastAssistant
        ? messages.slice(messages.indexOf(lastAssistant) + 1).some((m) => m.role === "tool")
        : false;
      if (answered) return { content: "done", toolCalls: [], usage };
      return {
        content: "running",
        toolCalls: [{ id: "call_1", name: "bash", arguments: { command, description: "the command under test" } }],
        usage,
      };
    },
  };
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  // Generous deadline: a full parallel test run can slow a scripted turn past 10s.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("controller: an approval is reused on unchanged content and goes stale after a change", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-approval-reuse-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(path.join(work, "target-dir"), { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  store.patch(record.id, { mode: "confirm" });
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: providerFor("mkdir -p target-dir"),
  });
  const events: UiEvent[] = [];
  const unsubscribe = controller.subscribe((event) => events.push(event));
  try {
    const asks = () => events.filter((event) => event.type === "approval_request");
    const idles = () => events.filter((event) => event.type === "idle").length;

    // First turn: a change in confirm mode asks, and the session answer is remembered.
    controller.send("go");
    await waitFor(() => asks().length === 1, "the first approval card");
    const first = asks()[0] as UiEvent;
    assert.equal(first.stale, undefined, "a first question carries no stale flag");
    assert.equal(first.reason, "confirm");
    controller.approve(String(first.id), "session");
    await waitFor(() => idles() >= 1, "the first turn to end");

    // Second turn, same command, nothing changed: the grant answers it, so no second card.
    controller.send("go");
    await waitFor(() => idles() >= 2, "the second turn to end");
    assert.equal(asks().length, 1, "unchanged content must not ask again");
    assert.equal(controller.state().busy, false);

    // Third turn: a file inside the rule's scope changed, so the old grant no longer stands.
    fs.writeFileSync(path.join(work, "target-dir", "changed.txt"), "changed\n");
    controller.send("go");
    await waitFor(() => asks().length === 2, "the stale approval card");
    const second = asks()[1] as UiEvent;
    assert.equal(second.stale, true, "the page is told the earlier approval went stale");
    assert.equal(second.reason, "confirm");
    assert.equal(second.mode, "confirm");
    assert.ok(second.id);
    controller.approve(String(second.id), false);
    await waitFor(() => idles() >= 3, "the third turn to end");
  } finally {
    unsubscribe();
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("controller: a failed tool does not keep the grant it was answered with", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-approval-failed-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  store.patch(record.id, { mode: "confirm" });
  // The command writes, then exits non-zero: a failed tool can still have changed the folder, so
  // the grant it was answered with must not be committed.
  const target = path.join(work, "target-dir");
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: providerFor(`mkdir -p "${target}"; exit 1`),
  });
  const events: UiEvent[] = [];
  const unsubscribe = controller.subscribe((event) => events.push(event));
  try {
    const asks = () => events.filter((event) => event.type === "approval_request");
    const idles = () => events.filter((event) => event.type === "idle").length;

    controller.send("go");
    await waitFor(() => asks().length === 1, "the first approval card");
    controller.approve(String((asks()[0] as UiEvent).id), "session");
    await waitFor(() => idles() >= 1, "the failed turn to end");
    assert.equal(fs.existsSync(path.join(work, "target-dir")), true, "the failed command still wrote");
    assert.equal(controller.activeSessionGrants().length, 0, "a failed call commits no session grant");
    assert.equal(storedApprovalGrants(home).grants.length, 0, "a failed call writes no standing grant");

    controller.send("go");
    await waitFor(() => asks().length === 2, "the second card");
    assert.equal((asks()[1] as UiEvent).stale, undefined, "nothing stale was stored for the failed call");
    controller.approve(String((asks()[1] as UiEvent).id), false);
    await waitFor(() => idles() >= 2, "the second turn to end");
  } finally {
    unsubscribe();
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("controller: a target the shell resolves is asked about every time", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-approval-unverifiable-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  store.patch(record.id, { mode: "confirm" });
  // Process substitution produces paths this process never sees, so no grant may be stored.
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: providerFor("diff <(echo a) <(echo b)"),
  });
  const events: UiEvent[] = [];
  const unsubscribe = controller.subscribe((event) => events.push(event));
  try {
    const asks = () => events.filter((event) => event.type === "approval_request");
    const idles = () => events.filter((event) => event.type === "idle").length;

    controller.send("go");
    await waitFor(() => asks().length === 1, "the first approval card");
    controller.approve(String((asks()[0] as UiEvent).id), true);
    await waitFor(() => idles() >= 1, "the first turn to end");

    controller.send("go");
    await waitFor(() => asks().length === 2, "the second attempt must ask again");
    controller.approve(String((asks()[1] as UiEvent).id), false);
    await waitFor(() => idles() >= 2, "the second turn to end");
  } finally {
    unsubscribe();
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("controller: allow once answers exactly one call and asks again next time", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-approval-once-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  store.patch(record.id, { mode: "confirm" });
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: providerFor("mkdir -p once-dir"),
  });
  const events: UiEvent[] = [];
  const unsubscribe = controller.subscribe((event) => events.push(event));
  try {
    const asks = () => events.filter((event) => event.type === "approval_request");
    const idles = () => events.filter((event) => event.type === "idle").length;

    controller.send("go");
    await waitFor(() => asks().length === 1, "the first card");
    controller.approve(String((asks()[0] as UiEvent).id), true);
    await waitFor(() => idles() >= 1, "the first turn");
    assert.equal(controller.activeSessionGrants().length, 0, "allow once stores no session grant");
    assert.equal(fs.existsSync(path.join(home, "approval-grants.json")), false, "allow once writes no standing grant");

    controller.send("go");
    await waitFor(() => asks().length === 2, "the second card");
    assert.equal((asks()[1] as UiEvent).stale, undefined, "allow once leaves no stale grant behind");
    controller.approve(String((asks()[1] as UiEvent).id), false);
    await waitFor(() => idles() >= 2, "the second turn");
  } finally {
    unsubscribe();
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("controller: a broad read's answer is not remembered at all", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-approval-broad-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  store.patch(record.id, { mode: "confirm" });
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: providerFor("rg -n TODO"),
  });
  const events: UiEvent[] = [];
  const unsubscribe = controller.subscribe((event) => events.push(event));
  try {
    controller.send("go");
    await waitFor(() => events.some((event) => event.type === "approval_request"), "the broad-read card");
    const card = events.find((event) => event.type === "approval_request") as UiEvent;
    assert.equal(card.reason, "broad");
    controller.approve(String(card.id), true);
    await waitFor(() => events.some((event) => event.type === "idle"), "the turn to end");
    // Broad reads can never be answered from a grant, so the answer must not even be fingerprinted.
    const ledger = (controller as unknown as { approvalLedger: { size: number } }).approvalLedger;
    assert.equal(ledger.size, 0, "a broad read is not stored as a standing grant");
  } finally {
    unsubscribe();
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
