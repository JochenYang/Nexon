import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { OpenAIJsonProvider, supportsPromptCacheKey, type ChatOpts, type Provider } from "../src/provider.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const baseCfg: Config = {
  model: "m", apiBase: "http://127.0.0.1:1/v1", apiKeyEnv: "NEXON_TEST_NO_KEY", workdir: "/tmp",
  bashTimeoutS: 5, toolOutputMaxChars: 1000, contextWindow: 0, maxTurns: 10,
  maxCostUsd: null, stallThreshold: 0, stallHardStop: 1, stallForceFinal: false,
  stallFinalTimeoutMs: 1000, recursionMaxDepth: 0, pricing: { input: 0, output: 0 },
};

class OptsProvider implements Provider {
  readonly calls: Array<{ messages: ChatMessage[]; opts: ChatOpts | undefined }> = [];
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config, _onEvent?: (e: unknown) => void, opts?: ChatOpts): Promise<ModelReply> {
    this.calls.push({ messages, opts });
    return { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 } };
  }
}

test("the status line stays in the trailing context and does not shift the cached prefix", async () => {
  const root = tmp("nexon-cache-status-");
  try {
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, "a.txt"), "hello\n", "utf8");
    let calls = 0;
    const events: Array<Record<string, unknown>> = [];
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        calls += 1;
        if (calls === 1 || calls === 2) {
          return {
            content: null,
            toolCalls: [{ id: `r${calls}`, name: "read", arguments: { path: "a.txt" } }],
            usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 },
          };
        }
        assert.match(String(messages.at(-1)?.content ?? ""), /\[nexon\] turn /, "the status line is visible in the tail");
        return { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 } };
      },
    };
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "read twice",
      provider,
      home: path.join(root, "home"),
      onEvent: (kind, data) => {
        if (kind === "model_call") events.push(data as Record<string, unknown>);
      },
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 5, stallThreshold: 0 } as Partial<Config>,
    });
    assert.equal((await agent.run()).status, "done");
    assert.deepEqual(events.map((event) => event.prefix), ["first", "append-only", "append-only"]);
    assert.equal(events.filter((event) => event.prefix === "diverged").length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the agent marks its trailing context message as a per-call cache tail", async () => {
  const root = tmp("nexon-cache-tail-");
  try {
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const provider = new OptsProvider();
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "hello",
      provider,
      home: path.join(root, "home"),
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 5, stallThreshold: 0 } as Partial<Config>,
    });
    assert.equal((await agent.run()).status, "done");
    assert.equal(provider.calls.length, 1);
    const sent = provider.calls[0].messages;
    assert.equal(sent.at(-1)?.role, "user", "the environment context is the last message");
    assert.match(String(sent.at(-1)?.content), /<nexon:environment>/);
    assert.equal(provider.calls[0].opts?.cacheTail, 1, "the context tail is excluded from the explicit cache prefix");
    assert.match(String(provider.calls[0].opts?.cacheKey), /^nexon-[a-f0-9]{24}$/, "the agent passes a stable per-conversation cache key");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the agent refreshes its trailing environment context between tool rounds", async () => {
  const root = tmp("nexon-context-refresh-");
  try {
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: work });
    let calls: ChatMessage[][] = [];
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        calls = [...calls, structuredClone(messages)];
        if (calls.length === 1) {
          return {
            content: null,
            toolCalls: [{ id: "w1", name: "write", arguments: { path: "fresh-file.txt", content: "hello\n" } }],
            usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 },
          };
        }
        return { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 } };
      },
    };
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "create a file",
      provider,
      home: path.join(root, "home"),
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 5, stallThreshold: 0 } as Partial<Config>,
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(calls.length, 2);
    const tailOf = (messages: ChatMessage[]) => String(messages.at(-1)?.content ?? "");
    const first = tailOf(calls[0]);
    const second = tailOf(calls[1]);
    assert.match(first, /<nexon:environment>/);
    assert.equal(first.includes("fresh-file.txt"), false, "the first request sees the tree before the write");
    assert.match(second, /<nexon:environment>/);
    assert.match(second, /fresh-file\.txt/, "the next request sees the file the tool just wrote");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("prompt cache key is offered only to the official OpenAI endpoint", () => {
  assert.equal(supportsPromptCacheKey("https://api.openai.com/v1"), true);
  assert.equal(supportsPromptCacheKey("https://api.openai.com/v1/chat/completions"), true);
  assert.equal(supportsPromptCacheKey("http://api.openai.com/v1"), false, "plain HTTP is not the official endpoint");
  assert.equal(supportsPromptCacheKey("https://api.openai.com.example.test/v1"), false);
  assert.equal(supportsPromptCacheKey("http://127.0.0.1:8080/v1"), false);
});

test("Chat Completions sends prompt_cache_key to official/opt-in hosts while Responses auto sends it", async () => {
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (String(_url).endsWith("/responses")) {
      return new Response(JSON.stringify({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const messages: ChatMessage[] = [{ role: "user", content: "hi", line: 7 }];
    for (const baseUrl of ["https://api.openai.com/v1", "http://127.0.0.1:9/v1"]) {
      await new OpenAIJsonProvider({ baseUrl, model: "m", apiKey: "k" }).chat(messages, [], baseCfg, undefined, { cacheKey: "nexon-key" });
      await new OpenAIResponsesProvider({ baseUrl, model: "m", apiKey: "k" }).chat(messages, [], baseCfg, undefined, { cacheKey: "nexon-key" });
    }
    assert.equal(bodies[0].prompt_cache_key, "nexon-key", "Chat Completions official endpoint");
    assert.equal(bodies[1].prompt_cache_key, "nexon-key", "Responses official endpoint");
    assert.equal(bodies[2].prompt_cache_key, undefined, "Chat Completions relay keeps the field out");
    assert.equal(bodies[3].prompt_cache_key, "nexon-key", "Responses auto sends prompt_cache_key to relays for prefix caching");
    const wire = bodies[2].messages as Array<Record<string, unknown>>;
    assert.equal("line" in wire[0], false, "internal metadata is stripped from the wire");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
