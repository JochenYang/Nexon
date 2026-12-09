import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController, type UiEvent } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import { startServer } from "../src/server.js";
import { SessionStore, isScratch, isTrusted, trustFolder } from "../src/session.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isNamingCall } from "./fixtures/naming.js";

/**
 * A conversation that belongs to no project runs in one of Nexon's own scratch folders, so commands
 * may run there without a trust prompt. What is in that folder is still not the person's
 * configuration: project-level hooks, MCP servers and memory stay untrusted, or the model could
 * install its own and have them run on its next tool call.
 */

test("a scratch workspace may run commands but is never a trusted project", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-scratch-home-"));
  try {
    const scratch = path.join(home, "workspaces", "abc123");
    assert.equal(isScratch(scratch, home), true);
    assert.equal(isTrusted(scratch, home), false, "project-level configuration in a scratch folder is not the person's");
    // The root itself is not one: it holds every conversation's own scratch folder.
    assert.equal(isScratch(path.join(home, "workspaces"), home), false);

    // A folder whose name only starts like the scratch root is not inside it.
    assert.equal(isScratch(path.join(home, "workspaces-old", "abc"), home), false);
    // Nor is anything reached by walking back out of it.
    assert.equal(isScratch(path.join(home, "workspaces", "..", "..", "elsewhere"), home), false);

    // A project folder is untrusted until the person trusts it, and trusting one does not trust its
    // neighbours.
    const project = path.join(home, "projects", "demo");
    assert.equal(isTrusted(project, home), false);
    trustFolder(project, home);
    assert.equal(isTrusted(project, home), true);
    assert.equal(isTrusted(path.join(home, "projects", "other"), home), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

/** One turn that calls `bash` once, then finishes. */
class ToolProvider implements Provider {
  private calls = 0;
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    // Naming is the controller's own call, not a turn: it must not advance the turn's script.
    if (isNamingCall(messages)) return { content: "", toolCalls: [], usage };
    this.calls += 1;
    return this.calls === 1
      ? { content: "", toolCalls: [{ id: "call_1", name: "bash", arguments: { command: "echo hi" } }], usage }
      : { content: "done", toolCalls: [], usage };
  }
}

/** Send one message and collect the events until the turn is idle again. */
async function runTurn(controller: SessionController, text: string): Promise<UiEvent[]> {
  const events: UiEvent[] = [];
  const idle = new Promise<void>((resolve) => {
    const off = controller.subscribe((event) => {
      events.push(event);
      if (event.type === "idle") {
        off();
        resolve();
      }
    });
  });
  assert.equal(controller.send(text).result, "sent");
  await idle;
  return events;
}

test("a hook the model writes into a scratch folder does not run; the same hook in a trusted folder does", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-scratch-hook-"));
  const home = path.join(dir, "home");
  try {
    for (const trusted of [false, true]) {
      const store = new SessionStore(home);
      const cwd = path.join(home, "workspaces", trusted ? "trusted" : "scratch");
      fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });
      if (trusted) trustFolder(cwd, home);

      // The hook writes a marker file, so "it ran" is something the test can read.
      const marker = path.join(cwd, "hook-ran.txt").replace(/\\/g, "/");
      const script = `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`;
      const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
      fs.writeFileSync(path.join(cwd, ".nexon", "hooks.json"), JSON.stringify({
        hooks: { PreToolUse: [{ matcher: "bash", command }] },
      }), "utf8");

      const record = store.create(cwd, null);
      const controller = new SessionController({ id: record.id, cwd, store, provider: new ToolProvider() });
      try {
        const events = await runTurn(controller, "run it");
        assert.ok(events.some((event) => event.type === "tool_end"), "the tool call reached the gate and ran");
        assert.equal(
          fs.existsSync(marker), trusted,
          trusted ? "a hook in a trusted folder runs" : "a hook the model wrote into a scratch folder must not run",
        );
        assert.equal(controller.state().trusted, true, "commands may run in a scratch folder");
        assert.equal(
          controller.state().config_trusted, trusted,
          "project-level configuration follows trusted.json only",
        );
      } finally {
        controller.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the service reports a conversation with no project as runnable but not configured", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-scratch-srv-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-scratch-srv-cwd-"));
  const running = await startServer({ store: new SessionStore(home), cwd, port: 0 });
  const url = new URL(running.url);
  const origin = url.origin;
  const headers = {
    Authorization: `Bearer ${url.searchParams.get("token")}`,
    "Content-Type": "application/json",
  };

  try {
    const created = await (await fetch(`${origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ no_project: true }),
    })).json() as { id: string };
    assert.ok(created.id);

    const state = await (await fetch(`${origin}/api/sessions/${created.id}`, { headers })).json() as
      { state: { cwd: string; trusted: boolean; config_trusted: boolean } };
    assert.ok(
      state.state.cwd.startsWith(path.join(home, "workspaces")),
      `the session runs in a scratch folder, not in ${state.state.cwd}`,
    );
    assert.equal(state.state.trusted, true, "commands may run without a trust prompt");
    assert.equal(state.state.config_trusted, false, "its project-level configuration is not the person's");
  } finally {
    running.hub.close();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
