import assert from "node:assert/strict";
import { test } from "node:test";

import {
  OpenAIJsonProvider,
  PROMPT_CACHE_KEY_HOSTS_ENV,
  supportsPromptCacheKey,
} from "../src/provider.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import type { ChatMessage, Config } from "../src/types.js";

const baseCfg: Config = {
  model: "m", apiBase: "http://127.0.0.1:1/v1", apiKeyEnv: "NEXON_TEST_NO_KEY", workdir: "/tmp",
  bashTimeoutS: 5, toolOutputMaxChars: 1000, contextWindow: 0, maxTurns: 10,
  maxCostUsd: null, stallThreshold: 0, stallHardStop: 1, stallForceFinal: false,
  stallFinalTimeoutMs: 1000, recursionMaxDepth: 0, pricing: { input: 0, output: 0 },
};

const tools = [
  {
    type: "function",
    function: {
      name: "bash",
      description: "run a command",
      parameters: { type: "object", properties: { command: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "read",
      description: "read a file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
  },
];

/** Capturing fetch: each queued handler receives the request body and returns a Response. */
function withFetch(
  handler: (url: string, body: Record<string, unknown>, call: number) => Response,
  run: (bodies: Array<Record<string, unknown>>, urls: string[]) => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  const urls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    urls.push(String(url));
    return handler(String(url), body, bodies.length);
  }) as typeof fetch;
  return run(bodies, urls).finally(() => {
    globalThis.fetch = original;
  });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function countCacheControl(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countCacheControl(item), 0);
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    let count = rec.cache_control ? 1 : 0;
    for (const item of Object.values(rec)) count += countCacheControl(item);
    return count;
  }
  return 0;
}

function anthropicOk(text = "ok"): Response {
  return jsonResponse({ content: [{ type: "text", text }], usage: { input_tokens: 1, output_tokens: 1 } });
}

test("prompt_cache_key hosts opt-in is explicit, validated and host-scoped", () => {
  const env = (value: string): NodeJS.ProcessEnv => ({ [PROMPT_CACHE_KEY_HOSTS_ENV]: value });
  assert.equal(supportsPromptCacheKey("https://api.openai.com/v1"), true, "official endpoint stays enabled");
  assert.equal(supportsPromptCacheKey("https://relay.example.test/v1", env("")), false, "no opt-in means no field");
  assert.equal(supportsPromptCacheKey("https://relay.example.test/v1", env("relay.example.test")), true);
  assert.equal(supportsPromptCacheKey("http://relay.example.test:8080/v1", env("relay.example.test")), true);
  assert.equal(supportsPromptCacheKey("https://sub.relay.example.test/v1", env("relay.example.test")), false,
    "an exact host does not opt in its subdomains");
  assert.equal(supportsPromptCacheKey("https://a.relay.example.test/v1", env("*.relay.example.test")), true);
  assert.equal(supportsPromptCacheKey("https://relay.example.test/v1", env("*.relay.example.test")), false);
  assert.equal(supportsPromptCacheKey("https://Relay.Example.Test/v1", env("relay.example.test")), true);
  assert.equal(supportsPromptCacheKey("https://fine.example.test/v1", env("https://bad.example/v1, relay good, *. , *.bad..host, fine.example.test")), true,
    "malformed entries are ignored while valid ones survive");
  assert.equal(supportsPromptCacheKey("https://bad.example.test/v1", env("https://bad.example/v1, bad.example.test:8443, bad.example.test/path")), false,
    "entries carrying a scheme, port or path are rejected");
});

test("Chat Completions and Responses send prompt_cache_key only to opted-in relays", async () => {
  const messages: ChatMessage[] = [{ role: "user", content: "hi" }];
  const previous = process.env[PROMPT_CACHE_KEY_HOSTS_ENV];
  try {
    for (const optIn of [undefined, "relay.example.test"]) {
      if (optIn === undefined) delete process.env[PROMPT_CACHE_KEY_HOSTS_ENV];
      else process.env[PROMPT_CACHE_KEY_HOSTS_ENV] = optIn;
      await withFetch(
        (url) => url.endsWith("/responses")
          ? jsonResponse({
              status: "completed",
              output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
              usage: { input_tokens: 1, output_tokens: 1 },
            })
          : jsonResponse({
              choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            }),
        async (bodies) => {
          const baseUrl = "https://relay.example.test/v1";
          await new OpenAIJsonProvider({ baseUrl, model: "m", apiKey: "k" }).chat(messages, [], baseCfg, undefined, { cacheKey: "nexon-stable" });
          await new OpenAIResponsesProvider({ baseUrl, model: "m", apiKey: "k" }).chat(messages, [], baseCfg, undefined, { cacheKey: "nexon-stable" });
          if (optIn === undefined) {
            assert.equal("prompt_cache_key" in bodies[0], false, "default Chat Completions relay keeps the field out");
            assert.equal(bodies[1].prompt_cache_key, "nexon-stable", "Responses auto sends prompt_cache_key");
          } else {
            assert.equal(bodies[0].prompt_cache_key, "nexon-stable", "opted-in Chat Completions relay");
            assert.equal(bodies[1].prompt_cache_key, "nexon-stable", "Responses relay keeps prompt_cache_key");
          }
        },
      );
    }
  } finally {
    if (previous === undefined) delete process.env[PROMPT_CACHE_KEY_HOSTS_ENV];
    else process.env[PROMPT_CACHE_KEY_HOSTS_ENV] = previous;
  }
});

test("Anthropic puts one breakpoint on the last tool and stays within four", async () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "system prompt" },
    { role: "user", content: "hello" },
  ];
  await withFetch(
    () => anthropicOk(),
    async (bodies) => {
      const provider = new AnthropicProvider({ apiKeyEnv: "", baseUrl: "https://relay.example.test/v1", model: "claude-test" });
      await provider.chat(messages, tools, baseCfg);
      const body = bodies[0];
      const wireTools = body.tools as Array<Record<string, unknown>>;
      assert.equal(wireTools.length, tools.length);
      assert.equal("cache_control" in wireTools[0], false, "only the last tool carries the breakpoint");
      assert.deepEqual(wireTools.at(-1)?.cache_control, { type: "ephemeral" });
      const system = body.system as Array<Record<string, unknown>>;
      assert.deepEqual(system[0]?.cache_control, { type: "ephemeral" });
      assert.ok(countCacheControl(body) <= 4, "tools, system and conversation stay within four breakpoints");
    },
  );
});

test("Anthropic honors existing breakpoints and never exceeds the four-breakpoint budget", async () => {
  await withFetch(
    () => anthropicOk(),
    async (bodies) => {
      const provider = new AnthropicProvider({ apiKeyEnv: "", baseUrl: "https://relay.example.test/v1", model: "claude-test" });
      const twoMarked: ChatMessage[] = [
        { role: "system", content: "system prompt" },
        {
          role: "user",
          content: [
            { type: "text", text: "first", cache_control: { type: "ephemeral" } },
            { type: "text", text: "second", cache_control: { type: "ephemeral" } },
          ],
        },
      ];
      await provider.chat(twoMarked, tools, baseCfg);
      const withTwo = bodies[0];
      assert.deepEqual((withTwo.tools as Array<Record<string, unknown>>).at(-1)?.cache_control, { type: "ephemeral" });
      assert.deepEqual((withTwo.system as Array<Record<string, unknown>>)[0]?.cache_control, { type: "ephemeral" });
      assert.equal(countCacheControl(withTwo), 4, "two existing plus tools and system reach exactly four");

      const fourMarked: ChatMessage[] = [
        { role: "system", content: "system prompt" },
        {
          role: "user",
          content: [
            { type: "text", text: "a", cache_control: { type: "ephemeral" } },
            { type: "text", text: "b", cache_control: { type: "ephemeral" } },
            { type: "text", text: "c", cache_control: { type: "ephemeral" } },
            { type: "text", text: "d", cache_control: { type: "ephemeral" } },
          ],
        },
      ];
      await provider.chat(fourMarked, tools, baseCfg);
      const withFour = bodies[1];
      assert.equal("cache_control" in (withFour.tools as Array<Record<string, unknown>>).at(-1)!, false,
        "a full budget leaves no room for a tools breakpoint");
      const withFourSystem = withFour.system as Array<Record<string, unknown>>;
      assert.equal(withFourSystem[0]?.text, "system prompt", "the system prompt is still sent");
      assert.equal("cache_control" in withFourSystem[0]!, false, "a full budget leaves no room for a system breakpoint");
      assert.equal(countCacheControl(withFour), 4);
    },
  );
});

test("Anthropic cacheTail never marks a dynamic tail and stays safe on a single message", async () => {
  await withFetch(
    () => anthropicOk(),
    async (bodies) => {
      const provider = new AnthropicProvider({ apiKeyEnv: "", baseUrl: "https://relay.example.test/v1", model: "claude-test" });
      const single: ChatMessage[] = [{ role: "user", content: "only the volatile tail" }];
      await provider.chat(single, [], baseCfg, undefined, { cacheTail: 1 });
      assert.equal(countCacheControl(bodies[0]), 0, "the only message is the tail and is not marked");
      await provider.chat(single, [], baseCfg, undefined, { cacheTail: 5 });
      assert.equal(countCacheControl(bodies[1]), 0, "a tail longer than the transcript marks nothing");

      const two: ChatMessage[] = [
        { role: "user", content: "stable history" },
        { role: "user", content: "fresh tail" },
      ];
      await provider.chat(two, [], baseCfg, undefined, { cacheTail: 1 });
      const wire = bodies[2].messages as Array<{ content: Array<Record<string, unknown>> }>;
      assert.ok(wire[0].content.some((block) => block.cache_control), "the last stable message carries the breakpoint");
      assert.equal(countCacheControl(wire[1]), 0, "the tail message stays unmarked");
    },
  );
});

test("Anthropic drops cache_control breakpoints once a relay refuses the field and keeps working", async () => {
  await withFetch(
    (_url, _body, call) => {
      if (call === 1) {
        return jsonResponse({ error: { type: "invalid_request_error", message: "tools.0.cache_control: Extra inputs are not permitted" } }, 400);
      }
      if (call === 2) return anthropicOk("retried");
      return jsonResponse({ error: { type: "invalid_request_error", message: "max_tokens is required" } }, 400);
    },
    async (bodies) => {
      const provider = new AnthropicProvider({ apiKeyEnv: "", baseUrl: "https://relay.example.test/v1", model: "claude-test" });
      const messages: ChatMessage[] = [
        { role: "system", content: "system prompt" },
        { role: "user", content: "hello" },
      ];
      const reply = await provider.chat(messages, tools, baseCfg);
      assert.equal(reply.content, "retried");
      assert.ok(countCacheControl(bodies[0]) > 0, "the first call sent breakpoints");
      assert.equal(countCacheControl(bodies[1]), 0, "the retry strips every cache_control breakpoint");
      assert.equal((bodies[1].system as Array<Record<string, unknown>>)[0]?.text, "system prompt",
        "the retry still sends the system prompt");
    },
  );
});

test("An unrelated Anthropic shape error keeps the tools breakpoint and is not retried", async () => {
  await withFetch(
    () => jsonResponse({ error: { type: "invalid_request_error", message: "max_tokens is required" } }, 400),
    async (bodies) => {
      const provider = new AnthropicProvider({ apiKeyEnv: "", baseUrl: "https://relay.example.test/v1", model: "claude-test" });
      const messages: ChatMessage[] = [
        { role: "system", content: "system prompt" },
        { role: "user", content: "hello" },
      ];
      await assert.rejects(provider.chat(messages, tools, baseCfg), /HTTP 400/);
      assert.equal(bodies.length, 1, "an unrelated refusal is not retried");
      assert.deepEqual((bodies[0].tools as Array<Record<string, unknown>>).at(-1)?.cache_control, { type: "ephemeral" });
    },
  );
});
