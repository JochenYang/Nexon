import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionController } from "../src/controller.js";
import { SessionStore, enabledSkills, saveSettings, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

class QuietProvider implements Provider {
  async chat(_messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    return { content: "ok", toolCalls: [], usage };
  }
}

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-skill-wiring-"));
}

function writeSkill(root: string, name: string, description: string, tier?: string): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const tierLine = tier ? `tier: ${tier}\n` : "";
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n${tierLine}---\nBody.\n`,
    "utf8",
  );
}

function systemPrompt(controller: SessionController): string {
  const first = controller.agent.transcript.get()[0];
  return first?.role === "system" && typeof first.content === "string" ? first.content : "";
}

test("controller: the skill block is sized from the session's context window", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  for (let index = 0; index < 40; index++) {
    writeSkill(
      path.join(home, "skills"),
      `skill-${index}`,
      `a long description for skill number ${index}, long enough to fill the list`,
    );
  }
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: new QuietProvider(),
    configOverride: { contextWindow: 8_000 },
  });
  try {
    const prompt = systemPrompt(controller);
    const at = prompt.indexOf("Skills:");
    assert.ok(at >= 0, "the session lists its skills");
    const block = prompt.slice(at);
    assert.ok(block.includes("skill list truncated"), "a list this long is cut at the budget");
    assert.ok(block.length <= 3000, `skill block ${block.length} must respect the 3,000-character floor`);
  } finally {
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("controller: a default_false skill appears only when settings enable it", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  writeSkill(path.join(home, "skills"), "always-on", "listed by default");
  writeSkill(path.join(home, "skills"), "opt-in", "only when enabled", "default_false");
  assert.deepEqual(enabledSkills(home), [], "no setting means no skills enabled");
  saveSettings({ enabled_skills: [" opt-in ", 42 as unknown as string, "  "] }, home);
  assert.deepEqual(enabledSkills(home), ["opt-in"], "names are trimmed and unusable entries are dropped");
  const store = new SessionStore(home);
  try {
    for (const [name, expected] of [["work-on", true], ["work-off", false]] as const) {
      const work = path.join(dir, name);
      fs.mkdirSync(work, { recursive: true });
      if (name === "work-off") saveSettings({ enabled_skills: [] }, home);
      const record = store.create(work);
      trustFolder(work, home);
      const controller = new SessionController({
        id: record.id,
        cwd: record.cwd,
        store,
        provider: new QuietProvider(),
      });
      try {
        const prompt = systemPrompt(controller);
        assert.match(prompt, /always-on/);
        assert.equal(prompt.includes("only when enabled"), expected, `${name}: opt-in visibility`);
        if (!expected) assert.ok(!prompt.includes("opt-in"), "the hidden skill contributes nothing at all");
      } finally {
        controller.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
