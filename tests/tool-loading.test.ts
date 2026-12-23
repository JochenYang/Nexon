import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createToolRegistration,
  McpReconnectBackoff,
  mcpReconnectDelayMs,
  reconnectAndRegisterTools,
  resolveMcpReconnectPolicy,
} from "../src/mcp.js";
import {
  planToolLoadRequest,
  planToolOffer,
  type DeferredTool,
  type ToolLoadContext,
} from "../src/tool-search.js";

test("unloaded lazy tools stay out of the offered list until loaded, and loading off offers all", () => {
  const available = ["bash", "read", "fetch", "websearch", "session_search"];
  const lazyNames = new Set(["fetch", "websearch", "session_search"]);
  const loaded = new Set<string>();

  assert.deepEqual(planToolOffer(available, { loadingOn: true, lazyNames, loaded }), {
    offered: ["bash", "read"],
    loaded: [],
    loadable: ["fetch", "websearch", "session_search"],
  });

  loaded.add("fetch");
  assert.deepEqual(planToolOffer(available, { loadingOn: true, lazyNames, loaded }), {
    offered: ["bash", "read", "fetch"],
    loaded: ["fetch"],
    loadable: ["websearch", "session_search"],
  });

  assert.deepEqual(planToolOffer(available, { loadingOn: false, lazyNames, loaded }), {
    offered: available,
    loaded: [],
    loadable: [],
  });
});

test("a load request classifies names and query matches once, and the next offer exposes exactly what loaded", () => {
  const catalog: DeferredTool[] = [
    { name: "fetch", description: "Fetch a web page over http." },
    { name: "websearch", description: "Search the web for a query." },
    { name: "session_search", description: "Search past conversations by a phrase." },
  ];
  const lazyNames = new Set(catalog.map((tool) => tool.name));
  const loaded = new Set(["fetch"]);
  const offer = planToolOffer(catalog.map((tool) => tool.name), { loadingOn: true, lazyNames, loaded });
  assert.deepEqual(offer.offered, ["fetch"]);

  const context: ToolLoadContext = {
    offered: ["bash", ...offer.offered],
    loadable: catalog.filter((tool) => offer.loadable.includes(tool.name)),
    unavailable: ["schedule"],
  };
  const plan = planToolLoadRequest(
    { names: ["fetch", "session_search", "schedule", "missing_tool", "session_search"], query: "web" },
    context,
  );
  assert.equal(plan.error, undefined);
  assert.deepEqual(plan.already, ["fetch"]);
  assert.deepEqual(plan.toLoad, ["session_search", "websearch"]);
  assert.deepEqual(plan.unavailable, ["schedule"]);
  assert.deepEqual(plan.unknown, ["missing_tool"]);
  assert.deepEqual(plan.fromQuery, ["websearch"]);

  for (const name of plan.toLoad) loaded.add(name);
  const next = planToolOffer(catalog.map((tool) => tool.name), { loadingOn: true, lazyNames, loaded });
  assert.deepEqual(next.offered, ["fetch", "websearch", "session_search"]);
  assert.deepEqual(next.loadable, []);

  // A query that matches a tool already offered does not report it as loaded again.
  const repeat = planToolLoadRequest(
    { query: "web" },
    { offered: next.offered, loadable: catalog, unavailable: [] },
  );
  assert.deepEqual(repeat.toLoad, []);
  assert.deepEqual(repeat.fromQuery, []);
});

test("an invalid loader request returns an error and loads nothing", () => {
  const context: ToolLoadContext = {
    offered: ["bash"],
    loadable: [{ name: "fetch", description: "Fetch a page." }],
  };
  assert.deepEqual(planToolLoadRequest({}, context), {
    toLoad: [],
    already: [],
    unavailable: [],
    unknown: [],
    fromQuery: [],
    error: "pass a query describing the tool, a non-empty list of names, or a namespace to list one server. Nothing was loaded.",
  });
  const badNames = planToolLoadRequest({ names: ["fetch", ""] }, context);
  assert.match(badNames.error ?? "", /names must be a list of tool names/);
  assert.deepEqual(badNames.toLoad, []);
});

test("reconnect backoff grows exponentially up to the cap, resets, and stops at the retry budget", () => {
  assert.equal(mcpReconnectDelayMs(1, { baseDelayMs: 100, factor: 2, maxDelayMs: 500 }), 100);
  assert.equal(mcpReconnectDelayMs(2, { baseDelayMs: 100, factor: 2, maxDelayMs: 500 }), 200);
  assert.equal(mcpReconnectDelayMs(3, { baseDelayMs: 100, factor: 2, maxDelayMs: 500 }), 400);
  assert.equal(mcpReconnectDelayMs(4, { baseDelayMs: 100, factor: 2, maxDelayMs: 500 }), 500);

  assert.throws(() => mcpReconnectDelayMs(0), RangeError);
  assert.throws(() => resolveMcpReconnectPolicy({ baseDelayMs: 0 }), RangeError);
  assert.throws(() => resolveMcpReconnectPolicy({ baseDelayMs: 100, maxDelayMs: 10 }), RangeError);
  assert.throws(() => resolveMcpReconnectPolicy({ maxRetries: 1.5 }), RangeError);

  const backoff = new McpReconnectBackoff({ baseDelayMs: 100, factor: 2, maxDelayMs: 500, maxRetries: 2 });
  assert.deepEqual(backoff.next(), { attempt: 1, delayMs: 100 });
  assert.deepEqual(backoff.next(), { attempt: 2, delayMs: 200 });
  assert.equal(backoff.next(), null);
  assert.equal(backoff.exhausted, true);
  backoff.reset();
  assert.equal(backoff.attempts, 0);
  assert.deepEqual(backoff.next(), { attempt: 1, delayMs: 100 });
});

test("tool registration is reversible and a disposed registration takes no new tools", () => {
  const registered: string[][] = [];
  const revoked: string[][] = [];
  const registration = createToolRegistration<string[]>((tools) => {
    registered.push([...tools]);
    return () => revoked.push([...tools]);
  });

  assert.equal(registration.replace(["a"]), true);
  assert.equal(registration.replace(["b", "c"]), true);
  assert.deepEqual(registered, [["a"], ["b", "c"]]);
  assert.deepEqual(revoked, [["a"]]);
  assert.deepEqual(registration.tools(), ["b", "c"]);

  registration.dispose();
  registration.dispose();
  assert.equal(registration.disposed, true);
  assert.deepEqual(revoked, [["a"], ["b", "c"]]);
  assert.equal(registration.replace(["late"]), false);
  assert.deepEqual(registered, [["a"], ["b", "c"]], "nothing registers after dispose");
});

test("a reconnect backs off, revokes stale tools, and registers the server's current tool list", async () => {
  const events: string[] = [];
  const registration = createToolRegistration<string[]>((tools) => {
    events.push(`register:${tools.join(",")}`);
    return () => events.push(`revoke:${tools.join(",")}`);
  });
  registration.replace(["mcp__demo__stale"]);
  events.length = 0;

  const sleeps: number[] = [];
  let calls = 0;
  const result = await reconnectAndRegisterTools({
    connect: async () => {
      calls += 1;
      if (calls < 3) throw new Error(`offline ${calls}`);
      return ["mcp__demo__one", "mcp__demo__two"];
    },
    registration,
    backoff: new McpReconnectBackoff({ baseDelayMs: 10, factor: 2, maxDelayMs: 100, maxRetries: 3 }),
    sleep: async (delayMs) => {
      sleeps.push(delayMs);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.deepEqual(result.tools, ["mcp__demo__one", "mcp__demo__two"]);
  assert.deepEqual(sleeps, [10, 20]);
  assert.deepEqual(registration.tools(), ["mcp__demo__one", "mcp__demo__two"]);
  assert.deepEqual(events, [
    "revoke:mcp__demo__stale",
    "register:",
    "revoke:",
    "register:mcp__demo__one,mcp__demo__two",
  ]);

  const again = await reconnectAndRegisterTools({
    connect: async () => ["mcp__demo__three"],
    registration,
    backoff: new McpReconnectBackoff({ baseDelayMs: 10, maxRetries: 1 }),
  });
  assert.equal(again.ok, true);
  assert.deepEqual(registration.tools(), ["mcp__demo__three"]);
  assert.ok(events.includes("revoke:mcp__demo__one,mcp__demo__two"), "old tools are revoked before re-registering");
});

test("a reconnect that exhausts its retries leaves no stale tools and reports the last error", async () => {
  const registration = createToolRegistration<string[]>((_tools) => () => undefined);
  registration.replace(["mcp__demo__stale"]);
  const sleeps: number[] = [];
  const failed = await reconnectAndRegisterTools({
    connect: async () => {
      throw new Error("still offline");
    },
    registration,
    backoff: new McpReconnectBackoff({ baseDelayMs: 10, factor: 2, maxDelayMs: 100, maxRetries: 2 }),
    sleep: async (delayMs) => {
      sleeps.push(delayMs);
    },
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /still offline/);
  assert.equal(failed.attempts, 2);
  assert.deepEqual(sleeps, [10, 20]);
  assert.deepEqual(registration.tools(), [], "stale tools are gone once the server is unreachable");
});

test("a disposed registration is not repopulated by a late reconnect", async () => {
  let connects = 0;
  const registration = createToolRegistration<string[]>(() => {
    throw new Error("should not register after unload");
  });
  registration.dispose();
  const result = await reconnectAndRegisterTools({
    connect: async () => {
      connects += 1;
      return ["late"];
    },
    registration,
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /unloaded/);
  assert.equal(connects, 0);
  assert.deepEqual(registration.tools(), []);
});

test("aborting during backoff stops reconnecting without registering tools", async () => {
  const controller = new AbortController();
  const registration = createToolRegistration<string[]>((_tools) => () => undefined);
  const result = await reconnectAndRegisterTools({
    connect: async () => {
      throw new Error("offline");
    },
    registration,
    backoff: new McpReconnectBackoff({ baseDelayMs: 100, factor: 2, maxDelayMs: 500, maxRetries: 3 }),
    signal: controller.signal,
    sleep: async () => {
      controller.abort(new Error("stop reconnect"));
      throw new Error("stop reconnect");
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.aborted, true);
  assert.match(result.error ?? "", /aborted/);
  assert.deepEqual(registration.tools(), []);
});
