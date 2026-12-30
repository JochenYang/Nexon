import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { BASH_TOOL, AGENT_TOOL } from "../src/prompt.js";
import type { Provider } from "../src/provider.js";
import { saveSettings } from "../src/session.js";
import {
  BUILTIN_SUBAGENTS, installedSubagentOverrides, listSubagents, resolveSubagent,
  validateSubagentOverrides, validateSubagents,
} from "../src/subagents.js";
import type { ModelReply } from "../src/types.js";

function reply(text: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content: text, toolCalls, usage: { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 } };
}

function call(id: string, name: string, args: Record<string, unknown>): ModelReply {
  return reply("", [{ id, name, arguments: args }]);
}

function home(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-subagents-"));
}

function names(tools: unknown[]): string[] {
  return tools
    .map((tool) => (tool as { function?: { name?: unknown } }).function?.name)
    .filter((name): name is string => typeof name === "string");
}

function bashDescription(tools: unknown[]): string {
  const bash = tools.find((tool) => (tool as { function?: { name?: unknown } }).function?.name === "bash");
  return String((bash as { function?: { description?: unknown } } | undefined)?.function?.description ?? "");
}

/** What the agent tool tells the model about the sub-agents it may name. */
function agentDescription(tools: unknown[]): string {
  const agent = tools.find((tool) => (tool as { function?: { name?: unknown } }).function?.name === "agent");
  return String((agent as { function?: { description?: unknown } } | undefined)?.function?.description ?? "");
}

test("malformed installed sub-agents are dropped, duplicates keep the first, and built-in names are ignored", () => {
  const dir = home();
  try {
    saveSettings({
      subagents: [
        "not an object",
        { name: "ab", description: "name too short" },
        { description: "no name at all" },
        { name: "cheap-search", description: "First", model: "m1", unknownField: "dropped" },
        { name: "cheap-search", description: "Second one, same name" },
        { name: "explore", description: "a built-in name cannot be installed" },
        { name: "Good-Name", description: "Second sub-agent" },
      ],
    }, dir);

    assert.deepEqual(
      listSubagents(dir).map((row) => row.name),
      ["general-purpose", "explore", "cheap-search", "Good-Name"],
      "the built-ins come first, then only the usable installed entries",
    );
    const cheap = resolveSubagent(dir, "cheap-search");
    assert.equal(cheap?.description, "First", "the first entry of a duplicated name is the one kept");
    assert.equal(cheap?.model, "m1");
    assert.equal(cheap?.builtIn, false);
    assert.ok(!("unknownField" in (cheap as object)), "an unknown field is dropped");
    assert.equal(resolveSubagent(dir, "nope"), null);
    assert.equal(resolveSubagent(dir, "explore")?.builtIn, true);
    assert.deepEqual(resolveSubagent(dir, "explore")?.tools, [
      "goal", "task", "render_widget", "present_plan", "update_steps", "bash", "code", "read", "grep", "find",
      "fetch", "websearch", "memory", "skill_search", "session_search", "schedule", "review", "tool_search",
      "code_index_status", "code_index_lookup", "code_index_map",
    ]);
    assert.equal(resolveSubagent(dir, "general-purpose")?.tools, null, "the general sub-agent may use every tool");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("project instruction inheritance defaults on and can be turned off per sub-agent", () => {
  const dir = home();
  try {
    saveSettings({
      subagents: [
        { name: "inherits", description: "Default on" },
        { name: "opted-out", description: "Turned off", inherit_instructions: false },
        { name: "bad-type", description: "Not a boolean", inherit_instructions: "yes" },
      ],
    }, dir);
    assert.equal(resolveSubagent(dir, "inherits")?.inheritInstructions, true, "absent means inherit");
    assert.equal(resolveSubagent(dir, "opted-out")?.inheritInstructions, false);
    assert.equal(resolveSubagent(dir, "explore")?.inheritInstructions, true, "built-ins inherit too");
    assert.equal(resolveSubagent(dir, "bad-type"), null, "an invalid flag makes the entry unusable");
    assert.throws(
      () => validateSubagents([{ name: "bad-flag", description: "x", inherit_instructions: 1 }], dir),
      /boolean/,
    );
    const saved = validateSubagents([{ name: "no-inherit", description: "x", inherit_instructions: false }], dir);
    assert.equal(saved?.[0]?.inherit_instructions, false, "an opt-out survives the settings round trip");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a built-in name resolves regardless of case", () => {
  const dir = home();
  try {
    const upper = resolveSubagent(dir, "Explore");
    assert.equal(upper?.name, "explore", "the canonical name is returned");
    assert.equal(upper?.builtIn, true);
    assert.deepEqual(upper?.tools, [
      "goal", "task", "render_widget", "present_plan", "update_steps", "bash", "code", "read", "grep", "find",
      "fetch", "websearch", "memory", "skill_search", "session_search", "schedule", "review", "tool_search",
      "code_index_status", "code_index_lookup", "code_index_map",
    ]);
    assert.equal(resolveSubagent(dir, "GENERAL-PURPOSE")?.name, "general-purpose");
    assert.equal(resolveSubagent(dir, "no-such-agent"), null, "installed names stay case-sensitive");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an override applies only to a built-in other than the general one, and is read the way it was written", () => {
  const dir = home();
  try {
    saveSettings({
      subagent_overrides: {
        explore: { model: "override-model", effort: "low" },
        "not-a-builtin": { model: "ignored" },
        // The general sub-agent has one source: worker_model / worker_provider / worker_effort.
        "general-purpose": { provider: "stale-profile" },
      },
    }, dir);

    const explore = resolveSubagent(dir, "explore");
    assert.equal(explore?.model, "override-model");
    assert.equal(explore?.effort, "low");
    assert.equal(explore?.description, BUILTIN_SUBAGENTS[1].description, "an override does not change the description");

    // A stale value stays visible instead of silently turning into "inherit" for a real override…
    saveSettings({ subagent_overrides: { explore: { provider: "stale-profile" } } }, dir);
    assert.equal(resolveSubagent(dir, "explore")?.provider, "stale-profile");
    // …but the general one ignores the key entirely.
    saveSettings({ subagent_overrides: { "general-purpose": { provider: "stale-profile", effort: "high" } } }, dir);
    assert.equal(resolveSubagent(dir, "general-purpose")?.provider, undefined);
    assert.equal(resolveSubagent(dir, "general-purpose")?.effort, undefined, "its effort comes from worker_effort only");
    assert.deepEqual(installedSubagentOverrides(dir), {}, "the stored general override is not reported either");
    assert.equal(listSubagents(dir).length, 2, "an override is not a sub-agent of its own");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the settings validator refuses the whole list on one bad row, and a clear is null", () => {
  const dir = home();
  try {
    assert.throws(() => validateSubagents([{ name: "explore", description: "x" }], dir), /built-in/);
    assert.throws(() => validateSubagents([{ name: "Explore", description: "x" }], dir), /built-in/);
    assert.throws(() => validateSubagents([{ name: "GENERAL-PURPOSE", description: "x" }], dir), /built-in/);
    assert.throws(() => validateSubagents([
      { name: "twin", description: "one" },
      { name: "twin", description: "two" },
    ], dir), /share/);
    // No count ceiling: the agent tool's text budget bounds what many descriptions cost.
    assert.equal(validateSubagents(
      Array.from({ length: 21 }, (_, i) => ({ name: `sub-${i}`, description: "d" })),
      dir,
    )?.length, 21);
    assert.throws(() => validateSubagents([{ name: "bad name", description: "x" }], dir), /3 to 50/);
    assert.throws(() => validateSubagents([{ name: "valid-name", description: "" }], dir), /description/);
    assert.throws(() => validateSubagents([{ name: "valid-name", description: "x".repeat(4001) }], dir), /description/);
    assert.throws(() => validateSubagents([{ name: "valid-name", description: "x", effort: "turbo" }], dir), /effort/);
    assert.throws(() => validateSubagents([{ name: "valid-name", description: "x", tools: [] }], dir), /1 to 32/);
    assert.throws(() => validateSubagents([{
      name: "valid-name", description: "x",
      tools: Array.from({ length: 33 }, (_, i) => `t${i}`),
    }], dir), /1 to 32/);
    assert.throws(() => validateSubagents([{ name: "valid-name", description: "x", tools: ["bad name"] }], dir), /tool names/);
    assert.throws(() => validateSubagents([{ name: "valid-name", description: "x", provider: "no-such" }], dir), /stored and switched on/);
    assert.throws(() => validateSubagents([{ name: "valid-name", description: "x", instructions: "x".repeat(8001) }], dir), /8000/);

    assert.equal(validateSubagents(null, dir), null);
    assert.equal(validateSubagents([], dir), null);
    const saved = validateSubagents([{ name: " valid-name ", description: " d ", model: "m", extra: true }], dir);
    assert.deepEqual(saved, [{ name: "valid-name", description: "d", model: "m" }]);

    assert.throws(() => validateSubagentOverrides({ nope: { model: "m" } }, dir), /not a built-in/);
    const longKey = `${"x".repeat(80)}\nEVIL\u0007`;
    assert.throws(() => validateSubagentOverrides({ [longKey]: { model: "m" } }, dir), (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const shown = /^"([^"]*)"/.exec(message)?.[1] ?? "";
      assert.equal(shown.length, 40, "the echoed key is cut to 40 characters");
      assert.ok(!shown.includes("\n"), "and is one line");
      assert.ok(!message.includes("EVIL"), "the rest of the key is not echoed");
      return true;
    });
    assert.throws(() => validateSubagentOverrides({ "general-purpose": { model: "m" } }, dir), /worker_model/);
    assert.throws(() => validateSubagentOverrides({ explore: { effort: "turbo" } }, dir), /effort/);
    assert.throws(() => validateSubagentOverrides({ explore: { provider: "no-such" } }, dir), /stored and switched on/);
    assert.equal(validateSubagentOverrides({}, dir), null);
    assert.equal(validateSubagentOverrides(null, dir), null);
    assert.deepEqual(validateSubagentOverrides({ explore: { model: "m" } }, dir), { explore: { model: "m" } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a sub-agent's description and model are one line, while instructions keep their line breaks", () => {
  const dir = home();
  try {
    const [saved] = validateSubagents([{
      name: "line-agent",
      description: "first\nsecond\tthird\u0007",
      model: " model\r\nname ",
      instructions: "one\r\ntwo\tthree\u0000four",
    }], dir)!;
    assert.equal(saved.description, "first second third", "line breaks and controls collapse into one line");
    assert.equal(saved.model, "model name", "a model name cannot carry a line break into a report header");
    assert.equal(saved.instructions, "one\ntwo\tthreefour", "multi-line instructions keep their shape");
    assert.doesNotMatch(saved.instructions!, /[\u0000]/, "an unprintable control is gone");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the agent tool lists the built-ins and the installed sub-agents", () => {
  const dir = home();
  try {
    const builtinOnly = String((AGENT_TOOL(BUILTIN_SUBAGENTS) as { function: { description: string } }).function.description);
    assert.match(builtinOnly, /subagent_type/, "the model is told how to name one");
    assert.match(builtinOnly, /general-purpose — General-purpose sub-agent/);
    assert.match(builtinOnly, /explore — Read-only sub-agent/);

    saveSettings({ subagents: [{ name: "cheap-search", description: "Cheap read-only search" }] }, dir);
    const withInstalled = agentDescription([AGENT_TOOL(listSubagents(dir))]);
    assert.match(withInstalled, /general-purpose — /);
    assert.match(withInstalled, /explore — /);
    assert.match(withInstalled, /cheap-search — Cheap read-only search/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the agent offers only the allowed tools and refuses one a model names outside the list", async () => {
  const dir = home();
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    let offered: string[] = [];
    let refusal = "";
    let gates = 0;
    let calls = 0;
    const provider: Provider = {
      async chat(messages) {
        calls += 1;
        if (calls === 1) return call("c1", "write", { path: "blocked.txt", content: "must not be written" });
        refusal = messages.filter((message) => message.role === "tool").map((message) => String(message.content)).join("\n");
        return reply("done");
      },
    };
    const agent = new Agent({
      sessionDir: path.join(dir, "session"),
      task: "try to write",
      provider,
      home: dir,
      configOverride: { workdir: work, apiBase: "http://x/v1", maxTurns: 3, stallThreshold: 0 },
      allowedTools: ["read", "grep"],
      extraTools: [{ type: "function", function: { name: "mcp__demo__ping", description: "p", parameters: { type: "object", properties: {} } } }],
      callTool: async () => ({ ok: true, text: "pong" }),
    });
    // The provider sees the definitions: only the list, built-in and MCP alike.
    const originalChat = provider.chat.bind(provider);
    provider.chat = async (messages, tools, cfg, onEvent, opts) => {
      offered = names(tools);
      return originalChat(messages, tools, cfg, onEvent, opts);
    };
    agent.setGate(async () => {
      gates += 1;
      return "allow";
    });

    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.deepEqual(offered.sort(), ["grep", "read"], "a tool outside the list is not offered, bash included");
    assert.ok(!fs.existsSync(path.join(work, "blocked.txt")), "the refused tool did not run");
    assert.match(refusal, /"write" is not in this sub-agent's tool list/);
    assert.equal(gates, 0, "the refused call never reached the gate");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the sub-agent list is read once per session, not per model call", async () => {
  const dir = home();
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    saveSettings({ subagents: [{ name: "first-agent", description: "Listed at the start" }] }, dir);
    let calls = 0;
    let second = "";
    const provider: Provider = {
      async chat(_messages, tools) {
        calls += 1;
        if (calls === 1) {
          saveSettings({ subagents: [{ name: "second-agent", description: "Saved mid-session" }] }, dir);
          return call("c1", "read", { path: "missing.txt" });
        }
        second = agentDescription(tools);
        return reply("done");
      },
    };
    const agent = new Agent({
      sessionDir: path.join(dir, "session"),
      task: "read",
      provider,
      home: dir,
      configOverride: { workdir: work, apiBase: "http://x/v1", maxTurns: 3, stallThreshold: 0 },
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.match(second, /first-agent — Listed at the start/);
    assert.doesNotMatch(second, /second-agent/, "a settings change applies to the next session");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
