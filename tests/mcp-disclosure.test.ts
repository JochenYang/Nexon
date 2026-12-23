import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { mcpToolDefinitions, type McpTool } from "../src/mcp.js";
import type { Provider } from "../src/provider.js";
import { planToolLoadRequest, rankTools, type DeferredTool } from "../src/tool-search.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

function tmp(prefix: string): string {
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

function mcpTools(): McpTool[] {
  return [
    {
      server: "alpha",
      name: "search_docs",
      description: "Search project documentation by keyword",
      inputSchema: { type: "object", properties: { query: { type: "string", description: "full text query" } } },
      qualified: "mcp__alpha__search_docs",
    },
    {
      server: "alpha",
      name: "fetch_doc",
      description: "Fetch one document by id",
      inputSchema: { type: "object", properties: { id: { type: "string", description: "document identifier" } } },
      qualified: "mcp__alpha__fetch_doc",
    },
    {
      server: "beta",
      name: "search_tickets",
      description: "Search support tickets",
      inputSchema: { type: "object", properties: { query: { type: "string", description: "ticket query text" } } },
      qualified: "mcp__beta__search_tickets",
    },
    {
      server: "beta",
      name: "create_ticket",
      description: "Create a support ticket",
      inputSchema: { type: "object", properties: { title: { type: "string" }, body: { type: "string" } } },
      qualified: "mcp__beta__create_ticket",
    },
    {
      server: "beta",
      name: "close_ticket",
      description: "Close a support ticket",
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
      qualified: "mcp__beta__close_ticket",
    },
  ];
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage };
}

test("MCP tools are disclosed on demand; namespace, select and schema text load the right server", async () => {
  const root = tmp("nexon-mcp-disclosure-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const offered: string[][] = [];
  const results: string[] = [];
  const calls: Array<{ name: string; args: unknown }> = [];
  let step = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
      offered.push(toolNames(tools));
      step += 1;
      if (step === 1) {
        return reply(null, [{ id: "t1", name: "tool_search", arguments: { query: "search", namespace: "mcp__alpha" } }]);
      }
      if (step === 2) {
        const result = messages.find((message) => message.role === "tool" && message.tool_call_id === "t1");
        results.push(String(result?.content ?? ""));
        return reply(null, [{
          id: "t2",
          name: "tool_search",
          arguments: { query: "select:mcp__beta__create_ticket,mcp__beta__close_ticket" },
        }]);
      }
      if (step === 3) {
        const result = messages.find((message) => message.role === "tool" && message.tool_call_id === "t2");
        results.push(String(result?.content ?? ""));
        return reply(null, [{
          id: "c1",
          name: "mcp__beta__create_ticket",
          arguments: { title: "title", body: "body" },
        }]);
      }
      return reply("done");
    },
  };
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  try {
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "use MCP tools",
      provider,
      home: path.join(root, "home"),
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 10, stallThreshold: 0 } as Partial<Config>,
      extraTools: mcpToolDefinitions(mcpTools()),
      callTool: async (name, args) => {
        calls.push({ name, args });
        return { ok: true, text: `called ${name}` };
      },
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    const result = await agent.run();
    assert.equal(result.status, "done");

    assert.ok(!offered[0]!.some((name) => name.startsWith("mcp__")), "MCP tools are not all injected on the first request");
    assert.ok(offered[0]!.includes("tool_search"));
    assert.deepEqual(offered[1]!.filter((name) => name.startsWith("mcp__")), ["mcp__alpha__search_docs"], "namespace restricts the query to alpha");
    assert.deepEqual(
      offered[2]!.filter((name) => name.startsWith("mcp__")).sort(),
      ["mcp__alpha__search_docs", "mcp__beta__close_ticket", "mcp__beta__create_ticket"],
      "select: loaded the exact names and nothing else",
    );
    assert.equal(offered[2]!.includes("mcp__beta__search_tickets"), false);

    assert.match(results[0]!, /loaded: mcp__alpha__search_docs/);
    assert.match(results[0]!, /namespaces: mcp__alpha: search_docs/);
    assert.match(results[1]!, /loaded: mcp__beta__create_ticket, mcp__beta__close_ticket/);
    assert.match(results[1]!, /namespaces: mcp__beta: close_ticket, create_ticket/);

    assert.deepEqual(calls.map((call) => call.name), ["mcp__beta__create_ticket"], "the loaded MCP tool reaches the runner");
    const windowEvents = events.filter((event) => event.kind === "tool_window_changed");
    assert.ok(windowEvents.length >= 1, "loading an MCP tool starts a new tool window");
    assert.ok(
      windowEvents.some((event) => Array.isArray(event.data.available) && (event.data.available as string[]).includes("mcp__alpha__search_docs")),
      "the window change names the loaded MCP tool",
    );
  } finally {
    cleanup(root);
  }
});

test("MCP query matches schema text and results are bounded and pageable", () => {
  const catalog: DeferredTool[] = mcpTools().map((tool) => ({
    name: tool.qualified,
    description: tool.description,
    schema: tool.inputSchema,
  }));
  assert.ok(
    rankTools("document identifier", catalog, 3).some((tool) => tool.name === "mcp__alpha__fetch_doc"),
    "a query hits the parameter description inside the schema",
  );
  assert.ok(
    rankTools("ticket query text", catalog, 3).some((tool) => tool.name === "mcp__beta__search_tickets"),
    "a query hits a schema property description",
  );

  const context = {
    offered: ["tool_search"],
    loadable: catalog.filter((tool) => tool.name.startsWith("mcp__beta__")),
  };
  const first = planToolLoadRequest({ query: "ticket", limit: 1 }, context);
  assert.equal(first.toLoad.length, 1);
  assert.equal(first.total, 3);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 1);
  assert.equal(first.deferred?.length, 2);
  const second = planToolLoadRequest({ query: "ticket", limit: 1, offset: 1 }, context);
  assert.equal(second.toLoad.length, 1);
  assert.notEqual(second.toLoad[0], first.toLoad[0], "the next page returns a different match");
  assert.equal(second.hasMore, true);

  const scoped = planToolLoadRequest({ query: "search", namespace: "mcp__alpha" }, {
    offered: ["tool_search"],
    loadable: catalog,
  });
  assert.deepEqual(scoped.toLoad, ["mcp__alpha__search_docs"]);
  assert.equal(scoped.namespace, "mcp__alpha");

  const invalid = planToolLoadRequest({ query: "search", namespace: "alpha" }, { offered: [], loadable: catalog });
  assert.match(invalid.error ?? "", /namespace must be a server prefix/);
  assert.deepEqual(invalid.toLoad, []);

  // A namespace alone lists that server's tools in name order and pages with offset.
  const listed = planToolLoadRequest({ namespace: "mcp__beta", limit: 2 }, {
    offered: ["tool_search"],
    loadable: catalog,
  });
  assert.deepEqual(listed.toLoad, ["mcp__beta__close_ticket", "mcp__beta__create_ticket"]);
  assert.equal(listed.hasMore, true);
  assert.equal(listed.nextOffset, 2);
  const nextPage = planToolLoadRequest({ namespace: "mcp__beta", limit: 2, offset: 2 }, {
    offered: ["tool_search"],
    loadable: catalog,
  });
  assert.deepEqual(nextPage.toLoad, ["mcp__beta__search_tickets"]);
  assert.equal(nextPage.hasMore, false);
});

test("a namespace-only tool_search pages one MCP server and the prompt stops claiming MCP tools are unlisted", async () => {
  const root = tmp("nexon-mcp-namespace-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const offered: string[][] = [];
  const results: string[] = [];
  const prompts: string[] = [];
  let step = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
      offered.push(toolNames(tools));
      const system = messages.find((message) => message.role === "system");
      if (system && typeof system.content === "string") prompts.push(system.content);
      step += 1;
      if (step === 1) {
        return reply(null, [{ id: "n1", name: "tool_search", arguments: { namespace: "mcp__beta", limit: 2 } }]);
      }
      if (step === 2) {
        const result = messages.find((message) => message.role === "tool" && message.tool_call_id === "n1");
        results.push(String(result?.content ?? ""));
        return reply(null, [{ id: "n2", name: "tool_search", arguments: { namespace: "mcp__beta", limit: 2, offset: 2 } }]);
      }
      if (step === 3) {
        const result = messages.find((message) => message.role === "tool" && message.tool_call_id === "n2");
        results.push(String(result?.content ?? ""));
      }
      return reply("done");
    },
  };
  try {
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "list beta tools",
      provider,
      home: path.join(root, "home"),
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 10, stallThreshold: 0 } as Partial<Config>,
      extraTools: mcpToolDefinitions(mcpTools()),
      callTool: async (name) => ({ ok: true, text: `called ${name}` }),
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.ok(!offered[0]!.some((name) => name.startsWith("mcp__")), "MCP tools start outside the request");
    assert.deepEqual(
      offered[1]!.filter((name) => name.startsWith("mcp__")).sort(),
      ["mcp__beta__close_ticket", "mcp__beta__create_ticket"],
      "namespace alone loads that server's first page",
    );
    assert.match(results[0]!, /loaded: mcp__beta__close_ticket, mcp__beta__create_ticket/);
    assert.match(results[0]!, /pass the same namespace with offset=2/);
    assert.match(results[1]!, /loaded: mcp__beta__search_tickets/);
    assert.ok(prompts.some((text) => text.includes("MCP tools not in this list are loaded on demand")));
    assert.ok(!prompts.some((text) => text.includes("MCP tools are not listed here")));
  } finally {
    cleanup(root);
  }
});

test("an MCP tool that was not loaded is refused instead of run", async () => {
  const root = tmp("nexon-mcp-unloaded-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  let calls = 0;
  let step = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      step += 1;
      if (step === 1) {
        return reply(null, [{ id: "c1", name: "mcp__beta__search_tickets", arguments: { query: "x" } }]);
      }
      const result = messages.find((message) => message.role === "tool" && message.tool_call_id === "c1");
      assert.match(String(result?.content), /tool not loaded: "mcp__beta__search_tickets"/);
      assert.match(String(result?.content), /tool_search/);
      return reply("done");
    },
  };
  try {
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "try an unloaded MCP tool",
      provider,
      home: path.join(root, "home"),
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 5, stallThreshold: 0 } as Partial<Config>,
      extraTools: mcpToolDefinitions(mcpTools()),
      callTool: async () => {
        calls += 1;
        return { ok: true, text: "should not run" };
      },
    });
    assert.equal((await agent.run()).status, "done");
    assert.equal(calls, 0, "an unloaded MCP tool never reaches the runner");
  } finally {
    cleanup(root);
  }
});

test("compaction resets the tool window while keeping the loaded MCP tool", async () => {
  const root = tmp("nexon-mcp-compaction-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const offered: string[][] = [];
  let agent: Agent | null = null;
  let windowBeforeCompaction = "";
  let step = 0;
  const provider: Provider = {
    async chat(_messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
      offered.push(toolNames(tools));
      step += 1;
      if (step === 1) {
        return reply(null, [{ id: "t1", name: "tool_search", arguments: { query: "select:mcp__alpha__fetch_doc" } }]);
      }
      if (step === 2) {
        windowBeforeCompaction = agent!.toolWindowInfo().id;
        return { content: "done", toolCalls: [], usage: { promptTokens: 185_000, completionTokens: 5, cachedPromptTokens: 0 } };
      }
      return { content: "next", toolCalls: [], usage };
    },
  };
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  try {
    agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "load and compact",
      provider,
      home: path.join(root, "home"),
      configOverride: {
        workdir: work,
        apiBase: "http://127.0.0.1:1/v1",
        maxTurns: 10,
        stallThreshold: 0,
        contextWindow: 200_000,
        compactionKeepRecent: 2,
      } as Partial<Config>,
      extraTools: mcpToolDefinitions(mcpTools()),
      callTool: async () => ({ ok: true, text: "ok" }),
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    const initial = agent.transcript.get();
    const withHistory: ChatMessage[] = [initial[0]!];
    for (let index = 0; index < 16; index += 1) {
      withHistory.push({ role: index % 2 ? "assistant" : "user", content: `history ${index}` });
    }
    withHistory.push(...initial.slice(1));
    agent.transcript.replaceAll(withHistory);
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(result.meta.compactions, 1, "high usage triggered a fold");
    assert.ok(events.some((event) => event.kind === "compaction"));
    assert.notEqual(agent.toolWindowInfo().id, windowBeforeCompaction, "compaction starts a new tool window");
    assert.deepEqual(agent.loadedToolNames(), ["mcp__alpha__fetch_doc"], "the loaded set survives compaction");

    await agent.send("next");
    assert.ok(offered.at(-1)!.includes("mcp__alpha__fetch_doc"), "the loaded MCP tool is still offered after compaction");
  } finally {
    cleanup(root);
  }
});
