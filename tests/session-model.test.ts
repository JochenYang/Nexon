import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { WebHub } from "../src/server.js";
import { SessionStore, saveSettings } from "../src/session.js";
import { saveProvider } from "../src/providers/store.js";

/**
 * A new desktop session must request the provider's own default model. The saved settings model is
 * only the fallback, and the legacy no-provider path keeps its old behaviour.
 */

function tmpHome(prefix = "nexon-session-model-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function stateModel(home: string, cwd: string): { session: string; overview: unknown } {
  const hub = new WebHub({ store: new SessionStore(home) });
  const record = hub.store.create(cwd);
  const controller = hub.controller(record.id);
  assert.ok(controller, "the hub opened the session");
  try {
    return { session: String(controller.state().model ?? ""), overview: hub.overview(cwd).model };
  } finally {
    controller.close();
  }
}

test("a new session uses the provider default model, and the page reports the same name", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-model-cwd-"));
  try {
    const provider = saveProvider(home, {
      name: "Default Model Provider",
      protocol: "openai-chat",
      apiBase: "https://provider.example.test/v1",
      models: [{ id: "provider-default" }, { id: "other-model" }],
      defaultModel: "provider-default",
    });
    saveSettings({ provider: provider.id, model: "settings/model" }, home);

    const model = stateModel(home, cwd);
    assert.equal(model.session, "provider-default");
    assert.equal(model.overview, "provider-default");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("without a provider default, the saved settings model is used", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-model-cwd-"));
  try {
    const provider = saveProvider(home, {
      name: "No Default",
      protocol: "openai-chat",
      apiBase: "https://no-default.example.test/v1",
      models: [{ id: "first-model" }],
    });
    saveSettings({ provider: provider.id, model: "settings/model" }, home);

    const model = stateModel(home, cwd);
    assert.equal(model.session, "settings/model");
    assert.equal(model.overview, "settings/model");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("with no default and no settings model, the first enabled profile model is used", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-model-cwd-"));
  try {
    const provider = saveProvider(home, {
      name: "First Enabled",
      protocol: "openai-chat",
      apiBase: "https://first-enabled.example.test/v1",
      models: [{ id: "off-model", enabled: false }, { id: "first-model" }],
    });
    saveSettings({ provider: provider.id }, home);

    const model = stateModel(home, cwd);
    assert.equal(model.session, "first-model");
    assert.equal(model.overview, "first-model");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("with no providers, the legacy saved model is unchanged", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-model-cwd-"));
  try {
    saveSettings({ model: "settings/model" }, home);
    const model = stateModel(home, cwd);
    assert.equal(model.session, "settings/model");
    assert.equal(model.overview, "settings/model");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
