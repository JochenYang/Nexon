// Work-mode contract: one enum setting, default code, only office/code accepted, and the office
// note never changes tool permissions or the runtime prompt's word bound.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SETTINGS_SCHEMA, validateSettingValue } from "../src/settings-schema.js";
import { SessionController } from "../src/controller.js";
import { SessionStore, saveSettings, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

class QuietProvider implements Provider {
  async chat(_messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    return { content: "ok", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
  }
}

function systemPrompt(controller: SessionController): string {
  const first = controller.agent.transcript.get()[0];
  return first?.role === "system" && typeof first.content === "string" ? first.content : "";
}

test("work_mode is an office/code enum defaulting to code", () => {
  const field = SETTINGS_SCHEMA.work_mode;
  assert.ok(field, "work_mode must exist in the settings schema");
  assert.deepEqual([...field.values], ["office", "code"]);
  assert.equal(field.default, "code");
  assert.equal(validateSettingValue("work_mode", "office"), null);
  assert.equal(validateSettingValue("work_mode", "code"), null);
  assert.match(validateSettingValue("work_mode", "design") ?? "", /work_mode/);
});

test("work_mode does not project-override, so a repository cannot flip the person's mode", () => {
  assert.notEqual(SETTINGS_SCHEMA.work_mode.project, true);
});

test("office mode adds the work mode note to the system prompt; code mode does not", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-work-mode-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  const make = () => new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: new QuietProvider(),
    configOverride: { contextWindow: 8_000 },
  });
  try {
    const codeController = make();
    try {
      assert.equal(systemPrompt(codeController).includes("## Work mode: office"), false);
    } finally {
      codeController.close();
    }
    saveSettings({ work_mode: "office" }, home);
    const officeController = make();
    try {
      const prompt = systemPrompt(officeController);
      assert.ok(prompt.includes("## Work mode: office"), "office note is in the prompt suffix");
      assert.ok(prompt.includes("Keep all tools and permissions as configured"), "the note promises permissions stay");
    } finally {
      officeController.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("work_mode_onboarding_version is a non-project string setting", () => {
  const field = SETTINGS_SCHEMA.work_mode_onboarding_version;
  assert.ok(field, "work_mode_onboarding_version must exist in the settings schema");
  assert.equal(field.kind, "string");
  assert.notEqual(field.project, true);
  assert.equal(validateSettingValue("work_mode_onboarding_version", "3.0.1"), null);
  assert.equal(validateSettingValue("work_mode_onboarding_version", 301), "work_mode_onboarding_version must be a string.");
});
