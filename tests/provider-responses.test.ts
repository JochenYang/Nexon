import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { startServer, type RunningServer } from "../src/server.js";
import { SessionStore, saveSettings } from "../src/session.js";
import { providerForResolved } from "../src/providers/factory.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import { discoverProviderModels } from "../src/providers/discovery.js";
import { probeProvider } from "../src/providers/probe.js";
import { resolveProvider } from "../src/providers/resolve.js";
import {
  saveProvider,
  setKey,
  type ProviderProtocol,
} from "../src/providers/store.js";
import type { ChatMessage, Config } from "../src/types.js";

const baseCfg: Config = {
  model: "cfg-model",
  apiBase: "http://127.0.0.1:1/v1",
  apiKeyEnv: "NEXON_TEST_RESPONSES_NO_KEY",
  workdir: "/tmp",
  bashTimeoutS: 5,
  toolOutputMaxChars: 1000,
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

function makeCfg(over: Partial<Config> = {}): Config {
  return { ...baseCfg, ...over };
}

function tmpHome(prefix = "nexon-responses-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

interface Recorded {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface Stub {
  url: string;
  requests: Recorded[];
  close(): Promise<void>;
}

async function stub(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
): Promise<Stub> {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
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
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function sse(res: http.ServerResponse, lines: string[]): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const line of lines) res.write(`data: ${line}\n\n`);
  res.end();
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const tools = [{
  type: "function",
  function: {
    name: "bash",
    description: "run a command",
    parameters: { type: "object", properties: { command: { type: "string" } } },
  },
}];

const messages: ChatMessage[] = [
  { role: "system", content: "sys" },
  { role: "user", content: "hi" },
];

/** A profile whose apiBase points at the stub, with a stored (not env) key. */
function storedProfile(home: string, over: {
  name: string;
  protocol: ProviderProtocol;
  apiBase: string;
  model: string;
  key: string;
}): string {
  const profile = saveProvider(home, {
    name: over.name,
    protocol: over.protocol,
    apiBase: over.apiBase,
    defaultModel: over.model,
  });
  setKey(home, profile.id, over.key);
  return profile.id;
}

test("factory dispatches each protocol to its own path, body shape and stored key", async () => {
  const home = tmpHome();
  const server = await stub((req, res) => {
    if (req.url === "/v1/chat/completions") {
      return sse(res, [
        JSON.stringify({ choices: [{ delta: { content: "chat-ok" } }] }),
        JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }),
        "[DONE]",
      ]);
    }
    if (req.url === "/v1/messages") {
      return sse(res, [
        JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 3 } } }),
        JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "anthropic-ok" } }),
        JSON.stringify({ type: "message_delta", usage: { output_tokens: 2 } }),
        JSON.stringify({ type: "message_stop" }),
      ]);
    }
    if (req.url === "/v1/responses") {
      return sse(res, [
        JSON.stringify({ type: "response.output_text.delta", delta: "responses-ok" }),
        JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 4, output_tokens: 2 } } }),
      ]);
    }
    sendJson(res, 404, { error: "unexpected path" });
  });

  try {
    const chatId = storedProfile(home, {
      name: "Chat", protocol: "openai-chat", apiBase: `${server.url}/v1`,
      model: "chat-model", key: "plain-chat-secret-111111",
    });
    const anthropicId = storedProfile(home, {
      name: "Claude", protocol: "anthropic", apiBase: `${server.url}/v1`,
      model: "claude-model", key: "plain-anthropic-secret-222222",
    });
    const responsesId = storedProfile(home, {
      name: "Responses", protocol: "openai-responses", apiBase: `${server.url}/v1`,
      model: "responses-model", key: "plain-responses-secret-333333",
    });

    const cfg = makeCfg(); // Points nowhere on purpose: the profile must win.
    const run = async (providerId: string) => {
      const resolved = resolveProvider({ home, env: {}, providerId });
      assert.equal(resolved.keySource, "store");
      assert.equal(resolved.apiKey?.startsWith("plain-"), true);
      const events: unknown[] = [];
      const reply = await providerForResolved(resolved).chat(
        messages, tools, cfg, (event) => events.push(event),
      );
      assert.ok(events.length > 0, "streaming events reached onEvent");
      return reply;
    };

    assert.equal((await run(chatId)).content, "chat-ok");
    assert.equal((await run(anthropicId)).content, "anthropic-ok");
    assert.equal((await run(responsesId)).content, "responses-ok");

    const chat = server.requests.find((req) => req.url === "/v1/chat/completions")!;
    assert.equal(chat.headers.authorization, "Bearer plain-chat-secret-111111");
    const chatBody = JSON.parse(chat.body) as Record<string, unknown>;
    assert.equal(chatBody.model, "chat-model", "profile defaultModel wins over cfg.model");
    assert.equal(chatBody.stream, true);
    assert.equal((chatBody.messages as unknown[]).length, 2);

    const anthropic = server.requests.find((req) => req.url === "/v1/messages")!;
    assert.equal(anthropic.headers["x-api-key"], "plain-anthropic-secret-222222");
    assert.equal(anthropic.headers.authorization, undefined, "Anthropic does not send a bearer header");
    const anthropicBody = JSON.parse(anthropic.body) as Record<string, unknown>;
    assert.equal(anthropicBody.model, "claude-model");
    assert.deepEqual(anthropicBody.system, [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }]);
    assert.equal(anthropicBody.stream, true);

    const responses = server.requests.find((req) => req.url === "/v1/responses")!;
    assert.equal(responses.headers.authorization, "Bearer plain-responses-secret-333333");
    const responsesBody = JSON.parse(responses.body) as Record<string, unknown>;
    assert.equal(responsesBody.model, "responses-model");
    assert.equal(responsesBody.instructions, "sys", "system messages become top-level instructions");
    assert.equal(responsesBody.stream, true);
    assert.equal(responsesBody.temperature, undefined, "Responses has no temperature field here");
    assert.deepEqual((responsesBody.input as Array<Record<string, unknown>>)[0].content, [
      { type: "input_text", text: "hi" },
    ]);
    assert.deepEqual(responsesBody.tools, [{
      type: "function",
      name: "bash",
      description: "run a command",
      parameters: { type: "object", properties: { command: { type: "string" } } },
    }]);
  } finally {
    await server.close();
    cleanup(home);
  }
});

test("Responses streams text, tool arguments and cached usage; reasoning is opt-in", async () => {
  const home = tmpHome();
  const server = await stub((_req, res, body) => {
    const request = JSON.parse(body) as Record<string, unknown>;
    if (request.stream === true) {
      return sse(res, [
        JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_1", name: "bash" } }),
        JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"command":"ec' }),
        JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: 'ho hi"}' }),
        JSON.stringify({ type: "response.output_text.delta", delta: "run " }),
        JSON.stringify({
          type: "response.completed",
          response: { usage: { input_tokens: 12, output_tokens: 5, input_tokens_details: { cached_tokens: 3 } } },
        }),
      ]);
    }
    return sendJson(res, 200, {
      status: "completed",
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
        { type: "function_call", id: "item_2", call_id: "call_x", name: "bash", arguments: '{"command":"pwd"}' },
      ],
      usage: { input_tokens: 8, output_tokens: 4, input_tokens_details: { cached_tokens: 4 } },
    });
  });

  try {
    const id = storedProfile(home, {
      name: "Responses", protocol: "openai-responses", apiBase: `${server.url}/v1`,
      model: "responses-model", key: "plain-responses-secret-444444",
    });
    const resolved = resolveProvider({ home, env: {}, providerId: id });
    const provider = providerForResolved(resolved);
    const cfg = makeCfg({ reasoningEffort: "high" });

    const events: Array<Record<string, unknown>> = [];
    const streamed = await provider.chat(messages, tools, cfg, (event) =>
      events.push(event as Record<string, unknown>),
    );
    assert.equal(streamed.content, "run ");
    assert.equal(streamed.toolCalls.length, 1);
    assert.equal(streamed.toolCalls[0].id, "call_1");
    assert.equal(streamed.toolCalls[0].name, "bash");
    assert.equal(streamed.toolCalls[0].arguments.command, "echo hi");
    assert.deepEqual(streamed.usage, { promptTokens: 12, completionTokens: 5, cachedPromptTokens: 3 });
    assert.ok(events.some((event) => event.type === "delta" && event.text === "run "));
    assert.ok(events.some((event) => event.type === "tool_delta"));

    const streamBody = JSON.parse(server.requests[0].body) as Record<string, unknown>;
    assert.deepEqual(streamBody.reasoning, { effort: "high" });
    assert.equal(streamBody.model, "responses-model");

    // Without onEvent the same adapter reads the non-streaming JSON shape.
    const plain = await provider.chat(messages, tools, makeCfg());
    assert.equal(plain.content, "done");
    assert.equal(plain.toolCalls.length, 1);
    assert.equal(plain.toolCalls[0].id, "call_x");
    assert.equal(plain.toolCalls[0].arguments.command, "pwd");
    assert.deepEqual(plain.usage, { promptTokens: 8, completionTokens: 4, cachedPromptTokens: 4 });

    const plainBody = JSON.parse(server.requests[1].body) as Record<string, unknown>;
    assert.equal(plainBody.stream, undefined, "no onEvent = non-streaming");
    assert.equal(plainBody.reasoning, undefined, "no effort configured = no reasoning field");
  } finally {
    await server.close();
    cleanup(home);
  }
});

test("an unknown protocol is rejected instead of falling back to Chat Completions", () => {
  const home = tmpHome();
  try {
    assert.throws(
      () => saveProvider(home, {
        name: "Bad",
        protocol: "openai-completions" as unknown as ProviderProtocol,
        apiBase: "https://example.test/v1",
      }),
      /protocol must be/,
    );
  } finally {
    cleanup(home);
  }

  const resolved = {
    providerId: "odd",
    protocol: "openai-completions" as unknown as ProviderProtocol,
    apiBase: "https://example.test/v1",
    apiKey: "unused",
    model: "m",
    keySource: "store" as const,
  };
  assert.throws(() => providerForResolved(resolved), /Unsupported provider protocol: openai-completions/);
});

test("provider errors never echo the stored key (all three protocols)", async () => {
  const home = tmpHome();
  const server = await stub((_req, res) => {
    sendJson(res, 401, { error: { message: "the key sent was plain-secret-xyz-123456" } });
  });
  try {
    const protocols: Array<[ProviderProtocol, string]> = [
      ["openai-chat", "plain-secret-xyz-123456"],
      ["anthropic", "plain-secret-xyz-123456"],
      ["openai-responses", "plain-secret-xyz-123456"],
    ];
    for (const [index, [protocol, key]] of protocols.entries()) {
      const id = storedProfile(home, {
        name: `Denied ${index}`, protocol, apiBase: `${server.url}/v1`,
        model: "m", key,
      });
      const resolved = resolveProvider({ home, env: {}, providerId: id });
      let message = "";
      await assert.rejects(
        () => providerForResolved(resolved).chat(messages, tools, makeCfg()),
        (err: unknown) => {
          message = err instanceof Error ? err.message : String(err);
          return true;
        },
      );
      assert.match(message, /401/, `${protocol}: status is reported`);
      assert.ok(!message.includes(key), `${protocol}: the key must not appear in the error`);
      assert.ok(!JSON.stringify({ message }).includes(key));
    }
  } finally {
    await server.close();
    cleanup(home);
  }
});

test("an explicit unknown provider id fails instead of using the legacy key", () => {
  const home = tmpHome();
  const sessionDir = path.join(home, "session");
  try {
    assert.throws(
      () => new Agent({ sessionDir, task: "x", home, providerId: "does-not-exist" }),
      /Unknown provider: does-not-exist/,
    );
  } finally {
    cleanup(home);
  }
});

test("a model's profile context window becomes the session window", () => {
  const home = tmpHome();
  const sessionDir = path.join(home, "session");
  try {
    saveProvider(home, {
      name: "Windowed",
      protocol: "openai-chat",
      apiBase: "https://windowed.example.test/v1",
      models: [{ id: "windowed-model", contextWindow: 200000 }],
      defaultModel: "windowed-model",
    });
    const agent = new Agent({ sessionDir, task: "x", home });
    assert.equal(agent.cfg.contextWindow, 200000);

    // Without a profile window the configured value is untouched (default 0 here).
    const otherHome = tmpHome();
    try {
      saveProvider(otherHome, {
        name: "Plain",
        protocol: "openai-chat",
        apiBase: "https://plain-window.example.test/v1",
        models: [{ id: "plain-model" }],
        defaultModel: "plain-model",
      });
      const plain = new Agent({ sessionDir: path.join(otherHome, "session"), task: "x", home: otherHome });
      assert.equal(plain.cfg.contextWindow, 0);
    } finally {
      cleanup(otherHome);
    }
  } finally {
    cleanup(home);
  }
});

test("no provider profiles keeps the legacy Chat Completions path working", async () => {
  const home = tmpHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  const envName = "NEXON_TEST_LEGACY_PROVIDER_KEY";
  const previous = process.env[envName];
  process.env[envName] = "legacy-env-key-123";
  const server = await stub((_req, res) => {
    sse(res, [
      JSON.stringify({ choices: [{ delta: { content: "legacy-ok" } }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      "[DONE]",
    ]);
  });
  try {
    const agent = new Agent({
      sessionDir: path.join(home, "session"),
      task: "hi",
      home, // empty: no provider profiles
      configOverride: { workdir: work, apiBase: `${server.url}/v1`, apiKeyEnv: envName },
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(result.reply, "legacy-ok");
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].url, "/v1/chat/completions");
    assert.equal(server.requests[0].headers.authorization, "Bearer legacy-env-key-123");
  } finally {
    if (previous === undefined) delete process.env[envName];
    else process.env[envName] = previous;
    await server.close();
    cleanup(home);
  }
});

test("probe and discovery accept openai-responses and send the bearer header", async () => {
  const secret = "plain-responses-secret-666666";
  const server = await stub((_req, res) => {
    sendJson(res, 200, { data: [{ id: "resp-model" }] });
  });
  try {
    const probe = await probeProvider(
      { apiBase: `${server.url}/v1`, protocol: "openai-responses", apiKey: secret },
      { allowPrivate: true, timeoutMs: 2000 },
    );
    assert.equal(probe.ok, true);
    assert.equal(probe.status, 200);
    assert.ok(!JSON.stringify(probe).includes(secret));
    assert.equal(server.requests[0].url, "/v1/models");
    assert.equal(server.requests[0].headers.authorization, `Bearer ${secret}`);

    const models = await discoverProviderModels({
      apiBase: `${server.url}/v1`, protocol: "openai-responses", apiKey: secret,
    }, { resolver: async () => [{ address: "127.0.0.1", family: 4 }] });
    assert.deepEqual(models.map((model) => model.id), ["resp-model"]);
    assert.equal(server.requests[1].url, "/v1/models");
    assert.equal(server.requests[1].headers.authorization, `Bearer ${secret}`);
  } finally {
    await server.close();
  }
});

test("the web server sends a session to the Responses endpoint of its saved provider", async () => {
  const home = tmpHome();
  const project = tmpHome("nexon-project-");
  const server = await stub((req, res) => {
    if (req.url === "/v1/responses") {
      return sse(res, [
        JSON.stringify({ type: "response.output_text.delta", delta: "server-ok" }),
        JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 2, output_tokens: 1 } } }),
      ]);
    }
    sendJson(res, 404, { error: "unexpected path" });
  });
  let running: RunningServer | null = null;
  try {
    const profile = saveProvider(home, {
      name: "Responses", protocol: "openai-responses", apiBase: `${server.url}/v1`,
      defaultModel: "responses-model",
    });
    setKey(home, profile.id, "plain-server-secret-555555");
    saveSettings({ provider: profile.id, model: "responses-model" }, home);

    running = await startServer({ store: new SessionStore(home), mcp: false });
    const url = new URL(running.url);
    const token = url.searchParams.get("token") ?? "";
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    const made = await (await fetch(`${url.origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd: project }),
    })).json() as { id: string };
    assert.ok(made.id);

    const response = await fetch(`${url.origin}/api/sessions/${made.id}/events`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const posted = await fetch(`${url.origin}/api/sessions/${made.id}/message`, {
      method: "POST", headers, body: JSON.stringify({ text: "hi" }),
    });
    assert.equal(posted.status, 200);

    let buffer = "";
    let sawDone = false;
    while (!sawDone) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let at: number;
      while ((at = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const line = block.split("\n").find((row) => row.startsWith("data: "));
        if (!line) continue;
        const event = JSON.parse(line.slice(6)) as Record<string, unknown>;
        if (event.type === "turn_end") sawDone = true;
      }
    }
    await reader.cancel();
    assert.equal(sawDone, true, "the turn ended");

    const hit = server.requests.find((req) => req.url === "/v1/responses");
    assert.ok(hit, "the session used the Responses endpoint");
    assert.equal(hit.headers.authorization, "Bearer plain-server-secret-555555");
    const body = JSON.parse(hit.body) as Record<string, unknown>;
    assert.equal(body.model, "responses-model");
  } finally {
    running?.hub.close();
    running?.http.closeAllConnections?.();
    if (running) await new Promise<void>((resolve) => running!.http.close(() => resolve()));
    await server.close();
    cleanup(home);
  }
});

test("non-streaming Responses treats a null error field as success, not a failure", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "resp_null_error",
      object: "response",
      status: "completed",
      error: null,
      incomplete_details: null,
      output: [{ id: "m1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "non-stream ok", annotations: [] }] }],
      usage: { input_tokens: 40, output_tokens: 5, total_tokens: 45, input_tokens_details: { cached_tokens: 32 } },
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const provider = new OpenAIResponsesProvider({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "m" });
    const reply = await provider.chat([{ role: "user", content: "hi" }], [], baseCfg, undefined);
    assert.equal(reply.content, "non-stream ok");
    assert.equal(reply.usage?.cachedPromptTokens, 32);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
