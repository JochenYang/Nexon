import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

const usage = { promptTokens: 1, completionTokens: 1 };

test("the compact route folds the transcript without a model call, and refuses a running session", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-compact-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
  let blocking = false;
  let release: (() => void) | null = null;
  const provider: Provider = {
    async chat(_messages: ChatMessage[]): Promise<ModelReply> {
      if (blocking) await new Promise<void>((resolve) => { release = resolve; });
      return { content: "ok", toolCalls: [], usage };
    },
  };
  const running = await startServer({ store: new SessionStore(home), provider });
  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd: project }),
    })).json() as { id: string };
    const id = made.id;
    const trusted = await fetch(`${origin}/api/sessions/${id}/trust`, { method: "POST", headers, body: "{}" });
    assert.equal(trusted.status, 200);
    const controller = running.hub.controller(id);
    assert.ok(controller, "the hub opened the session");

    // Build the conversation without the HTTP turn queue: the route is what is under test.
    for (let index = 0; index < 10; index += 1) {
      await controller.agent.send(`message ${index}`);
    }

    const transcriptPath = path.join(home, "sessions", id, "transcript.json");
    const before = JSON.parse(fs.readFileSync(transcriptPath, "utf8")) as Array<Record<string, unknown>>;
    const beforeHistory = controller.history();

    const compact = await fetch(`${origin}/api/sessions/${id}/compact`, {
      method: "POST", headers, body: "{}",
    });
    assert.equal(compact.status, 200);
    const result = await compact.json() as { removed: number; summaryChars: number; tokens: number };
    assert.ok(result.removed > 0, "older items were folded");
    assert.ok(result.summaryChars > 0);
    assert.ok(result.tokens >= 0);

    const after = JSON.parse(fs.readFileSync(transcriptPath, "utf8")) as Array<Record<string, unknown>>;
    assert.ok(after.length < before.length, "the transcript is shorter");
    assert.equal(after[0]?.role, "system", "the system prompt stays first");
    assert.deepEqual(after[after.length - 1], before[before.length - 1], "the latest item is kept");

    const added = controller.history().slice(beforeHistory.length);
    assert.equal(added.filter((event) => event.type === "compaction").length, 1, "one compaction event");
    assert.ok(!added.some((event) => event.type === "model_call" || event.type === "tool"),
      "compaction calls no model and runs no tool");

    // A second call with nothing left to fold is a 200 with removed: 0.
    const again = await fetch(`${origin}/api/sessions/${id}/compact`, { method: "POST", headers, body: "{}" });
    assert.equal(again.status, 200);
    assert.equal((await again.json() as { removed: number }).removed, 0);

    // While a turn runs, the route answers 409 and does not touch the transcript.
    blocking = true;
    await controller.send("slow");
    for (let wait = 0; wait < 200 && !release; wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(release, "the provider call started while the turn was running");
    const transcriptBeforeConflict = fs.readFileSync(transcriptPath, "utf8");
    const conflict = await fetch(`${origin}/api/sessions/${id}/compact`, {
      method: "POST", headers, body: "{}",
    });
    assert.equal(conflict.status, 409);
    assert.equal(fs.readFileSync(transcriptPath, "utf8"), transcriptBeforeConflict, "a refused compact changes nothing");
    blocking = false;
    release?.();
    controller.interrupt();
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
