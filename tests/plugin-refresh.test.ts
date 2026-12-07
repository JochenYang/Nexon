import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionController } from "../src/controller.js";
import { SessionStore } from "../src/session.js";
import { setPluginEnabled } from "../src/plugins.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

/** Never called: this test only reads what a session offers, it runs no turn. */
class QuietProvider implements Provider {
  async chat(_messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    return { content: "ok", toolCalls: [], usage };
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

test("an open session offers a plugin's skill and command once the plugin is switched on", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-plugin-refresh-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const pluginDir = path.join(home, "plugins", "late");
  writeJson(path.join(pluginDir, "plugin.json"), {
    name: "late",
    version: "1.0.0",
    skills: ["skills"],
    commands: ["commands"],
  });
  fs.mkdirSync(path.join(pluginDir, "skills", "hello"), { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, "skills", "hello", "SKILL.md"),
    "---\nname: hello\ndescription: Hello skill.\n---\nBody.\n",
    "utf8",
  );
  fs.mkdirSync(path.join(pluginDir, "commands"), { recursive: true });
  fs.writeFileSync(path.join(pluginDir, "commands", "run.md"), "---\ndescription: Run it.\n---\nDo it.\n", "utf8");
  writeJson(path.join(home, "plugins.json"), { late: { enabled: false, source: "" } });

  const store = new SessionStore(home);
  const record = store.create(work);
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: new QuietProvider(),
  });
  try {
    assert.equal(controller.skillList().some((skill) => skill.name === "hello"), false);
    assert.equal(controller.commandList().some((command) => command.name === "run"), false);

    setPluginEnabled("late", true, { home, cwd: work });
    controller.refreshExtensions();

    assert.equal(controller.skillList().some((skill) => skill.name === "hello"), true);
    assert.equal(controller.commandList().some((command) => command.name === "run"), true);
    const first = controller.agent.transcript.get()[0];
    assert.ok(
      typeof first?.content === "string" && first.content.includes("hello"),
      "the new skill is named in the system prompt",
    );
  } finally {
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
