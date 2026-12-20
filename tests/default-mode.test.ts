import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionStore, saveSettings } from "../src/session.js";
import { WebHub } from "../src/server.js";

test("a new conversation starts in the saved default permission mode", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-default-mode-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-default-mode-cwd-"));
  try {
    saveSettings({ default_mode: "plan" }, home);
    const hub = new WebHub({ store: new SessionStore(home) });
    try {
      assert.equal((hub.settings().values as Record<string, unknown>).default_mode, "plan", "the settings page reads the saved default back");
      const made = hub.create(cwd);
      const controller = hub.controller(made.id);
      assert.ok(controller);
      assert.equal(controller.state().mode, "plan");
      assert.equal(hub.store.get(made.id)?.mode, "plan");

      saveSettings({ default_mode: "full" }, home);
      const second = hub.create(cwd);
      assert.equal(hub.controller(second.id)?.state().mode, "full");

      saveSettings({ default_mode: "nonsense" }, home);
      const third = hub.create(cwd);
      assert.equal(hub.controller(third.id)?.state().mode, "confirm", "an invalid saved default falls back to confirm");
    } finally {
      hub.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
