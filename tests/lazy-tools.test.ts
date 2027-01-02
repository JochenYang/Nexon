import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { OpenAIChatProvider, type Provider } from "../src/provider.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import { RUNTIME_PROMPT, TOOL_SEARCH_NAME, TOOL_SEARCH_TOOL } from "../src/prompt.js";
import { saveSettings } from "../src/session.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function toolNames(tools: unknown[]): string[] {
  return tools
    .map((tool) => (tool as { function?: { name?: unknown } }).function?.name)
    .filter((name): name is string => typeof name === "string");
}

/** The first request every ordinary session makes: the shell, the file tools and the loader. */
const FIRST_REQUEST = ["agent", "send_message", "goal", "bash", "code", "read", "write", "edit", "grep", "find", "computer", "plugin", "update_steps", TOOL_SEARCH_NAME];

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage };
}

function agentFor(
  home: string,
  work: string,
  provider: Provider,
  extra: { lazyTools?: boolean; resume?: boolean; allowedTools?: string[] } = {},
): Agent {
  // These tests describe per-load tool arrays; the freeze window (on by default) is covered in
  // tests/borrowings-3-phase2.test.ts.
  saveSettings({ tool_window_freeze: false }, home);
  return new Agent({
    sessionDir: path.join(home, "session"),
    task: "hello",
    provider,
    home,
    configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 10, stallThreshold: 0 } as Partial<Config>,
    ...extra,
  });
}

test("the first request carries only the core tools and the loader; a loaded tool arrives next", async () => {
  const root = tmpDir("nexon-lazy-first-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    const snapshots: string[][] = [];
    let calls = 0;
    const provider: Provider = {
      async chat(_messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
        snapshots.push(toolNames(tools));
        calls += 1;
        if (calls === 1) {
          return reply(null, [{
            id: "t1", name: TOOL_SEARCH_NAME, arguments: { names: ["fetch", "websearch"] },
          }]);
        }
        return reply("done");
      },
    };

    const agent = agentFor(root, work, provider);
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(snapshots.length, 2, "a second call follows the load");

    // The request body's tool list is the snapshot: nothing lower-frequency is in the first one.
    assert.deepEqual(snapshots[0], FIRST_REQUEST);
    assert.ok(!snapshots[0].includes("fetch"));
    assert.ok(!snapshots[0].includes("websearch"));
    assert.ok(!snapshots[0].includes("session_search"));

    assert.ok(snapshots[1].includes("fetch"), "the loaded fetch is offered on the next request");
    assert.ok(snapshots[1].includes("websearch"), "both names were loaded in one call");
    assert.equal(snapshots[1].includes("session_search"), false, "a name not asked for stays out");
    assert.deepEqual(snapshots[1].filter((name) => snapshots[0].includes(name)), FIRST_REQUEST,
      "the core tools and the loader stay in the same order");
  } finally {
    cleanup(root);
  }
});

test("an unknown name does not cancel the names that can be loaded", async () => {
  const root = tmpDir("nexon-lazy-unknown-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    const snapshots: string[][] = [];
    let calls = 0;
    const provider: Provider = {
      async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
        snapshots.push(toolNames(tools));
        calls += 1;
        if (calls === 1) {
          return reply(null, [{
            id: "t1", name: TOOL_SEARCH_NAME, arguments: { names: ["fetch", "not_a_tool"] },
          }]);
        }
        const result = messages.find((message) => message.role === "tool" && message.tool_call_id === "t1");
        const text = String(result?.content ?? "");
        assert.match(text, /unknown tool: not_a_tool/, "the unknown name is named");
        assert.match(text, /loaded: fetch/, "the name that exists is loaded anyway");
        return reply("done");
      },
    };

    const agent = agentFor(root, work, provider);
    assert.equal((await agent.run()).status, "done");
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[1].includes("fetch"), true, "one wrong name does not hide the tool that was asked for");
  } finally {
    cleanup(root);
  }
});

test("calling a tool that was not loaded is refused and says which tool loads it", async () => {
  const root = tmpDir("nexon-lazy-direct-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    const snapshots: string[][] = [];
    let calls = 0;
    const provider: Provider = {
      async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
        snapshots.push(toolNames(tools));
        calls += 1;
        if (calls === 1) {
          return reply(null, [{ id: "s1", name: "session_search", arguments: { query: "earlier" } }]);
        }
        const result = messages.find((message) => message.role === "tool" && message.tool_call_id === "s1");
        const text = String(result?.content ?? "");
        assert.match(text, /tool not loaded: "session_search"/);
        assert.match(text, new RegExp(TOOL_SEARCH_NAME));
        assert.doesNotMatch(text, /one session at a time/, "the real tool never ran");
        return reply("done");
      },
    };

    const agent = agentFor(root, work, provider);
    assert.equal((await agent.run()).status, "done");
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[1].includes("session_search"), false, "the refused call did not load it");
  } finally {
    cleanup(root);
  }
});

test("switch loading off and on between messages: the full list returns, loaded tools are kept", async () => {
  const root = tmpDir("nexon-lazy-switch-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    const snapshots: string[][] = [];
    const scripts: ModelReply[] = [
      reply("one"),
      reply(null, [{ id: "t1", name: TOOL_SEARCH_NAME, arguments: { names: ["fetch"] } }]),
      reply("two"),
      reply("three"),
      reply("four"),
    ];
    let calls = 0;
    const provider: Provider = {
      async chat(_messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
        snapshots.push(toolNames(tools));
        return scripts[Math.min(calls++, scripts.length - 1)];
      },
    };

    const agent = agentFor(root, work, provider, { lazyTools: false });
    await agent.run();
    assert.deepEqual(snapshots[0], ["agent", "send_message", "goal", "bash", "code", "read", "write", "edit", "grep", "find", "fetch", "websearch", "session_search", "computer", "plugin", "update_steps", "office", "mail", "connector_cli", "list_agents", "wait_agents", "stop_agent", "read_report", "accept_report", TOOL_SEARCH_NAME],
      "loading off: every built-in the session has is offered, beside the loader");

    agent.setLazyTools(true);
    await agent.send("load fetch");
    assert.equal(snapshots[1].includes("fetch"), false, "loading on: the lower-frequency tools leave the request");
    assert.deepEqual(snapshots[2].filter((name) => snapshots[1].includes(name)), snapshots[1],
      "the loaded fetch is offered on the next request, nothing else changed");

    agent.setLazyTools(false);
    await agent.send("full again");
    assert.ok(snapshots[3].includes("websearch"), "loading off offers the full list again");

    agent.setLazyTools(true);
    await agent.send("lazy again");
    assert.ok(snapshots[4].includes("fetch"), "a tool loaded before the switch is kept");
    assert.equal(snapshots[4].includes("websearch"), false, "a tool never loaded is dropped again");
  } finally {
    cleanup(root);
  }
});

test("a resumed session whose prompt predates on-demand loading is told how tools come back", async () => {
  const root = tmpDir("nexon-lazy-resume-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    const first = agentFor(root, work, { async chat() { return reply("one"); } });
    await first.run();
    // What a transcript written before this change carries: the old tool list, no loader sentence.
    const items = first.transcript.get();
    first.transcript.replaceAll([
      {
        role: "system",
        content: "You are a coding agent inside a minimal framework.\n\n"
          + "Tools: bash, read, write, edit, grep, find, fetch, websearch, session_search.\n\nUse read for files.",
      },
      ...items.slice(1),
    ]);
    first.transcript.save();

    const snapshots: string[][] = [];
    const resumed = agentFor(root, work, {
      async chat(_messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
        snapshots.push(toolNames(tools));
        return reply("two");
      },
    }, { resume: true });
    await resumed.run();

    const system = String(resumed.transcript.get()[0]?.content ?? "");
    assert.match(system, /Some tools are loaded on demand/);
    assert.ok(system.includes(TOOL_SEARCH_NAME), "the model is told which tool loads them");
    assert.deepEqual(snapshots[0], FIRST_REQUEST, "the resumed first request uses the new tool set");
  } finally {
    cleanup(root);
  }
});

test("a switched-off or disabled tool cannot be loaded, and MCP tools stay offered as before", async () => {
  const root = tmpDir("nexon-lazy-gated-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  saveSettings({ websearch_enabled: false, disabled_tools: ["fetch"] }, root);
  try {
    const snapshots: string[][] = [];
    let calls = 0;
    const provider: Provider = {
      async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
        snapshots.push(toolNames(tools));
        calls += 1;
        if (calls === 1) {
          return reply(null, [{
            id: "t1", name: TOOL_SEARCH_NAME, arguments: { names: ["websearch", "fetch", "mcp__demo__ping"] },
          }]);
        }
        const result = messages.find((message) => message.role === "tool" && message.tool_call_id === "t1");
        const text = String(result?.content ?? "");
        assert.match(text, /not available in this session: websearch, fetch/);
        assert.equal(/loaded:/.test(text), false, "nothing could be loaded, and the answer says only why");
        return reply("done");
      },
    };

    const agent = agentFor(root, work, provider, {
      extraTools: [{
        type: "function",
        function: { name: "mcp__demo__ping", description: "p", parameters: { type: "object", properties: {} } },
      }],
    });
    agent.setGate(async () => "allow");
    assert.equal((await agent.run()).status, "done");
    assert.ok(snapshots[0].includes("mcp__demo__ping"), "an MCP tool is still offered in the first request");
    assert.equal(snapshots[0].includes("websearch"), false);
    assert.equal(snapshots[0].includes("fetch"), false);
    assert.equal(snapshots[1].includes("websearch"), false, "a switched-off tool is not loaded");
    assert.equal(snapshots[1].includes("fetch"), false, "a disabled tool is not loaded");
  } finally {
    cleanup(root);
  }
});

test("an explicit sub-agent tool list is offered as written; on-demand loading does not apply", async () => {
  const root = tmpDir("nexon-lazy-subagent-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    const snapshots: string[][] = [];
    const provider: Provider = {
      async chat(_messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
        snapshots.push(toolNames(tools));
        return reply("done");
      },
    };
    const agent = agentFor(root, work, provider, { allowedTools: ["bash", "read", "fetch"] });
    await agent.run();
    assert.deepEqual(snapshots[0], ["bash", "read", "fetch"], "the list is the offer, fetch included");
    agent.setLazyTools(true);
    await agent.send("again");
    assert.deepEqual(snapshots[1], ["bash", "read", "fetch"], "turning loading on cannot hide a listed tool");
  } finally {
    cleanup(root);
  }
});

test("switching the loader off in settings offers the full set instead of stranding its tools", async () => {
  const root = tmpDir("nexon-lazy-loader-off-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  saveSettings({ disabled_tools: ["tool_search"] }, root);
  try {
    const snapshots: string[][] = [];
    const provider: Provider = {
      async chat(_messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
        snapshots.push(toolNames(tools));
        return reply("done");
      },
    };
    await agentFor(root, work, provider).run();
    assert.equal(snapshots[0].includes("tool_search"), false, "the disabled loader is not offered");
    for (const name of ["fetch", "websearch", "session_search"]) {
      assert.ok(snapshots[0].includes(name), `${name} stays reachable without the loader`);
    }
  } finally {
    cleanup(root);
  }
});

test("the prompt tells the model what is loaded on demand, and the loader schema takes several names", () => {
  const p = RUNTIME_PROMPT(
    "/x/transcript.json",
    { home: "/nonexistent-nexon-home", cwd: "/nonexistent-nexon-cwd" },
    undefined,
    {},
    true,
  );
  assert.match(p, /Tools: agent, send_message, goal, task, ask, render_widget, present_plan, computer, browser, bash, code, read, write, edit, grep, find, fetch, websearch, skill_search, session_search, plugin, update_steps, tool_search\./);
  assert.match(p, /fetch, websearch, session_search are loaded on demand/);
  assert.match(p, /a short query, or with the names you know/);

  const direct = RUNTIME_PROMPT(
    "/x/transcript.json",
    { home: "/nonexistent-nexon-home", cwd: "/nonexistent-nexon-cwd" },
    undefined,
    {},
    false,
  );
  assert.ok(!direct.includes("loaded on demand"), "the sentence is left out when the full list is sent");

  // A caller that says nothing gets the full-list prompt: the sentence promises a loader the
  // request may not carry.
  const unsaid = RUNTIME_PROMPT("/x/transcript.json", { home: "/nonexistent-nexon-home", cwd: "/nonexistent-nexon-cwd" });
  assert.ok(!unsaid.includes("loaded on demand"), "a caller that does not say gets no promise");

  const fn = (TOOL_SEARCH_TOOL() as { function: Record<string, any> }).function;
  assert.equal(fn.name, TOOL_SEARCH_NAME);
  assert.equal(fn.parameters.properties.query.type, "string", "a query for a model that does not know a name");
  assert.equal(fn.parameters.properties.names.type, "array");
  assert.deepEqual(fn.parameters.properties.names.items, { type: "string" });
  assert.equal(fn.parameters.additionalProperties, false);
});

interface Recorded {
  path: string;
  body: Record<string, any>;
}

interface Stub {
  url: string;
  requests: Recorded[];
  close(): Promise<void>;
}

async function startStub(respond: (pathname: string, hit: number, res: http.ServerResponse) => void): Promise<Stub> {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? JSON.parse(text) as Record<string, any> : {};
      const pathname = (req.url ?? "").split("?")[0];
      requests.push({ path: pathname, body });
      respond(pathname, requests.filter((request) => request.path === pathname).length, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function sse(res: http.ServerResponse, lines: unknown[]): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const line of lines) res.write(`data: ${typeof line === "string" ? line : JSON.stringify(line)}\n\n`);
  res.end();
}

function chatCall(id: string, name: string, args: unknown): unknown[] {
  return [
    { choices: [{ delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    "[DONE]",
  ];
}

function chatText(text: string): unknown[] {
  return [
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    "[DONE]",
  ];
}

function anthropicCall(id: string, name: string, args: unknown): unknown[] {
  return [
    { type: "message_start", message: { usage: { input_tokens: 3 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(args) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ];
}

function anthropicText(text: string): unknown[] {
  return [
    { type: "message_start", message: { usage: { input_tokens: 3 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ];
}

function responsesCall(id: string, name: string, args: unknown): unknown[] {
  return [
    { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: id, name, arguments: "" } },
    { type: "response.function_call_arguments.delta", output_index: 0, delta: JSON.stringify(args) },
    { type: "response.completed", response: { usage: { input_tokens: 3, output_tokens: 2 } } },
  ];
}

function responsesText(text: string): unknown[] {
  return [
    { type: "response.output_text.delta", delta: text },
    {
      type: "response.completed",
      response: {
        usage: { input_tokens: 3, output_tokens: 2 },
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
      },
    },
  ];
}

test("Chat Completions wire: the first body is core plus the loader, the second has the loaded tool", async () => {
  const root = tmpDir("nexon-lazy-chat-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const stub = await startStub((_pathname, hit, res) => {
    sse(res, hit === 1 ? chatCall("c1", TOOL_SEARCH_NAME, { names: ["fetch"] }) : chatText("done"));
  });
  try {
    const provider = new OpenAIChatProvider({ apiKey: "test-key", baseUrl: `${stub.url}/v1`, model: "m" });
    await agentFor(root, work, provider).run();
    assert.equal(stub.requests.length, 2);

    const tools = stub.requests[0].body.tools as Array<Record<string, any>>;
    assert.deepEqual(tools.map((tool) => tool.function?.name), FIRST_REQUEST);
    for (const tool of tools) {
      assert.equal(tool.type, "function");
      assert.equal(tool.function.parameters.type, "object");
    }
    const loader = tools.find((tool) => tool.function?.name === TOOL_SEARCH_NAME)!;
    assert.equal(loader.function.parameters.properties.names.type, "array");
    assert.equal(loader.function.parameters.properties.query.type, "string");

    const second = (stub.requests[1].body.tools as Array<Record<string, any>>).map((tool) => tool.function?.name);
    assert.ok(second.includes("fetch"));
    assert.deepEqual(second.filter((name) => FIRST_REQUEST.includes(name)), FIRST_REQUEST);
  } finally {
    await stub.close();
    cleanup(root);
  }
});

test("Anthropic wire: every tool is converted to name/input_schema, including the loader", async () => {
  const root = tmpDir("nexon-lazy-anthropic-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const stub = await startStub((_pathname, hit, res) => {
    sse(res, hit === 1 ? anthropicCall("toolu_1", TOOL_SEARCH_NAME, { names: ["fetch"] }) : anthropicText("done"));
  });
  try {
    const provider = new AnthropicProvider({ apiKey: "test-key", baseUrl: `${stub.url}/v1`, model: "m" });
    await agentFor(root, work, provider).run();
    assert.equal(stub.requests.length, 2);

    const tools = stub.requests[0].body.tools as Array<Record<string, any>>;
    assert.deepEqual(tools.map((tool) => tool.name), FIRST_REQUEST);
    for (const tool of tools) {
      assert.equal(tool.function, undefined, "no Chat-shaped wrapper reaches this wire");
      assert.equal(tool.input_schema.type, "object");
    }
    const loader = tools.find((tool) => tool.name === TOOL_SEARCH_NAME)!;
    assert.equal(loader.input_schema.properties.names.type, "array");
    assert.equal(loader.input_schema.properties.query.type, "string");
    assert.deepEqual(stub.requests[0].body.tool_choice, { type: "auto" });

    const second = (stub.requests[1].body.tools as Array<Record<string, any>>).map((tool) => tool.name);
    assert.ok(second.includes("fetch"));
  } finally {
    await stub.close();
    cleanup(root);
  }
});

test("Responses wire: every tool is a flat function, including the loader", async () => {
  const root = tmpDir("nexon-lazy-responses-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const stub = await startStub((_pathname, hit, res) => {
    sse(res, hit === 1 ? responsesCall("c1", TOOL_SEARCH_NAME, { names: ["fetch"] }) : responsesText("done"));
  });
  try {
    const provider = new OpenAIResponsesProvider({ apiKey: "test-key", baseUrl: `${stub.url}/v1`, model: "m" });
    await agentFor(root, work, provider).run();
    assert.equal(stub.requests.length, 2);

    const tools = stub.requests[0].body.tools as Array<Record<string, any>>;
    assert.deepEqual(tools.map((tool) => tool.name), FIRST_REQUEST);
    for (const tool of tools) {
      assert.equal(tool.type, "function");
      assert.equal(tool.function, undefined, "no Chat-shaped wrapper reaches this wire");
      assert.equal(tool.parameters.type, "object");
    }
    const loader = tools.find((tool) => tool.name === TOOL_SEARCH_NAME)!;
    assert.equal(loader.parameters.properties.names.type, "array");
    assert.equal(loader.parameters.properties.query.type, "string");
    assert.equal(stub.requests[0].body.tool_choice, "auto");

    const second = (stub.requests[1].body.tools as Array<Record<string, any>>).map((tool) => tool.name);
    assert.ok(second.includes("fetch"));
  } finally {
    await stub.close();
    cleanup(root);
  }
});

test("office, mail and connector_cli are on-demand tools searchable by Chinese and English keywords", async () => {
  const { rankTools } = await import("../src/tool-search.js");
  const { builtinToolDefinitions } = await import("../src/tools/index.js");
  const root = tmpDir("nexon-lazy-office-");
  fs.mkdirSync(root, { recursive: true });
  try {
    saveSettings({ tool_window_freeze: false }, root);
    let firstTools: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "hi",
      provider: {
        async chat(_messages: ChatMessage[], tools: unknown[]) {
          firstTools = toolNames(tools);
          return reply("ok");
        },
      },
      home: root,
      configOverride: { workdir: root, maxTurns: 5 } as Partial<Config>,
    });
    await agent.run();
    for (const name of ["office", "mail", "connector_cli"]) {
      assert.equal(firstTools.includes(name), false, `${name} is not declared in the first request`);
    }
    const sys = String(agent.transcript.get()[0]?.content ?? "");
    assert.match(sys, /office/);
    assert.match(sys, /mail/);
    assert.match(sys, /connector_cli/);

    const candidates = builtinToolDefinitions()
      .filter((d) => ["fetch", "websearch", "session_search", "schedule", "office", "mail", "connector_cli"].includes(String((d as { function?: { name?: unknown } }).function?.name)))
      .map((d) => {
        const fn = (d as { function: { name: string; description: string } }).function;
        return { name: fn.name, description: fn.description };
      });
    for (const [query, expected] of [
      ["email", "mail"], ["邮件", "mail"], ["excel", "office"], ["表格", "office"], ["PPT", "office"],
      ["feishu", "connector_cli"], ["飞书", "connector_cli"],
    ] as const) {
      const top = rankTools(query, candidates, 3).map((tool) => tool.name);
      assert.ok(top.includes(expected), `tool_search "${query}" finds ${expected}, got ${top.join(", ")}`);
    }
  } finally {
    cleanup(root);
  }
});
