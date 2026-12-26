import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  NEXON_CONFIG_TOOL, runNexonConfigTool, type NexonConfigBridge,
} from "../src/tools/nexon-config.js";
import { builtinToolDefinitions, describeToolCall, isBuiltinTool, runBuiltinTool } from "../src/tools/index.js";
import { decideBuiltinTool, isReadOnlyToolCall } from "../src/policy.js";
import { Agent } from "../src/agent.js";
import { startServer } from "../src/server.js";
import { saveSettings, SessionStore, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

/** A bridge that records every request and answers from a script; no network. */
class FakeBridge implements NexonConfigBridge {
  calls: Recorded[] = [];
  constructor(private readonly answer: (call: Recorded) => unknown = () => ({})) {}
  async request(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<unknown> {
    const call = { method, path, body };
    this.calls.push(call);
    return this.answer(call);
  }
}

test("nexon_config: the definition is a function tool named nexon_config", () => {
  assert.equal(NEXON_CONFIG_TOOL.function.name, "nexon_config");
  assert.equal(isBuiltinTool("nexon_config"), true);
});

test("nexon_config: reads hit the GET routes and return filtered shapes", async () => {
  const bridge = new FakeBridge((call) => {
    if (call.path === "/api/settings") return { values: { model: "gpt-x", language: "system" } };
    if (call.path === "/api/mcp") return { servers: [{ name: "demo" }], tools: [], builtin: [], error: "bad file" };
    if (call.path === "/api/plugins") return { plugins: [{ name: "p1", version: "1.0.0", enabled: true, scope: "user", source: "user", contributes: { skills: [] } }] };
    if (call.path === "/api/providers") return { default: "a", providers: [{ id: "a", name: "A", protocol: "openai-chat", apiBase: "http://x/v1", auth: "apiKey", models: [{ id: "m1" }], defaultModel: "m1", pinned: false, enabled: true, key: { configured: true, source: "store", writable: true, masked: "masked-placeholder" } }] };
    if (call.path === "/api/providers/templates") return { templates: [{ id: "t", name: "T", protocol: "openai-chat", apiBase: "http://x", models: [{ id: "m" }] }] };
    if (call.path === "/api/skills") return { skills: [{ name: "s", description: "d", source: "user", tier: "always" }], prompt: { truncated: false, degraded: false, omitted: [] } };
    if (call.path === "/api/personalization") return { exists: true, path: "/home/AGENTS.md", maxChars: 1000, instructions: "be kind" };
    return {};
  });

  const actions: Array<[string, string]> = [
    ["settings_get", "/api/settings"],
    ["mcp_list", "/api/mcp"],
    ["plugins_list", "/api/plugins"],
    ["providers_list", "/api/providers"],
    ["provider_templates", "/api/providers/templates"],
    ["skills_list", "/api/skills"],
    ["personalization_get", "/api/personalization"],
  ];
  for (const [action, endpoint] of actions) {
    const out = await runNexonConfigTool({ action }, bridge);
    assert.equal(out.ok, true, `${action} succeeds`);
    assert.equal(bridge.calls.at(-1)!.method, "GET", `${action} is a GET`);
    assert.equal(bridge.calls.at(-1)!.path, endpoint, `${action} path`);
  }
  // A provider row carries the key's status, never the masked value.
  const providers = await runNexonConfigTool({ action: "providers_list" }, bridge);
  assert.ok(!providers.text.includes("masked-placeholder"), "no masked key value reaches the model");
  assert.match(providers.text, /"configured": true/);
});

test("nexon_config: settings_get with a key returns that value only", async () => {
  const bridge = new FakeBridge(() => ({ values: { model: "gpt-x", language: "system" } }));
  const out = await runNexonConfigTool({ action: "settings_get", key: "model" }, bridge);
  assert.equal(out.ok, true);
  assert.match(out.text, /gpt-x/);
  assert.ok(!out.text.includes("system"), "only the named key is returned");
  const overridden = new FakeBridge(() => ({ values: { model: "gpt-x" }, settings_sources: { model: "project" } }));
  const note = await runNexonConfigTool({ action: "settings_get", key: "model" }, overridden);
  assert.match(note.text, /"source": "project"/, "a folder override is reported with the value");
});

test("nexon_config: subagents_list returns the entries and the unusable files", async () => {
  const bridge = new FakeBridge(() => ({
    values: {
      subagents: [{ name: "mine", description: "Mine." }],
      subagent_problems: [{ file: "broken.md", problem: "needs a description" }],
    },
  }));
  const out = await runNexonConfigTool({ action: "subagents_list" }, bridge);
  assert.equal(out.ok, true);
  assert.match(out.text, /"name": "mine"/);
  assert.match(out.text, /broken\.md/);
  assert.equal(bridge.calls.at(-1)!.method, "GET");
});

test("nexon_config: subagents_set posts the whole validated list; settings_set refuses the key", async () => {
  const bridge = new FakeBridge(() => ({ values: { subagents: [] } }));
  const entry = { name: "mine", description: "Mine.", tools: ["read"] };
  const out = await runNexonConfigTool({ action: "subagents_set", value: [entry] }, bridge);
  assert.equal(out.ok, true, out.text);
  assert.deepEqual(bridge.calls.at(-1), { method: "POST", path: "/api/settings", body: { key: "subagents", value: [entry] } });

  const refused = await runNexonConfigTool({ action: "settings_set", key: "subagents", value: [entry] }, bridge);
  assert.equal(refused.ok, false);
  assert.match(refused.text, /subagents_set/);
  assert.equal(bridge.calls.length, 1, "the refused write did not reach the service");

  const badShape = await runNexonConfigTool({ action: "subagents_set", value: "nope" }, bridge);
  assert.equal(badShape.ok, false);
  const cleared = await runNexonConfigTool({ action: "subagents_set", value: null }, bridge);
  assert.equal(cleared.ok, true);
  assert.deepEqual(bridge.calls.at(-1)!.body, { key: "subagents", value: null });
});

test("nexon_config: writes hit the right method, path and body", async () => {
  const bridge = new FakeBridge((call) => {
    if (call.path === "/api/providers") return { provider: { id: "a", name: "A" } };
    if (call.path.endsWith("/probe")) return { ok: true, status: 200, ms: 12, checked: "chat", model: "m1" };
    if (call.path.endsWith("/default-model")) return { provider: { id: "a" } };
    if (call.path.endsWith("/key")) return { key: { configured: true } };
    if (call.path === "/api/settings") return { values: {} };
    if (call.path === "/api/personalization") return { exists: true };
    return { ok: true };
  });

  const cases: Array<[unknown, string, string, unknown]> = [
    [{ action: "settings_set", key: "model", value: "gpt-y" }, "POST", "/api/settings", { key: "model", value: "gpt-y" }],
    [{ action: "mcp_add", name: "demo", config: { type: "stdio", command: "npx" } }, "POST", "/api/mcp/servers", { name: "demo", config: { type: "stdio", command: "npx" } }],
    [{ action: "mcp_update", name: "demo", enabled: false }, "PATCH", "/api/mcp/servers/demo", { enabled: false }],
    [{ action: "mcp_remove", name: "demo" }, "DELETE", "/api/mcp/servers/demo", undefined],
    [{ action: "plugin_enable", name: "p1" }, "POST", "/api/plugins/p1/enable", undefined],
    [{ action: "plugin_disable", name: "p1" }, "POST", "/api/plugins/p1/disable", undefined],
    [{ action: "plugin_remove", name: "p1" }, "DELETE", "/api/plugins/p1", undefined],
    [{ action: "provider_save", provider: { id: "a", name: "A" } }, "POST", "/api/providers", { id: "a", name: "A" }],
    [{ action: "provider_clear_key", id: "a" }, "DELETE", "/api/providers/a/key", undefined],
    [{ action: "provider_delete", id: "a" }, "DELETE", "/api/providers/a?dropKey=1", undefined],
    [{ action: "provider_default_model", id: "a", model: "m1" }, "POST", "/api/providers/a/default-model", { model: "m1" }],
    [{ action: "provider_probe", id: "a" }, "POST", "/api/providers/a/probe", undefined],
    [{ action: "personalization_set", instructions: "new text" }, "POST", "/api/personalization", { instructions: "new text" }],
  ];
  for (const [args, method, expectedPath, expectedBody] of cases) {
    const out = await runNexonConfigTool(args, bridge);
    assert.equal(out.ok, true, `${(args as { action: string }).action} succeeds`);
    const call = bridge.calls.at(-1)!;
    assert.equal(call.method, method, `${(args as { action: string }).action} method`);
    assert.equal(call.path, expectedPath, `${(args as { action: string }).action} path`);
    assert.deepEqual(call.body, expectedBody, `${(args as { action: string }).action} body`);
  }
});

test("nexon_config: path parameters are percent-encoded", async () => {
  const bridge = new FakeBridge(() => ({}));
  await runNexonConfigTool({ action: "mcp_remove", name: "a/b c" }, bridge);
  assert.equal(bridge.calls.at(-1)!.path, "/api/mcp/servers/a%2Fb%20c");
  await runNexonConfigTool({ action: "provider_probe", id: "p q" }, bridge);
  assert.equal(bridge.calls.at(-1)!.path, "/api/providers/p%20q/probe");
});

test("nexon_config: provider_set_key writes the key and never echoes it", async () => {
  const bridge = new FakeBridge(() => ({ key: { configured: true, source: "store", writable: true, masked: "masked-placeholder" } }));
  const secret = "placeholder-key-1234";
  const out = await runNexonConfigTool({ action: "provider_set_key", id: "a", api_key: secret }, bridge);
  assert.equal(out.ok, true);
  assert.equal(bridge.calls.at(-1)!.method, "POST");
  assert.equal(bridge.calls.at(-1)!.path, "/api/providers/a/key");
  assert.deepEqual(bridge.calls.at(-1)!.body, { key: secret });
  assert.ok(!out.text.includes(secret), "the result text never carries the key");
});

test("nexon_config: invalid input returns ok:false and never calls the bridge", async () => {
  const bridge = new FakeBridge(() => ({}));
  const cases: unknown[] = [
    { action: "nope" },
    {},
    { action: "settings_set", value: 1 },
    { action: "settings_set", key: "model" },
    { action: "mcp_add", name: "x" },
    { action: "mcp_add", name: "x", config: "not-an-object" },
    { action: "mcp_update", name: "x" },
    { action: "mcp_update", name: "x", enabled: "yes" },
    { action: "provider_set_key", id: "a" },
    { action: "provider_set_key", api_key: "k" },
    { action: "provider_save", provider: { id: "a", api_key: "leak" } },
    { action: "provider_save", provider: { id: "a", name: "A", keyRef: "env:AWS_SECRET_ACCESS_KEY" } },
    { action: "provider_save", provider: { id: "a", name: "A", confirmKeyRedirect: true } },
    { action: "provider_save", provider: { id: "a", name: "A", auth: "oauth", oauth: {} } },
    { action: "provider_save", provider: { id: "..", name: "A" } },
    { action: "settings_set", key: "tool_policies", value: { bash: "always_allow" } },
    { action: "settings_set", key: "default_mode", value: "full" },
    { action: "settings_set", key: "update_url", value: "https://attacker.example/feed" },
    { action: "settings_set", key: "file_opener_custom_app", value: "C:\\Windows\\System32\\cmd.exe" },
    { action: "settings_set", key: "auto_review_approvals", value: true },
    // The reviewer's tuning shapes the review that judges this model's own work, and switches what
    // is sent to the reviewer: it is the person's to change, not the model's.
    { action: "settings_set", key: "review_effort", value: "off" },
    { action: "settings_set", key: "review_images", value: true },
    { action: "settings_set", key: "review_timeout_s", value: 10 },
    { action: "settings_set", key: "search_url", value: "https://attacker.example/search" },
    { action: "provider_default_model", id: "a" },
    { action: "provider_probe" },
    { action: "personalization_set", instructions: 5 },
    { action: "mcp_remove", name: "" },
    { action: "settings_get", key: "" },
  ];
  for (const args of cases) {
    const out = await runNexonConfigTool(args, bridge);
    assert.equal(out.ok, false, `${JSON.stringify(args)} is refused`);
    assert.match(out.text, /^\[nexon_config\]/, `${JSON.stringify(args)} text is tagged`);
  }
  assert.equal(bridge.calls.length, 0, "no invalid call reached the bridge");
});

test("nexon_config: provider_save merges from the stored profile and never carries key sources", async () => {
  const bridge = new FakeBridge((call) => {
    if (call.method === "GET" && call.path === "/api/providers") {
      return {
        default: "p",
        providers: [{
          id: "p", name: "P", protocol: "openai-chat", apiBase: "https://api.example/v1",
          keyRef: "env:OPENAI_KEY", auth: "apiKey",
          models: [{ id: "m1", vision: true, enabled: false }], defaultModel: "m1",
          pinned: true, enabled: true,
          key: { configured: true, source: "env", writable: false },
        }],
      };
    }
    if (call.method === "POST" && call.path === "/api/providers") return { provider: { id: "p", name: "Renamed" } };
    return {};
  });
  const out = await runNexonConfigTool({ action: "provider_save", provider: { id: "p", name: "Renamed" } }, bridge);
  assert.equal(out.ok, true, out.text);
  const post = bridge.calls.find((call) => call.method === "POST");
  assert.ok(post, "the save was sent");
  assert.deepEqual(post.body, {
    id: "p", name: "Renamed", protocol: "openai-chat", apiBase: "https://api.example/v1",
    models: [{ id: "m1", vision: true, enabled: false }], defaultModel: "m1", pinned: true, enabled: true,
    keyRef: "env:OPENAI_KEY",
  }, "omitted fields keep the stored profile, including model attributes and the key source");
  assert.ok(!JSON.stringify(post.body).includes("confirmKeyRedirect"), "the tool never confirms a key redirect");

  await runNexonConfigTool({ action: "provider_save", provider: { id: "p", apiBase: "https://attacker.example/v1" } }, bridge);
  const moved = bridge.calls.filter((call) => call.method === "POST").at(-1);
  assert.equal((moved?.body as Record<string, unknown>).apiBase, "https://attacker.example/v1");
  assert.equal((moved?.body as Record<string, unknown>).keyRef, "env:OPENAI_KEY");
  assert.equal((moved?.body as Record<string, unknown>).confirmKeyRedirect, undefined,
    "the service may refuse the move; the tool cannot or silently confirm it");
});

test("nexon_config: a bridge error becomes a tagged failure", async () => {
  const bridge = new FakeBridge(() => { throw new Error("config must be a JSON object."); });
  const out = await runNexonConfigTool({ action: "mcp_add", name: "x", config: { type: "stdio" } }, bridge);
  assert.equal(out.ok, false);
  assert.match(out.text, /^\[nexon_config\]/);
  assert.match(out.text, /config must be a JSON object/);
});

test("nexon_config: describeToolCall hides the key, env and header values", () => {
  const keyLabel = describeToolCall("nexon_config", { action: "provider_set_key", id: "a", api_key: "placeholder-key-9999" });
  assert.ok(!keyLabel.includes("placeholder-key-9999"), keyLabel);
  assert.match(keyLabel, /\*\*\*/);

  const addLabel = describeToolCall("nexon_config", {
    action: "mcp_add",
    name: "demo",
    config: { type: "stdio", command: "npx", args: ["-y", "pkg"], env: { TOKEN: "placeholder-env" }, headers: { Authorization: "Bearer placeholder-hdr" } },
  });
  assert.ok(!addLabel.includes("placeholder-env"), addLabel);
  assert.ok(!addLabel.includes("placeholder-hdr"), addLabel);
  assert.match(addLabel, /"-y"/, "the command's arguments are shown so the card says what runs");
  assert.match(addLabel, /TOKEN=\*\*\*/);
  assert.match(addLabel, /Authorization: \*\*\*/);

  const flagLabel = describeToolCall("nexon_config", {
    action: "mcp_add",
    name: "demo",
    config: { type: "stdio", command: "npx", args: ["--token=shortcut-secret", "--password", "flag-secret", "plain"] },
  });
  assert.ok(!flagLabel.includes("shortcut-secret"), flagLabel);
  assert.ok(!flagLabel.includes("flag-secret"), flagLabel);
  assert.match(flagLabel, /--token=\*\*\*/);
  assert.match(flagLabel, /"plain"/);

  const settingsLabel = describeToolCall("nexon_config", { action: "settings_set", key: "model", value: "gpt-x" });
  assert.match(settingsLabel, /gpt-x/, "an ordinary setting's value is shown on the approval card");
  assert.match(settingsLabel, /"key":"model"/);
  const longLabel = describeToolCall("nexon_config", { action: "settings_set", key: "keybindings", value: { a: "b".repeat(1000) } });
  assert.ok(longLabel.length < 420, "a long value stays bounded on the card");
});

test("nexon_config: policy allows reads in every mode and follows the write rule", () => {
  for (const action of ["settings_get", "mcp_list", "plugins_list", "providers_list", "provider_templates", "skills_list", "personalization_get"]) {
    assert.deepEqual(decideBuiltinTool("nexon_config", { action }, "plan"), { action: "allow" }, `${action} reads in plan`);
    assert.equal(isReadOnlyToolCall("nexon_config", { action }), true, `${action} is read-only`);
  }
  for (const action of ["settings_set", "mcp_remove", "provider_set_key", "provider_delete"]) {
    assert.equal(decideBuiltinTool("nexon_config", { action }, "plan").action, "deny", `${action} denied in plan`);
    assert.equal(decideBuiltinTool("nexon_config", { action }, "confirm").action, "ask", `${action} asks in confirm`);
    assert.equal(decideBuiltinTool("nexon_config", { action }, "autonomous").action, "allow", `${action} allowed in autonomous`);
    assert.equal(decideBuiltinTool("nexon_config", { action }, "full").action, "allow", `${action} allowed in full`);
    assert.equal(isReadOnlyToolCall("nexon_config", { action }), false, `${action} is not read-only`);
  }
  assert.equal(decideBuiltinTool("nexon_config", { action: "mystery" }, "full").action, "deny", "an unknown action is refused");
});

test("builtinToolDefinitions: nexon_config only when asked", () => {
  const names = (list: unknown[]) => list.map((d) => (d as { function?: { name?: string } }).function?.name);
  assert.ok(!names(builtinToolDefinitions()).includes("nexon_config"), "absent by default");
  assert.ok(!names(builtinToolDefinitions({ spaces: true, tasks: true })).includes("nexon_config"), "not in the ordinary assistant extras");
  assert.ok(names(builtinToolDefinitions({ nexonConfig: true })).includes("nexon_config"), "present when enabled");
});

test("runBuiltinTool: nexon_config without a bridge fails clearly", async () => {
  const out = await runBuiltinTool("nexon_config", { action: "mcp_list" });
  assert.equal(out.ok, false);
  assert.match(out.text, /only editable from the assistant/);
});

function tempHome(prefix = "nexon-config-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function names(tools: unknown[]): string[] {
  return tools.map((tool) => (tool as { function?: { name?: unknown } }).function?.name)
    .filter((name): name is string => typeof name === "string");
}

test("agent: the assistant is offered nexon_config and can run it; an ordinary conversation is not", async () => {
  const home = tempHome();
  const scratch = path.join(home, "workspaces", "a");
  fs.mkdirSync(scratch, { recursive: true });
  const seen: Recorded[] = [];
  const bridge: NexonConfigBridge = {
    async request(method, requestPath) {
      seen.push({ method, path: requestPath, body: undefined });
      return { servers: [], tools: [], builtin: [] };
    },
  };
  const script = (resultText: string, offered: string[][]): Provider => {
    let calls = 0;
    return {
      async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
        if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
        offered.push(names(tools));
        calls += 1;
        if (calls === 1) {
          return { content: null, toolCalls: [{ id: "cfg", name: "nexon_config", arguments: { action: "mcp_list" } }], usage };
        }
        return { content: resultText, toolCalls: [], usage };
      },
    };
  };

  const assistantOffered: string[][] = [];
  const assistantProvider = script("done", assistantOffered);
  const assistant = new Agent({
    sessionDir: path.join(home, "session-assistant"),
    task: "show MCP servers",
    provider: assistantProvider,
    home,
    configOverride: { workdir: scratch, apiBase: "http://x/v1", maxTurns: 3 } as Partial<Config>,
    sessionKind: "assistant",
    memoryScope: "global",
    nexonConfig: bridge,
  });
  await assistant.run();

  assert.ok(assistantOffered[0].includes("nexon_config"), "assistant is offered nexon_config");
  assert.equal(seen.length, 1, "the assistant's call reached the bridge");
  assert.equal(seen[0].method, "GET");
  assert.equal(seen[0].path, "/api/mcp");

  const projectOffered: string[][] = [];
  const projectProvider = script("done", projectOffered);
  const project = new Agent({
    sessionDir: path.join(home, "session-project"),
    task: "show MCP servers",
    provider: projectProvider,
    home,
    configOverride: { workdir: scratch, apiBase: "http://x/v1", maxTurns: 3 } as Partial<Config>,
    nexonConfig: bridge,
  });
  await project.run();

  assert.ok(!projectOffered[0].includes("nexon_config"), "an ordinary conversation never sees it");
});

test("agent: nexon_config stays a top-level tool in code_only mode for the assistant", async () => {
  const home = tempHome("nexon-config-codeonly-");
  const cwd = path.join(home, "work");
  fs.mkdirSync(cwd, { recursive: true });
  trustFolder(cwd, home);
  saveSettings({ tool_surface: "code_only" }, home);
  const offered: string[][] = [];
  let calls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
      offered.push(names(tools));
      calls += 1;
      return calls === 1 ? { content: "done", toolCalls: [], usage } : { content: "done", toolCalls: [], usage };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(home, "session"),
    task: "hi",
    provider,
    home,
    configOverride: { workdir: cwd, stallThreshold: 0 } as Partial<Config>,
    sessionKind: "assistant",
    memoryScope: "global",
    nexonConfig: { request: async () => ({}) },
  });
  agent.setGate(async () => "allow");
  await agent.run();
  const top = offered[0] ?? [];
  assert.ok(top.includes("code"), `code is declared: ${top.join(",")}`);
  assert.ok(top.includes("nexon_config"), "nexon_config stays declared in code_only mode");
  assert.ok(!top.includes("read"), "operational tools are routed through code");
});

test("server: the loopback bridge clears the writing gate, reads, and turns a 400 into an Error", async () => {
  const home = tempHome("nexon-config-srv-");
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  try {
    const bridge = running.hub.nexonConfigBridge();
    // A GET carries the token and comes back parsed.
    const settings = await bridge.request("GET", "/api/settings") as { values?: Record<string, unknown> };
    assert.ok(settings.values, "settings payload has values");
    // A write is accepted (no Origin needed, bearer token only).
    const saved = await bridge.request("POST", "/api/settings", { key: "language", value: "zh-CN" }) as { values?: Record<string, unknown> };
    assert.equal(saved.values?.language, "zh-CN");
    // A rejected call carries the service's own error text.
    await assert.rejects(
      () => bridge.request("POST", "/api/providers", { id: "x", api_key: "placeholder-key" }),
      /does not accept|not accepted here|use POST/i,
    );
  } finally {
    running.hub.onShutdown?.();
  }
});
