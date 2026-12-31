import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { storedApprovalGrants, approvalGrantsFile } from "../src/approval-grants.js";
import { startServer } from "../src/server.js";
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

function setup(prefix: string, command: string, options: { trusted?: boolean; mode?: string; home?: string; work?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  const home = options.home ?? path.join(dir, "home");
  const work = options.work ?? path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  if (options.trusted !== false) trustFolder(work, home);
  const store = new SessionStore(home);
  const record = store.create(work);
  store.patch(record.id, { mode: options.mode ?? "confirm" });
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: providerFor(command),
  });
  const events: UiEvent[] = [];
  const unsubscribe = controller.subscribe((event) => events.push(event));
  const asks = () => events.filter((event) => event.type === "approval_request");
  const idles = () => events.filter((event) => event.type === "idle").length;
  return { dir, home, work, controller, events, asks, idles, unsubscribe };
}

test("controller: allow-session remembers the operation for the rest of the session but not across controllers", async () => {
  const command = "mkdir -p session-dir";
  const first = setup("grant-session", command);
  try {
    first.controller.send("go");
    await waitFor(() => first.asks().length === 1, "the first card");
    const card = first.asks()[0] as UiEvent;
    assert.equal(card.allowSession, true, "the card offers a session grant for a plain confirm");
    assert.equal(card.allowAlways, true, "and a standing grant");
    assert.equal(card.action, "execute");
    assert.equal(card.target.kind, "command");
    assert.deepEqual(card.capabilities, ["runs-commands"]);
    first.controller.approve(String(card.id), "session");
    await waitFor(() => first.idles() >= 1, "the first turn");
    assert.equal(first.controller.activeSessionGrants().length, 1);

    first.controller.send("go");
    await waitFor(() => first.idles() >= 2, "the second turn");
    assert.equal(first.asks().length, 1, "the session grant answered the second call");
    assert.equal(storedApprovalGrants(first.home).grants.length, 0, "a session grant is not written to disk");

    // A new controller for the same session has no in-memory session grant; the in-memory
    // ApprovalLedger is also empty, so it asks again.
    const second = new SessionController({
      id: first.controller.id,
      cwd: first.work,
      store: new SessionStore(first.home),
      provider: providerFor(command),
    });
    const events: UiEvent[] = [];
    const off = second.subscribe((event) => events.push(event));
    try {
      second.send("go");
      await waitFor(() => events.filter((event) => event.type === "approval_request").length >= 1, "the reopened card");
      assert.equal(events.filter((event) => event.type === "approval_request").length, 1, "a session grant does not survive the controller");
      second.approve(String(events.find((event) => event.type === "approval_request")?.id), false);
      await waitFor(() => events.filter((event) => event.type === "idle").length >= 1, "the reopened turn");
    } finally {
      off();
      second.close();
    }
  } finally {
    first.unsubscribe();
    first.controller.close();
    fs.rmSync(first.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("controller: allow-always persists across controllers and revoking it asks again", async () => {
  const command = "mkdir -p always-dir";
  const first = setup("grant-always", command);
  try {
    first.controller.send("go");
    await waitFor(() => first.asks().length === 1, "the first card");
    first.controller.approve(String((first.asks()[0] as UiEvent).id), "always");
    await waitFor(() => first.idles() >= 1, "the first turn");
    const stored = storedApprovalGrants(first.home).grants;
    assert.equal(stored.length, 1, "the standing grant was written");
    assert.equal(stored[0].scope, "always");
    assert.equal(stored[0].tool, "bash");

    // A new controller in a new process reads the same home: the unchanged command needs no card.
    const second = new SessionController({
      id: first.controller.id,
      cwd: first.work,
      store: new SessionStore(first.home),
      provider: providerFor(command),
    });
    const secondEvents: UiEvent[] = [];
    const offSecond = second.subscribe((event) => secondEvents.push(event));
    try {
      second.send("go");
      await waitFor(() => secondEvents.filter((event) => event.type === "idle").length >= 1, "the second controller's turn");
      assert.equal(secondEvents.filter((event) => event.type === "approval_request").length, 0, "the standing grant answered it");
    } finally {
      offSecond();
      second.close();
    }

    // Revoke and open a third controller: it must ask again.
    fs.rmSync(approvalGrantsFile(first.home), { force: true });
    const third = new SessionController({
      id: first.controller.id,
      cwd: first.work,
      store: new SessionStore(first.home),
      provider: providerFor(command),
    });
    const thirdEvents: UiEvent[] = [];
    const offThird = third.subscribe((event) => thirdEvents.push(event));
    try {
      third.send("go");
      await waitFor(() => thirdEvents.filter((event) => event.type === "approval_request").length >= 1, "the card after revocation");
      third.approve(String(thirdEvents.find((event) => event.type === "approval_request")?.id), false);
      await waitFor(() => thirdEvents.filter((event) => event.type === "idle").length >= 1, "the refused turn");
    } finally {
      offThird();
      third.close();
    }
  } finally {
    first.unsubscribe();
    first.controller.close();
    fs.rmSync(first.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("controller: a changed target turns a standing grant stale and takes it off the list", async () => {
  const command = "mkdir -p changed-dir";
  const first = setup("grant-stale", command);
  try {
    first.controller.send("go");
    await waitFor(() => first.asks().length === 1, "the first card");
    first.controller.approve(String((first.asks()[0] as UiEvent).id), "always");
    await waitFor(() => first.idles() >= 1, "the first turn");
    assert.equal(storedApprovalGrants(first.home).grants.length, 1);

    fs.writeFileSync(path.join(first.work, "changed-dir", "x.txt"), "changed\n");
    const second = new SessionController({
      id: first.controller.id,
      cwd: first.work,
      store: new SessionStore(first.home),
      provider: providerFor(command),
    });
    const events: UiEvent[] = [];
    const off = second.subscribe((event) => events.push(event));
    try {
      second.send("go");
      await waitFor(() => events.filter((event) => event.type === "approval_request").length >= 1, "the stale card");
      const card = events.find((event) => event.type === "approval_request") as UiEvent;
      assert.equal(card.stale, true, "the card says the earlier grant no longer applies");
      assert.equal(storedApprovalGrants(first.home).grants.length, 0, "the stale grant was dropped");
      second.approve(String(card.id), false);
      await waitFor(() => events.filter((event) => event.type === "idle").length >= 1, "the refused turn");
    } finally {
      off();
      second.close();
    }
  } finally {
    first.unsubscribe();
    first.controller.close();
    fs.rmSync(first.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("controller: always_ask still wins over a standing grant, and a network read offers no grant range", async () => {
  const command = "mkdir -p ask-dir";
  const first = setup("grant-priority", command);
  try {
    first.controller.send("go");
    await waitFor(() => first.asks().length === 1, "the first card");
    first.controller.approve(String((first.asks()[0] as UiEvent).id), "always");
    await waitFor(() => first.idles() >= 1, "the first turn");
    assert.equal(storedApprovalGrants(first.home).grants.length, 1);

    // The person turns the tool policy to always_ask: a standing grant is only an answer to the
    // mode's ordinary ask, so the policy decides and a new card appears.
    fs.writeFileSync(
      path.join(first.home, "settings.json"),
      JSON.stringify({ schemaVersion: 1, tool_policies: { bash: "always_ask" } }, null, 1),
    );
    const second = new SessionController({
      id: first.controller.id,
      cwd: first.work,
      store: new SessionStore(first.home),
      provider: providerFor(command),
    });
    const events: UiEvent[] = [];
    const off = second.subscribe((event) => events.push(event));
    try {
      second.send("go");
      await waitFor(() => events.filter((event) => event.type === "approval_request").length >= 1, "the always-ask card");
      second.approve(String(events.find((event) => event.type === "approval_request")?.id), false);
      await waitFor(() => events.filter((event) => event.type === "idle").length >= 1, "the refused turn");
    } finally {
      off();
      second.close();
    }
  } finally {
    first.unsubscribe();
    first.controller.close();
    fs.rmSync(first.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("controller: a network command's card offers no session or standing range", async () => {
  const first = setup("grant-network", 'fetch {"url":"https://example.invalid/data"}');
  try {
    first.controller.send("go");
    await waitFor(() => first.asks().length === 1, "the network card");
    const card = first.asks()[0] as UiEvent;
    assert.equal(card.reason, "network");
    assert.equal(card.allowSession, false);
    assert.equal(card.allowAlways, false);
    first.controller.approve(String(card.id), false);
    await waitFor(() => first.idles() >= 1, "the refused turn");
  } finally {
    first.unsubscribe();
    first.controller.close();
    fs.rmSync(first.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("controller: a standing write grant covers only unchanged replacement text and asks again for new text", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-grant-write-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  trustFolder(work, home);
  const store = new SessionStore(home);
  const record = store.create(work);
  store.patch(record.id, { mode: "confirm" });
  let content = "v1";
  let wrote = false;
  let call = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const joined = messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""))).join("\n");
      if (joined.includes("Give this conversation a short name.")) return { content: "", toolCalls: [], usage };
      if (joined.includes("You are deciding what to keep in your own memory")) return { content: "", toolCalls: [], usage };
      if (wrote) return { content: "done", toolCalls: [], usage };
      wrote = true;
      call += 1;
      return {
        content: "writing",
        toolCalls: [{ id: `call_${call}`, name: "write", arguments: { path: "out.txt", content: `${content}\n` } }],
        usage,
      };
    },
  };
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  const events: UiEvent[] = [];
  const off = controller.subscribe((event) => events.push(event));
  const asks = () => events.filter((event) => event.type === "approval_request");
  const idles = () => events.filter((event) => event.type === "idle").length;
  try {
    controller.send("v1");
    await waitFor(() => asks().length === 1, "the first write card");
    assert.equal(uploadCard(asks()[0] as UiEvent).allowAlways, true);
    controller.approve(String((asks()[0] as UiEvent).id), "always");
    await waitFor(() => idles() >= 1, "the first write turn");
    assert.equal(fs.readFileSync(path.join(work, "out.txt"), "utf8"), "v1\n");

    wrote = false;
    controller.send("v1 again");
    await waitFor(() => idles() >= 2, "the second write turn");
    assert.equal(asks().length, 1, "the same write with the same text is answered by the standing grant");
    assert.equal(fs.readFileSync(path.join(work, "out.txt"), "utf8"), "v1\n");

    content = "v2"; wrote = false;
    controller.send("v2");
    await waitFor(() => asks().length === 2, "the new-text write card");
    assert.equal(fs.readFileSync(path.join(work, "out.txt"), "utf8"), "v1\n", "the new text was not written before approval");
    controller.approve(String((asks()[1] as UiEvent).id), "always");
    await waitFor(() => idles() >= 3, "the third write turn");
    assert.equal(fs.readFileSync(path.join(work, "out.txt"), "utf8"), "v2\n");
    assert.equal(storedApprovalGrants(home).grants.length, 2, "the first and second text each kept their own key");
  } finally {
    off();
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("server: approval grants API lists and revokes session grants, and redacts every list", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-grant-api-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  trustFolder(work, home);
  const store = new SessionStore(home);
  const command = "mkdir -p api-dir";
  const running = await startServer({ store, cwd: work, mcp: false, provider: providerFor(command) });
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
    const record = store.create(work);
    store.patch(record.id, { mode: "confirm" });
    const controller = running.hub.controller(record.id);
    const events: UiEvent[] = [];
    const off = controller.subscribe((event) => events.push(event));
    const asks = () => events.filter((event) => event.type === "approval_request");
    const idles = () => events.filter((event) => event.type === "idle").length;
    try {
      controller.send("go");
      await waitFor(() => asks().length === 1, "the session-grant card");
      controller.approve(String((asks()[0] as UiEvent).id), "session");
      await waitFor(() => idles() >= 1, "the granted turn");
      assert.equal(controller.activeSessionGrants().length, 1);

      const listed = await call("GET", "/api/approval/grants");
      assert.equal(listed.status, 200);
      const sessionRows = listed.body.session_grants as Array<{ session_id: string; grant: { id: string; label: string } }>;
      assert.equal(sessionRows.length, 1);
      assert.equal(sessionRows[0].session_id, record.id);
      const grantId = sessionRows[0].grant.id;

      const revoked = await call("POST", "/api/approval/grants/revoke", { session_id: record.id, id: grantId });
      assert.equal(revoked.status, 200);
      assert.equal(revoked.body.removed, 1);
      assert.equal((revoked.body.session_grants as unknown[]).length, 0);
      assert.equal(controller.activeSessionGrants().length, 0);

      controller.send("go");
      await waitFor(() => asks().length === 2, "the card after session revocation");
      controller.approve(String((asks()[1] as UiEvent).id), false);
      await waitFor(() => idles() >= 2, "the refused turn");
    } finally {
      off();
    }

    // A label with a credential and a malformed file must never come back as stored: both the
    // list and the single-entry revoke respond with redacted labels and a stable error code.
    const secretLabel = "Run a command — token=sk-test-1234567890abcdef";
    fs.writeFileSync(approvalGrantsFile(home), JSON.stringify({
      version: 1,
      grants: [
        {
          id: "grant-secret", tool: "bash", label: secretLabel, grantKey: "bash:abc12345",
          scope: "always", fingerprint: "abcdef0123456789", cwd: work,
          createdAt: 1000, expiresAt: null,
        },
        {
          id: "grant-other", tool: "bash", label: "other", grantKey: "bash:def12345",
          scope: "always", fingerprint: "abcdef0123456789", cwd: work,
          createdAt: 1001, expiresAt: null,
        },
      ],
    }), "utf8");
    const single = await call("POST", "/api/approval/grants/revoke", { id: "grant-other" });
    assert.equal(single.status, 200);
    const remaining = single.body.grants as Array<{ id: string; label: string }>;
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, "grant-secret");
    assert.doesNotMatch(remaining[0].label, /sk-test/, "the revoke response must not echo the stored secret");
    assert.match(remaining[0].label, /redacted/i);

    fs.writeFileSync(approvalGrantsFile(home), "{ not json", "utf8");
    const broken = await call("POST", "/api/approval/grants/revoke", { id: "grant-secret" });
    assert.equal(broken.status, 200);
    assert.equal(broken.body.error, "The always-allowed list could not be read.");
    assert.doesNotMatch(String(broken.body.error), /approval-grants|Users|\\\\/i, "the error must not carry a file path");
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function uploadCard(card: UiEvent): { allowAlways: boolean; allowSession: boolean } {
  return { allowAlways: card.allowAlways === true, allowSession: card.allowSession === true };
}

