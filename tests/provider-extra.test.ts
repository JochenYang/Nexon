import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { FallbackProvider, OpenAIChatProvider, OpenAIJsonProvider, type Provider } from "../src/provider.js";
import { Agent } from "../src/agent.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import { modelsUrl } from "../src/providers/discovery.js";
import { providerForResolved } from "../src/providers/factory.js";
import { resolveProvider } from "../src/providers/resolve.js";
import { saveProvider } from "../src/providers/store.js";
import { PROVIDER_TEMPLATES } from "../src/providers/templates.js";
import { listModels } from "../src/providers/models.js";
import { sanitizeUrl, TraceCollector, withTrace, type TraceEntry } from "../src/trace.js";
import type { ChatMessage, Config, ModelReply, ReasoningEffort } from "../src/types.js";

const baseCfg: Config = {
  model: "m", apiBase: "http://127.0.0.1:1/v1", apiKeyEnv: "NEXON_TEST_NO_KEY", workdir: "/tmp",
  bashTimeoutS: 5, toolOutputMaxChars: 1000, contextWindow: 0, maxTurns: 10,
  maxCostUsd: null, stallThreshold: 0, stallHardStop: 1, stallForceFinal: false,
  stallFinalTimeoutMs: 1000, recursionMaxDepth: 0, pricing: { input: 0, output: 0 },
};

function makeCfg(over: Partial<Config> = {}): Config {
  return { ...baseCfg, ...over };
}

/** reasoningEffort is an opt-in extension field, not part of Config. */
function withReasoning(cfg: Config, effort: string): Config {
  return { ...cfg, reasoningEffort: effort } as Config;
}

function reply(text: string | null): ModelReply {
  return { content: text, toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
}

function httpError(status: number, message: string): Error {
  const err = new Error(message);
  (err as { status?: number }).status = status;
  return err;
}

function withEnv(name: string, value: string | undefined): () => void {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return () => {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  };
}

interface RecordedRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface StubServer {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

/** Local HTTP stub; every request body/headers is recorded for assertions. */
async function stub(handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void): Promise<StubServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ url: req.url ?? "", headers: req.headers, body });
      handler(req, res, body);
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

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

// ---------------------------------------------------------------------------
// listModels
// ---------------------------------------------------------------------------

test("listModels accepts { data: [...] } and sends the Authorization header", async () => {
  const restore = withEnv("NEXON_TEST_MODELS_KEY", "sk-test-models-key");
  const server = await stub((_req, res) => {
    sendJson(res, 200, { data: [{ id: "a", owned_by: "acme", created: 11 }, { id: "b" }] });
  });
  try {
    const models = await listModels(makeCfg({ apiBase: server.url, apiKeyEnv: "NEXON_TEST_MODELS_KEY" }));
    assert.deepEqual(models.map((m) => m.id), ["a", "b"]);
    assert.equal(models[0].ownedBy, "acme");
    assert.equal(models[0].created, 11);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].url, "/models");
    assert.equal(server.requests[0].headers.authorization, "Bearer sk-test-models-key");
  } finally {
    await server.close();
    restore();
  }
});

test("listModels accepts { models: [...] }", async () => {
  const server = await stub((_req, res) => {
    sendJson(res, 200, { models: [{ id: "m1" }, { id: "m2" }, { nope: true }] });
  });
  try {
    const models = await listModels(makeCfg({ apiBase: server.url, apiKeyEnv: "" }));
    assert.deepEqual(models.map((m) => m.id), ["m1", "m2"]);
    assert.equal(server.requests[0].headers.authorization, undefined, "no key env = no auth header");
  } finally {
    await server.close();
  }
});

test("listModels errors are readable and never contain the API key", async () => {
  const secret = "sk-very-secret-key-123456";
  const restore = withEnv("NEXON_TEST_FAIL_KEY", secret);
  const server = await stub((_req, res) => {
    sendJson(res, 500, { error: { message: `upstream rejected ${secret}` } });
  });
  try {
    const err = await listModels(makeCfg({ apiBase: server.url, apiKeyEnv: "NEXON_TEST_FAIL_KEY" }))
      .then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof Error);
    assert.match(err.message, /HTTP 500/);
    assert.ok(!err.message.includes(secret), "API key must not leak into the error");
  } finally {
    await server.close();
    restore();
  }
});

test("listModels rejects invalid JSON, unknown shapes and timeouts", async () => {
  const invalid = await stub((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("not json at all");
  });
  const unknownShape = await stub((_req, res) => sendJson(res, 200, { items: [] }));
  const slow = await stub((_req, res) => {
    setTimeout(() => {
      if (!res.writableEnded && !res.destroyed) sendJson(res, 200, { data: [] });
    }, 500);
  });
  try {
    await assert.rejects(listModels(makeCfg({ apiBase: invalid.url })), /invalid JSON/);
    await assert.rejects(listModels(makeCfg({ apiBase: unknownShape.url })), /unexpected model list shape/);
    await assert.rejects(listModels(makeCfg({ apiBase: slow.url }), { timeoutMs: 40 }), /timed out/);
  } finally {
    await invalid.close();
    await unknownShape.close();
    await slow.close();
  }
});

// ---------------------------------------------------------------------------
// FallbackProvider
// ---------------------------------------------------------------------------

class FakeProvider implements Provider {
  calls = 0;
  constructor(private readonly outcome: ModelReply | Error) {}
  async chat(): Promise<ModelReply> {
    this.calls++;
    if (this.outcome instanceof Error) throw this.outcome;
    return this.outcome;
  }
}
class PrimaryFake extends FakeProvider {}
class SecondaryFake extends FakeProvider {}

test("FallbackProvider falls back on 5xx and emits a fallback event", async () => {
  const primary = new PrimaryFake(httpError(500, "primary exploded"));
  const secondary = new SecondaryFake(reply("from secondary"));
  const events: Array<Record<string, unknown>> = [];
  const result = await new FallbackProvider(primary, secondary).chat(
    [],
    [],
    makeCfg(),
    (e) => events.push(e as Record<string, unknown>),
  );
  assert.equal(result.content, "from secondary");
  assert.equal(primary.calls, 1);
  assert.equal(secondary.calls, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "fallback");
  assert.equal(events[0].from, "PrimaryFake");
  assert.equal(events[0].to, "SecondaryFake");
  assert.match(String(events[0].reason), /primary exploded/);
});

test("FallbackProvider does not fall back on 4xx", async () => {
  const err = httpError(400, "HTTP 400: bad request");
  const primary = new PrimaryFake(err);
  const secondary = new SecondaryFake(reply("unused"));
  const events: unknown[] = [];
  await assert.rejects(
    new FallbackProvider(primary, secondary).chat([], [], makeCfg(), (e) => events.push(e)),
    (e: unknown) => e === err,
  );
  assert.equal(secondary.calls, 0);
  assert.equal(events.length, 0);
});

test("FallbackProvider surfaces the secondary error when both fail", async () => {
  const primary = new PrimaryFake(httpError(503, "primary down"));
  const secondary = new SecondaryFake(httpError(500, "secondary down"));
  const events: Array<Record<string, unknown>> = [];
  await assert.rejects(
    new FallbackProvider(primary, secondary).chat([], [], makeCfg(), (e) => events.push(e as Record<string, unknown>)),
    /secondary down/,
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "fallback");
  assert.match(String(events[0].reason), /primary down/, "primary reason is preserved on the event");
});

test("FallbackProvider does not replay a 4xx-shaped message that merely mentions stream", async () => {
  const err = new Error("HTTP 400: invalid stream option");
  const primary = new PrimaryFake(err);
  const secondary = new SecondaryFake(reply("unused"));
  const events: unknown[] = [];
  await assert.rejects(
    new FallbackProvider(primary, secondary).chat([], [], makeCfg(), (e) => events.push(e)),
    (e: unknown) => e === err,
  );
  assert.equal(secondary.calls, 0, "a request-shape error must not be replayed on the other provider");
  assert.equal(events.length, 0);
});

test("FallbackProvider still falls back on real transport symptoms without a status", async () => {
  const messages = [
    "fetch failed",
    "read ECONNRESET",
    "getaddrinfo ENOTFOUND gw.example",
    "getaddrinfo EAI_AGAIN gw.example",
    "connect ETIMEDOUT 10.0.0.1:443",
    "socket hang up",
    "stream terminated",
    "premature close",
    "empty response body",
    "request timed out",
    "network error",
  ];
  for (const message of messages) {
    const primary = new PrimaryFake(new Error(message));
    const secondary = new SecondaryFake(reply("from secondary"));
    const result = await new FallbackProvider(primary, secondary).chat([], [], makeCfg());
    assert.equal(result.content, "from secondary", `must fall back on: ${message}`);
  }
});

// ---------------------------------------------------------------------------
// withTrace / TraceCollector
// ---------------------------------------------------------------------------

test("withTrace records success with tokens, timing and a sanitized URL", async () => {
  const collector = new TraceCollector();
  const value = await withTrace(
    collector,
    { provider: "p", model: "m", url: "https://gw.example/v1/chat?token=secret&foo=1", stream: true },
    async () => ({ ok: true }),
    () => ({ status: 200, promptTokens: 3, completionTokens: 2, cachedPromptTokens: 1 }),
  );
  assert.deepEqual(value, { ok: true });
  const [entry] = collector.list();
  assert.equal(entry.provider, "p");
  assert.equal(entry.model, "m");
  assert.equal(entry.status, 200);
  assert.equal(entry.stream, true);
  assert.ok(entry.durationMs >= 0);
  assert.equal(entry.promptTokens, 3);
  assert.equal(entry.completionTokens, 2);
  assert.equal(entry.cachedPromptTokens, 1);
  assert.ok(!entry.url.includes("secret"), "sensitive query param removed");
  assert.ok(entry.url.includes("foo=1"), "harmless query param kept");
});

test("withTrace records sanitized, truncated failures and rethrows the original error", async () => {
  const collector = new TraceCollector();
  const original = new Error("HTTP 401: Bearer sk-test-123 rejected");
  await assert.rejects(
    withTrace(collector, { provider: "p", model: "m", url: "https://gw.example/v1/chat", stream: false }, async () => {
      throw original;
    }),
    (e: unknown) => e === original,
  );
  const [entry] = collector.list();
  assert.equal(entry.status, null);
  assert.ok(entry.error, "an error summary is recorded");
  assert.ok(!entry.error.includes("sk-test-123"), "credential fragment removed");
  assert.ok((entry.error ?? "").length <= 300);

  await assert.rejects(
    withTrace(collector, { provider: "p", model: "m", url: "https://gw.example/v1/chat", stream: false }, async () => {
      throw new Error("x".repeat(400));
    }),
  );
  assert.ok((collector.list()[0].error ?? "").length <= 300, "long errors are truncated");
});

test("TraceCollector is a newest-first ring buffer with a hard limit", () => {
  const collector = new TraceCollector(3);
  for (let i = 0; i < 5; i++) {
    const entry: TraceEntry = {
      at: i, provider: "p", model: "m", url: "u", status: 200, stream: false,
      attempts: 1, durationMs: 0, promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0,
    };
    collector.add(entry);
  }
  assert.equal(collector.list().length, 3);
  assert.deepEqual(collector.list().map((e) => e.at), [4, 3, 2]);
  collector.clear();
  assert.equal(collector.list().length, 0);
});

test("sanitizeUrl drops credential params whatever they are called", () => {
  const url = sanitizeUrl(
    "https://gw.example/v1/chat?api_key=A1&apikey=A2&access_token=A3&Authorization=A4&password=A5&client_secret=A6&foo=1",
  );
  for (const value of ["A1", "A2", "A3", "A4", "A5", "A6"]) {
    assert.equal(url.includes(value), false, `credential value ${value} must not survive`);
  }
  assert.ok(url.includes("foo=1"), "a harmless param is kept");

  // The textual fallback for a value that is not an absolute URL.
  assert.equal(sanitizeUrl("/v1/chat?api_key=A1&foo=1"), "/v1/chat?api_key=[redacted]&foo=1");
});

// ---------------------------------------------------------------------------
// AnthropicProvider
// ---------------------------------------------------------------------------

const ANTHROPIC_KEY_ENV = "NEXON_TEST_ANTHROPIC_KEY";

test("Anthropic: non-streaming text reply, system split out, usage mapped", async () => {
  const restore = withEnv(ANTHROPIC_KEY_ENV, "sk-ant-test-key");
  const server = await stub((_req, res) => {
    sendJson(res, 200, {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "pong" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 2 },
    });
  });
  try {
    const provider = new AnthropicProvider({ apiKeyEnv: ANTHROPIC_KEY_ENV, baseUrl: `${server.url}/v1` });
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ];
    const result = await provider.chat(messages, [], makeCfg({ model: "claude-test" }));

    assert.equal(result.content, "pong");
    // 10 fresh tokens and 2 read from cache: the request weighed 12, and 2 of them were cached.
    assert.deepEqual(result.usage, { promptTokens: 12, completionTokens: 4, cachedPromptTokens: 2 });

    const req = server.requests[0];
    assert.equal(req.url, "/v1/messages");
    assert.equal(req.headers["x-api-key"], "sk-ant-test-key");
    assert.equal(req.headers["anthropic-version"], "2023-06-01");
    const body = JSON.parse(req.body) as Record<string, unknown>;
    assert.equal(body.model, "claude-test");
    assert.deepEqual(body.system, [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
      "the system block carries its own breakpoint so tools and prompt stay cached");
    assert.equal(body.stream, undefined, "no onEvent = non-streaming");
    assert.deepEqual(body.messages, [{
      role: "user",
      content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }],
    }], "the last content block carries the conversation's cache breakpoint");
  } finally {
    await server.close();
    restore();
  }
});

test("Anthropic: cacheTail keeps the breakpoint on stable history before a per-call tail", async () => {
  const restore = withEnv(ANTHROPIC_KEY_ENV, "sk-ant-test-key");
  const server = await stub((_req, res) => {
    sendJson(res, 200, {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "pong" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 4 },
    });
  });
  try {
    const provider = new AnthropicProvider({ apiKeyEnv: ANTHROPIC_KEY_ENV, baseUrl: `${server.url}/v1` });
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "question" },
      { role: "assistant", content: "answer" },
      { role: "user", content: "environment changes every call" },
    ];
    await provider.chat(messages, [], makeCfg({ model: "claude-test" }), undefined, { cacheTail: 1 });

    const body = JSON.parse(server.requests[0].body) as {
      system: Array<Record<string, unknown>>;
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    assert.deepEqual(body.system[0].cache_control, { type: "ephemeral" });
    assert.deepEqual(body.messages[1].content[0].cache_control, { type: "ephemeral" },
      "the stable assistant message carries the conversation breakpoint");
    assert.equal(body.messages[2].content[0].cache_control, undefined,
      "the per-call context message stays after the breakpoint");
  } finally {
    await server.close();
    restore();
  }
});

test("Anthropic: tools, tool_use/tool_result blocks and image data URLs are converted", async () => {
  const server = await stub((_req, res) => {
    sendJson(res, 200, {
      type: "message",
      role: "assistant",
      content: [
        { type: "text", text: "calling" },
        { type: "tool_use", id: "tu1", name: "bash", input: { command: "pwd", timeout_s: 5 } },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 7, output_tokens: 3 },
    });
  });
  try {
    const provider = new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1` });
    const tools = [{
      type: "function",
      function: {
        name: "bash",
        description: "run a command",
        parameters: { type: "object", properties: { command: { type: "string" } } },
      },
    }];
    const messages: ChatMessage[] = [
      { role: "user", content: "start" },
      { role: "assistant", content: null, tool_calls: [{ id: "t1", name: "bash", arguments: { command: "ls" } }] },
      { role: "tool", content: "out", tool_call_id: "t1" },
      {
        role: "user",
        content: [
          { type: "text", text: "see" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
    ];
    const result = await provider.chat(messages, tools, makeCfg({ model: "claude-test" }));

    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].id, "tu1");
    assert.equal(result.toolCalls[0].name, "bash");
    assert.equal(result.toolCalls[0].arguments.command, "pwd");
    assert.equal(result.toolCalls[0].arguments.timeout_s, 5);

    const body = JSON.parse(server.requests[0].body) as {
      tools: Array<Record<string, unknown>>;
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    assert.deepEqual(body.tools[0], {
      name: "bash",
      description: "run a command",
      input_schema: { type: "object", properties: { command: { type: "string" } } },
      cache_control: { type: "ephemeral" },
    }, "the last tool carries the tools cache breakpoint");
    assert.deepEqual(body.messages[1].content[0], {
      type: "tool_use", id: "t1", name: "bash", input: { command: "ls" },
    });
    assert.equal(body.messages[2].role, "user");
    assert.deepEqual(body.messages[2].content[0], { type: "tool_result", tool_use_id: "t1", content: "out" });
    assert.deepEqual(body.messages[3].content[1], {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "AAAA" },
      cache_control: { type: "ephemeral" },
    }, "the last block of the last message carries the cache breakpoint");
  } finally {
    await server.close();
  }
});

test("Anthropic: streaming assembles text and partial tool JSON", async () => {
  const server = await stub((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    emit({ type: "message_start", message: { usage: { input_tokens: 7, output_tokens: 0, cache_read_input_tokens: 2 } } });
    emit({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    emit({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } });
    emit({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } });
    emit({ type: "content_block_stop", index: 0 });
    emit({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu2", name: "bash" } });
    emit({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"command":"ec' } });
    emit({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: 'ho hi"}' } });
    emit({ type: "content_block_stop", index: 1 });
    emit({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } });
    emit({ type: "message_stop" });
    res.end();
  });
  try {
    const provider = new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1` });
    const events: Array<Record<string, unknown>> = [];
    const result = await provider.chat(
      [{ role: "user", content: "go" }],
      [],
      makeCfg({ model: "claude-test" }),
      (e) => events.push(e as Record<string, unknown>),
    );

    const body = JSON.parse(server.requests[0].body) as Record<string, unknown>;
    assert.equal(body.stream, true);
    assert.equal(result.content, "Hello");
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].id, "tu2");
    assert.equal(result.toolCalls[0].arguments.command, "echo hi");
    // 7 fresh tokens and 2 read from cache: the request weighed 9, and 2 of them were cached.
    assert.deepEqual(result.usage, { promptTokens: 9, completionTokens: 9, cachedPromptTokens: 2 });
    assert.ok(events.some((e) => e.type === "delta" && e.text === "Hel"));
    assert.ok(events.some((e) => e.type === "tool_delta"));
  } finally {
    await server.close();
  }
});

test("Anthropic: provider adds thinking only when reasoning effort is set", async () => {
  const server = await stub((_req, res) => {
    sendJson(res, 200, { content: [{ type: "text", text: "ok" }], usage: {} });
  });
  try {
    const provider = new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1` });
    await provider.chat([{ role: "user", content: "hi" }], [], makeCfg());
    await provider.chat([{ role: "user", content: "hi" }], [], withReasoning(makeCfg(), "high"));

    const plain = JSON.parse(server.requests[0].body) as Record<string, unknown>;
    const thinking = JSON.parse(server.requests[1].body) as Record<string, unknown>;
    assert.equal(plain.thinking, undefined);
    assert.deepEqual(thinking.thinking, { type: "enabled", budget_tokens: 4096 });
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// Existing OpenAI provider regression
// ---------------------------------------------------------------------------

test("Chat Completions sends max_tokens only when the model entry sets an output limit", async () => {
  const streamed = await stub((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  const plain = await stub((_req, res) => sendJson(res, 200, {
    choices: [{ message: { role: "assistant", content: "ok" } }], usage: {},
  }));
  try {
    const cfg = makeCfg({ apiBase: streamed.url, apiKeyEnv: "" });
    await new OpenAIChatProvider({ maxOutput: 512 }).chat([{ role: "user", content: "hi" }], [], cfg);
    await new OpenAIChatProvider().chat([{ role: "user", content: "hi" }], [], cfg);
    const limited = JSON.parse(streamed.requests[0].body) as Record<string, unknown>;
    const unchanged = JSON.parse(streamed.requests[1].body) as Record<string, unknown>;
    assert.equal(limited.max_tokens, 512);
    assert.equal("max_tokens" in unchanged, false, "no limit = no field, as before");

    const jsonCfg = makeCfg({ apiBase: plain.url, apiKeyEnv: "" });
    await new OpenAIJsonProvider({ maxOutput: 256 }).chat([{ role: "user", content: "hi" }], [], jsonCfg);
    await new OpenAIJsonProvider().chat([{ role: "user", content: "hi" }], [], jsonCfg);
    const jsonLimited = JSON.parse(plain.requests[0].body) as Record<string, unknown>;
    const jsonUnchanged = JSON.parse(plain.requests[1].body) as Record<string, unknown>;
    assert.equal(jsonLimited.max_tokens, 256, "the non-streaming Chat transport uses the same field");
    assert.equal("max_tokens" in jsonUnchanged, false);
  } finally {
    await streamed.close();
    await plain.close();
  }
});

test("Responses sends max_output_tokens only when the model entry sets an output limit", async () => {
  const server = await stub((_req, res) => sendJson(res, 200, {
    output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
    usage: {},
  }));
  try {
    const cfg = makeCfg();
    await new OpenAIResponsesProvider({ baseUrl: server.url, maxOutput: 1024 })
      .chat([{ role: "user", content: "hi" }], [], cfg);
    await new OpenAIResponsesProvider({ baseUrl: server.url })
      .chat([{ role: "user", content: "hi" }], [], cfg);
    const limited = JSON.parse(server.requests[0].body) as Record<string, unknown>;
    const unchanged = JSON.parse(server.requests[1].body) as Record<string, unknown>;
    assert.equal(limited.max_output_tokens, 1024);
    assert.equal("max_output_tokens" in unchanged, false, "no limit = no field, as before");
  } finally {
    await server.close();
  }
});

test("Anthropic uses the output limit and keeps thinking strictly below it", async () => {
  const server = await stub((_req, res) => sendJson(res, 200, { content: [{ type: "text", text: "ok" }], usage: {} }));
  try {
    const high = withReasoning(makeCfg(), "high");
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1`, maxOutput: 2048 })
      .chat([{ role: "user", content: "hi" }], [], high);
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1` })
      .chat([{ role: "user", content: "hi" }], [], high);
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1`, maxOutput: 1024 })
      .chat([{ role: "user", content: "hi" }], [], high);
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1`, maxOutput: 8192 })
      .chat([{ role: "user", content: "hi" }], [], high);
    // A limit between 1025 and the level's budget: the answer keeps a quarter of the limit.
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1`, maxOutput: 3000 })
      .chat([{ role: "user", content: "hi" }], [], high);

    const lowered = JSON.parse(server.requests[0].body) as { max_tokens: number; thinking?: { budget_tokens: number } };
    const unchanged = JSON.parse(server.requests[1].body) as { max_tokens: number; thinking?: { budget_tokens: number } };
    const tooSmall = JSON.parse(server.requests[2].body) as { max_tokens: number; thinking?: unknown };
    const roomy = JSON.parse(server.requests[3].body) as { max_tokens: number; thinking?: { budget_tokens: number } };
    const between = JSON.parse(server.requests[4].body) as { max_tokens: number; thinking?: { budget_tokens: number } };
    assert.equal(lowered.max_tokens, 2048);
    assert.equal(
      lowered.thinking?.budget_tokens,
      1536,
      "a quarter of the limit is kept for the answer, not a single token",
    );
    assert.equal(unchanged.max_tokens, 32_000, "no limit sends a figure every model accepts, not a small cap");
    assert.deepEqual(unchanged.thinking, { type: "enabled", budget_tokens: 4096 });
    assert.equal(tooSmall.max_tokens, 1024);
    assert.equal(tooSmall.thinking, undefined, "a limit that cannot fit a valid budget sends no thinking at all");
    assert.equal(roomy.max_tokens, 8192);
    assert.equal(roomy.thinking?.budget_tokens, 4096, "a limit above the budget leaves it alone");
    assert.equal(between.max_tokens, 3000);
    assert.equal(between.thinking?.budget_tokens, 2250, "a limit inside the budget still reserves room for the answer");
  } finally {
    await server.close();
  }
});

test("a model's output limit resolves from its own profile entry and reaches the request", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-max-output-resolve-"));
  const server = await stub((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  try {
    const saved = saveProvider(home, {
      name: "Max Output Profile",
      protocol: "openai-chat",
      apiBase: `${server.url}/v1`,
      models: [{ id: "short", maxOutput: 300 }, { id: "long", maxOutput: 700 }, { id: "plain" }],
    });

    const long = resolveProvider({ home, env: {}, providerId: saved.id, model: "long" });
    assert.equal(long.model, "long");
    assert.equal(long.maxOutput, 700, "the limit comes from the model that was chosen");
    await providerForResolved(long).chat([{ role: "user", content: "hi" }], [], makeCfg());
    assert.equal((JSON.parse(server.requests[0].body) as Record<string, unknown>).max_tokens, 700);

    assert.equal(resolveProvider({ home, env: {}, providerId: saved.id, model: "short" }).maxOutput, 300);
    assert.equal(
      resolveProvider({ home, env: {}, providerId: saved.id, model: "plain" }).maxOutput,
      undefined,
      "a model without a limit resolves without the field",
    );
  } finally {
    await server.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a catalog output limit is planned with, and never sent to an endpoint that did not declare it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-catalog-output-"));
  const chat = await stub((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  // A relay that refuses the stream: the JSON transport is the one that answers, and its body counts.
  const relay = await stub((_req, res, body) => {
    if ((JSON.parse(body) as { stream?: boolean }).stream === true) {
      sendJson(res, 500, { error: { message: "stream not supported" } });
      return;
    }
    sendJson(res, 200, { choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: {} });
  });
  const responses = await stub((_req, res) => sendJson(res, 200, {
    output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
    usage: {},
  }));
  const anthropic = await stub((_req, res) => sendJson(res, 200, {
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  const bodyOf = (request: RecordedRequest): Record<string, unknown> => JSON.parse(request.body) as Record<string, unknown>;
  const ask = (): ChatMessage[] => [{ role: "user", content: "hi" }];
  const listed = () => [{ id: "vendor/capped" }, { id: "declared", maxOutput: 4096 }];
  try {
    fs.mkdirSync(path.join(home, "cache"), { recursive: true });
    fs.writeFileSync(path.join(home, "cache", "models-dev.json"), JSON.stringify({
      fetchedAt: Date.now(),
      models: { "vendor/capped": [{ contextWindow: 1000, maxOutput: 384_000 }] },
    }));
    const chatProfile = saveProvider(home, {
      name: "Catalog Chat",
      protocol: "openai-chat",
      apiBase: `${chat.url}/v1`,
      models: listed(),
    });
    const relayProfile = saveProvider(home, {
      name: "Catalog Relay",
      protocol: "openai-chat",
      apiBase: `${relay.url}/v1`,
      models: listed(),
    });
    const responsesProfile = saveProvider(home, {
      name: "Catalog Responses",
      protocol: "openai-responses",
      apiBase: `${responses.url}/v1`,
      models: listed(),
    });
    const anthropicProfile = saveProvider(home, {
      name: "Catalog Anthropic",
      protocol: "anthropic",
      apiBase: `${anthropic.url}/v1`,
      models: listed(),
    });

    const capped = resolveProvider({ home, env: {}, providerId: chatProfile.id, model: "vendor/capped" });
    assert.equal(capped.maxOutput, 384_000, "the catalog's figure is what the harness plans with");
    assert.equal(capped.declaredMaxOutput, undefined, "the endpoint itself declared nothing");
    await providerForResolved(capped).chat(ask(), [], makeCfg());
    assert.equal("max_tokens" in bodyOf(chat.requests[0]), false,
      "a number this endpoint never declared is not sent to it");

    const declared = resolveProvider({ home, env: {}, providerId: chatProfile.id, model: "declared" });
    assert.equal(declared.declaredMaxOutput, 4096);
    await providerForResolved(declared).chat(ask(), [], makeCfg());
    assert.equal(bodyOf(chat.requests[1]).max_tokens, 4096);

    // The same on the JSON transport, which is what answers when a relay refuses the stream.
    const relayCapped = resolveProvider({ home, env: {}, providerId: relayProfile.id, model: "vendor/capped" });
    await providerForResolved(relayCapped).chat(ask(), [], makeCfg(), undefined, { streamMaxRetries: 0 });
    assert.equal(relay.requests.length, 2, "the stream was refused and the JSON transport answered");
    assert.equal("max_tokens" in bodyOf(relay.requests[1]), false,
      "the JSON fallback sends no number the endpoint never declared");
    const relayDeclared = resolveProvider({ home, env: {}, providerId: relayProfile.id, model: "declared" });
    await providerForResolved(relayDeclared).chat(ask(), [], makeCfg(), undefined, { streamMaxRetries: 0 });
    assert.equal(bodyOf(relay.requests[3]).max_tokens, 4096);

    const cappedResponses = resolveProvider({ home, env: {}, providerId: responsesProfile.id, model: "vendor/capped" });
    await providerForResolved(cappedResponses).chat(ask(), [], makeCfg());
    assert.equal("max_output_tokens" in bodyOf(responses.requests[0]), false);
    const declaredResponses = resolveProvider({ home, env: {}, providerId: responsesProfile.id, model: "declared" });
    await providerForResolved(declaredResponses).chat(ask(), [], makeCfg());
    assert.equal(bodyOf(responses.requests[1]).max_output_tokens, 4096);

    // The Anthropic wire requires the field, so it carries the planned figure: the entry's own,
    // else the catalog's.
    const cappedAnthropic = resolveProvider({ home, env: {}, providerId: anthropicProfile.id, model: "vendor/capped" });
    assert.equal(cappedAnthropic.declaredMaxOutput, undefined);
    await providerForResolved(cappedAnthropic).chat(ask(), [], makeCfg());
    assert.equal(bodyOf(anthropic.requests[0]).max_tokens, 384_000);
    const declaredAnthropic = resolveProvider({ home, env: {}, providerId: anthropicProfile.id, model: "declared" });
    await providerForResolved(declaredAnthropic).chat(ask(), [], makeCfg());
    assert.equal(bodyOf(anthropic.requests[1]).max_tokens, 4096);
  } finally {
    await chat.close();
    await relay.close();
    await responses.close();
    await anthropic.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("OpenAIChatProvider request body is unchanged without reasoning effort and extended with it", async () => {
  const server = await stub((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  try {
    const provider = new OpenAIChatProvider();
    const cfg = makeCfg({ apiBase: server.url, apiKeyEnv: "" });
    await provider.chat([{ role: "user", content: "hi" }], [], cfg);
    await provider.chat([{ role: "user", content: "hi" }], [], withReasoning(cfg, "low"));

    const plain = JSON.parse(server.requests[0].body) as Record<string, unknown>;
    const withEffort = JSON.parse(server.requests[1].body) as Record<string, unknown>;
    assert.equal("reasoning_effort" in plain, false, "default body must not gain a reasoning field");
    assert.equal(plain.model, cfg.model);
    assert.equal(plain.stream, true);
    assert.equal(plain.temperature, 0);
    assert.deepEqual(plain.stream_options, { include_usage: true });
    assert.equal("tool_choice" in plain, false, "no tools means no tool_choice: some endpoints refuse an empty tools array");
    assert.equal("tools" in plain, false, "no tools means the tools field itself is omitted");
    assert.equal(withEffort.reasoning_effort, "low");
  } finally {
    await server.close();
  }
});

test("an effort the model was said not to have is left out of the request", async () => {
  const server = await stub((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  try {
    const provider = new OpenAIChatProvider();
    const saved = withReasoning(makeCfg({ apiBase: server.url, apiKeyEnv: "" }), "xhigh");
    const narrow = { ...saved, reasoningEfforts: ["high"] } as Config;
    await provider.chat([{ role: "user", content: "hi" }], [], narrow);
    await provider.chat([{ role: "user", content: "hi" }], [], { ...narrow, reasoningEffort: "high" } as Config);

    const leftOut = JSON.parse(server.requests[0].body) as Record<string, unknown>;
    const kept = JSON.parse(server.requests[1].body) as Record<string, unknown>;
    assert.equal("reasoning_effort" in leftOut, false, "a level the model does not have is not asked for");
    assert.equal(kept.reasoning_effort, "high", "one it has is sent as before");
  } finally {
    await server.close();
  }
});

test("a standalone Agent carries the model's levels into its requests", async () => {
  const server = await stub((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-agent-levels-"));
  try {
    saveProvider(home, {
      name: "Agent Levels",
      protocol: "openai-chat",
      apiBase: server.url,
      models: [
        { id: "high-only", efforts: ["high"] },
        { id: "no-levels", efforts: [] },
        { id: "any-level" },
      ],
    });
    const models = ["high-only", "no-levels", "any-level"];
    for (const [index, model] of models.entries()) {
      const agent = new Agent({
        sessionDir: path.join(home, `session-${index}`),
        task: "hi",
        home,
        configOverride: { model, reasoningEffort: "low", workdir: home },
      });
      await agent.run();
    }
    assert.equal(server.requests.length, 3);
    const [narrow, none, any] = server.requests.map(
      (request) => JSON.parse(request.body) as Record<string, unknown>,
    );
    assert.equal("reasoning_effort" in narrow, false, "a level the model does not have is not sent");
    assert.equal("reasoning_effort" in none, false, "a model with no levels sends none");
    assert.equal(any.reasoning_effort, "low", "a model that said nothing still sends the configured level");
  } finally {
    await server.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the levels above high are sent as named, and give Anthropic more room under its output limit", async () => {
  const server = await stub((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }, { delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  try {
    const provider = new OpenAIChatProvider();
    const cfg = makeCfg({ apiBase: server.url, apiKeyEnv: "" });
    await provider.chat([{ role: "user", content: "hi" }], [], withReasoning(cfg, "xhigh"));
    await provider.chat([{ role: "user", content: "hi" }], [], withReasoning(cfg, "max"));
    assert.equal((JSON.parse(server.requests[0].body) as Record<string, unknown>).reasoning_effort, "xhigh");
    assert.equal((JSON.parse(server.requests[1].body) as Record<string, unknown>).reasoning_effort, "max");
  } finally {
    await server.close();
  }

  const anthropic = await stub((_req, res) => {
    sendJson(res, 200, { content: [{ type: "text", text: "ok" }], usage: {} });
  });
  try {
    const provider = new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${anthropic.url}/v1` });
    const budgets: Array<[ReasoningEffort, number]> = [["high", 4096], ["xhigh", 6144], ["max", 7168]];
    for (const [level] of budgets) {
      await provider.chat([{ role: "user", content: "hi" }], [], withReasoning(makeCfg(), level));
    }
    for (const [index, [, budget]] of budgets.entries()) {
      const body = JSON.parse(anthropic.requests[index].body) as { thinking: { budget_tokens: number }; max_tokens: number };
      assert.equal(body.thinking.budget_tokens, budget);
      assert.ok(body.thinking.budget_tokens < body.max_tokens, `${budget} stays below the output limit`);
    }
  } finally {
    await anthropic.close();
  }
});

test("modelsUrl follows the protocol and the /v1 suffix", () => {
  assert.equal(modelsUrl("https://api.openai.com/v1", "openai-chat").toString(), "https://api.openai.com/v1/models");
  assert.equal(modelsUrl("https://api.openai.com/v1/", "openai-chat").toString(), "https://api.openai.com/v1/models");
  assert.equal(
    modelsUrl("https://api.openai.com/v1", "openai-responses").toString(),
    "https://api.openai.com/v1/models",
  );
  // Anthropic: a stored /v1 base keeps it; anything else gets /v1 inserted.
  assert.equal(
    modelsUrl("https://api.anthropic.com/v1", "anthropic").toString(),
    "https://api.anthropic.com/v1/models",
  );
  assert.equal(
    modelsUrl("https://api.z.ai/api/anthropic/", "anthropic").toString(),
    "https://api.z.ai/api/anthropic/v1/models",
  );
  assert.throws(() => modelsUrl("not-a-url", "openai-chat"), /Invalid URL/);
});

// The catalogue's order as it is published; kept in the test so a reordered or trimmed catalogue
// fails without needing the source list.
const TEMPLATE_IDS_IN_SOURCE_ORDER = [
  "zai-api",
  "zai-standard-api",
  "bigmodel-api",
  "bigmodel-standard-api",
  "moonshot-kimi",
  "kimi-code-cn",
  "kimi-code-intl",
  "minimax",
  "minimax-m-plan-cn",
  "deepseek",
  "qwen-alibaba-model-studio-cn",
  "qwen-alibaba-model-studio-intl",
  "qwen-coding-plan-cn",
  "qwen-token-plan-team-cn",
  "xiaomi-mimo",
  "xiaomi-mimo-token-plan",
  "tencent-tokenhub-cn",
  "tencent-tokenhub-intl",
  "volcengine-ark",
  "volcengine-coding-plan",
  "volcengine-agent-plan",
  "stepfun",
  "stepfun-step-plan",
  "openai",
  "anthropic",
  "xai",
  "siliconflow-cn",
  "openrouter",
  "opencode-go-responses",
  "opencode-go-messages",
  "opencode-go-chat",
  "opencode-zen-responses",
  "opencode-zen-messages",
  "opencode-zen-chat",
  "google-gemini",
  "google-ai-ultra",
  "groq",
  "mistral",
  "together",
  "fireworks",
  "perplexity",
  "cerebras",
  "baidu-qianfan",
  "moonshot-kimi-global",
  "minimax-global",
  "siliconflow-global",
  "aliyun-bailian-token-plan-cn",
  "longcat",
  "vercel-ai-gateway",
  "ollama-cloud",
  "ollama",
  "litellm",
  "lmstudio",
  "omlx",
  "gpustack",
  "mlx-serve",
  "llamacpp",
  "strata",
  "magnitude",
  "vllm",
  "iflytek-maas",
  "openhubs",
  "hinoki",
  "agnes",
  "open-design",
  "command-code",
  "tokenrhythm",
  "magpie",
  "meta",
  "teleai",
  "huaweicloud-token-plan",
  "huaweicloud-api",
  "qwen-token-plan",
  "qwencloud",
  "qwencloud-token-plan",
  "bedrock",
  "bedrock-mantle",
  "nous-portal",
  "openrouter-oauth",
  "minimax-oauth-cn",
  "minimax-oauth-global",
  "kimi-code-oauth",
  "nous-oauth",
  "github-copilot",
  "xai-subscription",
  "chatgpt-codex",
];

/** Strings that would look like a credential value rather than metadata. */
const KEY_LIKE_VALUE = /(?:^|[^a-z0-9])sk-[a-z0-9_-]{16,}/i;

test("provider templates mirror the built-in catalogue without credentials", () => {
  assert.equal(PROVIDER_TEMPLATES.length, 86);
  assert.deepEqual(PROVIDER_TEMPLATES.map((template) => template.id), TEMPLATE_IDS_IN_SOURCE_ORDER);

  const ids = new Set<string>();
  for (const template of PROVIDER_TEMPLATES) {
    assert.ok(!ids.has(template.id), `${template.id}: duplicate id`);
    ids.add(template.id);

    assert.ok(template.name.length > 0, `${template.id}: name`);
    assert.ok(template.nameEn.length > 0, `${template.id}: nameEn`);
    assert.ok(
      ["anthropic", "openai-chat", "openai-responses", "google-generative-ai", "google-interactions"].includes(template.protocol),
      `${template.id}: protocol`,
    );
    // Local runtimes listen on loopback over plain HTTP; every remote provider uses HTTPS.
    assert.match(template.apiBase, /^(?:https:\/\/[^/]+|http:\/\/127\.0\.0\.1:\d+)/, `${template.id}: apiBase`);
    if (template.keyUrl !== undefined) {
      assert.match(template.keyUrl, /^https:\/\//, `${template.id}: keyUrl`);
    }
    assert.ok((template.logoKey ?? "").length > 0, `${template.id}: logoKey`);
    if (template.models !== undefined) {
      assert.ok(Array.isArray(template.models) && template.models.length > 0, `${template.id}: models`);
      for (const model of template.models) {
        assert.ok(model.length > 0, `${template.id}: empty model id`);
      }
    }

    if (template.auth === "oauth") {
      const oauth = template.oauth;
      assert.ok(oauth, `${template.id}: oauth descriptor`);
      assert.equal(oauth.tokenUrl.startsWith("https://"), true, `${template.id}: tokenUrl https`);
      assert.ok(oauth.clientId.length > 0, `${template.id}: clientId`);
      if (oauth.flow === "device-code") {
        assert.match(oauth.deviceAuthorizationUrl ?? "", /^https:\/\//, `${template.id}: deviceAuthorizationUrl`);
        assert.equal(oauth.authorizeUrl, undefined, `${template.id}: no authorizeUrl for device-code`);
      } else {
        assert.match(oauth.authorizeUrl ?? "", /^https:\/\//, `${template.id}: authorizeUrl`);
        assert.equal(oauth.deviceAuthorizationUrl, undefined, `${template.id}: no deviceAuthorizationUrl for authorization-code`);
      }
      if (oauth.modelsDiscoveryUrl !== undefined) {
        assert.match(oauth.modelsDiscoveryUrl, /^https:\/\//, `${template.id}: modelsDiscoveryUrl`);
      }
      assert.equal(template.keyUrl, undefined, `${template.id}: oauth template has no keyUrl`);
    } else {
      assert.equal(template.auth, undefined, `${template.id}: no auth field on a keyed template`);
      assert.equal(template.oauth, undefined, `${template.id}: no oauth field on a keyed template`);
    }

    // The picker has no "official / other" sections any more: the template shape must not carry one.
    assert.equal("group" in template, false, `${template.id}: no group field`);
    // `docs` was removed: every template left it empty and no caller read it.
    assert.equal("docs" in template, false, `${template.id}: no unused docs field`);

    // A template carries no credential field; `keyUrl`/`logoKey` are metadata
    // and a key console path containing `apiKey` or `api-keys` is a URL, not a key.
    assert.ok(
      !Object.keys(template).some((field) => /^(api_?key|key|secret|token|password)$/i.test(field)),
      `${template.id}: no key field`,
    );
    const strings: unknown[] = [template.name, template.nameEn, template.note, ...(template.models ?? [])];
    for (const value of strings) {
      if (typeof value !== "string") continue;
      assert.doesNotMatch(value, KEY_LIKE_VALUE, `${template.id}: credential-shaped value`);
    }
  }

  assert.equal(PROVIDER_TEMPLATES.length, 86);
});

test("provider templates keep the catalogue's values for known entries", () => {
  const deepseek = PROVIDER_TEMPLATES.find((template) => template.id === "deepseek");
  assert.equal(deepseek?.apiBase, "https://api.deepseek.com/anthropic");
  assert.equal(deepseek?.protocol, "anthropic");
  assert.equal(deepseek?.keyUrl, "https://platform.deepseek.com/api_keys");
  assert.equal(deepseek?.logoKey, "deepseek");

  const openrouter = PROVIDER_TEMPLATES.find((template) => template.id === "openrouter");
  assert.equal(openrouter?.protocol, "anthropic");
  assert.equal(openrouter?.apiBase, "https://openrouter.ai/api");
  assert.equal(openrouter?.logoKey, "openrouter");
  assert.equal(openrouter?.models?.length, 70);

  // Only Coding-Plan and regional-API-key templates carry a note.
  const withNote = PROVIDER_TEMPLATES.filter((template) => template.note !== undefined).map((t) => t.id);
  assert.deepEqual(withNote, ["zai-api", "bigmodel-api", "google-ai-ultra", "bedrock", "bedrock-mantle"]);
});

test("every provider template logoKey is registered and local runtimes use loopback endpoints", () => {
  const logoSource = fs.readFileSync(
    new URL("../desktop/renderer/src/settings/provider-logo.tsx", import.meta.url),
    "utf8",
  );
  const assetsMatch = logoSource.match(/const ASSETS:[^=]+=\s*\{([\s\S]*?)\n\};/);
  assert.ok(assetsMatch, "ASSETS map present in provider-logo.tsx");
  const registeredKeys = new Set<string>();
  for (const match of assetsMatch[1].matchAll(/^\s*(?:"([^"]+)"|([a-z0-9-]+))\s*:/gm)) {
    registeredKeys.add(match[1] ?? match[2]);
  }
  for (const template of PROVIDER_TEMPLATES) {
    assert.ok(registeredKeys.has(template.logoKey), `${template.id}: logoKey "${template.logoKey}" missing from ASSETS`);
  }

  for (const id of ["ollama", "lmstudio", "omlx", "gpustack", "mlx-serve", "llamacpp", "strata", "magnitude", "litellm", "vllm", "magpie"]) {
    const template = PROVIDER_TEMPLATES.find((row) => row.id === id);
    assert.ok(template, `${id}: present`);
    assert.match(template.apiBase, /^http:\/\/127\.0\.0\.1:\d+\//, `${id}: loopback apiBase`);
  }
  const ollamaCloud = PROVIDER_TEMPLATES.find((row) => row.id === "ollama-cloud");
  assert.equal(ollamaCloud?.apiBase, "https://ollama.com/v1");

  // Dark monochrome marks must invert in dark theme so they remain legible on dark surfaces.
  for (const key of ["omlx", "strata", "magnitude", "tokenrhythm", "github-copilot", "hinoki", "open-design"]) {
    assert.match(assetsMatch[1], new RegExp(`(?:"${key}"|${key}):\\s*\\{[^}]*invertDark:\\s*true`), `${key}: invertDark enabled`);
  }

  // The HTTP server forces .svg assets to application/octet-stream attachments; every provider SVG
  // must stay small enough for Vite to inline as a data URI (< 4096 bytes) so <img> renders it.
  const iconsDir = new URL("../desktop/renderer/src/assets/provider-icons/", import.meta.url);
  for (const entry of fs.readdirSync(iconsDir)) {
    if (!entry.endsWith(".svg")) continue;
    const size = fs.statSync(new URL(entry, iconsDir)).size;
    assert.ok(size < 4096, `${entry}: SVG is ${size} bytes (>= 4096 inline limit); rasterize to PNG`);
  }
});

test("what the model thought is passed on as it arrives, and never becomes part of the reply", async () => {
  // Chat Completions while streaming: gateways name the thought `reasoning_content`.
  const streamed = await stub((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "Let me " } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "think." } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hi" } }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  const events: Array<{ type?: string; text?: string }> = [];
  try {
    const reply = await new OpenAIChatProvider().chat([{ role: "user", content: "hi" }], [], makeCfg({ apiBase: streamed.url, apiKeyEnv: "" }),
      (e) => events.push(e as { type: string; text: string }));
    assert.equal(reply.content, "Hi");
    assert.deepEqual(events.filter((e) => e.type === "reasoning_delta").map((e) => e.text), ["Let me ", "think."]);
  } finally {
    await streamed.close();
  }

  // Chat Completions without streaming: the thought comes whole with the message.
  const plain = await stub((_req, res) => sendJson(res, 200, {
    choices: [{ message: { role: "assistant", content: "Hi again", reasoning_content: "One thought." } }], usage: {},
  }));
  const whole: Array<{ type?: string; text?: string }> = [];
  try {
    const reply = await new OpenAIJsonProvider().chat([{ role: "user", content: "hi" }], [], makeCfg({ apiBase: plain.url, apiKeyEnv: "" }),
      (e) => whole.push(e as { type: string; text: string }));
    assert.equal(reply.content, "Hi again");
    assert.deepEqual(whole, [{ type: "reasoning_delta", text: "One thought." }]);
  } finally {
    await plain.close();
  }
});

test("Anthropic and Responses pass on what the model thought, as it arrives", async () => {
  const server = await stub((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (req.url?.startsWith("/v1/messages")) {
      const emit = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
      emit({ type: "message_start", message: { usage: { input_tokens: 3, output_tokens: 0 } } });
      emit({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "First, " } });
      emit({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "look." } });
      emit({ type: "content_block_stop", index: 0 });
      emit({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
      emit({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Done" } });
      emit({ type: "content_block_stop", index: 1 });
      emit({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } });
      emit({ type: "message_stop" });
    } else {
      res.write(`data: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", delta: "A summary." })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Done" })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
    }
    res.end();
  });
  const collect = () => {
    const events: Array<{ type?: string; text?: string }> = [];
    return { events, onEvent: (e: unknown) => events.push(e as { type: string; text: string }) };
  };
  try {
    const claude = collect();
    const anthropic = await new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1` })
      .chat([{ role: "user", content: "hi" }], [], makeCfg(), claude.onEvent);
    const responses = collect();
    const openai = await new OpenAIResponsesProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1` })
      .chat([{ role: "user", content: "hi" }], [], makeCfg(), responses.onEvent);
    assert.equal(anthropic.content, "Done");
    assert.equal(openai.content, "Done");
    assert.deepEqual(claude.events.filter((e) => e.type === "reasoning_delta").map((e) => e.text), ["First, ", "look."]);
    assert.deepEqual(responses.events.filter((e) => e.type === "reasoning_delta").map((e) => e.text), ["A summary."]);
  } finally {
    await server.close();
  }
});

// The speed shown for a turn is the answer's tokens; a provider that reports the thought apart lets
// that figure be exact instead of estimated from characters.
test("a chat wire that reports reasoning tokens keeps the figure on the usage", async () => {
  const server = await stub((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 100, completion_tokens_details: { reasoning_tokens: 60 } },
    })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  try {
    const provider = new OpenAIChatProvider();
    const result = await provider.chat([{ role: "user", content: "hi" }], [], makeCfg({ apiBase: server.url, apiKeyEnv: "" }));
    assert.equal(result.usage.completionTokens, 100);
    assert.equal(result.usage.reasoningTokens, 60, "the thought is 60 of the 100 output tokens");
  } finally {
    await server.close();
  }
});

test("OpenAIChatProvider surfaces SSE stream error payloads without retrying request-shape errors", async () => {
  let hits = 0;
  const server = await stub((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ error: { code: "invalid_request_error", message: "bad model sk-secret-999" } })}\n\n`);
    res.end();
  });
  try {
    const provider = new OpenAIChatProvider({ apiKey: "sk-secret-999" });
    await assert.rejects(
      provider.chat([{ role: "user", content: "hi" }], [], makeCfg({ apiBase: server.url }), undefined, { streamMaxRetries: 2 }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return msg.includes("bad model") && !msg.includes("sk-secret-999") && (err as { status?: number }).status === 400;
      },
    );
    assert.equal(hits, 1, "shape errors inside an SSE chunk must not trigger reconnects");
  } finally {
    await server.close();
  }
});

test("OpenAIJsonProvider joins array text content parts and Anthropic non-streaming skips thinking blocks cleanly", async () => {
  const server = await stub((req, res) => {
    if (req.url?.includes("/messages")) {
      sendJson(res, 200, {
        content: [
          { type: "thinking", thinking: "Step 1" },
          { type: "text", text: "Answer" },
        ],
        usage: { input_tokens: 5, output_tokens: 3 },
      });
      return;
    }
    sendJson(res, 200, {
      choices: [{ message: { content: [{ type: "text", text: "Hello " }, { type: "text", text: "world" }] }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    });
  });
  try {
    const jsonReply = await new OpenAIJsonProvider().chat([{ role: "user", content: "hi" }], [], makeCfg({ apiBase: server.url, apiKeyEnv: "" }));
    assert.equal(jsonReply.content, "Hello world");
    const claudeReply = await new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1` })
      .chat([{ role: "user", content: "hi" }], [], makeCfg());
    assert.equal(claudeReply.content, "Answer");
  } finally {
    await server.close();
  }
});
