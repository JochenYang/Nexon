import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { OpenAIChatProvider, resolveReasoning, type Provider } from "../src/provider.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import { saveProvider } from "../src/providers/store.js";
import { startServer, WebHub } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { Config } from "../src/types.js";

/**
 * "Off" is the one reasoning choice that asks a model to stop. Every model may be asked unless
 * its entry says it refuses (`reasoningOff: false`); then nothing is sent, which is that model's
 * own default.
 */

const baseCfg: Config = {
  model: "m", apiBase: "http://127.0.0.1:1/v1", apiKeyEnv: "NEXON_TEST_OFF_NO_KEY", workdir: "/tmp",
  bashTimeoutS: 5, toolOutputMaxChars: 1000, contextWindow: 0, maxTurns: 5,
  maxCostUsd: null, stallThreshold: 0, stallHardStop: 1, stallForceFinal: false,
  stallFinalTimeoutMs: 1000, recursionMaxDepth: 0, pricing: { input: 0, output: 0 },
};

function makeCfg(over: Partial<Config> = {}): Config {
  return { ...baseCfg, ...over };
}

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface Stub {
  url: string;
  requests: string[];
  close(): Promise<void>;
}

async function stub(handler: (res: http.ServerResponse) => void): Promise<Stub> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      requests.push(Buffer.concat(chunks).toString("utf8"));
      handler(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

function sendJson(res: http.ServerResponse, body: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function bodyOf(raw: string): Record<string, unknown> {
  return JSON.parse(raw) as Record<string, unknown>;
}

test("off is honoured unless the model was said to refuse it", () => {
  assert.equal(resolveReasoning(makeCfg({ reasoningEffort: "off" })), "off");
  assert.equal(resolveReasoning(makeCfg({ reasoningEffort: "off", reasoningOff: false })), undefined);
  assert.equal(resolveReasoning(makeCfg({ reasoningEffort: "off", reasoningOff: true })), "off");
  assert.equal(resolveReasoning(makeCfg({ reasoningEffort: "off", reasoningEfforts: [] })), "off");
  // The levels are unchanged by the new choice.
  assert.equal(resolveReasoning(makeCfg({ reasoningEffort: "high" })), "high");
  assert.equal(resolveReasoning(makeCfg({ reasoningEffort: "high", reasoningEfforts: ["low"] })), undefined);
  assert.equal(resolveReasoning(makeCfg({ reasoningEffort: "extreme" })), undefined);
});

test("Chat Completions asks a model to stop unless it was said to refuse, and asks nothing with no choice", async () => {
  const server = await stub((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  try {
    const provider = new OpenAIChatProvider();
    const cfg = makeCfg({ apiBase: server.url, apiKeyEnv: "" });
    await provider.chat([{ role: "user", content: "hi" }], [], cfg);
    await provider.chat([{ role: "user", content: "hi" }], [], makeCfg({ ...cfg, reasoningEffort: "off", reasoningOff: false }));
    await provider.chat([{ role: "user", content: "hi" }], [], makeCfg({ ...cfg, reasoningEffort: "off" }));
    await provider.chat([{ role: "user", content: "hi" }], [], makeCfg({ ...cfg, reasoningEffort: "low" }));

    assert.equal("reasoning_effort" in bodyOf(server.requests[0]), false, "no choice sends nothing");
    assert.equal("reasoning_effort" in bodyOf(server.requests[1]), false, "a model said to refuse it is left on its default");
    assert.equal(bodyOf(server.requests[2]).reasoning_effort, "none");
    assert.equal(bodyOf(server.requests[3]).reasoning_effort, "low");
  } finally {
    await server.close();
  }
});

test("Responses asks a model to stop unless it was said to refuse", async () => {
  const server = await stub((res) => sendJson(res, { output: [] }));
  try {
    const provider = new OpenAIResponsesProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1` });
    const cfg = makeCfg({ apiBase: server.url, apiKeyEnv: "" });
    // The reply shape is not what this test is about: the request it recorded is.
    await provider.chat([{ role: "user", content: "hi" }], [], makeCfg({ ...cfg, reasoningEffort: "off", reasoningOff: false })).catch(() => undefined);
    await provider.chat([{ role: "user", content: "hi" }], [], makeCfg({ ...cfg, reasoningEffort: "off" })).catch(() => undefined);
    await provider.chat([{ role: "user", content: "hi" }], [], makeCfg({ ...cfg, reasoningEffort: "medium" })).catch(() => undefined);

    assert.equal("reasoning" in bodyOf(server.requests[0]), false);
    assert.deepEqual(bodyOf(server.requests[1]).reasoning, { effort: "none" });
    assert.deepEqual(bodyOf(server.requests[2]).reasoning, { effort: "medium" });
  } finally {
    await server.close();
  }
});

test("Anthropic disables thinking unless the model was said to refuse it", async () => {
  const server = await stub((res) => sendJson(res, { content: [{ type: "text", text: "ok" }], usage: {} }));
  try {
    const provider = new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1` });
    const cfg = makeCfg({ apiBase: server.url, apiKeyEnv: "" });
    await provider.chat([{ role: "user", content: "hi" }], [], makeCfg({ ...cfg, reasoningEffort: "off", reasoningOff: false }));
    await provider.chat([{ role: "user", content: "hi" }], [], makeCfg({ ...cfg, reasoningEffort: "off" }));
    await provider.chat([{ role: "user", content: "hi" }], [], makeCfg({ ...cfg, reasoningEffort: "high" }));

    assert.equal("thinking" in bodyOf(server.requests[0]), false);
    assert.deepEqual(bodyOf(server.requests[1]).thinking, { type: "disabled" });
    assert.deepEqual(bodyOf(server.requests[2]).thinking, { type: "enabled", budget_tokens: 4096 });
  } finally {
    await server.close();
  }
});

test("a profile keeps whether a model refuses being told not to reason", () => {
  const home = tmpDir("nexon-off-store-");
  try {
    const provider = saveProvider(home, {
      name: "Off",
      protocol: "openai-chat",
      apiBase: "https://off.example.test/v1",
      models: [{ id: "allows", reasoningOff: true }, { id: "refuses", reasoningOff: false }, { id: "unsaid" }],
    });
    const models = provider.models ?? [];
    assert.equal(models.find((row) => row.id === "allows")?.reasoningOff, undefined, "true is the default and is not stored");
    assert.equal(models.find((row) => row.id === "refuses")?.reasoningOff, false);
    assert.equal(models.find((row) => row.id === "unsaid")?.reasoningOff, undefined);
    assert.throws(
      () => saveProvider(home, { id: provider.id, name: "Off", protocol: "openai-chat", apiBase: "https://off.example.test/v1", models: [{ id: "bad", reasoningOff: "yes" as unknown as boolean }] }),
      /reasoningOff must be a boolean/,
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a session may choose off unless the model was said to refuse it", () => {
  const home = tmpDir("nexon-off-session-");
  const cwd = tmpDir("nexon-off-session-cwd-");
  try {
    const provider = saveProvider(home, {
      name: "Off",
      protocol: "openai-chat",
      apiBase: "https://off.example.test/v1",
      models: [{ id: "plain" }, { id: "refuses", reasoningOff: false }],
    });
    const hub = new WebHub({ store: new SessionStore(home) });
    const stops = hub.controller(hub.store.create(cwd).id);
    assert.ok(stops, "the hub opened the session");
    try {
      stops.configure("model", { providerId: provider.id, model: "plain" });
      assert.equal(stops.agent.cfg.reasoningOff, undefined, "an unsaid model may be asked");
      stops.configure("reasoning_effort", "off");
      assert.equal(resolveReasoning(stops.agent.cfg), "off");
      assert.equal(stops.state().reasoning_effort, "off");

      // Switching to a model said to refuse it takes the request back to its default.
      stops.configure("model", { providerId: provider.id, model: "refuses" });
      assert.equal(stops.agent.cfg.reasoningOff, false);
      assert.equal(resolveReasoning(stops.agent.cfg), undefined);
      assert.equal(stops.state().reasoning_effort, "off", "the choice stays, and is simply not sent");
    } finally {
      stops.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the saved default reasoning effort accepts off and refuses anything unknown", async () => {
  const home = tmpDir("nexon-off-settings-");
  const idle: Provider = {
    async chat() {
      return { content: "", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 } };
    },
  };
  const running = await startServer({ store: new SessionStore(home), provider: idle });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const ok = await fetch(`${url.origin}/api/settings`, { method: "POST", headers, body: JSON.stringify({ key: "reasoning_effort", value: "off" }) });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { values: Record<string, unknown> }).values.reasoning_effort, "off");

    const bad = await fetch(`${url.origin}/api/settings`, { method: "POST", headers, body: JSON.stringify({ key: "reasoning_effort", value: "extreme" }) });
    assert.equal(bad.status, 400);
  } finally {
    running.hub.close();
    running.http.close();
    running.http.closeAllConnections?.();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
