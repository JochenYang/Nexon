import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController } from "../src/controller.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isNamingCall } from "./fixtures/naming.js";

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

/** Keeps every message list it is given, then answers. */
function recordingProvider(seen: ChatMessage[][]): Provider {
  return {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      // Naming is the controller's own call, not a turn: it is neither kept nor answered.
      if (isNamingCall(messages)) return { content: "", toolCalls: [], usage };
      seen.push(messages);
      return { content: "done", toolCalls: [], usage };
    },
  };
}

/** The message the model is being asked to answer now: the last one the person wrote. */
function lastUserText(messages: ChatMessage[]): string {
  const users = messages.filter((row) => row.role === "user");
  return String(users[users.length - 1]?.content ?? "");
}

test("a leading $skill is expanded before the model sees the message; an unknown one is not", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-skill-expand-"));
  const cwd = path.join(home, "workspaces", "abc");
  fs.mkdirSync(path.join(home, "skills", "review"), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(
    path.join(home, "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: Code review\n---\n\nFollow the checklist.\n",
  );

  const store = new SessionStore(home);
  const record = store.create(cwd, null);
  const seen: ChatMessage[][] = [];
  const controller = new SessionController({ id: record.id, cwd, store, provider: recordingProvider(seen) });
  const send = (text: string) => new Promise<void>((resolve) => {
    const off = controller.subscribe((event) => {
      if (event.type !== "idle") return;
      off();
      resolve();
    });
    controller.send(text);
  });

  try {
    await send("$review src/server.ts");
    const expanded = lastUserText(seen[0] ?? []);
    assert.match(expanded, /Skills: when a description matches the task/);
    assert.match(expanded, /- review: Code review/);
    assert.match(expanded, /src\/server\.ts/, "the person's own text is kept");
    assert.equal(store.get(record.id)?.title, "src/server.ts", "the picker's $skill prefix is not part of the title");

    // A name nobody defined must reach the model exactly as it was written.
    await send("$nope hello");
    assert.equal(lastUserText(seen[1] ?? []), "$nope hello");
    assert.equal(store.get(record.id)?.title, "src/server.ts", "a later message leaves the session's name alone");
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
