import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { WebHub } from "../src/server.js";
import { SessionStore, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const usage = { promptTokens: 1, completionTokens: 1 };

/** A model that calls one tool per turn, chosen by the user message, then answers. */
function toolPerTurn(): Provider {
  let calls = 0;
  return {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      // Naming and the memory extraction are the controller's own calls, not turns: they must not
      // shift the turn's parity.
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
      calls += 1;
      // Even calls are the answer after the turn's tool result; odd calls start a turn.
      if (calls % 2 === 0) return { content: "done", toolCalls: [], usage };
      // The person's message is the last user message before the trailing memory context block.
      const users = messages.filter((message) => message.role === "user"
        && typeof message.content === "string" && !String(message.content).includes("<nexon:memory>"));
      const text = users.length ? String(users[users.length - 1].content) : "";
      if (text.includes("write")) {
        return {
          content: null,
          toolCalls: [{ id: "w1", name: "write", arguments: { path: "changed.txt", content: "new content" } }],
          usage,
        };
      }
      return {
        content: null,
        toolCalls: [{ id: "f1", name: "find", arguments: { pattern: "**/*" } }],
        usage,
      };
    },
  };
}

async function waitIdle(controller: { state(): Record<string, unknown> }): Promise<void> {
  for (let wait = 0; wait < 1000; wait += 1) {
    if (!controller.state().busy) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the turn did not finish");
}

test("a git folder's change card shows only what this turn changed", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-turn-card-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-turn-card-cwd-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd, stdio: "ignore" });
    fs.writeFileSync(path.join(cwd, "removed.txt"), "old\n", "utf8");
    execFileSync("git", ["add", "."], { cwd, stdio: "ignore" });
    execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-m", "init"], {
      cwd, stdio: "ignore",
    });
    fs.rmSync(path.join(cwd, "removed.txt"));
    fs.writeFileSync(path.join(cwd, "untracked.txt"), "already here\n", "utf8");
    trustFolder(cwd, home);

    const provider = toolPerTurn();
    const hub = new WebHub({ store: new SessionStore(home), provider });
    const record = hub.store.create(cwd);
    const controller = hub.controller(record.id);
    assert.ok(controller, "the hub opened the session");
    controller.configure("mode", "autonomous");
    try {
      controller.send("read only");
      await waitIdle(controller);
      assert.deepEqual(controller.changes().files, [], "pre-existing changes are not this turn's");
      assert.equal(controller.changes().label, "snapshot");

      controller.send("write it");
      await waitIdle(controller);
      const card = controller.changes();
      assert.deepEqual(card.files.map((file) => file.path), ["changed.txt"], "only this turn's file");
      assert.equal(card.label, "snapshot");
      assert.match(controller.diffSinceBaseline("changed.txt"), /new content/);
      assert.equal(controller.diffSinceBaseline("untracked.txt"), "", "a pre-existing untracked file is not this turn's");
    } finally {
      controller.close();
    }

    // A reloaded page has no in-memory checkpoint; the newest snapshot on disk restores the card.
    const reloadedHub = new WebHub({ store: new SessionStore(home), provider });
    const reloaded = reloadedHub.controller(record.id);
    assert.ok(reloaded, "the hub reopened the session");
    try {
      assert.deepEqual(reloaded.changes().files.map((file) => file.path), ["changed.txt"]);
    } finally {
      reloaded.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a folder without git also compares against this turn's checkpoint", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-turn-card-plain-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-turn-card-plain-cwd-"));
  try {
    fs.writeFileSync(path.join(cwd, "old.txt"), "old\n", "utf8");
    trustFolder(cwd, home);
    const hub = new WebHub({ store: new SessionStore(home), provider: toolPerTurn() });
    const controller = hub.controller(hub.store.create(cwd).id);
    assert.ok(controller, "the hub opened the session");
    controller.configure("mode", "autonomous");
    try {
      controller.send("write it");
      await waitIdle(controller);
      assert.deepEqual(controller.changes().files.map((file) => file.path), ["changed.txt"]);

      controller.send("read only");
      await waitIdle(controller);
      assert.deepEqual(controller.changes().files, [], "the previous turn's write is not this turn's");
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
