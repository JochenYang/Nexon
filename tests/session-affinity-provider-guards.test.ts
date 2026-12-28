import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { refusesRequestField, refusesUnknownField } from "../src/provider.ts";
import { providerForResolved } from "../src/providers/factory.ts";
import { setOAuthCredential } from "../src/providers/store.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { OpenAIResponsesProvider } from "../src/providers/responses.ts";
import type { ResolvedProvider } from "../src/providers/resolve.ts";
import type { OAuthDescriptor } from "../src/providers/oauth-types.ts";
import type { ChatMessage, Config } from "../src/types.ts";

const cfg: Config = { model: "m", apiBase: "", apiKeyEnv: "NEXON_TEST_NO_KEY", contextWindow: 100_000 } as Config;
const messages: ChatMessage[] = [{ role: "user", content: "hi" }];
const tools = [
  {
    type: "function",
    function: { name: "bash", description: "run", parameters: { type: "object", properties: {} } },
  },
];

function responsesOk(): Response {
  return new Response(JSON.stringify({
    status: "completed",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
    usage: { input_tokens: 1, output_tokens: 1 },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

function chatOk(): Response {
  return new Response(JSON.stringify({
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

function anthropicOk(): Response {
  return new Response(JSON.stringify({
    content: [{ type: "text", text: "ok" }],
    usage: { input_tokens: 1, output_tokens: 1 },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

function jsonError(status: number, message: string, type = "invalid_request_error"): Response {
  return new Response(JSON.stringify({ error: { type, message } }), { status });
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

test("withSessionAffinity exposes searchesItself dynamically after a rejection", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let calls = 0;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    calls += 1;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const toolList = Array.isArray(body.tools) ? body.tools as Array<Record<string, unknown>> : [];
    if (toolList.some((tool) => String(tool.type ?? "").includes("web_search"))) {
      return jsonError(400, "Invalid tool: web_search_preview is not supported");
    }
    return responsesOk();
  }) as typeof fetch;

  const resolved: ResolvedProvider = {
    providerId: "responses-relay",
    protocol: "openai-responses",
    apiBase: "https://relay.example.test/v1",
    apiKey: "test-key",
    model: "m",
    keySource: "store",
    nativeSearch: true,
  };
  const provider = providerForResolved(resolved);
  assert.equal(provider.searchesItself, true, "initial native-search capability is visible through the wrapper");
  await provider.chat(messages, [], { ...cfg, apiBase: resolved.apiBase });
  assert.equal(calls, 2, "the rejected search tool is retried once without it");
  assert.equal(provider.searchesItself, false, "a rejected search tool is visible through the wrapper");
});

test("Responses lets two concurrent prompt_cache_key rejections retry independently and remembers capability", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.prompt_cache_key !== undefined) {
      return jsonError(400, "Unrecognized request argument supplied: prompt_cache_key");
    }
    return responsesOk();
  }) as typeof fetch;

  const provider = new OpenAIResponsesProvider({ baseUrl: "https://relay.example.test/v1", apiKey: "k", model: "m" });
  const [a, b] = await Promise.all([
    provider.chat(messages, [], cfg, undefined, { cacheKey: "session-a" }),
    provider.chat(messages, [], cfg, undefined, { cacheKey: "session-b" }),
  ]);
  assert.equal(a.content, "ok");
  assert.equal(b.content, "ok");
  assert.equal(bodies.length, 4, "both concurrent requests retried once without the field");
  assert.equal(bodies.filter((body) => body.prompt_cache_key !== undefined).length, 2);
  assert.equal(bodies.filter((body) => body.prompt_cache_key === undefined).length, 2);

  await provider.chat(messages, [], cfg, undefined, { cacheKey: "session-c" });
  assert.equal("prompt_cache_key" in bodies.at(-1)!, false, "a genuine capability rejection is remembered");
});

test("Responses retries an invalid prompt_cache_key value once but does not permanently degrade", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.prompt_cache_key !== undefined) {
      return jsonError(400, "Invalid value for 'prompt_cache_key': must be a string");
    }
    return responsesOk();
  }) as typeof fetch;

  const provider = new OpenAIResponsesProvider({ baseUrl: "https://relay.example.test/v1", apiKey: "k", model: "m" });
  await provider.chat(messages, [], cfg, undefined, { cacheKey: "k-first" });
  assert.equal(bodies.length, 2, "the request retried once without the refused field");
  assert.equal(bodies[0].prompt_cache_key, "k-first");
  assert.equal("prompt_cache_key" in bodies[1], false);

  await provider.chat(messages, [], cfg, undefined, { cacheKey: "k-second" });
  assert.equal(bodies[2]?.prompt_cache_key, "k-second", "an ordinary parameter error is not remembered as a capability refusal");
  assert.equal(bodies.length, 4);
});

test("Responses never retries a prompt_cache_key refusal when the request carried no field", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return jsonError(400, "Unrecognized request argument supplied: prompt_cache_key");
  }) as typeof fetch;

  const provider = new OpenAIResponsesProvider({
    baseUrl: "https://relay.example.test/v1", apiKey: "k", model: "m", promptCacheKey: "off",
  });
  await assert.rejects(provider.chat(messages, [], cfg, undefined, { cacheKey: "k" }), /HTTP 400/);
  assert.equal(calls, 1, "a request without prompt_cache_key does not retry");
});

test("Anthropic lets two concurrent cache_control rejections retry independently and remembers capability", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (countCacheControl(body) > 0) {
      return jsonError(400, "tools.0.cache_control: Extra inputs are not permitted");
    }
    return anthropicOk();
  }) as typeof fetch;

  const provider = new AnthropicProvider({ apiKey: "k", baseUrl: "https://relay.example.test/v1", model: "m" });
  const [a, b] = await Promise.all([
    provider.chat(messages, tools, cfg),
    provider.chat(messages, tools, cfg),
  ]);
  assert.equal(a.content, "ok");
  assert.equal(b.content, "ok");
  assert.equal(bodies.length, 4, "both concurrent requests retried once without breakpoints");
  assert.equal(bodies.filter((body) => countCacheControl(body) > 0).length, 2);
  assert.equal(bodies.filter((body) => countCacheControl(body) === 0).length, 2);

  await provider.chat(messages, tools, cfg);
  assert.equal(countCacheControl(bodies.at(-1)), 0, "a genuine capability rejection is remembered");
});

test("Anthropic retries a breakpoint-count error once but does not permanently degrade", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (countCacheControl(body) > 0) {
      return jsonError(400, "cache_control: maximum 4 breakpoints exceeded");
    }
    return anthropicOk();
  }) as typeof fetch;

  const provider = new AnthropicProvider({ apiKey: "k", baseUrl: "https://relay.example.test/v1", model: "m" });
  await provider.chat(messages, tools, cfg);
  await provider.chat(messages, tools, cfg);
  assert.equal(bodies.length, 4, "each call retried once without breakpoints");
  assert.ok(countCacheControl(bodies[2]) > 0, "the breakpoint-count error was not remembered as a capability refusal");
});

test("Anthropic never retries a cache_control refusal when the request carried no breakpoints", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return jsonError(400, "cache_control: Extra inputs are not permitted");
  }) as typeof fetch;

  const provider = new AnthropicProvider({ apiKey: "k", baseUrl: "https://relay.example.test/v1", model: "m" });
  await assert.rejects(provider.chat(messages, [], cfg, undefined, { cacheTail: 1 }), /HTTP 400/);
  assert.equal(calls, 1, "a request without cache_control does not retry");
});

test("OAuthBackedProvider passes promptCacheKey mode through Chat, JSON fallback and Responses", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-oauth-pck-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const descriptor: OAuthDescriptor = {
    flow: "authorization-code",
    authorizeUrl: "https://auth.example.test/authorize",
    tokenUrl: "https://auth.example.test/token",
    clientId: "client-id",
    contract: "generic",
  };
  const providerId = "oauth-pck";
  setOAuthCredential(home, providerId, { accessToken: "oauth-token", obtainedAt: Date.now() });
  const resolved = (protocol: ResolvedProvider["protocol"], apiBase: string, promptCacheKey: "auto" | "on" | "off"): ResolvedProvider => ({
    providerId,
    protocol,
    apiBase,
    apiKey: null,
    model: "m",
    keySource: "none",
    oauth: { home, descriptor },
    promptCacheKey,
  });

  // Chat + JSON fallback with "off" on the official OpenAI host: neither transport may send the key.
  const offBodies: Array<Record<string, unknown>> = [];
  let offCall = 0;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    offBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    offCall += 1;
    if (offCall === 1) throw new Error("fetch failed");
    return chatOk();
  }) as typeof fetch;
  const offChat = providerForResolved(resolved("openai-chat", "https://api.openai.com/v1", "off"));
  const offReply = await offChat.chat(messages, [], cfg, undefined, { cacheKey: "oauth-key", maxRetries: 0 });
  assert.equal(offReply.content, "ok");
  assert.equal(offBodies.length, 2, "Chat failure fell back to the JSON transport");
  assert.equal("prompt_cache_key" in offBodies[0], false, "OAuth Chat honours promptCacheKey=off");
  assert.equal("prompt_cache_key" in offBodies[1], false, "OAuth JSON fallback honours promptCacheKey=off");

  // Chat + JSON fallback with "on" on a relay: both transports carry the field.
  const onBodies: Array<Record<string, unknown>> = [];
  let onCall = 0;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    onBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    onCall += 1;
    if (onCall === 1) throw new Error("fetch failed");
    return chatOk();
  }) as typeof fetch;
  const onChat = providerForResolved(resolved("openai-chat", "https://relay.example.test/v1", "on"));
  await onChat.chat(messages, [], cfg, undefined, { cacheKey: "oauth-key", maxRetries: 0 });
  assert.equal(onBodies.length, 2);
  assert.equal(onBodies[0].prompt_cache_key, "oauth-key", "OAuth Chat honours promptCacheKey=on");
  assert.equal(onBodies[1].prompt_cache_key, "oauth-key", "OAuth JSON fallback honours promptCacheKey=on");

  // Responses with "off" on the official host must not send the field.
  const responseBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    responseBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return responsesOk();
  }) as typeof fetch;
  const offResponses = providerForResolved(resolved("openai-responses", "https://api.openai.com/v1", "off"));
  const r = await offResponses.chat(messages, [], cfg, undefined, { cacheKey: "oauth-key" });
  assert.equal(r.content, "ok");
  assert.equal("prompt_cache_key" in responseBodies[0], false, "OAuth Responses honours promptCacheKey=off");
});

test("Anthropic cache_control retry strips only breakpoints, never tool schema or input fields", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    const tools = body.tools as Array<Record<string, unknown>>;
    if (tools.some(tool => tool.cache_control !== undefined)) {
      return jsonError(400, "Extra inputs are not permitted: cache_control");
    }
    return new Response(JSON.stringify({
      id: "msg_1", type: "message", role: "assistant", model: "m",
      content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const toolDef = {
    type: "function",
    function: {
      name: "custom_cache_tool",
      description: "takes a business field literally named cache_control",
      parameters: {
        type: "object",
        properties: { cache_control: { type: "string" }, keep: { type: "string" } },
        required: ["cache_control"],
      },
    },
  };
  const history = [
    { role: "user", content: "run it" },
    { role: "assistant", content: null, tool_calls: [{ id: "u1", name: "custom_cache_tool", arguments: { cache_control: "user-value", keep: "yes" } as never }] },
    { role: "tool", tool_call_id: "u1", content: "done" },
  ] as unknown as Parameters<AnthropicProvider["chat"]>[0];

  const provider = new AnthropicProvider({ baseUrl: "https://relay.example.test/v1", apiKey: "k", model: "m" });
  const result = await provider.chat(history, [toolDef], cfg, undefined, { cacheKey: "k" });
  assert.equal(result.content, "ok");
  assert.equal(bodies.length, 2, "the refused request retried once without breakpoints");
  const retryTools = bodies[1].tools as Array<Record<string, unknown>>;
  const schema = retryTools[0].input_schema as Record<string, unknown>;
  assert.deepEqual(Object.keys(schema.properties as object).sort(), ["cache_control", "keep"]);
  assert.deepEqual(schema.required, ["cache_control"]);
  const msgs = bodies[1].messages as Array<{ content: Array<Record<string, unknown>> }>;
  const toolUse = msgs.flatMap(m => m.content ?? []).find(block => block.type === "tool_use")!;
  assert.deepEqual(toolUse.input, { cache_control: "user-value", keep: "yes" });
});

const picture = { type: "image_url" as const, image_url: { url: `data:image/png;base64,${"AAAA".repeat(2048)}` } };
const withHistory: ChatMessage[] = [
  { role: "user", content: [picture, picture] },
  { role: "assistant", content: "ready" },
  { role: "user", content: "continue" },
];

test("Anthropic cache retry preserves the image count and byte budget", async (t) => {
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body));
    return bodies.length === 1 ? jsonError(400, "unknown field: cache_control") : anthropicOk();
  });
  const provider = new AnthropicProvider({ apiKey: null, baseUrl: "https://relay.example.test/v1" });
  const mediaLimits = { maxImagesPerRequest: 1, maxRequestBodyBytes: 10_000, maxImageBytes: 10_000 };
  await provider.chat(withHistory, [], cfg, undefined, { mediaLimits });
  assert.deepEqual(bodies.map(body => body.includes("cache_control")), [true, false]);
  assert.deepEqual(bodies.map(body => body.split('"type":"image"').length - 1), [1, 1]);
  assert.ok(bodies.every(body => Buffer.byteLength(body) <= mediaLimits.maxRequestBodyBytes));
});

test("Anthropic cache retry keeps history removed after a 413", async (t) => {
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body));
    if (bodies.length === 1) return jsonError(413, "Request too large");
    if (bodies.length === 2) return jsonError(422, "cache_control: maximum 4 breakpoints exceeded");
    return anthropicOk();
  });
  const provider = new AnthropicProvider({ apiKey: null, baseUrl: "https://relay.example.test/v1" });
  await provider.chat(withHistory, [], cfg);
  assert.deepEqual(bodies.map(body => body.includes('"type":"image"')), [true, false, false]);
  assert.deepEqual(bodies.map(body => body.includes("cache_control")), [true, true, false]);
});

test("Anthropic retries a system-only cache breakpoint rejection", async (t) => {
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return bodies.length === 1 ? jsonError(400, "unknown field: cache_control") : anthropicOk();
  });
  const provider = new AnthropicProvider({ apiKey: null, baseUrl: "https://relay.example.test/v1" });
  await provider.chat([{ role: "system", content: "keep me" }, ...messages], [], cfg, undefined, { cacheTail: 1 });
  assert.equal(countCacheControl(bodies[0].system), 1);
  assert.equal(countCacheControl(bodies[0].messages), 0);
  assert.deepEqual(bodies.map(countCacheControl), [1, 0]);
  assert.deepEqual(bodies[1].system, [{ type: "text", text: "keep me" }]);
});

test("Responses keeps a refused cache key out of a 413 retry but sends it on a new request", async (t) => {
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    if (bodies.length === 1) return jsonError(400, "Invalid value for prompt_cache_key");
    if (bodies.length === 2) return jsonError(413, "Request too large");
    return responsesOk();
  });
  const provider = new OpenAIResponsesProvider({ apiKey: null, baseUrl: "https://relay.example.test/v1" });
  await provider.chat(withHistory, [], cfg, undefined, { cacheKey: "first" });
  await provider.chat(messages, [], cfg, undefined, { cacheKey: "next" });
  assert.deepEqual(bodies.map(body => body.prompt_cache_key), ["first", undefined, undefined, "next"]);
  assert.deepEqual(bodies.map(body => JSON.stringify(body.input).includes('"input_image"')), [true, true, false, false]);
});

test("only a whole cache field name can trigger retry or be remembered as unsupported", () => {
  for (const field of ["prompt_cache_key", "cache_control"]) {
    for (const other of [`${field}_ttl`, `${field}_salt`, `old_${field}`, `${field}-mode`]) {
      const error = `unknown field: ${other}`;
      assert.equal(refusesUnknownField(400, error, field), false, other);
      assert.equal(refusesRequestField(400, error, field), false, other);
      assert.equal(refusesUnknownField(400, `${error}. Invalid value for ${field}`, field), false, other);
    }
    assert.equal(refusesUnknownField(400, `unknown field: '${field}'`, field), true);
    assert.equal(refusesUnknownField(422, `tools.0.${field}: Extra inputs are not permitted`, field), true);
  }
});

test("a placement or type error mentioning 'unknown' does not permanently disable caching", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.prompt_cache_key !== undefined && bodies.length === 1) {
      return jsonError(400, "prompt_cache_key: invalid placement; unknown key format in segment 3; not permitted here");
    }
    return responsesOk();
  }) as typeof fetch;
  const provider = new OpenAIResponsesProvider({ baseUrl: "https://relay.example.test/v1", apiKey: "k", model: "m" });
  await provider.chat(messages, [], cfg, undefined, { cacheKey: "k-one" });
  await provider.chat(messages, [], cfg, undefined, { cacheKey: "k-two" });
  assert.equal(bodies.length, 3);
  assert.equal(bodies[0].prompt_cache_key, "k-one");
  assert.equal(bodies[1].prompt_cache_key, undefined, "the refused request retries once without the field");
  assert.equal(bodies[2].prompt_cache_key, "k-two", "an ordinary validation error must not turn off prompt_cache_key for the session");
});
