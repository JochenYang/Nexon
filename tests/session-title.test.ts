import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

/** A provider that always says the same thing, so the title rule runs without a network. */
class Scripted implements Provider {
  constructor(private text: string) {}
  async chat(_messages: ChatMessage[], _tools: unknown[], _cfg: unknown, onEvent?: (e: unknown) => void): Promise<ModelReply> {
    onEvent?.({ type: "delta", text: this.text });
    return { content: this.text, toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
  }
}

test("server: the session title follows the task until the person names it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-title-"));
  const store = new SessionStore(home);
  const running = await startServer({ store, provider: new Scripted("ok") });
  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  /** The session's state once its turn has ended. */
  const settled = async (id: string): Promise<Record<string, unknown>> => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const data = await (await fetch(`${origin}/api/sessions/${id}`, { headers })).json() as { state: Record<string, unknown> };
      if (data.state.busy === false) return data.state;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the turn never ended");
  };
  const send = (id: string, text: string) =>
    fetch(`${origin}/api/sessions/${id}/message`, { method: "POST", headers, body: JSON.stringify({ text }) });
  const name = (id: string, title: string) =>
    fetch(`${origin}/api/sessions/${id}/title`, { method: "POST", headers, body: JSON.stringify({ title }) });

  try {
    const made = await (await fetch(`${origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd: home }),
    })).json() as { id: string };
    assert.ok(made.id);

    await send(made.id, "first task");
    assert.equal((await settled(made.id)).title, "first task", "the first message names the session");

    // Every later message re-titles it, so the header shows what the person is working on now.
    await send(made.id, "second   task");
    assert.equal((await settled(made.id)).title, "second task", "the title follows the task, whitespace collapsed");

    // A name typed by the person is kept.
    await name(made.id, "My session");
    await send(made.id, "third task");
    assert.equal((await settled(made.id)).title, "My session", "a name the person typed is not overwritten");

    // Clearing it hands the title back to the task.
    await name(made.id, "");
    await send(made.id, "fourth task");
    assert.equal((await settled(made.id)).title, "fourth task", "an empty name returns the title to the task");

    // Control and bidi characters from the message must not reach the title (or a Markdown export).
    await send(made.id, "fifth\u001b[31m \u202etask");
    const title = String((await settled(made.id)).title ?? "");
    assert.match(title, /fifth/);
    assert.doesNotMatch(title, /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
  } finally {
    running.hub.close();
    running.http.close();
  }
});
