import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { RUNTIME_PROMPT, withLimits } from "../src/prompt.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { resolveProvider } from "../src/providers/resolve.js";
import { saveProvider } from "../src/providers/store.js";
import { WebHub } from "../src/server.js";
import { SessionStore, saveSettings } from "../src/session.js";
import type { ChatMessage, Config } from "../src/types.js";

/**
 * How much one reply may carry. A model whose output limit nothing states used to be sent 8192
 * tokens on the Anthropic wire, which capped a reply at a few hundred lines of code without
 * saying so; and the model was told nothing about any limit, so it had to guess what fits.
 */

const cfg: Config = {
  model: "claude-test",
  apiBase: "http://127.0.0.1:1/v1",
  apiKeyEnv: "NEXON_TEST_LIMITS_NO_KEY",
  workdir: "/tmp",
  bashTimeoutS: 5,
  toolOutputMaxChars: 40_000,
  contextWindow: 0,
  maxTurns: 5,
  maxCostUsd: null,
  stallThreshold: 0,
  stallHardStop: 1,
  stallForceFinal: false,
  stallFinalTimeoutMs: 1000,
  recursionMaxDepth: 0,
  pricing: { input: 0, output: 0 },
};

const messages: ChatMessage[] = [{ role: "user", content: "hi" }];

/** A local endpoint that answers one Anthropic message and keeps the request body. */
async function stub(): Promise<{ url: string; bodies: string[]; close: () => Promise<void> }> {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: "ok" }], usage: {} }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("Anthropic: a model whose output limit nothing states is not capped at a few thousand tokens", async () => {
  const server = await stub();
  try {
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: server.url }).chat(messages, [], cfg);
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: server.url, maxOutput: 262_144 }).chat(messages, [], cfg);

    const unstated = JSON.parse(server.bodies[0]) as Record<string, unknown>;
    const stated = JSON.parse(server.bodies[1]) as Record<string, unknown>;
    assert.equal(unstated.max_tokens, 32_000, "the default is a figure every model accepts, not a cap on the reply");
    assert.equal(stated.max_tokens, 262_144, "the model's own limit is sent when it is known");
  } finally {
    await server.close();
  }
});

test("a model entry without an output limit takes the one the catalog lists", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-limits-"));
  try {
    fs.mkdirSync(path.join(home, "cache"), { recursive: true });
    fs.writeFileSync(path.join(home, "cache", "models-dev.json"), JSON.stringify({
      version: 2,
      fetchedAt: Date.now(),
      models: { "quiet/model": [{ contextWindow: 200_000, maxOutput: 64_000 }] },
    }), "utf8");
    const provider = saveProvider(home, {
      name: "Quiet",
      protocol: "anthropic",
      apiBase: "https://quiet.example.test/v1",
      models: ["quiet/model"],
      defaultModel: "quiet/model",
    });

    const resolved = resolveProvider({ home, env: {}, providerId: provider.id });
    assert.equal(resolved.maxOutput, 64_000, "the catalog's figure is the model's own");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the model is told what one reply may carry, and the block follows the model", () => {
  const transcript = path.join(os.tmpdir(), "nexon-limits-transcript.json");
  const prompt = RUNTIME_PROMPT(transcript, {}, { maxOutput: 262_144, toolOutputMaxChars: 40_000 });
  assert.match(prompt, /at most 262144 tokens/);
  assert.match(prompt, /all come out of that one allowance/);
  assert.match(prompt, /longer than 40000 characters is cut in the middle/);

  // A model whose limit nothing states is told that, not given a number the framework made up.
  const unknown = RUNTIME_PROMPT(transcript, {}, { toolOutputMaxChars: 40_000 });
  assert.match(unknown, /limited by the gateway/);
  assert.ok(!/at most \d+ tokens/.test(unknown));

  // Switching the model replaces the block and leaves the rest of the message alone — the model's
  // own edits included.
  const edited = `${prompt}\n\nMy own note: keep the modules small.`;
  const switched = withLimits(edited, { maxOutput: 8_192, toolOutputMaxChars: 20_000 });
  assert.match(switched, /at most 8192 tokens/);
  assert.match(switched, /longer than 20000 characters/);
  assert.ok(!switched.includes("262144"), "the old limit is gone");
  assert.ok(!switched.includes("40000"), "the old truncation is gone");
  assert.match(switched, /My own note: keep the modules small\./);
  assert.equal((switched.match(/<nexon:limits>/g) ?? []).length, 1, "one block, not two");

  // A message written before the block existed gets it at its end.
  const older = withLimits("An older system message.", { maxOutput: 4_096, toolOutputMaxChars: 1_000 });
  assert.match(older, /^An older system message\.\n\n<nexon:limits>/);
});

test("a session tells the model the limit of the model it is on, and says so again when that changes", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-limits-session-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-limits-cwd-"));
  const provider = saveProvider(home, {
    name: "Two",
    protocol: "anthropic",
    apiBase: "https://two.example.test/v1",
    models: [{ id: "roomy", maxOutput: 262_144 }, { id: "narrow", maxOutput: 8_192 }],
    defaultModel: "roomy",
  });
  saveSettings({ provider: provider.id, model: "roomy" }, home);
  const hub = new WebHub({ store: new SessionStore(home) });
  const controller = hub.controller(hub.store.create(cwd).id);
  assert.ok(controller, "the hub opened the session");
  try {
    const system = (): string => {
      const first = controller.agent.transcript.get()[0];
      return first?.role === "system" && typeof first.content === "string" ? first.content : "";
    };
    assert.match(system(), /at most 262144 tokens/, "the session opens on the model's own limit");

    controller.configure("model", "narrow");
    assert.match(system(), /at most 8192 tokens/, "switching the model states that model's limit");
    assert.ok(!system().includes("262144"), "and not the one it left");
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
