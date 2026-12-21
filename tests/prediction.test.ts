import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { predictNextPrompt } from "../src/prediction.js";
import { suggestNext } from "../src/suggestions.js";
import { loadSettings, saveSettings } from "../src/session.js";
import type { ChatMessage, ChatOpts, Config, ModelReply } from "../src/types.js";
import type { Provider } from "../src/provider.js";

const cfg = {} as Config;
const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

interface Seen {
  messages: ChatMessage[];
  tools: unknown[];
  opts?: ChatOpts;
}

function provider(handler: (seen: Seen, call: number) => Promise<ModelReply> | ModelReply): { provider: Provider; seen: Seen[] } {
  const seen: Seen[] = [];
  const p: Provider = {
    async chat(messages, tools, _cfg, _onEvent, opts) {
      const entry = { messages: structuredClone(messages), tools, opts };
      seen.push(entry);
      return handler(entry, seen.length);
    },
  };
  return { provider: p, seen };
}

const history: ChatMessage[] = [
  { role: "user", content: "Fix the failing test." },
  { role: "assistant", content: "I changed the assertion and the test passes." },
];

test("prediction: asks the model with no tools and returns cleaned text", async () => {
  const { provider: p, seen } = provider(() => ({
    content: "  ```text\nNext prompt: 运行完整测试套件\n```  ",
    toolCalls: [],
    usage,
  }));
  const result = await predictNextPrompt(p, cfg, history);
  assert.equal(result, "运行完整测试套件");
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].tools, []);
  assert.equal(seen[0].opts?.toolChoice, "none");
  assert.equal(seen[0].messages[0].role, "system");
  assert.match(String(seen[0].messages[0].content), /next message/i);
});

test("prediction: returns nothing without an assistant reply and does not call the model", async () => {
  const { provider: p, seen } = provider(() => ({ content: "unused", toolCalls: [], usage }));
  assert.equal(await predictNextPrompt(p, cfg, [{ role: "user", content: "Hello" }]), "");
  assert.equal(await predictNextPrompt(p, cfg, []), "");
  assert.equal(seen.length, 0);
});

test("prediction: falls back without tool_choice when the provider refuses it", async () => {
  const { provider: p, seen } = provider((_entry, call) => {
    if (call === 1) throw new Error("tool_choice is not supported by this model");
    return { content: "Run the tests again", toolCalls: [], usage };
  });
  assert.equal(await predictNextPrompt(p, cfg, history), "Run the tests again");
  assert.equal(seen.length, 2);
  assert.equal(seen[0].opts?.toolChoice, "none");
  assert.equal(seen[1].opts?.toolChoice, undefined);
});

test("prediction: provider errors and timeouts degrade to an empty prediction", async () => {
  const failing = provider(() => { throw new Error("provider down"); });
  assert.equal(await predictNextPrompt(failing.provider, cfg, history), "");
  const slow = provider(() => new Promise<ModelReply>(() => undefined));
  assert.equal(await predictNextPrompt(slow.provider, cfg, history, { timeoutMs: 20 }), "");
});

test("prediction: an echo of the person's last message is dropped", async () => {
  const { provider: p } = provider(() => ({ content: "Fix the failing test.", toolCalls: [], usage }));
  assert.equal(await predictNextPrompt(p, cfg, history), "");
});

test("suggestions: asks for questions in the person's language", async () => {
  const { provider: p, seen } = provider(() => ({ content: "[\"运行完整测试套件\"]", toolCalls: [], usage }));
  const result = await suggestNext(p, cfg, history);
  assert.deepEqual(result.map((row) => row.text), ["运行完整测试套件"]);
  assert.match(String(seen[0]?.messages[0]?.content), /same language the person has been using/);
});

test("settings: prompt prediction and next question never stay on together", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-prediction-settings-"));
  try {
    saveSettings({ next_question: true }, home);
    const predicted = saveSettings({ prompt_prediction: true }, home);
    assert.equal(predicted.prompt_prediction, true);
    assert.equal(loadSettings(home).next_question, undefined);

    const suggested = saveSettings({ next_question: true }, home);
    assert.equal(suggested.next_question, true);
    assert.equal(loadSettings(home).prompt_prediction, undefined);

    // Both sent in one write: prediction is the one that stays.
    const both = saveSettings({ prompt_prediction: true, next_question: true }, home);
    assert.equal(both.prompt_prediction, true);
    assert.equal(loadSettings(home).next_question, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
