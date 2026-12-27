import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController } from "../src/controller.js";
import { OpenAIChatProvider } from "../src/provider.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { resolveProvider } from "../src/providers/resolve.js";
import { saveProvider } from "../src/providers/store.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import { saveSettings, SessionStore } from "../src/session.js";
import { builtinToolDefinitions } from "../src/tools/index.js";
import { runWebsearch } from "../src/tools/websearch.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

const baseCfg: Config = {
  model: "cfg-model",
  apiBase: "http://127.0.0.1:1/v1",
  apiKeyEnv: "NEXON_TEST_NATIVE_SEARCH_NO_KEY",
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

function tmpHome(prefix = "nexon-native-search-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

interface Recorded {
  url: string;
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
      requests.push({ url: req.url ?? "", body });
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

function sse(res: http.ServerResponse, events: unknown[]): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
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

function bodyOf(request: Recorded): Record<string, unknown> {
  return JSON.parse(request.body) as Record<string, unknown>;
}

const ANTHROPIC_SEARCH_TOOL = { type: "web_search_20250305", name: "web_search", max_uses: 5 };

test("resolve carries a model's nativeSearch flag to the provider", () => {
  const home = tmpHome();
  try {
    saveProvider(home, {
      name: "Native",
      protocol: "anthropic",
      apiBase: "https://native.example.test/v1",
      models: [{ id: "with-search", nativeSearch: true }],
      defaultModel: "with-search",
    });
    const first = resolveProvider({ home, env: {} });
    assert.equal(first.nativeSearch, true);
    assert.ok(first.providerId);

    const profile = saveProvider(home, {
      name: "Native",
      protocol: "anthropic",
      apiBase: "https://native.example.test/v1",
      id: first.providerId,
      models: [{ id: "without-search" }],
      defaultModel: "without-search",
    });
    const off = resolveProvider({ home, env: {}, providerId: profile.id });
    assert.equal(off.nativeSearch, undefined, "an entry that declares nothing carries nothing");
  } finally {
    cleanup(home);
  }
});

test("Anthropic sends the server search tool only when the model declares nativeSearch", async () => {
  const server = await stub((_req, res) => {
    sendJson(res, 200, { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  try {
    const withSearch = new AnthropicProvider({
      apiKeyEnv: "", baseUrl: `${server.url}/v1`, model: "claude-test", nativeSearch: true,
    });
    await withSearch.chat(messages, tools, makeCfg());
    const on = bodyOf(server.requests[0]);
    assert.deepEqual((on.tools as unknown[])[1], ANTHROPIC_SEARCH_TOOL, "the server tool follows the client tools");
    assert.deepEqual(on.tool_choice, { type: "auto" });

    const without = new AnthropicProvider({
      apiKeyEnv: "", baseUrl: `${server.url}/v1`, model: "claude-test",
    });
    await without.chat(messages, tools, makeCfg());
    const off = bodyOf(server.requests[1]);
    assert.deepEqual(off.tools, [{
      name: "bash",
      description: "run a command",
      input_schema: { type: "object", properties: { command: { type: "string" } } },
      cache_control: { type: "ephemeral" },
    }], "the last client tool carries the tools cache breakpoint");
  } finally {
    await server.close();
  }
});

test("disableNativeSearch removes server search from Anthropic and Responses requests (side questions)", async () => {
  const server = await stub((_req, res) => {
    sendJson(res, 200, {
      content: [{ type: "text", text: "ok" }],
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });
  try {
    const anthropic = new AnthropicProvider({
      apiKeyEnv: "", baseUrl: `${server.url}/v1`, model: "claude-test", nativeSearch: true,
    });
    await anthropic.chat(messages, tools, makeCfg(), undefined, { disableNativeSearch: true });
    const anthropicBody = bodyOf(server.requests[0]);
    assert.deepEqual((anthropicBody.tools as Array<{ name?: string }>).map((row) => row.name), ["bash"],
      "no web_search server tool is added for a side question");
    assert.equal(JSON.stringify(anthropicBody).includes("web_search_20250305"), false);

    const responses = new OpenAIResponsesProvider({
      baseUrl: `${server.url}/v1`, model: "responses-model", nativeSearch: true,
    });
    await responses.chat(messages, tools, makeCfg(), undefined, { disableNativeSearch: true });
    const responseBody = bodyOf(server.requests[1]);
    assert.deepEqual((responseBody.tools as Array<{ name?: string; type?: string }>).map((row) => row.name ?? row.type), ["bash"],
      "no web_search_preview tool is added for a side question");
    assert.equal(JSON.stringify(responseBody).includes("web_search_preview"), false);
  } finally {
    await server.close();
  }
});

test("a refusal that names the server search tool retries without it and lets the built-in search back", async () => {
  // An endpoint that does not implement the server tool refuses the whole request. The call must
  // still answer, and the provider must stop claiming it searches on its own side.
  const server = await stub((_req, res) => {
    if (server.requests.length === 1) {
      sendJson(res, 400, { type: "error", error: { type: "invalid_request_error", message: "tools: unknown tool type web_search_20250305" } });
      return;
    }
    sendJson(res, 200, { content: [{ type: "text", text: "answered anyway" }], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  try {
    const provider = new AnthropicProvider({
      apiKeyEnv: "", baseUrl: `${server.url}/v1`, model: "claude-test", nativeSearch: true,
    });
    const reply = await provider.chat(messages, tools, makeCfg());
    assert.equal(reply.content, "answered anyway", "the conversation went on");
    assert.equal(server.requests.length, 2, "one retry, not a second answer");
    const first = bodyOf(server.requests[0]);
    const second = bodyOf(server.requests[1]);
    assert.deepEqual((first.tools as unknown[])[1], ANTHROPIC_SEARCH_TOOL, "the first call declares it");
    assert.equal((second.tools as unknown[]).length, 1, "the retry asks without it");
    assert.equal(provider.searchesItself, false, "the provider no longer claims to search on its own side");
  } finally {
    await server.close();
  }
});

test("a refusal that does not name the search tool keeps it and fails as before", async () => {
  const server = await stub((_req, res) => {
    sendJson(res, 400, { type: "error", error: { type: "invalid_request_error", message: "max_tokens is required" } });
  });
  try {
    const provider = new AnthropicProvider({
      apiKeyEnv: "", baseUrl: `${server.url}/v1`, model: "claude-test", nativeSearch: true,
    });
    await assert.rejects(provider.chat(messages, tools, makeCfg()), /HTTP 400/);
    assert.equal(server.requests.length, 1, "a refusal for another reason is not retried");
    assert.equal(provider.searchesItself, true, "search was not taken away for an unrelated refusal");
  } finally {
    await server.close();
  }
});

test("Responses retries without web_search_preview when the endpoint refuses it", async () => {
  const server = await stub((_req, res) => {
    if (server.requests.length === 1) {
      sendJson(res, 400, { error: { type: "invalid_request_error", message: "Unsupported tool type: web_search_preview" } });
      return;
    }
    sendJson(res, 200, {
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "still answered" }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });
  try {
    const provider = new OpenAIResponsesProvider({ baseUrl: `${server.url}/v1`, model: "responses-model", nativeSearch: true });
    const reply = await provider.chat(messages, tools, makeCfg());
    assert.equal(reply.content, "still answered");
    assert.equal(server.requests.length, 2);
    assert.equal((bodyOf(server.requests[1]).tools as unknown[]).length, 1, "the retry asks without the server tool");
    assert.equal(provider.searchesItself, false);
  } finally {
    await server.close();
  }
});

test("Anthropic reports a server search and echoes its blocks into the next request", async () => {
  const server = await stub((_req, res) => {
    if (server.requests.length > 1) {
      return sse(res, [
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "next" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_stop" },
      ]);
    }
    sse(res, [
      { type: "message_start", message: { usage: { input_tokens: 4 } } },
      {
        type: "content_block_start", index: 0,
        content_block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} },
      },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"nexon native search"}' } },
      { type: "content_block_stop", index: 0 },
      {
        type: "content_block_start", index: 1,
        content_block: {
          type: "web_search_tool_result", tool_use_id: "srvtoolu_1",
          content: [{ type: "web_search_result", title: "Nexon", url: "https://example.com/nexon" }],
        },
      },
      { type: "content_block_stop", index: 1 },
      { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Found it." } },
      { type: "content_block_stop", index: 2 },
      { type: "message_delta", usage: { output_tokens: 6 } },
      { type: "message_stop" },
    ]);
  });
  try {
    const provider = new AnthropicProvider({
      apiKeyEnv: "", baseUrl: `${server.url}/v1`, model: "claude-test", nativeSearch: true,
    });
    const events: Array<Record<string, unknown>> = [];
    const reply = await provider.chat(messages, tools, makeCfg(), (event) => {
      events.push(event as Record<string, unknown>);
    });

    assert.equal(reply.content, "Found it.");
    assert.equal(reply.toolCalls.length, 0, "a server search is never handed to the tool runner");
    assert.ok(Array.isArray(reply.native));
    assert.deepEqual(reply.native?.[0], {
      type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "nexon native search" },
    });
    assert.deepEqual(reply.native?.[1], {
      type: "web_search_tool_result", tool_use_id: "srvtoolu_1",
      content: [{ type: "web_search_result", title: "Nexon", url: "https://example.com/nexon" }],
    });

    const start = events.find((event) => event.type === "tool_start");
    assert.deepEqual(start, { type: "tool_start", name: "websearch", args: { query: "nexon native search" } });
    const end = events.find((event) => event.type === "tool_end");
    assert.deepEqual(end?.args, { query: "nexon native search" });
    assert.equal(end?.name, "websearch");
    assert.equal(end?.ok, true);
    assert.match(String(end?.output), /Nexon/);
    assert.match(String(end?.output), /https:\/\/example\.com\/nexon/);

    const transcript: ChatMessage[] = [
      { role: "user", content: "find nexon" },
      { role: "assistant", content: reply.content, native: reply.native },
      { role: "user", content: "continue" },
    ];
    await provider.chat(transcript, tools, makeCfg(), () => undefined);

    const next = bodyOf(server.requests[1]);
    const sent = next.messages as Array<Record<string, unknown>>;
    assert.deepEqual(sent[1], { role: "assistant", content: reply.native }, "the server blocks go back verbatim");
    assert.deepEqual(sent[1].content, [...(reply.native ?? [])]);
  } finally {
    await server.close();
  }
});

test("Responses sends the web search tool only when the model declares nativeSearch", async () => {
  const server = await stub((_req, res) => {
    sendJson(res, 200, {
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });
  try {
    const withSearch = new OpenAIResponsesProvider({
      baseUrl: `${server.url}/v1`, model: "responses-model", nativeSearch: true,
    });
    await withSearch.chat(messages, tools, makeCfg());
    const on = bodyOf(server.requests[0]);
    assert.deepEqual((on.tools as unknown[])[1], { type: "web_search_preview" });
    assert.equal(on.tool_choice, "auto");

    const without = new OpenAIResponsesProvider({
      baseUrl: `${server.url}/v1`, model: "responses-model",
    });
    await without.chat(messages, tools, makeCfg());
    const off = bodyOf(server.requests[1]);
    assert.deepEqual(off.tools, [{
      type: "function",
      name: "bash",
      description: "run a command",
      parameters: { type: "object", properties: { command: { type: "string" } } },
    }]);
  } finally {
    await server.close();
  }
});

test("Responses reports a server search and echoes its output items into the next request", async () => {
  const searchItem = {
    type: "web_search_call", id: "ws_1", status: "completed",
    action: { type: "search", query: "nexon native search" },
  };
  const messageItem = {
    type: "message", id: "msg_1", role: "assistant", status: "completed",
    content: [{
      type: "output_text", text: "Found it.", annotations: [{
        type: "url_citation", url: "https://example.com/nexon", title: "Nexon", start_index: 0, end_index: 8,
      }],
    }],
  };

  const server = await stub((_req, res) => {
    if (server.requests.length > 1) {
      return sse(res, [
        { type: "response.output_text.delta", delta: "next" },
        { type: "response.completed", response: { usage: { input_tokens: 2, output_tokens: 1 } } },
      ]);
    }
    sse(res, [
      { type: "response.output_item.added", output_index: 0, item: { ...searchItem, status: "in_progress" } },
      { type: "response.output_item.done", output_index: 0, item: searchItem },
      { type: "response.output_text.delta", delta: "Found it." },
      { type: "response.output_item.done", output_index: 1, item: messageItem },
      { type: "response.completed", response: { usage: { input_tokens: 4, output_tokens: 3 }, output: [searchItem, messageItem] } },
    ]);
  });
  try {
    const provider = new OpenAIResponsesProvider({
      baseUrl: `${server.url}/v1`, model: "responses-model", nativeSearch: true,
    });
    const events: Array<Record<string, unknown>> = [];
    const reply = await provider.chat(messages, tools, makeCfg(), (event) => {
      events.push(event as Record<string, unknown>);
    });

    assert.equal(reply.content, "Found it.");
    assert.equal(reply.toolCalls.length, 0, "a server search is never handed to the tool runner");
    assert.deepEqual(reply.native, [searchItem, messageItem]);

    const start = events.find((event) => event.type === "tool_start");
    assert.deepEqual(start, { type: "tool_start", name: "websearch", args: { query: "nexon native search" } });
    const end = events.find((event) => event.type === "tool_end");
    assert.deepEqual(end?.args, { query: "nexon native search" });
    assert.equal(end?.name, "websearch");
    assert.equal(end?.ok, true);
    assert.match(String(end?.output), /Nexon/);
    assert.match(String(end?.output), /https:\/\/example\.com\/nexon/);

    const transcript: ChatMessage[] = [
      { role: "user", content: "find nexon" },
      { role: "assistant", content: reply.content, native: reply.native },
      { role: "user", content: "continue" },
    ];
    await provider.chat(transcript, tools, makeCfg(), () => undefined);

    const next = bodyOf(server.requests[1]);
    const input = next.input as Array<Record<string, unknown>>;
    assert.deepEqual(input[1], searchItem, "the web_search_call item goes back verbatim");
    assert.deepEqual(input[2], messageItem);
    assert.deepEqual(input[3], { role: "user", content: [{ type: "input_text", text: "continue" }] });
  } finally {
    await server.close();
  }
});

class CaptureProvider implements Provider {
  tools: unknown[] = [];
  /** Every model call's offered tool names, oldest first. */
  every: string[][] = [];
  /** Set by a test that needs a model searching on the provider's own side. */
  searchesItself = false;
  /** Tool names the first reply asks the loader for, one loader call per entry. */
  constructor(private readonly load: string[][] = []) {}
  async chat(_messages: ChatMessage[], offered: unknown[]): Promise<ModelReply> {
    this.tools = offered;
    this.every.push(toolNames(offered));
    if (this.every.length === 1 && this.load.length > 0) {
      return {
        content: null,
        toolCalls: this.load.map((names, index) => ({
          id: `load-${index}`, name: "tool_search", arguments: { names },
        })),
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    }
    return { content: "done", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
  }
}

function toolNames(offered: unknown[]): string[] {
  return offered
    .map((definition) => {
      const fn = definition && typeof definition === "object"
        ? (definition as { function?: { name?: unknown } }).function
        : undefined;
      return typeof fn?.name === "string" ? fn.name : "";
    })
    .filter((name) => name !== "");
}

function withEnv(changes: Record<string, string | undefined>): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(changes)) {
    previous.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

test("the built-in websearch is loadable unless the person turned it off", async () => {
  const restore = withEnv({ NEXON_SEARCH_URL: undefined, NEXON_SEARCH_KEY: undefined });
  try {
    // No environment values and no settings: the built-in engines answer anonymously, so the
    // tool works and is offered once the loader has brought it into the request.
    const home = tmpHome();
    const first = new CaptureProvider([["websearch"]]);
    try {
      const agent = new Agent({ sessionDir: path.join(home, "session-a"), task: "hi", home, provider: first });
      await agent.run();
      assert.equal(first.every[0].includes("websearch"), false, "built-in sources: not in the first request");
      assert.ok(first.every[0].includes("tool_search"), "the first request carries the loader");
      assert.equal(first.every[1].includes("websearch"), true, "built-in sources: loaded for the next request");
    } finally {
      cleanup(home);
    }

    // The switch is the only thing that removes it when the model does not search by itself.
    const offHome = tmpHome();
    const second = new CaptureProvider([["websearch"], ["fetch"]]);
    try {
      saveSettings({ websearch_enabled: false }, offHome);
      const agent = new Agent({
        sessionDir: path.join(offHome, "session-b"), task: "hi", home: offHome, provider: second,
      });
      await agent.run();
      assert.equal(second.every[0].includes("websearch"), false, "switched off: not in the first request");
      const results = agent.transcript.get()
        .filter((message) => message.role === "tool").map((message) => String(message.content));
      assert.match(results[0], /not available in this session: websearch/, "the loader refuses the switched-off tool");
      assert.match(results[1], /loaded: fetch/);
      assert.equal(second.every[1].includes("websearch"), false, "switched off: still absent after the loader");
      assert.equal(second.every[1].includes("fetch"), true, "the other built-ins stay, once loaded");
    } finally {
      cleanup(offHome);
    }

    // A configured endpoint does not change the switch's default.
    const configuredHome = tmpHome();
    const third = new CaptureProvider([["websearch"]]);
    const restoreKey = withEnv({ NEXON_SEARCH_KEY: "sk-search-test-key" });
    try {
      saveSettings({ search_url: "https://search.example/api" }, configuredHome);
      const agent = new Agent({
        sessionDir: path.join(configuredHome, "session-c"), task: "hi", home: configuredHome, provider: third,
      });
      await agent.run();
      assert.equal(third.every[0].includes("websearch"), false, "settings search_url plus env key: not in the first request");
      assert.equal(third.every[1].includes("websearch"), true, "settings search_url plus env key: loaded for the next request");
    } finally {
      restoreKey();
      cleanup(configuredHome);
    }
  } finally {
    restore();
  }
});

test("a model that searches on the provider's own side cannot load the built-in websearch too", async () => {
  const restore = withEnv({ NEXON_SEARCH_URL: "https://search.example/api", NEXON_SEARCH_KEY: "sk-search-test-key" });
  try {
    // The built-in search is fully configured here, so the only reason to leave it out is that
    // the model already searches by itself: two tools for one job, and the model's own is the one
    // that sees the results.
    const home = tmpHome();
    const native = new CaptureProvider([["fetch"]]);
    native.searchesItself = true;
    try {
      const agent = new Agent({ sessionDir: path.join(home, "session-native"), task: "hi", home, provider: native });
      await agent.run();
      assert.equal(native.every[0].includes("websearch"), false, "the built-in search is not in the first request");
      assert.equal(native.every[0].includes("fetch"), false, "the lower-frequency tools wait for the loader");
      assert.ok(native.every[0].includes("tool_search"));
      assert.equal(native.every[1].includes("websearch"), false, "the built-in search is not offered beside the provider's own");
      assert.equal(native.every[1].includes("fetch"), true, "the other built-ins stay, once loaded");
    } finally {
      cleanup(home);
    }

    const plainHome = tmpHome();
    const plain = new CaptureProvider([["websearch"]]);
    try {
      const agent = new Agent({ sessionDir: path.join(plainHome, "session-plain"), task: "hi", home: plainHome, provider: plain });
      await agent.run();
      assert.equal(plain.every[0].includes("websearch"), false, "not in the first request");
      assert.equal(plain.every[1].includes("websearch"), true, "a model that does not search by itself still gets it, once loaded");
    } finally {
      cleanup(plainHome);
    }
  } finally {
    restore();
  }
});

test("a session wraps its provider for the trace and still leaves the built-in websearch out", async () => {
  const restore = withEnv({ NEXON_SEARCH_URL: "https://search.example/api", NEXON_SEARCH_KEY: "sk-search-test-key" });
  const root = tmpHome();
  const home = path.join(root, "home");
  // Beside the home, not inside it: a working folder that contains the home is refused.
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });

  const provider = new CaptureProvider([["fetch"]]);
  provider.searchesItself = true;
  const store = new SessionStore(home);
  const record = store.create(work);
  // The controller records every model call, so the provider it hands the agent is a wrapper: the
  // flag that says the model searches by itself has to survive that wrapper.
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  try {
    const idle = new Promise<void>((resolve) => {
      const off = controller.subscribe((ev) => {
        if (ev.type === "idle") {
          off();
          resolve();
        }
      });
    });
    assert.equal(controller.send("hi").result, "sent");
    await idle;
    assert.ok(provider.every.length > 1, "the turn reached the provider and loaded a tool");
    assert.equal(provider.every[0].includes("websearch"), false, "the built-in search is not in the first request");
    assert.equal(provider.every[0].includes("fetch"), false, "the lower-frequency tools wait for the loader");
    assert.ok(provider.every[0].includes("tool_search"));
    assert.equal(provider.every[1].includes("websearch"), false, "the built-in search is not offered beside the provider's own");
    assert.equal(provider.every[1].includes("fetch"), true, "the other built-ins stay, once loaded");
  } finally {
    controller.close();
    cleanup(root);
    restore();
  }
});

test("a provider that stops searching on its own side lets the built-in search back in mid-conversation", async () => {
  const restore = withEnv({ NEXON_SEARCH_URL: "https://search.example/api", NEXON_SEARCH_KEY: "sk-search-test-key" });
  const root = tmpHome();
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  // The provider is wrapped by the controller for the trace. The wrapper has to ask the provider
  // each time: a refusal at the endpoint takes the server tool away, and the built-in search must
  // come back rather than stay out for the rest of the conversation.
  const every: string[][] = [];
  const provider: Provider = {
    searchesItself: true,
    async chat(_messages: ChatMessage[], offered: unknown[]): Promise<ModelReply> {
      every.push(toolNames(offered));
      if (every.length === 1) return { content: null, toolCalls: [{ id: "a", name: "tool_search", arguments: { names: ["fetch"] } }], usage: { promptTokens: 1, completionTokens: 1 } };
      // The second call is where the endpoint's refusal would have set this.
      (provider as { searchesItself: boolean }).searchesItself = false;
      if (every.length === 2) return { content: null, toolCalls: [{ id: "b", name: "tool_search", arguments: { names: ["websearch"] } }], usage: { promptTokens: 1, completionTokens: 1 } };
      return { content: "done", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
    },
  };
  const store = new SessionStore(home);
  const record = store.create(work);
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  try {
    const idle = new Promise<void>((resolve) => {
      const off = controller.subscribe((ev) => {
        if (ev.type === "idle") {
          off();
          resolve();
        }
      });
    });
    assert.equal(controller.send("hi").result, "sent");
    await idle;
    assert.equal(every[1].includes("websearch"), false, "still out while the provider claims it searches itself");
    assert.ok(every.length >= 3, "the loader's second call was answered");
    assert.equal(every[2].includes("websearch"), true, "the built-in search is offered once the claim is gone");
  } finally {
    controller.close();
    cleanup(root);
    restore();
  }
});

test("without a URL or without a key the built-in tool is left out of the offered list", () => {
  const off = toolNames(builtinToolDefinitions({ websearch: false }));
  assert.equal(off.includes("websearch"), false);
  assert.equal(off.includes("fetch"), true, "the other built-ins stay");
  const on = toolNames(builtinToolDefinitions({ websearch: true }));
  assert.equal(on.includes("websearch"), true);
});

test("the built-in search takes its endpoint from settings when the env URL is absent", async () => {
  const seen: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    seen.push(String(input));
    return new Response(JSON.stringify({
      results: [{ title: "Nexon", url: "https://example.com/nexon", snippet: "s" }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const fromSettings = await runWebsearch({ query: "nexon" }, {
    env: { NEXON_SEARCH_KEY: "sk-settings-test" },
    settingsUrl: "https://search.example/api",
    fetchImpl,
  });
  assert.equal(fromSettings.ok, true, fromSettings.text);
  assert.equal(new URL(seen[0]).origin, "https://search.example");
  assert.equal(new URL(seen[0]).pathname, "/api");

  // The environment still wins when both are present. A different query keeps this a real call
  // rather than a cache hit from the first one.
  await runWebsearch({ query: "nexon env" }, {
    env: { NEXON_SEARCH_URL: "https://env.example/query", NEXON_SEARCH_KEY: "sk-settings-test" },
    settingsUrl: "https://search.example/api",
    fetchImpl,
  });
  assert.equal(new URL(seen[1]).origin, "https://env.example");
});

test("a conversation switched between wires never sends another provider's native blocks", async () => {
  // A provider-side search leaves blocks only that provider's API understands. The conversation can
  // be switched to another provider afterwards, and its next request must be one that wire accepts.
  const anthropicBlocks = [
    { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "nexon" } },
    { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] },
  ];
  const responsesItems = [
    { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "nexon" } },
  ];

  const chat = await stub((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
    res.write("data: [DONE]\n\n");
    res.end();
  });
  const messagesApi = await stub((_req, res) => {
    sendJson(res, 200, { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const responsesApi = await stub((_req, res) => {
    sendJson(res, 200, {
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });
  try {
    const fromAnthropic: ChatMessage[] = [
      { role: "user", content: "find it" },
      { role: "assistant", content: "Found it.", native: anthropicBlocks },
      { role: "user", content: "continue" },
    ];
    const fromResponses: ChatMessage[] = [
      { role: "user", content: "find it" },
      { role: "assistant", content: "Found it.", native: responsesItems },
      { role: "user", content: "continue" },
    ];

    await new OpenAIChatProvider({ baseUrl: `${chat.url}/v1`, model: "chat-model" })
      .chat(fromAnthropic, tools, makeCfg());
    const chatSent = bodyOf(chat.requests[0]).messages as Array<Record<string, unknown>>;
    assert.deepEqual(chatSent[1], { role: "assistant", content: "Found it." }, "chat completions gets the text only");
    assert.equal(JSON.stringify(chatSent).includes("server_tool_use"), false);

    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${messagesApi.url}/v1`, model: "claude-test" })
      .chat(fromResponses, tools, makeCfg());
    const messagesSent = bodyOf(messagesApi.requests[0]).messages as Array<Record<string, unknown>>;
    assert.deepEqual(
      messagesSent[1],
      { role: "assistant", content: [{ type: "text", text: "Found it." }] },
      "Messages gets its own blocks, rebuilt from the text",
    );
    assert.equal(JSON.stringify(messagesSent).includes("web_search_call"), false);

    await new OpenAIResponsesProvider({ baseUrl: `${responsesApi.url}/v1`, model: "responses-model" })
      .chat(fromAnthropic, tools, makeCfg());
    const input = bodyOf(responsesApi.requests[0]).input as Array<Record<string, unknown>>;
    assert.deepEqual(
      input[1],
      { role: "assistant", content: [{ type: "input_text", text: "Found it." }] },
      "Responses gets its own items, rebuilt from the text",
    );
    assert.equal(JSON.stringify(input).includes("server_tool_use"), false);
  } finally {
    await chat.close();
    await messagesApi.close();
    await responsesApi.close();
  }
});

test("a non-streaming Anthropic reply echoes its search blocks without an empty text block", async () => {
  const server = await stub((_req, res) => {
    sendJson(res, 200, {
      content: [
        // The API opens a reply with an empty text block; echoed back as it is, the next request
        // carries a block the API refuses.
        { type: "text", text: "" },
        { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "nexon" } },
        {
          type: "web_search_tool_result", tool_use_id: "srvtoolu_1",
          content: [{ type: "web_search_result", title: "Nexon", url: "https://example.com/nexon" }],
        },
        { type: "text", text: "Found it." },
      ],
      usage: { input_tokens: 3, output_tokens: 4 },
    });
  });
  try {
    const provider = new AnthropicProvider({
      apiKeyEnv: "", baseUrl: `${server.url}/v1`, model: "claude-test", nativeSearch: true,
    });
    const reply = await provider.chat(messages, tools, makeCfg());
    assert.equal(reply.content, "Found it.");
    assert.deepEqual((reply.native ?? []).map((block) => (block as { type: string }).type), [
      "server_tool_use", "web_search_tool_result", "text",
    ]);
    assert.equal(JSON.stringify(reply.native).includes('"text":""'), false);
  } finally {
    await server.close();
  }
});

test("a reply that only carried another wire's blocks is not sent at all", async () => {
  // A provider-side search round with no text and no tool calls: on the wire that produced it the
  // blocks are the reply, on every other wire there is nothing left to send. An assistant message
  // with `content: null` and no tool calls is refused by strict endpoints, so it is dropped.
  const chat = await stub((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
    res.write("data: [DONE]\n\n");
    res.end();
  });
  const messagesApi = await stub((_req, res) => {
    sendJson(res, 200, { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const responsesApi = await stub((_req, res) => {
    sendJson(res, 200, {
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });
  try {
    const anthropicBlocks = [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "nexon" } }];
    const responsesItems = [{ type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "nexon" } }];
    const withNative = (native: unknown[]): ChatMessage[] => [
      { role: "user", content: "find it" },
      { role: "assistant", content: null, native },
      { role: "user", content: "continue" },
    ];

    await new OpenAIChatProvider({ baseUrl: `${chat.url}/v1`, model: "chat-model" })
      .chat(withNative(anthropicBlocks), tools, makeCfg());
    const chatSent = bodyOf(chat.requests[0]).messages as unknown[];
    assert.equal(chatSent.length, 2, "chat completions gets the two user messages and nothing else");
    assert.equal(JSON.stringify(chatSent).includes("assistant"), false);

    await new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${messagesApi.url}/v1`, model: "claude-test" })
      .chat(withNative(responsesItems), tools, makeCfg());
    const messagesSent = bodyOf(messagesApi.requests[0]).messages as unknown[];
    assert.equal(messagesSent.length, 2);

    await new OpenAIResponsesProvider({ baseUrl: `${responsesApi.url}/v1`, model: "responses-model" })
      .chat(withNative(anthropicBlocks), tools, makeCfg());
    const input = bodyOf(responsesApi.requests[0]).input as unknown[];
    assert.equal(input.length, 2);
  } finally {
    await chat.close();
    await messagesApi.close();
    await responsesApi.close();
  }
});
