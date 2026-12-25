import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";

const quiet: Provider = {
  async chat(): Promise<ModelReply> {
    return { content: "", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 } };
  },
};

function make(trusted: boolean) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mode-notice-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  if (trusted) trustFolder(work, home);
  const store = new SessionStore(home);
  const record = store.create(work);
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider: quiet });
  const events: UiEvent[] = [];
  const off = controller.subscribe((event) => events.push(event));
  return { dir, controller, events, off };
}

test("a requested mode on an untrusted folder emits mode_notice with requested, effective and reason", () => {
  const env = make(false);
  try {
    env.controller.configure("mode", "autonomous");
    const notice = env.events.find((event) => event.type === "mode_notice");
    assert.ok(notice, "the notice is emitted");
    assert.equal(notice?.requested, "autonomous");
    assert.equal(notice?.effective, "confirm");
    assert.equal(notice?.reason, "untrusted");
    assert.equal(env.controller.info()?.mode, undefined, "the requested mode is not persisted");
    assert.equal(env.controller.state().mode, "confirm", "the session state reports the effective mode");
  } finally {
    env.off();
    env.controller.close();
    fs.rmSync(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a requested mode on a trusted folder emits no notice", () => {
  const env = make(true);
  try {
    env.controller.configure("mode", "autonomous");
    assert.equal(env.events.some((event) => event.type === "mode_notice"), false);
    assert.equal(env.controller.info()?.mode, "autonomous");
  } finally {
    env.off();
    env.controller.close();
    fs.rmSync(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
