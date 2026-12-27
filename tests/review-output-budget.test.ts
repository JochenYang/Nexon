import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { OpenAIChatProvider, OpenAIJsonProvider, type ChatOpts } from "../src/provider.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { GoogleGenerativeAIProvider } from "../src/providers/google.js";
import { GoogleInteractionsProvider } from "../src/providers/google-interactions.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import type { ChatMessage, Config } from "../src/types.js";

const baseCfg: Config = {
  model: "m",
  apiBase: "http://127.0.0.1:1/v1",
  apiKeyEnv: "NEXON_TEST_NO_KEY",
  workdir: "/tmp",
  bashTimeoutS: 5,
  toolOutputMaxChars: 1000,
  contextWindow: 0,
  maxTurns: 10,
  maxCostUsd: null,
  stallThreshold: 0,
  stallHardStop: 1,
  stallForceFinal: false,
  stallFinalTimeoutMs: 1000,
  recursionMaxDepth: 0,
  pricing: { input: 0, output: 0 },
};

const messages: ChatMessage[] = [{ role: "user", content: "hi" }];

function makeCfg(over: Partial<Config> = {}): Config {
  return { ...baseCfg, ...over };
}

function withReasoning(cfg: Config, effort: string): Config {
  return { ...cfg, reasoningEffort: effort } as Config;
}

interface Stub {
  url: string;
  bodies: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

function sendJson(res: http.ServerResponse, body: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function stub(handler: (res: http.ServerResponse) => void): Promise<Stub> {
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      bodies.push(raw ? JSON.parse(raw) as Record<string, unknown> : {});
      handler(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    bodies,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

const chatSse = (res: http.ServerResponse): void => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
};

const chatJson = (res: http.ServerResponse): void => sendJson(res, {
  choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: {},
});

const responsesJson = (res: http.ServerResponse): void => sendJson(res, {
  output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
  usage: {},
});

const anthropicJson = (res: http.ServerResponse): void => sendJson(res, {
  content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn",
  usage: {},
});

const geminiJson = (res: http.ServerResponse): void => sendJson(res, {
  candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
  usageMetadata: {},
});

const interactionsSse = (res: http.ServerResponse): void => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({
    event_type: "interaction.completed",
    interaction: { status: "completed", usage: {} },
  })}\n\n`);
  res.end();
};

test("Chat Completions caps max_tokens by provider limit, request limit and context window", async () => {
  const stream = await stub(chatSse);
  const json = await stub(chatJson);
  try {
    const cfg = makeCfg({ apiBase: stream.url, apiKeyEnv: "" });
    await new OpenAIChatProvider({ maxOutput: 1000 }).chat(messages, [], cfg, undefined, { maxOutput: 500 });
    await new OpenAIChatProvider({ maxOutput: 500 }).chat(messages, [], cfg, undefined, { maxOutput: 1000 });
    await new OpenAIChatProvider().chat(messages, [], cfg, undefined, { maxOutput: 700 });
    await new OpenAIChatProvider({ maxOutput: 900 }).chat(messages, [], cfg);
    await new OpenAIChatProvider({ maxOutput: 900 }).chat(messages, [], cfg, undefined, { maxOutput: 0 });
    await new OpenAIChatProvider({ maxOutput: 900 }).chat(messages, [], cfg, undefined, { maxOutput: -5 });
    await new OpenAIChatProvider({ maxOutput: 900 }).chat(messages, [], cfg, undefined, { maxOutput: 1.5 });
    await new OpenAIChatProvider({ maxOutput: 900 }).chat(messages, [], cfg, undefined, { maxOutput: Number.NaN });
    const limited = makeCfg({ apiBase: stream.url, apiKeyEnv: "", contextWindow: 400 });
    await new OpenAIChatProvider({ maxOutput: 1000 }).chat(messages, [], limited, undefined, { maxOutput: 900 });

    assert.equal(stream.bodies[0].max_tokens, 500);
    assert.equal(stream.bodies[1].max_tokens, 500);
    assert.equal(stream.bodies[2].max_tokens, 700);
    assert.equal(stream.bodies[3].max_tokens, 900);
    assert.equal(stream.bodies[4].max_tokens, 900, "zero is not a positive integer: keep the configured limit");
    assert.equal(stream.bodies[5].max_tokens, 900, "negative is ignored");
    assert.equal(stream.bodies[6].max_tokens, 900, "fractional is ignored");
    assert.equal(stream.bodies[7].max_tokens, 900, "NaN is ignored");
    assert.equal(stream.bodies[8].max_tokens, 400, "the request cannot exceed the context window");

    const jsonCfg = makeCfg({ apiBase: json.url, apiKeyEnv: "" });
    await new OpenAIJsonProvider({ maxOutput: 1000 }).chat(messages, [], jsonCfg, undefined, { maxOutput: 256 });
    await new OpenAIJsonProvider().chat(messages, [], jsonCfg, undefined, { maxOutput: 300 });
    assert.equal(json.bodies[0].max_tokens, 256);
    assert.equal(json.bodies[1].max_tokens, 300, "the non-streaming transport applies the request limit too");
  } finally {
    await stream.close();
    await json.close();
  }
});

test("Responses, Google Generative AI and Google Interactions apply the request output limit on their own fields", async () => {
  const responses = await stub(responsesJson);
  const gemini = await stub(geminiJson);
  const interactions = await stub(interactionsSse);
  try {
    const cfg = makeCfg({ apiKeyEnv: "" });
    await new OpenAIResponsesProvider({ baseUrl: responses.url, maxOutput: 1024 })
      .chat(messages, [], cfg, undefined, { maxOutput: 512 });
    await new OpenAIResponsesProvider({ baseUrl: responses.url })
      .chat(messages, [], cfg, undefined, { maxOutput: 2048 });
    assert.equal(responses.bodies[0].max_output_tokens, 512);
    assert.equal(responses.bodies[1].max_output_tokens, 2048);

    await new GoogleGenerativeAIProvider({ baseUrl: gemini.url, model: "gemini-2.5-pro", maxOutput: 4096 })
      .chat(messages, [], cfg, undefined, { maxOutput: 1000 });
    await new GoogleGenerativeAIProvider({ baseUrl: gemini.url, model: "gemini-2.5-pro" })
      .chat(messages, [], cfg, undefined, { maxOutput: 2000 });
    const geminiBodies = gemini.bodies.map((body) => body.generationConfig as Record<string, unknown>);
    assert.equal(geminiBodies[0].maxOutputTokens, 1000);
    assert.equal(geminiBodies[1].maxOutputTokens, 2000);

    await new GoogleInteractionsProvider({ baseUrl: interactions.url, model: "gemini-4-hydrogen", maxOutput: 4096 })
      .chat(messages, [], cfg, undefined, { maxOutput: 1000 });
    await new GoogleInteractionsProvider({ baseUrl: interactions.url, model: "gemini-4-hydrogen" })
      .chat(messages, [], cfg, undefined, { maxOutput: 2000 });
    const interactionBodies = interactions.bodies.map((body) => body.generation_config as Record<string, unknown>);
    assert.equal(interactionBodies[0].max_output_tokens, 1000);
    assert.equal(interactionBodies[1].max_output_tokens, 2000);
  } finally {
    await responses.close();
    await gemini.close();
    await interactions.close();
  }
});

test("Anthropic applies the request limit to max_tokens and keeps thinking strictly below the effective limit", async () => {
  const server = await stub(anthropicJson);
  try {
    const high = withReasoning(makeCfg({ apiKeyEnv: "" }), "high");
    const base = `${server.url}/v1`;
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: base, maxOutput: 8192 })
      .chat(messages, [], high, undefined, { maxOutput: 2048 });
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: base })
      .chat(messages, [], high, undefined, { maxOutput: 1024 });
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: base, maxOutput: 8192 })
      .chat(messages, [], high, undefined, { maxOutput: 16384 });
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: base })
      .chat(messages, [], high);
    const clamped = withReasoning(makeCfg({ apiKeyEnv: "", contextWindow: 4000 }), "high");
    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: base, maxOutput: 8192 })
      .chat(messages, [], clamped, undefined, { maxOutput: 7000 });

    const lowered = server.bodies[0] as { max_tokens: number; thinking?: { budget_tokens: number } };
    const small = server.bodies[1] as { max_tokens: number; thinking?: unknown };
    const raised = server.bodies[2] as { max_tokens: number; thinking?: { budget_tokens: number } };
    const unchanged = server.bodies[3] as { max_tokens: number; thinking?: { budget_tokens: number } };
    const capped = server.bodies[4] as { max_tokens: number; thinking?: { budget_tokens: number } };
    assert.equal(lowered.max_tokens, 2048);
    assert.equal(lowered.thinking?.budget_tokens, 1536, "a quarter of the effective limit is kept for the answer");
    assert.equal(small.max_tokens, 1024);
    assert.equal(small.thinking, undefined, "a limit that cannot fit a valid budget sends no thinking");
    assert.equal(raised.max_tokens, 8192, "a larger request never widens the configured limit");
    assert.equal(raised.thinking?.budget_tokens, 4096);
    assert.equal(unchanged.max_tokens, 32_000, "no limit keeps the existing default");
    assert.deepEqual(unchanged.thinking, { type: "enabled", budget_tokens: 4096 });
    assert.equal(capped.max_tokens, 4000, "the request cannot exceed the context window");
    assert.equal(capped.thinking?.budget_tokens, 3000, "thinking follows the clamped effective limit");
  } finally {
    await server.close();
  }
});

async function waitUntil(predicate: () => boolean, timeoutMs = 1000): Promise<boolean> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt >= timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

async function gatedStub(contentType: string, body: string): Promise<Stub & { release(): void }> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      res.writeHead(200, { "content-type": contentType });
      res.flushHeaders();
      await gate;
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    bodies: [],
    release,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

test("onResponse fires after successful headers and before the body is read in every HTTP protocol adapter", async () => {
  const cases: Array<{
    name: string;
    contentType: string;
    body: string;
    run: (base: string, opts: ChatOpts) => Promise<unknown>;
  }> = [
    {
      name: "openai-chat stream",
      contentType: "text/event-stream",
      body: `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      run: (base, opts) => new OpenAIChatProvider({ baseUrl: base, apiKey: "" })
        .chat(messages, [], makeCfg(), () => undefined, opts),
    },
    {
      name: "openai-chat json",
      contentType: "application/json",
      body: JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: {} }),
      run: (base, opts) => new OpenAIJsonProvider({ baseUrl: base, apiKey: "" }).chat(messages, [], makeCfg(), undefined, opts),
    },
    {
      name: "openai-responses",
      contentType: "application/json",
      body: JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: {} }),
      run: (base, opts) => new OpenAIResponsesProvider({ baseUrl: base, apiKey: "" }).chat(messages, [], makeCfg(), undefined, opts),
    },
    {
      name: "anthropic",
      contentType: "application/json",
      body: JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: {} }),
      run: (base, opts) => new AnthropicProvider({ baseUrl: `${base}/v1`, apiKey: "" }).chat(messages, [], makeCfg(), undefined, opts),
    },
    {
      name: "google-generative-ai",
      contentType: "application/json",
      body: JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: {} }),
      run: (base, opts) => new GoogleGenerativeAIProvider({ baseUrl: base, model: "gemini-2.5-pro", apiKey: "k" })
        .chat(messages, [], makeCfg(), undefined, opts),
    },
    {
      name: "google-interactions",
      contentType: "text/event-stream",
      body: `data: ${JSON.stringify({ event_type: "interaction.completed", interaction: { status: "completed", usage: {} } })}\n\n`,
      run: (base, opts) => new GoogleInteractionsProvider({ baseUrl: base, model: "gemini-4-hydrogen", apiKey: "k" })
        .chat(messages, [], makeCfg(), () => undefined, opts),
    },
  ];

  for (const row of cases) {
    const server = await gatedStub(row.contentType, row.body);
    let seen = false;
    let pending: Promise<unknown> | undefined;
    try {
      pending = row.run(server.url, { onResponse: () => { seen = true; } });
      const firedBeforeBody = await waitUntil(() => seen);
      assert.equal(firedBeforeBody, true, `${row.name}: onResponse must fire before the body is released`);
      server.release();
      await pending;
    } finally {
      server.release();
      await pending?.catch(() => undefined);
      await server.close();
    }
  }
});

test("onResponse does not fire for a non-successful HTTP response", async () => {
  const server = await stub((res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "boom" } }));
  });
  try {
    let calls = 0;
    await assert.rejects(
      new OpenAIJsonProvider({ baseUrl: server.url, apiKey: "" })
        .chat(messages, [], makeCfg(), undefined, { onResponse: () => { calls += 1; } }),
    );
    assert.equal(calls, 0);
  } finally {
    await server.close();
  }
});
